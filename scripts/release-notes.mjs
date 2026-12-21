/* Release notes writer for the Scenix release train.
 *
 * Usage:
 *   node scripts/release-notes.mjs [--from TAG] [--to REF] [--out FILE] [--tag NAME]
 *
 * --from  previous tag to summarize from (default: newest tag by creation date)
 * --to    ref the summary ends at (default: HEAD)
 * --out   where to write the markdown (default: stdout)
 * --tag   also cut an annotated git tag with these notes as its message
 *
 * The notes are one bullet per commit subject between the two refs, newest first, plus the span of
 * dates and the commit count. Nothing here talks to the network; it only reads this repository. */
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/* The notes summarize THIS repository, not whatever directory happens to invoke the script: two
 * checkouts of Scenix sit on one box and a run from the sibling tree once summarized its history
 * instead. Pin every git call to the root two levels above this file. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: REPO });
}

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

const to = arg('to', 'HEAD');
const out = arg('out', null);
const tag = arg('tag', null);

let from = arg('from', null);
if (!from) {
  const tags = git(['tag', '--sort=-creatordate']).split('\n').map((s) => s.trim()).filter(Boolean);
  if (!tags.length) {
    console.error('No tags in this repository; pass --from explicitly.');
    process.exit(2);
  }
  from = tags[0];
}

const rows = git(['log', '--no-merges', '--pretty=format:%h%x1f%s%x1f%ad', '--date=short', `${from}..${to}`])
  .split('\n')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((line) => {
    const [hash, subject, date] = line.split('\x1f');
    return { hash: hash.trim(), subject: subject.trim(), date: date.trim() };
  });

if (!rows.length) {
  console.error(`No commits between ${from} and ${to}.`);
  process.exit(2);
}

const dates = rows.map((r) => r.date).sort();
const lines = [];
lines.push(`# ${tag || from + '..' + to}`);
lines.push('');
lines.push(`${rows.length} commits between \`${from}\` and \`${to}\`, dated ${dates[0]} through ${dates[dates.length - 1]}.`);
lines.push('');
for (const r of rows) lines.push(`- ${r.subject} (${r.hash})`);
lines.push('');
const notes = lines.join('\n');

if (out) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(out, notes, 'utf8');
  console.log(`Wrote ${out} (${rows.length} commits).`);
} else {
  console.log(notes);
}

if (tag) {
  git(['tag', '-a', tag, '-m', notes.slice(0, 4000)]);
  console.log(`Tagged ${tag}.`);
}