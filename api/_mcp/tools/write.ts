import { pruneThoughtLinksTo } from '../../_thoughts.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readData, writeData, getActiveProject, type McpContext, liveThemes, normalizeTags } from '../store.js';
import type { ArticleStatus, QuestionStatus } from '../../../src/types/index.js';
import { ok, err, notFound } from '../envelope.js';
import { FIELD_DISCIPLINE } from '../field-discipline.js';
import { pruneConnectionsTo, startQuestion } from '../../_connections.js';
import {
  findMetadataMatch,
  openAlexIdField,
  PROVIDER_NAMES,
  fillEmptyFields,
  UNVERIFIED_METADATA_TAG,
  type ArticleMetadata,
} from '../../_enrich.js';
import { lookupOpenAccess, type OpenAccessInfo } from '../../_scholar.js';

/**
 * Question field descriptions, shared by journal_add_question and
 * journal_update_question so the two cannot drift into describing the same
 * field differently.
 *
 * `why` is the field that historically collected everything — study designs,
 * deferral rationale, feasibility notes — so it names its non-job explicitly.
 */
const QUESTION_FIELD = {
  q: 'The research question itself, phrased as a question. One sentence.',
  why:
    'Why this question matters to the research program: what is at stake in the answer, and ' +
    'what would change if it went one way rather than the other. Aim for two to four ' +
    'sentences. NOT how you would study it, what design it implies, whether it is being ' +
    'pursued now, or its history — all of that goes in a note.',
  appImplication:
    'How the answer would apply in practice. Not a restatement of `why` in other words.',
  addNote:
    'Appends a note. This is where everything else goes: design reasoning, deferral rationale, ' +
    'findings, second thoughts, what changed your mind. No length target — notes are the ' +
    'long-form field the short ones defer to.',
  provenance:
    "Who the question ORIGINATED with — not who wrote it down. 'nae', 'coru', 'convergent' " +
    "(both arrived at it independently) or 'external' (a paper, a professor, a conversation " +
    'elsewhere). Separate from evidence-type tags like from-experience: a question Coru wrote ' +
    'can still be grounded in something Nae noticed. Leave unset when you do not know.',
} as const;

const PROVENANCE = z.enum(['nae', 'coru', 'convergent', 'external']);

/** Matches GIST_MAX in api/excerpts.ts: a sentence or two, not a summary. */
const GIST_MAX = 1000;
const GIST_FIELD =
  'What the paper argued, in a sentence or two, in Nae\'s own framing: the thing she will want ' +
  'to remember months from now. Not the abstract and not a summary. NEVER set a gist Nae has ' +
  'not okayed in this conversation: draft it in chat, let her approve or reword it, then save ' +
  'the version she agreed to.';
const GIST_ORIGIN =
  "Required with a gist. Who the gist's wording came from: 'coru' when Nae okayed your draft " +
  "as written, 'nae' when she wrote or reworded it, 'convergent' when you both landed on it.";

/**
 * A gist as the tools store it: trimmed, within GIST_MAX, and always with an
 * origin, because the reader shows who the words came from. Returns an error
 * message instead when the input cannot be saved.
 */
const checkGist = (
  gist: string,
  gistProvenance: z.infer<typeof PROVENANCE> | undefined,
): { gist: string; gistProvenance: z.infer<typeof PROVENANCE> } | string => {
  const trimmed = gist.trim();
  if (!trimmed) return 'gist is empty. To clear a gist, pass null to journal_update_article.';
  if (trimmed.length > GIST_MAX) return `gist is limited to ${GIST_MAX} characters: a sentence or two.`;
  if (!gistProvenance) return "gistProvenance is required with a gist: 'coru' if Nae okayed your draft, 'nae' if she reworded it.";
  return { gist: trimmed, gistProvenance };
};
const EXCERPT_ORIGIN =
  "Who the COMMENT came from — not who typed it: 'nae', 'coru', 'convergent' (both, independently) " +
  "or 'external'. When unset the app shows Nae, except for excerpts added through the MCP, which " +
  'show "Origin not recorded" — so set it when you add a comment that is your idea or that Nae ' +
  'kept from your suggestion. NEVER set a comment Nae has not okayed in this conversation: ' +
  "it is her margin note. When you helped her find the words, use 'coru' if she kept your " +
  "wording and 'nae' if she changed it.";

/**
 * Theme icons the app can draw — mirrors iconOptions in ManageThemesView.
 * Icon.tsx renders nothing for an unknown name, and this used to be a free
 * string defaulting to 'book', which isn't an icon: themes created that way
 * show a blank where the icon should be.
 */
const THEME_ICONS = [
  'zap', 'orbit', 'brain', 'flame', 'cpu', 'book-open',
  'search', 'lightbulb', 'star', 'clipboard', 'notebook',
] as const;

/**
 * Article tags the way the app stores them: trimmed, lowercased, de-duplicated
 * (ArticleDetailView's addTag). Tag names are a uniqueness key in the `tags`
 * table, so "Foil" from the MCP and "foil" from the app would be two rows.
 */
const normalizeArticleTags = (tags: string[]): string[] =>
  normalizeTags(tags.map((t) => t.toLowerCase()));

/** Case- and whitespace-insensitive quote key, matching the app's duplicate check. */
const normalizeQuote = (q: string): string => q.toLowerCase().replace(/\s+/g, ' ').trim();

export function registerWriteTools(server: McpServer, ctx: McpContext): void {
  // --- journal_add_article ---
  server.registerTool(
    'journal_add_article',
    {
      title: 'Add Article to Library',
      description:
        'Creates a new article in the library — a paper someone else wrote. Returns the new ' +
        'article ID. Before saving, it looks the article up: by DOI if you give one, otherwise ' +
        'by title plus lead author, in OpenAlex and then Crossref. A confident match fills any ' +
        'metadata field you LEFT EMPTY and sets `source` to the provider; fields you pass are ' +
        'never overwritten. With no confident match the article is saved as given, `source` is ' +
        "'manual', and it is tagged 'unverified-metadata'. A DOI is not required — book " +
        'chapters and older papers without one are still addable. The result says which fields ' +
        'came from the lookup, so check it rather than assuming. Give real author names when ' +
        'you have them: the lead author is what confirms a title match. ' +
        FIELD_DISCIPLINE,
      inputSchema: z.object({
        title: z.string().min(1).describe('Article title'),
        authors: z
          .array(z.string())
          .optional()
          .describe('List of author names. Omit to let the lookup fill them.'),
        year: z.number().nullable().optional().describe('Publication year'),
        journal: z.string().nullable().optional().describe('Journal or venue name'),
        doi: z.string().nullable().optional().describe('DOI identifier, if known'),
        url: z.string().nullable().optional().describe('URL to the article'),
        abstract: z
          .string()
          .nullable()
          .optional()
          .describe(
            "The paper's own abstract, or a neutral summary of what the paper found. NOT your " +
              'reason for saving it, what it means for your project, or instructions to ' +
              'future-you. If you are writing "cite this as", "use this for", "the foil", or ' +
              '"do not", you are writing a note — use journal_add_note instead.',
          ),
        status: z
          .enum(['to-read', 'reading', 'done'])
          .default('to-read')
          .describe('Reading progress'),
        keySource: z
          .boolean()
          .default(false)
          .describe(
            'Mark it as a key source. Independent of status — an article can be Reading and a ' +
              'key source at once.',
          ),
        tags: z
          .array(z.string())
          .default([])
          .describe(
            'Topical and functional labels. Functional tags are legitimate and useful — foil, ' +
              'useful-null, metadata-incomplete, key-source-candidate. A tag is the right home ' +
              'for a one-word judgement that would otherwise end up in the abstract.',
          ),
        isOpenAccess: z.boolean().default(false).describe('Whether the article is open access'),
        gist: z.string().optional().describe(GIST_FIELD),
        gistProvenance: PROVENANCE.optional().describe(GIST_ORIGIN),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ title, authors, year, journal, doi, url, abstract, status, keySource, tags, isOpenAccess, gist, gistProvenance }) => {
      if (gistProvenance !== undefined && gist === undefined) {
        return err('gistProvenance was sent without a gist.');
      }
      const checkedGist = gist === undefined ? null : checkGist(gist, gistProvenance);
      if (typeof checkedGist === 'string') return err(checkedGist);

      const given: ArticleMetadata = {
        authors: authors ?? [],
        year: year ?? null,
        journal: journal ?? null,
        doi: doi ?? null,
        url: url ?? null,
        abstract: abstract ?? null,
        isOpenAccess: isOpenAccess ?? false,
      };

      // Look up BEFORE reading the blob. The lookup can take seconds, and the
      // write is refused if anything else lands between the read and the write,
      // so network time must not sit inside that window.
      const { match, notes } = await findMetadataMatch({
        title,
        authors: given.authors,
        doi: given.doi,
      });
      const { metadata, filled } = match
        ? fillEmptyFields(given, match, isOpenAccess !== undefined)
        : { metadata: given, filled: [] as Array<keyof ArticleMetadata> };
      const finalTags =
        match || tags.includes(UNVERIFIED_METADATA_TAG) ? tags : [...tags, UNVERIFIED_METADATA_TAG];

      // Open access comes from OpenAlex, whose data is Unpaywall's. An OpenAlex
      // match already carries it; anything else with a DOI gets one lookup,
      // still before the read. A caller's explicit isOpenAccess wins.
      let openAccess: OpenAccessInfo | null = null;
      let openAccessChecked = false;
      if (match?.provider === 'openalex' && match.paper.externalIds?.DOI) {
        openAccess = {
          isOpenAccess: match.paper.isOpenAccess,
          url: match.paper.isOpenAccess ? match.paper.oaUrl : null,
        };
        openAccessChecked = true;
      } else if (metadata.doi) {
        try {
          openAccess = await lookupOpenAccess(metadata.doi);
          openAccessChecked = true;
        } catch (lookupErr) {
          notes.push(
            `open access lookup failed: ${lookupErr instanceof Error ? lookupErr.message : String(lookupErr)}`,
          );
        }
      }

      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const now = new Date().toISOString();

      const article = {
        id: randomUUID(),
        title,
        ...metadata,
        ...(openAccess && isOpenAccess === undefined ? { isOpenAccess: openAccess.isOpenAccess } : {}),
        unpaywallUrl: openAccess?.url ?? null,
        unpaywallCheckedAt: openAccessChecked ? now : null,
        notes: '',
        excerpts: [],
        linkedQuestions: [],
        status: status as ArticleStatus,
        ...(keySource ? { keySource: true as const } : {}),
        tags: finalTags,
        aiSummary: null,
        ...(checkedGist ?? {}),
        source: match ? match.provider : ('manual' as const),
        ...openAlexIdField(match),
        savedAt: now,
        updatedAt: now,
      };

      project.library.push(article);
      await writeData(ctx.userId, data);

      const how = {
        doi: 'DOI',
        'title-and-author': 'title and author',
        'title-only': 'title alone (no authors were given)',
      } as const;
      const lookupReport = match
        ? `Matched in ${PROVIDER_NAMES[match.provider]} by ${how[match.via]}: "${match.paper.title}"` +
          `${match.paper.year ? ` (${match.paper.year})` : ''}.\n` +
          (filled.length > 0
            ? `Filled from the lookup: ${filled.join(', ')}` +
              `${match.abstractFrom ? ` (abstract from ${PROVIDER_NAMES[match.abstractFrom]})` : ''}. ` +
              'Everything else is as you gave it.'
            : 'Every field the lookup could fill was already given, so nothing was changed.')
        : 'No confident match in OpenAlex or Crossref, so the metadata is exactly as given and ' +
          `the article is tagged "${UNVERIFIED_METADATA_TAG}".`;

      return ok(
        project,
        `Added article "${title}" (ID: ${article.id}) to library with status "${status}"` +
          `${checkedGist ? `, with a gist from ${checkedGist.gistProvenance}` : ''}.\n\n` +
          lookupReport +
          (notes.length > 0 ? `\n\nLookup notes:\n${notes.map((n) => `- ${n}`).join('\n')}` : ''),
        {
          articleId: article.id,
          source: article.source,
          matched: !!match,
          via: match?.via ?? null,
          filledFields: filled,
          lookupNotes: notes,
        },
      );
    }
  );

  // --- journal_update_article ---
  server.registerTool(
    'journal_update_article',
    {
      title: 'Update Article',
      description:
        'Updates fields on an existing article. Only provided fields are changed — ' +
        'omitted fields are left as-is. Use this to change status, fix metadata, update abstract, ' +
        'set the gist, etc. ' +
        FIELD_DISCIPLINE,
      inputSchema: z.object({
        id: z.string().describe('The article ID to update'),
        title: z.string().optional().describe('New title'),
        authors: z.array(z.string()).optional().describe('New authors list'),
        year: z.number().nullable().optional().describe('New publication year'),
        journal: z.string().nullable().optional().describe('New journal/venue name'),
        doi: z.string().nullable().optional().describe('New DOI'),
        url: z.string().nullable().optional().describe('New URL'),
        abstract: z
          .string()
          .nullable()
          .optional()
          .describe(
            "The paper's own abstract, or a neutral summary of what it found. Your reading of " +
              'the paper is not an abstract — that goes in notes.',
          ),
        status: z
          .enum(['to-read', 'reading', 'done'])
          .optional()
          .describe('New reading progress'),
        keySource: z
          .boolean()
          .optional()
          .describe('true to mark as a key source, false to unmark. Independent of status.'),
        tags: z
          .array(z.string())
          .optional()
          .describe(
            'New tags array (replaces existing). Topical and functional labels — foil, ' +
              'useful-null, metadata-incomplete.',
          ),
        notes: z
          .string()
          .optional()
          .describe(
            'REPLACES the entire notes field. The editorial layer: why the article is in the ' +
              'library, how it will be used, what to watch for, what is wrong with it. ' +
              'Long-form is fine here. To append instead of replacing, use journal_add_note.',
          ),
        isOpenAccess: z.boolean().optional().describe('Update open access flag'),
        gist: z.string().nullable().optional().describe(`${GIST_FIELD} Pass null to clear it.`),
        gistProvenance: PROVENANCE.optional().describe(GIST_ORIGIN),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ id, gist, gistProvenance, ...updates }) => {
      if (gistProvenance !== undefined && !gist) {
        return err('gistProvenance is only accepted alongside a non-empty gist.');
      }
      const checkedGist = typeof gist === 'string' ? checkGist(gist, gistProvenance) : null;
      if (typeof checkedGist === 'string') return err(checkedGist);

      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const article = project.library.find((a) => a.id === id);

      if (!article) return notFound('Article', id, project);

      const changed: string[] = [];
      // The gist and its origin travel together: both set, or both absent.
      if (checkedGist) {
        article.gist = checkedGist.gist;
        article.gistProvenance = checkedGist.gistProvenance;
        changed.push(`gist (from ${checkedGist.gistProvenance})`);
      } else if (gist === null) {
        delete article.gist;
        delete article.gistProvenance;
        changed.push('gist cleared');
      }
      for (const [key, value] of Object.entries(updates)) {
        if (value === undefined) continue;
        if (key === 'keySource') {
          // Present only when true — false removes the key, which keeps the
          // blob byte-comparable with the relational round trip.
          if (value) article.keySource = true;
          else delete article.keySource;
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (article as any)[key] = key === 'tags' ? normalizeArticleTags(value as string[]) : value;
        }
        changed.push(key);
      }

      if (changed.length === 0) {
        return ok(project, `No fields provided to update.`, { changed: [] });
      }

      article.updatedAt = new Date().toISOString();
      await writeData(ctx.userId, data);

      return ok(
        project,
        `Updated "${article.title}" — changed: ${changed.join(', ')}.`,
        { changed },
      );
    }
  );

  // --- journal_delete_article ---
  server.registerTool(
    'journal_delete_article',
    {
      title: 'Delete Article',
      description:
        'Permanently removes an article from the library by ID. This is irreversible.',
      inputSchema: z.object({
        id: z.string().describe('The article ID to delete'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ id }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const index = project.library.findIndex((a) => a.id === id);

      if (index === -1) return notFound('Article', id, project);

      const title = project.library[index].title;
      const [gone] = project.library.splice(index, 1);
      // Its excerpts go with it, so their connections do too.
      pruneConnectionsTo(project, new Set([id, ...gone.excerpts.map((e) => e.id)]));
      pruneThoughtLinksTo(project, new Set([id]));
      await writeData(ctx.userId, data);

      return ok(project, `Deleted article "${title}" (${id}).`, { deletedId: id });
    }
  );

  // --- journal_delete_excerpt ---
  server.registerTool(
    'journal_delete_excerpt',
    {
      title: 'Delete Excerpt',
      description:
        'Removes a specific excerpt from an article by excerpt ID. This is irreversible.',
      inputSchema: z.object({
        articleId: z.string().describe('The article ID containing the excerpt'),
        excerptId: z.string().describe('The excerpt ID to delete'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ articleId, excerptId }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const article = project.library.find((a) => a.id === articleId);

      if (!article) return notFound('Article', articleId, project);

      const excerptIndex = article.excerpts.findIndex((e) => e.id === excerptId);
      if (excerptIndex === -1) return notFound('Excerpt', excerptId, project);

      const quote = article.excerpts[excerptIndex].quote;
      article.excerpts.splice(excerptIndex, 1);
      article.updatedAt = new Date().toISOString();
      pruneConnectionsTo(project, new Set([excerptId]));
      await writeData(ctx.userId, data);

      return ok(
        project,
        `Deleted excerpt from "${article.title}":\n\n> ${quote.substring(0, 100)}${quote.length > 100 ? '...' : ''}`,
        { deletedExcerptId: excerptId },
      );
    }
  );

  // --- journal_update_question ---
  server.registerTool(
    'journal_update_question',
    {
      title: 'Update Question',
      description:
        'Updates a research question. Handles both the question itself (text, why ' +
        'it matters, tags) and its user data (status, starred state, appended notes). ' +
        'Only provided fields change. Creates the user data entry if none exists yet. ' +
        'To edit or remove an existing note, use journal_update_question_note / ' +
        'journal_delete_question_note — addNote only ever appends. ' +
        FIELD_DISCIPLINE,
      inputSchema: z.object({
        questionId: z.string().describe('The research question ID'),
        q: z.string().min(1).optional().describe(QUESTION_FIELD.q),
        why: z.string().optional().describe(QUESTION_FIELD.why),
        appImplication: z.string().optional().describe(QUESTION_FIELD.appImplication),
        tags: z
          .array(z.string())
          .optional()
          .describe('Replacement tags array (replaces existing)'),
        status: z
          .enum(['not_started', 'exploring', 'has_findings', 'concluded'])
          .optional()
          .describe('New question status'),
        starred: z.boolean().optional().describe('Set starred state'),
        addNote: z.string().optional().describe(QUESTION_FIELD.addNote),
        searchPhrases: z
          .array(z.string())
          .optional()
          .describe(
            'Replacement list of suggested search phrases for finding literature on this ' +
              'question (replaces existing). These are the phrases the app shows as one-click ' +
              'searches on the question page.',
          ),
        provenance: PROVENANCE.nullable()
          .optional()
          .describe(`${QUESTION_FIELD.provenance} Pass null to clear.`),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ questionId, q, why, appImplication, tags, status, starred, addNote, searchPhrases, provenance }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      // The question object and its user data live in different places: the
      // question in theme.questions, the user data in project.questions keyed
      // by id. Editing text needs the former, status/notes the latter.
      const question = liveThemes(project)
        .flatMap((t) => t.questions)
        .find((qq) => qq.id === questionId);
      if (!question) return notFound('Question', questionId, project);

      if (!project.questions[questionId]) {
        project.questions[questionId] = {
          status: 'not_started' as QuestionStatus,
          starred: false,
          notes: [],
          userSources: [],
          searchPhrases: [],
        };
      }

      const userData = project.questions[questionId];
      const changed: string[] = [];

      if (q !== undefined) {
        changed.push(`text "${question.q}" → "${q}"`);
        question.q = q;
      }
      if (why !== undefined) {
        question.why = why;
        changed.push('why');
      }
      if (appImplication !== undefined) {
        question.appImplication = appImplication;
        changed.push('appImplication');
      }
      if (tags !== undefined) {
        question.tags = normalizeTags(tags);
        changed.push(`tags → ${question.tags.length > 0 ? question.tags.join(', ') : '(none)'}`);
      }
      if (status !== undefined) {
        userData.status = status as QuestionStatus;
        changed.push(`status → ${status}`);
      }
      if (starred !== undefined) {
        userData.starred = starred;
        changed.push(`starred → ${starred}`);
      }
      if (provenance !== undefined) {
        // Deleted rather than set null when cleared, so the blob stays
        // byte-comparable with the relational round trip.
        if (provenance === null) delete question.provenance;
        else question.provenance = provenance;
        changed.push(`provenance → ${provenance ?? '(not recorded)'}`);
      }
      if (searchPhrases !== undefined) {
        userData.searchPhrases = normalizeTags(searchPhrases);
        changed.push(`searchPhrases → ${userData.searchPhrases.length}`);
      }
      if (addNote) {
        const now = new Date().toISOString();
        // Newest first, the order the app keeps notes in (addNote in useUserData).
        userData.notes.unshift({
          id: randomUUID(),
          content: addNote,
          createdAt: now,
          updatedAt: now,
        });
        changed.push('added note');
        // An explicit status in the same call wins.
        if (status === undefined && startQuestion(project, questionId)) {
          changed.push('status → exploring (first work on it)');
        }
      }

      if (changed.length === 0) {
        return ok(project, `No fields provided to update.`, { changed: [] });
      }

      await writeData(ctx.userId, data);

      return ok(
        project,
        `Updated question ${questionId}: ${changed.join(', ')}.`,
        { changed },
      );
    }
  );

  // --- journal_link_questions ---
  server.registerTool(
    'journal_link_questions',
    {
      title: 'Relate Two Research Questions',
      description:
        'Links or unlinks two research questions as related. The link is symmetric — ' +
        'both questions gain the other, and unlinking removes both directions — and ' +
        'untyped: it records "see also", not why. Use it when two questions are one ' +
        'idea at different grain sizes, two arrows of one program, or when one is a ' +
        'prerequisite for another, including across themes. Tags are the better tool ' +
        'for loose grouping. Idempotent. Relationships show up in journal_get_questions.',
      inputSchema: z.object({
        questionId: z.string().describe('The first research question ID'),
        relatedQuestionId: z.string().describe('The second research question ID'),
        action: z.enum(['link', 'unlink']).describe('Whether to add or remove the relationship'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ questionId, relatedQuestionId, action }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      if (questionId === relatedQuestionId) {
        return err('A question cannot be related to itself.', project);
      }

      const all = liveThemes(project).flatMap((t) => t.questions);
      const a = all.find((q) => q.id === questionId);
      if (!a) return notFound('Question', questionId, project);
      const b = all.find((q) => q.id === relatedQuestionId);
      if (!b) return notFound('Question', relatedQuestionId, project);

      if (action === 'link') {
        // Stored on both sides so reading either question shows the link
        // without a reverse scan.
        for (const [from, toId] of [
          [a, relatedQuestionId],
          [b, questionId],
        ] as const) {
          if (!from.relatedQuestions) from.relatedQuestions = [];
          if (!from.relatedQuestions.includes(toId)) from.relatedQuestions.push(toId);
        }
      } else {
        for (const [from, toId] of [
          [a, relatedQuestionId],
          [b, questionId],
        ] as const) {
          if (!from.relatedQuestions) continue;
          from.relatedQuestions = from.relatedQuestions.filter((id) => id !== toId);
          // Absent, not [] — keeps the relational round-trip byte-comparable.
          if (from.relatedQuestions.length === 0) delete from.relatedQuestions;
        }
      }

      await writeData(ctx.userId, data);

      return ok(
        project,
        `${action === 'link' ? 'Related' : 'Unrelated'} two questions:\n\n` +
          `> ${a.q}\n> ${b.q}\n\n` +
          `"${a.q}" now has ${a.relatedQuestions?.length ?? 0} related question(s).`,
        {
          questionId,
          relatedQuestionId,
          relatedQuestions: a.relatedQuestions ?? [],
        },
      );
    }
  );

  // --- journal_delete_question ---
  server.registerTool(
    'journal_delete_question',
    {
      title: 'Delete Research Question',
      description:
        'Permanently removes a research question and everything hanging off it: ' +
        'its notes, its user sources, its status and starred state. Articles that ' +
        'linked to it are kept and simply unlinked, as are thoughts that named it. ' +
        'This is irreversible — the app offers undo, MCP does not, so ' +
        'the response reports exactly what was removed.',
      inputSchema: z.object({
        questionId: z.string().describe('The research question ID to delete'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ questionId }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const theme = liveThemes(project).find((t) =>
        t.questions.some((q) => q.id === questionId)
      );
      if (!theme) return notFound('Question', questionId, project);

      const index = theme.questions.findIndex((q) => q.id === questionId);
      const [removed] = theme.questions.splice(index, 1);

      // Cascade, matching deleteQuestion in useUserData: the per-question user
      // data and every article link go with it. Unlike the app, journal entries
      // are unlinked too — the app leaves entry.questionId pointing at a
      // question that no longer exists, which is the exact dangling-link state
      // the retired journal_add_entry's validateLinks used to refuse to create.
      const userData = project.questions[questionId];
      const noteCount = userData?.notes?.length ?? 0;
      const sourceCount = userData?.userSources?.length ?? 0;
      delete project.questions[questionId];
      pruneConnectionsTo(project, new Set([questionId]));
      pruneThoughtLinksTo(project, new Set([questionId]));

      // Other questions holding this one in relatedQuestions would be left
      // pointing at nothing — the same dangling state the link tool refuses to
      // create — so clear the inbound half of every symmetric pair.
      let unlinkedQuestions = 0;
      for (const other of liveThemes(project).flatMap((t) => t.questions)) {
        if (!other.relatedQuestions?.includes(questionId)) continue;
        other.relatedQuestions = other.relatedQuestions.filter((id) => id !== questionId);
        if (other.relatedQuestions.length === 0) delete other.relatedQuestions;
        unlinkedQuestions++;
      }

      let unlinkedArticles = 0;
      for (const article of project.library) {
        if (!article.linkedQuestions.includes(questionId)) continue;
        article.linkedQuestions = article.linkedQuestions.filter((id) => id !== questionId);
        article.updatedAt = new Date().toISOString();
        unlinkedArticles++;
      }

      let unlinkedEntries = 0;
      for (const entry of project.journal) {
        if (entry.questionId !== questionId) continue;
        entry.questionId = null;
        entry.updatedAt = new Date().toISOString();
        unlinkedEntries++;
      }

      // Studies link questions the way articles do, and a hypothesis can name the
      // question it operationalizes. The app's deleteQuestion clears both; this
      // tool used to leave them pointing at a question that no longer exists.
      let unlinkedStudies = 0;
      let unlinkedHypotheses = 0;
      for (const study of project.studies ?? []) {
        let touched = false;
        if (study.linkedQuestions.includes(questionId)) {
          study.linkedQuestions = study.linkedQuestions.filter((id) => id !== questionId);
          unlinkedStudies++;
          touched = true;
        }
        for (const h of study.hypotheses) {
          if (h.questionId !== questionId) continue;
          h.questionId = null;
          unlinkedHypotheses++;
          touched = true;
        }
        if (touched) study.updatedAt = new Date().toISOString();
      }

      await writeData(ctx.userId, data);

      const cascade = [
        noteCount > 0 && `${noteCount} note${noteCount === 1 ? '' : 's'} deleted`,
        sourceCount > 0 && `${sourceCount} source${sourceCount === 1 ? '' : 's'} deleted`,
        unlinkedQuestions > 0 &&
          `${unlinkedQuestions} related question${unlinkedQuestions === 1 ? '' : 's'} unlinked (kept)`,
        unlinkedArticles > 0 &&
          `${unlinkedArticles} article${unlinkedArticles === 1 ? '' : 's'} unlinked (kept)`,
        unlinkedEntries > 0 &&
          `${unlinkedEntries} journal entr${unlinkedEntries === 1 ? 'y' : 'ies'} unlinked (kept)`,
        unlinkedStudies > 0 &&
          `${unlinkedStudies} stud${unlinkedStudies === 1 ? 'y' : 'ies'} unlinked (kept)`,
        unlinkedHypotheses > 0 &&
          `${unlinkedHypotheses} hypothes${unlinkedHypotheses === 1 ? 'is' : 'es'} unlinked (kept)`,
      ].filter(Boolean);

      return ok(
        project,
        `Deleted question ${questionId} from "${theme.theme}":\n\n> ${removed.q}` +
          (cascade.length > 0 ? `\n\nCascade: ${cascade.join(', ')}.` : '\n\nNothing else referenced it.'),
        {
          deletedQuestionId: questionId,
          themeId: theme.id,
          deletedNotes: noteCount,
          deletedSources: sourceCount,
          unlinkedQuestions,
          unlinkedArticles,
          unlinkedEntries,
          unlinkedStudies,
          unlinkedHypotheses,
        },
      );
    }
  );

  // --- journal_add_question_source ---
  server.registerTool(
    'journal_add_question_source',
    {
      title: 'Add a Source to a Question',
      description:
        'Attaches a user source to a research question — a reference you want kept next to the ' +
        'question that is not (yet) an article in the library: a book, a talk, a URL, a ' +
        'citation from elsewhere. For a paper you will read and annotate, add it to the ' +
        'library with journal_add_article and link it with journal_link_question instead.',
      inputSchema: z.object({
        questionId: z.string().describe('The research question to attach the source to'),
        text: z.string().min(1).describe('The citation or description of the source'),
        doi: z.string().nullable().default(null).describe('DOI, if it has one'),
        url: z.string().nullable().default(null).describe('URL, if it has one'),
        notes: z.string().default('').describe('Why this source matters for the question'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ questionId, text, doi, url, notes }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const questionExists = liveThemes(project).some((t) =>
        t.questions.some((q) => q.id === questionId)
      );
      if (!questionExists) return notFound('Question', questionId, project);

      if (!project.questions[questionId]) {
        project.questions[questionId] = {
          status: 'not_started' as QuestionStatus,
          starred: false,
          notes: [],
          userSources: [],
          searchPhrases: [],
        };
      }

      const source = {
        id: randomUUID(),
        text,
        doi,
        url,
        notes,
        addedAt: new Date().toISOString(),
      };
      // Appended, the order the app's addSource keeps them in.
      project.questions[questionId].userSources.push(source);
      await writeData(ctx.userId, data);

      return ok(project, `Added source to question ${questionId} (ID: ${source.id}):\n\n> ${text}`, {
        sourceId: source.id,
        questionId,
      });
    }
  );

  // --- journal_delete_question_source ---
  server.registerTool(
    'journal_delete_question_source',
    {
      title: 'Delete a Source from a Question',
      description:
        'Permanently removes a user source from a research question by source ID. Source IDs ' +
        'come from journal_get_questions. This is irreversible.',
      inputSchema: z.object({
        questionId: z.string().describe('The research question the source belongs to'),
        sourceId: z.string().describe('The source ID to delete'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ questionId, sourceId }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const questionExists = liveThemes(project).some((t) =>
        t.questions.some((q) => q.id === questionId)
      );
      if (!questionExists) return notFound('Question', questionId, project);

      const sources = project.questions[questionId]?.userSources;
      const index = sources?.findIndex((s) => s.id === sourceId) ?? -1;
      if (!sources || index === -1) return notFound('Source', sourceId, project);

      const [removed] = sources.splice(index, 1);
      await writeData(ctx.userId, data);

      return ok(project, `Deleted source ${sourceId} from question ${questionId}:\n\n> ${removed.text}`, {
        deletedSourceId: sourceId,
        questionId,
        remainingSources: sources.length,
      });
    }
  );

  // --- journal_update_question_note ---
  //
  // Named for the question, not just "note": journal_add_note already means
  // "append to an article's notes field", which is a different thing entirely.
  server.registerTool(
    'journal_update_question_note',
    {
      title: 'Edit a Note on a Question',
      description:
        "Replaces the content of an existing note on a research question. " +
        'Note IDs come from journal_get_questions, which returns the full notes ' +
        'array for each question. Use this to fix or shorten a note rather than ' +
        'appending a correction with journal_update_question.',
      inputSchema: z.object({
        questionId: z.string().describe('The research question the note belongs to'),
        noteId: z.string().describe('The note ID to edit'),
        content: z.string().min(1).describe('Replacement note content (markdown)'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ questionId, noteId, content }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const questionExists = liveThemes(project).some((t) =>
        t.questions.some((q) => q.id === questionId)
      );
      if (!questionExists) return notFound('Question', questionId, project);

      // A question with no user data yet has no notes to edit — treat it the
      // same as a missing note rather than creating an empty record.
      const note = project.questions[questionId]?.notes?.find((n) => n.id === noteId);
      if (!note) return notFound('Note', noteId, project);

      const previous = note.content;
      note.content = content;
      note.updatedAt = new Date().toISOString();
      await writeData(ctx.userId, data);

      const preview = previous.length > 100 ? `${previous.slice(0, 100)}...` : previous;
      return ok(
        project,
        `Updated note ${noteId} on question ${questionId}.\n\nWas:\n> ${preview}\n\nNow:\n> ${content}`,
        { noteId, questionId },
      );
    }
  );

  // --- journal_delete_question_note ---
  server.registerTool(
    'journal_delete_question_note',
    {
      title: 'Delete a Note from a Question',
      description:
        'Permanently removes a note from a research question by note ID. ' +
        'Note IDs come from journal_get_questions. This is irreversible.',
      inputSchema: z.object({
        questionId: z.string().describe('The research question the note belongs to'),
        noteId: z.string().describe('The note ID to delete'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ questionId, noteId }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const questionExists = liveThemes(project).some((t) =>
        t.questions.some((q) => q.id === questionId)
      );
      if (!questionExists) return notFound('Question', questionId, project);

      const notes = project.questions[questionId]?.notes;
      const index = notes?.findIndex((n) => n.id === noteId) ?? -1;
      if (!notes || index === -1) return notFound('Note', noteId, project);

      const [removed] = notes.splice(index, 1);
      await writeData(ctx.userId, data);

      const preview =
        removed.content.length > 100 ? `${removed.content.slice(0, 100)}...` : removed.content;
      return ok(
        project,
        `Deleted note ${noteId} from question ${questionId}:\n\n> ${preview}`,
        { deletedNoteId: noteId, questionId, remainingNotes: notes.length },
      );
    }
  );

  // --- journal_add_theme ---
  server.registerTool(
    'journal_add_theme',
    {
      title: 'Add Research Theme',
      description:
        'Creates a new research theme. Themes group related research questions together; ' +
        'the app shows them as labels on Threads (its word for questions).',
      inputSchema: z.object({
        theme: z.string().min(1).describe('Theme name'),
        description: z.string().default('').describe('Theme description'),
        color: z.string().default('#6366f1').describe('Theme color (hex)'),
        icon: z.enum(THEME_ICONS).default('book-open').describe('Theme icon name'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ theme, description, color, icon }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const newTheme = {
        id: randomUUID(),
        theme,
        color,
        icon,
        description,
        questions: [],
      };

      project.themes.push(newTheme);
      await writeData(ctx.userId, data);

      return ok(
        project,
        `Created theme "${theme}" (ID: ${newTheme.id}).`,
        { themeId: newTheme.id },
      );
    }
  );

  // --- journal_update_theme ---
  server.registerTool(
    'journal_update_theme',
    {
      title: 'Update Research Theme',
      description:
        'Renames a research theme or changes its description, color, or icon. ' +
        'Only the fields you provide are changed. Questions and linked journal ' +
        'entries stay attached — the theme ID does not change.',
      inputSchema: z.object({
        themeId: z.string().describe('The theme ID to update'),
        theme: z.string().min(1).optional().describe('New theme name'),
        description: z.string().optional().describe('New theme description'),
        color: z.string().optional().describe('New theme color (hex)'),
        icon: z.enum(THEME_ICONS).optional().describe('New theme icon name'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ themeId, theme, description, color, icon }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const target = liveThemes(project).find((t) => t.id === themeId);
      if (!target) return notFound('Theme', themeId, project);

      const changed: string[] = [];

      if (theme !== undefined) {
        changed.push(`name "${target.theme}" → "${theme}"`);
        target.theme = theme;
      }
      if (description !== undefined) {
        target.description = description;
        changed.push('description');
      }
      if (color !== undefined) {
        target.color = color;
        changed.push(`color → ${color}`);
      }
      if (icon !== undefined) {
        target.icon = icon;
        changed.push(`icon → ${icon}`);
      }

      if (changed.length === 0) {
        return ok(project, 'No fields provided to update.', { themeId, changed: [] });
      }

      await writeData(ctx.userId, data);

      return ok(
        project,
        `Updated theme "${target.theme}" (${themeId}): ${changed.join(', ')}.`,
        { themeId, changed },
      );
    }
  );

  // --- journal_delete_theme ---
  server.registerTool(
    'journal_delete_theme',
    {
      title: 'Delete Research Theme',
      description:
        'Deletes a research theme. Refuses if the theme still holds questions — delete those ' +
        'first, so nothing is silently orphaned. Journal entries filed under the theme are kept ' +
        'and simply unlinked. This is a soft delete, matching the app: the theme can be brought ' +
        'back with journal_restore_theme, or from Recently deleted in Manage Themes.',
      inputSchema: z.object({
        themeId: z.string().describe('The theme ID to delete'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ themeId }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const index = project.themes.findIndex((t) => t.id === themeId && !t.deletedAt);
      if (index === -1) return notFound('Theme', themeId, project);

      const target = project.themes[index];

      // Questions belong to exactly one theme, and their user data (status,
      // notes, sources) is keyed by question ID at the project level. Deleting
      // the theme would strand both, so refuse rather than guess.
      if (target.questions.length > 0) {
        return err(
          `Theme "${target.theme}" (${themeId}) still holds ${target.questions.length} ` +
            `question${target.questions.length === 1 ? '' : 's'} and was not deleted. ` +
            'Delete those questions first, or move them to another theme, then retry.',
          project,
        );
      }

      // Entries only reference a theme optionally, so unlinking preserves them.
      const unlinked = project.journal.filter((e) => e.themeId === themeId);
      for (const entry of unlinked) {
        entry.themeId = null;
        entry.updatedAt = new Date().toISOString();
      }

      // Soft delete, matching the app: the theme stays in the array flagged with
      // deletedAt and is filtered out of every read, so it can be restored from
      // "Recently deleted" in Manage Themes for 30 days.
      target.deletedAt = new Date().toISOString();
      await writeData(ctx.userId, data);

      const suffix =
        unlinked.length > 0
          ? ` ${unlinked.length} journal entr${unlinked.length === 1 ? 'y was' : 'ies were'} unlinked and kept.`
          : '';

      return ok(
        project,
        `Deleted theme "${target.theme}" (${themeId}).${suffix} ` +
          'Restore it with journal_restore_theme.',
        { deletedThemeId: themeId, unlinkedEntries: unlinked.length },
      );
    }
  );

  // --- journal_restore_theme ---
  server.registerTool(
    'journal_restore_theme',
    {
      title: 'Restore Research Theme',
      description:
        'Restores a soft-deleted theme in the active project, matching Recently deleted in ' +
        'Manage Themes. Deleted theme IDs are listed in the error when ' +
        'the ID given is not a deleted theme.',
      inputSchema: z.object({
        themeId: z.string().describe('The deleted theme ID to restore'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ themeId }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);

      const deleted = project.themes.filter((t) => t.deletedAt);
      const target = deleted.find((t) => t.id === themeId);
      if (!target) {
        const list = deleted.map((t) => `"${t.theme}" (${t.id})`).join(' · ');
        return err(
          `No deleted theme with ID ${themeId} in this project. ` +
            (list ? `Deleted themes: ${list}` : 'There are no deleted themes.'),
          project,
        );
      }

      target.deletedAt = null;
      await writeData(ctx.userId, data);

      return ok(project, `Restored theme "${target.theme}" (${themeId}).`, { themeId });
    }
  );

  // --- journal_add_question ---
  server.registerTool(
    'journal_add_question',
    {
      title: 'Add Research Question',
      description:
        'Adds a new research question to an existing theme. Returns the new question ID. ' +
        'The app calls questions Threads. ' +
        FIELD_DISCIPLINE,
      inputSchema: z.object({
        themeId: z.string().describe('The theme ID to add the question to'),
        q: z.string().min(1).describe(QUESTION_FIELD.q),
        why: z.string().default('').describe(QUESTION_FIELD.why),
        appImplication: z.string().default('').describe(QUESTION_FIELD.appImplication),
        tags: z.array(z.string()).default([]).describe('Question tags'),
        provenance: PROVENANCE.optional().describe(QUESTION_FIELD.provenance),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ themeId, q, why, appImplication, tags, provenance }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const theme = liveThemes(project).find((t) => t.id === themeId);

      if (!theme) return notFound('Theme', themeId, project);

      const newQuestion = {
        id: randomUUID(),
        q,
        why,
        appImplication,
        tags,
        sources: [],
        ...(provenance ? { provenance } : {}),
      };

      theme.questions.push(newQuestion);
      await writeData(ctx.userId, data);

      return ok(
        project,
        `Added question to "${theme.theme}" (ID: ${newQuestion.id}):\n\n"${q}"`,
        { questionId: newQuestion.id },
      );
    }
  );

  // --- journal_add_excerpt ---
  server.registerTool(
    'journal_add_excerpt',
    {
      title: 'Add Excerpt to Article',
      description:
        'Adds a new excerpt (quote + optional comment and page) to an existing article. ' +
        'Writes back to your Neon-backed journal.',
      inputSchema: z.object({
        articleId: z.string().describe('The article ID to add the excerpt to'),
        quote: z
          .string()
          .min(1)
          .describe(
            "The article's own words, quoted verbatim. Your reaction to them goes in `comment`.",
          ),
        comment: z
          .string()
          .default('')
          .describe(
            'Your annotation on this specific quote — why it is worth keeping, what it bears on. ' +
              'Commentary about the article as a whole belongs in journal_add_note instead.',
          ),
        page: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Page in the source document where the quote appears, when known'),
        provenance: PROVENANCE.optional().describe(EXCERPT_ORIGIN),
        contextBefore: z
          .string()
          .max(2000)
          .optional()
          .describe('The sentence or so just before the quote in the source, verbatim, when you have it'),
        contextAfter: z
          .string()
          .max(2000)
          .optional()
          .describe('The sentence or so just after the quote in the source, verbatim, when you have it'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ articleId, quote, comment, page, provenance, contextBefore, contextAfter }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const article = project.library.find((a) => a.id === articleId);

      if (!article) return notFound('Article', articleId, project);

      // Same duplicate rule as the app's addExcerpt: a quote already on the
      // article (ignoring case and spacing) is not added twice.
      const existing = article.excerpts.find((e) => normalizeQuote(e.quote) === normalizeQuote(quote));
      if (existing) {
        return ok(
          project,
          `"${article.title}" already has that quote (excerpt ${existing.id}), so nothing was added.`,
          { excerptId: existing.id, duplicate: true },
        );
      }

      const excerpt = {
        id: randomUUID(),
        quote,
        comment,
        createdAt: new Date().toISOString(),
        // Stamped like the app ('manual') and the excerpts API stamp theirs,
        // so every excerpt says where it came from.
        source: 'mcp' as const,
        ...(page !== undefined ? { page } : {}),
        ...(provenance !== undefined ? { provenance } : {}),
        ...(contextBefore?.trim() ? { contextBefore: contextBefore.trim() } : {}),
        ...(contextAfter?.trim() ? { contextAfter: contextAfter.trim() } : {}),
      };

      article.excerpts.push(excerpt);
      article.updatedAt = new Date().toISOString();
      await writeData(ctx.userId, data);

      return ok(
        project,
        `Added excerpt to "${article.title}":\n\n> ${quote}${comment ? `\n\nComment: ${comment}` : ''}`,
        { excerptId: excerpt.id },
      );
    }
  );

  // --- journal_update_excerpt ---
  server.registerTool(
    'journal_update_excerpt',
    {
      title: 'Update Excerpt',
      description:
        "Edits an existing excerpt's comment, quote, page and/or origin. Only the fields you send change. " +
        'The comment is where Nae writes her thinking about the quote; it renders as markdown and ' +
        'syncs to the margin note in Marginalia.',
      inputSchema: z.object({
        articleId: z.string().describe('The article ID containing the excerpt'),
        excerptId: z.string().describe('The excerpt ID to edit'),
        comment: z.string().optional().describe('The new comment. Send an empty string to clear it.'),
        quote: z
          .string()
          .min(1)
          .optional()
          .describe("A corrected quote — the article's own words, verbatim"),
        page: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe('The page the quote is on, or null to clear it'),
        provenance: PROVENANCE.nullable()
          .optional()
          .describe(`${EXCERPT_ORIGIN} Null clears it back to the default.`),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ articleId, excerptId, comment, quote, page, provenance }) => {
      if (comment === undefined && quote === undefined && page === undefined && provenance === undefined) {
        return err('Nothing to update: send comment, quote, page and/or provenance.');
      }
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const article = project.library.find((a) => a.id === articleId);
      if (!article) return notFound('Article', articleId, project);
      const excerpt = article.excerpts.find((e) => e.id === excerptId);
      if (!excerpt) return notFound('Excerpt', excerptId, project);

      if (comment !== undefined) excerpt.comment = comment;
      if (quote !== undefined) excerpt.quote = quote;
      if (page === null) delete excerpt.page;
      else if (page !== undefined) excerpt.page = page;
      if (provenance === null) delete excerpt.provenance;
      else if (provenance !== undefined) excerpt.provenance = provenance;
      article.updatedAt = new Date().toISOString();
      await writeData(ctx.userId, data);

      return ok(
        project,
        `Updated excerpt on "${article.title}":\n\n> ${excerpt.quote}${excerpt.comment ? `\n\nComment: ${excerpt.comment}` : ''}`,
        { excerptId },
      );
    }
  );

  // --- journal_add_note ---
  server.registerTool(
    'journal_add_note',
    {
      title: 'Add Note to Article',
      description:
        'Appends text to an existing article\'s notes field. ' +
        'If the article already has notes, the new text is appended on a new line. ' +
        'Writes back to your Neon-backed journal. ' +
        'This is the editorial layer for an article, and the right home for anything that ' +
        'does not belong in `abstract`.',
      inputSchema: z.object({
        articleId: z.string().describe('The article ID to add notes to'),
        text: z
          .string()
          .min(1)
          .describe(
            'Your commentary on the article: why it is in the library, how it will be used, ' +
              'what to watch for, what is wrong with it. Long-form is fine — this is the field ' +
              'the short structured ones defer to.',
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    async ({ articleId, text }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const article = project.library.find((a) => a.id === articleId);

      if (!article) return notFound('Article', articleId, project);

      if (article.notes) {
        article.notes += '\n\n' + text;
      } else {
        article.notes = text;
      }

      article.updatedAt = new Date().toISOString();
      await writeData(ctx.userId, data);

      return ok(project, `Added note to "${article.title}":\n\n${text}`);
    }
  );

  // --- journal_link_question ---
  server.registerTool(
    'journal_link_question',
    {
      title: 'Link/Unlink Article and Question',
      description:
        'Links or unlinks an article to a research question by updating the article\'s ' +
        'linkedQuestions array. Idempotent — linking an already-linked question or unlinking ' +
        'an already-unlinked question is a no-op.',
      inputSchema: z.object({
        articleId: z.string().describe('The article ID to update'),
        questionId: z.string().describe('The research question ID to link or unlink'),
        action: z.enum(['link', 'unlink']).describe('Whether to add or remove the connection'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ articleId, questionId, action }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const article = project.library.find((a) => a.id === articleId);

      if (!article) return notFound('Article', articleId, project);

      const questionExists = liveThemes(project).some((t) =>
        t.questions.some((q) => q.id === questionId)
      );
      if (!questionExists) return notFound('Question', questionId, project);

      let started = false;
      if (action === 'link') {
        if (!article.linkedQuestions.includes(questionId)) {
          article.linkedQuestions.push(questionId);
          started = startQuestion(project, questionId);
        }
      } else {
        article.linkedQuestions = article.linkedQuestions.filter((q) => q !== questionId);
      }

      article.updatedAt = new Date().toISOString();
      await writeData(ctx.userId, data);

      return ok(
        project,
        `${action === 'link' ? 'Linked' : 'Unlinked'} "${article.title}" ` +
          `${action === 'link' ? 'to' : 'from'} question ${questionId}.` +
          (started ? ' The question moved from Not started to Exploring.' : '') +
          `\n\nlinkedQuestions: ${JSON.stringify(article.linkedQuestions)}`,
        { linkedQuestions: article.linkedQuestions, questionStarted: started },
      );
    }
  );

  // --- journal_update_tags ---
  server.registerTool(
    'journal_update_tags',
    {
      title: 'Update Article Tags',
      description:
        'Sets the tags array on an existing article, replacing whatever tags are currently there. ' +
        'Pass an empty array to clear all tags.',
      inputSchema: z.object({
        articleId: z.string().describe('The article ID to update'),
        tags: z.array(z.string()).describe('The complete new tags array to set on the article'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ articleId, tags }) => {
      const data = await readData(ctx.userId);
      const project = getActiveProject(data);
      const article = project.library.find((a) => a.id === articleId);

      if (!article) return notFound('Article', articleId, project);

      const now = new Date().toISOString();
      article.tags = normalizeArticleTags(tags);
      article.updatedAt = now;
      await writeData(ctx.userId, data);

      return ok(
        project,
        `Updated tags on "${article.title}":\n\n` +
          (article.tags.length > 0 ? article.tags.join(', ') : '(no tags)'),
        { tags: article.tags },
      );
    }
  );
}
