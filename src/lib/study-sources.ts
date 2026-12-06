import type { Excerpt, LibraryArticle, Project, Study, StudySection, Thought } from '../types';

/**
 * Which sources belong to which part of a study (Thesis Workshop piece 5), and
 * the study-scoped "find a quote" search over them.
 *
 * A section's sources are what its items are connected to: an article
 * connected (either direction) to any version of an item in the section, or
 * an excerpt connected to one directly. For the hypothesis section, the items
 * are the hypotheses.
 */

export interface Highlight {
  article: LibraryArticle;
  excerpt: Excerpt;
}

export interface SectionSources {
  /** Every source article, highlights or not, in library order. */
  articles: LibraryArticle[];
  /** Nae's highlights from those articles, plus excerpts connected directly. */
  highlights: Highlight[];
}

/** Ids of every row in a section: all versions, so a link made to an older version still counts. */
function sectionItemIds(study: Study, section: StudySection): Set<string> {
  if (section === 'hypothesis') return new Set(study.hypotheses.map((h) => h.id));
  return new Set((study.designItems ?? []).filter((i) => i.kind === section).map((i) => i.id));
}

export function sectionSources(study: Study, project: Project, section: StudySection): SectionSources {
  const items = sectionItemIds(study, section);
  const articleIds = new Set<string>();
  const excerptIds = new Set<string>();
  for (const c of project.connections ?? []) {
    const fromHere = items.has(c.fromId) && (c.fromType === 'design_item' || c.fromType === 'hypothesis');
    const toHere = items.has(c.toId) && (c.toType === 'design_item' || c.toType === 'hypothesis');
    if (fromHere && c.toType === 'article') articleIds.add(c.toId);
    if (toHere && c.fromType === 'article') articleIds.add(c.fromId);
    if (fromHere && c.toType === 'excerpt') excerptIds.add(c.toId);
    if (toHere && c.fromType === 'excerpt') excerptIds.add(c.fromId);
  }

  const articles: LibraryArticle[] = [];
  const highlights: Highlight[] = [];
  for (const a of project.library) {
    const whole = articleIds.has(a.id);
    const picked = a.excerpts.filter((e) => whole || excerptIds.has(e.id));
    if (whole || picked.length > 0) articles.push(a);
    for (const e of picked) highlights.push({ article: a, excerpt: e });
  }
  return { articles, highlights };
}

/**
 * Every source the study draws on: each section's, plus articles linked to
 * the study's threads and articles connected to the study itself.
 */
export function studySourceHighlights(study: Study, project: Project, sections: StudySection[]): Highlight[] {
  const seen = new Set<string>();
  const out: Highlight[] = [];
  const add = (h: Highlight) => {
    if (seen.has(h.excerpt.id)) return;
    seen.add(h.excerpt.id);
    out.push(h);
  };
  for (const s of sections) sectionSources(study, project, s).highlights.forEach(add);

  const threads = new Set(study.linkedQuestions);
  const connected = new Set(
    (project.connections ?? []).flatMap((c) => [
      ...(c.fromType === 'study' && c.fromId === study.id && c.toType === 'article' ? [c.toId] : []),
      ...(c.toType === 'study' && c.toId === study.id && c.fromType === 'article' ? [c.fromId] : []),
    ])
  );
  for (const a of project.library) {
    if (connected.has(a.id) || a.linkedQuestions.some((q) => threads.has(q))) {
      for (const e of a.excerpts) add({ article: a, excerpt: e });
    }
  }
  return out;
}

export type StudySearchHit =
  | { type: 'highlight'; highlight: Highlight }
  | { type: 'jot'; thought: Thought };

/** Every word must appear (in any order), case-insensitively. */
const matcher = (query: string) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (...texts: (string | undefined)[]) => {
    const hay = texts.filter(Boolean).join('\n').toLowerCase();
    return words.length > 0 && words.every((w) => hay.includes(w));
  };
};

/** "Find a quote": the study's highlights (quote and comment) and its scratch jots. */
export function searchStudy(
  query: string,
  highlights: Highlight[],
  thoughts: Thought[],
  study: Study
): StudySearchHit[] {
  const match = matcher(query);
  return [
    ...highlights
      .filter((h) => match(h.excerpt.quote, h.excerpt.comment, h.article.title))
      .map((highlight) => ({ type: 'highlight' as const, highlight })),
    ...thoughts
      .filter((t) => t.studyId === study.id && match(t.text))
      .map((thought) => ({ type: 'jot' as const, thought })),
  ];
}
