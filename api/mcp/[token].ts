import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { neon } from '@neondatabase/serverless';
import crypto from 'crypto';
import { createMcpServer } from '../_mcp/server.js';
import { json, pathAfter, type Handler } from '../_http.js';

/**
 * ThreadNotes MCP endpoint — Streamable HTTP, one server instance per request.
 *
 * URL shape: /mcp/<token>, where <token> is a personal API key minted in
 * Settings (the same `api_keys` table that backs the ThreadBrain integration).
 * Token-in-path rather than a bearer header because Claude's remote-MCP
 * connector cannot attach custom headers to an upstream server.
 */

function getDb() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not configured');
  return neon(url);
}

/** Resolve the path token to a Clerk user ID via its sha256 hash. */
async function getUserIdFromToken(token: string): Promise<string | null> {
  const keyHash = crypto.createHash('sha256').update(token).digest('hex');
  const sql = getDb();
  const rows = await sql`SELECT user_id FROM api_keys WHERE key_hash = ${keyHash}`;
  return rows.length > 0 ? (rows[0].user_id as string) : null;
}

/**
 * JSON-RPC-shaped error, so a client that failed auth sees a protocol-level
 * message rather than an opaque HTTP status.
 */
const rpcError = (status: number, code: number, message: string): Response =>
  json(status, { jsonrpc: '2.0', error: { code, message }, id: null });

const handle = async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
      },
    });
  }

  const token = pathAfter(req, '/mcp/').split('/')[0];
  if (!token) {
    return rpcError(400, -32600, 'Missing token in path. Use /mcp/<your-api-key>.');
  }

  let userId: string | null;
  try {
    userId = await getUserIdFromToken(token);
  } catch (err) {
    console.error('[api/mcp] Token lookup failed:', err);
    return rpcError(500, -32603, 'Token lookup failed.');
  }

  if (!userId) {
    return rpcError(
      401,
      -32001,
      'Invalid or revoked API key. Generate a new one in ThreadNotes → Settings → API Keys.',
    );
  }

  const server = createMcpServer({ userId });

  // Stateless: no session ID, no cross-request state to keep warm between
  // invocations. enableJsonResponse returns a plain JSON body instead of an
  // SSE stream, and makes handleRequest resolve only once that body is
  // complete, so closing both in `finally` cannot cut a response short.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(req);
  } catch (err) {
    console.error('[api/mcp] Request failed:', err);
    return rpcError(500, -32603, 'Internal server error.');
  } finally {
    void transport.close();
    void server.close();
  }
};

const handler: Handler = { fetch: handle };

export default handler;
