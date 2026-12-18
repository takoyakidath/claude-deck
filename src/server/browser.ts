import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

/**
 * One Chromium that Claude Code (through Playwright MCP's --cdp-endpoint) and the phone share.
 * claude-deck starts it, keeps it running, and lets the phone watch a tab (CDP screencast) and
 * tap/type into it. Claude Code itself does the browsing; claude-deck only shows and relays input.
 *
 * The DevTools port has no password, so it is bound to 127.0.0.1 only and never exposed by
 * claude-deck itself; the phone reaches the browser only through claude-deck's logged-in WebSocket.
 */
export interface BrowserOptions {
  port: number;
  command: string;
  profileDir: string;
  headless: boolean;
  extraArgs: string[];
}

export interface PageInfo {
  id: string;
  title: string;
  url: string;
}

const TARGET_ID = /^[A-Za-z0-9]{8,64}$/;

/** Finds Chromium: Playwright's download first (npx playwright install chromium), then the PATH. */
export function findChromium(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  const cacheRoot = env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== "0" ? env.PLAYWRIGHT_BROWSERS_PATH : path.join(home, ".cache", "ms-playwright");
  let dirs: string[] = [];
  try {
    dirs = fs
      .readdirSync(cacheRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  } catch {
    /* no Playwright browsers */
  }
  for (const d of dirs) {
    for (const sub of ["chrome-linux64", "chrome-linux"]) {
      const p = path.join(cacheRoot, d, sub, "chrome");
      if (isExecutable(p)) return p;
    }
  }
  for (const name of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    for (const dir of (env.PATH ?? "").split(":")) {
      if (!dir) continue;
      const p = path.join(dir, name);
      if (isExecutable(p)) return p;
    }
  }
  return null;
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export class BrowserService {
  private child: ChildProcess | null = null;
  private stopped = false;
  private restarts = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private startedAt = 0;
  lastError = "";

  constructor(
    private readonly opts: BrowserOptions,
    private readonly log: (msg: string) => void,
  ) {}

  get endpoint(): string {
    return `http://127.0.0.1:${this.opts.port}`;
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (await this.alive()) {
      // Left over from an earlier run (or started by hand). Use it rather than fight over the profile.
      this.log(`browser: already running at ${this.endpoint}`);
      return;
    }
    this.launch();
  }

  private launch(): void {
    const cmd = this.opts.command === "auto" ? findChromium() : this.opts.command;
    if (!cmd) {
      this.lastError = "Chromium が見つかりません（npx playwright install chromium）";
      this.log(`browser: ${this.lastError}`);
      return;
    }
    fs.mkdirSync(this.opts.profileDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.opts.profileDir, 0o700);
    const args = [
      `--remote-debugging-port=${this.opts.port}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${this.opts.profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,900",
      ...(this.opts.headless ? ["--headless=new"] : []),
      ...this.opts.extraArgs,
      "about:blank",
    ];
    this.startedAt = Date.now();
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on("error", (e) => {
      this.lastError = e.message;
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      if (this.stopped) return;
      const lastLine = stderr.trim().split("\n").pop() ?? "";
      this.lastError = `ブラウザが止まりました（${signal ?? code}）${lastLine ? `: ${lastLine}` : ""}`;
      this.log(`browser: exited (${signal ?? code}) ${lastLine}`);
      if (Date.now() - this.startedAt > 60_000) this.restarts = 0;
      const wait = Math.min(60_000, 1000 * 2 ** Math.min(this.restarts, 6));
      this.restarts += 1;
      this.restartTimer = setTimeout(() => {
        if (!this.stopped) this.launch();
      }, wait);
    });
    this.log(`browser: started ${path.basename(cmd)} on ${this.endpoint}${this.opts.headless ? " (headless)" : ""}`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    const c = this.child;
    this.child = null;
    if (!c || c.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        c.kill("SIGKILL");
        resolve();
      }, 3000);
      c.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      c.kill("SIGTERM");
    });
  }

  private async json<T>(p: string, method = "GET"): Promise<T> {
    const res = await fetch(this.endpoint + p, { method, signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`DevTools ${p}: ${res.status}`);
    return (await res.json()) as T;
  }

  async alive(): Promise<boolean> {
    try {
      await this.json("/json/version");
      return true;
    } catch {
      return false;
    }
  }

  async pages(): Promise<PageInfo[]> {
    const list = await this.json<{ id: string; type: string; title: string; url: string }[]>("/json/list");
    return list.filter((t) => t.type === "page" && TARGET_ID.test(t.id)).map((t) => ({ id: t.id, title: t.title, url: t.url }));
  }

  async newPage(url: string): Promise<PageInfo> {
    const t = await this.json<{ id: string; title: string; url: string }>(`/json/new?${encodeURIComponent(url)}`, "PUT");
    return { id: t.id, title: t.title, url: t.url };
  }

  /** Opens a DevTools connection to one tab. The URL is built here, never taken from DevTools output. */
  connect(targetId: string): WebSocket {
    if (!TARGET_ID.test(targetId)) throw new Error("bad target");
    return new WebSocket(`ws://127.0.0.1:${this.opts.port}/devtools/page/${targetId}`, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
  }
}

/** Only web pages may be opened from the phone. */
export function safeUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
};

/**
 * Relays one tab between DevTools and a phone WebSocket.
 * phone → server: {t:"click",x,y} {t:"scroll",x,y,dx,dy} {t:"text",text} {t:"key",key} {t:"nav",url} {t:"back"} {t:"reload"}
 * server → phone: {t:"frame",data,w,h} {t:"url",url} {t:"error",message}
 * x/y are CSS pixels of the page, as given by the frame's w/h.
 */
export function relayTab(cdp: WebSocket, phone: WebSocket, log: (m: string) => void): void {
  let nextId = 1;
  const call = (method: string, params: Record<string, unknown> = {}) => {
    if (cdp.readyState === WebSocket.OPEN) cdp.send(JSON.stringify({ id: nextId++, method, params }));
  };
  const toPhone = (msg: unknown, cb?: () => void) => {
    if (phone.readyState === WebSocket.OPEN) phone.send(JSON.stringify(msg), cb);
  };
  const closeBoth = () => {
    if (cdp.readyState === WebSocket.OPEN || cdp.readyState === WebSocket.CONNECTING) cdp.terminate();
    if (phone.readyState === WebSocket.OPEN) phone.close(4000, "tab closed");
  };

  cdp.on("open", () => {
    call("Page.enable");
    call("Page.getNavigationHistory");
    call("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 1600, everyNthFrame: 1 });
  });
  cdp.on("message", (raw) => {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.method === "Page.screencastFrame" && msg.params) {
      const p = msg.params as { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } };
      // Acknowledge only once the phone has the frame, so a slow phone gets fewer frames instead of a backlog.
      toPhone({ t: "frame", data: p.data, w: p.metadata.deviceWidth, h: p.metadata.deviceHeight }, () =>
        call("Page.screencastFrameAck", { sessionId: p.sessionId }),
      );
      if (phone.readyState !== WebSocket.OPEN) call("Page.screencastFrameAck", { sessionId: p.sessionId });
    } else if (msg.method === "Page.frameNavigated") {
      const f = (msg.params as { frame: { parentId?: string; url: string } }).frame;
      if (!f.parentId) toPhone({ t: "url", url: f.url });
    } else if (msg.method === "Inspector.detached" || msg.method === "Inspector.targetCrashed") {
      closeBoth();
    } else if (msg.result && Array.isArray((msg.result as { entries?: unknown }).entries)) {
      const r = msg.result as { currentIndex: number; entries: { url: string }[] };
      const e = r.entries[r.currentIndex];
      if (e) toPhone({ t: "url", url: e.url });
    }
  });
  cdp.on("error", (e) => {
    toPhone({ t: "error", message: `ブラウザにつながりません: ${e.message}` });
    closeBoth();
  });
  cdp.on("close", closeBoth);

  phone.on("message", (raw) => {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
    switch (m.t) {
      case "click": {
        const x = num(m.x, 0, 20000);
        const y = num(m.y, 0, 20000);
        if (x === null || y === null) return;
        call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
        call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
        return;
      }
      case "scroll": {
        const x = num(m.x, 0, 20000);
        const y = num(m.y, 0, 20000);
        const dx = num(m.dx, -5000, 5000);
        const dy = num(m.dy, -5000, 5000);
        if (x === null || y === null || dx === null || dy === null) return;
        call("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy });
        return;
      }
      case "text":
        if (typeof m.text === "string" && m.text.length > 0 && m.text.length <= 10_000) call("Input.insertText", { text: m.text });
        return;
      case "key": {
        const k = typeof m.key === "string" ? KEYS[m.key] : undefined;
        if (!k || typeof m.key !== "string") return;
        call("Input.dispatchKeyEvent", { type: "keyDown", key: m.key, code: k.code, windowsVirtualKeyCode: k.vk, text: k.text });
        call("Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: k.code, windowsVirtualKeyCode: k.vk });
        return;
      }
      case "nav": {
        const url = typeof m.url === "string" ? safeUrl(m.url) : null;
        if (url) call("Page.navigate", { url });
        else toPhone({ t: "error", message: "http か https のアドレスだけ開けます" });
        return;
      }
      case "back":
        call("Runtime.evaluate", { expression: "history.back()" });
        return;
      case "reload":
        call("Page.reload");
        return;
    }
  });
  phone.on("close", () => {
    call("Page.stopScreencast");
    setTimeout(() => cdp.terminate(), 100);
  });
  log("browser: phone attached to a tab");
}
