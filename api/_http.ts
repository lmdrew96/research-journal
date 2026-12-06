/**
 * Web-standard request/response helpers shared by every api/ handler.
 *
 * Handlers are `export default { fetch(request) }` objects: Vercel's Node
 * runtime calls that shape directly, and so does a Cloudflare Worker, so the
 * same file serves on both hosts while the move between them is in flight.
 */

export interface Handler {
  fetch(request: Request): Promise<Response> | Response;
}

/** A JSON response. Status first, so `res.status(n).json(x)` ports to `json(n, x)`. */
export const json = (status: number, body: unknown, headers?: Record<string, string>): Response =>
  Response.json(body, { status, headers });

/**
 * The request body parsed as JSON, or null when it is empty or not JSON.
 * Every handler already answers 400 to a missing body, so a malformed one
 * lands on the same path.
 */
export const readJson = async (request: Request): Promise<unknown> => {
  const text = await request.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * The path after `prefix`, e.g. the token in /mcp/<token>. Read from the URL
 * rather than a router's params so it holds under both the public path
 * (/mcp/<token>) and the function path it is rewritten to (/api/mcp/<token>).
 */
export const pathAfter = (request: Request, prefix: string): string => {
  const { pathname } = new URL(request.url);
  const at = pathname.indexOf(prefix);
  return at === -1 ? '' : decodeURIComponent(pathname.slice(at + prefix.length));
};
