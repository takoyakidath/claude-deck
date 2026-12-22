// The read-only containers screen: lists containers and shows their logs through the Docker Engine
// API, sends nothing but GET, and needs the claude-deck login. A fake Docker answers on a unix socket.
// Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-docker-"));
const dataDir = path.join(tmp, "data");
const sock = path.join(tmp, "docker.sock");
const tmuxSocket = `deck-docker-${process.pid}`;
const PASSWORD = "a long enough password";

const BOT = "aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111";
const TTS = "bbbbbbbbbbbb2222222222222222222222222222222222222222222222222222";
const requests = [];

function frame(type, text) {
  const body = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = type;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

const fakeDocker = http.createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`);
  const json = (v) => (res.writeHead(200, { "Content-Type": "application/json" }), res.end(JSON.stringify(v)));
  if (req.url === "/containers/json?all=1") {
    return json([
      {
        Id: BOT,
        Names: ["/takotwin-bot-1"],
        Image: "takotwin:latest",
        State: "running",
        Status: "Up 3 hours",
        Created: 1700000000,
        Labels: { "com.docker.compose.project": "takotwin", "com.docker.compose.service": "bot" },
      },
      { Id: TTS, Names: ["/tts"], Image: "tts:gpu", State: "exited", Status: "Exited (0) 2 days ago", Created: 1700000100, Labels: {} },
    ]);
  }
  if (req.url === `/containers/${BOT}/json` || req.url === `/containers/${BOT.slice(0, 12)}/json`) {
    return json({ Config: { Tty: false }, HostConfig: { DeviceRequests: null } });
  }
  if (req.url === `/containers/${TTS}/json` || req.url === `/containers/${TTS.slice(0, 12)}/json`) {
    return json({ Config: { Tty: true }, HostConfig: { DeviceRequests: [{ Driver: "nvidia", Count: -1 }] } });
  }
  if (req.url.startsWith(`/containers/${BOT.slice(0, 12)}/logs`)) {
    res.writeHead(200);
    return res.end(Buffer.concat([frame(1, "\x1b[32mready\x1b[0m\n"), frame(2, "warn: slow\n")]));
  }
  if (req.url.startsWith(`/containers/${TTS.slice(0, 12)}/logs`)) {
    res.writeHead(200);
    return res.end("loading model\rdone\n");
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ message: "No such container" }));
});

const env = {
  ...process.env,
  CLAUDE_DECK_DATA_DIR: dataDir,
  CLAUDE_DECK_GHQ_ROOT: path.join(tmp, "ghq"),
  CLAUDE_DECK_TMUX_SOCKET: tmuxSocket,
  CLAUDE_DECK_CLAUDE_COMMAND: "cat",
  CLAUDE_DECK_PORT: "0",
  CLAUDE_DECK_DOCKER_SOCKET: sock,
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-config"),
};
for (const k of ["CLAUDE_DECK_PASSWORD_HASH", "CLAUDE_DECK_ALLOWED_TAILSCALE_USERS", "CLAUDE_DECK_CF_ACCESS_TEAM", "CLAUDE_DECK_CF_ACCESS_AUD", "TMUX"]) delete env[k];

let server;
let base;
let serverLog = "";
let cookie;

async function req(p, { method = "GET", body, auth = true } = {}) {
  const h = { Origin: base };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (auth && cookie) h.Cookie = cookie;
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : await res.text() };
}

before(async () => {
  await new Promise((r) => fakeDocker.listen(sock, r));
  execFileSync(process.execPath, [cli, "set-password", "--stdin"], { env, input: PASSWORD + "\n" });
  server = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr.on("data", (d) => (serverLog += d));
  base = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start: " + serverLog)), 10000);
    server.stdout.on("data", (d) => {
      serverLog += d;
      const m = String(d).match(/listening on (http:\/\/\S+)/);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
      }
    });
  });
  const r = await fetch(base + "/api/login", {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  cookie = r.headers.get("set-cookie").split(";")[0];
});

after(() => {
  server?.kill("SIGTERM");
  fakeDocker.close();
  try {
    execFileSync("tmux", ["-L", tmuxSocket, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("the containers screen needs the claude-deck login", async () => {
  assert.equal((await req("/api/docker", { auth: false })).status, 401);
  assert.equal((await req(`/api/docker/logs?id=${BOT.slice(0, 12)}`, { auth: false })).status, 401);
});

test("me says Docker is there, so the list shows its button", async () => {
  assert.equal((await req("/api/me")).data.docker, true);
});

test("containers are listed with compose names, state and GPU", async () => {
  const r = await req("/api/docker");
  assert.equal(r.status, 200);
  assert.equal(r.data.available, true);
  const [bot, tts] = r.data.containers;
  assert.deepEqual(
    { id: bot.id, name: bot.name, project: bot.project, service: bot.service, state: bot.state, status: bot.status, gpu: bot.gpu },
    { id: BOT.slice(0, 12), name: "takotwin-bot-1", project: "takotwin", service: "bot", state: "running", status: "Up 3 hours", gpu: false },
  );
  assert.equal(tts.gpu, true);
  assert.equal(tts.project, null);
});

test("logs come back as plain text: framed output joined, colours and carriage returns cleaned", async () => {
  const a = await req(`/api/docker/logs?id=${BOT.slice(0, 12)}&tail=50`);
  assert.equal(a.status, 200);
  assert.equal(a.data.text, "ready\nwarn: slow\n");
  assert.ok(requests.some((r) => r.includes("tail=50")), "tail is passed on");
  const b = await req(`/api/docker/logs?id=${TTS.slice(0, 12)}`);
  assert.equal(b.data.text, "loading model\ndone\n");
});

test("a bad or unknown container id is refused", async () => {
  for (const id of ["", "../../info", "ZZZZZZZZZZZZ", "abc"]) {
    assert.equal((await req(`/api/docker/logs?id=${encodeURIComponent(id)}`)).status, 400, id);
  }
  assert.equal((await req(`/api/docker/logs?id=${"c".repeat(12)}`)).status, 400);
});

test("only GET requests ever reach Docker", () => {
  assert.ok(requests.length > 0);
  for (const r of requests) assert.match(r, /^GET \/containers\//);
});

test("doctor says whether a Docker socket was found", async () => {
  const other = spawnSync(process.execPath, [cli, "doctor"], { env: { ...env, CLAUDE_DECK_DOCKER_SOCKET: path.join(tmp, "nope.sock") }, encoding: "utf8" });
  assert.match(other.stdout, /-- docker: 見つかりません/);
  const on = spawnSync(process.execPath, [cli, "doctor"], { env, encoding: "utf8" });
  assert.match(on.stdout, /-- docker: .*docker\.sock（コンテナの画面は見るだけ）/);
  const off = spawnSync(process.execPath, [cli, "doctor"], { env: { ...env, CLAUDE_DECK_DOCKER_SOCKET: "off" }, encoding: "utf8" });
  assert.match(off.stdout, /-- docker: オフ/);
});

test("app.js and app.css are linked with a content hash, so phones and Cloudflare never keep an old build", async () => {
  const page = await fetch(base + "/");
  assert.match(page.headers.get("cache-control"), /no-cache/);
  const html = await page.text();
  const js = html.match(/src="(\/app\.js\?v=[0-9a-f]{12})"/)?.[1];
  const css = html.match(/href="(\/app\.css\?v=[0-9a-f]{12})"/)?.[1];
  assert.ok(js && css, html);
  for (const u of [js, css]) {
    const r = await fetch(base + u);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control"), /private, max-age=31536000, immutable/);
  }
  const plain = await fetch(base + "/app.js");
  assert.match(plain.headers.get("cache-control"), /no-cache, private/);
});

test("the manifest link sends cookies, so Cloudflare Access does not bounce it to its login page", async () => {
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials" \/>/);
});

