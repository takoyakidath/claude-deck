import { execFile } from "node:child_process";

/**
 * Repository suggestions for "clone" on the phone: the user's own GitHub repositories and the
 * most recently pushed ones of their organizations, read with the gh CLI (its own login).
 * Read-only; kept for 10 minutes. Without gh or its login the list is just empty.
 */
export interface RepoSuggestion {
  /** "owner/name" */
  name: string;
  description: string;
  pushedAt: number;
  private: boolean;
}

const KEEP_MS = 10 * 60_000;
const OWN_LIMIT = 200;
const ORG_LIMIT = 30;
const MAX_ORGS = 15;

let cache: { at: number; repos: RepoSuggestion[]; error?: string } | null = null;
let pending: Promise<{ repos: RepoSuggestion[]; error?: string }> | null = null;

function gh(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(String(stderr || err.message).trim().split("\n")[0])) : resolve(stdout),
    );
  });
}

type Raw = { nameWithOwner?: unknown; description?: unknown; pushedAt?: unknown; isPrivate?: unknown };

function toSuggestions(json: string): RepoSuggestion[] {
  const out: RepoSuggestion[] = [];
  for (const r of JSON.parse(json) as Raw[]) {
    if (typeof r.nameWithOwner !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(r.nameWithOwner)) continue;
    out.push({
      name: r.nameWithOwner,
      description: typeof r.description === "string" ? r.description.slice(0, 200) : "",
      pushedAt: Date.parse(String(r.pushedAt)) || 0,
      private: r.isPrivate === true,
    });
  }
  return out;
}

const FIELDS = "nameWithOwner,description,pushedAt,isPrivate";

async function load(): Promise<{ repos: RepoSuggestion[]; error?: string }> {
  let own: RepoSuggestion[];
  try {
    own = toSuggestions(await gh(["repo", "list", "--limit", String(OWN_LIMIT), "--json", FIELDS]));
  } catch (e) {
    return { repos: [], error: `gh で GitHub の一覧を読めませんでした（${(e as Error).message}）。gh auth login 済みか確かめてください。` };
  }
  let orgs: string[] = [];
  try {
    orgs = (await gh(["api", "user/orgs", "--jq", ".[].login"])).split("\n").filter((o) => /^[\w.-]+$/.test(o)).slice(0, MAX_ORGS);
  } catch {
    /* own repositories are enough */
  }
  const fromOrgs = await Promise.all(
    orgs.map((o) => gh(["repo", "list", o, "--limit", String(ORG_LIMIT), "--json", FIELDS]).then(toSuggestions, () => [])),
  );
  const seen = new Set<string>();
  // Own repositories first (newest push first), then the organizations' ones.
  const byPush = (a: RepoSuggestion, b: RepoSuggestion) => b.pushedAt - a.pushedAt;
  const repos = [...own.sort(byPush), ...fromOrgs.flat().sort(byPush)].filter(
    (r) => !seen.has(r.name.toLowerCase()) && seen.add(r.name.toLowerCase()),
  );
  return { repos };
}

export async function repoSuggestions(now = Date.now(), refresh = false): Promise<{ repos: RepoSuggestion[]; error?: string }> {
  if (!refresh && cache && now - cache.at < KEEP_MS) return cache;
  pending ??= load().finally(() => (pending = null));
  const r = await pending;
  cache = { at: Date.now(), ...r };
  return r;
}
