// The history view: the whole conversation from Claude Code's record, nothing shortened.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deck-transcript-"));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude");
await build({ entryPoints: [path.join(root, "src/server/transcript.ts"), path.join(root, "src/web/blocks.ts")], outdir: tmp, outbase: path.join(root, "src"), bundle: true, platform: "node", format: "esm", outExtension: { ".js": ".mjs" }, logLevel: "silent" });
const { readConversation } = await import(path.join(tmp, "server/transcript.mjs"));
const { splitBlocks } = await import(path.join(tmp, "web/blocks.mjs"));

const dir = path.join(tmp, "claude/projects/-work-app");
fs.mkdirSync(dir, { recursive: true });
const row = (type, content, extra = {}) => JSON.stringify({ type, timestamp: "2026-12-29T00:00:00Z", message: { content }, ...extra });

test("code and tool output come back whole; notes, thinking and subagents do not", () => {
  const code = "x".repeat(5000);
  const out = Array.from({ length: 2000 }, (_, i) => `行${i}`).join("\n");
  fs.writeFileSync(path.join(dir, "a.jsonl"), [
    row("user", "直して<system-reminder>内部</system-reminder>"),
    row("user", "隠す", { isMeta: true }),
    row("assistant", [{ type: "thinking", thinking: "考え中" }]),
    row("assistant", [{ type: "text", text: "はい\n```sh\n" + code + "\n```" }]),
    row("assistant", [{ type: "tool_use", id: "1", name: "Bash", input: { command: "ls\npwd" } }]),
    row("user", [{ type: "tool_result", tool_use_id: "1", content: [{ type: "text", text: out }] }]),
    row("assistant", [{ type: "text", text: "別" }], { isSidechain: true }),
    '{"type":"assist',
  ].join("\n"));
  const c = readConversation("/work/app");
  assert.equal(c.before, null);
  assert.deepEqual(c.items.map((i) => i.role), ["user", "claude", "tool"]);
  assert.equal(c.items[0].text, "直して");
  assert.equal(splitBlocks(c.items[1].text)[1].text, code);
  assert.equal(c.items[2].text, "ls\npwd");
  assert.equal(c.items[2].result, out);
  assert.equal(readConversation("/work/none"), null);
});

test("a long conversation is read in stretches without gaps or repeats, in the same file", () => {
  const n = 3000;
  fs.writeFileSync(path.join(dir, "b.jsonl"), Array.from({ length: n }, (_, i) => row("user", `${i} ${"あ".repeat(400)}`)).join("\n") + "\n" + row("assistant", [{ type: "text", text: "大" .repeat(900_000) }]) + "\n");
  fs.utimesSync(path.join(dir, "a.jsonl"), 1, 1);
  let c = readConversation("/work/app");
  assert.equal(c.items.at(-1).text.length, 900_000);
  const all = [...c.items];
  fs.writeFileSync(path.join(dir, "newer.jsonl"), row("user", "新しい会話"));
  while (c.before !== null) {
    c = readConversation("/work/app", c.file, c.before);
    all.unshift(...c.items);
  }
  assert.deepEqual(all.slice(0, n).map((i) => Number(i.text.split(" ")[0])), Array.from({ length: n }, (_, i) => i));
  assert.equal(all.length, n + 1);
});

test("fences: nested, indented, unclosed, and not inline code", () => {
  assert.deepEqual(splitBlocks("a\n````md\n```js\nx\n```\n````\nb").map((b) => b.text), ["a", "```js\nx\n```", "b"]);
  assert.deepEqual(splitBlocks("1. 手順\n   ```bash\n   a\n     b\n   ```"), [{ code: false, text: "1. 手順" }, { code: true, text: "a\n  b", lang: "bash" }]);
  assert.deepEqual(splitBlocks("~~~\nend"), [{ code: true, text: "end", lang: "" }]);
  assert.equal(splitBlocks("```x``` と書く")[0].code, false);
});
