import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub } from './_hub.mjs';

const title = 'Same Label Fixture';
const remoteId = 'tt1239876';
const identity = 'imdb:' + remoteId;
const separateId = 'tt1239877';
const meta = id => ({ id, type: 'movie', name: title, year: 2025, certification: 'PG' });
const profile = 'test-viewer';
const hashes = ['1'.repeat(40), '2'.repeat(40)];
const streams = hashes.map(infoHash => ({
  infoHash,
  name: title + '\n1080p WEB-DL',
  title: title + ' (2025) 1080p WEB-DL 💾 900 MB 👤 50',
}));

const addon = http.createServer((req, res) => {
  let body;
  if (req.url === '/manifest.json') {
    body = { id: 'fixture.copyids', version: '1.0.0', name: title, resources: ['catalog', 'meta', 'stream'],
      types: ['movie'], catalogs: [{ type: 'movie', id: 'fixture', extra: [{ name: 'search' }] }] };
  } else if (req.url.startsWith('/catalog/movie/fixture')) {
    body = { metas: [meta(remoteId), meta(remoteId), meta(separateId)] };
  } else if (req.url === '/meta/movie/' + remoteId + '.json') {
    body = { meta: meta(remoteId) };
  } else if (req.url === '/stream/movie/' + remoteId + '.json') {
    body = { streams: [...streams, streams[0]] };
  }
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body || {}));
});
await new Promise(resolve => addon.listen(0, '127.0.0.1', resolve));
let hub;
try {
  hub = await bootHub({
    label: 'same-label-copies',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: '', DEBRID_ENABLED: '0' },
    profiles: [{ id: profile, name: 'Viewer', kind: 'adult', age: 18 }],
    seedFiles: { 'addons.json': { addons: [{
      id: 'fixture.copyids', name: title, url: `http://127.0.0.1:${addon.address().port}/manifest.json`,
      enabled: true, provenance: { kind: 'manual' },
    }] } },
  });
  const search = await hub.get('/app/v1/search?' + new URLSearchParams({ q: title, profile }));
  assert.equal(search.status, 200, search.text);
  assert.deepEqual(search.json.items.map(item => item.identity).sort(),
    [identity, 'imdb:' + separateId].sort(), search.text);

  const press = (route, extra = {}) => hub.post('/app/v1/' + route, {
    identity, profile, type: 'movie', torrentClient: true, ...extra,
  });
  const opened = await press('play');
  assert.equal(opened.status, 200, opened.text);
  const first = opened.json.picked;
  const second = opened.json.alternatives.find(s => s.label === first.label);
  assert.ok(second?.id && second.id !== first.id, opened.text);

  const switched = await press('switch', { exclude: [first.id] });
  assert.equal(switched.status, 200, switched.text);
  assert.equal(switched.json.picked.id, second.id);
  const urls = [opened.json.url, switched.json.url];
  assert.ok(hashes.every(hash => urls.some(url => url.includes(hash))), JSON.stringify(urls));

  const pinned = await press('switch', { source: second, exclude: [first.id] });
  assert.equal(pinned.status, 200, pinned.text);
  assert.equal(pinned.json.url, switched.json.url);
  const stale = await press('switch', { source: { ...second, id: 'src-stale' } });
  assert.equal(stale.status, 404, stale.text);
  console.log('SAME LABEL COPIES OK — duplicate entry collapsed, exact distinct copies resolved and switched');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => addon.close(resolve));
}
