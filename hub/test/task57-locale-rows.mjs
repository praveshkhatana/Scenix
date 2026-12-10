#!/usr/bin/env node
/*
 * hub/test/task57-locale-rows.mjs - Task-57, defect 2: home rows reorder by locale.
 *
 * A household whose viewer prefers Hindi must see Hindi and regional titles lead the content
 * shelves, organised the way the TV app organises them: rating-shaped shelves keep their shape and
 * simply float the locale's titles to the front. The lift is the one search and the discover shelf
 * already use (core/ranking.js boostFor), applied to every non-exempt row through
 * sortByLocaleBoost, which is stable: items with the same boost keep the order the row's own
 * editor chose. Billboard, Continue Watching, My List, Live and the Tube shelf are exempt - their
 * order is a fact, not a ranking.
 *
 * The fixture makes the lift falsifiable in both directions. The stub add-on publishes one English
 * title rated 8.2 FIRST in its catalog and one Hindi title rated 7.6 second. Top Rated sorts by
 * rating descending, so before any locale lift the English title leads it; Trending keeps the
 * catalog's own order, so before the lift the English title leads that too. With a Hindi audio
 * preference on the profile the lift gives the Hindi title +100 and the English +0, so a
 * Hindi-first answer on either row can only have come from the locale boost.
 *
 * Asserted (via the section route, `/app/v1/row/:id` - the shelf itself, without Home's preview
 * uniqueness that hands each identity to exactly one shelf):
 *   1. The 'toprated' section contains both fixtures with the Hindi title ahead of the English one.
 *   2. The 'trending' section contains both fixtures with the Hindi title ahead of the English one.
 *
 *   node hub/test/task57-locale-rows.mjs
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub, die, finish } from './_hub.mjs';

const HINDI_TITLE = 'Hindi Fixture Movie';
const ENGLISH_TITLE = 'English Fixture Movie';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const seen = [];
const addon = http.createServer((req, res) => {
  seen.push(req.method + ' ' + req.url);
  let body = null;
  if (req.url === '/manifest.json') {
    body = {
      id: 'locale.fixture', version: '1.0.0', name: 'Locale Fixture',
      resources: ['catalog'], types: ['movie'],
      catalogs: [{ type: 'movie', id: 'loc', name: 'Locale Fixture Shelf' }],
    };
  } else if (req.url.startsWith('/catalog/')) {
    // English first in the catalog AND higher rated; Hindi second and lower rated. Both orderings
    // the rows apply therefore start English-first before the locale lift touches them.
    body = {
      metas: [
        {
          id: 'tt-eng-1', type: 'movie', name: ENGLISH_TITLE, imdbRating: 8.2,
          languages: ['eng'], country: 'United States', released: '2024-06-01',
        },
        {
          id: 'tt-hin-1', type: 'movie', name: HINDI_TITLE, imdbRating: 7.6,
          languages: ['hin'], country: 'India', released: '2023-02-10',
        },
      ],
    };
  }
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body || {}));
});

// Every native off: the fixture catalog is the only voice, so the rows can only contain what the
// locale lift moved. The bundled community seeds (cinemeta, opensubtitles, watchhub) are listed
// disabled WITHOUT urls too: an empty SEED_ADDON_URLS is falsy and does not block the seed merge,
// so an absent entry would be re-added enabled and its upstream timeouts would drown the fixture.
const ALL_NATIVES = ['live-tv', 'kids-yt', 'local-files', 'public-domain', 'framextv', 'igc', 'audio-pack']
  .map((id) => ({ id, name: id, native: true, enabled: false }));
const SEED_OFF = ['cinemeta', 'opensubtitles', 'watchhub']
  .map((id) => ({ id, name: id, enabled: false }));

async function main() {
  const watchdog = setTimeout(() => die(new Error('task57-locale-rows exceeded its 120s watchdog')), 120000);
  let hub = null;
  let okDetail = null;
  let lastProbe = null;
  try {
    await new Promise((resolve) => addon.listen(0, '127.0.0.1', resolve));
    hub = await bootHub({
      label: 'task57-locale-rows',
      // The library memo (90s by default) is filled by the FIRST walk, which can observe the
      // fixture catalog before its cache-only kick has landed: a cold provider contributes nothing,
      // and the memo then hides the warmed catalog for the rest of the run. Shrinking the memo here
      // lets every poll re-walk, so the assertion below observes the library as it actually stands.
      // The shipped default is untouched.
      env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: '', LIBRARY_MEMO_TTL_MS: '1500' },
      // The household speaks Hindi: the resolved preference reaches the ranking as audioLanguages.
      profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult', age: 18, prefs: { audioLanguages: ['hin'] } }],
      seedFiles: {
        'settings.json': {},
        'addons.json': {
          addons: [
            {
              id: 'locale.fixture', name: 'Locale Fixture',
              url: `http://127.0.0.1:${addon.address().port}/manifest.json`,
              enabled: true, provenance: { kind: 'manual' },
            },
            ...ALL_NATIVES,
            ...SEED_OFF,
          ],
        },
      },
    });

    // The catalog is cache-only on the home path: a cold add-on answers empty and kicks the fetch,
    // so the first Home warms the fixture and a later one carries it. Poll both section pages -
    // the shelf itself, which keeps every qualified item instead of splitting identities across
    // Home's rails one appearance each - until both fixtures lead both shelves.
    let snapshot = null;
    lastProbe = null;
    // 60 attempts (24s): under a loaded box the cache-only kick can lag well past 10s, and the
    // 120s watchdog below still bounds the run. The assertions are unchanged.
    for (let attempt = 0; attempt < 60 && !snapshot; attempt++) {
      const [topRes, trendRes] = await Promise.all([
        hub.get('/app/v1/row/toprated?profile=viewer'),
        hub.get('/app/v1/row/trending?profile=viewer'),
      ]);
      assert.equal(topRes.status, 200, `toprated section must answer, got ${topRes.status}: ${(topRes.text || '').slice(0, 300)}`);
      assert.equal(trendRes.status, 200, `trending section must answer, got ${trendRes.status}: ${(trendRes.text || '').slice(0, 300)}`);
      const top = (topRes.json && topRes.json.items) || [];
      const trend = (trendRes.json && trendRes.json.items) || [];
      const titles = (list) => list.map((it) => it.title);
      const has = (list, title) => list.some((it) => it.title === title);
      lastProbe = {
        attempt,
        topTitles: titles(top),
        trendTitles: titles(trend),
        hinRows: [has(top, HINDI_TITLE) ? 'toprated' : null, has(trend, HINDI_TITLE) ? 'trending' : null].filter(Boolean),
        engRows: [has(top, ENGLISH_TITLE) ? 'toprated' : null, has(trend, ENGLISH_TITLE) ? 'trending' : null].filter(Boolean),
      };
      if (has(top, HINDI_TITLE) && has(top, ENGLISH_TITLE)
        && has(trend, HINDI_TITLE) && has(trend, ENGLISH_TITLE)) {
        snapshot = { top: titles(top), trend: titles(trend) };
        break;
      }
      await sleep(400);
    }
    assert.ok(snapshot, 'the fixture titles never reached both ranked sections within 24s');

    const hinTop = snapshot.top.indexOf(HINDI_TITLE);
    const engTop = snapshot.top.indexOf(ENGLISH_TITLE);
    assert.ok(hinTop >= 0 && engTop >= 0, `toprated fixtures: [${snapshot.top.join(' | ')}]`);
    assert.ok(hinTop < engTop,
      `Top Rated must float the Hindi title above the English one despite the lower rating `
      + `(8.2 English vs 7.6 Hindi before the lift); got [${snapshot.top.join(' | ')}]`);

    const hinTrend = snapshot.trend.indexOf(HINDI_TITLE);
    const engTrend = snapshot.trend.indexOf(ENGLISH_TITLE);
    assert.ok(hinTrend >= 0 && engTrend >= 0, `trending fixtures: [${snapshot.trend.join(' | ')}]`);
    assert.ok(hinTrend < engTrend,
      `Trending must float the Hindi title above the English one; got [${snapshot.trend.join(' | ')}]`);

    okDetail = `toprated [${snapshot.top.join(' | ')}]; trending [${snapshot.trend.join(' | ')}]`;
  } catch (error) {
    console.error('--- stub requests ---\n' + (seen.length ? seen.join('\n') : '(none)'));
    console.error('--- last probe ---\n' + JSON.stringify(lastProbe, null, 2));
    console.error('--- hub log (last 30) ---\n'
      + (hub ? hub.log().split('\n').slice(-30).join('\n') : '(hub never booted)'));
    throw error;
  } finally {
    clearTimeout(watchdog);
    try { if (hub) await hub.close(); } catch (e) { /* already closed */ }
    try { await new Promise((resolve) => addon.close(resolve)); } catch (e) { /* already closed */ }
  }
  finish('TASK57 LOCALE ROWS', okDetail);
}

main().catch(die);