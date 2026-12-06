-- Accounts for the hand-rolled auth that replaces Clerk (api/_auth.ts). Kept
-- out of the Drizzle schema, like api_keys: it is auth infrastructure, written
-- with raw SQL.
--
-- id is the user's former Clerk user id. Every data table and api_keys key on
-- that id, so keeping it means no data moves. Rows are created with
-- scripts/create-account.mts; there is no sign-up.
CREATE TABLE "users" (
  "id" text PRIMARY KEY,
  "email" text NOT NULL UNIQUE CHECK ("email" = lower("email")),
  "password_hash" text NOT NULL,
  "password_salt" text NOT NULL,
  "password_iterations" integer NOT NULL,
  "password_hash_algo" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
