/**
 * Claude Code status line command, installed by `claude-deck install-hooks`.
 * Saves the plan's usage limits that Claude Code passes in (rate_limits) for claude-deck's usage
 * screen, and prints them as the status line ("5h 23% · 週 41%"). Always exits 0.
 */
import { defaultDataDir, expandHome } from "../server/config.ts";
import { parseStatusInput, saveRateLimits, statusText } from "../server/ratelimits.ts";

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let input: unknown;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return;
  }
  const limits = parseStatusInput(input);
  if (!limits) return;
  try {
    saveRateLimits(expandHome(process.env.CLAUDE_DECK_DATA_DIR ?? defaultDataDir()), limits);
  } catch {
    /* the line still shows */
  }
  process.stdout.write(statusText(limits));
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
