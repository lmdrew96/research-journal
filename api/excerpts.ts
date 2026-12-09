import { neon } from '@neondatabase/serverless';
import crypto from 'crypto';
import { buildDecomposeQueries } from './_decomposer.js';
import { readBlob, writeBlob } from './_blob-store.js';
import { isPage, isReaction, REACTIONS } from './_recomposer.js';
import {
  fillEmptyFields,
  findMetadataMatch,
  openAlexIdField,
  UNVERIFIED_METADATA_TAG,
  type ArticleMetadata,
  type MetadataMatch,
} from './_enrich.js';
import { lookupCrossrefByDoi, lookupOpenAccess, lookupOpenAlexByDoi, type ScholarPaper } from './_scholar.js';
import { presignPdfGet } from './_r2.js';
import { json, readJson, type Handler } from './_http.js';
import type {
  AppUserData as RealAppUserData,
  Connection,
  Project as RealProject,
  Provenance,
  Reaction,
} from '../src/types/index.js';
import {
  CONNECTION_NODE_TYPES,
  CONNECTION_RELATIONS,
  isConnectionNodeType,
  isConnectionRelation,
  isWellFormedConnection,
  pruneConnectionsTo,
  resolveConnectionEnd,
  startQuestion,
} from './_connections.js';

function getDb() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not configured');
  return neon(url);
}

// CORS only governs browsers. Marginalia calls this server-to-server, where no
// Origin header is sent and nothing enforces these headers, so it needs no
// entry here; the allowed origin is for ThreadBrain's in-browser calls.
function setCorsHeaders(req: Request, res: Response): Response {
  const allowedOrigin = process.env.THREADBRAIN_ORIGIN ?? 'https://threadbrain.app';
  const origin = req.headers.get('origin') ?? '';
  if (origin === allowedOrigin) {
    res.headers.set('Access-Control-Allow-Origin', origin);
  }
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  return res;
}

/** Resolve userId from a personal API key (hashed lookup). Returns userId + keyHash for rate limiting. */
async function getUserIdFromApiKey(req: Request): Promise<{ userId: string; keyHash: string } | null> {
  const authHeader = req.headers.get('authorization') ?? '';
  const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!rawToken) return null;

  const keyHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const sql = getDb();
  const rows = await sql`SELECT user_id FROM api_keys WHERE key_hash = ${keyHash}`;
  return rows.length > 0 ? { userId: rows[0].user_id as string, keyHash } : null;
}

/** Rate limit: max 500 requests per API key per hour. Returns true if within limit. */
async function checkRateLimit(keyHash: string): Promise<boolean> {
  const sql = getDb();
  await sql`
    CREATE TABLE IF NOT EXISTS rate_limits (
      key_hash TEXT PRIMARY KEY,
      count INT NOT NULL DEFAULT 0,
      window_start TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  const result = await sql`
    INSERT INTO rate_limits (key_hash, count, window_start)
    VALUES (${keyHash}, 1, NOW())
    ON CONFLICT (key_hash) DO UPDATE SET
      count = CASE
        WHEN rate_limits.window_start < NOW() - INTERVAL '1 hour' THEN 1
        ELSE rate_limits.count + 1
      END,
      window_start = CASE
        WHEN rate_limits.window_start < NOW() - INTERVAL '1 hour' THEN NOW()
        ELSE rate_limits.window_start
      END
    RETURNING count
  `;
  return (result[0].count as number) <= 500;
}

/** Normalize a quote for duplicate detection. */
function normalizeQuote(q: string): string {
  return q.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Normalize a title for fuzzy comparison. */
function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\w\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function titlesMatch(a: string, b: string): boolean {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (na === nb) return true;
  const wordsA = na.split(' ');
  const wordsB = nb.split(' ');
  // Only apply fuzzy matching to titles long enough to be specific
  if (wordsA.length < 4 || wordsB.length < 4) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const setA = new Set(wordsA);
  const overlap = wordsB.filter((w) => setA.has(w)).length;
  return overlap / Math.min(setA.size, wordsB.length) >= 0.8;
}

interface LibraryArticle {
  id: string;
  title: string;
  doi: string | null;
  url: string | null;
  authors: string[];
  year: number | null;
  journal: string | null;
  abstract: string | null;
  notes: string;
  excerpts: Excerpt[];
  linkedQuestions: string[];
  status: string;
  tags: string[];
  aiSummary: string | null;
  isOpenAccess: boolean;
  unpaywallUrl?: string | null;
  pdfKey?: string;
  keySource?: true;
  source?: 'crossref' | 'openalex' | 'manual';
  openAlexId?: string;
  unpaywallCheckedAt?: string | null;
  gist?: string;
  gistProvenance?: Provenance;
  savedAt: string;
  updatedAt: string;
}

/** The writers that may name themselves in a POST's optional `client` field. */
const EXCERPT_CLIENTS = ['marginalia', 'extension', 'threadbrain'] as const;
type ExcerptClient = (typeof EXCERPT_CLIENTS)[number];
const isExcerptClient = (v: unknown): v is ExcerptClient =>
  typeof v === 'string' && (EXCERPT_CLIENTS as readonly string[]).includes(v);

interface Excerpt {
  id: string;
  quote: string;
  comment: string;
  createdAt: string;
  source?: 'api' | 'extension' | 'manual' | 'mcp' | ExcerptClient;
  page?: number;
  contextBefore?: string;
  contextAfter?: string;
  provenance?: Provenance;
  reaction?: Reaction;
}

const PROVENANCES: readonly Provenance[] = ['nae', 'coru', 'convergent', 'external'];
const isProvenance = (v: unknown): v is Provenance =>
  typeof v === 'string' && (PROVENANCES as readonly string[]).includes(v);

/**
 * Who an excerpt's comment came from, as the app shows it: the stored value,
 * else Nae's, except an excerpt Coru added through the MCP, which stays
 * unrecorded. Mirrors excerptOrigin in src/data/provenance.ts.
 */
const excerptOrigin = (e: Excerpt): Provenance | null =>
  e.provenance ?? (e.source === 'mcp' ? null : 'nae');

/** A gist is a sentence or two; this only stops a whole paper riding along. */
const GIST_MAX = 1000;

/** The text around a highlight, capped so a whole page can't ride along. */
const CONTEXT_MAX = 2000;
const contextValue = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, CONTEXT_MAX) : undefined;

interface AppUserData {
  version: number;
  library?: LibraryArticle[];
  projects?: Project[];
  activeProjectId?: string;
  lastModified: string;
  [key: string]: unknown;
}

interface Project {
  id: string;
  name?: string;
  library: LibraryArticle[];
  deletedAt?: string | null;
  [key: string]: unknown;
}

/** Projects not in the trash — the ones a caller may choose with ?projectId=. */
function liveProjects(appData: AppUserData): Project[] {
  return Array.isArray(appData.projects) ? appData.projects.filter((p) => !p.deletedAt) : [];
}

/**
 * The project a request reads or files into: the one named by ?projectId=, or
 * else whichever is active in the app. Marginalia names one so its library
 * doesn't change when Nae switches projects in ThreadNotes; the extension
 * follows the active project. Returns null for pre-v4 data, which has none.
 */
function resolveProject(appData: AppUserData, projectId: string | null): Project | null {
  if (projectId) {
    const chosen = liveProjects(appData).find((p) => p.id === projectId);
    if (!chosen) throw new HttpError(404, 'No project with that id');
    return chosen;
  }
  if (!Array.isArray(appData.projects)) return null;
  return appData.projects.find((p) => p.id === appData.activeProjectId) ?? appData.projects[0] ?? null;
}

/** Return a mutable reference to the library a request reads or files into. */
function getLibrary(appData: AppUserData, projectId: string | null): LibraryArticle[] {
  const project = resolveProject(appData, projectId);
  if (project) return project.library;
  // v1–v3 fallback: library is top-level
  if (!Array.isArray(appData.library)) appData.library = [];
  return appData.library;
}

/** Every article in every project — excerpt and article ids are unique across them. */
function allArticles(appData: AppUserData): LibraryArticle[] {
  if (Array.isArray(appData.projects)) return appData.projects.flatMap((p) => p.library ?? []);
  return Array.isArray(appData.library) ? appData.library : [];
}

/**
 * What a GET says about one article: shared by the list and ?articleId= so the
 * two can't drift. A legacy 'key-source' status reads as To Read.
 */
async function articleSummary(a: LibraryArticle) {
  return {
    title: a.title,
    year: a.year,
    doi: a.doi,
    url: a.url,
    status: a.status === 'key-source' ? 'to-read' : a.status,
    isOpenAccess: a.isOpenAccess,
    // OpenAlex's best free version: usually a PDF, sometimes a landing
    // page. Stored under its Unpaywall-era name (see v0.47.0).
    oaUrl: a.unpaywallUrl ?? null,
    // An uploaded PDF, signed for an hour. Marginalia opens this when
    // there is no oaUrl; re-GET for a fresh link after that.
    pdfUrl: a.pdfKey
      ? await presignPdfGet(a.pdfKey, 3600).catch((err: unknown) => {
          console.error('[api/excerpts] could not sign pdfUrl:', err);
          return null;
        })
      : null,
  };
}

const ARTICLE_STATUSES = new Set(['to-read', 'reading', 'done']);
const MAX_ATTEMPTS = 3;

/** A request-level failure raised from inside a mutation; nothing is written. */
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Guarded read-modify-write. This handler is one of three writers on the same
 * blob (the app's PUT and the MCP are the others), so the write only applies
 * while the revision it read is still current. Every mutation here is a pure
 * function of the blob, which makes a rejection cheap: re-read and replay onto
 * whatever got there first. Returns null when every attempt lost the race.
 *
 * The relational write commits in the same transaction as the blob, so a
 * rejected attempt leaves neither store touched.
 */
async function guardedWrite<T>(
  sql: ReturnType<typeof getDb>,
  userId: string,
  apply: (appData: AppUserData, now: string) => T,
): Promise<T | null> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const snapshot = await readBlob(sql, userId);
    if (!snapshot) throw new HttpError(404, 'No app data found for this user');
    const appData = snapshot.data as unknown as AppUserData;
    const now = new Date().toISOString();

    const result = apply(appData, now);
    appData.lastModified = now;

    const decompose = await buildDecomposeQueries(sql, userId, appData);
    const write = await writeBlob(
      sql,
      userId,
      appData as unknown as RealAppUserData,
      snapshot.rev,
      decompose,
    );
    if (write.ok) return result;

    console.warn(
      '[api/excerpts] Stale base — read rev', snapshot.rev,
      'but store is at rev', write.current.rev,
      `(attempt ${attempt}/${MAX_ATTEMPTS}); replaying onto the current blob.`,
    );
  }
  return null;
}

// Three losses in a row means something is writing continuously. Say so rather
// than forcing — forcing is what destroyed data in the first place.
const CONFLICT_ERROR =
  'Could not save: this account is being written to concurrently ' +
  `(gave up after ${MAX_ATTEMPTS} attempts). Nothing was saved. Retry in a moment.`;

function queryParam(req: Request, name: string): string | null {
  return new URL(req.url).searchParams.get(name) || null;
}

type Body = Record<string, unknown>;

/**
 * PATCH ?excerptId= — edit an excerpt's quote, comment, page, reaction stamp,
 * or who the comment came from. Kenning's "words later" sends comment with
 * provenance 'nae'; Marginalia changes or clears (null) a stamp.
 */
async function patchExcerpt(body: Body, userId: string, excerptId: string): Promise<Response> {
  const { quote, comment, page, reaction, provenance } = body;
  if ([quote, comment, page, reaction, provenance].every((v) => v === undefined)) {
    return json(400, { error: 'Nothing to update: send quote, comment, page, reaction and/or provenance' });
  }
  if (reaction !== undefined && reaction !== null && !isReaction(reaction)) {
    return json(400, { error: `reaction must be one of ${REACTIONS.join(', ')}, or null to clear it` });
  }
  if (provenance !== undefined && provenance !== null && !isProvenance(provenance)) {
    return json(400, { error: `provenance must be one of ${PROVENANCES.join(', ')}, or null to clear it` });
  }
  if (quote !== undefined && (typeof quote !== 'string' || !quote.trim())) {
    return json(400, { error: 'quote must be a non-empty string' });
  }
  if (comment !== undefined && typeof comment !== 'string') {
    return json(400, { error: 'comment must be a string' });
  }
  if (page !== undefined && page !== null && !isPage(page)) {
    return json(400, { error: 'page must be a positive integer, or null to clear it' });
  }

  const result = await guardedWrite(getDb(), userId, (appData, now) => {
    for (const article of allArticles(appData)) {
      const excerpt = article.excerpts.find((e) => e.id === excerptId);
      if (!excerpt) continue;
      if (typeof quote === 'string') excerpt.quote = quote;
      if (typeof comment === 'string') excerpt.comment = comment;
      if (page === null) delete excerpt.page;
      else if (isPage(page)) excerpt.page = page;
      if (reaction === null) delete excerpt.reaction;
      else if (isReaction(reaction)) excerpt.reaction = reaction;
      if (provenance === null) delete excerpt.provenance;
      else if (isProvenance(provenance)) excerpt.provenance = provenance;
      article.updatedAt = now;
      return { articleId: article.id, excerpt: { ...excerpt } };
    }
    throw new HttpError(404, 'No excerpt with that id');
  });
  if (!result) return json(409, { error: CONFLICT_ERROR });
  return json(200, result);
}

/**
 * PATCH ?articleId= — set an article's reading status and/or its gist. A gist
 * without gistProvenance is taken as Nae's (Kenning is her typing); an empty
 * string or null clears it, and its provenance with it.
 */
async function patchArticle(body: Body, userId: string, articleId: string): Promise<Response> {
  const { status, gist, gistProvenance } = body;
  if (status === undefined && gist === undefined) {
    return json(400, { error: 'Nothing to update: send status and/or gist' });
  }
  if (status !== undefined && (typeof status !== 'string' || !ARTICLE_STATUSES.has(status))) {
    return json(400, { error: "status must be one of 'to-read', 'reading', 'done'" });
  }
  if (gist !== undefined && gist !== null && typeof gist !== 'string') {
    return json(400, { error: 'gist must be a string, or null to clear it' });
  }
  const newGist = typeof gist === 'string' ? gist.trim() : gist;
  if (typeof newGist === 'string' && newGist.length > GIST_MAX) {
    return json(400, { error: `gist is limited to ${GIST_MAX} characters: a sentence or two` });
  }
  if (gistProvenance !== undefined) {
    if (!newGist) return json(400, { error: 'gistProvenance is only accepted alongside a non-empty gist' });
    if (!isProvenance(gistProvenance)) {
      return json(400, { error: `gistProvenance must be one of ${PROVENANCES.join(', ')}` });
    }
  }

  const result = await guardedWrite(getDb(), userId, (appData, now) => {
    const article = allArticles(appData).find((a) => a.id === articleId);
    if (!article) throw new HttpError(404, 'No article with that id');
    if (typeof status === 'string') {
      // A legacy 'key-source' status means To Read plus the key-source flag, so
      // replacing it must keep the flag rather than silently dropping it.
      if (article.status === 'key-source') article.keySource = true;
      article.status = status;
    }
    if (newGist) {
      article.gist = newGist;
      article.gistProvenance = isProvenance(gistProvenance) ? gistProvenance : 'nae';
    } else if (newGist !== undefined) {
      delete article.gist;
      delete article.gistProvenance;
    }
    article.updatedAt = now;
    return {
      articleId: article.id,
      status: article.status,
      gist: article.gist ?? null,
      gistProvenance: article.gistProvenance ?? null,
    };
  });
  if (!result) return json(409, { error: CONFLICT_ERROR });
  return json(200, result);
}

/** DELETE ?excerptId= — remove an excerpt. */
async function deleteExcerpt(userId: string, excerptId: string): Promise<Response> {
  const result = await guardedWrite(getDb(), userId, (appData, now) => {
    for (const article of allArticles(appData)) {
      const index = article.excerpts.findIndex((e) => e.id === excerptId);
      if (index === -1) continue;
      article.excerpts.splice(index, 1);
      article.updatedAt = now;
      // Connections name the excerpt by id, not foreign key, so they go in this
      // same write. Ids are uuids, so pruning every project is unambiguous.
      for (const p of appData.projects ?? []) {
        pruneConnectionsTo(p as Pick<RealProject, 'connections'>, new Set([excerptId]));
      }
      return { articleId: article.id, excerptId, deleted: true };
    }
    throw new HttpError(404, 'No excerpt with that id');
  });
  if (!result) return json(409, { error: CONFLICT_ERROR });
  return json(200, result);
}

/**
 * POST ?action=connect — a "because" connection from an excerpt, for
 * Marginalia's margin notes. It lands in the excerpt's own project, since
 * connections never cross projects. The rules match the MCP's
 * journal_add_connection: both ends must exist, an identical connection is
 * returned rather than duplicated, and connecting to a question moves a
 * Not-started question to Exploring.
 */
async function connectExcerpt(body: Body, userId: string): Promise<Response> {
  const { excerptId, toType, toId, relation, because } = body;
  if (typeof excerptId !== 'string' || !excerptId) {
    return json(400, { error: 'excerptId is required' });
  }
  if (!isConnectionNodeType(toType)) {
    return json(400, { error: `toType must be one of ${CONNECTION_NODE_TYPES.join(', ')}` });
  }
  if (typeof toId !== 'string' || !toId) {
    return json(400, { error: 'toId is required' });
  }
  if (toId === excerptId) {
    return json(400, { error: 'A connection needs two different items' });
  }
  if (!isConnectionRelation(relation)) {
    return json(400, { error: `relation must be one of ${CONNECTION_RELATIONS.join(', ')}` });
  }
  if (typeof because !== 'string' || !because.trim()) {
    return json(400, { error: 'because is required: the reason for the connection' });
  }

  const result = await guardedWrite(getDb(), userId, (appData, now) => {
    const project = (liveProjects(appData) as unknown as RealProject[]).find(
      (p) => resolveConnectionEnd(p, 'excerpt', excerptId) !== null,
    );
    if (!project) throw new HttpError(404, 'No excerpt with that id');
    if (!resolveConnectionEnd(project, toType, toId)) {
      throw new HttpError(404, `No ${toType} with that id in the excerpt's project`);
    }

    const list = project.connections ?? [];
    const duplicate = list.find((c) => c.fromId === excerptId && c.toId === toId && c.relation === relation);
    if (duplicate) return { connection: duplicate, created: false, questionStarted: false };

    const connection: Connection = {
      id: crypto.randomUUID(),
      fromType: 'excerpt',
      fromId: excerptId,
      toType,
      toId,
      relation,
      because: because.trim(),
      createdAt: now,
    };
    if (!isWellFormedConnection(connection)) throw new HttpError(400, 'Malformed connection');
    project.connections = [...list, connection];
    const questionStarted = toType === 'question' ? startQuestion(project, toId) : false;
    return { connection, created: true, questionStarted };
  });
  if (!result) return json(409, { error: CONFLICT_ERROR });
  return json(200, result);
}

/**
 * GET ?view=reading — every source in every live project with its highlights,
 * for Kenning's Shelf, source pages and search. Kenning stores none of this; it
 * reads it here. Articles with nothing on them are included too: which ones
 * count as "engaged with" is Kenning's call. lastHighlightAt is the newest
 * excerpt's createdAt, for "recently read" sorting (null with no highlights).
 */
function readingView(appData: AppUserData) {
  const articles = liveProjects(appData).flatMap((p) =>
    (p.library ?? []).map((a) => {
      const excerpts = a.excerpts ?? [];
      const lastHighlightAt = excerpts.reduce<string | null>(
        (latest, e) => (!latest || e.createdAt > latest ? e.createdAt : latest),
        null,
      );
      return {
        id: a.id,
        projectId: p.id,
        projectName: p.name ?? 'Untitled',
        title: a.title,
        authors: a.authors ?? [],
        year: a.year,
        journal: a.journal,
        doi: a.doi,
        url: a.url,
        status: a.status === 'key-source' ? 'to-read' : a.status,
        keySource: a.keySource === true || a.status === 'key-source',
        gist: a.gist ?? null,
        gistProvenance: a.gist ? (a.gistProvenance ?? null) : null,
        savedAt: a.savedAt,
        updatedAt: a.updatedAt,
        lastHighlightAt,
        excerpts: excerpts.map((e) => ({
          id: e.id,
          quote: e.quote,
          comment: e.comment,
          // Who the comment came from, as the app shows it (null = not recorded).
          commentProvenance: excerptOrigin(e),
          page: e.page ?? null,
          contextBefore: e.contextBefore ?? null,
          contextAfter: e.contextAfter ?? null,
          reaction: e.reaction ?? null,
          source: e.source ?? 'manual',
          createdAt: e.createdAt,
        })),
      };
    }),
  );
  return {
    projects: liveProjects(appData).map((p) => ({ id: p.id, name: p.name ?? 'Untitled' })),
    articles,
  };
}

/** A DOI inside whatever was pasted: a bare DOI, a doi.org link, or a publisher URL carrying one. */
function doiIn(input: string): string | null {
  let text = input;
  try {
    text = decodeURIComponent(input);
  } catch {
    // Not percent-encoded after all; match against it as given.
  }
  const found = /\b10\.\d{4,9}\/[^\s"<>?#]+/.exec(text);
  return found ? found[0].replace(/[.,;:)\]]+$/, '') : null;
}

const isHttpUrl = (v: string): boolean => /^https?:\/\/\S+$/i.test(v);

/**
 * POST ?action=add-article — Kenning's quick-add: paste a DOI or a link, get an
 * article. Looked up the way journal_add_article does it (OpenAlex, then
 * Crossref; fields filled only from a confident match), and saved into
 * ?projectId= or the active project. A paper already in any project (same DOI,
 * or matching title) is returned rather than added twice. Default status is
 * 'done': the point of quick-add is "I read this". The gist is set afterwards
 * with PATCH ?articleId=.
 */
async function addArticle(body: Body, userId: string, projectId: string | null): Promise<Response> {
  const { input, title: givenTitle, status } = body;
  if (typeof input !== 'string' || !input.trim()) {
    return json(400, { error: 'input is required: a DOI or a link' });
  }
  if (givenTitle !== undefined && (typeof givenTitle !== 'string' || !givenTitle.trim())) {
    return json(400, { error: 'title must be a non-empty string' });
  }
  if (status !== undefined && (typeof status !== 'string' || !ARTICLE_STATUSES.has(status))) {
    return json(400, { error: "status must be one of 'to-read', 'reading', 'done'" });
  }
  const pasted = input.trim();
  const doi = doiIn(pasted);
  const title = typeof givenTitle === 'string' ? givenTitle.trim() : null;
  if (!doi && !isHttpUrl(pasted)) {
    return json(400, { error: 'input must be a DOI or a link' });
  }
  if (!doi && !title) {
    return json(422, { error: 'There is no DOI in that link, so there is nothing to look up. Send a title with it.' });
  }

  // Look up BEFORE reading the blob, like journal_add_article: the lookup can
  // take seconds, and network time must not sit inside the guarded write.
  let match: MetadataMatch | null = null;
  const notes: string[] = [];
  if (title) {
    const found = await findMetadataMatch({ title, authors: [], doi });
    match = found.match;
    notes.push(...found.notes);
  } else if (doi) {
    const byDoi: Array<[MetadataMatch['provider'], (d: string) => Promise<ScholarPaper | null>]> = [
      ['openalex', lookupOpenAlexByDoi],
      ['crossref', lookupCrossrefByDoi],
    ];
    for (const [provider, lookup] of byDoi) {
      try {
        const paper = await lookup(doi);
        if (paper?.title) {
          match = { paper, provider, via: 'doi' };
          break;
        }
      } catch (err) {
        notes.push(`${provider} DOI lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (!match && !title) {
    return json(422, {
      error: 'Could not find that DOI in OpenAlex or Crossref. Send a title with it and it will be saved as given.',
      lookupNotes: notes,
    });
  }

  const given: ArticleMetadata = {
    authors: [],
    year: null,
    journal: null,
    doi,
    url: isHttpUrl(pasted) ? pasted : null,
    abstract: null,
    isOpenAccess: false,
  };
  const { metadata } = match ? fillEmptyFields(given, match, false) : { metadata: given };
  const finalTitle = title ?? match!.paper.title;

  let openAccess: { isOpenAccess: boolean; url: string | null } | null = null;
  let openAccessChecked = false;
  if (match?.provider === 'openalex' && match.paper.externalIds?.DOI) {
    openAccess = { isOpenAccess: match.paper.isOpenAccess, url: match.paper.isOpenAccess ? match.paper.oaUrl : null };
    openAccessChecked = true;
  } else if (metadata.doi) {
    try {
      openAccess = await lookupOpenAccess(metadata.doi);
      openAccessChecked = true;
    } catch (err) {
      notes.push(`open access lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const result = await guardedWrite(getDb(), userId, (appData, now) => {
    const sameDoi = (a: LibraryArticle) =>
      !!metadata.doi && !!a.doi && a.doi.toLowerCase() === metadata.doi.toLowerCase();
    for (const p of liveProjects(appData)) {
      const existing = (p.library ?? []).find((a) => sameDoi(a) || titlesMatch(a.title, finalTitle));
      if (existing) return { articleId: existing.id, projectId: p.id, created: false, title: existing.title };
    }

    const project = resolveProject(appData, projectId);
    const library = getLibrary(appData, project?.id ?? null);
    const article: LibraryArticle = {
      id: crypto.randomUUID(),
      title: finalTitle,
      ...metadata,
      ...(openAccess ? { isOpenAccess: openAccess.isOpenAccess } : {}),
      unpaywallUrl: openAccess?.url ?? null,
      unpaywallCheckedAt: openAccessChecked ? now : null,
      notes: '',
      excerpts: [],
      linkedQuestions: [],
      status: typeof status === 'string' ? status : 'done',
      tags: match ? [] : [UNVERIFIED_METADATA_TAG],
      aiSummary: null,
      source: match ? match.provider : 'manual',
      ...openAlexIdField(match),
      savedAt: now,
      updatedAt: now,
    };
    library.push(article);
    return { articleId: article.id, projectId: project?.id ?? null, created: true, title: article.title };
  });
  if (!result) return json(409, { error: CONFLICT_ERROR });
  return json(200, { ...result, matched: !!match, lookupNotes: notes });
}

const handle = async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
    return json(405, { error: 'Method not allowed' });
  }

  const authResult = await getUserIdFromApiKey(req);
  if (!authResult) {
    return json(401, { error: 'Unauthorized' });
  }
  const { userId, keyHash } = authResult;

  const withinLimit = await checkRateLimit(keyHash);
  if (!withinLimit) {
    return json(429, { error: 'Rate limit exceeded. Max 500 requests per hour.' });
  }

  // GET: the active project's articles (or ?projectId='s), enough to populate
  // a picker, plus the list of projects to choose from.
  //
  // The Chrome extension needs this to offer "attach to an existing article".
  // It used to read the app's localStorage through chrome.scripting, which
  // required a ThreadNotes tab to be open and meant the extension was a fourth
  // writer on the blob. Serving the list here lets it work with no tab at all.
  if (req.method === 'GET') {
    try {
      const sql = getDb();
      const snapshot = await readBlob(sql, userId);
      if (!snapshot) {
        return json(404, { error: 'No app data found for this user' });
      }
      const appData = snapshot.data as unknown as AppUserData;

      // ?articleId= — one article, searched across every live project. Marginalia
      // compares `excerpts` against its highlights to notice excerpts deleted
      // here, and reads projectId/status/PDF links so it can open a paper from
      // any project without fetching (and signing) a whole library. A missing
      // article is a 404, never an empty list: an empty list says "every
      // excerpt was deleted", and the caller acts on that.
      if (queryParam(req, 'view') === 'reading') return json(200, readingView(appData));

      const articleId = queryParam(req, 'articleId');
      if (articleId) {
        const candidates: Array<{ projectId: string | null; article: LibraryArticle }> =
          Array.isArray(appData.projects)
            ? liveProjects(appData).flatMap((p) => (p.library ?? []).map((article) => ({ projectId: p.id, article })))
            : allArticles(appData).map((article) => ({ projectId: null, article }));
        const found = candidates.find((c) => c.article.id === articleId);
        if (!found) return json(404, { error: 'No article with that id' });
        const { article } = found;
        return json(200, {
          articleId: article.id,
          projectId: found.projectId,
          ...(await articleSummary(article)),
          excerpts: (article.excerpts ?? []).map((e) => ({
            id: e.id,
            quote: e.quote,
            comment: e.comment,
            page: e.page ?? null,
          })),
        });
      }

      const project = resolveProject(appData, queryParam(req, 'projectId'));
      const articles = await Promise.all(getLibrary(appData, project?.id ?? null).map(async (a) => ({
        id: a.id,
        ...(await articleSummary(a)),
      })));
      return json(200, {
        project: project ? { id: project.id, name: project.name ?? 'Untitled' } : null,
        articles,
        // Every project, so a caller can offer a choice and pass ?projectId=.
        // The project's questions, so a caller can offer them as connection
        // targets for POST ?action=connect. Questions in a trashed theme are
        // left out, as the app hides them.
        questions: project && Array.isArray((project as unknown as RealProject).themes)
          ? (project as unknown as RealProject).themes
              .filter((t) => !t.deletedAt)
              .flatMap((t) => t.questions.map((q) => ({ id: q.id, q: q.q, theme: t.theme })))
          : [],
        projects: liveProjects(appData).map((p) => ({
          id: p.id,
          name: p.name ?? 'Untitled',
          articleCount: (p.library ?? []).length,
          active: p.id === appData.activeProjectId,
        })),
      });
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message });
      console.error('Excerpts GET error:', err);
      return json(500, { error: String(err) });
    }
  }

  const rawBody = await readJson(req);
  const body: Body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? (rawBody as Body) : {};

  if (req.method === 'PATCH' || req.method === 'DELETE') {
    const excerptId = queryParam(req, 'excerptId');
    const articleId = queryParam(req, 'articleId');
    try {
      if (req.method === 'DELETE') {
        if (!excerptId) return json(400, { error: 'excerptId query parameter is required' });
        return await deleteExcerpt(userId, excerptId);
      }
      if (excerptId && articleId) {
        return json(400, { error: 'Send excerptId or articleId, not both' });
      }
      if (excerptId) return await patchExcerpt(body, userId, excerptId);
      if (articleId) return await patchArticle(body, userId, articleId);
      return json(400, { error: 'excerptId or articleId query parameter is required' });
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message });
      console.error(`Excerpts ${req.method} error:`, err);
      return json(500, { error: String(err) });
    }
  }

  const action = queryParam(req, 'action');
  if (action) {
    if (action !== 'connect' && action !== 'add-article') return json(400, { error: 'Unknown action' });
    try {
      if (action === 'add-article') return await addArticle(body, userId, queryParam(req, 'projectId'));
      return await connectExcerpt(body, userId);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message });
      console.error('Excerpts connect error:', err);
      return json(500, { error: String(err) });
    }
  }

  // Support single object or array of up to 50 items
  const isBatch = Array.isArray(rawBody);
  const items: Array<{
    quote: unknown; comment: unknown; articleTitle: unknown;
    articleDoi: unknown; articleUrl: unknown; articleId: unknown; page: unknown; client: unknown;
    contextBefore?: unknown; contextAfter?: unknown; reaction?: unknown;
  }> = isBatch ? rawBody : [body];

  if (isBatch && items.length > 50) {
    return json(400, { error: 'Batch limit is 50 items per request' });
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item.quote || typeof item.quote !== 'string') {
      return json(400, { error: `Item ${i}: quote is required` });
    }
    if (item.page !== undefined && item.page !== null && !isPage(item.page)) {
      return json(400, { error: `Item ${i}: page must be a positive integer` });
    }
    for (const key of ['contextBefore', 'contextAfter'] as const) {
      if (item[key] !== undefined && item[key] !== null && typeof item[key] !== 'string') {
        return json(400, { error: `Item ${i}: ${key} must be a string` });
      }
    }
    if (item.reaction !== undefined && item.reaction !== null && !isReaction(item.reaction)) {
      return json(400, { error: `Item ${i}: reaction must be one of ${REACTIONS.join(', ')}` });
    }
    if (item.client !== undefined && !isExcerptClient(item.client)) {
      return json(400, { error: `Item ${i}: client must be one of ${EXCERPT_CLIENTS.join(', ')}` });
    }
    if (item.articleId !== undefined && typeof item.articleId !== 'string') {
      return json(400, { error: `Item ${i}: articleId must be a string` });
    }
    // articleTitle is what a new article gets named, so it is only required
    // when no existing article is being targeted by id.
    if (!item.articleId && (!item.articleTitle || typeof item.articleTitle !== 'string')) {
      return json(400, { error: `Item ${i}: articleTitle is required unless articleId is given` });
    }
  }

  try {
    type ExcerptResult = {
      articleId: string;
      excerptId: string;
      created: boolean;
      duplicate?: boolean;
      error?: string;
    };

    // Landing the excerpts is a pure function of the blob, so guardedWrite can
    // replay this onto whatever won if another writer got there first.
    const projectId = queryParam(req, 'projectId');
    const results = await guardedWrite(getDb(), userId, (appData, now): ExcerptResult[] => {
      const library = getLibrary(appData, projectId);

      return items.map((item) => {
        const { quote, comment, articleTitle, articleDoi, articleUrl, articleId } =
          item as Record<string, string>;
        const page = item.page;

        // An explicit articleId wins outright — the caller has already picked,
        // so falling back to fuzzy matching would silently land the excerpt on
        // a different paper.
        let article = articleId ? library.find((a) => a.id === articleId) : undefined;
        if (articleId && !article) {
          return { articleId, excerptId: '', created: false, error: projectId ? 'No article with that id in that project' : 'No article with that id in the active project' };
        }

        // Otherwise find a match: DOI first, then fuzzy title.
        if (!article) {
          article = library.find(
            (a) => articleDoi && a.doi && a.doi.toLowerCase() === articleDoi.toLowerCase(),
          );
        }
        if (!article) {
          article = library.find((a) => titlesMatch(a.title, articleTitle));
        }

        const wasCreated = !article;

        if (!article) {
          article = {
            id: crypto.randomUUID(),
            title: articleTitle,
            doi: articleDoi ?? null,
            url: articleUrl ?? null,
            authors: [],
            year: null,
            journal: null,
            abstract: null,
            notes: '',
            excerpts: [],
            linkedQuestions: [],
            status: 'reading',
            tags: [],
            aiSummary: null,
            isOpenAccess: false,
            // Title, DOI and URL come from the clipped page, not a lookup.
            source: 'manual',
            savedAt: now,
            updatedAt: now,
          };
          library.push(article);
        }

        // Duplicate check
        const incomingNorm = normalizeQuote(quote);
        const existing = article.excerpts.find((e) => normalizeQuote(e.quote) === incomingNorm);
        if (existing) {
          return { articleId: article.id, excerptId: existing.id, duplicate: true, created: wasCreated };
        }

        const excerpt: Excerpt = {
          id: crypto.randomUUID(),
          quote,
          comment: comment ?? '',
          createdAt: now,
          // The writer names itself when it can; 'api' is the anonymous fallback.
          source: isExcerptClient(item.client) ? item.client : 'api',
          ...(isPage(page) ? { page } : {}),
        };
        // The sentence or so around the highlight, when the client sends it (Marginalia).
        const before = contextValue(item.contextBefore);
        const after = contextValue(item.contextAfter);
        if (before) excerpt.contextBefore = before;
        if (after) excerpt.contextAfter = after;
        if (isReaction(item.reaction)) excerpt.reaction = item.reaction;
        article.excerpts.push(excerpt);
        article.updatedAt = now;

        return { articleId: article.id, excerptId: excerpt.id, created: wasCreated };
      });
    });

    if (!results) return json(409, { error: CONFLICT_ERROR });

    // The relational tables were written inside the same transaction as the
    // blob above — there is no second write to make here, and no window in
    // which the two stores disagree.
    return json(200, isBatch ? results : results[0]);
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message });
    console.error('Excerpts API error:', err);
    return json(500, { error: String(err) });
  }
};

// Every response, errors included, carries the CORS headers ThreadBrain's
// browser calls need.
const handler: Handler = {
  fetch: async (req) => setCorsHeaders(req, await handle(req)),
};

export default handler;
