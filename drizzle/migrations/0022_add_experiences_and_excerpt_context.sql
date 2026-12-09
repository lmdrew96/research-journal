-- Workbench data. Purely additive.
--
-- 1. Experiences: a thought with kind 'experience' is one of Nae's own
--    observations. NULL kind = an ordinary thought (every existing row).
--    from_excerpt_id records the excerpt whose comment it was promoted from
--    (a client id, not an FK, like connection endpoints).
-- 2. Connections may now point at an experience.
-- 3. Excerpts can carry the text just before and after the quote.
ALTER TABLE "thoughts" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "thoughts" ADD CONSTRAINT "thought_kind_values" CHECK ("thoughts"."kind" IN ('experience'));--> statement-breakpoint
ALTER TABLE "thoughts" ADD COLUMN "from_excerpt_id" text;--> statement-breakpoint
ALTER TABLE "connections" DROP CONSTRAINT "connection_from_type_values";--> statement-breakpoint
ALTER TABLE "connections" DROP CONSTRAINT "connection_to_type_values";--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connection_from_type_values" CHECK ("connections"."from_type" IN ('article','excerpt','question','hypothesis','theme','study','design_item','experience'));--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connection_to_type_values" CHECK ("connections"."to_type" IN ('article','excerpt','question','hypothesis','theme','study','design_item','experience'));--> statement-breakpoint
ALTER TABLE "excerpts" ADD COLUMN "context_before" text;--> statement-breakpoint
ALTER TABLE "excerpts" ADD COLUMN "context_after" text;
