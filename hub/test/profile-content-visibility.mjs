import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub } from './_hub.mjs';

const addon = 'fixture.catalog';
const title = { id: 'sample', type: 'movie', name: 'Faye Reagan fixture', genres: ['Family'], certification: 'G' };
const id = addon + ':' + title.id;
const upstream = http.createServer((req, res) => {
  const body = req.url === '/manifest.json' ? {
    id: addon, name: 'Restricted fixture', version: '1.0.0', resources: ['catalog', 'meta'],
    types: ['movie'], behaviorHints: { adult: true },
    catalogs: [{ type: 'movie', id: 'sample', extra: [{ name: 'search' }] }],
  } : req.url.startsWith('/catalog/') ? { metas: [title] } : { meta: title };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + upstream.address().port + '/manifest.json';
let hub;
try {
  hub = await bootHub({
    label: 'profile-content-visibility',
    profiles: [
      { id: 'on', name: 'On', kind: 'adult', prefs: { xxxEnabled: true } },
      { id: 'off', name: 'Off', kind: 'adult', xxxEnabled: true, prefs: { xxxEnabled: false } },
      { id: 'kid', name: 'Kid', kind: 'kids', age: 12, xxxEnabled: true, prefs: { xxxEnabled: true } },
    ],
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: url, LIVE_URL: 'off', FRAMEXTV_ENABLED: '0' },
    seedFiles: { 'addons.json': { addons: [{ id: addon, url, enabled: true }] } },
  });
  const query = async (path, profile) => {
    const r = await hub.get('/app/v1/' + path + (path.includes('?') ? '&' : '?') + 'profile=' + profile);
    assert.equal(r.status, 200, path + ': ' + r.text.slice(0, 220));
    return r.json;
  };
  const search = p => query('search?q=Faye%20Reagan', p);
  const suggest = p => query('search/suggest?q=Faye', p);
  const row = await search('on');
  assert.ok(row.items.some(it => it.identity === id && it.tier === 3), 'consented profile sees flagged, neutrally named title');
  assert.ok((await suggest('on')).some(it => it.id === id));
  for (const p of ['off', 'kid']) {
    assert.ok(!(await search(p)).items.some(it => it.identity === id), p + ' search');
    assert.ok(!(await suggest(p)).some(it => it.id === id), p + ' suggestions');
  }
  const saved = { profile: 'on', identity: id, type: 'movie', positionMs: 32000, durationMs: 180000 };
  assert.equal((await hub.post('/app/v1/progress', saved)).status, 200);
  assert.equal((await hub.post('/app/v1/list', { ...saved, add: true })).status, 200);
  assert.equal((await query('row/continue', 'on')).xxxEnabled, true);
  assert.ok((await query('list', 'on')).ids.includes(id));
  assert.equal((await hub.post('/app/v1/prefs', { profile: 'on', xxxEnabled: false })).status, 200);
  assert.ok(!(await query('list', 'on')).ids.includes(id));
  assert.ok(!(await suggest('on')).some(it => it.id === id));
  assert.ok(!(await search('on')).items.some(it => it.identity === id));
  assert.equal((await query('progress?identity=' + encodeURIComponent(id), 'on')).progress, null);
  assert.equal((await hub.post('/app/v1/progress', saved)).status, 403);
  const home = await query('home', 'on');
  assert.equal(home.xxxEnabled, false);
  assert.ok(!home.rows.some(r => (r.items || []).some(it => it.identity === id)), 'stale home history');
  console.log('PROFILE VISIBILITY OK');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
