// Generates golden.json: runs the REAL p81 hub/core/store.js (CommonJS) over every case in
// fixtures.mjs, with a steppable frozen clock, and records the projected output per session:
// method results, log channel lines, error-channel count, live progress state, the persisted
// progress.json snapshot after the explicit settle flush, and the store's writes counter.
//
// D:\projects\Scenix-p81 is read-only here: the store is required, never modified.
//
// Unlike ranking-golden, there is nothing to stub: store.js requires only fs and path (Node
// builtins, its lines 18-19), so no require.cache prepopulation exists. Isolation comes from two
// things instead:
//   1. deleting the store module's own require.cache entry per case, so the module-scope progSeen
//      breadcrumb Map starts empty exactly like a fresh hub process;
//   2. a fresh mkdtemp data dir per case, so no progress.json leaks between cases.
//
// Usage: node gen-golden.mjs
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CASES, FIXED_NOW, applyOps, initialText } from './fixtures.mjs';

const require = createRequire(import.meta.url);
const P81_STORE = 'D:/projects/Scenix-p81/hub/core/store.js';

/** Load the real store with its own cache entry dropped, so progSeen starts empty per case. */
function loadP81Store() {
  delete require.cache[require.resolve(P81_STORE)];
  return require(P81_STORE).Store;
}

const realDateNow = Date.now;
const realLog = console.log;
const realError = console.error;

const golden = {
  generator: 'gen-golden.mjs: real p81 hub/core/store.js via createRequire (progress section; store.js requires only fs/path, no stubs needed)',
  p81Module: P81_STORE,
  frozenNow: FIXED_NOW,
  generatedAt: new Date(realDateNow()).toISOString(),
  cases: [],
};

let failures = 0;
for (const c of CASES) {
  const root = mkdtempSync(join(tmpdir(), 'scenix-progress-golden-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const progressFile = join(dataDir, 'progress.json');

  let NOW = FIXED_NOW;
  const clock = { advance: (ms) => { NOW += ms; } };
  Date.now = () => NOW;
  const captured = [];
  let errorCount = 0;
  console.log = (...a) => captured.push(a);
  console.error = () => { errorCount++; };

  try {
    const Store = loadP81Store();
    const sessions = [];
    for (const session of c.world.sessions) {
      const text = initialText(session);
      if (text != null && text !== '$prev') writeFileSync(progressFile, text, 'utf8');
      const logStart = captured.length;
      const errStart = errorCount;
      const store = new Store(root);
      const results = applyOps(store, session.ops, clock);
      store.flush(); // settle the 400ms debounce the harness must not race
      const logs = captured.slice(logStart).map((args) => args.slice(1)); // strip p81 log()'s ISO timestamp
      let persisted = null;
      if (existsSync(progressFile)) {
        const raw = readFileSync(progressFile, 'utf8');
        try { persisted = JSON.parse(raw); } catch { persisted = '__unparseable__'; }
      }
      sessions.push({
        results,
        logs,
        errorCount: errorCount - errStart,
        state: JSON.parse(JSON.stringify(store.progress)),
        persisted,
        writes: store.writes,
      });
    }
    golden.cases.push({ name: c.name, sessions });
    realLog('ok   ' + c.name + '  (' + sessions.length + ' session' + (sessions.length > 1 ? 's' : '') + ')');
  } catch (e) {
    failures++;
    realLog('FAIL ' + c.name + ': ' + (e && e.stack ? e.stack : e));
  } finally {
    Date.now = realDateNow;
    console.log = realLog;
    console.error = realError;
    rmSync(root, { recursive: true, force: true });
  }
}

if (failures) {
  realLog('\n' + failures + ' case(s) failed - golden.json NOT written');
  process.exit(1);
}

const outPath = new URL('./golden.json', import.meta.url);
writeFileSync(outPath, JSON.stringify(golden, null, 2) + '\n');
realLog('\nwrote golden.json (' + CASES.length + ' cases) at ' + outPath.pathname);
