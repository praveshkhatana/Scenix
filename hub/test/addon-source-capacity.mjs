import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { bootHub } from './_hub.mjs';

const profile = 'viewer';
const id = 'tt1239876';
const meta = { id, type: 'movie', name: 'A Wide Release', year: 2025, certification: 'PG' };
const streams = Array.from({ length: 44 }, (_, index) => {
  const quality = ['2160p', '1080p', '720p', '480p'][index % 4];
  return {
    infoHash: (index + 1).toString(16).padStart(40, '0'),
    name: 'Fixture ' + quality,
    title: `${meta.name} (2025) ${quality} WEB-DL 💾 900 MB 👤 ${60 - index}`,
  };
});
const searches = [];
let recoveryInFlight = 0;
let peakRecovery = 0;
const addon = http.createServer(async (req, res) => {
  // Permanent trace: which paths the hub actually asks this fixture for, and what each answered. A 404 on
  // any path marks the addon host down for the failure cooldown, which takes later fetches with it.
  res.on('finish', () => console.log('[capacity-fixture] ' + req.method + ' ' + req.url + ' -> ' + res.statusCode));
  let body;
  if (req.url === '/manifest.json') {
    body = { id: 'fixture.capacity', version: '1.0.0', name: 'Fixture Capacity',
      resources: ['catalog', 'meta', 'stream'], types: ['movie'],
      catalogs: [{ type: 'movie', id: 'fixture', extra: [{ name: 'search' }] }] };
  } else if (req.url.startsWith('/catalog/movie/fixture/')) {
    const query = new URLSearchParams(req.url.split('/').at(-1).replace(/\.json$/, '')).get('search');
    if (query) searches.push(query);
    if (query === 'throttle') {
      res.writeHead(429, { 'Retry-After': '1' });
      res.end();
      return;
    }
    if (query?.startsWith('recover')) {
      recoveryInFlight++;
      peakRecovery = Math.max(peakRecovery, recoveryInFlight);
      await delay(400);
      recoveryInFlight--;
    }
    body = { metas: [meta] };
  } else if (req.url === '/catalog/movie/fixture.json') {
    // The hub asks the bare catalog path as well; a 404 here marked the addon host down for 60 s and took
    // every later fetch with it, so the detail probe never reached the stream route.
    body = { metas: [] };
  } else if (req.url === `/meta/movie/${id}.json`) {
    body = { meta };
  } else if (req.url === `/stream/movie/${id}.json`) {
    body = { streams: [...streams, streams[0]] };
  }
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body || {}));
});

await new Promise(resolve => addon.listen(0, '127.0.0.1', resolve));
let hub;
try {
  hub = await bootHub({
    label: 'addon-source-capacity',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: '' },
    profiles: [{ id: profile, name: 'Viewer', kind: 'adult', age: 18 }],
    seedFiles: {
      'settings.json': { addons: { maxSources: 12 } },
      'addons.json': { addons: [{
        id: 'fixture.capacity', name: 'Fixture Capacity', url: `http://127.0.0.1:${addon.address().port}/manifest.json`,
        enabled: true, provenance: { kind: 'manual' },
      },
        // This gate measures ONE add-on's share of the source cap. Left enabled, the built-ins and the
        // bundled seeds also answer the same imdb identity with their own capped lists, and the merge
        // legitimately stacks them - the count then measures everybody, not the cap. Isolate the
        // responder under test; the cap, the PUT expansion, and the throttle/recovery probes below
        // all run against this add-on alone.
        ...['live-tv', 'kids-yt', 'local-files', 'public-domain', 'framextv', 'igc', 'audio-pack']
          .map((id) => ({ id, name: id, native: true, enabled: false })),
        ...['cinemeta', 'opensubtitles', 'watchhub'].map((id) => ({ id, name: id, enabled: false })),
      ] },
    },
  });
  const search = q => hub.get('/app/v1/search?' + new URLSearchParams({ q, profile }));
  const detail = () => hub.get('/app/v1/meta/' + encodeURIComponent('imdb:' + id) + '?type=movie&profile=' + profile);
  const list = await search(meta.name);
  assert.equal(list.status, 200, list.text);
  const original = await detail();
  assert.equal(original.json.sources.length, 12, original.text.slice(0, 500));
  const settings = await hub.put('/app/v1/settings', { addons: { maxSources: 36 } });
  assert.equal(settings.status, 200, settings.text);
  const expanded = await detail();
  assert.equal(expanded.json.sources.length, 36, expanded.text.slice(0, 500));
  assert.ok(expanded.json.sources.some(source => source.quality === '480p'));
  assert.equal(new Set(expanded.json.sources.map(source => source.id)).size, 36);

  await search('throttle');
  assert.ok(searches.includes('throttle'));
  await search('blocked');
  assert.ok(!searches.includes('blocked'));
  await delay(1100);
  await Promise.all([search('recover one'), search('recover two')]);
  assert.equal(peakRecovery, 1);
  await search('reopened');
  assert.ok(searches.includes('reopened'));
  console.log('ADDON CAPACITY OK — 36 distinct varied copies, cached response re-ranked, Retry-After and one recovery probe');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => addon.close(resolve));
}
