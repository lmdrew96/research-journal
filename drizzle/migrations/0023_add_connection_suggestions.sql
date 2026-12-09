-- Connection suggestions on the Workbench (api/suggestions.ts). Kept out of the
-- Drizzle schema and the blob, like api_keys: it is a server-side cache of what
-- Claude checked, not Nae's research data. Losing it costs only a re-check,
-- except for dismissals, which is why it lives in Postgres and not Redis.
--
-- One row per (thread, candidate item) that has been checked:
--   suggested  Claude thinks it fits; `choice` is the relation, read from the item's side
--   none       checked, no fit
--   dismissed  Nae said "not this": never suggested again for this thread
--   accepted   Nae drew the line
-- `item_hash` covers the thread's question and the item's text, so editing
-- either sends the pair back to be checked. Ids are client ids (no FKs), so a
-- deleted thread or item leaves rows the app simply never asks about.
CREATE TABLE "connection_suggestions" (
  "user_id" text NOT NULL,
  "project_id" text NOT NULL,
  "thread_id" text NOT NULL,
  "item_type" text NOT NULL CHECK ("item_type" IN ('excerpt', 'experience')),
  "item_id" text NOT NULL,
  "status" text NOT NULL CHECK ("status" IN ('suggested', 'none', 'dismissed', 'accepted')),
  "choice" text,
  "item_hash" text NOT NULL,
  "checked_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id", "project_id", "thread_id", "item_type", "item_id")
);
