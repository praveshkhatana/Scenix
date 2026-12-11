import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tubeAccounts from '../core/tube-account.js';
import { bootHub } from './_hub.mjs';

const { ROOT, create, isPhoneRoute } = tubeAccounts;
const origin = 'https://pair.example.net';
const callback = origin + ROOT + '/callback';
const env = {
  SCENIX_YOUTUBE_WEB_CLIENT_ID: 'scenix-local-test.apps.googleusercontent.com',
  SCENIX_YOUTUBE_WEB_CLIENT_SECRET: 'fixture-client-secret',
  SCENIX_YOUTUBE_WEB_CALLBACK: callback,
};
const PIN = 'profile-pin-version';
const channelId = 'UC' + 'c'.repeat(22);
const profile = {
  adult: { id: 'adult', name: '<Adult>', kind: 'adult', pinVersion: PIN },
  other: { id: 'other', name: 'Other adult', kind: 'adult' },
  kid: { id: 'kid', name: 'Kid', kind: 'kids' },
};

function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-tube-account-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let instant = 1_000_000;
  let challenge;
  let usedCode;
  let cancelled = false;
  let revoked = false;
  let rotate = false;
  const people = structuredClone(profile);
  const accounts = create({
    dataDir, now: () => instant, env: options.env ?? env,
    fetch: async (input, init) => {
      const url = new URL(input);
      assert.equal(init.redirect, 'error');
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
        assert.equal(init.method, 'POST');
        assert.equal(init.body.get('client_secret'), env.SCENIX_YOUTUBE_WEB_CLIENT_SECRET);
        if (init.body.get('grant_type') === 'refresh_token') {
          assert.equal(init.body.get('refresh_token'), 'fixture-refresh-token');
          if (rotate) return Response.json({ error: 'invalid_grant' }, { status: 400 });
          return Response.json({ access_token: 'fixture-new-access-token', expires_in: 3600 });
        }
        assert.equal(init.body.get('grant_type'), 'authorization_code');
        usedCode = init.body.get('code');
        assert.equal(init.body.get('redirect_uri'), callback);
        assert.equal(crypto.createHash('sha256').update(init.body.get('code_verifier')).digest('base64url'), challenge);
        if (options.pauseExchange) await options.pauseExchange;
        return Response.json({ access_token: 'fixture-google-access-token', refresh_token: 'fixture-refresh-token', expires_in: 3600 });
      }
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/revoke') {
        assert.equal(init.body.get('token'), 'fixture-refresh-token');
        revoked = true;
        return new Response(null, { status: 200 });
      }
      assert.equal(url.hostname, 'www.googleapis.com');
      assert.match(init.headers.Authorization, /^Bearer fixture-(google|new)-access-token$/);
      if (url.pathname.endsWith('/subscriptions')) {
        return Response.json({ items: [{ snippet: { resourceId: { channelId } } }] });
      }
      if (url.pathname.endsWith('/playlistItems')) {
        assert.equal(url.searchParams.get('playlistId'), 'fixture-uploads');
        return Response.json({ items: [{ snippet: {
          title: 'An upload', resourceId: { videoId: '12345678901' },
          thumbnails: { medium: { url: 'https://i.ytimg.com/vi/12345678901/mqdefault.jpg' } },
        } }] });
      }
      assert(url.pathname.endsWith('/channels'));
      return Response.json({ items: [{
        id: channelId, snippet: { title: 'A Channel' },
        contentDetails: { relatedPlaylists: { uploads: 'fixture-uploads' } },
      }] });
    },
  });
  let proof = accounts.unlocked(people.adult, 'television');
  async function request(resource, { method = 'GET', body, token = proof?.token, phoneOrigin = origin,
    client = 'television' } = {}) {
    const url = new URL(resource, origin);
    const req = { method, headers: { 'x-scenix-tube-session': token } };
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(value) { this.body = value; },
    };
    await accounts.handle(req, res, url.pathname, url, {
      origin: phoneOrigin, disabled: !!options.disabled, client,
      profile: (id) => people[id],
      readBody: async () => body,
      send: (res, status, answer, type, headers) => { res.writeHead(status, headers); res.end(answer); },
    });
    return res;
  }
  const post = (action, body = {}, opts = {}) => request(ROOT + action, {
    method: 'POST', body: { profile: 'adult', ...body }, ...opts,
  });
  async function authorize(pair) {
    const scanned = await request(pair.url);
    assert.equal(scanned.status, 200);
    assert.match(scanned.body, /&lt;Adult&gt;/);
    const redirected = await request(pair.url, { method: 'POST' });
    assert.equal(redirected.status, 303);
    assert.equal(redirected.headers['Cache-Control'], 'no-store');
    const destination = new URL(redirected.headers.Location);
    assert.equal(destination.origin, 'https://accounts.google.com');
    assert.equal(destination.searchParams.get('response_type'), 'code');
    assert.equal(destination.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(destination.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.readonly');
    assert.equal(destination.searchParams.get('redirect_uri'), callback);
    challenge = destination.searchParams.get('code_challenge');
    assert.equal((await request(pair.url, { method: 'POST' })).status, 410);
    return callback + '?state=' + destination.searchParams.get('state') + '&code=provider-code';
  }
  return {
    dataDir, request, post, authorize, people,
    unlock: () => { proof = accounts.unlocked(people.adult, 'television'); },
    advance: (ms) => { instant += ms; },
    credentialsSent: () => usedCode,
    revoked: () => revoked,
    invalidate: () => { rotate = true; },
  };
}

test('links by phone, confines the grant to the profile, reads subscriptions, refreshes and disconnects', async (t) => {
  const f = fixture(t);
  const status = ROOT + '?profile=adult';
  assert.equal(isPhoneRoute(ROOT + '/authorize', 'POST'), true);
  assert.equal(isPhoneRoute(ROOT + '/pair', 'POST'), false);
  assert.equal((await f.request(status, { token: '' })).status, 403);
  assert.equal((await f.request(status, { client: 'another device' })).status, 403);
  assert.equal((await f.post('/pair', { profile: 'kid' })).status, 403);
  const pair = (await f.post('/pair')).body;
  assert.equal((await f.post('/poll', { poll: pair.poll })).body.status, 'pending');
  assert.equal((await f.post('/poll', { profile: 'other', poll: pair.poll })).body.status, 'expired');
  assert.equal((await f.request(pair.url, { phoneOrigin: 'http://192.168.10.20:8788' })).status, 404);
  assert.doesNotMatch(pair.url, new RegExp(pair.poll));
  const returnUrl = await f.authorize(pair);
  const completed = await f.request(returnUrl);
  assert.equal(completed.status, 200);
  assert.equal(f.credentialsSent(), 'provider-code');
  assert.doesNotMatch(completed.body, /fixture-google-access-token|fixture-refresh-token/);
  assert.equal((await f.request(returnUrl)).status, 410);
  assert.equal((await f.post('/poll', { poll: pair.poll })).body.status, 'linked');
  assert.deepEqual((await f.request(status)).body, { enabled: true, linked: true, title: 'A Channel' });
  assert.equal((await f.request(ROOT + '?profile=other')).body.linked, false);
  const listing = ROOT + '/subscriptions?profile=adult';
  assert.equal((await f.request(listing)).body.videos[0].title, 'An upload');
  const file = path.join(f.dataDir, 'tube-accounts.json');
  // libuv synthesises POSIX mode bits from Windows file attributes: chmod 0600/0400 both land as 0666 on
  // win32, so the write-time intent (core/tube-account.js writes with mode 0o600) can only be asserted here
  // where the OS actually stores permissions.
  const expectedMode = process.platform === 'win32' ? 0o666 : 0o600;
  assert.equal(fs.statSync(file).mode & 0o777, expectedMode);
  assert.match(fs.readFileSync(file, 'utf8'), /fixture-refresh-token/);
  f.advance(3_550_000);
  const reloaded = create({ dataDir: f.dataDir, env });
  assert.equal(reloaded.configured, true);
  assert.equal((await f.request(status)).status, 403);
  f.unlock();
  assert.equal((await f.request(listing)).body.videos[0].title, 'An upload');
  f.advance(3_550_000);
  f.unlock();
  f.invalidate();
  assert.deepEqual((await f.request(listing)).body, { linked: false, videos: [] });
  const second = fixture(t);
  const secondPair = (await second.post('/pair')).body;
  await second.request(await second.authorize(secondPair));
  assert.equal((await second.post('/disconnect')).body.linked, false);
  assert.equal(second.revoked(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(second.dataDir, 'tube-accounts.json'), 'utf8')), {});
});

test('unconfigured or cleartext deployments are disabled, and cancelled and expired pairs cannot link', async (t) => {
  for (const testEnv of [{}, { ...env, SCENIX_YOUTUBE_WEB_CALLBACK: 'http://192.168.10.20' + ROOT + '/callback' }]) {
    const f = fixture(t, { env: testEnv });
    assert.deepEqual((await f.request(ROOT)).body, { enabled: false });
    assert.equal((await f.post('/pair')).status, 503);
  }
  const f = fixture(t);
  const first = (await f.post('/pair')).body;
  const returnUrl = await f.authorize(first);
  assert.equal((await f.post('/cancel', { poll: first.poll })).body.status, 'cancelled');
  assert.equal((await f.request(returnUrl)).status, 410);
  const second = (await f.post('/pair')).body;
  f.advance(300_001);
  assert.equal((await f.request(second.url)).status, 410);
  assert.equal((await f.post('/poll', { poll: second.poll })).body.status, 'expired');
  assert.equal(f.credentialsSent(), undefined);
});

test('cancelling during Google exchange or changing the PIN prevents linking', async (t) => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { pauseExchange: waiting });
  const pair = (await f.post('/pair')).body;
  const returning = f.request(await f.authorize(pair));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await f.post('/cancel', { poll: pair.poll })).body.status, 'cancelled');
  release();
  assert.equal((await returning).status, 410);
  const next = (await f.post('/pair')).body;
  f.people.adult.pinVersion = 'changed';
  assert.equal((await f.request(next.url)).status, 410);
  assert.equal((await f.post('/poll', { poll: next.poll })).body.status, 'expired');
  assert.equal((await f.request(ROOT + '?profile=adult')).status, 403);
});

test('Hub routes a browser form through a route-only HTTPS host without exposing the account API', async (t) => {
  const hub = await bootHub({
    label: 'tube-account-http',
    env: { ...env, HUB_TOKEN: 'fixture-hub-token', LOG_REQUESTS: '1' },
    profiles: [
      { id: 'adult', name: 'Adult', kind: 'adult', age: 40, pin: '1515' },
      { id: 'kid', name: 'Kid', kind: 'kids', age: 10 },
    ],
  });
  t.after(() => hub.close());
  const lan = { Authorization: 'Bearer fixture-hub-token', 'User-Agent': 'TV fixture' };
  const tls = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'pair.example.net' };
  assert.equal((await hub.get(ROOT + '?profile=adult', tls)).status, 401);
  assert.equal((await hub.post(ROOT + '/pair', { profile: 'kid' }, lan)).status, 403);
  assert.equal((await hub.post(ROOT + '/pair', { profile: 'adult' }, lan)).json.locked, true);
  const proof = (await hub.post('/app/v1/profiles/adult/unlock', { pin: '1515' }, lan)).json.tubeSession;
  assert.match(proof.token, /^[A-Za-z0-9_-]{43}$/);
  const tv = { ...lan, 'X-Scenix-Tube-Session': proof.token };
  const pair = (await hub.post(ROOT + '/pair', { profile: 'adult' }, tv)).json;
  const url = new URL(pair.url);
  const scan = url.pathname + url.search;
  const scanned = await hub.get(scan, tls);
  assert.equal(scanned.status, 200);
  assert.equal(scanned.headers['referrer-policy'], 'strict-origin');
  assert.equal((await hub.post(scan, {}, { ...tls, Origin: 'https://other.example' })).status, 403);
  const approved = await hub.post(scan, {}, { ...tls, Origin: origin, 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(approved.status, 303);
  assert.equal(approved.headers['referrer-policy'], 'no-referrer');
  const state = new URL(approved.headers.location).searchParams.get('state');
  const returned = await hub.get(ROOT + '/callback?state=' + state + '&error=access_denied', tls);
  assert.equal(returned.status, 403);
  assert.equal((await hub.post(ROOT + '/poll', { profile: 'adult', poll: pair.poll }, tv)).json.status, 'declined');
  assert(!hub.log().includes(url.searchParams.get('ticket')));
  assert(!hub.log().includes(state));
  assert(!hub.log().includes(proof.token));
});
