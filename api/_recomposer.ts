import type {
  AppUserData,
  Project,
  ResearchTheme,
  ResearchQuestion,
  QuestionUserData,
  QuestionStatus,
  JournalEntry,
  LibraryArticle,
  Excerpt,
  ArticleStatus,
  SummarySource,
  Study,
  Hypothesis,
  Decision,
  StudyStatus,
  HypothesisStatus,
  DecisionStatus,
  Provenance,
  Reaction,
  Meeting,
  ArticleSource,
  Connection,
  ConnectionNodeType,
  ConnectionRelation,
  DesignItem,
  DesignItemKind,
  DesignItemStatus,
  Thought,
} from '../src/types/index.js';
import { isWellFormedConnection } from './_connections.js';
import { isWellFormedThought, kindFields, sectionField } from './_thoughts.js';
import {
  isWellFormedDesignItem,
  isDesignItemStatus,
  normalizeDesignFields,
  isSessionMinutes,
} from './_design-items.js';
import { normalizeMeetings } from './_meetings.js';

// Same rationale as _decomposer.ts: neon's tag-template client doesn't compose
// across module boundaries cleanly; use `any`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SqlClient = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DeferredQuery = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any;

const QUESTION_STATUSES = new Set(['not_started', 'exploring', 'has_findings', 'concluded']);
// 'key-source' is deliberately absent: it is a flag now, and the legacy status
// value is read as 'to-read' + keySource (see the two article mappings below).
const ARTICLE_STATUSES = new Set(['to-read', 'reading', 'done']);
const EXCERPT_SOURCES = new Set(['manual', 'extension', 'api', 'marginalia', 'mcp', 'threadbrain']);
const STUDY_STATUSES = new Set([
  'planned',
  'in_progress',
  'collecting',
  'analyzing',
  'complete',
  'abandoned',
]);
const HYPOTHESIS_STATUSES = new Set(['active', 'superseded', 'retired']);
const DECISION_STATUSES = new Set(['open', 'settled', 'superseded']);
const PROVENANCES = new Set<unknown>(['nae', 'coru', 'convergent', 'external']);

/**
 * `{ provenance }` when the value is valid, `{}` otherwise — spread into each
 * entity so an unset value is omitted rather than written as null. Used by both
 * assembleAppUserData and canonicalizeBlob, so the two cannot disagree about
 * when the key exists.
 */
function provenanceField(v: unknown): { provenance?: Provenance } {
  return PROVENANCES.has(v) ? { provenance: v as Provenance } : {};
}

/** A study's meetings, omitted when there are none. Shared by both paths, like provenanceField. */
function meetingsField(v: unknown): { meetings?: Meeting[] } {
  const meetings = normalizeMeetings(v);
  return meetings.length > 0 ? { meetings } : {};
}

/** The reaction stamp ids (see Reaction in src/types). Shared with the decomposer and /api/excerpts. */
export const REACTIONS: readonly Reaction[] = ['surprised', 'doubt', 'connects', 'me', 'thesis', 'yes'];
export const isReaction = (v: unknown): v is Reaction =>
  typeof v === 'string' && (REACTIONS as readonly string[]).includes(v);

/** An excerpt's stamp, omitted when unset or unknown. Shared by both paths, like provenanceField. */
function reactionField(v: unknown): { reaction?: Reaction } {
  return isReaction(v) ? { reaction: v } : {};
}

/**
 * An article's gist and who it came from: the gist only when it is a non-empty
 * string, its provenance only alongside it. Shared by both paths so the
 * decomposer's diff stays exact.
 */
function gistFields(gist: unknown, provenance: unknown): { gist?: string; gistProvenance?: Provenance } {
  if (typeof gist !== 'string' || gist === '') return {};
  return { gist, ...(PROVENANCES.has(provenance) ? { gistProvenance: provenance as Provenance } : {}) };
}

const ARTICLE_SOURCES = new Set<unknown>(['crossref', 'openalex', 'manual']);
const SUMMARY_SOURCES = new Set<unknown>(['abstract', 'full-text']);

/** Same omit-when-unknown rule as provenanceField, for LibraryArticle.source. */
function articleSourceField(v: unknown): { source?: ArticleSource } {
  return ARTICLE_SOURCES.has(v) ? { source: v as ArticleSource } : {};
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function arr<T = any>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** Neon returns timestamptz as JS Date; normalize everything to the client's ISO format. */
function iso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string' && v) {
    const d = new Date(v);
    return isNaN(d.getTime()) ? v : d.toISOString();
  }
  return '';
}

/**
 * The SELECTs that rebuild a user's AppUserData from the relational tables.
 * Run via `sql.transaction([...])` (one HTTP round trip, consistent snapshot)
 * and feed the results to `assembleAppUserData` in the same order.
 *
 * Child rows are ordered by `position` so per-parent array order matches the
 * blob arrays the decomposer was fed.
 */
/**
 * An excerpt's surrounding text as stored: each side present only when it is a
 * non-empty string, so excerpts without context stay byte-comparable. Both
 * recomposer paths use it, which keeps the decomposer's diff exact.
 */
function contextFields(before: unknown, after: unknown): { contextBefore?: string; contextAfter?: string } {
  return {
    ...(typeof before === 'string' && before !== '' ? { contextBefore: before } : {}),
    ...(typeof after === 'string' && after !== '' ? { contextAfter: after } : {}),
  };
}

export function buildRecomposeQueries(sql: SqlClient, userId: string): DeferredQuery[] {
  return [
    sql`SELECT s.last_modified, s.preferences, p.client_id AS active_project_client_id
        FROM user_settings s LEFT JOIN projects p ON s.active_project_id = p.id
        WHERE s.user_id = ${userId}`,
    sql`SELECT id, client_id, name, description, icon, color, created_at, deleted_at
        FROM projects WHERE user_id = ${userId} ORDER BY position`,
    sql`SELECT t.id, t.client_id, t.project_id, t.name, t.color, t.icon, t.description, t.deleted_at
        FROM themes t JOIN projects p ON t.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY t.position`,
    sql`SELECT q.id, q.client_id, q.theme_id, q.text, q.why, q.app_implication, q.seed_tags, q.seed_sources,
               q.provenance
        FROM questions q
        JOIN themes t ON q.theme_id = t.id
        JOIN projects p ON t.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY q.position`,
    sql`SELECT d.question_id, d.status, d.starred, d.search_phrases
        FROM question_user_data d
        JOIN questions q ON d.question_id = q.id
        JOIN themes t ON q.theme_id = t.id
        JOIN projects p ON t.project_id = p.id
        WHERE p.user_id = ${userId}`,
    sql`SELECT n.client_id, n.question_id, n.content, n.created_at, n.updated_at
        FROM research_notes n
        JOIN questions q ON n.question_id = q.id
        JOIN themes t ON q.theme_id = t.id
        JOIN projects p ON t.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY n.position`,
    sql`SELECT s.client_id, s.question_id, s.text, s.doi, s.url, s.notes, s.added_at
        FROM user_sources s
        JOIN questions q ON s.question_id = q.id
        JOIN themes t ON q.theme_id = t.id
        JOIN projects p ON t.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY s.position`,
    sql`SELECT j.id, j.client_id, j.project_id, j.content, j.created_at, j.updated_at,
               q.client_id AS question_client_id, t.client_id AS theme_client_id
        FROM journal_entries j
        LEFT JOIN questions q ON j.question_id = q.id
        LEFT JOIN themes t ON j.theme_id = t.id
        JOIN projects p ON j.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY j.position`,
    sql`SELECT a.id, a.client_id, a.project_id, a.title, a.authors, a.year, a.journal, a.doi, a.url,
               a.abstract, a.notes, a.status, a.is_key_source, a.ai_summary, a.ai_summary_source, a.is_open_access, a.pdf_key, a.openalex_id,
               a.unpaywall_url, a.unpaywall_checked_at, a.source, a.gist, a.gist_provenance,
               a.saved_at, a.updated_at
        FROM library_articles a JOIN projects p ON a.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY a.position`,
    sql`SELECT e.client_id, e.article_id, e.quote, e.comment, e.source, e.page, e.provenance,
               e.context_before, e.context_after, e.reaction, e.created_at
        FROM excerpts e
        JOIN library_articles a ON e.article_id = a.id
        JOIN projects p ON a.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY e.position`,
    sql`SELECT l.article_id, q.client_id AS question_client_id
        FROM article_question_links l
        JOIN library_articles a ON l.article_id = a.id
        JOIN projects p ON a.project_id = p.id
        JOIN questions q ON l.question_id = q.id
        WHERE p.user_id = ${userId} ORDER BY l.position`,
    sql`SELECT l.question_id, r.client_id AS related_client_id
        FROM question_links l
        JOIN questions q ON l.question_id = q.id
        JOIN themes t ON q.theme_id = t.id
        JOIN projects p ON t.project_id = p.id
        JOIN questions r ON l.related_question_id = r.id
        WHERE p.user_id = ${userId} ORDER BY l.position`,
    sql`SELECT at.article_id, tg.name
        FROM article_tags at JOIN tags tg ON at.tag_id = tg.id
        WHERE tg.user_id = ${userId} ORDER BY at.position`,
    sql`SELECT jt.journal_entry_id, tg.name
        FROM journal_entry_tags jt JOIN tags tg ON jt.tag_id = tg.id
        WHERE tg.user_id = ${userId} ORDER BY jt.position`,
    sql`SELECT s.id, s.client_id, s.project_id, s.title, s.status, s.description, s.design,
               s.target_session_minutes, s.meetings, s.provenance, s.created_at, s.updated_at
        FROM studies s JOIN projects p ON s.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY s.position`,
    // superseded_by and question_id come back as the client ids the blob uses,
    // resolved by self-join, so the chain survives the round trip.
    sql`SELECT h.id, h.client_id, h.study_id, h.label, h.statement, h.status, h.provenance,
               sup.client_id AS superseded_by_client_id,
               q.client_id AS question_client_id,
               h.created_at, h.updated_at
        FROM hypotheses h
        JOIN studies s ON h.study_id = s.id
        JOIN projects p ON s.project_id = p.id
        LEFT JOIN hypotheses sup ON h.superseded_by = sup.id
        LEFT JOIN questions q ON h.question_id = q.id
        WHERE p.user_id = ${userId} ORDER BY h.position`,
    sql`SELECT d.id, d.client_id, d.study_id, d.decision, d.alternatives_rejected, d.rationale,
               d.status, d.provenance,
               sup.client_id AS superseded_by_client_id,
               h.client_id AS hypothesis_client_id,
               di.client_id AS design_item_client_id,
               d.created_at, d.updated_at
        FROM decisions d
        JOIN studies s ON d.study_id = s.id
        JOIN projects p ON s.project_id = p.id
        LEFT JOIN decisions sup ON d.superseded_by = sup.id
        LEFT JOIN hypotheses h ON d.hypothesis_id = h.id
        LEFT JOIN design_items di ON d.design_item_id = di.id
        WHERE p.user_id = ${userId} ORDER BY d.position`,
    sql`SELECT sq.study_id, q.client_id AS question_client_id
        FROM study_questions sq
        JOIN studies s ON sq.study_id = s.id
        JOIN projects p ON s.project_id = p.id
        JOIN questions q ON sq.question_id = q.id
        WHERE p.user_id = ${userId} ORDER BY sq.position`,
    sql`SELECT c.client_id, c.project_id, c.from_type, c.from_id, c.to_type, c.to_id,
               c.relation, c.because, c.created_at
        FROM connections c JOIN projects p ON c.project_id = p.id
        WHERE p.user_id = ${userId} ORDER BY c.position`,
    // Last, so every result index above is unchanged.
    sql`SELECT i.client_id, i.study_id, i.kind, i.fields, i.status, i.provenance,
               sup.client_id AS superseded_by_client_id,
               i.created_at, i.updated_at
        FROM design_items i
        JOIN studies s ON i.study_id = s.id
        JOIN projects p ON s.project_id = p.id
        LEFT JOIN design_items sup ON i.superseded_by = sup.id
        WHERE p.user_id = ${userId} ORDER BY i.position`,
    sql`SELECT t.id, t.client_id, t.project_id, t.text, t.provenance, t.section, t.pending,
               t.kind, t.from_excerpt_id,
               s.client_id AS study_client_id, t.created_at, t.updated_at
        FROM thoughts t
        JOIN projects p ON t.project_id = p.id
        LEFT JOIN studies s ON t.study_id = s.id
        WHERE p.user_id = ${userId} ORDER BY t.position`,
    sql`SELECT ta.thought_id, a.client_id AS article_client_id
        FROM thought_articles ta
        JOIN thoughts t ON ta.thought_id = t.id
        JOIN projects p ON t.project_id = p.id
        JOIN library_articles a ON ta.article_id = a.id
        WHERE p.user_id = ${userId} ORDER BY ta.position`,
    sql`SELECT tq.thought_id, q.client_id AS question_client_id
        FROM thought_questions tq
        JOIN thoughts t ON tq.thought_id = t.id
        JOIN projects p ON t.project_id = p.id
        JOIN questions q ON tq.question_id = q.id
        WHERE p.user_id = ${userId} ORDER BY tq.position`,
  ];
}

/**
 * Rebuilds an AppUserData blob from the result sets of `buildRecomposeQueries`.
 *
 * Returns null when the relational copy can't faithfully represent the blob
 * yet — rows written before Phase 3 (no client_id) or no user_settings
 * lastModified. Callers must fall back to the blob in that case.
 */
export function assembleAppUserData(results: Row[][]): AppUserData | null {
  const [
    settingsRows,
    projectRows,
    themeRows,
    questionRows,
    qudRows,
    noteRows,
    sourceRows,
    journalRows,
    articleRows,
    excerptRows,
    linkRows,
    questionLinkRows,
    articleTagRows,
    journalTagRows,
    studyRows,
    hypothesisRows,
    decisionRows,
    studyQuestionRows,
    connectionRows,
    designItemRows,
    thoughtRows,
    thoughtArticleRows,
    thoughtQuestionRows,
  ] = results;

  const settings = settingsRows?.[0];
  if (!settings || typeof settings.last_modified !== 'string' || !settings.last_modified) return null;
  if (!Array.isArray(projectRows) || projectRows.length === 0) return null;

  const projects: Project[] = [];
  const projectsByUuid = new Map<string, Project>();
  for (const r of projectRows) {
    if (!r.client_id) return null;
    const project: Project = {
      id: r.client_id,
      name: r.name,
      description: r.description,
      icon: r.icon,
      color: r.color,
      createdAt: iso(r.created_at),
      themes: [],
      questions: {},
      journal: [],
      library: [],
      // Round-trips the soft-delete flag. Omitted entirely when null so a
      // recomposed blob is byte-comparable with one that never had the field.
      ...(r.deleted_at ? { deletedAt: iso(r.deleted_at) } : {}),
    };
    projects.push(project);
    projectsByUuid.set(r.id, project);
  }

  const themesByUuid = new Map<string, { theme: ResearchTheme; project: Project }>();
  for (const r of themeRows) {
    if (!r.client_id) return null;
    const project = projectsByUuid.get(r.project_id);
    if (!project) return null;
    const theme: ResearchTheme = {
      id: r.client_id,
      theme: r.name,
      color: r.color,
      icon: r.icon,
      description: r.description,
      questions: [],
      ...(r.deleted_at ? { deletedAt: iso(r.deleted_at) } : {}),
    };
    project.themes.push(theme);
    themesByUuid.set(r.id, { theme, project });
  }

  const questionsByUuid = new Map<
    string,
    { clientId: string; project: Project; question: ResearchQuestion }
  >();
  for (const r of questionRows) {
    if (!r.client_id) return null;
    const owner = themesByUuid.get(r.theme_id);
    if (!owner) return null;
    const question: ResearchQuestion = {
      id: r.client_id,
      q: r.text,
      why: r.why,
      appImplication: r.app_implication,
      tags: arr<string>(r.seed_tags),
      sources: arr(r.seed_sources),
      // Omitted when NULL — same byte-comparability rule as deletedAt.
      ...provenanceField(r.provenance),
    };
    owner.theme.questions.push(question);
    questionsByUuid.set(r.id, {
      clientId: r.client_id,
      project: owner.project,
      question,
    });
  }

  // relatedQuestions is left absent rather than set to [] when a question has
  // no links, so a recomposed blob stays byte-comparable with one written
  // before the field existed. Same rule as deletedAt above.
  for (const r of questionLinkRows) {
    const owner = questionsByUuid.get(r.question_id);
    if (!owner || !r.related_client_id) return null;
    (owner.question.relatedQuestions ??= []).push(r.related_client_id);
  }

  for (const r of qudRows) {
    const q = questionsByUuid.get(r.question_id);
    if (!q) return null;
    q.project.questions[q.clientId] = {
      status: r.status as QuestionStatus,
      starred: !!r.starred,
      notes: [],
      userSources: [],
      searchPhrases: arr<string>(r.search_phrases),
    };
  }

  for (const r of noteRows) {
    if (!r.client_id) return null;
    const q = questionsByUuid.get(r.question_id);
    const ud = q ? q.project.questions[q.clientId] : undefined;
    if (!ud) return null;
    ud.notes.push({
      id: r.client_id,
      content: r.content,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    });
  }

  for (const r of sourceRows) {
    if (!r.client_id) return null;
    const q = questionsByUuid.get(r.question_id);
    const ud = q ? q.project.questions[q.clientId] : undefined;
    if (!ud) return null;
    ud.userSources.push({
      id: r.client_id,
      text: r.text,
      doi: r.doi,
      url: r.url,
      notes: r.notes,
      addedAt: iso(r.added_at),
    });
  }

  const journalByUuid = new Map<string, JournalEntry>();
  for (const r of journalRows) {
    if (!r.client_id) return null;
    const project = projectsByUuid.get(r.project_id);
    if (!project) return null;
    const entry: JournalEntry = {
      id: r.client_id,
      content: r.content,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
      questionId: r.question_client_id ?? null,
      themeId: r.theme_client_id ?? null,
      tags: [],
    };
    project.journal.push(entry);
    journalByUuid.set(r.id, entry);
  }

  const articlesByUuid = new Map<string, LibraryArticle>();
  for (const r of articleRows) {
    if (!r.client_id) return null;
    const project = projectsByUuid.get(r.project_id);
    if (!project) return null;
    const article: LibraryArticle = {
      id: r.client_id,
      title: r.title,
      authors: arr<string>(r.authors),
      year: r.year,
      journal: r.journal,
      doi: r.doi,
      url: r.url,
      abstract: r.abstract,
      notes: r.notes,
      excerpts: [],
      linkedQuestions: [],
      // A row not yet converted by scripts/backfill-key-source.mts still says
      // 'key-source'; it reads as To Read + key source, the same mapping
      // canonicalizeBlob applies, so the two stay comparable either way.
      status: (r.status === 'key-source' ? 'to-read' : r.status) as ArticleStatus,
      ...(r.is_key_source || r.status === 'key-source' ? { keySource: true as const } : {}),
      tags: [],
      aiSummary: r.ai_summary,
      ...(r.ai_summary && SUMMARY_SOURCES.has(r.ai_summary_source)
        ? { aiSummarySource: r.ai_summary_source as SummarySource }
        : {}),
      isOpenAccess: !!r.is_open_access,
      ...(r.pdf_key ? { pdfKey: r.pdf_key as string } : {}),
      ...(r.openalex_id ? { openAlexId: r.openalex_id as string } : {}),
      unpaywallUrl: r.unpaywall_url,
      unpaywallCheckedAt: r.unpaywall_checked_at ? iso(r.unpaywall_checked_at) : null,
      ...articleSourceField(r.source),
      ...gistFields(r.gist, r.gist_provenance),
      savedAt: iso(r.saved_at),
      updatedAt: iso(r.updated_at),
    };
    project.library.push(article);
    articlesByUuid.set(r.id, article);
  }

  for (const r of excerptRows) {
    if (!r.client_id) return null;
    const article = articlesByUuid.get(r.article_id);
    if (!article) return null;
    article.excerpts.push({
      id: r.client_id,
      quote: r.quote,
      comment: r.comment,
      createdAt: iso(r.created_at),
      source: r.source as Excerpt['source'],
      ...(typeof r.page === 'number' ? { page: r.page } : {}),
      ...provenanceField(r.provenance),
      ...contextFields(r.context_before, r.context_after),
      ...reactionField(r.reaction),
    });
  }

  for (const r of linkRows) {
    const article = articlesByUuid.get(r.article_id);
    if (!article || !r.question_client_id) return null;
    article.linkedQuestions.push(r.question_client_id);
  }

  for (const r of articleTagRows) {
    const article = articlesByUuid.get(r.article_id);
    if (!article) return null;
    article.tags.push(r.name);
  }

  for (const r of journalTagRows) {
    const entry = journalByUuid.get(r.journal_entry_id);
    if (!entry) return null;
    entry.tags.push(r.name);
  }

  // Studies. `studies` is left off a project entirely when it has none, rather
  // than set to [], so a recomposed blob stays byte-comparable with one written
  // before studies existed. Same rule as deletedAt and relatedQuestions above.
  const studiesByUuid = new Map<string, Study>();
  for (const r of studyRows ?? []) {
    if (!r.client_id) return null;
    const project = projectsByUuid.get(r.project_id);
    if (!project) return null;
    const study: Study = {
      id: r.client_id,
      title: r.title,
      status: r.status as StudyStatus,
      description: r.description,
      design: r.design,
      ...(r.target_session_minutes != null
        ? { targetSessionMinutes: Number(r.target_session_minutes) }
        : {}),
      ...provenanceField(r.provenance),
      linkedQuestions: [],
      hypotheses: [],
      decisions: [],
      ...meetingsField(r.meetings),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
    (project.studies ??= []).push(study);
    studiesByUuid.set(r.id, study);
  }

  for (const r of hypothesisRows ?? []) {
    if (!r.client_id) return null;
    const study = studiesByUuid.get(r.study_id);
    if (!study) return null;
    study.hypotheses.push({
      id: r.client_id,
      label: r.label,
      statement: r.statement,
      status: r.status as HypothesisStatus,
      supersededBy: r.superseded_by_client_id ?? null,
      questionId: r.question_client_id ?? null,
      ...provenanceField(r.provenance),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    });
  }

  for (const r of decisionRows ?? []) {
    if (!r.client_id) return null;
    const study = studiesByUuid.get(r.study_id);
    if (!study) return null;
    study.decisions.push({
      id: r.client_id,
      decision: r.decision,
      alternativesRejected: r.alternatives_rejected,
      rationale: r.rationale,
      status: r.status as DecisionStatus,
      supersededBy: r.superseded_by_client_id ?? null,
      hypothesisId: r.hypothesis_client_id ?? null,
      ...(r.design_item_client_id ? { designItemId: r.design_item_client_id } : {}),
      ...provenanceField(r.provenance),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    });
  }

  // Design items. Omitted rather than [] when a study has none — see
  // Study.designItems.
  for (const r of designItemRows ?? []) {
    if (!r.client_id) return null;
    const study = studiesByUuid.get(r.study_id);
    if (!study) return null;
    const kind = r.kind as DesignItemKind;
    (study.designItems ??= []).push({
      id: r.client_id,
      kind,
      fields: normalizeDesignFields(kind, r.fields),
      status: r.status as DesignItemStatus,
      supersededBy: r.superseded_by_client_id ?? null,
      ...provenanceField(r.provenance),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    });
  }

  // Thoughts. Omitted rather than [] when a project has none — see Project.thoughts.
  const thoughtsByUuid = new Map<string, Thought>();
  for (const r of thoughtRows ?? []) {
    if (!r.client_id) return null;
    const project = projectsByUuid.get(r.project_id);
    if (!project) return null;
    const thought: Thought = {
      id: r.client_id,
      text: r.text,
      ...provenanceField(r.provenance),
      articleIds: [],
      questionIds: [],
      studyId: r.study_client_id ?? null,
      ...sectionField(r.section, r.study_client_id),
      ...(r.pending === true ? { pending: true as const } : {}),
      ...kindFields(r.kind, r.from_excerpt_id),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
    (project.thoughts ??= []).push(thought);
    thoughtsByUuid.set(r.id, thought);
  }
  for (const r of thoughtArticleRows ?? []) {
    const t = thoughtsByUuid.get(r.thought_id);
    if (!t || !r.article_client_id) return null;
    t.articleIds.push(r.article_client_id);
  }
  for (const r of thoughtQuestionRows ?? []) {
    const t = thoughtsByUuid.get(r.thought_id);
    if (!t || !r.question_client_id) return null;
    t.questionIds.push(r.question_client_id);
  }

  for (const r of studyQuestionRows ?? []) {
    const study = studiesByUuid.get(r.study_id);
    if (!study || !r.question_client_id) return null;
    study.linkedQuestions.push(r.question_client_id);
  }

  // Connections. Omitted rather than [] when a project has none — see
  // Project.connections. Endpoints are stored as client ids, so they read
  // straight back.
  for (const r of connectionRows ?? []) {
    if (!r.client_id) return null;
    const project = projectsByUuid.get(r.project_id);
    if (!project) return null;
    (project.connections ??= []).push({
      id: r.client_id,
      fromType: r.from_type as ConnectionNodeType,
      fromId: r.from_id,
      toType: r.to_type as ConnectionNodeType,
      toId: r.to_id,
      relation: r.relation as ConnectionRelation,
      because: r.because,
      createdAt: iso(r.created_at),
    });
  }

  // The preferences column is a single JSONB envelope holding both display
  // preferences and remembered view state. Absent (or written before the column
  // existed) means "no preferences yet" — the app applies its defaults.
  const prefEnvelope = (settings.preferences ?? null) as {
    preferences?: unknown;
    viewState?: unknown;
  } | null;

  return {
    version: 4,
    projects,
    activeProjectId: settings.active_project_client_id ?? '',
    lastModified: settings.last_modified,
    ...(prefEnvelope?.preferences
      ? { preferences: prefEnvelope.preferences as AppUserData['preferences'] }
      : {}),
    ...(prefEnvelope?.viewState
      ? { viewState: prefEnvelope.viewState as AppUserData['viewState'] }
      : {}),
  };
}

function normTags(v: unknown): string[] {
  const out: string[] = [];
  for (const raw of arr(v)) {
    const name = String(raw ?? '').trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

function dedup(values: string[]): string[] {
  return [...new Set(values)];
}

/** An excerpt page is a positive integer; anything else is stored as no page. */
export function isPage(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/** Mirrors the decomposer's strOrNull — '' and non-strings both store as NULL. */
function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/**
 * Applies the decomposer's normalizations to a raw blob so it can be compared
 * field-for-field against `assembleAppUserData` output: defaulted fields filled
 * in, invalid enum values coerced, tags trimmed/deduped, and references to
 * unknown questions/themes dropped — exactly what one decompose → recompose
 * round trip produces. Returns null when the blob isn't v4 (the relational
 * schema only represents v4).
 *
 * Mirrors the decomposer's sequential idMap: a reference is "known" only if
 * its target appears in the same or an earlier project.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function canonicalizeBlob(blob: any): AppUserData | null {
  if (!blob || blob.version !== 4 || !Array.isArray(blob.projects)) return null;
  if (typeof blob.lastModified !== 'string' || !blob.lastModified) return null;

  const knownProjects = new Set<string>();
  const knownThemes = new Set<string>();
  const knownQuestions = new Set<string>();
  const knownHypotheses = new Set<string>();
  const knownDecisions = new Set<string>();
  // Thought links are kept when the target is anywhere in the blob — the
  // decomposer writes thoughts after every project, so every one of them
  // exists by then (see writeThoughtChildren).
  type Ided = { id?: unknown };
  type BlobProject = { library?: unknown; themes?: unknown; studies?: unknown };
  const blobProjects = blob.projects as BlobProject[];
  const allArticles = new Set<unknown>(blobProjects.flatMap((p) => arr<Ided>(p.library).map((a) => a.id)));
  const allQuestions = new Set<unknown>(
    blobProjects.flatMap((p) =>
      arr<{ questions?: unknown }>(p.themes).flatMap((t) => arr<Ided>(t.questions).map((q) => q.id)),
    ),
  );
  const allStudies = new Set<unknown>(blobProjects.flatMap((p) => arr<Ided>(p.studies).map((s) => s.id)));
  // questionId -> the project whose themes own it (where recompose attaches user data)
  const questionOwner = new Map<string, Project>();

  const projects: Project[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const p of blob.projects as any[]) {
    knownProjects.add(p.id);
    const project: Project = {
      id: p.id,
      name: p.name ?? 'Untitled',
      description: p.description ?? '',
      icon: p.icon ?? 'brain',
      color: p.color ?? '#7B61FF',
      createdAt: p.createdAt,
      themes: [],
      questions: {},
      journal: [],
      library: [],
      // Must match assembleAppUserData's shape exactly, or every soft delete
      // would register as drift between the blob and the relational tables.
      ...(p.deletedAt ? { deletedAt: p.deletedAt } : {}),
    };
    projects.push(project);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const t of arr<any>(p.themes)) {
      knownThemes.add(t.id);
      const theme: ResearchTheme = {
        id: t.id,
        theme: t.theme ?? t.name ?? 'Untitled theme',
        color: t.color ?? '#7B61FF',
        icon: t.icon ?? 'circle',
        description: t.description ?? '',
        questions: [],
        ...(t.deletedAt ? { deletedAt: t.deletedAt } : {}),
      };
      project.themes.push(theme);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const q of arr<any>(t.questions)) {
        knownQuestions.add(q.id);
        questionOwner.set(q.id, project);
        theme.questions.push({
          id: q.id,
          q: q.q ?? q.text ?? '',
          why: q.why ?? '',
          appImplication: q.appImplication ?? '',
          tags: arr<string>(q.tags),
          sources: arr(q.sources),
          ...provenanceField(q.provenance),
          // Carried raw here and filtered below — a related question can live
          // in a later theme, so knownQuestions is not complete yet.
          ...(Array.isArray(q.relatedQuestions)
            ? { relatedQuestions: q.relatedQuestions }
            : {}),
        });
      }
    }

    // Now that every question in this project is known, drop self-links and
    // ids that point at nothing, matching what the decomposer actually stores.
    // An array that empties out is removed, since the recomposer omits the
    // field rather than emitting [].
    for (const theme of project.themes) {
      for (const question of theme.questions) {
        if (!question.relatedQuestions) continue;
        const kept = dedup(
          question.relatedQuestions.filter(
            (id) => id !== question.id && knownQuestions.has(id),
          ),
        );
        if (kept.length > 0) question.relatedQuestions = kept;
        else delete question.relatedQuestions;
      }
    }

    const questionUserDataObj =
      p.questions && typeof p.questions === 'object' ? p.questions : {};
    for (const [qid, ud] of Object.entries(questionUserDataObj)) {
      const owner = questionOwner.get(qid);
      if (!owner) continue; // user data for a deleted/unknown question — decomposer drops it
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const u: any = ud;
      const entry: QuestionUserData = {
        status: QUESTION_STATUSES.has(u?.status) ? u.status : 'not_started',
        starred: !!u?.starred,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        notes: arr<any>(u?.notes).map((n) => ({
          id: n.id,
          content: n.content ?? '',
          createdAt: n.createdAt,
          updatedAt: n.updatedAt ?? n.createdAt,
        })),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        userSources: arr<any>(u?.userSources).map((s) => ({
          id: s.id,
          text: s.text ?? '',
          doi: s.doi ?? null,
          url: s.url ?? null,
          notes: s.notes ?? '',
          addedAt: s.addedAt,
        })),
        searchPhrases: arr<string>(u?.searchPhrases),
      };
      owner.questions[qid] = entry;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const a of arr<any>(p.library)) {
      project.library.push({
        id: a.id,
        title: a.title ?? 'Untitled',
        authors: arr<string>(a.authors),
        year: typeof a.year === 'number' ? a.year : null,
        journal: a.journal ?? null,
        doi: a.doi ?? null,
        url: a.url ?? null,
        abstract: a.abstract ?? null,
        notes: a.notes ?? '',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        excerpts: arr<any>(a.excerpts).map((ex) => ({
          id: ex.id,
          quote: ex.quote ?? '',
          comment: ex.comment ?? '',
          createdAt: ex.createdAt,
          source: EXCERPT_SOURCES.has(ex.source) ? ex.source : 'manual',
          ...(isPage(ex.page) ? { page: ex.page } : {}),
          ...provenanceField(ex.provenance),
          ...contextFields(ex.contextBefore, ex.contextAfter),
          ...reactionField(ex.reaction),
        })),
        linkedQuestions: dedup(arr<string>(a.linkedQuestions).filter((q) => knownQuestions.has(q))),
        // Legacy 'key-source' is not in ARTICLE_STATUSES, so it lands on
        // 'to-read' here and the flag is set below — the decomposer's mapping.
        status: ARTICLE_STATUSES.has(a.status) ? a.status : 'to-read',
        ...(a.keySource === true || a.status === 'key-source' ? { keySource: true as const } : {}),
        tags: normTags(a.tags),
        aiSummary: a.aiSummary ?? null,
        ...(a.aiSummary && SUMMARY_SOURCES.has(a.aiSummarySource) ? { aiSummarySource: a.aiSummarySource } : {}),
        isOpenAccess: !!a.isOpenAccess,
        ...(typeof a.pdfKey === 'string' && a.pdfKey ? { pdfKey: a.pdfKey } : {}),
        ...(typeof a.openAlexId === 'string' && a.openAlexId ? { openAlexId: a.openAlexId } : {}),
        unpaywallUrl: a.unpaywallUrl ?? null,
        unpaywallCheckedAt: a.unpaywallCheckedAt ?? null,
        ...articleSourceField(a.source),
        ...gistFields(a.gist, a.gistProvenance),
        savedAt: a.savedAt,
        updatedAt: a.updatedAt ?? a.savedAt,
      });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const j of arr<any>(p.journal)) {
      project.journal.push({
        id: j.id,
        content: j.content ?? '',
        createdAt: j.createdAt,
        updatedAt: j.updatedAt ?? j.createdAt,
        questionId: j.questionId && knownQuestions.has(j.questionId) ? j.questionId : null,
        themeId: j.themeId && knownThemes.has(j.themeId) ? j.themeId : null,
        tags: normTags(j.tags),
      });
    }

    // Studies. Two passes for the same reason the decomposer needs two: a
    // supersededBy pointer runs forward up the chain (v1 -> v2 -> v3), so the
    // target is usually later in the array and isn't known yet on pass one.
    const studies: Study[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const st of arr<any>(p.studies)) {
      // Same rules as writeStudyChildren / writeSupersededBy: only well-formed
      // items are written, and a revision pointer or a decision's design item
      // must name an item on this same study.
      const items = arr<unknown>(st.designItems).filter(isWellFormedDesignItem);
      const ownItems = new Set<unknown>(items.map((d) => d.id));
      const designItems: DesignItem[] = items.map((d) => ({
        id: d.id,
        kind: d.kind,
        fields: normalizeDesignFields(d.kind, d.fields),
        status: isDesignItemStatus(d.status) ? d.status : 'open',
        supersededBy:
          d.supersededBy && d.supersededBy !== d.id && ownItems.has(d.supersededBy) ? d.supersededBy : null,
        ...provenanceField(d.provenance),
        createdAt: d.createdAt,
        updatedAt: d.updatedAt ?? d.createdAt,
      }));

      const study: Study = {
        id: st.id,
        title: st.title ?? 'Untitled study',
        status: (STUDY_STATUSES.has(st.status) ? st.status : 'planned') as StudyStatus,
        description: st.description ?? '',
        design: st.design ?? '',
        ...(isSessionMinutes(st.targetSessionMinutes) ? { targetSessionMinutes: st.targetSessionMinutes } : {}),
        ...provenanceField(st.provenance),
        linkedQuestions: dedup(
          arr<string>(st.linkedQuestions).filter((q) => knownQuestions.has(q)),
        ),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        hypotheses: arr<any>(st.hypotheses).map((h) => {
          knownHypotheses.add(h.id);
          return {
            id: h.id,
            label: strOrNull(h.label),
            statement: h.statement ?? '',
            status: (HYPOTHESIS_STATUSES.has(h.status)
              ? h.status
              : 'active') as HypothesisStatus,
            // Filtered on pass two.
            supersededBy: strOrNull(h.supersededBy),
            questionId:
              h.questionId && knownQuestions.has(h.questionId) ? h.questionId : null,
            ...provenanceField(h.provenance),
            createdAt: h.createdAt,
            updatedAt: h.updatedAt ?? h.createdAt,
          } satisfies Hypothesis;
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        decisions: arr<any>(st.decisions).map((d) => {
          knownDecisions.add(d.id);
          return {
            id: d.id,
            decision: d.decision ?? '',
            alternativesRejected: strOrNull(d.alternativesRejected),
            rationale: strOrNull(d.rationale),
            status: (DECISION_STATUSES.has(d.status) ? d.status : 'open') as DecisionStatus,
            supersededBy: strOrNull(d.supersededBy),
            // Hypotheses are inserted before decisions, so this resolves on pass one.
            hypothesisId:
              d.hypothesisId && knownHypotheses.has(d.hypothesisId) ? d.hypothesisId : null,
            ...(ownItems.has(d.designItemId) ? { designItemId: d.designItemId as string } : {}),
            ...provenanceField(d.provenance),
            createdAt: d.createdAt,
            updatedAt: d.updatedAt ?? d.createdAt,
          } satisfies Decision;
        }),
        ...(designItems.length > 0 ? { designItems } : {}),
        ...meetingsField(st.meetings),
        createdAt: st.createdAt,
        updatedAt: st.updatedAt ?? st.createdAt,
      };
      studies.push(study);
    }

    // Pass two: drop self-pointers and pointers at ids that don't exist —
    // exactly what the decomposer's UPDATE pass skips.
    for (const study of studies) {
      for (const h of study.hypotheses) {
        if (h.supersededBy === h.id || !knownHypotheses.has(h.supersededBy ?? '')) {
          h.supersededBy = null;
        }
      }
      for (const d of study.decisions) {
        if (d.supersededBy === d.id || !knownDecisions.has(d.supersededBy ?? '')) {
          d.supersededBy = null;
        }
      }
    }

    // Omitted rather than [] when empty — see Project.studies.
    if (studies.length > 0) project.studies = studies;

    // Same rules as the decomposer: only well-formed connections are written,
    // in that order, so only they round-trip.
    const connections: Connection[] = arr<unknown>(p.connections)
      .filter(isWellFormedConnection)
      .map((c) => ({
        id: c.id,
        fromType: c.fromType,
        fromId: c.fromId,
        toType: c.toType,
        toId: c.toId,
        relation: c.relation,
        because: c.because ?? '',
        createdAt: c.createdAt,
      }));
    if (connections.length > 0) project.connections = connections;

    const thoughts: Thought[] = arr<unknown>(p.thoughts)
      .filter(isWellFormedThought)
      .map((t) => ({
        id: t.id,
        text: t.text ?? '',
        ...provenanceField(t.provenance),
        articleIds: dedup(arr<string>(t.articleIds).filter((id) => allArticles.has(id))),
        questionIds: dedup(arr<string>(t.questionIds).filter((id) => allQuestions.has(id))),
        studyId: t.studyId && allStudies.has(t.studyId) ? t.studyId : null,
        ...sectionField(t.section, t.studyId && allStudies.has(t.studyId)),
        ...(t.pending === true ? { pending: true as const } : {}),
        ...kindFields(t.kind, t.fromExcerptId),
        createdAt: t.createdAt,
        updatedAt: t.updatedAt ?? t.createdAt,
      }));
    if (thoughts.length > 0) project.thoughts = thoughts;
  }

  return {
    version: 4,
    projects,
    activeProjectId: knownProjects.has(blob.activeProjectId) ? blob.activeProjectId : '',
    lastModified: blob.lastModified,
    ...(blob.preferences ? { preferences: blob.preferences } : {}),
    ...(blob.viewState ? { viewState: blob.viewState } : {}),
  };
}

function show(v: unknown): string {
  const s = JSON.stringify(v) ?? 'undefined';
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

function isEmptyish(v: unknown): boolean {
  return v === null || v === undefined || (Array.isArray(v) && v.length === 0);
}

/**
 * Deep-compares the canonicalized blob against the recomposed data and returns
 * the path of the first difference, or null when they match.
 *
 * null, undefined, missing keys, and empty arrays are treated as equivalent —
 * the client reads all of these identically (`??`, optional fields), and the
 * relational round trip can't distinguish them.
 */
export function findFirstDiff(expected: unknown, actual: unknown, path = '$'): string | null {
  if (isEmptyish(expected) && isEmptyish(actual)) return null;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      return `${path}.length (${expected.length} vs ${actual.length})`;
    }
    for (let i = 0; i < expected.length; i++) {
      const d = findFirstDiff(expected[i], actual[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (
    expected && actual &&
    typeof expected === 'object' && typeof actual === 'object' &&
    !Array.isArray(expected) && !Array.isArray(actual)
  ) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const k of keys) {
      const d = findFirstDiff(
        (expected as Record<string, unknown>)[k],
        (actual as Record<string, unknown>)[k],
        `${path}.${k}`,
      );
      if (d) return d;
    }
    return null;
  }
  return Object.is(expected, actual) ? null : `${path} (${show(expected)} vs ${show(actual)})`;
}
