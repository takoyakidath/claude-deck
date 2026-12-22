// Cloudflare Tunnel mode: every request needs a valid Cloudflare Access token for this application,
// the hook endpoint keeps its own token, the tunnel token is stored with mode 600, and WebSockets
// get a keepalive ping that also cuts off dead clients. Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-access-"));
const dataDir = path.join(tmp, "data");
const socket = `deck-access-${process.pid}`;
const PASSWORD = "a long enough password";
const TEAM = "myteam";
const ISS = `https://${TEAM}.cloudflareaccess.com`;
const AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ME = "me@example.com";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "key-1";

let certsServer;
let certsUrl;
let certsHits = 0;

const baseEnv = {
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
for (const k of ["CLAUDE_DECK_PASSWORD_HASH", "CLAUDE_DECK_ALLOWED_TAILSCALE_USERS", "TMUX"]) delete baseEnv[k];
let env;

let server;
let base;
let serverLog = "";

function jwt(claims = {}, { key = privateKey, kid = KID, alg = "RS256" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg, kid, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iss: ISS, aud: [AUD], email: ME, iat: now, nbf: now, exp: now + 3600, sub: "u1", ...claims }),
  ).toString("base64url");
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key).toString("base64url");
  return `${header}.${payload}.${sig}`;
}

async function req(p, { method = "GET", body, cookie, token = jwt(), headers = {} } = {}) {
  const h = { Origin: base, ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (cookie) h.Cookie = cookie;
  if (token) h["Cf-Access-Jwt-Assertion"] = token;
  for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, data: ct.includes("json") ? await res.json() : await res.text() };
}

function startServe(extraEnv) {
  return new Promise((resolve) => {
    let out = "";
    const p = spawn(process.execPath, [cli, "serve"], { env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("exit", (code) => resolve({ code, out }));
    setTimeout(() => p.kill("SIGTERM"), 4000);
  });
}

before(async () => {
  const jwk = publicKey.export({ format: "jwk" });
  certsServer = http.createServer((_q, res) => {
    certsHits++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [{ kid: KID, kty: "RSA", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] }));
  });
  await new Promise((r) => certsServer.listen(0, "127.0.0.1", r));
  certsUrl = `http://127.0.0.1:${certsServer.address().port}/cdn-cgi/access/certs`;
  env = {
    ...baseEnv,
    CLAUDE_DECK_CF_ACCESS_TEAM: TEAM,
    CLAUDE_DECK_CF_ACCESS_AUD: AUD,
    CLAUDE_DECK_CF_ACCESS_EMAILS: " Me@Example.com ",
    CLAUDE_DECK_CF_ACCESS_CERTS_URL: certsUrl,
    CLAUDE_DECK_WS_PING_SECONDS: "1",
  };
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
  certsServer?.close();
  try {
    execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("the server says at start that Access is required", () => {
  assert.match(serverLog, /Cloudflare Access: https:\/\/myteam\.cloudflareaccess\.com/);
});

test("a valid Access token gets through; the claude-deck login is still needed after it", async () => {
  assert.equal((await req("/")).status, 200);
  assert.equal((await req("/api/me")).status, 401);
  const r = await req("/api/login", { method: "POST", body: { password: PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test("no token, a forged or wrong token, or another person's login gets 403", async () => {
  const bad = {
    none: null,
    garbage: "not.a.jwt",
    "other key": jwt({}, { key: other.privateKey }),
    "unknown kid": jwt({}, { kid: "key-9" }),
    "HS256 header": jwt({}, { alg: "HS256" }),
    "other application": jwt({ aud: ["someone-elses-aud"] }),
    "other team": jwt({ iss: "https://evil.cloudflareaccess.com" }),
    expired: jwt({ exp: Math.floor(Date.now() / 1000) - 3600 }),
    "not yet valid": jwt({ nbf: Math.floor(Date.now() / 1000) + 3600 }),
    "other email": jwt({ email: "someone@example.com" }),
    "no email": jwt({ email: undefined }),
  };
  for (const [name, token] of Object.entries(bad)) {
    assert.equal((await req("/", { token })).status, 403, `page: ${name}`);
    assert.equal((await req("/api/login", { method: "POST", body: { password: PASSWORD }, token })).status, 403, `login: ${name}`);
  }
  assert.match(serverLog, /refused: Cloudflare Access \(no Access token\)/);
  assert.match(serverLog, /refused: Cloudflare Access \(bad signature\)/);
});

test("a Tailscale login header is no way in when Access is on", async () => {
  assert.equal((await req("/", { token: null, headers: { "Tailscale-User-Login": "me@github" } })).status, 403);
});

test("signing keys are fetched once and reused", async () => {
  const before = certsHits;
  for (let i = 0; i < 5; i++) await req("/");
  assert.equal(certsHits, before);
});

test("the hook endpoint is not behind Access (it has its own token)", async () => {
  const token = fs.readFileSync(path.join(dataDir, "hook-token"), "utf8").trim();
  const r = await req("/api/hook", {
    method: "POST",
    body: { session: "cd-nothing", event: "Stop" },
    token: null,
    headers: { Authorization: `Bearer ${token}`, Origin: undefined },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

let cookie;
let session;
function openTerm(token = jwt()) {
  const headers = { Origin: base, Cookie: cookie };
  if (token) headers["Cf-Access-Jwt-Assertion"] = token;
  return new WebSocket(`${base.replace("http", "ws")}/ws/term?session=${session}`, { headers });
}
const outcome = (ws) =>
  new Promise((resolve) => {
    ws.on("open", () => resolve("open"));
    ws.on("unexpected-response", (_q, res) => resolve(res.statusCode));
    ws.on("error", () => resolve("error"));
  });

test("the terminal WebSocket needs the Access token too", async () => {
  const r = await req("/api/login", { method: "POST", body: { password: PASSWORD } });
  cookie = r.headers.get("set-cookie").split(";")[0];
  const p = await req("/api/projects", { method: "POST", cookie, body: { kind: "empty", owner: "tester", repo: "acc", gitInit: false } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  session = p.data.project.session;

  const denied = openTerm(null);
  assert.equal(await outcome(denied), 403);
  const forged = openTerm(jwt({}, { key: other.privateKey }));
  assert.equal(await outcome(forged), 403);
  const ok = openTerm();
  assert.equal(await outcome(ok), "open");
  ok.close();
});

test("the server pings open sockets, and cuts off a client that stops answering", async () => {
  const ws = openTerm();
  assert.equal(await outcome(ws), "open");
  let pings = 0;
  ws.on("ping", () => pings++);
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(pings >= 2, `pings: ${pings}`);
  // Stop reading from the socket: no pong goes back, like a phone that went to sleep. While paused
  // the client can't see the close either, so look once it reads again.
  const closed = new Promise((resolve) => ws.on("close", () => resolve(true)));
  ws._socket.pause();
  await new Promise((r) => setTimeout(r, 3500));
  ws._socket.resume();
  assert.equal(await Promise.race([closed, new Promise((r) => setTimeout(() => r(false), 1500))]), true);
});

test("Access and the Tailscale allowlist can't both be on, and team needs aud", async () => {
  const both = await startServe({ CLAUDE_DECK_ALLOWED_TAILSCALE_USERS: "me@github" });
  assert.notEqual(both.code, 0);
  assert.match(both.out, /同時に使えません/);
  const half = await startServe({ CLAUDE_DECK_CF_ACCESS_AUD: "" });
  assert.notEqual(half.code, 0);
  assert.match(half.out, /両方入れてください/);
  const remoteCerts = await startServe({ CLAUDE_DECK_CF_ACCESS_CERTS_URL: "https://evil.example/certs" });
  assert.notEqual(remoteCerts.code, 0);
});

test("set-tunnel-token stores the token with mode 600 and refuses junk", () => {
  const token = "eyJhIjoiMTIzIiwidCI6ImFiYyIsInMiOiJ4eXoifQ" + "A".repeat(40);
  const bad = spawnSync(process.execPath, [cli, "set-tunnel-token", "--stdin"], { env, input: "hello\n", encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  // The dashboard's whole install command can be pasted; only the token is kept.
  const r = spawnSync(process.execPath, [cli, "set-tunnel-token", "--stdin"], {
    env,
    input: `sudo cloudflared service install ${token}\n`,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(dataDir, "cloudflared.env");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), `TUNNEL_TOKEN=${token}\n`);
  assert.ok(!r.stdout.includes(token), "the token is not printed");
});

test("doctor shows the tunnel checks", () => {
  const r = spawnSync(process.execPath, [cli, "doctor"], { env: { ...env, CLAUDE_DECK_ALLOWED_ORIGINS: "https://deck.example.com" }, encoding: "utf8" });
  assert.match(r.stdout, /OK  cloudflare-access: https:\/\/myteam\.cloudflareaccess\.com/);
  assert.match(r.stdout, /OK  tunnel-token:/);
  assert.match(r.stdout, /OK  allowedOrigins: https:\/\/deck\.example\.com/);
  assert.match(r.stdout, /cloudflared:/);
});
