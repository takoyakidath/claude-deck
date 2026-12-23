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
