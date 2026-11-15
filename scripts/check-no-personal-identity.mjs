#!/usr/bin/env node
/*
 * A product must not carry its author's living room inside it.
 *
 * This repo is published to people who bought it, so two classes of leak matter more than a stray typo:
 *
 *   1. A personal identity compiled into runtime code — a handle in an outbound User-Agent, or a default
 *      add-on whose URL is somebody's GitHub Pages. The second one is worse than it looks: a factory-fresh
 *      TV phones home to the author's personal site on its very first browse, and the buyer's settings file
 *      inherits the URL, so removing it later is a support conversation.
 *   2. A hard-coded private network address or household name in shipped code, which tells a buyer which
 *      LAN this was built on and is wrong on theirs.
 *
 * Docs and CI may still name the author while the publishing account does not exist yet; that is recorded
 * below as an explicit allowlist with a reason, so the day someone adds a new personal reference to shipped
 * code it fails, instead of quietly joining the pile.
 *
 *   node scripts/check-no-personal-identity.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');

// Shipped surfaces: everything that reaches a customer's device or a customer's hub process.
const SHIPPED = ['hub/', 'app/src/'];
// Repo-visible-but-not-shipped surfaces that are allowed one named exception each, until the product has a
// publishing account of its own. Adding a file here without a reason is the wrong way to make this pass.
const ALLOW = new Map([
  ['.github/CODEOWNERS', 'review routing for the author until a publishing org exists; delete or retarget at publish'],
  ['README.md', 'the install URL a buyer clones from, which is still the author repository'],
]);

const HANDLE = /praveshkhatana|pravesh\.khatana|Pravesh Khatana/i;
const PERSONAL_PAGES = /https?:\/\/[a-z0-9-]+\.github\.io\//i;
const LAN = /\b(?:192\.168|10\.\d{1,3})\.\d{1,3}\.\d{1,3}(?::\d+)?\b/;

/** Tracked files under the shipped prefixes, plus new untracked ones, so half-finished work is judged too. */
function shippedFiles() {
  const tracked = execFileSync('git', ['ls-files', '--', ...SHIPPED], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter(Boolean);
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', ...SHIPPED],
    { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  return [...new Set(tracked.concat(untracked))];
}

const TEXT_EXT = /\.(js|mjs|cjs|json|kt|kts|gradle|md|html|css|py|sh|xml|txt)$/i;
// A test asserts on `192.168.0.24` because that is what a private address looks like: skipping the LAN rule
// for test sources keeps "reject a lab address" testable without letting a real default hide there. The
// identity and personal-pages rules still apply to tests.
const isTestSource = (file) => /(^|\/)(test|androidTest|__tests__)\//.test(file) || /Test\.(kt|java)$/.test(file);
const problems = [];
const checked = [];

for (const file of shippedFiles()) {
  if (!TEXT_EXT.test(file)) continue;                 // fonts and media carry their own licence questions
  let text;
  try { text = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch (e) { continue; }
  checked.push(file);
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const where = `${file}:${i + 1}`;
    // A comment that says "not praveshkhatana" is documentation about the rule, not a leak; only flag a
    // handle that is being *used* — quoted, assigned, or part of a URL.
    const used = HANDLE.test(line) && (
      /["'`][^"'`]*praveshkhatana/i.test(line) || /https?:\/\/[^\s'"`]*praveshkhatana/i.test(line));
    if (used && !ALLOW.has(file)) problems.push(`${where}: personal identity in shipped code`);
    if (PERSONAL_PAGES.test(line) && /("url"|url\s*[:=]|manifest\.json)/i.test(line)) {
      problems.push(`${where}: a default add-on points at a personal GitHub Pages site`);
    }
    if (LAN.test(line) && !/^\s*(\/\/|\*|#|<!--)/.test(line) && !isTestSource(file)) {
      problems.push(`${where}: private network address in shipped code`);
    }
  });
}

if (problems.length) {
  console.log('personal-identity check FAILED:');
  for (const p of problems) console.log('  ' + p);
  process.exit(1);
}
console.log(`personal-identity check OK — ${checked.length} shipped files carry no personal handle in use, ` +
  'no personal-pages add-on default and no private LAN address in code');
