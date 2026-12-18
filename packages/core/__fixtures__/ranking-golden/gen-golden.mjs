// Generates golden.json: runs the REAL p81 hub/rules/source_ranking.js (CommonJS) over every case
// in fixtures.mjs, with the seven core deps stubbed through require.cache, and records the
// projected output (order, ids, scores, status, checked, tagline, swarm flags, why-chains).
//
// D:\projects\Scenix-p81 is read-only here: the rule and its dep paths are required, never
// modified. The stubs replace what the rule requires, so no p81 core module is ever loaded.
//
// Usage: node gen-golden.mjs
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { CASES, FIXED_NOW, buildStubs, project } from './fixtures.mjs';

const require = createRequire(import.meta.url);
const Module = require('module');

const P81_ROOT = 'D:/projects/Scenix-p81/hub';
const P81_RULE = P81_ROOT + '/rules/source_ranking.js';
// The seven requires at the top of the p81 rule, in require order.
const P81_DEPS = [
  ['prefs', P81_ROOT + '/core/prefs.js'],
  ['liveHealth', P81_ROOT + '/core/live-health.js'],
  ['probe', P81_ROOT + '/core/probe.js'],
  ['readahead', P81_ROOT + '/core/readahead.js'],
  ['settings', P81_ROOT + '/core/settings.js'],
  ['quality', P81_ROOT + '/core/quality.js'],
  ['debridge', P81_ROOT + '/core/debridge.js'],
];

/** Put a stub into require.cache under the resolved path the rule's require() will compute. */
function seed(path, exportsValue) {
  const key = require.resolve(path);
  const m = new Module(key);
  m.filename = key;
  m.loaded = true;
  m.exports = exportsValue;
  require.cache[key] = m;
}

/** Load the real rule with this world's stubs pre-seeded. Re-seeds every time: each case gets
 *  a fresh module instance so ENABLED (computed at load from the stub) matches its world. */
function loadP81Rule(world) {
  const stubs = buildStubs(world);
  seed(P81_DEPS[0][1], { resolve: stubs.prefsResolve });
  seed(P81_DEPS[1][1], stubs.liveHealth);
  seed(P81_DEPS[2][1], stubs.probe);
  seed(P81_DEPS[3][1], stubs.readahead);
  seed(P81_DEPS[4][1], stubs.settings);
  seed(P81_DEPS[5][1], stubs.quality);
  seed(P81_DEPS[6][1], stubs.debridge);
  const ruleKey = require.resolve(P81_RULE);
  delete require.cache[ruleKey];
  return require(P81_RULE);
}

const realDateNow = Date.now;
Date.now = () => FIXED_NOW;
const results = [];
try {
  for (const c of CASES) {
    const rule = loadP81Rule(c.world);
    const item = structuredClone(c.item);
    const ctx = structuredClone(c.ctx);
    const result = await rule.apply(item, ctx);
    results.push(project(result));
    console.log('ok  ' + c.name + '  (' + result.sources.length + ' sources)');
  }
} finally {
  Date.now = realDateNow;
}

const golden = {
  generator: 'gen-golden.mjs: real p81 hub/rules/source_ranking.js via createRequire, seven core deps stubbed from fixtures.mjs',
  p81Rule: P81_RULE,
  frozenNow: FIXED_NOW,
  generatedAt: new Date(realDateNow()).toISOString(),
  cases: CASES.map((c, i) => ({ name: c.name, expected: results[i] })),
};
const outPath = new URL('./golden.json', import.meta.url);
writeFileSync(outPath, JSON.stringify(golden, null, 2) + '\n');
console.log('\nwrote golden.json (' + CASES.length + ' cases) at ' + outPath.pathname);