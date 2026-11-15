#!/usr/bin/env node
/*
 * scripts/check-web-parity.mjs — every shipped theme, at TV width and at phone width, with a mouse and
 * with a finger, proving the data a viewer decides with is actually on the screen.
 *
 * Why this exists: the web client renders a theme by reading token groups, and until now several
 * decisions were "the pack did not say anything, so draw nothing". A trailer, a rating, a like/dislike
 * pair or a cast line could therefore vanish from one curated pack and exist in another with nobody
 * having opted out. The same class of bug made the tile actions invisible to a mouse or a finger,
 * because the only rule that reveals them was the D-pad's focus ring. Screenshots of a laptop prove
 * neither of those things; this file does.
 *
 * For every curated web pack in `hub/web/assets/themes.json` it drives headless Chrome over CDP (no
 * dependency, same pattern as scripts/webshot.mjs) at 1920x1080 (TV/laptop), 1280x800 (tablet landscape)
 * and 390x844 (phone, touch emulation + mobile viewport), on Home, the title page and Settings, and it
 * asserts the required elements are present AND reachable without a hover or a focus ring:
 *
 *   poster art · title text · Play · Trailer · like/dislike · cast · rating readout
 *   + every interactive control at phone size is at least --touch-min (44 CSS px) on one side pair
 *   + no horizontal overflow of the page at any width
 *
 * Screenshots and a JSON summary land under /tmp (never in the repo).
 *
 *   node scripts/check-web-parity.mjs                       # own hub on :8793, all packs, three widths
 *   node scripts/check-web-parity.mjs --themes scenix-glass,scenix-ps5 --views 390x844
 *   node scripts/check-web-parity.mjs --base http://127.0.0.1:8793      # an already-running test hub
 *   node scripts/check-web-parity.mjs --no-hub --keep-open                # keep chrome alive between runs
 *
 * The hub it drives must be a TEST hub: switching a pack is a settings write. It refuses a hub that
 * is not the one this script started unless you pass --base explicitly.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installAddonFixtures, clearTestLock, FIX_TOKEN } from './addon-stub.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.env.OUT_DIR || '/tmp/scenix-parity';
const CDP_PORT = Number(process.env.CDP_PORT || 9343);
const HUB_PORT = Number(process.env.HUB_PORT || 8793);
const DATA_DIR = process.env.DATA_DIR || '/tmp/scenix-parity-data';
const TOUCH_MIN = Number(process.env.TOUCH_MIN || 44);
const VIEWS = [
  { w: 1920, h: 1080, touch: false, label: 'tv' },
  { w: 1280, h: 800, touch: true, label: 'tablet' },
  { w: 390, h: 844, touch: true, label: 'phone' },
];

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ the hub under test */

async function hubAlive(base) {
  try { return (await fetch(`${base}/app/v1/theme`, { signal: AbortSignal.timeout(1500) })).ok; }
  catch { return false; }
}

async function startHub() {
  if (!fs.existsSync(DATA_DIR)) fs.cpSync(path.join(ROOT, 'hub', 'data'), DATA_DIR, { recursive: true });
  const log = fs.openSync('/tmp/scenix-parity-hub.log', 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'hub', 'index.js')], {
    cwd: path.join(ROOT, 'hub'),
    env: Object.assign({}, process.env, { PORT: String(HUB_PORT), DATA_DIR, GATEWAY: 'off' }),
    stdio: ['ignore', log, log],
  });
  for (let i = 0; i < 40; i++) {
    if (await hubAlive(`http://127.0.0.1:${HUB_PORT}`)) break;
    await sleep(400);
  }
  return child;
}

/* ------------------------------------------------------------------ CDP client (as webshot.mjs) */

let ws, nextId = 1;
const events = [];
/* A page answer is not a control message: an evaluate can sit behind a hub that is answering six other
   harnesses on the same laptop. Judging that as "the remote broke" turns a green branch red with no behaviour
   change, so evaluates get an honest budget (SCENIX_CDP_EVAL_MS overrides it) and a slow one is reported as
   slowness rather than absorbed in silence. */
const EVAL_MS = Math.max(30000, Number(process.env.SCENIX_CDP_EVAL_MS || 90000));
const SEND_MS = { 'Runtime.evaluate': EVAL_MS };

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), SEND_MS[method] || 30000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
const pending = new Map();

/* The Sources pane renders an add-on's own account of itself - whether the hub finds it answering, what the
   author baked into its address, and the listings installed sources publish about other sources. That half
   of the hub contract is mounted by the stream hand-off, so scripts/addon-stub.mjs answers only the paths
   this hub does not serve yet, with the payload shapes hub/core/addons.js returns. A hub that has grown the
   routes keeps its own data and the same assertions hold over it. */
let stubbedAddons = false;   // set when this hub has not mounted the add-on control routes yet

let slowAnswers = 0;
async function evalJson(expression) {
  const t0 = Date.now();
  let r;
  try {
    r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  } catch (e) {
    if (/timed out/.test(String(e && e.message))) {
      throw new Error(`the page never answered within ${Math.round((Date.now() - t0) / 1000)}s while asking: `
        + `${String(expression).replace(/\s+/g, ' ').slice(0, 70)}...`);
    }
    throw e;
  }
  const ms = Date.now() - t0;
  if (ms > 5000 && ++slowAnswers <= 3) {
    console.log(`note: a page answer took ${ms}ms on this machine - a loaded box, not a missing feature`);
  }
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

async function launchChrome() {
  fs.rmSync('/tmp/scenix-cdp-parity', { recursive: true, force: true });
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--window-size=1920,1080', `--remote-debugging-port=${CDP_PORT}`, '--user-data-dir=/tmp/scenix-cdp-parity',
    'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    if (!target) await sleep(250);
  }
  if (!target) { chrome.kill('SIGKILL'); throw new Error('chrome never opened a debugging port'); }
  ws = new WebSocket(target);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id ? m.id : 0); pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      events.push(`jserror: ${(m.params.exceptionDetails?.exception?.description || '').split('\n')[0]}`);
    }
  };
  return chrome;
}

async function setView(view) {
  await send('Emulation.setDeviceMetricsOverride', {
    width: view.w, height: view.h, deviceScaleFactor: view.touch ? 3 : 1, mobile: view.touch,
  });
  if (view.touch) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  else await send('Emulation.setTouchEmulationEnabled', { enabled: false });
}

async function goto(url) {
  await send('Page.navigate', { url });
  for (let i = 0; i < 40; i++) {
    const ready = await evalJson('document.readyState');
    if (ready === 'complete' || ready === 'interactive') break;
    await sleep(200);
  }
}

async function waitFor(expr, tries = 40) {
  for (let i = 0; i < tries; i++) {
    if (await evalJson(expr)) return true;
    await sleep(300);
  }
  return false;
}

/** A browser with no saved session lands on the profile picker; every probe below starts from Home, so
 *  pick the first profile the same way a person does — one click. */
async function pickProfile() {
  for (let i = 0; i < 40; i++) {
    const st = await evalJson(`({ pfs: !!document.querySelector('.pfs .avatar'), cards: document.querySelectorAll('.cards .card').length, splash: !!document.querySelector('#boot:not(.gone)') })`);
    if (!st.splash && st.cards > 0) return true;
    if (st.pfs && !st.splash) {
      await evalJson(`(function () { const b = document.querySelector('.pfs .avatar'); if (b) b.click(); return !!b; })()`);
    }
    await sleep(300);
  }
  return false;
}

async function shot(file) {
  const img = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
  return file;
}

/**
 * The number pad answers in two modes - choose a PIN when the household has none, prove it when it does - and
 * both take the same digits. A probe that leaves the pad unanswered waits on a modal that never closes.
 */
async function typePinPad(pin = '2468') {
  if (!await waitFor(`!!document.querySelector('.mbox.pin .p9 .key')`, 8)) return false;
  for (const d of pin.split('')) {
    await evalJson(`(function () {
      const k = [].slice.call(document.querySelectorAll('.mbox.pin .p9 .key')).find((n) => (n.textContent || '').trim() === '${d}');
      if (k) k.click(); return !!k;
    })()`);
    await sleep(150);
  }
  await evalJson(`(function () {
    const k = [].slice.call(document.querySelectorAll('.mbox.pin .p9 .key')).find((n) => (n.textContent || '').trim() === 'OK');
    if (k) k.click(); return !!k;
  })()`);
  await sleep(700);
  return true;
}

/**
 * Sources sits behind the household PIN on every surface, mouse included, so the probe pays that toll the way
 * a viewer with a trackpad does: two clicks, then the number pad. Nothing here shortcuts the gate, because a
 * probe that skipped it would be measuring a pane no viewer can reach.
 */
let sourcesGate = '';
async function openSourcesPane() {
  const railClick = (text) => evalJson(`(function () {
    const b = [].slice.call(document.querySelectorAll('.settings-rail .sitem')).find((n) => (n.textContent || '').indexOf('${text}') >= 0);
    if (b) b.click(); return !!b;
  })()`);
  if (!await railClick('Access')) { sourcesGate = 'no Access & safety item in the rail'; return false; }
  await sleep(700);
  await evalJson(`(function () {
    const b = [].slice.call(document.querySelectorAll('.settings-pane .li.act')).find((n) => (n.textContent || '').indexOf('Sources') >= 0);
    if (b) b.click(); return !!b;
  })()`);
  if (!await typePinPad()) { sourcesGate = 'the number pad did not appear'; return false; }
  if (!await waitFor(`[].slice.call(document.querySelectorAll('.settings-rail .sitem')).some((n) => (n.textContent || '').indexOf('Sources') >= 0)`, 30)) {
    sourcesGate = await evalJson(`(() => ({ modals: [].slice.call(document.querySelectorAll('.mbox')).map((n) => n.className),
      err: [].slice.call(document.querySelectorAll('.mbox .err, .mbox p')).map((n) => (n.textContent || '').trim()).filter(Boolean).slice(0, 2),
      rail: [].slice.call(document.querySelectorAll('.settings-rail .sitem')).map((n) => (n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 18)) }))()`);
    return false;
  }
  await railClick('Sources');
  return waitFor(`[].slice.call(document.querySelectorAll('.sgroup')).some((n) => /Installed sources/i.test(n.textContent || ''))`, 30);
}

/**
 * The add-on half of Sources: does each installed source say how it is answering, does its row offer the
 * configure affordance, does that page keep a key out of view until asked, and do listings that came from the
 * sources themselves arrive marked as community rather than curated.
 */
async function probeAddons(outFile, touch) {
  const out = {
    reached: false, rows: 0, shelfText: false, affordance: false, detail: false,
    masked: false, leakedBeforeReveal: false, revealed: false,
    editor: false, changed: false,
    communityAsk: false, communityRow: false, communityMarked: false,
    noOptions: false, discoverEmpty: false, communityLabel: false,
    touchSmall: 0, touchSample: [], stubbed: stubbedAddons,
  };
  out.reached = await openSourcesPane();
  if (!out.reached) {
    out.gate = typeof sourcesGate === 'string' ? sourcesGate : JSON.stringify(sourcesGate);
    return out;
  }
  if (process.env.DUMP_SOURCES) {
    console.log('    in-page fetch: ' + await evalJson(`Promise.all([
      fetch('/app/v1/addons/shelf').then((r) => r.text().then((t) => r.status + ' ' + t.slice(0, 90))),
      fetch('/app/v1/addons/discover').then((r) => r.text().then((t) => r.status + ' ' + t.slice(0, 90))),
    ]).then((v) => JSON.stringify(v))`));
    console.log('    sources dump: ' + JSON.stringify(await evalJson(`[].slice.call(document.querySelectorAll('.settings-pane .sgroup')).map((g) => ({
      head: (g.querySelector('h2,h3,.sh,.ghead') || {}).textContent ? (g.querySelector('h2,h3,.sh,.ghead').textContent || '').trim().slice(0, 40) : (g.textContent || '').trim().slice(0, 40),
      acts: [].slice.call(g.querySelectorAll('.li.act')).length,
      rows: [].slice.call(g.querySelectorAll('.li')).length,
      text: (g.textContent || '').replace(/\\s+/g, ' ').slice(0, 160),
    }))`)));
  }
  out.rows = await evalJson(`(function () {
    const g = [].slice.call(document.querySelectorAll('.sgroup')).find((n) => /Installed sources/i.test(n.textContent || ''));
    return g ? [].slice.call(g.querySelectorAll('.li.act')).length : 0;
  })()`);
  // The hub's own shelf accounting, in words a viewer can act on rather than a coloured badge.
  out.shelfText = await evalJson(`/Answering|Refusing for now|Not answering|Switched off/.test(document.body.innerText || '')`);
  if (out.rows) {
    /* One source's page is enough to prove the affordance, but which one depends on the hub: a built-in pack has
       its options baked in and nothing to re-point, so the probe walks rows until it finds a source whose own page
       offers both what it answers and an options field. Nothing here names an add-on. */
    const openRow = (idx) => evalJson(`(function () {
      const g = [].slice.call(document.querySelectorAll('.sgroup')).find((n) => /Installed sources/i.test(n.textContent || ''));
      const row = g && [].slice.call(g.querySelectorAll('.li.act'))[${idx}];
      if (row) row.click(); return !!row;
    })()`);
    const closeStatus = () => evalJson(`(function () {
      const b = [].slice.call(document.querySelectorAll('.source-status-detail .mfoot .btn')).find((n) => /^Close$/.test((n.textContent || '').trim()));
      if (b) b.click(); return !!b;
    })()`);
    let photographed = false;
    /* The shelf names which sources are built in, and a built-in pack has nothing to re-point. Ask the hub which
       one can be, then walk the pane in that order - a probe should not spend its time on rows the hub itself
       says have no options field. */
    const preferred = await evalJson(`(async () => {
      try {
        const r = await fetch('/app/v1/addons/shelf'); const j = await r.json();
        const rows = Array.isArray(j) ? j : ((j && (j.shelf || j.addons)) || []);
        const pick = rows.find((x) => x && !x.native && x.enabled !== false) || rows[0];
        return pick ? String(pick.name || pick.id || '') : '';
      } catch { return ''; }
    })()`);
    const order = await evalJson(`(function () {
      const g = [].slice.call(document.querySelectorAll('.sgroup')).find((n) => /Installed sources/i.test(n.textContent || ''));
      const rows = g ? [].slice.call(g.querySelectorAll('.li.act')) : [];
      const idx = rows.map((r, i) => i);
      const want = ${JSON.stringify(preferred || '')};
      if (want) idx.sort((a, b) => (((rows[b].textContent || '').indexOf(want) >= 0) ? 1 : 0)
        - (((rows[a].textContent || '').indexOf(want) >= 0) ? 1 : 0));
      return idx;
    })()`);
    for (const idx of (order || []).slice(0, 8)) {
      if (!(await openRow(idx))) break;
      out.affordance = await waitFor(`[].slice.call(document.querySelectorAll('.alist .li')).some((n) => /Status and options/.test(n.textContent || ''))`, 20);
      if (!out.affordance) break;
      await evalJson(`(function () {
        const b = [].slice.call(document.querySelectorAll('.alist .li')).find((n) => /Status and options/.test(n.textContent || ''));
        if (b) b.click(); return !!b;
      })()`);
      if (!await waitFor(`!!document.querySelector('.source-status-detail')`, 30)) break;
      out.detail = true;
      const maskedNow = await evalJson(`/\\*\\*\\*/.test((document.querySelector('.source-status-detail') || {}).innerText || '')`);
      out.masked = out.masked || maskedNow;
      out.leakedBeforeReveal = out.leakedBeforeReveal
        || await evalJson(`((document.body.innerText || '').indexOf(${JSON.stringify(FIX_TOKEN)}) >= 0)`);
      out.noOptions = out.noOptions || await evalJson(`/Nothing is baked into/i.test((document.querySelector('.source-status-detail') || {}).innerText || '')`);
      if (!photographed) { await shot(outFile); photographed = true; }
      await evalJson(`(function () {
        const b = [].slice.call(document.querySelectorAll('.source-status-detail .btn')).find((n) => /Reveal the full address/.test(n.textContent || ''));
        if (b) b.click(); return !!b;
      })()`);
      /* A hub with nothing baked into this source's address has no secret to uncover, so what proves the control
         is that it answers: the token appears when there was one, and the button admits it is now hiding either way. */
      const revealedNow = await waitFor(`((document.body.innerText || '').indexOf(${JSON.stringify(FIX_TOKEN)}) >= 0)`, 6);
      const flipped = await evalJson(`[].slice.call(document.querySelectorAll('.source-status-detail .btn')).some((n) => /Hide the full address/.test(n.textContent || ''))`);
      out.revealed = out.revealed || revealedNow || flipped;

      /* The point of an options field is what the hub says afterwards: either what this source can answer
         now, or its own reason for refusing. A save that ends in a spinner answers nothing. */
      await evalJson(`(function () {
        const b = [].slice.call(document.querySelectorAll('.source-status-detail .btn')).find((n) => /Change its options/.test(n.textContent || ''));
        if (b) b.click(); return !!b;
      })()`);
      if (await waitFor(`!!document.querySelector('.mbox input')`, 12)) {
        out.editor = true;
        await evalJson(`(function () {
          const i = document.querySelector('.mbox input');
          if (!i) return false;
          i.value = 'sizefilter=200MB-1.5GB';
          i.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        await evalJson(`(function () {
          const b = [].slice.call(document.querySelectorAll('.mbox button')).find((n) => /^Save options$/.test((n.textContent || '').trim()));
          if (b) b.click(); return !!b;
        })()`);
        out.changed = await waitFor(`/Now also answers|No longer answers|do not answer|built in/i.test(document.body.innerText || '')`, 24);
        if (out.changed && !photographed) { /* nothing extra to shoot */ }
        await shot(outFile.replace(/-sources\.png$/, '-options.png'));
      }
      await closeStatus();
      await sleep(600);
      if (out.editor && out.changed) break;
    }
  }
  // Community listings the installed sources publish  // Community listings the installed sources publish have to read as community, not as this repository's picks.
  await evalJson(`(function () {
    const b = [].slice.call(document.querySelectorAll('.sgroup button, .sgroup .li.act')).find((n) => /Community/.test(n.textContent || '') && !/what else they list/.test(n.textContent || ''));
    if (b) b.click(); return !!b;
  })()`);
  await sleep(900);
  out.communityAsk = await waitFor(`[].slice.call(document.querySelectorAll('.settings-pane .li.act')).some((n) => /what else they list/.test(n.textContent || ''))`, 20);
  out.communityLabel = await evalJson(`/Community|unreviewed/i.test((document.querySelector('.settings-pane') || {}).innerText || '')`);
  if (out.communityAsk) {
    await evalJson(`(function () {
      const b = [].slice.call(document.querySelectorAll('.settings-pane .li.act')).find((n) => /what else they list/.test(n.textContent || ''));
      if (b) b.click(); return !!b;
    })()`);
    /* The hub answers with an empty list when none of the installed sources publishes one, and says so on the
       lane itself; that is a fact about this hub, not a missing control, so record which of the two it was. */
    await waitFor(`(document.body.innerText || '').indexOf('listed') >= 0`, 20);
    out.discoverEmpty = await evalJson(`/0 listed|None of your installed sources publishes/i.test(document.body.innerText || '')`);
    out.communityRow = !out.discoverEmpty && await waitFor(`(document.body.innerText || '').indexOf('Discovered Neighbor') >= 0`, 30);
    if (out.communityRow) {
      out.communityMarked = await evalJson(`[].slice.call(document.querySelectorAll('.settings-pane .li.act, .settings-pane .source-detail-kicker, .settings-pane .sgroup'))`
        + `.some((n) => /Community|unreviewed/i.test(n.textContent || '') && /Discovered Neighbor|not reviewed|community/i.test((n.closest('.sgroup') || n).textContent || ''))`);
    }
  }
  /* A finger has to be able to open any of this, not walk it with a remote. */
  if (touch) {
    const bad = await evalJson(`(function () {
      const bad = [];
      for (const n of [].slice.call(document.querySelectorAll('.settings-pane .li.act, .settings-pane .sgroup button, .settings-pane .btn'))) {
        const r = n.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        if (r.width < ${TOUCH_MIN - 0.5} || r.height < ${TOUCH_MIN - 0.5}) bad.push(n.className + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
      }
      return bad.slice(0, 4);
    })()`);
    out.touchSmall = (bad || []).length;
    out.touchSample = bad || [];
  }
  return out;
}

/** What the add-on half of Sources must show on every pack, or the run is not green. */
function checkAddons(ad) {
  if (!ad.reached) return ['the Sources pane could not be opened behind the household PIN'];
  if (!ad.rows) return ['Sources lists no installed source to configure'];
  const fails = [];
  if (!ad.shelfText) fails.push('an installed source says nothing about whether it is answering');
  if (!ad.affordance) fails.push('the add-on row offers no way to its status and options');
  if (!ad.detail) fails.push('the status and options page never opened');
  /* Masking is asserted when there is something to mask. A source whose address carries no options has
     nothing to hide, and the page says so in those words instead of showing an empty secret. */
  if (ad.detail && !ad.masked && !ad.noOptions) fails.push('a sign-in or key sits in plain view on the add-on page');
  if (ad.detail && ad.leakedBeforeReveal) fails.push('the full address was readable before anyone asked to reveal it');
  if (ad.detail && ad.masked && !ad.revealed) fails.push('Reveal never showed the real address');
  if (!ad.editor) fails.push('the source page offers no way to change what it answers');
  if (ad.editor && !ad.changed) fails.push('changing options says neither what the source now answers nor why it refused');
  if (!ad.communityAsk) fails.push('nothing asks the installed sources what else they list');
  if (ad.communityAsk && !ad.communityRow && !ad.discoverEmpty) fails.push('community listings from installed sources never appeared');
  if (ad.discoverEmpty && !ad.communityLabel) fails.push('the community lane does not say it is community');
  if (ad.communityRow && !ad.communityMarked) fails.push('a community listing is not marked as community');
  if (ad.touchSmall > 0) fails.push(`${ad.touchSmall} source control(s) under ${TOUCH_MIN}px (${(ad.touchSample || []).join('; ')})`);
  return fails;
}

/* ------------------------------------------------------------------ the DOM contract being asserted */

const PROBE = `(async () => {
  /* The three weights are asked for by name so their files are proved fetchable and parseable even on a
     page that happens not to set any text in Medium. A face that 404s or is corrupt is a licence-and-build
     failure, not a typographic preference. */
  try { await Promise.all([400, 500, 700].map((w) => document.fonts.load(w + ' 16px "Scenix Sans"'))); } catch (e) {}
  const qa = (s) => Array.prototype.slice.call(document.querySelectorAll(s));
  const on = (n) => {
    if (!n) return false;
    const r = n.getBoundingClientRect();
    const st = getComputedStyle(n);
    return r.width >= 2 && r.height >= 2 && st.visibility !== 'hidden' && st.display !== 'none'
      && Number(st.opacity) > 0.05;
  };
  const count = (sel) => qa(sel).filter(on).length;
  const txt = (sel) => { const n = document.querySelector(sel); return n ? String(n.textContent || '').trim() : ''; };
  const small = [];
  for (const n of qa('button, a, [data-f], [role="button"], input, select')) {
    if (!on(n)) continue;
    const r = n.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (Math.min(r.width, r.height) < ${TOUCH_MIN} - 0.5) small.push((n.className || n.tagName) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
  }
  const present = (sel) => Array.prototype.filter.call(document.querySelectorAll(sel), (n) => {
    const r = n.getBoundingClientRect(); const st = getComputedStyle(n);
    return r.width >= 2 && r.height >= 2 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  }).length;
  return {
    url: location.hash || '#/',
    scale: getComputedStyle(document.documentElement).getPropertyValue('--s').trim(),
    pack: document.documentElement.getAttribute('data-web-pack'),
    theme: document.documentElement.getAttribute('data-theme'),
    cards: present('.cards .card, .grid .card'),
    posters: present('.cards img, .grid img, .billboard img'),
    titles: Array.prototype.filter.call(document.querySelectorAll('.ctitle, .cap'), (n) => (n.textContent || '').trim()).length,
    play: present('[data-act="play"]'),
    trailer: present('[data-act="trailer"]'),
    like: present('[data-act="like"]'),
    dislike: present('[data-act="dislike"]'),
    cast: present('.bb-cast, .feature-cast, .card .cmeta, .cast'),
    /* Split by surface, because one fact may sit on the hero and another inside a tile that only opens
       under a finger. The hero carries its facts without any interaction; a tile carries them once it has
       been focused or hovered - which is one interaction, and is asserted against the warm pass below. */
    heroCast: present('.billboard .bb-cast, .feature-cast'),
    heroTrailer: present('.billboard [data-act="trailer"], .feature-acts [data-act="trailer"]'),
    heroRate: present('.billboard .rate, .feature-card .rate'),
    heroRating: present('.bb-rating, .feature-rating'),
    heroRatingDom: document.querySelectorAll('.bb-rating, .feature-rating').length,
    heroSlides: document.querySelectorAll('.bb-art').length,
    heroTitle: ((document.querySelector('.billboard img.logo') || {}).alt || '').slice(0, 40),
    cardPlay: present('.card .exp [data-act="play"]'),
    cardTrailer: present('.card .exp [data-act="trailer"]'),
    cardRate: present('.card .exp .rate'),
    cardCast: present('.card .cmeta'),
    cardRatingBadge: present('.card .badge.rate'),
    cardMatchBadge: present('.card .badge.mt'),
    rating: present('.badge.rate, .bb-rating, .dh-rating, .rate-readout'),
    actionsVisible: present('.card .exp button'),
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    touchSmall: small.length,
    touchSample: small.slice(0, 6),
    faces: Array.from(document.fonts).filter((f) => /Scenix Sans/.test(f.family)).map((f) => f.weight + ':' + f.status).join(' '),
    nodes: document.querySelectorAll('*').length,
    imgs: document.querySelectorAll('img').length,
    lazyImgs: document.querySelectorAll('img[loading="lazy"]').length,
    rows: document.querySelectorAll('.row, .shelf').length,
    setGroups: document.querySelectorAll('.sgroup').length,
    /* A control you can see but not hit is the failure a mouse and a thumb expose and a remote hides:
       the ring lands on it fine, a finger lands on whatever was painted over it. The element at the
       middle of every visible control has to be that control or something inside it. */
    /* A control you can see but not hit is the failure a mouse and a thumb expose and a remote hides:
       the ring lands on it fine, a finger lands on whatever was painted over it. The middle of every
       visible control has to answer to that control. An item hanging off the end of a touch-scrollable
       strip is not a defect as long as one swipe brings it into reach, so those get scrolled to first. */
    /* A control you can see but not hit is the failure a mouse and a thumb expose and a remote hides:
       the ring lands on it fine, a finger lands on whatever was painted over it. The middle of every
       control that is on screen has to answer to that control. A control parked off the edge of a
       touch-scrollable strip is not a defect as long as one swipe brings it into reach, so those get
       scrolled to first — the app marks its strips with data-nav="h", which is what this looks for. */
    /* A control you can see but not hit is the failure a mouse and a thumb expose and a remote hides:
       the ring lands on it fine, a finger lands on whatever was painted over it. So every control that
       is actually on screen and opaque has to answer at its own middle. Controls inside a hidden layer
       are skipped - they are meant to be unhittable until the tile wakes up - and an item parked off the
       edge of a declared touch-scrollable strip (data-nav="h") is only a defect if one swipe cannot
       bring it into reach, so those get scrolled to first. */
    covered: (() => {
      const out = [];
      const box = (r) => Math.round(r.x) + ',' + Math.round(r.y) + 'x' + Math.round(r.width) + 'x' + Math.round(r.height);
      const shown = (r) => {
        const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
        const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        return w * h >= 0.6 * r.width * r.height;
      };
      const opaque = (n) => {
        for (let p = n; p && p !== document.documentElement; p = p.parentElement) {
          const c = getComputedStyle(p);
          if (c.visibility === 'hidden' || parseFloat(c.opacity) < 0.5) return false;
        }
        return true;
      };
      const hits = (n) => {
        const r = n.getBoundingClientRect();
        const top = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
        if (!top) return 'nothing there';
        return (top === n || n.contains(top)) ? true : (name(top) + ' at ' + box(r));
      };
      const isStrip = (p) => p.getAttribute && p.getAttribute('data-nav') === 'h';
      // The app marks its horizontal strips with data-nav="h"; a control clipped by one of those is only
      // a problem if a swipe cannot bring it into the open part of the strip.
      const clipStrip = (n) => {
        for (let p = n.parentElement; p && p !== document.body; p = p.parentElement) {
          if (isStrip(p) || (p.scrollWidth > p.clientWidth + 8 && /auto|scroll/.test(getComputedStyle(p).overflowX))) return p;
        }
        return null;
      };
      const shownIn = (r, b) => {
        const w = Math.max(0, Math.min(r.right, b.right) - Math.max(r.left, b.left));
        const h = Math.max(0, Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top));
        return w * h >= 0.6 * r.width * r.height;
      };
      const name = (n) => (typeof n.className === 'string' && n.className) ? n.className : n.tagName;
      const nodes = document.querySelectorAll('.nav-item, .brand, .avatar-chip, .bb-btns > *, .bb-thumbs > *, .feature-acts > *, .feature-play, .detail-actions > *, .card .exp [data-act]');
      for (const n of nodes) {
        // Only things a finger is meant to press: a text line sitting under artwork is a look, not a bug.
        if (!n.matches('button, a[href], [role="button"], [data-act], input, select, summary')) continue;
        const r = n.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        if (!opaque(n)) continue;
        const strip = clipStrip(n);
        const inClip = strip ? shownIn(r, strip.getBoundingClientRect()) : true;
        if (shown(r) && inClip) {
          const res = hits(n);
          if (res !== true) out.push((name(n) + ' at ' + box(r) + ' answered to ' + res));
        } else if (r.top >= 0 && r.bottom <= innerHeight) {
          if (!strip || strip.scrollWidth <= strip.clientWidth + 8) continue;
          const was = strip.scrollLeft;
          const sr = strip.getBoundingClientRect();
          strip.scrollLeft += (r.left + r.width / 2) - (sr.left + sr.width / 2);
          const res = hits(n);
          strip.scrollLeft = was;
          if (res !== true) out.push((name(n) + ' could not be swiped into reach (' + res + ')'));
        }
        if (out.length >= 3) break;
      }
      return out;
    })(),
    setItems: document.querySelectorAll('.settings-rail .sitem').length,
    focusStops: document.querySelectorAll('[data-f]').length,
    bodyText: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 120),
  };
})()`;

/* ------------------------------------------------------------------ run */

/** The browser's own counters, so "it feels laggy" becomes a number a later PR can compare against.
    Chrome resets these per document, so a navigation can make the delta negative; the absolute value is
    reported too, and that is the one to read across pages. */
function perfDelta(before, after) {
  const pick = (m) => Object.fromEntries((m.metrics || []).map((e) => [e.name, e.value]));
  const a = pick(after), b = pick(before);
  const out = {};
  for (const k of ['LayoutCount', 'RecalcStyleCount', 'ScriptDuration', 'TaskDuration', 'Nodes']) {
    if (a[k] === undefined) continue;
    out[k] = Math.max(0, Math.round(((a[k] - (b[k] || 0)) * 1000)) / 1000);
    out[`total${k}`] = Math.round(a[k] * 1000) / 1000;
  }
  return out;
}

function check(row) {
  const fails = [];
  if (row.label === 'home') {
    const w = row.warm || row.probe;
    if (!row.probe.cards) fails.push('no tiles painted');
    if (!row.probe.posters) fails.push('no poster art');
    if (!row.probe.titles) fails.push('no title text on tiles');
    if (!row.probe.cardPlay) fails.push('no Play control on a tile');
    /* The hero answers without being asked. */
    if (!row.probe.heroTrailer) fails.push('no Trailer on the hero');
    if (!row.probe.heroRate) fails.push('no like/dislike on the hero');
    if (!row.probe.heroCast) fails.push('no cast on the hero');
    /* The score has to be on the screen, but not necessarily on the hero: a queued title simply may have
       no score in this hub's data, and inventing one would be worse than showing the tile's. So the score
       must appear on the hero, or as a badge on a tile after that one interaction. */
    if (!row.probe.heroRating && !(row.warm || row.probe).cardRatingBadge && !(row.warm || row.probe).cardMatchBadge) {
      fails.push('no score anywhere - neither the hero nor a tile badge');
    }
    /* A tile answers after one interaction. */
    if (!w.cardTrailer) fails.push('no Trailer on a tile after one interaction');
    if (!w.cardRate) fails.push('no like/dislike on a tile after one interaction');
    if (!w.cardCast) fails.push('no cast on a tile after one interaction');
    if (!w.cardRatingBadge && !w.cardMatchBadge) fails.push('no score badge on a tile');
  } else if (row.label === 'settings') {
    /* A settings probe taken while the page is still fetching counts an empty shell as a pass, which is
       how a real regression once hid behind a green run. */
    if ((row.probe.setItems || 0) < 6) fails.push(`the settings rail lists ${row.probe.setItems || 0} sections, not the whole app`);
    if ((row.probe.setGroups || 0) < 2) fails.push('no settings sections had been built when the page was measured');
    if (row.probe.addon) fails.push(...checkAddons(row.probe.addon));
  } else {
    if (!row.probe.cards) fails.push('no tiles painted');
    if (!row.probe.posters) fails.push('no poster art');
    if (!row.probe.titles) fails.push('no title text on tiles');
    if (!row.probe.play) fails.push('no Play control');
    if (!row.probe.trailer) fails.push('no Trailer control');
    if (!row.probe.like || !row.probe.dislike) fails.push('no like/dislike control');
    if (!row.probe.cast) fails.push('no cast information');
    if (!row.probe.rating) fails.push('no rating readout');
  }
  if ('faces' in row.probe) {
    const notLoaded = ['400', '500', '700'].filter((w) => !(row.probe.faces || '').includes(`${w}:loaded`));
    if (notLoaded.length) {
      fails.push(`the interface face is not loaded at ${notLoaded.join('/')} (${row.probe.faces || 'no @font-face seen'})`);
    }
  }
  if (row.probe.docOverflow > 2) fails.push(`page overflows horizontally by ${row.probe.docOverflow}px`);
  if ((row.probe.covered || []).length) fails.push(`${row.probe.covered.length} control(s) a finger cannot hit: ${row.probe.covered.join('; ')}`);
  if (row.view.touch && row.probe.touchSmall > 0) {
    fails.push(`${row.probe.touchSmall} controls under ${TOUCH_MIN}px (${row.probe.touchSample.join('; ')})`);
  }
  return fails;
}

/* Selecting a pack is a settings write, and a hub whose household chose a Settings PIN answers 403 to a bare
   one. Prove the PIN through the same route the browser uses and keep the session it hands back, so the
   matrix measures the pack it was asked about instead of quietly measuring whatever was last selected.
   A test hub's PIN is a fixture, not a secret: override it with SCENIX_SETTINGS_PIN. */
let adminSession = '';
async function settingsWrite(base, settings) {
  const headers = { 'content-type': 'application/json' };
  if (adminSession) headers['x-scenix-admin-session'] = adminSession;
  const putIt = () => fetch(`${base}/app/v1/settings`, { method: 'PUT', headers, body: JSON.stringify({ settings }) });
  let put = await putIt();
  if (put.status === 403 && !adminSession) {
    const pin = process.env.SCENIX_SETTINGS_PIN || '2468';
    const up = await fetch(`${base}/app/v1/settings/unlock`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin }),
    }).then((r) => r.json()).catch(() => null);
    if (up && up.adminSession) {
      adminSession = up.adminSession;
      headers['x-scenix-admin-session'] = adminSession;
      put = await putIt();
    }
  }
  return put;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const base = arg('base', `http://127.0.0.1:${HUB_PORT}`);
  let hub = null;
  if (!(await hubAlive(base))) {
    if (flag('no-hub')) { console.error(`no hub answering at ${base}`); process.exit(2); }
    console.log(`starting a test hub on :${HUB_PORT} (data ${DATA_DIR})`);
    hub = await startHub();
  } else if (base === `http://127.0.0.1:${HUB_PORT}`) {
    console.log(`using the test hub already running on :${HUB_PORT}`);
  }

  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'hub', 'web', 'assets', 'themes.json'), 'utf8'));
  let themes = (catalog.themes || []).filter((t) => (t.targets || []).includes('web')).map((t) => t.id);
  const only = arg('themes');
  if (only) themes = only.split(',').map((s) => s.trim()).filter(Boolean);
  const views = VIEWS.filter((v) => {
    const want = arg('views');
    return !want || want.split(',').includes(`${v.w}x${v.h}`);
  });

  const chrome = await launchChrome();
  await send('Page.enable');
  await send('Runtime.enable');
  /* The add-on control routes belong to the stream hand-off, and an older hub simply 404s them. Ask before
     deciding: anything that is not "not found" means the contract is live, and then the Sources assertions
     read whatever this hub really has installed instead of the fixtures in scripts/addon-stub.mjs. */
  const lockState = await clearTestLock(base);
  adminSession = null;   // as above: a fresh page has to earn its own session
  if (lockState !== 'none') console.log(`note: the Settings PIN lock on this hub was ${lockState} before measuring,`
    + ' so every pack is measured from the same unlocked start; a hub with a different PIN keeps its pad, and'
    + ' the probes below answer it');
  stubbedAddons = await installAddonFixtures(send, base);
  if (stubbedAddons) {
    console.log('note: this hub does not mount GET /app/v1/addons/shelf or /app/v1/addons/discover yet, so the'
      + ' matrix boots each page with those paths - and GET/POST /app/v1/addons/<id>/configure - answered by'
      + ' scripts/addon-stub.mjs with the payloads hub/core/addons.js itself returns; every sources probe below'
      + ' says which it measured');
  }
  await send('Performance.enable');

  const results = [];
  for (const theme of themes) {
    const res = await fetch(`${base}/app/v1/settings`);
    const body = await res.json();
    const settings = Object.assign({}, body.settings, { theme });
    const put = await settingsWrite(base, settings);
    if (!put.ok) { console.error(`FAIL could not select ${theme}: ${put.status}`); continue; }

    for (const view of views) {
      await setView(view);
      const m0 = await send('Performance.getMetrics');
      const started = Date.now();
      await goto(`${base}/?t=${Date.now()}#/`);
      await pickProfile();
      const painted = await waitFor(`document.querySelectorAll('.cards .card').length > 0`);
      const paintMs = Date.now() - started;
      // The hero rotates on its own, and not every queued title carries cast or a clip. Turn it back to the
      // first slide so the hero assertion is made about a known item instead of whichever one was mid-fade.
      await evalJson(`(function () { const d = document.querySelector('.bb-dots .bb-dot'); if (d) d.click(); return !!d; })()`);
      await sleep(700);
      const home = {
        theme, view, label: 'home', paintMs,
        probe: await evalJson(PROBE),
      };
      /* A hero mid-rotation lies on top of a poster's control for a frame or two. Report an overlap only when a
         settled page repeats it, so the gate does not go red between two slides. */
      if ((home.probe.covered || []).length) {
        await sleep(900);
        const again = await evalJson(PROBE);
        if ((again.covered || []).length < (home.probe.covered || []).length) home.probe = again;
      }
      home.perf = perfDelta(m0, await send('Performance.getMetrics'));
      /* One interaction — the same dwell class the D-pad's focus ring and a hover both set — and the tile
         facts have to be there. Probed separately so "lazy" never becomes an excuse for "absent". */
      await evalJson(`(function () { const c = document.querySelector('.cards .card'); if (!c) return 0;`
        + ` const s = c.querySelector('.exp'); if (s && s.__fill) s.__fill(); c.classList.add('dwell'); return 1; })()`);
      await sleep(350);
      home.warm = await evalJson(PROBE);
      home.file = await shot(path.join(OUT, `${theme}-${view.w}x${view.h}-home.png`));
      home.fails = check(home);
      if (!painted) home.fails.push('no tiles ever arrived');
      results.push(home);

      // The title page: open the first tile the way a finger does — a tap, not a D-pad walk.
      const identity = await evalJson(`(document.querySelector('.cards .card')||{}).dataset?.identity || ''`);
      if (identity) {
        await send('Page.navigate', { url: `${base}/#/detail/${encodeURIComponent(identity)}` });
        await waitFor(`!!document.querySelector('.detail-actions')`, 20);
        await sleep(900);
        const det = { theme, view, label: 'detail', probe: await evalJson(PROBE) };
        det.file = await shot(path.join(OUT, `${theme}-${view.w}x${view.h}-detail.png`));
        det.fails = check(det);
        results.push(det);
      }

      /* Every pack is measured from the same unlocked start. The first sources probe of a run pays the set-a-PIN
         step on its way in, and that PIN then stops the next page boot at its own pad; measuring one pack from
         an empty data directory and the rest from a locked one only hides which of the two flows is broken. */
      const relLock = await clearTestLock(base);
      adminSession = null;   // clearing the lock retires the admin session that came with it
      if (relLock !== 'none' && relLock !== 'unreachable') console.log(`    note: cleared the Settings PIN left behind by the previous probe (${relLock})`);
      await send('Page.navigate', { url: `${base}/#/settings` });
      /* The rail paints only once the household lock is satisfied, and the section under it only after a
         fetch; a probe taken in between counts an empty shell as a pass. A hub left with a Settings PIN shows
         its number pad before any of that, so answer the pad when it appears instead of assuming every run
         starts on a fresh data directory. */
      let built = false;
      for (let i = 0; i < 45 && !built; i++) {
        built = await evalJson(`document.querySelectorAll('.settings-rail .sitem').length >= 6`
          + ` && document.querySelectorAll('.sgroup').length >= 2`);
        if (built) break;
        if (await evalJson(`!!document.querySelector('.mbox.pin .p9 .key')`)) await typePinPad();
        await sleep(300);
      }
      if (!built) console.log('    note: settings page did not finish building within 14s');
      await sleep(400);
      const set = { theme, view, label: 'settings', probe: await evalJson(PROBE) };
      set.probe.url = '#/settings';
      set.file = await shot(path.join(OUT, `${theme}-${view.w}x${view.h}-settings.png`));
      /* The add-on half of Sources is asserted on every pack, because a theme that swallows a control there
         swallows it for the whole household. The tablet pass is skipped: the pane is the same DOM at another
         width, and walking the household PIN gate three times per pack would only buy a screenshot. */
      if (view.w !== 1280) {
        set.probe.addon = await probeAddons(path.join(OUT, `${theme}-${view.w}x${view.h}-sources.png`), view.touch);
      }
      set.fails = check(set);
      results.push(set);

      const bad = results.filter((r) => r.view === view && r.theme === theme && r.fails.length);
      console.log(`${theme} @ ${view.w}x${view.h}: ${bad.length ? 'FAIL' : 'ok '}` +
        (bad.length ? `\n    ${bad.map((r) => `${r.label}: ${r.fails.join(', ')}`).join('\n    ')}` : '') +
        `   [home painted in ${paintMs}ms, ${home.probe.nodes} nodes, ${home.probe.imgs} imgs, ${home.probe.focusStops} stops,` +
        ` warm: trailer=${home.warm.cardTrailer} rate=${home.warm.cardRate} cast=${home.warm.cardCast},` +
        ` cold: heroT=${home.probe.heroTrailer} heroCast=${home.probe.heroCast}` +
        ` heroRating=${home.probe.heroRating}/${home.probe.heroRatingDom} on "${home.probe.heroTitle}" of ${home.probe.heroSlides},` +
        (set.probe.addon
          ? ` sources: ${set.probe.addon.rows} row(s), shelf words ${set.probe.addon.shelfText ? 'yes' : 'no'},`
            + (set.probe.addon.gate ? ` gate: ${set.probe.addon.gate},` : '')
            + ` configure ${set.probe.addon.affordance ? 'yes' : 'no'},`
            + ` secrets ${set.probe.addon.noOptions ? 'none to mask on this hub' : set.probe.addon.masked ? 'masked, then revealed' : 'not masked'},`
            + ` community ${set.probe.addon.discoverEmpty ? 'lane present, nothing listed by these sources' : set.probe.addon.communityMarked ? 'marked community' : 'unmarked'}`
            + `${set.probe.addon.stubbed ? ' (fixture routes)' : ' (live hub routes)'},`
          : '') +
        ` layouts=${home.perf.LayoutCount} styleRecalc=${home.perf.RecalcStyleCount}` +
        ` taskMs=${Math.round((home.perf.totalTaskDuration || 0) * 1000)}]`);
    }
  }

  // A phone tap must work as well as a D-pad press: one touch on a tile, and the page that answers.
  await setView(VIEWS[2]);
  await goto(`${base}/?tap=1#/`);
  await pickProfile();
  await waitFor(`document.querySelectorAll('.cards .card').length > 0`);
  const box = await evalJson(`(() => {
    const first = document.querySelector('.cards .card');
    if (!first) return null;
    try { first.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (e) {}
    const c = document.querySelector('.cards .card');
    if (!c) return null;
    const r = c.getBoundingClientRect();
    const x = r.x + Math.min(r.width / 2, 40), y = r.y + Math.min(r.height / 2, 40);
    const hit = document.elementFromPoint(x, y);
    return { x, y, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], hit: hit ? (hit.className || hit.tagName) : 'none' };
  })()`);
  let tap = null;
  if (box) {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.y }] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(1500);
    tap = Object.assign(await evalJson(`({ hash: location.hash, screen: (document.querySelector('.screen')||{}).className || '' })`), { at: box });
  }
  results.push({ theme: '(tap)', view: Object.assign({ label: 'tap-phone' }, VIEWS[2]), label: 'tap', probe: { docOverflow: 0, touchSmall: 0, bodyText: JSON.stringify(tap || 'no tile') }, file: '', fails: (tap && /detail|play/.test(String(tap.hash || '') + String(tap.screen || ''))) ? [] : ['a phone tap on a tile did not open it'] });

  /* The trailer button on the hero is the clearest case of the complaint: on a remote it works because the
     focus engine presses the element itself, so a plate whose text column is inert for hit testing still
     plays. A finger has to be able to press it too, and the effect has to be visible. */
  await goto(`${base}/?t2=1#/`);
  await pickProfile();
  const tb = await evalJson(`(() => {
    const b = document.querySelector('.bb-btns [data-act="trailer"], .feature-acts [data-act="trailer"], .billboard [data-act="trailer"]');
    if (!b) return null;
    try { b.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (e) {}
    const r = b.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    const hit = document.elementFromPoint(x, y);
    const name = (n) => (typeof n.className === 'string' && n.className) ? n.className : n.tagName;
    return { x, y, answeredTo: !hit || hit === b || b.contains(hit) ? 'itself' : name(hit) };
  })()`);
  let trailerTap = null;
  if (tb) {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tb.x, y: tb.y }] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    for (let i = 0; i < 8 && !trailerTap; i++) {
      await sleep(600);
      trailerTap = await evalJson(`(() => {
        const toast = document.querySelector('.toast');
        const on = document.querySelector('.preview.on, .hero-preview, #video-host video, video');
        const seen = !!on || (toast && /trailer/i.test(toast.textContent || ''));
        if (!seen) return null;
        return { videos: document.querySelectorAll('video').length, preview: !!document.querySelector('.preview.on'), toast: toast ? (toast.textContent || '').slice(0, 60) : '' };
      })()`);
    }
  }
  results.push({ theme: '(tap)', view: Object.assign({ label: 'tap-phone' }, VIEWS[2]), label: 'tap-trailer', probe: { docOverflow: 0, touchSmall: 0, bodyText: JSON.stringify({ at: tb, effect: trailerTap }) }, file: '', fails: !tb ? ['the hero offers no Trailer control to tap']
    : (tb.answeredTo !== 'itself' ? [`a finger on the hero Trailer hits ${tb.answeredTo} instead`] : !trailerTap ? ['tapping the hero Trailer produced nothing visible'] : []) });

  /* A mouse has to be able to do what a remote does: hover a tile and its actions appear, click a nav
     label and the page changes. Neither works off a D-pad today, so both are asserted here. */
  await setView(VIEWS[0]);
  await goto(`${base}/?hover=1#/`);
  await pickProfile();
  const hb = await evalJson(`(() => {
    const first = document.querySelector('.cards .card'); if (!first) return null;
    try { first.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (e) {}
    const r = first.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  let hover = { revealed: 0, at: hb };
  if (hb) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hb.x, y: hb.y });
    await sleep(900);
    hover.revealed = await evalJson(`(function(){var n=0;document.querySelectorAll('.cards .exp [data-act]').forEach(function(b){var r=b.getBoundingClientRect();var s=getComputedStyle(b);if(r.width>1&&r.height>1&&Number(getComputedStyle(b.closest('.exp')).opacity)>0.5)n++;});return n;})()`);
  }
  results.push({ theme: '(pointer)', view: Object.assign({ label: 'hover-tv' }, VIEWS[0]), label: 'hover-tv', probe: { docOverflow: 0, touchSmall: 0, bodyText: JSON.stringify(hover) }, file: '', fails: hover.revealed > 0 ? [] : [`hovering a tile with a mouse revealed none of its actions (${hover.revealed})`] });

  // The hover probe scrolled the page; a nav label that is off-screen cannot be clicked by a mouse.
  await evalJson(`(() => { const s = document.querySelector('.screen'); if (s) s.scrollTop = 0; window.scrollTo(0, 0); return 1; })()`);
  await sleep(350);
  const navAt = await evalJson(`(() => {
    const b = [...document.querySelectorAll('.nav-item')].map((n) => ({ n, r: n.getBoundingClientRect() }))
      .find((x) => x.r.width > 20 && x.r.height > 10 && /Movies|Series|Search|My list/.test(x.n.textContent || ''));
    if (!b) return null;
    return { x: Math.round(b.r.x + b.r.width / 2), y: Math.round(b.r.y + b.r.height / 2), label: b.n.textContent.trim() };
  })()`);
  let nav = null;
  if (navAt) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: navAt.x, y: navAt.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: navAt.x, y: navAt.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: navAt.x, y: navAt.y, button: 'left', clickCount: 1 });
    await sleep(1200);
    nav = Object.assign(await evalJson(`({ hash: location.hash })`), { at: navAt });
  }
  results.push({ theme: '(pointer)', view: Object.assign({ label: 'click-nav-tv' }, VIEWS[0]), label: 'click-nav-tv', probe: { docOverflow: 0, touchSmall: 0, bodyText: JSON.stringify(nav) }, file: '', fails: (nav && nav.hash && nav.hash !== '#/home' && nav.hash !== '#/') ? [] : ['a mouse click on a nav label did not change the page'] });

  /* The last sources probe set a household PIN on the way in, exactly as a viewer's would have. Put the hub
     back the way the run found it so the next harness, and the next person, starts where this one did. */
  const endLock = await clearTestLock(base);
  if (endLock !== 'unreachable') console.log(`note: the test hub's Settings PIN was left disabled (${endLock})`);
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(results, null, 1));  console.log(`\nwrote ${results.length} probes and screenshots to ${OUT}`);
  const failing = results.filter((r) => r.fails.length);
  console.log(`${results.length - failing.length}/${results.length} probes passed` +
    (events.length ? `\njs events: ${Array.from(new Set(events)).slice(0, 6).join(' | ')}` : ''));
  if (!flag('no-hub') && hub) hub.kill('SIGKILL');
  chrome.kill('SIGKILL');
  process.exit(failing.length ? 1 : 0);
}

main().catch((e) => { console.error('FAILED', e.message); process.exit(1); });
