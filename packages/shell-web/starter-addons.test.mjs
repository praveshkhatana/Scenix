/* Behaviour suite for the r281 starter-door arrangement laws.
   Run: node packages/shell-web/starter-addons.test.mjs
   Plain node, zero deps: every environment fact is a stub. The laws under
   test are written down in starter-addons.js's header; each check below names
   the law it pins. */
import {
  STARTER_DOORS,
  HANDLED_KEY,
  SETUP_KEY,
  plan,
  arrange,
  createStarterArranger,
} from './starter-addons.js';
import { baseUrlOf } from './addon-direct.js';

let passed = 0;
let failed = 0;
function ok(name, cond) {
  if (cond) {
    passed += 1;
    console.log(`ok - ${name}`);
  } else {
    failed += 1;
    console.log(`NOT OK - ${name}`);
  }
}

const bases = STARTER_DOORS.map((d) => baseUrlOf(d.url));
const [B0, B1, B2] = bases;
const USER = { url: 'https://example.dev/manifest.json', addedAt: 111 };

/* ---- plan(): pure filter law (dx.bi L9960-9963) ---- */
{
  const all = plan(STARTER_DOORS.map((d) => d.url), [], []);
  ok('plan keeps every starter when device holds nothing', all.length === 3);
}
{
  const rest = plan(STARTER_DOORS.map((d) => d.url), [B1], []);
  ok('plan skips doors already on the device', rest.length === 2 && !rest.includes(STARTER_DOORS[1].url));
}
{
  const rest = plan(STARTER_DOORS.map((d) => d.url), [], [B0]);
  ok('plan skips handled hosts so removals stay removed', rest.length === 2 && !rest.includes(STARTER_DOORS[0].url));
}
{
  const spellings = ['https://torrentio.strem.fun', 'https://torrentio.strem.fun/manifest.json'];
  const rest = plan(spellings, [B2], []);
  ok('plan identity follows baseUrlOf across spellings', rest.length === 0);
}

/* ---- arrange(): pure order law (dx.bi L9966-9984) ---- */
{
  const before = [USER, { url: STARTER_DOORS[0].url, addedAt: 5 }];
  const snapshot = JSON.stringify(before);
  const out = arrange(before, {});
  ok('arrange leads with starters in starter order', out[0].url === STARTER_DOORS[0].url && out[1] === USER);
  ok('arrange does not mutate its input list', JSON.stringify(before) === snapshot);
}
{
  const fetched = {};
  fetched[B2] = { id: 'x' };
  const out = arrange([USER], fetched);
  ok('arrange joins a fetched-missing starter behind existing doors', out.length === 2 && out[1] === USER);
  ok('fetched starter entry waits for the clock stamp', out[0].addedAt === 0);
}

/* ---- applyOnce(): the stateful laws, stubbed ---- */
function makeEnv(opts = {}) {
  const store = new Map(Object.entries(opts.store || {}));
  let probes = 0;
  const env = {
    enabled: opts.enabled !== false,
    readDoors: () => (opts.doors ? opts.doors.map((e) => ({ ...e })) : []),
    saveDoors: (list) => {
      env.saved = list;
    },
    probe: async (u) => {
      probes += 1;
      const base = baseUrlOf(u);
      if (opts.fail && opts.fail.includes(base)) return { status: 'fail', reason: 'network refused' };
      return { status: 'ok', manifest: { id: base, name: `name-${base}`, version: '1' } };
    },
    storage: {
      get: (k) => (store.has(k) ? store.get(k) : null),
      set: (k, v) => {
        store.set(k, String(v));
      },
    },
    now: () => 777,
  };
  env.store = store;
  env.probeCount = () => probes;
  return env;
}

{
  const env = makeEnv();
  const res = await createStarterArranger(env).arrangeOnce();
  ok('first run arranges the whole starter set', res.outcome === 'arranged' && res.added.length === 3 && res.changed);
  ok('first run saves doors in starter order', env.saved && env.saved.length === 3 && baseUrlOf(env.saved[0].url) === B0);
  ok('fresh doors get the injected clock stamp', env.saved.every((e) => e.addedAt === 777));
  ok('SETUP key marks the shelf arranged once', env.store.get(SETUP_KEY) === '1');
  const handled = JSON.parse(env.store.get(HANDLED_KEY) || '[]');
  ok('handled memory remembers every installed host', handled.length === 3);
}
{
  // Second launch with the stored result: settled fast path, zero probes.
  const env = makeEnv({
    doors: STARTER_DOORS.map((d, i) => ({ url: d.url, addedAt: 777 + i })),
    store: { [SETUP_KEY]: '1', [HANDLED_KEY]: JSON.stringify(bases) },
  });
  const res = await createStarterArranger(env).arrangeOnce();
  ok('settled second run changes nothing and probes nothing', res.outcome === 'settled' && res.changed === false && env.probeCount() === 0);
}
{
  // A door the person removed stays removed: handled memory outranks absence.
  const env = makeEnv({
    doors: [{ url: STARTER_DOORS[1].url, addedAt: 5 }],
    store: { [SETUP_KEY]: '1', [HANDLED_KEY]: JSON.stringify(bases) },
  });
  const res = await createStarterArranger(env).arrangeOnce();
  ok('removed starter is never re-installed after setup', res.outcome === 'settled' && env.probeCount() === 0);
}
{
  // Refused fetches are not remembered: tomorrow retries them.
  const env = makeEnv({ fail: [B2] });
  const res = await createStarterArranger(env).arrangeOnce();
  ok('refusals answer with their reason', res.failed.length === 1 && res.failed[0].base === B2 && !!res.failed[0].reason);
  const handled = JSON.parse(env.store.get(HANDLED_KEY) || '[]');
  ok('refused host stays unhandled for a retry', !handled.includes(B2) && handled.includes(B0));
  ok('successful refusals still arrange what answered', res.added.length === 2);
}
{
  // Offline first run: order law still applies locally, SETUP still lands.
  const env = makeEnv({ doors: [USER], fail: bases });
  const res = await createStarterArranger(env).arrangeOnce();
  ok('offline first run arranges without inventing doors', res.outcome === 'arranged' && res.changed === false && res.added.length === 0);
  ok('offline first run still sets SETUP', env.store.get(SETUP_KEY) === '1');
}
{
  // Topping up after setup appends only genuinely missing doors.
  const env = makeEnv({
    doors: [{ url: STARTER_DOORS[0].url, addedAt: 5 }, USER],
    store: { [SETUP_KEY]: '1', [HANDLED_KEY]: JSON.stringify([B0]) },
  });
  const res = await createStarterArranger(env).arrangeOnce();
  ok('post-setup top-up adds only missing starters', res.outcome === 'topped-up' && res.added.length === 2);
  ok('top-up keeps person-made doors after starters', env.saved[0] && baseUrlOf(env.saved[0].url) === B0 && env.saved.some((e) => e.url === USER.url));
}
{
  // The community gate means hands off. enabled() is read at call time so the
  // Settings toggle flips with no re-arrange wiring.
  const env = makeEnv();
  env.enabled = () => false;
  const res = await createStarterArranger(env).arrangeOnce();
  ok('gated pref stops the arranger entirely', res.outcome === 'gated' && env.probeCount() === 0 && !env.saved);
}
{
  // Busy guard: one arrangement in flight at a time.
  const env = makeEnv();
  const a = createStarterArranger(env);
  const first = a.arrangeOnce();
  const second = await a.arrangeOnce();
  ok('second concurrent caller is answered busy', second.outcome === 'busy');
  const done = await first;
  ok('first caller still completes', done.outcome === 'arranged');
}
{
  // Corrupt or foreign memory shapes drop out silently instead of throwing.
  const env = makeEnv({ store: { [HANDLED_KEY]: '{not json' } });
  const res = await createStarterArranger(env).arrangeOnce();
  ok('corrupt handled memory degrades to empty', res.outcome === 'arranged' && res.added.length === 3);
}
{
  // Storage that refuses writes must not break the run (private mode).
  const env = makeEnv();
  env.storage = {
    get: () => null,
    set: () => {
      throw new Error('quota');
    },
  };
  const res = await createStarterArranger(env).arrangeOnce();
  ok('refusing storage degrades quietly', res.outcome === 'arranged' && res.added.length === 3);
}

{
  // Repaint hook: fires once after a saving run, silent on settled runs, and a
  // throwing shelf listener can never swallow the outcome report.
  const env = makeEnv();
  let repaints = 0;
  env.onChange = () => { repaints += 1; };
  await createStarterArranger(env).arrangeOnce();
  ok('saving run notifies the shelf once', repaints === 1);
  const settled = makeEnv({
    doors: STARTER_DOORS.map((d) => ({ url: d.url, addedAt: 777 })),
    store: { [SETUP_KEY]: '1', [HANDLED_KEY]: JSON.stringify(bases) },
  });
  let quiet = 0;
  settled.onChange = () => { quiet += 1; };
  await createStarterArranger(settled).arrangeOnce();
  ok('settled run leaves the open shelf alone', quiet === 0);
  const thrower = makeEnv();
  thrower.onChange = () => { throw new Error('repaint died'); };
  const res = await createStarterArranger(thrower).arrangeOnce();
  ok('a failed repaint cannot lose the outcome', res.outcome === 'arranged' && res.added.length === 3);
}

console.log(`${passed}/${passed + failed} checks`);
if (failed) {
  console.log('RED');
  process.exit(1);
}
console.log('ALL GREEN');