#!/usr/bin/env node
/*
 * hub/test/play-wait.mjs — pin the play-route wait cover before anyone edits its thresholds or exits.
 *
 * Round 127 added the cover inside the router (app.js) and then lifted it whole into js/play-wait.js so
 * this file can drive it without a page: the router schedules it, the cover decides what "waiting" looks
 * like, and the two halves were only ever verified by probe runs. What is pinned here:
 *
 *   - the threshold constant the router arms against (400ms) is part of the contract;
 *   - install() puts the cover on the stage LAST (paints above the frozen screen), marks the body as
 *     watching, hides the host bar and the rail, and exposes the status line to assistive tech;
 *   - the seconds counter starts silent and only admits whole seconds past one (no "0s" flash);
 *   - retire() is token-keyed and direction-aware: inclusive takes the winner's own cover down with the
 *     render that replaced it, exclusive spares it until the winning attempt finishes or aborts;
 *   - a retired cover fades (ply-wait-out) and leaves the DOM on the next timer, its tick cleared, and
 *     retiring twice never double-fires the removal.
 *
 *   node hub/test/play-wait.mjs
 */

import assert from 'node:assert/strict';
import { createPlayWaitCover, PLAY_WAIT_MS } from '../web/js/play-wait.js';

function fakeEl(tag, props = {}, ...kids) {
  const node = {
    tag,
    children: kids.slice(),
    attrs: {},
    style: {},
    textContent: props.text || '',
    parentNode: null,
    classList: {
      _set: new Set(props.class ? String(props.class).split(/\s+/) : []),
      add(c) { this._set.add(c); },
      contains(c) { return this._set.has(c); },
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
    removeChild(c) { node.children = node.children.filter((x) => x !== c); c.parentNode = null; },
  };
  return node;
}

function makeCover(over = {}) {
  let clock = 1_000_000;
  const stageRoot = fakeEl('div', { id: 'stage' });
  const navStub = { style: {} };
  const seen = { watching: 0, rail: [], ticks: [], laters: [], cleared: [] };
  let nextTimer = 1;
  const realClear = globalThis.clearInterval;
  globalThis.clearInterval = (id) => { seen.cleared.push(id); realClear(id); };
  const cover = createPlayWaitCover({
    el: (tag, props, ...kids) => fakeEl(tag, props, ...kids),
    stage: () => stageRoot,
    markWatching: () => { seen.watching += 1; },
    getNav: () => navStub,
    setRailVisible: (v) => { seen.rail.push(v); },
    now: () => clock,
    schedule: (fn) => { seen.ticks.push(fn); return nextTimer++; },
    later: (fn, ms) => { seen.laters.push({ fn, ms }); },
    ...over,
  });
  return {
    cover, stageRoot, navStub, seen,
    advance: (ms) => { clock += ms; },
    fireTick: () => seen.ticks[seen.ticks.length - 1](),
    fireLaters: () => { for (const l of seen.laters.splice(0)) l.fn(); },
    restore: () => { globalThis.clearInterval = realClear; },
  };
}

// 1. The threshold is contract: the router arms a timer against this exact number.
assert.equal(PLAY_WAIT_MS, 400, 'the play-route wait threshold is 400ms');

// 2. Install lands the cover on the stage, flips the chrome, and announces itself politely.
{
  const h = makeCover();
  const pre = fakeEl('div', { class: 'screen' });
  h.stageRoot.appendChild(pre);
  const node = h.cover.install(7);
  assert.equal(h.stageRoot.children[h.stageRoot.children.length - 1], node, 'the cover paints above everything already on stage');
  assert.ok(node.classList.contains('ply-wait'), 'the cover carries its own class');
  const row = node.children[0];
  const line = row.children[1];
  assert.equal(line.attrs.role, 'status', 'the waiting line is a live region for assistive tech');
  assert.equal(h.seen.watching, 1, 'install marks the body as watching so the player chrome shows');
  assert.equal(h.navStub.style.display, 'none', 'install hides the host bar under the cover');
  assert.deepEqual(h.seen.rail, [false], 'install hides the nav rail exactly once');
  h.restore();
}

// 3. The counter admits whole seconds only: silent at install, "1s" after one full second past.
{
  const h = makeCover();
  const node = h.cover.install(1);
  const line = node.children[0].children[1];
  const secs = line.children[1];
  assert.equal(secs.textContent, '', 'a cover younger than a second says nothing instead of "0s"');
  h.advance(1500);
  h.fireTick();
  assert.equal(secs.textContent, ' 1s', 'one full second in, the counter starts counting honestly');
  h.advance(1000);
  h.fireTick();
  assert.equal(secs.textContent, ' 2s', 'the count keeps pace with the wall clock');
  h.restore();
}

// 4. Inclusive retire takes the winner's own cover down: fade class now, DOM removal on the timer,
//    tick cleared, and a second retire of the same token does nothing.
{
  const h = makeCover();
  const node = h.cover.install(3);
  h.cover.retire(3, true);
  assert.ok(node.classList.contains('ply-wait-out'), 'a retiring cover fades instead of vanishing abruptly');
  assert.deepEqual(h.seen.cleared, [1], 'the retired cover stops ticking');
  assert.equal(h.seen.laters.length, 1, 'removal is scheduled once');
  assert.equal(h.seen.laters[0].ms, 170, 'the fade window matches the CSS transition');
  h.fireLaters();
  assert.equal(h.stageRoot.children.length, 0, 'the faded cover leaves the stage');
  h.cover.retire(3, true);
  assert.equal(h.seen.laters.length, 0, 'retiring an already-retired token schedules no second removal');
  h.restore();
}

// 5. Exclusive retire spares the equal token (the newer attempt still owns its cover) but drops older
//    ones, and retiring a token that never installed is harmless.
{
  const h = makeCover();
  const old = h.cover.install(1);
  const mine = h.cover.install(2);
  h.cover.retire(2, false);
  assert.ok(old.classList.contains('ply-wait-out'), 'an aborted attempt\u2019s cover dies with the attempt');
  assert.ok(!mine.classList.contains('ply-wait-out'), 'the winning attempt keeps its own cover alive');
  assert.equal(h.stageRoot.children.length, 2, 'both covers are still on stage mid-fade');
  const h2 = makeCover();
  h2.cover.retire(4, true);
  assert.equal(h2.seen.laters.length, 0, 'retiring against an empty ledger changes nothing');
  h2.restore();
  h.restore();
}

console.log('play-wait: all characterization cases pass');