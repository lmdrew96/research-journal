import { useState, useMemo, useEffect } from 'react';
import type { View, ArticleStatus, ArticleSource, LibraryArticle } from '../types';
import { useUserData } from '../hooks/useUserData';
import Icon from '../components/common/Icon';
import EmptyState from '../components/common/EmptyState';
import TagPill from '../components/common/TagPill';
import ManualAddArticle from '../components/library/ManualAddArticle';

interface LibraryViewProps {
  onNavigate: (view: View) => void;
}

type SortOption = 'newest' | 'oldest' | 'year-desc' | 'year-asc' | 'title';

const statusPills: { value: ArticleStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'to-read', label: 'To Read' },
  { value: 'reading', label: 'Reading' },
  { value: 'done', label: 'Done' },
];

const statusOptions: { value: ArticleStatus; label: string }[] = [
  { value: 'to-read', label: 'To Read' },
  { value: 'reading', label: 'Reading' },
  { value: 'done', label: 'Done' },
];

const statusColors: Record<ArticleStatus, string> = {
  'to-read': 'var(--text-ghost)',
  reading: 'var(--theme-ai-tech)',
  done: 'var(--color-success)',
};

const statusLabels: Record<ArticleStatus, string> = {
  'to-read': 'To Read',
  reading: 'Reading',
  done: 'Done',
};

const sortOptions: { value: SortOption; label: string }[] = [
  { value: 'newest', label: 'Newest saved' },
  { value: 'oldest', label: 'Oldest saved' },
  { value: 'year-desc', label: 'Year (newest)' },
  { value: 'year-asc', label: 'Year (oldest)' },
  { value: 'title', label: 'Title A\u2013Z' },
];

function sortArticles(articles: LibraryArticle[], sort: SortOption): LibraryArticle[] {
  const sorted = [...articles];
  switch (sort) {
    case 'newest':
      return sorted.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    case 'oldest':
      return sorted.sort((a, b) => a.savedAt.localeCompare(b.savedAt));
    case 'year-desc':
      return sorted.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    case 'year-asc':
      return sorted.sort((a, b) => (a.year ?? 0) - (b.year ?? 0));
    case 'title':
      return sorted.sort((a, b) => a.title.localeCompare(b.title));
    default:
      return sorted;
  }
}

export default function LibraryView({ onNavigate }: LibraryViewProps) {
  const {
    library,
    updateArticleStatus,
    getAllQuestions,
    activeProject,
    viewState,
    setViewState,
  } = useUserData();

  // Seeded from the remembered state for this project, so navigating away and
  // back — or reloading — does not make the reader rebuild their filter set.
  // Read once at mount: after that this component owns the values, and
  // re-seeding on every context update would fight the user's typing.
  const [saved] = useState(() => viewState.library);
  const [statusFilter, setStatusFilter] = useState<ArticleStatus | 'all'>(
    (saved?.status as ArticleStatus | 'all') ?? 'all'
  );
  const [questionFilter, setQuestionFilter] = useState<string>(saved?.question ?? 'all');
  const [tagFilter, setTagFilter] = useState<string>(saved?.tag ?? 'all');
  const [oaOnly, setOaOnly] = useState(saved?.oaOnly ?? false);
  const [sort, setSort] = useState<SortOption>((saved?.sort as SortOption) ?? 'newest');
  const [search, setSearch] = useState(saved?.search ?? '');
  const [sourceFilter, setSourceFilter] = useState<ArticleSource | 'all'>(
    (saved?.source as ArticleSource | 'all' | undefined) ?? 'all'
  );
  // A status filter saved as the old 'key-source' pill comes back as the
  // key-source toggle, so a remembered view doesn't silently turn into "All".
  const [keySourceOnly, setKeySourceOnly] = useState<boolean>(
    saved?.keySourceOnly ?? saved?.status === 'key-source'
  );

  // Write the whole set back on any change. persist() debounces the server
  // push by 500ms, so typing in the search box is still one round trip.
  useEffect(() => {
    setViewState({
      library: {
        status: statusFilter,
        question: questionFilter,
        tag: tagFilter,
        oaOnly,
        sort,
        search,
        source: sourceFilter,
        keySourceOnly,
      },
    });
  }, [statusFilter, questionFilter, tagFilter, oaOnly, sort, search, sourceFilter, keySourceOnly, setViewState]);

  // Filters now persist across sessions, so a set restored from last week can
  // silently hide most of the library. Say so, and offer the way out.
  const filtersActive =
    statusFilter !== 'all' ||
    questionFilter !== 'all' ||
    tagFilter !== 'all' ||
    sourceFilter !== 'all' ||
    keySourceOnly ||
    oaOnly ||
    search !== '';

  // Sort is a view preference, not a filter — leave it alone when clearing.
  const clearFilters = () => {
    setStatusFilter('all');
    setQuestionFilter('all');
    setTagFilter('all');
    setSourceFilter('all');
    setKeySourceOnly(false);
    setOaOnly(false);
    setSearch('');
  };

  const allQuestions = getAllQuestions();

  // Only show questions that are actually linked to at least one article
  const linkedQuestions = useMemo(() => {
    const linkedIds = new Set(library.flatMap((a) => a.linkedQuestions));
    return allQuestions.filter((q) => linkedIds.has(q.id));
  }, [library, allQuestions]);

  // Collect all tags in use across the library
  const usedTags = useMemo(() => {
    const tags = new Set(library.flatMap((a) => a.tags));
    return Array.from(tags).sort();
  }, [library]);

  const filtered = useMemo(() => {
    let articles = library;
    if (statusFilter !== 'all') {
      articles = articles.filter((a) => a.status === statusFilter);
    }
    if (questionFilter !== 'all') {
      articles = articles.filter((a) => a.linkedQuestions.includes(questionFilter));
    }
    if (tagFilter !== 'all') {
      articles = articles.filter((a) => a.tags.includes(tagFilter));
    }
    if (sourceFilter !== 'all') {
      articles = articles.filter((a) => a.source === sourceFilter);
    }
    if (keySourceOnly) {
      articles = articles.filter((a) => a.keySource);
    }
    if (oaOnly) {
      articles = articles.filter((a) => a.isOpenAccess);
    }
    if (search.trim().length >= 2) {
      const q = search.toLowerCase();
      articles = articles.filter(
        (a) =>
          a.title.toLowerCase().includes(q) ||
          a.authors.some((auth) => auth.toLowerCase().includes(q)) ||
          (a.journal && a.journal.toLowerCase().includes(q)) ||
          a.excerpts.some((e) => e.quote.toLowerCase().includes(q)) ||
          (a.abstract && a.abstract.toLowerCase().includes(q))
      );
    }
    return sortArticles(articles, sort);
  }, [library, statusFilter, questionFilter, tagFilter, sourceFilter, keySourceOnly, oaOnly, search, sort]);

  const hasActiveFilters =
    statusFilter !== 'all' ||
    questionFilter !== 'all' ||
    tagFilter !== 'all' ||
    sourceFilter !== 'all' ||
    keySourceOnly ||
    oaOnly ||
    search.length >= 2;

  return (
    <div className="main-inner">
      <div className="view-header">
        <div className="view-header-label">Collection</div>
        <h1 className="view-header-title">Sources</h1>
        <p className="view-header-subtitle">
          {library.length} article{library.length !== 1 ? 's' : ''} saved
        </p>
      </div>

      <ManualAddArticle />

      {library.length > 0 && (
        <>
          <div className="library-status-pills">
            {statusPills.map((pill) => (
              <button
                key={pill.value}
                className={`library-pill ${statusFilter === pill.value ? 'active' : ''}`}
                onClick={() => setStatusFilter(pill.value)}
              >
                {pill.label}
                {pill.value !== 'all' && (
                  <span className="library-pill-count">
                    {library.filter((a) => a.status === pill.value).length}
                  </span>
                )}
              </button>
            ))}
          </div>

          {filtersActive && (
            <div className="library-filters-active">
              <Icon name="search" size={12} />
              <span>Filters are on — some articles are hidden.</span>
              <button type="button" className="btn btn-sm" onClick={clearFilters}>
                Clear filters
              </button>
            </div>
          )}

          <div className="library-filters">
            <div className="search-input-container library-search">
              <span className="search-icon"><Icon name="search" size={15} /></span>
              <input
                aria-label="Filter articles"
                className="search-input"
                type="text"
                placeholder="Filter by title, author, or journal..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            {linkedQuestions.length > 0 && (
              <select
                aria-label="Filter by thread"
                className="status-select"
                value={questionFilter}
                onChange={(e) => setQuestionFilter(e.target.value)}
              >
                <option value="all">All threads</option>
                {linkedQuestions.map((q) => (
                  <option key={q.id} value={q.id}>
                    {q.q.length > 50 ? q.q.slice(0, 50) + '...' : q.q}
                  </option>
                ))}
              </select>
            )}

            {usedTags.length > 0 && (
              <select
                aria-label="Filter by tag"
                className="status-select"
                value={tagFilter}
                onChange={(e) => setTagFilter(e.target.value)}
              >
                <option value="all">All tags</option>
                {usedTags.map((tag) => (
                  <option key={tag} value={tag}>
                    {tag}
                  </option>
                ))}
              </select>
            )}

            <select
              aria-label="Filter by source"
              className="status-select"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as ArticleSource | 'all')}
            >
              <option value="all">All sources</option>
              <option value="openalex">From OpenAlex</option>
              <option value="crossref">From Crossref</option>
              <option value="manual">Added by hand</option>
            </select>

            <button
              type="button"
              className={`btn btn-sm btn-oa-filter ${keySourceOnly ? 'active' : ''}`}
              aria-pressed={keySourceOnly}
              onClick={() => setKeySourceOnly(!keySourceOnly)}
            >
              Key sources
            </button>

            <button
              className={`btn btn-sm btn-oa-filter ${oaOnly ? 'active' : ''}`}
              onClick={() => setOaOnly(!oaOnly)}
            >
              Open Access
            </button>

            <select
              aria-label="Sort articles"
              className="status-select"
              value={sort}
              onChange={(e) => setSort(e.target.value as SortOption)}
            >
              {sortOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {hasActiveFilters && (
            <div className="library-result-count">
              {filtered.length} of {library.length} articles
            </div>
          )}
        </>
      )}

      <LibraryLegend articles={filtered} />

      {filtered.map((article) => (
        <LibraryCard
          key={article.id}
          article={article}
          onOpen={() => onNavigate({ name: 'article-detail', articleId: article.id })}
          onStatusChange={(status) => updateArticleStatus(article.id, status)}
        />
      ))}

      {library.length > 0 && filtered.length === 0 && (
        <EmptyState
          icon="search"
          text="No articles match your filters."
          action={{ label: 'Clear filters', onClick: clearFilters }}
        />
      )}

      {library.length === 0 && (
        <EmptyState
          icon="book-open"
          text={`${activeProject.name} has no articles yet. Go to Search and use "Find Papers" to discover and save peer-reviewed articles.`}
          action={{ label: 'Find Papers', onClick: () => onNavigate({ name: 'search' }) }}
        />
      )}
    </div>
  );
}

// ---------- Library Legend ----------

/**
 * Explains the card indicator glyphs once, above the list.
 *
 * The two boolean indicators (AI summary, has notes) carry no number, so
 * without this their only meaning lives in a hover `title` — invisible on
 * touch. Inline text labels per card were rejected: there are four indicators
 * on every row, and four labels each would bury the article titles the library
 * exists to show.
 *
 * Only lists indicators actually present in the current result set, so it stays
 * short and disappears entirely for an unannotated library.
 */
function LibraryLegend({ articles }: { articles: LibraryArticle[] }) {
  const present = [
    { key: 'ai', icon: 'cpu', label: 'AI summary', show: articles.some((a) => a.aiSummary) },
    { key: 'notes', icon: 'file-text', label: 'Notes', show: articles.some((a) => a.notes) },
    { key: 'excerpts', icon: 'clipboard', label: 'Excerpts', show: articles.some((a) => a.excerpts.length > 0) },
    { key: 'questions', icon: 'lightbulb', label: 'Linked threads', show: articles.some((a) => a.linkedQuestions.length > 0) },
  ].filter((i) => i.show);

  if (present.length === 0) return null;

  return (
    <div className="library-legend">
      <span className="library-legend-label">Card icons:</span>
      {present.map((item) => (
        <span className="library-legend-item" key={item.key}>
          <Icon name={item.icon} size={11} />
          {item.label}
        </span>
      ))}
    </div>
  );
}

// ---------- Library Card ----------

function LibraryCard({
  article,
  onOpen,
  onStatusChange,
}: {
  article: LibraryArticle;
  onOpen: () => void;
  onStatusChange: (status: ArticleStatus) => void;
}) {
  const authors = article.authors;
  const authorStr =
    authors.length > 3
      ? `${authors.slice(0, 3).join(', ')} + ${authors.length - 3} more`
      : authors.join(', ');

  const metaParts: string[] = [];
  if (article.year) metaParts.push(String(article.year));
  if (article.journal) metaParts.push(article.journal);

  const notePreview = article.notes
    ? article.notes.length > 120 ? article.notes.slice(0, 120) + '...' : article.notes
    : null;

  const excerptPreview = !notePreview && article.excerpts.length > 0
    ? article.excerpts[0].quote.length > 120
      ? article.excerpts[0].quote.slice(0, 120) + '...'
      : article.excerpts[0].quote
    : null;

  return (
    <div className="library-card paper clipping" onClick={onOpen}>
      <div className="library-card-header">
        <button type="button" className="library-card-title" onClick={onOpen}>
          {article.title}
        </button>
        {article.keySource && <span className="oa-badge">Key Source</span>}
        {article.isOpenAccess && <span className="oa-badge">Open Access</span>}
      </div>

      {authorStr && <div className="library-card-authors">{authorStr}</div>}

      {metaParts.length > 0 && (
        <div className="library-card-meta">{metaParts.join(' \u00B7 ')}</div>
      )}

      {article.tags.length > 0 && (
        <div className="library-card-tags">
          {article.tags.map((tag) => (
            <TagPill key={tag} tag={tag} />
          ))}
        </div>
      )}

      {notePreview && (
        <div className="library-card-preview">
          <Icon name="file-text" size={11} />
          {notePreview}
        </div>
      )}

      {excerptPreview && (
        <div className="library-card-preview library-card-preview-quote">
          {'\u201C'}{excerptPreview}{'\u201D'}
        </div>
      )}

      <div className="library-card-footer">
        <div
          className="article-status-badge"
          style={{ color: statusColors[article.status] }}
          onClick={(e) => e.stopPropagation()}
        >
          <span className="article-status-dot" style={{ background: statusColors[article.status] }} />
          <select
            aria-label="Article status"
            className="article-status-select"
            value={article.status}
            onChange={(e) => onStatusChange(e.target.value as ArticleStatus)}
          >
            {statusOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          {statusLabels[article.status]}
        </div>

        <div className="library-card-indicators">
          {article.aiSummary && (
            <span className="library-card-indicator" title="AI summary available">
              <Icon name="cpu" size={11} />
              <span className="visually-hidden">AI summary available</span>
            </span>
          )}

          {article.notes && (
            <span className="library-card-indicator" title="Has notes">
              <Icon name="file-text" size={11} />
              <span className="visually-hidden">Has notes</span>
            </span>
          )}

          {article.excerpts.length > 0 && (
            <span className="library-card-indicator" title={`${article.excerpts.length} excerpt${article.excerpts.length !== 1 ? 's' : ''}`}>
              <Icon name="clipboard" size={11} />
              {article.excerpts.length}
              <span className="visually-hidden">
                {' '}excerpt{article.excerpts.length !== 1 ? 's' : ''}
              </span>
            </span>
          )}

          {article.linkedQuestions.length > 0 && (
            <span className="library-card-indicator" title={`${article.linkedQuestions.length} linked question${article.linkedQuestions.length !== 1 ? 's' : ''}`}>
              <Icon name="lightbulb" size={11} />
              {article.linkedQuestions.length}
              <span className="visually-hidden">
                {' '}linked question{article.linkedQuestions.length !== 1 ? 's' : ''}
              </span>
            </span>
          )}
        </div>
      </div>
    </div>
  );
}