// The shared browser: claude-deck starts it, lists tabs, and relays a tab's picture and the phone's
// taps/typing. A fake Chromium (test/fixtures/fake-chrome.mjs) stands in for the real one.
// Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const fakeChrome = path.join(root, "test", "fixtures", "fake-chrome.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-browser-"));
const chromeLog = path.join(tmp, "chrome.log");
const profile = path.join(tmp, "profile");
const PASSWORD = "a long enough password";
const PAGE = "AAAABBBBCCCCDDDDEEEEFFFF00001111";

async function freePort() {
  const s = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

let env;
let server;
let base;
let cookie;
let log = "";

function chromeEvents() {
  if (!fs.existsSync(chromeLog)) return [];
  return fs.readFileSync(chromeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

async function waitFor(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

before(async () => {
  env = {
    ...process.env,
    CLAUDE_DECK_DATA_DIR: path.join(tmp, "data"),
    CLAUDE_DECK_GHQ_ROOT: path.join(tmp, "ghq"),
    CLAUDE_DECK_TMUX_SOCKET: `deck-browser-${process.pid}`,
    CLAUDE_DECK_CLAUDE_COMMAND: "cat",
    CLAUDE_DECK_PORT: "0",
    CLAUDE_DECK_BROWSER: "1",
    CLAUDE_DECK_BROWSER_PORT: String(await freePort()),
    CLAUDE_DECK_BROWSER_COMMAND: fakeChrome,
    CLAUDE_DECK_BROWSER_PROFILE_DIR: profile,
    CLAUDE_DECK_BROWSER_ARGS: "--no-sandbox --lang=ja",
    FAKE_CHROME_LOG: chromeLog,
    SHELL: "/bin/bash",
  };
  delete env.CLAUDE_DECK_PASSWORD_HASH;
  delete env.CLAUDE_DECK_ALLOWED_TAILSCALE_USERS;
  delete env.TMUX;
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
  // the browser comes up in the background
  for (let i = 0; i < 100; i++) {
    const r = await (await api("/api/browser")).json();
    if (r.running) break;
    await new Promise((r) => setTimeout(r, 50));
  }
});

after(async () => {
  server?.kill("SIGTERM");
  await new Promise((r) => server?.once("exit", r));
  try {
    execFileSync("tmux", ["-L", env.CLAUDE_DECK_TMUX_SOCKET, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

const api = (p, { method = "GET", body, auth = true } = {}) =>
  fetch(base + p, {
    method,
    headers: { ...(auth ? { Cookie: cookie } : {}), Origin: base, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

function openTab(target = PAGE, headers = { Origin: base, Cookie: cookie }) {
  return new WebSocket(`${base.replace("http", "ws")}/ws/browser?target=${target}`, { headers });
}

test("starts Chromium on 127.0.0.1 with its own profile (mode 700)", () => {
  const start = chromeEvents().find((e) => e.argv);
  assert.ok(start, log);
  assert.ok(start.argv.includes(`--remote-debugging-port=${env.CLAUDE_DECK_BROWSER_PORT}`));
  assert.ok(start.argv.includes("--remote-debugging-address=127.0.0.1"));
  assert.ok(start.argv.includes(`--user-data-dir=${profile}`));
  assert.ok(start.argv.includes("--headless=new"));
  assert.ok(start.argv.includes("--no-sandbox") && start.argv.includes("--lang=ja"));
  assert.equal(fs.statSync(profile).mode & 0o777, 0o700);
});

test("lists tabs, and needs a login for that and for the tab socket", async () => {
  const r = await api("/api/browser");
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.running, true);
  assert.deepEqual(body.pages, [{ id: PAGE, title: "Example", url: "https://example.com/" }]);
  assert.equal((await api("/api/browser", { auth: false })).status, 401);
  const ws = openTab(PAGE, { Origin: base });
  const err = await new Promise((resolve) => ws.once("unexpected-response", (_req, res) => resolve(res.statusCode)));
  assert.equal(err, 403);
  const bad = openTab(PAGE, { Origin: "https://evil.example", Cookie: cookie });
  assert.equal(await new Promise((resolve) => bad.once("unexpected-response", (_req, res) => resolve(res.statusCode))), 403);
});

test("relays the picture to the phone and the phone's taps, typing and keys to the tab", async () => {
  const ws = openTab();
  const msgs = [];
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise((r) => ws.once("open", r));
  const frame = await waitFor(() => msgs.find((m) => m.t === "frame"), "frame");
  assert.equal(Buffer.from(frame.data, "base64").toString(), "fake-jpeg");
  assert.equal(frame.w, 1280);
  assert.equal(frame.h, 900);
  await waitFor(() => msgs.find((m) => m.t === "url" && m.url === "https://example.com/"), "url");
  await waitFor(() => chromeEvents().some((e) => e.method === "Page.screencastFrameAck" && e.params.sessionId === 7), "ack");

  ws.send(JSON.stringify({ t: "click", x: 100, y: 200 }));
  ws.send(JSON.stringify({ t: "scroll", x: 10, y: 10, dx: 0, dy: 300 }));
  ws.send(JSON.stringify({ t: "text", text: "たこ焼き" }));
  ws.send(JSON.stringify({ t: "key", key: "Enter" }));
  ws.send(JSON.stringify({ t: "key", key: "F12" }));
  ws.send(JSON.stringify({ t: "nav", url: "javascript:alert(1)" }));
  ws.send(JSON.stringify({ t: "nav", url: "file:///etc/passwd" }));
  ws.send(JSON.stringify({ t: "nav", url: "example.org/a" }));
  ws.send(JSON.stringify({ t: "click", x: "1", y: null }));
  const navs = () => chromeEvents().filter((e) => e.method === "Page.navigate");
  await waitFor(() => navs().length > 0, "navigate");
  await waitFor(() => msgs.filter((m) => m.t === "error").length === 2, "two refusals");
  const ev = chromeEvents().filter((e) => e.target === PAGE);
  const mouse = ev.filter((e) => e.method === "Input.dispatchMouseEvent");
  assert.deepEqual(
    mouse.map((e) => [e.params.type, e.params.x, e.params.y]),
    [
      ["mouseMoved", 100, 200],
      ["mousePressed", 100, 200],
      ["mouseReleased", 100, 200],
      ["mouseWheel", 10, 10],
    ],
  );
  assert.equal(mouse[3].params.deltaY, 300);
  assert.deepEqual(ev.filter((e) => e.method === "Input.insertText").map((e) => e.params.text), ["たこ焼き"]);
  const keys = ev.filter((e) => e.method === "Input.dispatchKeyEvent");
  assert.deepEqual(keys.map((e) => [e.params.type, e.params.key]), [["keyDown", "Enter"], ["keyUp", "Enter"]]);
  assert.deepEqual(navs().map((e) => e.params.url), ["https://example.org/a"]);
  ws.close();
  await waitFor(() => chromeEvents().some((e) => e.method === "Page.stopScreencast"), "stop screencast");
});

test("opens a new tab only for web addresses", async () => {
  assert.equal((await api("/api/browser/pages", { method: "POST", body: { url: "file:///etc/passwd" } })).status, 400);
  assert.equal((await api("/api/browser/pages", { method: "POST", body: { url: "chrome://settings" } })).status, 400);
  const r = await api("/api/browser/pages", { method: "POST", body: { url: "https://example.com/?q=a&b=c" } });
  assert.equal(r.status, 200);
  const { page } = await r.json();
  assert.equal(page.url, "https://example.com/?q=a&b=c");
  assert.deepEqual(chromeEvents().filter((e) => "newPage" in e).map((e) => e.newPage), ["https://example.com/?q=a&b=c"]);
});

test("unknown tab ids fall back to the first tab, and bad ones never reach DevTools", async () => {
  const ws = openTab("../../json/version");
  const msgs = [];
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  await waitFor(() => msgs.find((m) => m.t === "frame"), "frame on first tab");
  ws.close();
});

test("restarts Chromium if it dies", async () => {
  const first = chromeEvents().filter((e) => e.argv);
  process.kill(first[first.length - 1].pid, "SIGKILL");
  await waitFor(() => chromeEvents().filter((e) => e.argv).length > first.length, "restart", 8000);
  assert.match(log, /browser: exited/);
});

test("doctor finds Playwright's Chromium and prints the Playwright MCP command", () => {
  const cache = path.join(tmp, "pw");
  for (const v of ["900", "1260"]) {
    const exe = path.join(cache, `chromium-${v}`, "chrome-linux64", "chrome");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
  }
  const r = spawnSync(process.execPath, [cli, "doctor"], {
    env: { ...env, CLAUDE_DECK_BROWSER_COMMAND: "auto", PLAYWRIGHT_BROWSERS_PATH: cache, PATH: "/usr/bin:/bin" },
    encoding: "utf8",
  });
  assert.match(r.stdout, new RegExp(`OK  browser: .*chromium-1260/chrome-linux64/chrome`));
  assert.match(r.stdout, new RegExp(`--cdp-endpoint http://127\\.0\\.0\\.1:${env.CLAUDE_DECK_BROWSER_PORT}`));
});

test("with the browser off, the API says so and the tab socket is refused", async () => {
  const offEnv = { ...env, CLAUDE_DECK_BROWSER: "0", CLAUDE_DECK_TMUX_SOCKET: `${env.CLAUDE_DECK_TMUX_SOCKET}-off` };
  const off = spawn(process.execPath, [cli, "serve"], { env: offEnv, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const offBase = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("off server did not start")), 10000);
      off.stdout.on("data", (d) => {
        const m = String(d).match(/listening on (http:\/\/\S+)/);
        if (m) {
          clearTimeout(t);
          resolve(m[1]);
        }
      });
    });
    const res = await fetch(offBase + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: offBase },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const c = res.headers.get("set-cookie").split(";")[0];
    const info = await (await fetch(offBase + "/api/browser", { headers: { Cookie: c } })).json();
    assert.deepEqual(info, { enabled: false, running: false, pages: [] });
    const ws = new WebSocket(`${offBase.replace("http", "ws")}/ws/browser`, { headers: { Origin: offBase, Cookie: c } });
    assert.equal(await new Promise((resolve) => ws.once("unexpected-response", (_req, r) => resolve(r.statusCode))), 403);
  } finally {
    off.kill("SIGTERM");
  }
});
