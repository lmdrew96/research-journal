# ThreadNotes MCP Server

ThreadNotes exposes your research journal to Claude over the Model Context Protocol, so you can search your library, browse research questions, and log excerpts from inside any Claude conversation — desktop, web, or mobile.

It runs as an HTTP endpoint on the same Vercel deployment as the app. There is nothing to install and nothing to keep running locally.

## Connecting

1. In ThreadNotes, go to **Settings → API Keys** and generate a key. Name it something you'll recognise (e.g. "Claude connector").
2. The **Claude Connector** section directly below fills in with your full connector URL:

   ```
   https://research.adhdesigns.dev/mcp/rj_<your-key>
   ```

   Copy it now — the key is only shown once.
3. In Claude, add a **custom connector** and paste that URL.

The URL contains your API key, so treat it like a password. To revoke access, revoke the key in Settings; the URL stops working immediately.

## Why token-in-path

Claude's remote-connector UI cannot attach custom headers to an upstream server, so a `Authorization: Bearer` header isn't available. The token travels as a path segment instead — the same convention Kindling, Tangle, and Loose Change use.

## Architecture

| Piece | Location |
|---|---|
| HTTP route | `api/mcp/[token].ts` |
| Server factory | `api/_mcp/server.ts` |
| Tool handlers | `api/_mcp/tools/{library,search,meta,write,projects,thoughts,connections,studies}.ts` |
| Data access | `api/_mcp/store.ts` |
| Response envelope | `api/_mcp/envelope.ts` |
| Public URL rewrite | `vercel.json` (`/mcp/:token` → `/api/mcp/:token`) |

Transport is the MCP SDK's Streamable HTTP in **stateless** mode — one `McpServer` instance per request, no session to keep warm between serverless invocations, and `enableJsonResponse` so a one-shot function can answer with a plain JSON body instead of an SSE stream.

Auth resolves the path token against the `api_keys` table (sha256 of the raw token → user id) — the same table that backs the ThreadBrain `/api/excerpts` integration. There is no separate MCP credential.

`DATABASE_URL` lives in Vercel's environment and nowhere else.

## Data scope

Every tool except `journal_list_projects` operates on the **currently active project**. Each response is prefixed with `[Active project: "Name" (id)]` so it's never ambiguous which project a result came from.

Use `journal_list_projects` to see what exists and `journal_set_active_project` to switch — the switch persists and also changes the project selected in the web app, so it is a real change rather than a per-conversation view.

**It works the other way too.** There is one active project per account, stored as `activeProjectId` (`user_settings.active_project_id`). Picking a project in the app's sidebar switcher saves it there, and every MCP tool reads it fresh on each call — so switching projects in the app changes what the very next MCP call reads and writes, mid-conversation, with no warning. The `[Active project: …]` prefix on every response is the guard: check it before writing. (Investigated Nov 1, 2026, from `useUserData.tsx` `switchProject` → the `settings` op in `diff-to-ops.ts`, which always carries `activeProjectId`, → `getActiveProject` in `api/_mcp/store.ts`.)

**Pinning a project for one call.** Every project-scoped tool takes an optional `projectId`. With it, that one call reads and writes the given project and the response is prefixed `[Project: "Name" (id) — pinned for this call; the app's active project is unchanged]`. The account's active project is not touched. Pass it on every call to keep a conversation in one project no matter what Nae selects in the app. An unknown or trashed id is an error that lists the projects. It is added in one place, `withProjectPin` in `api/_mcp/server.ts`, and read by `getActiveProject` through an `AsyncLocalStorage`, so handlers don't handle it themselves. The project-management tools, which take their own `projectId`, are unchanged.

**App words vs tool words.** Since the Reframe (v0.74.0) the app calls questions **Threads**, the Library **Sources**, and shows themes as **labels** on threads. The data and tool names are unchanged — `journal_*_question` tools work on threads — and the key descriptions say so.

**Articles vs thoughts.** An excerpt has to hang off an article, so it is the wrong home for an observation that isn't tied to a paper. Those are thoughts (`journal_harvest_thoughts`), which can stand alone or link to articles, threads and a study. The Journal and its four entry tools were retired in v0.74.0; its six entries were copied into thoughts, and the stored entries are kept as a backup but no longer read or written by any tool.

## Field discipline

Every field has one job, and content belonging to another field goes there instead. The short structured fields each state one thing; **notes and thoughts carry the long-form reasoning**, and they have no length target because they are what the short fields defer to.

This is stated in the tool descriptions themselves (`FIELD_DISCIPLINE` in `api/_mcp/field-discipline.ts`) because a field with a name but no stated boundary absorbs whatever is nearby. Two observed cases: a question's `why` collecting a full study design, and 21 articles saved with editorial commentary ("THE FOIL", "cite as adjacent, do not inherit") in `abstract`.

The rule in practice:

| Field | Its job | Not its job |
|---|---|---|
| `question.why` | What is at stake in the answer | How you would study it, or why it is deferred |
| `article.abstract` | The paper's own abstract | Why you saved it, or how you will use it |
| `study.description` | What the study is for | The method — that is `design` |
| `hypothesis.statement` | A claim that could be false | Why you hold it |
| `decision.decision` | *What* was chosen | The reasoning (`rationale`) or the road not taken (`alternativesRejected`) |

Length guidance is always a target, never a hard count — given "under 50 words" an agent pads or truncates to hit it. Nothing is enforced server-side: a character limit would truncate the fields where long-form is correct.

## Storage

The MCP reads the **relational tables** — `readData` in `api/_mcp/store.ts` recomposes them exactly as `api/data.ts` GET does, so the MCP and the app can never disagree about what the data is. The blob is read alongside for its concurrency token, and served only for rows the relational copy cannot represent (pre-Phase-3 rows without `client_id`, non-v4 data).

Writes commit both stores in one transaction: `writeData` builds the decomposer's queries and hands them to `writeBlob` as `alsoRun`, so a tool call lands in both or neither. A write on a stale revision raises and rolls the whole thing back, which is why the app's GET can trust the relational tables outright with no newer-wins reconciliation.

Because the decomposer diffs rather than rebuilds, a typical tool call now issues a handful of relational queries instead of one per row in the account.

## Tools

| Tool | Description | Read/Write |
|------|-------------|------------|
| `journal_get_themes` | List research themes and their question IDs | Read |
| `journal_get_questions` | List research questions with status, notes, linked Library articles (`linkedSources`, what the app calls a thread's sources), the question's own reference list (`sources`), and related questions | Read |
| `journal_get_library` | List articles with their `source` (crossref / openalex / manual), `keySource` flag and `gist` (+ `gistProvenance`), optionally filtered by reading status, key source, source, or theme | Read |
| `journal_get_article` | Full details of one article, including excerpts (with any `reaction` stamp) and its gist | Read |
| `journal_get_article_text` | Text of an article's uploaded PDF, page by page (optional page range; long reads stop at a page boundary and say where to continue) | Read |
| `journal_search` | Full-text search across questions (with notes and sources), articles, thoughts and studies; every word must match somewhere on an item, ignoring case, diacritics and hyphens; ranked best match first | Read |
| `journal_discover` | Search OpenAlex for new papers (same as the app's Find Papers), with optional open-access and year-range filters; flags DOIs already in the library. Never saves — use `journal_add_article` | Read |
| `journal_citation_trail` | Walk a saved article's citation graph in OpenAlex — references (most-cited first) and/or cited-by (most-cited or newest) — flagging papers already in the library | Read |
| `journal_add_article` | Create a library article; looks it up in OpenAlex/Crossref first and fills only empty fields, or tags it `unverified-metadata`. Optional `gist` (needs `gistProvenance`) | Write |
| `journal_update_article` | Update fields on an existing article, including the `gist` (needs `gistProvenance`; `null` clears both). Only a gist Nae has okayed | Write |
| `journal_delete_article` | Permanently remove an article | Write |
| `journal_add_excerpt` | Add a quote + comment to an article, optionally with who the comment came from (`provenance`) and the text around the quote (`contextBefore`, `contextAfter`) | Write |
| `journal_update_excerpt` | Edit an excerpt's comment, quote, page or origin (`provenance`; `null` clears it back to the default) | Write |
| `journal_delete_excerpt` | Remove an excerpt from an article | Write |
| `journal_add_note` | Append text to an article's notes | Write |
| `journal_update_tags` | Replace an article's tags | Write |
| `journal_link_question` | Link or unlink an article and a research question | Write |
| `journal_link_questions` | Relate or unrelate two research questions (symmetric, untyped) | Write |
| `journal_add_theme` | Create a research theme | Write |
| `journal_update_theme` | Rename a theme or change its description, color, or icon | Write |
| `journal_delete_theme` | Remove an empty theme; refuses while questions remain | Write |
| `journal_add_question` | Add a question to a theme | Write |
| `journal_update_question` | Edit a question's text/why/appImplication/tags/provenance/search phrases, set status/starred, or add a note (newest first) | Write |
| `journal_delete_question` | Delete a question; cascades notes/sources, unlinks articles, thoughts, studies and hypotheses | Write |
| `journal_update_question_note` | Edit the content of an existing note on a question | Write |
| `journal_delete_question_note` | Permanently remove a note from a question | Write |
| `journal_add_question_source` | Attach a user source (citation, DOI, URL, notes) to a question | Write |
| `journal_delete_question_source` | Permanently remove a user source from a question | Write |
| `journal_restore_theme` | Restore a soft-deleted theme | Write |
| `journal_list_projects` | List every project with counts, marking the active one | Read |
| `journal_set_active_project` | Switch which project all other tools operate on | Write |
| `journal_add_project` | Create a project; makes it active by default | Write |
| `journal_update_project` | Rename a project or change its description, icon or color | Write |
| `journal_delete_project` | Soft-delete a project (refuses the last one; switches active if needed) | Write |
| `journal_restore_project` | Restore a deleted project and make it active | Write |
| `journal_add_study` | Create a study — original research being designed | Write |
| `journal_get_studies` | List studies with counts of active hypotheses and open decisions | Read |
| `journal_get_study` | Full detail of one study: hypotheses, decisions, linked questions, the design by section | Read |
| `journal_update_study` | Edit a study's title, framing, status or target session length (`design` prose is the archived snapshot) | Write |
| `journal_delete_study` | Remove a study and everything on it | Write |
| `journal_link_study_question` | Link or unlink a study and a research question | Write |
| `journal_add_hypothesis` | Add a hypothesis to a study | Write |
| `journal_update_hypothesis` | Edit a hypothesis in place (typo, label, status, question) | Write |
| `journal_supersede_hypothesis` | Revise a hypothesis, keeping the chain — one atomic call | Write |
| `journal_delete_hypothesis` | Remove a hypothesis, clearing pointers at it | Write |
| `journal_get_hypothesis_chain` | Read a claim's revision history oldest → newest, with rationales | Read |
| `journal_add_decision` | Record a design decision — what, what not, and why | Write |
| `journal_update_decision` | Edit a decision, typically to settle an open one (settles its design item; can fill a field) | Write |
| `journal_supersede_decision` | Reverse a decision, keeping the reversal on the record | Write |
| `journal_get_open_decisions` | Everything still unsettled, optionally scoped to one study | Read |
| `journal_delete_decision` | Remove a decision, clearing pointers at it | Write |
| `journal_add_design_item` | Add one piece of a study's design (framework, participants, material, measure, step, variable, cleaning, analysis), with its links | Write |
| `journal_update_design_item` | Edit a design item in place — fields patch, status, links, provenance | Write |
| `journal_revise_design_item` | Replace a design item with a new version, keeping history; links follow it | Write |
| `journal_delete_design_item` | Remove a design item with its history, links and decision pointers | Write |
| `journal_harvest_thoughts` | Save the thoughts Nae kept at the end of a research chat — each with who it came from. They wait in her From Coru tray (`pending: true`) until she keeps or tosses each. `kind: 'experience'` marks something she lived rather than read | Write |
| `journal_get_thoughts` | Saved thoughts, filtered by source, question, study, origin, kind (experience or ordinary thought) or text. Scratch-margin jots carry `section` | Read |
| `journal_update_thought` | Edit a thought's text, origin, kind or links | Write |
| `journal_delete_thought` | Remove one thought, and any connections to it | Write |
| `journal_add_connection` | Record a typed "because" connection between two items (experiences included) — only when Nae asks | Write |
| `journal_get_connections` | List connections, optionally only those touching one item | Read |
| `journal_delete_connection` | Remove one connection | Write |

## Provenance

Questions, studies, hypotheses and decisions carry an optional `provenance`: who the idea **originated with**, not who wrote it down. Values are `nae`, `coru`, `convergent` (both arrived at it independently) and `external` (a paper, a professor, a conversation elsewhere).

- **Set** it with the add tools; **change or clear** it (`null`) with the update tools.
- **Unset means "not recorded".** There is no default, on purpose — defaulting would silently attribute ideas to the wrong person.
- `journal_supersede_hypothesis` **carries it forward** from the version being revised. Pass `provenance` only when a revision shifts who the claim originates with.
- **Filter** with `provenance` on `journal_get_questions`, `journal_get_studies` and `journal_get_open_decisions`. Rows with nothing recorded never match a filter.
- It is a separate axis from evidence-type tags such as `from-experience`: a question Coru wrote can still be grounded in something Nae noticed.

Stored as a nullable column with a CHECK constraint on each of the four tables (migration `0006_add_provenance.sql`), and omitted from the blob when unset so older data stays byte-comparable.

## Studies

The library holds what other people wrote; **studies** hold research Nae is designing herself. They sit alongside articles rather than under a question, and link to questions many-to-many — same relation to the question, opposite authorship.

A study parents **hypotheses**, **decisions** and **design items**.

**The design is one item per piece**, grouped by `kind` into sections: `framework`, `participants`, `material` (stimuli such as the cue list), `measure` (one instrument), `step` (one procedure step with `minutes`), `variable` (with a `role`), `cleaning` and `analysis`. Framework, participants, cleaning and analysis hold one item each; the rest are ordered lists. Each kind carries its own fields (the tool descriptions list them), stored as JSON in `design_items.fields`, migration `0015_add_design_items.sql`.

- **Links are connections** from the item (`connects_to`, empty `because`): framework/material/measure → articles, variable → a measure and the hypotheses it tests, cleaning → measures, analysis → hypotheses. Pass them as `links` on the add and update tools; each list replaces that kind of link.
- **Edit vs. revise** works as it does for hypotheses. `journal_revise_design_item` keeps the old version as history, moves its links to the new version, and records `rationale` as a settled decision whose `designItemId` is the new version.
- **Status** is `open` or `settled` (`superseded` marks history). Leave items `open` unless Nae has decided them.
- **Decisions attach to the item they decide** via `designItemId` on `journal_add_decision` / `journal_update_decision` (a current item on the same study). While an attached decision is open, the item and its section show as open, and `journal_update_design_item` refuses `status: 'settled'`. Settling the decision settles the item once nothing else is open on it; `fillItemField` also writes the decision text into one of the item's fields. Revising an item moves its open decisions to the new version; reversing a decision keeps its item.
- **`targetSessionMinutes`** on the study is what the procedure total is held against; `journal_get_study` returns both in `designDetail.procedure`.
- **`gaps`** on `journal_get_study` is the app's Gaps panel: hypotheses with no outcome variable (or, when the wording reads like an interaction, no moderator), variables with no measure, measures with no Library source, a procedure over the target, a settled item with an open decision, and hypotheses sharing a broad question while the study links unused ones. Advice only; each carries the `target` to fix.
- The study's old `design` text is the **archived snapshot** from before sections. The app shows it read-only; don't write new design content there.

**Superseding is one call, always.** `journal_supersede_hypothesis` creates the revised hypothesis, marks the old one superseded, and points it at the replacement in a single write; passing `rationale` also records why, as a settled decision on the same study. Doing this as add-then-update is the failure mode the single call exists to prevent — a conversation that moves on midway leaves two active claims and no history. `journal_supersede_decision` works the same way.

Pointers run forward (v1 → v2 → v3), so `journal_get_hypothesis_chain` accepts any link and walks to both ends.

`journal_get_open_decisions` answers "what have I not settled yet", which is the question the `status` field exists to serve.

## Thoughts — the harvest

ThreadNotes is where research chats land. The loop: Nae reads and highlights in Marginalia, talks it through with Coru, and at the end **Coru offers the harvest**. Coru lists the thoughts with who each came from, Nae keeps or tosses each one, and `journal_harvest_thoughts` saves only what she kept, in one call.

- **`provenance` is required on a harvest.** It records who the thought came from (`nae`, `coru` for a Coru idea she kept, `convergent`, `external`), not who typed it. It is what keeps her thesis thinking hers.
- Links are optional and many-to-many: `articleIds`, `questionIds` (Threads in the app) and one `studyId`. A harvest is all-or-nothing; an unknown id saves nothing and names the id.
- `journal_get_article` includes the thoughts about that article. Deleting an article, question or study strips it from thoughts; the thoughts stay.

Stored in `thoughts`, `thought_articles` and `thought_questions` (migration `0016_add_thoughts.sql`) and in the blob as `Project.thoughts`, omitted when empty.

## Connections

A **connection** is a typed edge between two things the project already holds — articles, excerpts, questions, hypotheses, themes, studies, design items — with a `because`: "this excerpt is evidence for H1, because…". Nae adds only the edges; there are no free-standing nodes (that is why Vertex, the standalone version, didn't stick).

- **Only when Nae asks, in her words.** `journal_add_connection` records her reasoning, so it is never called because two items look related.
- **Relations:** `connects_to`, `tension_with` and `contradicts` read the same both ways; `instance_of` and `evidenced_by` are directional (`from` is an instance of / is evidenced by `to`).
- Connecting an excerpt to a question moves a Not-started question to Exploring, like linking an article.
- Endpoints are client ids, not foreign keys, so every delete tool removes the connections touching what it deleted (an article takes its excerpts' connections too).

Stored in the `connections` table (migration `0014_add_connections.sql`) and in the blob as `Project.connections`, omitted when empty.

## Example prompts

- "What articles do I have about error-driven learning?"
- "Show me all my key-source articles"
- "What research questions am I exploring right now?"
- "Log this as an excerpt on [article title]: ..."
- "What have I not decided yet on the ADHD x SLA study?"
- "Revise H1 to say ... — because the instrument measures a product, not a behaviour"

## Verifying a change

`scripts/smoke-mcp.mts` mounts the real Vercel handler on a local HTTP server and drives it with the MCP SDK client against the real database. It mints its own throwaway API key and deletes it when the run ends.

```bash
# read-only
npx tsx --env-file=.env scripts/smoke-mcp.mts --user=<clerkUserId>

# also exercise the write tools (creates a temp article, then deletes it)
npx tsx --env-file=.env scripts/smoke-mcp.mts --user=<clerkUserId> --write
```

`scripts/smoke-cas.mts` covers the concurrency guard on the `app_data` blob — including the regression it was written for: an MCP write must not silently erase a write the app made while the tool was running. It works entirely under a synthetic `user_id`, so it needs no `--user` and never touches a real account.

```bash
npx tsx --env-file=.env scripts/smoke-cas.mts
```

`scripts/smoke-decompose.mts` covers the differential decomposer: that it writes only what changed, keeps row identity stable across writes, and still reproduces the blob exactly. It copies the largest real blob to a synthetic `user_id` so it exercises production data shapes, and deletes those rows on the way out.

```bash
npx tsx --env-file=.env scripts/smoke-decompose.mts
```

`scripts/smoke-excerpts.mts` covers `/api/excerpts` — the endpoint the Chrome extension and ThreadBrain both write through. Same synthetic-user approach.

```bash
npx tsx --env-file=.env scripts/smoke-excerpts.mts
```

`scripts/smoke-ops.mts` is the differential test for the delta write path: the same mutation sequence is applied to two synthetic users, one through entity-level ops and one through whole documents, and their relational state must match exactly after every step. It also reports the payload size of each delta.

```bash
npx tsx --env-file=.env scripts/smoke-ops.mts
```

Type-check the serverless code (the app's `tsconfig.app.json` does not cover `api/`):

```bash
npx tsc -p tsconfig.api.json
```
