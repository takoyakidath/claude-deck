import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Config {
  /** Address the HTTP server binds to. Loopback only unless allowRemoteBind is set. */
  host: string;
  port: number;
  /** ghq root. Projects live at <ghqRoot>/<host>/<owner>/<repo>. */
  ghqRoot: string;
  /** Host directory used for new projects (ghq layout). */
  defaultHost: string;
  /** Owner used by default when creating an empty project. */
  defaultOwner: string;
  /** tmux socket name (tmux -L). Keeps our sessions apart from the user's own tmux. */
  tmuxSocket: string;
  /** Command typed into a new session's shell to start Claude Code. */
  claudeCommand: string;
  /** Directory for auth.json, hook-token and state.json. */
  dataDir: string;
  /** Allow binding to a non-loopback address. Off by default. */
  allowRemoteBind: boolean;
  /** "auto" sets the Secure cookie flag when the request came over https (X-Forwarded-Proto). */
  secureCookie: "auto" | "always" | "never";
  /** Extra Origins allowed for API/WebSocket calls, e.g. "https://mypc.tailnet.ts.net". */
  allowedOrigins: string[];
  /**
   * Tailscale logins (e.g. "alice@github") allowed in. Empty means the check is off.
   * When set, every request except the hook endpoint needs a matching Tailscale-User-Login header,
   * which only tailscale serve adds; direct requests to 127.0.0.1 are refused.
   */
  allowedTailscaleUsers: string[];
  /** Seconds a login stays valid. */
  sessionTtlSeconds: number;
  /** State poll interval in milliseconds. */
  pollIntervalMs: number;
  /** With no browser request for this many seconds and no terminal open, poll at idlePollIntervalMs. */
  idlePollAfterSeconds: number;
  /** Poll interval in milliseconds while nobody is looking. Hooks still update state at once. */
  idlePollIntervalMs: number;
  /** Web Push: contact sent to the push services in the VAPID token (mailto: or https:). */
  pushSubject: string;
  /** Web Push: include the first line of Claude's last reply in the notification. */
  pushIncludeMessage: boolean;
  /** Web Push: seconds before the same session may notify again. */
  pushCooldownSeconds: number;
}

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function defaultDataDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return path.join(xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config"), "claude-deck");
}

function envBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

/**
 * Config precedence: built-in defaults < <dataDir>/config.json < environment variables.
 * Credentials never live here; see auth.ts.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = expandHome(env.CLAUDE_DECK_DATA_DIR ?? defaultDataDir());
  let file: Partial<Config> = {};
  const configPath = path.join(dataDir, "config.json");
  if (fs.existsSync(configPath)) {
    file = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<Config>;
  }
  const cfg: Config = {
    host: "127.0.0.1",
    port: 8787,
    ghqRoot: "~/ghq",
    defaultHost: "github.com",
    defaultOwner: os.userInfo().username,
    tmuxSocket: "claude-deck",
    claudeCommand: "claude",
    dataDir,
    allowRemoteBind: false,
    secureCookie: "auto",
    allowedOrigins: [],
    allowedTailscaleUsers: [],
    sessionTtlSeconds: 7 * 24 * 3600,
    pollIntervalMs: 2000,
    idlePollAfterSeconds: 120,
    idlePollIntervalMs: 30_000,
    pushSubject: "mailto:claude-deck@example.com",
    pushIncludeMessage: true,
    pushCooldownSeconds: 20,
    ...file,
  };
  cfg.dataDir = dataDir;
  if (env.CLAUDE_DECK_HOST) cfg.host = env.CLAUDE_DECK_HOST;
  if (env.CLAUDE_DECK_PORT) cfg.port = Number(env.CLAUDE_DECK_PORT);
  if (env.CLAUDE_DECK_GHQ_ROOT) cfg.ghqRoot = env.CLAUDE_DECK_GHQ_ROOT;
  if (env.CLAUDE_DECK_DEFAULT_OWNER) cfg.defaultOwner = env.CLAUDE_DECK_DEFAULT_OWNER;
  if (env.CLAUDE_DECK_TMUX_SOCKET) cfg.tmuxSocket = env.CLAUDE_DECK_TMUX_SOCKET;
  if (env.CLAUDE_DECK_CLAUDE_COMMAND) cfg.claudeCommand = env.CLAUDE_DECK_CLAUDE_COMMAND;
  const remote = envBool(env.CLAUDE_DECK_ALLOW_REMOTE_BIND);
  if (remote !== undefined) cfg.allowRemoteBind = remote;
  if (env.CLAUDE_DECK_ALLOWED_ORIGINS) {
    cfg.allowedOrigins = env.CLAUDE_DECK_ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (env.CLAUDE_DECK_ALLOWED_TAILSCALE_USERS !== undefined) {
    cfg.allowedTailscaleUsers = env.CLAUDE_DECK_ALLOWED_TAILSCALE_USERS.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(cfg.allowedTailscaleUsers)) throw new Error("allowedTailscaleUsers must be an array");
  cfg.allowedTailscaleUsers = cfg.allowedTailscaleUsers.map((u) => String(u).trim().toLowerCase()).filter(Boolean);
  if (env.CLAUDE_DECK_SESSION_TTL_SECONDS) cfg.sessionTtlSeconds = Number(env.CLAUDE_DECK_SESSION_TTL_SECONDS);
  if (!Number.isInteger(cfg.sessionTtlSeconds) || cfg.sessionTtlSeconds < 60) {
    throw new Error(`invalid sessionTtlSeconds: ${cfg.sessionTtlSeconds}`);
  }
  for (const k of ["pollIntervalMs", "idlePollAfterSeconds", "idlePollIntervalMs"] as const) {
    if (!Number.isFinite(cfg[k]) || cfg[k] < 1) throw new Error(`invalid ${k}: ${cfg[k]}`);
  }
  if (env.CLAUDE_DECK_PUSH_SUBJECT) cfg.pushSubject = env.CLAUDE_DECK_PUSH_SUBJECT;
  const inc = envBool(env.CLAUDE_DECK_PUSH_INCLUDE_MESSAGE);
  if (inc !== undefined) cfg.pushIncludeMessage = inc;
  if (!/^(mailto:|https:\/\/)/.test(cfg.pushSubject)) {
    throw new Error(`pushSubject must start with mailto: or https:// (got ${cfg.pushSubject})`);
  }
  cfg.ghqRoot = path.resolve(expandHome(cfg.ghqRoot));
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) {
    throw new Error(`invalid port: ${cfg.port}`);
  }
  return cfg;
}

export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
