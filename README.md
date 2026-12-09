# ThreadNotes

A personal academic research command center. Built by Nae Drew for ChaosLimbă research — designed to be reusable for any project.

**Stack:** React + TypeScript + Vite · email + password auth (sessions in Upstash Redis) · Neon Postgres + localStorage · OpenAlex · Anthropic

---

## What It Does

- **Dashboard** — Research activity overview with stats and recent activity
- **Questions** — Organize research questions by theme, track status, add notes, link to articles
- **Journal** — Free-form entries, linkable to specific questions, with tags
- **Search** — Local search across your data + OpenAlex paper search ("Find Papers")
- **Library** — Save peer-reviewed articles, annotate them, link them to questions, generate AI summaries
- **Projects** — Top-level project switcher for multiple research contexts
- **Export** — Markdown export including library articles, excerpts, AI summaries, and journal entries
- **Chrome extension** — "Research Journal Clipper" captures excerpts from any webpage
- **MCP server** — expose your library and questions to Claude via MCP (HTTP connector, works on mobile)

---

## Getting Started

```bash
npm install
npm run dev
```

Runs at `http://localhost:5173`.

### Dev server

`npm run dev` runs the whole app: the Cloudflare Vite plugin serves `/api/*` and
`/mcp/*` through `worker/index.ts` in workerd, the same runtime as production.
It reads `DATABASE_URL` and the Upstash keys from `.env`.

If the API isn't answering, the app shows a "Not connected to the server"
banner instead of an empty account. That banner exists because the silent
version of this was genuinely alarming: with no backend and no local cache, you
sign in and get the seeded default project, which looks exactly like your
research has been deleted. If you see it, nothing is wrong with your data — the
API just isn't running.

### Type Checking

`npm run build` runs `npm run typecheck` first, so a type error fails the build instead of reaching production. This covers two separate projects:

| Config | Covers |
|---|---|
| `tsconfig.app.json` | `src/` — the React app |
| `tsconfig.api.json` | `api/` — the API handlers, including the MCP server |

Run it on its own with `npm run typecheck`. It adds roughly 5 seconds to a build that Vite alone finishes in about 1 — worth it, since `api/` is otherwise only compiled by the Workers bundler, which strips types without checking them.

### Environment Variables

Production (Cloudflare Worker secrets):

| Variable | Description |
|---|---|
| `UPSTASH_REDIS_REST_URL` | ThreadNotes' own Upstash Redis (sessions and sign-in rate limits) |
| `UPSTASH_REDIS_REST_TOKEN` | Token for that database |
| `DATABASE_URL` | Neon Postgres connection string |
| `ANTHROPIC_API_KEY` | The server's Anthropic API key, used for every AI feature |

See `.env.example` for the full list.

---

## Project Docs

- [`docs/vision-and-development-guide.md`](docs/vision-and-development-guide.md) — Full vision, roadmap, and data model
- [`.claude/CLAUDE.md`](.claude/CLAUDE.md) — For Claude Code: architecture, patterns, and decision rules
- [`docs/mcp-server.md`](docs/mcp-server.md) — MCP server setup and tool reference
