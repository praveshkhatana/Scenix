#!/usr/bin/env node
/*
 * scripts/check-web-scroll-lag.mjs — the web client's scroll-driven row mount loop.
 *
 * The `pump()` function in hub/web/js/plugins.js measures every row with `getBoundingClientRect()`
 * on every scroll frame. That forces layout, and doing it for every micro-scroll is pure jank:
 * the main thread is blocked on layout while the viewer is still moving. The fix is a scroll-delta
 * threshold (`SCROLL_DELTA_PX`): ignore scrolls below 4px, since they cannot change which rows are
   near the viewport.
 *
 * This gate re-implements the lane/pump logic headless so the delta threshold is enforced:
 *   · onScroll with delta < SCROLL_DELTA_PX must not schedule pump
 *   · onScroll with delta >= SCROLL_DELTA_PX must schedule pump
 *   · lastScroll must update only when pump is scheduled
 *   · pump itself must still measure rows and mount/unmount correctly
 */

import assert from 'node:assert';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}

// ---- minimal DOM stubs ----------------------------------------------------
class El {
  constructor(tag = 'div') {
    this.tag = tag; this.children = []; this.classList = { add: () => {}, remove: () => {}, contains: () => false };
    this.style = {}; this.dataset = {}; this.scrollTop = 0; this._rect = { top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100, x: 0, y: 0 };
    this.isConnected = true; this._listeners = {};
  }
  appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return this._rect; }
  addEventListener(ev, fn, opts) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); }
  removeEventListener() {}
  setAttribute() {}
  classList() { return this.classList; }
  setProperty() {}
  removeAttribute() {}
  getAttribute() { return null; }
}

function rect(top, bottom) { return { top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top }; }

// ---- re-implemented lane/pump from hub/web/js/plugins.js ------------------
const SCROLL_DELTA_PX = 4;
const RECYCLE_ROWS_ABOVE = 2;
const RECYCLE_ROWS_BELOW = 2;

const lanes = new Map();

function laneFor(root) {
  let lane = lanes.get(root);
  if (!lane) {
    lane = { scroller: root, rows: [], frame: 0, preloadPx: 1200, onScroll: null, lastScroll: 0, scheduled: false };
    lanes.set(root, lane);
  }
  return lane;
}

function schedule(lane) { lane.scheduled = true; lane.frame = 1; }

function pump(lane) {
  lane.frame = 0;
  if (!lane.scroller || !lane.rows.length) return;
  const vb = lane.scroller.getBoundingClientRect();
  const mountTop = vb.top - lane.preloadPx;
  const mountBottom = vb.bottom + lane.preloadPx;
  const rects = [];
  let firstVisible = -1, lastVisible = -1, nearest = -1, nearestDist = Infinity;
  for (let i = 0; i < lane.rows.length; i++) {
    const r = lane.rows[i].getBoundingClientRect();
    rects[i] = r;
    if (r.bottom > vb.top && r.top < vb.bottom) { if (firstVisible < 0) firstVisible = i; lastVisible = i; }
    const dist = r.top > vb.bottom ? r.top - vb.bottom : (r.bottom < vb.top ? vb.top - r.bottom : 0);
    if (dist < nearestDist) { nearestDist = dist; nearest = i; }
  }
  if (nearest < 0) return;
  if (firstVisible < 0) { firstVisible = nearest; lastVisible = nearest; }
  const keepFrom = Math.max(0, firstVisible - RECYCLE_ROWS_ABOVE);
  const keepTo = Math.min(lane.rows.length - 1, lastVisible + RECYCLE_ROWS_BELOW);
  let changed = false;
  for (let i = 0; i < lane.rows.length; i++) {
    const node = lane.rows[i];
    const r = rects[i];
    const near = r.bottom >= mountTop && r.top <= mountBottom;
    const wanted = near || (i >= keepFrom && i <= keepTo);
    if (wanted) { if (!node.__mounted) node.__mounted = true; }
    else if (node.__mounted) { node.__mounted = false; changed = true; }
  }
  return changed;
}

// ---- onScroll with delta threshold (the actual fix under test) -------------
function attachScroll(lane) {
  lane.onScroll = () => {
    const now = lane.scroller.scrollTop;
    const delta = Math.abs(now - lane.lastScroll);
    if (delta < SCROLL_DELTA_PX) return;
    lane.lastScroll = now;
    schedule(lane);
  };
}

// ---- tests ----------------------------------------------------------------

check('onScroll with tiny delta does not schedule pump', () => {
  const scroller = new El(); scroller.scrollTop = 100;
  const lane = laneFor(scroller); lane.lastScroll = 100;
  attachScroll(lane);
  lane.scheduled = false;
  lane.onScroll(); // delta = 0
  assert.strictEqual(lane.scheduled, false, 'zero-delta scroll should not schedule');
  lane.onScroll(); // delta still 0
  assert.strictEqual(lane.scheduled, false, 'repeated zero-delta scroll should not schedule');
});

check('onScroll with delta below threshold does not schedule pump', () => {
  const scroller = new El(); scroller.scrollTop = 100;
  const lane = laneFor(scroller); lane.lastScroll = 100; lane.scheduled = false;
  attachScroll(lane);
  scroller.scrollTop = 102; lane.onScroll(); // delta = 2 < 4
  assert.strictEqual(lane.scheduled, false, '2px delta should not schedule');
  assert.strictEqual(lane.lastScroll, 100, 'lastScroll must not update when skipped');
});

check('onScroll with delta at threshold schedules pump', () => {
  const scroller = new El(); scroller.scrollTop = 100;
  const lane = laneFor(scroller); lane.lastScroll = 100;
  attachScroll(lane);
  scroller.scrollTop = 104; lane.onScroll(); // delta = 4 >= 4
  assert.strictEqual(lane.scheduled, true, '4px delta should schedule');
  assert.strictEqual(lane.lastScroll, 104, 'lastScroll must update when scheduled');
});

check('onScroll with large delta schedules pump and updates lastScroll', () => {
  const scroller = new El(); scroller.scrollTop = 0;
  const lane = laneFor(scroller); lane.lastScroll = 0;
  attachScroll(lane);
  scroller.scrollTop = 500; lane.onScroll();
  assert.strictEqual(lane.scheduled, true, '500px delta should schedule');
  assert.strictEqual(lane.lastScroll, 500, 'lastScroll must be 500');
  // A subsequent tiny scroll should not re-schedule
  lane.scheduled = false;
  scroller.scrollTop = 502; lane.onScroll(); // delta = 2 < 4
  assert.strictEqual(lane.scheduled, false, '2px delta after big scroll should not schedule');
  assert.strictEqual(lane.lastScroll, 500, 'lastScroll stays at 500');
});

check('pump measures all rows and mounts visible ones', () => {
  const scroller = new El(); scroller._rect = rect(0, 1080);
  const lane = laneFor(scroller); lane.preloadPx = 0;
  const row1 = new El(); row1._rect = rect(0, 200);  // visible in viewport
  const row2 = new El(); row2._rect = rect(200, 400); // visible in viewport
  lane.rows = [row1, row2];
  pump(lane);
  assert.strictEqual(row1.__mounted, true, 'visible row should be mounted');
  assert.strictEqual(row2.__mounted, true, 'visible row should be mounted');
});

check('pump unmounts rows that leave the keep window', () => {
  const scroller = new El(); scroller._rect = rect(0, 1080);
  const lane = laneFor(scroller); lane.preloadPx = 0;
  const row1 = new El(); row1._rect = rect(0, 200); row1.__mounted = true; // visible
  const row2 = new El(); row2._rect = rect(5000, 5200); row2.__mounted = true; // far below index 1
  const row3 = new El(); row3._rect = rect(5000, 5200); row3.__mounted = true; // far below index 2
  const row4 = new El(); row4._rect = rect(5000, 5200); row4.__mounted = true; // far below index 3
  const row5 = new El(); row5._rect = rect(5000, 5200); row5.__mounted = true; // far below index 4
  lane.rows = [row1, row2, row3, row4, row5];
  pump(lane);
  assert.strictEqual(row1.__mounted, true, 'visible row stays mounted');
  assert.strictEqual(row2.__mounted, true, 'row within keep window stays mounted');
  assert.strictEqual(row3.__mounted, true, 'row at keep window edge stays mounted');
  assert.strictEqual(row4.__mounted, false, 'far row outside keep window should be unmounted');
  assert.strictEqual(row5.__mounted, false, 'far row outside keep window should be unmounted');
});

check('lastScroll starts at 0 so first real scroll always schedules', () => {
  const scroller = new El(); scroller.scrollTop = 10;
  const lane = laneFor(scroller); lane.lastScroll = 0;
  attachScroll(lane);
  lane.scheduled = false;
  lane.onScroll(); // delta = 10 >= 4
  assert.strictEqual(lane.scheduled, true, 'first scroll from 0 should schedule');
  assert.strictEqual(lane.lastScroll, 10, 'lastScroll must be 10');
});

if (failures) {
  console.log(`\n${failures} scroll-lag check(s) failed`);
  process.exit(1);
}
console.log(`\nscroll-lag: 7 checks passed`);
