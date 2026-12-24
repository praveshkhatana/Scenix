#!/usr/bin/env node
/*
 * hub/test/addon-rate-limit.mjs — what a 429 buys the refusing host, and for exactly how long.
 *
 * Measured 2026-12-24: opensubtitles-v3.strem.io answers refusals with a live Retry-After countdown
 * (47 s after a short burst, then ~3548 s after a longer one) while core/addons.js threw the header
 * away and re-probed on fixed 3/10-minute windows. The refusal ledger now honors the host's own
 * number, clamped to [30 s, 30 min]; with no number the measured escalation stands unchanged.
 *
 * The clock is moved, not slept: the window math reads Date.now(), so this test replaces it and
 * steps forward. Deterministic, no timing flake.
 *
 *   node hub/test/addon-rate-limit.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

process.env.ADDON_ALLOW_PRIVATE = '1'; // the fake upstream below lives on loopback
const require = createRequire(import.meta.url);
const addons = require('../core/addons.js');
const { get, noteRateLimited, rateLimitedHost } = addons.util;

let failures = 0;
const okSync = (name, fn) => {
  try { fn(); console.log('ok  -', name); } catch (e) { failures += 1; console.error('FAIL-', name, '::', e.message); }
};

const realNow = Date.now.bind(Date);
let fakeNow = realNow();
Date.now = () => fakeNow;
const advance = (ms) => { fakeNow += ms; };

try {
  okSync('a stated Retry-After sets the silence to that many seconds (120 s)', () => {
    noteRateLimited('https://rate-a.example/x.json', 120);
    advance(119_000);
    assert.equal(rateLimitedHost('https://rate-a.example/y.json'), 'rate-a.example', 'still silent at +119 s');
    advance(2_000);
    assert.equal(rateLimitedHost('https://rate-a.example/y.json'), '', 'released just after the stated 120 s');
  });

  okSync('no number: the measured first-refusal window stands (3 min)', () => {
    noteRateLimited('https://rate-b.example/x.json');
    advance(179_000);
    assert.equal(rateLimitedHost('https://rate-b.example/x.json'), 'rate-b.example', 'held at +179 s');
    advance(2_000);
    assert.equal(rateLimitedHost('https://rate-b.example/x.json'), '', 'released just after 3 min');
  });

  okSync('repeat refusal inside a window still escalates to 10 min (old behaviour pinned)', () => {
    noteRateLimited('https://rate-d.example/x.json'); // first: +180 s
    advance(60_000);
    noteRateLimited('https://rate-d.example/x.json'); // refused again while fresh: +600 s from here
    advance(179_000); // +239 s since first note, +179 s since second: still inside the 10-min window
    assert.equal(rateLimitedHost('https://rate-d.example/x.json'), 'rate-d.example');
    advance(422_000); // second note + 601 s
    assert.equal(rateLimitedHost('https://rate-d.example/x.json'), '', 'released just after the escalated window');
  });

  okSync('a tiny Retry-After is clamped up to the 30 s floor', () => {
    noteRateLimited('https://rate-c1.example/x.json', 5);
    advance(29_000);
    assert.equal(rateLimitedHost('https://rate-c1.example/x.json'), 'rate-c1.example', 'floor held at +29 s');
    advance(2_000);
    assert.equal(rateLimitedHost('https://rate-c1.example/x.json'), '');
  });

  okSync('an absurd Retry-After is clamped down to the 30 min ceiling', () => {
    noteRateLimited('https://rate-c2.example/x.json', 86_400);
    advance(1_799_000);
    assert.equal(rateLimitedHost('https://rate-c2.example/x.json'), 'rate-c2.example', 'ceiling held at +29 min 59 s');
    advance(2_000);
    assert.equal(rateLimitedHost('https://rate-c2.example/x.json'), '');
  });

  // Live half: get() must carry the structured fields on the rejection, because the funnel that owns
  // the ledger only sees the error object. Loopback is allowed for this test only (flag set above).
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/limited')) {
      res.writeHead(429, { 'retry-after': '77', 'content-type': 'text/plain' });
      res.end('slow down');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    let err = null;
    try { await get(`http://127.0.0.1:${port}/limited.json`); } catch (e) { err = e; }
    assert.ok(err, 'expected the 429 to reject');
    assert.match(err.message, /addon returned HTTP 429/, 'message shape unchanged for existing readers');
    assert.equal(err.httpStatus, 429);
    assert.equal(err.retryAfterSec, 77);
    const body = await get(`http://127.0.0.1:${port}/open.json`);
    assert.equal(body, '{}', 'the same host answers normally once the door is open');
    console.log('ok  - get() carries httpStatus and retryAfterSec on the error');
  } catch (e) {
    failures += 1;
    console.error('FAIL- get() decoration ::', e.message);
  } finally {
    server.close();
  }
} finally {
  Date.now = realNow;
}

console.log(failures ? `\n${failures} failure(s)` : '\nall rate-limit pins pass');
process.exit(failures ? 1 : 0);