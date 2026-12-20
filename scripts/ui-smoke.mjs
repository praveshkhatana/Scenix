#!/usr/bin/env node
/*
 * scripts/ui-smoke.mjs - drive the real hub UI headlessly and assert layout invariants that must never
 * silently regress. Sibling of webshot.mjs: same zero-dependency DevTools session (Node ships a WebSocket
 * client, the machine ships Edge/Chrome), same phone-tier emulation, but this one reports PASS/FAIL and
 * exits non-zero on a broken invariant instead of saving pixels.
 *
 * Why this exists: the player control bar carries a documented arrangement - transport on the left, the
 * clock pinned to the far end of the row ("where the eye finishes the line", screens.css) - that a CSS edit
 * two rooms away can quietly turn back into the old times-under-fullscreen collision. A screenshot catches
 * that only if someone looks; this catches it every run. Today's good behaviour is pinned here so a correct
 * later change cannot reintroduce the defect without failing loudly.
 *
 * Usage:
 *   node scripts/ui-smoke.mjs [--url http://127.0.0.1:8788] [--id imdb:tt37803364] [--boot 4000] [--break]
 *
 * It walks the same road a viewer does - the profile gate, then straight into the player by hash so a flaky
 * catalogue cannot strand the run - and measures the player chrome at a desktop viewport and a phone
 * viewport. --break injects a deliberate overlap and asserts the detector flips to FAIL, proving the guard
 * fires rather than passing vacuously.
 */
import { launchBrowser, sleep } from './lib/cdp-browser.mjs';

// Browser discovery, throwaway profile dirs, random debug ports, spawn flags and the DevTools WebSocket
// session live in scripts/lib/cdp-browser.mjs - the single source webshot.mjs shares with this tool.

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const URL_BASE = opt('url', 'http://127.0.0.1:8788').replace(/\/$/, '');
const FALLBACK_ID = opt('id', 'imdb:tt37803364');
const BOOT = Number(opt('boot', 4000));
const BREAK = argv.includes('--break');

// The in-page probe. Returns a plain object (returnByValue) describing whether the player chrome is healthy
// at the current viewport: mounted, watching, how many controls are visibly laid out, the clock's box, and
// every visible button whose rectangle overlaps the clock's by more than a couple of pixels on both axes.
// Kept as one source of truth so the baseline and the --break measurement cannot drift apart.
const PROBE_JS = `(function(){
  var q = function(s){ return document.querySelector(s); };
  var qa = function(s){ return Array.prototype.slice.call(document.querySelectorAll(s)); };
  var ctrls = q('.ply-controls');
  var tm = q('.ply-controls .ptimes') || q('.ptimes');
  var tr = tm && tm.getBoundingClientRect ? tm.getBoundingClientRect() : null;
  var vis = qa('.ply-controls .pbtns > *').filter(function(e){ return e.offsetParent !== null; });
  var btns = qa('.ply-controls :is(.pbtn,.iconbtn)').filter(function(e){ return e.offsetParent !== null; });
  var ov = [];
  if (tr) {
    btns.forEach(function(e){
      var r = e.getBoundingClientRect();
      var ix = Math.min(r.right, tr.right) - Math.max(r.left, tr.left);
      var iy = Math.min(r.bottom, tr.bottom) - Math.max(r.top, tr.top);
      if (ix > 2 && iy > 2) ov.push(((e.getAttribute('title') || e.className || e.tagName)) + ' [' + Math.round(ix) + 'x' + Math.round(iy) + ']');
    });
  }
  return {
    hash: location.hash,
    watching: document.body.classList.contains('watching'),
    controls: !!ctrls,
    visKids: vis.length,
    visBtns: btns.length,
    timesBox: tr ? [Math.round(tr.left), Math.round(tr.top), Math.round(tr.width), Math.round(tr.height)] : null,
    overlaps: ov,
    vw: window.innerWidth,
    vh: window.innerHeight,
  };
})()`;

// Finds a playable identity from whatever the home shelves rendered, so the run works against any household's
// catalogue rather than one baked-in id. Scans every element's data-* values for an identity-shaped token;
// falls back to --id when the shelves are empty (a catalogue-less hub still gets its chrome measured).
const SCRAPE_ID_JS = `(function(){
  var els = document.querySelectorAll('*');
  for (var i = 0; i < els.length; i++) {
    var d = els[i].dataset;
    for (var k in d) {
      var v = d[k];
      if (typeof v === 'string' && /^(imdb:tt\\d|tt\\d{6,}|pd:|[a-z]+:[A-Za-z0-9_.:-]{3,})/.test(v)) return v;
    }
  }
  return null;
})()`;

// True once the player control bar exists. Deliberately structural, not tied to the `watching` body class:
// that class flips with stream and boot timing (it stayed unset for 10s on an otherwise healthy mount here),
// so gating on it turned an environmental wobble into a test failure. Polled instead of slept-on for the same
// reason - a fixed pause made this identical check pass on one run and fail on the next.
const READINESS_JS = `(function(){return !!document.querySelector('.ply-controls');})()`;

// Poll an in-page boolean until it is true or a deadline passes. Returns whether it ever became true.
async function pollUntil(evaluate, exprSource, opts = {}) {
  const timeoutMs = opts.timeoutMs || 10000;
  const intervalMs = opts.intervalMs || 400;
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await evaluate(exprSource); } catch (e) { v = false; }
    if (v) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(intervalMs);
  }
}

// Thin shim over the shared driver: this tool's contract per tier is a handle exposing evaluate()/close().
// Each call gets its own throwaway profile dir and a random ephemeral debug port from the library.
const launch = (W, H, touch) => launchBrowser({
  url: URL_BASE + '/', width: W, height: H, touch, tag: 'uis-smoke',
});

// One viewport pass: gate -> player -> measure -> decide. Returns { ok, lines, m }.
async function auditTier(tag, W, H, touch) {
  const b = await launch(W, H, touch);
  const lines = [];
  try {
    await sleep(BOOT);
    // Best-effort: clear the profile gate if it is up. Waiting for it (rather than assuming after a fixed
    // pause) stops the run from racing first paint; missing it is harmless because the player invariant below
    // is per-profile, not per-gate.
    const gateUp = await pollUntil(b.evaluate, `!!document.querySelector('button.avatar')`, { timeoutMs: 3000 });
    if (gateUp) {
      await b.evaluate(`(function(){var c=document.querySelector('button.avatar');if(c)c.click();return true;})()`);
      lines.push('cleared profile gate');
    } else {
      lines.push('no gate seen');
    }
    // Pick a playable identity from the live shelves, else the fallback. Navigate by hash so catalogue health
    // is irrelevant to reaching the player chrome.
    let id = await b.evaluate(SCRAPE_ID_JS);
    if (!id) id = FALLBACK_ID;
    lines.push('play id: ' + id);
    const navExpr = `(function(){location.hash='#/play/'+${JSON.stringify(id)};return location.hash;})()`;
    await b.evaluate(navExpr);
    // Wait for the control bar to exist rather than guessing how long routing takes. One re-navigation absorbs
    // the rare case where the route is set before Home finishes assembling and is silently dropped.
    let ready = await pollUntil(b.evaluate, READINESS_JS, { timeoutMs: 8000 });
    if (!ready) { await b.evaluate(navExpr); ready = await pollUntil(b.evaluate, READINESS_JS, { timeoutMs: 8000 }); }
    const m = await b.evaluate(PROBE_JS);
    if (!ready) lines.push('player chrome never mounted');
    // Gate on structure and geometry, not on volatile session state: `watching` and the exact button count move
    // with stream and boot timing, so they are printed as evidence, never asserted.
    const ok = !!(m.controls && m.visBtns >= 5 && m.timesBox && m.timesBox[2] > 0 && m.overlaps.length === 0);
    lines.push(`${tag} ${W}x${H}: controls=${m.controls} watching=${m.watching} visBtns=${m.visBtns} times=[${(m.timesBox||[]).join(',')}] overlaps=${m.overlaps.length ? m.overlaps.join(', ') : 'none'}`);
    let forced = null;
    if (BREAK && tag === 'desktop') {
      // Force the clock onto the left-hand buttons and confirm the very same probe now sees an overlap. A
      // guard that never fails is decoration; this proves it can.
      await b.evaluate(`(function(){var s=document.createElement('style');s.id='__smoke_break';s.textContent='.ply-controls{position:relative!important}.ply-controls .ptimes{position:absolute!important;left:0;top:0;margin:0!important;width:140px;height:100%}';document.head.appendChild(s);return true;})()`);
      await sleep(300);
      forced = await b.evaluate(PROBE_JS);
      lines.push(`forced-overlap recheck: overlaps=${forced.overlaps.length ? forced.overlaps.join(', ') : 'none'}`);
    }
    return { ok, lines, m, forced };
  } finally {
    b.close();
  }
}

let failures = 0;
const desk = await auditTier('desktop', 1440, 900, false);
desk.lines.forEach((l) => console.log(l));
if (!desk.ok) { failures++; console.log('FAIL desktop tier'); } else console.log('PASS desktop tier');
if (BREAK) {
  if (desk.forced && desk.forced.overlaps.length > 0) console.log('PASS break self-test: detector caught the injected overlap');
  else { failures++; console.log('FAIL break self-test: injected overlap was NOT detected'); }
}

const phone = await auditTier('phone', 390, 844, true);
phone.lines.forEach((l) => console.log(l));
if (!phone.ok) { failures++; console.log('FAIL phone tier'); } else console.log('PASS phone tier');

console.log(failures === 0 ? '\nUI-SMOKE: ALL CHECKS PASSED' : `\nUI-SMOKE: ${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
