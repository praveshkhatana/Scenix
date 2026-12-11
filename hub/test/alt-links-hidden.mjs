#!/usr/bin/env node
/*
 * hub/test/alt-links-hidden.mjs — the Quality list carries quality choices, not errands.
 *
 * The household fact this guards, measured 2026-12-11 on a live hub: add-ons dress links to their own
 * service pages up as streams — "Join the Discord server", "Donation needed." — and those entries reached
 * the player's Quality list beside real copies, so a viewer choosing a resolution was offered an errand
 * that looks like a quality. `listAlternatives` now partitions link entries from file entries with the
 * same predicate play() refuses on (`link === true || kind === 'link'`): files stand in for links while
 * any remain; a title whose copies are all links keeps its list whole, because the ranking rule seats
 * those last and hiding them would erase the only option a title has.
 *
 * What is asserted here:
 *   1. a title with real copies AND service links enumerates only the copies — no link entries, and no
 *      label carrying a service-page word ("discord", "donation");
 *   2. a title whose every copy is a link answers the honest `no-copy` refusal, and the link is proven to
 *      have reached the pipeline — it was seen and could not be played, not filtered out of sight. (The
 *      never-empty fallback in `listAlternatives` governs lists built from link-only sets; this branch
 *      answers `no-copy` before any list is drawn.)
 *   3. the fixture add-on really delivered, so the checks above describe the filter and not a missing mount.
 *
 * The aggregator is pointed at a dead host (as in rules-removed-copies.mjs): a native provider with a
 * working default API answers fictional ids too, and its copies would sit beside the fixture's.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, finish, startOrigin } from './_hub.mjs';

// Fictional ids on purpose, seeded below through RATINGS_FILE for the same reason the rules gate seeds:
// an identity no rating board has named is treated as generic adult, which is fine here but keeps the
// run's answers explainable without chasing a stranger's board tonight.
const MIXED_ID = 'imdb:tt9876501';    // two real copies and two service links
const LINKONLY_ID = 'imdb:tt9876502'; // one service link and nothing else
const PROFILE = 'gate-alt-links';

const directCopy = (label, filename) => ({
  name: `Movie Name (2024)\n${label}\n\u{1F4BE} 3.1 GB \u{1F464} 500`,
  title: `Movie Name (2024) ${label} GROUP \u{1F4BE} 3.1 GB \u{1F464} 500`,
  url: null, // filled with the origin's URL once it is up
  behaviorHints: { filename },
});
const linkStream = (label, url) => ({
  name: `Movie Name (2024)\n${label}`,
  title: `Movie Name (2024) ${label}`,
  externalUrl: url,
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

function startAddon(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const send = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (u.pathname === '/manifest.json') {
        return send({
          id: 'community.altfixture', version: '1.0.0', name: 'Fixture alt-links add-on',
          resources: ['meta', 'stream'], types: ['movie'], idPrefixes: ['imdb:'],
        });
      }
      const mm = /^\/meta\/movie\/(.+)\.json$/.exec(u.pathname);
      if (mm) {
        return send({
          meta: { id: `imdb:${mm[1]}`, type: 'movie', name: 'Movie Name (2024)', year: '2024',
            genres: ['Animation', 'Adventure'], certification: 'PG' },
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
    [MIXED_ID.slice('imdb:'.length), [
      directCopy('1080p WEB-DL x264', 'Movie.Name.2024.1080p.WEB-DL.GRP.mkv'),
      directCopy('720p WEB-DL x264', 'Movie.Name.2024.720p.WEB-DL.GRP.mkv'),
      linkStream('\u{1F4AC} Join the Discord server', 'https://example.invalid/discord'),
      linkStream('\u{1F31F} Donation needed.', 'https://example.invalid/donate'),
    ]],
    [LINKONLY_ID.slice('imdb:'.length), [
      linkStream('\u{1F4AC} Join the Discord server', 'https://example.invalid/discord'),
    ]],
  ]);
  for (const list of streamsByImdb.values()) {
    for (const s of list) if (s.url === null) s.url = origin.url;
  }
  const addon = await startAddon(streamsByImdb);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-altlinks-addons-'));
  const file = path.join(dir, 'addons.json');
  fs.writeFileSync(path.join(dir, 'defaults.json'), '[]');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'community.altfixture', name: 'Fixture alt-links add-on',
      url: `http://127.0.0.1:${addon.port}/manifest.json`, enabled: true, priority: 10,
      provenance: { kind: 'manual' } },
  ]));
  fs.writeFileSync(path.join(dir, 'ratings.json'), JSON.stringify({
    ratings: {
      [MIXED_ID]: { certs: { US: 'PG', IN: 'U' }, genres: ['Animation'], ladderVersion: 3 },
      [LINKONLY_ID]: { certs: { US: 'PG', IN: 'U' }, genres: ['Animation'], ladderVersion: 3 },
    },
  }));

  let hub = null;
  try {
    hub = await bootHub({
      label: 'alt-links-hidden',
      profiles: [{ id: PROFILE, name: 'Alt Gate', kind: 'adult', age: 40, languages: [] }],
      env: {
        ADDONS_FILE: file, DEFAULT_ADDONS_FILE: path.join(dir, 'defaults.json'), RATINGS_FILE: path.join(dir, 'ratings.json'),
        ADDON_ALLOW_PRIVATE: '1', GATEWAY: 'off', PLAY_DEBUG: '1',
        // Same hermeticity measure as the rules gate: the native aggregator's default API base answers
        // fictional ids, and its copies would sit beside the fixture's in every list below.
        FRAMEXTV_API: 'http://127.0.0.1:1',
      },
    });

    for (let i = 0; i < 40; i++) {
      const meta = await hub.get(`/app/v1/meta/${encodeURIComponent(MIXED_ID)}?type=movie&profile=${PROFILE}`);
      if (meta.status === 200) break;
      await new Promise((r) => setTimeout(r, 300));
    }

    const mixed = await hub.post('/app/v1/play', { identity: MIXED_ID, type: 'movie', profile: PROFILE });
    const mb = mixed.json || {};
    const mixedDetail = `status ${mixed.status} body ${JSON.stringify(mb).slice(0, 300)}`;
    const mixedAlts = Array.isArray(mb.alternatives) ? mb.alternatives : null;

    check('the mixed title still lists its real copies', () => {
      assert.ok(mixedAlts, `no alternatives array in the body — ${mixedDetail}`);
      assert.ok(mixedAlts.length >= 1, `alternatives came back empty though the fixture seeded two files — ${mixedDetail}`);
    }, mixedDetail);

    check('no service link rides along beside real copies', () => {
      const linkish = mixedAlts.filter((a) => a && (a.link === true || a.kind === 'link'));
      assert.equal(linkish.length, 0,
        `${linkish.length} link entries in the Quality list: ${JSON.stringify(linkish.map((a) => a.label)).slice(0, 240)}`);
      const errands = mixedAlts.filter((a) => a && /discord|donation/i.test(String(a.label || a.title || '')));
      assert.equal(errands.length, 0,
        `service-page wording reached the list: ${JSON.stringify(errands.map((a) => a.label)).slice(0, 240)}`);
    }, mixedDetail);

    // Mount proof, read off the gather line across this run's plays: the hub writes it after the response,
    // so wait for the line instead of racing it (same family as the rules gate's 400 ms settle).
    let fixtureSeen = 0;
    for (let i = 0; i < 14 && fixtureSeen === 0; i++) {
      fixtureSeen = hub.log().split('\n')
        .filter((l) => /PLAY SOURCES imdb:tt98765/.test(l))
        .join('\n').split('community.altfixture:').length - 1;
      if (fixtureSeen === 0) await new Promise((r) => setTimeout(r, 300));
    }
    check('the fixture add-on really delivered copies', () => {
      assert.ok(fixtureSeen >= 1,
        `no copy of either title came from the fixture add-on across this run's plays; the checks above ` +
        'would then describe a title the hub never saw a copy of');
    });

    await new Promise((r) => setTimeout(r, 400)); // the hub answers a play and then writes its timing line
    const linkOnly = await hub.post('/app/v1/play', { identity: LINKONLY_ID, type: 'movie', profile: PROFILE });
    const lb = linkOnly.json || {};
    check('a link-only title refuses honestly, and its link reached the pipeline', () => {
      assert.equal(lb.code, 'no-copy',
        `expected the honest no-copy refusal for a title with nothing playable; got ${JSON.stringify(lb).slice(0, 240)}`);
      assert.match(String(lb.detail || ''), /found copies/i,
        `the refusal does not admit copies were found: ${JSON.stringify(lb.detail)}`);
      const esc = LINKONLY_ID.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const line = hub.log().split('\n').filter((l) => new RegExp('PLAY SOURCES ' + esc + ' ').test(l)).join('\n');
      assert.ok(line.includes('community.altfixture:'),
        `the link never reached the gather line, so the refusal above could be describing a missing mount: ${line.slice(0, 200)}`);
    }, `status ${linkOnly.status} body ${JSON.stringify(lb).slice(0, 240)}`);

    const failed = results.filter((r) => !r.pass);
    origin.close();
    addon.server.close();
    await hub.close();
    if (failed.length) {
      die(new Error(`${failed.length}/${results.length} alt-links-hidden checks failed:\n` +
        failed.map((f) => `FAILED: ${f.name}${f.detail ? ' — ' + f.detail : ''}`).join('\n')));
    }
    finish('alt-links-hidden', `${results.length} checks: service links stay out of the Quality list while ` +
      'real copies remain, and a link-only title keeps its option instead of an empty menu');
  } catch (e) {
    try { origin.close(); } catch {}
    try { addon.server.close(); } catch {}
    if (hub) { try { await hub.close(); } catch {} }
    die(e);
  }
})();