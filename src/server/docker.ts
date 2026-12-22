/**
 * Read-only look at the Docker containers on this PC, for the phone: which are running, since when,
 * and their recent logs. It only ever sends GET requests to the Docker Engine API, over the same
 * socket the docker command uses, so it can't start, stop or change anything.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export interface ContainerView {
  id: string; // 12-character short id
  name: string;
  image: string;
  state: string; // running, exited, restarting, paused, created, dead
  status: string; // Docker's own words, e.g. "Up 3 hours"
  created: number; // ms
  project: string | null; // docker compose project, if any
  service: string | null;
  gpu: boolean; // asked for a GPU (device request)
}

/** The socket to use: an explicit path, DOCKER_HOST=unix://…, rootless Docker's, then the system one. */
export function findDockerSocket(setting: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (setting && setting !== "auto") return fs.existsSync(setting) ? setting : null;
  const candidates: string[] = [];
  const host = env.DOCKER_HOST;
  if (host?.startsWith("unix://")) candidates.push(host.slice("unix://".length));
  const runtime = env.XDG_RUNTIME_DIR ?? (typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : "");
  if (runtime) candidates.push(path.join(runtime, "docker.sock"));
  candidates.push("/var/run/docker.sock");
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isSocket()) return c;
    } catch {
      /* not there */
    }
  }
  return null;
}

export class DockerError extends Error {}

const ID = /^[a-f0-9]{12,64}$/;

export class DockerView {
  constructor(
    private readonly socket: string,
    private readonly timeoutMs = 5000,
  ) {}

  private get(p: string): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socket, path: p, method: "GET", headers: { Host: "docker" } }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 4 * 1024 * 1024) req.destroy(new DockerError("Docker からの応答が大きすぎます"));
          else chunks.push(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      });
      req.setTimeout(this.timeoutMs, () => req.destroy(new DockerError("Docker が応答しません")));
      req.on("error", (e: NodeJS.ErrnoException) => {
        if (e instanceof DockerError) return reject(e);
        if (e.code === "EACCES") {
          // Usually the user was added to the docker group after claude-deck's service manager started.
          return reject(
            new DockerError(
              "claude-deck に Docker を読む権限がありません。docker グループに入れたあと一度も WSL を起動し直していなければ、Windows で wsl --shutdown してから開き直してください",
            ),
          );
        }
        reject(new DockerError(`Docker につながりません: ${e.message}`));
      });
      req.end();
    });
  }

  async list(): Promise<ContainerView[]> {
    const r = await this.get("/containers/json?all=1");
    if (r.status !== 200) throw new DockerError(`Docker がエラーを返しました（${r.status}）`);
    const raw = JSON.parse(r.body.toString("utf8")) as Array<Record<string, any>>;
    // The list API doesn't say whether a GPU was requested, so look each one up (a PC has few containers).
    return Promise.all(
      raw.map(async (c) => {
        const labels = (c.Labels ?? {}) as Record<string, string>;
        let gpu = false;
        try {
          const info = await this.inspect(String(c.Id));
          gpu = Array.isArray(info.HostConfig?.DeviceRequests) && info.HostConfig.DeviceRequests.length > 0;
        } catch {
          /* leave false */
        }
        return {
          id: String(c.Id).slice(0, 12),
          name: String((c.Names?.[0] ?? c.Id) as string).replace(/^\//, ""),
          image: String(c.Image ?? ""),
          state: String(c.State ?? ""),
          status: String(c.Status ?? ""),
          created: Number(c.Created ?? 0) * 1000,
          project: labels["com.docker.compose.project"] ?? null,
          service: labels["com.docker.compose.service"] ?? null,
          gpu,
        } satisfies ContainerView;
      }),
    );
  }

  private async inspect(id: string): Promise<Record<string, any>> {
    if (!ID.test(id)) throw new DockerError("コンテナの指定が正しくありません");
    const r = await this.get(`/containers/${id}/json`);
    if (r.status === 404) throw new DockerError("そのコンテナはありません");
    if (r.status !== 200) throw new DockerError(`Docker がエラーを返しました（${r.status}）`);
    return JSON.parse(r.body.toString("utf8")) as Record<string, any>;
  }

  /** The last `tail` lines of a container's output (stdout and stderr), as text. */
  async logs(id: string, tail: number): Promise<string> {
    const info = await this.inspect(id);
    const n = Math.min(2000, Math.max(10, Math.floor(tail) || 200));
    const r = await this.get(`/containers/${id}/logs?stdout=1&stderr=1&timestamps=1&tail=${n}`);
    if (r.status !== 200) throw new DockerError(`Docker がエラーを返しました（${r.status}）`);
    const text = info.Config?.Tty ? r.body.toString("utf8") : demux(r.body);
    // Colour codes would show up as junk in the page.
    return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r(?!\n)/g, "\n");
  }
}

/**
 * Without a TTY, Docker frames each chunk of output with an 8-byte header
 * (stream type, 3 zero bytes, big-endian length). Strip the headers and keep the text.
 */
export function demux(buf: Buffer): string {
  const out: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const type = buf[i];
    const len = buf.readUInt32BE(i + 4);
    if (type > 2 || buf[i + 1] !== 0 || buf[i + 2] !== 0 || buf[i + 3] !== 0) return buf.toString("utf8"); // not framed
    out.push(buf.subarray(i + 8, Math.min(buf.length, i + 8 + len)));
    i += 8 + len;
  }
  return Buffer.concat(out).toString("utf8");
}
