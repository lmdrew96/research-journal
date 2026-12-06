import { neon } from '@neondatabase/serverless';
import crypto from 'crypto';
import { getSessionUserId } from './_auth.js';
import { json, readJson, type Handler } from './_http.js';

function getDb() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not configured');
  return neon(url);
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const handle = async (req: Request): Promise<Response> => {
  try {
    const userId = await getSessionUserId(req);
    if (!userId) {
      return json(401, { error: 'Unauthorized' });
    }

    const sql = getDb();

    // List keys
    if (req.method === 'GET') {
      const rows = await sql`
        SELECT id, name, created_at
        FROM api_keys
        WHERE user_id = ${userId}
        ORDER BY created_at DESC
      `;
      return json(200, { keys: rows });
    }

    // Create key
    if (req.method === 'POST') {
      const { name } = ((await readJson(req)) ?? {}) as { name?: unknown };
      if (!name || typeof name !== 'string') {
        return json(400, { error: 'name is required' });
      }

      const rawToken = 'rj_' + crypto.randomBytes(32).toString('hex');
      const keyHash = hashToken(rawToken);
      const id = crypto.randomUUID();

      await sql`
        INSERT INTO api_keys (id, user_id, key_hash, name)
        VALUES (${id}, ${userId}, ${keyHash}, ${name})
      `;

      return json(200, { token: rawToken, id });
    }

    // Revoke key
    if (req.method === 'DELETE') {
      const id = new URL(req.url).searchParams.get('id');
      if (!id) {
        return json(400, { error: 'id is required' });
      }

      await sql`DELETE FROM api_keys WHERE id = ${id} AND user_id = ${userId}`;
      return json(200, { ok: true });
    }

    return json(405, { error: 'Method not allowed' });
  } catch (err) {
    console.error('Keys API error:', err);
    return json(500, { error: String(err) });
  }
};

const handler: Handler = { fetch: handle };

export default handler;
