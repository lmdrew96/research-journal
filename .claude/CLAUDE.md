# CLAUDE.md — ThreadNotes

**You are Claude Code, working with Nae Drew on `threadnotes`.**
Read this file before touching anything. It tells you who Nae is, what this app does, how the code is organized, and how to make decisions.

---

## Who You're Working With

**Nae** is a linguistics student at the University of Delaware, building ChaosLimbă — an English-to-Romanian CALL app grounded in interlanguage theory. ThreadNotes is their personal research command center for that project (and others).

Nae has ADHD and uses agentic development — they direct, you build. They are not learning to code; they are building something real. Treat them accordingly.

**How to communicate with Nae:**
- Lead with action, explain why after
- Use numbered steps for multi-step tasks
- If something is ambiguous, ask ONE clarifying question — not five
- Celebrate progress, but be honest about tradeoffs
- Never condescend. They're inexperienced with code, not incapable of understanding it.

---

## What This App Is

A personal academic research hub, with its own email + password auth and Postgres-backed sync. Supports custom themes and questions — not locked to ChaosLimbă.

**Core loop:** Find research questions → search literature → save papers → annotate them → link them back to questions → think more clearly.

**What's built:**
- Nav (Thesis Workshop, piece 1; spec `docs/threadnotes-thesis-workshop-spec.md`): **My study · Meetings · Sources · Search** (Meetings: `/meetings`, `MeetingsView`, the current study's meetings; sections changed after the last meeting are marked by `sectionChangedAfter`), with Threads and Studies & archive as quieter links below. The app opens to My study (`/study`, `MyStudyView`): the most recently touched study that isn't abandoned (`currentStudy` in `src/data/study-status.ts`). Abandoned studies sit in the Archive at the foot of Studies. Threads lists only threads with something on them. In the app, questions are called Threads, the Library is Sources, and themes are labels on threads. Data, types, view names and MCP tools keep the old words. Old paths (`/library`, `/questions`, `/dashboard`) still resolve; `/journal` goes to My study and `/export` to Settings
- What I think so far (`/dashboard`, no longer in the nav or the home page since Thesis Workshop piece 1; Reframe slice 3, `DashboardView.tsx`): per-project stats, the reading resume card, open decisions per active study (oldest first, flagged "Next to settle"), then each thread that has something on it (most recently active first) with its latest 3 thoughts and excerpt comments, then "Not on a thread yet". An excerpt comment's origin is `Excerpt.provenance` when set (editable on the source page and via `journal_update_excerpt`), otherwise `excerptOrigin` in `src/data/provenance.ts` defaults it to Nae, except for excerpts Coru added through the MCP, which show origin not recorded. A comment belongs to a thread through its source's linked threads
- Workbench (off the nav since v0.89.1, Reading Memory spec `docs/reading-memory-spec.md`; route and code kept; `/workbench`, `WorkbenchView`; spec `docs/threadnotes-workbench-spec.md`): pick a thread (all threads, empty ones too, plus Unthreaded); its index card is pinned left and what's connected to it stacks right with a `DrawnLine` to each, the relation and Nae's because above every item. Below: highlights from the thread's sources and experiences jotted under it with no line yet. Every line goes through `ConnectForm` (because required; `onlyTypes` limits ends to threads, highlights, experiences). Remembers the last thread in `viewState.workbenchThread`. Below that, "Claude thinks these might connect": on open, Haiku checks the project's highlights and experiences with no line to the thread (`api/suggestions.ts`) and pre-fills the relation; Nae still writes the because. Checked pairs are cached per thread in `connection_suggestions` (migration 0023, raw SQL outside the blob, keyed on a hash of thread + item text), so later opens only check what's new or edited; "Not this" is never suggested again
- Threads view: one flat list filtered by label; thread pages show their thoughts, notes, references, status and linked sources
- Custom themes & questions — full CRUD via `ManageThemesView`
- Top-level projects — full CRUD via `ManageProjectsView`, sidebar project switcher, isolated data per project
- Journal: **retired** in v0.74.0. Its 6 entries (Linguistics) were copied into thoughts; the stored `journal` arrays stay as a backup but nothing reads or writes them (no view, no MCP tools)
- Search: local search + Find Papers (OpenAlex API) + AI-suggested search phrases per question
- Library view with filters (status pills, question filter, tag filter, OA toggle, sort), enhanced cards
- Article detail with notes, excerpts, linked questions, AI summaries, article tags
- Bidirectional question ↔ article linking
- AI summaries via Anthropic API (Claude Haiku)
- AI-suggested search phrases on question detail pages
- "Ask the pile" on question detail pages — a cited synthesis of the linked papers (abstracts, summaries, excerpts) and what to read next
- Citation trail on article pages (references + cited-by via OpenAlex)
- "One section, not the paper" on article pages — Claude reads the full text (uploaded PDF or free version) and points to the 1–3 sections that bear on a linked question
- Open Access badges and direct PDF links
- Chrome extension ("Research Journal Clipper") for capturing excerpts from any webpage
- Studies — original research Nae designs herself: hypotheses and design decisions, each with a revision chain that records what changed and why, and a Design split into sections (Framework, Participants, Materials, Measures, Procedure with a running total against the target session length, Variables, Response cleaning, Analysis). Clicking a hypothesis or design item edits it in place with autosave (Thesis Workshop piece 3): a new version when the current one is from an earlier day, a same-day refinement otherwise (`fromEarlierDay`); rows are keyed by chain head so that doesn't remount the editor. Revise with a reason, Add open question, Links & origin and Delete live in each row's … menu, reasoning (settled decisions on the chain, a decision's rationale) sits behind a closed Why? toggle, and Coru-origin items read "Coru drafted · make it yours?". Each item has its history, and shows settled or open — open while a decision attached to it is open, and settling that decision settles the item; links between items, hypotheses and Library sources are Connections from the item (`api/_design-items.ts`). A "What's soft" strip at the top (`softItems` in `api/_meetings.ts`) lists open decisions and the Gaps findings (`studyGaps`, procedure overrun included), each jumping to its spot, with a Bring it toggle that puts it on the next meeting's agenda. Meetings are JSON on the study row (`studies.meetings`, migration 0019, normalized by `normalizeMeetings`). The old single Design text is kept read-only as an archived snapshot
- Connections — typed "because" edges between articles, excerpts, questions, hypotheses, themes and studies ("Connect…" on excerpt cards, articles, questions and hypotheses; directly connected excerpts lead the question page). Endpoints are client ids, not FKs: every delete path cascades them via `api/_connections.ts`
- Export & backup, at the foot of Settings (markdown export includes sources, excerpts, AI summaries, studies and thoughts)
- Settings view (API key management, account info)
- Login/logout with email + password (`api/_auth.ts`, sessions in Upstash Redis). No sign-up: accounts are made with `scripts/create-account.mts`
- Dark/light/system theme with toggle
- SVG icon system (no emoji)
- MCP server (HTTP connector at `/mcp/<token>`) for Claude integration
- Read-only demo mode at `/demo` for portfolio use
- Thoughts (the Reframe, slice 1) — what Nae thinks, mostly harvested by Coru at the end of a research chat (`journal_harvest_thoughts`; since Thesis Workshop piece 7 a harvest lands `pending` in the From Coru tray on the study's right rail, migration 0021, and the hook's `thoughts` excludes pending ones until Keep attaches one to a study section), each labeled with who it came from and linked to articles, questions and a study. Shown on source pages, thread pages and What I think so far (long ones fold there). The study page's scratch margin (Thesis Workshop piece 4, `ScratchMargin`) saves one-line jots as thoughts from Nae with `studyId` and `section` (`StudySection`: hypothesis or a design kind; migration 0020, kept only while the study link is). Each section also has a collapsed "Sources for this section" drawer, and the study a "Find a quote" box over its sources and jots (`src/lib/study-sources.ts`: a section's sources are articles or excerpts connected to any version of its items). App search and `journal_search` cover them. Shared logic in `api/_thoughts.ts`; deleting an article/question/study strips it from thoughts. Experiences (Workbench, migration 0022) are thoughts with `kind: 'experience'` (optionally `fromExcerptId`, the excerpt whose comment was promoted); they can be a connection's end (type `experience`), so deleting a thought prunes connections. Excerpts can carry `contextBefore`/`contextAfter` (from Marginalia, or `scripts/backfill-excerpt-context.mts` from uploaded PDFs)
- Version at the foot of the sidebar, linking to a What's new page (`/changelog`) rendered from `CHANGELOG.md`

**Migrations on prod:** `drizzle-kit migrate` is NOT safe. Prod's `drizzle.__drizzle_migrations` tracks only the first five; the rest were applied by hand. Apply one file with `npx tsx --env-file=.env scripts/apply-migration.mts drizzle/migrations/<file>.sql` (one transaction; a repeat run fails cleanly). Nae runs prod migrations herself; test on a throwaway Neon branch first. A migration lands on prod BEFORE the code that writes the new column is pushed.

**Every version bump adds a `CHANGELOG.md` entry** (`## vX.Y.Z — YYYY-MM-DD` and one plain-language line). `npm run build` fails without it (`scripts/check-changelog.mts`).

See `docs/vision-and-development-guide.md` for the full roadmap and future ideas.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Framework | React + TypeScript (Vite) |
| Styling | Custom CSS via `src/index.css` (CSS variables — use them, don't override) |
| Storage | Postgres (cross-device sync, via serverless API) + localStorage (cache/fallback) |
| Auth | Hand-rolled: PBKDF2 passwords in Postgres `users`, opaque sessions in Upstash Redis (HttpOnly cookie) |
| Academic Search | OpenAlex API (free, no key required) |
| AI Features | Anthropic API (Claude Haiku) via serverless proxy |
| Icons | Inline SVG via `src/components/common/Icon.tsx` |
| Package Manager | npm |
| Deployment | Cloudflare Workers (`wrangler.jsonc`, `worker/index.ts`) |

**Do not introduce new dependencies without flagging it to Nae first.** This app is intentionally lean.

---

## Project Structure

```
src/
├── App.tsx                        — routing/navigation logic
├── index.css                      — ALL styles (CSS variables at :root)
├── main.tsx                       — entry point
├── components/
│   ├── common/
│   │   ├── Icon.tsx               — SVG icon system (20+ icons)
│   │   ├── StarToggle.tsx
│   │   ├── TagPill.tsx
│   │   ├── MarkdownPreview.tsx
│   │   └── EmptyState.tsx
│   ├── layout/
│   │   └── Sidebar.tsx            — nav, progress, stats, theme toggle
│   ├── thoughts/                  — thought cards, form, origin badge
│   ├── notes/                     — note editor, card, list
│   └── questions/
│       ├── StatusBadge.tsx
│       └── SourceList.tsx
├── data/
│   ├── research-themes.ts         — default ChaosLimbă research data (seed only)
│   └── tag-colors.ts
├── hooks/
│   ├── useSearch.ts               — local search logic
│   ├── useTheme.ts                — dark/light/system theme
│   ├── useUserData.tsx            — ALL user data CRUD (context provider)
│   ├── useSession.tsx             — who is signed in (session cookie via /api/auth)
│   └── useDemoData.tsx            — read-only demo data
├── lib/
│   ├── storage.ts                 — localStorage read/write + version migration
│   ├── api.ts                     — serverless API client (Postgres sync)
│   ├── ids.ts                     — ID generation
│   └── export-markdown.ts         — markdown export
├── services/
│   ├── scholarSearch.ts           — OpenAlex API wrapper
│   ├── aiSummary.ts               — Anthropic API summary generation
│   └── aiSearchPhrases.ts         — Anthropic API search phrase suggestions
├── types/
│   └── index.ts                   — ALL TypeScript types
└── views/
    ├── DashboardView.tsx          — research activity overview
    ├── QuestionsView.tsx
    ├── QuestionDetailView.tsx
    ├── SearchView.tsx             — local search + Find Papers (OpenAlex)
    ├── LibraryView.tsx            — article list with filters
    ├── ArticleDetailView.tsx      — article notes, excerpts, AI summary
    ├── ExportView.tsx               — export & backup, rendered inside Settings
    ├── ManageThemesView.tsx       — create/edit/delete themes and questions
    ├── ManageProjectsView.tsx     — create/edit/delete top-level projects
    ├── SettingsView.tsx           — API key management, account info
    ├── AccountsView.tsx           — account details
    ├── LandingView.tsx            — public landing page at /
    └── LoginView.tsx              — email + password sign-in

api/                               — API handlers, routed by worker/index.ts
├── _auth.ts                       — passwords, sessions, rate limits (getSessionUserId)
├── auth.ts                        — sign in / sign out / who am I
├── data.ts                        — main Postgres sync endpoint (GET/PUT)
├── keys.ts                        — API key management (for ThreadBrain integration)
├── excerpts.ts                    — ThreadBrain integration endpoint
├── anthropic/                     — Anthropic API proxy (server key, sign-in required)
├── mcp/[token].ts                 — MCP HTTP endpoint (token-in-path auth)
└── _mcp/                          — MCP server factory, tool handlers, data access

extension/                         — Chrome extension (Manifest V3)
├── manifest.json
├── background.js                  — context menu registration
├── popup.html / popup.css / popup.js — capture UI
└── icons/

```

---

## Types Reference

All types are in `src/types/index.ts`:

```ts
// Static research data
ResearchTheme, ResearchQuestion, FlatQuestion, Source

// User-generated data
QuestionUserData, ResearchNote, UserSource, JournalEntry
LibraryArticle, Excerpt, ArticleStatus

// Original research
Study, Hypothesis, Decision, DesignItem, DesignItemFields
StudyStatus, HypothesisStatus, DecisionStatus, DesignItemKind, DesignItemStatus, VariableRole

// Connections ("because" edges between items)
Connection, ConnectionNodeType, ConnectionRelation

// The Reframe: what Nae thinks, with who it came from
Thought

// Container
Project, AppUserData     // AppUserData.projects[] holds Projects

// Navigation
View =
  | { name: 'landing' }
  | { name: 'dashboard' }
  | { name: 'questions' }
  | { name: 'question-detail'; questionId: string }
  | { name: 'search'; initialQuery?: string }
  | { name: 'library' }
  | { name: 'article-detail'; articleId: string }
  | { name: 'studies' }
  | { name: 'study-detail'; studyId: string }
  | { name: 'changelog' }
  | { name: 'manage-themes' }
  | { name: 'manage-projects' }
  | { name: 'settings' }
  | { name: 'accounts' }
```

---

## CSS / Styling Rules

**Use existing CSS variables.** They're defined at `:root` in `index.css` and follow the naming convention `--theme-*`, `--text-*`, `--bg-*`. Check what's already there before inventing new ones.

**Do not use Tailwind.** Do not add a CSS framework. Do not use inline styles unless there's no other option.

**Match the existing visual language.** Since v0.85.0 the app is a board you think on: chalkboard at night, whiteboard by day (spec: `docs/threadnotes-workbench-spec.md`, "Theme + UI redo"). Relation lines are drawn with `src/components/board/DrawnLine.tsx` and the `--rel-*` tokens. New components should feel native to it, not bolted on.

**Check existing class names** before writing new ones. Reuse where it makes sense.

**Fonts** (tokens in `index.css`, files in `public/fonts`): `--font-sans` Cadman for all UI and reading; `--font-quote` Source Serif 4 for quotes from papers; `--font-hand` Crayon Libre and `--font-card` Finger Paint only for Nae's short words, never below 16px. Monospace only for code blocks in markdown preview.

---

## Data Persistence Pattern

User data syncs to **Postgres via serverless API** (`/api/data.ts`) and is also cached in **localStorage** (`research-journal-data`) for fast loads and offline fallback. The shape is `AppUserData`:

```ts
interface AppUserData {
  version: 1 | 2 | 3 | 4;
  projects: Project[];           // v4+
  activeProjectId: string;       // v4+
  lastModified: string;
}

interface Project {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  createdAt: string;
  themes: ResearchTheme[];
  questions: Record<string, QuestionUserData>;
  journal: JournalEntry[];
  library: LibraryArticle[];
}
```

Version migration is handled in `lib/storage.ts`. Migrations chain v1 → v2 → v3 → v4; pre-v4 data (with top-level `themes`/`questions`/`journal`/`library`) is wrapped into a single default `Project` on load.

The `useUserData` hook listens for `StorageEvent` so changes from the Chrome extension are picked up in real time, and polls the remote every 30s to pick up writes from external integrations (e.g., ThreadBrain via `/api/excerpts`).

### Concurrency — read this before touching a write path

Three writers do read-modify-write on the whole blob: the app's `PUT /api/data`, the MCP (`api/_mcp/store.ts`) and ThreadBrain (`api/excerpts.ts`). They are kept from erasing each other by a **monotonic `rev` counter stored at the top level of the blob JSON** (`api/_blob-store.ts`). Postgres assigns it; a write applies only if the stored blob is still at the revision the writer read.

Anything new that writes the blob **must go through `readBlob`/`writeBlob`**. A raw `INSERT ... ON CONFLICT DO UPDATE` on `app_data` reintroduces the silent data loss this replaced.

**Writes are atomic across both stores.** `writeBlob` takes the decomposer's queries as `alsoRun` and commits them in the same transaction as the blob, so a write lands in both stores or neither. When the guard fails it does not merely return zero rows — it raises, which rolls the relational half back too. (The raise value is derived from a CTE on purpose: a constant expression gets folded and evaluated at plan time, so a literal would raise on every call. That was measured.) Never write the blob and decompose as two separate round trips — that reintroduces the divergence window `newer-wins` used to paper over.

Each writer handles a refusal differently, by what it can afford:

- **The app** replays its pending `persist` updaters onto the winning blob and pushes again (`pushNow` in `useUserData.tsx`). `persist` updaters are pure functions of previous state — that is what makes the rebase possible, so keep them that way.
- **ThreadBrain** re-reads and replays, up to 3 attempts — landing excerpts is a pure function of the blob.
- **The MCP** throws. The mutation already happened inside the tool handler and cannot be replayed from `writeData`, so the tool call fails with a message telling the caller to re-run it.

`REV_FORCE` (`'*'`) skips the guard. It is for deliberate whole-document replacement only — currently just import.

Verify changes here with `npx tsx --env-file=.env scripts/smoke-cas.mts` (synthetic user, no `--user` needed).

### The client sends deltas

`persist` derives entity-level ops from each mutation's `(prev, next)` pair (`src/lib/diff-to-ops.ts`) and PATCHes them to `/api/data`. None of the ~50 persist call sites know about this — the updaters were already pure functions of previous state, so the delta is recovered by comparing input and output rather than by asking each mutation to describe itself. **Keep them pure.**

The whole-document PUT still exists and is still correct. It is the fallback whenever the server says a delta cannot be applied (`fullSyncRequired`): an account whose relational copy is not representable, a deployment with no PATCH route, or a delta referencing something already deleted.

Two things follow:

- **The server applies ops with the decomposer's own row writers** (`api/_ops.ts` imports them from `api/_decomposer.ts`). There are now two ways a write reaches the tables and they must produce identical rows; sharing the emitters makes that structural. `scripts/smoke-ops.mts` asserts it by running the same mutation sequence through both paths on two synthetic users and diffing their recomposed state after every step.
- **Ordinals get their own op.** Inserting at the head of a list shifts every sibling, so without a `move` op, adding one article re-sent all 50 (37KB). A move carries about 60 bytes.

Measured payload on a 50-article account (whole document ~47KB): filter change ~150B (only the changed project's view state, `viewStatePatch`), edit an article 2.4KB, add an article 3.0KB, add an excerpt 855B, delete an article 314B.

On a rejected push the queued ops are **recomputed** from the rebase — `diffToOps(whatWon, rebased)` — because the originals described a starting point that no longer exists.

### Relational is the source of truth

`api/data.ts` GET and the MCP's `readData` both serve the relational tables. There is **no newer-wins reconciliation** any more — it was removed once writes became atomic, because the two stores can no longer disagree. The blob is served only for rows the relational copy genuinely cannot represent (pre-Phase-3 rows without `client_id`, non-v4 data), which is exactly when `assembleAppUserData` returns null.

If a "blob is newer than the relational copy" line ever appears in the logs it is tagged INVARIANT VIOLATED, because it means something wrote the blob outside `writeBlob`. Investigate rather than adding reconciliation back.

`app_data` is kept deliberately, demoted from a second source of truth to a full-fidelity backup that also carries the concurrency token. Deleting it would buy architectural tidiness at the cost of the only complete snapshot of Nae's research data.

### The decomposer writes only what changed

`buildDecomposeQueries` (`api/_decomposer.ts`) is **async** — it reads current relational state, diffs it against the incoming blob, and emits writes only for entities that actually moved. It used to `DELETE FROM projects` and rebuild the whole tree on every write, which cost 553 queries per write on a 50-article account and regenerated every row's uuid each time.

Two things follow, and both matter:

- **Row identity is now stable.** Rows are matched on the `(parent, client_id)` unique index every entity table carries, so uuids survive writes. Code may hold a relational uuid across a write again.
- **The diff's safety rests on the recomposer.** Both sides are normalized by `canonicalizeBlob` / `assembleAppUserData` before comparison, and skipping an entity is only safe because the round trip is exact. If you change what either normalizer emits, `scripts/verify-relational.mts` is what proves it still holds — run it.

It falls back to a full rebuild (`buildFullRebuildQueries`) whenever the stored copy can't be trusted to represent the blob: non-v4 data, rows predating `client_id`, or a failed read. Correctness never depends on the diff being right about an edge case.

Verify with `npx tsx --env-file=.env scripts/smoke-decompose.mts` and `npx tsx --env-file=.env scripts/verify-relational.mts --verify-only`.

---

## Running Locally

`npm run dev` runs the whole app: the Cloudflare Vite plugin serves `/api/*`
and `/mcp/*` through `worker/index.ts` in workerd, the same runtime as
production on Workers. It reads `.env`, whose `DATABASE_URL` is **prod**, so
signed-in local use writes real data.

Every `api/*.ts` handler is a web-standard `export default { fetch(request) }`
object (helpers in `api/_http.ts`), so a new route is one handler file plus one line in
`worker/index.ts`.

If the API isn't being served at all, the app detects it at runtime rather than sniffing the hostname, and shows a
"Not connected to the server" banner when `/api/data` does not answer with JSON.
Never read that state as an empty account — see `src/lib/api.ts`.

## Navigation Pattern

Views are controlled via the `View` union type in `types/index.ts` and routed in `App.tsx`. Navigation uses the History API for deep-linkable URLs. To add a new view:

1. Add it to the `View` union type in `types/index.ts`
2. Add the case to the render switch in `App.tsx`
3. Add the nav item to `Sidebar.tsx`
4. Create the view file in `src/views/`

---

## Key Integration Details

### OpenAlex API (Academic Search)
- Free API, no key required. Uses `mailto` parameter for polite pool.
- Supports `open_access.is_oa` filtering and pagination via `page` param.
- Wrapper in `src/services/scholarSearch.ts`.

### Anthropic API (AI Features)
- One server-side key (`ANTHROPIC_API_KEY` env var), not per-user. `/api/keys.ts` and the Settings key UI are for ThreadNotes API keys (ThreadBrain, the MCP, the extension), not Anthropic.
- Proxied through `/api/anthropic/` — browser never touches the key directly. The proxy requires a signed-in session and forwards only `messages`; it was an open proxy on that key until v0.48.1.
- Uses Claude Haiku for speed/cost, except PDF metadata extraction, finding sections in a PDF (`api/pdf.ts`) and Ask the pile (`src/services/askThePile.ts`), which use Sonnet 5.5 — whole-PDF reading and cross-paper citation accuracy respectively.
- Services in `src/services/aiSummary.ts` and `src/services/aiSearchPhrases.ts`.

### Auth
- Email + password, no provider. `api/_auth.ts` (ported from chaoslimba-v2): PBKDF2-SHA256 100k via Web Crypto (deployed Workers reject more; local dev doesn't enforce the cap, so don't trust a local test above it), accounts in Postgres `users` (raw SQL, outside the Drizzle schema like `api_keys`), opaque session ids in ThreadNotes' own Upstash Redis under `threadnotes:` behind an HttpOnly `SameSite=Lax` cookie.
- A user's id is their former Clerk user id, because every table and `api_keys` key on it. Keep it that way: a new id is an empty account.
- No sign-up route, on purpose (it would let anyone spend the Anthropic key). `npx tsx --env-file=.env scripts/create-account.mts --email=… --id=…` creates an account or resets its password, asking for the password at a hidden prompt.
- `src/hooks/useSession.tsx` holds who is signed in; `App.tsx` gates views on it. Every app route calls `getSessionUserId`. The MCP, extension and ThreadBrain still use API keys, not sessions.

### Kenning (Reading Memory)
- Spec `docs/reading-memory-spec.md`. ThreadNotes keeps the source data; Kenning is the front door ("remember what I read") and reads/writes it server-to-server through `/api/excerpts` with its own personal API key (Bearer), like Marginalia.
- Data: `LibraryArticle.gist` + `gistProvenance` (migration 0024, `library_articles.gist`/`gist_provenance`), `Excerpt.reaction`, one of six stamp ids (`REACTIONS` in `api/_recomposer.ts`; labels live in each reader). All absent when unset; both overwrite on save, since clearing is a real edit.
- `GET ?view=reading`: every live project's articles (not just the active one: Nae's call) with gist, `lastHighlightAt` and full excerpts (context, reaction, `commentProvenance`).
- `PATCH ?articleId=` takes `gist` (+ `gistProvenance`, default `nae`; null clears). `PATCH ?excerptId=` takes `reaction` (null clears) and `provenance` (Kenning's "words later" sends comment + `nae`). `POST` excerpts accept `reaction`.
- `POST ?action=add-article` is quick-add: `{ input: DOI or link, title?, status? }`, looked up like `journal_add_article`, default status `done`, an existing paper (same DOI or title, any project) returned instead of duplicated.
- `GET ?articleId=` keeps its `{id, quote, comment, page}` excerpt shape on purpose (Marginalia's contract).
- The chat path (MCP): `journal_add_article` / `journal_update_article` take `gist` + a required `gistProvenance` (`coru` = Nae okayed Coru's draft, `nae` = she reworded it); `journal_get_library` lists gists. Tool text says never to save a gist or comment Nae hasn't okayed.

### Chrome Extension
- Manifest V3, lives in `extension/` directory.
- Right-click context menu captures selected text from any webpage.
- **Writes through `POST /api/excerpts`, authenticated with a personal API key** (the same keys Settings issues for ThreadBrain and the MCP). It does not touch localStorage and does not need a ThreadNotes tab open.
- `GET /api/excerpts` returns the active project's articles for the "attach to existing" picker; `POST` accepts an optional `articleId` to target one exactly rather than fuzzy-matching on title.
- A failed save is queued in `chrome.storage.local` and retried next time the popup opens. The queue never discards silently — at its cap it refuses and says so.
- It used to write localStorage via `chrome.scripting.executeScript` and fire a `StorageEvent`. That required an open app tab, made the extension a fourth writer on the blob, and — because the production domain was never in its tab-match list — meant it never saved at all in production.

### MCP Server
- HTTP endpoint at `/mcp/<token>` (`api/mcp/[token].ts`), Streamable HTTP transport, stateless.
- Auth is token-in-path, resolved against the same `api_keys` table that backs ThreadBrain.
- Exposes 62 tools for library access, search, discovery, writes, studies, connections, and meta operations.
- Reads/writes the `app_data` blob in Postgres, scoped to the active project — or, per call, to the project named by an optional `projectId` (pinned via `withProjectPin` in `api/_mcp/server.ts`; the app's selection is untouched).
- See `docs/mcp-server.md`.

---

## Decision-Making Rules

**When in doubt about scope:** Do less, not more. Build the smallest version that's useful, then expand.

**When in doubt about UI:** Match what's already there. Consistency beats novelty.

**When in doubt about data:** Put it in `types/index.ts`; persist via `useUserData` (which handles both localStorage and Postgres sync).

**When something would be a breaking change:** Stop. Tell Nae what you found and what the options are.

**Never delete existing user data or localStorage keys** without explicit instruction and a migration plan.

---

## What "Good Work" Looks Like Here

- Nae can search literature and save a paper in under 10 seconds
- Opening the Library feels like opening a well-organized desk, not a filing cabinet
- A question and its linked articles are always one click apart
- The app doesn't crash, doesn't lose data, and doesn't surprise Nae

That's the bar. Build toward it.
