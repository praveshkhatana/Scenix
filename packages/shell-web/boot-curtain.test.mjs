/* Behavior test for the r280 boot-curtain laws. Runs under plain node:
   node packages/shell-web/boot-curtain.test.mjs
   Every environment fact is a stub, so each law (choreo guard, minimum dwell,
   skip inputs, toast queue, reduced motion, missing-plate degradation) gets a
   deterministic case instead of racing the harness clock in a browser. */
import { createBootCurtain } from './boot-curtain.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log('ok   ' + name);
  else { failures++; console.log('FAIL ' + name); }
}

function makeSplash() {
  const splash = {
    removed: false,
    fades: [],
    beats: [],
    listeners: {},
    querySelector(sel) { return { sel }; },
    animate(frames, opts) {
      const handle = { onfinish: null };
      this.fades.push({ frames, opts });
      return handle;
    },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    remove() { this.removed = true; },
    fire(type) { for (const fn of (this.listeners[type] || []).slice()) fn({}); },
  };
  return splash;
}

function makeEnv(opts = {}) {
  const env = {
    now: opts.t0 || 0,
    timers: [],
    pushed: [],
    events: [],
    splash: opts.noSplash ? null : makeSplash(),
    keyListeners: [],
    reduced: !!opts.reduced,
    enabled: opts.enabled !== false,
    canAnimate: opts.canAnimate !== false,
    animates: [],
  };
  env.curtain = createBootCurtain({
    minDwellMs: opts.dwell === undefined ? 900 : opts.dwell,
    now: () => env.now,
    schedule: (fn, ms) => { const id = env.timers.length; env.timers.push({ fn, at: env.now + ms, id }); return id; },
    cancel: (id) => { env.timers = env.timers.filter((t) => t.id !== id); },
    getSplash: () => env.splash,
    pushToast: (item) => env.pushed.push(item),
    reduced: () => env.reduced,
    enabled: () => env.enabled,
    canAnimate: env.canAnimate,
    animate: (el, frames, o) => { env.animates.push({ el, frames, o }); },
    onEvent: (ev, extra) => env.events.push(Object.assign({ ev }, extra)),
  });
  env.keyHost = {
    addEventListener: (type, fn) => { if (type === 'keydown') env.keyListeners.push(fn); },
    removeEventListener: (type, fn) => {
      const i = env.keyListeners.indexOf(fn);
      if (i >= 0) env.keyListeners.splice(i, 1);
    },
    press(key) { for (const fn of env.keyListeners.slice()) fn({ key }); },
  };
  env.runTimers = (upto) => {
    const due = env.timers.filter((t) => t.at <= upto);
    env.timers = env.timers.filter((t) => t.at > upto);
    for (const t of due) t.fn();
  };
  env.evs = () => env.events.map((e) => e.ev);
  return env;
}

/* Law 1+5: beat plays on full motion and is silent under reduced motion. */
{
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  check('beat plays when motion is full', env.evs().includes('choreo-play'));
  check('breath loop scheduled after the entry beat',
    env.animates.some((a) => a.o && a.o.iterations === Infinity));
}
{
  const env = makeEnv({ t0: 100, reduced: true });
  env.curtain.arm(env.splash, env.keyHost);
  check('no beat under reduced motion', !env.evs().includes('choreo-play'));
}
{
  const env = makeEnv({ t0: 100, canAnimate: false });
  env.curtain.arm(env.splash, env.keyHost);
  check('static plate path when WAAPI missing', !env.evs().includes('choreo-play') && env.animates.length === 0);
}

/* Law 2: dwell holds the plate; retirement waits out the remaining dwell. */
{
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  env.now = 300; /* only 200ms elapsed: 700 of dwell remain */
  env.curtain.retire();
  check('early retire schedules the dwell remainder', env.evs().includes('retire-scheduled'));
  check('plate still up before the timer fires', !env.splash.removed && env.splash.fades.length === 0);
  check('one pending timer', env.timers.length === 1);
  env.runTimers(1000);
  check('timer fires finish', env.evs().includes('retire-finish'));
  check('fade runs 240ms unskipped', env.splash.fades.length === 1 && env.splash.fades[0].opts.duration === 240);
  check('listeners taken back', env.keyListeners.length === 0 && env.splash.listeners.pointerdown.length === 0);
  env.curtain.retire();
  check('second retire is ignored', env.evs().filter((e) => e === 'retire-finish').length === 1);
}
{
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  env.now = 5000; /* render overran the dwell: retire must not wait further */
  env.curtain.retire();
  check('overrun retires immediately', env.evs().includes('retire-now') && env.splash.fades.length === 1);
}

/* Law 3: Esc, Enter and pointerdown all collapse both waits. */
for (const press of ['Enter', 'Escape']) {
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  env.now = 200;
  env.keyHost.press(press);
  check(press + ' skips instantly', env.evs().includes('skip-input') && env.evs().includes('retire-now'));
  check(press + ' fade is the fast 160ms', env.splash.fades[0].opts.duration === 160);
  check(press + ' leaves no stray timer', env.timers.length === 0);
}
{
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  env.now = 200;
  env.splash.fire('pointerdown');
  check('pointerdown skips', env.splash.fades.length === 1 && env.splash.fades[0].opts.duration === 160);
}
{
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  env.now = 200;
  env.keyHost.press('Space');
  check('other keys do not skip', env.splash.fades.length === 0 && !env.evs().includes('skip-input') && !env.evs().includes('retire-now'));
}

/* Law 4: offers queue behind the plate and drain in order afterwards. */
{
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  env.curtain.toast({ title: 'first' });
  env.curtain.toast({ title: 'second' });
  check('offers queue while alive', env.pushed.length === 0 && env.evs().filter((e) => e === 'toast-queued').length === 2);
  env.now = 5000;
  env.curtain.retire();
  check('queue drains in order', JSON.stringify(env.pushed.map((p) => p.title)) === JSON.stringify(['first', 'second']));
  env.curtain.toast({ title: 'late' });
  check('post-retire offers pass straight through', env.pushed.length === 3 && env.evs().includes('toast-instant'));
}

/* Law 5b: reduced motion removes the plate without any animation. */
{
  const env = makeEnv({ t0: 100, reduced: true });
  env.curtain.arm(env.splash, env.keyHost);
  env.curtain.toast({ title: 'held' });
  env.curtain.retire();
  check('reduced motion removes plate outright', env.splash.removed && env.splash.fades.length === 0);
  check('queue still drains under reduced motion', env.pushed.length === 1);
}

/* Degradation: no plate in the DOM must not throw and must drop the queue. */
{
  const env = makeEnv({ t0: 100, noSplash: true });
  env.curtain.arm(null, env.keyHost);
  env.curtain.toast({ title: 'orphan' });
  let threw = false;
  try { env.curtain.retire(); } catch { threw = true; }
  check('missing plate degrades quietly', !threw && env.pushed.length === 0);
}

/* Law 6 (r282): the intro pref off means no plate, no beat, no skip listeners. */
{
  const env = makeEnv({ t0: 100, enabled: false });
  env.curtain.arm(env.splash, env.keyHost);
  check('off pref removes the plate at arm', env.splash.removed === true);
  check('off pref plays no beat and arms no listeners', env.animates.length === 0 && env.keyListeners.length === 0);
  check('off pref answers retired at once', env.curtain.state.retired === true && env.evs().includes('curtain-off'));
  env.curtain.toast({ title: 'anytime' });
  check('off pref sends offers straight through', env.pushed.length === 1 && env.evs().includes('toast-instant'));
  env.curtain.retire();
  check('late retire stays silent', !env.evs().includes('retire-now') && !env.evs().includes('retire-scheduled'));
}
{
  // The gate must stay one-directional: on keeps the choreography alive.
  const env = makeEnv({ t0: 100 });
  env.curtain.arm(env.splash, env.keyHost);
  check('on pref keeps beats and the live plate', env.animates.length > 0 && !env.splash.removed && env.curtain.state.retired === false);
}

console.log(failures === 0 ? 'ALL GREEN' : failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
