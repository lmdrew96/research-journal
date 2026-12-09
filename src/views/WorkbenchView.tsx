import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import type { Connection, ConnectionNodeType, ConnectionRelation, Excerpt, FlatQuestion, LibraryArticle, Thought, View } from '../types';
import { useUserData } from '../hooks/useUserData';
import { RELATION_LABELS, resolveConnectionEnd } from '../../api/_connections';
import { ConnectForm } from '../components/connections/Connections';
import DrawnLine, { DrawnLineDefs, type Point } from '../components/board/DrawnLine';
import QuoteInContext from '../components/board/QuoteInContext';
import MarkdownPreview from '../components/common/MarkdownPreview';
import Icon from '../components/common/Icon';
import { cachedSuggestions, checkSuggestions, markSuggestion, type Suggestion } from '../services/suggestions';

/**
 * The Workbench: pick a thread and see the evidence lined up behind it, each
 * line with Nae's own "because". The thread's index card is pinned on the left;
 * what's connected to it stacks on the right, with a drawn line to each.
 * Lines are only ever hers: drawing one always asks for the because.
 */

const UNTHREADED = 'unthreaded';

/** What a line on the Workbench can reach: threads, highlights and experiences. */
const LINE_ENDS: ConnectionNodeType[] = ['question', 'excerpt', 'experience'];

type Item =
  | { kind: 'excerpt'; id: string; excerpt: Excerpt; article: LibraryArticle }
  | { kind: 'experience'; id: string; thought: Thought }
  | { kind: 'question'; id: string; question: FlatQuestion }
  | { kind: 'other'; id: string; type: ConnectionNodeType; label: string; view: View | null };

/** A line from the open thread to one item. */
interface Lined {
  connection: Connection;
  item: Item;
  /** The relation read from the thread's side. */
  reads: string;
}

const itemKey = (item: Item): string => `${item.kind === 'other' ? item.type : item.kind}:${item.id}`;

export default function WorkbenchView({ onNavigate }: { onNavigate: (view: View) => void }): JSX.Element {
  const { activeProject, themes, getAllQuestions, connections, viewState, setViewState } = useUserData();
  const allQuestions = getAllQuestions();

  // Opens to the last thread used, else the first thread with anything on it.
  const remembered = viewState.workbenchThread;
  const fallback = useMemo(() => {
    const used = new Set(connections.flatMap((c) => [c.fromId, c.toId]));
    return allQuestions.find((q) => used.has(q.id))?.id ?? allQuestions[0]?.id ?? UNTHREADED;
  }, [connections, allQuestions]);
  const selected =
    remembered === UNTHREADED || (remembered && allQuestions.some((q) => q.id === remembered)) ? remembered : fallback;
  const select = (id: string) => setViewState({ workbenchThread: id });
  const thread = allQuestions.find((q) => q.id === selected);

  // An item waiting for its first line, e.g. a highlight a new thread was just started from.
  const [pending, setPending] = useState<{ type: ConnectionNodeType; id: string } | null>(null);

  const excerptIndex = useMemo(() => {
    const out = new Map<string, { excerpt: Excerpt; article: LibraryArticle }>();
    for (const article of activeProject.library) {
      for (const excerpt of article.excerpts) out.set(excerpt.id, { excerpt, article });
    }
    return out;
  }, [activeProject]);
  const experiences = useMemo(
    () => (activeProject.thoughts ?? []).filter((t) => t.kind === 'experience' && !t.pending),
    [activeProject],
  );

  /** The Workbench's view of a connection end; null when it's gone. */
  const toItem = (type: ConnectionNodeType, id: string): Item | null => {
    if (type === 'excerpt') {
      const hit = excerptIndex.get(id);
      return hit ? { kind: 'excerpt', id, ...hit } : null;
    }
    if (type === 'experience') {
      const t = experiences.find((x) => x.id === id);
      return t ? { kind: 'experience', id, thought: t } : null;
    }
    if (type === 'question') {
      const q = allQuestions.find((x) => x.id === id);
      return q ? { kind: 'question', id, question: q } : null;
    }
    const end = resolveConnectionEnd(activeProject, type, id);
    if (!end) return null;
    const view: View | null =
      type === 'article'
        ? { name: 'article-detail', articleId: id }
        : end.studyId
          ? { name: 'study-detail', studyId: end.studyId }
          : null;
    return { kind: 'other', id, type, label: end.label, view };
  };

  const lined: Lined[] = useMemo(() => {
    if (!thread) return [];
    return connections.flatMap((c) => {
      const outgoing = c.fromId === thread.id;
      if (!outgoing && c.toId !== thread.id) return [];
      const item = toItem(outgoing ? c.toType : c.fromType, outgoing ? c.toId : c.fromId);
      if (!item) return [];
      return [{ connection: c, item, reads: RELATION_LABELS[c.relation][outgoing ? 'forward' : 'backward'] }];
    });
    // toItem reads only what's listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread, connections, excerptIndex, experiences, allQuestions, activeProject]);

  /**
   * On this thread but with no line to it yet: highlights from sources linked
   * to the thread, and experiences jotted under it. Material to draw from.
   */
  const notLinedUp: Item[] = useMemo(() => {
    if (!thread) return [];
    const linedIds = new Set(lined.map((l) => l.item.id));
    const out: Item[] = [];
    for (const article of activeProject.library) {
      if (!article.linkedQuestions.includes(thread.id)) continue;
      for (const excerpt of article.excerpts) {
        if (!linedIds.has(excerpt.id)) out.push({ kind: 'excerpt', id: excerpt.id, excerpt, article });
      }
    }
    for (const t of experiences) {
      if (t.questionIds.includes(thread.id) && !linedIds.has(t.id)) out.push({ kind: 'experience', id: t.id, thought: t });
    }
    if (pending && !linedIds.has(pending.id) && !out.some((i) => i.id === pending.id)) {
      const item = toItem(pending.type, pending.id);
      if (item) out.unshift(item);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread, lined, activeProject, experiences, pending]);

  /** Highlights and experiences on no thread at all: no linked source, no line to a thread. */
  const unthreaded: Item[] = useMemo(() => {
    const live = new Set(allQuestions.map((q) => q.id));
    const onAThread = new Set<string>();
    for (const c of connections) {
      if (c.toType === 'question' && live.has(c.toId)) onAThread.add(c.fromId);
      if (c.fromType === 'question' && live.has(c.fromId)) onAThread.add(c.toId);
    }
    const out: Item[] = [];
    for (const article of activeProject.library) {
      if (article.linkedQuestions.some((id) => live.has(id)) || onAThread.has(article.id)) continue;
      for (const excerpt of article.excerpts) {
        if (!onAThread.has(excerpt.id)) out.push({ kind: 'excerpt', id: excerpt.id, excerpt, article });
      }
    }
    for (const t of experiences) {
      if (!t.questionIds.some((id) => live.has(id)) && !onAThread.has(t.id)) {
        out.push({ kind: 'experience', id: t.id, thought: t });
      }
    }
    return out;
  }, [allQuestions, connections, activeProject, experiences]);

  return (
    <div className="main-inner workbench">
      <div className="view-header">
        <div className="view-header-label">{activeProject.name}</div>
        <h1 className="view-header-title">Workbench</h1>
        <p className="view-header-subtitle">
          Pick a thread, read what you've highlighted, and say in your own words how it connects.
        </p>
      </div>

      <div className="workbench-toolbar">
        <label className="detail-label" htmlFor="workbench-thread">
          Thread
        </label>
        <select
          id="workbench-thread"
          className="status-select workbench-picker"
          value={selected}
          onChange={(e) => {
            setPending(null);
            select(e.target.value);
          }}
        >
          <option value={UNTHREADED}>Unthreaded: highlights on no thread yet</option>
          {themes.map((t) => (
            <optgroup key={t.id} label={t.theme}>
              {t.questions.map((q) => (
                <option key={q.id} value={q.id}>
                  {q.q}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <ExperienceJot questionId={thread?.id ?? null} />
      </div>

      {thread ? (
        <>
          <Board key={thread.id} thread={thread} lined={lined} onNavigate={onNavigate} onOpenThread={select} />
          {notLinedUp.length > 0 && (
            <section className="workbench-section">
              <h2 className="workbench-section-title">On this thread, no line yet</h2>
              <div className="workbench-loose">
                {notLinedUp.map((item) => (
                  <LooseItem
                    key={itemKey(item)}
                    item={item}
                    onNavigate={onNavigate}
                    onOpenThread={select}
                    lineTo={{ type: 'question', id: thread.id }}
                    startOpen={pending?.id === item.id}
                    onLineClosed={() => setPending(null)}
                  />
                ))}
              </div>
            </section>
          )}
          <MightConnect
            key={thread.id}
            projectId={activeProject.id}
            thread={thread}
            toItem={toItem}
            linedIds={lined.map((l) => l.item.id)}
            onNavigate={onNavigate}
            onOpenThread={select}
          />
        </>
      ) : (
        <section className="workbench-section">
          {unthreaded.length === 0 ? (
            <p className="workbench-gentle">Everything you've highlighted is on a thread.</p>
          ) : (
            <div className="workbench-loose">
              {unthreaded.map((item) => (
                <LooseItem
                  key={itemKey(item)}
                  item={item}
                  onNavigate={onNavigate}
                  onOpenThread={select}
                  onThreadStarted={(questionId) => {
                    setPending({ type: item.kind === 'experience' ? 'experience' : 'excerpt', id: item.id });
                    select(questionId);
                  }}
                />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

// ── The board: thread card pinned left, lined items right, drawn lines between ──

function Board({
  thread,
  lined,
  onNavigate,
  onOpenThread,
}: {
  thread: FlatQuestion;
  lined: Lined[];
  onNavigate: (view: View) => void;
  onOpenThread: (id: string) => void;
}): JSX.Element {
  const { deleteConnection } = useUserData();
  const boardRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<string, HTMLElement>());
  const [geometry, setGeometry] = useState<{ width: number; height: number; from: Point; ends: Record<string, Point> } | null>(null);

  // Lines already on the board when it opened stay put; ones drawn after draw
  // themselves in. The board remounts per thread (keyed), so this resets with it.
  const [openedAt] = useState(() => Date.now());
  const isNew = (c: Connection) => Date.parse(c.createdAt) > openedAt;

  const linedIds = lined.map((l) => l.connection.id).join(',');

  useLayoutEffect(() => {
    const board = boardRef.current;
    const card = cardRef.current;
    if (!board || !card) return;
    const measure = () => {
      const b = board.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      const from = { x: c.right - b.left - 6, y: c.top - b.top + Math.min(c.height / 2, 70) };
      const ends: Record<string, Point> = {};
      for (const [id, el] of itemRefs.current) {
        const r = el.getBoundingClientRect();
        ends[id] = { x: r.left - b.left + 4, y: r.top - b.top + 26 };
      }
      const next = { width: b.width, height: b.height, from, ends };
      setGeometry((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(board);
    for (const el of itemRefs.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [linedIds]);

  return (
    <div className="workbench-board" ref={boardRef}>
      {geometry && lined.length > 0 && (
        <svg
          className="workbench-lines"
          width={geometry.width}
          height={geometry.height}
          viewBox={`0 0 ${geometry.width} ${geometry.height}`}
          aria-hidden="true"
        >
          <DrawnLineDefs />
          {lined.map(({ connection }) => {
            const end = geometry.ends[connection.id];
            return end ? (
              <DrawnLine
                key={connection.id}
                from={geometry.from}
                to={end}
                relation={connection.relation}
                seed={connection.id}
                drawIn={isNew(connection)}
              />
            ) : null;
          })}
        </svg>
      )}

      <div className="workbench-thread-col">
        <div className="paper index-card workbench-thread-card" ref={cardRef}>
          <div className="workbench-thread-label">{thread.themeLabel}</div>
          <p className="workbench-thread-q">{thread.q}</p>
          <div className="workbench-actions">
            <button
              type="button"
              className="btn btn-sm btn-labelled"
              onClick={() => onNavigate({ name: 'question-detail', questionId: thread.id })}
            >
              <Icon name="arrow-right" size={13} />
              Open thread
            </button>
            <ConnectForm itemType="question" itemId={thread.id} label="Draw a line…" onlyTypes={LINE_ENDS} />
          </div>
        </div>
      </div>

      <div className="workbench-items">
        {lined.length === 0 && (
          <p className="workbench-gentle">
            Nothing lined up yet. Draw a line from the card, or from anything below.
          </p>
        )}
        {lined.map(({ connection, item, reads }) => (
          <div
            key={connection.id}
            className="workbench-lined"
            ref={(el) => {
              if (el) itemRefs.current.set(connection.id, el);
              else itemRefs.current.delete(connection.id);
            }}
          >
            <div className={`workbench-relation workbench-relation--${connection.relation}`}>{reads}</div>
            {connection.because && (
              <div className="workbench-because">
                <MarkdownPreview content={connection.because} />
              </div>
            )}
            <ItemMaterial item={item} onNavigate={onNavigate} onOpenThread={onOpenThread}>
              <ConnectForm itemType={endType(item)} itemId={item.id} label="Draw a line…" onlyTypes={LINE_ENDS} />
              <button
                type="button"
                className="btn btn-sm btn-danger-quiet"
                onClick={() => deleteConnection(connection.id)}
                title="Erase this line (you can undo)"
              >
                Erase line
              </button>
            </ItemMaterial>
          </div>
        ))}
      </div>
    </div>
  );
}

const endType = (item: Item): ConnectionNodeType => (item.kind === 'other' ? item.type : item.kind);

// ── One item, as the material it is ─────────────────────────────────────────

function ItemMaterial({
  item,
  onNavigate,
  onOpenThread,
  children,
}: {
  item: Item;
  onNavigate: (view: View) => void;
  onOpenThread: (id: string) => void;
  children?: ReactNode;
}): JSX.Element {
  if (item.kind === 'excerpt') {
    const { excerpt, article } = item;
    return (
      <div className="paper clipping workbench-material">
        <QuoteInContext excerpt={excerpt} />
        {excerpt.comment && (
          <div className="excerpt-comment">
            <MarkdownPreview content={excerpt.comment} />
          </div>
        )}
        <div className="workbench-actions">
          <button
            type="button"
            className="workbench-source"
            onClick={() => onNavigate({ name: 'article-detail', articleId: article.id, excerptId: excerpt.id })}
          >
            {article.title}
            {excerpt.page !== undefined ? `, p. ${excerpt.page}` : ''}
          </button>
          {children}
        </div>
      </div>
    );
  }
  if (item.kind === 'experience') {
    return (
      <div className="paper sticky workbench-material workbench-sticky">
        <div className="workbench-sticky-text">
          <MarkdownPreview content={item.thought.text} />
        </div>
        <div className="workbench-actions">{children}</div>
      </div>
    );
  }
  if (item.kind === 'question') {
    return (
      <div className="paper index-card workbench-material workbench-mini-card">
        <div className="workbench-thread-label">{item.question.themeLabel}</div>
        <button type="button" className="workbench-mini-q" onClick={() => onOpenThread(item.id)}>
          {item.question.q}
        </button>
        <div className="workbench-actions">{children}</div>
      </div>
    );
  }
  return (
    <div className="paper workbench-material workbench-slip">
      {item.view ? (
        <button type="button" className="workbench-source" onClick={() => onNavigate(item.view!)}>
          {item.label}
        </button>
      ) : (
        <span>{item.label}</span>
      )}
      <div className="workbench-actions">{children}</div>
    </div>
  );
}

// ── What Claude thinks might connect ────────────────────────────────────────

/** The demo has no server behind it, so it never asks. */
const IN_DEMO = typeof window !== 'undefined' && window.location.pathname.startsWith('/demo');

/** Rounds of checking per open; each round is at most two Claude calls. */
const CHECK_ROUNDS = 3;

/** How a suggested choice reads from the item's side, e.g. "is evidence for". */
const readsAs = (choice: string): { relation: ConnectionRelation; label: string } | null => {
  const [relation, side] = choice.split(':') as [ConnectionRelation, string];
  const labels = RELATION_LABELS[relation];
  return labels ? { relation, label: side === 'back' ? labels.backward : labels.forward } : null;
};

/**
 * Highlights and experiences from anywhere in the project that Claude thinks
 * might connect to the open thread. Shows what was already suggested at once,
 * then quietly checks anything new or edited. Accepting is drawing the line
 * yourself: the form opens with the relation filled in and the because empty.
 */
function MightConnect({
  projectId,
  thread,
  toItem,
  linedIds,
  onNavigate,
  onOpenThread,
}: {
  projectId: string;
  thread: FlatQuestion;
  toItem: (type: ConnectionNodeType, id: string) => Item | null;
  linedIds: string[];
  onNavigate: (view: View) => void;
  onOpenThread: (id: string) => void;
}): JSX.Element | null {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [checking, setChecking] = useState(!IN_DEMO);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (IN_DEMO) return;
    let cancelled = false;
    (async () => {
      try {
        const cached = await cachedSuggestions(projectId, thread.id);
        if (cancelled) return;
        setSuggestions(cached.suggestions);
        for (let round = 0; round < CHECK_ROUNDS; round++) {
          const result = await checkSuggestions(projectId, thread.id);
          if (cancelled) return;
          setSuggestions(result.suggestions);
          if (!result.more) break;
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not check for suggestions.');
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, thread.id]);

  const lined = new Set(linedIds);
  const shown = suggestions.flatMap((s) => {
    if (lined.has(s.itemId) || dismissed.has(s.itemId)) return [];
    const item = toItem(s.itemType, s.itemId);
    const reads = readsAs(s.choice);
    return item && reads ? [{ suggestion: s, item, reads }] : [];
  });

  const dismiss = (s: Suggestion) => {
    setDismissed((prev) => new Set(prev).add(s.itemId));
    markSuggestion(projectId, thread.id, s.itemType, s.itemId, 'dismissed').catch((err: unknown) => {
      setDismissed((prev) => {
        const next = new Set(prev);
        next.delete(s.itemId);
        return next;
      });
      setError(err instanceof Error ? err.message : 'Could not dismiss that suggestion.');
    });
  };

  const accepted = (s: Suggestion) => {
    markSuggestion(projectId, thread.id, s.itemType, s.itemId, 'accepted').catch((err: unknown) => {
      // The line is drawn either way; this only stops it being suggested again if erased.
      console.error('[workbench] could not mark a suggestion accepted', err);
    });
  };

  if (IN_DEMO || (shown.length === 0 && !checking && !error)) return null;

  return (
    <section className="workbench-section workbench-suggestions">
      <h2 className="workbench-section-title">Claude thinks these might connect</h2>
      {checking && <p className="workbench-gentle">Looking through your library…</p>}
      {error && <p className="workbench-gentle">{error}</p>}
      {shown.length > 0 && (
        <div className="workbench-loose">
          {shown.map(({ suggestion, item, reads }) => (
            <div key={itemKey(item)} className="workbench-loose-item workbench-suggestion">
              <div className={`workbench-relation workbench-relation--${reads.relation}`}>
                {reads.label} this thread?
              </div>
              <ItemMaterial item={item} onNavigate={onNavigate} onOpenThread={onOpenThread}>
                <ConnectForm
                  itemType={endType(item)}
                  itemId={item.id}
                  label="Draw this line…"
                  onlyTypes={LINE_ENDS}
                  presetTarget={{ type: 'question', id: thread.id }}
                  presetChoice={suggestion.choice}
                  onSaved={() => accepted(suggestion)}
                />
                <button type="button" className="btn btn-sm" onClick={() => dismiss(suggestion)}>
                  Not this
                </button>
              </ItemMaterial>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ── Loose items: on the thread without a line, or on no thread ──────────────

function LooseItem({
  item,
  onNavigate,
  onOpenThread,
  lineTo,
  startOpen = false,
  onLineClosed,
  onThreadStarted,
}: {
  item: Item;
  onNavigate: (view: View) => void;
  onOpenThread: (id: string) => void;
  /** Preselect this as the line's other end (the open thread). */
  lineTo?: { type: ConnectionNodeType; id: string };
  startOpen?: boolean;
  onLineClosed?: () => void;
  /** Offered on unthreaded items: start a thread from this one. */
  onThreadStarted?: (questionId: string) => void;
}): JSX.Element {
  const [starting, setStarting] = useState(false);
  return (
    <div className="workbench-loose-item">
      <ItemMaterial item={item} onNavigate={onNavigate} onOpenThread={onOpenThread}>
        <ConnectForm
          itemType={endType(item)}
          itemId={item.id}
          label="Draw a line…"
          onlyTypes={LINE_ENDS}
          presetTarget={lineTo}
          startOpen={startOpen}
          onClose={onLineClosed}
        />
        {onThreadStarted && !starting && (
          <button type="button" className="btn btn-sm" onClick={() => setStarting(true)}>
            Start a thread from this
          </button>
        )}
      </ItemMaterial>
      {starting && onThreadStarted && (
        <StartThreadForm onCancel={() => setStarting(false)} onCreated={onThreadStarted} />
      )}
    </div>
  );
}

function StartThreadForm({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (questionId: string) => void;
}): JSX.Element {
  const { themes, addQuestion } = useUserData();
  const [q, setQ] = useState('');
  const [themeId, setThemeId] = useState(themes[0]?.id ?? '');

  if (themes.length === 0) {
    return (
      <p className="workbench-gentle">
        Threads sit under a label. Add one on the Threads page first, then come back.
      </p>
    );
  }

  const create = () => {
    if (!q.trim() || !themeId) return;
    const id = addQuestion(themeId, {
      q: q.trim(),
      why: '',
      appImplication: '',
      tags: [],
      sources: [],
      provenance: 'nae',
    });
    onCreated(id);
  };

  return (
    <div className="excerpt-form workbench-start-thread">
      <textarea
        aria-label="The thread's question"
        className="excerpt-form-comment"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="The question this starts…"
        autoFocus
      />
      <label className="connect-field">
        <span className="connect-field-label">Label</span>
        <select className="status-select" value={themeId} onChange={(e) => setThemeId(e.target.value)}>
          {themes.map((t) => (
            <option key={t.id} value={t.id}>
              {t.theme}
            </option>
          ))}
        </select>
      </label>
      <div className="excerpt-form-actions">
        <button type="button" className="btn btn-sm btn-primary" onClick={create} disabled={!q.trim()}>
          Start thread
        </button>
        <button type="button" className="btn btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ── + my experience ─────────────────────────────────────────────────────────

/** Jot an experience in place. It lands under the open thread, waiting for a line. */
function ExperienceJot({ questionId }: { questionId: string | null }): JSX.Element {
  const { addThought } = useUserData();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const close = () => {
    setOpen(false);
    setText('');
  };

  if (!open) {
    return (
      <button type="button" className="btn btn-sm btn-labelled" onClick={() => setOpen(true)}>
        <Icon name="plus" size={13} />
        My experience
      </button>
    );
  }

  const save = () => {
    if (!text.trim()) return;
    addThought({
      text: text.trim(),
      provenance: 'nae',
      kind: 'experience',
      questionIds: questionId ? [questionId] : [],
    });
    close();
  };

  return (
    <div className="paper sticky workbench-jot">
      <textarea
        aria-label="My experience"
        className="workbench-jot-text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close();
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
        }}
        placeholder="Something you lived, in your words…"
        autoFocus
      />
      <div className="excerpt-form-actions">
        <button type="button" className="btn btn-sm btn-primary" onClick={save} disabled={!text.trim()}>
          Keep it
        </button>
        <button type="button" className="btn btn-sm" onClick={close}>
          Cancel
        </button>
      </div>
    </div>
  );
}
