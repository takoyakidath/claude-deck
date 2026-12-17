// While nobody is looking, the server checks tmux rarely; the first request after that sees fresh state.
// Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-idle-"));
const dataDir = path.join(tmp, "data");
const socket = `deck-idle-${process.pid}`;
const PASSWORD = "idle test password";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = {
  ...process.env,
  CLAUDE_DECK_DATA_DIR: dataDir,
  CLAUDE_DECK_GHQ_ROOT: path.join(tmp, "ghq"),
  CLAUDE_DECK_TMUX_SOCKET: socket,
  CLAUDE_DECK_CLAUDE_COMMAND: "cat",
  CLAUDE_DECK_PORT: "0",
  CLAUDE_DECK_DEFAULT_OWNER: "tester",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-config"),
  SHELL: "/bin/bash",
};
for (const k of ["CLAUDE_DECK_PASSWORD_HASH", "CLAUDE_DECK_ALLOWED_TAILSCALE_USERS", "TMUX"]) delete env[k];

let server;
let base;
let cookie;
let log = "";

async function req(p, { method = "GET", body } = {}) {
  const h = { Origin: base };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (cookie) h.Cookie = cookie;
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, data: ct.includes("json") ? await res.json() : await res.text() };
}

before(async () => {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // idle after 1s, then check only once a minute
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ pollIntervalMs: 200, idlePollAfterSeconds: 1, idlePollIntervalMs: 60_000 }));
  execFileSync(process.execPath, [cli, "set-password", "--stdin"], { env, input: PASSWORD + "\n" });
  server = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr.on("data", (d) => (log += d));
  base = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start: " + log)), 10000);
    server.stdout.on("data", (d) => {
      log += d;
      const m = String(d).match(/listening on (http:\/\/\S+)/);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
      }
    });
  });
  const r = await req("/api/login", { method: "POST", body: { password: PASSWORD } });
  cookie = r.headers.get("set-cookie").split(";")[0];
});

after(async () => {
  server?.kill("SIGTERM");
  try {
    execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("goes quiet when nobody looks, and the next request still sees fresh state", async () => {
  const r = await req("/api/projects", { method: "POST", body: { kind: "empty", owner: "tester", repo: "idle", gitInit: false } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const { id, session } = r.data.project;

  // wait until the server says it went quiet
  const end = Date.now() + 10_000;
  while (!log.includes("idle: checking tmux every 60s")) {
    if (Date.now() > end) throw new Error("never went idle: " + log);
    await sleep(200);
  }

  // the session goes away while the server is only checking once a minute
  execFileSync("tmux", ["-L", socket, "kill-session", "-t", `=${session}`]);
  await sleep(500);

  // the first request after the quiet spell checks tmux before answering
  const list = (await req("/api/projects")).data.projects;
  assert.equal(list.find((p) => p.id === id).state, "none");

  // and the server goes back to checking normally
  const end2 = Date.now() + 5_000;
  while (!log.includes("active: checking tmux normally")) {
    if (Date.now() > end2) throw new Error("never went active again: " + log);
    await sleep(100);
  }
});
