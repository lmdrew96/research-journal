import { getSessionUserId } from '../_auth.js';
import { json, pathAfter, readJson, type Handler } from '../_http.js';

const handle = async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  // This spends the server's Anthropic key, so only signed-in users may use it.
  const userId = await getSessionUserId(req);
  if (!userId) {
    return json(401, { error: 'Sign in to use AI features.' });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return json(500, { error: 'ANTHROPIC_API_KEY not configured' });
  }

  // Extract the path after /api/anthropic/
  // e.g. /api/anthropic/messages → messages
  const targetPath = pathAfter(req, '/api/anthropic/') || 'messages';
  if (targetPath !== 'messages') {
    return json(404, { error: 'Not found' });
  }
  const url = `https://api.anthropic.com/v1/${targetPath}`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(await readJson(req)),
    });

    return new Response(await response.text(), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  } catch (err) {
    return json(500, { error: String(err) });
  }
};

const handler: Handler = { fetch: handle };

export default handler;
