import type { AppUserData } from '../types';
import type { Op } from '../types/ops';

/**
 * Serverless API client.
 *
 * These calls used to be gated on `window.location.hostname !== 'localhost'`,
 * which was wrong in both directions. It silently skipped every sync under
 * `vercel dev` — where the API genuinely works — and on plain `vite` it hid the
 * real problem (Vite serves api/data.ts as a static asset, so the response is
 * TypeScript source with a 200 status). Either way the app fell back to seeded
 * defaults with no signal, which reads exactly like data loss.
 *
 * So the backend is now detected rather than assumed: we always attempt the
 * request and report what actually came back.
 */

/**
 * The revision a push is based on.
 *
 * A number is the `rev` the client last saw from the server; the write applies
 * only if that is still the stored revision. `'*'` overwrites unconditionally
 * and is reserved for deliberate whole-document replacement (import).
 */
export type BaseRev = number | '*';

export type RemoteFetch =
  /** The server returned this user's data, at revision `rev`. */
  | { status: 'ok'; data: AppUserData; rev: number }
  /** The server is reachable and healthy; there is simply no row for this user. */
  | { status: 'empty' }
  /** No usable backend. Never treat this as "the account is empty". */
  | { status: 'unavailable'; reason: string }
  /** The session is gone (expired, or signed out elsewhere). Unsent edits stay queued. */
  | { status: 'signed-out' };

export type RemotePush =
  /** Applied. `rev` is the new revision to base the next push on. */
  | { status: 'ok'; rev: number }
  /**
   * Refused: someone else wrote since `rev` was read. Nothing was overwritten.
   * `current` is the blob that won, for the caller to rebase onto.
   */
  | { status: 'conflict'; current: AppUserData; rev: number }
  | { status: 'unavailable'; reason: string }
  | { status: 'signed-out' };

/**
 * The server puts the concurrency token in the response body (and an ETag).
 * Reading it off the body keeps it working through the service worker, which
 * does not preserve every header on a cached response.
 */
const revFrom = (body: unknown): number => {
  const r = (body as { rev?: unknown } | null)?.rev;
  return typeof r === 'number' && Number.isFinite(r) ? r : 0;
};

/**
 * A 200 whose body is not JSON means we are talking to something that is not
 * our API — almost always a dev server handing back the handler's own source.
 * That is a misconfigured environment, not an empty account, and the two must
 * not collapse into the same result.
 */
const looksLikeJson = (res: Response): boolean =>
  (res.headers.get('content-type') ?? '').toLowerCase().includes('application/json');

export async function fetchRemoteData(): Promise<RemoteFetch> {
  let res: Response;
  try {
    res = await fetch('/api/data', {
    });
  } catch (err) {
    return { status: 'unavailable', reason: `Network error: ${(err as Error).message}` };
  }

  if (res.status === 401) return { status: 'signed-out' };
  if (res.status === 404) return { status: 'empty' };
  if (!res.ok) return { status: 'unavailable', reason: `Server returned ${res.status}` };

  if (!looksLikeJson(res)) {
    return {
      status: 'unavailable',
      reason:
        `/api/data returned ${res.headers.get('content-type') ?? 'no content-type'} ` +
        `instead of JSON — the serverless functions are not running`,
    };
  }

  try {
    const body = (await res.json()) as AppUserData;
    return { status: 'ok', data: body, rev: revFrom(body) };
  } catch (err) {
    return { status: 'unavailable', reason: `Malformed JSON: ${(err as Error).message}` };
  }
}

export async function pushRemoteData(
  data: AppUserData,
  baseRev: BaseRev,
): Promise<RemotePush> {
  let res: Response;
  try {
    res = await fetch('/api/data', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        // The base revision this push is built on. Without it the server has no
        // way to tell a current write from one that would silently erase
        // whatever the MCP or ThreadBrain wrote in the meantime.
        'If-Match': String(baseRev),
      },
      body: JSON.stringify(data),
    });
  } catch (err) {
    return { status: 'unavailable', reason: `Network error: ${(err as Error).message}` };
  }

  if (res.status === 401) return { status: 'signed-out' };

  if (res.status === 409) {
    try {
      const body = (await res.json()) as { current: AppUserData; rev?: number };
      return { status: 'conflict', current: body.current, rev: revFrom(body.current) };
    } catch (err) {
      // A 409 we cannot parse is still a refusal — surfacing it as unavailable
      // keeps the local edits queued instead of pretending the push landed.
      return { status: 'unavailable', reason: `Unreadable conflict response: ${(err as Error).message}` };
    }
  }

  if (!res.ok) return { status: 'unavailable', reason: `Server returned ${res.status}` };

  try {
    return { status: 'ok', rev: revFrom(await res.json()) };
  } catch {
    // The write applied but we cannot read the new revision. Reporting 0 makes
    // the next push conflict and rebase onto the server copy — one wasted round
    // trip, which beats guessing a revision and forcing over someone's write.
    return { status: 'ok', rev: 0 };
  }
}

export type OpsPush =
  | { status: 'ok'; rev: number }
  /** Someone else wrote first. `current` is the blob that won. */
  | { status: 'conflict'; current: AppUserData; rev: number }
  /**
   * The server cannot apply a delta to this account — the relational copy
   * can't represent it, or the delta referenced something already gone.
   * The caller falls back to a whole-document push.
   */
  | { status: 'full-sync-required'; reason: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'signed-out' };

/**
 * Send only what changed.
 *
 * The whole-document PUT is still there and still correct — it is the fallback
 * whenever a delta cannot be applied — but it uploads the entire library on
 * every debounce, which is ~1KB per article. This sends the entities that
 * actually moved.
 */
export async function pushOpsRemote(
  ops: Op[],
  baseRev: number,
): Promise<OpsPush> {
  let res: Response;
  try {
    res = await fetch('/api/data', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ baseRev, ops }),
    });
  } catch (err) {
    return { status: 'unavailable', reason: `Network error: ${(err as Error).message}` };
  }

  // Before the JSON check: a 401 is the session, not a missing route.
  if (res.status === 401) return { status: 'signed-out' };

  // A dev server handing back TypeScript source, or a stale bundle hitting a
  // deployment with no PATCH route. Either way, fall back rather than fail.
  if (res.status === 405 || res.status === 404 || !looksLikeJson(res)) {
    return { status: 'full-sync-required', reason: `PATCH unavailable (${res.status})` };
  }

  if (res.status === 409) {
    try {
      const body = (await res.json()) as {
        current?: AppUserData; rev?: number; fullSyncRequired?: boolean; error?: string;
      };
      if (body.fullSyncRequired || !body.current) {
        return { status: 'full-sync-required', reason: body.error ?? 'server asked for a full sync' };
      }
      return { status: 'conflict', current: body.current, rev: revFrom(body.current) };
    } catch (err) {
      return { status: 'unavailable', reason: `Unreadable conflict response: ${(err as Error).message}` };
    }
  }

  if (!res.ok) return { status: 'unavailable', reason: `Server returned ${res.status}` };

  try {
    return { status: 'ok', rev: revFrom(await res.json()) };
  } catch {
    return { status: 'ok', rev: 0 };
  }
}
