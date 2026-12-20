/**
 * Claude Code hook: tells claude-deck what state a session is in.
 * Installed by `claude-deck install-hooks`. It only acts inside sessions started by claude-deck
 * (CLAUDE_DECK_SESSION is set there). It never prints anything and always exits 0, so it cannot
 * change Claude Code's behaviour.
 */
import fs from "node:fs";
import { defaultDataDir, expandHome } from "../server/config.ts";
import { authPaths } from "../server/auth.ts";

async function main(): Promise<void> {
  const session = process.env.CLAUDE_DECK_SESSION;
  const base = process.env.CLAUDE_DECK_URL;
  if (!session || !base) return;

  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return;
  }

  const dataDir = expandHome(process.env.CLAUDE_DECK_DATA_DIR ?? defaultDataDir());
  let token: string;
  try {
    token = fs.readFileSync(authPaths(dataDir).hookToken, "utf8").trim();
  } catch {
    return;
  }

  const message = typeof input.last_assistant_message === "string" ? firstLine(input.last_assistant_message) : undefined;
  await fetch(new URL("/api/hook", base), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      session,
      event: input.hook_event_name,
      notificationType: input.notification_type,
      message,
      error: typeof input.error === "string" ? input.error.slice(0, 64) : undefined,
    }),
    signal: AbortSignal.timeout(1500),
  });
}

function firstLine(s: string): string {
  const line = s.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.slice(0, 200);
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
