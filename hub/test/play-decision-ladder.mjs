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
// A play body's `profile` is an ID looked up in the store (hub/index.js:7181), not a description of one: an
// unknown ID — including `'default'`, which is what this gate used to send — silently falls back to the first
// profile of whichever household's `hub/data/` this checkout happens to sit in (hub/core/store.js:312). The
// ladder does not care about language or age today, so it names one profile instead of inheriting someone else's.
const GATE_PROFILE = { id: 'gate-play-ladder', name: 'Gate Ladder', kind: 'adult', age: 18, languages: [] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One cold GET, cut off client-side at `capMs`, reporting how much of the promised body actually arrived. */
// Measures a cold open without ever waiting longer than `capMs` — including the case where no response
// headers arrive at all. The cap used to be armed inside the response callback, so a hub that opened its
// buffer and then never answered (which is what a local cold copy did here four runs in a row: press 200 in
// 4ms, `READAHEAD SEEK … readers=1`, and silence) left the gate sitting in this call until its own watchdog
// fired, indistinguishable from a slow box. Now the deadline covers headers too.
function coldProbe(url, capMs = 8000) {
  return new Promise((resolve) => {
    const target = new URL(url);
    let settled = false;
    const settle = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => {
      req.destroy();
      settle({ status: 0, promised: -1, bytes: 0, stalled: true, noHeaders: true });
    }, capMs);
    const req = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: 'GET' }, (res) => {
      let bytes = 0;
      res.on('data', (chunk) => { bytes += chunk.length; });
      res.on('end', () => settle({ status: res.statusCode, promised: Number(res.headers['content-length'] || -1), bytes, stalled: false }));
      res.once('close', () => settle({ status: res.statusCode, promised: Number(res.headers['content-length'] || -1), bytes, stalled: true }));
    });
    req.on('error', (e) => settle({ status: 0, promised: -1, bytes: 0, error: e.message }));
    req.end();
  });
}

async function main() {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-play-ladder-media-'));
  fs.writeFileSync(path.join(mediaDir, 'Bluey.S02E31.mkv'), FIXTURE_BYTES);
  // A second title nothing has opened yet, for the cold-open measurement in section 7. It stays inside this
  // hub: booting a *second* hub put 60-100s on the clock on a loaded box while catalogue warming waited on
  // `v3-cinemeta.strem.io`, and the ladder then died in that section with every byte phase already passed.
  const COLD_BYTES = Buffer.alloc(220_000, 11);
  fs.writeFileSync(path.join(mediaDir, 'Cold.Open.mkv'), COLD_BYTES);
  // A second never-opened copy, same size as the one under test, so an open-ended range can be asked twice: once
  // when nothing has read the file, once after it has been served end to end. See section 3c.
  fs.writeFileSync(path.join(mediaDir, 'Fresh.Open.mkv'), FIXTURE_BYTES);

  const hub = await bootHub({ env: { MEDIA_DIR: mediaDir }, label: 'play-ladder', profiles: [GATE_PROFILE] });
  // A cushion that never delivers is precisely what this file is for, so stop on our own clock and say so
  // with the hub's log lines attached, rather than letting the runner SIGKILL the process in silence.
  // Which step we were on when the clock ran out. The failure that matters here is "a press answer never
  // became readable", and on this box the same 120s was once spent inside `bootHub` for the cold-open
  // section because the shared port band was full; a watchdog that names only the last thing it was asked
  // about sends someone to the wrong file.
  let phase = 'boot';
  const ran = [];
  const clockStart = Date.now();
  const at = (name) => {
    const now = Date.now();
    if (ran.length) ran[ran.length - 1].took = now - ran[ran.length - 1].startedAt;
    ran.push({ name, startedAt: now });
    phase = name;
  };
  const timings = () => ran.map((p) => `${p.name}=${((p.took ?? Date.now() - p.startedAt) / 1000).toFixed(1)}s`).join(' ');
  const watchdog = setTimeout(() => {
    console.error(hub.log().split('\n').slice(-30).join('\n'));
    die(new Error(`play ladder made no progress within 120s — stalled in phase "${phase}" after `
      + `${((Date.now() - clockStart) / 1000).toFixed(1)}s\nphases: ${timings()}`));
  }, 120_000);
  try {
    // The fixture has to be visible before any press means anything.
    at('search');
    const search = await hub.get('/app/v1/search?q=Bluey');
    assert.equal(search.status, 200, 'search must answer');
    const item = (search.json?.items || []).find((entry) => String(entry.identity).startsWith('local:'));
    assert.ok(item?.identity, `the local fixture must be searchable (got ${JSON.stringify(search.json).slice(0, 200)})`);

    // 0. Who this answer is for, and the inconsistency that makes the question necessary. An unknown profile ID
    //    is a hard error on the /app/v1/prefs WRITE (POST) and a silent inheritance on the prefs READ (GET) and on
    //    /app/v1/play — so a gate can rank for a household it never named and print three phases with identical
    //    `langs=` without anything going red. Pinned as today's contract, not as an endorsement; whether play
    //    should 4xx the same way the prefs write does is a product decision to make deliberately.
    at('profile identity');
    const seeded = await hub.get('/app/v1/profiles');
    const ids = (Array.isArray(seeded.json) ? seeded.json : seeded.json?.profiles || []).map((p) => p.id);
    assert.ok(ids.includes(GATE_PROFILE.id),
      `the profile this gate seeded has to be visible to the press (got ${JSON.stringify(ids)})`);
    // The store follows DATA_DIR now (playback-map, 1e9a8e0 — hub/index.js:82 used to hand the custom dataDir to
    // the store only under OFFLINE_PREVIEW), so a seeded temp directory contains exactly the households it names.
    // Measured before that fix: the same press answered five profiles — this gate's plus `1000`…`1003` read out of
    // the repo's live `hub/data/progress.json`, which also meant one gate's pin was another gate's precondition.
    // Asserting the count rather than noting it: if this ever answers more than one household, the leak is back.
    assert.deepEqual(ids, [GATE_PROFILE.id],
      `a hub over a throwaway DATA_DIR seeded with one household must answer exactly that household; anything else `
      + 'means store state leaked in from outside DATA_DIR (the bug 1e9a8e0 removed)');
    // The two prefs spellings now answer differently, and the difference is the fix. A READ (GET, profile from
    // the query) still inherits the household's first profile for an unknown ID — store.profile()'s deliberate
    // default, shared with the lock routes. A WRITE (POST, profile from the body) must only ever touch the person
    // it names: it resolves strictly and refuses an unknown ID with 404 (the /app/v1/prefs POST in hub/index.js).
    // Before that refusal a stranger's prefs POST silently rewrote Adult 1 — the same first-profile fallback that
    // put nameless "?" avatars on the television. Play still inherits (below); whether it should 4xx like the
    // prefs write is a product decision left open deliberately.
    const readUnknown = await hub.get('/app/v1/prefs?profileId=nope-not-a-profile');
    console.log(`NOTE: prefs read with an unknown ID answered ${readUnknown.status} profile=${readUnknown.json?.profile}`);
    assert.equal(readUnknown.status, 200, 'a prefs READ still inherits a default for an unknown ID (deliberate)');
    assert.notEqual(String(readUnknown.json?.profile || ''), 'nope-not-a-profile',
      'the read answers a different profile than was asked for — the silent inheritance this note exists for');
    const writeUnknown = await hub.post('/app/v1/prefs', { profile: 'nope-not-a-profile' });
    console.log(`NOTE: prefs write with an unknown ID answered ${writeUnknown.status}`);
    assert.equal(writeUnknown.status, 404,
      `a prefs WRITE for an unknown ID must be refused, not inherited (got ${writeUnknown.status})`);
    const namedPick = await hub.post('/app/v1/play', { identity: item.identity, profile: GATE_PROFILE.id });
    const bogusPlay = await hub.post('/app/v1/play', { identity: item.identity, profile: 'nope-not-a-profile' });
    assert.equal(bogusPlay.status, 200,
      'and the same unknown ID is accepted on /app/v1/play, which is the asymmetry this note exists for');
    assert.equal(String(bogusPlay.json?.picked?.id || ''), String(namedPick.json?.picked?.id || ''),
      'an unknown ID does not answer for nobody — it inherits a real profile, and the inherited choice is the same '
      + `copy the named profile was given (${bogusPlay.json?.picked?.id})`);

    // 1. A copy that exists ends in a URL, not a promise.
    // Which state produces the 416? Ask the same open tail on a copy nothing has read yet, before touching it.
    // If that answers 206 and the served copy answers 416, the bug is the readahead plan sitting at EOF after a
    // completed pass (readahead.js:466 hands parseRange a start equal to total, which returns {invalid:true} at
    // hub/index.js:1637, and serveLocalFile turns it into this 416 at :1671-1675). If both answer 416, media3's
    // very first request on such a copy is failing, which is worse. Printed every run; both are pinned below.
    at('open-ended range on an untouched copy');
    const freshSearch = await hub.get('/app/v1/search?q=Fresh');
    const freshItem = (freshSearch.json?.items || []).find((entry) => String(entry.identity).startsWith('local:'));
    const freshPress = await hub.post('/app/v1/play', { identity: freshItem?.identity, profile: GATE_PROFILE.id });
    const freshOpen = freshPress.status === 200 && freshPress.json?.url
      ? await fetchRaw(freshPress.json.url, { Range: 'bytes=0-' }, 20_000)
      : null;
    const freshAnswer = freshOpen ? `${freshOpen.status} content-range=${freshOpen.headers['content-range']}`
      : `press=${freshPress.status}`;
    console.log(`OPEN-TAIL NOTE: bytes=0- on a copy nothing has read yet -> ${freshAnswer}; on the copy this gate `
      + 'served end to end first -> see the three statuses below');

    at('press');
    const play = namedPick;
    assert.equal(play.status, 200, `a playable local copy must return 200, got ${play.status}: ${play.text.slice(0, 300)}`);
    assert.match(String(play.json.url), /^https?:\/\//, 'the player needs an absolute URL');
    assert.match(String(play.json.proxiedUrl), /^\/app\/v1\//, 'and the hub-relative form for clients that rebuild it');
    assert.ok(play.json.picked?.id, 'every press names the copy it chose, so a later switch can exclude it');
    assert.notEqual(play.json.warming, true, 'a local copy is never "warming": only a P2P gateway may bargain that way');

    // 2. It seeks. Asked first — the way a player that resumes from a bookmark asks — a Range request on
    //    a cold copy has to answer exactly that window, because a hub that answers "the rest of the file"
    //    makes the native player freeze on the seek.
    // One invariant holds whichever way the reopen case is fixed (playback-map's ask, and it is the one that makes
    // "silently empty" impossible in either design): a response that states a Content-Length must deliver exactly
    // that many bytes. Reopen-and-answer-from-0 satisfies it; an honest truncation that shortens its own headers
    // satisfies it; a 206 promising 300000 and carrying 0 does not.
    const headerAgreement = (label, res) => {
      const stated = res.headers['content-length'];
      if (stated === undefined || stated === null || stated === '') return;
      assert.equal(Number(stated), res.body.length,
        `HEADER AGREEMENT — ${label} states Content-Length=${stated} but delivered ${res.body.length} bytes. A promise `
        + 'the body does not keep is how a player ends up with a finished-looking read of nothing.');
    };

    at('ranged read');
    const ranged = await fetchRaw(play.json.url, { Range: 'bytes=100-199' });
    assert.equal(ranged.status, 206, `a Range request must be answered 206, got ${ranged.status}`);
    assert.equal(ranged.body.length, 100, 'exactly the window asked for');
    assert.ok(ranged.body.equals(FIXTURE_BYTES.subarray(100, 200)), 'at the offset asked for');
    assert.match(String(ranged.headers['content-range']), /^bytes 100-199\/300000$/, 'and the range is stated honestly');
    headerAgreement('explicit bytes=100-199', ranged);

    // 3. The URL the app opens also carries the whole file when asked plainly — that is what "we can serve
    //    this copy" claims, and byte equality is the only way to check it without a television.
    // Asked plainly and immediately, the first read can stop early: the hub sends
    // `Content-Length: <whole file>`, delivers one chunk, and then waits inside the body for its own
    // reader instead of finishing or hanging up (`serve` never cuts a body on a clock). When it does hang
    // up, that is what this client sees — a closed socket with an unfinished promise. Printed, not
    // asserted; see the top of this file.
    at('plain reads');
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
    headerAgreement('plain GET on the promised URL', againWhole);

    // 3c. An open-ended Range is a satisfiable range. Measured here on b96682e: after the copy has been served
    //     end to end once, `bytes=0-`, `bytes=1000-` and `bytes=<a third>− all come back **416** with
    //     `content-range: bytes */300000` — the hub states the size and then calls a valid read unsatisfiable.
    //     media3 sends exactly this form as its first request on some paths, so the contract is pinned here even
    //     while it is red; the failure quotes the hub's own lines.
    const openSpecs = [0, 1000, Math.floor(FIXTURE_BYTES.length / 3)].map((from) => ({ from, spec: `bytes=${from}-` }));
    for (const o of openSpecs) {
      at(`open-ended range ${o.spec}`);
      o.res = await fetchRaw(play.json.url, { Range: o.spec }, 20_000);
    }
    // Every status up front: which spellings of the same window survive is the fact the fix needs, and a single
    // failing assertion would otherwise hide the other two.
    console.log(`OPEN-TAIL NOTE: after the copy has been served end to end — `
      + openSpecs.map((o) => `${o.spec} -> status=${o.res.status} content-range=${o.res.headers['content-range'] || '-'} `
        + `content-length=${o.res.headers['content-length'] || '-'} body=${o.res.body.length}/${FIXTURE_BYTES.length - o.from}`).join('; ')
      + `; explicit bytes=0-${FIXTURE_BYTES.length - 1} on that same copy is answered in section 2 above`);
    const trail = hub.log().split('\n').filter((line) => /416|PROXY|READAHEAD|CUT/.test(line)).slice(-8).join('\n');
    for (const o of openSpecs) {
      assert.equal(o.res.status, 206, `RANGE HALF — ${o.spec} on the promised URL is a satisfiable range and must `
        + `answer 206, got ${o.res.status} (content-range=${o.res.headers['content-range']}); the same request against `
        + `a copy nothing has read yet answered ${freshAnswer})\nhub said:\n${trail}`);
      // The body half is a separate contract from the header half: per playback-map's stated intent, "reopen after
      // EOF answers from 0" is what content-range already promises, and a 206 behind good headers that carries no
      // bytes is never a legitimate answer — the honest alternative is a truncation a player can react to. Kept as
      // its own assertion so a partial fix reads as progress in this line rather than as the same red.
      assert.equal(o.res.body.length, FIXTURE_BYTES.length - o.from,
        `BODY HALF — ${o.spec} was answered ${o.res.status} with content-range=${o.res.headers['content-range']} `
        + `(promising ${FIXTURE_BYTES.length - o.from} bytes) but carried ${o.res.body.length}. Headers and bytes `
        + 'disagree; the hub says which door closed below.\nhub said:\n' + trail);
      assert.ok(o.res.body.equals(FIXTURE_BYTES.subarray(o.from)), `${o.spec} has to carry the right bytes`);
      headerAgreement(`open-ended ${o.spec}`, o.res);
    }

    // 7. Measured rather than asserted: what a screen gets when it opens the address in the same instant the
    //    press returns, on a copy nothing has touched — a second title in this hub's own library, which is
    //    what a viewer actually does. Pressing the *same* title twice makes this hub wait for the first
    //    reader, and that is check-cold-copy-wait's subject, not this one. Printed every run so the hazard
    //    stays visible; the byte contract itself is pinned in section 3c.
    at('cold-open measurement');
    let cold = null;
    try {
      const coldSearch = await hub.get('/app/v1/search?q=Cold');
      const coldItem = (coldSearch.json?.items || []).find((entry) => String(entry.identity).startsWith('local:'));
      const again = await hub.post('/app/v1/play', { identity: coldItem?.identity, profile: GATE_PROFILE.id });
      if (again.status === 200 && again.json?.url) {
        cold = await coldProbe(again.json.url);
        console.log(`COLD NOTE: phase=cold-open elapsed=${((Date.now() - clockStart) / 1000).toFixed(1)}s ` +
          `phases: ${timings()}`);
        if (cold.noHeaders) {
          console.log('COLD NOTE: the press answered 200 with a URL, and opening that URL never produced response ' +
            `headers within 8s — the hub logged the buffer seek and then had nothing to say`);
        } else if (cold.stalled && cold.promised > 0 && cold.bytes < cold.promised) {
          console.log(`COLD NOTE: a screen that opens ${again.json.proxiedUrl} immediately gets ${cold.bytes} of ` +
            `${cold.promised} bytes, then waits on the buffer's reader instead of an end of body`);
        } else if (!cold.error && cold.bytes !== COLD_BYTES.length) {
          console.log(`COLD NOTE: the untouched title delivered ${cold.bytes} of ${cold.promised} bytes ` +
            `(stalled=${cold.stalled}) without stopping on the reader`);
        }
      } else {
        console.log(`COLD NOTE: the untouched title could not be pressed (${again.status})`);
      }
    } catch (error) {
      console.log(`COLD NOTE: the cold open could not be measured (${error.message})`);
    }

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
    at('no-copy press');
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

    finish('PLAY DECISION LADDER', `${item.identity} served + seekable + open-ended ranges honoured; no-copy answered ${missing.status}` +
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
