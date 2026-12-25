import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// ---------- images sent from the phone ----------

/** Folder inside the project where images from the phone are kept; git is told to ignore it. */
export const UPLOAD_DIR = ".claude-deck-uploads";
export const MAX_UPLOAD = 15 * 1024 * 1024;
const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

export function uploadExt(contentType: string): string | null {
  return IMAGE_EXT[contentType.split(";")[0].trim().toLowerCase()] ?? null;
}

/** Saves an image in the project and returns its path relative to the project. */
export function saveUpload(projectPath: string, ext: string, data: Buffer, now = new Date()): string {
  const dir = path.join(projectPath, UPLOAD_DIR);
  fs.mkdirSync(dir, { recursive: true });
  ignoreInGit(projectPath);
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const name = `${stamp}-${crypto.randomBytes(3).toString("hex")}.${ext}`;
  fs.writeFileSync(path.join(dir, name), data, { mode: 0o644, flag: "wx" });
  return `${UPLOAD_DIR}/${name}`;
}

/** Adds the upload folder to .git/info/exclude (local only; .gitignore is not touched). */
function ignoreInGit(projectPath: string): void {
  const gitDir = path.join(projectPath, ".git");
  if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) return;
  const exclude = path.join(gitDir, "info", "exclude");
  let text = "";
  try {
    text = fs.readFileSync(exclude, "utf8");
  } catch {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
  }
  if (text.split("\n").some((l) => l.trim() === `/${UPLOAD_DIR}/`)) return;
  fs.appendFileSync(exclude, `${text && !text.endsWith("\n") ? "\n" : ""}/${UPLOAD_DIR}/\n`);
}

// ---------- what changed in the project (git) ----------

export interface ChangedFile {
  path: string;
  /** Two-letter git status, e.g. " M", "A ", "??". */
  status: string;
  added: number;
  removed: number;
  /** Unified diff against HEAD (or the new file's text); "" for binary or too big. */
  diff: string;
}
export interface Changes {
  git: boolean;
  branch: string;
  files: ChangedFile[];
  truncated: boolean;
}

const MAX_DIFF = 400 * 1024;
const MAX_FILES = 200;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, "-c", "core.quotepath=off", ...args], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) =>
      err ? reject(err) : resolve(out),
    );
  });
}

export async function projectChanges(projectPath: string): Promise<Changes> {
  if (!fs.existsSync(path.join(projectPath, ".git"))) return { git: false, branch: "", files: [], truncated: false };
  const branch = (await git(projectPath, ["branch", "--show-current"]).catch(() => "")).trim();
  const status = await git(projectPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const entries: { path: string; status: string }[] = [];
  const parts = status.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.length < 4) continue;
    const st = p.slice(0, 2);
    entries.push({ status: st, path: p.slice(3) });
    if (st[0] === "R" || st[0] === "C") i++; // the old name follows
  }
  const hasHead = await git(projectPath, ["rev-parse", "--verify", "-q", "HEAD"]).then(
    () => true,
    () => false,
  );
  const numstat = new Map<string, [number, number]>();
  if (hasHead) {
    for (const line of (await git(projectPath, ["diff", "HEAD", "--numstat"]).catch(() => "")).split("\n")) {
      const [a, r, f] = line.split("\t");
      if (f) numstat.set(f, [Number(a) || 0, Number(r) || 0]);
    }
  }
  let budget = MAX_DIFF;
  let truncated = entries.length > MAX_FILES;
  const files: ChangedFile[] = [];
  for (const e of entries.slice(0, MAX_FILES)) {
    let diff = "";
    let [added, removed] = numstat.get(e.path) ?? [0, 0];
    if (budget > 0) {
      if (e.status === "??" || !hasHead) {
        const text = readSmallText(path.join(projectPath, e.path), budget);
        if (text !== null) {
          const lines = text.split("\n");
          if (lines.at(-1) === "") lines.pop();
          added = lines.length;
          diff = lines.map((l) => `+${l}`).join("\n");
        }
      } else {
        diff = await git(projectPath, ["diff", "HEAD", "--no-color", "--no-ext-diff", "--", e.path]).catch(() => "");
        diff = diff.split("\n").slice(4).join("\n"); // drop the diff/index/---/+++ header
      }
      if (diff.length > budget) {
        diff = "";
        truncated = true;
      }
      budget -= diff.length;
    } else truncated = true;
    files.push({ path: e.path, status: e.status, added, removed, diff });
  }
  return { git: true, branch, files, truncated };
}

/** A text file's contents, or null for a binary, missing or too big one. */
function readSmallText(file: string, limit: number): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > limit) return null;
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

// ---------- phrases sent with one tap ----------

export const DEFAULT_TEMPLATES = ["続けて", "テストを流して結果を教えて", "コミットして", "今の変更を説明して", "/compact"];
const MAX_TEMPLATES = 30;

export function templatesFile(dataDir: string): string {
  return path.join(dataDir, "templates.json");
}

export function loadTemplates(dataDir: string): string[] {
  try {
    const v = JSON.parse(fs.readFileSync(templatesFile(dataDir), "utf8")) as unknown;
    if (Array.isArray(v)) return cleanTemplates(v);
  } catch {
    /* none saved yet */
  }
  return [...DEFAULT_TEMPLATES];
}

export function cleanTemplates(v: unknown[]): string[] {
  return v
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim().slice(0, 1000))
    .filter((t) => t.length > 0)
    .slice(0, MAX_TEMPLATES);
}

export function saveTemplates(dataDir: string, list: string[]): void {
  const file = templatesFile(dataDir);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
