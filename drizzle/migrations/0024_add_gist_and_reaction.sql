-- Reading Memory (docs/reading-memory-spec.md, piece 2). Purely additive.
--
-- 1. An article's gist: what it argued, in a sentence or two, and who it came
--    from. NULL = not written yet; gist_provenance is NULL whenever gist is.
-- 2. An excerpt's reaction: a one-tap stamp from Marginalia, separate from the
--    highlight color. NULL = a plain mark.
ALTER TABLE "library_articles" ADD COLUMN "gist" text;--> statement-breakpoint
ALTER TABLE "library_articles" ADD COLUMN "gist_provenance" text;--> statement-breakpoint
ALTER TABLE "library_articles" ADD CONSTRAINT "article_gist_provenance_values" CHECK ("library_articles"."gist_provenance" IN ('nae','coru','convergent','external'));--> statement-breakpoint
ALTER TABLE "excerpts" ADD COLUMN "reaction" text;--> statement-breakpoint
ALTER TABLE "excerpts" ADD CONSTRAINT "excerpt_reaction_values" CHECK ("excerpts"."reaction" IN ('surprised','doubt','connects','me','thesis','yes'));
