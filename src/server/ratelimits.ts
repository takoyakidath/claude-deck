import fs from "node:fs";
import path from "node:path";

/**
 * The plan's usage limits as Claude Code itself reports them (the same numbers as /usage).
 * Claude Code hands them to its status line command (rate_limits.five_hour / seven_day:
 * used_percentage 0–100, resets_at in epoch seconds); claude-deck's status line script
 * (dist/statusline.js) saves the latest ones here, and the server only reads this file.
 */
export interface LimitWindow {
  /** 0–100. */
  used: number;
  /** Milliseconds. */
  resetsAt: number;
}
export interface RateLimits {
  fiveHour: LimitWindow | null;
  sevenDay: LimitWindow | null;
  /** When Claude Code last reported them (milliseconds). */
  observedAt: number;
}

export function rateLimitsFile(dataDir: string): string {
  return path.join(dataDir, "rate-limits.json");
}

function windowOf(v: unknown): LimitWindow | null {
  const w = v as { used_percentage?: unknown; resets_at?: unknown } | null | undefined;
  const used = Number(w?.used_percentage);
  const resets = Number(w?.resets_at);
  if (!Number.isFinite(used) || !Number.isFinite(resets) || resets <= 0) return null;
  return { used: Math.min(100, Math.max(0, used)), resetsAt: resets * 1000 };
}

/** Reads rate_limits out of Claude Code's status line input; null when there are none. */
export function parseStatusInput(input: unknown, now = Date.now()): RateLimits | null {
  const r = (input as { rate_limits?: { five_hour?: unknown; seven_day?: unknown } } | null)?.rate_limits;
  if (!r || typeof r !== "object") return null;
  const fiveHour = windowOf(r.five_hour);
  const sevenDay = windowOf(r.seven_day);
  if (!fiveHour && !sevenDay) return null;
  return { fiveHour, sevenDay, observedAt: now };
}

export function saveRateLimits(dataDir: string, limits: RateLimits): void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = rateLimitsFile(dataDir);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(limits), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The saved limits, leaving out a window whose reset has passed (it starts again from 0). */
export function loadRateLimits(dataDir: string, now = Date.now()): RateLimits | null {
  let raw: RateLimits;
  try {
    raw = JSON.parse(fs.readFileSync(rateLimitsFile(dataDir), "utf8")) as RateLimits;
  } catch {
    return null;
  }
  const keep = (w: LimitWindow | null | undefined): LimitWindow | null =>
    w && Number.isFinite(w.used) && Number.isFinite(w.resetsAt) && w.resetsAt > now ? { used: w.used, resetsAt: w.resetsAt } : null;
  const out = { fiveHour: keep(raw.fiveHour), sevenDay: keep(raw.sevenDay), observedAt: Number(raw.observedAt) || 0 };
  return out.fiveHour || out.sevenDay ? out : null;
}

/** The status line text: "5h 23% · 週 41%". */
export function statusText(l: RateLimits): string {
  const parts: string[] = [];
  if (l.fiveHour) parts.push(`5h ${Math.round(l.fiveHour.used)}%`);
  if (l.sevenDay) parts.push(`週 ${Math.round(l.sevenDay.used)}%`);
  return parts.join(" · ");
}
