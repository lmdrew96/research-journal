import { useMemo, useCallback } from 'react';
import type {
  QuestionUserData,
  QuestionStatus,
  FlatQuestion,
  ResearchTheme,
  LibraryArticle,
} from '../types';
import { DEMO_DATA } from '../data/demo-data';
import { UserDataContext } from './useUserData';
import { DEFAULT_PREFERENCES } from '../lib/preferences';
import type { UserDataContextType, SyncStatus } from './useUserData';

function createDefaultQuestionData(): QuestionUserData {
  return {
    status: 'not_started',
    starred: false,
    notes: [],
    userSources: [],
  };
}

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

const noop = () => {};

export function DemoDataProvider({ children }: { children: React.ReactNode }) {
  const data = DEMO_DATA;
  const activeProject = data.projects[0];

  const { themes, questions, journal, library } = activeProject;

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

  const getQuestionData = useCallback(
    (questionId: string): QuestionUserData => {
      return questions[questionId] || createDefaultQuestionData();
    },
    [questions]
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

  const value: UserDataContextType = {
    data,
    activeProject,
    // The demo reads from a bundled fixture and never calls /api, so there is
    // no backend to be unavailable.
    backendStatus: 'ok',
    backendReason: null,
    // Display preferences are read-only in the demo: it ships the defaults and
    // the controls that would change them live behind auth in Settings.
    preferences: DEFAULT_PREFERENCES,
    setPreference: noop,
    viewState: {},
    setViewState: noop,
    themes,
    questions,
    journal,
    library,
    // Project management (no-ops in demo)
    switchProject: noop,
    addProject: () => '',
    updateProject: noop,
    deleteProject: noop,
    restoreProject: noop,
    // The demo fixture has no soft-deleted rows, so these are the whole list.
    visibleProjects: data.projects,
    deletedProjects: [],
    // Theme/question helpers
    getAllQuestions,
    getQuestionById,
    getThemeById,
    // Theme CRUD (no-ops)
    addTheme: noop,
    updateTheme: noop,
    deleteTheme: noop,
    restoreTheme: noop,
    deletedThemes: [],
    // Question CRUD (no-ops)
    addQuestion: () => '',
    updateQuestion: noop,
    deleteQuestion: noop,
    relateQuestions: noop,
    unrelateQuestions: noop,
    // Question user data (no-ops)
    getQuestionData,
    setStatus: noop,
    toggleStar: noop,
    updateSearchPhrases: noop,
    addNote: noop,
    updateNote: noop,
    deleteNote: noop,
    addSource: noop,
    deleteSource: noop,
    // Journal (no-ops)
    // Library (no-ops)
    addToLibrary: noop,
    checkOpenAccess: async () => null,
    isInLibrary,
    getArticle,
    getArticlesForQuestion,
    updateArticleStatus: noop,
    setKeySource: noop,
    updateArticleNotes: noop,
    updateArticleTags: noop,
    updateArticle: noop,
    updateAiSummary: noop,
    deleteArticle: noop,
    addExcerpt: noop,
    updateExcerptComment: noop,
    deleteExcerpt: noop,
    linkQuestion: noop,
    unlinkQuestion: noop,
    // Studies — read from the fixture; every write is a no-op.
    studies: activeProject.studies ?? [],
    getStudy: (studyId: string) => (activeProject.studies ?? []).find((st) => st.id === studyId),
    addStudy: () => '',
    updateStudy: noop,
    toggleAgendaItem: noop,
    addMeeting: () => '',
    updateMeeting: noop,
    deleteMeeting: noop,
    deleteStudy: noop,
    linkStudyQuestion: noop,
    unlinkStudyQuestion: noop,
    addHypothesis: () => '',
    updateHypothesis: noop,
    moveHypothesis: noop,
    supersedeHypothesis: () => '',
    deleteHypothesis: noop,
    addDecision: () => '',
    updateDecision: noop,
    settleDecision: noop,
    supersedeDecision: () => '',
    deleteDecision: noop,
    getOpenDecisions: (studyId?: string) =>
      (activeProject.studies ?? [])
        .filter((st) => !studyId || st.id === studyId)
        .flatMap((st) => st.decisions.filter((d) => d.status === 'open').map((decision) => ({ study: st, decision }))),
    addDesignItem: () => '',
    updateDesignItem: noop,
    reviseDesignItem: () => '',
    deleteDesignItem: noop,
    setDesignItemLinks: noop,
    setTargetSessionMinutes: noop,
    thoughts: activeProject.thoughts ?? [],
    pendingThoughts: [],
    keepThought: noop,
    addThought: () => '',
    updateThought: noop,
    deleteThought: noop,
    connections: activeProject.connections ?? [],
    addConnection: () => null,
    updateConnection: noop,
    deleteConnection: noop,
    // Stats
    statusCounts,
    totalNotes,
    // Import (no-op)
    importData: async () => false,
    syncStatus: 'saved' as SyncStatus,
    retrySync: () => {},
    unsyncedCount: 0,
    unsyncedBackupAt: null as string | null,
    dismissUnsyncedBackup: () => {},
  };

  return (
    <UserDataContext.Provider value={value}>{children}</UserDataContext.Provider>
  );
}
