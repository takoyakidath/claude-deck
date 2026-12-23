import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Every tmux call goes through this file, so another multiplexer could replace it later. */

export interface PaneInfo {
  session: string;
  deckPath: string;
  panePid: number;
  currentCommand: string;
  /** Unix seconds of the last output in the window. */
  activity: number;
  attached: number;
}

export class Tmux {
  constructor(private readonly socket: string) {}

  run(args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "tmux",
        ["-u", "-L", this.socket, ...args],
        { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: tmuxEnv() },
        (err, stdout, stderr) => {
          if (err) reject(new Error(`tmux ${args[0]}: ${stderr.trim() || err.message}`));
          else resolve(stdout);
        },
      );
      // tmux may exit before reading stdin (most commands never read it). The resulting EPIPE
      // must not become an unhandled 'error' event, which would crash the whole server.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input ?? "");
    });
  }

  /** Arguments to attach a client; used by the WebSocket bridge through node-pty. */
  attachArgs(session: string): string[] {
    return ["-u", "-L", this.socket, "attach-session", "-t", `=${session}`];
  }

  async listPanes(): Promise<PaneInfo[]> {
    const fmt = ["#{session_name}", "#{@deck_path}", "#{pane_pid}", "#{pane_current_command}", "#{window_activity}", "#{session_attached}"].join("\t");
    let out: string;
    try {
      out = await this.run(["list-panes", "-a", "-F", fmt]);
    } catch (e) {
      // No server running means no sessions.
      if (/no server running|error connecting|No such file or directory/i.test(String(e))) return [];
      throw e;
    }
    const seen = new Set<string>();
    const panes: PaneInfo[] = [];
    for (const line of out.split("\n")) {
      if (!line) continue;
      const [session, deckPath, pid, cmd, activity, attached] = line.split("\t");
      if (seen.has(session)) continue; // first pane of each session only
      seen.add(session);
      panes.push({
        session,
        deckPath,
        panePid: Number(pid),
        currentCommand: cmd,
        activity: Number(activity),
        attached: Number(attached),
      });
    }
    return panes;
  }

  async hasSession(name: string): Promise<boolean> {
    try {
      await this.run(["has-session", "-t", `=${name}`]);
      return true;
    } catch {
      return false;
    }
  }

  async newSession(opts: { name: string; dir: string; env: Record<string, string>; startCommand: string }): Promise<void> {
    const args = ["new-session", "-d", "-s", opts.name, "-c", opts.dir, "-x", "200", "-y", "50"];
    for (const [k, v] of Object.entries(opts.env)) args.push("-e", `${k}=${v}`);
    await this.run(args);
    // Server-wide: Esc must reach Claude Code without tmux's default 500ms delay.
    await this.run(["set-option", "-s", "escape-time", "10"]);
    await this.run(["set-option", "-g", "history-limit", "20000"]);
    await this.run(["set-option", "-t", `=${opts.name}:`, "@deck_path", opts.dir]);
    // Phone and PC can attach at once; follow whichever client was used last.
    await this.run(["set-option", "-t", `=${opts.name}:`, "window-size", "latest"]);
    await this.run(["set-option", "-t", `=${opts.name}:`, "status", "off"]);
    await this.sendLiteral(opts.name, opts.startCommand);
    await this.sendKeys(opts.name, ["Enter"]);
  }

  /**
   * Scrolls the pane through tmux's history (copy mode), for touch screens where the browser
   * terminal has no scrollback of its own: tmux draws on the alternate screen.
   * lines > 0 goes back in history; scrolling back to the bottom leaves copy mode (-e).
   * Returns whether the pane is still scrolled back.
   */
  private wheelRest = new Map<string, number>();

  async scroll(name: string, lines: number): Promise<boolean> {
    const t = `=${name}:`;
    // A full-screen program (Claude Code with "tui": "fullscreen") draws on the alternate screen,
    // which tmux keeps no history of, and scrolls its own view with the mouse wheel. Send it
    // wheel events instead of entering copy mode, which would only show an empty history.
    const info = (await this.run(["display-message", "-p", "-t", t, "#{alternate_on} #{mouse_any_flag} #{mouse_sgr_flag} #{pane_width} #{pane_height} #{pane_in_mode}"]))
      .trim()
      .split(" ")
      .map(Number);
    const [alt, mouse, sgr, width, height, inMode] = info;
    if (alt === 1 && mouse === 1 && sgr === 1 && inMode !== 1) {
      // One wheel step scrolls about 3 lines in most programs; keep the rest for the next drag.
      const total = (this.wheelRest.get(name) ?? 0) + lines;
      const steps = Math.trunc(total / LINES_PER_WHEEL);
      this.wheelRest.set(name, total - steps * LINES_PER_WHEEL);
      if (steps === 0) return false;
      const event = `\x1b[<${steps > 0 ? 64 : 65};${Math.max(1, Math.floor(width / 2))};${Math.max(1, Math.floor(height / 2))}M`;
      await this.run(["send-keys", "-t", t, "-l", event.repeat(Math.min(40, Math.abs(steps)))]);
      return false;
    }
    const n = String(Math.min(10_000, Math.abs(Math.trunc(lines))));
    if (lines > 0) {
      await this.run(["copy-mode", "-e", "-t", t]);
      await this.run(["send-keys", "-t", t, "-X", "-N", n, "scroll-up"]);
    } else if (lines < 0) {
      if (!(await this.inMode(name))) return false;
      await this.run(["send-keys", "-t", t, "-X", "-N", n, "scroll-down"]);
    }
    return this.inMode(name);
  }

  async inMode(name: string): Promise<boolean> {
    return (await this.run(["display-message", "-p", "-t", `=${name}:`, "#{pane_in_mode}"])).trim() === "1";
  }

  /** Back to the live screen, so typed keys reach Claude Code and not copy mode. */
  async leaveScroll(name: string): Promise<void> {
    await this.run(["copy-mode", "-q", "-t", `=${name}:`]);
  }

  async killSession(name: string): Promise<void> {
    await this.run(["kill-session", "-t", `=${name}`]);
  }

  async capture(name: string, lines: number): Promise<string> {
    return this.run(["capture-pane", "-p", "-J", "-t", `=${name}:`, "-S", `-${Math.max(1, Math.floor(lines))}`]);
  }

  async sendLiteral(name: string, text: string): Promise<void> {
    await this.run(["send-keys", "-t", `=${name}:`, "-l", "--", text]);
  }

  async sendKeys(name: string, keys: string[]): Promise<void> {
    await this.run(["send-keys", "-t", `=${name}:`, ...keys]);
  }

  /** Delivers text as one bracketed paste, so multi-line text is not submitted line by line. */
  async paste(name: string, text: string): Promise<void> {
    const buf = `deck-${crypto.randomBytes(4).toString("hex")}`;
    await this.run(["load-buffer", "-b", buf, "-"], text);
    await this.run(["paste-buffer", "-p", "-d", "-b", buf, "-t", `=${name}:`]);
  }
}

function tmuxEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TMUX; // allow running inside another tmux
  if (!env.LANG && !env.LC_ALL) env.LANG = "C.UTF-8";
  return env;
}

/** tmux session names may not contain "." or ":"; keep them readable and unique per path. */
export function sessionNameFor(host: string, owner: string, repo: string, fullPath: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40);
  const hash = crypto.createHash("sha1").update(path.resolve(fullPath)).digest("hex").slice(0, 6);
  const prefix = host === "github.com" ? "" : `${clean(host)}__`;
  return `${prefix}${clean(owner)}__${clean(repo)}-${hash}`;
}

const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "-bash", "-zsh", "-sh"]);
export function isShell(cmd: string): boolean {
  return SHELLS.has(cmd) || SHELLS.has(path.basename(cmd));
}

const LINES_PER_WHEEL = 3;

/** True if any descendant of pid looks like Claude Code or Codex (Linux /proc only). */
export function claudeRunningUnder(pid: number): boolean | null {
  if (!fs.existsSync("/proc")) return null;
  const stack = [pid];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const p = stack.pop()!;
    if (seen.has(p)) continue;
    seen.add(p);
    if (p !== pid && looksLikeClaude(p)) return true;
    for (const child of childrenOf(p)) stack.push(child);
    if (seen.size > 500) break;
  }
  return false;
}

function childrenOf(pid: number): number[] {
  const out: number[] = [];
  let tasks: string[];
  try {
    tasks = fs.readdirSync(`/proc/${pid}/task`);
  } catch {
    return out;
  }
  for (const t of tasks) {
    try {
      const s = fs.readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim();
      if (s) for (const c of s.split(/\s+/)) out.push(Number(c));
    } catch {
      /* process went away */
    }
  }
  return out;
}

function looksLikeClaude(pid: number): boolean {
  try {
    const comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    if (comm === "claude" || comm === "codex") return true;
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return argv
      .slice(0, 2)
      .some((a) => /(^|\/)(claude|codex)(\.js|\.exe)?$/.test(a) || /@anthropic-ai\/claude-code|@openai\/codex/.test(a));
  } catch {
    return false;
  }
}
