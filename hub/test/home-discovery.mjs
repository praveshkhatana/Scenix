import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import discovery from '../core/home-discovery.js';
import { bootHub } from './_hub.mjs';

const addonId = 'fixture.discovery';
const makePage = (prefix, count) => Array.from({ length: count }, (_, i) => ({
  id: `${prefix}-${i}`,
  type: 'movie',
  name: `${prefix} Title ${i}`,
  poster: `https://example.com/${prefix}-${i}.jpg`,
  overview: 'A new story for the discovery catalogue.',
  year: 2025,
  imdbRating: '8.2',
  genres: [['Comedy'], ['Action'], ['Family'], ['Mystery']][i % 4],
}));
const defaultPage = makePage('main', 150);
const extraPage = makePage('deep', 45);
const makeCatalog = (catalog) => catalog.map((item) => ({
  identity: `${addonId}:${item.id}`, title: item.name, ...item,
}));

// A stable session preserves scroll order. Day and profile changes each refresh the same pool.
const fakeContext = (now, id) => ({
  now, profile: { id }, providers: {}, priorities: {},
  library: () => makeCatalog(defaultPage),
  store: { reactionFor: () => null, progressFor: () => ({ positionMs: 0, watchedMs: 0 }) },
});
const ids = (items) => items.map((item) => item.identity);
const today = Date.UTC(2026, 10, 22);
const todayPicks = ids(await discovery.recommendations(fakeContext(today, 'viewer')));
assert.deepEqual(ids(await discovery.recommendations(fakeContext(today + 120000, 'viewer'))), todayPicks);
assert.notDeepEqual(ids(await discovery.recommendations(fakeContext(today + 86400000, 'viewer'))).slice(0, 24), todayPicks.slice(0, 24));
assert.notDeepEqual(ids(await discovery.recommendations(fakeContext(today, 'other'))).slice(0, 24), todayPicks.slice(0, 24));

let pagesRequested = 0;
const upstream = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const key = /^\/meta\/movie\/([^/]+)\.json$/.exec(path)?.[1];
  const extra = /\/skip=\d+\.json$/.test(path);
  if (extra) pagesRequested++;
  const body = path === '/manifest.json' ? {
    id: addonId, name: 'Discovery fixture', version: '1.0.0',
    resources: ['catalog', 'meta'], types: ['movie'],
    catalogs: [{ type: 'movie', id: 'catalog', extra: [{ name: 'skip' }] }],
  } : path.startsWith('/catalog/') ? { metas: extra ? extraPage : defaultPage }
    : { meta: [...defaultPage, ...extraPage].find((item) => item.id === key) || null };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const addonUrl = `http://127.0.0.1:${upstream.address().port}/manifest.json`;

let hub;
try {
  hub = await bootHub({
    label: 'home-discovery',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: addonUrl, LIVE_URL: 'off', FRAMEXTV_ENABLED: '0' },
    profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult' }, { id: 'kid', name: 'Kid', kind: 'kids', age: 11 }],
    seedFiles: { 'addons.json': { addons: [{ id: addonId, url: addonUrl, enabled: true }] } },
  });
  const home = async (profile) => {
    const response = await hub.get(`/app/v1/home?profile=${profile}`);
    assert.equal(response.status, 200, response.text.slice(0, 300));
    return response.json.rows;
  };
  const identity = `${addonId}:main-0`;
  await home('viewer');
  const progress = await hub.post('/app/v1/progress', { profile: 'viewer', identity, type: 'movie', positionMs: 12000, watchedMs: 12000 });
  assert.equal(progress.status, 200, progress.text);

  let rows;
  for (let n = 0; n < 12; n++) {
    rows = await home('viewer');
    if (rows.find((row) => row.id === 'discover')?.items.some((item) => item.identity.includes(':deep-'))) break;
    await delay(100);
  }
  const row = (id) => rows.find((entry) => entry.id === id);
  assert.ok(row('continue')?.items.some((item) => item.identity === identity));
  assert.ok(row('discover').items.some((item) => item.identity.includes(':deep-')));
  assert.equal(row('discover').items.length, 24);
  assert.ok(row('discover').total > 24);
  assert.ok(pagesRequested > 0);
  const visible = ids(rows.filter((entry) => entry.id !== 'hero')
    .flatMap((entry) => entry.items).filter((item) => item.type === 'movie'));
  const repeats = visible.filter((identity, i) => visible.indexOf(identity) !== i);
  const repeatedRows = repeats.map((identity) => rows.filter((row) => row.items.some((item) => item.identity === identity)).map((row) => row.id));
  assert.ok(repeatedRows.every((list) => list.every((id) => ['continue', 'mylist', 'top10'].includes(id))),
    JSON.stringify(repeatedRows));

  const section = await hub.get('/app/v1/row/discover?profile=viewer');
  assert.equal(section.status, 200, section.text.slice(0, 300));
  assert.equal(section.json.items.length, row('discover').total);
  assert.ok(section.json.items.length > row('discover').items.length);
  assert.ok(section.json.items.every((item) => item.identity !== identity));
  assert.ok(!(await home('kid')).some((entry) => entry.id === 'discover'));
  assert.equal((await hub.get('/app/v1/row/discover?profile=kid')).status, 403);
  console.log('HOME DISCOVERY OK — stable daily rotation, deeper pages, distinct home previews, See all and profile policy');
} finally {
  if (hub) await hub.close();
  await new Promise((resolve) => upstream.close(resolve));
}
