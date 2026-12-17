import fs from "node:fs";
import path from "node:path";
import * as webpush from "web-push";
import { assertPrivate, writeSecretFile } from "./auth.ts";

/** Push services of the major browsers. Subscriptions to any other host are refused, so a
 * logged-in client can't make the server send requests to arbitrary URLs. */
export const DEFAULT_PUSH_HOST_SUFFIXES = [
  "push.apple.com", // Safari / iOS
  "fcm.googleapis.com", // Chrome, Edge (some), Android
  "push.services.mozilla.com", // Firefox
  "notify.windows.com", // Edge on Windows
];

export interface PushSubscriptionJSON {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

interface StoredSub extends PushSubscriptionJSON {
  createdAt: number;
  /** Short label from the browser's user agent, shown in the settings sheet. */
  label: string;
}

interface VapidFile {
  publicKey: string;
  privateKey: string;
}

export interface PushPayload {
  title: string;
  body: string;
  /** Collapses notifications for the same session on the device. */
  tag: string;
  url: string;
}

export function isAllowedEndpoint(endpoint: string, suffixes: string[]): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return suffixes.some((s) => host === s || host.endsWith(`.${s}`));
}

export function validSubscription(v: unknown): v is PushSubscriptionJSON {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  const k = s.keys as Record<string, unknown> | undefined;
  return (
    typeof s.endpoint === "string" &&
    s.endpoint.length < 2048 &&
    !!k &&
    typeof k.p256dh === "string" &&
    typeof k.auth === "string" &&
    /^[A-Za-z0-9_-]{20,200}$/.test(k.p256dh) &&
    /^[A-Za-z0-9_-]{8,100}$/.test(k.auth)
  );
}

function labelFromUA(ua: string): string {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Linux/.test(ua)) return "Linux";
  return "ブラウザ";
}

export class PushService {
  readonly publicKey: string;
  private readonly privateKey: string;
  private subs: StoredSub[] = [];
  private readonly subsFile: string;

  constructor(
    dataDir: string,
    private readonly subject: string,
    private readonly hostSuffixes: string[] = DEFAULT_PUSH_HOST_SUFFIXES,
    /** Extra options for web-push (tests pass an agent that trusts a local certificate). */
    private readonly sendExtra: Record<string, unknown> = {},
    private readonly log: (m: string) => void = () => {},
  ) {
    const vapidFile = path.join(dataDir, "vapid.json");
    let keys: VapidFile;
    if (fs.existsSync(vapidFile)) {
      assertPrivate(vapidFile);
      keys = JSON.parse(fs.readFileSync(vapidFile, "utf8")) as VapidFile;
    } else {
      keys = webpush.generateVAPIDKeys();
      writeSecretFile(vapidFile, JSON.stringify(keys, null, 2) + "\n");
    }
    this.publicKey = keys.publicKey;
    this.privateKey = keys.privateKey;
    this.subsFile = path.join(dataDir, "push-subscriptions.json");
    if (fs.existsSync(this.subsFile)) {
      assertPrivate(this.subsFile);
      try {
        this.subs = JSON.parse(fs.readFileSync(this.subsFile, "utf8")) as StoredSub[];
      } catch {
        this.subs = [];
      }
    }
  }

  private save(): void {
    writeSecretFile(this.subsFile, JSON.stringify(this.subs, null, 2) + "\n");
  }

  count(): number {
    return this.subs.length;
  }

  has(endpoint: string): boolean {
    return this.subs.some((s) => s.endpoint === endpoint);
  }

  /** Returns an error message, or null when stored. */
  add(sub: unknown, userAgent: string): string | null {
    if (!validSubscription(sub)) return "購読情報の形が正しくありません";
    if (!isAllowedEndpoint(sub.endpoint, this.hostSuffixes)) return "このプッシュ配信先には送れません";
    this.subs = this.subs.filter((s) => s.endpoint !== sub.endpoint);
    this.subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, createdAt: Date.now(), label: labelFromUA(userAgent) });
    if (this.subs.length > 20) this.subs = this.subs.slice(-20);
    this.save();
    return null;
  }

  remove(endpoint: string): void {
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => s.endpoint !== endpoint);
    if (this.subs.length !== before) this.save();
  }

  /** Sends to every subscription (or only `only`). Gone subscriptions are dropped. */
  async send(payload: PushPayload, only?: string): Promise<{ sent: number; failed: number }> {
    const targets = only ? this.subs.filter((s) => s.endpoint === only) : [...this.subs];
    let sent = 0;
    let failed = 0;
    await Promise.all(
      targets.map(async (s) => {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), {
            vapidDetails: { subject: this.subject, publicKey: this.publicKey, privateKey: this.privateKey },
            TTL: 3600,
            urgency: "high",
            timeout: 10_000,
            ...this.sendExtra,
          });
          sent += 1;
        } catch (e) {
          failed += 1;
          const status = (e as { statusCode?: number }).statusCode;
          const body = String((e as { body?: string }).body ?? "").slice(0, 200);
          if (status === 404 || status === 410) {
            this.remove(s.endpoint);
            this.log(`push: ${s.label} の購読が無効になったので削除しました`);
          } else {
            this.log(`push: ${s.label} への送信に失敗 (${status ?? (e as Error).message}) ${body}`);
          }
        }
      }),
    );
    return { sent, failed };
  }
}
