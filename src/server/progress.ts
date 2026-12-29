import fs from "node:fs";
import path from "node:path";
import { writeSecretFile, assertPrivate } from "./auth.ts";
import type { SessionState } from "./state.ts";

/**
 * Reports how far each GitHub project's session is to the idea-manager site, so its cards can show
 * it. Outgoing only: the deck stays private. Sends "owner/repo", the state and since when; never
 * messages or file names.
 */
export interface ProgressTarget {
  url: string;
  token: string;
}
export interface ProgressEntry {
  repo: string;
  state: SessionState;
  since: number;
}

const CHECK_MS = 5_000;
/** Sent even without a change, so the site can tell a quiet PC from one that is off. */
const HEARTBEAT_MS = 10 * 60_000;
const RETRY_MS = 60_000;

const fileOf = (dataDir: string) => path.join(dataDir, "ideas.json");

/** The code shown by the site: "https://site/#token". */
export function parseConnectCode(code: string): ProgressTarget | null {
  const m = code.trim().match(/^(https?:\/\/[^\s#]+?)\/?#([A-Za-z0-9_-]{43})$/);
  if (!m || !URL.canParse(m[1])) return null;
  const u = new URL(m[1]);
  // The token must not travel in the clear; plain http is for a site on this machine only.
  if (u.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(u.hostname)) return null;
  return { url: u.origin, token: m[2] };
}

export function saveProgressTarget(dataDir: string, target: ProgressTarget | null): void {
  if (target) writeSecretFile(fileOf(dataDir), JSON.stringify(target) + "\n");
  else fs.rmSync(fileOf(dataDir), { force: true });
}

export function loadProgressTarget(dataDir: string): ProgressTarget | null {
  const file = fileOf(dataDir);
  if (!fs.existsSync(file)) return null;
  assertPrivate(file);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ProgressTarget>;
  return parseConnectCode(`${raw.url}/#${raw.token}`);
}

export class ProgressReporter {
  private timer: NodeJS.Timeout | undefined;
  private sent = "";
  private nextAt = 0;
  private busy = false;
  private failing = false;

  constructor(
    private readonly target: ProgressTarget,
    private readonly snapshot: () => ProgressEntry[],
    private readonly log: (m: string) => void,
    private readonly checkMs = CHECK_MS,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.check(), this.checkMs);
    this.timer.unref?.();
    void this.check();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async check(now = Date.now()): Promise<void> {
    if (this.busy) return;
    const body = JSON.stringify({ sessions: this.snapshot() });
    // After a failure wait for the retry time even when something changed.
    if (now < this.nextAt && (this.failing || body === this.sent)) return;
    this.busy = true;
    try {
      const res = await fetch(`${this.target.url}/api/progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.target.token}` },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel();
      if (!res.ok) throw new Error(res.status === 401 ? "つなぎ直しが必要です（401）" : `HTTP ${res.status}`);
      if (this.failing) this.log("企画サイトへの送信が戻りました");
      this.failing = false;
      this.sent = body;
      this.nextAt = now + HEARTBEAT_MS;
    } catch (e) {
      if (!this.failing) this.log(`企画サイトへ状態を送れませんでした: ${(e as Error).message}`);
      this.failing = true;
      this.nextAt = now + RETRY_MS;
    } finally {
      this.busy = false;
    }
  }
}
