// Release ritual for codex/release-p81: turn the commit drift since the last tag into grouped markdown
// notes, and optionally stamp them as an annotated tag. One command replaces reading thirty subjects and
// hoping nothing important gets forgotten. Deliberately dependency-free: it shells out to git and nothing else.
//
//   node scripts/release-notes.mjs                     print notes since the newest tag
//   node scripts/release-notes.mjs --write-tag         also create the annotated tag (auto-numbered)
//   node scripts/release-notes.mjs --since v0.2-p81-100 --out notes.md --tag v0.2-p81-999
//
// The tag number follows the house pattern v<major>.<minor>-<stream>-<sequence>; the sequence increments
// from the newest tag found. Nothing is pushed: the script prints the push line so the human decides when
// a tag becomes public.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : null;
};
const has = (name) => argv.includes('--' + name);

let since = opt('since');
if (!since) {
  try { since = git('describe', '--tags', '--abbrev=0', 'HEAD'); } catch { since = null; }
}
if (!since) { console.error('no baseline ref: pass --since <ref>'); process.exit(2); }

let tag = opt('tag');
if (!tag && has('write-tag')) {
  let newest = null;
  try { newest = git('describe', '--tags', '--abbrev=0', 'HEAD'); } catch { newest = null; }
  const m = newest && newest.match(/^v(\d+\.\d+-[a-z0-9]+)-(\d+)$/i);
  if (!m) { console.error('cannot guess next tag name from ' + newest + '; pass --tag'); process.exit(2); }
  tag = 'v' + m[1] + '-' + (Number(m[2]) + 1);
}

const log = git('log', since + '..HEAD', '--no-merges', '--pretty=format:%h %s');
const rows = log ? log.split('\n').filter(Boolean).map((l) => ({ hash: l.slice(0, 7), subject: l.slice(8) })) : [];
if (!rows.length) { console.error('nothing committed since ' + since); process.exit(2); }

// Sections come from the subject prefix, which the repo has kept consistent for rounds: the label map is
// presentation only, so an unmapped prefix still lands under Other instead of disappearing.
const LABELS = {
  api: 'Hub API', hub: 'Hub core', trailers: 'Trailers', player: 'Player', ui: 'Web UI', web: 'Web UI',
  detail: 'Web UI', home: 'Web UI', phone: 'Web UI', docs: 'Docs', scripts: 'Tooling', chore: 'Tooling',
};
const ORDER = ['Hub API', 'Hub core', 'Trailers', 'Player', 'Web UI', 'Tooling', 'Docs', 'Other'];
const groups = new Map();
for (const r of rows) {
  const cut = r.subject.indexOf(':');
  const key = cut > 0 && cut <= 14 ? r.subject.slice(0, cut).toLowerCase() : '';
  const label = LABELS[key] || (cut > 0 ? 'Other' : 'Other');
  if (!groups.has(label)) groups.set(label, []);
  groups.get(label).push(r);
}

const date = new Date().toISOString().slice(0, 10);
const lines = [];
lines.push('# Scenix p81 release ' + (tag || '(unnumbered draft)'));
lines.push('');
lines.push(rows.length + ' changes since ' + since + ', captured ' + date + '.');
for (const label of ORDER) {
  const g = groups.get(label);
  if (!g || !g.length) continue;
  lines.push('');
  lines.push('## ' + label);
  for (const r of g) lines.push('- ' + r.subject + ' (' + r.hash + ')');
}
const text = lines.join('\n') + '\n';

const out = opt('out');
if (out) writeFileSync(out, text);
console.log(text);

if (has('write-tag')) {
  const tmp = out || (process.env.TEMP ? process.env.TEMP + '\\r-tag-msg.txt' : '/tmp/r-tag-msg.txt');
  writeFileSync(tmp, text);
  git('tag', '-a', tag, '-F', tmp);
  console.log('tag ' + tag + ' created locally; publish with: git push origin ' + tag);
}
