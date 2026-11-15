#!/usr/bin/env node
/*
 * hub/test/play-rate-memo.mjs — does a remembered throughput number change what Play does?
 *
 * A press measures a copy once and keeps the number (`rateMemory`, hub/index.js:2854). While that answer stands,
 * a later press refuses to spend another four seconds of the viewer's patience re-timing it (the skip at
 * :4230), and a memo older than the moment the gateway prepared that copy is supposed to be thrown away and the
 * copy measured again (the drop at :4217-4226). Both rules are four lines each and neither was gated: the suite
 * had gates that pressed once per title, so `PLAY RATE MEMO` and `PLAY RATE MEMO DROPPED` could both have been
 * deleted and everything stayed green — log output posing as a decision.
 *
 *   node hub/test/play-rate-memo.mjs
 *
 * Why this shape:
 *  - The fixture title is `imdb:tt0000006` ("Fixture Slow Bar"), not the 95-minute film. On the film the hub
 *    computes needed≈0, so a 1 Mbps measurement can never fail the fit test and every branch passes vacuously —
 *    which is how this gate first misled me. On tt0000006 the hub needs 3.4 Mbps and measures ~0.9.
 *  - The fake engine runs with `--dialect modern`, because the skip only applies for a single-seat list while
 *    the **engine** still holds the torrent (hub/index.js:3422 `heldNow`, :4230-4233). Under the matrix dialect
 *    the engine answers "not holding" (`PLAY ENGINE HELD … engine=0`) and the memo is ignored no matter what it
 *    says; measured, three re-presses each spent a fresh 4 s measurement. Modern dialect reports `engine=1`.
 *  - The drop half cannot be forced over HTTP today, and that is asserted as much as it is documented: pressing
 *    the same torrent under a second season/episode want does **not** re-stamp `preparedAt` (measured — p3
 *    printed `PLAY RATE MEMO age=…` with no drop line), because `prepare()` returns its cache entry without
 *    touching `at` (gateway.js:554-566) and nothing in the play path drops it (the comment at gateway.js:123-127
 *    says so). So if `POST /app/v1/gateway/forget` exists, this gate drives it and asserts the ordering rule
 *    end to end; if it does not, the gate prints exactly what is missing and stays green on the half it can
 *    prove. Widening `PLAY_RATE_MEMORY_MS` to 10 minutes removes TTL expiry as an explanation for anything here.
 *  - `POST /app/v1/gateway/forget` (hub/index.js:7111, lead's `6fa46ac`) is asserted present rather than probed
 *    for: if it goes away, the drop branch has no trigger reachable from outside the process, which is the very
 *    thing this gate exists to notice.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootHub, finish, die } from './_hub.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const ENGINE_PORT = Number(process.env.MEMO_ENGINE_PORT || 8434);
const ADDON_PORT = Number(process.env.MEMO_ADDON_PORT || 8435);
const IDENTITY = 'imdb:tt0000006';
const PROFILE = { id: 'gate-memo', name: 'Gate Memo', kind: 'adult', age: 18, languages: [] };

function startEngine() {
  return spawn(process.execPath, [path.join(ROOT, 'scripts', 'fake-torrent-engine.mjs'),
    '--engine-port', String(ENGINE_PORT), '--addon-port', String(ADDON_PORT),
    '--mbps', '1', '--seeders', '12', '--dialect', 'modern'],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
}

// `PLAY RATE MEMO ` is a prefix of `PLAY RATE MEMO DROPPED`, so the three things counted here are predicates on
// a line, not substrings — counting them naively makes every drop also a memo that stood.
const KEEN = {
  measured: (l) => l.includes('PLAY RATE MEASURED'),
  dropped: (l) => l.includes('PLAY RATE MEMO DROPPED'),
  stood: (l) => l.includes('PLAY RATE MEMO ') && !l.includes('PLAY RATE MEMO DROPPED'),
};
const mark = (log) => Object.fromEntries(Object.entries(KEEN).map(([name, p]) => [name, log.split('\n').filter(p).length]));
const delta = (a, b) => Object.fromEntries(Object.keys(KEEN).map((k) => [k, b[k] - a[k]]));
const counts = (log, what) => log.split('\n').filter((l) => l.includes(what)).length;
const forgetBodyProbeNote = (r) => r.status !== 200;
const shown = (log) => log.split('\n').filter((l) => /PLAY RATE|PLAY ENGINE HELD|SEAT HELD/.test(l)).slice(-12).join('\n');

async function main() {
  const engine = startEngine();
  let elog = '';
  engine.stdout.on('data', (b) => { elog += b; });
  engine.stderr.on('data', (b) => { elog += b; });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(engine.exitCode, null, `fixture engine died on start: ${elog.slice(0, 400)}`);
  // A gate killed by its own watchdog never reaches the finally block, and an orphaned engine keeps a fixture
  // port away from the next session — same reason _hub.mjs reaps hubs.
  let reaped = false;
  const reapEngine = () => { if (!reaped) { reaped = true; try { engine.kill('SIGKILL'); } catch { /* gone */ } } };
  process.once('exit', reapEngine);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, reapEngine);

  const hub = await bootHub({
    label: 'play-rate-memo',
    profiles: [PROFILE],
    seedFiles: {
      'addons.json': [{ id: 'community.fixture', name: 'Fixture add-on',
        url: `http://127.0.0.1:${ADDON_PORT}/manifest.json`, enabled: true, priority: 10,
        provenance: { kind: 'manual' } }],
    },
    env: {
      GATEWAY: 'http', TORR_URL: `http://127.0.0.1:${ENGINE_PORT}`, ADDON_ALLOW_PRIVATE: '1',
      PLAY_DEBUG: '1', LOG_REQUESTS: '', PLAY_RATE_MEMORY_MS: '600000',
    },
  });

  const startedAt = Date.now();
  try {
    const pressOnce = (want) => hub.post('/app/v1/play',
      { identity: IDENTITY, profile: PROFILE.id, type: 'movie', container: 'any', ...want });
    // A cold copy answers 503 `warming` with a retry hint; check-cold-copy-wait.js owns that contract, and this
    // gate is about the walk that runs once the copy is ready.
    const press = async (want, budgetMs = 90000) => {
      const until = Date.now() + budgetMs;
      for (;;) {
        const r = await pressOnce(want);
        if (!(r.json && r.json.warming) || Date.now() > until) return r;
        await new Promise((res) => setTimeout(res, Math.max(300, Number(r.json.retryAfterMs) || 1000)));
      }
    };

    // 1. First press measures the copy and remembers it. Nothing may be dropped: the memo was born after the
    //    prepare, which is precisely the state the drop rule must leave alone.
    let before = mark(hub.log());
    const p1 = await press({ season: 1, episode: 1 });
    assert.equal(p1.status, 200, `press #1 must hand back a copy, got ${p1.status} ${JSON.stringify(p1.json)}`);
    assert.ok(p1.json.url, 'press #1 hands back a playable URL');
    let log = hub.log();
    const d1 = delta(before, mark(log));
    assert.equal(d1.measured, 1, `press #1 times exactly one copy.\n${shown(log)}`);
    assert.equal(d1.dropped, 0, 'a memo cannot be older than the prepare that produced it');
    const measuredLine = log.split('\n').filter((l) => l.includes('PLAY RATE MEASURED')).pop() || '';
    const need = Number(/need=([\d.]+)/.exec(measuredLine)?.[1]);
    const mbps = Number(/mbps=([\d.]+)/.exec(measuredLine)?.[1]);
    assert.ok(need > 0 && mbps < need * 0.85,
      `the fixture has to be slow enough for the fit test to bite (measured=${mbps} need=${need}); if this stops `
      + 'being true every assertion below passes for the wrong reason');

    // 2. The memo steers: same want again while the engine still holds the torrent, so the hub declines to spend
    //    another measurement on a number that has not had time to change.
    before = mark(hub.log());
    const p2 = await press({ season: 1, episode: 1 });
    assert.equal(p2.status, 200, `press #2 got ${p2.status} ${JSON.stringify(p2.json)}`);
    log = hub.log();
    const d2 = delta(before, mark(log));
    assert.ok(d2.stood >= 1, `the memo must be consulted and obeyed.\n${shown(log)}`);
    assert.equal(d2.measured, 0,
      `and no second measurement may be taken while it stands.\n${shown(log)}`);
    assert.ok(JSON.stringify(p2.json.tried || []).includes('not re-timed while that answer still stands'),
      `the refusal has to reach the screen too — tried=${JSON.stringify(p2.json.tried)}`);
    assert.equal(counts(log, 'PLAY RATE MEMO DROPPED'), 0,
      'nothing re-prepared this copy, so the ordering rule must not fire');
    assert.ok(/PLAY ENGINE HELD[^\n]*engine=[1-9]/.test(log),
      'the skip is conditional on the engine holding the torrent (hub/index.js:3422); if that stops being true the '
      + 'skip below is not the same contract and this gate needs a different fixture');

    // 3. The ordering half. `preparedAt` only moves if something drops the prepared entry, and no play path does
    //    that today — measured across three re-presses and a sibling season/episode want, all of which printed
    //    `PLAY RATE MEMO` with no drop line.
    let ordering = '';
    // The copy's hash is in the press answer (`torrent.hash`, hub/index.js:4172). Pulling it out of the log with a
    // loose regex was my first guess and produced a 400 — the route correctly refusing something that is not a hash.
    const hash = String(p1.json?.torrent?.hash || '');
    assert.match(hash, /^[0-9a-f]{40}$/, `press #1 must name the copy's hash so the re-prepare can be forced (got "${hash}")`);
    // Two spellings, measured: the query form answers 200; the body form answers 400 with `hash:""` because
    // readBody already JSON-parses (hub/index.js:1425) and the route parses its result again (:7114-7116), which
    // throws and leaves the handler with no hash. The gate drives the spelling that works and prints the other one,
    // so the asymmetry is in the run output rather than only in this comment.
    const forgetBody = await hub.post('/app/v1/gateway/forget', { hash });
    if (forgetBodyProbeNote(forgetBody)) {
      console.log(`MEMO NOTE: POST /app/v1/gateway/forget with the hash in the **body** answered ${forgetBody.status} `
        + `${JSON.stringify(forgetBody.json)} while ?hash= answers 200 — readBody returns a parsed object `
        + '(hub/index.js:1425) and the route JSON.parses it again (:7115), so a caller sending a body is refused.');
    }
    const forget = await hub.post(`/app/v1/gateway/forget?hash=${hash}`, {});
    // The route is the only same-epoch trigger the ordering rule has, so its absence is a finding, not a skip.
    assert.notEqual(forget.status, 404,
      'POST /app/v1/gateway/forget (lead, 6fa46ac) is what makes "a memo older than the re-prepare" reachable over '
      + `HTTP; without it this gate can only prove the steering half (got ${forget.status})`);
    if (forget.status !== 200) {
      console.log(`MEMO NOTE: the drop rule (hub/index.js:4217) has no trigger reachable from outside the process — `
        + `POST /app/v1/gateway/forget answered ${forget.status} for hash=${hash}, and re-pressing the same torrent under a second `
        + 'season/episode want does not re-stamp preparedAt (gateway.js:554-566 returns the cached entry without '
        + 'touching at). So "a memo older than the re-prepare must be discarded" is unprovable here today; the '
        + 'steering half above is asserted strictly and this half waits for the route.');
      ordering = 'not reachable over HTTP (no gateway/forget route)';
    } else {
      before = mark(hub.log());
      const p3 = await press({ season: 1, episode: 1 });
      assert.equal(p3.status, 200, `the press after the re-prepare got ${p3.status} ${JSON.stringify(p3.json)}`);
      log = hub.log();
      const d3 = delta(before, mark(log));
      assert.equal(d3.dropped, 1,
        `a copy re-prepared after it was measured must not be steered by the old number.\n${shown(log)}`);
      assert.equal(d3.stood, 0, 'and the dropped memo must not also be obeyed on that same walk');
      assert.equal(d3.measured, 1,
        `the decision changed: the copy was re-timed instead of skipped.\n${shown(log)}`);
      const dropped = log.split('\n').filter((l) => l.includes('PLAY RATE MEMO DROPPED')).pop() || '';
      const measuredAgo = Number(/measured=(\d+)s ago/.exec(dropped)?.[1]);
      const preparedAgo = Number(/prepared=(\d+)s ago/.exec(dropped)?.[1]);
      assert.ok(Number.isFinite(measuredAgo) && Number.isFinite(preparedAgo),
        `the drop line must state both ages so the ordering is auditable, got: ${dropped}`);
      assert.ok(measuredAgo > preparedAgo,
        `and show the measurement as the older of the two (${measuredAgo}s vs ${preparedAgo}s) — that gap is the rule`);
      ordering = `dropped and re-timed after a forced re-prepare (measured=${measuredAgo}s ago > prepared=${preparedAgo}s ago)`;
    }

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    finish('PLAY RATE MEMO', `${IDENTITY} measured ${mbps} Mbps against the ${need} Mbps it needs, then refused to re-time `
      + `it on the next press while the engine held it (tried[] says so); ordering half: ${ordering}; `
      + `elapsed=${elapsed}s inside a 600s memo TTL`);
  } catch (error) {
    console.error('--- hub log (rate/hold lines) ---\n' + shown(hub.log()));
    console.error('--- fixture engine (last 400) ---\n' + elog.slice(-400));
    throw error;
  } finally {
    await hub.close();
    reapEngine();
  }
}

main().catch(die);
