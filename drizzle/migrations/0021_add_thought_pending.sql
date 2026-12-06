-- From Coru tray (Thesis Workshop): a harvested thought waits here until Nae
-- keeps or tosses it. Existing thoughts are not pending. Purely additive.
ALTER TABLE "thoughts" ADD COLUMN "pending" boolean DEFAULT false NOT NULL;
