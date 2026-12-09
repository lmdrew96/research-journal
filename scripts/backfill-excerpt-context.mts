// One-shot: give existing excerpts the text around their quote, read from the
// article's uploaded PDF.
//
// New highlights arrive with context from Marginalia. Older ones only have the
// quote, so this finds each quote in its article's stored PDF and keeps the
// sentence or so on either side. Only articles with an uploaded PDF (pdfKey)
// can be backfilled; a quote that can't be found is left alone and shows by
// itself, as before. Excerpts that already carry context are skipped, which
// makes re-running a no-op.
//
// Writes go through the app's own path (readBlob, then writeBlob with the
// decomposer's queries in one transaction), so a concurrent write is refused,
// never overwritten. Requires migration 0022.
//
//     npx tsx --env-file=.env scripts/backfill-excerpt-context.mts           # dry run
//     npx tsx --env-file=.env scripts/backfill-excerpt-context.mts --apply   # write
//     add --user=<userId> to limit either to one account

import { neon } from '@neondatabase/serverless';
import { extractText, getDocumentProxy } from 'unpdf';
import { readBlob, writeBlob } from '../api/_blob-store.ts';
import { buildRecomposeQueries, assembleAppUserData } from '../api/_recomposer.ts';
import { buildDecomposeQueries } from '../api/_decomposer.ts';
import { getPdfBytes } from '../api/_r2.ts';
import type { AppUserData } from '../src/types/index.ts';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL not set');
  process.exit(1);
}

const sql: any = neon(process.env.DATABASE_URL);
const apply = process.argv.includes('--apply');
const onlyUser = process.argv.find((a) => a.startsWith('--user='))?.slice('--user='.length);

/** How far either side of the quote to look for a sentence boundary. */
const WINDOW = 320;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * PDF text and pasted quotes differ in the small things: line breaks, soft
 * hyphens, ligatures, curly quotes. Both sides go through this before matching.
 */
const normalize = (s: string): string =>
  s
    .replace(/­/g, '')
    .replace(/-\s*\n\s*/g, '')
    .replace(/ﬁ/g, 'fi')
    .replace(/ﬂ/g, 'fl')
    .replace(/ﬀ/g, 'ff')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

/** The sentence or so before and after `quote` in `text`, or null when it isn't there. */
function contextAround(text: string, quote: string): { before?: string; after?: string } | null {
  const q = normalize(quote);
  if (q.length < 8) return null;
  let at = text.indexOf(q);
  if (at < 0) at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return null;

  // Before: start at the first sentence start inside the window, else the first word.
  const beforeWindow = text.slice(Math.max(0, at - WINDOW), at);
  const boundary = beforeWindow.search(/[.!?]["')\]]?\s+(?=[A-Z0-9"'(])/);
  let before =
    boundary >= 0
      ? beforeWindow.slice(boundary).replace(/^[.!?]["')\]]?\s+/, '')
      : at - WINDOW > 0
        ? beforeWindow.replace(/^\S*\s/, '')
        : beforeWindow;
  before = before.trim();

  // After: end at the last sentence end inside the window, else the last whole word.
  const afterWindow = text.slice(at + q.length, at + q.length + WINDOW);
  const ends = [...afterWindow.matchAll(/[.!?]["')\]]?(?=\s|$)/g)];
  const lastEnd = ends.length ? ends[ends.length - 1] : null;
  let after = lastEnd
    ? afterWindow.slice(0, lastEnd.index! + lastEnd[0].length)
    : at + q.length + WINDOW < text.length
      ? afterWindow.replace(/\s\S*$/, '')
      : afterWindow;
  after = after.trim();

  return { ...(before ? { before } : {}), ...(after ? { after } : {}) };
}

async function pdfText(key: string): Promise<string | null> {
  const bytes = await getPdfBytes(key);
  if (!bytes) return null;
  const { text } = await extractText(await getDocumentProxy(bytes), { mergePages: true });
  const raw = Array.isArray(text) ? text.join(' ') : text;
  // Publisher stamps and links run through the page text; they aren't the author's words.
  return normalize(
    raw
      .replace(/Downloaded from[\s\S]{0,240}?terms of use, available at/g, ' ')
      .replace(/https?:\/\/\S+/g, ' '),
  );
}

async function main(): Promise<void> {
  const users: Array<{ user_id: string }> = onlyUser
    ? [{ user_id: onlyUser }]
    : await sql`SELECT user_id FROM app_data ORDER BY user_id`;

  console.log(`${apply ? 'APPLY' : 'DRY RUN'} — ${users.length} account(s)\n`);
  let total = 0;
  let notFound = 0;
  let failed = 0;

  for (const { user_id: userId } of users) {
    // Revision first, state second: if anything lands in between, writeBlob refuses.
    const snapshot = await readBlob(sql, userId);
    if (!snapshot) {
      console.log(`${userId}: no data, skipped`);
      continue;
    }
    const data: AppUserData | null = assembleAppUserData(
      await sql.transaction(buildRecomposeQueries(sql, userId)),
    );
    if (!data) {
      console.log(`${userId}: relational copy not representable (pre-v4 data), skipped`);
      continue;
    }

    const changes: string[] = [];
    for (const project of data.projects) {
      for (const article of project.library) {
        const waiting = article.excerpts.filter((e) => !e.contextBefore && !e.contextAfter);
        if (!article.pdfKey || waiting.length === 0) continue;

        let text: string | null;
        try {
          text = await pdfText(article.pdfKey);
        } catch (err) {
          console.log(`  could not read the PDF for "${clip(article.title, 60)}": ${String(err)}`);
          continue;
        }
        if (!text) {
          console.log(`  PDF missing from storage for "${clip(article.title, 60)}"`);
          continue;
        }

        for (const ex of waiting) {
          const found = contextAround(text, ex.quote);
          if (!found || (!found.before && !found.after)) {
            notFound++;
            changes.push(`  not found  “${clip(ex.quote, 60)}”  [${clip(article.title, 40)}]`);
            continue;
          }
          if (found.before) ex.contextBefore = found.before;
          if (found.after) ex.contextAfter = found.after;
          total++;
          changes.push(
            `  context    …${clip(found.before ?? '', 50)} [“${clip(ex.quote, 40)}”] ${clip(found.after ?? '', 50)}…`,
          );
        }
      }
    }

    console.log(`${userId}: ${changes.length} excerpt(s) checked`);
    for (const line of changes) console.log(line);

    const stamped = changes.filter((l) => l.startsWith('  context')).length;
    if (!apply || stamped === 0) continue;

    data.lastModified = new Date().toISOString();
    const decompose = await buildDecomposeQueries(sql, userId, data);
    const result = await writeBlob(sql, userId, data, snapshot.rev, decompose);
    if (result.ok) {
      console.log(`  written — revision ${snapshot.rev} → ${result.rev}`);
    } else {
      console.log(`  REFUSED — account changed during the run (now revision ${result.current.rev}). Re-run.`);
      failed++;
    }
  }

  console.log(
    `\n${total} excerpt(s) ${apply ? 'given context' : 'would get context'}; ${notFound} quote(s) not found in their PDF` +
      (failed ? `; ${failed} account(s) refused, re-run to finish` : '') +
      (apply ? '' : '. Re-run with --apply to write.'),
  );
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
