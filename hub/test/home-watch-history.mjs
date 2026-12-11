import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub } from './_hub.mjs';

const addonId = 'fixture.home-watch';
const title = (id, name, country, language, genres) =>
  ({ id, name, country, language, genres, type: 'movie', year: 2025 });
const watched = title('watched', 'The evening comedy', 'India', 'Hindi', ['Comedy', 'Family']);
const catalog = [
  title('india-1', 'India comedy', 'India', 'Hindi', ['Comedy', 'Family']),
  title('india-2', 'India mystery', 'India', 'Tamil', ['Mystery']),
  title('uk-1', 'British comedy', 'United Kingdom', 'English', ['Comedy', 'Family']),
  title('us-1', 'US comedy', 'United States', 'English', ['Comedy', 'Adventure']),
];
const upstream = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const pick = /^\/meta\/movie\/([^/]+)\.json$/.exec(path)?.[1];
  const body = path === '/manifest.json' ? {
    id: addonId, name: 'Watch history fixture', version: '1.0.0',
    resources: ['catalog', 'meta'], types: ['movie'],
    catalogs: [{ type: 'movie', id: 'movies' }],
  } : path.startsWith('/catalog/') ? { metas: catalog }
    : { meta: [watched, ...catalog].find((item) => item.id === pick) || null };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const addonUrl = 'http://127.0.0.1:' + upstream.address().port + '/manifest.json';
let hub;
try {
  hub = await bootHub({
    label: 'home-watch-history',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: addonUrl, LIVE_URL: 'off', FRAMEXTV_ENABLED: '0' },
    profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult' }, { id: 'other', name: 'Other', kind: 'adult' },
      { id: 'kid', name: 'Kid', kind: 'kids', age: 11 }],
    seedFiles: { 'addons.json': { addons: [{ id: addonId, url: addonUrl, enabled: true }] } },
  });
  const identity = addonId + ':' + watched.id;
  // The "because" row is built from titles similar to the one just watched: the seed resolves through the
  // library, and the similarity pool ranks the cached library plus genre shelves. Warming the library with
  // the fixture's own catalogue before the first home() call gives that pool something to rank; assembled
  // from nothing, the row came back empty and was dropped.
  for (const item of [watched, ...catalog]) {
    await hub.get('/app/v1/meta/' + encodeURIComponent(addonId + ':' + item.id) + '?type=movie&profile=viewer');
  }
  const home = async (profile, language) => {
    const result = await hub.get('/app/v1/home?profile=' + profile, { 'Accept-Language': language });
    assert.equal(result.status, 200, result.text.slice(0, 300));
    return Object.fromEntries(result.json.rows.map(row => [row.id, row]));
  };
  const seek = (positionMs, profile = 'viewer') =>
    hub.post('/app/v1/progress', { profile, identity, type: 'movie', positionMs, watchedMs: positionMs, durationMs: 120000 });
  assert.equal((await home('viewer', 'en-IN')).continue, undefined);
  assert.equal((await seek(12000)).status, 200);
  let rows = await home('viewer', 'en-IN');
  const card = rows.continue.items.find(item => item.identity === identity);
  assert.equal(card.progress.positionMs, 12000);
  assert.equal(card.progress.durationMs, 120000);
  // Under a loaded machine the similarity pool can finish assembling after the awaited meta fetches, so the
  // "because" row may still be empty on the first answer. Poll briefly instead of assuming one home() call
  // already contains it — the same bounded wait the tube catalog gate uses for its row.
  for (let i = 0; i < 30 && !(rows.because && rows.because.items.length); i++) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    rows = await home('viewer', 'en-IN');
  }
  assert.match(rows.because.title, /The evening comedy/);
  assert.ok(rows.because.items.every(item => item.identity !== identity));
  assert.match(rows.moodboard.title, /a laugh/);
  assert.ok(rows.moodboard.items.every(item => item.identity !== identity));
  assert.match(rows.regional.title, /India/);
  assert.ok(rows.regional.items.every(item => item.identity.startsWith(addonId + ':india-')));
  const different = await home('other', 'en-GB');
  assert.equal(different.continue, undefined);
  assert.equal(different.because, undefined);
  assert.match(different.regional.title, /United Kingdom/);
  assert.ok(different.regional.items.some(item => item.identity === addonId + ':uk-1'));

  assert.equal((await hub.post('/app/v1/progress/dismiss', { identity, profile: 'viewer' })).json.dismissed, true);
  assert.equal((await seek(12000)).json.progress.positionMs, 12000);
  assert.equal((await home('viewer', 'en-IN')).continue, undefined);
  assert.equal((await seek(18000)).status, 200);
  assert.ok((await home('viewer', 'en-IN')).continue);
  assert.equal((await seek(120000)).status, 200);
  rows = await home('viewer', 'en-IN');
  assert.equal(rows.continue, undefined);
  assert.match(rows.because.title, /The evening comedy/);
  assert.equal((await seek(13000, 'kid')).status, 200);
  assert.ok((await home('kid', 'en-IN')).continue?.items.some(item => item.identity === identity));
  console.log('HOME WATCH HISTORY OK — progress, dismiss, resume, completion, regional rows and profile isolation');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
