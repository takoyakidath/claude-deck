// End-to-end test against a real tmux, with a fake `claude` that fires the real hook script.
// Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const hook = path.join(root, "dist", "hook.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-test-"));
const dataDir = path.join(tmp, "data");
const ghq = path.join(tmp, "ghq");
const claudeDir = path.join(tmp, "claude-config");
const socket = `deck-test-${process.pid}`;
const PASSWORD = "correct horse battery";

// Fake Claude Code: reports SessionStart, then for each line reports UserPromptSubmit, echoes, reports Stop.
const fakeClaude = path.join(tmp, "bin", "claude");
fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
fs.writeFileSync(
  fakeClaude,
  `#!/bin/bash
emit() { printf '%s' "$1" | ${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}; }
echo "FAKE CLAUDE READY args=$*"
emit '{"hook_event_name":"SessionStart"}'
while IFS= read -r line; do
  emit '{"hook_event_name":"UserPromptSubmit"}'
  sleep 1
  # ESC shown as the text "ESC", so escape sequences typed in show up as text and are not run.
  echo "got: \${line//\$'\\e'/ESC}"
  emit "{\\"hook_event_name\\":\\"Stop\\",\\"last_assistant_message\\":\\"done: $line\\"}"
done
`,
  { mode: 0o755 },
);

// Fake gh: own repositories, one organization and its repositories.
fs.writeFileSync(
  path.join(tmp, "bin", "gh"),
  `#!/bin/bash
case "$*" in
  "api user/orgs --jq .[].login") echo team ;;
  "repo list team "*) echo '[{"nameWithOwner":"team/shared","description":"org repo","pushedAt":"2026-12-25T00:00:00Z","isPrivate":true}]' ;;
  "repo list --limit "*) echo '[{"nameWithOwner":"me/old","description":"","pushedAt":"2026-01-01T00:00:00Z","isPrivate":false},{"nameWithOwner":"me/have","description":"cloned already","pushedAt":"2026-06-01T00:00:00Z","isPrivate":false},{"nameWithOwner":"bad name!","pushedAt":"2026-01-01T00:00:00Z"}]' ;;
  "repo create tester/taken "*) echo "Name already exists on this account" >&2; exit 1 ;;
  "repo create tester/from-plan --private --source . --remote origin") git remote add origin https://github.com/tester/from-plan.git ;;
  *) exit 1 ;;
esac
`,
  { mode: 0o755 },
);

const env = {
  ...process.env,
  PATH: `${path.join(tmp, "bin")}:${process.env.PATH}`,
  CLAUDE_DECK_DATA_DIR: dataDir,
  CLAUDE_DECK_GHQ_ROOT: ghq,
  CLAUDE_DECK_TMUX_SOCKET: socket,
  CLAUDE_DECK_CLAUDE_COMMAND: fakeClaude,
  // Same fake under another name: the start line shows which agent and arguments were used.
  CLAUDE_DECK_CODEX_COMMAND: `${fakeClaude} CODEX`,
  CLAUDE_DECK_PORT: "0",
  CLAUDE_DECK_DEFAULT_OWNER: "tester",
  CLAUDE_CONFIG_DIR: claudeDir,
  SHELL: "/bin/bash",
};
delete env.CLAUDE_DECK_PASSWORD_HASH;
delete env.TMUX;

let server;
let base;
let cookie;

function run(args, input) {
  return execFileSync(process.execPath, [cli, ...args], { env, input, encoding: "utf8" });
}

async function req(p, { method = "GET", body, auth = true, origin = true, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (auth && cookie) h.Cookie = cookie;
  if (origin) h.Origin = base;
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, data: ct.includes("json") ? await res.json() : await res.text() };
}

async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
  run(["set-password", "--stdin"], PASSWORD + "\n");
  server = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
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
});

after(async () => {
  server?.kill("SIGTERM");
  try {
    execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("secret files are private", () => {
  for (const f of ["auth.json", "hook-token"]) {
    const mode = fs.statSync(path.join(dataDir, f)).mode & 0o777;
    assert.equal(mode, 0o600, f);
  }
  const auth = fs.readFileSync(path.join(dataDir, "auth.json"), "utf8");
  assert.ok(!auth.includes(PASSWORD), "password must not be stored in clear");
});

test("refuses to start without a password", () => {
  const empty = fs.mkdtempSync(path.join(tmp, "nopw-"));
  assert.throws(() => execFileSync(process.execPath, [cli, "serve"], { env: { ...env, CLAUDE_DECK_DATA_DIR: empty }, stdio: "pipe", timeout: 5000 }));
});

test("refuses a non-loopback bind unless allowed", () => {
  assert.throws(() => execFileSync(process.execPath, [cli, "serve"], { env: { ...env, CLAUDE_DECK_HOST: "0.0.0.0" }, stdio: "pipe", timeout: 5000 }));
});

test("auth: API needs login, wrong password fails, right one sets cookie", async () => {
  assert.equal((await req("/api/projects", { auth: false })).status, 401);
  assert.equal((await req("/api/login", { method: "POST", body: { password: "nope" }, auth: false })).status, 401);
  const r = await req("/api/login", { method: "POST", body: { password: PASSWORD }, auth: false });
  assert.equal(r.status, 200);
  const set = r.headers.get("set-cookie");
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  cookie = set.split(";")[0];
  assert.equal((await req("/api/projects")).status, 200);
});

test("state-changing calls need a same-origin Origin header", async () => {
  const r = await req("/api/projects", { method: "POST", body: { kind: "empty", repo: "x" }, origin: false });
  assert.equal(r.status, 403);
  const r2 = await req("/api/projects", { method: "POST", body: { kind: "empty", repo: "x" }, headers: { Origin: "https://evil.example" }, origin: false });
  assert.equal(r2.status, 403);
});

test("clone refuses dangerous URLs", async () => {
  for (const url of ["ext::sh -c touch% /tmp/pwned", "file:///etc", "--upload-pack=touch /tmp/x", "https://github.com/../x"]) {
    const r = await req("/api/projects", { method: "POST", body: { kind: "clone", url } });
    assert.equal(r.status, 400, url);
  }
});

let project;
test("create an empty project starts a tmux session running claude", async () => {
  const r = await req("/api/projects", { method: "POST", body: { kind: "empty", owner: "tester", repo: "demo", gitInit: true } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  project = r.data.project;
  assert.equal(project.id, "github.com/tester/demo");
  assert.ok(fs.existsSync(path.join(ghq, "github.com", "tester", "demo", ".git")));
  execFileSync("tmux", ["-L", socket, "has-session", "-t", `=${project.session}`]);
  const st = await waitFor(async () => {
    const list = (await req("/api/projects")).data.projects;
    const p = list.find((x) => x.id === project.id);
    return p && p.state === "waiting_input" && p.stateSource === "hook" ? p : null;
  }, "waiting_input from SessionStart hook");
  assert.equal(st.state, "waiting_input");
});

test("bad names and duplicates are refused", async () => {
  assert.equal((await req("/api/projects", { method: "POST", body: { kind: "empty", owner: "tester", repo: "../x" } })).status, 400);
  assert.equal((await req("/api/projects", { method: "POST", body: { kind: "empty", owner: "tester", repo: "demo" } })).status, 400);
});

test("start from a plan: folder, KIKAKU.md, origin and claude's first prompt; a failure leaves nothing", async () => {
  const start = (body) => req("/api/projects", { method: "POST", body: { kind: "plan", owner: "tester", github: true, ...body } });
  const dir = (repo) => path.join(ghq, "github.com", "tester", repo);
  assert.equal((await start({ repo: "from-plan", plan: "  " })).status, 400);
  assert.equal((await start({ repo: "--public", plan: "x" })).status, 400);
  const taken = await start({ repo: "taken", plan: "x" });
  assert.equal(taken.status, 400);
  assert.match(taken.data.error, /already exists/);
  assert.equal(fs.existsSync(dir("taken")), false);

  const plan = "# 企画 $(touch pwned) 'quote'";
  const r = await start({ repo: "from-plan", plan });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(fs.readFileSync(path.join(dir("from-plan"), "KIKAKU.md"), "utf8"), plan + "\n");
  assert.equal(execFileSync("git", ["remote", "get-url", "origin"], { cwd: dir("from-plan"), encoding: "utf8" }).trim(), "https://github.com/tester/from-plan.git");
  await waitFor(async () => {
    const t = (await req(`/api/sessions/${r.data.session}/history`)).data;
    return /args=KIKAKU\.md がこの/.test(typeof t === "string" ? t : JSON.stringify(t));
  }, "the first prompt");
  assert.equal(fs.existsSync(path.join(dir("from-plan"), "pwned")), false);
  assert.equal((await req(`/api/sessions/${r.data.session}`, { method: "DELETE", body: { confirm: r.data.session } })).status, 200);
});

test("an open approval prompt stays known while other tools finish", async () => {
  const token = fs.readFileSync(path.join(dataDir, "hook-token"), "utf8").trim();
  const hook = (body) => req("/api/hook", { method: "POST", body: { session: project.session, ...body }, headers: { Authorization: `Bearer ${token}` } });
  const view = async () => (await req("/api/projects")).data.projects.find((x) => x.id === project.id);
  await hook({ event: "UserPromptSubmit" });
  await hook({ event: "PermissionRequest" });
  assert.equal((await view()).asking, true);
  // a subagent's tool finishes while the prompt is open: the state says working, the prompt is still there
  await hook({ event: "PostToolUse" });
  const v = await view();
  assert.equal(v.state, "working");
  assert.equal(v.asking, true);
  // the turn ends: no prompt any more
  await hook({ event: "Stop" });
  assert.equal((await view()).asking, false);
  // answering from the deck also ends it
  await hook({ event: "UserPromptSubmit" });
  await hook({ event: "Notification", notificationType: "permission_prompt" });
  assert.equal((await view()).asking, true);
  assert.equal((await req(`/api/sessions/${project.session}/send`, { method: "POST", body: { text: "", enter: true } })).status, 200);
  assert.equal((await view()).asking, false);
  await hook({ event: "Stop" });
});

test("hook endpoint needs the hook token", async () => {
  const r = await req("/api/hook", { method: "POST", body: { session: project.session, event: "Stop" }, headers: { Authorization: "Bearer wrong" } });
  assert.equal(r.status, 401);
});

test("terminal websocket attaches and shows the session", async () => {
  // no cookie -> refused
  await assert.rejects(
    new Promise((resolve, reject) => {
      const w = new WebSocket(`${base.replace("http", "ws")}/ws/term?session=${project.session}`, { headers: { Origin: base } });
      w.on("open", resolve);
      w.on("error", reject);
    }),
  );
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws/term?session=${project.session}&cols=100&rows=30`, {
    headers: { Origin: base, Cookie: cookie },
  });
  let out = "";
  ws.on("message", (d) => (out += d.toString()));
  await new Promise((r, j) => (ws.on("open", r), ws.on("error", j)));
  await waitFor(async () => out.includes("FAKE CLAUDE READY"), "terminal output");
  ws.send(JSON.stringify({ t: "r", c: 120, r: 40 }));
  // typing through the terminal reaches the program
  ws.send(JSON.stringify({ t: "i", d: "typed-in-terminal\r" }));
  await waitFor(async () => out.includes("got: typed-in-terminal"), "echo of terminal input");
  ws.close();
});

test("dragging scrolls tmux's history; typing returns to the live screen first", async () => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws/term?session=${project.session}&cols=100&rows=30`, {
    headers: { Origin: base, Cookie: cookie },
  });
  let out = "";
  const control = [];
  ws.on("message", (d, isBinary) => (isBinary ? control.push(JSON.parse(d.toString())) : (out += d.toString())));
  await new Promise((r, j) => (ws.on("open", r), ws.on("error", j)));
  // Fill tmux's history without waiting on the fake claude (it takes a second per line).
  const pane = execFileSync("tmux", ["-L", socket, "display-message", "-p", "-t", `=${project.session}:`, "#{pane_tty}"], { encoding: "utf8" }).trim();
  fs.writeFileSync(pane, Array.from({ length: 80 }, (_, i) => `history-${i}`).join("\r\n") + "\r\n");
  await waitFor(async () => out.includes("history-79"), "history to fill");
  const inMode = () =>
    execFileSync("tmux", ["-L", socket, "display-message", "-p", "-t", `=${project.session}:`, "#{pane_in_mode}"], { encoding: "utf8" }).trim();

  ws.send(JSON.stringify({ t: "s", n: 20 }));
  await waitFor(async () => control.length >= 1, "scroll answer");
  assert.deepEqual(control.at(-1), { t: "scrolled", back: true });
  assert.equal(inMode(), "1");
  // back down past the bottom leaves copy mode
  ws.send(JSON.stringify({ t: "s", n: -50 }));
  await waitFor(async () => control.length >= 2, "scroll answer");
  assert.deepEqual(control.at(-1), { t: "scrolled", back: false });
  assert.equal(inMode(), "0");

  // a key typed while scrolled back reaches the program, not copy mode
  ws.send(JSON.stringify({ t: "s", n: 10 }));
  ws.send(JSON.stringify({ t: "i", d: "after-scroll\r" }));
  await waitFor(async () => out.includes("got: after-scroll"), "input after scrolling");
  assert.equal(inMode(), "0");

  // "↓ 最新へ" leaves at once
  ws.send(JSON.stringify({ t: "s", n: 10 }));
  ws.send(JSON.stringify({ t: "s", n: -10000 }));
  await waitFor(async () => control.length >= 5, "scroll answers");
  assert.deepEqual(control.at(-1), { t: "scrolled", back: false });
  assert.equal(inMode(), "0");
  ws.close();
});

test("a full-screen program with the mouse on gets wheel events instead of copy mode", async () => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws/term?session=${project.session}&cols=100&rows=30`, {
    headers: { Origin: base, Cookie: cookie },
  });
  let out = "";
  const control = [];
  ws.on("message", (d, isBinary) => (isBinary ? control.push(JSON.parse(d.toString())) : (out += d.toString())));
  await new Promise((r, j) => (ws.on("open", r), ws.on("error", j)));
  const fmt = (f) => execFileSync("tmux", ["-L", socket, "display-message", "-p", "-t", `=${project.session}:`, f], { encoding: "utf8" }).trim();
  // What Claude Code's full-screen mode does: alternate screen plus SGR mouse reporting.
  const pane = fmt("#{pane_tty}");
  fs.writeFileSync(pane, "\x1b[?1049h\x1b[?1000h\x1b[?1006h");
  await waitFor(async () => fmt("#{alternate_on} #{mouse_sgr_flag}") === "1 1", "full-screen modes");
  try {
    ws.send(JSON.stringify({ t: "s", n: 7 })); // 2 wheel steps up, 1 line kept for later
    await waitFor(async () => control.length >= 1, "scroll answer");
    assert.deepEqual(control.at(-1), { t: "scrolled", back: false });
    assert.equal(fmt("#{pane_in_mode}"), "0", "no copy mode");
    ws.send(JSON.stringify({ t: "s", n: -1 })); // with the kept line: 0 steps
    ws.send(JSON.stringify({ t: "s", n: -3 })); // 1 step down
    await waitFor(async () => control.length >= 3, "scroll answers");
    ws.send(JSON.stringify({ t: "i", d: "\r" }));
    // The fake reads a line: the wheel events arrive as its input, in order.
    await waitFor(async () => /got: ESC\[<64;\d+;\d+MESC\[<64;\d+;\d+MESC\[<65;\d+;\d+M/.test(out), "wheel events reach the program");
  } finally {
    fs.writeFileSync(pane, "\x1b[?1006l\x1b[?1000l\x1b[?1049l");
    ws.close();
  }
});

test("composer text is pasted and submitted; Stop hook updates state and last message", async () => {
  const r = await req(`/api/sessions/${project.session}/send`, { method: "POST", body: { text: "こんにちは", enter: true } });
  assert.equal(r.status, 200);
  const p = await waitFor(async () => {
    const list = (await req("/api/projects")).data.projects;
    const x = list.find((y) => y.id === project.id);
    return x && x.lastMessage === "done: こんにちは" ? x : null;
  }, "Stop hook with last message");
  assert.equal(p.state, "waiting_input");
  const hist = await req(`/api/sessions/${project.session}/history?lines=200`);
  assert.match(hist.data, /got: こんにちは/);
});

test("project info reports Claude history by path", async () => {
  const enc = path.join(ghq, "github.com", "tester", "demo").replace(/[^A-Za-z0-9]/g, "-");
  fs.mkdirSync(path.join(claudeDir, "projects", enc), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, "projects", enc, "abc.jsonl"), "{}\n");
  const r = await req(`/api/projects/info?id=${encodeURIComponent(project.id)}`);
  assert.equal(r.data.hasHistory, true);
});

test("kill needs confirmation, then removes the session; reopen uses --continue", async () => {
  assert.equal((await req(`/api/sessions/${project.session}`, { method: "DELETE", body: {} })).status, 400);
  assert.equal((await req(`/api/sessions/${project.session}`, { method: "DELETE", body: { confirm: project.session } })).status, 200);
  assert.throws(() => execFileSync("tmux", ["-L", socket, "has-session", "-t", `=${project.session}`], { stdio: "ignore" }));
  const list = (await req("/api/projects")).data.projects;
  assert.equal(list.find((x) => x.id === project.id).state, "none");

  const r = await req("/api/sessions", { method: "POST", body: { project: project.id, mode: "continue" } });
  assert.equal(r.status, 200);
  const hist = await waitFor(async () => {
    const h = await req(`/api/sessions/${project.session}/history?lines=50`);
    return /FAKE CLAUDE READY args=--continue/.test(h.data) ? h : null;
  }, "claude --continue");
  assert.ok(hist);
});

test("a project can be started with Codex, and remembers it", async () => {
  const kill = () => req(`/api/sessions/${project.session}`, { method: "DELETE", body: { confirm: project.session } });
  assert.equal((await kill()).status, 200);
  assert.equal((await req("/api/sessions", { method: "POST", body: { project: project.id, mode: "new", agent: "codex" } })).status, 200);
  await waitFor(async () => /FAKE CLAUDE READY args=CODEX\s*$/m.test((await req(`/api/sessions/${project.session}/history?lines=50`)).data), "codex start");
  assert.equal((await req("/api/projects")).data.projects.find((x) => x.id === project.id).agent, "codex");

  assert.equal((await kill()).status, 200);
  assert.equal((await req("/api/sessions", { method: "POST", body: { project: project.id, mode: "continue", agent: "codex" } })).status, 200);
  await waitFor(async () => /FAKE CLAUDE READY args=CODEX resume --last/.test((await req(`/api/sessions/${project.session}/history?lines=50`)).data), "codex resume --last");

  // back to Claude Code; an unknown agent name counts as Claude
  assert.equal((await kill()).status, 200);
  assert.equal((await req("/api/sessions", { method: "POST", body: { project: project.id, mode: "continue", agent: "other" } })).status, 200);
  await waitFor(async () => /FAKE CLAUDE READY args=--continue/.test((await req(`/api/sessions/${project.session}/history?lines=50`)).data), "claude --continue");
  assert.equal((await req("/api/projects")).data.projects.find((x) => x.id === project.id).agent, "claude");
});

test("Claude exiting leaves a shell and shows as stopped", async () => {
  execFileSync("tmux", ["-L", socket, "send-keys", "-t", `=${project.session}:`, "C-d"]);
  await waitFor(async () => {
    const list = (await req("/api/projects")).data.projects;
    return list.find((x) => x.id === project.id)?.state === "shell";
  }, "shell state");
});

test("install-hooks merges into existing settings and uninstall removes only ours", () => {
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsFile = path.join(claudeDir, "settings.json");
  const original = {
    model: "opus",
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
  };
  fs.writeFileSync(settingsFile, JSON.stringify(original));
  run(["install-hooks"]);
  run(["install-hooks"]); // idempotent
  const s = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.equal(s.model, "opus");
  assert.equal(s.hooks.Stop.length, 2);
  assert.equal(s.hooks.Stop[0].hooks[0].command, "echo mine");
  assert.match(s.hooks.Stop[1].hooks[0].command, /claude-deck-hook/);
  assert.equal(s.hooks.UserPromptSubmit.length, 1);
  const backups = fs.readdirSync(claudeDir).filter((f) => f.startsWith("settings.json.bak-claude-deck-"));
  assert.ok(backups.length >= 1);
  run(["uninstall-hooks"]);
  const after = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.deepEqual(after, original);
});

test("the installed hook command is silent and exits 0 outside claude-deck sessions", () => {
  const s = JSON.parse(run(["install-hooks", "--dry-run"]));
  const cmd = s.hooks.Stop.at(-1).hooks[0].command;
  const outEnv = { ...env };
  delete outEnv.CLAUDE_DECK_SESSION;
  const out = execFileSync("bash", ["-c", cmd], { env: outEnv, input: '{"hook_event_name":"Stop"}', encoding: "utf8" });
  assert.equal(out, "");
  // inside a session but server unreachable: still silent, still 0
  const out2 = execFileSync("bash", ["-c", cmd], {
    env: { ...outEnv, CLAUDE_DECK_SESSION: "x", CLAUDE_DECK_URL: "http://127.0.0.1:9" },
    input: '{"hook_event_name":"Stop"}',
    encoding: "utf8",
  });
  assert.equal(out2, "");
});

test("the status line saves the plan's limits for the usage screen and prints them", async () => {
  const s = JSON.parse(run(["install-hooks", "--dry-run"]));
  assert.equal(s.statusLine.type, "command");
  const cmd = s.statusLine.command;
  const resets = Math.floor(Date.now() / 1000) + 3600;
  const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 23.4, resets_at: resets }, seven_day: { used_percentage: 41, resets_at: resets + 86400 } } });
  const out = execFileSync("bash", ["-c", cmd], { env, input, encoding: "utf8" });
  assert.equal(out, "5h 23% · 週 41%");
  const mode = fs.statSync(path.join(dataDir, "rate-limits.json")).mode & 0o777;
  assert.equal(mode, 0o600);
  const r = await req("/api/usage/summary");
  assert.equal(r.data.rateLimits.fiveHour.used, 23.4);
  assert.equal(r.data.rateLimits.fiveHour.resetsAt, resets * 1000);
  assert.equal((await req("/api/usage")).data.rateLimits.sevenDay.used, 41);

  // no rate_limits (API key, or before the first reply): prints nothing, keeps the last ones
  assert.equal(execFileSync("bash", ["-c", cmd], { env, input: '{"model":{}}', encoding: "utf8" }), "");
  assert.equal(execFileSync("bash", ["-c", cmd], { env, input: "not json", encoding: "utf8" }), "");
  assert.equal((await req("/api/usage/summary")).data.rateLimits.fiveHour.used, 23.4);

  // a window whose reset has passed is not shown
  const past = Math.floor(Date.now() / 1000) - 10;
  execFileSync("bash", ["-c", cmd], { env, input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 90, resets_at: past }, seven_day: { used_percentage: 50, resets_at: resets } } }), encoding: "utf8" });
  const after = (await req("/api/usage/summary")).data.rateLimits;
  assert.equal(after.fiveHour, null);
  assert.equal(after.sevenDay.used, 50);
});

test("install-hooks leaves the user's own status line alone", () => {
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsFile = path.join(claudeDir, "settings.json");
  const mine = { statusLine: { type: "command", command: "echo mine" } };
  fs.writeFileSync(settingsFile, JSON.stringify(mine));
  run(["install-hooks"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")).statusLine, mine.statusLine);
  run(["uninstall-hooks"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), mine);
  fs.rmSync(settingsFile);
});

test("clone suggests GitHub repositories: own first, then organizations', marking cloned ones", async () => {
  fs.mkdirSync(path.join(ghq, "github.com", "me", "have"), { recursive: true });
  const r = await req("/api/repos/suggest");
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.data.repos.map((x) => [x.name, x.cloned, x.private]),
    [
      ["me/have", true, false],
      ["me/old", false, false],
      ["team/shared", false, true],
    ],
  );
  assert.equal((await req("/api/repos/suggest", { auth: false })).status, 401);
});

test("images from the phone go into the project, ignored by git; changes and canned phrases", async () => {
  const proj = path.join(ghq, "github.com", "me", "imgs");
  fs.mkdirSync(proj, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: proj });
  fs.writeFileSync(path.join(proj, "a.txt"), "one\ntwo\n");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: proj });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: proj });

  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const up = await fetch(`${base}/api/upload?id=github.com/me/imgs`, { method: "POST", headers: { Cookie: cookie, Origin: base, "Content-Type": "image/png" }, body: png });
  const { path: rel } = await up.json();
  assert.match(rel, /^\.claude-deck-uploads\/\d{8}-\d{6}-[0-9a-f]{6}\.png$/);
  assert.deepEqual(fs.readFileSync(path.join(proj, rel)), png);
  assert.match(fs.readFileSync(path.join(proj, ".git", "info", "exclude"), "utf8"), /^\/\.claude-deck-uploads\/$/m);
  const bad = await fetch(`${base}/api/upload?id=github.com/me/imgs`, { method: "POST", headers: { Cookie: cookie, Origin: base, "Content-Type": "text/html" }, body: "<b>" });
  assert.equal(bad.status, 400);
  const noOrigin = await fetch(`${base}/api/upload?id=github.com/me/imgs`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "image/png" }, body: png });
  assert.equal(noOrigin.status, 403);
  assert.equal((await fetch(`${base}/api/upload?id=../../x`, { method: "POST", headers: { Cookie: cookie, Origin: base, "Content-Type": "image/png" }, body: png })).status, 404);

  // changes: the upload folder is not listed; an edit and a new file are
  fs.writeFileSync(path.join(proj, "a.txt"), "one\nTWO\n");
  fs.writeFileSync(path.join(proj, "new.md"), "hello\n");
  const ch = (await req("/api/changes?id=github.com/me/imgs")).data;
  assert.equal(ch.git, true);
  const by = Object.fromEntries(ch.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(by).sort(), ["a.txt", "new.md"]);
  assert.equal(by["a.txt"].added, 1);
  assert.equal(by["a.txt"].removed, 1);
  assert.match(by["a.txt"].diff, /^-two$/m);
  assert.match(by["a.txt"].diff, /^\+TWO$/m);
  assert.equal(by["new.md"].status, "??");
  assert.equal(by["new.md"].diff, "+hello");

  // canned phrases: defaults, then saved and cleaned
  assert.ok((await req("/api/templates")).data.templates.includes("続けて"));
  const put = await req("/api/templates", { method: "PUT", body: { templates: [" a ", "", 3, "b"] } });
  assert.deepEqual(put.data.templates, ["a", "b"]);
  assert.deepEqual((await req("/api/templates")).data.templates, ["a", "b"]);
});
