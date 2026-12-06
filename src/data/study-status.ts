import type { Study, StudyStatus } from '../types';

/**
 * Study status metadata, shared by the studies index and detail views.
 *
 * Kept out of the view files so both can import it without either becoming a
 * mixed module — and so the labels stay identical wherever status is shown.
 */
export const studyStatusOptions: { value: StudyStatus; label: string }[] = [
  { value: 'planned', label: 'Planned' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'collecting', label: 'Collecting data' },
  { value: 'analyzing', label: 'Analyzing' },
  { value: 'complete', label: 'Complete' },
  { value: 'abandoned', label: 'Abandoned' },
];

export const studyStatusLabels: Record<StudyStatus, string> = {
  planned: 'Planned',
  in_progress: 'In progress',
  collecting: 'Collecting data',
  analyzing: 'Analyzing',
  complete: 'Complete',
  abandoned: 'Abandoned',
};

export const studyStatusColors: Record<StudyStatus, string> = {
  planned: 'var(--status-not-started)',
  in_progress: 'var(--status-exploring)',
  collecting: 'var(--theme-ai-tech)',
  analyzing: 'var(--status-has-findings)',
  complete: 'var(--status-concluded)',
  abandoned: 'var(--text-ghost)',
};

/** Abandoned studies leave the working view for the Archive. */
export const isArchivedStudy = (study: Study): boolean => study.status === 'abandoned';

/**
 * The study "My study" opens: the most recently touched one that isn't
 * archived. Null when the project has none, so the caller can offer to start
 * one.
 */
export const currentStudy = (studies: Study[]): Study | null =>
  studies
    .filter((s) => !isArchivedStudy(s))
    .reduce<Study | null>((best, s) => (best && best.updatedAt >= s.updatedAt ? best : s), null);
