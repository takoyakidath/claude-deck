import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { authPaths, loadSecrets, setPassword } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { parseConnectCode, saveProgressTarget } from "./progress.ts";
import { startServer } from "./server.ts";
import { findChromium } from "./browser.ts";
import { wslExposure } from "./wsl.ts";
import { findDockerSocket } from "./docker.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url)); // dist/
const HOOK_MARK = "# claude-deck-hook";
/** Events the hook listens to. Kept to long-standing ones so older Claude Code versions accept the settings. */
const HOOK_EVENTS = ["UserPromptSubmit", "PostToolUse", "PermissionRequest", "Notification", "Stop", "StopFailure", "SessionStart", "SessionEnd"];

const USAGE = `claude-deck <command>

  serve              サーバーを起動する
  set-password       ログインパスワードを設定する（--stdin で標準入力から1行）
  install-hooks      Claude Code の hooks を ~/.claude/settings.json に追加する（--dry-run で表示だけ）
  uninstall-hooks    追加した hooks を外す
  install-service    systemd ユーザーサービスのファイルを書き出す
  set-tunnel-token   Cloudflare Tunnel のトークンを保存する（権限 600。--stdin で標準入力から1行）
  install-tunnel-service  cloudflared を systemd ユーザーサービスにするファイルを書き出す
  connect-ideas      企画サイト（idea-manager）に進み具合を送る（--stdin で接続コードを1行、--off でやめる）
  doctor             必要なものがそろっているか確かめる
`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "serve":
      return serve();
    case "set-password":
      return setPasswordCmd(rest.includes("--stdin"));
    case "install-hooks":
      return installHooks(rest.includes("--dry-run"));
    case "uninstall-hooks":
      return uninstallHooks();
    case "install-service":
      return installService();
    case "set-tunnel-token":
      return setTunnelTokenCmd(rest.includes("--stdin"));
    case "install-tunnel-service":
      return installTunnelService();
    case "connect-ideas":
      return connectIdeasCmd(rest);
    case "doctor":
      return doctor();
    default:
      process.stdout.write(USAGE);
      return cmd ? 1 : 0;
  }
}

async function serve(): Promise<number> {
  const cfg = loadConfig();
  const secrets = loadSecrets(cfg.dataDir);
  // Replaces the list of push service hosts; meant for testing against a local push server.
  const pushHosts = process.env.CLAUDE_DECK_PUSH_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean);
  // Tests only: fetch Cloudflare Access signing keys from a local server. Loopback addresses only.
  const certs = process.env.CLAUDE_DECK_CF_ACCESS_CERTS_URL;
  if (certs && !/^http:\/\/127\.0\.0\.1:\d+\//.test(certs)) throw new Error("CLAUDE_DECK_CF_ACCESS_CERTS_URL is for tests and must be http://127.0.0.1:<port>/...");
  const srv = await startServer(cfg, secrets, {
    pushHostSuffixes: pushHosts?.length ? pushHosts : undefined,
    accessCertsUrl: certs || undefined,
  });
  const stop = () => {
    // tmux sessions keep running; only the web server stops.
    srv.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return new Promise(() => {});
}

function ask(prompt: string, hidden: boolean): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const anyRl = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WritableStream };
      anyRl._writeToOutput = (s: string) => {
        if (s.startsWith(prompt)) anyRl.output.write(prompt);
        else if (s.includes("\n") || s.includes("\r")) anyRl.output.write("\n");
      };
    }
    rl.question(prompt, (a) => {
      rl.close();
      resolve(a);
    });
  });
}

async function setPasswordCmd(fromStdin: boolean): Promise<number> {
  const cfg = loadConfig();
  let pw: string;
  if (fromStdin) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    pw = Buffer.concat(chunks).toString("utf8").split("\n")[0];
  } else {
    if (!process.stdin.isTTY) {
      console.error("端末から実行するか、--stdin を付けてください");
      return 1;
    }
    pw = await ask("新しいパスワード: ", true);
    const again = await ask("もう一度: ", true);
    if (pw !== again) {
      console.error("一致しません");
      return 1;
    }
  }
  try {
    setPassword(cfg.dataDir, pw);
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  console.log(`保存しました: ${authPaths(cfg.dataDir).auth}（権限 600）。ログイン中のブラウザはすべてログアウトされます。`);
  return 0;
}

function claudeSettingsPath(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  return path.join(dir, "settings.json");
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function hookCommand(): string {
  const hookJs = path.join(HERE, "hook.js");
  return `[ -n "$CLAUDE_DECK_SESSION" ] && ${shQuote(process.execPath)} ${shQuote(hookJs)}; exit 0 ${HOOK_MARK}`;
}

type HookEntry = { type?: string; command?: string; timeout?: number };
type HookGroup = { matcher?: string; hooks?: HookEntry[] };
type Settings = { hooks?: Record<string, HookGroup[]> } & Record<string, unknown>;

function stripOurs(settings: Settings): Settings {
  if (!settings.hooks) return settings;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !(h.command ?? "").includes(HOOK_MARK)) }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length > 0) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return settings;
}

function readSettings(file: string): Settings {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  return text.trim() ? (JSON.parse(text) as Settings) : {};
}

function writeSettings(file: string, settings: Settings): void {
  if (fs.existsSync(file)) {
    const backup = `${file}.bak-claude-deck-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(file, backup);
    console.log(`元のファイルを残しました: ${backup}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function statusLineCommand(): string {
  return `${shQuote(process.execPath)} ${shQuote(path.join(HERE, "statusline.js"))}; exit 0 ${HOOK_MARK}`;
}

/** Sets claude-deck's status line, unless the user already has one of their own. */
function addStatusLine(settings: Settings): string {
  const cur = settings.statusLine as { command?: unknown } | undefined;
  if (cur && !String(cur.command ?? "").includes(HOOK_MARK)) {
    return "ステータスラインは自分のものが設定済みなので変えません（使用量の％は出ません）。";
  }
  settings.statusLine = { type: "command", command: statusLineCommand(), padding: 0 };
  return "ステータスラインに使用量（5時間枠・週）の％を出し、claude-deck の使用量の画面にも渡します。";
}

function removeStatusLine(settings: Settings): void {
  const cur = settings.statusLine as { command?: unknown } | undefined;
  if (cur && String(cur.command ?? "").includes(HOOK_MARK)) delete settings.statusLine;
}

function installHooks(dryRun: boolean): number {
  if (!fs.existsSync(path.join(HERE, "hook.js")) || !fs.existsSync(path.join(HERE, "statusline.js"))) {
    console.error("dist/hook.js か dist/statusline.js がありません。先に npm run build を実行してください。");
    return 1;
  }
  const file = claudeSettingsPath();
  const settings = stripOurs(readSettings(file));
  settings.hooks ??= {};
  for (const ev of HOOK_EVENTS) {
    settings.hooks[ev] ??= [];
    settings.hooks[ev].push({ hooks: [{ type: "command", command: hookCommand(), timeout: 5 }] });
  }
  const statusNote = addStatusLine(settings);
  if (dryRun) {
    console.log(JSON.stringify(settings, null, 2));
    return 0;
  }
  writeSettings(file, settings);
  console.log(`${file} に hooks を追加しました（${HOOK_EVENTS.join(", ")}）。既に動いている claude には次の起動から効きます。`);
  console.log(statusNote);
  return 0;
}

function uninstallHooks(): number {
  const file = claudeSettingsPath();
  if (!fs.existsSync(file)) {
    console.log("設定ファイルがありません。何もしません。");
    return 0;
  }
  const settings = stripOurs(readSettings(file));
  removeStatusLine(settings);
  writeSettings(file, settings);
  console.log(`${file} から claude-deck の hooks とステータスラインを外しました。`);
  return 0;
}

function installService(): number {
  const unitDir = path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "systemd", "user");
  const unit = path.join(unitDir, "claude-deck.service");
  const content = `[Unit]
Description=claude-deck (Claude Code remote GUI)
After=network.target

[Service]
Type=simple
ExecStart=${process.execPath} ${path.join(HERE, "cli.js")} serve
Environment=PATH=${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}
Restart=on-failure
RestartSec=3
# Only stop the web server. tmux (and the Claude Code sessions in it) must survive a restart.
KillMode=process

[Install]
WantedBy=default.target
`;
  fs.mkdirSync(unitDir, { recursive: true });
  fs.writeFileSync(unit, content);
  console.log(`書き出しました: ${unit}

続けてこれを実行してください:
  systemctl --user daemon-reload
  systemctl --user enable --now claude-deck
  sudo loginctl enable-linger ${os.userInfo().username}
`);
  return 0;
}

/** The Cloudflare Tunnel token lives here, as TUNNEL_TOKEN=..., readable only by this user. */
function tunnelEnvPath(dataDir: string): string {
  return path.join(dataDir, "cloudflared.env");
}

async function connectIdeasCmd(args: string[]): Promise<number> {
  const { dataDir } = loadConfig();
  const restart = "動いている claude-deck は、起動し直すと切り替わります。";
  if (args.includes("--off")) {
    saveProgressTarget(dataDir, null);
    console.log(`企画サイトへの送信をやめました。${restart}`);
    return 0;
  }
  let code: string;
  if (args.includes("--stdin")) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    code = Buffer.concat(chunks).toString("utf8").split("\n")[0];
  } else if (process.stdin.isTTY) {
    code = await ask("企画サイトの「設定」で出した接続コード: ", true);
  } else {
    console.error("端末から実行するか、--stdin を付けてください");
    return 1;
  }
  const target = parseConnectCode(code);
  if (!target) {
    console.error("接続コードの形が違います（https://…/#… の全体を貼ってください）");
    return 1;
  }
  saveProgressTarget(dataDir, target);
  console.log(`${target.url} に進み具合を送ります。${restart}`);
  return 0;
}

async function setTunnelTokenCmd(fromStdin: boolean): Promise<number> {
  const cfg = loadConfig();
  let token: string;
  if (fromStdin) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    token = Buffer.concat(chunks).toString("utf8").split("\n")[0];
  } else {
    if (!process.stdin.isTTY) {
      console.error("端末から実行するか、--stdin を付けてください");
      return 1;
    }
    token = await ask("トンネルのトークン（表示されません）: ", true);
  }
  token = token.trim();
  // The dashboard's install command may be pasted whole; keep only the token at its end.
  token = token.split(/\s+/).pop() ?? "";
  if (!/^[A-Za-z0-9+/=_-]{40,}$/.test(token)) {
    console.error("トークンの形ではありません。Cloudflare の画面に出る長い文字列（eyJ… で始まるもの）を貼ってください");
    return 1;
  }
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const file = tunnelEnvPath(cfg.dataDir);
  fs.writeFileSync(file, `TUNNEL_TOKEN=${token}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  console.log(`保存しました: ${file}（権限 600）。リポジトリには入りません。`);
  return 0;
}

function installTunnelService(): number {
  const cfg = loadConfig();
  const cloudflared = which("bash", ["-lc", "command -v cloudflared"]);
  if (!cloudflared) {
    console.error("cloudflared が見つかりません。README の「Cloudflare Tunnel で外から使う」の手順で入れてください。");
    return 1;
  }
  const envFile = tunnelEnvPath(cfg.dataDir);
  if (!fs.existsSync(envFile)) {
    console.error(`トークンがまだありません。先に claude-deck set-tunnel-token を実行してください（${envFile}）`);
    return 1;
  }
  const unitDir = path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "systemd", "user");
  const unit = path.join(unitDir, "claude-deck-tunnel.service");
  const content = `[Unit]
Description=Cloudflare Tunnel for claude-deck
After=network-online.target claude-deck.service
Wants=network-online.target

[Service]
Type=simple
# TUNNEL_TOKEN comes from this file (mode 600), so the token is never written into the unit.
EnvironmentFile=${envFile}
ExecStart=${cloudflared} tunnel --no-autoupdate run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
  fs.mkdirSync(unitDir, { recursive: true });
  fs.writeFileSync(unit, content);
  console.log(`書き出しました: ${unit}

続けてこれを実行してください:
  systemctl --user daemon-reload
  systemctl --user enable --now claude-deck-tunnel
  journalctl --user -u claude-deck-tunnel -f   # 「Registered tunnel connection」が出れば OK
`);
  return 0;
}

function which(cmd: string, args: string[]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0];
  } catch {
    return null;
  }
}

function playwrightMcpCommand(port: number): string {
  return `claude mcp add --transport stdio --scope user playwright -- npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:${port}`;
}

function doctor(): number {
  const cfg = loadConfig();
  let ok = true;
  const line = (good: boolean, label: string, detail: string) => {
    if (!good) ok = false;
    console.log(`${good ? "OK " : "NG "} ${label}: ${detail}`);
  };
  line(true, "node", process.version);
  const tmux = which("tmux", ["-V"]);
  line(!!tmux, "tmux", tmux ?? "見つかりません（sudo apt install tmux）");
  const claude = which("bash", ["-lc", `command -v ${cfg.claudeCommand.split(" ")[0]}`]);
  line(!!claude, "claude", claude ?? "ログインシェルの PATH に見つかりません");
  // Codex is optional: report it, but its absence is not a failure.
  const codex = which("bash", ["-lc", `command -v ${cfg.codexCommand.split(" ")[0]}`]);
  console.log(`${codex ? "OK " : "-- "} codex: ${codex ?? "入っていません（任意。Codex でも開きたいときだけ）"}`);
  line(fs.existsSync(cfg.ghqRoot), "ghqRoot", cfg.ghqRoot);
  const paths = authPaths(cfg.dataDir);
  try {
    const s = loadSecrets(cfg.dataDir);
    line(!!s.passwordHash, "password", s.passwordHash ? "設定済み" : "未設定（claude-deck set-password）");
  } catch (e) {
    line(false, "secrets", (e as Error).message);
  }
  line(fs.existsSync(paths.hookToken), "hook-token", paths.hookToken);
  let hooks = false;
  try {
    hooks = JSON.stringify(readSettings(claudeSettingsPath())).includes(HOOK_MARK);
  } catch {
    /* unreadable settings */
  }
  line(hooks, "hooks", hooks ? "入っています" : "未設定（claude-deck install-hooks）。無くても動きますが状態判定が推測になります");
  line(true, "listen", `${cfg.host}:${cfg.port}`);
  if (cfg.dockerSocket === "off") console.log("-- docker: オフ（コンテナの画面は出しません）");
  else {
    const sock = findDockerSocket(cfg.dockerSocket);
    console.log(`-- docker: ${sock ? `${sock}（コンテナの画面は見るだけ）` : "見つかりません（入れたら 🐳 が一覧に出ます）"}`);
  }
  if (cfg.cloudflareAccessTeam) {
    line(true, "cloudflare-access", `https://${cfg.cloudflareAccessTeam}.cloudflareaccess.com のトークンが無いと 403`);
    const cf = which("bash", ["-lc", "command -v cloudflared"]);
    line(!!cf, "cloudflared", cf ?? "見つかりません（README の「Cloudflare Tunnel で外から使う」）");
    const envFile = tunnelEnvPath(cfg.dataDir);
    if (!fs.existsSync(envFile)) line(false, "tunnel-token", `未保存（claude-deck set-tunnel-token）`);
    else {
      const mode = fs.statSync(envFile).mode & 0o777;
      line(mode === 0o600, "tunnel-token", mode === 0o600 ? envFile : `${envFile} の権限が ${mode.toString(8)} です（chmod 600）`);
    }
    line(cfg.allowedOrigins.some((o) => o.startsWith("https://")), "allowedOrigins", cfg.allowedOrigins.join(", ") || "公開ホスト名（https://...）を入れてください");
    line(cfg.secureCookie !== "never", "secureCookie", cfg.secureCookie === "never" ? "never は使えません（always に）" : cfg.secureCookie);
  }
  if (cfg.browserEnabled) {
    const chrome = cfg.browserCommand === "auto" ? findChromium() : fs.existsSync(cfg.browserCommand) ? cfg.browserCommand : null;
    line(!!chrome, "browser", chrome ?? "Chromium が見つかりません（npx -y playwright@latest install --with-deps chromium）");
    console.log(`-- browser: DevTools は 127.0.0.1:${cfg.browserPort}、プロフィールは ${cfg.browserProfileDir}`);
    console.log("-- Playwright MCP をつなぐ（一度だけ）:");
    console.log(`--   ${playwrightMcpCommand(cfg.browserPort)}`);
  } else {
    console.log("-- browser: オフ（使うときは browserEnabled を true に）");
  }

  // Not pass/fail: just what someone who gets into claude-deck could reach on the Windows side.
  const w = wslExposure(process.env, process.env.CLAUDE_DECK_PROC_ROOT ?? "/proc"); // override for tests
  if (w.wsl) {
    const info = (label: string, detail: string) => console.log(`-- ${label}: ${detail}`);
    console.log("\nWindows 側への届き方（README の「WSL の守りを固める」を参照）");
    info(
      "Windows のプログラム実行",
      w.interop === null ? "不明" : w.interop ? "できる（[interop] enabled=false で止められる）" : "できない",
    );
    info(
      "Windows の PATH",
      w.windowsPath.length > 0 ? `${w.windowsPath.length} 件入っている（[interop] appendWindowsPath=false で外せる）` : "入っていない",
    );
    info(
      "Windows のドライブ",
      w.drives.length === 0
        ? "つながっていない"
        : w.drives.map((d) => `${d.mountPoint}（${d.readOnly ? "読み取りのみ" : "読み書きできる"}）`).join(", "),
    );
  }
  return ok ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (e: unknown) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
