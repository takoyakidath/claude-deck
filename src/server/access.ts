/**
 * Checks the Cloudflare Access token that Access adds to every request it lets through to the origin
 * (header Cf-Access-Jwt-Assertion). With a Cloudflare Tunnel the server is reachable from the internet
 * through Cloudflare, so this makes claude-deck itself refuse anything that did not pass the Access
 * login, even if the Access application or its policy is changed or removed by mistake.
 * See https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 */
import crypto from "node:crypto";

export interface AccessOptions {
  team: string; // "myteam" → https://myteam.cloudflareaccess.com
  aud: string; // the application's Audience (AUD) tag
  emails: string[]; // optional extra allowlist, lower case; empty = any
  /** Tests only: where to fetch the signing keys from. */
  certsUrl?: string;
}

export interface AccessResult {
  ok: boolean;
  email?: string;
  reason?: string;
}

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

const SKEW_SECONDS = 60;
const KEYS_TTL_MS = 60 * 60 * 1000; // keys rotate every 6 weeks; old ones stay valid 7 days
const REFETCH_MIN_MS = 30 * 1000; // an unknown kid refetches at most this often

function b64urlJson(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

export class AccessVerifier {
  readonly issuer: string;
  private readonly certsUrl: string;
  private keys = new Map<string, crypto.KeyObject>();
  private fetchedAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly opts: AccessOptions,
    private readonly log: (msg: string) => void = () => {},
  ) {
    this.issuer = `https://${opts.team}.cloudflareaccess.com`;
    this.certsUrl = opts.certsUrl ?? `${this.issuer}/cdn-cgi/access/certs`;
  }

  private async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const res = await fetch(this.certsUrl, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { keys?: Jwk[] };
        const next = new Map<string, crypto.KeyObject>();
        for (const k of body.keys ?? []) {
          if (k.kty !== "RSA" || typeof k.kid !== "string") continue;
          next.set(k.kid, crypto.createPublicKey({ key: { kty: "RSA", n: k.n, e: k.e }, format: "jwk" }));
        }
        if (next.size === 0) throw new Error("no keys");
        this.keys = next;
      } catch (e) {
        this.log(`Cloudflare Access の鍵を取れませんでした: ${(e as Error).message}`);
      } finally {
        this.fetchedAt = Date.now();
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private async key(kid: string): Promise<crypto.KeyObject | undefined> {
    const stale = Date.now() - this.fetchedAt > KEYS_TTL_MS;
    if (stale || (!this.keys.has(kid) && Date.now() - this.fetchedAt > REFETCH_MIN_MS)) await this.refresh();
    return this.keys.get(kid);
  }

  async verify(token: string | undefined, now = Date.now()): Promise<AccessResult> {
    if (!token) return { ok: false, reason: "no Access token" };
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed token" };
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = b64urlJson(parts[0]);
      payload = b64urlJson(parts[1]);
    } catch {
      return { ok: false, reason: "malformed token" };
    }
    if (header.alg !== "RS256" || typeof header.kid !== "string") return { ok: false, reason: "unexpected algorithm" };
    const key = await this.key(header.kid);
    if (!key) return { ok: false, reason: "unknown signing key" };
    const signed = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      key,
      Buffer.from(parts[2], "base64url"),
    );
    if (!signed) return { ok: false, reason: "bad signature" };

    const t = Math.floor(now / 1000);
    if (payload.iss !== this.issuer) return { ok: false, reason: "wrong issuer" };
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(this.opts.aud)) return { ok: false, reason: "wrong audience" };
    if (typeof payload.exp !== "number" || payload.exp + SKEW_SECONDS < t) return { ok: false, reason: "expired" };
    if (typeof payload.nbf === "number" && payload.nbf - SKEW_SECONDS > t) return { ok: false, reason: "not yet valid" };

    const email = typeof payload.email === "string" ? payload.email.toLowerCase() : undefined;
    if (this.opts.emails.length > 0 && (!email || !this.opts.emails.includes(email))) {
      return { ok: false, email, reason: "email not in cloudflareAccessEmails" };
    }
    return { ok: true, email };
  }
}
