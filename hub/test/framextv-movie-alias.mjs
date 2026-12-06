import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub } from './_hub.mjs';

const profile = 'fixture';
const canonical = 'imdb:tt34498564';
const legacy = 'framextv:1384514';
const title = 'The Vvaan';
const movie = (id, name = title) => ({ id, type: 'movie', title: name, year: 2026 });
const framexMovie = movie('1384514');
let reportedMovie = 'tt34498564';
const upstream = http.createServer((req, res) => {
  const target = new URL(req.url, 'http://127.0.0.1');
  let answer;
  switch (target.pathname) {
    case '/manifest.json':
      answer = {
        id: 'fixture.imdb', name: 'IMDb fixture', version: '1.0.0',
        resources: ['catalog', 'meta'], types: ['movie'],
        catalogs: [{ type: 'movie', id: 'movies', extra: [{ name: 'search' }] }],
      };
      break;
    case '/meta/movie/tt34498564.json':
      answer = { meta: { id: 'tt34498564', type: 'movie', name: title + ': Force of the Forrest', year: 2026 } };
      break;
    case '/api/search':
      answer = { results: [framexMovie, movie('1827341', title + ' 2'), movie('5678')] };
      break;
    case '/api/movies/1384514':
    case '/api/movies/tt34498564':
      answer = { ...framexMovie, release_date: '2026-09-25' };
      break;
    case '/api/stream':
      answer = target.searchParams.get('id') === '1384514' ? {
        imdbId: reportedMovie,
        sources: ['first', 'second'].map(file => ({
          url: 'https://example.test/' + file + '.mp4', type: 'mp4', quality: 'Auto', server: 'Fixture Server',
        })),
      } : { success: false, sources: [] };
      break;
    default:
      if (target.pathname.startsWith('/catalog/movie/movies')) {
        answer = { metas: [
          { id: 'tt34498564', type: 'movie', name: title + ': Force of the Forrest', year: 2026 },
          { id: 'tt51201275', type: 'movie', name: title + ' 2' },
        ] };
      } else {
        answer = { results: [] };
      }
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(answer));
});

await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + upstream.address().port;
let hub;
try {
  hub = await bootHub({
    label: 'framextv-movie-alias',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: base + '/manifest.json', DEBRID_ENABLED: '0', FRAMEXTV_API: base },
    profiles: [{ id: profile, name: 'Viewer', kind: 'adult', age: 18 }],
    seedFiles: { 'addons.json': { addons: [
      { id: 'framextv', native: true, enabled: true },
      { id: 'fixture.imdb', name: 'IMDb fixture', url: base + '/manifest.json', enabled: true },
    ] } },
  });
  const search = await hub.get('/app/v1/search?' + new URLSearchParams({ q: title, profile }));
  assert.equal(search.status, 200, search.text);
  assert.deepEqual(search.json.items.map(item => item.identity).sort(),
    [canonical, 'imdb:tt51201275', 'framextv:5678'].sort(), search.text);
  const detail = async identity => hub.get('/app/v1/meta/' + encodeURIComponent(identity) +
    '?' + new URLSearchParams({ profile, type: 'movie' }));
  for (const identity of [canonical, legacy]) {
    const response = await detail(identity);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.sources.length, 2, response.text);
    assert.ok(response.json.sources.every(source => source.kind === 'http' && source.id), response.text);
    assert.equal(new Set(response.json.sources.map(source => source.id)).size, 2, response.text);
  }
  const options = { identity: canonical, profile, type: 'movie', container: 'any', fast: true };
  const play = await hub.post('/app/v1/play', options);
  assert.equal(play.status, 200, play.text);
  assert.equal(play.json.picked.label, 'Auto · Fixture Server');
  assert.equal(play.json.alternatives.length, 1, play.text);
  assert.ok(!play.json.alternatives[0].mislabeled, play.text);
  reportedMovie = 'tt7654321';
  const mismatch = await hub.post('/app/v1/switch', { ...options, exclude: [play.json.picked.id] });
  assert.ok([404, 503].includes(mismatch.status), mismatch.text);
  assert.ok(!mismatch.json.url, mismatch.text);
  assert.ok(mismatch.json.tried.some(reason => /no play target/.test(reason)), mismatch.text);
  console.log('FRAMEXTV MOVIE ALIAS OK — one tile, two copies, working provider-label Play, mismatched remint refused');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
