import { json, type Handler } from './_http.js';

/**
 * The version of the deployment answering this request.
 *
 * Every deploy runs its functions with its own VERCEL_GIT_COMMIT_SHA, the same
 * value vite.config.ts baked into that deploy's bundle. A tab opened before a
 * deploy still holds the old value, and the difference is what useAppVersion
 * watches for.
 *
 * Never cached — a cached answer is the old answer — and deliberately
 * unauthenticated: it reveals a short commit SHA and nothing else, and a stale
 * tab whose session has expired still needs to be told to refresh.
 */
const handler: Handler = {
  fetch: () =>
    json(
      200,
      { version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? 'dev' },
      { 'Cache-Control': 'no-store, max-age=0' },
    ),
};

export default handler;
