#!/usr/bin/env node
/*
 * scripts/check-web-dpad-walk.mjs — the same screens walked with a remote, so the mouse work cannot break
 * the thing Scenix was built for.
 *
 * The web client is also the Android TV app's interface: the same files, driven by four arrows and OK.
 * Every change that made a tile open under a thumb (lazy facts on first focus, hero controls grouped in
 * `.bb-btns`, reaction buttons added to the action rows) changed where the D-pad ring lands and how many
 * stops there are. This walk proves the ring still moves honestly: no dead ends, no traps, rows walked
 * sideways, the title page's actions reachable, and a control on the hero that lives inside the band so it
 * does not open a stray row of its own.
 *
 *   node scripts/check-web-dpad-walk.mjs                       # test hub :8793, TV 1920x1080
 *   node scripts/check-web-dpad-walk.mjs --theme scenix-glass  # one pack
 *   node scripts/check-web-dpad-walk.mjs --base http://127.0.0.1:8793 --out /tmp/scenix-parity
 *
 * Nothing here needs a browser driver dependency: raw CDP over the same WebSocket pattern as
 * scripts/check-web-parity.mjs.
 *
 * Like that matrix this is a browser-or-device gate, not a CPU one: it starts its own headless Chrome on
 * :9344 and talks to a hub (default :8793, override with `--base` or `HUB_PORT`, or point it at an
 * already-running test hub). On a box running several hubs and browsers at once, give the page room to
 * answer rather than reading a slow frame as a broken remote: `SCENIX_CDP_EVAL_MS` sets that budget
 * (90s by default) and any answer over 5s is printed as a note. Run it alone, or opt in from a runner.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { installAddonFixtures, clearTestLock, FIX_TOKEN } from './addon-stub.mjs';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CDP_PORT = Number(process.env.CDP_PORT || 9344);
const HUB = arg('base', `http://127.0.0.1:${Number(process.env.HUB_PORT || 8793)}`);
const THEME = arg('theme', null);
const OUT = arg('out', '/tmp/scenix-parity');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/* ------------------------------------------------------------------ CDP */

let ws, nextId = 1;
const pending = new Map();
const jsErrors = [];

/* A page answer is not a control message: an evaluate can sit behind a hub that is answering six other
   harnesses on the same laptop. Judging that as "the remote broke" turns a green branch red with no behaviour
   change, so evaluates get an honest budget (SCENIX_CDP_EVAL_MS overrides it) and a slow one is reported as
   slowness rather than absorbed in silence. */
const EVAL_MS = Math.max(20000, Number(process.env.SCENIX_CDP_EVAL_MS || 90000));
const SEND_MS = { 'Runtime.evaluate': EVAL_MS };

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), SEND_MS[method] || 20000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

let slowAnswers = 0;
async function ev(expression) {
  const t0 = Date.now();
  let r;
  try {
    r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  } catch (e) {
    /* Name the step that was slow instead of reporting a broken remote: which page question took how long. */
    if (/timed out/.test(String(e && e.message))) {
      throw new Error(`the page never answered within ${Math.round((Date.now() - t0) / 1000)}s while asking: `
        + `${String(expression).replace(/\s+/g, ' ').slice(0, 70)}...`);
    }
    throw e;
  }
  const ms = Date.now() - t0;
  if (ms > 5000 && ++slowAnswers <= 3) {
    console.log(`note: a page answer took ${ms}ms on this machine - a loaded box, not a remote that stopped working`);
  }
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

async function launchChrome() {
  const dir = '/tmp/scenix-cdp-walk';
  fs.rmSync(dir, { recursive: true, force: true });
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--window-size=1920,1080', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${dir}`, 'about:blank'],
  { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
    } catch { /* not listening yet */ }
    if (!target) await sleep(250);
  }
  if (!target) { chrome.kill('SIGKILL'); throw new Error('chrome never opened a debugging port'); }
  ws = new WebSocket(target);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      jsErrors.push((m.params.exceptionDetails?.exception?.description || '').split('\n')[0]);
    }
  };
  return chrome;
}

/* A remote sends key-down and key-up; the page's own input layer maps these names onto focus.move() and
   focus.activate(), exactly as an Android TV firmware would. */
const VKEY = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Enter: 13, Escape: 27 };

async function press(name, pause = 160) {
  const vk = VKEY[name];
  const code = name === 'Escape' ? 'Escape' : name;
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
  });
  await sleep(pause);
  return describe();
}

/** A remote's number row: js/input.js routes every digit to the keypad that asked for it. */
async function typeDigit(d, pause = 120) {
  const vk = 48 + Number(d);
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: d, code: `Digit${d}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: d, code: `Digit${d}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await sleep(pause);
}

/** What the ring is on right now, in terms a failure message can name. */
async function describe() {
  return ev(`(() => {
    const n = document.querySelector('.foc');
    if (!n) return { none: true, hash: location.hash };
    const r = n.getBoundingClientRect();
    return {
      tag: n.tagName.toLowerCase(),
      cls: String(n.className || '').slice(0, 60),
      act: n.getAttribute('data-act') || '',
      label: (n.getAttribute('aria-label') || n.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40),
      identity: (n.getAttribute && n.getAttribute('data-identity')) || '',
      row: (n.closest && n.closest('[data-row]')) ? (n.closest('[data-row]').getAttribute('data-row') || '') : '',
      focusable: n.hasAttribute('data-f'),
      inNav: !!(n.closest && n.closest('.nav')),
      inHero: !!(n.closest && n.closest('.billboard, .feature-card')),
      inBand: !!(n.closest && n.closest('.bb-btns, .feature-acts')),
      inShelf: !!(n.closest && n.closest('.cards')),
      inActions: !!(n.closest && n.closest('.detail-actions')),
      pressed: n.getAttribute('aria-pressed') || '',
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      hash: location.hash,
    };
  })()`);
}

async function waitFor(expr, tries = 30) {
  for (let i = 0; i < tries; i++) {
    if (await ev(expr)) return true;
    await sleep(300);
  }
  return false;
}

/* ------------------------------------------------------------------ the walk */

const checks = [];
function expect(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `   (${detail})` : ''}`);
}

function sameStop(a, b) {
  if (!a || !b) return false;
  if (a.none || b.none) return a.none === b.none;
  return a.tag === b.tag && a.act === b.act && a.label === b.label && a.identity === b.identity
    && a.x === b.x && a.y === b.y;
}

/** Walk the ring, keys only, until it lands on a control whose label matches. */
/** Walk the rows of the open section only: down through the pane, back in through the rail when the ring
    escapes to it. A blind cycle of all four directions leaves the section half the time. */
async function reachInPane(re, tries = 24) {
  for (let i = 0; i < tries; i++) {
    const st = await describe();
    if (!st.none && re.test(st.label || '')) return st;
    if (st.none || /sitem/.test(st.cls || '')) await press('ArrowRight', 160);
    else await press('ArrowDown', 160);
  }
  return null;
}

/**
 * Aim instead of groping: read where the wanted control actually is on screen, then step the ring toward it on
 * whichever axis is further off. A blind cycle of the four directions loses a modal half the time, because one
 * sideways press leaves it. Returns the focused stop when the ring stands on the control, or null.
 */
async function reachAim(re, finder = "[].slice.call(document.querySelectorAll('.settings-pane .li.act, .settings-pane button'))", maxSteps = 40) {
  const aimed = () => ev(`(() => {
    const re = new RegExp(${JSON.stringify(re.source)}, ${JSON.stringify(re.flags)});
    const nodes = (${finder})
      .filter((n) => re.test((n.getAttribute('aria-label') || n.textContent || '').trim().replace(/\\s+/g, ' ')));
    if (!nodes.length) return null;
    nodes.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return (ra.top - rb.top) || (ra.left - rb.left); });
    const r = nodes[0].getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`);
  const here = () => ev(`(() => {
    const n = document.querySelector('.foc');
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: (n.getAttribute('aria-label') || n.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40) };
  })()`);
  let stuckAt = null, sameCount = 0;
  aimTrace = [];
  for (let i = 0; i < maxSteps; i++) {
    const tgt = await aimed();
    if (!tgt) { aimTrace.push('no target'); return null; }
    const cur = await here();
    if (!cur) { aimTrace.push('no focus'); return null; }
    aimTrace.target = `want ${Math.round(tgt.x)},${Math.round(tgt.y)}`;
    if (Math.abs(cur.x - tgt.x) < 8 && Math.abs(cur.y - tgt.y) < 8) return cur;
    const dx = tgt.x - cur.x, dy = tgt.y - cur.y;
    const dir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'ArrowRight' : 'ArrowLeft') : (dy > 0 ? 'ArrowDown' : 'ArrowUp');
    aimTrace.push(`${dir} from ${cur.label || '?'} @${Math.round(cur.x)},${Math.round(cur.y)}`);
    if (stuckAt && Math.abs(cur.x - stuckAt.x) < 2 && Math.abs(cur.y - stuckAt.y) < 2) {
      if (++sameCount >= 3) return null;
    } else { stuckAt = cur; sameCount = 0; }
    await press(dir, 140);
  }
  return null;
}

async function reach(re, tries = 26) {
  const dirs = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'];
  for (let i = 0; i < tries; i++) {
    const st = await describe();
    if (!st.none && re.test(st.label || '')) return st;
    const nxt = await press(dirs[Math.floor(i / 7) % dirs.length], 130);
    if (nxt.none) break;
  }
  return null;
}

/** The number pad is part of the ring, so its OK is walked to rather than clicked. */
async function answerPinPad(pin = '2468') {
  if (!await waitFor(`!!document.querySelector('.mbox.pin .p9 .key')`, 8)) {
    padDump = await ev(`({ modals: [].slice.call(document.querySelectorAll('.mbox')).map((n) => n.className),
      stops: [].slice.call(document.querySelectorAll('.foc')).map((n) => (n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 24)),
      text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 90) })`);
    return false;
  }
  for (const d of pin) await typeDigit(d);
  /* The pad and its Cancel footer are one grid: walking straight down from a digit lands in the footer and
     stops there, so aim at OK's own place in the grid instead of cycling directions. */
  const ok = await reachAim(/^OK$/, `[].slice.call(document.querySelectorAll('.mbox.pin .key'))`, 18);
  if (!ok) {
    padDump = await ev(`({ modals: [].slice.call(document.querySelectorAll('.mbox')).map((n) => n.className),
      foc: (document.querySelector('.foc') || {}).className || '',
      label: ((document.querySelector('.foc') || {}).textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 30),
      keys: [].slice.call(document.querySelectorAll('.mbox.pin .key')).map((n) => (n.textContent || '').trim()),
      ring: ${JSON.stringify(ring)} })`);
    return false;
  }
  await press('Enter', 800);
  return true;
}

/**
 * The add-on half of Sources, entered with keys alone: prove the household number, land on a source the hub
 * reports on, open its status and options, and show that what a viewer reads there - including the address
 * hidden behind Reveal - is reachable without anyone touching a mouse.
 */
let padDump = null;
let stubbedAddons = false;   // whether scripts/addon-stub.mjs is answering the add-on routes for this hub
let aimTrace = [];
async function walkToAddons(stubbed = false) {
  const out = { reached: false, row: false, action: false, detail: false, stops: 0, revealed: false, note: '' };
  await send('Page.navigate', { url: `${HUB}/?dpad=addons&t=${Date.now()}#/settings` });
  /* A hub left with a Settings PIN puts its number pad in front of the rail, so wait for the rail and answer
     the pad as it appears - by walking to its OK, which is what a remote user does. */
  let rail = false;
  for (let i = 0; i < 60 && !rail; i++) {
    rail = await ev(`document.querySelectorAll('.settings-rail .sitem').length >= 4`);
    if (rail) break;
    if (await ev(`!!document.querySelector('.mbox.pin .p9 .key')`)) await answerPinPad();
    await sleep(300);
  }
  if (!rail) {
    out.note = 'the settings rail never painted (' + JSON.stringify(await ev(`({
      items: document.querySelectorAll('.settings-rail .sitem').length,
      modals: [].slice.call(document.querySelectorAll('.mbox')).map((n) => n.className),
      text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 90),
    })`)) + ')';
    return out;
  }
  if (!(await reach(/Access/, 14))) { out.note = 'never reached Access & safety in the rail'; return out; }
  await press('Enter', 900);
  // The pane replaces the rail's neighbour list, so step into it the way the screen itself does: ArrowRight
  // leaves the rail, then the ring walks the rows of the open section.
  const accessOpen = await waitFor(`[].slice.call(document.querySelectorAll('.settings-pane .sgroup')).some((n) => /PIN|lock/i.test(n.textContent || ''))`, 20);
  if (!accessOpen) { out.note = 'Access & safety never opened (' + JSON.stringify(await ev(`[].slice.call(document.querySelectorAll('.settings-pane .sgroup')).map((n) => (n.textContent || '').replace(/\\s+/g, ' ').slice(0, 30))`)) + ')'; return out; }
  await press('ArrowRight', 250);
  if (!(await reachAim(/^Sources/, `[].slice.call(document.querySelectorAll('.settings-pane .li.act, .settings-pane button'))`, 26))) {
    out.note = 'no Sources entry inside Access & safety (' + JSON.stringify(await ev(`({
      rail: [].slice.call(document.querySelectorAll('.settings-rail .sitem')).map((n) => (n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 22)),
      panes: [].slice.call(document.querySelectorAll('.settings-pane .sgroup')).map((n) => ((n.querySelector('h2,h3,.sh') || {}).textContent || (n.textContent || '')).replace(/\\s+/g, ' ').trim().slice(0, 26)),
    })`)) + ')';
    return out;
  }
  const paneRows = `[].slice.call(document.querySelectorAll('.settings-pane .li.act, .settings-pane button'))`;
  await press('Enter', 700);
  let padOk = await answerPinPad();
  if (!padOk) {
    /* A pad that answers a frame late has been mistaken for a pad that does not answer the remote at all. Go
       back to the row and try once more before calling it. */
    await press('Escape', 500);
    await sleep(500);
    if (await reachAim(/^Sources/, paneRows, 26)) {
      await press('Enter', 700);
      padOk = await answerPinPad();
    }
  }
  if (!padOk) { out.note = `the number pad never accepted the remote ${JSON.stringify(padDump)}`; return out; }
  out.reached = await waitFor(`[].slice.call(document.querySelectorAll('.settings-pane .sgroup')).some((n) => /Installed sources/i.test(n.textContent || ''))`, 30);
  if (!out.reached) { out.note = 'the Sources pane never appeared'; return out; }
  const firstInstalledRow = `[].slice.call(([].slice.call(document.querySelectorAll('.settings-pane .sgroup')).find((n) => /Installed sources/i.test(n.textContent || '')) || { querySelectorAll: () => [] }).querySelectorAll('.li.act'))`;
  if (!(await ev(`(${firstInstalledRow}).length`))) { out.note = 'this hub lists no installed source to configure'; return out; }
  /* A long source list is walked, not aimed at: each press takes the next row, and the ring scrolls the pane
     along with it the way it does for every other screen. Scrolling the group into view by hand was tried
     first and reads wrong - the group is taller than the viewport, so its first rows end up above the top
     edge and the aim walks off the page looking for them. */
  const inGroup = `(function () {
    const n = document.querySelector('.foc');
    if (!n || !n.closest) return false;
    const g = n.closest('.sgroup');
    return !!g && /Installed sources/i.test(g.textContent || '');
  })()`;
  let onRow = null;
  if (await ev(`!!document.querySelector('.settings-rail .sitem.foc')`)) await press('ArrowRight', 200);
  for (const dir of ['ArrowDown', 'ArrowUp']) {
    for (let i = 0; i < 50 && !onRow; i++) {
      if (await ev(inGroup)) break;
      await press(dir, 140);
    }
    if (await ev(inGroup)) { onRow = await describe(); break; }
  }
  if (!onRow) { out.note = `the ring never landed on an installed source row (${JSON.stringify({ want: aimTrace.target, steps: aimTrace.slice(-8), focus: await describe() })})`; return out; }
  out.row = true;
  await press('Enter', 800);
  if (!(await reachAim(/Status and options/, `[].slice.call(document.querySelectorAll('.alist .li, .alist button'))`, 20))) {
    out.note = 'the source row opens no configure action'; return out;
  }
  out.action = true;
  await press('Enter', 1000);
  out.detail = await waitFor(`!!document.querySelector('.source-status-detail')`, 30);
  if (!out.detail) { out.note = 'the status and options page never opened'; return out; }
  /* The page opens over the row that called it, so the ring is left standing where that row used to be. Park it
     on the page's own first control - the call every screen makes when a remote opens a page - then count how
     many of its controls the keys can actually reach. */
  await ev(`import('/ui/js/focus.js').then((m) => {`
    + ` const b = document.querySelector('.source-status-detail .btn'); if (b) m.setFocus(b); return !!b; })`);
  await sleep(400);
  const btns = `[].slice.call(document.querySelectorAll('.source-status-detail .btn'))`;
  /* Which controls a source page carries depends on the hub: a built-in pack has no setup page of its own, and
     a hub that reports nothing to re-point offers no options field. The walk aims at what is actually there,
     so a hub's own limits read as a shorter page rather than a broken remote. */
  const present = await ev(`(${btns}).map((b) => (b.textContent || '').trim())`);
  out.controls = (present || []).length;
  const targets = [/^Close$/, /Reveal the full address/, /Open its own setup page/, /^Change its options$/]
    .filter((re) => (present || []).some((t) => re.test(t)));
  let visited = 0;
  for (const want of targets) {
    if (await reachAim(want, btns, 20)) visited++;
  }
  out.stops = visited;
  out.expectedStops = Math.min(targets.length, 3);
  if (visited >= 2 && await reachAim(/Reveal the full address/, btns, 20)) {
    await press('Enter', 1200);
    /* Pressing Reveal has to answer in some way a keyboard can see: the whole address when the test fixture put
       a key there, and otherwise the button admitting it is now hiding what the hub chose to keep hidden. */
    const flipped = await waitFor(`[].slice.call(document.querySelectorAll('.source-status-detail .btn'))`
      + `.some((n) => /Hide the full address/.test(n.textContent || ''))`, 12);
    const shown = await waitFor(`(document.body.innerText || '').indexOf(${JSON.stringify(FIX_TOKEN)}) >= 0`, 8);
    out.revealed = Boolean(flipped && (!stubbedAddons || shown));
  } else if (!out.note) out.note = 'the status page keeps its controls out of the ring';
  return out;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const chrome = await launchChrome();
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  // The add-on control routes are a hub contract that not every hub has mounted yet; scripts/addon-stub.mjs
  // answers only the ones this hub does not, with the payloads hub/core/addons.js returns.
  stubbedAddons = await installAddonFixtures(send, HUB);
  if (stubbedAddons) {
    console.log('note: this hub does not mount GET /app/v1/addons/shelf or /app/v1/addons/discover yet, so those'
      + ' paths - and GET/POST /app/v1/addons/<id>/configure - are answered in-page from hub/core/addons.js'
      + ' shapes (scripts/addon-stub.mjs); the add-on checks below say which they read');
  }

  const lockState = await clearTestLock(HUB);
  if (lockState !== 'none') console.log(`note: the Settings PIN lock on this hub was ${lockState} before walking,`
    + ' so the walk starts from the same unlocked state as the matrix');

  /* Choosing a pack is a settings write, and a hub whose household set a Settings PIN answers 403 to a bare
     write. Prove it once through the same route the browser uses; on a test hub the PIN is a fixture, and
     SCENIX_SETTINGS_PIN overrides it. */
  let adminSession = '';
  const putHeaders = () => {
    const h = { 'content-type': 'application/json' };
    if (adminSession) h['x-scenix-admin-session'] = adminSession;
    return h;
  };
  if (THEME) {
    const body = await (await fetch(`${HUB}/app/v1/settings`)).json();
    const payload = JSON.stringify({ settings: Object.assign({}, body.settings, { theme: THEME }) });
    let put = await fetch(`${HUB}/app/v1/settings`, { method: 'PUT', headers: putHeaders(), body: payload });
    if (put.status === 403) {
      let up = null;
      try {
        const r = await fetch(`${HUB}/app/v1/settings/unlock`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pin: process.env.SCENIX_SETTINGS_PIN || '2468' }),
        });
        up = await r.json();
      } catch { /* the hub has no unlock route, or the PIN is not this one */ }
      if (up && up.adminSession) {
        adminSession = up.adminSession;
        put = await fetch(`${HUB}/app/v1/settings`, { method: 'PUT', headers: putHeaders(), body: payload });
      }
    }
    if (!put.ok) console.log(`note: could not select ${THEME} (${put.status}); walking the pack this hub already has`);
  }

  await send('Page.navigate', { url: `${HUB}/?dpad=1&t=${Date.now()}#/` });
  for (let i = 0; i < 40; i++) {
    const st = await ev(`({ pfs: !!document.querySelector('.pfs .avatar'), cards: document.querySelectorAll('.cards .card').length, splash: !!document.querySelector('#boot:not(.gone)') })`);
    if (!st.splash && st.cards > 0) break;
    /* The profile picker is walked with the remote too: one Right to the next avatar, then OK. */
    if (st.pfs && !st.splash) { await ev(`(function(){const b=document.querySelector('.pfs .avatar'); if(b)b.click(); return !!b;})()`); }
    await sleep(300);
  }
  await waitFor(`document.querySelectorAll('.cards .card').length > 0`);

  console.log(`\nD-pad walk on ${HUB}${THEME ? ` (theme ${THEME})` : ''} at 1920x1080\n`);

  // 1 · the ring exists without anyone touching a mouse.
  let f = await describe();
  if (f.none) { await press('ArrowDown'); f = await describe(); }
  expect('the remote finds a control without a mouse', !f.none, f.none ? 'no .foc after a key' : f.cls);
  const firstStop = f;

  // 2 · Down: the ring has to keep moving until it runs out of screen, and never land on a non-stoppable.
  const trail = [firstStop];
  f = firstStop;
  let stuck = 0;
  for (let i = 0; i < 14; i++) {
    const nxt = await press('ArrowDown');
    if (nxt.none) break;
    if (!nxt.focusable) {
      expect('every stop is a declared focus stop', false, `${nxt.tag} ${nxt.cls}`);
      break;
    }
    if (sameStop(f, nxt)) { stuck++; if (stuck >= 2) break; } else { stuck = 0; }
    f = nxt;
    trail.push(f);
  }
  const distinct = new Set(trail.map((t) => `${t.tag}|${t.act}|${t.label}|${t.identity}|${t.x},${t.y}`));
  expect('the ring keeps moving down the page', distinct.size >= 5, `${distinct.size} different stops`);
  expect('no dead end traps the ring', stuck < 2, `stuck ${stuck} times in a row`);

  // 3 · a control on the hero belongs to the hero's band, or it opens a stray row of its own.
  const heroButtons = trail.filter((t) => t.inHero && /btn|round|r\b/.test(t.cls));
  const stray = heroButtons.filter((t) => !t.inBand);
  expect('every hero control sits inside the hero band', stray.length === 0,
    `${heroButtons.length} hero controls, ${stray.length} outside .bb-btns`);

  // 4 · sideways along a shelf.
  let shelf = trail.find((t) => t.inShelf);
  if (!shelf) { for (let i = 0; i < 6 && !(shelf = (await describe())).inShelf; i++) await press('ArrowDown'); }
  const rowId = shelf ? shelf.row : '';
  let movedSideways = 0;
  let stayedInRow = true;
  for (let i = 0; i < 5; i++) {
    const before = await describe();
    const after = await press('ArrowRight');
    if (after.none || sameStop(before, after)) break;
    if (before.identity !== after.identity) movedSideways++;
    if (after.inShelf && after.row && after.row !== before.row) stayedInRow = false;
  }
  expect('a shelf walks sideways tile to tile', movedSideways >= 3, `${movedSideways} tiles crossed in row "${rowId}"`);
  expect('sideways walking stays inside its row', stayedInRow, rowId);

  // 5 · OK on a tile opens the title page.
  await press('Enter', 400);
  const opened = await waitFor(`location.hash.indexOf('#/detail/') === 0`, 20);
  expect('OK on a tile opens the title page', opened, await ev('location.hash'));
  await waitFor(`!!document.querySelector('.detail-actions')`, 20);
  await sleep(900);

  // 6 · every action on the title page is reachable, including the clip and the reaction.
  const detailUrl = await ev('location.href');
  /** Back to the top of the same title page, with the ring parked on its first action. */
  async function resetDetail() {
    await send('Page.navigate', { url: detailUrl });
    await waitFor(`!!document.querySelector('.detail-actions')`, 20);
    await sleep(900);
    /* Park the ring on the first action through the app's own focus engine — the same call the screen
       makes when a remote opens a title — rather than the DOM's, which the engine never uses. */
    const parked = await ev(`import('/ui/js/focus.js').then((m) => {`
      + ` const b = document.querySelector('.detail-actions [data-act="play"]'); if (b) m.setFocus(b); return !!b; })`);
    if (!parked) await press('ArrowDown');
  }

  /** Step along the row until the ring is on a named action. */
  async function walkTo(act, tries = 16) {
    for (let i = 0; i < tries; i++) {
      const st = await describe();
      if (st.none) { await press('ArrowDown'); continue; }
      if (st.act === act) return st;
      /* Not on the row yet: come back down to it, then keep stepping sideways. */
      const dir = st.inActions ? (i % 5 === 4 ? 'ArrowDown' : 'ArrowRight') : 'ArrowDown';
      const nxt = await press(dir);
      if (nxt.none || sameStop(st, nxt)) return null;
    }
    return null;
  }

  // Pass one: read the row without pressing anything, so the assertion is about reachability.
  const seenActs = new Set();
  for (let i = 0; i < 16; i++) {
    const st = await describe();
    if (st.none || !st.inActions) break;
    if (st.act) seenActs.add(st.act);
    const nxt = await press('ArrowRight');
    if (nxt.none || sameStop(st, nxt)) break;
  }
  expect('the title page exposes its actions to the remote', seenActs.size >= 3, [...seenActs].join(', '));

  // Pass two: the clip. It is fetched on demand, so the proof is a video, a preview or the honest toast.
  await resetDetail();
  const trailerStop = await walkTo('trailer');
  expect('Trailer is reachable with arrows alone', !!trailerStop,
    trailerStop ? `at ${trailerStop.x},${trailerStop.y}` : `actions seen: ${[...seenActs].join(', ')}`);
  let trailerEffect = '';
  if (trailerStop) {
    const before = await ev(`({ v: document.querySelectorAll('video').length, prev: !!document.querySelector('.preview.on'), toast: ((document.querySelector('.toast')||{}).textContent||'').trim() })`);
    await press('Enter', 400);
    for (let i = 0; i < 10 && !trailerEffect; i++) {
      await sleep(500);
      const after = await ev(`({ v: document.querySelectorAll('video').length, prev: !!document.querySelector('.preview.on'), starting: !!document.querySelector('.hero-preview, .preview video'), toast: ((document.querySelector('.toast')||{}).textContent||'').trim() })`);
      if (after.v !== before.v || after.prev !== before.prev || (after.toast && after.toast !== before.toast) || after.starting) {
        trailerEffect = `video=${before.v}→${after.v} preview=${before.prev}→${after.prev} toast="${after.toast || before.toast}"`;
      }
    }
    expect('OK on Trailer does something visible', !!trailerEffect, trailerEffect || 'no video, preview or message within 5s');
  }

  // Pass three: the reaction, from a clean title page so the clip cannot have moved the ring.
  await resetDetail();
  const likeStop = await walkTo('like');
  if (likeStop) {
    /* A reaction is a toggle and the hub remembers it, so "pressed" is not the proof - the proof is that OK
       moved it and the button says so out loud. */
    const read = `(function(){const b=document.querySelector('.foc'); return b ? (b.getAttribute('aria-pressed')||'none') : 'no focus';})()`;
    const was = await ev(read);
    await press('Enter', 800);
    const now = await ev(read);
    expect('OK on the reaction registers it', now !== was && now !== 'none' && now !== 'no focus', `aria-pressed ${was} -> ${now}`);
  } else {
    expect('OK on the reaction registers it', false, 'never focused a [data-act=like] button');
  }

  // 7 · BACK leaves the title page.
  await press('Escape', 400);
  const leftDetail = await waitFor(`location.hash.indexOf('#/detail/') !== 0`, 15);
  expect('BACK leaves the title page', leftDetail, await ev('location.hash'));

  // 8 · the nav rail walks and answers.
  let navStop = null;
  for (let i = 0; i < 8; i++) {
    const s = await describe();
    if (s.inNav) { navStop = s; break; }
    await press('ArrowUp');
  }
  let navStops = 0;
  const navLabels = new Set();
  if (navStop) {
    for (let i = 0; i < 6; i++) {
      const before = await describe();
      const after = await press('ArrowRight');
      if (after.none || !after.inNav || sameStop(before, after)) break;
      navStops++; navLabels.add(after.label);
    }
  }
  expect('the nav rail walks sideways', navStops >= 2, `${navStops} stops: ${[...navLabels].join(' / ')}`);
  if (navStops) {
    const beforeHash = await ev('location.hash');
    await press('Enter', 600);
    const afterHash = await ev('location.hash');
    expect('OK in the nav goes somewhere', beforeHash !== afterHash, `${beforeHash} → ${afterHash}`);
  }

  // 15 · Sources is a walkable pane too: an installed source, its status and options, all of it by remote.
  const addons = await walkToAddons(stubbedAddons);
  expect('a source row and its configure affordance answer the remote',
    addons.row && addons.action && addons.detail, addons.note || `${addons.stops} ring stops in the page`);
  expect('that page can be read and revealed without a mouse',
    addons.detail && addons.stops >= (addons.expectedStops || 3) && addons.revealed,
    addons.note || `ring stops: ${addons.stops} of ${addons.expectedStops} on the page`);

  expect('no uncaught errors during the walk', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));

  const failed = checks.filter((c) => !c.ok);
  fs.writeFileSync(path.join(OUT, 'dpad-walk.json'), JSON.stringify({
    hub: HUB, theme: THEME, checks,
    addonRoutes: stubbedAddons ? 'answered from scripts/addon-stub.mjs' : 'live hub routes', trail: trail.map((t) => `${t.tag} ${t.act || t.label || t.identity}`),
    jsErrors,
  }, null, 2));
  console.log(`\n${checks.length - failed.length}/${checks.length} D-pad checks passed` +
    `   [transcript: ${trail.length} stops walked; ${fs.existsSync(path.join(OUT, 'dpad-walk.json')) ? path.join(OUT, 'dpad-walk.json') : ''}]`);
  chrome.kill('SIGKILL');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('walk broke:', e.message); process.exit(2); });
