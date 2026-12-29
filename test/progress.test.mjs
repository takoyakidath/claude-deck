// The report of session states to the idea-manager site, against a local fake site.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-progress-"));
await build({ entryPoints: [path.join(root, "src/server/progress.ts"), path.join(root, "src/server/state.ts")], outdir: tmp, bundle: true, platform: "node", format: "esm", outExtension: { ".js": ".mjs" }, logLevel: "silent" });
const { parseConnectCode, ProgressReporter } = await import(path.join(tmp, "progress.mjs"));
const { StateStore } = await import(path.join(tmp, "state.mjs"));
const token = "t".repeat(43);

test("connect code: https only, except on this machine", () => {
  assert.deepEqual(parseConnectCode(`https://ideas.example/#${token}\n`), { url: "https://ideas.example", token });
  assert.ok(parseConnectCode(`http://127.0.0.1:3000/#${token}`));
  for (const bad of ["", "https://ideas.example/", `http://ideas.example/#${token}`, `https://ideas.example/#short`]) assert.equal(parseConnectCode(bad), null);
});

test("connect-ideas saves the code privately and --off removes it", () => {
  const dataDir = path.join(tmp, "data");
  const env = { ...process.env, CLAUDE_DECK_DATA_DIR: dataDir };
  const cli = (args, input) => execFileSync(process.execPath, [path.join(root, "dist/cli.js"), "connect-ideas", ...args], { env, input, encoding: "utf8" });
  const out = cli(["--stdin"], `https://ideas.example/#${token}\n`);
  assert.ok(!out.includes(token));
  const file = path.join(dataDir, "ideas.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  cli(["--off"]);
  assert.equal(fs.existsSync(file), false);
});

test("sends on change and as a heartbeat, waits after a failure", async () => {
  const got = [];
  let status = 200;
  const site = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d)).on("end", () => (got.push({ auth: req.headers.authorization, url: req.url, body: JSON.parse(b) }), res.writeHead(status).end("{}")));
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const logs = [];
  let sessions = [];
  const r = new ProgressReporter({ url: `http://127.0.0.1:${site.address().port}`, token }, () => sessions, (m) => logs.push(m));
  const t = 1_000_000;
  await r.check(t);
  await r.check(t + 5_000);
  assert.equal(got.length, 1);
  assert.equal(got[0].auth, `Bearer ${token}`);
  assert.equal(got[0].url, "/api/progress");
  sessions = [{ repo: "me/app", state: "working", since: t }];
  await r.check(t + 10_000);
  assert.deepEqual(got[1].body, { sessions });
  await r.check(t + 10_000 + 600_000);
  assert.equal(got.length, 3, "heartbeat");
  status = 401;
  sessions = [];
  await r.check(t + 700_000);
  await r.check(t + 705_000);
  assert.equal(got.length, 4, "no retry yet");
  status = 200;
  await r.check(t + 760_000);
  assert.equal(got.length, 5);
  assert.equal(logs.length, 2);
  site.close();
});

test("only live github.com sessions are reported, without messages", () => {
  const store = new StateStore(path.join(tmp, "state"));
  store.markOpened("github.com/me/app", "app", 1);
  store.markOpened("gitlab.com/me/other", "other", 1);
  store.markOpened("github.com/me/closed", "closed", 1);
  const pane = (session) => ({ session, deckPath: "", panePid: 1, currentCommand: "claude", activity: 0, attached: 0 });
  store.update([pane("app"), pane("other")], 100_000, () => true);
  assert.deepEqual(store.progress(), [{ repo: "me/app", state: "waiting_input", since: 100_000 }]);
  store.applyHook({ session: "app", event: "PermissionRequest", message: "secret" }, 100_001);
  assert.deepEqual(store.progress(), [{ repo: "me/app", state: "waiting_permission", since: 100_001 }]);
});
