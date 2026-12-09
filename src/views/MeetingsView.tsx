import { useState } from 'react';
import type { Meeting, Study, View } from '../types';
import { useUserData } from '../hooks/useUserData';
import { currentStudy } from '../data/study-status';
import Icon from '../components/common/Icon';
import EmptyState from '../components/common/EmptyState';
import ActionMenu from '../components/common/ActionMenu';
import ConfirmDelete from '../components/common/ConfirmDelete';
import MarkdownPreview from '../components/common/MarkdownPreview';
import {
  formatMeetingDate,
  hasNotes,
  localDateKey,
  meetingsNewestFirst,
  nextMeeting,
} from '../../api/_meetings';

/**
 * Meetings about the study being worked on (Thesis Workshop piece 6). Before:
 * the agenda picked from What's soft. After: three optional prompts, or
 * Revisit later. Low pressure on purpose — a meeting with no notes is fine,
 * and nothing here is ever "overdue".
 */
export default function MeetingsView({ onNavigate }: { onNavigate: (view: View) => void }) {
  const { studies, activeProject, addMeeting } = useUserData();
  const study = currentStudy(studies);
  const [newDate, setNewDate] = useState('');

  if (!study) {
    return (
      <div className="main-inner">
        <EmptyState
          icon="orbit"
          text={`${activeProject.name} has no study in progress, so there are no meetings to prepare for.`}
          action={{ label: 'Start a study', onClick: () => onNavigate({ name: 'studies' }) }}
        />
      </div>
    );
  }

  const today = localDateKey(new Date());
  const meetings = meetingsNewestFirst(study.meetings ?? []);
  const next = nextMeeting(meetings, today);
  const rest = meetings.filter((m) => m.id !== next?.id);

  return (
    <div className="main-inner">
      <div className="view-header">
        <div className="view-header-label">{study.title}</div>
        <h1 className="view-header-title">Meetings</h1>
        <p className="view-header-subtitle">
          Before: pick what to ask. After: jot what you remember. A few words is plenty.
        </p>
      </div>

      <form
        className="meeting-add"
        onSubmit={(e) => {
          e.preventDefault();
          addMeeting(study.id, newDate || undefined);
          setNewDate('');
        }}
      >
        <label className="detail-label" htmlFor="new-meeting-date">
          Add a meeting
        </label>
        <div className="meeting-add-row">
          <input
            id="new-meeting-date"
            className="text-input meeting-date-input"
            type="date"
            value={newDate}
            onChange={(e) => setNewDate(e.target.value)}
          />
          <button type="submit" className="btn btn-sm btn-labelled">
            <Icon name="plus" size={12} /> Add{newDate ? '' : ' (date later)'}
          </button>
        </div>
      </form>

      {next ? (
        <MeetingCard study={study} meeting={next} today={today} isNext onNavigate={onNavigate} />
      ) : (
        <section className="meeting-card paper index-card">
          <h2 className="meeting-title">Next meeting</h2>
          <p className="meeting-gentle">
            Nothing planned yet. Tap Bring it on anything in What's soft and it lands here.
          </p>
          <button type="button" className="btn btn-sm" onClick={() => onNavigate({ name: 'my-study' })}>
            Back to my study
          </button>
        </section>
      )}

      {rest.map((m) => (
        <MeetingCard key={m.id} study={study} meeting={m} today={today} onNavigate={onNavigate} />
      ))}
    </div>
  );
}

const PROMPTS: { key: 'liked' | 'pushed' | 'nextSteps'; label: string; hint: string }[] = [
  { key: 'liked', label: 'What he liked or agreed to', hint: 'e.g. the three instruments' },
  { key: 'pushed', label: 'What he pushed on', hint: 'e.g. session length' },
  { key: 'nextSteps', label: 'What I’m doing next', hint: 'e.g. email a second reader' },
];

function MeetingCard({
  study,
  meeting,
  today,
  isNext = false,
  onNavigate,
}: {
  study: Study;
  meeting: Meeting;
  today: string;
  isNext?: boolean;
  onNavigate: (view: View) => void;
}) {
  const { updateMeeting, deleteMeeting } = useUserData();
  const [jotting, setJotting] = useState(false);
  const [vals, setVals] = useState({ liked: '', pushed: '', nextSteps: '' });
  const happened = !!meeting.date && meeting.date <= today;
  const noted = hasNotes(meeting);
  const dateId = `meeting-date-${meeting.id}`;

  const startJotting = () => {
    setVals({ liked: meeting.liked ?? '', pushed: meeting.pushed ?? '', nextSteps: meeting.nextSteps ?? '' });
    setJotting(true);
  };

  const title = meeting.date
    ? formatMeetingDate(meeting.date, today)
    : isNext
      ? 'Next meeting'
      : 'Meeting, date not set';

  return (
    <section className={`meeting-card paper index-card${isNext ? ' meeting-card-next' : ''}`} aria-label={title}>
      <div className="meeting-head">
        <h2 className="meeting-title">
          {isNext && meeting.date ? `Next meeting · ${title}` : title}
        </h2>
        <div className="meeting-head-actions">
          <label className="visually-hidden" htmlFor={dateId}>
            Meeting date
          </label>
          <input
            id={dateId}
            className="text-input meeting-date-input"
            type="date"
            value={meeting.date ?? ''}
            onChange={(e) => updateMeeting(study.id, meeting.id, { date: e.target.value || undefined })}
          />
          <ActionMenu label="More meeting actions">
            {() => (
              <ConfirmDelete
                label="meeting"
                onConfirm={() => deleteMeeting(study.id, meeting.id)}
                compact
                detail={noted ? 'Your notes go with it.' : undefined}
              />
            )}
          </ActionMenu>
        </div>
      </div>

      {(meeting.agenda.length > 0 || isNext) && (
        <div className="meeting-agenda">
          <div className="meeting-label">To bring</div>
          {meeting.agenda.length === 0 ? (
            <p className="meeting-gentle">Tap Bring it on anything in What's soft to add it here.</p>
          ) : (
            <ul className="meeting-agenda-list">
              {meeting.agenda.map((a) => (
                <li key={a.key} className="meeting-agenda-item">
                  <span className="meeting-agenda-text">{a.text}</span>
                  <span className="meeting-agenda-where">{a.where}</span>
                  {!happened && (
                    <button
                      type="button"
                      className="scratch-jot-delete"
                      aria-label={`Take "${a.text}" off the agenda`}
                      title="Take off the agenda"
                      onClick={() =>
                        updateMeeting(study.id, meeting.id, {
                          agenda: meeting.agenda.filter((x) => x.key !== a.key),
                        })
                      }
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {jotting ? (
        <form
          className="meeting-jot"
          onSubmit={(e) => {
            e.preventDefault();
            updateMeeting(study.id, meeting.id, { ...vals, revisitLater: false });
            setJotting(false);
          }}
        >
          <p className="meeting-gentle">Rough notes are fine. Fill in any of these, or none.</p>
          {PROMPTS.map((p) => (
            <div key={p.key}>
              <label className="detail-label" htmlFor={`${p.key}-${meeting.id}`}>
                {p.label}
              </label>
              <textarea
                id={`${p.key}-${meeting.id}`}
                className="text-input"
                rows={2}
                value={vals[p.key]}
                placeholder={p.hint}
                onChange={(e) => setVals((v) => ({ ...v, [p.key]: e.target.value }))}
              />
            </div>
          ))}
          <div className="study-inline-form-actions">
            <button type="submit" className="btn btn-primary btn-sm">
              Save what I remember
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                updateMeeting(study.id, meeting.id, { revisitLater: true });
                setJotting(false);
              }}
            >
              Revisit later
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setJotting(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : noted ? (
        <div className="meeting-notes">
          {PROMPTS.filter((p) => meeting[p.key]).map((p) => (
            <div key={p.key} className="meeting-note">
              <span className="meeting-label">{p.label}</span>
              <MarkdownPreview content={meeting[p.key]!} />
            </div>
          ))}
          <button type="button" className="btn btn-sm btn-labelled" onClick={startJotting}>
            <Icon name="edit" size={12} /> Add to these notes
          </button>
        </div>
      ) : happened ? (
        <div className="meeting-notes">
          <p className="meeting-gentle">
            {meeting.revisitLater
              ? 'Parked. It stays here quietly, no reminders.'
              : 'No notes yet. That’s okay. Jot whatever you remember, or leave it.'}
          </p>
          <button type="button" className="btn btn-sm btn-labelled" onClick={startJotting}>
            <Icon name="edit" size={12} /> Add what I remember
          </button>
        </div>
      ) : isNext ? (
        <p className="meeting-gentle meeting-after-hint">
          After the meeting, jot what you remember here.{' '}
          <button type="button" className="origin-make-yours" onClick={startJotting}>
            Jot now
          </button>
        </p>
      ) : null}

      {isNext && (
        <button type="button" className="meeting-back" onClick={() => onNavigate({ name: 'my-study' })}>
          Pick more from What's soft →
        </button>
      )}
    </section>
  );
}
