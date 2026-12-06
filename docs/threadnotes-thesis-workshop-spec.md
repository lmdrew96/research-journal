# ThreadNotes — Thesis Workshop (spec, Dec 5, 2026)

Status: **agreed with Nae Dec 5.** Replaces the Nov 1 Reframe direction (`claude/threadnotes-reframe-spec.md`) as the app's center. Mockup: https://claude.ai/artifact/GLdodcFiJtdFtMWdwJ6o6Y (two screens: My study, Meetings).

## Why
After the Reframe shipped (Nov 1), Nae still didn't reach for ThreadNotes. Dec 5 walkthrough found:
- Home ("What I think so far") has nothing to type into. **0 thoughts kept** since Nov 1, so the harvest loop never ran. Her only writing there is 3 excerpt comments made in Marginalia.
- 21 threads, **16 empty**. Empty slots read as homework.
- Home repeats one excerpt comment 4× (once per linked thread).
- Source pages have ~10 verbs; "Add a thought" and "Add notes" overlap.
- The Study page is the most real part, but it reads as **Coru's ledger**: long "Why" paragraphs in Coru's voice, 25 decisions, 4 buttons per item, frozen at Nov 6 (open decisions still say "asks for Nov 17 meeting").

Nae's words: it's "more editable and structured for you than for me." What she wants: **a place to workshop her thesis study.** Workshop jobs (all four chosen): writing it out, poking at weak spots, prepping for Dr. Nelson, pulling in sources. Without Coru she wants to jot a thought, find a quote, and check thesis status in under a minute.

## Principle
**The study is the home. Nothing appears unless Nae put it there.** Coru's reasoning is available on request; Coru's ideas wait in a tray until she accepts them.

## Structure
- Nav: **My study · Meetings · Sources · Search.**
- Opens straight to the active study (ADHD Traits and L2 Lexical Inference).
- Threads become optional labels on items; a thread only shows once something is in it.
- The abandoned study (ADHD and L2 Semantic Activation Spread) moves to an Archive.

## Pieces (one patch each)
1. **Study as home + new nav** (above).
2. **"What's soft" strip** at the top: unsettled decisions, open questions, the existing Gaps findings, and procedure overrun (e.g. 45 min vs. 30 target). Each row: text, which section it's in, and a **Bring it** toggle that adds it to the next meeting's agenda. Items not touched since the last meeting show "status unknown since <date>".
3. **Section rewrite**: each design section shows its current answer in a few sentences, edited in place (autosaved, history kept). Coru's reasoning collapses behind a "Why?" toggle. Replaces the per-item Edit / Revise / Add open question / Delete buttons (Delete moves to an overflow menu). Origin shows as a small badge; Coru-origin items read "Coru drafted · make it yours?".
4. **Scratch margin** under every section: a one-line input + Jot. Scratch entries are Origin: Nae, timestamped, and can later be promoted into the section text or an open question.
5. **Sources drawer per section**: the section's key sources with Nae's Marginalia highlights and comments (quote, page, comment). Plus search limited to the study's sources ("find a quote").
6. **Meetings**: list of meetings with Dr. Nelson. *Before:* agenda built from "Bring it" items. *After:* three optional prompts (what he liked/agreed to, what he pushed on, what I'm doing next) or **Revisit later** (parks it quietly, no reminders). Saving marks touched sections "changed after <date>". A meeting with no notes is fine and is shown gently, never as overdue.
7. **"From Coru" tray**: harvested thoughts land here, not in the study. Keep → attached to a section (Origin: Nae ← Coru); Toss → gone. Count shown in the right rail.

## Design notes
- Keep ThreadNotes' current dark/lavender look (its own theme, not the ADHDesigns brand). Amber = soft/open, lavender = accents.
- Tone for meetings is low-pressure on purpose; no streaks, no "overdue."
- MCP: existing tools keep working; harvest writes go to the tray.

## Superseded
- Patch ad74e716 (Reframe: where research chats land) and 43d887a3 (Dashboard shows what Nae uses) — replaced by this spec.

## Open
- Does Search stay global, or is study-scoped search enough?
- Scratch → promote flow: a button, or just copy/paste for v1?
- Meetings: date-only, or link to a calendar event?
