import auth from '../api/auth.js';
import data from '../api/data.js';
import excerpts from '../api/excerpts.js';
import keys from '../api/keys.js';
import pdf from '../api/pdf.js';
import suggestions from '../api/suggestions.js';
import anthropic from '../api/anthropic/[...path].js';
import mcp from '../api/mcp/[token].js';
import { json, type Handler } from '../api/_http.js';

/**
 * The Cloudflare Worker entry. Static assets (the SPA) are served by Workers
 * Static Assets without reaching this file; wrangler.jsonc sends only /api/*
 * and /mcp/* here (run_worker_first).

 */

const routes: Record<string, Handler> = {
  '/api/auth': auth,
  '/api/data': data,
  '/api/excerpts': excerpts,
  '/api/keys': keys,
  '/api/pdf': pdf,
  '/api/suggestions': suggestions,
};

// The commit this bundle was built from, the same constant the client bundle
// carries. A Worker has no commit SHA at runtime, so the build bakes it in.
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
    // Sync data must never come from a cache.
    if (pathname.startsWith('/api/')) {
      response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    return response;
  },
};

export default worker;
