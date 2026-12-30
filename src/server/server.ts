import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readConversation } from "./transcript.ts";
import { loadProgressTarget, ProgressReporter } from "./progress.ts";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import * as pty from "node-pty";
import {
  COOKIE_NAME,
  LoginThrottle,
  issueCookieValue,
  parseCookies,
  rotateCookieSecret,
  safeEqualString,
  verifyCookieValue,
  verifyPassword,
  type Secrets,
} from "./auth.ts";
import { isLoopback, type Config } from "./config.ts";
import {
  UserError,
  cloneProject,
  createProjectFromPlan,
  PLAN_FILE,
  createEmptyProject,
  hasClaudeHistory,
  projectFromId,
  scanProjects,
  type Project,
} from "./projects.ts";
import { PushService, type PushPayload } from "./push.ts";
import { codexPluginState, listSkills, listSlashCommands } from "./skills.ts";
import { matchFiles, projectFiles } from "./files.ts";
import { repoSuggestions } from "./repos.ts";
import { MAX_UPLOAD, cleanTemplates, loadTemplates, projectChanges, saveTemplates, saveUpload, uploadExt } from "./workspace.ts";
import { loadRateLimits, type RateLimits } from "./ratelimits.ts";
import { usageReport, usageSummary, type UsageSummary } from "./usage.ts";
import { BrowserService, relayTab, safeUrl } from "./browser.ts";
import { AccessVerifier } from "./access.ts";
import { DockerError, DockerView, findDockerSocket } from "./docker.ts";
import { StateStore, needsAttention, type HookEvent, type Agent } from "./state.ts";
import { Tmux, sessionNameFor } from "./tmux.ts";

const MAX_BODY = 256 * 1024;

export interface DeckServer {
  server: http.Server;
  close(): Promise<void>;
  url: string;
}

export interface ServerOptions {
  webDir?: string;
  log?: (m: string) => void;
  /** Tests only: where Cloudflare Access signing keys are fetched from. */
  accessCertsUrl?: string;
  /** Tests only: push host allowlist and extra web-push options. */
  pushHostSuffixes?: string[];
  pushSendExtra?: Record<string, unknown>;
}

export async function startServer(cfg: Config, secrets: Secrets, opts: ServerOptions = {}): Promise<DeckServer> {
  const log = opts.log ?? ((m: string) => console.log(`[claude-deck] ${m}`));
  if (!secrets.passwordHash) {
    throw new Error("パスワードが未設定です。先に `claude-deck set-password` を実行してください。");
  }
  if (!isLoopback(cfg.host) && !cfg.allowRemoteBind) {
    throw new Error(
      `host=${cfg.host} はループバックではありません。公開は tailscale serve に任せてください。どうしても必要なら allowRemoteBind を true にしてください。`,
    );
  }
  if (cfg.allowedTailscaleUsers.length > 0) {
    log(`Tailscale ログイン制限: ${cfg.allowedTailscaleUsers.join(", ")} 以外は 403（localhost 直アクセスも不可）`);
  }
  const access = cfg.cloudflareAccessTeam
    ? new AccessVerifier(
        { team: cfg.cloudflareAccessTeam, aud: cfg.cloudflareAccessAud, emails: cfg.cloudflareAccessEmails, certsUrl: opts.accessCertsUrl },
        log,
      )
    : null;
  if (access) {
    log(
      `Cloudflare Access: ${access.issuer} のトークンが無いリクエストは 403（localhost 直アクセスも不可）` +
        (cfg.cloudflareAccessEmails.length > 0 ? `、通すのは ${cfg.cloudflareAccessEmails.join(", ")} だけ` : ""),
    );
  }
  if (!isLoopback(cfg.host)) log(`警告: ${cfg.host} で待ち受けます。Tailscale 以外から届かないことを必ず確認してください。`);

  const webDir = opts.webDir ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "web");
  const tmux = new Tmux(cfg.tmuxSocket);
  const store = new StateStore(cfg.dataDir);
  const throttle = new LoginThrottle();
  const push = new PushService(cfg.dataDir, cfg.pushSubject, opts.pushHostSuffixes, opts.pushSendExtra, log);
  /** Terminal sockets per session, with whether that page is on screen. */
  const viewers = new Map<string, Map<WebSocket, boolean>>();
  const lastPush = new Map<string, number>();
  const browser = cfg.browserEnabled
    ? new BrowserService(
        { port: cfg.browserPort, command: cfg.browserCommand, profileDir: cfg.browserProfileDir, headless: cfg.browserHeadless, extraArgs: cfg.browserArgs },
        log,
      )
    : null;
  if (browser) await browser.start();

  function someoneWatching(session: string): boolean {
    for (const visible of viewers.get(session)?.values() ?? []) if (visible) return true;
    return false;
  }

  /**
   * The usage limit: Claude Code ends a turn with StopFailure / error "rate_limit" when it is hit.
   * Then one push says so, and another comes when the 5-hour window (estimated from the
   * transcripts) is over. Held in memory only: a restart forgets the pending reset message.
   */
  let limit: { at: number; resetAt: number; session: string } | null = null;
  let limitTimer: NodeJS.Timeout | undefined;

  function projectUrl(session: string): { name: string; url: string } {
    const projectId = store.projectOf(session);
    return {
      name: projectId ? projectId.split("/").slice(1).join("/") : session,
      url: projectId ? `/#/p/${encodeURIComponent(projectId)}` : "/",
    };
  }

  function onLimitHit(session: string): void {
    const now = Date.now();
    const block = usageSummary(now).block;
    // Hit again before the reset (a retry, another project): one message is enough.
    const repeat = limit !== null && now < limit.resetAt;
    // Without a window in progress the reset time is unknown; 5 hours is the longest it can be.
    const resetAt = block ? block.end : repeat ? limit!.resetAt : now + 5 * 3600_000;
    limit = { at: now, resetAt, session };
    log(`usage limit hit in ${session}; reset expected at ${new Date(resetAt).toISOString()}`);
    clearTimeout(limitTimer);
    limitTimer = setTimeout(onLimitReset, Math.max(0, resetAt - now) + 60_000);
    limitTimer.unref?.();
    if (repeat || push.count() === 0) return;
    const { name, url } = projectUrl(session);
    const at = new Date(resetAt);
    void push
      .send({
        title: `${name}：使用量の上限`,
        body: `上限に達して止まりました。5時間枠のリセットは ${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")} ごろ（推定）。戻ったらまた知らせます。`,
        tag: "deck-limit",
        url,
      })
      .catch((e) => log(`push failed: ${(e as Error).message}`));
  }

  function onLimitReset(): void {
    const hit = limit;
    limit = null;
    if (!hit || push.count() === 0) return;
    const { name, url } = projectUrl(hit.session);
    void push
      .send({
        title: "5時間枠がリセットされました",
        body: `${name} の続きを始められます（推定の時刻です。週の上限に当たっていた場合は、まだ使えないことがあります）。`,
        tag: "deck-limit",
        url,
      })
      .catch((e) => log(`push failed: ${(e as Error).message}`));
  }

  function summaryWithLimit(): UsageSummary & { limit: { at: number; resetAt: number } | null; rateLimits: RateLimits | null } {
    return { ...usageSummary(), limit: limit && { at: limit.at, resetAt: limit.resetAt }, rateLimits: loadRateLimits(cfg.dataDir) };
  }

  function notifyIfNeeded(session: string, prev: ReturnType<StateStore["hookState"]>, next: ReturnType<StateStore["applyHook"]>, message?: string): void {
    if (!needsAttention(prev, next) || push.count() === 0 || someoneWatching(session)) return;
    const now = Date.now();
    if (now - (lastPush.get(session) ?? 0) < cfg.pushCooldownSeconds * 1000) return;
    lastPush.set(session, now);
    const projectId = store.projectOf(session);
    const name = projectId ? projectId.split("/").slice(1).join("/") : session;
    const what = next === "waiting_permission" ? "承認待ち" : "入力待ち";
    const detail = cfg.pushIncludeMessage && message ? message.split("\n")[0].slice(0, 120) : "";
    const payload: PushPayload = {
      title: `${name}：${what}`,
      body: detail || (next === "waiting_permission" ? "Claude が確認を求めています" : "Claude の作業が終わりました"),
      tag: `deck-${session}`,
      url: projectId ? `/#/p/${encodeURIComponent(projectId)}` : "/",
    };
    void push.send(payload).catch((e) => log(`push failed: ${(e as Error).message}`));
  }
  /** URL the hook script in each tmux session posts to; set once the port is known. */
  let baseUrl = "";

  // ---- state polling ----
  let polling = false;
  async function poll(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      store.update(await tmux.listPanes());
    } catch (e) {
      log(`poll failed: ${(e as Error).message}`);
    } finally {
      polling = false;
    }
  }
  /**
   * Nobody looking (no request for idlePollAfterSeconds and no terminal open): look at tmux far less
   * often. Hooks still report state at once, so push notifications are not delayed.
   */
  let lastActivity = Date.now();
  function isIdle(now = Date.now()): boolean {
    return wss.clients.size === 0 && now - lastActivity > cfg.idlePollAfterSeconds * 1000;
  }
  let pollTimer: NodeJS.Timeout | undefined;
  let stopped = false;
  let wasQuiet = false;
  function schedulePoll(): void {
    // Only one timer at a time, even if a wake-up and a running poll both reschedule.
    clearTimeout(pollTimer);
    if (stopped) return;
    const quiet = isIdle();
    if (quiet !== wasQuiet) {
      log(quiet ? `idle: checking tmux every ${Math.round(cfg.idlePollIntervalMs / 1000)}s` : "active: checking tmux normally");
      wasQuiet = quiet;
    }
    const wait = quiet ? Math.max(cfg.pollIntervalMs, cfg.idlePollIntervalMs) : cfg.pollIntervalMs;
    pollTimer = setTimeout(() => void poll().finally(schedulePoll), wait);
  }
  await poll();

  // ---- helpers ----
  function isAuthed(req: http.IncomingMessage): boolean {
    return verifyCookieValue(secrets.cookieSecret, parseCookies(req.headers.cookie)[COOKIE_NAME]);
  }

  /**
   * Optional second gate: only the Tailscale logins in allowedTailscaleUsers get in. tailscale serve
   * adds Tailscale-User-Login for requests from a person's own device; tagged devices and shared-in
   * users get no header, and neither do direct requests to 127.0.0.1, so all of those are refused.
   */
  function tailscaleUserOk(req: http.IncomingMessage): boolean {
    if (cfg.allowedTailscaleUsers.length === 0) return true;
    const raw = req.headers["tailscale-user-login"];
    const login = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase();
    return !!login && cfg.allowedTailscaleUsers.includes(login);
  }

  /**
   * The gate in front of everything but the hook endpoint: the Tailscale login allowlist, or with a
   * Cloudflare Tunnel, a valid Cloudflare Access token for this application.
   */
  const refusedLogged = new Map<string, number>();
  async function gateOk(req: http.IncomingMessage): Promise<boolean> {
    if (access) {
      const raw = req.headers["cf-access-jwt-assertion"];
      const r = await access.verify(Array.isArray(raw) ? raw[0] : raw);
      if (!r.ok) {
        // One line per reason a minute, so a scan of the tunnel can't fill the log.
        const reason = r.reason ?? "refused";
        if (Date.now() - (refusedLogged.get(reason) ?? 0) > 60_000) {
          refusedLogged.set(reason, Date.now());
          log(`refused: Cloudflare Access (${reason})`);
        }
      }
      return r.ok;
    }
    if (!tailscaleUserOk(req)) {
      log("refused: Tailscale login not in allowedTailscaleUsers");
      return false;
    }
    return true;
  }

  function dockerSocket(): string | null {
    return cfg.dockerSocket === "off" ? null : findDockerSocket(cfg.dockerSocket);
  }

  function requestHost(req: http.IncomingMessage): string | undefined {
    const xf = req.headers["x-forwarded-host"];
    return (Array.isArray(xf) ? xf[0] : xf) ?? req.headers.host;
  }

  /** Rejects cross-site requests: Origin must be this server (as seen by the browser) or an allowed origin. */
  function originOk(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return false;
    if (cfg.allowedOrigins.includes(origin)) return true;
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      return false;
    }
    return host === req.headers.host || host === requestHost(req);
  }

  function isHttps(req: http.IncomingMessage): boolean {
    if (cfg.secureCookie === "always") return true;
    if (cfg.secureCookie === "never") return false;
    const proto = req.headers["x-forwarded-proto"];
    return (Array.isArray(proto) ? proto[0] : proto) === "https";
  }

  function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    });
    res.end(data);
  }

  function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > limit) {
          reject(new UserError("大きすぎます"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const ct = req.headers["content-type"] ?? "";
      if (!ct.startsWith("application/json")) {
        reject(new UserError("Content-Type は application/json にしてください"));
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new UserError("本文が大きすぎます"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          resolve(typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
        } catch {
          reject(new UserError("JSON が読めません"));
        }
      });
      req.on("error", reject);
    });
  }

  function projectView(p: Project) {
    const session = sessionNameFor(p.host, p.owner, p.repo, p.path);
    const st = store.get(session);
    return {
      id: p.id,
      host: p.host,
      owner: p.owner,
      repo: p.repo,
      session,
      state: st.state,
      stateSource: st.source,
      stateSince: st.since,
      lastMessage: st.lastMessage ?? null,
      asking: store.isAsking(session),
      attached: st.attached,
      previouslyOpen: st.state === "none" && store.wasKnown(session),
      lastOpened: store.lastOpened(p.id),
      modifiedAt: p.modifiedAt,
      agent: store.agentOf(p.id),
    };
  }

  /** agent: what to start when there is no session yet (an existing session is kept as it is). */
  async function ensureSession(p: Project, mode: "continue" | "new", agent: Agent = "claude", prompt?: string): Promise<string> {
    const name = sessionNameFor(p.host, p.owner, p.repo, p.path);
    if (!(await tmux.hasSession(name))) {
      const cmd =
        agent === "codex"
          ? mode === "continue"
            ? `${cfg.codexCommand} resume --last`
            : cfg.codexCommand
          : mode === "continue"
            ? `${cfg.claudeCommand} --continue`
            : cfg.claudeCommand;
      // The first prompt is an argument, not typed in later: it waits behind Claude Code's
      // "do you trust this folder" screen instead of answering it.
      const quoted = prompt ? ` '${prompt.replace(/'/g, `'\\''`)}'` : "";
      await tmux.newSession({
        name,
        dir: p.path,
        env: { CLAUDE_DECK_SESSION: name, CLAUDE_DECK_URL: baseUrl },
        startCommand: cmd + quoted,
      });
      log(`started session ${name} (${agent}, ${mode})`);
      store.markOpened(p.id, name, Date.now(), agent);
    } else store.markOpened(p.id, name);
    await poll();
    return name;
  }

  function sessionFromParam(name: string): string | null {
    return /^[A-Za-z0-9_-]{1,200}$/.test(name) ? name : null;
  }

  // ---- static files ----
  const STATIC_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webmanifest": "application/manifest+json",
    ".json": "application/json",
    ".map": "application/json",
  };

  function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
    const rel = pathname === "/" ? "index.html" : pathname.slice(1);
    const file = path.resolve(webDir, rel);
    if (!file.startsWith(path.resolve(webDir) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      send(res, 404, "not found");
      return;
    }
    const host = requestHost(req) ?? "";
    res.writeHead(200, {
      "Content-Type": STATIC_TYPES[path.extname(file)] ?? "application/octet-stream",
      // Versioned files (app.js?v=<hash>) never change, so the browser may keep them; everything else is
      // checked every time. "private" keeps proxies such as Cloudflare from holding a copy.
      "Cache-Control": /[?&]v=[0-9a-f]{12}(&|$)/.test(req.url ?? "") ? "private, max-age=31536000, immutable" : "no-cache, private",
      "Content-Security-Policy": `default-src 'self'; connect-src 'self' ws://${host} wss://${host}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    fs.createReadStream(file).pipe(res);
  }

  // ---- HTTP API ----
  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    const method = req.method ?? "GET";
    const isHook = p === "/api/hook" && method === "POST";

    if (!isHook && !(await gateOk(req))) return send(res, 403, "forbidden");

    if (!isHook) {
      // Someone is looking again: bring the state up to date before answering.
      const wasIdle = isIdle();
      lastActivity = Date.now();
      if (wasIdle) {
        clearTimeout(pollTimer);
        await poll();
        schedulePoll();
      }
    }

    if (!p.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") return send(res, 405, "method not allowed");
      return serveStatic(req, res, p);
    }

    // Hook endpoint: local token, no cookie. Behind tailscale serve the remote address is also
    // 127.0.0.1, so the token is what protects it.
    if (isHook) {
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("Bearer ") || !safeEqualString(auth.slice(7), secrets.hookToken)) {
        return send(res, 401, { error: "unauthorized" });
      }
      const body = await readJson(req);
      const session = sessionFromParam(String(body.session ?? ""));
      if (!session || typeof body.event !== "string") return send(res, 400, { error: "bad event" });
      const ev: HookEvent = {
        session,
        event: body.event,
        notificationType: typeof body.notificationType === "string" ? body.notificationType : undefined,
        message: typeof body.message === "string" ? body.message.slice(0, 300) : undefined,
        error: typeof body.error === "string" ? body.error.slice(0, 64) : undefined,
      };
      const prev = store.hookState(session);
      const st = store.applyHook(ev);
      // Approval prompts are logged, so a missing button can be traced later.
      if (ev.event === "PermissionRequest" || ev.notificationType === "permission_prompt") log(`hook ${ev.event}${ev.notificationType ? `/${ev.notificationType}` : ""} ${session}`);
      // The limit has its own message, so the usual "入力待ち" one is not sent for it.
      if (ev.event === "StopFailure" && ev.error === "rate_limit") onLimitHit(session);
      else {
        // A turn that finished normally means the limit is over, whatever the estimate said.
        if (ev.event === "Stop" && limit) {
          limit = null;
          clearTimeout(limitTimer);
        }
        notifyIfNeeded(session, prev, st, ev.event === "Stop" ? ev.message : undefined);
      }
      return send(res, 200, { ok: true, state: st });
    }

    if (method !== "GET" && !originOk(req)) return send(res, 403, { error: "bad origin" });

    if (p === "/api/login" && method === "POST") {
      const wait = throttle.check();
      if (wait > 0) return send(res, 429, { error: `少し待ってからもう一度（${Math.ceil(wait / 1000)}秒）` });
      const body = await readJson(req);
      const ok = typeof body.password === "string" && verifyPassword(body.password, secrets.passwordHash!);
      if (!ok) {
        throttle.fail();
        log("login failed");
        return send(res, 401, { error: "パスワードが違います" });
      }
      throttle.succeed();
      const value = issueCookieValue(secrets.cookieSecret, cfg.sessionTtlSeconds);
      const flags = [`${COOKIE_NAME}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${cfg.sessionTtlSeconds}`];
      if (isHttps(req)) flags.push("Secure");
      return send(res, 200, { ok: true }, { "Set-Cookie": flags.join("; ") });
    }
    if (p === "/api/logout" && method === "POST") {
      return send(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }

    if (!isAuthed(req)) return send(res, 401, { error: "login required" });

    // Logs out every browser: a new cookie secret makes all issued cookies invalid, and open
    // terminals are closed so nobody keeps a live shell after this.
    if (p === "/api/logout-all" && method === "POST") {
      secrets.cookieSecret = rotateCookieSecret(cfg.dataDir);
      for (const c of wss.clients) c.close(4401, "logged out");
      log("logged out every browser (cookie secret rotated)");
      return send(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }

    if (p === "/api/me" && method === "GET") {
      return send(res, 200, {
        ok: true,
        defaultOwner: cfg.defaultOwner,
        defaultHost: cfg.defaultHost,
        ghqRoot: cfg.ghqRoot,
        docker: dockerSocket() !== null,
      });
    }

    // ---- Web Push ----
    if (p === "/api/push" && method === "GET") {
      const endpoint = url.searchParams.get("endpoint") ?? "";
      return send(res, 200, { publicKey: push.publicKey, subscribed: endpoint ? push.has(endpoint) : false, count: push.count() });
    }
    if (p === "/api/push/subscribe" && method === "POST") {
      const body = await readJson(req);
      const err = push.add(body.subscription, String(req.headers["user-agent"] ?? ""));
      if (err) return send(res, 400, { error: err });
      return send(res, 200, { ok: true, count: push.count() });
    }
    if (p === "/api/push/unsubscribe" && method === "POST") {
      const body = await readJson(req);
      push.remove(String(body.endpoint ?? ""));
      return send(res, 200, { ok: true, count: push.count() });
    }
    if (p === "/api/push/test" && method === "POST") {
      const body = await readJson(req);
      const endpoint = String(body.endpoint ?? "");
      if (!push.has(endpoint)) return send(res, 400, { error: "この端末は通知に登録されていません" });
      const r = await push.send({ title: "claude-deck", body: "テスト通知です", tag: "deck-test", url: "/" }, endpoint);
      return send(res, r.sent ? 200 : 502, r.sent ? { ok: true } : { error: "送信に失敗しました（サーバーのログを確認してください）" });
    }

    if (p === "/api/projects" && method === "GET") {
      const projects = scanProjects(cfg.ghqRoot).map(projectView);
      return send(res, 200, { projects });
    }

    if (p === "/api/projects" && method === "POST") {
      const body = await readJson(req);
      let proj: Project;
      let prompt: string | undefined;
      if (body.kind === "plan") {
        proj = await createProjectFromPlan(
          cfg.ghqRoot,
          String(body.owner ?? cfg.defaultOwner),
          String(body.repo ?? ""),
          String(body.plan ?? ""),
          body.github === true,
        );
        // Fixed text: the plan itself never reaches the shell.
        prompt = `${PLAN_FILE} がこのリポジトリの企画書です。読んで、わからないところがあれば先に聞いてから、作り始めてください。`;
      } else if (body.kind === "empty") {
        proj = await createEmptyProject(
          cfg.ghqRoot,
          String(body.host ?? cfg.defaultHost),
          String(body.owner ?? cfg.defaultOwner),
          String(body.repo ?? ""),
          body.gitInit !== false,
        );
      } else if (body.kind === "clone") {
        proj = await cloneProject(cfg.ghqRoot, String(body.url ?? ""));
      } else {
        throw new UserError("kind は empty か clone か plan です");
      }
      log(`created project ${proj.id}`);
      const session = await ensureSession(proj, "new", "claude", prompt);
      // On an iPhone a link cannot open the home-screen app, but tapping a notification does.
      if (body.kind === "plan" && body.notify === true && push.count() > 0) {
        void push
          .send({ title: proj.id.split("/").pop() ?? proj.id, body: "作り始めました。押すと開きます", tag: `deck-${session}`, url: `/#/p/${encodeURIComponent(proj.id)}` })
          .catch((e) => log(`push failed: ${(e as Error).message}`));
      }
      return send(res, 200, { project: projectView(proj), session });
    }

    if (p === "/api/projects/info" && method === "GET") {
      const proj = projectFromId(cfg.ghqRoot, url.searchParams.get("id") ?? "");
      if (!proj) return send(res, 404, { error: "プロジェクトが見つかりません" });
      return send(res, 200, { project: projectView(proj), hasHistory: hasClaudeHistory(proj.path) });
    }

    // ---- Docker (read only) ----
    if (p === "/api/docker" && method === "GET") {
      const sock = dockerSocket();
      if (!sock) return send(res, 200, { available: false, containers: [] });
      try {
        return send(res, 200, { available: true, containers: await new DockerView(sock).list() });
      } catch (e) {
        if (e instanceof DockerError) return send(res, 200, { available: true, error: e.message, containers: [] });
        throw e;
      }
    }
    if (p === "/api/docker/logs" && method === "GET") {
      const sock = dockerSocket();
      if (!sock) return send(res, 409, { error: "Docker が見つかりません" });
      try {
        const text = await new DockerView(sock).logs(url.searchParams.get("id") ?? "", Number(url.searchParams.get("tail") ?? 200));
        return send(res, 200, { text });
      } catch (e) {
        if (e instanceof DockerError) throw new UserError(e.message);
        throw e;
      }
    }

    if (p === "/api/browser" && method === "GET") {
      if (!browser) return send(res, 200, { enabled: false, running: false, pages: [] });
      try {
        return send(res, 200, { enabled: true, running: true, pages: await browser.pages() });
      } catch {
        return send(res, 200, { enabled: true, running: false, error: browser.lastError || "ブラウザが起動していません", pages: [] });
      }
    }
    if (p === "/api/browser/pages" && method === "POST") {
      if (!browser) return send(res, 409, { error: "ブラウザがオフです（browserEnabled）" });
      const body = await readJson(req);
      const url = body.url === undefined || body.url === "" ? "about:blank" : safeUrl(String(body.url));
      if (!url) return send(res, 400, { error: "http か https のアドレスだけ開けます" });
      return send(res, 200, { page: await browser.newPage(url) });
    }

    if (p === "/api/skills" && method === "GET") {
      const proj = projectFromId(cfg.ghqRoot, url.searchParams.get("id") ?? "");
      if (!proj) return send(res, 404, { error: "プロジェクトが見つかりません" });
      return send(res, 200, { skills: listSkills(proj.path), codexPlugin: codexPluginState() });
    }

    if (p === "/api/upload" && method === "POST") {
      const proj = projectFromId(cfg.ghqRoot, url.searchParams.get("id") ?? "");
      if (!proj) return send(res, 404, { error: "プロジェクトが見つかりません" });
      const ext = uploadExt(String(req.headers["content-type"] ?? ""));
      if (!ext) return send(res, 400, { error: "送れるのは PNG・JPEG・WebP・GIF の画像だけです" });
      const data = await readRaw(req, MAX_UPLOAD);
      if (data.length === 0) return send(res, 400, { error: "画像が空です" });
      return send(res, 200, { path: saveUpload(proj.path, ext, data) });
    }
    if (p === "/api/changes" && method === "GET") {
      const proj = projectFromId(cfg.ghqRoot, url.searchParams.get("id") ?? "");
      if (!proj) return send(res, 404, { error: "プロジェクトが見つかりません" });
      return send(res, 200, await projectChanges(proj.path));
    }
    if (p === "/api/templates" && method === "GET") {
      return send(res, 200, { templates: loadTemplates(cfg.dataDir) });
    }
    if (p === "/api/templates" && method === "PUT") {
      const body = await readJson(req);
      if (!Array.isArray(body.templates)) throw new UserError("templates は文字列の配列にしてください");
      const list = cleanTemplates(body.templates);
      saveTemplates(cfg.dataDir, list);
      return send(res, 200, { templates: list });
    }
    if (p === "/api/repos/suggest" && method === "GET") {
      const r = await repoSuggestions(Date.now(), url.searchParams.get("refresh") === "1");
      const cloned = new Set(scanProjects(cfg.ghqRoot).map((x) => `${x.owner}/${x.repo}`.toLowerCase()));
      return send(res, 200, { repos: r.repos.map((x) => ({ ...x, cloned: cloned.has(x.name.toLowerCase()) })), error: r.error });
    }
    if (p === "/api/complete/slash" && method === "GET") {
      const proj = projectFromId(cfg.ghqRoot, url.searchParams.get("id") ?? "");
      if (!proj) return send(res, 404, { error: "プロジェクトが見つかりません" });
      return send(res, 200, { commands: listSlashCommands(proj.path) });
    }
    if (p === "/api/complete/files" && method === "GET") {
      const proj = projectFromId(cfg.ghqRoot, url.searchParams.get("id") ?? "");
      if (!proj) return send(res, 404, { error: "プロジェクトが見つかりません" });
      const q = (url.searchParams.get("q") ?? "").slice(0, 200);
      return send(res, 200, { files: matchFiles(await projectFiles(proj.path), q) });
    }

    if (p === "/api/usage/summary" && method === "GET") {
      return send(res, 200, summaryWithLimit());
    }
    if (p === "/api/usage" && method === "GET") {
      return send(res, 200, { ...usageReport(cfg.ghqRoot), rateLimits: loadRateLimits(cfg.dataDir) });
    }

    if (p === "/api/sessions" && method === "POST") {
      const body = await readJson(req);
      const proj = projectFromId(cfg.ghqRoot, String(body.project ?? ""));
      if (!proj) return send(res, 404, { error: "プロジェクトが見つかりません" });
      const mode = body.mode === "new" ? "new" : "continue";
      const agent: Agent = body.agent === "codex" ? "codex" : "claude";
      const session = await ensureSession(proj, mode, agent);
      return send(res, 200, { session, project: projectView(proj) });
    }

    const m = p.match(/^\/api\/sessions\/([^/]+)(\/[a-z]+)?$/);
    if (m) {
      const name = sessionFromParam(decodeURIComponent(m[1]));
      if (!name) return send(res, 400, { error: "bad session" });
      const sub = m[2] ?? "";
      if (sub === "" && method === "DELETE") {
        const body = await readJson(req);
        if (body.confirm !== name) return send(res, 400, { error: "確認のためセッション名を送ってください" });
        if (await tmux.hasSession(name)) await tmux.killSession(name);
        store.forget(name);
        await poll();
        log(`killed session ${name}`);
        return send(res, 200, { ok: true });
      }
      if (!(await tmux.hasSession(name))) return send(res, 404, { error: "セッションがありません" });
      if (sub === "" && method === "GET") {
        return send(res, 200, { session: name, ...store.get(name) });
      }
      if (sub === "/conversation" && method === "GET") {
        const id = store.projectOf(name);
        const proj = id ? projectFromId(cfg.ghqRoot, id) : null;
        const before = Number(url.searchParams.get("before") ?? NaN);
        const found =
          proj && store.agentOf(proj.id) === "claude"
            ? readConversation(proj.path, url.searchParams.get("file") ?? undefined, Number.isSafeInteger(before) && before > 0 ? before : undefined)
            : null;
        return send(res, 200, found ?? { items: [], before: null, file: "" });
      }
      if (sub === "/history" && method === "GET") {
        const lines = Math.min(20000, Math.max(50, Number(url.searchParams.get("lines") ?? 3000)));
        return send(res, 200, await tmux.capture(name, lines));
      }
      if (sub === "/send" && method === "POST") {
        const body = await readJson(req);
        const text = typeof body.text === "string" ? body.text : "";
        if (text.length > 100_000) throw new UserError("長すぎます");
        await backToLive(name);
        if (text.length > 0) await tmux.paste(name, text);
        if (body.enter === true) {
          await new Promise((r) => setTimeout(r, 120));
          await tmux.sendKeys(name, ["Enter"]);
          store.noteUserInput(name);
        }
        return send(res, 200, { ok: true });
      }
    }

    return send(res, 404, { error: "not found" });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (e instanceof UserError) send(res, 400, { error: e.message });
      else {
        log(`error: ${(e as Error).message}`);
        if (!res.headersSent) send(res, 500, { error: (e as Error).message });
      }
    });
  });

  // ---- terminal WebSocket ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  // Keepalive: a ping every 25 s keeps proxies that close quiet connections (Cloudflare does) from
  // dropping a terminal nobody is typing in, and a client that missed the last ping (a phone that went
  // to sleep without closing its socket) is cut off so its resources are freed.
  const alive = new WeakMap<WebSocket, boolean>();
  const heartbeat = setInterval(() => {
    for (const c of wss.clients) {
      if (alive.get(c) === false) {
        c.terminate();
        continue;
      }
      alive.set(c, false);
      try {
        c.ping();
      } catch {
        /* closing */
      }
    }
  }, cfg.wsPingSeconds * 1000);
  heartbeat.unref();
  server.on("upgrade", async (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://x");
    const known = url.pathname === "/ws/term" || (url.pathname === "/ws/browser" && browser !== null);
    if (!known || !isAuthed(req) || !originOk(req) || !(await gateOk(req))) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.set(ws, true);
      ws.on("pong", () => alive.set(ws, true));
      if (url.pathname === "/ws/browser") void attachBrowser(ws, url);
      else void attach(ws, url);
    });
  });

  async function attachBrowser(ws: WebSocket, url: URL): Promise<void> {
    if (!browser) return ws.close(4404, "browser off");
    let pages;
    try {
      pages = await browser.pages();
    } catch {
      return ws.close(4503, "browser not running");
    }
    const want = url.searchParams.get("target") ?? "";
    const page = pages.find((pg) => pg.id === want) ?? pages[0];
    if (!page) return ws.close(4404, "no tab");
    relayTab(browser.connect(page.id), ws, log);
  }

  /** Sessions a terminal scrolled back into tmux's history; input first returns them to live. */
  const scrolledBack = new Set<string>();
  async function backToLive(name: string): Promise<void> {
    if (!scrolledBack.delete(name)) return;
    await tmux.leaveScroll(name).catch(() => {});
  }

  async function attach(ws: WebSocket, url: URL): Promise<void> {
    const name = sessionFromParam(url.searchParams.get("session") ?? "");
    if (!name || !(await tmux.hasSession(name))) {
      ws.close(4404, "no session");
      return;
    }
    const cols = clamp(Number(url.searchParams.get("cols")), 20, 500, 80);
    const rows = clamp(Number(url.searchParams.get("rows")), 5, 300, 24);
    const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" } as Record<string, string>;
    delete env.TMUX;
    if (!env.LANG && !env.LC_ALL) env.LANG = "C.UTF-8";
    const term = pty.spawn("tmux", tmux.attachArgs(name), { name: "xterm-256color", cols, rows, cwd: process.env.HOME, env });
    const watchers = viewers.get(name) ?? new Map<WebSocket, boolean>();
    viewers.set(name, watchers);
    watchers.set(ws, true);
    term.onData((d) => {
      if (ws.readyState === ws.OPEN) ws.send(d);
    });
    term.onExit(() => {
      if (ws.readyState === ws.OPEN) ws.close(4000, "detached");
    });
    // Messages run one after another: a key typed right after a scroll must wait until tmux
    // has left copy mode, or copy mode would take it as a command.
    let queue: Promise<void> = Promise.resolve();
    const later = (fn: () => Promise<void>) => (queue = queue.then(fn).catch(() => {}));
    ws.on("message", (raw) => {
      let msg: { t?: string; d?: string; c?: number; r?: number; n?: number };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.t === "i" && typeof msg.d === "string") {
        const d = msg.d;
        later(async () => {
          await backToLive(name);
          term.write(d);
          if (/[\r1-9]/.test(d)) store.noteUserInput(name);
        });
      } else if (msg.t === "s" && typeof msg.n === "number" && Number.isFinite(msg.n)) {
        const n = msg.n;
        later(async () => {
          let back: boolean;
          if (n <= -10_000) {
            await tmux.leaveScroll(name);
            back = false;
          } else {
            back = await tmux.scroll(name, n);
          }
          if (back) scrolledBack.add(name);
          else scrolledBack.delete(name);
          // Binary frame: text frames are terminal output, this is a control message.
          if (ws.readyState === ws.OPEN) ws.send(Buffer.from(JSON.stringify({ t: "scrolled", back })));
        });
      } else if (msg.t === "v") {
        watchers.set(ws, (msg as { v?: unknown }).v === true);
      } else if (msg.t === "r") {
        term.resize(clamp(Number(msg.c), 20, 500, cols), clamp(Number(msg.r), 5, 300, rows));
      }
    });
    ws.on("close", () => {
      watchers.delete(ws);
      if (watchers.size === 0) viewers.delete(name);
      try {
        term.kill();
      } catch {
        /* already gone */
      }
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : cfg.port;
  const hookHost = cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host === "::" ? "::1" : cfg.host;
  baseUrl = `http://${hookHost.includes(":") ? `[${hookHost}]` : hookHost}:${actualPort}`;
  log(`listening on http://${cfg.host}:${actualPort}`);
  schedulePoll();
  const ideas = loadProgressTarget(cfg.dataDir);
  const progress = ideas && new ProgressReporter(ideas, () => store.progress(), log);
  if (progress) {
    log(`企画サイトへ状態を送ります: ${ideas.url}`);
    progress.start();
  }

  return {
    server,
    url: `http://${cfg.host}:${actualPort}`,
    async close() {
      stopped = true;
      clearTimeout(pollTimer);
      clearInterval(heartbeat);
      progress?.stop();
      for (const c of wss.clients) c.terminate();
      await browser?.stop();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function clamp(n: number, lo: number, hi: number, dflt: number): number {
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

