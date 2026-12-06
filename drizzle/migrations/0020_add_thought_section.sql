-- Scratch margin (Thesis Workshop): a thought jotted under one part of a
-- study. NULL = not tied to a section. Meaningful only with study_id; the
-- sync layer drops it when the study link is gone. Purely additive.
ALTER TABLE "thoughts" ADD COLUMN "section" text;--> statement-breakpoint
ALTER TABLE "thoughts" ADD CONSTRAINT "thought_section_values" CHECK ("thoughts"."section" IN ('hypothesis','framework','participants','material','measure','step','variable','cleaning','analysis'));
