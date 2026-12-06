import {
  clearRateLimit,
  clearedCookie,
  clientIp,
  createSession,
  destroySession,
  getSessionUserId,
  getUserByEmail,
  getUserById,
  isRateLimited,
  isValidEmail,
  normalizeEmail,
  PBKDF2_ITERATIONS,
  publicAccount,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  verifyPassword,
  type User,
} from './_auth.js';
import { json, readJson, type Handler } from './_http.js';

/**
 * Sign in, sign out, and "who am I". POST { action: 'me' | 'login' | 'logout' }.
 * There is no sign-up action: accounts are created with
 * scripts/create-account.mts, so a stranger can't make one and spend the
 * server's Anthropic key.
 */

/** Never reveal whether an email exists: same message for both failure modes. */
const BAD_CREDENTIALS = 'Email or password is incorrect.';

/** A stand-in account that no password matches, hashed at the real cost. */
const TIMING_DECOY: User = {
  id: '',
  email: '',
  passwordHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  passwordSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
  passwordIterations: PBKDF2_ITERATIONS,
  passwordHashAlgo: 'SHA-256',
};

const handle = async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

  const body = (await readJson(req)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return json(400, { error: 'Malformed request body.' });
  const action = String(body.action ?? '');

  if (action === 'me') {
    const userId = await getSessionUserId(req);
    const user = userId ? await getUserById(userId) : null;
    return json(200, { account: user ? publicAccount(user) : null });
  }

  if (action === 'logout') {
    await destroySession(readCookie(req, SESSION_COOKIE));
    return json(200, { ok: true }, { 'Set-Cookie': clearedCookie() });
  }

  if (action !== 'login') return json(400, { error: `Unknown action: ${action}` });

  const email = normalizeEmail(String(body.email ?? ''));
  const password = String(body.password ?? '');
  if (!isValidEmail(email)) return json(400, { error: "That doesn't look like an email address." });

  if (await isRateLimited('login:ip', clientIp(req), 20, 900)) {
    return json(429, { error: 'Too many attempts. Wait 15 minutes and try again.' });
  }
  if (await isRateLimited('login:email', email, 8, 900)) {
    return json(429, { error: 'Too many attempts for this account. Wait 15 minutes and try again.' });
  }

  const user = await getUserByEmail(email);
  if (!user) {
    // Spend the same hashing time as a real check, so response time doesn't
    // reveal which emails have accounts.
    await verifyPassword(TIMING_DECOY, password);
    return json(401, { error: BAD_CREDENTIALS });
  }
  if (!(await verifyPassword(user, password))) return json(401, { error: BAD_CREDENTIALS });

  await clearRateLimit('login:email', email);
  const sid = await createSession(user.id);
  return json(200, { account: publicAccount(user) }, { 'Set-Cookie': sessionCookie(sid) });
};

const handler: Handler = {
  fetch: async (req) => {
    try {
      return await handle(req);
    } catch (err) {
      console.error('[api/auth] request failed', err);
      return json(500, { error: 'Something went wrong on our end. Try again in a moment.' });
    }
  },
};

export default handler;
