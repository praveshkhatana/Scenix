#!/usr/bin/env node
/*
 * scripts/check-js-syntax.mjs — every tracked JavaScript file in this repo must at least parse.
 *
 * There is no build step for the hub or the web shell, so a stray bracket in one of 150 files is only
 * discovered by whoever happens to load it. This pays that cost up front: `node --check` over everything
 * git tracks, with an extension swap for the browser files that use `import`, because `--check` reads a
 * `.js` as CommonJS on older Node and would otherwise report a perfectly good ES module as broken.
 *
 *   node scripts/check-js-syntax.mjs
 *
 * Exit 0 = everything parses. Exit 1 = each unreadable file is printed with its real error.
 */

'use strict';

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function trackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
    return out.split('\n').filter((line) => /\.(js|mjs|cjs)$/.test(line));
  } catch (e) {
    // A checkout without git (an exported tarball) still deserves this gate.
    const found = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'build') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|mjs|cjs)$/.test(entry.name)) found.push(path.relative(ROOT, full));
      }
    };
    walk(ROOT);
    return found;
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-syntax-'));

function check(file) {
  const direct = spawnSync(process.execPath, ['--check', file], { cwd: ROOT, encoding: 'utf8' });
  if (direct.status === 0) return null;

  // ES-module syntax in a `.js` file is valid here (the browser loads it as a module). Retry as `.mjs`,
  // which every supported Node parses, and only call it a failure if that fails too.
  if (/\.js$/.test(file)) {
    const mirror = path.join(tmpDir, file.replace(/[\\/]/g, '__') + '.mjs');
    fs.copyFileSync(path.join(ROOT, file), mirror);
    const asModule = spawnSync(process.execPath, ['--check', mirror], { encoding: 'utf8' });
    if (asModule.status === 0) return null;
    return (asModule.stderr || '').trim() || `node --check ${mirror}`;
  }
  return (direct.stderr || '').trim() || `node --check ${file}`;
}

const files = trackedFiles();
const broken = [];
for (const file of files) {
  if (!fs.existsSync(path.join(ROOT, file))) continue; // tracked but deleted in this worktree
  const error = check(file);
  if (error) broken.push({ file, error });
}
fs.rmSync(tmpDir, { recursive: true, force: true });

if (broken.length) {
  for (const entry of broken) {
    console.error(`SYNTAX ${entry.file}`);
    console.error(entry.error.split('\n').slice(0, 6).map((line) => '    ' + line).join('\n'));
  }
  console.error(`\n${broken.length}/${files.length} tracked JavaScript file(s) do not parse.`);
  process.exit(1);
}
console.log(`SYNTAX OK — ${files.length} tracked .js/.mjs/.cjs parse`);
