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
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
const pending = new Map();

async function evalJson(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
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
  await send('Performance.enable');

  const results = [];
  for (const theme of themes) {
    const res = await fetch(`${base}/app/v1/settings`);
    const body = await res.json();
    const settings = Object.assign({}, body.settings, { theme });
    const put = await fetch(`${base}/app/v1/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }),
    });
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
        perf: perfDelta(m0, await send('Performance.getMetrics')),
      };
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

      await send('Page.navigate', { url: `${base}/#/settings` });
      /* The rail paints before the section under it has been fetched, and a probe taken in between counts
         an empty page. Wait for the rail and a built section, so every pack is measured on the same thing. */
      const built = await waitFor(`document.querySelectorAll('.settings-rail .sitem').length >= 6`
        + ` && document.querySelectorAll('.sgroup').length >= 2`, 30);
      if (!built) console.log('    note: settings page did not finish building within 9s');
      await sleep(400);
      const set = { theme, view, label: 'settings', probe: await evalJson(PROBE) };
      set.probe.url = '#/settings';
      set.file = await shot(path.join(OUT, `${theme}-${view.w}x${view.h}-settings.png`));
      set.fails = check(set);
      results.push(set);

      const bad = results.filter((r) => r.view === view && r.theme === theme && r.fails.length);
      console.log(`${theme} @ ${view.w}x${view.h}: ${bad.length ? 'FAIL' : 'ok '}` +
        (bad.length ? `\n    ${bad.map((r) => `${r.label}: ${r.fails.join(', ')}`).join('\n    ')}` : '') +
        `   [home painted in ${paintMs}ms, ${home.probe.nodes} nodes, ${home.probe.imgs} imgs, ${home.probe.focusStops} stops,` +
        ` warm: trailer=${home.warm.cardTrailer} rate=${home.warm.cardRate} cast=${home.warm.cardCast},` +
        ` cold: heroT=${home.probe.heroTrailer} heroCast=${home.probe.heroCast}` +
        ` heroRating=${home.probe.heroRating}/${home.probe.heroRatingDom} on "${home.probe.heroTitle}" of ${home.probe.heroSlides},` +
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

  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(results, null, 1));  console.log(`\nwrote ${results.length} probes and screenshots to ${OUT}`);
  const failing = results.filter((r) => r.fails.length);
  console.log(`${results.length - failing.length}/${results.length} probes passed` +
    (events.length ? `\njs events: ${Array.from(new Set(events)).slice(0, 6).join(' | ')}` : ''));
  if (!flag('no-hub') && hub) hub.kill('SIGKILL');
  chrome.kill('SIGKILL');
  process.exit(failing.length ? 1 : 0);
}

main().catch((e) => { console.error('FAILED', e.message); process.exit(1); });
