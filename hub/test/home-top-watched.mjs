import assert from 'node:assert/strict';
import http from 'node:http';
import top10 from '../rows/top10.js';
import { bootHub } from './_hub.mjs';

const addonId = 'fixture.household-watch';
const identity = id => `${addonId}:${id}`;
const title = (id, genres = ['Family']) => ({
  id, name: `Household fixture ${id}`, type: 'movie', year: 2025, genres,
});
const moreWatched = Array.from({ length: 11 }, (_, i) => title(`watched-${i}`));
const catalog = [
  title('upstream-favorite'), title('runner'), title('recent'), title('private'),
  title('old'), title('orphan'), title('preview'), title('restricted', ['Adult']),
  ...moreWatched,
];
const offCatalog = title('off-catalog');
const series = { ...title('series-title'), type: 'series' };
const upstream = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const pick = /^\/meta\/(?:movie|series)\/([^/]+)\.json$/.exec(path)?.[1];
  const body = path === '/manifest.json' ? {
    id: addonId, name: 'Household watch fixture', version: '1.0.0',
    resources: ['catalog', 'meta'], types: ['movie', 'series'],
    catalogs: [{ type: 'movie', id: 'movies' }, { type: 'series', id: 'series' }],
  } : path.startsWith('/catalog/') ? { metas: path.startsWith('/catalog/series/') ? [series] : catalog }
    : { meta: [offCatalog, series, ...catalog].find(item => item.id === pick) || null };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const addonUrl = `http://127.0.0.1:${upstream.address().port}/manifest.json`;
const now = Date.now();
const watched = updatedAt => ({ positionMs: 120000, watchedMs: 120000, updatedAt });
let hub;
try {
  const coldTile = { identity: identity(offCatalog.id), type: 'movie' };
  const coldRow = await top10.build({
    profile: { id: 'viewer' },
    store: { topWatchedIdentities: () => [coldTile.identity] },
    library: () => new Promise(() => {}),
    metaOnly: async id => id === coldTile.identity ? coldTile : null,
  });
  assert.deepEqual(coldRow, [coldTile], 'a slow catalogue still yields known watch-history cards');

  hub = await bootHub({
    label: 'home-top-watched',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: addonUrl, LIVE_URL: 'off', FRAMEXTV_ENABLED: '0' },
    profiles: [
      { id: 'viewer', name: 'Viewer', kind: 'adult', prefs: { xxxEnabled: true } },
      { id: 'other', name: 'Other', kind: 'adult', prefs: { xxxEnabled: true } },
      { id: 'locked', name: 'Locked', kind: 'adult', pinRequired: true, pin: '7389' },
      { id: 'kid', name: 'Kid', kind: 'kids', age: 11 },
    ],
    seedFiles: {
      'addons.json': { addons: [{ id: addonId, url: addonUrl, enabled: true }] },
      'progress.json': {
        viewer: { [identity('old')]: watched(now - 32 * 24 * 60 * 60 * 1000) },
        locked: { [identity('private')]: watched(now) },
        removed: { [identity('orphan')]: watched(now) },
      },
    },
  });
  const home = async (profile) => {
    const response = await hub.get(`/app/v1/home?profile=${profile}`);
    assert.equal(response.status, 200, response.text.slice(0, 300));
    return response.json.rows.find(row => row.id === 'top10');
  };
  const press = async (profile, id, positionMs = 120000, options = {}) => {
    const response = await hub.post('/app/v1/progress', {
      profile, identity: identity(id), type: 'movie', positionMs, watchedMs: positionMs, ...options,
    });
    assert.equal(response.status, 200, response.text.slice(0, 300));
  };

  assert.equal(await home('viewer'), undefined, 'no watched titles means no top10 shelf');
  assert.deepEqual((await home('locked')).items.map(item => item.identity), [identity('private')]);
  await press('viewer', 'old'); // A repeated heartbeat does not make an old watch recent.
  await press('viewer', 'preview', 5000);
  await press('viewer', 'runner');
  await press('other', 'runner');
  await press('other', 'off-catalog');
  await press('other', 'recent');
  await press('other', 'recent', 800000);
  let row = await home('viewer');
  assert.equal(row.card, 'rank');
  // c62542e made this row say whose ten it is: the store keeps one progress map per profile, so the shelf
  // ranks what THIS profile watched, not what the house watched. Per-profile truth here: 'old' aged out
  // of the 30-day window, 'preview' never crossed the 60 s meaningful-watch mark, and nobody else's
  // presses climb onto this row at all.
  assert.equal(row.title, 'Top 10 you watched');
  assert.deepEqual(row.items.map(item => item.identity), [identity('runner')]);
  assert.equal(row.items[0].progress.positionMs, 120000, 'your own row may show your own playhead');
  assert.ok(!('viewers' in row.items[0]) && !('lastWatchedAt' in row.items[0]),
    'the row reveals neither who watched nor when — only the title and your own place');

  await press('viewer', series.id, 90000, { type: 'series', episode: { season: 1, episode: 1 } });
  await press('viewer', series.id, 6000, { type: 'series', episode: { season: 1, episode: 2 } });
  assert.ok((await home('viewer')).items.some(item => item.identity === identity(series.id)),
    'a series stays ranked for the person who watched it, across an episode change');
  assert.ok(!(await home('other')).items.some(item => item.identity === identity(series.id)),
    'the same series does not climb onto somebody else\'s row');

  for (const item of moreWatched) await press('viewer', item.id);
  await press('viewer', 'restricted');
  await press('other', 'restricted'); // somebody else pressing it changes nothing here
  row = await home('viewer');
  assert.equal(row.items.length, 10, 'more than ten eligible titles squeeze into ten slots');
  const kept = new Set(row.items.map(item => item.identity));
  assert.ok(kept.has(identity('watched-10')) && kept.has(identity('watched-1')),
    'the recent presses fill the row');
  assert.ok(!kept.has(identity('watched-0')) && !kept.has(identity('runner')),
    'the oldest eligible presses fall off the end');
  assert.ok(!kept.has(identity('restricted')),
    'a held-back adult title does not consume a slot');
  const strangers = ['recent', 'off-catalog', 'private', 'orphan'].map(identity);
  assert.ok(row.items.every(item => !strangers.includes(item.identity)),
    'nobody else\'s watching leaks into this row');
  const section = await hub.get('/app/v1/row/top10?profile=viewer');
  assert.equal(section.status, 200, section.text.slice(0, 300));
  assert.deepEqual(section.json.items.map(item => item.identity), row.items.map(item => item.identity));
  assert.equal(await home('kid'), undefined);
  assert.equal((await hub.get('/app/v1/row/top10?profile=kid')).status, 403);
  console.log('HOME TOP WATCHED OK — per-profile playback, privacy, visibility and ten ranked cards');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
