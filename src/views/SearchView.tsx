import { useState, useEffect, useRef } from 'react';
import type { View } from '../types';
import type { ScholarPaper, ScholarProvider } from '../services/scholarSearch';
import { useSearch } from '../hooks/useSearch';
import { useUserData } from '../hooks/useUserData';
import { searchScholar } from '../services/scholarSearch';
import { lookupOpenAccess, openAlexIdOfPaper } from '../../api/_scholar';
import Icon from '../components/common/Icon';

const PROVIDER_STORAGE_KEY = 'tn-scholar-provider';

function loadProvider(): ScholarProvider {
  if (typeof localStorage === 'undefined') return 'openalex';
  const saved = localStorage.getItem(PROVIDER_STORAGE_KEY);
  return saved === 'crossref' ? 'crossref' : 'openalex';
}

interface SearchViewProps {
  onNavigate: (view: View) => void;
  initialQuery?: string;
}

const typeColors: Record<string, string> = {
  question: 'var(--theme-nonlinear)',
  note: 'var(--theme-cognitive)',
  thought: 'var(--theme-affect)',
  source: 'var(--theme-ai-tech)',
  // The four --theme-* colours are all spoken for by the categories above, and
  // a study is not a research category — the app accent keeps it distinct.
  study: 'var(--color-primary)',
  // Same reasoning: an article is not a research category either.
  article: 'var(--color-link)',
};

// The app's words for each kind; the data still says question and article.
const typeLabels: Record<string, string> = {
  question: 'thread',
  source: 'reference',
  article: 'source',
};

export default function SearchView({ onNavigate, initialQuery }: SearchViewProps) {
  const [activeTab, setActiveTab] = useState<'local' | 'scholar'>(
    initialQuery ? 'scholar' : 'local'
  );
  const { activeProject } = useUserData();

  return (
    <div className="main-inner">
      <div className="view-header">
        <div className="view-header-label">Find</div>
        <h1 className="view-header-title">Search</h1>
        <p className="view-header-subtitle">
          {activeTab === 'local'
            ? `Search ${activeProject.name}: threads, notes, thoughts, sources and studies.`
            : 'Search peer-reviewed academic literature.'}
        </p>
      </div>

      <div className="search-tabs">
        <button
          className={`search-tab ${activeTab === 'local' ? 'active' : ''}`}
          onClick={() => setActiveTab('local')}
        >
          My Notes
        </button>
        <button
          className={`search-tab ${activeTab === 'scholar' ? 'active' : ''}`}
          onClick={() => setActiveTab('scholar')}
        >
          Find Papers
        </button>
      </div>

      {activeTab === 'local' ? (
        <LocalSearchTab onNavigate={onNavigate} />
      ) : (
        <ScholarSearchTab initialQuery={initialQuery} />
      )}
    </div>
  );
}

// ---------- Local Search Tab (existing behavior) ----------

function LocalSearchTab({ onNavigate }: { onNavigate: (view: View) => void }) {
  const { query, search, results } = useSearch();
  const { activeProject } = useUserData();

  const handleResultClick = (result: (typeof results)[0]) => {
    // studyId is checked first: a study result carries no questionId, but the
    // questionId branch is broad enough that a future one would be swallowed.
    if (result.studyId) {
      onNavigate({ name: 'study-detail', studyId: result.studyId });
    } else if (result.articleId) {
      onNavigate({ name: 'article-detail', articleId: result.articleId });
    } else if (result.questionId) {
      onNavigate({ name: 'question-detail', questionId: result.questionId });
    } else if (result.type === 'thought') {
      // An unlinked thought still lives on What I think so far.
      onNavigate({ name: 'dashboard' });
    }
  };

  return (
    <>
      <div className="search-input-container">
        <span className="search-icon"><Icon name="search" size={15} /></span>
        <input
          aria-label="Search this project"
          className="search-input"
          type="text"
          placeholder={`Search ${activeProject.name}...`}
          value={query}
          onChange={(e) => search(e.target.value)}
          autoFocus
        />
      </div>

      {query.length >= 2 && (
        <div
          style={{
            fontSize: 12,
            color: 'var(--text-ghost)',
            marginBottom: 16,
          }}
        >
          {results.length} result{results.length !== 1 ? 's' : ''}
        </div>
      )}

      {results.map((result, i) => (
        <div
          key={i}
          className="search-result paper"
          role="button"
          tabIndex={0}
          onClick={() => handleResultClick(result)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleResultClick(result);
            }
          }}
        >
          <div
            className="search-result-type"
            style={{ color: typeColors[result.type] || 'var(--text-dim)' }}
          >
            {typeLabels[result.type] ?? result.type}
          </div>
          <div className="search-result-title">{result.title}</div>
          <div className="search-result-excerpt">{result.excerpt}</div>
        </div>
      ))}

      {query.length >= 2 && results.length === 0 && (
        <div className="empty-state">
          <div className="empty-state-icon"><Icon name="search" size={32} /></div>
          <p className="empty-state-text">
            No results for "{query}". Try different keywords or check your
            spelling.
          </p>
        </div>
      )}
    </>
  );
}

// ---------- Scholar Search Tab ----------

function ScholarSearchTab({ initialQuery }: { initialQuery?: string }) {
  const [query, setQuery] = useState(initialQuery || '');
  const [results, setResults] = useState<ScholarPaper[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  const [openAccessOnly, setOpenAccessOnly] = useState(false);
  const [provider, setProvider] = useState<ScholarProvider>(loadProvider);
  const didAutoSearch = useRef(false);

  const oaSupported = provider === 'openalex';
  const effectiveOA = oaSupported && openAccessOnly;

  const { addToLibrary, isInLibrary } = useUserData();

  // Auto-search when opened with an initial query
  useEffect(() => {
    if (initialQuery && initialQuery.trim().length >= 3 && !didAutoSearch.current) {
      didAutoSearch.current = true;
      handleSearch();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSearch = async (overrides?: { oa?: boolean; provider?: ScholarProvider }) => {
    const trimmed = query.trim();
    if (trimmed.length < 3) return;

    const activeProvider = overrides?.provider ?? provider;
    const oaSupportedNow = activeProvider === 'openalex';
    const oa = oaSupportedNow && (overrides?.oa ?? openAccessOnly);

    setIsSearching(true);
    setError(null);
    setHasSearched(true);
    setPage(1);

    try {
      const data = await searchScholar(trimmed, {
        openAccessOnly: oa,
        provider: activeProvider,
      });
      setResults(data.papers);
      setTotal(data.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search failed. Try again.');
      setResults([]);
      setTotal(0);
    } finally {
      setIsSearching(false);
    }
  };

  const handleLoadMore = async () => {
    const trimmed = query.trim();
    if (trimmed.length < 3) return;

    const nextPage = page + 1;
    setIsLoadingMore(true);
    setError(null);

    try {
      const data = await searchScholar(trimmed, {
        page: nextPage,
        openAccessOnly: effectiveOA,
        provider,
      });
      setResults((prev) => [...prev, ...data.papers]);
      setPage(nextPage);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load more results.');
    } finally {
      setIsLoadingMore(false);
    }
  };

  const handleToggleOA = () => {
    if (!oaSupported) return;
    const next = !openAccessOnly;
    setOpenAccessOnly(next);
    if (hasSearched) {
      handleSearch({ oa: next });
    }
  };

  const handleProviderChange = (next: ScholarProvider) => {
    if (next === provider) return;
    setProvider(next);
    localStorage.setItem(PROVIDER_STORAGE_KEY, next);
    if (hasSearched) {
      handleSearch({ provider: next });
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSearch();
    }
  };

  const handleSave = (paper: ScholarPaper) => {
    const openAlexId = openAlexIdOfPaper(paper);
    addToLibrary({
      title: paper.title,
      authors: paper.authors.map((a) => a.name),
      year: paper.year,
      journal: paper.journal?.name || null,
      doi: paper.externalIds?.DOI || null,
      url: paper.url,
      abstract: paper.abstract,
      status: 'to-read',
      isOpenAccess: paper.isOpenAccess,
      // Results are always re-fetched when the provider toggle changes, so the
      // current provider is the one these results came from.
      source: provider,
      ...(openAlexId ? { openAlexId } : {}),
    });
  };

  return (
    <>
      <div className="search-input-container">
        <span className="search-icon"><Icon name="search" size={15} /></span>
        <input
          aria-label="Search peer-reviewed literature"
          className="search-input"
          type="text"
          placeholder="Search peer-reviewed literature..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          autoFocus
        />
      </div>

      <div className="scholar-search-bar">
        <div className="scholar-provider-toggle" role="tablist" aria-label="Search provider">
          <button
            role="tab"
            aria-selected={provider === 'openalex'}
            className={`scholar-provider-btn ${provider === 'openalex' ? 'active' : ''}`}
            onClick={() => handleProviderChange('openalex')}
          >
            OpenAlex
          </button>
          <button
            role="tab"
            aria-selected={provider === 'crossref'}
            className={`scholar-provider-btn ${provider === 'crossref' ? 'active' : ''}`}
            onClick={() => handleProviderChange('crossref')}
          >
            Crossref
          </button>
        </div>
        <button
          className={`btn btn-sm btn-oa-filter ${effectiveOA ? 'active' : ''}`}
          onClick={handleToggleOA}
          disabled={!oaSupported}
          aria-pressed={effectiveOA}
        >
          Open Access only
        </button>
      </div>

      {!oaSupported && (
        // Was a `title` on the disabled button — a tooltip nobody on touch can
        // see, on a control that does not reliably fire hover when disabled.
        <div className="scholar-search-hint" style={{ marginTop: -12, marginBottom: 8 }}>
          Crossref doesn't reliably report Open Access status — switch to
          OpenAlex to filter by it.
        </div>
      )}

      <div className="scholar-search-hint" style={{ marginTop: -6, marginBottom: 16 }}>
        Press Enter to search.{' '}
        {provider === 'openalex'
          ? 'OpenAlex covers ~240M works with rich metadata and Open Access flags.'
          : 'Crossref covers ~150M DOIs with definitive metadata.'}
      </div>

      {/* One polite region per surface, per the spec — a search that returns
          nothing is otherwise completely silent. */}
      <div role="status" aria-live="polite">
        {isSearching && (
          <div className="scholar-loading">
            <div className="scholar-loading-dot" />
            Searching academic literature...
          </div>
        )}

        {!isSearching && hasSearched && results.length > 0 && (
          <div className="scholar-result-count">
            Showing {results.length} of {total.toLocaleString()} results
          </div>
        )}

        {!isSearching && hasSearched && results.length === 0 && !error && (
          <div className="scholar-result-count">
            No results for that search.
          </div>
        )}
      </div>

      {/* Failures interrupt the task, so this one is assertive. */}
      {error && (
        <div className="scholar-error" role="alert">
          {error}
        </div>
      )}

      {!isSearching &&
        results.map((paper) => {
          const doi = paper.externalIds?.DOI || null;
          const saved = isInLibrary(doi, paper.title);

          return (
            <ScholarResultCard
              key={paper.paperId}
              paper={paper}
              saved={saved}
              onSave={() => handleSave(paper)}
            />
          );
        })}

      {!isSearching && results.length > 0 && results.length < total && (
        <div className="scholar-load-more">
          <button
            className="btn btn-sm"
            onClick={handleLoadMore}
            disabled={isLoadingMore}
          >
            {isLoadingMore ? 'Loading...' : 'Load more results'}
          </button>
        </div>
      )}

      {isLoadingMore && (
        <div className="scholar-loading">
          <div className="scholar-loading-dot" />
          Loading more results...
        </div>
      )}

      {!isSearching && hasSearched && results.length === 0 && !error && (
        <div className="empty-state">
          <div className="empty-state-icon"><Icon name="book-open" size={32} /></div>
          <p className="empty-state-text">
            No papers found for "{query}". Try broader keywords or a different
            phrasing.
          </p>
        </div>
      )}
    </>
  );
}

// ---------- Scholar Result Card ----------

export function ScholarResultCard({
  paper,
  saved,
  onSave,
}: {
  paper: ScholarPaper;
  saved: boolean;
  onSave: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [unpaywallUrl, setUnpaywallUrl] = useState<string | null>(null);
  const [unpaywallChecked, setUnpaywallChecked] = useState(false);
  const [unpaywallLoading, setUnpaywallLoading] = useState(false);
  const doi = paper.externalIds?.DOI || null;

  const handleFindFree = async () => {
    if (!doi) return;
    setUnpaywallLoading(true);
    try {
      const info = await lookupOpenAccess(doi);
      setUnpaywallUrl(info?.url ?? null);
      setUnpaywallChecked(true);
    } catch {
      // OpenAlex unreachable: leave the button so the check can be retried,
      // rather than claiming there is no free version.
    } finally {
      setUnpaywallLoading(false);
    }
  };

  const authors = paper.authors.map((a) => a.name);
  const authorStr =
    authors.length > 4
      ? `${authors.slice(0, 3).join(', ')} + ${authors.length - 3} more`
      : authors.join(', ');

  const abstract = paper.abstract || '';
  const showExpand = abstract.length > 200;
  const displayAbstract =
    expanded || !showExpand ? abstract : abstract.slice(0, 200) + '...';

  const metaParts: string[] = [];
  if (paper.year) metaParts.push(String(paper.year));
  if (paper.journal?.name) metaParts.push(paper.journal.name);
  if (paper.citationCount > 0)
    metaParts.push(
      `${paper.citationCount} citation${paper.citationCount !== 1 ? 's' : ''}`
    );

  return (
    <div className="scholar-result paper">
      <div className="scholar-result-title">
        {paper.url ? (
          <a href={paper.url} target="_blank" rel="noopener noreferrer">
            {paper.title}
          </a>
        ) : (
          paper.title
        )}
      </div>

      {authorStr && <div className="scholar-result-authors">{authorStr}</div>}

      {metaParts.length > 0 && (
        <div className="scholar-result-meta">
          {metaParts.join(' · ')}
          {paper.isOpenAccess && <span className="oa-badge">Open Access</span>}
        </div>
      )}

      {abstract && (
        <div className="scholar-result-abstract">
          {displayAbstract}
          {showExpand && (
            <button
              className="scholar-expand-btn"
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? 'Show less' : 'Show more'}
            </button>
          )}
        </div>
      )}

      <div className="scholar-result-actions">
        <button
          className={`btn btn-sm btn-save ${saved ? 'saved' : ''}`}
          onClick={onSave}
          disabled={saved}
        >
          {saved ? 'Saved' : 'Save to Sources'}
        </button>
        {doi && (
          <a
            className="scholar-doi-link"
            href={`https://doi.org/${doi}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            DOI
          </a>
        )}
        {paper.oaUrl && (
          <a
            className="scholar-doi-link"
            href={paper.oaUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            PDF
          </a>
        )}
        {unpaywallUrl && (
          <a
            className="scholar-doi-link"
            href={unpaywallUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Free open-access version, found via OpenAlex"
          >
            Free PDF
          </a>
        )}
        {doi && !paper.isOpenAccess && !paper.oaUrl && !unpaywallUrl && !unpaywallChecked && (
          <button
            className="btn btn-sm"
            onClick={handleFindFree}
            disabled={unpaywallLoading}
          >
            {unpaywallLoading ? 'Checking…' : 'Find free version'}
          </button>
        )}
        {unpaywallChecked && !unpaywallUrl && (
          <span className="scholar-result-meta" style={{ fontSize: 12 }}>
            No free version
          </span>
        )}
      </div>
    </div>
  );
}
