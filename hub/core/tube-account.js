'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const ROOT = '/app/v1/tube/account';
const AUTHORIZE = ROOT + '/authorize';
const CALLBACK = ROOT + '/callback';
const SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE = 'https://oauth2.googleapis.com/revoke';
const YOUTUBE = 'https://www.googleapis.com/youtube/v3/';
const QR_TTL = 5 * 60 * 1000;
const PROFILE_TTL = 30 * 60 * 1000;
const TOKEN = /^[a-zA-Z0-9_-]{43}$/;
const CHANNEL = /^UC[a-zA-Z0-9_-]{22}$/;
const VIDEO = /^[a-zA-Z0-9_-]{11}$/;
const NO_STORE = { 'Cache-Control': 'no-store' };

function randomToken() { return crypto.randomBytes(32).toString('base64url'); }

function configuration(env) {
  try {
    const clientId = String(env.SCENIX_YOUTUBE_WEB_CLIENT_ID || '').trim();
    const clientSecret = String(env.SCENIX_YOUTUBE_WEB_CLIENT_SECRET || '').trim();
    const callback = new URL(String(env.SCENIX_YOUTUBE_WEB_CALLBACK || ''));
    if (!clientId.endsWith('.apps.googleusercontent.com') || !clientSecret ||
        callback.protocol !== 'https:' || net.isIP(callback.hostname.replace(/[\[\]]/g, '')) ||
        !callback.hostname.includes('.') || callback.pathname !== CALLBACK ||
        callback.username || callback.password || callback.search || callback.hash) return null;
    return { clientId, clientSecret, callback };
  } catch { return null; }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function page(res, status, heading, message, button = '') {
  res.writeHead(status, {
    ...NO_STORE,
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': status === 200 && button ? 'strict-origin' : 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; form-action 'self' https://accounts.google.com; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>ScenixTube account</title><main><h1>' + escapeHtml(heading) + '</h1><p>' + escapeHtml(message) + '</p>' + button + '</main></html>');
}

function create({ dataDir, env = process.env, fetch: fetchFn = globalThis.fetch, now = Date.now }) {
  const config = configuration(env);
  const file = path.join(dataDir, 'tube-accounts.json');
  const scans = new Map();
  const polls = new Map();
  const states = new Map();
  const profiles = new Map();
  const reads = new Map();
  const refreshes = new Map();
  let accounts = new Map();
  let readable = true;

  if (config && fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      accounts = new Map(Object.entries(saved).filter(([, account]) =>
        account?.clientId === config.clientId && CHANNEL.test(account.channelId) &&
        typeof account.accessToken === 'string' && typeof account.refreshToken === 'string'));
    } catch { readable = false; }
  }

  function save(id, account) {
    if (!readable) throw new Error('tube account storage is unavailable');
    const next = new Map(accounts);
    if (account) next.set(id, account);
    else next.delete(id);
    const temporary = file + '.' + randomToken();
    try {
      fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(next)) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
      accounts = next;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function prune(map) {
    for (const [key, value] of map) if (value.expiresAt <= now()) map.delete(key);
  }

  function validProfile(profile) {
    return profile && profile.kind === 'adult' && profile.visible !== false;
  }

  function unlocked(profile, client) {
    if (!config || !validProfile(profile) || !profile.pinVersion) return null;
    prune(profiles);
    if (profiles.size >= 2048) profiles.delete(profiles.keys().next().value);
    const token = randomToken();
    const expiresAt = now() + PROFILE_TTL;
    profiles.set(token, { id: profile.id, pinVersion: profile.pinVersion, client, expiresAt });
    return { token, expiresAt };
  }

  function profileGranted(profile, client, proof) {
    if (!profile.pinVersion) return true;
    const entry = profiles.get(proof);
    return entry && entry.id === profile.id && entry.pinVersion === profile.pinVersion &&
      entry.client === client && entry.expiresAt > now();
  }

  function sameViewer(profile, pending) {
    return validProfile(profile) && profile.id === pending.profile &&
      profile.pinVersion === pending.pinVersion;
  }

  function closePairing(pending, status) {
    pending.status = status;
    scans.delete(pending.scan);
    states.delete(pending.state);
  }

  async function googleForm(endpoint, values) {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      body: new URLSearchParams(values),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (endpoint === GOOGLE_REVOKE) {
      await response.body?.cancel();
      return response.ok;
    }
    return response.json();
  }

  async function youtube(pathname, query, accessToken) {
    const url = new URL(YOUTUBE + pathname);
    url.search = new URLSearchParams(query);
    const response = await fetchFn(url, {
      headers: { Authorization: 'Bearer ' + accessToken },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('youtube did not return account data');
    }
    return response.json();
  }

  function acceptedToken(reply) {
    const scopes = String(reply?.scope || SCOPE).split(/\s+/);
    return typeof reply?.access_token === 'string' && reply.access_token.length > 0 &&
      Number(reply.expires_in) > 0 && scopes.includes(SCOPE);
  }

  function access(id, account) {
    if (account.expiresAt > now() + 60_000) return account.accessToken;
    if (!refreshes.has(id)) {
      const pending = (async () => {
        const reply = await googleForm(GOOGLE_TOKEN, {
          client_id: config.clientId, client_secret: config.clientSecret,
          grant_type: 'refresh_token', refresh_token: account.refreshToken,
        });
        if (accounts.get(id) !== account) throw new Error('account changed');
        if (reply?.error === 'invalid_grant') {
          save(id, null);
          reads.delete(id);
          return null;
        }
        if (!acceptedToken(reply)) throw new Error('account refresh failed');
        const updated = {
          ...account, accessToken: reply.access_token,
          refreshToken: reply.refresh_token || account.refreshToken,
          expiresAt: now() + Number(reply.expires_in) * 1000,
        };
        save(id, updated);
        return updated.accessToken;
      })().finally(() => refreshes.delete(id));
      refreshes.set(id, pending);
    }
    return refreshes.get(id);
  }

  async function subscribedVideos(id, account) {
    const cached = reads.get(id);
    if (cached && cached.expiresAt > now()) return cached.answer;
    const answer = (async () => {
      const token = await access(id, account);
      if (!token) return { linked: false, videos: [] };
      const subscriptions = await youtube('subscriptions', {
        part: 'snippet', mine: 'true', maxResults: '50',
      }, token);
      const channels = [...new Set((subscriptions.items || []).map((item) =>
        item.snippet?.resourceId?.channelId).filter((id) => CHANNEL.test(id)))].slice(0, 8);
      if (!channels.length) return { linked: true, videos: [] };
      const uploads = await youtube('channels', { part: 'contentDetails', id: channels.join(',') }, token);
      const lists = await Promise.allSettled((uploads.items || []).slice(0, 8).map((item) => {
        const playlistId = item.contentDetails?.relatedPlaylists?.uploads;
        return playlistId ? youtube('playlistItems', { part: 'snippet', playlistId, maxResults: '4' }, token) : null;
      }));
      if (accounts.get(id)?.channelId !== account.channelId) throw new Error('account changed');
      const videos = lists.flatMap((list) => (list.value?.items || []).flatMap(({ snippet }) => {
        const videoId = snippet?.resourceId?.videoId;
        const thumb = snippet?.thumbnails?.medium?.url;
        if (!VIDEO.test(videoId) || typeof thumb !== 'string' || !thumb.startsWith('https://i.ytimg.com/')) return [];
        return [{
          videoId, thumb, title: String(snippet.title || '').slice(0, 160),
          channel: String(snippet.videoOwnerChannelTitle || '').slice(0, 100),
          publishedAt: String(snippet.publishedAt || ''),
        }];
      })).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
      return { linked: true, videos: [...new Map(videos.map((item) => [item.videoId, item])).values()] };
    })();
    reads.set(id, { expiresAt: now() + 120_000, answer });
    try { return await answer; }
    catch (error) {
      if (reads.get(id)?.answer === answer) reads.delete(id);
      throw error;
    }
  }

  async function finish(u, res, ctx) {
    const state = u.searchParams.get('state') || '';
    const pending = TOKEN.test(state) && states.get(state);
    if (!pending || pending.status !== 'approving' || pending.expiresAt <= now() ||
        !sameViewer(ctx.profile(pending.profile), pending)) {
      return page(res, 410, 'Link expired', 'Create a fresh QR code on your TV.');
    }
    // Consume the OAuth state before doing network work. A replay or cancellation cannot create another link.
    states.delete(state);
    const code = u.searchParams.get('code');
    if (!code || code.length > 4096 || u.searchParams.has('error')) {
      closePairing(pending, 'declined');
      return page(res, 403, 'YouTube is disconnected', 'You can create a fresh QR code on your TV.');
    }
    try {
      const reply = await googleForm(GOOGLE_TOKEN, {
        code, client_id: config.clientId, client_secret: config.clientSecret,
        redirect_uri: config.callback.href, grant_type: 'authorization_code', code_verifier: pending.verifier,
      });
      if (!acceptedToken(reply) || typeof reply.refresh_token !== 'string' || !reply.refresh_token) {
        throw new Error('YouTube did not grant offline access');
      }
      const result = await youtube('channels', { part: 'snippet', mine: 'true', maxResults: '1' }, reply.access_token);
      const channel = result.items?.[0];
      if (!CHANNEL.test(channel?.id)) throw new Error('no youtube channel');
      if (pending.status !== 'approving' || pending.expiresAt <= now() ||
          !sameViewer(ctx.profile(pending.profile), pending)) {
        return page(res, 410, 'Link expired', 'Create a fresh QR code on your TV.');
      }
      save(pending.profile, {
        channelId: channel.id, title: String(channel.snippet?.title || 'YouTube').slice(0, 100),
        clientId: config.clientId, accessToken: reply.access_token, refreshToken: reply.refresh_token,
        expiresAt: now() + Number(reply.expires_in) * 1000,
      });
      reads.delete(pending.profile);
      closePairing(pending, 'linked');
      return page(res, 200, 'YouTube connected', 'Return to ScenixTube on your TV to see uploads from your subscriptions.');
    } catch {
      if (pending.status === 'approving') closePairing(pending, 'failed');
      return page(res, 502, 'YouTube could not connect', 'Check that your Google account has a YouTube channel, then try a fresh QR code.');
    }
  }

  async function handle(req, res, route, u, ctx) {
    const send = (status, body) => ctx.send(res, status, body, 'application/json', NO_STORE);
    const phone = isPhoneRoute(route, req.method);
    const enabled = Boolean(config && readable && !ctx.disabled);
    if (phone) {
      if (!enabled || ctx.origin !== config.callback.origin) {
        return page(res, 404, 'Link unavailable', 'Open ScenixTube on your TV to check account linking.');
      }
      if (route === CALLBACK) return finish(u, res, ctx);
      const ticket = u.searchParams.get('ticket') || '';
      const pending = TOKEN.test(ticket) && scans.get(ticket);
      const profile = pending && ctx.profile(pending.profile);
      if (!pending || pending.expiresAt <= now() || !sameViewer(profile, pending)) {
        return page(res, 410, 'Link expired', 'Create a fresh QR code on your TV.');
      }
      if (req.method === 'GET') {
        const form = '<form method="post" action="' + AUTHORIZE + '?ticket=' + ticket +
          '"><button type="submit">Continue with Google</button></form>';
        return page(res, 200, 'Connect YouTube to ScenixTube',
          'Allow ScenixTube to read YouTube subscriptions for the ' + profile.name + ' profile.', form);
      }
      scans.delete(ticket);
      pending.status = 'approving';
      states.set(pending.state, pending);
      const destination = new URL(GOOGLE_AUTH);
      destination.search = new URLSearchParams({
        client_id: config.clientId, redirect_uri: config.callback.href, response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'consent select_account', state: pending.state,
        code_challenge: crypto.createHash('sha256').update(pending.verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      res.writeHead(303, { ...NO_STORE, Location: destination.href, 'Referrer-Policy': 'no-referrer' });
      return res.end();
    }
    if (!enabled) return send(route === ROOT && req.method === 'GET' ? 200 : 503, { enabled: false });
    const body = req.method === 'POST' ? await ctx.readBody(req) : null;
    const id = req.method === 'POST' ? body?.profile : u.searchParams.get('profile');
    const profile = typeof id === 'string' && id && ctx.profile(id);
    if (!validProfile(profile)) return send(403, { error: 'YouTube accounts are available on adult profiles' });
    // The client-bound poll capability remains valid if a profile PIN session expires mid-pairing.
    if ((route === ROOT + '/poll' || route === ROOT + '/cancel') && req.method === 'POST') {
      const pending = typeof body?.poll === 'string' && TOKEN.test(body.poll) && polls.get(body.poll);
      if (!pending || !sameViewer(profile, pending) || pending.client !== ctx.client || pending.expiresAt <= now()) {
        return send(200, { status: 'expired' });
      }
      if (route.endsWith('/cancel') && ['pending', 'approving'].includes(pending.status)) {
        closePairing(pending, 'cancelled');
      }
      return send(200, { status: pending.status, title: pending.status === 'linked' ? accounts.get(profile.id)?.title : undefined });
    }
    if (!profileGranted(profile, ctx.client, req.headers['x-scenix-tube-session'])) {
      return send(403, { enabled: true, locked: true, error: 'Unlock this profile to manage its YouTube account' });
    }
    const account = accounts.get(profile.id);
    if (route === ROOT && req.method === 'GET') {
      return send(200, { enabled: true, linked: !!account, title: account?.title });
    }
    if (route === ROOT + '/pair' && req.method === 'POST') {
      if (account) return send(409, { error: 'Disconnect this profile’s YouTube account before linking another one' });
      for (const map of [scans, states, polls]) prune(map);
      for (const [key, pair] of polls) {
        if (pair.profile !== profile.id) continue;
        closePairing(pair, 'cancelled');
        polls.delete(key);
      }
      if (polls.size >= 128) return send(429, { error: 'Too many active QR codes. Try again in a few minutes' });
      const pending = {
        profile: profile.id, pinVersion: profile.pinVersion, scan: randomToken(), state: randomToken(),
        verifier: randomToken(), expiresAt: now() + QR_TTL, status: 'pending', client: ctx.client,
      };
      const poll = randomToken();
      scans.set(pending.scan, pending);
      polls.set(poll, pending);
      const url = new URL(AUTHORIZE, config.callback);
      url.searchParams.set('ticket', pending.scan);
      return send(200, { url: url.href, poll, expiresAt: pending.expiresAt });
    }
    if (route === ROOT + '/subscriptions' && req.method === 'GET') {
      if (!account) return send(200, { linked: false, videos: [] });
      try { return send(200, await subscribedVideos(profile.id, account)); }
      catch { return send(502, { error: 'YouTube subscriptions are temporarily unavailable' }); }
    }
    if (route === ROOT + '/disconnect' && req.method === 'POST') {
      for (const pending of polls.values()) if (pending.profile === profile.id) closePairing(pending, 'cancelled');
      if (!account) return send(200, { linked: false });
      try {
        save(profile.id, null);
        reads.delete(profile.id);
      } catch {
        return send(503, { error: 'Could not disconnect this account. Try again' });
      }
      if ([...accounts.values()].some((entry) => entry.channelId === account.channelId)) {
        return send(200, { linked: false, revoked: false });
      }
      // Google's revocation applies to the whole consent grant, which another profile could share.
      const revoked = await googleForm(GOOGLE_REVOKE, { token: account.refreshToken }).catch(() => false);
      return send(200, { linked: false, revoked });
    }
    return send(404, { error: 'Unknown account action' });
  }

  return { configured: !!config && readable, unlocked, handle };
}

function isPhoneRoute(route, method) {
  return (route === AUTHORIZE && (method === 'GET' || method === 'POST')) ||
    (route === CALLBACK && method === 'GET');
}

module.exports = { ROOT, create, isPhoneRoute };
