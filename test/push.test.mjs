// Web Push end to end: a local https "push service" receives what claude-deck sends,
// and the test decrypts it with the subscriber's keys like a browser would.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const require = createRequire(import.meta.url);
const ece = require("http_ece");

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const hook = path.join(root, "dist", "hook.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-push-"));
const dataDir = path.join(tmp, "data");
const ghq = path.join(tmp, "ghq");
const socket = `deck-push-${process.pid}`;
const PASSWORD = "push test password";

// Fake claude: each input line is a turn (UserPromptSubmit, then Stop with the line as the reply).
const fakeClaude = path.join(tmp, "bin", "claude");
fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
fs.writeFileSync(
  fakeClaude,
  `#!/bin/bash
emit() { printf '%s' "$1" | ${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}; }
emit '{"hook_event_name":"SessionStart"}'
while IFS= read -r line; do
  emit '{"hook_event_name":"UserPromptSubmit"}'
  sleep 0.3
  emit "{\\"hook_event_name\\":\\"Stop\\",\\"last_assistant_message\\":\\"reply: $line\\"}"
done
`,
  { mode: 0o755 },
);

// Local push service with a self-signed certificate that only this test's server trusts.
const keyFile = path.join(tmp, "key.pem");
const certFile = path.join(tmp, "cert.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });

let pushStatus = 201;
const received = [];
const pushServer = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    received.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(pushStatus);
    res.end();
  });
});

// Subscriber keys, as a browser would create them.
const ecdh = crypto.createECDH("prime256v1");
ecdh.generateKeys();
const authSecret = crypto.randomBytes(16);
function decrypt(body) {
  return JSON.parse(ece.decrypt(body, { version: "aes128gcm", privateKey: ecdh, authSecret }).toString("utf8"));
}

let server;
let base;
let cookie;
let endpoint;
let project;

const env = {
  ...process.env,
  CLAUDE_DECK_DATA_DIR: dataDir,
  CLAUDE_DECK_GHQ_ROOT: ghq,
  CLAUDE_DECK_TMUX_SOCKET: socket,
  CLAUDE_DECK_CLAUDE_COMMAND: fakeClaude,
  CLAUDE_DECK_PORT: "0",
  // An empty Claude config: the usage summary must not read the real ~/.claude.
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude-config"),
  CLAUDE_DECK_PUSH_HOSTS: "localhost",
  NODE_EXTRA_CA_CERTS: certFile,
  SHELL: "/bin/bash",
};
delete env.CLAUDE_DECK_PASSWORD_HASH;
delete env.TMUX;
// web-push must reach the local push server directly.
for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) delete env[k];

async function req(p, { method = "GET", body } = {}) {
  const h = { Origin: base };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (cookie) h.Cookie = cookie;
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, data: ct.includes("json") ? await res.json() : await res.text(), headers: res.headers };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function stateOf() {
  return (await req("/api/projects")).data.projects.find((p) => p.id === project.id)?.state;
}

/** Sends one prompt and waits until the fake claude has finished the turn. */
async function turn(text) {
  const before = received.length;
  assert.equal((await req(`/api/sessions/${project.session}/send`, { method: "POST", body: { text, enter: true } })).status, 200);
  await waitFor(async () => String((await req(`/api/sessions/${project.session}/history?lines=50`)).data).includes(text), "the prompt to reach the pane");
  await waitFor(async () => (await stateOf()) === "waiting_input", "the turn to end");
  await sleep(700); // give a push time to arrive
  return received.slice(before);
}

before(async () => {
  await new Promise((r) => pushServer.listen(0, "127.0.0.1", r));
  endpoint = `https://localhost:${pushServer.address().port}/push/device-1`;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ pushCooldownSeconds: 0 }));
  execFileSync(process.execPath, [cli, "set-password", "--stdin"], { env, input: PASSWORD + "\n" });
  server = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stderr.on("data", (d) => (log += d));
  server.on("exit", (c, s) => { if (c !== null && c !== 0) console.error("SERVER EXIT", c, s, log); });
  base = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start: " + log)), 10000);
    server.stdout.on("data", (d) => {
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
  pushServer.close();
  try {
    execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sub = () => ({ endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: authSecret.toString("base64url") } });

test("push key is served and kept in a private file", async () => {
  const r = await req("/api/push");
  assert.equal(r.status, 200);
  assert.match(r.data.publicKey, /^[A-Za-z0-9_-]{80,}$/);
  assert.equal(fs.statSync(path.join(dataDir, "vapid.json")).mode & 0o777, 0o600);
});

test("subscriptions to unknown hosts, plain http or malformed ones are refused", async () => {
  for (const ep of ["https://evil.example/push", "http://localhost:1/push", "https://user:pw@localhost/push"]) {
    const r = await req("/api/push/subscribe", { method: "POST", body: { subscription: { ...sub(), endpoint: ep } } });
    assert.equal(r.status, 400, ep);
  }
  assert.equal((await req("/api/push/subscribe", { method: "POST", body: { subscription: { endpoint } } })).status, 400);
  assert.equal((await req("/api/push")).data.count, 0);
});

test("subscribe stores the device privately", async () => {
  const r = await req("/api/push/subscribe", { method: "POST", body: { subscription: sub() } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const st = await req(`/api/push?endpoint=${encodeURIComponent(endpoint)}`);
  assert.equal(st.data.subscribed, true);
  assert.equal(fs.statSync(path.join(dataDir, "push-subscriptions.json")).mode & 0o777, 0o600);
});

test("test notification arrives encrypted with a VAPID token", async () => {
  const before = received.length;
  assert.equal((await req("/api/push/test", { method: "POST", body: { endpoint } })).status, 200);
  const got = received.slice(before);
  assert.equal(got.length, 1);
  assert.equal(got[0].path, "/push/device-1");
  assert.match(got[0].headers.authorization, /^vapid t=.+, k=.+/);
  assert.equal(got[0].headers["content-encoding"], "aes128gcm");
  assert.equal(decrypt(got[0].body).body, "テスト通知です");
});

test("a new session does not notify, the end of a turn does", async () => {
  const before = received.length;
  const r = await req("/api/projects", { method: "POST", body: { kind: "empty", owner: "tester", repo: "pushdemo" } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  project = r.data.project;
  await waitFor(async () => (await stateOf()) === "waiting_input", "SessionStart");
  await sleep(500);
  assert.equal(received.length, before, "SessionStart must not notify");

  const got = await turn("hello");
  assert.equal(got.length, 1);
  const msg = decrypt(got[0].body);
  assert.equal(msg.title, "tester/pushdemo：入力待ち");
  assert.equal(msg.body, "reply: hello");
  assert.equal(msg.url, `/#/p/${encodeURIComponent("github.com/tester/pushdemo")}`);
});

test("no push while the session is on screen; push again once it is hidden", async () => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws/term?session=${project.session}`, { headers: { Origin: base, Cookie: cookie } });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ t: "v", v: true }));
  assert.equal((await turn("watched")).length, 0);

  ws.send(JSON.stringify({ t: "v", v: false }));
  await sleep(200);
  assert.equal((await turn("hidden")).length, 1);

  ws.send(JSON.stringify({ t: "v", v: true }));
  ws.close();
  await sleep(300);
  assert.equal((await turn("closed")).length, 1, "a closed tab no longer counts as watching");
});

test("an approval prompt notifies once", async () => {
  const token = fs.readFileSync(path.join(dataDir, "hook-token"), "utf8").trim();
  const hookPost = (body) =>
    fetch(`${base}/api/hook`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ session: project.session, ...body }) });
  const before = received.length;
  await hookPost({ event: "UserPromptSubmit" });
  await hookPost({ event: "PermissionRequest" });
  await hookPost({ event: "Notification", notificationType: "permission_prompt" });
  await sleep(700);
  const got = received.slice(before);
  assert.equal(got.length, 1);
  assert.equal(decrypt(got[0].body).title, "tester/pushdemo：承認待ち");
});

test("the usage limit gets its own message, not 入力待ち, and shows on the summary", async () => {
  const token = fs.readFileSync(path.join(dataDir, "hook-token"), "utf8").trim();
  const hookPost = (body) =>
    fetch(`${base}/api/hook`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ session: project.session, ...body }) });
  const before = received.length;
  await hookPost({ event: "UserPromptSubmit" });
  await hookPost({ event: "StopFailure", error: "rate_limit", message: "API Error: Rate limit reached" });
  // the same limit again (a retry) does not notify twice
  await hookPost({ event: "StopFailure", error: "rate_limit" });
  await sleep(700);
  const got = received.slice(before).map((r) => decrypt(r.body));
  assert.equal(got.length, 1);
  assert.equal(got[0].title, "tester/pushdemo：使用量の上限");
  assert.match(got[0].body, /リセットは \d+:\d\d ごろ/);
  const summary = await (await fetch(`${base}/api/usage/summary`, { headers: { Cookie: cookie, Origin: base } })).json();
  assert.ok(summary.limit && summary.limit.resetAt > Date.now(), "the summary says we are stopped");
  // a turn that finishes normally ends it
  await hookPost({ event: "UserPromptSubmit" });
  await hookPost({ event: "Stop" });
  const after = await (await fetch(`${base}/api/usage/summary`, { headers: { Cookie: cookie, Origin: base } })).json();
  assert.equal(after.limit, null);
});

test("work started from the idea app sends a notification that opens the project, only when asked", async () => {
  const start = (repo, extra) => req("/api/projects", { method: "POST", body: { kind: "plan", owner: "tester", repo, plan: "x", github: false, ...extra } });
  const opened = (from) => received.slice(from).map((r) => decrypt(r.body)).filter((p) => p.body.startsWith("作り始めました"));
  const before = received.length;
  assert.equal((await start("quiet", {})).status, 200);
  const r = await start("omikuji", { notify: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  for (let i = 0; i < 50 && !opened(before).length; i++) await new Promise((ok) => setTimeout(ok, 100));
  assert.deepEqual(opened(before).map((p) => [p.title, p.url]), [["omikuji", `/#/p/${encodeURIComponent(r.data.project.id)}`]]);
});

test("a subscription the push service says is gone is dropped", async () => {
  pushStatus = 410;
  assert.equal((await req("/api/push/test", { method: "POST", body: { endpoint } })).status, 502);
  pushStatus = 201;
  assert.equal((await req("/api/push")).data.count, 0);
});

test("unsubscribe removes the device", async () => {
  await req("/api/push/subscribe", { method: "POST", body: { subscription: sub() } });
  assert.equal((await req("/api/push")).data.count, 1);
  await req("/api/push/unsubscribe", { method: "POST", body: { endpoint } });
  assert.equal((await req("/api/push")).data.count, 0);
});
