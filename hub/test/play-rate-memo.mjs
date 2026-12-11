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
 *    which is how this gate first misled me. On tt0000006 the hub needs 3.4 Mbps and the fixture serves at 2 Mbps.
 *  - The fake engine runs with `--dialect modern`, because the skip only applies for a single-seat list while
 *    the **engine** still holds the torrent (hub/index.js:3422 `heldNow`, :4230-4233). Under the matrix dialect
 *    the engine answers "not holding" (`PLAY ENGINE HELD … engine=0`) and the memo is ignored no matter what it
 *    says; measured, three re-presses each spent a fresh 4 s measurement. Modern dialect reports `engine=1`.
 *  - The drop half needs a copy prepared *after* it was measured, inside one engine epoch. Re-pressing the same
 *    torrent under a second season/episode want does not do that (measured: it printed `PLAY RATE MEMO age=…` with
 *    no drop line) because `prepare()` returns its cache entry without touching `at` (gateway.js:554-566) and
 *    nothing in the play path drops it (comment at gateway.js:123-127). Restarting the engine would move the epoch
 *    and expire the memo by a different rule (:2873), proving nothing. So the gate forces one re-prepare through
 *    `POST /app/v1/gateway/forget` (hub/index.js:7111, lead's `6fa46ac`; the body spelling fixed in `7326b2d`) and
 *    asserts both spellings plus their refusal of a malformed hash — if the route goes away the ordering rule is
 *    unreachable, which is exactly what this gate is for. Widening `PLAY_RATE_MEMORY_MS` to 10 minutes removes TTL
 *    expiry as an explanation for anything below.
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
    '--mbps', '2', '--seeders', '12', '--dialect', 'modern'],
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
      // Seeding this addon alone is not exclusive: boot paths keep looking for the shipped external sources
      // and a press wanders onto their copies instead of the engine seat (seen intermittently even with the
      // env below). The capacity gate's pattern is the dependable one — every external and every native that
      // could answer the press is present in the installed list with `enabled: false`, so nothing is missing
      // to be filled in and nothing is left standing to serve a stranger copy. The fixture stays on.
      'addons.json': { addons: [
        { id: 'community.fixture', name: 'Fixture add-on',
          url: `http://127.0.0.1:${ADDON_PORT}/manifest.json`, enabled: true, priority: 10,
          provenance: { kind: 'manual' } },
        ...['cinemeta', 'opensubtitles', 'watchhub'].map((id, i) =>
          ({ id, name: id, url: `https://${id}.example.invalid/manifest.json`, enabled: false, priority: 40 + i })),
        ...['local-files', 'public-domain', 'live-tv', 'kids-yt', 'framextv', 'community-index', 'igc', 'audio-pack']
          .map((id) => ({ id, name: id, native: true, enabled: false })),
      ] },
    },
    env: {
      GATEWAY: 'http', TORR_URL: `http://127.0.0.1:${ENGINE_PORT}`, ADDON_ALLOW_PRIVATE: '1',
      PLAY_DEBUG: '1', LOG_REQUESTS: '', PLAY_RATE_MEMORY_MS: '600000',
      // The engine list is cached for 45 s by default; the walk asks it BEFORE the add lands, so with the
      // default window every later "does the engine still hold it?" question reads the stale empty answer and
      // the memo is never consulted (engine=0 in every HELD line). One millisecond re-asks per question, which
      // is cheap against a fixture engine on loopback.
      GATEWAY_LIST_CACHE_MS: '1',
      // Truthy but whitespace-only: seedAddons() splits on commas, trims, and filters, yielding an empty
      // external list. Kept alongside the disabled entries as a second lock on the same door.
      SEED_ADDON_URLS: ' ',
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
    // The route refuses anything that is not a 40-character hex hash, and that refusal belongs to the contract:
    // this gate's own first draft scraped a hash out of the log and was correctly answered 400.
    const badHash = await hub.post('/app/v1/gateway/forget?hash=nope', {});
    assert.equal(badHash.status, 400, `a malformed hash must be refused, got ${badHash.status} ${JSON.stringify(badHash.json)}`);
    assert.ok(String(badHash.json?.error || '').includes('info hash'),
      `and refused in words a caller can act on: ${JSON.stringify(badHash.json)}`);

    // The body spelling drives it. It used to answer 400 for a perfectly good hash because readBody already
    // returns parsed JSON (hub/index.js:1425) while the route parsed the result a second time; lead fixed that in
    // 7326b2d. The route is asserted rather than probed: it is the only same-epoch trigger the drop rule at
    // hub/index.js:4217 has, so "the route stopped accepting bodies" means the ordering rule went unreachable.
    const forget = await hub.post('/app/v1/gateway/forget', { hash });
    assert.equal(forget.status, 200,
      `POST /app/v1/gateway/forget with the hash in the **body** must be accepted (got ${forget.status} `
      + `${JSON.stringify(forget.json)}) — without it the memo-vs-re-prepare ordering cannot be forced from outside`);
    assert.ok(forget.json && forget.json.ok === true, `the answer has to confirm the removal: ${JSON.stringify(forget.json)}`);
    assert.ok(Number(forget.json.forgotten) >= 1,
      `and say it dropped something, because this hub did prepare the copy: ${JSON.stringify(forget.json)}`);
    assert.equal(Number(forget.json.prepared), 0,
      `with no preparation left on record afterwards: ${JSON.stringify(forget.json)}`);

    // The ?hash= spelling stays tested as the fallback path, and its `forgotten: 0` is the evidence that the body
    // call above really cleared the entry instead of answering 200 politely.
    const again = await hub.post(`/app/v1/gateway/forget?hash=${hash}`, {});
    assert.equal(again.status, 200, `the ?hash= spelling must keep working (got ${again.status})`);
    assert.equal(Number(again.json?.forgotten), 0,
      `a second forget of the same copy finds nothing to drop: ${JSON.stringify(again.json)}`);
    assert.equal(Number(again.json?.prepared), 0,
      `and the hash still has no preparation on record: ${JSON.stringify(again.json)}`);

    const beforeReprepare = hub.log();
    before = mark(beforeReprepare);
    const p3 = await press({ season: 1, episode: 1 });
    assert.equal(p3.status, 200, `the press after the re-prepare got ${p3.status} ${JSON.stringify(p3.json)}`);
    log = hub.log();
    const d3 = delta(before, mark(log));
    assert.equal(d3.dropped, 1,
      `a copy re-prepared after it was measured must not be steered by the old number.\n${shown(log)}`);
    assert.equal(d3.stood, 0, 'and the dropped memo must not also be obeyed on that same walk');
    const reprepareLog = log.slice(beforeReprepare.length);
    const bufferedSeat = reprepareLog.split('\n').some((line) =>
      line.includes(`PLAY SEAT ${IDENTITY} `) && line.includes('evidence=prepared-buffered'));
    assert.ok(d3.measured === 1 || bufferedSeat,
      `the new press needs a fresh rate or a ready cushion.\n${reprepareLog}`);
    assert.equal(p3.json?.torrent?.hash, hash, 'current evidence must be for the same prepared copy');
    const dropped = log.split('\n').filter((l) => l.includes('PLAY RATE MEMO DROPPED')).pop() || '';
    const measuredAgo = Number(/measured=(\d+)s ago/.exec(dropped)?.[1]);
    const preparedAgo = Number(/prepared=(\d+)s ago/.exec(dropped)?.[1]);
    assert.ok(Number.isFinite(measuredAgo) && Number.isFinite(preparedAgo),
      `the drop line must state both ages so the ordering is auditable, got: ${dropped}`);
    assert.ok(measuredAgo > preparedAgo,
      `and show the measurement as the older of the two (${measuredAgo}s vs ${preparedAgo}s) — that gap is the rule`);
    const evidence = bufferedSeat ? 'ready cushion' : 'fresh measurement';
    ordering = `stale rate dropped for a ${evidence} (measured=${measuredAgo}s ago > prepared=${preparedAgo}s ago)`;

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
