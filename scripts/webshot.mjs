#!/usr/bin/env node
/*
 * scripts/webshot.mjs — drive a real headless browser against the hub and save pixels.
 *
 * The web client had never been verified with eyes because no browser tool was believed to exist; the
 * machine ships Edge/Chrome, and Node ships a WebSocket client, so a DevTools session needs no packages.
 * Usage:
 *   node scripts/webshot.mjs <url> --out shot.png [--w 1920] [--h 1080]
 *        [--step "wait:1500"] [--step "eval:document.querySelector('.x').click()"]
 *        [--step "shot:other.png"] [--step "text:selector"] [--touch]
 * Every --step runs in order after load; `wait:` sleeps, `eval:` runs JS in the page, `shot:` saves a
 * PNG of the current frame, `text:` prints an element's textContent for assertions without screenshots,
 * and `size:` re-measures the viewport mid-run so one playback session can audit many widths.
 * `throttle:<kbps>,<latencyMs>` (or `throttle:off`) then lies about the network at the CDP layer -
 * throughput and latency reach every media fetch the way a weak real connection would, while the UI keeps
 * running so whatever stall card appears is the one a viewer actually gets.
 * `--stepfile <path>` reads the same steps from a file, one per line, blank and #-comment lines skipped:
 * quoting a long JS body through the shell loses quotes no escape survives, and this path never touches it.
 * `--touch` turns the run into a phone: mobile device metrics, touch events, and coarse/no-hover media
 * features, so the touch layout passes that gate on (pointer: coarse) actually execute.
 * `--reduced` emulates prefers-reduced-motion: reduce at the CDP media layer, so the reduced-motion
 * paths (short cross-fades, no transforms) execute exactly as they would for a user with that OS setting.
 * `--full-motion` pushes the same query back to no-preference: headless Chromium reports reduce unless
 * something overrides it, so without this flag every CSS transition in a proof silently lands on its
 * end state and motion itself stays unproven.
 * `key:<Name>` sends one real key press (Tab, Enter, Escape, arrows, Space) through the browser input
 * pipeline - default actions included - and `key:<Mod>+<Name>` carries modifiers (Shift+Tab and friends);
 * `type:<text>` types character by character the same way. Together they make keyboard-only flows
 * provable: focus moves, activation and typed input all travel as trusted events, never synthetic ones.
 * `audit:<label>` runs the horizontal-overflow scan in the page: every element sticking past the
 * viewport or past a non-scrolling parent box is named with its selector path and how far it sticks
 * out. A scrollable ancestor (rail tracks, chip rows) makes overflow by design and is exempt; only
 * content that is cut, clipped, or pushes the page sideways counts. The report prints as JSON, lands
 * in overflow-<label>.json, and a dirty audit exits non-zero so a layout regression cannot pass as a
 * green run.
 * `until:<expr>::<maxMs>` polls <expr> in the page every 350ms until it is truthy or maxMs passes,
 * logging until-ok / until-TIMEOUT. Fixed waits lie in both directions: too short and the next step
 * measures a half-booted screen (measured r326: a phone-home audit ran while the profile gate was
 * still fading, 1105 nodes against 3013 once settled), too long and every run pays for the slowest
 * boot. Until gates measurements on page state instead of the clock.
 * Known harness quirk, measured not guessed: on this headless build the Enter keydown default action
 * does not click native buttons (Space does; links and in-app Enter handlers do fire), so button
 * activation in keyboard proofs uses Space while links and cards use Enter.
 */
import { spawn } from 'node:child_process';
import { writeFileSync, existsSync, readFileSync, mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Startup sweep: the per-run cleanup below cannot run when the agent cancels or the runner is killed,
// so orphans would pile up forever (measured 2026-12-23: 826 dirs / ~32GB in two days filled C:).
// Every new run first removes sibling profiles untouched for over 6h - a live run finishes in minutes,
// so nothing in flight can be caught. Only the webshot-profile- prefix under tmpdir is ever touched.
{
  const PRUNE_AFTER_MS = 6 * 60 * 60 * 1000;
  try {
    const now = Date.now();
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith('webshot-profile-')) continue;
      try {
        const dir = join(tmpdir(), name);
        const st = statSync(dir);
        // Finished-run marker: a profile whose run exited cleanly deletes itself best-effort below; if
        // lingering browser handles blocked that delete, the marker lets a later sweep reap it after a
        // 2-minute grace period, when those handles are gone for sure.
        let done = false;
        try { done = now - statSync(join(dir, '.webshot-done')).mtimeMs > 2 * 60 * 1000; } catch { /* no marker */ }
        const born = st.birthtimeMs || st.mtimeMs;
        if (done || now - born > PRUNE_AFTER_MS) rmSync(dir, { recursive: true, force: true });
      } catch { /* vanished or locked mid-sweep: housekeeping never fails the shot */ }
    }
  } catch { /* unreadable tmpdir: proceed without sweeping */ }
}

// Fresh profile per run: a force-killed browser leaves Singleton* locks in a shared profile dir and the
// next launch never becomes debuggable ("no debuggable page appeared"). mkdtemp keeps every run isolated,
// and localStorage never leaks a profile pick from one run into the next.
const OWN_PROFILE = !process.env.WEBSHOT_PROFILE;
const PROFILE = process.env.WEBSHOT_PROFILE || mkdtempSync(join(tmpdir(), 'webshot-profile-'));

// Per-run cleanup: the isolation above costs a full browser profile per shot unless the directory dies
// with the run. Registered on exit so the failure paths (target() timeout, uncaught step errors) clean up
// too; WEBSHOT_KEEP_PROFILE=1 keeps the directory for debugging a weird run. A runner killed hard still
// skips this - that residue is what the startup sweep above absorbs.
// The actual delete needs the spawned browser (defined further down), so the graceful path lives at the
// bottom of this file. Registered here instead: any failure path (target() timeout, thrown step) still
// reaches process exit, where writing the marker is safe, and the next run's sweep reaps the directory.
if (OWN_PROFILE && process.env.WEBSHOT_KEEP_PROFILE !== '1') {
  process.on('exit', () => { try { writeFileSync(join(PROFILE, '.webshot-done'), ''); } catch { /* best effort */ } });
}

// Forward slashes throughout: Windows resolves them everywhere, and a string literal cannot lose a
// separator to an invalid escape sequence on the way here.
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  process.env.BROWSER_BIN || '',
].filter(Boolean);
const CHROME_CANDIDATES = ['C:/Program Files/Google/Chrome/Application/chrome.exe'];
// No existence gate: a wrong guess surfaces as a spawn error with the path in it, which is louder and
// truer than a boolean we have already been fooled by once through two layers of shell escaping.
const browser = process.env.BROWSER_BIN || EDGE_CANDIDATES[0];

const argv = process.argv.slice(2);
const url = argv[0];
const opt = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT = opt('out', 'webshot.png');
const W = Number(opt('w', 1920));
const H = Number(opt('h', 1080));
// One --step flag per action: JavaScript bodies contain semicolons, so splitting a flag on ';' would
// saw every expression into invalid fragments. Repeated flags are the atomic unit here.
const steps = argv.filter((_, i) => i > 0 && argv[i - 1] === '--step').filter(Boolean);
// A shell between here and the browser eats quotes in ways no escaping survives twice: a step FILE with
// one action per line bypasses that entirely, so scenario JS stays exactly as written in the repo.
{
  const fi = argv.indexOf('--stepfile');
  if (fi !== -1 && argv[fi + 1]) {
    for (const line of readFileSync(argv[fi + 1], 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (s && !s.startsWith('#')) steps.push(s);
    }
  }
}
/* r281: a fixed debug port makes an orphan fatal. Measured tonight: a headless browser
   left alive by an interrupted run kept port 9223 for hours, and every later launch
   silently attached to the orphan's stale page and profile - old modules, old localStorage,
   hours-old performance clock - while the fresh spawn died on the port clash unseen. An
   ephemeral free port chosen per launch means a new run can never land on a stranger's
   browser; --port stays available for deliberate reuse of a known instance. */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
const PORT = Number(opt('port', 0)) || (await findFreePort());
const TOUCH = argv.includes('--touch');

const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  /* r202: a windowless headless renderer still reads as occluded to Chrome's
     power policy, so page timers get background-tab throttling even while
     document.visibilityState says "visible" (measured: a 1s setTimeout sat
     unfired past its deadline until a frame-forcing step woke it). Foreground
     users never see that policy, so anything timed - hero rotation, idle-hide,
     debounce wakes - would under-report here. These three flags put the harness
     on foreground-tab timer semantics; rotation and similar proofs become
     honest measurements instead of artifacts. */
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  `--remote-debugging-port=${PORT}`, `--window-size=${W},${H}`,
  '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + PROFILE,
  url,
], { stdio: 'ignore' });

/* Best-effort reaping on abnormal exit: the graceful path below covers completed runs;
   an interrupted run (thrown step, hard kill mid-loop) would otherwise leave the browser
   holding its profile directory and debug port until the startup sweep reaps it. */
process.on('exit', () => { try { child.kill(); } catch { /* already dead */ } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target() {
  for (let i = 0; i < 40; i++) {
    /* r307: Edge 159's headless renderer binds its DevTools socket to the IPv6 loopback ONLY -
       http://127.0.0.1:PORT/json/list times out while the browser is perfectly healthy, and
       http://[::1]:PORT/json/list answers instantly (measured live: the first two webshot runs
       of the day died here with "no debuggable page appeared" while a manual launch sat fine on
       [::1]). Poll both loopback families and remember which one answered, then pin the
       websocket URL to that same family so old and new builds both attach honestly. */
    for (const host of ['127.0.0.1', '[::1]']) {
      try {
        const res = await fetch(`http://${host}:${PORT}/json/list`);
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return { page, host };
      } catch (e) { /* not up yet */ }
    }
    await sleep(500);
  }
  throw new Error('no debuggable page appeared');
}

const found = await target();
/* Repin ONLY the hostname family, never the authority: a regex swap of ^ws://[^/]+ also eats
   ":PORT" (measured: ws://[::1]/devtools/page/... silently aimed at port 80 and every handshake
   died as a bare ErrorEvent). new URL() keeps the port and re-serializes IPv6 hosts correctly. */
const wsTarget = new URL(found.page.webSocketDebuggerUrl);
wsTarget.hostname = found.host === '[::1]' ? '::1' : found.host;
const ws = new WebSocket(wsTarget.toString());
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let id = 0;
const pending = new Map();
// Page-side console output and uncaught exceptions travel over CDP events, not
// response messages; without a forwarder here a silent render death leaves zero
// evidence on the runner side. Print them inline with step output so a run log
// carries the page's own voice.
const fmtArg = (a) => (a && a.value !== undefined ? JSON.stringify(a.value) : (a && a.description) || a.type || '?');
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Runtime.consoleAPICalled') {
    const line = (msg.params.args || []).map(fmtArg).join(' ');
    console.log(`page[${msg.params.type}]:`, String(line).slice(0, 2000));
  } else if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails || {};
    const txt = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'exception';
    console.log('page[exception]:', String(txt).split('\n').slice(0, 6).join(' | ').slice(0, 2000));
  }
};
// Dead-browser hardening: if the browser dies mid-run its pending CDP replies never arrive and a
// bare promise hangs the whole run in silence (measured tonight: runner alive ten minutes with zero
// browser processes left). A bounded wait turns that silent stall into a named failure in the log.
const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id;
  const timer = setTimeout(() => {
    if (pending.delete(mid)) res({ result: null, error: 'cdp timeout 45000ms on ' + method });
  }, 45000);
  pending.set(mid, (msg) => { clearTimeout(timer); res(msg); });
  ws.send(JSON.stringify({ id: mid, method, params }));
});

await send('Page.enable');
await send('Runtime.enable');
// The launch-url argument is advisory only: on a fresh profile Edge can settle
// on its new-tab page instead of honoring it, so the run owns navigation here -
// one explicit goto makes the live page deterministic for every step.
await send('Page.navigate', { url });
if (TOUCH) {
  // A phone run has to look like one at every layer the page reads: mobile layout metrics so vw units and
  // the viewport meta behave, touch events so ontouchstart and tap handlers exist, and emulated media
  // features because CSS gates whole passes on (pointer: coarse) and (hover: none) - JS alone cannot lie
  // to a media query.
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  // No setEmitTouchEventsForMouse: with headless --disable-gpu the mouse-to-touch conversion waits on a
  // frame that never arrives and a dispatched press deadlocks the whole run. Touch emulation alone already
  // makes ontouchstart real, and the emulated media features below carry the CSS half of being a phone.
  await send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'pointer', value: 'coarse' },
      { name: 'any-pointer', value: 'coarse' },
      { name: 'hover', value: 'none' },
      { name: 'any-hover', value: 'none' },
    ],
  });
  console.log('touch emulation on:', W + 'x' + H);
}

if (argv.includes('--reduced')) {
  // The reduced-motion frame has to be a real emulated media state: prefers-reduced-motion is a media
  // feature that both the CSS gate and the motion module read, and page JS alone cannot lie to a
  // media query. Send it through CDP the same way the touch block sends pointer/hover.
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  console.log('reduced motion emulated');
} else {
  /* r202: inverted the default door. This headless build reports prefers-reduced-motion: reduce
     out of the box, so an unflagged run silently took the static path - no ken-burns, no tick
     fill, no auto-rotation - and every plate photographed the rare frame instead of the common
     one. Most real users carry no OS preference, so no-preference is now the baseline here and
     --reduced stays the door for the deliberate static proof. */
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  console.log(argv.includes('--full-motion') ? 'full motion emulated' : 'full motion is the default door now');
}
await sleep(Number(opt('boot', 4000)));

/* The overflow scan, serialized into the page and run once per audit: step. Horizontal only - a
   vertical page scroll is normal; a horizontal one is a broken layout. An element counts when its
   right edge sticks out past the viewport or past its parent box, and no scrollable ancestor
   legitimizes the stick-out (a rail track scrolls on purpose; a card inside a fixed row does not). */
function overflowAudit(label) {
  const TOL = 1;
  const pathOf = (el) => {
    const parts = [];
    let n = el;
    while (n && n !== document.documentElement && parts.length < 3) {
      let s = n.tagName.toLowerCase();
      if (n.id) s += '#' + n.id;
      else if (n.className && typeof n.className === 'string' && n.className.trim())
        s += '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.');
      parts.unshift(s);
      n = n.parentElement;
    }
    return parts.join(' > ');
  };
  const scrollableX = (el) => {
    const cs = getComputedStyle(el);
    return (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + TOL;
  };
  /* A clipping ancestor (overflow hidden/auto/scroll) means the stick-out is painted
     over or scrolled, never pushed into the page - ken-burns art, full-bleed screens
     and rail tracks all live on this exemption by design. The walk stops at body:
     body overflow-x hidden is a mask, not a container - measured live, a 2500px
     child of body kept pageScrollWidth honest at 2500 while the audit stayed
     silent, because the root clip counted as a design exemption. */
  const clippedByAncestor = (el) => {
    let n = el.parentElement;
    while (n && n !== document.body && n !== document.documentElement) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === 'hidden' || ox === 'auto' || ox === 'scroll') return true;
      n = n.parentElement;
    }
    return false;
  };
  const hasScrollableAncestor = (el) => {
    let n = el.parentElement;
    while (n && n !== document.documentElement) { if (scrollableX(n)) return true; n = n.parentElement; }
    return false;
  };
  const offenders = [];
  const seen = new Set();
  const add = (kind, el, over, box) => {
    const key = kind + '|' + pathOf(el);
    if (seen.has(key) || offenders.length >= 30) return;
    seen.add(key);
    const r = el.getBoundingClientRect();
    offenders.push({ kind, el: pathOf(el), overBy: Math.round(over), right: Math.round(r.right), box: box || null });
  };
  const vw = window.innerWidth;
  for (const el of document.querySelectorAll('*')) {
    if (el === document.documentElement || el === document.body) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.right <= 0 || r.bottom <= 0) continue;
    if (scrollableX(el)) continue; // the element itself scrolls on purpose
    if (r.right > vw + TOL && !hasScrollableAncestor(el) && !clippedByAncestor(el)) add('viewport', el, r.right - vw, 'viewport ' + vw);
    const p = el.parentElement;
    if (p && p !== document.documentElement && p !== document.body) {
      const pr = p.getBoundingClientRect();
      /* Only in-flow content in a visible-overflow box counts: absolutely positioned
         overlays (rail arrows) hang outside their frame by design, and a clipped
         parent already contains the stick-out. */
      if (pr.width > 0 && r.right > pr.right + TOL && !scrollableX(p) && !hasScrollableAncestor(el)
          && cs.position !== 'absolute' && cs.position !== 'fixed' && !clippedByAncestor(el)
          && getComputedStyle(p).overflowX === 'visible') add('container', el, r.right - pr.right, pathOf(p));
    }
  }
  return {
    label,
    // nodes: how much DOM the scan actually saw. A blank or crashed screen audits clean
    // vacuously; the count is what makes "clean" falsifiable in the stored report.
    nodes: document.getElementsByTagName('*').length,
    viewport: vw + 'x' + window.innerHeight,
    pageScrollWidth: document.documentElement.scrollWidth,
    offenderCount: offenders.length,
    offenders,
  };
}
let auditFailed = false;

for (const step of steps) {
  const kind = step.slice(0, step.indexOf(':'));
  // Trim: stepfile lines read as "verb: payload" with a human space after the colon, and an untrimmed
  // arg carries that space into filenames (" shot.png") or makes absolute paths resolve under cwd (a
  // leading space defeats drive-letter parsing). Measured tonight: six plates vanished behind a space.
  const arg = step.slice(step.indexOf(':') + 1).trim();
  if (kind === 'wait') await sleep(Number(arg));
  else if (kind === 'until') {
    /* State gate, not clock gate: poll the predicate until truthy or the deadline logs until-TIMEOUT
       and the run continues, so a report can show which audits faced an unsettled page. A thrown
       evaluate (navigation destroying the context mid-poll) counts as falsy, never as a crash. */
    const sep = arg.lastIndexOf('::');
    const expr = sep > 0 ? arg.slice(0, sep) : arg;
    const maxMs = sep > 0 ? Number(arg.slice(sep + 2)) : 8000;
    const t0 = Date.now();
    let ok = false;
    while (Date.now() - t0 < maxMs) {
      let v = null;
      try {
        const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
        v = r.result && r.result.result ? r.result.result.value : null;
      } catch { v = null; }
      if (v) { ok = true; break; }
      await sleep(350);
    }
    console.log(ok ? 'until-ok after ' + (Date.now() - t0) + 'ms' : 'until-TIMEOUT after ' + maxMs + 'ms: ' + expr.slice(0, 90));
  } else if (kind === 'size') {
    // A layout audit needs one session across many viewports: restarting the browser per width loses the
    // playback state every measurement depends on, and relaunching re-buffers the whole film each time.
    const [w2, h2] = arg.split('x').map(Number);
    await send('Emulation.setDeviceMetricsOverride', { width: w2, height: h2, deviceScaleFactor: 1, mobile: TOUCH });
    await sleep(400);
    console.log('resized to', w2 + 'x' + h2);
  } else if (kind === 'throttle') {
    // A stall that never reproduces is a rumour: throughput and latency set here travel through the real
    // network stack, so segment fetches starve exactly as they would on a weak connection, while the page
    // itself keeps painting - the card a viewer gets is the card measured here.
    if (arg === 'off') {
      await send('Network.enable');
      await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      console.log('throttle off');
    } else {
      const [kbps, lat] = arg.split(',').map(Number);
      await send('Network.enable');
      await send('Network.emulateNetworkConditions', {
        offline: false,
        latency: lat || 0,
        downloadThroughput: Math.max(1, Math.round((kbps * 1024) / 8)),
        uploadThroughput: Math.max(1, Math.round((kbps * 1024) / 32)),
        connectionType: 'cellular4g',
      });
      console.log('throttled to', kbps + 'kbps,', (lat || 0) + 'ms latency');
    }
  } else if (kind === 'eval') {
    const r = await send('Runtime.evaluate', { expression: arg, returnByValue: true, awaitPromise: true });
    /* CDP puts exceptionDetails INSIDE result (result.exceptionDetails), not beside it at the top of the
       message. This reader checked the top level only, so every thrown expression in every past run printed
       a bare null - the shape that haunted r305's cold-chain log and this round's silent audit lanes. Read
       both places (the top-level check costs nothing and guards against protocol drift), then fall back to
       the raw envelope so the next unknown failure names itself instead of masquerading as null. */
    const env = r && r.result ? r.result : {};
    const xd = env.exceptionDetails || (r && r.exceptionDetails) || null;
    const exc = xd ? ((xd.exception && xd.exception.description) || xd.text) : null;
    const dbg = exc || (r && r.error)
      || (xd ? 'excDetails:' + JSON.stringify(xd).slice(0, 300) : null);
    const val = env.result ? env.result.value : undefined;
    console.log('eval:', String(JSON.stringify(val !== undefined ? val : (dbg || null))).slice(0, 4000));
  } else if (kind === 'text') {
    const r = await send('Runtime.evaluate', {
      expression: `(() => { const n = document.querySelector(${JSON.stringify(arg)}); return n ? n.textContent.trim().slice(0, 400) : null; })()`,
      returnByValue: true,
    });
    console.log('text:', JSON.stringify(r.result && r.result.result && r.result.result.value));
  } else if (kind === 'mouse') {
    // Input.dispatchMouseEvent exists without enabling the domain; move+press types are enough for hover.
    // An argument starting with "$(" is a page-side expression returning [x, y], so scenarios can aim at
    // live elements instead of hardcoded pixels.
    let x; let y;
    // 'js:' marker instead of '$(': the shell that hands us arguments treats "$(" as its own subexpression.
    if (arg.startsWith('js:')) {
      const r = await send('Runtime.evaluate', { expression: arg.slice(3), returnByValue: true });
      const v = r.result && r.result.result ? r.result.result.value : undefined;
      if (!Array.isArray(v)) {
        const exc = r.exceptionDetails
          ? ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) : null;
        console.log('mouse target failed:', JSON.stringify(v !== undefined ? v : (exc || r.error || null)));
        continue;
      }
      [x, y] = v;
    } else {
      [x, y] = arg.split(',').map(Number);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    console.log('moved to', Math.round(x), Math.round(y));
  } else if (kind === 'click') {
    // mouse: alone only hovers, which is not a gesture: PiP, autoplay-unlock and every click handler stay
    // asleep under a bare move. This step presses and releases at the same point so a scenario can hand a
    // real trusted click to the page, the way a viewer's finger would.
    let x; let y;
    if (arg.startsWith('js:')) {
      const r = await send('Runtime.evaluate', { expression: arg.slice(3), returnByValue: true });
      const v = r.result && r.result.result ? r.result.result.value : undefined;
      if (!Array.isArray(v)) {
        const exc = r.exceptionDetails
          ? ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) : null;
        console.log('click target failed:', JSON.stringify(v !== undefined ? v : (exc || r.error || null)));
        continue;
      }
      [x, y] = v;
    } else {
      [x, y] = arg.split(',').map(Number);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    console.log('clicked at', Math.round(x), Math.round(y));
  } else if (kind === 'key' || kind === 'type') {
    // Real CDP key events, not synthetic dispatches: Tab, Enter and typed text
    // must travel the browser's own input pipeline so default actions (focus
    // move, button activation, input events) happen exactly as for a human.
    const KEY_MAP = {
      Tab: { key: 'Tab', code: 'Tab', vk: 9 },
      Enter: { key: 'Enter', code: 'Enter', vk: 13 },
      Escape: { key: 'Escape', code: 'Escape', vk: 27 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
      Space: { key: ' ', code: 'Space', vk: 32 },
    };
    if (kind === 'key') {
      // Modifier prefixes like 'Shift+Tab' ride in the same step: the CDP
      // modifiers bitmask must match the keyDown/keyUp pair or the browser
      // reads the combo as the bare key.
      const parts = arg.split('+');
      const base = parts[parts.length - 1];
      let mods = 0;
      for (const m of parts.slice(0, -1)) {
        if (m === 'Shift') mods |= 8;
        else if (m === 'Ctrl') mods |= 2;
        else if (m === 'Alt') mods |= 1;
        else if (m === 'Meta') mods |= 4;
      }
      const d = KEY_MAP[base];
      if (!d) { console.log('unknown key:', arg); }
      else {
        // nativeVirtualKeyCode alongside windowsVirtualKeyCode: some Chromium
        // builds only run the platform default action (button click on Enter)
        // when both virtual key codes are present.
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk, modifiers: mods });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk, modifiers: mods });
        console.log('key', arg);
      }
    } else {
      for (const ch of arg) {
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      }
      console.log('typed', arg);
    }
  } else if (kind === 'audit') {
    const r = await send('Runtime.evaluate', {
      expression: `(${overflowAudit.toString()})(${JSON.stringify(arg)})`,
      returnByValue: true,
    });
    const rep = r.result && r.result.result ? r.result.result.value : null;
    if (rep) {
      writeFileSync('overflow-' + arg + '.json', JSON.stringify(rep, null, 2));
      console.log('audit:', rep.offenderCount ? 'FAIL ' + rep.offenderCount + ' offenders @ ' + rep.viewport : 'clean @ ' + rep.viewport, '(nodes=' + rep.nodes + ')');
      for (const o of rep.offenders) console.log('  ', o.kind, o.el, '+', o.overBy + 'px', '(box:', o.box + ')');
      if (rep.offenderCount) auditFailed = true;
    } else {
      console.log('audit failed:', JSON.stringify(r.error || (r.result && r.result.exceptionDetails) || null).slice(0, 400));
      auditFailed = true;
    }
  } else if (kind === 'shot') {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result && r.result.data) { writeFileSync(arg, Buffer.from(r.result.data, 'base64')); console.log('saved', arg); }
    else console.log('shot failed:', JSON.stringify(r.error || null));
  }
}
const fin = await send('Page.captureScreenshot', { format: 'png' });
if (fin.result && fin.result.data) { writeFileSync(OUT, Buffer.from(fin.result.data, 'base64')); console.log('saved', OUT); }
else console.log('final shot failed:', JSON.stringify(fin.error || null));
ws.close();
// Graceful cleanup: give the browser a moment to actually die - child.kill() only requests it, and msedge
// helper processes holding Cache/Crashpad files for another second are exactly what makes rmSync fail on
// Windows. The exit-handler marker below covers this run either way; the delete is pure best effort.
if (OWN_PROFILE && process.env.WEBSHOT_KEEP_PROFILE !== '1') {
  await new Promise((res) => {
    const t = setTimeout(res, 3000);
    child.once('exit', () => { clearTimeout(t); setTimeout(res, 500); });
    child.kill();
  });
  try { rmSync(PROFILE, { recursive: true, force: true }); } catch { /* locked: sweep reaps it via the marker */ }
}
process.exit(auditFailed ? 1 : 0);
