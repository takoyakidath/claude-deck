import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Project {
  /** "<host>/<owner>/<repo>" */
  id: string;
  host: string;
  owner: string;
  repo: string;
  path: string;
  /** Milliseconds; newest of the directory and .git/index mtimes. */
  modifiedAt: number;
}

const NAME_RE = /^[A-Za-z0-9._-]+$/;

export function validName(s: string): boolean {
  return NAME_RE.test(s) && s !== "." && s !== ".." && s.length <= 100;
}

function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function mtime(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** Scans <root>/<host>/<owner>/<repo>. */
export function scanProjects(root: string): Project[] {
  const out: Project[] = [];
  for (const host of listDirs(root)) {
    for (const owner of listDirs(path.join(root, host))) {
      for (const repo of listDirs(path.join(root, host, owner))) {
        const p = path.join(root, host, owner, repo);
        out.push({
          id: `${host}/${owner}/${repo}`,
          host,
          owner,
          repo,
          path: p,
          modifiedAt: Math.max(mtime(p), mtime(path.join(p, ".git", "index")), mtime(path.join(p, ".git", "HEAD"))),
        });
      }
    }
  }
  return out;
}

export function projectFromId(root: string, id: string): Project | null {
  const parts = id.split("/");
  if (parts.length !== 3 || !parts.every(validName)) return null;
  const [host, owner, repo] = parts;
  const p = path.join(root, host, owner, repo);
  if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return null;
  return { id, host, owner, repo, path: p, modifiedAt: mtime(p) };
}

function run(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: timeoutMs,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, _stdout, stderr) => {
        if (err) reject(new Error(String(stderr).trim().split("\n").slice(-3).join("\n") || err.message));
        else resolve();
      },
    );
  });
}

export async function createEmptyProject(
  root: string,
  host: string,
  owner: string,
  repo: string,
  gitInit: boolean,
): Promise<Project> {
  if (![host, owner, repo].every(validName)) throw new UserError("名前に使えない文字があります（英数字と . _ - だけ）");
  const p = path.join(root, host, owner, repo);
  if (fs.existsSync(p)) throw new UserError("同じ名前のフォルダがもうあります");
  fs.mkdirSync(p, { recursive: true });
  if (gitInit) await run("git", ["init", "-q"], p, 30_000);
  return projectFromId(root, `${host}/${owner}/${repo}`)!;
}

export const PLAN_FILE = "KIKAKU.md";
const MAX_PLAN = 100_000;

/**
 * A new project from a plan: folder, git (main), the plan as KIKAKU.md and, when asked, a private
 * GitHub repository as origin (gh CLI, nothing is pushed). When a step fails, the folder made here
 * is removed again, so the same name can be retried.
 */
export async function createProjectFromPlan(
  root: string,
  owner: string,
  repo: string,
  plan: string,
  github: boolean,
): Promise<Project> {
  if (!plan.trim()) throw new UserError("企画書が空です");
  if (plan.length > MAX_PLAN) throw new UserError("企画書が長すぎます");
  // gh would read a leading "-" as an option.
  if (owner.startsWith("-") || repo.startsWith("-")) throw new UserError("名前の先頭に - は使えません");
  const proj = await createEmptyProject(root, "github.com", owner, repo, false);
  try {
    await run("git", ["init", "-q", "-b", "main"], proj.path, 30_000);
    fs.writeFileSync(path.join(proj.path, PLAN_FILE), plan.trimEnd() + "\n");
    if (github) {
      await run("gh", ["repo", "create", `${owner}/${repo}`, "--private", "--source", ".", "--remote", "origin"], proj.path, 60_000).catch((e) => {
        throw new UserError(`GitHub のリポジトリを作れませんでした（${(e as Error).message}）`);
      });
    }
  } catch (e) {
    fs.rmSync(proj.path, { recursive: true, force: true });
    throw e;
  }
  return proj;
}

export interface ParsedRepoUrl {
  url: string;
  host: string;
  owner: string;
  repo: string;
}

/**
 * Accepts https://host/owner/repo(.git), ssh://git@host/owner/repo(.git),
 * git@host:owner/repo(.git) and owner/repo (GitHub). Other schemes (ext::, file://, ...) are refused.
 */
export function parseRepoUrl(input: string): ParsedRepoUrl {
  const s = input.trim();
  let host: string, owner: string, repo: string, url: string;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/))) {
    host = "github.com";
    [, owner, repo] = m;
    repo = repo.replace(/\.git$/, "");
    url = `https://github.com/${owner}/${repo}.git`;
  } else if ((m = s.match(/^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/))) {
    [, host, owner, repo] = m;
    url = s;
  } else if ((m = s.match(/^ssh:\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/))) {
    [, host, owner, repo] = m;
    url = s;
  } else if ((m = s.match(/^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/))) {
    [, host, owner, repo] = m;
    url = s;
  } else {
    throw new UserError("この形の URL には対応していません（https / ssh / git@host:owner/repo / owner/repo）");
  }
  host = host.replace(/:\d+$/, "");
  if (![host, owner, repo].every(validName)) throw new UserError("URL に使えない文字があります");
  return { url, host, owner, repo };
}

export async function cloneProject(root: string, input: string): Promise<Project> {
  const parsed = parseRepoUrl(input);
  const dest = path.join(root, parsed.host, parsed.owner, parsed.repo);
  if (fs.existsSync(dest)) throw new UserError("このリポジトリはもうあります");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // ghq layout, plain git clone: same place ghq get would use when ghq.root is this root.
  await run("git", ["clone", "--", parsed.url, dest], root, 10 * 60_000);
  return projectFromId(root, `${parsed.host}/${parsed.owner}/${parsed.repo}`)!;
}

/** Claude Code keeps conversations in ~/.claude/projects/<path with non-alphanumerics as ->. */
export function claudeHistoryDir(projectPath: string): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  return path.join(configDir, "projects", path.resolve(projectPath).replace(/[^A-Za-z0-9]/g, "-"));
}

/** Best effort. Used only to pick the default of "続きから / 新しく". */
export function hasClaudeHistory(projectPath: string): boolean {
  const dir = claudeHistoryDir(projectPath);
  try {
    return fs.readdirSync(dir).some((f) => f.endsWith(".jsonl"));
  } catch {
    return false;
  }
}

export class UserError extends Error {}
