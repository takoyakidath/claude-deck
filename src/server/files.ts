import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * File names for "@" in the phone's input box: the project's files, as git sees them (tracked and
 * untracked, without ignored ones), or a shallow walk for a folder that is not a git repository.
 * Read-only; lists names, never contents. Kept for a short while per project.
 */
const MAX_FILES = 20_000;
const KEEP_MS = 30_000;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".venv", "__pycache__", ".next", "target"]);

const cache = new Map<string, { at: number; files: string[] }>();

function gitFiles(dir: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { maxBuffer: 32 * 1024 * 1024, timeout: 5000 },
      (err, stdout) => resolve(err ? null : stdout.split("\0").filter(Boolean).slice(0, MAX_FILES)),
    );
  });
}

function walk(root: string): string[] {
  const out: string[] = [];
  const stack: [string, number][] = [["", 0]];
  while (stack.length > 0 && out.length < MAX_FILES) {
    const [rel, depth] = stack.pop()!;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const it of items) {
      const p = rel ? `${rel}/${it.name}` : it.name;
      if (it.isDirectory()) {
        if (!SKIP_DIRS.has(it.name) && !it.name.startsWith(".") && depth < 6) stack.push([p, depth + 1]);
      } else if (it.isFile()) out.push(p);
    }
  }
  return out;
}

export async function projectFiles(dir: string, now = Date.now()): Promise<string[]> {
  const c = cache.get(dir);
  if (c && now - c.at < KEEP_MS) return c.files;
  const files = fs.existsSync(path.join(dir, ".git")) ? ((await gitFiles(dir)) ?? walk(dir)) : walk(dir);
  cache.set(dir, { at: now, files });
  return files;
}

/** Best matches for what was typed after "@": file name first, then anywhere in the path. */
export function matchFiles(files: string[], query: string, limit = 30): string[] {
  const q = query.toLowerCase();
  if (!q) return files.slice().sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).slice(0, limit);
  const scored: [number, string][] = [];
  for (const f of files) {
    const lower = f.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    let score: number;
    if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lower.startsWith(q)) score = 2;
    else if (lower.includes(q)) score = 3;
    else continue;
    scored.push([score, f]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1]));
  return scored.slice(0, limit).map(([, f]) => f);
}
