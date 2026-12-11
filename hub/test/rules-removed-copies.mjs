#!/usr/bin/env node
/*
 * hub/test/rules-removed-copies.mjs — a rule that hides copies says so, in both channels, or the viewer is
 * told the wrong thing about why their title will not start.
 *
 * The household fact this guards: a kid's profile is never offered torrent copies
 * (`hub/rules/kids_allowlist.js`, "a torrent is never offered to a kid"), so on a title whose prints are all
 * magnets there are no copies left for that child — while an adult beside them has four. Before the fix at
 * `7ba1292` the screen blamed the copy ("the sources are not answering"), which is a true sentence about the
 * add-ons sitting next to a false one about the reason: waiting changes nothing for a rule, and the advice a
 * viewer needs is the opposite (ask an adult, don't retry).
 *
 * What is asserted here, in order of how badly it would be silently lost:
 *   1. the answer carries `code: 'rules-removed-copies'` AND the hub logs `PLAY RULES REMOVED` in the same
 *      run — dual channel, because a code without the log line is invisible to whoever reads the hub after
 *      the fact, and a log line without the code never reaches the app's sentence;
 *   2. the number it names is the number of copies the rule removed — seeded, not guessed from refusals;
 *   3. the rule's case is decided BEFORE the upstream case, tested behaviourally rather than by reading the
 *      handler: this run leaves a dead-host add-on registered as failing in `/healthz`, so if the ordering
 *      ever flips, the answer becomes `upstream-unavailable` and this gate goes red instead of green-lying;
 *   4. the rule does not claim copies it did not remove: a title with a direct print and no magnets gets no
 *      rules answer at all, and an adult profile on the same torrent-heavy title is not refused for a rule
 *      that does not apply to them.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, finish, startOrigin } from './_hub.mjs';

// Fictional IMDb ids on purpose. A real one gets looked up against the household's rating boards, and
// whatever those boards happen to say tonight decides whether this play reaches the copy rule at all — a
// gate measured against a title rated 16+ answers `droppedByRule: maturity` and never sees the torrent case.
const TORRENT_ID = 'imdb:tt9876543';   // three magnets and one service page
const DIRECT_ID = 'imdb:tt9876544';    // a playable copy and a service page: nothing for the rule to remove
const KID = 'gate-kids-rule';
const ADULT = 'gate-adult-rule';
const HASH = (n) => 'aaaa1111bbbb2222cccc3333dddd4444' + String(n).padStart(8, '0');

// Titles are named the way a real aggregator names them, because the hub matches a copy's name against the
// title it was asked for — "its name is not Coraline" is a real rejection this fixture must not trip.
const torrentStream = (n, label) => ({
  name: `Movie Name (2024)\n${label}\n💾 ${n === 1 ? '9.9 GB' : n === 2 ? '5.2 GB' : '1.8 GB'} 👤 ${40 * n}`,
  title: `Movie Name (2024) ${label} GROUP 💾 ${n === 1 ? '9.9' : n === 2 ? '5.2' : '1.8'} GB 👤 ${40 * n}`,
  infoHash: HASH(String(n)),
  behaviorHints: { filename: `Movie.Name.2024.${label.replace(/\s+/g, '.')}-GRP.mkv` },
});
// The number of magnets is written twice, deliberately. Measured: with a mutated fixture that seeded only two,
// this gate stayed green end to end, because every count was derived from TORRENTS.length — the claim "the hub
// names the number it removed" had quietly become "the hub names the same number I just asked it for". The
// literal is what makes that a fact again; change the fixture without changing the literal and the gate goes
// red, and someone has to decide which of the two was wrong.
const SEEDED_MAGNETS = 3;
const TORRENTS = [torrentStream(1, '720p WEB-DL x265'), torrentStream(2, '1080p WEB-DL x264'),
  torrentStream(3, '480p WEB-RIP x264')];
// What is left for a child once the torrents are gone: a service page, which the hub classes `kind: link`
// ("a page to open, not a file to hand to the video player"). That is the real household shape — it is what
// made the live TV blame the copy instead of the rule — and it is why the refusal has to be a fact: every
// copy still on the shelf exists, and none of them can be played.
const servicePage = (label) => ({
  name: `Movie Name (2024)\n${label}`,
  title: `Movie Name (2024) ${label}`,
  externalUrl: 'https://example.invalid/watch/movie-name-2024',
});

let group = 0;
const results = [];
function check(name, fn, detail = '') {
  group++;
  try {
    fn();
    results.push({ name, pass: true });
    console.log(`  ok  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, detail: (e.message || String(e)) + (detail ? `\n${detail}` : '') });
    console.log(`  FAIL  ${name}: ${(e.message || String(e)).split('\n')[0]}`);
  }
}

function startAddon(portHint, routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const send = (obj) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (u.pathname === '/manifest.json') {
        return send({
          id: 'community.fixturerules', version: '1.0.0', name: 'Fixture rules add-on',
          // `resources`, not the older `types`, and `idPrefixes` naming the namespace this fixture answers.
          // With `types: ['meta','stream']` the hub mounts the add-on, asks it for streams, and throws every
          // answer away: the play still 404s and the log says `PLAY SOURCES … x0`, which reads like a rule at
          // work and is really an unmounted source.
          resources: ['meta', 'stream'], types: ['movie'], idPrefixes: ['imdb:'],
        });
      }
      // The fixture states its own maturity rather than depending on a metadata addon: the kids rule judges a
      // movie by a stated certificate first, and an unrated identity is treated as generic adult ("safer to
      // hide from children than to guess"), which answers this play with `droppedByRule: maturity` and never
      // reaches the copy-count case at all.
      const mm = /^\/meta\/movie\/(.+)\.json$/.exec(u.pathname);
      if (mm) {
        const id = mm[1];
        return send({
          meta: {
            id: `imdb:${id}`, type: 'movie',
            name: id === 'tt9876544' ? 'Other Name (2024)' : 'Movie Name (2024)',
            year: '2024', genres: ['Animation', 'Adventure'], certification: 'PG',
          },
        });
      }
      const m = /^\/stream\/movie\/(.+)\.json$/.exec(u.pathname);
      if (m) return send({ streams: routes.get(m[1]) || [] });
      return send({ streams: [] });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  const origin = await startOrigin(new Uint8Array(64 * 1024));
  const streamsByImdb = new Map([
    // The case the rule is about: three magnets a kid is never offered, and one service page left behind.
    ['tt9876543', [...TORRENTS, servicePage('Watch on StreamPrime')]],
    // The control: nothing for the rule to remove AND a copy that can actually be played. If the refusal ever
    // fires here, the rule has stopped measuring what it removed and started guessing.
    ['tt9876544', [{
      name: 'Other Name (2024)\n1080p WEB-DL x264\n💾 3.1 GB 👤 500',
      title: 'Other Name (2024) 1080p WEB-DL x264 GROUP 💾 3.1 GB 👤 500',
      url: origin.url,
      behaviorHints: { filename: 'Other.Name.2024.1080p.WEB-DL.GRP.mkv' },
    }, servicePage('Watch on StreamPrime')]],
  ]);
  const addon = await startAddon(null, streamsByImdb);

  // ADDONS_FILE is the one env the hub's own loader honours, so the fixture lives outside the shared tree.
  // The second entry is deliberate: a host that cannot be reached at all, so the upstream ledger has a real
  // failing source registered while the rules case is being answered. That is what turns lead's ordering pin
  // from a reading of the handler into something a refactor can break.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-rules-addons-'));
  const file = path.join(dir, 'addons.json');

  // Same reason as the fictional ids, one layer down: `rules/maturity.js` asks the rating registry, and an
  // identity no board has ever named is treated as generic adult ("safer to hide from children than to
  // guess"), which hides the whole tile from an 8-year-old before anyone counts their copies. Measured: two
  // runs answered 403 `droppedByRule: maturity` with `detail: this title is above the age this profile
  // allows`, which is a true sentence about a different rule and says nothing about this one. Seeding one PG
  // record makes maturity pass on stated evidence, so what this gate measures is the rule it names.
  const ratingsFile = path.join(dir, 'ratings.json');
  fs.writeFileSync(ratingsFile, JSON.stringify({
    ratings: {
      [TORRENT_ID]: { certs: { US: 'PG', IN: 'U' }, genres: ['Animation'], ladderVersion: 3 },
      [DIRECT_ID]: { certs: { US: 'PG', IN: 'U' }, genres: ['Animation'], ladderVersion: 3 },
    },
  }));
  // An empty defaults file drops the community add-ons the hub merges into an empty store, which stops the
  // gate depending on a stranger's site for its fixture. It does not make the run hermetic on its own, and
  // the first version of this comment claimed otherwise: six native providers stay mounted whatever
  // ADDONS_FILE says (measured in the boot log — `4 external mounted … + 6 native`), and one of them supplied
  // the title for these ids. That is why the certificate is seeded through RATINGS_FILE above rather than
  // asserted from the fixture's own meta answer.
  const defaultsFile = path.join(dir, 'defaults.json');
  fs.writeFileSync(defaultsFile, '[]');
  fs.writeFileSync(file, JSON.stringify([
    {
      id: 'community.fixturerules', name: 'Fixture rules add-on',
      url: `http://127.0.0.1:${addon.port}/manifest.json`, enabled: true, priority: 10,
      provenance: { kind: 'manual' },
    },
    {
      id: 'scratch.deadhostrule', name: 'Scratch dead-host add-on',
      url: 'http://127.0.0.1:1/manifest.json', enabled: true, priority: 9,
      provenance: { kind: 'manual' },
    },
  ]));

  let hub = null;
  try {
    hub = await bootHub({
      label: 'rules-removed-copies',
      profiles: [
        { id: KID, name: 'Gate Kid', kind: 'kids', age: 8, languages: [] },
        { id: ADULT, name: 'Gate Adult', kind: 'adult', age: 40, languages: [] },
      ],
      env: {
        ADDONS_FILE: file, DEFAULT_ADDONS_FILE: defaultsFile, RATINGS_FILE: ratingsFile,
          // PLAY_DEBUG makes the mount proof below possible. Without it the hub writes no per-play source
        // count, and an add-on that mounted but answered nothing is indistinguishable from a rule that
        // removed everything, since both arrive as a 404 about copies.
        ADDON_ALLOW_PRIVATE: '1', GATEWAY: 'off', PLAY_DEBUG: '1',
        // Measured 2026-12-11: the native aggregator ships a working default API base and answered even
        // this fictional id with four adaptive copies ("720p ..." x4). Those copies are not torrents, so
        // the kids rule leaves them standing, the play legitimately returned 200, and the rule marker
        // below never surfaced. Point the aggregator at a dead host so this gate measures the rule,
        // not the internet. The product behaviour is correct as shipped — a child may well be offered
        // the aggregator's copies of a torrent-only title; only the measurement needs the silence.
        FRAMEXTV_API: 'http://127.0.0.1:1',
      },
    });

    // The title has to resolve at all before a rule about its copies means anything; a fixture that never
    // resolves would make every assertion below vacuously true.
    const t0 = Date.now();
    let meta = null;
    for (;;) {
      meta = await hub.get(`/app/v1/meta/${encodeURIComponent(TORRENT_ID)}?type=movie&profile=${ADULT}`);
      if (meta.status === 200 || Date.now() - t0 > 20000) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    check('the fixture title resolves for an adult profile', () => {
      assert.equal(meta.status, 200, `meta answered ${meta.status}: ${JSON.stringify(meta.json).slice(0, 160)}`);
    });

    // Ask the dead host something first, so the ledger holds a named failing source before the play below.
    const probed = await hub.get('/app/v1/meta/imdb:tt9999999?type=movie&profile=' + ADULT);
    const health = await hub.get('/healthz');
    check('a failing source is registered before the rule is answered', () => {
      const failing = (health.json && health.json.addonUpstream && health.json.addonUpstream.failing) || [];
      assert.ok(failing.some((f) => /deadhostrule/i.test(String(f.addon))),
        `/healthz names ${JSON.stringify(failing.map((f) => f.addon))} (meta probe status ${probed.status})`);
    });

    const kidPlay = await hub.post('/app/v1/play', { identity: TORRENT_ID, type: 'movie', profile: KID });
    const kb = kidPlay.json || {};
    const detailText = [kidPlay.status, JSON.stringify(kb)].join('\n');
    check('the kids answer is its own fact, not the upstream shrug', () => {
      assert.equal(kidPlay.status, 404, `status was ${kidPlay.status}`);
      assert.equal(kb.code, 'rules-removed-copies',
        `code was ${JSON.stringify(kb.code)} — body: ${JSON.stringify(kb).slice(0, 300)}`);
      assert.match(String(kb.detail || ''), /not allowed \d+ of the copies/,
        `detail did not name a count: ${JSON.stringify(kb.detail)}`);
      assert.match(String(kb.nextAction || ''), /adult/i,
        `nextAction did not route to an adult profile: ${JSON.stringify(kb.nextAction)}`);
    });
    check('the count it names is the count the rule removed, seeded at 3', () => {
      assert.ok(kb.removedByRule, `no removedByRule marker in ${JSON.stringify(kb).slice(0, 300)}`);
      assert.equal(kb.removedByRule.rule, 'kids-allowlist');
      assert.equal(TORRENTS.length, SEEDED_MAGNETS,
        `the fixture no longer seeds what this gate claims it seeds (${TORRENTS.length} magnets against the ` +
        `stated ${SEEDED_MAGNETS}); change the literal on purpose, do not let the assertion follow the array`);
      assert.equal(kb.removedByRule.removed, SEEDED_MAGNETS,
        `rule claims ${kb.removedByRule.removed} removed; the fixture seeded ${SEEDED_MAGNETS} magnets and ` +
        `${SEEDED_MAGNETS + 1} copies in total, so the service page left behind must not be counted too`);
      assert.equal(kb.removedByRule.kind, 'torrent');
    });
    // Dual channel. bootHub keeps every line this child hub printed, so the same run that produced the
    // payload can be asked whether it also wrote the sentence an operator would read.
    check('the same run logged the removal where a human would find it', () => {
      const log = hub.log();
      assert.match(log, /PLAY RULES REMOVED/, 'no PLAY RULES REMOVED line in this hub run');
      assert.match(log, new RegExp(`PLAY RULES REMOVED[^\\n]*${TORRENT_ID}`),
        `the log line does not name the identity; saw:\n${log.split('\n').filter((l) => /RULES REMOVED/.test(l)).join('\n')}`);
      assert.match(log, new RegExp(`PLAY RULES REMOVED[^\\n]*${SEEDED_MAGNETS} torrent`),
        'the log line does not carry the count the payload carried');
    }, detailText.slice(0, 200));

    // The ordering claim, behaviourally: a sibling source is genuinely down right now, and the rules case
    // must still win. If someone moves the upstream branch above this one, the code flips and this goes red.
    const healthAfter = await hub.get('/healthz');
    check('the rules case outranks a source that is actually failing', () => {
      const failing = (healthAfter.json && healthAfter.json.addonUpstream && healthAfter.json.addonUpstream.failing) || [];
      assert.ok(failing.length >= 1, `expected a failing source still registered; saw ${JSON.stringify(failing)}`);
      assert.notEqual(kb.code, 'upstream-unavailable',
        'the upstream case answered first and buried the profile rule');
    });

    const adultPlay = await hub.post('/app/v1/play', { identity: TORRENT_ID, type: 'movie', profile: ADULT });
    check('an adult on the same title is not refused for a rule that does not apply to them', () => {
      const code = (adultPlay.json || {}).code;
      assert.notEqual(code, 'rules-removed-copies',
        `adult answer carried the kids code; status ${adultPlay.status} body ${JSON.stringify(adultPlay.json).slice(0, 240)}`);
    });

    const directPlay = await hub.post('/app/v1/play', { identity: DIRECT_ID, type: 'movie', profile: KID });
    // Not another claim about the rule — a guard that this gate is measuring a rule at all. A fixture add-on
    // that never mounted produces a 404 of the same shape with a different code, and that happened twice
    // while writing this file: `PLAY SOURCES … x0`, every copy dropped between the add-on and the picker.
    // The wait is the assertion's own plumbing, not padding: the hub answers a play and *then* writes its
    // timing line, and that line reaches this process through a stdout 'data' event. Reading the log in the
    // same tick as the response asks whether a line has arrived before it has — measured, where this check saw
    // `null` against a run whose log plainly contained `sources=3`. Same family as scoping a log assertion to
    // a window the action opened rather than to wherever the buffer happens to be.
    await new Promise((r) => setTimeout(r, 400));
    const offeredByFixture = (id) => {
      // Every copy the hub gathered for a play is named on one line, `<addonId>:<label>`. Counting those
      // tokens is a mount proof that does not depend on which play or which rule ran: an earlier draft asked
      // for a single play's `xN` and got `x1`, because the kid's line counts what survived the rule rather
      // than what was offered, and the answer looked like an unmounted add-on when it was a working one.
      const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const lines = hub.log().split('\n').filter((l) => new RegExp('PLAY SOURCES ' + esc + ' ').test(l));
      return lines.join('\n').split('community.fixturerules:').length - 1;
    };
    check('the fixture add-on really delivered copies (this gate measures a rule, not a missing mount)', () => {
      const seen = offeredByFixture(TORRENT_ID);
      assert.ok(seen >= SEEDED_MAGNETS,
        `only ${seen} copies of ${TORRENT_ID} came from the fixture add-on across all plays in this run; the ` +
        `fixture seeded ${SEEDED_MAGNETS} magnets, so fewer means the add-on never mounted and every check ` +
        'above is describing a no-copy refusal rather than a rule');
      assert.ok(offeredByFixture(DIRECT_ID) >= 1,
        `no copy of the control title ${DIRECT_ID} came from the fixture add-on, so the "nothing was removed" ` +
        'check below is describing a title the hub never saw a copy of');
      // Why the counts are read off the hub's gather line instead of asserted from the play bodies: an earlier
      // draft of this fixture answered only `stream`, and the hub then mounted it, asked it for copies, and
      // discarded every answer — the control play logged `sources=0` while looking exactly like a rule working.
      // Declaring the `meta` resource too changed that (measured in one run: 4 fixture-named copies on the
      // ruled title across its plays, 2 on the control), which is the difference between measuring a rule and
      // measuring an add-on that never delivered.
    });
    check('a title with nothing to remove is not reported as ruled away', () => {
      const code = (directPlay.json || {}).code;
      assert.notEqual(code, 'rules-removed-copies',
        `a title with a playable copy got a rules answer: ${JSON.stringify(directPlay.json).slice(0, 240)}`);
      assert.doesNotMatch(hub.log(), new RegExp(`PLAY RULES REMOVED[^\\n]*${DIRECT_ID}`),
        'the log claimed a removal for a title whose copies were never magnets');
    });

    const failed = results.filter((r) => !r.pass);
    origin.close();
    addon.server.close();
    await hub.close();
    if (failed.length) {
      die(new Error(`${failed.length}/${results.length} rules-removed-copies checks failed:\n` +
        failed.map((f) => `FAILED: ${f.name}${f.detail ? ' — ' + f.detail : ''}`).join('\n')));
    }
    finish('rules-removed-copies', `${results.length} checks: a rule that hides copies names how many, in the ` +
      'payload and in the log of the same run, and still answers when another source is genuinely down');
  } catch (e) {
    try { origin.close(); } catch {}
    try { addon.server.close(); } catch {}
    if (hub) { try { await hub.close(); } catch {} }
    die(e);
  }
})();
