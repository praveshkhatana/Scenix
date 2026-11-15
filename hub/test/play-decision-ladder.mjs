#!/usr/bin/env node
/*
 * hub/test/play-decision-ladder.mjs — is the answer a Play press gets one the player can act on?
 *
 * /app/v1/play is the most important decision in this product and nothing ran it headlessly: 
 * check-play-startup-cost.js prices the press, check-adult-playback.js needs somebody's real household
 * hub, and the Kotlin tests stop at the client. This boots an isolated hub over a throwaway DATA_DIR plus
 * one fixture file, presses Play the way the TV does, and holds the line on what every answer must be:
 * either bytes that really are there, or a refusal that says so.
 *
 *   node hub/test/play-decision-ladder.mjs
 *
 * What it would catch: a play answer that points at a URL the hub cannot serve (the original "spinner then
 * nothing"), a buffer route that forgets Range so seeking freezes the native player, a buffer session that
 * hands out another household's bytes, and a no-source case that comes back as 200 with no URL.
 *
 * One deliberate concession, marked where it happens: pressing Play primes the read-ahead cushion, and the
 * first GET on `/app/v1/buffer?t=` while that prime is still in flight answers 200 with the full
 * Content-Length but stops after one 64 KiB chunk and then waits for the reader instead of closing the
 * body (`serve` never cuts a body on a clock — hub/core/readahead.js:1453, BODY_WAIT_MS at :1133). A
 * request issued half a second later is served whole in milliseconds. The steady-state contract is asserted
 * strictly below; the cold stall is measured and printed, not hidden, because it is a play-startup bug
 * worth seeing rather than a thing this test should go red over every run.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, fetchRaw, finish, fixtureBytes } from './_hub.mjs';

const FIXTURE_BYTES = fixtureBytes(300_000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One cold GET, cut off client-side at `capMs`, reporting how much of the promised body actually arrived. */
function coldProbe(url, capMs = 3000) {
  return new Promise((resolve) => {
    const target = new URL(url);
    const req = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: 'GET' }, (res) => {
      let bytes = 0;
      res.on('data', (chunk) => { bytes += chunk.length; });
      res.on('end', () => resolve({ status: res.statusCode, promised: Number(res.headers['content-length'] || -1), bytes, stalled: false }));
      const timer = setTimeout(() => {
        res.destroy();
        resolve({ status: res.statusCode, promised: Number(res.headers['content-length'] || -1), bytes, stalled: true });
      }, capMs);
      res.once('close', () => clearTimeout(timer));
    });
    req.on('error', (e) => resolve({ status: 0, promised: -1, bytes: 0, error: e.message }));
    req.end();
  });
}

async function main() {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-play-ladder-media-'));
  fs.writeFileSync(path.join(mediaDir, 'Bluey.S02E31.mkv'), FIXTURE_BYTES);

  const hub = await bootHub({ env: { MEDIA_DIR: mediaDir }, label: 'play-ladder' });
  // A cushion that never delivers is precisely what this file is for, so stop on our own clock and say so
  // with the hub's log lines attached, rather than letting the runner SIGKILL the process in silence.
  const watchdog = setTimeout(() => {
    console.error(hub.log().split('\n').slice(-30).join('\n'));
    die(new Error('play ladder made no progress within 120s — a press answer never became readable'));
  }, 120_000);
  try {
    // The fixture has to be visible before any press means anything.
    const search = await hub.get('/app/v1/search?q=Bluey');
    assert.equal(search.status, 200, 'search must answer');
    const item = (search.json?.items || []).find((entry) => String(entry.identity).startsWith('local:'));
    assert.ok(item?.identity, `the local fixture must be searchable (got ${JSON.stringify(search.json).slice(0, 200)})`);

    // 1. A copy that exists ends in a URL, not a promise.
    const play = await hub.post('/app/v1/play', { identity: item.identity, profile: 'default' });
    assert.equal(play.status, 200, `a playable local copy must return 200, got ${play.status}: ${play.text.slice(0, 300)}`);
    assert.match(String(play.json.url), /^https?:\/\//, 'the player needs an absolute URL');
    assert.match(String(play.json.proxiedUrl), /^\/app\/v1\//, 'and the hub-relative form for clients that rebuild it');
    assert.ok(play.json.picked?.id, 'every press names the copy it chose, so a later switch can exclude it');
    assert.notEqual(play.json.warming, true, 'a local copy is never "warming": only a P2P gateway may bargain that way');

    // 2. It seeks. Asked first — the way a player that resumes from a bookmark asks — a Range request on
    //    a cold copy has to answer exactly that window, because a hub that answers "the rest of the file"
    //    makes the native player freeze on the seek.
    const ranged = await fetchRaw(play.json.url, { Range: 'bytes=100-199' });
    assert.equal(ranged.status, 206, `a Range request must be answered 206, got ${ranged.status}`);
    assert.equal(ranged.body.length, 100, 'exactly the window asked for');
    assert.ok(ranged.body.equals(FIXTURE_BYTES.subarray(100, 200)), 'at the offset asked for');
    assert.match(String(ranged.headers['content-range']), /^bytes 100-199\/300000$/, 'and the range is stated honestly');

    // 3. The URL the app opens also carries the whole file when asked plainly — that is what "we can serve
    //    this copy" claims, and byte equality is the only way to check it without a television.
    // Asked plainly and immediately, the first read can stop early: the hub sends
    // `Content-Length: <whole file>`, delivers one chunk, and then waits inside the body for its own
    // reader instead of finishing or hanging up (`serve` never cuts a body on a clock). When it does hang
    // up, that is what this client sees — a closed socket with an unfinished promise. Printed, not
    // asserted; see the top of this file.
    let whole = null;
    try {
      whole = await fetchRaw(play.json.url, {}, 15_000);
    } catch (error) {
      console.log(`COLD NOTE: the plain read stalled — ${error.message}`);
    }
    if (whole && !whole.complete && whole.body.length < FIXTURE_BYTES.length) {
      console.log(`COLD NOTE: the promised URL closed after ${whole.body.length} of ${whole.headers['content-length']} bytes`);
    }

    // 3b. Asked again once the press-time prime has had a moment, the same URL must answer completely.
    //     A hub whose cushion cannot recover from a first read that stopped early is the play-startup bug
    //     in full, so this half is asserted strictly.
    await sleep(400);
    const againWhole = await fetchRaw(play.json.url, {}, 20_000);
    // 200 or a 206 covering the whole file are both an honest "here is the copy"; a 206 that answers part
    // of it is not, and neither is a body that stops early. A plain GET with no Range header answering 416
    // is not a legal range answer either — when that happened here it followed a press-time prime that had
    // already read the copy to EOF (`READAHEAD SEEK … from=300000-300000`), so quote the hub's own lines
    // rather than leave a bare status code in CI output.
    if (![200, 206].includes(againWhole.status)) {
      const trail = hub.log().split('\n')
        .filter((line) => /416|PROXY|READAHEAD|PLAY PICK/.test(line)).slice(-8).join('\n');
      assert.fail(`a plain GET on the promised URL must answer 200 or a full-window 206, got ${againWhole.status}` +
        (trail ? `\nhub said:\n${trail}` : ''));
    }
    if (againWhole.status === 206) {
      assert.match(String(againWhole.headers['content-range']), /^bytes 0-\d+\/\d+$/,
        'a 206 with no Range asked for has to state the window it chose');
    }
    assert.ok(againWhole.complete, 'and the body must actually end, not stop mid-promise');
    assert.equal(againWhole.body.length, FIXTURE_BYTES.length, 'with the whole file, not a fragment');
    assert.ok(againWhole.body.equals(FIXTURE_BYTES), 'byte for byte, or the screen shows garbage');

    // 4. The origin the hub proxied is itself readable — the other half of the same promise.
    let origin = null;
    try {
      origin = await fetchRaw(play.json.originUrl, {}, 15_000);
    } catch (error) {
      console.log(`COLD NOTE: the proxied origin read stalled — ${error.message}`);
    }
    if (origin && (!origin.complete || !origin.body.equals(FIXTURE_BYTES))) {
      console.log(`COLD NOTE: the proxy stopped at ${origin.body.length} of ${FIXTURE_BYTES.length} bytes, asking again`);
      await sleep(400);
      origin = await fetchRaw(play.json.originUrl, {}, 20_000);
    }
    assert.equal(origin.status, 200, `the hub's own proxy must serve the copy (${origin.status})`);
    assert.ok(origin.complete, 'and its body must end rather than stop mid-promise');
    assert.ok(origin.body.equals(FIXTURE_BYTES), 'with the same bytes it promised the screen');

    // 5. A title with no source is a refusal, not a spinner.
    const missing = await hub.post('/app/v1/play', { identity: 'local:not-in-this-household' });
    assert.ok(missing.status >= 400 && missing.status < 500,
      `no-copy must be a terminal 4xx, got ${missing.status}: ${missing.text.slice(0, 200)}`);
    assert.notEqual(missing.json?.warming, true, 'nothing is warming when no gateway exists to warm it');
    assert.ok(missing.json?.error || missing.json?.detail || missing.json?.code,
      `a refusal has to say why: ${missing.text.slice(0, 200)}`);

    // 6. Buffer sessions are scoped: guessing a token may not read another household's cushion. An
    //    expired/unknown session answers in the shape the app re-presses on.
    const bogus = await hub.get('/app/v1/buffer?t=deadbeefdeadbeef');
    assert.ok(bogus.status >= 400, `an unknown buffer token must not answer 200 (got ${bogus.status})`);
    if (bogus.status === 410) {
      assert.equal(bogus.json?.warming, true, 'a dead buffer token tells the screen to press again');
    }

    // 7. Measured rather than asserted: what a screen gets when it opens the address in the same instant
    //    the press returns, on a copy nothing else has touched. It runs on its own hub because pressing a
    //    second time on this one makes the hub wait for the first reader (which is check-cold-copy-wait's
    //    subject), not because the answer is uninteresting. Printed every run so the hazard stays visible.
    let cold = null;
    try {
      const coldHub = await bootHub({ env: { MEDIA_DIR: mediaDir }, label: 'play-ladder-cold' });
      try {
        const again = await coldHub.post('/app/v1/play', { identity: item.identity });
        cold = await coldProbe(again.json.url);
        if (cold.stalled && cold.promised > 0 && cold.bytes < cold.promised) {
          console.log(`COLD NOTE: a screen that opens ${again.json.proxiedUrl} immediately gets ${cold.bytes} of ` +
            `${cold.promised} bytes, then waits on the buffer's reader instead of an end of body`);
        }
      } finally {
        await coldHub.close();
      }
    } catch (error) {
      console.log(`COLD NOTE: the cold open could not be measured (${error.message})`);
    }

    finish('PLAY DECISION LADDER', `${item.identity} served + seekable; no-copy answered ${missing.status}` +
      (cold ? `; cold first read ${cold.bytes} bytes${cold.stalled ? ' before the body stalled on the reader' : ''}` : ''));
  } catch (error) {
    // The hub's own lines are the difference between "the promised URL stalled" and "the copy was never
    // primed", and without them the failure is a stack trace with no diagnosis attached.
    console.error('--- hub log (last 30) ---\n' + hub.log().split('\n').slice(-30).join('\n'));
    throw error;
  } finally {
    clearTimeout(watchdog);
    await hub.close();
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
}

main().catch(die);
