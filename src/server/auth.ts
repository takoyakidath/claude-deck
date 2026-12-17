import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Secrets live in <dataDir>/auth.json (mode 0600) and <dataDir>/hook-token (mode 0600).
 * Nothing secret is ever read from the repository or written to logs.
 *
 * auth.json: { passwordHash, cookieSecret }
 * hook-token: a random token the Claude Code hook script sends with each event.
 * CLAUDE_DECK_PASSWORD_HASH (env) overrides passwordHash in the file.
 */
export interface Secrets {
  passwordHash: string | null;
  cookieSecret: Buffer;
  hookToken: string;
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEYLEN = 32;

export const MIN_PASSWORD_LENGTH = 12;

export function hashPassword(password: string): string {
  if ([...password].length < MIN_PASSWORD_LENGTH) {
    throw new Error(`パスワードは ${MIN_PASSWORD_LENGTH} 文字以上にしてください`);
  }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ["scrypt", SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString("base64"), hash.toString("base64")].join("$");
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, "base64");
  let actual: Buffer;
  try {
    actual = crypto.scryptSync(password, Buffer.from(saltB64, "base64"), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024,
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function writeSecretFile(file: string, content: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/** Throws if the file can be read or written by group/others. */
export function assertPrivate(file: string): void {
  const st = fs.statSync(file);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)}). Run: chmod 600 ${file}`,
    );
  }
}

interface AuthFile {
  passwordHash?: string;
  cookieSecret?: string;
}

export function authPaths(dataDir: string): { auth: string; hookToken: string } {
  return { auth: path.join(dataDir, "auth.json"), hookToken: path.join(dataDir, "hook-token") };
}

function readAuthFile(file: string): AuthFile {
  if (!fs.existsSync(file)) return {};
  assertPrivate(file);
  return JSON.parse(fs.readFileSync(file, "utf8")) as AuthFile;
}

/** Sets the password and rotates the cookie secret, which logs out every browser. */
export function setPassword(dataDir: string, password: string): void {
  const { auth } = authPaths(dataDir);
  const current = readAuthFile(auth);
  const next: AuthFile = {
    ...current,
    passwordHash: hashPassword(password),
    cookieSecret: crypto.randomBytes(32).toString("base64"),
  };
  writeSecretFile(auth, JSON.stringify(next, null, 2) + "\n");
}

/**
 * Replaces the cookie secret only, keeping the password. Every issued cookie stops working.
 * Returns the new secret so a running server can swap it in without a restart.
 */
export function rotateCookieSecret(dataDir: string): Buffer {
  const { auth } = authPaths(dataDir);
  const current = readAuthFile(auth);
  const secret = crypto.randomBytes(32);
  writeSecretFile(auth, JSON.stringify({ ...current, cookieSecret: secret.toString("base64") }, null, 2) + "\n");
  return secret;
}

/** Loads secrets, creating the cookie secret and hook token on first run. */
export function loadSecrets(dataDir: string, env: NodeJS.ProcessEnv = process.env): Secrets {
  const paths = authPaths(dataDir);
  const file = readAuthFile(paths.auth);
  if (!file.cookieSecret) {
    file.cookieSecret = crypto.randomBytes(32).toString("base64");
    writeSecretFile(paths.auth, JSON.stringify(file, null, 2) + "\n");
  }
  if (!fs.existsSync(paths.hookToken)) {
    writeSecretFile(paths.hookToken, crypto.randomBytes(24).toString("base64url") + "\n");
  }
  assertPrivate(paths.hookToken);
  const envHash = env.CLAUDE_DECK_PASSWORD_HASH;
  return {
    passwordHash: envHash && envHash.length > 0 ? envHash : (file.passwordHash ?? null),
    cookieSecret: Buffer.from(file.cookieSecret, "base64"),
    hookToken: fs.readFileSync(paths.hookToken, "utf8").trim(),
  };
}

export const COOKIE_NAME = "claude_deck";

/** Stateless signed cookie: v1.<expiresUnix>.<nonce>.<hmac>. A new cookie secret invalidates all. */
export function issueCookieValue(secret: Buffer, ttlSeconds: number, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  const nonce = crypto.randomBytes(9).toString("base64url");
  const body = `v1.${exp}.${nonce}`;
  const mac = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyCookieValue(secret: Buffer, value: string | undefined, now = Date.now()): boolean {
  if (!value) return false;
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return false;
  const body = parts.slice(0, 3).join(".");
  const expected = crypto.createHmac("sha256", secret).update(body).digest();
  const actual = Buffer.from(parts[3], "base64url");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  return Number(parts[1]) * 1000 > now;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function safeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Failed-login throttle. Behind tailscale serve every request comes from 127.0.0.1, so it is global.
 * After 5 failures each further failure doubles the lockout: 1s, 2s, 4s ... capped at 15 minutes.
 */
export const LOGIN_LOCK_MAX_MS = 15 * 60_000;

export class LoginThrottle {
  private failures = 0;
  private lockedUntil = 0;
  check(now = Date.now()): number {
    return Math.max(0, this.lockedUntil - now);
  }
  fail(now = Date.now()): void {
    this.failures += 1;
    if (this.failures >= 5) {
      const delay = Math.min(LOGIN_LOCK_MAX_MS, 1000 * 2 ** Math.min(this.failures - 5, 30));
      this.lockedUntil = now + delay;
    }
  }
  succeed(): void {
    this.failures = 0;
    this.lockedUntil = 0;
  }
}
