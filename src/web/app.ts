import { splitBlocks } from "./blocks.ts";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { findChoiceMenu, type ChoiceMenu } from "./choices.ts";

type State = "working" | "waiting_permission" | "waiting_input" | "shell" | "none";

interface ProjectView {
  id: string;
  host: string;
  owner: string;
  repo: string;
  session: string;
  state: State;
  stateSource: "hook" | "poll" | "tmux";
  stateSince: number;
  lastMessage: string | null;
  /** An approval prompt may be open, even if other tools running meanwhile made the state "working". */
  asking?: boolean;
  attached: number;
  previouslyOpen: boolean;
  lastOpened: number;
  modifiedAt: number;
  /** What the project was last started with. */
  agent: Agent;
}

type Agent = "claude" | "codex";
const AGENT_LABEL: Record<Agent, string> = { claude: "Claude", codex: "Codex" };

/** The state's label, naming Codex instead of Claude for a Codex project. */
function stateLabel(p: ProjectView): string {
  return p.state === "shell" ? `${AGENT_LABEL[p.agent ?? "claude"]}停止` : STATE_LABEL[p.state];
}

const STATE_LABEL: Record<State, string> = {
  working: "作業中",
  waiting_permission: "承認待ち",
  waiting_input: "入力待ち",
  shell: "Claude停止",
  none: "セッションなし",
};

const isWaiting = (s: State) => s === "waiting_permission" || s === "waiting_input";
const isTouch = matchMedia("(pointer: coarse)").matches;

// ---------- tiny DOM helper ----------
type Attrs = Record<string, string | boolean | ((e: Event) => void) | undefined>;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const app = document.getElementById("app")!;

// ---------- API ----------
class AuthError extends Error {}
/** The PC did not answer: the phone is offline, or Cloudflare answered in its place. */
class ConnectionError extends Error {}

/**
 * The answer's body. claude-deck itself sends JSON or plain text; an HTML error is a page from
 * something in between (Cloudflare), which must not be shown as a message.
 */
async function readBody(res: Response): Promise<unknown> {
  const ct = res.headers.get("content-type") ?? "";
  if (!res.ok && !ct.includes("json") && !ct.includes("text/plain")) throw connectionError(res.status);
  try {
    return ct.includes("json") ? await res.json() : await res.text();
  } catch {
    throw connectionError();
  }
}

function connectionError(status = 0): Error {
  if (status >= 500) return new ConnectionError(`PCにつながりません。PCとclaude-deckが動いているか確かめてください（${status}）`);
  if (status === 413) return new Error("ファイルが大きすぎて送れません（413）");
  if (status) return new Error(`途中で止められました。少し待ってからやり直してください（${status}）`);
  return new ConnectionError("通信できませんでした。電波を確かめてください");
}

/** After this long in the background, sockets are reopened rather than trusted. */
const AWAY_RECONNECT_MS = 15_000;

/**
 * Behind Cloudflare Access, an expired Access login turns API calls into a redirect to the Access
 * login page, which fetch can't follow. Reloading the page sends the person through that login.
 * Guarded so a misconfiguration can't reload in a loop.
 */
function accessLoginExpired(): void {
  const last = Number(sessionStorage.getItem("deck-access-reload") ?? 0);
  if (Date.now() - last < 15_000) {
    toast("ログインの確認ができません。ページを開き直してください。", "error");
    return;
  }
  sessionStorage.setItem("deck-access-reload", String(Date.now()));
  location.reload();
}

async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers: opts.body !== undefined ? { "Content-Type": "application/json" } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
    redirect: "manual",
  }).catch(() => {
    throw connectionError();
  });
  if (res.type === "opaqueredirect") {
    accessLoginExpired();
    throw new Error("ログインし直しています");
  }
  if (res.status === 401 && path !== "/api/login") throw new AuthError();
  const data = await readBody(res);
  if (!res.ok) throw new Error((data as { error?: string }).error ?? String(data));
  return data as T;
}

function toast(msg: string, kind: "info" | "error" = "info"): void {
  const t = h("div", { class: `toast ${kind}` }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 4000);
}

function handleError(e: unknown): void {
  if (e instanceof AuthError) {
    showLogin();
    return;
  }
  toast((e as Error).message, "error");
}

// ---------- viewport (keeps the key bar above the iOS keyboard) ----------
function syncViewport(): void {
  const vv = window.visualViewport;
  const height = vv ? vv.height : window.innerHeight;
  document.documentElement.style.setProperty("--vvh", `${height}px`);
  if (vv) document.documentElement.style.setProperty("--vvtop", `${vv.offsetTop}px`);
}
window.visualViewport?.addEventListener("resize", syncViewport);
window.visualViewport?.addEventListener("scroll", syncViewport);
window.addEventListener("resize", syncViewport);
syncViewport();

// ---------- global project poll (drives the list, badges and in-page notices) ----------
let projects: ProjectView[] = [];
let me: { defaultOwner: string; defaultHost: string; ghqRoot: string; docker?: boolean } | null = null;
let currentSession: string | null = null;
const listeners = new Set<() => void>();
let pollTimer: number | undefined;
let disconnected = false;

/** Polls every few seconds, so a lost connection is told once, and once more when it is back. */
function pollProjects(): void {
  refreshProjects().then(
    () => {
      if (disconnected) toast("つながりました");
      disconnected = false;
    },
    (e) => {
      if (e instanceof ConnectionError) {
        if (disconnected) return;
        disconnected = true;
      }
      handleError(e);
    },
  );
}

async function refreshProjects(): Promise<void> {
  const prev = new Map(projects.map((p) => [p.session, p.state]));
  const data = await api<{ projects: ProjectView[] }>("/api/projects");
  projects = data.projects;
  for (const p of projects) {
    const before = prev.get(p.session);
    if (before && !isWaiting(before) && isWaiting(p.state) && p.session !== currentSession) {
      toast(`${p.repo}: ${stateLabel(p)}`);
    }
  }
  const waiting = projects.filter((p) => isWaiting(p.state)).length;
  document.title = waiting > 0 ? `(${waiting}) claude-deck` : "claude-deck";
  for (const l of listeners) l();
}

function startPolling(): void {
  stopPolling();
  const tick = () => {
    if (document.visibilityState !== "visible") return;
    pollProjects();
    if (Date.now() - usageFetchedAt > 60_000) void refreshUsage();
  };
  tick();
  pollTimer = window.setInterval(tick, 3000);
}
function stopPolling(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && pollTimer) {
    pollProjects();
    void refreshUsage();
  }
});

// ---------- the 5-hour window, shown small on the list and terminal screens ----------
interface UsageSummary {
  now: number;
  block: { start: number; end: number; total: number; messages: number } | null;
  /** Set while Claude Code is stopped at the usage limit, until the expected reset. */
  limit: { at: number; resetAt: number } | null;
  /** The plan's limits as Claude Code reports them (same as /usage), when known. */
  rateLimits?: RateLimitsView | null;
}
interface RateLimitsView {
  fiveHour: { used: number; resetsAt: number } | null;
  sevenDay: { used: number; resetsAt: number } | null;
  observedAt: number;
}
let usageSummary: UsageSummary | null = null;
/** Server clock minus this device's clock, so the countdown matches the server's window. */
let usageSkew = 0;
let usageFetchedAt = 0;

async function refreshUsage(): Promise<void> {
  usageFetchedAt = Date.now();
  try {
    usageSummary = await api<UsageSummary>("/api/usage/summary");
    usageSkew = usageSummary.now - Date.now();
  } catch {
    return; // a missing usage line is not worth an error toast
  }
  for (const l of listeners) l();
}

/** The window in progress with its time left, or null when there is none (or it just ended). */
function activeBlock(): (NonNullable<UsageSummary["block"]> & { left: number; ratio: number }) | null {
  const b = usageSummary?.block;
  if (!b) return null;
  const now = Date.now() + usageSkew;
  if (now >= b.end) return null;
  return { ...b, left: b.end - now, ratio: Math.min(1, Math.max(0, (now - b.start) / (b.end - b.start))) };
}

/** The plan's 5-hour and weekly limits with time left, leaving out a window that has reset. */
function planLimits(rl = usageSummary?.rateLimits): { five: { used: number; left: number } | null; week: { used: number; left: number } | null } | null {
  if (!rl) return null;
  const now = Date.now() + usageSkew;
  const of = (w: { used: number; resetsAt: number } | null) => (w && w.resetsAt > now ? { used: w.used, left: w.resetsAt - now } : null);
  const five = of(rl.fiveHour);
  const week = of(rl.sevenDay);
  return five || week ? { five, week } : null;
}
const pct = (n: number) => `${Math.round(n)}%`;
/** Green, then amber from 70%, red from 90%. */
const levelOf = (n: number) => (n >= 90 ? "high" : n >= 70 ? "mid" : "low");

/** Time left until the expected reset while stopped at the usage limit, or null. */
function limitLeft(): number | null {
  const l = usageSummary?.limit;
  if (!l) return null;
  const left = l.resetAt - (Date.now() + usageSkew);
  return left > 0 ? left : null;
}

/** 2h13m → "2:13". */
function clock(ms: number): string {
  const m = Math.max(0, Math.ceil(ms / 60000));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

// ---------- views ----------
let teardown: (() => void) | null = null;
function mount(view: HTMLElement, cleanup?: () => void): void {
  teardown?.();
  teardown = cleanup ?? null;
  app.replaceChildren(view);
}

function showLogin(): void {
  stopPolling();
  const input = h("input", { type: "password", placeholder: "パスワード", autocomplete: "current-password", required: true });
  const err = h("p", { class: "error" });
  const form = h(
    "form",
    {
      class: "login",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        err.textContent = "";
        try {
          await api("/api/login", { method: "POST", body: { password: input.value } });
          await boot();
        } catch (ex) {
          err.textContent = (ex as Error).message;
        }
      },
    },
    h("h1", {}, "claude-deck"),
    input,
    h("button", { type: "submit", class: "primary" }, "ログイン"),
    err,
  );
  mount(h("div", { class: "page center" }, form));
  input.focus();
}

type SortKey = "recent" | "name";
type Filter = "all" | "waiting" | "working" | "open";
const prefs = {
  get sort(): SortKey {
    return (localStorage.getItem("deck.sort") as SortKey) ?? "recent";
  },
  set sort(v: SortKey) {
    localStorage.setItem("deck.sort", v);
  },
  get filter(): Filter {
    return (localStorage.getItem("deck.filter") as Filter) ?? "all";
  },
  set filter(v: Filter) {
    localStorage.setItem("deck.filter", v);
  },
  get fontSize(): number {
    return Number(localStorage.getItem("deck.fontSize") ?? (isTouch ? 12 : 14));
  },
  set fontSize(v: number) {
    localStorage.setItem("deck.fontSize", String(v));
  },
};

function timeAgo(ms: number): string {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "たった今";
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  return `${Math.floor(s / 86400)}日前`;
}

function badge(p: ProjectView): HTMLElement {
  const label = p.state === "none" && p.previouslyOpen ? "前回あり" : stateLabel(p);
  const guess = p.stateSource === "poll" ? "（推測）" : "";
  return h("span", { class: `badge s-${p.state}${p.previouslyOpen ? " prev" : ""}`, title: guess }, label + guess);
}

function showList(): void {
  const list = h("div", { class: "cards" });
  const search = h("input", { type: "search", placeholder: "絞り込み", class: "search" });
  const sortSel = h(
    "select",
    { onchange: () => ((prefs.sort = sortSel.value as SortKey), render()) },
    h("option", { value: "recent" }, "最近使った順"),
    h("option", { value: "name" }, "名前順"),
  );
  sortSel.value = prefs.sort;
  const filters: [Filter, string][] = [
    ["all", "すべて"],
    ["waiting", "入力待ち"],
    ["working", "作業中"],
    ["open", "起動中"],
  ];
  const chips = h("div", { class: "chips" });
  const usageFill = h("span", { class: "usage-time-fill" });
  const usageText = h("span", { class: "usage-strip-text" });
  const usageStrip = h(
    "button",
    { class: "usage-strip", title: "使用量を開く", onclick: () => void showUsage() },
    usageText,
    h("span", { class: "usage-time" }, usageFill),
  );

  function renderUsage(): void {
    const b = activeBlock();
    const stopped = limitLeft();
    usageStrip.classList.toggle("idle", !b);
    usageStrip.classList.toggle("limit", stopped !== null);
    if (stopped !== null) {
      usageFill.style.width = `${(b?.ratio ?? 0) * 100}%`;
      usageText.replaceChildren(
        h("span", { class: "strong limit-text" }, "上限に到達"),
        h("span", {}, `あと ${duration(stopped)} でリセット（推定）`),
        h("span", { class: "muted usage-strip-more" }, "›"),
      );
      return;
    }
    const pl = planLimits();
    if (pl) {
      const main = pl.five ?? pl.week!;
      usageStrip.classList.remove("idle");
      usageFill.style.width = `${main.used}%`;
      usageFill.dataset.level = levelOf(main.used);
      usageText.replaceChildren(
        ...(pl.five
          ? [h("span", { class: "muted" }, "5時間"), h("span", { class: "strong" }, pct(pl.five.used)), h("span", { class: "muted" }, `リセットまで ${duration(pl.five.left)}`)]
          : []),
        ...(pl.week ? [h("span", { class: "muted" }, "週"), h("span", { class: "strong" }, pct(pl.week.used))] : []),
        h("span", { class: "muted usage-strip-more" }, "›"),
      );
      return;
    }
    delete usageFill.dataset.level;
    usageFill.style.width = `${(b?.ratio ?? 0) * 100}%`;
    usageText.replaceChildren(
      h("span", { class: "muted" }, "5時間枠"),
      b ? h("span", { class: "strong" }, `あと ${duration(b.left)}`) : h("span", { class: "muted" }, "使っていません"),
      ...(b ? [h("span", { class: "muted" }, `${compact(b.total)} · ${b.messages.toLocaleString()}回`)] : []),
      h("span", { class: "muted usage-strip-more" }, "›"),
    );
  }

  function render(): void {
    renderUsage();
    chips.replaceChildren(
      ...filters.map(([k, label]) => {
        const count = k === "waiting" ? projects.filter((p) => isWaiting(p.state)).length : 0;
        return h(
          "button",
          { class: `chip${prefs.filter === k ? " on" : ""}`, onclick: () => ((prefs.filter = k), render()) },
          count ? `${label} ${count}` : label,
        );
      }),
    );
    const q = search.value.trim().toLowerCase();
    let items = projects.filter((p) => !q || p.id.toLowerCase().includes(q));
    if (prefs.filter === "waiting") items = items.filter((p) => isWaiting(p.state));
    if (prefs.filter === "working") items = items.filter((p) => p.state === "working");
    if (prefs.filter === "open") items = items.filter((p) => p.state !== "none");
    // Projects waiting on the person come first (approval before input), whatever the sort order.
    const rank = (p: ProjectView) => (p.state === "waiting_permission" ? 0 : p.state === "waiting_input" ? 1 : 2);
    items.sort((a, b) =>
      rank(a) - rank(b) ||
      (prefs.sort === "name"
        ? a.repo.localeCompare(b.repo)
        : Math.max(b.lastOpened, b.modifiedAt) - Math.max(a.lastOpened, a.modifiedAt)),
    );
    list.replaceChildren(
      ...(items.length === 0
        ? [h("p", { class: "empty" }, projects.length === 0 ? `${me?.ghqRoot ?? "~/ghq"} にプロジェクトがありません。右上の＋から作れます。` : "該当なし")]
        : items.map((p) =>
            h(
              "button",
              { class: `card${isWaiting(p.state) ? " attention" : ""}`, onclick: () => openProject(p) },
              h("div", { class: "row" }, h("span", { class: "name" }, p.repo), p.agent === "codex" ? h("span", { class: "badge agent" }, "Codex") : null, badge(p)),
              h("div", { class: "meta" }, `${p.owner}${p.host !== "github.com" ? ` @ ${p.host}` : ""}`, h("span", {}, timeAgo(Math.max(p.lastOpened, p.modifiedAt)))),
              p.lastMessage && p.state !== "none" ? h("div", { class: "last" }, p.lastMessage) : null,
            ),
          )),
    );
  }

  search.addEventListener("input", render);
  const view = h(
    "div",
    { class: "page list" },
    h(
      "header",
      {},
      h("h1", {}, "claude-deck"),
      h("button", { class: "icon", title: "使用量", onclick: () => void showUsage() }, "📊"),
      me?.docker ? h("button", { class: "icon", title: "コンテナ", onclick: () => void showDocker() }, "🐳") : null,
      h("button", { class: "icon", title: "ブラウザ", onclick: () => (location.hash = "#/browser") }, "🌐"),
      h("button", { class: "icon", title: "通知", onclick: () => void showPushSheet() }, "🔔"),
      h("button", { class: "icon", title: "ログイン", onclick: () => showAccountSheet() }, "🔑"),
      h("button", { class: "icon", title: "新規", onclick: () => showNewSheet() }, "＋"),
    ),
    usageStrip,
    h("div", { class: "toolbar" }, search, sortSel),
    chips,
    list,
  );
  listeners.add(render);
  render();
  mount(view, () => listeners.delete(render));
}

function sheet(title: string, ...content: HTMLElement[]): { el: HTMLElement; close: () => void } {
  const close = () => wrap.remove();
  const wrap: HTMLElement = h(
    "div",
    { class: "sheet-wrap", onclick: (e: Event) => e.target === wrap && close() },
    h("div", { class: "sheet" }, h("div", { class: "sheet-head" }, h("h2", {}, title), h("button", { class: "icon", onclick: close }, "×")), ...content),
  );
  document.body.append(wrap);
  return { el: wrap, close };
}

async function openProject(p: ProjectView): Promise<void> {
  if (p.state !== "none") {
    location.hash = `#/p/${encodeURIComponent(p.id)}`;
    return;
  }
  let hasHistory = false;
  try {
    hasHistory = (await api<{ hasHistory: boolean }>(`/api/projects/info?id=${encodeURIComponent(p.id)}`)).hasHistory;
  } catch (e) {
    handleError(e);
  }
  let agent: Agent = p.agent ?? "claude";
  const start = async (mode: "continue" | "new") => {
    s.close();
    try {
      await api("/api/sessions", { method: "POST", body: { project: p.id, mode, agent } });
      location.hash = `#/p/${encodeURIComponent(p.id)}`;
    } catch (e) {
      handleError(e);
    }
  };
  const note = h("p", {});
  const contBtn = h("button", { onclick: () => start("continue") }, "");
  const newBtn = h("button", { onclick: () => start("new") }, "新しく始める");
  const segs = (["claude", "codex"] as Agent[]).map((a) =>
    h("button", { class: "seg-btn", onclick: () => ((agent = a), render()) }, AGENT_LABEL[a]),
  );
  function render(): void {
    segs.forEach((b, i) => b.classList.toggle("on", (["claude", "codex"] as Agent[])[i] === agent));
    // Claude Code's history is found by folder. Codex's is not looked up: "続きから" is offered as is.
    const likely = agent === "claude" ? hasHistory : p.previouslyOpen && p.agent === "codex";
    note.textContent =
      agent === "claude"
        ? hasHistory
          ? "前の会話があります。"
          : "このフォルダでの会話は見つかりませんでした。"
        : "Codex の「続きから」は、このフォルダでいちばん最近の会話を開きます（codex resume --last）。状態は画面の動きからの推測になり、承認のボタン・使用量・Skill は出ません。";
    contBtn.textContent = agent === "claude" ? "続きから（--continue）" : "続きから（resume --last）";
    contBtn.className = likely ? "primary" : "";
    newBtn.className = likely ? "" : "primary";
  }
  const s = sheet(
    p.repo,
    h("div", { class: "seg" }, ...segs),
    note,
    h("div", { class: "actions" }, contBtn, newBtn),
  );
  render();
}

interface RepoSuggestionView {
  name: string;
  description: string;
  pushedAt: number;
  private: boolean;
  cloned: boolean;
}

function showNewSheet(): void {
  // GitHub repositories to pick for clone: own and organizations', newest push first.
  const repoList = h("div", { class: "repo-list" }, h("p", { class: "muted small" }, "GitHub のリポジトリを読み込み中…"));
  let repos: RepoSuggestionView[] = [];
  const loadRepos = async (refresh = false) => {
    try {
      const r = await api<{ repos: RepoSuggestionView[]; error?: string }>(`/api/repos/suggest${refresh ? "?refresh=1" : ""}`);
      repos = r.repos;
      if (r.error && !repos.length) return void repoList.replaceChildren(h("p", { class: "muted small" }, r.error));
      renderRepos();
    } catch {
      repoList.replaceChildren();
    }
  };
  function renderRepos(): void {
    const q = url.value.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
    const hits = repos.filter((r) => !q || r.name.toLowerCase().includes(q)).slice(0, 30);
    repoList.replaceChildren(
      ...hits.map((r) =>
        h(
          "button",
          {
            type: "button",
            class: `repo-row${r.cloned ? " cloned" : ""}`,
            onclick: () => {
              if (r.cloned) {
                s.close();
                location.hash = `#/p/${encodeURIComponent(`github.com/${r.name}`)}`;
              } else void submit({ kind: "clone", url: r.name });
            },
          },
          h("span", { class: "repo-name" }, (r.private ? "🔒 " : "") + r.name),
          h("span", { class: "repo-meta muted small" }, r.cloned ? "取得済み・開く" : r.pushedAt ? timeAgo(r.pushedAt) : ""),
          ...(r.description ? [h("span", { class: "repo-desc muted small" }, r.description)] : []),
        ),
      ),
      ...(hits.length ? [] : [h("p", { class: "muted small" }, q ? "一致する候補はありません。URL のまま clone できます。" : "候補がありません。")]),
      h("button", { type: "button", class: "sub small", onclick: () => void loadRepos(true) }, "候補を読み直す"),
    );
  }

  const owner = h("input", { value: me?.defaultOwner ?? "", placeholder: "owner" });
  const repo = h("input", { placeholder: "リポジトリ名" });
  const gitInit = h("input", { type: "checkbox", checked: true });
  const url = h("input", { placeholder: "https://github.com/owner/repo または owner/repo", inputmode: "url", autocapitalize: "off" });
  const busy = h("p", { class: "muted" });
  const submit = async (body: unknown) => {
    busy.textContent = "作成中…";
    try {
      const r = await api<{ project: ProjectView }>("/api/projects", { method: "POST", body });
      s.close();
      location.hash = `#/p/${encodeURIComponent(r.project.id)}`;
    } catch (e) {
      busy.textContent = "";
      handleError(e);
    }
  };
  const s = sheet(
    "新規プロジェクト",
    h(
      "form",
      { class: "form", onsubmit: (e: Event) => (e.preventDefault(), submit({ kind: "empty", owner: owner.value.trim(), repo: repo.value.trim(), gitInit: gitInit.checked })) },
      h("h3", {}, "空のフォルダ"),
      h("label", {}, "owner", owner),
      h("label", {}, "名前", repo),
      h("label", { class: "check" }, gitInit, "git init する"),
      h("button", { type: "submit", class: "primary" }, "作って開く"),
    ),
    h(
      "form",
      { class: "form", onsubmit: (e: Event) => (e.preventDefault(), submit({ kind: "clone", url: url.value.trim() })) },
      h("h3", {}, "clone"),
      h("label", {}, "URL（下の候補からも選べます）", url),
      repoList,
      h("button", { type: "submit", class: "primary" }, "clone して開く"),
    ),
    busy,
  );
  url.addEventListener("input", renderRepos);
  void loadRepos();
}

/** Where "#/start" returns to. Only the origin of the link is used, so it cannot carry a script or a path. */
function backOrigin(value: string | null): string | null {
  try {
    const u = new URL(value ?? "");
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * "#/start?repo=…&plan=…&back=…": opened from the idea-manager site. Only fills in the form; nothing is
 * made until the button is pressed, because any page can link here. With `back`, the idea-manager app
 * opened this in its own window and gets it back once the work has started.
 */
function showStart(params: URLSearchParams): void {
  const owner = h("input", { value: me?.defaultOwner ?? "", required: true, autocapitalize: "off" });
  const repo = h("input", { value: params.get("repo") ?? "", required: true, autocapitalize: "off" });
  const plan = h("textarea", { rows: "12", required: true });
  plan.value = params.get("plan") ?? "";
  const back = backOrigin(params.get("back"));
  const github = h("input", { type: "checkbox", checked: true });
  const button = h("button", { type: "submit", class: "primary" }, "作り始める");
  const note = h("p", { class: "muted small" }, "企画書を KIKAKU.md として置き、Claude に読ませて始めます。まだ push はしません。");
  const s = sheet(
    "企画から作り始める",
    h(
      "form",
      {
        class: "form",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          button.disabled = true;
          button.textContent = "作成中…";
          try {
            const r = await api<{ project: ProjectView }>("/api/projects", {
              method: "POST",
              body: { kind: "plan", owner: owner.value.trim(), repo: repo.value.trim(), plan: plan.value, github: github.checked, notify: Boolean(back) },
            });
            if (back) return location.replace(`${back}/?started=${encodeURIComponent(repo.value.trim())}`);
            s.close();
            location.hash = `#/p/${encodeURIComponent(r.project.id)}`;
          } catch (ex) {
            button.disabled = false;
            button.textContent = "作り始める";
            handleError(ex);
          }
        },
      },
      h("label", {}, "owner", owner),
      h("label", {}, "リポジトリ名", repo),
      h("label", { class: "check" }, github, "GitHub に非公開リポジトリも作る"),
      h("label", {}, "企画書（内容を確かめてください）", plan),
      note,
      back && h("p", { class: "muted small" }, `始まったら ${new URL(back).host} に戻り、通知が届きます。通知を押すと claude-deck のアプリでこのプロジェクトが開きます。`),
      button,
      back && h("a", { href: back }, "作らずに戻る"),
    ),
  );
}

// ---------- terminal ----------
const KEYS: { label: string; seq: string; cls?: string }[] = [
  { label: "Esc", seq: "\x1b" },
  { label: "Tab", seq: "\t" },
  { label: "⇧Tab", seq: "\x1b[Z" },
  { label: "↑", seq: "\x1b[A" },
  { label: "↓", seq: "\x1b[B" },
  { label: "←", seq: "\x1b[D" },
  { label: "→", seq: "\x1b[C" },
  { label: "⏎", seq: "\r", cls: "enter" },
];
const KEYS2: { label: string; seq: string; cls?: string }[] = [
  { label: "^C", seq: "\x03" },
  { label: "1", seq: "1", cls: "choice" },
  { label: "2", seq: "2", cls: "choice" },
  { label: "3", seq: "3", cls: "choice" },
  { label: "/", seq: "/" },
  { label: "^O", seq: "\x0f" },
  { label: "^L", seq: "\x0c" },
  { label: "Space", seq: " " },
];

/**
 * Makes a phone photo small enough to send quickly: at most 2000px on the long side, as JPEG.
 * Small images and GIFs are sent as they are.
 */
async function shrinkImage(f: File): Promise<Blob> {
  if (f.type === "image/gif" || (f.size < 1.5 * 1024 * 1024 && /^image\/(png|jpeg|webp)$/.test(f.type))) return f;
  const bmp = await createImageBitmap(f);
  const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return await new Promise<Blob>((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("画像を読めませんでした"))), "image/jpeg", 0.85));
}

interface SlashCommandView {
  name: string;
  description: string;
  argumentHint: string;
  source: "personal" | "project" | "plugin" | "builtin";
}
const SOURCE_LABEL: Record<SlashCommandView["source"], string> = { personal: "個人", project: "このプロジェクト", plugin: "プラグイン", builtin: "組み込み" };

/** Grey or dim text: how Claude Code draws a suggestion it has not been told to use. */
function isGhostCell(cell: { isDim(): number; isFgPalette(): boolean; isFgRGB(): boolean; getFgColor(): number }): boolean {
  if (cell.isDim()) return true;
  const c = cell.getFgColor();
  if (cell.isFgPalette()) return c === 8 || c === 59 || c === 102 || c === 145 || (c >= 237 && c <= 250);
  if (cell.isFgRGB()) {
    const r = (c >> 16) & 255;
    const g = (c >> 8) & 255;
    const b = c & 255;
    return Math.max(r, g, b) - Math.min(r, g, b) < 24 && Math.max(r, g, b) < 190;
  }
  return false;
}

function showTerminal(projectId: string): void {
  let project = projects.find((p) => p.id === projectId);
  const term = new Terminal({
    fontSize: prefs.fontSize,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, "Noto Sans Mono CJK JP", monospace',
    cursorBlink: true,
    scrollback: 1000,
    allowProposedApi: true,
    disableStdin: isTouch,
    theme: { background: "#111318" },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";

  const termEl = h("div", { class: "term" });
  const stateEl = h("span", { class: "badge" });
  const agentTag = h("span", { class: "badge agent hidden" });
  const title = h("span", { class: "name" }, project?.repo ?? projectId);
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  let retryTimer: number | undefined;

  const sendInput = (d: string) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "i", d }));
    setScrolledBack(false); // the server returns to the live screen before typing
  };
  const sendResize = () => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "r", c: term.cols, r: term.rows }));
  };
  term.onData(sendInput);

  function connect(): void {
    if (closed || !project) return;
    clearTimeout(retryTimer);
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    fit.fit();
    const sock = new WebSocket(`${proto}//${location.host}/ws/term?session=${encodeURIComponent(project.session)}&cols=${term.cols}&rows=${term.rows}`);
    ws = sock;
    sock.binaryType = "arraybuffer";
    sock.onopen = () => {
      retry = 0;
      term.reset();
      sendResize();
      sendVisibility();
    };
    sock.onmessage = (e) => {
      if (typeof e.data === "string") return term.write(e.data, checkChoicesSoon);
      // Binary frames are control messages from the server.
      try {
        const m = JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer)) as { t?: string; back?: boolean };
        if (m.t === "scrolled") setScrolledBack(m.back === true);
      } catch {
        /* not for us */
      }
    };
    sock.onclose = (e) => {
      if (ws !== sock || closed) return;
      if (e.code === 4401) {
        showLogin();
        return;
      }
      if (e.code === 4404) {
        term.write("\r\n\x1b[33m[セッションがありません]\x1b[0m\r\n");
        return;
      }
      retry += 1;
      // A socket that keeps failing may mean the Cloudflare Access login ran out; api() notices.
      if (retry === 3) api("/api/me").catch(() => {});
      const wait = Math.min(10_000, 500 * 2 ** Math.min(retry, 5));
      retryTimer = window.setTimeout(connect, wait);
    };
  }
  /** Drops the current socket without the retry logic and opens a fresh one. */
  function reconnect(): void {
    const old = ws;
    ws = null;
    old?.close();
    connect();
  }

  function updateHeader(): void {
    project = projects.find((p) => p.id === projectId) ?? project;
    if (!project) return;
    title.textContent = project.repo;
    stateEl.className = `badge s-${project.state}`;
    stateEl.textContent = stateLabel(project) + (project.stateSource === "poll" ? "（推測）" : "");
    const codex = project.agent === "codex";
    skillBtn.classList.toggle("hidden", codex);
    agentTag.textContent = codex ? "Codex" : "";
    agentTag.classList.toggle("hidden", !codex);
    keybar.classList.toggle("asking", project.state === "waiting_permission");
    checkChoicesSoon();
    const waitingElsewhere = projects.filter((p) => p.id !== projectId && isWaiting(p.state)).length;
    back.textContent = waitingElsewhere ? `← ${waitingElsewhere}` : "←";
    const b = activeBlock();
    const stopped = limitLeft();
    // The usage numbers are Claude Code's; a Codex terminal does not show them.
    const pl = planLimits();
    usageChip.classList.toggle("hidden", project.agent === "codex" || (!b && stopped === null && !pl?.five));
    usageChip.classList.toggle("limit", stopped !== null);
    if (stopped !== null) {
      usageChip.textContent = `⛔${clock(stopped)}`;
      usageChip.title = `使用量の上限に到達。あと ${duration(stopped)} でリセット（推定）`;
    } else if (pl?.five) {
      usageChip.textContent = `${pct(pl.five.used)}·${clock(pl.five.left)}`;
      usageChip.title = `5時間枠 ${pct(pl.five.used)} 使用・あと ${duration(pl.five.left)} でリセット${pl.week ? `・週 ${pct(pl.week.used)}` : ""}`;
    } else if (b) {
      usageChip.textContent = `⏱${clock(b.left)}`;
      usageChip.title = `5時間枠 あと ${duration(b.left)} · ${compact(b.total)} トークン · ${b.messages}回`;
    }
  }

  const usageChip = h("button", { class: "icon small usage-chip hidden", onclick: () => void showUsage() }, "");

  const back = h("button", { class: "icon", onclick: () => (location.hash = "#/") }, "←");
  const keyButtons = (keys: typeof KEYS) =>
    keys.map((k) =>
      h(
        "button",
        {
          class: `key${k.cls ? ` ${k.cls}` : ""}`,
          // pointerdown + preventDefault keeps the soft keyboard from closing when a key is tapped
          onpointerdown: (e: Event) => {
            e.preventDefault();
            sendInput(k.seq);
          },
        },
        k.label,
      ),
    );
  const row2 = h("div", { class: "keys hidden" }, ...keyButtons(KEYS2));
  const keybar = h(
    "div",
    { class: "keybar" },
    h("div", { class: "keys" }, ...keyButtons(KEYS), h("button", { class: "key more", onpointerdown: (e: Event) => (e.preventDefault(), row2.classList.toggle("hidden"), fitSoon()) }, "…")),
    row2,
  );

  // Big buttons for the approval or choice menu Claude Code shows at the bottom of the screen.
  const choicesEl = h("div", { class: "choices-panel hidden" });
  let shownMenu = "";
  let choicesTimer: number | undefined;
  let tappedAt = 0;
  function checkChoicesSoon(): void {
    clearTimeout(choicesTimer);
    choicesTimer = window.setTimeout(checkChoices, 120);
  }
  function screenLines(): string[] {
    const buf = term.buffer.active;
    const out: string[] = [];
    for (let y = buf.baseY; y < buf.baseY + term.rows; y++) out.push(buf.getLine(y)?.translateToString(true) ?? "");
    return out;
  }
  function checkChoices(): void {
    const g = project && project.agent !== "codex" ? readGhost() : "";
    if (g !== ghost) {
      ghost = g;
      updateSuggest();
    }
    // While Claude is working, a menu still on screen is an old one, unless an approval prompt is
    // open: tools running meanwhile (a subagent, parallel or background tools) report "working".
    const menu: ChoiceMenu | null = project && (project.state !== "working" || project.asking) ? findChoiceMenu(screenLines()) : null;
    const sig = menu ? JSON.stringify(menu) : "";
    if (sig === shownMenu) return;
    shownMenu = sig;
    if (!menu) {
      choicesEl.classList.add("hidden");
      choicesEl.replaceChildren();
      fitSoon();
      return;
    }
    choicesEl.replaceChildren(
      ...(menu.question ? [h("div", { class: "choices-q" }, menu.question)] : []),
      ...menu.choices.map((c, i) =>
        h(
          "button",
          {
            class: `choice-btn${i === 0 ? " first" : ""}`,
            onpointerdown: (e: Event) => {
              e.preventDefault();
              // Ignore a second tap before the screen has had time to change.
              if (Date.now() - tappedAt < 800) return;
              tappedAt = Date.now();
              sendInput(c.key);
            },
          },
          h("span", { class: "choice-key" }, c.key),
          h("span", { class: "choice-label" }, c.label),
        ),
      ),
    );
    choicesEl.classList.remove("hidden");
    fitSoon();
  }

  const composer = h("textarea", { rows: "1", placeholder: "Claude に送る（日本語OK・複数行OK）", enterkeyhint: "send" });
  composer.addEventListener("input", () => {
    composer.style.height = "auto";
    composer.style.height = `${Math.min(160, composer.scrollHeight)}px`;
    fitSoon();
  });
  composer.addEventListener("keydown", (e) => {
    // On PC, Ctrl/Cmd+Enter sends; plain Enter makes a new line.
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      sendText(true);
    }
  });
  async function sendText(enter: boolean): Promise<void> {
    if (!project) return;
    const text = composer.value;
    if (!text && !enter) return;
    try {
      await api(`/api/sessions/${encodeURIComponent(project.session)}/send`, { method: "POST", body: { text, enter } });
      setScrolledBack(false);
      composer.value = "";
      composer.style.height = "auto";
      fitSoon();
    } catch (e) {
      handleError(e);
    }
  }

  // Puts text in the composer without sending, so the person can add arguments and press 送信 themselves.
  function putInComposer(text: string, hint: string): void {
    composer.value = text;
    composer.placeholder = hint || "Claude に送る（日本語OK・複数行OK）";
    composer.dispatchEvent(new Event("input"));
    composer.focus();
    composer.setSelectionRange(text.length, text.length);
  }
  composer.addEventListener("input", () => {
    if (!composer.value) composer.placeholder = "Claude に送る（日本語OK・複数行OK）";
  });

  // ---- candidates above the input box: "/" commands, "@" files, and Claude's own suggestion ----
  const suggestEl = h("div", { class: "suggest hidden" });
  let slashList: SlashCommandView[] | null = null;
  let slashLoading = false;
  let fileTimer: number | undefined;
  let fileQuery = "";
  let files: string[] = [];
  let ghost = "";
  let shownSuggest = "";

  /** The "/word" (only at the very start) or "@word" right before the caret. */
  function currentToken(): { kind: "/" | "@"; query: string; start: number } | null {
    const caret = composer.selectionStart ?? composer.value.length;
    const before = composer.value.slice(0, caret);
    const slash = /^\/(\S*)$/.exec(before);
    if (slash) return { kind: "/", query: slash[1], start: 0 };
    const at = /(^|\s)@(\S*)$/.exec(before);
    if (at) return { kind: "@", query: at[2], start: before.length - at[2].length - 1 };
    return null;
  }

  function replaceToken(start: number, text: string, hint = ""): void {
    const caret = composer.selectionStart ?? composer.value.length;
    composer.value = composer.value.slice(0, start) + text + composer.value.slice(caret);
    const pos = start + text.length;
    composer.dispatchEvent(new Event("input"));
    if (hint) composer.placeholder = hint;
    composer.focus();
    composer.setSelectionRange(pos, pos);
  }

  /** A row that keeps the soft keyboard open when tapped. */
  const suggestRow = (cls: string, onPick: () => void, ...children: (Node | string)[]) =>
    h(
      "button",
      {
        class: `suggest-row ${cls}`,
        onpointerdown: (e: Event) => {
          e.preventDefault();
          onPick();
        },
      },
      ...children,
    );

  function showSuggest(sig: string, rows: HTMLElement[]): void {
    if (sig === shownSuggest) return;
    shownSuggest = sig;
    suggestEl.replaceChildren(...rows);
    suggestEl.classList.toggle("hidden", rows.length === 0);
    fitSoon();
  }

  function updateSuggest(): void {
    const tok = currentToken();
    if (tok?.kind === "/") {
      if (!slashList) {
        if (!slashLoading && project) {
          slashLoading = true;
          api<{ commands: SlashCommandView[] }>(`/api/complete/slash?id=${encodeURIComponent(project.id)}`)
            .then((r) => (slashList = r.commands))
            .catch(() => (slashList = []))
            .finally(() => ((slashLoading = false), updateSuggest()));
        }
        return showSuggest("", []);
      }
      const q = tok.query.toLowerCase();
      const hits = slashList
        .filter((c) => c.name.toLowerCase().includes(q))
        .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) || a.name.length - b.name.length)
        .slice(0, 8);
      return showSuggest(
        "/" + hits.map((c) => c.name).join(","),
        hits.map((c) =>
          suggestRow(
            "cmd",
            () => replaceToken(0, `/${c.name} `, c.argumentHint),
            h("span", { class: "suggest-main" }, `/${c.name}`),
            h("span", { class: "suggest-sub" }, c.description || SOURCE_LABEL[c.source]),
          ),
        ),
      );
    }
    if (tok?.kind === "@") {
      if (tok.query !== fileQuery || !files.length) {
        fileQuery = tok.query;
        clearTimeout(fileTimer);
        fileTimer = window.setTimeout(() => {
          if (!project) return;
          const q = fileQuery;
          api<{ files: string[] }>(`/api/complete/files?id=${encodeURIComponent(project.id)}&q=${encodeURIComponent(q)}`)
            .then((r) => {
              if (q !== fileQuery) return;
              files = r.files;
              updateSuggest();
            })
            .catch(() => {});
        }, 150);
      }
      const hits = files.slice(0, 8);
      return showSuggest(
        "@" + hits.join(","),
        hits.map((f) => {
          const cut = f.lastIndexOf("/");
          return suggestRow(
            "file",
            () => replaceToken(tok.start, `@${f} `),
            h("span", { class: "suggest-main" }, f.slice(cut + 1)),
            h("span", { class: "suggest-sub" }, cut > 0 ? f.slice(0, cut) : ""),
          );
        }),
      );
    }
    files = [];
    fileQuery = "";
    if (!composer.value && ghost) {
      const text = ghost;
      return showSuggest(
        "ghost:" + text,
        [suggestRow("ghost", () => putInComposer(text, ""), h("span", { class: "suggest-main" }, "💡 " + text), h("span", { class: "suggest-sub" }, "Claude の提案（タップで入力欄へ）"))],
      );
    }
    showSuggest("", []);
  }
  composer.addEventListener("input", updateSuggest);
  composer.addEventListener("click", updateSuggest);
  composer.addEventListener("blur", () => window.setTimeout(() => currentToken() === null && updateSuggest(), 0));

  /** Reads Claude Code's suggested next prompt: the dim text in its empty input line. */
  function readGhost(): string {
    const buf = term.buffer.active;
    const rule = (y: number) => /^[\s─━]{20,}$/.test(buf.getLine(y)?.translateToString(true) ?? "") && (buf.getLine(y)?.translateToString(true) ?? "").includes("──");
    for (let y = buf.baseY + term.rows - 1; y >= buf.baseY; y--) {
      const line = buf.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      const x = text.search(/❯|>/);
      if (x < 0 || x > 4 || /^\s*[❯>]\s*\d+[.)]/.test(text)) continue;
      if (!rule(y - 1) && !rule(y + 1)) continue;
      // The input line: is what follows the prompt sign dim (a suggestion) or typed text?
      let out = "";
      let dim: boolean | null = null;
      for (let i = x + 1; i < line.length; i++) {
        const cell = line.getCell(i);
        if (!cell) break;
        if (cell.getWidth() === 0) continue; // the second half of a wide (Japanese) character
        const ch = cell.getChars();
        if (dim === null && (ch === "" || ch === " " || ch === "\u00a0")) continue;
        if (dim === null) dim = isGhostCell(cell);
        out += ch || " ";
      }
      const s = out.replace(/\u00a0/g, " ").trim();
      if (!dim || !s || /^Try "/.test(s)) return "";
      return s.slice(0, 500);
    }
    return "";
  }

  const directBtn = h(
    "button",
    {
      class: `icon small${isTouch ? "" : " on"}`,
      title: "ターミナルに直接入力",
      onclick: () => {
        const on = !term.options.disableStdin;
        term.options.disableStdin = on;
        directBtn.classList.toggle("on", !on);
        if (!on) term.focus();
      },
    },
    "⌨",
  );
  const changeFont = (delta: number) => {
    const size = Math.min(24, Math.max(8, prefs.fontSize + delta));
    prefs.fontSize = size;
    term.options.fontSize = size;
    fitSoon();
  };
  const fontBtn = (delta: number, label: string) => h("button", { class: "icon small wide-only", onclick: () => changeFont(delta) }, label);

  // On phones the header has room for the name, state, countdown and keyboard toggle only;
  // the rest sits in this menu.
  function showTerminalMenu(): void {
    const b = activeBlock();
    const go = (fn: () => void) => () => {
      m.close();
      fn();
    };
    const m = sheet(
      project?.repo ?? projectId,
      h(
        "div",
        { class: "menu" },
        h(
          "div",
          { class: "menu-row" },
          h("span", { class: "muted" }, "文字の大きさ"),
          h("button", { onclick: () => changeFont(-1) }, "A−"),
          h("button", { onclick: () => changeFont(1) }, "A+"),
        ),
        h("button", { onclick: go(() => void showUsage()) }, b ? `使用量（5時間枠 あと ${duration(b.left)}）` : "使用量"),
        h("button", { onclick: go(() => (location.hash = "#/browser")) }, "🌐 ブラウザ"),
        h("button", { onclick: go(() => project && showChanges(project)) }, "変更（差分）"),
        h("button", { onclick: go(() => project && showHistory(project)) }, "履歴"),
        h("button", { class: "danger", onclick: go(() => project && confirmKill(project)) }, "終了"),
      ),
    );
  }

  // ---- scrolling back: tmux draws on the alternate screen, so the browser terminal has no
  // history of its own. A drag (or the mouse wheel) scrolls tmux's history instead.
  const liveBtn = h("button", { class: "live-btn hidden", onclick: () => sendScroll(-10_000) }, "↓ 最新へ");
  let scrollPending = 0;
  let scrollTimer: number | undefined;
  function setScrolledBack(back: boolean): void {
    liveBtn.classList.toggle("hidden", !back);
  }
  function sendScroll(lines: number): void {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "s", n: lines }));
  }
  /** Adds lines to scroll (positive = older) and sends them at most every 50ms. */
  function queueScroll(lines: number): void {
    scrollPending += lines;
    if (scrollTimer !== undefined) return;
    scrollTimer = window.setTimeout(() => {
      scrollTimer = undefined;
      if (scrollPending !== 0) sendScroll(scrollPending);
      scrollPending = 0;
    }, 50);
  }
  const lineHeight = () => Math.max(8, termEl.clientHeight / Math.max(1, term.rows));
  function setupScroll(): void {
    let lastY = 0;
    let rest = 0;
    let dragging = false;
    termEl.addEventListener(
      "touchstart",
      (e) => {
        dragging = e.touches.length === 1;
        lastY = e.touches[0]?.clientY ?? 0;
        rest = 0;
      },
      { passive: true },
    );
    termEl.addEventListener(
      "touchmove",
      (e) => {
        if (!dragging || e.touches.length !== 1) return;
        e.preventDefault();
        const y = e.touches[0].clientY;
        rest += y - lastY; // finger down = older lines
        lastY = y;
        const lines = Math.trunc(rest / lineHeight());
        if (lines !== 0) {
          rest -= lines * lineHeight();
          queueScroll(lines);
        }
      },
      { passive: false },
    );
    termEl.addEventListener("touchend", () => (dragging = false), { passive: true });
    let wheelRest = 0;
    term.attachCustomWheelEventHandler((e) => {
      const px = e.deltaMode === 1 ? e.deltaY * lineHeight() : e.deltaMode === 2 ? e.deltaY * termEl.clientHeight : e.deltaY;
      wheelRest -= px; // wheel up (negative delta) = older lines
      const lines = Math.trunc(wheelRest / lineHeight());
      if (lines !== 0) {
        wheelRest -= lines * lineHeight();
        queueScroll(lines);
      }
      e.preventDefault();
      return false;
    });
  }

  const sendNow = async (text: string) => {
    if (!project) return;
    try {
      await api(`/api/sessions/${encodeURIComponent(project.session)}/send`, { method: "POST", body: { text, enter: true } });
      setScrolledBack(false);
    } catch (e) {
      handleError(e);
    }
  };
  const skillBtn = h("button", { class: "sub", title: "Skill・定型文", onclick: () => project && showSkills(project, putInComposer, (t) => void sendNow(t)) }, "Skill");

  // 📎: images from the phone go into the project (git-ignored) and are mentioned as @path.
  const fileInput = h("input", { type: "file", accept: "image/*", multiple: true, class: "hidden" }) as HTMLInputElement;
  fileInput.addEventListener("change", async () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = "";
    if (!project || !files.length) return;
    toast(files.length > 1 ? `${files.length} 枚の画像を送っています…` : "画像を送っています…");
    const paths: string[] = [];
    for (const f of files) {
      try {
        const blob = await shrinkImage(f);
        const res = await fetch(`/api/upload?id=${encodeURIComponent(project.id)}`, {
          method: "POST",
          headers: { "Content-Type": blob.type },
          body: blob,
          credentials: "same-origin",
        }).catch(() => {
          throw connectionError();
        });
        const data = (await readBody(res)) as { path?: string; error?: string };
        if (!res.ok || !data.path) throw new Error(data.error ?? "送れませんでした");
        paths.push(data.path);
      } catch (e) {
        handleError(e);
      }
    }
    if (!paths.length) return;
    const add = paths.map((x) => `@${x}`).join(" ");
    const cur = composer.value;
    putInComposer(cur ? `${cur.replace(/\s*$/, "")} ${add} ` : `${add} `, "");
  });
  const attachBtn = h("button", { class: "sub attach", title: "画像を送る", onclick: () => fileInput.click() }, "📎");

  const view = h(
    "div",
    { class: "page terminal" },
    h(
      "header",
      {},
      back,
      title,
      agentTag,
      stateEl,
      h("span", { class: "spacer" }),
      usageChip,
      fontBtn(-1, "A−"),
      fontBtn(1, "A+"),
      directBtn,
      h("button", { class: "icon small wide-only", title: "ブラウザ", onclick: () => (location.hash = "#/browser") }, "🌐"),
      h("button", { class: "icon small wide-only", title: "変更（git の差分）", onclick: () => project && showChanges(project) }, "差分"),
      h("button", { class: "icon small wide-only", title: "履歴", onclick: () => project && showHistory(project) }, "履歴"),
      h("button", { class: "icon small danger wide-only", title: "終了", onclick: () => project && confirmKill(project) }, "終了"),
      h("button", { class: "icon small narrow-only", title: "メニュー", onclick: showTerminalMenu }, "⋯"),
    ),
    h("div", { class: "term-wrap" }, termEl, liveBtn),
    choicesEl,
    keybar,
    suggestEl,
    h(
      "div",
      { class: "composer" },
      skillBtn,
      attachBtn,
      fileInput,
      composer,
      h("button", { class: "primary", onclick: () => sendText(true) }, "送信"),
      h("button", { class: "sub", title: "Enter を押さずに貼るだけ", onclick: () => sendText(false) }, "貼る"),
    ),
  );

  let fitTimer: number | undefined;
  function fitSoon(): void {
    clearTimeout(fitTimer);
    fitTimer = window.setTimeout(() => {
      fit.fit();
      sendResize();
    }, 60);
  }
  const ro = new ResizeObserver(fitSoon);
  // Tells the server whether this terminal is on screen, so it skips push notifications for it.
  function sendVisibility(): void {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "v", v: document.visibilityState === "visible" }));
  }
  // A phone that was locked or in another app may come back to a socket that looks open but is dead,
  // so after a while away the terminal always reconnects (the screen is redrawn from tmux).
  let hiddenAt = 0;
  const onVisible = () => {
    sendVisibility();
    if (document.visibilityState !== "visible") {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (!ws || ws.readyState >= WebSocket.CLOSING || away > AWAY_RECONNECT_MS) reconnect();
  };
  document.addEventListener("visibilitychange", onVisible);

  listeners.add(updateHeader);
  mount(view, () => {
    closed = true;
    clearTimeout(retryTimer);
    listeners.delete(updateHeader);
    document.removeEventListener("visibilitychange", onVisible);
    ro.disconnect();
    ws?.close();
    term.dispose();
    currentSession = null;
  });
  term.open(termEl);
  ro.observe(termEl);
  setupScroll();
  updateHeader();
  const begin = () => {
    if (!project) {
      term.write("プロジェクトが見つかりません\r\n");
      return;
    }
    currentSession = project.session;
    if (project.state === "none") {
      const id = project.id;
      api<{ hasHistory: boolean }>(`/api/projects/info?id=${encodeURIComponent(id)}`)
        .then((info) => {
          const agent = project?.agent ?? "claude";
          // Claude Code's history is known by folder; Codex's is not, so Codex resumes only a project it ran before.
          const mode = agent === "codex" ? (project?.previouslyOpen ? "continue" : "new") : info.hasHistory ? "continue" : "new";
          return api("/api/sessions", { method: "POST", body: { project: id, mode, agent } });
        })
        .then(() => refreshProjects())
        .then(connect)
        .catch(handleError);
    } else connect();
  };
  if (project) begin();
  else refreshProjects().then(() => {
    project = projects.find((p) => p.id === projectId);
    updateHeader();
    begin();
  }, handleError);
}

interface ConversationView {
  items: { role: "user" | "claude" | "tool"; at: number; text: string; name?: string; result?: string }[];
  before: number | null;
  file: string;
}

function copyButton(text: string, label = "コピー"): HTMLElement {
  return h(
    "button",
    { class: "small", onclick: () => void navigator.clipboard?.writeText(text).then(() => toast("コピーしました"), () => toast("コピーできませんでした", "error")) },
    label,
  );
}

/** Wraps instead of cutting or scrolling sideways; copying gives the original lines. */
function codeBlock(text: string, label: string): HTMLElement {
  return h("div", { class: "code-block" }, h("div", { class: "code-head" }, h("span", { class: "muted small" }, label), copyButton(text)), h("pre", {}, text));
}

function conversationItem(i: ConversationView["items"][number]): HTMLElement {
  if (i.role === "tool") {
    const first = i.text.trim().split("\n")[0];
    const box = h("details", { class: "talk-tool" }, h("summary", {}, `${i.name ?? ""} ${first === "{" ? "" : first}`));
    // Filled when opened: long outputs would make the whole view slow.
    box.addEventListener("toggle", () => {
      if (box.childElementCount > 1) return;
      if (i.text) box.append(codeBlock(i.text, "実行した内容"));
      if (i.result) box.append(codeBlock(i.result, "結果"));
    });
    return box;
  }
  return h(
    "div",
    { class: `talk ${i.role}` },
    h("div", { class: "muted small" }, `${i.role === "user" ? "あなた" : "Claude"}${i.at ? ` ${new Date(i.at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : ""}`),
    ...splitBlocks(i.text).map((b) => (b.code ? codeBlock(b.text, b.lang || "コード") : h("p", {}, b.text))),
  );
}

/** The whole conversation from Claude Code's own record; the terminal's text when there is none (Codex). */
async function showHistory(p: ProjectView): Promise<void> {
  const base = `/api/sessions/${encodeURIComponent(p.session)}`;
  try {
    let page = await api<ConversationView>(`${base}/conversation`);
    if (!page.items.length) return await showScreenText(p);
    const list = h("div", { class: "talks" }, ...page.items.map(conversationItem));
    const more = h("button", { class: "sub" }, "もっと前を読む");
    more.hidden = page.before === null;
    more.addEventListener("click", async () => {
      more.disabled = true;
      try {
        page = await api<ConversationView>(`${base}/conversation?file=${encodeURIComponent(page.file)}&before=${page.before}`);
        const fromBottom = scroller.scrollHeight - scroller.scrollTop;
        list.prepend(...page.items.map(conversationItem));
        scroller.scrollTop = scroller.scrollHeight - fromBottom;
        more.hidden = page.before === null;
      } catch (e) {
        handleError(e);
      }
      more.disabled = false;
    });
    const s = sheet(
      `${p.repo} の履歴`,
      h("div", { class: "actions" }, h("button", { onclick: () => (s.close(), void showScreenText(p)) }, "ターミナルの画面を見る")),
      more,
      list,
    );
    const scroller = s.el.querySelector<HTMLElement>(".sheet")!;
    scroller.scrollTop = scroller.scrollHeight;
  } catch (e) {
    handleError(e);
  }
}

async function showScreenText(p: ProjectView): Promise<void> {
  try {
    const text = await api<string>(`/api/sessions/${encodeURIComponent(p.session)}/history?lines=3000`);
    const pre = h("pre", { class: "history" }, text.replace(/\s+$/, ""));
    sheet(`${p.repo} の画面`, h("div", { class: "actions" }, copyButton(text, "全部コピー")), pre);
    pre.scrollTop = pre.scrollHeight;
  } catch (e) {
    handleError(e);
  }
}

interface SkillView {
  name: string;
  description: string;
  argumentHint: string;
  source: "personal" | "project";
  kind: "skill" | "command";
}

type CodexPluginState = "installed" | "disabled" | "missing" | "unknown";

/**
 * Buttons for OpenAI's Codex plugin for Claude Code (/codex:…). Like a Skill, a button only puts
 * the command in the composer; sending stays with the user. "--background" keeps Claude Code free
 * while Codex works; /codex:status and /codex:result pick the job up later.
 */
const CODEX_COMMANDS: { label: string; text: string; hint: string }[] = [
  { label: "レビュー", text: "/codex:review --background", hint: "" },
  { label: "厳しめレビュー", text: "/codex:adversarial-review --background ", hint: "特に疑ってほしい所（なくてもよい）" },
  { label: "任せる", text: "/codex:rescue --background ", hint: "Codex にやってほしいこと" },
  { label: "状況", text: "/codex:status", hint: "" },
  { label: "結果", text: "/codex:result", hint: "" },
  { label: "止める", text: "/codex:cancel", hint: "" },
];

function codexSection(state: CodexPluginState, pick: (text: string, hint: string) => void): HTMLElement {
  if (state === "missing" || state === "disabled") {
    return h(
      "div",
      { class: "codex" },
      h("h3", {}, "Codex"),
      h(
        "p",
        { class: "muted small" },
        state === "disabled"
          ? "Codex のプラグインは入っていますが、オフになっています。/plugin から有効にできます。"
          : "OpenAI の公式 Codex プラグインを入れると、ここに Codex のボタンが出ます。",
      ),
      h(
        "div",
        { class: "actions" },
        state === "disabled"
          ? h("button", { onclick: () => pick("/plugin", "") }, "プラグインを開く（/plugin）")
          : h("button", { onclick: () => pick("/plugin marketplace add openai/codex-plugin-cc", "") }, "入れ方の 1 行目を入れる"),
      ),
    );
  }
  return h(
    "div",
    { class: "codex" },
    h("h3", {}, "Codex"),
    h("div", { class: "codex-grid" }, ...CODEX_COMMANDS.map((c) => h("button", { title: c.text.trim(), onclick: () => pick(c.text, c.hint) }, c.label))),
    state === "unknown" ? h("p", { class: "muted small" }, "Codex のプラグインが入っているか分かりませんでした。入っていないと、送っても動きません。") : null,
  );
}

/** Phrases sent with one tap, shared by every device; "編集" changes the list (one per line). */
async function templateSection(sendNow: (text: string) => void): Promise<HTMLElement> {
  let list: string[] = [];
  try {
    list = (await api<{ templates: string[] }>("/api/templates")).templates;
  } catch {
    /* the section still lets you add some */
  }
  const box = h("div", { class: "templates" });
  const render = () => {
    box.replaceChildren(
      h(
        "div",
        { class: "template-head" },
        h("h3", {}, "定型文"),
        h("button", { class: "sub small", onclick: edit }, "編集"),
      ),
      list.length
        ? h("div", { class: "template-chips" }, ...list.map((t) => h("button", { class: "chip", title: t, onclick: () => sendNow(t) }, t.length > 30 ? `${t.slice(0, 30)}…` : t)))
        : h("p", { class: "muted small" }, "まだありません。「編集」で足せます。"),
    );
  };
  function edit(): void {
    const area = h("textarea", { rows: "6", class: "template-edit" }) as HTMLTextAreaElement;
    area.value = list.join("\n");
    box.replaceChildren(
      h("h3", {}, "定型文（1行に1つ）"),
      area,
      h(
        "div",
        { class: "actions" },
        h("button", { onclick: render }, "やめる"),
        h(
          "button",
          {
            class: "primary",
            onclick: async () => {
              try {
                list = (await api<{ templates: string[] }>("/api/templates", { method: "PUT", body: { templates: area.value.split("\n") } })).templates;
                render();
              } catch (e) {
                handleError(e);
              }
            },
          },
          "保存",
        ),
      ),
    );
    area.focus();
  }
  render();
  return box;
}

/** The project's uncommitted changes (git), one file per row; tap a row for its diff. */
async function showChanges(p: ProjectView): Promise<void> {
  interface ChangedFile {
    path: string;
    status: string;
    added: number;
    removed: number;
    diff: string;
  }
  const body = h("div", { class: "changes" }, h("p", { class: "muted" }, "読み込み中…"));
  const s = sheet(`変更 · ${p.repo}`, body);
  const label = (st: string) =>
    st === "??" ? ["新規", "new"] : st.includes("D") ? ["削除", "del"] : st.includes("A") ? ["追加", "new"] : st.includes("R") ? ["名前変更", "mod"] : ["変更", "mod"];
  async function load(): Promise<void> {
    let r: { git: boolean; branch: string; files: ChangedFile[]; truncated: boolean };
    try {
      r = await api(`/api/changes?id=${encodeURIComponent(p.id)}`);
    } catch (e) {
      s.close();
      handleError(e);
      return;
    }
    if (!r.git) return void body.replaceChildren(h("p", { class: "muted" }, "このフォルダは git のリポジトリではありません。"));
    const sum = r.files.reduce((a, f) => [a[0] + f.added, a[1] + f.removed], [0, 0]);
    body.replaceChildren(
      h(
        "p",
        { class: "muted small" },
        r.files.length ? `${r.branch || "（ブランチなし）"} · ${r.files.length} ファイル · ` : `${r.branch || "（ブランチなし）"} · コミットしていない変更はありません`,
        ...(r.files.length ? [h("span", { class: "add" }, `+${sum[0]}`), " ", h("span", { class: "del" }, `−${sum[1]}`)] : []),
      ),
      ...r.files.map((f) => {
        const [text, cls] = label(f.status);
        const pre = h("pre", { class: "diff hidden" });
        const row = h(
          "button",
          {
            class: "change-row",
            onclick: () => {
              if (!pre.childElementCount) pre.replaceChildren(...diffLines(f.diff));
              pre.classList.toggle("hidden");
            },
          },
          h("span", { class: `change-kind ${cls}` }, text),
          h("span", { class: "change-path" }, f.path),
          h("span", { class: "change-num" }, h("span", { class: "add" }, `+${f.added}`), " ", h("span", { class: "del" }, `−${f.removed}`)),
        );
        return h("div", {}, row, pre);
      }),
      ...(r.truncated ? [h("p", { class: "muted small" }, "大きすぎる分は省きました。全部はターミナルで git diff を見てください。")] : []),
      h("div", { class: "actions" }, h("button", { onclick: () => void load() }, "更新")),
    );
  }
  await load();
}

function diffLines(diff: string): HTMLElement[] {
  if (!diff) return [h("span", { class: "muted" }, "（中身は出せません：バイナリか大きすぎるファイル）")];
  return diff.split("\n").map((l) => {
    const cls = l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "";
    return h("span", { class: `dl ${cls}` }, l || " ");
  });
}

async function showSkills(p: ProjectView, put: (text: string, hint: string) => void, sendNow: (text: string) => void): Promise<void> {
  let skills: SkillView[];
  let codexPlugin: CodexPluginState = "unknown";
  try {
    const r = await api<{ skills: SkillView[]; codexPlugin?: CodexPluginState }>(`/api/skills?id=${encodeURIComponent(p.id)}`);
    skills = r.skills;
    codexPlugin = r.codexPlugin ?? "unknown";
  } catch (e) {
    handleError(e);
    return;
  }
  const pick = (text: string, hint: string) => {
    s.close();
    put(text, hint);
  };
  const filter = h("input", { type: "search", placeholder: "絞り込み", enterkeyhint: "search" });
  const rows = skills.map((sk) => {
    const row = h(
      "button",
      { class: "skill", onclick: () => pick(`/${sk.name} `, sk.argumentHint) },
      h("span", { class: "skill-name" }, `/${sk.name}`, h("span", { class: "skill-src" }, sk.source === "personal" ? "個人" : "このプロジェクト")),
      sk.description ? h("span", { class: "skill-desc" }, sk.description) : null,
      sk.argumentHint ? h("span", { class: "skill-hint" }, sk.argumentHint) : null,
    );
    return { row, text: `${sk.name} ${sk.description}`.toLowerCase() };
  });
  filter.addEventListener("input", () => {
    const q = filter.value.trim().toLowerCase();
    for (const r of rows) r.row.classList.toggle("hidden", q !== "" && !r.text.includes(q));
  });
  const s = sheet(
    "Skill・定型文",
    await templateSection((t) => {
      s.close();
      sendNow(t);
    }),
    codexSection(codexPlugin, pick),
    skills.length > 8 ? filter : h("span"),
    skills.length
      ? h("div", { class: "skills" }, ...rows.map((r) => r.row))
      : h("p", { class: "muted" }, "~/.claude/skills と、このプロジェクトの .claude/skills に Skill がありません。"),
    h("p", { class: "muted small" }, "定型文はタップですぐ送ります。Skill は選ぶと入力欄に入るので、送信は自分で押してください。入力欄に / と打つと、プラグインや組み込みのコマンドも候補に出ます。"),
    h(
      "div",
      { class: "actions" },
      h("button", { onclick: () => pick("/plugin", "") }, "Skill を入れる（/plugin）"),
    ),
  );
}

// ---------- usage ----------
interface UsageTokens {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  messages: number;
}
interface UsageRow extends UsageTokens {
  label: string;
}
interface UsageReport {
  now: number;
  block: (UsageTokens & { start: number; end: number; lastAt: number }) | null;
  periods: UsageRow[];
  byProject: UsageRow[];
  byModel: UsageRow[];
  daily: UsageRow[];
  files: number;
}

const usageTotal = (t: UsageTokens) => t.input + t.output + t.cacheCreate + t.cacheRead;

/** 987 → "987", 12_345 → "12.3K", 4_560_000 → "4.56M". */
function compact(n: number): string {
  if (n < 1000) return String(n);
  const [v, unit] = n < 1e6 ? [n / 1e3, "K"] : n < 1e9 ? [n / 1e6, "M"] : [n / 1e9, "B"];
  return `${v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v)}${unit}`;
}

function hhmm(t: number): string {
  const d = new Date(t);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}時間${m % 60 ? `${m % 60}分` : ""}` : `${m}分`;
}

/** A table with a bar per row sized by the row's total, the largest row filling the track. */
function usageTable(head: string, rows: UsageRow[], labelOf: (r: UsageRow) => string = (r) => r.label): HTMLElement {
  const max = Math.max(1, ...rows.map(usageTotal));
  return h(
    "table",
    { class: "usage-table" },
    h("thead", {}, h("tr", {}, h("th", {}, head), h("th", { class: "num" }, "合計"), h("th", { class: "num" }, "出力"), h("th", { class: "num" }, "回数"))),
    h(
      "tbody",
      {},
      ...rows.map((r) => {
        const total = usageTotal(r);
        const bar = h("span", { class: "usage-bar" });
        bar.style.width = `${total ? Math.max(2, (total / max) * 100) : 0}%`;
        return h(
          "tr",
          { class: total ? "" : "zero", title: `入力 ${r.input.toLocaleString()} / キャッシュ作成 ${r.cacheCreate.toLocaleString()} / キャッシュ読み ${r.cacheRead.toLocaleString()} / 出力 ${r.output.toLocaleString()}` },
          h("td", { class: "usage-label" }, h("span", { class: "usage-name" }, labelOf(r)), h("span", { class: "usage-track" }, bar)),
          h("td", { class: "num strong" }, total ? compact(total) : "–"),
          h("td", { class: "num" }, r.output ? compact(r.output) : "–"),
          h("td", { class: "num" }, r.messages ? r.messages.toLocaleString() : "–"),
        );
      }),
    ),
  );
}

function usageBlockCard(r: UsageReport): HTMLElement {
  const b = r.block;
  if (!b) {
    return h(
      "div",
      { class: "usage-card" },
      h("div", { class: "usage-card-head" }, h("span", {}, "今の5時間枠"), h("span", { class: "badge s-none" }, "使っていません")),
      h("p", { class: "muted small" }, "直近5時間に Claude とのやりとりがありません。次に送ったときから新しい枠が始まります。"),
    );
  }
  const elapsed = Math.min(1, Math.max(0, (r.now - b.start) / (b.end - b.start)));
  const fill = h("span", { class: "usage-time-fill" });
  fill.style.width = `${elapsed * 100}%`;
  const tile = (label: string, n: number) => h("div", { class: "usage-tile" }, h("span", { class: "muted small" }, label), h("span", { class: "usage-tile-num" }, compact(n)));
  return h(
    "div",
    { class: "usage-card" },
    h("div", { class: "usage-card-head" }, h("span", {}, "今の5時間枠"), h("span", { class: "badge s-working" }, `あと ${duration(b.end - r.now)}`)),
    h("div", { class: "usage-big" }, h("span", { class: "usage-big-num" }, compact(usageTotal(b))), h("span", { class: "muted" }, ` トークン · ${b.messages.toLocaleString()} 回`)),
    h("div", { class: "usage-time" }, fill),
    h("div", { class: "usage-time-labels muted small" }, h("span", {}, `${hhmm(b.start)} 開始`), h("span", {}, `最後 ${hhmm(b.lastAt)}`), h("span", {}, `${hhmm(b.end)} リセット`)),
    h("div", { class: "usage-tiles" }, tile("入力", b.input), tile("出力", b.output), tile("キャッシュ作成", b.cacheCreate), tile("キャッシュ読み", b.cacheRead)),
  );
}

// ---------- Docker containers (look only) ----------
interface ContainerView {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: number;
  project: string | null;
  service: string | null;
  gpu: boolean;
}
const CONTAINER_STATE: Record<string, string> = {
  running: "動作中",
  restarting: "再起動中",
  paused: "一時停止",
  exited: "停止",
  created: "未起動",
  dead: "異常停止",
  removing: "削除中",
};

async function showDocker(): Promise<void> {
  const body = h("div", { class: "docker" }, h("p", { class: "muted" }, "読み込み中…"));
  const s = sheet("コンテナ", body);
  let logsOf: ContainerView | null = null;
  let timer: number | undefined;
  const open = () => document.body.contains(s.el);

  function row(c: ContainerView): HTMLElement {
    const cls = c.state === "running" ? "s-running" : c.state === "restarting" || c.state === "dead" ? "s-bad" : "";
    return h(
      "button",
      { class: "card", onclick: () => void showLogs(c) },
      h("div", { class: "row" }, h("span", { class: "name" }, c.service ?? c.name), h("span", { class: `badge ${cls}` }, CONTAINER_STATE[c.state] ?? c.state)),
      h("div", { class: "meta" }, h("span", {}, c.image), h("span", {}, c.gpu ? `GPU・${c.status}` : c.status)),
    );
  }

  async function load(): Promise<void> {
    if (!open() || logsOf) return;
    let r: { available: boolean; error?: string; containers: ContainerView[] };
    try {
      r = await api("/api/docker");
    } catch (e) {
      s.close();
      handleError(e);
      return;
    }
    if (!open() || logsOf) return;
    if (!r.available) {
      body.replaceChildren(h("p", { class: "empty" }, "Docker が見つかりません。README の「Docker（コンテナ）」を見てください。"));
      return;
    }
    if (r.error) {
      body.replaceChildren(h("p", { class: "empty" }, r.error));
      return;
    }
    if (r.containers.length === 0) {
      body.replaceChildren(h("p", { class: "empty" }, "コンテナはありません。"));
      return;
    }
    // Group by compose project; running ones first inside each group.
    const groups = new Map<string, ContainerView[]>();
    for (const c of r.containers) {
      const k = c.project ?? "";
      groups.set(k, [...(groups.get(k) ?? []), c]);
    }
    const order = (c: ContainerView) => (c.state === "running" ? 0 : c.state === "restarting" ? 1 : 2);
    const keys = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
    const running = r.containers.filter((c) => c.state === "running").length;
    body.replaceChildren(
      h("p", { class: "muted small" }, `動作中 ${running} / 全部 ${r.containers.length}。見るだけの画面です。起動や停止は Claude に頼んでください。`),
      ...keys.flatMap((k) => [
        h("h3", {}, k || "compose 以外"),
        ...groups
          .get(k)!
          .sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name))
          .map(row),
      ]),
    );
  }

  async function showLogs(c: ContainerView): Promise<void> {
    logsOf = c;
    const pre = h("pre", { class: "logs" }, "読み込み中…");
    const reload = async () => {
      try {
        const r = await api<{ text: string }>(`/api/docker/logs?id=${encodeURIComponent(c.id)}&tail=300`);
        pre.textContent = r.text.trim() || "（出力はまだありません）";
        pre.scrollTop = pre.scrollHeight;
      } catch (e) {
        pre.textContent = (e as Error).message;
      }
    };
    body.replaceChildren(
      h(
        "div",
        { class: "logs-head" },
        h("button", { class: "sub", onclick: () => ((logsOf = null), void load()) }, "← 一覧"),
        h("span", { class: "name" }, c.service ?? c.name),
        h("button", { class: "sub", onclick: () => void reload() }, "更新"),
      ),
      pre,
    );
    await reload();
  }

  await load();
  // Refresh the list while the sheet is open and on screen.
  timer = window.setInterval(() => {
    if (!open()) return clearInterval(timer);
    if (document.visibilityState === "visible") void load();
  }, 10_000);
}

/** The plan's limits, as big bars: how much of the 5-hour and weekly limits is used. */
function planLimitCard(rl: RateLimitsView | null): HTMLElement {
  const pl = planLimits(rl);
  if (!pl) {
    return h(
      "div",
      { class: "usage-card" },
      h("p", { class: "strong" }, "プランの上限の何％を使ったかは、まだわかりません"),
      h("p", { class: "muted small" }, "Claude Code を一度動かすと、ステータスラインから受け取って出します（claude-deck install-hooks で設定）。"),
    );
  }
  const at = (left: number) => {
    const d = new Date(Date.now() + usageSkew + left);
    const sameDay = d.toDateString() === new Date().toDateString();
    const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
    return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  };
  const row = (name: string, w: { used: number; left: number } | null) =>
    w
      ? h(
          "div",
          { class: "limit-row" },
          h("div", { class: "limit-head" }, h("span", { class: "strong" }, name), h("span", { class: `limit-pct ${levelOf(w.used)}` }, pct(w.used))),
          h("div", { class: "limit-bar" }, h("i", { class: levelOf(w.used), style: `width:${w.used}%` })),
          h("div", { class: "muted small" }, `残り ${pct(100 - w.used)} · ${at(w.left)} にリセット（あと ${w.left >= 86_400_000 ? `${Math.floor(w.left / 86_400_000)}日${Math.floor((w.left % 86_400_000) / 3_600_000)}時間` : duration(w.left)}）`),
        )
      : h("div", { class: "limit-row muted small" }, `${name}：情報なし`);
  const age = Date.now() + usageSkew - (rl?.observedAt ?? 0);
  return h(
    "div",
    { class: "usage-card" },
    row("5時間枠", pl.five),
    row("1週間", pl.week),
    h("p", { class: "muted small" }, `Claude Code の /usage と同じ数字です。${age > 120_000 ? `${duration(age)}前` : "さっき"}の Claude Code の応答の時点。`),
  );
}

async function showUsage(): Promise<void> {
  const body = h("div", { class: "usage" }, h("p", { class: "muted" }, "読み込み中…"));
  const s = sheet("使用量", body);
  const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
  const dayOf = (r: UsageRow) => {
    const [y, m, d] = r.label.split("-").map(Number);
    return `${m}/${d}（${WEEK[new Date(y, m - 1, d).getDay()]}）`;
  };
  async function load(): Promise<void> {
    let r: UsageReport & { rateLimits?: RateLimitsView | null };
    try {
      r = await api<UsageReport & { rateLimits?: RateLimitsView | null }>("/api/usage");
      void refreshUsage();
    } catch (e) {
      s.close();
      handleError(e);
      return;
    }
    const stopped = limitLeft();
    body.replaceChildren(
      ...(stopped !== null
        ? [h("p", { class: "usage-limit" }, `上限に達して止まっています。あと ${duration(stopped)} で5時間枠がリセットされる見込みです（推定）。リセットされたら通知します。`)]
        : []),
      planLimitCard(r.rateLimits ?? null),
      h(
        "details",
        { class: "usage-details" },
        h("summary", {}, "トークン数の内訳（くわしく見たいとき）"),
        usageBlockCard(r),
        h("h3", {}, "期間ごと"),
        usageTable("期間", r.periods),
        h("h3", {}, "日ごと（直近7日）"),
        usageTable("日", [...r.daily].reverse(), dayOf),
        h("h3", {}, "プロジェクトごと（直近7日）"),
        r.byProject.length ? usageTable("プロジェクト", r.byProject) : h("p", { class: "muted small" }, "記録がありません"),
        h("h3", {}, "モデルごと（直近7日）"),
        r.byModel.length ? usageTable("モデル", r.byModel) : h("p", { class: "muted small" }, "記録がありません"),
        h(
          "p",
          { class: "muted small" },
          `このPCの Claude Code の記録（~/.claude/projects、${r.files} ファイル）から数えたトークン数です。合計＝入力＋出力＋キャッシュ作成＋キャッシュ読み（ほとんどはキャッシュ読みで、上限への効き方はトークン数とは一致しません）。ここの5時間枠は最初のやりとりの時刻から数えた推定です。行を長押し（マウスなら重ねる）と内訳が出ます。`,
        ),
      ),
      h("div", { class: "actions" }, h("button", { onclick: () => void load() }, "更新")),
    );
  }
  await load();
}

function confirmKill(p: ProjectView): void {
  const s = sheet(
    "セッションを終了しますか？",
    h("p", {}, `「${p.repo}」の tmux セッションを終了します。動いている Claude Code も止まります。`),
    h("p", { class: "muted" }, "会話の記録は Claude Code 側に残るので、あとで「続きから」で戻れます。"),
    h(
      "div",
      { class: "actions" },
      h("button", { onclick: () => s.close() }, "やめる"),
      h(
        "button",
        {
          class: "danger",
          onclick: async () => {
            s.close();
            try {
              await api(`/api/sessions/${encodeURIComponent(p.session)}`, { method: "DELETE", body: { confirm: p.session } });
              toast(`${p.repo} を終了しました`);
              location.hash = "#/";
            } catch (e) {
              handleError(e);
            }
          },
        },
        "終了する",
      ),
    ),
  );
}

// ---------- Web Push ----------
function pushSupported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function isIOS(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches;
}

function b64urlToBytes(s: string): Uint8Array {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

function showAccountSheet(): void {
  const line = (t: string) => h("p", { class: "hint" }, t);
  async function logout(all: boolean): Promise<void> {
    if (all && !confirm("ほかの端末も含めて、すべてログアウトします。開いているターミナルも切れます。よろしいですか？")) return;
    try {
      await api(all ? "/api/logout-all" : "/api/logout", { method: "POST" });
      s.close();
      toast(all ? "すべての端末をログアウトしました" : "ログアウトしました");
      showLogin();
    } catch (e) {
      handleError(e);
    }
  }
  const s = sheet(
    "ログイン",
    line("ログインは一定の日数で切れます（初期設定は 7 日）。"),
    line("スマホをなくしたときや、ほかの人に見られたかもしれないときは「すべての端末からログアウト」を使ってください。パスワードは変わりません。"),
    h(
      "div",
      { class: "actions" },
      h("button", { onclick: () => void logout(false) }, "この端末からログアウト"),
      h("button", { class: "danger", onclick: () => void logout(true) }, "すべての端末からログアウト"),
    ),
  );
}

async function showPushSheet(): Promise<void> {
  const body = h("div", { class: "push-body" });
  const s = sheet("通知", body);
  const line = (t: string) => h("p", { class: "hint" }, t);

  async function render(): Promise<void> {
    if (!window.isSecureContext) {
      body.replaceChildren(line("通知は https でしか使えません。tailscale serve の https の URL から開いてください。"));
      return;
    }
    if (!pushSupported()) {
      body.replaceChildren(
        line(
          isIOS() && !isStandalone()
            ? "iPhone では、Safari の共有から「ホーム画面に追加」して、ホーム画面のアイコンから開いたときだけ通知を使えます（iOS 16.4 以降）。"
            : "このブラウザはプッシュ通知に対応していません。",
        ),
      );
      return;
    }
    if (Notification.permission === "denied") {
      body.replaceChildren(line("通知が拒否されています。端末の設定でこのアプリの通知を許可してから、もう一度開いてください。"));
      return;
    }
    const sub = await currentSubscription();
    let registered = false;
    let count = 0;
    try {
      const st = await api<{ subscribed: boolean; count: number }>(`/api/push${sub ? `?endpoint=${encodeURIComponent(sub.endpoint)}` : ""}`);
      registered = !!sub && st.subscribed;
      count = st.count;
    } catch (e) {
      handleError(e);
      return;
    }
    body.replaceChildren(
      line(
        registered
          ? "この端末に通知が届きます。開いていないプロジェクトが入力待ち・承認待ちになったときに送ります。"
          : "オンにすると、開いていないプロジェクトが入力待ち・承認待ちになったときにこの端末へ通知します。",
      ),
      line(`登録している端末: ${count}`),
      h(
        "div",
        { class: "actions" },
        registered
          ? h("button", { onclick: () => void disable() }, "この端末をオフにする")
          : h("button", { class: "primary", onclick: () => void enable() }, "この端末で通知をオンにする"),
        registered ? h("button", { onclick: () => void test() }, "テスト通知") : null,
      ),
    );
  }

  async function enable(): Promise<void> {
    try {
      // iOS only allows the permission prompt straight from a tap, so ask before any network call.
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        toast("通知が許可されませんでした", "error");
        return render();
      }
      const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register("/sw.js"));
      await navigator.serviceWorker.ready;
      const { publicKey } = await api<{ publicKey: string }>("/api/push");
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) as BufferSource });
      }
      await api("/api/push/subscribe", { method: "POST", body: { subscription: sub.toJSON() } });
      toast("通知をオンにしました");
    } catch (e) {
      handleError(e);
    }
    await render();
  }

  async function disable(): Promise<void> {
    try {
      const sub = await currentSubscription();
      if (sub) {
        await api("/api/push/unsubscribe", { method: "POST", body: { endpoint: sub.endpoint } });
        await sub.unsubscribe();
      }
      toast("この端末の通知をオフにしました");
    } catch (e) {
      handleError(e);
    }
    await render();
  }

  async function test(): Promise<void> {
    try {
      const sub = await currentSubscription();
      if (!sub) return render();
      await api("/api/push/test", { method: "POST", body: { endpoint: sub.endpoint } });
      toast("送りました。数秒で届くはずです");
    } catch (e) {
      handleError(e);
    }
  }

  void s;
  await render();
}

function setupServiceWorker(): void {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register("/sw.js").catch(() => {
    /* push stays unavailable; everything else works */
  });
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { type?: string; url?: string } | null;
    if (d?.type === "open" && typeof d.url === "string" && d.url.startsWith("/")) {
      const hash = d.url.indexOf("#");
      location.hash = hash >= 0 ? d.url.slice(hash) : "#/";
    }
  });
}

// ---------- browser ----------
interface BrowserPage {
  id: string;
  title: string;
  url: string;
}

async function showBrowser(targetId: string): Promise<void> {
  let info: { enabled: boolean; running: boolean; error?: string; pages: BrowserPage[] };
  try {
    info = await api("/api/browser");
  } catch (e) {
    handleError(e);
    return;
  }
  const back = h("button", { class: "icon", onclick: () => history.length > 1 ? history.back() : (location.hash = "#/") }, "←");
  if (!info.enabled || !info.running) {
    mount(
      h(
        "div",
        { class: "page" },
        h("header", {}, back, h("h1", {}, "ブラウザ")),
        h(
          "div",
          { class: "empty" },
          h("p", {}, info.enabled ? `ブラウザが動いていません。${info.error ?? ""}` : "ブラウザはオフです。"),
          h("p", { class: "muted" }, "README の「ブラウザ（サイト操作）」の手順で入れてください。"),
        ),
      ),
    );
    return;
  }
  let pages = info.pages;
  const current = pages.find((p) => p.id === targetId) ?? pages[0];
  const tabSel = h("select", { class: "tabs" });
  const fillTabs = () => {
    tabSel.replaceChildren(...pages.map((p) => h("option", { value: p.id, selected: p.id === current?.id }, p.title || p.url || "（空のタブ）")));
  };
  fillTabs();
  tabSel.addEventListener("change", () => (location.hash = `#/browser/${tabSel.value}`));

  const urlInput = h("input", { type: "url", placeholder: "アドレス", enterkeyhint: "go", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
  const img = h("img", { class: "screen", alt: "", draggable: "false" });
  const status = h("div", { class: "screen-status muted" }, "つないでいます…");
  const textInput = h("input", { type: "text", placeholder: "ここに書いて「入力」（日本語OK）", enterkeyhint: "send" });
  let frameW = 1280;
  let frameH = 900;
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  let retryTimer: number | undefined;

  const send = (msg: unknown) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  function connect(): void {
    if (closed || !current) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/ws/browser?target=${encodeURIComponent(current.id)}`);
    ws.onopen = () => {
      retry = 0;
      status.textContent = "";
    };
    ws.onmessage = (ev) => {
      let m: { t: string; data?: string; w?: number; h?: number; url?: string; message?: string };
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.t === "frame" && m.data) {
        frameW = m.w || frameW;
        frameH = m.h || frameH;
        img.src = `data:image/jpeg;base64,${m.data}`;
      } else if (m.t === "url" && m.url !== undefined) {
        if (document.activeElement !== urlInput) urlInput.value = m.url === "about:blank" ? "" : m.url;
      } else if (m.t === "error" && m.message) {
        toast(m.message, "error");
      }
    };
    const sock = ws;
    ws.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      if (closed) return;
      if (ev.code === 4401) return showLogin();
      if (ev.code === 4000 || ev.code === 4404) {
        status.textContent = "このタブは閉じられました。上でタブを選び直してください。";
        void refreshTabs();
        return;
      }
      status.textContent = "切れました。つなぎ直しています…";
      retry += 1;
      if (retry === 3) api("/api/me").catch(() => {});
      retryTimer = window.setTimeout(connect, Math.min(10_000, 500 * 2 ** Math.min(retry, 5)));
    };
  }

  async function refreshTabs(): Promise<void> {
    try {
      pages = (await api<{ pages: BrowserPage[] }>("/api/browser")).pages;
      fillTabs();
    } catch (e) {
      handleError(e);
    }
  }

  // Tap = click; drag = scroll. Coordinates are mapped from the picture to the page's CSS pixels.
  const toPage = (clientX: number, clientY: number) => {
    const r = img.getBoundingClientRect();
    return { x: ((clientX - r.left) / r.width) * frameW, y: ((clientY - r.top) / r.height) * frameH };
  };
  let down: { x: number; y: number; lastY: number; lastX: number; moved: boolean } | null = null;

  // Two fingers zoom and move the picture on the phone only (the page itself is not zoomed);
  // one finger still taps and scrolls the page. Ctrl + wheel zooms on a PC.
  const fingers = new Map<number, { x: number; y: number }>();
  let pinch: { dist: number; midX: number; midY: number } | null = null;
  let zoom = 1;
  let tx = 0;
  let ty = 0;
  const resetZoomBtn = h("button", { class: "zoom-reset hidden", onclick: () => setZoom(1, 0, 0) }, "等倍");
  function setZoom(z: number, x: number, y: number): void {
    const wrap = img.parentElement;
    const W = wrap?.clientWidth ?? img.clientWidth;
    const H = wrap?.clientHeight ?? img.clientHeight;
    zoom = Math.min(5, Math.max(1, z));
    const w = img.clientWidth * zoom;
    const hgt = img.clientHeight * zoom;
    tx = zoom === 1 ? 0 : Math.min(0, Math.max(W - w, x));
    ty = zoom === 1 || hgt <= H ? 0 : Math.min(0, Math.max(H - hgt, y));
    img.style.transform = zoom === 1 ? "" : `translate(${tx}px, ${ty}px) scale(${zoom})`;
    wrap?.classList.toggle("zoomed", zoom > 1);
    resetZoomBtn.classList.toggle("hidden", zoom === 1);
  }
  /** Zooms by `factor` keeping the point (cx, cy) on the screen where it is; dx/dy also moves it. */
  function zoomAt(factor: number, cx: number, cy: number, dx = 0, dy = 0): void {
    const r = (img.parentElement ?? img).getBoundingClientRect();
    const px = cx - r.left;
    const py = cy - r.top;
    const next = Math.min(5, Math.max(1, zoom * factor));
    const k = next / zoom;
    setZoom(next, px - (px - tx) * k + dx, py - (py - ty) * k + dy);
  }
  const pinchOf = () => {
    const [a, b] = [...fingers.values()];
    return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2 };
  };

  img.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    img.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 2) {
      down = null; // a second finger: this is a pinch, not a tap or a scroll
      pinch = pinchOf();
      return;
    }
    if (fingers.size > 2 || pinch) return;
    down = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
  });
  img.addEventListener("pointermove", (e) => {
    if (fingers.has(e.pointerId)) fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && fingers.size === 2) {
      const now = pinchOf();
      zoomAt(now.dist / pinch.dist, now.midX, now.midY, now.midX - pinch.midX, now.midY - pinch.midY);
      pinch = now;
      return;
    }
    if (!down) return;
    if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 10) down.moved = true;
    if (!down.moved) return;
    const r = img.getBoundingClientRect();
    const scale = frameW / r.width;
    const p = toPage(e.clientX, e.clientY);
    send({ t: "scroll", x: p.x, y: p.y, dx: (down.lastX - e.clientX) * scale, dy: (down.lastY - e.clientY) * scale });
    down.lastX = e.clientX;
    down.lastY = e.clientY;
  });
  const lift = (e: PointerEvent) => {
    fingers.delete(e.pointerId);
    if (fingers.size === 0) pinch = null; // the pinch ends only when every finger is up
  };
  img.addEventListener("pointerup", (e) => {
    if (down && !down.moved && !pinch) send({ t: "click", ...toPage(e.clientX, e.clientY) });
    down = null;
    lift(e);
  });
  img.addEventListener("pointercancel", (e) => {
    down = null;
    lift(e);
  });
  window.addEventListener("resize", () => setZoom(zoom, tx, ty));
  img.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (e.ctrlKey) return zoomAt(Math.exp(-e.deltaY / 200), e.clientX, e.clientY);
    send({ t: "scroll", ...toPage(e.clientX, e.clientY), dx: e.deltaX, dy: e.deltaY });
  });

  const go = () => {
    if (urlInput.value.trim()) send({ t: "nav", url: urlInput.value });
    urlInput.blur();
  };
  urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      go();
    }
  });
  const typeText = () => {
    if (!textInput.value) return;
    send({ t: "text", text: textInput.value });
    textInput.value = "";
  };
  textInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      typeText();
    }
  });
  const key = (k: string, label: string) =>
    h("button", { class: "key", onpointerdown: (e: Event) => (e.preventDefault(), send({ t: "key", key: k })) }, label);

  const newTab = async () => {
    try {
      const r = await api<{ page: BrowserPage }>("/api/browser/pages", { method: "POST", body: { url: "" } });
      location.hash = `#/browser/${r.page.id}`;
    } catch (e) {
      handleError(e);
    }
  };

  const view = h(
    "div",
    { class: "page browser" },
    h(
      "header",
      {},
      back,
      tabSel,
      h("button", { class: "icon small", title: "タブを読み直す", onclick: () => void refreshTabs() }, "⟳"),
      h("button", { class: "icon small", title: "新しいタブ", onclick: () => void newTab() }, "＋"),
    ),
    h(
      "div",
      { class: "urlbar" },
      h("button", { class: "icon small", title: "戻る", onclick: () => send({ t: "back" }) }, "‹"),
      h("button", { class: "icon small", title: "再読み込み", onclick: () => send({ t: "reload" }) }, "↻"),
      urlInput,
      h("button", { class: "sub", onclick: go }, "開く"),
    ),
    h("div", { class: "screen-wrap" }, img, status, resetZoomBtn),
    h(
      "div",
      { class: "keybar" },
      h("div", { class: "keys" }, key("Enter", "⏎"), key("Backspace", "⌫"), key("Tab", "Tab"), key("Escape", "Esc"), key("ArrowUp", "↑"), key("ArrowDown", "↓"), key("ArrowLeft", "←"), key("ArrowRight", "→")),
    ),
    h("div", { class: "composer" }, textInput, h("button", { class: "primary", onclick: typeText }, "入力")),
  );
  if (!current) status.textContent = "タブがありません。＋で開いてください。";
  let hiddenAt = 0;
  const onVisible = () => {
    if (document.visibilityState !== "visible") {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (closed || !current) return;
    if (!ws || ws.readyState >= WebSocket.CLOSING || away > AWAY_RECONNECT_MS) {
      clearTimeout(retryTimer);
      const old = ws;
      ws = null;
      old?.close();
      connect();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  mount(view, () => {
    closed = true;
    clearTimeout(retryTimer);
    document.removeEventListener("visibilitychange", onVisible);
    ws?.close();
  });
  connect();
}

// ---------- router ----------
function route(): void {
  const m = location.hash.match(/^#\/p\/(.+)$/);
  const b = location.hash.match(/^#\/browser(?:\/([A-Za-z0-9]+))?$/);
  const start = location.hash.match(/^#\/start\?(.*)$/s);
  if (start) {
    // Out of the address bar, so a reload does not open the form again.
    history.replaceState(null, "", "#/");
    showList();
    showStart(new URLSearchParams(start[1]));
  } else if (m) showTerminal(decodeURIComponent(m[1]));
  else if (b) void showBrowser(b[1] ?? "");
  else showList();
}

async function boot(): Promise<void> {
  try {
    me = await api("/api/me");
  } catch (e) {
    if (e instanceof AuthError) return showLogin();
    toast((e as Error).message, "error");
    if (e instanceof ConnectionError) setTimeout(() => void boot(), 5000);
    return;
  }
  window.onhashchange = route;
  setupServiceWorker();
  startPolling();
  route();
}

boot();
