import { neon } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import type { Project, ResearchQuestion } from '../src/types/index.js';
import { getSessionUserId, isRateLimited } from './_auth.js';
import { json, readJson, type Handler } from './_http.js';
import { HAIKU_MODEL } from './_models.js';
import { readData, liveProjects, liveThemes } from './_mcp/store.js';

/**
 * Connection suggestions for one thread on the Workbench.
 *
 * When Nae opens a thread, Claude (Haiku) reads the project's highlights and
 * experiences that have no line to it yet and says which might connect, and
 * how. It never writes the because and never draws the line: a suggestion only
 * pre-fills the Connect form, and Nae writes why when she accepts.
 *
 * What was checked is cached per thread in `connection_suggestions` (migration
 * 0023), keyed on a hash of the thread's question and the item's text, so a
 * later open checks only what is new or edited. Dismissed pairs never return.
 *
 *   GET    ?projectId&threadId  the cached suggestions, no Claude call
 *   POST   {projectId,threadId} check what's unchecked, return the suggestions
 *   PATCH  {projectId,threadId,itemType,itemId,status}  dismissed | accepted
 */

type ItemType = 'excerpt' | 'experience';

/** How the item reads against the thread, as the Connect form's choice from the item's side. */
const CHOICE_OF = {
  evidence_for: 'evidenced_by:back',
  instance_of: 'instance_of:fwd',
  tension_with: 'tension_with:fwd',
  contradicts: 'contradicts:fwd',
  connects_to: 'connects_to:fwd',
} as const;
type JudgedRelation = keyof typeof CHOICE_OF;

export interface Suggestion {
  itemType: ItemType;
  itemId: string;
  /** A Connect form choice value, e.g. 'evidenced_by:back'. */
  choice: string;
}

/** Candidates per Claude call, and calls per check: bounds one open's cost. */
const PER_CALL = 60;
const CALLS_PER_CHECK = 2;

const getDb = () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not configured');
  return neon(url);
};

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
const isItemType = (v: unknown): v is ItemType => v === 'excerpt' || v === 'experience';

interface Candidate {
  type: ItemType;
  id: string;
  /** What Claude reads. */
  text: string;
  hash: string;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

const threadText = (q: ResearchQuestion): string => [q.q, q.why].filter(Boolean).join('\n');

const hashOf = (thread: string, item: string): string =>
  createHash('sha256').update(thread).update('\u0000').update(item).digest('hex');

/** Every highlight and experience in the project with no line to the thread yet. */
function candidatesFor(project: Project, thread: ResearchQuestion): Candidate[] {
  const connected = new Set<string>();
  for (const c of project.connections ?? []) {
    if (c.fromId === thread.id) connected.add(`${c.toType}:${c.toId}`);
    if (c.toId === thread.id) connected.add(`${c.fromType}:${c.fromId}`);
  }
  const t = threadText(thread);
  const out: Candidate[] = [];
  for (const article of project.library) {
    for (const ex of article.excerpts) {
      if (connected.has(`excerpt:${ex.id}`)) continue;
      const text = [
        `Highlight from "${clip(article.title, 160)}": "${clip(ex.quote, 700)}"`,
        ex.comment ? `Nae's comment: ${clip(ex.comment, 400)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      out.push({ type: 'excerpt', id: ex.id, text, hash: hashOf(t, text) });
    }
  }
  for (const th of project.thoughts ?? []) {
    if (th.kind !== 'experience' || th.pending || connected.has(`experience:${th.id}`)) continue;
    const text = `Nae's own experience: ${clip(th.text, 700)}`;
    out.push({ type: 'experience', id: th.id, text, hash: hashOf(t, text) });
  }
  return out;
}

const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    fits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          relation: { type: 'string', enum: Object.keys(CHOICE_OF) },
          reason: { type: 'string' },
        },
        required: ['ref', 'relation', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['fits'],
  additionalProperties: false,
};

const judgePrompt = (thread: ResearchQuestion, batch: Candidate[]): string => `You are helping a researcher see which of her notes bear on one of her research questions. She will decide herself, and write her own reason, so suggest only what she would plausibly agree with.

Her research question (a "thread"):
${threadText(thread)}

Below are highlights from papers she has read and experiences she has written down. For each one that bears on the question in a specific way you could state in one sentence, return it with how it relates, from the item's side:
- evidence_for: it supports, bears out or gives data for the question's claim or concern
- instance_of: it is a concrete case or example of what the question is about
- tension_with: it pulls against the question's framing or assumptions without flatly denying it
- contradicts: it directly goes against what the question assumes or proposes
- connects_to: it bears on the question in another specific way

Precision matters more than recall. Most items should not be returned. Leave out anything only loosely on the same topic, and anything where you would have to stretch to say why. "reason" is for your own judgement and is not shown to her.

Items:
${batch.map((c, i) => `[c${i}] ${c.text}`).join('\n\n')}`;

async function judge(thread: ResearchQuestion, batch: Candidate[]): Promise<Map<Candidate, string>> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not configured');

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: HAIKU_MODEL,
      max_tokens: 4000,
      output_config: { format: { type: 'json_schema', schema: JUDGE_SCHEMA } },
      messages: [{ role: 'user', content: judgePrompt(thread, batch) }],
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Claude could not check suggestions (${response.status}): ${detail.slice(0, 300)}`);
  }
  const message = (await response.json()) as { stop_reason: string; content: Array<{ type: string; text?: string }> };
  if (message.stop_reason === 'refusal') throw new Error('Claude declined to check these items.');
  if (message.stop_reason === 'max_tokens') throw new Error('The suggestion check was cut off before it finished.');
  const text = message.content.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('Claude returned no suggestions.');

  const parsed = JSON.parse(text) as { fits: Array<{ ref: string; relation: string }> };
  const out = new Map<Candidate, string>();
  for (const fit of parsed.fits ?? []) {
    const index = /^c(\d+)$/.exec(fit.ref)?.[1];
    const candidate = index === undefined ? undefined : batch[Number(index)];
    const choice = CHOICE_OF[fit.relation as JudgedRelation];
    if (candidate && choice) out.set(candidate, choice);
  }
  return out;
}

type SqlClient = ReturnType<typeof getDb>;

interface Row {
  item_type: ItemType;
  item_id: string;
  status: 'suggested' | 'none' | 'dismissed' | 'accepted';
  choice: string | null;
  item_hash: string;
}

const readRows = async (sql: SqlClient, userId: string, projectId: string, threadId: string): Promise<Row[]> =>
  (await sql`
    SELECT item_type, item_id, status, choice, item_hash
    FROM connection_suggestions
    WHERE user_id = ${userId} AND project_id = ${projectId} AND thread_id = ${threadId}
  `) as Row[];

const asSuggestions = (rows: Row[]): Suggestion[] =>
  rows
    .filter((r) => r.status === 'suggested' && r.choice)
    .map((r) => ({ itemType: r.item_type, itemId: r.item_id, choice: r.choice! }));

/** Check what is new or changed, store the verdicts, and return the thread's suggestions. */
export async function check(sql: SqlClient, userId: string, projectId: string, threadId: string): Promise<Response> {
  const data = await readData(userId);
  const project = liveProjects(data).find((p) => p.id === projectId);
  const thread = project && liveThemes(project).flatMap((t) => t.questions).find((q) => q.id === threadId);
  if (!project || !thread) return json(404, { error: 'That thread is not in this project.' });

  const candidates = candidatesFor(project, thread);
  const rows = await readRows(sql, userId, projectId, threadId);
  const known = new Map(rows.map((r) => [`${r.item_type}:${r.item_id}`, r]));

  const unchecked = candidates.filter((c) => {
    const row = known.get(`${c.type}:${c.id}`);
    if (!row) return true;
    if (row.status === 'dismissed' || row.status === 'accepted') return false;
    return row.item_hash !== c.hash;
  });

  const batches: Candidate[][] = [];
  for (let i = 0; i < unchecked.length && batches.length < CALLS_PER_CHECK; i += PER_CALL) {
    batches.push(unchecked.slice(i, i + PER_CALL));
  }
  const verdicts = await Promise.all(batches.map((b) => judge(thread, b)));
  const judged = batches.flat();

  if (judged.length > 0) {
    const fits = new Map<Candidate, string>();
    for (const v of verdicts) for (const [c, choice] of v) fits.set(c, choice);
    // Never overwrite Nae's own verdicts, even if she dismissed while this ran.
    await sql`
      INSERT INTO connection_suggestions (user_id, project_id, thread_id, item_type, item_id, status, choice, item_hash)
      SELECT ${userId}, ${projectId}, ${threadId}, t.item_type, t.item_id, t.status, t.choice, t.item_hash
      FROM unnest(
        ${judged.map((c) => c.type)}::text[],
        ${judged.map((c) => c.id)}::text[],
        ${judged.map((c) => (fits.has(c) ? 'suggested' : 'none'))}::text[],
        ${judged.map((c) => fits.get(c) ?? null)}::text[],
        ${judged.map((c) => c.hash)}::text[]
      ) AS t(item_type, item_id, status, choice, item_hash)
      ON CONFLICT (user_id, project_id, thread_id, item_type, item_id) DO UPDATE
        SET status = EXCLUDED.status, choice = EXCLUDED.choice, item_hash = EXCLUDED.item_hash, checked_at = now()
        WHERE connection_suggestions.status NOT IN ('dismissed', 'accepted')
    `;
  }

  // Only suggestions for items still unconnected, at their current text.
  const live = new Map(candidates.map((c) => [`${c.type}:${c.id}`, c.hash]));
  const fresh = (await readRows(sql, userId, projectId, threadId)).filter(
    (r) => live.get(`${r.item_type}:${r.item_id}`) === r.item_hash,
  );
  return json(200, { suggestions: asSuggestions(fresh), more: unchecked.length > judged.length });
}

const handle = async (req: Request): Promise<Response> => {
  try {
    const userId = await getSessionUserId(req);
    if (!userId) return json(401, { error: 'Unauthorized' });
    const sql = getDb();

    if (req.method === 'GET') {
      const params = new URL(req.url).searchParams;
      const projectId = params.get('projectId');
      const threadId = params.get('threadId');
      if (!isId(projectId) || !isId(threadId)) return json(400, { error: 'projectId and threadId are required' });
      return json(200, { suggestions: asSuggestions(await readRows(sql, userId, projectId, threadId)) });
    }

    const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
    const { projectId, threadId } = body;
    if (!isId(projectId) || !isId(threadId)) return json(400, { error: 'projectId and threadId are required' });

    if (req.method === 'POST') {
      if (await isRateLimited('suggest', userId, 30, 300)) {
        return json(429, { error: 'Too many checks in a few minutes. Try again shortly.' });
      }
      return await check(sql, userId, projectId, threadId);
    }

    if (req.method === 'PATCH') {
      const { itemType, itemId, status } = body;
      if (!isItemType(itemType) || !isId(itemId) || (status !== 'dismissed' && status !== 'accepted')) {
        return json(400, { error: 'itemType, itemId and status (dismissed | accepted) are required' });
      }
      await sql`
        INSERT INTO connection_suggestions (user_id, project_id, thread_id, item_type, item_id, status, item_hash)
        VALUES (${userId}, ${projectId}, ${threadId}, ${itemType}, ${itemId}, ${status}, '')
        ON CONFLICT (user_id, project_id, thread_id, item_type, item_id) DO UPDATE
          SET status = EXCLUDED.status, checked_at = now()
      `;
      return json(200, { ok: true });
    }

    return json(405, { error: 'Method not allowed' });
  } catch (err) {
    console.error('[suggestions]', err);
    return json(500, { error: err instanceof Error ? err.message : 'Suggestions failed' });
  }
};

const suggestions: Handler = { fetch: handle };
export default suggestions;
