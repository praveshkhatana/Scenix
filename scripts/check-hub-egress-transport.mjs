#!/usr/bin/env node
/*
 * The hub's outbound fetches must ride one transport: core/addons.js's public-address wall — every
 * host resolved public before a socket opens, the validated answer pinned into the connect, redirects
 * re-validated per hop — with the single documented carve-out of the hub-minted engine URLs.
 *
 * This gate is the standing form of the egress review that closed the SSRF audit line. It pins the
 * four places a route used to hand-roll http(s): the proxy pass-through (index.js upstreamGet), the
 * remux input proof (core/remux.js), the stream prober (core/probe.js), and the live-TV reader
 * including the iptv-org mirror code (providers/live-tv.js). A route that grows a raw `http.get` —
 * the exact shape that made /app/v1/proxy a LAN port scanner before the fix — fails here before it
 * ships. The operator's own configured services (debrid, TMDB, the avatar wiki) are out of this
 * gate's scope on purpose: they are owner-entered constants, not request- or answer-controlled
 * addresses, and they are listed in the audit's residual-notes.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(resolve(root, relative), 'utf8');
const requireMatch = (source, pattern, note) => {
  if (!pattern.test(source)) throw new Error(`hub egress transport: ${note}`);
};
const requireAbsent = (source, pattern, note) => {
  if (pattern.test(source)) throw new Error(`hub egress transport: ${note}`);
};

const index = read('hub/index.js');
const remux = read('hub/core/remux.js');
const probe = read('hub/core/probe.js');
const liveTv = read('hub/providers/live-tv.js');
const frameX = read('hub/providers/framextv.js');

// --- index.js: the /app/v1/proxy pass-through ---------------------------------------------
requireMatch(index, /pinned = await addons\.util\.resolvePublicAddresses\(current, /,
  'upstreamGet must resolve every hop through the public-address wall');
requireMatch(index, /options\.lookup = addons\.util\.pinnedLookup\(pinned\)/,
  'the validated DNS answer must be pinned into the connect (no rebinding gap)');
requireMatch(index, /const engineHop = engineTarget\(current\)/,
  'only hub-minted engine URLs may skip the wall');
requireMatch(index, /depth > MAX_UPSTREAM_REDIRECTS/,
  'redirect chains must be bounded');
requireMatch(index, /code === 'ADDON_URL_BLOCKED'/,
  'a refused address must answer as a refusal, not a generic 502');
// The proxy answers the request's own file:// media root too; it must never treat that as http.
requireMatch(index, /file:/i, 'the file:// media root branch must stay beside the http wall');

// --- core/remux.js: ffmpeg dials its own inputs --------------------------------------------
requireMatch(remux, /async function checkRemuxInputs/,
  'remux must prove every input address before the first spawn');
for (const fn of ['serve', 'subtitle', 'hlsServe']) {
  const at = remux.indexOf(`async function ${fn}(`);
  const after = at >= 0 ? remux.slice(at, at + 4000) : '';
  if (!/checkRemuxInputs\(/.test(after)) {
    throw new Error(`hub egress transport: ${fn}() must run checkRemuxInputs before spawning`);
  }
}
requireMatch(remux, /protocol_whitelist', 'http,https'/,
  'ffmpeg inputs must be confined to http(s) by -protocol_whitelist');

// --- core/probe.js: no latency oracle ------------------------------------------------------
requireMatch(probe, /function probeable\(url, opts = \{\}\)/,
  'the prober must gate probe targets before timing them');
requireMatch(probe, /allowLoopback/,
  'loopback must be reachable only through the explicit engine-vouched option');
requireMatch(probe, /transport\.resolvePublicAddresses\(/,
  'the prober must resolve non-engine hops through the public-address wall');

// --- providers/live-tv.js: playlists and the mirror code -----------------------------------
requireMatch(liveTv, /const addonsTransport = require\('\.\.\/core\/addons'\)\.util/,
  'live-tv must ride the shared addons transport');
requireMatch(liveTv, /addonsTransport\.getStream\(url,/,
  'the playlist fetch must ride the streaming transport');
requireAbsent(liveTv, /(^|[^.\w])(https?\.)get\(/m,
  'live-tv must not hand-roll raw http(s) requests anywhere (mirrors included)');
requireMatch(liveTv, /const MIRROR_API = 'https:\/\/iptv-org\.github\.io\/api\/streams\.json';/,
  'the mirror database must be a fixed operator-independent constant, not a request-shaped URL');

// --- providers/framextv.js: no raw egress at all --------------------------------------------
requireAbsent(frameX, /(^|[^.\w])(https?\.)get\(|net\.connect|tls\.connect/m,
  'framextv must not open sockets itself');

// --- core/avatars.js: the catalogue chooses the addresses, so the wall must choose the sockets ----
const avatars = read('hub/core/avatars.js');
requireMatch(avatars, /require\('\.\/addons'\)/,
  'avatars must load the shared transport');
requireMatch(avatars, /addons\.util\.getStream\(url, \{/,
  'getOnce must ride the public-address wall — the image URL is catalogue-chosen data, not an owner constant');
requireAbsent(avatars, /(^|[^.\w])fetch\(/m,
  'avatars must not bypass the transport with a bare fetch anywhere (summary calls included)');
requireMatch(avatars, /size > maxBytes/,
  'the catalogue-chosen answer must be capped while it streams, not after it is buffered whole');

process.stdout.write('HUB EGRESS TRANSPORT GATE OK\n');
