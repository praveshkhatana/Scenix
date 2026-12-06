import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub, request } from './_hub.mjs';

const galleryAlbum = '10000000-0000-0000-0000-000000000001';
const saverAlbum = '10000000-0000-0000-0000-000000000002';
const image = '20000000-0000-0000-0000-000000000001';
const video = '20000000-0000-0000-0000-000000000002';
const saver = '20000000-0000-0000-0000-000000000003';
const libraryOnly = '20000000-0000-0000-0000-000000000004';
const key = 'immich-fixture-key';
const gate = 'scenix-fixture-hub';
const basic = 'Basic ' + Buffer.from('test:' + gate).toString('base64');
const root = '/app/v1/immich';
const item = (id, type, originalFileName) => ({ id, type, originalFileName, fileCreatedAt: '2026-10-13T11:00:00.000Z' });
const calls = [];
let unavailableAlbum = '';
let timelineSearches = 0;
const reply = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const upstream = http.createServer(async (req, res) => {
  if (req.headers['x-api-key'] !== key || req.url.includes(key)) return reply(res, 401, {});
  calls.push(req.method + ' ' + req.url);
  if (req.url === '/api/albums') {
    return reply(res, 200, [
      { id: galleryAlbum, albumName: 'Road Trip', assetCount: 2 },
      { id: saverAlbum, albumName: 'Garden', assetCount: 1 },
    ]);
  }
  if (req.method === 'POST' && req.url === '/api/search/metadata') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.orderBy.direction, 'desc');
    assert.equal('albumIds' in body, false, 'structured searches send no legacy fields');
    const [album] = body.filter.albumIds?.any || [];
    if (!album) {
      timelineSearches++;
      assert.deepEqual(body.filter.visibility, { eq: 'timeline' });
      assert.deepEqual(body.filter.type.in, ['IMAGE', 'VIDEO']);
      const items = body.cursor ? [item(video, 'VIDEO', 'Bridge.mp4')] : [item(libraryOnly, 'IMAGE', 'Library.jpg')];
      return reply(res, 200, { assets: { items, nextCursor: body.cursor ? null : 'library-cursor' } });
    }
    if (album === unavailableAlbum) return reply(res, 404, {});
    if (album === galleryAlbum) {
      const items = body.cursor ? [item(video, 'VIDEO', 'Bridge.mp4')] : [item(image, 'IMAGE', 'Coast.jpg')];
      return reply(res, 200, { assets: { items, nextCursor: body.cursor ? null : 'gallery-cursor' } });
    }
    assert.equal(album, saverAlbum);
    assert.deepEqual(body.filter.type.in, ['IMAGE']);
    return reply(res, 200, { assets: { items: [item(saver, 'IMAGE', 'Orchid.jpg')], nextCursor: null } });
  }
  if (req.url === '/api/assets/' + video + '/video/playback') {
    assert.equal(req.headers.range, 'bytes=2-5');
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 2-5/10', 'Accept-Ranges': 'bytes' });
    res.end('3456');
    return;
  }
  if (req.url === '/api/assets/' + image + '/thumbnail?size=preview') {
    res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('fixture-photo');
    return;
  }
  if (req.url === '/api/assets/' + saver + '/thumbnail?size=preview') {
    res.writeHead(302, { Location: '/secret' }).end();
    return;
  }
  reply(res, 404, {});
});

await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
let hub;
try {
  hub = await bootHub({
    label: 'immich-gallery',
    profiles: [
      { id: 'alpha', name: 'Alpha', kind: 'adult' },
      { id: 'beta', name: 'Beta', kind: 'adult' },
      { id: 'kid', name: 'Kid', kind: 'kids', age: 8 },
    ],
    env: {
      HUB_TOKEN: gate,
      IMMICH_URL: 'http://127.0.0.1:' + upstream.address().port + '/api/',
      IMMICH_API_KEY: key,
      FRAMEXTV_ENABLED: '0',
      SEED_ADDON_URLS: '',
    },
  });
  const call = (method, route, body, headers = {}) =>
    request(hub.base, method, root + route, body, { Authorization: basic, ...headers });
  const open = async (profile) => {
    const answer = await call('POST', '/session', { profile });
    assert.equal(answer.status, 200, answer.text);
    assert.match(answer.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
    assert.equal(answer.text.includes(key), false);
    return { answer, Cookie: answer.headers['set-cookie'][0].split(';')[0] };
  };

  assert.equal((await call('GET', '/albums')).status, 401);
  assert.equal((await call('POST', '/session', { profile: 'kid' })).status, 403);
  assert.equal(calls.length, 0, 'denied routes never contact Immich');
  const { Cookie } = await open('alpha');
  const headers = { Cookie };
  const albums = await call('GET', '/albums', null, headers);
  assert.deepEqual(albums.json.albums.map(a => a.name), ['Garden', 'Road Trip']);
  assert.equal(albums.headers['access-control-allow-origin'], undefined);
  assert.equal((await call('GET', '/albums', null, { ...headers, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await call('GET', '/media/' + libraryOnly + '/photo', null, headers)).status, 404);
  const defaultGallery = await call('GET', '/gallery', null, headers);
  assert.equal(defaultGallery.json.album, null);
  assert.equal(defaultGallery.json.items[0].id, libraryOnly);
  assert.equal((await call('GET', '/screensaver', null, headers)).json.items.length, 0);
  const bindings = {
    galleryAlbum, screensaverMode: 'album', screensaverAlbum: saverAlbum, screensaverVideo: false, idleMinutes: 5,
  };
  assert.equal((await call('PUT', '/preferences', bindings, headers)).status, 200);
  unavailableAlbum = galleryAlbum;
  const timelineSearchesBeforeError = timelineSearches;
  assert.equal((await call('GET', '/gallery', null, headers)).status, 404);
  assert.equal(timelineSearches, timelineSearchesBeforeError, 'a failed album never becomes a timeline search');
  unavailableAlbum = '';
  const first = await call('GET', '/gallery', null, headers);
  assert.equal(first.json.album, galleryAlbum);
  assert.equal(first.json.items[0].caption, 'Coast.jpg');
  const photo = await call('GET', first.json.items[0].media.slice(root.length), null, headers);
  assert.equal(photo.text, 'fixture-photo');
  assert.equal(photo.headers['cache-control'], 'private, no-store');
  assert.equal((await call('GET', '/screensaver?cursor=gallery-cursor', null, headers)).status, 400);
  assert.equal((await call('GET', '/gallery?view=library&cursor=gallery-cursor', null, headers)).status, 400);
  assert.equal((await call('GET', '/screensaver?view=library', null, headers)).status, 400);
  const full = await call('GET', '/gallery?view=library', null, headers);
  assert.equal(full.json.album, null);
  assert.equal(full.json.items[0].id, libraryOnly);
  assert.equal((await call('GET', '/gallery?cursor=library-cursor', null, headers)).status, 400);
  const more = await call('GET', '/gallery?view=library&cursor=library-cursor', null, headers);
  assert.equal(more.json.items[0].id, video);
  assert.equal(more.json.next, null);
  const second = await call('GET', '/gallery?cursor=gallery-cursor', null, headers);
  assert.equal(second.json.items[0].caption, 'Bridge.mp4');
  const playback = await call('GET', second.json.items[0].media.slice(root.length), null, { ...headers, Range: 'bytes=2-5' });
  assert.equal(playback.status, 206);
  assert.equal(playback.text, '3456');
  const screensaver = await call('GET', '/screensaver', null, headers);
  assert.equal(screensaver.json.album, saverAlbum);
  assert.equal(screensaver.json.items[0].caption, 'Orchid.jpg');
  assert.equal((await call('GET', screensaver.json.items[0].media.slice(root.length), null, headers)).status, 502);
  assert.ok(!calls.some(url => url.includes('/secret')), 'redirect must never carry the API key');

  const beta = await open('beta');
  assert.equal(beta.answer.json.prefs.galleryAlbum, '');
  assert.equal((await call('GET', first.json.items[0].media.slice(root.length), null, { Cookie: beta.Cookie })).status, 404);
  const saved = await call('PUT', '/preferences', { ...bindings, galleryAlbum: saverAlbum }, headers);
  assert.equal(saved.status, 200, saved.text);
  assert.equal((await call('GET', first.json.items[0].media.slice(root.length), null, headers)).status, 404);
  assert.equal((await call('DELETE', '/session', null, headers)).status, 200);
  assert.equal((await call('GET', '/gallery', null, headers)).status, 401);

  const lock = await request(hub.base, 'POST', '/app/v1/settings/lock', { enabled: true, pin: '4189' }, { Authorization: basic });
  assert.equal(lock.status, 200, lock.text);
  assert.equal((await call('GET', '/albums', null, { Cookie: beta.Cookie })).status, 401, 'setting a PIN revokes the prior Gallery window');
  const noPin = await call('POST', '/session', { profile: 'alpha' });
  assert.equal(noPin.status, 403);
  assert.equal(noPin.json.sessionRequired, true);
  const unlock = await request(hub.base, 'POST', '/app/v1/settings/unlock', { pin: '4189' }, { Authorization: basic });
  assert.equal(unlock.status, 200);
  const opened = await call('POST', '/session', { profile: 'alpha' }, { 'x-scenix-admin-session': unlock.json.adminSession });
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.json.prefs.galleryAlbum, saverAlbum);
  console.log('IMMICH GALLERY OK — album-free library, scoped pagination, profile isolation, media ranges and private access');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
