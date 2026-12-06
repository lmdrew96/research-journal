// Create a ThreadNotes sign-in, or reset its password. There is no sign-up in
// the app on purpose, so this is the only way an account comes to exist.
//
//     npx tsx --env-file=.env scripts/create-account.mts --email=you@example.com --id=user_...
//
// --id is the account's user id. For an account that used to sign in through
// Clerk it MUST be that old Clerk user id: every table (and every API key)
// keys data on it, so a different id would sign in to an empty account.
//
// The password is asked for at a hidden prompt, never taken as an argument,
// so it stays out of shell history and the process list. Run again with the
// same --id to change the password.

import { neon } from '@neondatabase/serverless';
import { hashPassword, isValidEmail, MIN_PASSWORD_LENGTH, normalizeEmail } from '../api/_auth.ts';

const arg = (name: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const email = normalizeEmail(arg('email') ?? '');
const id = arg('id') ?? '';
if (!isValidEmail(email) || !id) {
  console.error('Usage: scripts/create-account.mts --email=<email> --id=<user id>');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL not set (pass --env-file=.env)');
  process.exit(1);
}

/** Read one line from the terminal without echoing it. */
const askHidden = (prompt: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) {
      reject(new Error('Run this in an interactive terminal so the password can be typed hidden.'));
      return;
    }
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch: string) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        stdout.write('\n');
        resolve(value);
      } else if (ch === '\u0003') {
        stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });

const sql = neon(process.env.DATABASE_URL);

const [owner] = await sql`SELECT
  (SELECT count(*)::int FROM projects WHERE user_id = ${id}) AS projects,
  (SELECT email FROM users WHERE id = ${id}) AS existing_email`;
console.log(`Account ${id}: ${owner.projects} project(s) of research.`);
if (owner.projects === 0) {
  console.log('  Warning: no research is stored under this id. Check it is the right one.');
}
if (owner.existing_email) {
  console.log(`  Already has a sign-in (${owner.existing_email}); this sets a new password.`);
}

const password = await askHidden('Password: ');
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters. Nothing was saved.`);
  process.exit(1);
}
if ((await askHidden('Again: ')) !== password) {
  console.error("The two passwords don't match. Nothing was saved.");
  process.exit(1);
}

const f = await hashPassword(password);
await sql`
  INSERT INTO users (id, email, password_hash, password_salt, password_iterations, password_hash_algo)
  VALUES (${id}, ${email}, ${f.passwordHash}, ${f.passwordSalt}, ${f.passwordIterations}, ${f.passwordHashAlgo})
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    password_hash = EXCLUDED.password_hash,
    password_salt = EXCLUDED.password_salt,
    password_iterations = EXCLUDED.password_iterations,
    password_hash_algo = EXCLUDED.password_hash_algo
`;
console.log(`Saved. ${email} can sign in to ThreadNotes.`);
