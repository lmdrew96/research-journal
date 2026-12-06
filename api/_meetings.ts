import type { Decision, Meeting, MeetingAgendaItem, Project, Study, StudySection } from '../src/types/index.js';
import {
  DESIGN_SECTION_LABELS,
  chainIdsOf,
  currentHypothesisId,
  studyGaps,
  type GapTarget,
} from './_design-items.js';

/**
 * Meetings about a study, and the "What's soft" list that feeds their agendas
 * (Thesis Workshop). Shared by the app, the MCP and the sync layer, like
 * `_design-items.ts`.
 *
 * Sync rule: `normalizeMeetings` is what the decomposer stores and what both
 * recomposer paths return, so meetings round-trip exactly. Empty strings and
 * empty fields are omitted, never stored.
 *
 * Dates: a meeting's `date` is a local calendar day (YYYY-MM-DD). Nothing here
 * reads the clock — callers pass `today` from `localDateKey(new Date())`, so
 * the server (UTC) never decides what day it is for Nae.
 */

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v : undefined;

function normalizeAgendaItem(raw: unknown): MeetingAgendaItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.key !== 'string' || a.key === '' || typeof a.text !== 'string') return null;
  return { key: a.key, text: a.text, where: typeof a.where === 'string' ? a.where : '' };
}

/** The meetings as stored: well-formed ones only, fields in a fixed shape. */
export function normalizeMeetings(raw: unknown): Meeting[] {
  if (!Array.isArray(raw)) return [];
  const out: Meeting[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const r = m as Record<string, unknown>;
    if (typeof r.id !== 'string' || r.id === '' || typeof r.createdAt !== 'string') continue;
    const liked = text(r.liked);
    const pushed = text(r.pushed);
    const nextSteps = text(r.nextSteps);
    out.push({
      id: r.id,
      ...(typeof r.date === 'string' && DATE_KEY.test(r.date) ? { date: r.date } : {}),
      agenda: (Array.isArray(r.agenda) ? r.agenda : [])
        .map(normalizeAgendaItem)
        .filter((a): a is MeetingAgendaItem => a !== null),
      ...(liked ? { liked } : {}),
      ...(pushed ? { pushed } : {}),
      ...(nextSteps ? { nextSteps } : {}),
      ...(r.revisitLater === true ? { revisitLater: true as const } : {}),
      createdAt: r.createdAt,
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : r.createdAt,
    });
  }
  return out;
}

/** A Date's local calendar day as YYYY-MM-DD. */
export function localDateKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "Nov 17" (with the year when it isn't this year). */
export function formatMeetingDate(date: string, today: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const when = new Date(y, m - 1, d);
  return when.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(date.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
  });
}

export const hasNotes = (m: Meeting): boolean => Boolean(m.liked || m.pushed || m.nextSteps);

/**
 * The meeting being prepared for: the earliest one dated today or later, else
 * one with no date yet. Undefined when there is none — the first "Bring it"
 * makes one.
 */
export function nextMeeting(meetings: Meeting[], today: string): Meeting | undefined {
  const dated = meetings
    .filter((m) => m.date && m.date >= today)
    .sort((a, b) => (a.date! < b.date! ? -1 : 1));
  return dated[0] ?? meetings.find((m) => !m.date);
}

/** The most recent meeting before today. */
export function lastMeeting(meetings: Meeting[], today: string): Meeting | undefined {
  return meetings
    .filter((m) => m.date && m.date < today)
    .sort((a, b) => (a.date! < b.date! ? 1 : -1))[0];
}

// ── What's soft ─────────────────────────────────────────────────────────────

export type SoftTarget = GapTarget | { type: 'decision'; id: string };

export interface SoftItem {
  /** Stable, and what a meeting's agenda remembers it by. */
  key: string;
  text: string;
  /** The section it sits in. */
  where: string;
  target: SoftTarget;
  /** When it last changed, if it has a timestamp of its own (gaps don't). */
  updatedAt?: string;
}

/** Which section a decision belongs to, as shown. */
function decisionWhere(study: Study, d: Decision): { where: string; target: SoftTarget } {
  if (d.designItemId) {
    const item = (study.designItems ?? []).find((i) => i.id === d.designItemId);
    if (item) {
      // Point at the item's current version — that's the one on the page.
      const chain = chainIdsOf(study.designItems ?? [], item.id);
      const current = chain[chain.length - 1] ?? item.id;
      return { where: DESIGN_SECTION_LABELS[item.kind], target: { type: 'design_item', id: current } };
    }
  }
  if (d.hypothesisId) return { where: 'Hypothesis', target: { type: 'hypothesis', id: currentHypothesisId(study, d.hypothesisId) } };
  return { where: 'Decisions', target: { type: 'decision', id: d.id } };
}

function gapWhere(study: Study, target: GapTarget): string {
  switch (target.type) {
    case 'hypothesis':
      return 'Hypothesis';
    case 'section':
      return DESIGN_SECTION_LABELS[target.kind];
    case 'design_item': {
      const item = (study.designItems ?? []).find((i) => i.id === target.id);
      return item ? DESIGN_SECTION_LABELS[item.kind] : 'Design';
    }
  }
}

/**
 * Everything still soft in a study: open decisions (open questions are open
 * decisions on an item), then the Gaps findings, which include the procedure
 * running over its target length.
 */
export function softItems(study: Study, project: Pick<Project, 'connections' | 'themes'>): SoftItem[] {
  const decisions: SoftItem[] = study.decisions
    .filter((d) => d.status === 'open')
    .map((d) => ({
      key: `decision:${d.id}`,
      text: d.decision,
      ...decisionWhere(study, d),
      updatedAt: d.updatedAt,
    }));
  const gaps: SoftItem[] = studyGaps(study, project).map((g) => ({
    key: `gap:${g.key}`,
    text: g.message,
    where: gapWhere(study, g.target),
    target: g.target,
  }));
  return [...decisions, ...gaps];
}

/**
 * The study with one soft item added to the next meeting's agenda, or taken
 * off it when it is already there. With no next meeting, a dateless one is
 * made to hold it (`newMeetingId`).
 */
export function withAgendaToggled(
  study: Study,
  item: Pick<SoftItem, 'key' | 'text' | 'where'>,
  opts: { today: string; now: string; newMeetingId: string },
): Study {
  const meetings = study.meetings ?? [];
  const next = nextMeeting(meetings, opts.today);
  const entry: MeetingAgendaItem = { key: item.key, text: item.text, where: item.where };

  if (!next) {
    const created: Meeting = {
      id: opts.newMeetingId,
      agenda: [entry],
      createdAt: opts.now,
      updatedAt: opts.now,
    };
    return { ...study, meetings: [...meetings, created] };
  }

  const on = next.agenda.some((a) => a.key === item.key);
  const agenda = on ? next.agenda.filter((a) => a.key !== item.key) : [...next.agenda, entry];
  return {
    ...study,
    meetings: meetings.map((m) => (m.id === next.id ? { ...m, agenda, updatedAt: opts.now } : m)),
  };
}

// ── After a meeting ─────────────────────────────────────────────────────────

/** Meetings newest first; undated ones (not held yet) at the top. */
export function meetingsNewestFirst(meetings: Meeting[]): Meeting[] {
  return [...meetings].sort((a, b) => {
    if (!a.date || !b.date) return a.date ? 1 : b.date ? -1 : 0;
    return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
  });
}

/**
 * Whether anything in a section changed after a meeting's day: the "changed
 * after Nov 17" marker. Read from the items' own timestamps, so it needs no
 * bookkeeping and can't drift from what actually changed.
 */
export function sectionChangedAfter(study: Study, section: StudySection, date: string): boolean {
  const after = (iso: string) => localDateKey(new Date(iso)) > date;
  if (section === 'hypothesis') return study.hypotheses.some((h) => after(h.updatedAt));
  return (study.designItems ?? []).some((i) => i.kind === section && after(i.updatedAt));
}
