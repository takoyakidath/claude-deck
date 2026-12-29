import fs from "node:fs";
import path from "node:path";
import { claudeHistoryDir } from "./projects.ts";

/**
 * The conversation as Claude Code stored it. The terminal only holds what fitted on screen (long
 * code and output are shortened there, and the full-screen mode leaves almost no scrollback), so
 * this is the only complete copy.
 */
export interface ConversationItem {
  role: "user" | "claude" | "tool";
  at: number;
  text: string;
  /** Tools only. */
  name?: string;
  result?: string;
}
export interface Conversation {
  items: ConversationItem[];
  /** Pass back to read what came before; null at the beginning. */
  before: number | null;
  file: string;
}

const WINDOW = 1024 * 1024;

function newestTranscript(projectPath: string): string | null {
  const dir = claudeHistoryDir(projectPath);
  let best: { name: string; mtime: number } | null = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const mtime = fs.statSync(path.join(dir, name)).mtimeMs;
      if (!best || mtime > best.mtime) best = { name, mtime };
    }
  } catch {
    return null;
  }
  return best && path.join(dir, best.name);
}

function plain(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b?.type === "text" ? String(b.text ?? "") : b?.type === "image" ? "［画像］" : "")).filter(Boolean).join("\n");
}

function toolInput(name: string, input: unknown): string {
  const i = input as Record<string, unknown> | null;
  if (name === "Bash" && typeof i?.command === "string") return i.command;
  return JSON.stringify(input ?? {}, null, 2);
}

/** Notes that Claude Code itself adds to the user's messages. */
const stripNotes = (s: string) =>
  s.replace(/<(system-reminder|local-command-caveat|task-notification)\b[^>]*>[\s\S]*?<\/\1>/g, "").trim();

export function parseConversation(lines: string[]): ConversationItem[] {
  const items: ConversationItem[] = [];
  const tools = new Map<string, ConversationItem>();
  for (const line of lines) {
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // the last line may still be being written
    }
    if ((o?.type !== "user" && o?.type !== "assistant") || o.isMeta || o.isSidechain) continue;
    const at = Date.parse(o.timestamp) || 0;
    const content = o.message?.content;
    const blocks: any[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks) {
      if (b?.type === "text") {
        const text = o.type === "user" ? stripNotes(String(b.text ?? "")) : String(b.text ?? "").trim();
        if (text) items.push({ role: o.type === "user" ? "user" : "claude", at, text });
      } else if (b?.type === "image") {
        items.push({ role: "user", at, text: "［画像］" });
      } else if (b?.type === "tool_use") {
        const item: ConversationItem = { role: "tool", at, name: String(b.name), text: toolInput(String(b.name), b.input) };
        tools.set(String(b.id), item);
        items.push(item);
      } else if (b?.type === "tool_result") {
        const result = plain(b.content);
        const tool = tools.get(String(b.tool_use_id));
        if (tool) tool.result = result;
        else items.push({ role: "tool", at, name: "結果", text: "", result });
      }
    }
  }
  return items;
}

/** Reads one stretch of the newest conversation, ending at byte `before` (default: the end). */
export function readConversation(projectPath: string, file?: string, before?: number): Conversation | null {
  const dir = claudeHistoryDir(projectPath);
  // While paging, stay in the same file even if a new conversation has started.
  const full = file && /^[A-Za-z0-9-]+\.jsonl$/.test(file) ? path.join(dir, file) : newestTranscript(projectPath);
  if (!full || !fs.existsSync(full)) return null;
  const fd = fs.openSync(full, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const end = Math.min(size, before ?? size);
    for (let window = WINDOW; ; window *= 2) {
      const start = Math.max(0, end - window);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      // Begin after a line break; the cut-off line belongs to the stretch before.
      const cut = start === 0 ? 0 : buf.indexOf(10) + 1;
      if (start > 0 && cut === 0) continue;
      const items = parseConversation(buf.subarray(cut).toString("utf8").split("\n").filter(Boolean));
      if (!items.length && start > 0) continue;
      return { items, before: start === 0 ? null : start + cut, file: path.basename(full) };
    }
  } finally {
    fs.closeSync(fd);
  }
}
