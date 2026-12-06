-- Meetings about a study (Thesis Workshop): date, agenda picked from "What's
-- soft", and optional notes. JSON on the study row, normalized by
-- api/_meetings.ts, because a meeting is owned by one study and nothing points
-- at it. Purely additive: NULL means no meetings, and code that predates this
-- reads none of it.
ALTER TABLE "studies" ADD COLUMN "meetings" jsonb;
