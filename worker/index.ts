import auth from '../api/auth.js';
import data from '../api/data.js';
import excerpts from '../api/excerpts.js';
import keys from '../api/keys.js';
import pdf from '../api/pdf.js';
import anthropic from '../api/anthropic/[...path].js';
import mcp from '../api/mcp/[token].js';
import { json, type Handler } from '../api/_http.js';

/**
 * The Cloudflare Worker entry. Static assets (the SPA) are served by Workers
 * Static Assets without reaching this file; wrangler.jsonc sends only /api/*
 * and /mcp/* here (run_worker_first).
 *
 * Each route is the same `{ fetch }` handler Vercel runs from api/, so both
 * hosts serve identical code until the move is finished.
 */

const routes: Record<string, Handler> = {
  '/api/auth': auth,
  '/api/data': data,
  '/api/excerpts': excerpts,
  '/api/keys': keys,
  '/api/pdf': pdf,
};

// The commit this bundle was built from, the same constant the client bundle
// carries. A Worker has no commit SHA at runtime (Vercel's api/version.ts
// reads VERCEL_GIT_COMMIT_SHA), so the build bakes it in for both.
const version: Handler = {
  fetch: () => json(200, { version: __APP_VERSION__ }),
};

const route = (pathname: string): Handler | null => {
  if (pathname === '/api/version') return version;
  if (pathname.startsWith('/api/anthropic/')) return anthropic;
  if (pathname.startsWith('/mcp/') || pathname.startsWith('/api/mcp/')) return mcp;
  return routes[pathname] ?? null;
};

const worker: Handler = {
  fetch: async (request) => {
    const { pathname } = new URL(request.url);
    const handler = route(pathname);
    const response = handler ? await handler.fetch(request) : json(404, { error: 'Not found' });
    // vercel.json gave every /api/* response this header. Sync data must
    // never come from a cache, so the Worker keeps the rule.
    if (pathname.startsWith('/api/')) {
      response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    return response;
  },
};

export default worker;
