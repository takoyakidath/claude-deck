// The usage sheet: token counts read from Claude Code's transcripts.
// Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-usage-"));
const dataDir = path.join(tmp, "data");
const ghq = path.join(tmp, "ghq");
const config = path.join(tmp, "claude-config");
const project = path.join(ghq, "github.com", "tester", "app");
const PASSWORD = "a long enough password";

const env = {
  ...process.env,
  CLAUDE_DECK_DATA_DIR: dataDir,
  CLAUDE_DECK_GHQ_ROOT: ghq,
  CLAUDE_DECK_TMUX_SOCKET: `deck-usage-${process.pid}`,
  CLAUDE_DECK_CLAUDE_COMMAND: "cat",
  CLAUDE_DECK_PORT: "0",
  CLAUDE_CONFIG_DIR: config,
  SHELL: "/bin/bash",
};
delete env.CLAUDE_DECK_PASSWORD_HASH;
delete env.CLAUDE_DECK_ALLOWED_TAILSCALE_USERS;
delete env.TMUX;

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

let server;
let base;
let cookie;
let log = "";

const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function assistant(id, msAgo, usage, extra = {}) {
  return JSON.stringify({
    type: "assistant",
    timestamp: iso(msAgo),
    requestId: "req_" + id,
    cwd: project,
    message: { id: "msg_" + id, model: "claude-opus-5-5", usage },
    ...extra,
  });
}

before(async () => {
  const u = { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000 };
  const dir = path.join(config, "projects", "-ghq-github-com-tester-app");
  write(
    path.join(dir, "a.jsonl"),
    [
      // one API message written as two lines: counted once
      assistant("1", 30 * MIN, u),
      assistant("1", 30 * MIN, u),
      JSON.stringify({ type: "user", timestamp: iso(29 * MIN), message: { role: "user", content: "hi" } }),
      "not json",
      assistant("2", 10 * MIN, u),
      // older than 5 hours: outside the window, inside 30 days
      assistant("3", 2 * DAY, u, { cwd: "/somewhere/else" }),
      // synthetic messages are not API calls
      assistant("4", 5 * MIN, u, { message: { id: "msg_4", model: "<synthetic>", usage: u } }),
    ].join("\n") + "\n",
  );
  // a resumed session repeats message 2 in another file; a subagent transcript sits below
  write(path.join(dir, "b.jsonl"), assistant("2", 10 * MIN, u) + "\n");
  write(path.join(dir, "b", "subagents", "agent-x.jsonl"), assistant("5", 20 * MIN, { input_tokens: 1, output_tokens: 1 }) + "\n");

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
  const res = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  cookie = res.headers.get("set-cookie").split(";")[0];
});

after(() => {
  server?.kill("SIGTERM");
  try {
    execFileSync("tmux", ["-L", env.CLAUDE_DECK_TMUX_SOCKET, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

const get = (p, withCookie = true) => fetch(base + p, { headers: withCookie ? { Cookie: cookie, Origin: base } : { Origin: base } });

test("counts each API message once and splits by window, project and model", async () => {
  const res = await get("/api/usage");
  assert.equal(res.status, 200);
  const r = await res.json();
  assert.ok(r.block, "a 5-hour window is in progress");
  assert.equal(r.block.messages, 3);
  assert.equal(r.block.output, 201);
  assert.equal(r.block.cacheRead, 10000);
  assert.ok(r.block.start <= now - 30 * MIN && r.block.end === r.block.start + 5 * 60 * MIN);
  const period = Object.fromEntries(r.periods.map((p) => [p.label, p]));
  assert.equal(period["30日"].messages, 4);
  assert.equal(period["7日"].messages, 4);
  const proj = Object.fromEntries(r.byProject.map((p) => [p.label, p.messages]));
  assert.deepEqual(proj, { "tester/app": 3, else: 1 });
  assert.deepEqual(r.byModel.map((m) => m.label), ["opus-5-5"]);
  assert.equal(r.daily.length, 7);
  assert.equal(r.daily.reduce((n, d) => n + d.messages, 0), 4);
});

test("needs a login", async () => {
  assert.equal((await get("/api/usage", false)).status, 401);
});

test("the summary gives just the 5-hour window", async () => {
  const res = await get("/api/usage/summary");
  assert.equal(res.status, 200);
  const s = await res.json();
  assert.equal(s.block.messages, 3);
  assert.equal(s.block.total, 2 * (10 + 100 + 1000 + 5000) + 2, "messages 1 and 2, plus the subagent one");
  assert.equal(s.block.end - s.block.start, 5 * 60 * MIN);
  assert.equal((await get("/api/usage/summary", false)).status, 401);
});
