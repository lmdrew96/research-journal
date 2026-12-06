/**
 * Account auth, ported from chaoslimba-v2 (itself from Tangle / Kindling /
 * personal-context-mcp). No third-party provider: email plus password,
 * PBKDF2 via Web Crypto, and opaque session ids in Redis behind an HttpOnly
 * cookie.
 *
 * Accounts are rows in Postgres `users`; Redis holds only sessions and
 * rate-limit counters, in ThreadNotes' own Upstash database (keys under
 * `threadnotes:`).
 *
 * A user's id is the Clerk user id the account had before this replaced
 * Clerk. Every table keys data by that id, and so do API keys, so nothing had
 * to move. There is no sign-up: accounts are created with
 * scripts/create-account.mts.
 *
 * Workers note: deployed Workers reject PBKDF2 above 100,000 iterations
 * ("iteration counts above 100000 are not supported"). Local workerd under
 * `npm run dev` does NOT enforce the cap, so a local test at a higher count
 * passes and production then fails on every sign-in. 100k is the ceiling.
 */

import { neon } from '@neondatabase/serverless';
import { redis } from './_redis.js';

// ── Key space ─────────────────────────────────────────────────────────────────
const sessionKey = (sid: string) => `threadnotes:session:${sid}`;
const rateKey = (scope: string, id: string) => `threadnotes:rl:${scope}:${id}`;

export const SESSION_COOKIE = 'threadnotes_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

/**
 * The most a deployed Worker allows (see above). Stored on each row, so a
 * password hashed at another count still verifies by its own count, but
 * nothing above 100k can be verified on Workers.
 */
export const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_HASH = 'SHA-256';
const SALT_BYTES = 16;
const KEY_BYTES = 32;

export const MIN_PASSWORD_LENGTH = 10;

export interface User {
  id: string;
  email: string;
  passwordHash: string;
  passwordSalt: string;
  passwordIterations: number;
  passwordHashAlgo: string;
}

/** The shape safe to hand to the browser: never the hash or salt. */
export interface PublicAccount {
  id: string;
  email: string;
}

export const publicAccount = (u: User): PublicAccount => ({ id: u.id, email: u.email });

const getDb = () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not configured');
  return neon(url);
};

// ── Password hashing ──────────────────────────────────────────────────────────

const toB64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const fromB64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));

const derive = async (password: string, salt: Uint8Array, iterations: number, hash: string): Promise<Uint8Array> => {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as Uint8Array<ArrayBuffer>, iterations, hash },
    keyMaterial,
    KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
};

export type PasswordFields = Pick<User, 'passwordHash' | 'passwordSalt' | 'passwordIterations' | 'passwordHashAlgo'>;

export const hashPassword = async (password: string): Promise<PasswordFields> => {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  return {
    passwordHash: toB64(await derive(password, salt, PBKDF2_ITERATIONS, PBKDF2_HASH)),
    passwordSalt: toB64(salt),
    passwordIterations: PBKDF2_ITERATIONS,
    passwordHashAlgo: PBKDF2_HASH,
  };
};

/** Length-independent compare, so a wrong password can't be timed out character by character. */
const timingSafeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};

export const verifyPassword = async (user: User, password: string): Promise<boolean> => {
  // Read the cost off the row rather than the constants, so raising the cost
  // later doesn't lock out accounts hashed before.
  const bits = await derive(password, fromB64(user.passwordSalt), user.passwordIterations, user.passwordHashAlgo);
  return timingSafeEqual(bits, fromB64(user.passwordHash));
};

// ── Accounts ──────────────────────────────────────────────────────────────────

export const normalizeEmail = (raw: string): string => raw.trim().toLowerCase();

export const isValidEmail = (email: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

const toUser = (row: Record<string, unknown>): User => ({
  id: row.id as string,
  email: row.email as string,
  passwordHash: row.password_hash as string,
  passwordSalt: row.password_salt as string,
  passwordIterations: row.password_iterations as number,
  passwordHashAlgo: row.password_hash_algo as string,
});

export const getUserByEmail = async (email: string): Promise<User | null> => {
  const rows = await getDb()`SELECT * FROM users WHERE email = ${email}`;
  return rows[0] ? toUser(rows[0]) : null;
};

export const getUserById = async (id: string): Promise<User | null> => {
  const rows = await getDb()`SELECT * FROM users WHERE id = ${id}`;
  return rows[0] ? toUser(rows[0]) : null;
};

// ── Sessions ──────────────────────────────────────────────────────────────────

const randomB64Url = (bytes: number): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url');

/** The session maps to the user id, not the email, so an email change can't orphan it. */
export const createSession = async (userId: string): Promise<string> => {
  const sid = randomB64Url(32);
  await redis.setEx(sessionKey(sid), userId, SESSION_TTL_SECONDS);
  return sid;
};

const readSession = async (sid: string | undefined): Promise<string | null> => {
  if (!sid) return null;
  return redis.get(sessionKey(sid));
};

export const destroySession = async (sid: string | undefined): Promise<void> => {
  if (sid) await redis.del(sessionKey(sid));
};

export const sessionCookie = (sid: string): string =>
  `${SESSION_COOKIE}=${sid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;

export const clearedCookie = (): string => `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

export const readCookie = (req: Request, name: string): string | undefined => {
  const header = req.headers.get('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
};

/**
 * The signed-in user's id from the session cookie, or null. Every app route
 * calls this. SameSite=Lax keeps the cookie off cross-site fetches, which is
 * what stops another site from writing to the account through it.
 *
 * A Redis failure is logged and treated as signed out: the caller answers 401
 * and the app asks the user to sign in, rather than a request crashing.
 */
export const getSessionUserId = async (req: Request): Promise<string | null> => {
  try {
    return await readSession(readCookie(req, SESSION_COOKIE));
  } catch (err) {
    console.error('[auth] session lookup failed; treating as signed out', err);
    return null;
  }
};

// ── Rate limiting ─────────────────────────────────────────────────────────────

/** Hashed so a raw IP or email never becomes a Redis key name. */
const rateId = async (id: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  return Buffer.from(new Uint8Array(digest)).toString('hex').slice(0, 32);
};

/** Cloudflare sets cf-connecting-ip; the others cover local dev and proxies. */
export const clientIp = (req: Request): string =>
  req.headers.get('cf-connecting-ip') ||
  req.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
  req.headers.get('x-real-ip') ||
  'unknown';

/**
 * Fails OPEN. A Redis blip should not lock the only user out of signing in;
 * that costs more than an unthrottled window.
 */
export const isRateLimited = async (scope: string, id: string, max: number, windowSeconds: number): Promise<boolean> => {
  try {
    const k = rateKey(scope, await rateId(id));
    const n = await redis.incr(k);
    if (n === 1) {
      await redis.expire(k, windowSeconds);
    } else if ((await redis.ttl(k)) < 0) {
      // INCR created the key but the EXPIRE never landed. Without this repair
      // the counter never resets and the caller is locked out permanently.
      await redis.expire(k, windowSeconds);
    }
    return n > max;
  } catch (err) {
    console.error('[auth] rate limit check failed; allowing request', err);
    return false;
  }
};

export const clearRateLimit = async (scope: string, id: string): Promise<void> => {
  try {
    await redis.del(rateKey(scope, await rateId(id)));
  } catch (err) {
    console.error('[auth] rate limit clear failed', err);
  }
};
