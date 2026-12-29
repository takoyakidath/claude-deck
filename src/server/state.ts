import fs from "node:fs";
import path from "node:path";
import { claudeRunningUnder, isShell, type PaneInfo } from "./tmux.ts";

export type SessionState =
  | "working" // output is moving / Claude is processing
  | "waiting_permission" // Claude is asking for approval or a choice
  | "waiting_input" // Claude finished and waits for the next prompt
  | "shell" // tmux session alive, Claude Code not running
  | "none"; // no tmux session

export interface HookEvent {
  session: string;
  event: string;
  notificationType?: string;
  message?: string;
  /** StopFailure only: the API error type, such as "rate_limit". */
  error?: string;
}

interface HookRecord {
  state: SessionState;
  at: number;
  message?: string;
}

export interface SessionStatus {
  state: SessionState;
  /** Where the state came from: hooks are exact, poll is a guess from tmux output timing. */
  source: "hook" | "poll" | "tmux";
  since: number;
  lastMessage?: string;
  attached: number;
}

/** Maps a Claude Code hook event to a state, or null to ignore it. */
export function stateForHook(e: HookEvent): SessionState | null {
  switch (e.event) {
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
      return "working";
    case "PermissionRequest":
      return "waiting_permission";
    case "Notification":
      if (e.notificationType === "permission_prompt" || e.notificationType === "elicitation_dialog") {
        return "waiting_permission";
      }
      if (e.notificationType === "idle_prompt") return "waiting_input";
      return null;
    case "Stop":
    case "StopFailure":
    case "Interrupt":
    case "SessionStart":
      return "waiting_input";
    case "SessionEnd":
      return "shell";
    default:
      return null;
  }
}

/**
 * True when a hook moved a session into a state that needs the user: an approval prompt, or
 * the end of a turn that was running. A fresh session (SessionStart) or a repeat of the same
 * waiting state does not count.
 */
export function needsAttention(prev: SessionState | undefined, next: SessionState | null): boolean {
  if (next === "waiting_permission") return prev !== "waiting_permission";
  if (next === "waiting_input") return prev === "working";
  return false;
}

/** Seconds since the last output under which a session with no hook data counts as working. */
const ACTIVE_WINDOW_S = 3;
/** Seconds of silence after which a "working" hook is treated as finished. */
const STALE_WORKING_S = 10;

export type Agent = "claude" | "codex";

interface Persisted {
  lastOpened: Record<string, number>;
  /** The agent each project was last started with; missing means Claude Code. */
  agents: Record<string, Agent>;
  /** Sessions that existed before; shown as "前回あり" after a reboot. */
  known: Record<string, string>;
}

export class StateStore {
  private hooks = new Map<string, HookRecord>();
  /**
   * Sessions with an approval prompt open. Unlike the state, other tools finishing meanwhile
   * (a subagent, parallel or background tools) do not clear it: their PostToolUse would turn the
   * state back to "working" while the prompt is still on screen, and hide its buttons.
   */
  private asking = new Set<string>();
  private statuses = new Map<string, SessionStatus>();
  private persisted: Persisted = { lastOpened: {}, agents: {}, known: {} };
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "state.json");
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Persisted>;
      this.persisted = { lastOpened: raw.lastOpened ?? {}, agents: raw.agents ?? {}, known: raw.known ?? {} };
    } catch {
      /* first run */
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify(this.persisted, null, 2) + "\n", { mode: 0o600 });
  }

  markOpened(projectId: string, session: string, now = Date.now(), agent?: Agent): void {
    this.persisted.lastOpened[projectId] = now;
    if (agent === "codex") this.persisted.agents[projectId] = "codex";
    else if (agent === "claude") delete this.persisted.agents[projectId];
    this.persisted.known[session] = projectId;
    this.save();
  }

  /** An approval prompt may be on screen (see `asking`). */
  isAsking(session: string): boolean {
    return this.asking.has(session);
  }

  forget(session: string): void {
    this.asking.delete(session);
    delete this.persisted.known[session];
    this.hooks.delete(session);
    this.statuses.delete(session);
    this.save();
  }

  agentOf(projectId: string): Agent {
    return this.persisted.agents[projectId] ?? "claude";
  }

  lastOpened(projectId: string): number {
    return this.persisted.lastOpened[projectId] ?? 0;
  }

  /** Project id ("host/owner/repo") a session was opened for, if known. */
  projectOf(session: string): string | undefined {
    return this.persisted.known[session];
  }

  /** The last state a hook reported for a session (undefined before any hook). */
  hookState(session: string): SessionState | undefined {
    return this.hooks.get(session)?.state;
  }

  wasKnown(session: string): boolean {
    return session in this.persisted.known;
  }

  applyHook(e: HookEvent, now = Date.now()): SessionState | null {
    if (
      e.event === "PermissionRequest" ||
      (e.event === "Notification" && (e.notificationType === "permission_prompt" || e.notificationType === "elicitation_dialog"))
    ) {
      this.asking.add(e.session);
    } else if (["UserPromptSubmit", "Stop", "StopFailure", "Interrupt", "SessionStart", "SessionEnd"].includes(e.event)) {
      this.asking.delete(e.session);
    }
    const state = stateForHook(e);
    if (!state) return null;
    const prev = this.hooks.get(e.session);
    this.hooks.set(e.session, {
      state,
      at: now,
      message: e.event === "Stop" && e.message ? e.message : prev?.message,
    });
    const cur = this.statuses.get(e.session);
    if (cur) {
      this.statuses.set(e.session, { ...cur, state, source: "hook", since: cur.state === state ? cur.since : now, lastMessage: this.hooks.get(e.session)?.message });
    }
    return state;
  }

  /** Input typed from the deck answers a prompt; show working until hooks say otherwise. */
  noteUserInput(session: string, now = Date.now()): void {
    this.asking.delete(session);
    const h = this.hooks.get(session);
    if (h && (h.state === "waiting_permission" || h.state === "waiting_input")) {
      this.hooks.set(session, { ...h, state: "working", at: now });
    }
  }

  /** Recomputes statuses from a tmux snapshot. */
  update(panes: PaneInfo[], now = Date.now(), claudeCheck: (pid: number) => boolean | null = claudeRunningUnder): Map<string, SessionStatus> {
    const next = new Map<string, SessionStatus>();
    for (const p of panes) {
      const prev = this.statuses.get(p.session);
      const hook = this.hooks.get(p.session);
      let state: SessionState;
      let source: SessionStatus["source"];
      const running = claudeCheck(p.panePid);
      const claudeGone = running === false || (running === null && isShell(p.currentCommand));
      if (claudeGone) {
        state = "shell";
        source = "tmux";
        if (hook) this.hooks.delete(p.session);
        this.asking.delete(p.session);
      } else if (hook && !(hook.state === "working" && now / 1000 - p.activity > STALE_WORKING_S && now - hook.at > STALE_WORKING_S * 1000)) {
        state = hook.state;
        source = "hook";
      } else if (hook) {
        // Claude Code redraws its spinner every second while it works, so a quiet screen after a
        // "working" hook means the turn ended without a Stop hook (e.g. interrupted with Esc).
        state = "waiting_input";
        source = "poll";
      } else {
        state = now / 1000 - p.activity <= ACTIVE_WINDOW_S ? "working" : "waiting_input";
        source = "poll";
      }
      next.set(p.session, {
        state,
        source,
        since: prev && prev.state === state ? prev.since : now,
        lastMessage: this.hooks.get(p.session)?.message ?? prev?.lastMessage,
        attached: p.attached,
      });
    }
    for (const s of this.hooks.keys()) if (!next.has(s)) this.hooks.delete(s);
    for (const s of this.asking) if (!next.has(s)) this.asking.delete(s);
    this.statuses = next;
    return next;
  }

  /** Live sessions opened for a github.com project, for the idea-manager site. */
  progress(): { repo: string; state: SessionState; since: number }[] {
    const out = [];
    for (const [session, st] of this.statuses) {
      const m = this.persisted.known[session]?.match(/^github\.com\/([^/]+\/[^/]+)$/);
      if (m) out.push({ repo: m[1], state: this.asking.has(session) ? ("waiting_permission" as const) : st.state, since: st.since });
    }
    return out.sort((a, b) => (a.repo < b.repo ? -1 : 1));
  }

  get(session: string): SessionStatus {
    return this.statuses.get(session) ?? { state: "none", source: "tmux", since: 0, attached: 0 };
  }
}
