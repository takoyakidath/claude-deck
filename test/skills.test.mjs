// The Skill list: which Claude Code skills a project can call with /name.
// Run with: npm test (builds dist/ first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cli = path.join(root, "dist", "cli.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-skills-"));
const dataDir = path.join(tmp, "data");
const ghq = path.join(tmp, "ghq");
const config = path.join(tmp, "claude-config");
const project = path.join(ghq, "github.com", "tester", "app");
const PASSWORD = "a long enough password";

const env = {
  ...process.env,
  CLAUDE_DECK_DATA_DIR: dataDir,
  CLAUDE_DECK_GHQ_ROOT: ghq,
  CLAUDE_DECK_TMUX_SOCKET: `deck-skills-${process.pid}`,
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

before(async () => {
  // personal
  write(path.join(config, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: 個人のレビュー\nargument-hint: \"[PR 番号]\"\n---\n本文\n");
  write(path.join(config, "skills", "secret", "SKILL.md"), "---\ndescription: hidden\nuser-invocable: false\n---\n");
  write(path.join(config, "commands", "old.md"), "---\ndescription: 古い形のコマンド\n---\n");
  write(path.join(config, "skills", "nofront", "SKILL.md"), "front matter なし\n");
  // project: "review" loses to the personal one, "deploy" is a skill and a command (skill wins)
  write(path.join(project, ".claude", "skills", "review", "SKILL.md"), "---\ndescription: プロジェクトのレビュー\n---\n");
  write(path.join(project, ".claude", "skills", "deploy", "SKILL.md"), "---\ndescription: >\n  本番に出す。\n  手順つき。\n---\n");
  write(path.join(project, ".claude", "commands", "deploy.md"), "---\ndescription: 古い deploy\n---\n");
  write(path.join(project, ".claude", "skills", "not-a-dir"), "file, not a skill folder");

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

test("lists personal and project skills with the same precedence as Claude Code", async () => {
  const res = await get("/api/skills?id=github.com/tester/app");
  assert.equal(res.status, 200);
  const { skills } = await res.json();
  const by = Object.fromEntries(skills.map((s) => [s.name, s]));
  assert.deepEqual(Object.keys(by).sort(), ["deploy", "nofront", "old", "review"]);
  assert.equal(by.review.source, "personal");
  assert.equal(by.review.description, "個人のレビュー");
  assert.equal(by.review.argumentHint, "[PR 番号]");
  assert.equal(by.deploy.kind, "skill");
  assert.equal(by.deploy.description, "本番に出す。 手順つき。");
  assert.equal(by.old.kind, "command");
  assert.equal(by.nofront.description, "");
  assert.equal(by.secret, undefined, "user-invocable: false is hidden");
});

test("needs a login and a real project", async () => {
  assert.equal((await get("/api/skills?id=github.com/tester/app", false)).status, 401);
  assert.equal((await get("/api/skills?id=github.com/tester/none")).status, 404);
  assert.equal((await get("/api/skills?id=../../etc")).status, 404);
});

test("a project with no skills of its own still shows the personal ones", async () => {
  fs.mkdirSync(path.join(ghq, "github.com", "tester", "empty"), { recursive: true });
  const { skills } = await (await get("/api/skills?id=github.com/tester/empty")).json();
  assert.deepEqual(skills.map((s) => s.name).sort(), ["nofront", "old", "review"]);
});

test("tells the phone whether the Codex plugin for Claude Code is installed", async () => {
  const state = async () => (await (await get("/api/skills?id=github.com/tester/app")).json()).codexPlugin;
  const pluginsDir = path.join(config, "plugins");
  const installed = path.join(pluginsDir, "installed_plugins.json");
  const settings = path.join(config, "settings.json");
  const hadSettings = fs.existsSync(settings) ? fs.readFileSync(settings, "utf8") : null;
  try {
    assert.equal(await state(), "missing");
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(installed, JSON.stringify({ version: 2, plugins: { "other@somewhere": [{ scope: "user" }] } }));
    assert.equal(await state(), "missing");
    fs.writeFileSync(installed, JSON.stringify({ version: 2, plugins: { "codex@openai-codex": [{ scope: "user" }] } }));
    assert.equal(await state(), "installed");
    fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: { "codex@openai-codex": false } }));
    assert.equal(await state(), "disabled");
    fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: { "codex@openai-codex": true } }));
    assert.equal(await state(), "installed");
    fs.writeFileSync(installed, "{ not json");
    assert.equal(await state(), "unknown");
  } finally {
    fs.rmSync(pluginsDir, { recursive: true, force: true });
    if (hadSettings === null) fs.rmSync(settings, { force: true });
    else fs.writeFileSync(settings, hadSettings);
  }
});

test("the / candidates add plugin commands and built-ins; @ finds the project's files", async () => {
  // a plugin installed the way Claude Code records it
  const pluginRoot = path.join(config, "plugins", "cache", "mk", "tool", "1.0.0");
  write(path.join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tool" }));
  write(path.join(pluginRoot, "commands", "review.md"), "---\ndescription: プラグインのレビュー\n---\n");
  write(path.join(pluginRoot, "skills", "inner", "SKILL.md"), "---\ndescription: hidden\nuser-invocable: false\n---\n");
  write(path.join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "tool@mk": [{ installPath: pluginRoot }] } }));
  const { commands } = await (await get("/api/complete/slash?id=github.com/tester/app")).json();
  const by = Object.fromEntries(commands.map((c) => [c.name, c]));
  assert.equal(by.review.source, "personal", "a skill keeps its own name");
  assert.equal(by["tool:review"].source, "plugin");
  assert.equal(by["tool:review"].description, "プラグインのレビュー");
  assert.equal(by["tool:inner"], undefined);
  assert.equal(by.compact.source, "builtin");

  // turned off in settings.json: not offered
  write(path.join(config, "settings.json"), JSON.stringify({ enabledPlugins: { "tool@mk": false } }));
  const off = (await (await get("/api/complete/slash?id=github.com/tester/app")).json()).commands;
  assert.equal(off.find((c) => c.name === "tool:review"), undefined);
  fs.rmSync(path.join(config, "settings.json"));

  write(path.join(project, "src", "main.ts"), "");
  write(path.join(project, "docs", "main-notes.md"), "");
  write(path.join(project, "node_modules", "x", "main.js"), "");
  const r = await (await get("/api/complete/files?id=github.com/tester/app&q=main")).json();
  assert.deepEqual(r.files.slice(0, 2).sort(), ["docs/main-notes.md", "src/main.ts"]);
  assert.ok(!r.files.some((f) => f.includes("node_modules")));
  assert.equal((await get("/api/complete/files?id=../../etc&q=passwd")).status, 404);
  assert.equal((await get("/api/complete/slash?id=github.com/tester/app", false)).status, 401);
});
