import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub } from './_hub.mjs';

const addonId = 'fixture.kids-age-evidence';
const title = (id, name, genres, certification) => ({
  id, name: 'Evidence Fixture ' + name, type: 'series', year: 2024, genres, certification,
});
const titles = [
  title('unknown-animation', 'Unrated Animation', ['Animation', 'Comedy']),
  title('family', 'Family', ['Animation', 'Family']),
  title('children', 'Children', ['Animation', 'Children']),
  title('rated-pg', 'Rated PG', ['Animation'], 'PG'),
  title('rated-tv14', 'Rated TV-14', ['Animation'], 'TV-14'),
];
const identity = id => addonId + ':' + id;
const upstream = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  let answer;
  if (path === '/manifest.json') {
    answer = {
      id: addonId, name: 'Age evidence fixture', version: '1.0.0',
      resources: ['catalog', 'meta'], types: ['series'],
      catalogs: [{ type: 'series', id: 'series', extra: [{ name: 'search' }, { name: 'genre' }] }],
    };
  } else if (path.startsWith('/catalog/series/series/')) {
    const genre = /\/genre=([^&.]+)/.exec(path);
    answer = { metas: genre ? titles.filter(item => item.genres.includes(decodeURIComponent(genre[1]))) : titles };
  } else {
    const id = /^\/meta\/series\/([^/]+)\.json$/.exec(path)?.[1];
    answer = { meta: titles.find(item => item.id === id) || null };
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(answer));
});

await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const addonUrl = 'http://127.0.0.1:' + upstream.address().port + '/manifest.json';
let hub;
try {
  hub = await bootHub({
    label: 'kids-title-age-evidence',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: addonUrl, LIVE_URL: 'off', FRAMEXTV_ENABLED: '0' },
    profiles: [
      { id: 'kid', name: 'Kid', kind: 'kids', age: 11 },
      { id: 'teen', name: 'Teen', kind: 'kids', age: 16 },
      { id: 'adult', name: 'Adult', kind: 'adult', age: 40 },
    ],
    seedFiles: { 'addons.json': { addons: [{ id: addonId, url: addonUrl, enabled: true }] } },
  });
  const search = profile => hub.get('/app/v1/search?' + new URLSearchParams({ profile, q: 'Evidence Fixture' }));
  const meta = (profile, id) => hub.get('/app/v1/meta/' + encodeURIComponent(identity(id)) +
    '?' + new URLSearchParams({ profile, type: 'series' }));
  const fixtureIds = items => items.map(item => item.identity).filter(id => id.startsWith(addonId + ':')).sort();
  const allowed = ['family', 'children', 'rated-pg'];
  for (const [profile, ids] of [
    ['kid', allowed],
    ['teen', [...allowed, 'rated-tv14']],
    ['adult', titles.map(item => item.id)],
  ]) {
    const response = await search(profile);
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(fixtureIds(response.json.items), ids.map(identity).sort());
  }
  // Home shelves are cache-fed: the first hit warms the fixture catalog and a later one
  // carries it, exactly like the ranked-row tests. Poll the way they do instead of
  // demanding the very first response already be warm; the assertion below stays strict.
  let shelves = [];
  for (let attempt = 0; attempt < 25; attempt++) {
    const home = await hub.get('/app/v1/home?profile=kid');
    assert.equal(home.status, 200, home.text);
    shelves = home.json.rows.flatMap(row => row.items);
    if (new Set(fixtureIds(shelves)).size >= allowed.length) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.deepEqual([...new Set(fixtureIds(shelves))], allowed.map(identity).sort(),
    'a catalogue shelf should only show fixtures with age evidence the child can watch');
  const hidden = await meta('kid', 'unknown-animation');
  assert.equal(hidden.status, 403, hidden.text);
  assert.equal(hidden.json.droppedByRule, 'maturity', hidden.text);
  for (const [profile, id] of [['kid', 'rated-pg'], ['kid', 'family'], ['teen', 'rated-tv14'], ['adult', 'unknown-animation']]) {
    const response = await meta(profile, id);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.identity, identity(id), response.text);
  }
  console.log('KIDS TITLE AGE EVIDENCE OK — Home, Search, and Details honor rating and child audience evidence');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
