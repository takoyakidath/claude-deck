import fs from "node:fs";
import path from "node:path";
import { claudeConfigDir } from "./skills.ts";

/**
 * Token usage, counted from the transcripts Claude Code writes on this machine:
 *   <claude config dir>/projects/<project>/<session>.jsonl (and subagent transcripts below it)
 * Each assistant line carries the API's `usage`. One API message is written as several lines
 * (one per content block) with the same message id, so lines are de-duplicated by id.
 *
 * Read-only, and it never touches credentials: it cannot know the plan's limits, so it shows
 * token counts, not "% of the limit". Claude Code's own /usage shows the percentages.
 *
 * The 5-hour window is an estimate made the same way as common tools: it starts at the hour
 * of the first message after a quiet spell and lasts 5 hours.
 */

export interface Tokens {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  messages: number;
}

export interface UsageRow extends Tokens {
  label: string;
}

export interface UsageReport {
  now: number;
  /** The 5-hour window in progress, or null when nothing was sent in the last 5 hours. */
  block: (Tokens & { start: number; end: number; lastAt: number }) | null;
  periods: UsageRow[];
  /** Last 7 days. */
  byProject: UsageRow[];
  byModel: UsageRow[];
  /** Last 7 days, oldest first, one row per local day (label YYYY-MM-DD). */
  daily: UsageRow[];
  files: number;
}

interface Entry extends Tokens {
  at: number;
  model: string;
  cwd: string;
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const BLOCK = 5 * HOUR;
const KEEP = 31 * DAY;

/** Parsed entries per file, reused while the file's size and mtime do not change. */
const cache = new Map<string, { size: number; mtimeMs: number; entries: Map<string, Entry> }>();

function walk(dir: string, out: string[], depth = 0): void {
  if (depth > 4) return;
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) walk(p, out, depth + 1);
    else if (it.isFile() && it.name.endsWith(".jsonl")) out.push(p);
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function parseTranscript(text: string): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = o?.message;
    const u = msg?.usage;
    if (o?.type !== "assistant" || !u || typeof u !== "object") continue;
    if (msg.model === "<synthetic>") continue;
    const at = Date.parse(o.timestamp);
    if (!Number.isFinite(at)) continue;
    const key = msg.id || o.requestId ? `${msg.id ?? ""}:${o.requestId ?? ""}` : `uuid:${o.uuid}`;
    out.set(key, {
      at,
      model: typeof msg.model === "string" ? msg.model : "unknown",
      cwd: typeof o.cwd === "string" ? o.cwd : "",
      input: num(u.input_tokens),
      output: num(u.output_tokens),
      cacheCreate: num(u.cache_creation_input_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      messages: 1,
    });
  }
  return out;
}

function loadEntries(configDir: string, now: number): { entries: Entry[]; files: number } {
  const files: string[] = [];
  walk(path.join(configDir, "projects"), files);
  const seen = new Map<string, Entry>();
  let count = 0;
  const live = new Set<string>();
  for (const f of files) {
    let st: fs.Stats;
    try {
      st = fs.statSync(f);
    } catch {
      continue;
    }
    if (now - st.mtimeMs > KEEP) continue;
    live.add(f);
    count++;
    let c = cache.get(f);
    if (!c || c.size !== st.size || c.mtimeMs !== st.mtimeMs) {
      let text: string;
      try {
        text = fs.readFileSync(f, "utf8");
      } catch {
        continue;
      }
      c = { size: st.size, mtimeMs: st.mtimeMs, entries: parseTranscript(text) };
      cache.set(f, c);
    }
    // A resumed session copies earlier messages into the new file: count each message once.
    for (const [k, e] of c.entries) if (now - e.at <= KEEP) seen.set(k, e);
  }
  for (const f of cache.keys()) if (!live.has(f)) cache.delete(f);
  return { entries: [...seen.values()].sort((a, b) => a.at - b.at), files: count };
}

const zero = (): Tokens => ({ input: 0, output: 0, cacheCreate: 0, cacheRead: 0, messages: 0 });

function add(t: Tokens, e: Tokens): void {
  t.input += e.input;
  t.output += e.output;
  t.cacheCreate += e.cacheCreate;
  t.cacheRead += e.cacheRead;
  t.messages += e.messages;
}

export const totalOf = (t: Tokens) => t.input + t.output + t.cacheCreate + t.cacheRead;

/** Finds the 5-hour window in progress, if any. Entries must be sorted by time. */
export function currentBlock(entries: { at: number }[], now: number): { start: number; end: number } | null {
  let start = -Infinity;
  let last = -Infinity;
  for (const e of entries) {
    if (e.at >= start + BLOCK || e.at - last >= BLOCK) start = Math.floor(e.at / HOUR) * HOUR;
    last = e.at;
  }
  if (!Number.isFinite(start) || now >= start + BLOCK || now - last >= BLOCK) return null;
  return { start, end: start + BLOCK };
}

function startOfLocalDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayLabel(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "github.com/owner/repo" for a project under the ghq root, else the folder's name. */
function projectLabel(cwd: string, ghqRoot: string): string {
  if (!cwd) return "（不明）";
  const rel = path.relative(ghqRoot, cwd);
  if (!rel.startsWith("..") && !path.isAbsolute(rel) && rel !== "") {
    const parts = rel.split(path.sep);
    if (parts.length >= 3) return parts.slice(1, 3).join("/");
  }
  return path.basename(cwd) || cwd;
}

/** "claude-opus-5-5-20261101" → "opus-5-5". */
export function modelLabel(model: string): string {
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

function grouped(entries: Entry[], keyOf: (e: Entry) => string): UsageRow[] {
  const m = new Map<string, Tokens>();
  for (const e of entries) {
    const k = keyOf(e);
    let t = m.get(k);
    if (!t) m.set(k, (t = zero()));
    add(t, e);
  }
  return [...m].map(([label, t]) => ({ label, ...t })).sort((a, b) => totalOf(b) - totalOf(a));
}

export interface UsageSummary {
  now: number;
  block: { start: number; end: number; total: number; messages: number } | null;
}

/** Just the 5-hour window, for the small line on the list and terminal screens. */
export function usageSummary(now = Date.now(), configDir = claudeConfigDir()): UsageSummary {
  const { entries } = loadEntries(configDir, now);
  const b = currentBlock(entries, now);
  if (!b) return { now, block: null };
  let total = 0;
  let messages = 0;
  for (const e of entries)
    if (e.at >= b.start) {
      total += totalOf(e);
      messages++;
    }
  return { now, block: { ...b, total, messages } };
}

export function usageReport(ghqRoot: string, now = Date.now(), configDir = claudeConfigDir()): UsageReport {
  const { entries, files } = loadEntries(configDir, now);
  const sum = (from: number) => {
    const t = zero();
    for (const e of entries) if (e.at >= from) add(t, e);
    return t;
  };

  let block: UsageReport["block"] = null;
  const b = currentBlock(entries, now);
  if (b) {
    const t = zero();
    let lastAt = b.start;
    for (const e of entries)
      if (e.at >= b.start) {
        add(t, e);
        lastAt = e.at;
      }
    block = { ...t, ...b, lastAt };
  }

  const today = startOfLocalDay(now);
  const periods: UsageRow[] = [
    { label: "5時間枠", ...(block ?? zero()) },
    { label: "今日", ...sum(today) },
    { label: "7日", ...sum(today - 6 * DAY) },
    { label: "30日", ...sum(today - 29 * DAY) },
  ].map(({ label, input, output, cacheCreate, cacheRead, messages }) => ({ label, input, output, cacheCreate, cacheRead, messages }));

  const week = entries.filter((e) => e.at >= today - 6 * DAY);
  const daily: UsageRow[] = [];
  for (let i = 6; i >= 0; i--) {
    // Step by calendar day, not 24h, so a DST change does not skip or repeat a day.
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const from = d.getTime();
    d.setDate(d.getDate() + 1);
    const to = d.getTime();
    const t = zero();
    for (const e of week) if (e.at >= from && e.at < to) add(t, e);
    daily.push({ label: dayLabel(from), ...t });
  }

  return {
    now,
    block,
    periods,
    byProject: grouped(week, (e) => projectLabel(e.cwd, ghqRoot)),
    byModel: grouped(week, (e) => modelLabel(e.model)),
    daily,
    files,
  };
}
