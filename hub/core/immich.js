'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ROOT = '/app/v1/immich';
const COOKIE = 'scenix_immich';
const PAGE_SIZE = 48;
const SESSION_MS = 2 * 60 * 60 * 1000;
const ALBUM_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const IDLE_OPTIONS = [2, 5, 10, 30];
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif', 'image/heic', 'image/heif']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska']);

function baseUrl(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/, '').replace(/\/api$/, '');
  } catch { return null; }
}

function cleanId(value) {
  return typeof value === 'string' && ALBUM_ID.test(value) ? value.toLowerCase() : '';
}

function cleanPrefs(value = {}) {
  const screensaverMode = ['off', 'gallery', 'album'].includes(value.screensaverMode) ? value.screensaverMode : 'off';
  return {
    galleryAlbum: cleanId(value.galleryAlbum),
    screensaverMode,
    screensaverAlbum: cleanId(value.screensaverAlbum),
    screensaverVideo: value.screensaverVideo === true,
    idleMinutes: IDLE_OPTIONS.includes(value.idleMinutes) ? value.idleMinutes : 5,
  };
}

const DEFAULT_PREFS = Object.freeze(cleanPrefs());

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function json(res, status, body, headers) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function boundedJson(response) {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > 6 * 1024 * 1024) throw problem(502, 'Immich returned too much metadata');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function create({ dataDir, env = process.env }) {
  const base = baseUrl(env.IMMICH_URL);
  const key = String(env.IMMICH_API_KEY || '').trim();
  const configured = Boolean(base && key);
  const file = path.join(dataDir, 'immich-browser.json');
  const sessions = new Map();
  let prefs = new Map();
  let prefsReadable = true;
  try {
    if (configured && fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      prefs = new Map(Object.entries(saved).map(([profile, value]) => [profile, cleanPrefs(value)]));
    }
  } catch {
    prefsReadable = false;
  }

  function profilePrefs(profile) {
    return prefs.get(profile) || DEFAULT_PREFS;
  }

  function save(profile, value) {
    const updated = new Map(prefs);
    updated.set(profile, value);
    const temporary = file + '.' + crypto.randomBytes(8).toString('hex');
    try {
      fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(updated), null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
      prefs = updated;
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  async function upstream(resource, options = {}) {
    // The URL is an operator-owned deployment setting. Requests never supply a host, verb or
    // endpoint to the relay. Redirects are refused before the key can reach a second origin.
    const headers = { 'X-Api-Key': key, 'Accept-Encoding': 'identity', ...options.headers };
    return fetch(base + '/api/' + resource, {
      method: options.method || 'GET',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      headers: options.body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      redirect: 'manual',
      signal: options.signal || AbortSignal.timeout(8_000),
    });
  }

  async function metadata(resource, body) {
    const response = await upstream(resource, body === undefined ? {} : { method: 'POST', body });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw problem(502, 'Immich rejected the Hub API key');
      if (response.status === 403) throw problem(502, resource === 'albums'
        ? 'The Immich API key needs permission to read albums'
        : 'The Immich API key needs permission to search photos and videos');
      if (response.status === 404) throw problem(404, 'This Immich album is unavailable');
      throw problem(502, 'Immich could not read this collection');
    }
    return boundedJson(response);
  }

  async function albums() {
    const rows = await metadata('albums');
    if (!Array.isArray(rows)) throw problem(502, 'Immich did not return an album list');
    return rows.flatMap((row) => {
      const id = cleanId(row?.id);
      if (!id) return [];
      return [{
        id,
        name: String(row.albumName || 'Untitled album').slice(0, 256),
        count: Number.isFinite(row.assetCount) ? row.assetCount : null,
      }];
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  async function assets(album, allowVideo, cursor) {
    const answer = await metadata('search/metadata', {
      size: PAGE_SIZE,
      withExif: false,
      withPeople: false,
      filter: {
        ...(album ? { albumIds: { any: [album] } } : { visibility: { eq: 'timeline' } }),
        type: { in: allowVideo ? ['IMAGE', 'VIDEO'] : ['IMAGE'] },
      },
      orderBy: { field: 'fileCreatedAt', direction: 'desc' },
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(answer?.assets?.items)) throw problem(502, 'Immich did not return photos and videos');
    const items = answer.assets.items.flatMap((row) => {
      const id = cleanId(row?.id);
      if (!id || !['IMAGE', 'VIDEO'].includes(row.type) || (!allowVideo && row.type === 'VIDEO')) return [];
      const type = row.type === 'VIDEO' ? 'video' : 'image';
      const link = ROOT + '/media/' + id;
      return [{
        id, type,
        caption: String(row.originalFileName || (type === 'video' ? 'Video' : 'Photo')).slice(0, 256),
        date: typeof row.fileCreatedAt === 'string' ? row.fileCreatedAt.slice(0, 40) : '',
        thumb: link + '/thumb',
        media: link + (type === 'video' ? '/video' : '/photo'),
      }];
    });
    const next = answer.assets.nextCursor;
    return { items, next: typeof next === 'string' && next && next !== cursor && next !== 'null' ? next : null };
  }

  function cookie(value, secure, maxAge) {
    return `${COOKIE}=${value}; Path=${ROOT}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  function sessionId(req) {
    const match = String(req.headers.cookie || '').match(new RegExp('(?:^|; *)' + COOKIE + '=([a-f0-9]{64})(?:;|$)'));
    return match?.[1];
  }

  function findSession(req, security) {
    const id = sessionId(req);
    const session = sessions.get(id);
    if (!session) return null;
    if (session.expires <= Date.now() || session.lockVersion !== security.lockVersion) {
      sessions.delete(id);
      return null;
    }
    return session.client === security.client ? session : null;
  }

  async function media(req, res, id, size, session) {
    const type = session.assets.get(id);
    const isVideo = size === 'video' && type === 'video';
    if (!type || (size === 'video' && !isVideo) || (size === 'photo' && type !== 'image')) {
      return json(res, 404, { error: 'Media is not in this gallery session' });
    }
    const range = String(req.headers.range || '');
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return json(res, 416, { error: 'Invalid media range' });
    const resource = isVideo ? `assets/${id}/video/playback` :
      `assets/${id}/thumbnail?size=${size === 'photo' ? 'preview' : 'thumbnail'}`;
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once('close', close);
    const ready = setTimeout(close, 10_000);
    try {
      const response = await upstream(resource, {
        signal: controller.signal,
        method: req.method,
        headers: range ? { Range: range } : {},
      });
      clearTimeout(ready);
      const mime = String(response.headers.get('content-type') || '').split(';')[0].toLowerCase();
      const permitted = isVideo ? VIDEO_TYPES : IMAGE_TYPES;
      if (response.status === 416) {
        await response.body?.cancel();
        const contentRange = response.headers.get('content-range');
        return json(res, 416, { error: 'Media range unavailable' }, contentRange ? { 'Content-Range': contentRange } : undefined);
      }
      if (!response.ok || !permitted.has(mime)) {
        await response.body?.cancel();
        return json(res, response.status === 404 ? 404 : 502, { error: 'Immich media could not be opened' });
      }
      const headers = {
        'Content-Type': mime,
        'Cache-Control': 'private, no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      };
      for (const name of ['accept-ranges', 'content-range', 'content-length']) {
        if (name === 'content-length' && response.headers.has('content-encoding')) continue;
        const value = response.headers.get(name);
        if (value) headers[name] = value;
      }
      res.writeHead(response.status, headers);
      if (!response.body) res.end();
      else await pipeline(Readable.fromWeb(response.body), res);
    } catch {
      if (!res.headersSent && !res.destroyed) return json(res, 502, { error: 'Immich media did not answer' });
      if (!res.destroyed) res.destroy();
    } finally {
      res.off('close', close);
      clearTimeout(ready);
    }
  }

  async function handle(req, res, pathname, query, security) {
    if (pathname !== ROOT && !pathname.startsWith(ROOT + '/')) return false;
    const reply = (status, body, headers) => { json(res, status, body, headers); return true; };
    if (security.disabled) return reply(404, { error: 'Immich Gallery is unavailable' });
    if (security.crossSite) return reply(403, { error: 'Open Gallery directly from this Hub' });
    if (!configured) return reply(503, { error: 'Connect Immich on the Hub using IMMICH_URL and IMMICH_API_KEY' });
    if (!prefsReadable) return reply(503, { error: 'The Hub could not read its Immich preferences' });
    if (!security.protected) return reply(403, { error: 'Enable a household Settings PIN or Hub authentication to protect Gallery' });
    const route = pathname.slice(ROOT.length);
    try {
      if (route === '/session' && req.method === 'POST') {
        const input = await security.readBody(req);
        const profile = security.profile(input?.profile);
        if (!profile || profile.kind !== 'adult') return reply(403, { error: 'Choose an adult profile to open Gallery' });
        if (!security.admin()) return true;
        const previous = findSession(req, security);
        if (previous) sessions.delete(sessionId(req));
        const token = crypto.randomBytes(32).toString('hex');
        for (const [id, entry] of sessions) if (entry.expires <= Date.now()) sessions.delete(id);
        while (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
        const expires = Date.now() + SESSION_MS;
        sessions.set(token, {
          expires,
          profile: String(profile.id),
          client: security.client,
          lockVersion: security.lockVersion,
          assets: new Map(),
          cursors: new Set(),
        });
        return reply(200, { prefs: profilePrefs(String(profile.id)), expires }, {
          'Set-Cookie': cookie(token, security.secure, SESSION_MS / 1000),
        });
      }
      const session = findSession(req, security);
      if (route === '/session' && req.method === 'DELETE') {
        if (session) sessions.delete(sessionId(req));
        return reply(200, { ok: true }, { 'Set-Cookie': cookie('', security.secure, 0) });
      }
      const profile = session && security.profile(session.profile);
      if (!profile || profile.kind !== 'adult') return reply(401, { error: 'Unlock Gallery to continue' });
      if (route === '/albums' && req.method === 'GET') return reply(200, { albums: await albums() });
      if (route === '/preferences' && req.method === 'PUT') {
        if (!security.admin()) return true;
        const raw = await security.readBody(req);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reply(400, { error: 'Album preferences are invalid' });
        const value = cleanPrefs(raw);
        if ((raw.galleryAlbum && !value.galleryAlbum) || (raw.screensaverAlbum && !value.screensaverAlbum)) {
          return reply(400, { error: 'Choose a valid Immich album' });
        }
        if ((value.screensaverMode === 'album' && !value.screensaverAlbum)
            || (value.screensaverMode === 'gallery' && !value.galleryAlbum)) {
          return reply(400, { error: 'Choose an album for the screensaver' });
        }
        if (value.galleryAlbum || value.screensaverAlbum) {
          const ids = new Set((await albums()).map((entry) => entry.id));
          if ([value.galleryAlbum, value.screensaverAlbum].some((id) => id && !ids.has(id))) {
            return reply(404, { error: 'One of these Immich albums is unavailable' });
          }
        }
        if (findSession(req, security) !== session) return reply(401, { error: 'Unlock Gallery to continue' });
        save(session.profile, value);
        // After a rebind only assets read through the new configured albums may stream.
        for (const open of sessions.values()) {
          if (open.profile !== session.profile) continue;
          open.assets.clear();
          open.cursors.clear();
        }
        return reply(200, { prefs: value });
      }
      if (['/gallery', '/screensaver'].includes(route) && req.method === 'GET') {
        const value = profilePrefs(session.profile);
        const isGallery = route === '/gallery';
        const view = query.get('view');
        if (view && (view !== 'library' || !isGallery)) return reply(400, { error: 'Unknown Gallery view' });
        const library = isGallery && (view === 'library' || !value.galleryAlbum);
        const album = isGallery || value.screensaverMode === 'gallery' ? value.galleryAlbum :
          value.screensaverMode === 'album' ? value.screensaverAlbum : '';
        const selectedAlbum = library ? '' : album;
        if (!selectedAlbum && !library) return reply(200, { album: null, items: [], next: null });
        const cursor = query.get('cursor');
        const scope = route + '/' + (library ? 'library' : selectedAlbum);
        if (cursor && (cursor.length > 4_096 || !session.cursors.has(scope + '/' + cursor))) {
          return reply(400, { error: 'Invalid Gallery page' });
        }
        const result = await assets(selectedAlbum, isGallery || value.screensaverVideo, cursor);
        if (findSession(req, security) !== session) return reply(401, { error: 'Unlock Gallery to continue' });
        if (profilePrefs(session.profile) !== value) return reply(409, { error: 'Album changed. Open the gallery again.' });
        for (const item of result.items) {
          session.assets.set(item.id, item.type);
          if (session.assets.size > 12_000) session.assets.delete(session.assets.keys().next().value);
        }
        if (result.next && result.next.length <= 4_096) {
          session.cursors.add(scope + '/' + result.next);
          if (session.cursors.size > 512) session.cursors.delete(session.cursors.keys().next().value);
        } else {
          result.next = null;
        }
        return reply(200, { album: selectedAlbum || null, ...result });
      }
      const asset = /^\/media\/([^/]+)\/(thumb|photo|video)$/.exec(route);
      if (asset && ['GET', 'HEAD'].includes(req.method)) {
        await media(req, res, cleanId(asset[1]), asset[2], session);
        return true;
      }
      return reply(404, { error: 'No Immich route here' });
    } catch (error) {
      if (res.headersSent) { res.destroy(); return true; }
      return reply(error.status || 502, { error: error.status ? error.message : 'The Hub could not reach Immich or save its settings' });
    }
  }

  return { configured, handle };
}

module.exports = { create };
