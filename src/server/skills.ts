import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Lists the Claude Code skills a project can call with /name, by reading SKILL.md front matter.
 * Read-only: claude-deck never writes skills; installing goes through Claude Code's own /plugin.
 *
 * Looked at (same rules as Claude Code, personal wins over project on the same name):
 *   personal  <claude config dir>/skills/<name>/SKILL.md and <claude config dir>/commands/<name>.md
 *   project   <project>/.claude/skills/<name>/SKILL.md and <project>/.claude/commands/<name>.md
 * Plugin skills and built-in commands are not listed here; Claude Code's own "/" menu shows them.
 */
export interface SkillInfo {
  name: string;
  description: string;
  argumentHint: string;
  source: "personal" | "project";
  /** "command" is an old-style .claude/commands/<name>.md file. */
  kind: "skill" | "command";
}

const MAX_FILE = 64 * 1024;
const MAX_SKILLS = 300;

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.length > 0 ? env.CLAUDE_CONFIG_DIR : path.join(os.homedir(), ".claude");
}

/** Just enough YAML for front matter: `key: value`, quoted values and `>` / `|` blocks. */
export function parseFrontMatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return out;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") break;
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const folded = value.startsWith(">");
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        i++;
        parts.push(lines[i].trim());
      }
      value = parts.join(folded ? " " : "\n").trim();
    } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function readHead(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(st.size, MAX_FILE));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function listDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isDirLike(dir: string, e: fs.Dirent): boolean {
  if (e.isDirectory()) return true;
  if (!e.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dir, e.name)).isDirectory();
  } catch {
    return false;
  }
}

function toInfo(fm: Record<string, string>, fallbackName: string, source: SkillInfo["source"], kind: SkillInfo["kind"]): SkillInfo | null {
  if ((fm["user-invocable"] ?? "").toLowerCase() === "false") return null;
  // Command files take their name from the file, not from front matter.
  const name = (kind === "skill" ? fm.name : undefined)?.trim() || fallbackName;
  if (!name || /\s/.test(name)) return null;
  const description = [fm.description, fm.when_to_use].filter(Boolean).join(" ").trim();
  return { name, description: description.slice(0, 400), argumentHint: (fm["argument-hint"] ?? "").slice(0, 100), source, kind };
}

function scanRoot(base: string, source: SkillInfo["source"]): SkillInfo[] {
  const out: SkillInfo[] = [];
  const skillsDir = path.join(base, "skills");
  for (const e of listDir(skillsDir)) {
    if (e.name.startsWith(".") || !isDirLike(skillsDir, e)) continue;
    const text = readHead(path.join(skillsDir, e.name, "SKILL.md"));
    if (text === null) continue;
    const info = toInfo(parseFrontMatter(text), e.name, source, "skill");
    if (info) out.push(info);
  }
  const commandsDir = path.join(base, "commands");
  for (const e of listDir(commandsDir)) {
    if (e.name.startsWith(".") || !e.name.endsWith(".md")) continue;
    const text = readHead(path.join(commandsDir, e.name));
    if (text === null) continue;
    const info = toInfo(parseFrontMatter(text), e.name.slice(0, -3), source, "command");
    if (info) out.push(info);
  }
  return out;
}

export function listSkills(projectPath: string, configDir = claudeConfigDir()): SkillInfo[] {
  const byName = new Map<string, SkillInfo>();
  // Lowest priority first so later entries win: project command < project skill < personal command < personal skill.
  const ordered = [...scanRoot(path.join(projectPath, ".claude"), "project"), ...scanRoot(configDir, "personal")].sort(
    (a, b) => rank(a) - rank(b),
  );
  for (const s of ordered) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_SKILLS);
}

function rank(s: SkillInfo): number {
  return (s.source === "personal" ? 2 : 0) + (s.kind === "skill" ? 1 : 0);
}

/**
 * Whether OpenAI's Codex plugin for Claude Code (codex@openai-codex) is installed, so the phone
 * can offer its /codex: commands. Read-only, best effort: Claude Code keeps installed plugins in
 * <config dir>/plugins/installed_plugins.json ({ plugins: { "name@marketplace": … } }) and lets
 * settings.json turn one off with enabledPlugins["name@marketplace"] = false.
 *   "installed"  listed and not turned off
 *   "disabled"   listed but turned off in settings.json
 *   "missing"    not listed (or no plugin file at all)
 *   "unknown"    the plugin file exists but could not be read
 */
export type CodexPluginState = "installed" | "disabled" | "missing" | "unknown";

export function codexPluginState(configDir = claudeConfigDir()): CodexPluginState {
  const file = path.join(configDir, "plugins", "installed_plugins.json");
  if (!fs.existsSync(file)) return "missing";
  let installed: unknown;
  try {
    installed = readJsonFile(file);
  } catch {
    return "unknown";
  }
  const plugins = (installed as { plugins?: unknown } | null)?.plugins;
  if (!plugins || typeof plugins !== "object") return "unknown";
  const key = Object.keys(plugins).find((k) => /^codex@/.test(k));
  if (!key) return "missing";
  try {
    const settings = path.join(configDir, "settings.json");
    const enabled = fs.existsSync(settings) ? (readJsonFile(settings) as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins : undefined;
    if (enabled && enabled[key] === false) return "disabled";
  } catch {
    // A broken settings.json does not hide the buttons; Claude Code itself will complain about it.
  }
  return "installed";
}

/** Reads a small JSON file whole; throws if it is missing, too big or not JSON. */
function readJsonFile(file: string): unknown {
  if (fs.statSync(file).size > 4 * 1024 * 1024) throw new Error("too big");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** A "/" candidate for the phone's input box: a skill, a plugin's command or a built-in command. */
export interface SlashCommand {
  name: string; // without the leading "/"
  description: string;
  argumentHint: string;
  source: "personal" | "project" | "plugin" | "builtin";
}

/**
 * Built-in Claude Code commands worth offering on a phone. Claude Code's own "/" menu has more;
 * these are the long-standing ones.
 */
const BUILTIN_COMMANDS: [string, string][] = [
  ["clear", "会話を消して始め直す"],
  ["compact", "会話を要約して文脈を空ける"],
  ["context", "文脈の使用量を見る"],
  ["model", "モデルを選ぶ"],
  ["usage", "プランの使用量を見る"],
  ["resume", "前の会話を開く"],
  ["memory", "メモリ（CLAUDE.md）を編集する"],
  ["init", "CLAUDE.md を作る"],
  ["config", "設定を開く"],
  ["plugin", "プラグインを入れる・管理する"],
  ["help", "使い方"],
];

/** Commands and skills of installed, enabled plugins, named "<plugin>:<name>" as Claude Code does. */
export function listPluginCommands(configDir = claudeConfigDir()): SlashCommand[] {
  let installed: unknown;
  let enabled: Record<string, unknown> | undefined;
  try {
    installed = readJsonFile(path.join(configDir, "plugins", "installed_plugins.json"));
  } catch {
    return [];
  }
  try {
    enabled = (readJsonFile(path.join(configDir, "settings.json")) as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins;
  } catch {
    enabled = undefined;
  }
  const plugins = (installed as { plugins?: Record<string, unknown> } | null)?.plugins;
  if (!plugins || typeof plugins !== "object") return [];
  const out: SlashCommand[] = [];
  for (const [key, entries] of Object.entries(plugins)) {
    if (enabled && enabled[key] === false) continue;
    const entry = Array.isArray(entries) ? (entries[0] as { installPath?: unknown } | undefined) : undefined;
    const root = typeof entry?.installPath === "string" ? entry.installPath : "";
    if (!root || !path.isAbsolute(root)) continue;
    let pluginName = key.split("@")[0];
    try {
      const manifest = readJsonFile(path.join(root, ".claude-plugin", "plugin.json")) as { name?: unknown } | null;
      if (typeof manifest?.name === "string" && /^[A-Za-z0-9._-]+$/.test(manifest.name)) pluginName = manifest.name;
    } catch {
      /* no manifest: the key's name */
    }
    for (const s of scanRoot(root, "personal")) {
      out.push({ name: `${pluginName}:${s.name}`, description: s.description, argumentHint: s.argumentHint, source: "plugin" });
    }
  }
  return out.slice(0, MAX_SKILLS);
}

/** Everything the phone offers after "/": skills first, then plugins, then built-ins. */
export function listSlashCommands(projectPath: string, configDir = claudeConfigDir()): SlashCommand[] {
  const seen = new Set<string>();
  const out: SlashCommand[] = [];
  const add = (c: SlashCommand) => {
    if (seen.has(c.name)) return;
    seen.add(c.name);
    out.push(c);
  };
  for (const s of listSkills(projectPath, configDir)) add({ name: s.name, description: s.description, argumentHint: s.argumentHint, source: s.source });
  for (const c of listPluginCommands(configDir)) add(c);
  for (const [name, description] of BUILTIN_COMMANDS) add({ name, description, argumentHint: "", source: "builtin" });
  return out;
}
