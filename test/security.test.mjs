// Security settings: minimum password length, the optional Tailscale login allowlist,
// login lifetime, and "log out every browser". Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-sec-"));
const dataDir = path.join(tmp, "data");
const socket = `deck-sec-${process.pid}`;
const PASSWORD = "a long enough password";
const ME = "me@github";

const env = {
  ...process.env,
  CLAUDE_DECK_DATA_DIR: dataDir,
  CLAUDE_DECK_GHQ_ROOT: path.join(tmp, "ghq"),
  CLAUDE_DECK_TMUX_SOCKET: socket,
  CLAUDE_DECK_CLAUDE_COMMAND: "cat",
  CLAUDE_DECK_PORT: "0",
  CLAUDE_DECK_DEFAULT_OWNER: "tester",
  CLAUDE_DECK_ALLOWED_TAILSCALE_USERS: " Me@GitHub , friend@example.com",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-config"),
  SHELL: "/bin/bash",
};
delete env.CLAUDE_DECK_PASSWORD_HASH;
delete env.CLAUDE_DECK_SESSION_TTL_SECONDS;
delete env.TMUX;

let server;
let base;
let serverLog = "";

async function req(p, { method = "GET", body, cookie, origin = true, user = ME, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (cookie) h.Cookie = cookie;
  if (origin) h.Origin = base;
  if (user !== null) h["Tailscale-User-Login"] = user;
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, data: ct.includes("json") ? await res.json() : await res.text() };
}

async function login() {
  const r = await req("/api/login", { method: "POST", body: { password: PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r;
}

function openTerm(session, cookie, user = ME) {
  const headers = { Origin: base, Cookie: cookie };
  if (user !== null) headers["Tailscale-User-Login"] = user;
  return new WebSocket(`${base.replace("http", "ws")}/ws/term?session=${session}`, { headers });
}

function readAuth() {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8"));
}

before(async () => {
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
});

after(async () => {
  server?.kill("SIGTERM");
  try {
    execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("set-password refuses fewer than 12 characters and keeps the old password", () => {
  const before = readAuth().passwordHash;
  const r = spawnSync(process.execPath, [cli, "set-password", "--stdin"], { env, input: "elevenchars\n", encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /12 文字以上/);
  assert.equal(readAuth().passwordHash, before);
  // 12 characters, counted as characters rather than bytes
  const other = fs.mkdtempSync(path.join(tmp, "pw-"));
  const ok = spawnSync(process.execPath, [cli, "set-password", "--stdin"], {
    env: { ...env, CLAUDE_DECK_DATA_DIR: other },
    input: "たこやきたこやきたこやき\n",
    encoding: "utf8",
  });
  assert.equal(ok.status, 0, ok.stderr);
});

test("with allowedTailscaleUsers set, requests without a listed login get 403", async () => {
  for (const user of [null, "", "someone@else", "me@github.evil"]) {
    assert.equal((await req("/", { user })).status, 403, `page, user=${user}`);
    assert.equal((await req("/api/login", { method: "POST", body: { password: PASSWORD }, user })).status, 403, `login, user=${user}`);
  }
  assert.match(serverLog, /refused: Tailscale login not in allowedTailscaleUsers/);
  // listed logins get through, case and spaces ignored
  assert.equal((await req("/", { user: "ME@github" })).status, 200);
  assert.equal((await req("/", { user: "friend@example.com" })).status, 200);
});

test("the hook endpoint is not behind the Tailscale check (it has its own token)", async () => {
  const token = fs.readFileSync(path.join(dataDir, "hook-token"), "utf8").trim();
  const r = await req("/api/hook", {
    method: "POST",
    body: { session: "cd-nothing", event: "Stop" },
    user: null,
    origin: false,
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test("login lasts 7 days by default", async () => {
  const r = await login();
  assert.match(r.headers.get("set-cookie"), /Max-Age=604800/);
});

let session;
test("terminal websocket also needs a listed Tailscale login", async () => {
  const cookie = (await login()).headers.get("set-cookie").split(";")[0];
  const r = await req("/api/projects", { method: "POST", cookie, body: { kind: "empty", owner: "tester", repo: "sec", gitInit: false } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  session = r.data.project.session;
  await assert.rejects(
    new Promise((resolve, reject) => {
      const w = openTerm(session, cookie, null);
      w.on("open", resolve);
      w.on("error", reject);
    }),
  );
  const ok = openTerm(session, cookie);
  await new Promise((resolve, reject) => (ok.on("open", resolve), ok.on("error", reject)));
  ok.close();
});

test("log out every browser: old cookies stop working, open terminals close, password stays", async () => {
  const phone = (await login()).headers.get("set-cookie").split(";")[0];
  const laptop = (await login()).headers.get("set-cookie").split(";")[0];
  const authBefore = readAuth();

  const ws = openTerm(session, phone);
  await new Promise((resolve, reject) => (ws.on("open", resolve), ws.on("error", reject)));
  const closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));

  // needs login and a same-origin Origin
  assert.equal((await req("/api/logout-all", { method: "POST" })).status, 401);
  assert.equal((await req("/api/logout-all", { method: "POST", cookie: laptop, origin: false })).status, 403);

  const r = await req("/api/logout-all", { method: "POST", cookie: laptop });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(await closed, 4401);

  for (const c of [phone, laptop]) assert.equal((await req("/api/me", { cookie: c })).status, 401);

  const authAfter = readAuth();
  assert.equal(authAfter.passwordHash, authBefore.passwordHash);
  assert.notEqual(authAfter.cookieSecret, authBefore.cookieSecret);
  assert.equal(fs.statSync(path.join(dataDir, "auth.json")).mode & 0o777, 0o600);

  // the same password still logs in, and the new cookie works
  const fresh = (await login()).headers.get("set-cookie").split(";")[0];
  assert.equal((await req("/api/me", { cookie: fresh })).status, 200);
});

test("the plain logout only clears this browser's cookie", async () => {
  const keep = (await login()).headers.get("set-cookie").split(";")[0];
  const r = await req("/api/logout", { method: "POST", cookie: keep });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await req("/api/me", { cookie: keep })).status, 200);
});
