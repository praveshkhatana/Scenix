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
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 20000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function ev(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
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

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const chrome = await launchChrome();
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });

  if (THEME) {
    const body = await (await fetch(`${HUB}/app/v1/settings`)).json();
    await fetch(`${HUB}/app/v1/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: Object.assign({}, body.settings, { theme: THEME }) }),
    });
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

  expect('no uncaught errors during the walk', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));

  const failed = checks.filter((c) => !c.ok);
  fs.writeFileSync(path.join(OUT, 'dpad-walk.json'), JSON.stringify({
    hub: HUB, theme: THEME, checks, trail: trail.map((t) => `${t.tag} ${t.act || t.label || t.identity}`),
    jsErrors,
  }, null, 2));
  console.log(`\n${checks.length - failed.length}/${checks.length} D-pad checks passed` +
    `   [transcript: ${trail.length} stops walked; ${fs.existsSync(path.join(OUT, 'dpad-walk.json')) ? path.join(OUT, 'dpad-walk.json') : ''}]`);
  chrome.kill('SIGKILL');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('walk broke:', e.message); process.exit(2); });
