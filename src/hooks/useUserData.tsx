import { useState, useCallback, useEffect, useMemo, useRef, createContext, useContext } from 'react';
import { useSession } from './useSession';
import type {
  AppUserData,
  Project,
  QuestionUserData,
  QuestionStatus,
  ResearchNote,
  UserSource,
  LibraryArticle,
  Excerpt,
  ArticleStatus,
  FlatQuestion,
  ResearchTheme,
  ResearchQuestion,
  UserPreferences,
  ProjectViewState,
  Study,
  StudyStatus,
  Hypothesis,
  Decision,
  DecisionStatus,
  Provenance,
  SummarySource,
  Connection,
  ConnectionNodeType,
  ConnectionRelation,
  Thought,
  Meeting,
  MeetingAgendaItem,
  StudySection,
  ThoughtKind,
  DesignItem,
  DesignItemFields,
  DesignItemKind,
  DesignItemStatus,
} from '../types';
import {
  saveUserData,
  STORAGE_KEY,
  migrateData,
  loadUserDataForOwner,
  clearDataCache,
  loadSyncState,
  saveSyncState,
  saveUnsyncedBackup,
  unsyncedBackupSavedAt,
  clearUnsyncedBackup,
} from '../lib/storage';
import { createId } from '../lib/ids';
import { fetchRemoteData, pushRemoteData, pushOpsRemote } from '../lib/api';
import { diffToOps } from '../lib/diff-to-ops';
import { buildChains } from '../lib/revision-chains';
import type { Op } from '../types/ops';
import { lookupOpenAccess } from '../../api/_scholar';
import {
  connectionsTouching,
  withConnections,
  withoutConnectionsTo,
  withConnectionsRestored,
} from '../../api/_connections';
import {
  normalizeDesignFields,
  designChains,
  designItemIdsOf,
  designItemLabel,
  DESIGN_ITEM_NOUNS,
  replaceLinks,
  repointConnections,
  moveOpenDecisions,
  withDecisionSettled,
  type SettleOptions,
} from '../../api/_design-items';
import { withThoughts, withoutThoughtLinksTo, withThoughtLinksRestored, kindFields } from '../../api/_thoughts';
import { withAgendaToggled, localDateKey, normalizeMeetings, type SoftItem } from '../../api/_meetings';
import { applyPreferences, resolvePreferences, resolveViewState } from '../lib/preferences';
import { useUndo, describeItem } from './useUndo';

export type SyncStatus = 'saved' | 'saving' | 'error' | 'offline' | 'conflict';
export type BackendStatus = 'unknown' | 'ok' | 'unavailable';

/**
 * How many times a rejected push will rebase and retry before giving up.
 *
 * Each round trip re-reads the winning blob and replays local mutations on top
 * of it, so a couple of retries clears any realistic collision. Losing three in
 * a row means something is writing continuously; surfacing that as a conflict
 * beats forcing, which is the behaviour that destroyed data in the first place.
 */
const MAX_REBASE_ATTEMPTS = 3;

function createDefaultQuestionData(): QuestionUserData {
  return {
    status: 'not_started',
    starred: false,
    notes: [],
    userSources: [],
  };
}

/**
 * Linking an article or writing a note is work on a question, so a question
 * still at "Not started" moves to "Exploring". Forward only, and only from Not
 * started — a status Nae set by hand is never overridden. The MCP applies the
 * same rule (api/_connections.ts, startQuestion).
 */
function startQuestion(
  questions: Record<string, QuestionUserData>,
  questionId: string,
): Record<string, QuestionUserData> {
  const existing = questions[questionId];
  if (existing && existing.status !== 'not_started') return questions;
  return {
    ...questions,
    [questionId]: { ...(existing ?? createDefaultQuestionData()), status: 'exploring' },
  };
}

// ── Helper: flatten themes into FlatQuestion[] ──

function flattenThemes(themes: ResearchTheme[]): FlatQuestion[] {
  return themes.flatMap((theme) =>
    theme.questions.map((q, i) => ({
      ...q,
      themeId: theme.id,
      themeLabel: theme.theme,
      themeColor: theme.color,
      questionIndex: i,
    }))
  );
}

function normalizeQuote(q: string): string {
  return q.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Nulls every pointer at `removedId` inside a study.
 *
 * Called after deleting a hypothesis or decision so the revision chain never
 * dangles — the app-side equivalent of the ON DELETE SET NULL that the
 * superseded_by and hypothesis_id foreign keys carry in Postgres.
 */
function clearReferencesTo(study: Study, removedId: string): Study {
  return {
    ...study,
    hypotheses: study.hypotheses.map((h) =>
      h.supersededBy === removedId ? { ...h, supersededBy: null } : h
    ),
    decisions: study.decisions.map((d) => {
      if (d.supersededBy !== removedId && d.hypothesisId !== removedId) return d;
      return {
        ...d,
        supersededBy: d.supersededBy === removedId ? null : d.supersededBy,
        hypothesisId: d.hypothesisId === removedId ? null : d.hypothesisId,
      };
    }),
  };
}

/**
 * Sets a study's design items. `designItems` is absent rather than [] on a
 * study with none (see Study.designItems), so every write goes through here.
 */
function withDesignItems(st: Study, next: DesignItem[]): Study {
  if (next.length > 0) return { ...st, designItems: next };
  const stripped = { ...st };
  delete stripped.designItems;
  return stripped;
}

const isLive = <T extends { deletedAt?: string | null }>(x: T): boolean => !x.deletedAt;

function getActiveProject(data: AppUserData): Project {
  const live = data.projects.filter(isLive);
  return (
    live.find((p) => p.id === data.activeProjectId) ||
    live[0] ||
    // Everything is soft-deleted. Falling back to a deleted project beats
    // returning undefined and crashing every consumer of activeProject.
    data.projects.find((p) => p.id === data.activeProjectId) ||
    data.projects[0]
  );
}

function useUserDataHook() {
  const { account, sessionExpired } = useSession();
  const userId = account?.id;
  const { pushUndo } = useUndo();
  // Resolved once, at first render. `ownerChanged` means the cached blob
  // belonged to a different account and has been discarded; the mount effect
  // reads it to also drop the service worker's /api/data entry.
  const [initialLoad] = useState(() => loadUserDataForOwner(userId));
  const [data, setData] = useState<AppUserData>(initialLoad.data);
  const cacheResetDoneRef = useRef(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('saved');
  // A previous session's unsent copy that could not be applied — shown by
  // UnsyncedBackupNotice until Nae downloads or dismisses it. Never applied.
  const [unsyncedBackupAt, setUnsyncedBackupAt] = useState<string | null>(unsyncedBackupSavedAt);
  const dismissUnsyncedBackup = useCallback(() => {
    clearUnsyncedBackup();
    setUnsyncedBackupAt(null);
  }, []);
  // Whether /api/* is actually answering. 'unknown' until the first attempt
  // resolves; 'unavailable' means what is on screen is local-only and may not
  // be this account's real data, which the app has to say out loud.
  const [backendStatus, setBackendStatus] = useState<BackendStatus>('unknown');
  const [backendReason, setBackendReason] = useState<string | null>(null);
  /**
   * How many local mutations the server has not accepted yet.
   *
   * State rather than a read of pendingOpsRef during render: a ref does not
   * trigger a re-render, so the banner could show a stale count. Updated at
   * exactly the points syncStatus is, which are the moments it can change.
   */
  const [unsyncedCount, setUnsyncedCount] = useState(0);
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const latestDataRef = useRef<AppUserData>(data);
  /**
   * The server revision this client's copy is based on.
   *
   * Every push states it, and the server refuses to apply a push whose base is
   * no longer current — that is what stops the app's whole-blob push from
   * silently erasing an MCP or ThreadBrain write. 0 means "nothing known to be
   * stored yet"; a real stored blob is always at 1 or higher, so pushing before
   * the first fetch resolves conflicts and rebases rather than clobbering.
   */
  const serverRevRef = useRef<number>(0);
  /**
   * Mutations applied locally but not yet accepted by the server.
   *
   * `persist` updaters are pure functions of previous state, which is precisely
   * what a rebase needs: when a push is refused, replaying this queue onto the
   * blob that won reproduces the user's edits on top of the other writer's,
   * instead of one side losing.
   */
  const pendingOpsRef = useRef<Array<(prev: AppUserData) => AppUserData>>([]);
  /**
   * The delta actually sent to the server: entity-level ops derived from each
   * mutation's (prev, next) pair.
   *
   * Kept alongside the updaters rather than instead of them — the updaters are
   * what a rebase replays, and the ops are recomputed from the rebased result.
   */
  const opQueueRef = useRef<Op[]>([]);
  /**
   * Unsent changes a previous page load left behind (the in-memory queues
   * above die with the tab). Read once, after the owner check has had the
   * chance to discard another account's, and before anything can overwrite
   * the stored copy. Cleared once the mount effect has replayed them.
   */
  const [restoredSync] = useState(() => loadSyncState());
  const restoredOpsRef = useRef<Op[]>(restoredSync.ops);

  /**
   * Mirror the unsent queue to localStorage. Called wherever the queue or the
   * base revision moves, so a reload always knows whether it holds edits the
   * server has not seen — which is the question the load path has to answer.
   */
  const recordSyncState = useCallback(() => {
    const restored = restoredOpsRef.current;
    saveSyncState({
      baseRev: restored.length > 0 ? restoredSync.baseRev : serverRevRef.current,
      ops: [...restored, ...opQueueRef.current],
    });
  }, [restoredSync]);

  // Keep ref in sync with state
  useEffect(() => {
    latestDataRef.current = data;
  }, [data]);

  /**
   * Push local state, rebasing onto whatever the server has if it refuses.
   *
   * Adopting the server copy wholesale would drop the user's unsent edits;
   * forcing would drop the other writer's. Replaying the pending queue onto the
   * winning blob keeps both.
   */
  const pushNow = useCallback(async () => {

    // Falls back to the whole document when the server says a delta cannot be
    // applied — an account whose relational copy is not representable yet, or a
    // deployment without the PATCH route.
    let useDeltas = true;

    for (let attempt = 1; attempt <= MAX_REBASE_ATTEMPTS; attempt++) {
      // Anything queued past this point arrived after the payload was
      // serialized and belongs to the next push, so only this many entries are
      // settled by an accepted response.
      const carried = pendingOpsRef.current.length;
      const carriedOps = opQueueRef.current.length;

      const result = useDeltas
        ? await pushOpsRemote(opQueueRef.current, serverRevRef.current)
        : await pushRemoteData(latestDataRef.current, serverRevRef.current);

      if (result.status === 'full-sync-required') {
        console.warn('[sync] Server declined the delta —', result.reason, '— sending the full document.');
        useDeltas = false;
        continue;
      }

      if (result.status === 'signed-out') {
        // Nothing was applied, and the edits are already queued in localStorage
        // (recordSyncState). Signing back in replays them on load.
        setUnsyncedCount(pendingOpsRef.current.length);
        setSyncStatus('offline');
        sessionExpired();
        return;
      }

      if (result.status === 'ok') {
        serverRevRef.current = result.rev;
        pendingOpsRef.current = pendingOpsRef.current.slice(carried);
        opQueueRef.current = opQueueRef.current.slice(carriedOps);
        recordSyncState();
        setUnsyncedCount(pendingOpsRef.current.length);
        setSyncStatus(pendingOpsRef.current.length > 0 ? 'saving' : 'saved');
        setBackendStatus('ok');
        return;
      }

      if (result.status === 'unavailable') {
        setUnsyncedCount(pendingOpsRef.current.length);
        setSyncStatus('offline');
        setBackendStatus('unavailable');
        setBackendReason(result.reason);
        return;
      }

      // Refused: another writer got there first and nothing of theirs was
      // overwritten. Rebuild local state as (their blob + our pending edits).
      console.warn(
        '[sync] Push refused — base rev', serverRevRef.current,
        'is stale, server is at rev', result.rev + '.',
        'Rebasing', pendingOpsRef.current.length, 'local change(s).',
        `Attempt ${attempt}/${MAX_REBASE_ATTEMPTS}.`,
      );
      serverRevRef.current = result.rev;
      const base = migrateData(result.current as unknown as Record<string, unknown>);
      const rebased = pendingOpsRef.current.reduce((acc, op) => op(acc), base);
      // The queued ops were computed against the base that just lost, so they
      // describe the wrong starting point. Recompute them from the rebase —
      // the diff between what won and what we now want is exactly the delta.
      opQueueRef.current = diffToOps(base, rebased);
      recordSyncState();
      saveUserData(rebased);
      latestDataRef.current = rebased;
      setData(rebased);
      setBackendStatus('ok');
    }

    // Still losing after three rebases. The local edits are intact on screen
    // and in localStorage, and nothing of anyone else's has been overwritten.
    console.error('[sync] Gave up rebasing after', MAX_REBASE_ATTEMPTS, 'attempts.');
    setUnsyncedCount(pendingOpsRef.current.length);
    setSyncStatus('conflict');
  }, [recordSyncState, sessionExpired]);

  /**
   * Push right now, skipping the debounce.
   *
   * The conflict and offline states are otherwise dead ends: nothing retries
   * until the next mutation happens to schedule a push, so a user who stops
   * typing sits on unsynced work with no way forward.
   */
  const retrySync = useCallback(() => {
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    setSyncStatus('saving');
    void pushNow();
  }, [pushNow]);

  // Debounced push to server
  const schedulePush = useCallback(() => {
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    setSyncStatus('saving');
    pushTimerRef.current = setTimeout(() => { void pushNow(); }, 500);
  }, [pushNow]);

  const persist = useCallback((updater: (prev: AppUserData) => AppUserData) => {
    // Applied outside setData deliberately. React may invoke a setData callback
    // more than once, and both queues must hold each mutation exactly once —
    // and the op diff needs `prev` and `next` together, which only this side
    // has. latestDataRef is updated synchronously, so two persists in the same
    // tick still chain correctly.
    const prev = latestDataRef.current;
    const next = updater(prev);

    pendingOpsRef.current.push(updater);
    opQueueRef.current.push(...diffToOps(prev, next));
    recordSyncState();
    setUnsyncedCount(pendingOpsRef.current.length);

    saveUserData(next);
    latestDataRef.current = next;
    setData(next);
    schedulePush();
  }, [schedulePush, recordSyncState]);

  // Helper: update only the active project's data
  const persistProject = useCallback(
    (updater: (project: Project) => Project) => {
      persist((prev) => ({
        ...prev,
        projects: prev.projects.map((p) =>
          p.id === prev.activeProjectId ? updater(p) : p
        ),
      }));
    },
    [persist]
  );

  /**
   * Read the active project as it stands right now, outside a state updater.
   *
   * Deletes need to capture what they are about to remove — and its index — so
   * undo can put it back exactly where it was. Doing that inside a `persist`
   * updater would mean a side effect in a function React is free to call twice,
   * so the capture reads the ref instead.
   */
  const snapshotProject = useCallback((): Project | null => {
    const d = latestDataRef.current;
    return d.projects.find((p) => p.id === d.activeProjectId) ?? d.projects[0] ?? null;
  }, []);

  /**
   * The connection half of a delete. Connections point at items by id, not by
   * foreign key, so deleting an item has to remove its connections itself.
   * Returns what it removed so the delete's undo can put them back.
   */
  const dropConnectionsTo = useCallback(
    (ids: Set<string>): Connection[] => {
      const project = snapshotProject();
      const removed = project ? connectionsTouching(project, ids) : [];
      if (removed.length > 0) persistProject((p) => withoutConnectionsTo(p, ids));
      return removed;
    },
    [snapshotProject, persistProject]
  );

  const restoreConnections = useCallback(
    (removed: Connection[]) => {
      if (removed.length > 0) persistProject((p) => withConnectionsRestored(p, removed));
    },
    [persistProject]
  );

  /**
   * The thought half of a delete: thoughts link to articles, questions and
   * studies by id, so deleting one strips it from every thought. Returns the
   * thoughts as they were, so Undo can put the links back.
   */
  const dropThoughtLinksTo = useCallback(
    (ids: Set<string>): Thought[] => {
      const project = snapshotProject();
      const before = project ? withoutThoughtLinksTo(project, ids).before : [];
      if (before.length > 0) persistProject((p) => withoutThoughtLinksTo(p, ids).project);
      return before;
    },
    [snapshotProject, persistProject]
  );

  const restoreThoughtLinks = useCallback(
    (saved: Thought[]) => {
      if (saved.length > 0) persistProject((p) => withThoughtLinksRestored(p, saved));
    },
    [persistProject]
  );

  // On mount: fetch from server, merge with localStorage
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // A different account was cached on this device. Its localStorage copy is
      // already gone; the offline cache has to go too, or NetworkFirst can serve
      // their /api/data response to this user.
      if (initialLoad.ownerChanged && !cacheResetDoneRef.current) {
        cacheResetDoneRef.current = true;
        await clearDataCache();
      }
      const result = await fetchRemoteData();
      if (cancelled) return;

      if (result.status === 'signed-out') {
        sessionExpired();
        return;
      }

      if (result.status === 'unavailable') {
        // Do NOT schedulePush and do NOT let seeded defaults pass for real data.
        // Whatever is on screen came from localStorage (or is a fresh seed), and
        // the user has to be told, or an empty seed reads as "my research is gone".
        console.error('[load] Backend unavailable —', result.reason);
        setBackendStatus('unavailable');
        setBackendReason(result.reason);
        setSyncStatus('offline');
        return;
      }

      setBackendStatus('ok');
      setBackendReason(null);

      if (result.status === 'ok') {
        const remote = result.data;
        // Whatever we do next is based on this revision.
        serverRevRef.current = result.rev;
        // Always migrate remote data — it may be in an older format (v1–v3)
        const migratedRemote = migrateData(remote as unknown as Record<string, unknown>);
        const remoteArticles = migratedRemote.projects?.reduce((sum, p) => sum + (p.library?.length ?? 0), 0) ?? 0;
        console.log('[load] Remote data fetched. Articles:', remoteArticles, 'lastModified:', migratedRemote.lastModified);
        const hasLocalData = localStorage.getItem(STORAGE_KEY) !== null;
        const restoredOps = restoredOpsRef.current;

        const adoptRemote = (remoteData: AppUserData): void => {
          setData(remoteData);
          latestDataRef.current = remoteData;
          // Keep the server's stamp. Stamping "now" is what made an untouched
          // cache look newer than the server on the next load.
          saveUserData(remoteData, { keepStamp: true });
        };

        // The local cache is only ever worth more than the server's copy when
        // it holds edits the server never accepted — and that is recorded
        // explicitly now, not inferred from timestamps. Browsing, filtering or
        // simply having loaded once can no longer make a stale tab "win".
        if (!hasLocalData || restoredOps.length === 0) {
          console.log('[load] No unsent local changes — using remote.');
          adoptRemote(migratedRemote);
          recordSyncState();
        } else {
          const local = latestDataRef.current;
          console.log(
            '[load] Replaying', restoredOps.length, 'unsent change(s) from a previous session',
            '(made against rev', restoredSync.baseRev + ', server is at rev', result.rev + ').',
          );

          // Entity-level ops apply onto the server's CURRENT state, so another
          // writer's work since then (a Marginalia highlight, an MCP edit)
          // survives alongside these. That is the whole point: never push the
          // old cache over them.
          let rev = result.rev;
          let outcome: 'ok' | 'unavailable' | 'signed-out' | 'unappliable' = 'unappliable';
          let reason = 'gave up after repeated conflicts';
          for (let attempt = 1; attempt <= MAX_REBASE_ATTEMPTS; attempt++) {
            const push = await pushOpsRemote(restoredOps, rev);
            if (push.status === 'ok') { outcome = 'ok'; break; }
            if (push.status === 'unavailable') { outcome = 'unavailable'; reason = push.reason; break; }
            if (push.status === 'signed-out') { outcome = 'signed-out'; break; }
            if (push.status === 'conflict') { rev = push.rev; continue; }

            // The server cannot apply the delta. The whole local copy is only
            // a safe substitute when nobody has written since these changes
            // were made — then it is exactly "server + them".
            reason = push.reason;
            if (restoredSync.baseRev !== rev) break;
            const whole = await pushRemoteData(local, rev);
            if (whole.status === 'ok') outcome = 'ok';
            else if (whole.status === 'unavailable') { outcome = 'unavailable'; reason = whole.reason; }
            else if (whole.status === 'signed-out') outcome = 'signed-out';
            break;
          }

          if (outcome === 'signed-out') {
            // Still queued; they replay after the next sign-in.
            sessionExpired();
            return;
          }

          if (outcome === 'unavailable') {
            // Keep them queued for the next load; show what we have.
            console.error('[load] Could not replay unsent changes —', reason);
            setSyncStatus('offline');
            return;
          }

          restoredOpsRef.current = [];
          if (outcome === 'unappliable') {
            // Never overwrite the server with this copy. Keep it recoverable
            // and say so loudly.
            console.error(
              '[load] Unsent changes from a previous session could not be applied (' + reason + ').',
              'The server copy is being used; the local copy is saved under localStorage "threadnotes-unsynced-backup".',
            );
            saveUnsyncedBackup(local);
            setUnsyncedBackupAt(unsyncedBackupSavedAt());
          } else {
            console.log('[load] Unsent changes replayed onto the server copy.');
          }

          const fresh = await fetchRemoteData();
          if (cancelled) return;
          if (fresh.status === 'ok') {
            serverRevRef.current = fresh.rev;
            adoptRemote(migrateData(fresh.data as unknown as Record<string, unknown>));
          } else {
            // Re-read failed. Revision 0 matches nothing stored, so the next
            // poll adopts the server copy and any push rebases onto it.
            serverRevRef.current = 0;
            if (outcome === 'unappliable') adoptRemote(migratedRemote);
          }
          recordSyncState();
        }
      } else {
        // status === 'empty': the backend is healthy and has no row for this
        // user yet, so seeding local data up is the correct thing to do.
        console.log('[load] No remote data for this user — pushing local to Neon.');
        schedulePush();
      }
    })();
    return () => { cancelled = true; };
  }, [schedulePush, initialLoad, recordSyncState, restoredSync, sessionExpired]);

  // Re-read localStorage when modified externally (e.g., by the browser extension)
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue);
          // StorageEvent only fires in OTHER tabs of the same origin, so this
          // is another ThreadNotes tab that just saved — and that tab is
          // already pushing it. Adopt the value; do not push, and do not queue
          // an op. Queueing `() => parsed` here (which is all a whole-blob
          // write allows) would override a concurrent MCP or ThreadBrain write
          // on the next rebase instead of merging with it.
          //
          // The Chrome extension used to be the other source of this event. It
          // now writes through /api/excerpts and never touches localStorage,
          // which is what let this become a plain adopt.
          setData(parsed);
          latestDataRef.current = parsed;
        } catch { /* ignore malformed data */ }
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []); // adopt-only — nothing in here depends on props or state

  // Poll for remote changes (e.g., excerpts written by ThreadBrain via /api/excerpts)
  useEffect(() => {
    if (backendStatus !== 'ok') return;

    const POLL_MS = 30_000;

    const runPoll = async () => {
      if (document.visibilityState !== 'visible') return;
      const result = await fetchRemoteData();
      if (result.status === 'signed-out') {
        sessionExpired();
        return;
      }
      if (result.status !== 'ok') return;

      // Revision, not timestamp. The stamps could not distinguish "someone else
      // wrote" from "our own write came back", and an equal stamp resolved
      // neither way; the revision counter says exactly whether the stored blob
      // has moved past the one this client is based on.
      if (result.rev === serverRevRef.current) return;

      if (pendingOpsRef.current.length > 0) {
        // Unsent local edits. Adopting the remote copy here would discard them;
        // the queued push will conflict and rebase onto this same state, which
        // keeps both sides.
        console.log('[poll] Remote moved to rev', result.rev, '— deferring to the pending push to rebase.');
        return;
      }

      const migratedRemote = migrateData(result.data as unknown as Record<string, unknown>);
      serverRevRef.current = result.rev;
      setData(migratedRemote);
      latestDataRef.current = migratedRemote;
      saveUserData(migratedRemote, { keepStamp: true });
      recordSyncState();
      // Do NOT call schedulePush() — would create an infinite push loop
    };

    pollIntervalRef.current = setInterval(runPoll, POLL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') runPoll();
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [backendStatus, recordSyncState, sessionExpired]); // latestDataRef is a ref (always current); migrateData/saveUserData/fetchRemoteData are module-level stable

  // ── Active project ──

  const activeProject = useMemo(() => getActiveProject(data), [data]);

  // ── Display preferences & remembered view state ──

  const preferences = useMemo(() => resolvePreferences(data), [data]);

  // Reflect onto the root element so density and motion are pure CSS, the way
  // data-theme already works — no component needs to know about them.
  useEffect(() => {
    applyPreferences(preferences);
  }, [preferences]);

  const setPreference = useCallback(
    <K extends keyof UserPreferences>(key: K, value: UserPreferences[K]) => {
      persist((prev) => ({
        ...prev,
        preferences: { ...resolvePreferences(prev), [key]: value },
      }));
    },
    [persist],
  );

  const viewState = useMemo(
    () => resolveViewState(data, data.activeProjectId),
    [data],
  );

  /**
   * Merge a patch into the active project's remembered view state.
   *
   * Writes go through `persist`, so they hit localStorage immediately and the
   * server on the usual 500ms debounce — a filter typed character by character
   * still results in one push.
   */
  const setViewState = useCallback(
    (patch: Partial<ProjectViewState>) => {
      // No-op guard. A view that seeds its state from here writes the same
      // values straight back on mount; without this, merely opening the
      // Library would bump lastModified and trigger a server push on every
      // single visit.
      const snapshot = latestDataRef.current;
      const current = resolveViewState(snapshot, snapshot.activeProjectId);
      if (JSON.stringify(current) === JSON.stringify({ ...current, ...patch })) return;

      persist((prev) => {
        const projectId = prev.activeProjectId;
        const prevState = resolveViewState(prev, projectId);
        return {
          ...prev,
          viewState: {
            ...(prev.viewState ?? {}),
            [projectId]: { ...prevState, ...patch },
          },
        };
      });
    },
    [persist],
  );

  // Convenience accessors for the active project's data.
  // `themes` excludes soft-deleted ones: this is the single chokepoint every
  // view reads through, so filtering here hides them from counts, filters,
  // search and export in one place.
  const themes = useMemo(() => activeProject.themes.filter(isLive), [activeProject]);
  const deletedThemes = useMemo(
    () => activeProject.themes.filter((t) => !isLive(t)),
    [activeProject]
  );
  const visibleProjects = useMemo(() => data.projects.filter(isLive), [data.projects]);
  const deletedProjects = useMemo(() => data.projects.filter((p) => !isLive(p)), [data.projects]);
  const questions = activeProject.questions;
  const journal = activeProject.journal;
  const library = activeProject.library;

  // ── Project CRUD ──

  const switchProject = useCallback(
    (projectId: string) => {
      persist((prev) => ({ ...prev, activeProjectId: projectId }));
    },
    [persist]
  );

  const addProject = useCallback(
    (project: Omit<Project, 'id' | 'createdAt' | 'themes' | 'questions' | 'journal' | 'library'>) => {
      const newProject: Project = {
        ...project,
        id: createId(),
        createdAt: new Date().toISOString(),
        themes: [],
        questions: {},
        journal: [],
        library: [],
      };
      persist((prev) => ({
        ...prev,
        projects: [...prev.projects, newProject],
        activeProjectId: newProject.id,
      }));
      return newProject.id;
    },
    [persist]
  );

  const updateProject = useCallback(
    (projectId: string, updates: Partial<Omit<Project, 'id' | 'createdAt' | 'themes' | 'questions' | 'journal' | 'library'>>) => {
      persist((prev) => ({
        ...prev,
        projects: prev.projects.map((p) =>
          p.id === projectId ? { ...p, ...updates } : p
        ),
      }));
    },
    [persist]
  );

  const deleteProject = useCallback(
    (projectId: string) => {
      const snapshot = latestDataRef.current;
      // "Last project" means the last LIVE one — a soft-deleted project still
      // sits in the array but must not count as somewhere to fall back to.
      const live = snapshot.projects.filter((p) => !p.deletedAt);
      if (live.length <= 1) return;
      const removed = snapshot.projects.find((p) => p.id === projectId);
      if (!removed || removed.deletedAt) return;

      const deletedAt = new Date().toISOString();
      persist((prev) => {
        if (prev.projects.filter((p) => !p.deletedAt).length <= 1) return prev;
        const projects = prev.projects.map((p) =>
          p.id === projectId ? { ...p, deletedAt } : p
        );
        const nextActive =
          prev.activeProjectId === projectId
            ? projects.find((p) => !p.deletedAt)!.id
            : prev.activeProjectId;
        return { ...prev, projects, activeProjectId: nextActive };
      });

      pushUndo({
        description: describeItem('project', removed.name),
        onUndo: () => restoreProject(projectId),
      });
    },
    // restoreProject is declared below and is stable; referencing it here is
    // safe because onUndo only runs after render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [persist, pushUndo]
  );

  /**
   * Clears a project's soft-delete flag and makes it active again.
   *
   * Restoring is just clearing the flag because the delete never took the
   * subtree apart — see ResearchTheme.deletedAt. There is no partial-restore
   * case to get wrong.
   */
  const restoreProject = useCallback(
    (projectId: string) => {
      persist((prev) => ({
        ...prev,
        projects: prev.projects.map((p) =>
          p.id === projectId ? { ...p, deletedAt: null } : p
        ),
        activeProjectId: projectId,
      }));
    },
    [persist]
  );

  // ── Theme/question helpers ──

  const getAllQuestions = useCallback((): FlatQuestion[] => {
    return flattenThemes(themes);
  }, [themes]);

  const getQuestionById = useCallback(
    (questionId: string): FlatQuestion | undefined => {
      return flattenThemes(themes).find((q) => q.id === questionId);
    },
    [themes]
  );

  const getThemeById = useCallback(
    (themeId: string): ResearchTheme | undefined => {
      return themes.find((t) => t.id === themeId);
    },
    [themes]
  );

  // ── Theme CRUD ──

  const addTheme = useCallback(
    (theme: Omit<ResearchTheme, 'questions'> & { questions?: ResearchQuestion[] }) => {
      const newTheme: ResearchTheme = { ...theme, questions: theme.questions || [] };
      persistProject((p) => ({ ...p, themes: [...p.themes, newTheme] }));
    },
    [persistProject]
  );

  const updateTheme = useCallback(
    (themeId: string, updates: Partial<Omit<ResearchTheme, 'id' | 'questions'>>) => {
      persistProject((p) => ({
        ...p,
        themes: p.themes.map((t) => (t.id === themeId ? { ...t, ...updates } : t)),
      }));
    },
    [persistProject]
  );

  /**
   * Soft-deletes a theme.
   *
   * Deliberately does NOT take the cascade apart. The questions stay in
   * `project.questions` and article `linkedQuestions` are untouched; the
   * theme's own `deletedAt` is what hides them, because `themes` is the single
   * accessor every view reads through. The alternative — marking the whole
   * subtree and filtering it in a dozen places — is where orphans come from.
   */
  const deleteTheme = useCallback(
    (themeId: string) => {
      const project = snapshotProject();
      const removed = project?.themes.find((t) => t.id === themeId);
      if (!removed || removed.deletedAt) return;

      const deletedAt = new Date().toISOString();
      persistProject((p) => ({
        ...p,
        themes: p.themes.map((t) => (t.id === themeId ? { ...t, deletedAt } : t)),
      }));

      pushUndo({
        description: describeItem('theme', removed.theme),
        onUndo: () =>
          persistProject((p) => ({
            ...p,
            themes: p.themes.map((t) => (t.id === themeId ? { ...t, deletedAt: null } : t)),
          })),
      });
    },
    [persistProject, snapshotProject, pushUndo]
  );

  /** Clears a theme's soft-delete flag; its subtree was never disturbed. */
  const restoreTheme = useCallback(
    (themeId: string) => {
      persistProject((p) => ({
        ...p,
        themes: p.themes.map((t) => (t.id === themeId ? { ...t, deletedAt: null } : t)),
      }));
    },
    [persistProject]
  );

  // ── Question CRUD ──

  const addQuestion = useCallback(
    (themeId: string, question: Omit<ResearchQuestion, 'id'>): string => {
      const newQuestion: ResearchQuestion = { ...question, id: createId() };
      persistProject((p) => ({
        ...p,
        themes: p.themes.map((t) =>
          t.id === themeId ? { ...t, questions: [...t.questions, newQuestion] } : t
        ),
      }));
      return newQuestion.id;
    },
    [persistProject]
  );

  const updateQuestion = useCallback(
    (themeId: string, questionId: string, updates: Partial<Omit<ResearchQuestion, 'id'>>) => {
      persistProject((p) => ({
        ...p,
        themes: p.themes.map((t) =>
          t.id === themeId
            ? {
                ...t,
                questions: t.questions.map((q) =>
                  q.id === questionId ? { ...q, ...updates } : q
                ),
              }
            : t
        ),
      }));
    },
    [persistProject]
  );

  const deleteQuestion = useCallback(
    (themeId: string, questionId: string) => {
      const project = snapshotProject();
      const themeQuestions = project?.themes.find((t) => t.id === themeId)?.questions ?? [];
      const index = themeQuestions.findIndex((q) => q.id === questionId);
      const removed = index >= 0 ? themeQuestions[index] : null;
      // The cascade: per-question user data, and every article that linked it.
      const removedUserData = project?.questions[questionId];
      const relinkTargets = (project?.library ?? [])
        .filter((a) => a.linkedQuestions.includes(questionId))
        .map((a) => ({ articleId: a.id, linkedQuestions: [...a.linkedQuestions] }));

      // Question-to-question links are symmetric, so the other side holds this
      // id too and would be left pointing at nothing.
      const relinkQuestions = (project?.themes ?? [])
        .flatMap((t) => t.questions)
        .filter((q) => q.relatedQuestions?.includes(questionId))
        .map((q) => ({ questionId: q.id, relatedQuestions: [...q.relatedQuestions!] }));

      // Journal entries filed under this question. Leaving entry.questionId
      // pointing at a deleted question is the exact dangling state the MCP
      // layer refuses to create (validateLinks in _mcp/tools/journal.ts): the
      // entry renders as unlinked but the stale id persists through every
      // later edit. Unlink and keep the entry, matching journal_delete_question.
      const relinkEntries = (project?.journal ?? [])
        .filter((e) => e.questionId === questionId)
        .map((e) => ({ entryId: e.id, updatedAt: e.updatedAt }));

      // Studies link questions the same way articles do, and a hypothesis can
      // name the question it operationalizes. Both would be left dangling.
      const relinkStudies = (project?.studies ?? [])
        .filter(
          (st) =>
            st.linkedQuestions.includes(questionId) ||
            st.hypotheses.some((h) => h.questionId === questionId)
        )
        .map((st) => ({
          studyId: st.id,
          linkedQuestions: [...st.linkedQuestions],
          hypothesisIds: st.hypotheses.filter((h) => h.questionId === questionId).map((h) => h.id),
        }));

      persistProject((p) => {
        const newQuestions = { ...p.questions };
        delete newQuestions[questionId];
        const newLibrary = p.library.map((a) => ({
          ...a,
          linkedQuestions: a.linkedQuestions.filter((q) => q !== questionId),
        }));
        return {
          ...p,
          themes: p.themes.map((t) => {
            const questions = (t.id === themeId
              ? t.questions.filter((q) => q.id !== questionId)
              : t.questions
            ).map((q) => {
              if (!q.relatedQuestions?.includes(questionId)) return q;
              const kept = q.relatedQuestions.filter((id) => id !== questionId);
              // Absent rather than [], matching the relational round-trip.
              if (kept.length > 0) return { ...q, relatedQuestions: kept };
              const stripped = { ...q };
              delete stripped.relatedQuestions;
              return stripped;
            });
            return { ...t, questions };
          }),
          questions: newQuestions,
          library: newLibrary,
          journal: p.journal.map((e) =>
            e.questionId === questionId
              ? { ...e, questionId: null, updatedAt: new Date().toISOString() }
              : e
          ),
          ...(p.studies
            ? {
                studies: p.studies.map((st) => ({
                  ...st,
                  linkedQuestions: st.linkedQuestions.filter((q) => q !== questionId),
                  hypotheses: st.hypotheses.map((h) =>
                    h.questionId === questionId ? { ...h, questionId: null } : h
                  ),
                })),
              }
            : {}),
        };
      });
      const dropped = dropConnectionsTo(new Set([questionId]));
      const droppedThoughts = dropThoughtLinksTo(new Set([questionId]));

      if (!removed) return;
      pushUndo({
        description: describeItem('question', removed.q),
        onUndo: () => {
          restoreThoughtLinks(droppedThoughts);
          persistProject((p) => {
            const relink = new Map(relinkTargets.map((r) => [r.articleId, r.linkedQuestions]));
            const relinkQ = new Map(
              relinkQuestions.map((r) => [r.questionId, r.relatedQuestions]),
            );
            return {
              ...p,
              themes: p.themes.map((t) => {
                const restoredLinks = t.questions.map((q) =>
                  relinkQ.has(q.id) ? { ...q, relatedQuestions: relinkQ.get(q.id)! } : q
                );
                if (t.id !== themeId) return { ...t, questions: restoredLinks };
                const restored = [...restoredLinks];
                restored.splice(Math.min(index, restored.length), 0, removed);
                return { ...t, questions: restored };
              }),
              questions: removedUserData
                ? { ...p.questions, [questionId]: removedUserData }
                : p.questions,
              library: p.library.map((a) =>
                relink.has(a.id) ? { ...a, linkedQuestions: relink.get(a.id)! } : a
              ),
              journal: (() => {
                const restore = new Map(relinkEntries.map((r) => [r.entryId, r.updatedAt]));
                return p.journal.map((e) =>
                  restore.has(e.id)
                    ? { ...e, questionId, updatedAt: restore.get(e.id)! }
                    : e
                );
              })(),
              ...(p.studies
                ? {
                    studies: (() => {
                      const restore = new Map(relinkStudies.map((r) => [r.studyId, r]));
                      return p.studies.map((st) => {
                        const before = restore.get(st.id);
                        if (!before) return st;
                        const hIds = new Set(before.hypothesisIds);
                        return {
                          ...st,
                          linkedQuestions: before.linkedQuestions,
                          hypotheses: st.hypotheses.map((h) =>
                            hIds.has(h.id) ? { ...h, questionId } : h
                          ),
                        };
                      });
                    })(),
                  }
                : {}),
            };
          });
          restoreConnections(dropped);
        },
      });
    },
    [persistProject, snapshotProject, pushUndo, dropConnectionsTo, restoreConnections, dropThoughtLinksTo, restoreThoughtLinks]
  );

  // ── Question user data ──

  const getQuestionData = useCallback(
    (questionId: string): QuestionUserData => {
      return questions[questionId] || createDefaultQuestionData();
    },
    [questions]
  );

  const setStatus = useCallback(
    (questionId: string, status: QuestionStatus) => {
      persistProject((p) => ({
        ...p,
        questions: {
          ...p.questions,
          [questionId]: {
            ...(p.questions[questionId] || createDefaultQuestionData()),
            status,
          },
        },
      }));
    },
    [persistProject]
  );

  const toggleStar = useCallback(
    (questionId: string) => {
      persistProject((p) => {
        const existing = p.questions[questionId] || createDefaultQuestionData();
        return {
          ...p,
          questions: {
            ...p.questions,
            [questionId]: { ...existing, starred: !existing.starred },
          },
        };
      });
    },
    [persistProject]
  );

  const updateSearchPhrases = useCallback(
    (questionId: string, phrases: string[]) => {
      persistProject((p) => ({
        ...p,
        questions: {
          ...p.questions,
          [questionId]: {
            ...(p.questions[questionId] || createDefaultQuestionData()),
            searchPhrases: phrases,
          },
        },
      }));
    },
    [persistProject]
  );

  // Notes
  const addNote = useCallback(
    (questionId: string, content: string) => {
      const now = new Date().toISOString();
      const note: ResearchNote = { id: createId(), content, createdAt: now, updatedAt: now };
      persistProject((p) => {
        const questions = startQuestion(p.questions, questionId);
        const existing = questions[questionId] || createDefaultQuestionData();
        return {
          ...p,
          questions: {
            ...questions,
            [questionId]: { ...existing, notes: [note, ...existing.notes] },
          },
        };
      });
    },
    [persistProject]
  );

  const updateNote = useCallback(
    (questionId: string, noteId: string, content: string) => {
      persistProject((p) => {
        const existing = p.questions[questionId];
        if (!existing) return p;
        return {
          ...p,
          questions: {
            ...p.questions,
            [questionId]: {
              ...existing,
              notes: existing.notes.map((n) =>
                n.id === noteId ? { ...n, content, updatedAt: new Date().toISOString() } : n
              ),
            },
          },
        };
      });
    },
    [persistProject]
  );

  const deleteNote = useCallback(
    (questionId: string, noteId: string) => {
      const project = snapshotProject();
      const notes = project?.questions[questionId]?.notes ?? [];
      const index = notes.findIndex((n) => n.id === noteId);
      const removed = index >= 0 ? notes[index] : null;

      persistProject((p) => {
        const existing = p.questions[questionId];
        if (!existing) return p;
        return {
          ...p,
          questions: {
            ...p.questions,
            [questionId]: { ...existing, notes: existing.notes.filter((n) => n.id !== noteId) },
          },
        };
      });

      if (!removed) return;
      pushUndo({
        description: describeItem('note', removed.content),
        onUndo: () =>
          persistProject((p) => {
            const existing = p.questions[questionId];
            if (!existing) return p;
            const restored = [...existing.notes];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return {
              ...p,
              questions: { ...p.questions, [questionId]: { ...existing, notes: restored } },
            };
          }),
      });
    },
    [persistProject, snapshotProject, pushUndo]
  );

  // User sources
  const addSource = useCallback(
    (questionId: string, source: Omit<UserSource, 'id' | 'addedAt'>) => {
      const newSource: UserSource = { ...source, id: createId(), addedAt: new Date().toISOString() };
      persistProject((p) => {
        const existing = p.questions[questionId] || createDefaultQuestionData();
        return {
          ...p,
          questions: {
            ...p.questions,
            [questionId]: { ...existing, userSources: [...existing.userSources, newSource] },
          },
        };
      });
    },
    [persistProject]
  );

  const deleteSource = useCallback(
    (questionId: string, sourceId: string) => {
      const project = snapshotProject();
      const sources = project?.questions[questionId]?.userSources ?? [];
      const index = sources.findIndex((s) => s.id === sourceId);
      const removed = index >= 0 ? sources[index] : null;

      persistProject((p) => {
        const existing = p.questions[questionId];
        if (!existing) return p;
        return {
          ...p,
          questions: {
            ...p.questions,
            [questionId]: {
              ...existing,
              userSources: existing.userSources.filter((s) => s.id !== sourceId),
            },
          },
        };
      });

      if (!removed) return;
      pushUndo({
        description: describeItem('source', removed.text),
        onUndo: () =>
          persistProject((p) => {
            const existing = p.questions[questionId];
            if (!existing) return p;
            const restored = [...existing.userSources];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return {
              ...p,
              questions: { ...p.questions, [questionId]: { ...existing, userSources: restored } },
            };
          }),
      });
    },
    [persistProject, snapshotProject, pushUndo]
  );

  // Journal entries are no longer written from the app: the Journal is
  // retired and its entries were copied into thoughts. The data stays stored
  // as a backup, and delete paths above still keep its links tidy.

  // Library

  /**
   * Checks OpenAlex for whether an article is free to read, and where.
   *
   * Records the answer — the open-access flag and the free-version link — so
   * a wrong badge from a Crossref save gets corrected too. The fields keep
   * their unpaywall* names: OpenAlex's open-access data is Unpaywall's.
   * When OpenAlex can't be reached the article is left untouched rather than
   * marked as checked with nothing found.
   */
  const checkOpenAccess = useCallback(
    async (articleId: string, doi: string): Promise<string | null> => {
      let info: Awaited<ReturnType<typeof lookupOpenAccess>>;
      try {
        info = await lookupOpenAccess(doi);
      } catch {
        return null;
      }
      const now = new Date().toISOString();
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) => {
          if (a.id !== articleId) return a;
          // No OpenAlex record: checked, nothing found — the flag stays as it was.
          if (!info) return { ...a, unpaywallUrl: null, unpaywallCheckedAt: now, updatedAt: now };
          return {
            ...a,
            isOpenAccess: info.isOpenAccess,
            unpaywallUrl: info.url,
            unpaywallCheckedAt: now,
            updatedAt: now,
          };
        }),
      }));
      return info?.url ?? null;
    },
    [persistProject]
  );

  const addToLibrary = useCallback(
    (article: Omit<LibraryArticle, 'id' | 'savedAt' | 'updatedAt' | 'notes' | 'excerpts' | 'linkedQuestions' | 'tags' | 'aiSummary' | 'isOpenAccess'> & { isOpenAccess?: boolean; tags?: string[] }) => {
      const now = new Date().toISOString();
      const newArticle: LibraryArticle = {
        ...article,
        id: createId(),
        notes: '',
        excerpts: [],
        linkedQuestions: [],
        tags: article.tags ?? [],
        aiSummary: null,
        isOpenAccess: article.isOpenAccess ?? false,
        unpaywallUrl: null,
        unpaywallCheckedAt: null,
        savedAt: now,
        updatedAt: now,
      };
      persistProject((p) => ({ ...p, library: [newArticle, ...p.library] }));

      // Fire-and-forget: every article with a DOI is checked, not only ones not
      // already marked open access — the badge on a search result can be wrong
      // (Crossref's always was), and this is what records the free-version link.
      if (newArticle.doi) {
        void checkOpenAccess(newArticle.id, newArticle.doi);
      }
    },
    [persistProject, checkOpenAccess]
  );

  const isInLibrary = useCallback(
    (doi: string | null, title: string): boolean => {
      return library.some(
        (a) => (doi && a.doi === doi) || a.title.toLowerCase() === title.toLowerCase()
      );
    },
    [library]
  );

  const getArticle = useCallback(
    (articleId: string): LibraryArticle | undefined => {
      return library.find((a) => a.id === articleId);
    },
    [library]
  );

  const getArticlesForQuestion = useCallback(
    (questionId: string): LibraryArticle[] => {
      return library.filter((a) => a.linkedQuestions.includes(questionId));
    },
    [library]
  );

  const updateArticleStatus = useCallback(
    (articleId: string, status: ArticleStatus) => {
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) =>
          a.id === articleId ? { ...a, status, updatedAt: new Date().toISOString() } : a
        ),
      }));
    },
    [persistProject]
  );

  /**
   * Key source is a flag, not a reading stage — an article can be Reading and a
   * key source at once. Cleared by removing the key rather than storing false,
   * so the blob stays byte-comparable with the relational round trip.
   */
  const setKeySource = useCallback(
    (articleId: string, keySource: boolean) => {
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) => {
          if (a.id !== articleId) return a;
          const next: LibraryArticle = { ...a, updatedAt: new Date().toISOString() };
          if (keySource) next.keySource = true;
          else delete next.keySource;
          return next;
        }),
      }));
    },
    [persistProject]
  );

  const updateArticleNotes = useCallback(
    (articleId: string, notes: string) => {
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) =>
          a.id === articleId ? { ...a, notes, updatedAt: new Date().toISOString() } : a
        ),
      }));
    },
    [persistProject]
  );

  const updateArticleTags = useCallback(
    (articleId: string, tags: string[]) => {
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) =>
          a.id === articleId ? { ...a, tags, updatedAt: new Date().toISOString() } : a
        ),
      }));
    },
    [persistProject]
  );

  /**
   * Edits an article's bibliographic metadata.
   *
   * The MCP could always change these fields; the app could only display them,
   * so a wrong year or an empty author list had to be fixed through Claude.
   */
  const updateArticle = useCallback(
    (
      articleId: string,
      patch: Partial<
        Pick<
          LibraryArticle,
          'title' | 'authors' | 'year' | 'journal' | 'doi' | 'url' | 'abstract' | 'isOpenAccess' | 'pdfKey' | 'openAlexId'
        >
      >
    ) => {
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) =>
          a.id === articleId ? { ...a, ...patch, updatedAt: new Date().toISOString() } : a
        ),
      }));
    },
    [persistProject]
  );

  const updateAiSummary = useCallback(
    (articleId: string, summary: string | null, source?: SummarySource) => {
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) => {
          if (a.id !== articleId) return a;
          const { aiSummarySource: _previous, ...rest } = a;
          void _previous;
          return {
            ...rest,
            aiSummary: summary,
            ...(summary && source ? { aiSummarySource: source } : {}),
            updatedAt: new Date().toISOString(),
          };
        }),
      }));
    },
    [persistProject]
  );

  const deleteArticle = useCallback(
    (articleId: string) => {
      const libraryNow = snapshotProject()?.library ?? [];
      const index = libraryNow.findIndex((a) => a.id === articleId);
      const removed = index >= 0 ? libraryNow[index] : null;

      persistProject((p) => ({
        ...p,
        library: p.library.filter((a) => a.id !== articleId),
      }));
      // The article takes its excerpts with it, so their connections go too.
      const dropped = dropConnectionsTo(
        new Set([articleId, ...(removed?.excerpts ?? []).map((e) => e.id)])
      );
      const droppedThoughts = dropThoughtLinksTo(new Set([articleId]));

      if (!removed) return;
      pushUndo({
        description: describeItem('article', removed.title),
        onUndo: () => {
          persistProject((p) => {
            const restored = [...p.library];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return { ...p, library: restored };
          });
          restoreConnections(dropped);
          // After the article is back, so the links point at something.
          restoreThoughtLinks(droppedThoughts);
        },
      });
    },
    [persistProject, snapshotProject, pushUndo, dropConnectionsTo, restoreConnections, dropThoughtLinksTo, restoreThoughtLinks]
  );

  const addExcerpt = useCallback(
    (articleId: string, quote: string, comment: string, page?: number) => {
      persistProject((p) => {
        const article = p.library.find((a) => a.id === articleId);
        if (!article) return p;
        const incomingNorm = normalizeQuote(quote);
        const isDuplicate = article.excerpts.some((e) => normalizeQuote(e.quote) === incomingNorm);
        if (isDuplicate) return p;
        const excerpt = {
          id: createId(),
          quote,
          comment,
          createdAt: new Date().toISOString(),
          source: 'manual' as const,
          ...(page !== undefined ? { page } : {}),
        };
        return {
          ...p,
          library: p.library.map((a) =>
            a.id === articleId
              ? { ...a, excerpts: [...a.excerpts, excerpt], updatedAt: new Date().toISOString() }
              : a
          ),
        };
      });
    },
    [persistProject]
  );

  const deleteExcerpt = useCallback(
    (articleId: string, excerptId: string) => {
      const excerpts = snapshotProject()?.library.find((a) => a.id === articleId)?.excerpts ?? [];
      const index = excerpts.findIndex((e) => e.id === excerptId);
      const removed = index >= 0 ? excerpts[index] : null;

      persistProject((p) => ({
        ...p,
        library: p.library.map((a) =>
          a.id === articleId
            ? { ...a, excerpts: a.excerpts.filter((e) => e.id !== excerptId), updatedAt: new Date().toISOString() }
            : a
        ),
      }));
      const dropped = dropConnectionsTo(new Set([excerptId]));

      if (!removed) return;
      pushUndo({
        description: describeItem('excerpt', removed.quote),
        onUndo: () => {
          persistProject((p) => ({
            ...p,
            library: p.library.map((a) => {
              if (a.id !== articleId) return a;
              const restored = [...a.excerpts];
              restored.splice(Math.min(index, restored.length), 0, removed);
              return { ...a, excerpts: restored, updatedAt: new Date().toISOString() };
            }),
          }));
          restoreConnections(dropped);
        },
      });
    },
    [persistProject, snapshotProject, pushUndo, dropConnectionsTo, restoreConnections]
  );

  const updateExcerptComment = useCallback(
    // `provenance`: undefined leaves the origin alone, null clears it back to
    // the default (see excerptOrigin), a value sets it.
    (articleId: string, excerptId: string, comment: string, provenance?: Provenance | null) => {
      const withOrigin = (e: Excerpt): Excerpt => {
        const next: Excerpt = { ...e, comment };
        if (provenance === null) delete next.provenance;
        else if (provenance !== undefined) next.provenance = provenance;
        return next;
      };
      persistProject((p) => {
        const now = new Date().toISOString();
        return {
          ...p,
          library: p.library.map((a) =>
            a.id === articleId
              ? {
                  ...a,
                  excerpts: a.excerpts.map((e) => (e.id === excerptId ? withOrigin(e) : e)),
                  updatedAt: now,
                }
              : a
          ),
        };
      });
    },
    [persistProject]
  );

  const linkQuestion = useCallback(
    (articleId: string, questionId: string) => {
      persistProject((p) => {
        const article = p.library.find((a) => a.id === articleId);
        if (!article || article.linkedQuestions.includes(questionId)) return p;
        return {
          ...p,
          questions: startQuestion(p.questions, questionId),
          library: p.library.map((a) =>
            a.id === articleId
              ? { ...a, linkedQuestions: [...a.linkedQuestions, questionId], updatedAt: new Date().toISOString() }
              : a
          ),
        };
      });
    },
    [persistProject]
  );

  const unlinkQuestion = useCallback(
    (articleId: string, questionId: string) => {
      persistProject((p) => ({
        ...p,
        library: p.library.map((a) =>
          a.id === articleId
            ? { ...a, linkedQuestions: a.linkedQuestions.filter((q) => q !== questionId), updatedAt: new Date().toISOString() }
            : a
        ),
      }));
    },
    [persistProject]
  );

  // ── Question ↔ question links ──
  //
  // Symmetric: both questions carry the other's id, so either one can be read
  // without a reverse scan. Every mutation therefore has to touch both sides,
  // and both live somewhere in themes[].questions — hence the single pass that
  // maps each question to "the other id, if this is one of the pair".

  const relateQuestions = useCallback(
    (questionId: string, relatedQuestionId: string) => {
      if (questionId === relatedQuestionId) return;
      persistProject((p) => ({
        ...p,
        themes: p.themes.map((t) => ({
          ...t,
          questions: t.questions.map((q) => {
            const otherId =
              q.id === questionId ? relatedQuestionId : q.id === relatedQuestionId ? questionId : null;
            if (!otherId) return q;
            const existing = q.relatedQuestions ?? [];
            if (existing.includes(otherId)) return q;
            return { ...q, relatedQuestions: [...existing, otherId] };
          }),
        })),
      }));
    },
    [persistProject]
  );

  const unrelateQuestions = useCallback(
    (questionId: string, relatedQuestionId: string) => {
      persistProject((p) => ({
        ...p,
        themes: p.themes.map((t) => ({
          ...t,
          questions: t.questions.map((q) => {
            const otherId =
              q.id === questionId ? relatedQuestionId : q.id === relatedQuestionId ? questionId : null;
            if (!otherId || !q.relatedQuestions?.includes(otherId)) return q;
            const kept = q.relatedQuestions.filter((id) => id !== otherId);
            if (kept.length > 0) return { ...q, relatedQuestions: kept };
            // Absent, never [] — the relational round-trip is byte-compared,
            // and the recomposer omits the field when a question has no links.
            const stripped = { ...q };
            delete stripped.relatedQuestions;
            return stripped;
          }),
        })),
      }));
    },
    [persistProject]
  );

  // ── Studies ───────────────────────────────────────────────────────────────
  //
  // `studies` is absent rather than [] on a project that has none, so every
  // write goes through withStudies, which reads `?? []` and strips the field
  // back off when the last study goes. Keeps the relational round-trip
  // byte-comparable with blobs written before studies existed.

  const studies = useMemo(() => activeProject.studies ?? [], [activeProject]);

  const withStudies = useCallback(
    (project: Project, next: Study[]): Project => {
      if (next.length > 0) return { ...project, studies: next };
      const stripped = { ...project };
      delete stripped.studies;
      return stripped;
    },
    []
  );

  /** Replaces one study in place; a no-op when the id is unknown. */
  const persistStudy = useCallback(
    (studyId: string, updater: (study: Study) => Study) => {
      persistProject((p) => {
        const current = p.studies ?? [];
        if (!current.some((st) => st.id === studyId)) return p;
        return withStudies(
          p,
          current.map((st) =>
            st.id === studyId ? { ...updater(st), updatedAt: new Date().toISOString() } : st
          )
        );
      });
    },
    [persistProject, withStudies]
  );

  const getStudy = useCallback(
    (studyId: string): Study | undefined => studies.find((st) => st.id === studyId),
    [studies]
  );

  const addStudy = useCallback(
    (input: { title: string; description?: string; design?: string; status?: StudyStatus }): string => {
      const now = new Date().toISOString();
      const study: Study = {
        id: createId(),
        title: input.title,
        status: input.status ?? 'planned',
        description: input.description ?? '',
        design: input.design ?? '',
        linkedQuestions: [],
        hypotheses: [],
        decisions: [],
        createdAt: now,
        updatedAt: now,
      };
      persistProject((p) => withStudies(p, [...(p.studies ?? []), study]));
      return study.id;
    },
    [persistProject, withStudies]
  );

  const updateStudy = useCallback(
    (
      studyId: string,
      patch: Partial<Pick<Study, 'title' | 'description' | 'design' | 'status' | 'provenance'>>
    ) => {
      persistStudy(studyId, (st) => ({ ...st, ...patch }));
    },
    [persistStudy]
  );

  /** Puts a soft item on the next meeting's agenda, or takes it off ("Bring it"). */
  const toggleAgendaItem = useCallback(
    (studyId: string, item: Pick<SoftItem, 'key' | 'text' | 'where'>) => {
      const now = new Date().toISOString();
      const opts = { today: localDateKey(new Date()), now, newMeetingId: createId() };
      persistStudy(studyId, (st) => withAgendaToggled(st, item, opts));
    },
    [persistStudy]
  );

  /** Sets a study's meetings, normalized, leaving the key off when there are none. */
  const withMeetings = (st: Study, list: Meeting[]): Study => {
    const meetings = normalizeMeetings(list);
    if (meetings.length > 0) return { ...st, meetings };
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { meetings: _gone, ...rest } = st;
    return rest;
  };

  const addMeeting = useCallback(
    (studyId: string, date?: string): string => {
      const now = new Date().toISOString();
      const id = createId();
      persistStudy(studyId, (st) =>
        withMeetings(st, [
          ...(st.meetings ?? []),
          { id, ...(date ? { date } : {}), agenda: [], createdAt: now, updatedAt: now },
        ])
      );
      return id;
    },
    [persistStudy]
  );

  /**
   * Changes one meeting. A field given as undefined or '' is cleared; Revisit
   * later is cleared by passing false.
   */
  const updateMeeting = useCallback(
    (
      studyId: string,
      meetingId: string,
      patch: {
        date?: string | undefined;
        agenda?: MeetingAgendaItem[];
        liked?: string;
        pushed?: string;
        nextSteps?: string;
        revisitLater?: boolean;
      }
    ) => {
      const now = new Date().toISOString();
      persistStudy(studyId, (st) =>
        withMeetings(
          st,
          (st.meetings ?? []).map((m) => {
            if (m.id !== meetingId) return m;
            const next: Record<string, unknown> = { ...m, ...patch, updatedAt: now };
            if ('date' in patch && !patch.date) delete next.date;
            if (patch.revisitLater === false) delete next.revisitLater;
            return next as unknown as Meeting;
          })
        )
      );
    },
    [persistStudy]
  );

  const deleteMeeting = useCallback(
    (studyId: string, meetingId: string) => {
      const study = (snapshotProject()?.studies ?? []).find((st) => st.id === studyId);
      const list = study?.meetings ?? [];
      const index = list.findIndex((m) => m.id === meetingId);
      const removed = index >= 0 ? list[index] : null;
      persistStudy(studyId, (st) => withMeetings(st, (st.meetings ?? []).filter((m) => m.id !== meetingId)));
      if (!removed) return;
      pushUndo({
        description: describeItem('meeting', removed.date),
        onUndo: () =>
          persistStudy(studyId, (st) => {
            const now = st.meetings ?? [];
            if (now.some((m) => m.id === removed.id)) return st;
            const restored = [...now];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return withMeetings(st, restored);
          }),
      });
    },
    [persistStudy, snapshotProject, pushUndo]
  );

  const deleteStudy = useCallback(
    (studyId: string) => {
      const current = snapshotProject()?.studies ?? [];
      const index = current.findIndex((st) => st.id === studyId);
      const removed = index >= 0 ? current[index] : null;

      persistProject((p) =>
        withStudies(p, (p.studies ?? []).filter((st) => st.id !== studyId))
      );
      const dropped = dropConnectionsTo(
        new Set([
          studyId,
          ...(removed?.hypotheses ?? []).map((h) => h.id),
          ...(removed ? designItemIdsOf(removed) : []),
        ])
      );
      const droppedThoughts = dropThoughtLinksTo(new Set([studyId]));

      if (!removed) return;
      // The study takes its hypotheses and decisions with it, so undo has to
      // restore the whole object, not just the row.
      pushUndo({
        description: describeItem('study', removed.title),
        onUndo: () => {
          persistProject((p) => {
            const restored = [...(p.studies ?? [])];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return withStudies(p, restored);
          });
          restoreConnections(dropped);
          restoreThoughtLinks(droppedThoughts);
        },
      });
    },
    [persistProject, withStudies, snapshotProject, pushUndo, dropConnectionsTo, restoreConnections, dropThoughtLinksTo, restoreThoughtLinks]
  );

  const linkStudyQuestion = useCallback(
    (studyId: string, questionId: string) => {
      persistStudy(studyId, (st) =>
        st.linkedQuestions.includes(questionId)
          ? st
          : { ...st, linkedQuestions: [...st.linkedQuestions, questionId] }
      );
    },
    [persistStudy]
  );

  const unlinkStudyQuestion = useCallback(
    (studyId: string, questionId: string) => {
      persistStudy(studyId, (st) => ({
        ...st,
        linkedQuestions: st.linkedQuestions.filter((id) => id !== questionId),
      }));
    },
    [persistStudy]
  );

  // ── Hypotheses ────────────────────────────────────────────────────────────

  const addHypothesis = useCallback(
    (
      studyId: string,
      input: {
        statement: string;
        label?: string | null;
        questionId?: string | null;
        provenance?: Provenance;
      }
    ): string => {
      const now = new Date().toISOString();
      const hypothesis: Hypothesis = {
        id: createId(),
        label: input.label ?? null,
        statement: input.statement,
        status: 'active',
        supersededBy: null,
        questionId: input.questionId ?? null,
        ...(input.provenance ? { provenance: input.provenance } : {}),
        createdAt: now,
        updatedAt: now,
      };
      persistStudy(studyId, (st) => ({ ...st, hypotheses: [...st.hypotheses, hypothesis] }));
      return hypothesis.id;
    },
    [persistStudy]
  );

  const updateHypothesis = useCallback(
    (
      studyId: string,
      hypothesisId: string,
      patch: Partial<Pick<Hypothesis, 'statement' | 'label' | 'status' | 'questionId' | 'provenance'>>
    ) => {
      persistStudy(studyId, (st) => ({
        ...st,
        hypotheses: st.hypotheses.map((h) =>
          h.id === hypothesisId ? { ...h, ...patch, updatedAt: new Date().toISOString() } : h
        ),
      }));
    },
    [persistStudy]
  );

  /**
   * Moves a hypothesis's whole revision chain into the slot held by another's.
   *
   * Display order is the order of chain heads (see buildChains), so moving only
   * the current row would change nothing on screen. The chain moves as a unit
   * and its rows keep their relative order.
   */
  const moveHypothesis = useCallback(
    (studyId: string, hypothesisId: string, targetId: string) => {
      persistStudy(studyId, (st) => {
        const chains = buildChains(st.hypotheses);
        const from = chains.findIndex((c) => c.history.some((h) => h.id === hypothesisId));
        const to = chains.findIndex((c) => c.history.some((h) => h.id === targetId));
        if (from < 0 || to < 0 || from === to) return st;

        const reordered = [...chains];
        const [moved] = reordered.splice(from, 1);
        reordered.splice(to, 0, moved);

        // Rows buildChains could not place (a cycle) are kept at the end, and a
        // row reachable from two heads is kept once — a move must never add or
        // drop a hypothesis.
        const seen = new Set<string>();
        const hypotheses: Hypothesis[] = [];
        for (const h of [...reordered.flatMap((c) => c.history), ...st.hypotheses]) {
          if (seen.has(h.id)) continue;
          seen.add(h.id);
          hypotheses.push(h);
        }
        return { ...st, hypotheses };
      });
    },
    [persistStudy]
  );

  /**
   * Replaces a hypothesis with a revised one and records why, in one write.
   *
   * Deliberately atomic rather than "add then mark the old one": a two-step
   * supersede that gets interrupted leaves two active rows and no chain, which
   * is the realistic failure mode, not an edge case. Returns the new id.
   */
  const supersedeHypothesis = useCallback(
    (studyId: string, hypothesisId: string, newStatement: string, rationale?: string): string => {
      const now = new Date().toISOString();
      const newId = createId();

      persistStudy(studyId, (st) => {
        const previous = st.hypotheses.find((h) => h.id === hypothesisId);
        if (!previous) return st;

        const replacement: Hypothesis = {
          id: newId,
          // Carries the label and question forward — the claim was revised,
          // not renumbered or refiled.
          label: previous.label,
          statement: newStatement,
          status: 'active',
          supersededBy: null,
          questionId: previous.questionId,
          // Revising a claim doesn't change who had the idea.
          ...(previous.provenance ? { provenance: previous.provenance } : {}),
          createdAt: now,
          updatedAt: now,
        };

        // The rationale becomes a settled decision pointing at the NEW
        // hypothesis, which is what makes the chain self-documenting.
        const decisions = rationale
          ? [
              ...st.decisions,
              {
                id: createId(),
                decision: `Revised ${previous.label ?? 'hypothesis'}: ${newStatement}`,
                alternativesRejected: previous.statement,
                rationale,
                status: 'settled' as const,
                supersededBy: null,
                hypothesisId: newId,
                createdAt: now,
                updatedAt: now,
              },
            ]
          : st.decisions;

        return {
          ...st,
          hypotheses: [
            ...st.hypotheses.map((h) =>
              h.id === hypothesisId
                ? { ...h, status: 'superseded' as const, supersededBy: newId, updatedAt: now }
                : h
            ),
            replacement,
          ],
          decisions,
        };
      });

      return newId;
    },
    [persistStudy]
  );

  const deleteHypothesis = useCallback(
    (studyId: string, hypothesisId: string) => {
      const study = (snapshotProject()?.studies ?? []).find((st) => st.id === studyId);
      const index = study?.hypotheses.findIndex((h) => h.id === hypothesisId) ?? -1;
      const removed = index >= 0 ? study!.hypotheses[index] : null;

      // Dangling pointers at a deleted row would render as a broken chain, so
      // they are cleared here the way ON DELETE SET NULL clears them in Postgres.
      persistStudy(studyId, (st) =>
        clearReferencesTo(
          { ...st, hypotheses: st.hypotheses.filter((h) => h.id !== hypothesisId) },
          hypothesisId
        )
      );
      const dropped = dropConnectionsTo(new Set([hypothesisId]));

      if (!removed) return;
      pushUndo({
        description: describeItem('hypothesis', removed.statement),
        onUndo: () => {
          persistStudy(studyId, (st) => {
            const restored = [...st.hypotheses];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return { ...st, hypotheses: restored };
          });
          restoreConnections(dropped);
        },
      });
    },
    [persistStudy, snapshotProject, pushUndo, dropConnectionsTo, restoreConnections]
  );

  // ── Connections ───────────────────────────────────────────────────────────

  const connections = useMemo(() => activeProject?.connections ?? [], [activeProject]);

  /**
   * Adds one "because" edge. Returns its id, or null when it would duplicate an
   * existing edge or connect an item to itself.
   */
  const addConnection = useCallback(
    (input: {
      fromType: ConnectionNodeType;
      fromId: string;
      toType: ConnectionNodeType;
      toId: string;
      relation: ConnectionRelation;
      because: string;
    }): string | null => {
      if (input.fromId === input.toId) return null;
      const existing = snapshotProject()?.connections ?? [];
      if (
        existing.some(
          (c) => c.fromId === input.fromId && c.toId === input.toId && c.relation === input.relation
        )
      ) {
        return null;
      }

      const connection: Connection = {
        id: createId(),
        ...input,
        because: input.because.trim(),
        createdAt: new Date().toISOString(),
      };
      // Connecting an excerpt to a question is work on that question.
      const questionId =
        input.fromType === 'excerpt' && input.toType === 'question'
          ? input.toId
          : input.fromType === 'question' && input.toType === 'excerpt'
            ? input.fromId
            : null;

      persistProject((p) => {
        const next = withConnections(p, [...(p.connections ?? []), connection]);
        return questionId ? { ...next, questions: startQuestion(next.questions, questionId) } : next;
      });
      return connection.id;
    },
    [persistProject, snapshotProject]
  );

  const updateConnection = useCallback(
    (connectionId: string, patch: { relation?: ConnectionRelation; because?: string }) => {
      persistProject((p) =>
        withConnections(
          p,
          (p.connections ?? []).map((c) =>
            c.id === connectionId
              ? {
                  ...c,
                  ...(patch.relation ? { relation: patch.relation } : {}),
                  ...(patch.because !== undefined ? { because: patch.because.trim() } : {}),
                }
              : c
          )
        )
      );
    },
    [persistProject]
  );

  const deleteConnection = useCallback(
    (connectionId: string) => {
      const current = snapshotProject()?.connections ?? [];
      const index = current.findIndex((c) => c.id === connectionId);
      const removed = index >= 0 ? current[index] : null;

      persistProject((p) =>
        withConnections(p, (p.connections ?? []).filter((c) => c.id !== connectionId))
      );

      if (!removed) return;
      pushUndo({
        description: describeItem('connection', removed.because || removed.relation.replace('_', ' ')),
        onUndo: () =>
          persistProject((p) => {
            const list = p.connections ?? [];
            if (list.some((c) => c.id === removed.id)) return p;
            const restored = [...list];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return withConnections(p, restored);
          }),
      });
    },
    [persistProject, snapshotProject, pushUndo]
  );

  // ── Decisions ─────────────────────────────────────────────────────────────

  const addDecision = useCallback(
    (
      studyId: string,
      input: {
        decision: string;
        rationale?: string | null;
        alternativesRejected?: string | null;
        status?: DecisionStatus;
        hypothesisId?: string | null;
        /** The design item it decides — the cue list for "how many cues?". */
        designItemId?: string | null;
        provenance?: Provenance;
      }
    ): string => {
      const now = new Date().toISOString();
      const decision: Decision = {
        id: createId(),
        decision: input.decision,
        alternativesRejected: input.alternativesRejected ?? null,
        rationale: input.rationale ?? null,
        status: input.status ?? 'open',
        supersededBy: null,
        hypothesisId: input.hypothesisId ?? null,
        ...(input.designItemId ? { designItemId: input.designItemId } : {}),
        ...(input.provenance ? { provenance: input.provenance } : {}),
        createdAt: now,
        updatedAt: now,
      };
      persistStudy(studyId, (st) => ({ ...st, decisions: [...st.decisions, decision] }));
      return decision.id;
    },
    [persistStudy]
  );

  const updateDecision = useCallback(
    (
      studyId: string,
      decisionId: string,
      patch: Partial<
        Pick<
          Decision,
          'decision' | 'rationale' | 'alternativesRejected' | 'status' | 'hypothesisId' | 'provenance'
        >
      > & { designItemId?: string | null }
    ) => {
      const now = new Date().toISOString();
      persistStudy(studyId, (st) => {
        const { designItemId, ...rest } = patch;
        const edited: Study = {
          ...st,
          decisions: st.decisions.map((d) => {
            if (d.id !== decisionId) return d;
            const next: Decision = { ...d, ...rest, updatedAt: now };
            if (designItemId === null) delete next.designItemId;
            else if (designItemId) next.designItemId = designItemId;
            return next;
          }),
        };
        // Settling through Edit is still settling: the attached item follows.
        return patch.status === 'settled' ? withDecisionSettled(edited, decisionId, {}, now) ?? edited : edited;
      });
    },
    [persistStudy]
  );

  /**
   * Settles a decision and, when it is attached to a design item, can write
   * the outcome into one of the item's fields; the item is marked settled once
   * nothing else is open on it. See withDecisionSettled.
   */
  const settleDecision = useCallback(
    (studyId: string, decisionId: string, opts: SettleOptions = {}) => {
      const now = new Date().toISOString();
      persistStudy(studyId, (st) => withDecisionSettled(st, decisionId, opts, now) ?? st);
    },
    [persistStudy]
  );

  /** See supersedeHypothesis — same atomicity argument. Returns the new id. */
  const supersedeDecision = useCallback(
    (
      studyId: string,
      decisionId: string,
      newDecision: string,
      rationale?: string,
      alternativesRejected?: string
    ): string => {
      const now = new Date().toISOString();
      const newId = createId();

      persistStudy(studyId, (st) => {
        const previous = st.decisions.find((d) => d.id === decisionId);
        if (!previous) return st;

        const replacement: Decision = {
          id: newId,
          decision: newDecision,
          alternativesRejected: alternativesRejected ?? previous.decision,
          rationale: rationale ?? null,
          status: 'settled',
          supersededBy: null,
          hypothesisId: previous.hypothesisId,
          ...(previous.designItemId ? { designItemId: previous.designItemId } : {}),
          createdAt: now,
          updatedAt: now,
        };

        return {
          ...st,
          decisions: [
            ...st.decisions.map((d) =>
              d.id === decisionId
                ? { ...d, status: 'superseded' as const, supersededBy: newId, updatedAt: now }
                : d
            ),
            replacement,
          ],
        };
      });

      return newId;
    },
    [persistStudy]
  );

  const deleteDecision = useCallback(
    (studyId: string, decisionId: string) => {
      const study = (snapshotProject()?.studies ?? []).find((st) => st.id === studyId);
      const index = study?.decisions.findIndex((d) => d.id === decisionId) ?? -1;
      const removed = index >= 0 ? study!.decisions[index] : null;

      persistStudy(studyId, (st) =>
        clearReferencesTo(
          { ...st, decisions: st.decisions.filter((d) => d.id !== decisionId) },
          decisionId
        )
      );

      if (!removed) return;
      pushUndo({
        description: describeItem('decision', removed.decision),
        onUndo: () =>
          persistStudy(studyId, (st) => {
            const restored = [...st.decisions];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return { ...st, decisions: restored };
          }),
      });
    },
    [persistStudy, snapshotProject, pushUndo]
  );

  /**
   * Every decision still open — the "what haven't I settled yet" list.
   * Unscoped across the project when no study is given.
   */
  const getOpenDecisions = useCallback(
    (studyId?: string): { study: Study; decision: Decision }[] =>
      studies
        .filter((st) => !studyId || st.id === studyId)
        .flatMap((st) =>
          st.decisions.filter((d) => d.status === 'open').map((decision) => ({ study: st, decision }))
        ),
    [studies]
  );

  // ── Design items ──────────────────────────────────────────────────────────

  const addDesignItem = useCallback(
    (
      studyId: string,
      kind: DesignItemKind,
      fields: DesignItemFields,
      opts: { provenance?: Provenance; status?: DesignItemStatus } = {}
    ): string => {
      const now = new Date().toISOString();
      const item: DesignItem = {
        id: createId(),
        kind,
        fields: normalizeDesignFields(kind, fields),
        status: opts.status === 'settled' ? 'settled' : 'open',
        supersededBy: null,
        ...(opts.provenance ? { provenance: opts.provenance } : {}),
        createdAt: now,
        updatedAt: now,
      };
      persistStudy(studyId, (st) => withDesignItems(st, [...(st.designItems ?? []), item]));
      return item.id;
    },
    [persistStudy]
  );

  /**
   * Edits an item in place — no history. `fields` replaces the stored fields
   * wholesale; `provenance: undefined` in the patch clears it.
   */
  const updateDesignItem = useCallback(
    (
      studyId: string,
      itemId: string,
      patch: { fields?: DesignItemFields; status?: 'open' | 'settled'; provenance?: Provenance | undefined }
    ) => {
      const now = new Date().toISOString();
      persistStudy(studyId, (st) =>
        withDesignItems(
          st,
          (st.designItems ?? []).map((d) => {
            if (d.id !== itemId) return d;
            const next: DesignItem = {
              ...d,
              ...(patch.fields ? { fields: normalizeDesignFields(d.kind, patch.fields) } : {}),
              ...(patch.status ? { status: patch.status } : {}),
              updatedAt: now,
            };
            if ('provenance' in patch) {
              if (patch.provenance) next.provenance = patch.provenance;
              else delete next.provenance;
            }
            return next;
          })
        )
      );
    },
    [persistStudy]
  );

  /**
   * Replaces an item with a new version and records why, in one write — the
   * same atomicity argument as supersedeHypothesis. Links follow the item to
   * its new version: a variable measured by "the lexical decision task" still
   * is after the task's wording changes. Returns the new id.
   */
  const reviseDesignItem = useCallback(
    (
      studyId: string,
      itemId: string,
      fields: DesignItemFields,
      rationale?: string,
      /** An autosaved rewrite keeps the item's status; a deliberate revision reopens it. */
      opts: { keepStatus?: boolean } = {}
    ): string => {
      const now = new Date().toISOString();
      const newId = createId();
      const decisionId = createId();

      persistProject((p) => {
        const study = (p.studies ?? []).find((st) => st.id === studyId);
        const previous = study?.designItems?.find((d) => d.id === itemId);
        if (!study || !previous || previous.supersededBy) return p;

        const replacement: DesignItem = {
          id: newId,
          kind: previous.kind,
          fields: normalizeDesignFields(previous.kind, fields),
          // A revised item is a new claim about the design — open until settled.
          // An autosaved rewrite (keepStatus) is the same claim in new words.
          status: opts.keepStatus && previous.status === 'settled' ? 'settled' : 'open',
          supersededBy: null,
          ...(previous.provenance ? { provenance: previous.provenance } : {}),
          createdAt: now,
          updatedAt: now,
        };
        const items = study.designItems ?? [];
        const at = items.indexOf(previous);
        const nextItems = [
          ...items.slice(0, at),
          { ...previous, status: 'superseded' as const, supersededBy: newId, updatedAt: now },
          replacement,
          ...items.slice(at + 1),
        ];
        // The rationale is a settled decision on the NEW version, which is what
        // makes the history readable — the hypothesis rule.
        // Open questions about the item follow it to the new version.
        const carried = moveOpenDecisions(study.decisions, itemId, newId);
        const decisions: Decision[] = rationale
          ? [
              ...carried,
              {
                id: decisionId,
                decision: `Revised ${designItemLabel(replacement)}`,
                alternativesRejected: designItemLabel(previous),
                rationale,
                status: 'settled',
                supersededBy: null,
                hypothesisId: null,
                designItemId: newId,
                createdAt: now,
                updatedAt: now,
              },
            ]
          : carried;

        const nextStudy = { ...withDesignItems(study, nextItems), decisions, updatedAt: now };
        return withConnections(
          withStudies(p, (p.studies ?? []).map((st) => (st.id === studyId ? nextStudy : st))),
          repointConnections(p.connections ?? [], itemId, newId)
        );
      });
      return newId;
    },
    [persistProject, withStudies]
  );

  /**
   * Deletes an item with its whole revision chain, the links on any version,
   * and any decision's pointer at it. Undo puts all three back.
   */
  const deleteDesignItem = useCallback(
    (studyId: string, itemId: string) => {
      const study = (snapshotProject()?.studies ?? []).find((st) => st.id === studyId);
      const items = study?.designItems ?? [];
      const chain = designChains(items).find((c) => c.history.some((d) => d.id === itemId));
      if (!study || !chain) return;
      const ids = new Set(chain.history.map((d) => d.id));
      const removed = items.map((d, index) => ({ d, index })).filter(({ d }) => ids.has(d.id));
      const pointing = study.decisions.filter((d) => d.designItemId && ids.has(d.designItemId));

      persistStudy(studyId, (st) => ({
        ...withDesignItems(st, (st.designItems ?? []).filter((d) => !ids.has(d.id))),
        decisions: st.decisions.map((d) => {
          if (!d.designItemId || !ids.has(d.designItemId)) return d;
          const cleared = { ...d };
          delete cleared.designItemId;
          return cleared;
        }),
      }));
      const dropped = dropConnectionsTo(ids);

      pushUndo({
        description: describeItem(
          DESIGN_ITEM_NOUNS[chain.current.kind].toLowerCase(),
          chain.current.fields.name ?? chain.current.fields.text
        ),
        onUndo: () => {
          persistStudy(studyId, (st) => {
            const restored = [...(st.designItems ?? [])];
            for (const { d, index } of removed) {
              if (!restored.some((x) => x.id === d.id)) restored.splice(Math.min(index, restored.length), 0, d);
            }
            const repoint = new Map(pointing.map((d) => [d.id, d.designItemId]));
            return {
              ...withDesignItems(st, restored),
              decisions: st.decisions.map((d) =>
                repoint.has(d.id) && !d.designItemId ? { ...d, designItemId: repoint.get(d.id) } : d
              ),
            };
          });
          restoreConnections(dropped);
        },
      });
    },
    [persistStudy, snapshotProject, pushUndo, dropConnectionsTo, restoreConnections]
  );

  /**
   * Sets an item's links to `toType` to exactly `targetIds` — the sources of a
   * measure, the hypotheses a variable tests. Links are Connections from the
   * item (relation connects_to, no because).
   */
  const setDesignItemLinks = useCallback(
    (itemId: string, toType: ConnectionNodeType, targetIds: string[]) => {
      const now = new Date().toISOString();
      const fresh = new Map(targetIds.map((id) => [id, createId()]));
      persistProject((p) =>
        withConnections(
          p,
          replaceLinks(p.connections ?? [], itemId, toType, targetIds, (toId) => fresh.get(toId)!, now)
        )
      );
    },
    [persistProject]
  );

  /** Sets or clears (null) the session length the Procedure total is held against. */
  const setTargetSessionMinutes = useCallback(
    (studyId: string, minutes: number | null) => {
      persistStudy(studyId, (st) => {
        if (minutes !== null && Number.isFinite(minutes) && minutes > 0) {
          return { ...st, targetSessionMinutes: minutes };
        }
        const stripped = { ...st };
        delete stripped.targetSessionMinutes;
        return stripped;
      });
    },
    [persistStudy]
  );

  // ── Thoughts ────────────────────────────────────────────────────────────────
  //
  // What Nae thinks, mostly harvested from chats with Coru. `thoughts` is
  // absent rather than [] when a project has none, so writes go through
  // withThoughts.

  // Pending thoughts (harvested by Coru, not yet kept) live only in the From
  // Coru tray, so everything else reads `thoughts` without them.
  const allThoughts = useMemo(() => activeProject?.thoughts ?? [], [activeProject]);
  const thoughts = useMemo(() => allThoughts.filter((t) => !t.pending), [allThoughts]);
  const pendingThoughts = useMemo(() => allThoughts.filter((t) => t.pending), [allThoughts]);

  const addThought = useCallback(
    (input: {
      text: string;
      provenance?: Provenance;
      articleIds?: string[];
      questionIds?: string[];
      studyId?: string | null;
      /** The part of the study it was jotted under (scratch margin). Needs studyId. */
      section?: StudySection;
      /** 'experience' for something Nae lived through rather than read. */
      kind?: ThoughtKind;
      /** The excerpt whose comment it was promoted from. */
      fromExcerptId?: string;
    }): string => {
      const now = new Date().toISOString();
      const thought: Thought = {
        id: createId(),
        text: input.text,
        ...(input.provenance ? { provenance: input.provenance } : {}),
        articleIds: [...new Set(input.articleIds ?? [])],
        questionIds: [...new Set(input.questionIds ?? [])],
        studyId: input.studyId ?? null,
        ...(input.studyId && input.section ? { section: input.section } : {}),
        ...kindFields(input.kind ?? null, input.fromExcerptId ?? null),
        createdAt: now,
        updatedAt: now,
      };
      // Newest first, like the library.
      persistProject((p) => withThoughts(p, [thought, ...(p.thoughts ?? [])]));
      return thought.id;
    },
    [persistProject]
  );

  /** `provenance: undefined` in the patch clears it. */
  const updateThought = useCallback(
    (
      thoughtId: string,
      patch: Partial<Pick<Thought, 'text' | 'articleIds' | 'questionIds' | 'studyId'>> & {
        provenance?: Provenance | undefined;
      }
    ) => {
      const now = new Date().toISOString();
      persistProject((p) =>
        withThoughts(
          p,
          (p.thoughts ?? []).map((t) => {
            if (t.id !== thoughtId) return t;
            const { provenance, ...rest } = patch;
            const next: Thought = { ...t, ...rest, updatedAt: now };
            if ('provenance' in patch) {
              if (provenance) next.provenance = provenance;
              else delete next.provenance;
            }
            return next;
          })
        )
      );
    },
    [persistProject]
  );

  /**
   * Keeps a tray thought: out of the tray, onto a part of a study. Its origin
   * stays Coru. An experience can be kept without a place, keeping its study.
   */
  const keepThought = useCallback(
    (thoughtId: string, studyId?: string, section?: StudySection) => {
      const now = new Date().toISOString();
      persistProject((p) =>
        withThoughts(
          p,
          (p.thoughts ?? []).map((t) => {
            if (t.id !== thoughtId) return t;
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { pending: _kept, ...rest } = t;
            return studyId && section
              ? { ...rest, studyId, section, updatedAt: now }
              : { ...rest, updatedAt: now };
          })
        )
      );
    },
    [persistProject]
  );

  const deleteThought = useCallback(
    (thoughtId: string) => {
      const list = snapshotProject()?.thoughts ?? [];
      const index = list.findIndex((t) => t.id === thoughtId);
      const removed = index >= 0 ? list[index] : null;
      persistProject((p) => withThoughts(p, (p.thoughts ?? []).filter((t) => t.id !== thoughtId)));
      if (!removed) return;
      // An experience can be a connection's end; a plain thought never is, so this is a no-op for those.
      const droppedConnections = dropConnectionsTo(new Set([thoughtId]));
      pushUndo({
        description: describeItem('thought', removed.text),
        onUndo: () => {
          persistProject((p) => {
            const now = p.thoughts ?? [];
            if (now.some((t) => t.id === removed.id)) return p;
            const restored = [...now];
            restored.splice(Math.min(index, restored.length), 0, removed);
            return withThoughts(p, restored);
          });
          restoreConnections(droppedConnections);
        },
      });
    },
    [persistProject, snapshotProject, pushUndo, dropConnectionsTo, restoreConnections]
  );

  // Stats
  const statusCounts = useMemo(() => {
    const allQ = flattenThemes(themes);
    const counts: Record<QuestionStatus, number> = {
      not_started: 0,
      exploring: 0,
      has_findings: 0,
      concluded: 0,
    };
    for (const q of allQ) {
      const status = questions[q.id]?.status || 'not_started';
      counts[status]++;
    }
    return counts;
  }, [themes, questions]);

  const totalNotes = useMemo(() => {
    return Object.values(questions).reduce((sum, q) => sum + q.notes.length, 0);
  }, [questions]);

  // Import — push immediately to Neon, don't debounce
  // (debounced push can be cancelled by a page refresh before it fires)
  const importData = useCallback(
    async (newData: AppUserData): Promise<boolean> => {
      const articleCount = newData.projects?.reduce((sum, p) => sum + (p.library?.length ?? 0), 0) ?? 0;
      console.log('[import] Starting import. Projects:', newData.projects?.length ?? 0, 'Articles:', articleCount, 'lastModified:', newData.lastModified);
      setData(newData);
      saveUserData(newData);
      latestDataRef.current = newData;
      // An import is a deliberate whole-document replacement, so it is the one
      // write that should win outright. Pending mutations are part of the state
      // being replaced — replaying them onto the imported file would resurrect
      // edits the user just chose to overwrite.
      pendingOpsRef.current = [];
      opQueueRef.current = [];
      restoredOpsRef.current = [];
      recordSyncState();
      setUnsyncedCount(0);
      setSyncStatus('saving');
      const result = await pushRemoteData(newData, '*');
      const success = result.status === 'ok';
      console.log('[import] Neon push result:', success ? 'SUCCESS' : 'FAILED');
      if (result.status === 'ok') {
        serverRevRef.current = result.rev;
        recordSyncState();
        setSyncStatus('saved');
        setBackendStatus('ok');
      } else if (result.status === 'unavailable') {
        setSyncStatus('offline');
        setBackendStatus('unavailable');
        setBackendReason(result.reason);
      } else if (result.status === 'signed-out') {
        console.error('[import] Session expired — data was NOT imported. Sign in and import again.');
        setSyncStatus('offline');
        sessionExpired();
      } else {
        // A forced push cannot be refused for a stale base, so this is
        // unreachable — but the union has the arm, and silently claiming
        // success would be the worst possible way to be wrong here.
        console.error('[import] Forced push was refused — data was NOT imported.');
        setSyncStatus('conflict');
      }
      return success;
    },
    [recordSyncState, sessionExpired]
  );

  return {
    data,
    // Active project
    activeProject,
    themes,
    questions,
    journal,
    library,
    // Project management
    switchProject,
    addProject,
    updateProject,
    deleteProject,
    restoreProject,
    visibleProjects,
    deletedProjects,
    // Theme/question helpers
    getAllQuestions,
    getQuestionById,
    getThemeById,
    // Theme CRUD
    addTheme,
    updateTheme,
    deleteTheme,
    restoreTheme,
    deletedThemes,
    // Question CRUD
    addQuestion,
    updateQuestion,
    deleteQuestion,
    relateQuestions,
    unrelateQuestions,
    // Question user data
    getQuestionData,
    setStatus,
    toggleStar,
    updateSearchPhrases,
    addNote,
    updateNote,
    deleteNote,
    addSource,
    deleteSource,
    // Journal
    // Library
    addToLibrary,
    checkOpenAccess,
    isInLibrary,
    getArticle,
    getArticlesForQuestion,
    updateArticleStatus,
    updateArticleNotes,
    updateArticleTags,
    updateArticle,
    setKeySource,
    updateAiSummary,
    deleteArticle,
    addExcerpt,
    updateExcerptComment,
    deleteExcerpt,
    linkQuestion,
    unlinkQuestion,
    // Studies
    studies,
    getStudy,
    addStudy,
    updateStudy,
    toggleAgendaItem,
    addMeeting,
    updateMeeting,
    deleteMeeting,
    deleteStudy,
    linkStudyQuestion,
    unlinkStudyQuestion,
    addHypothesis,
    updateHypothesis,
    moveHypothesis,
    supersedeHypothesis,
    deleteHypothesis,
    addDecision,
    updateDecision,
    settleDecision,
    supersedeDecision,
    deleteDecision,
    getOpenDecisions,
    addDesignItem,
    updateDesignItem,
    reviseDesignItem,
    deleteDesignItem,
    setDesignItemLinks,
    setTargetSessionMinutes,
    // Thoughts
    thoughts,
    pendingThoughts,
    keepThought,
    addThought,
    updateThought,
    deleteThought,
    // Connections
    connections,
    addConnection,
    updateConnection,
    deleteConnection,
    // Stats
    statusCounts,
    totalNotes,
    // Import
    importData,
    // Sync
    syncStatus,
    backendStatus,
    backendReason,
    retrySync,
    unsyncedCount,
    unsyncedBackupAt,
    dismissUnsyncedBackup,
    // Display preferences & remembered view state
    preferences,
    setPreference,
    viewState,
    setViewState,
  };
}

export type UserDataContextType = ReturnType<typeof useUserDataHook>;

export const UserDataContext = createContext<UserDataContextType | null>(null);

export function UserDataProvider({ children }: { children: React.ReactNode }) {
  const value = useUserDataHook();
  return (
    <UserDataContext.Provider value={value}>{children}</UserDataContext.Provider>
  );
}

export function useUserData(): UserDataContextType {
  const ctx = useContext(UserDataContext);
  if (!ctx) throw new Error('useUserData must be used within UserDataProvider');
  return ctx;
}
