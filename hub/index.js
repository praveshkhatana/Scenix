#!/usr/bin/env node
/*
 * hub/index.js — the plugin host: addons in, clients out.
 *
 *   node hub/index.js                     # 0.0.0.0:8788
 *   PORT=8789 LOG_REQUESTS=1 node hub/index.js
 *
 * Two surfaces, one process:
 *   /app/v1/*                  the product API: TV, web and mobile clients all read this
 *   /manifest.json, /catalog/, /meta/, /stream/   legacy addon-compat routes for an addon already
 *                              installed on the TV; nothing under /app/v1 depends on them
 *
 * Content enters the hub ONLY as an addon (see ADDONS.md): a native one is a file
 * in providers/ scanned at boot, an installed one is a row in data/addons.json hot-mounted at
 * runtime through POST /app/v1/addons. Adding a feature never means editing this file.
 *
 * Node built-ins only: http, https, url, zlib. No npm packages, no framework, no database.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL, URLSearchParams, fileURLToPath } = require('url');

// Own and rotate hub.log before anything else logs: see core/logpipe.js for why the shell redirect
// could not do this (a renamed-underneath descriptor keeps feeding the old inode).
require('./core/logpipe').installLogRotation();

const ROOT = __dirname;
// This must run before the cores below are imported: most choose their state files at module load.
const offlinePreview = require('./core/offline-preview').prepare(ROOT);
const OFFLINE_PREVIEW = offlinePreview.enabled;
const HUB_BIND = offlinePreview.bind;
const THEME_DIR = path.join(ROOT, 'web', 'assets');
const PORT = Number(process.env.PORT || 8788);
const TLS_CERT = String(process.env.TLS_CERT || '').trim();
const TLS_KEY = String(process.env.TLS_KEY || '').trim();
let tlsOptions = null;
if (TLS_CERT || TLS_KEY) {
  if (!TLS_CERT || !TLS_KEY) {
    console.error('TLS_CERT and TLS_KEY must be set together');
    process.exit(1);
  }
  try {
    tlsOptions = { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) };
  } catch (e) {
    console.error('TLS certificate/key unreadable:', e.message);
    process.exit(1);
  }
}
const SCHEME = tlsOptions ? 'https' : 'http';
// Optional shared access token. Unset means the old trusted-LAN behaviour: no prompt, no header.
// Set means every route except the identity-only /healthz needs HTTP Basic or `Bearer <token>`.
const HUB_TOKEN = String(process.env.HUB_TOKEN || '').trim();

function sameSecret(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** True when this request may see the library. With no token configured, everyone may. */
function authorized(req) {
  if (!HUB_TOKEN) return true;
  const raw = String((req.headers && req.headers.authorization) || '').trim();
  if (/^Bearer\s+/i.test(raw)) return sameSecret(raw.replace(/^Bearer\s+/i, '').trim(), HUB_TOKEN);
  if (/^Basic\s+/i.test(raw)) {
    let decoded = '';
    try { decoded = Buffer.from(raw.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8'); } catch (e) { return false; }
    const at = decoded.indexOf(':');
    // The username is deliberately ignored: this is one household token, not a user directory. Browsers
    // insist on a username field for Basic auth, so any name may be typed there.
    return at >= 0 && sameSecret(decoded.slice(at + 1), HUB_TOKEN);
  }
  return false;
}
const HUB_ID = process.env.HUB_ID || 'scenix-hub';
// The hub calls itself by the number the VERSION file gives it, so the boot line, /healthz and the
// manifest can never drift from the release identity. The constant stays only as a last resort for a
// tarball or image shipped without the file beside it — never as a second source of truth.
// The version is asked of one module, never re-derived here: the manifest, the health answer and the
// discovery banner all read the same constant, so no surface can drift from the release identity.
const HUB_VERSION = require('./core/version').HUB_VERSION;

const registry = require('./core/registry').load(ROOT);
// The store is the hub's whole memory across restarts, so it has to follow DATA_DIR like every other
// file under it does (the item cache at ITEM_CACHE_FILE already did). Until now it moved only with
// OFFLINE_PREVIEW: a harness that passed its own DATA_DIR still wrote hub/data/progress.json, and the
// next process read it back. Measured cost of that leak: one press of quality=1080p in
// scripts/check-client-torrent-handoff.mjs left imdb:tt0000009 pinned to 1080p for two profiles in the
// repo's own data dir, so EVERY later run of that gate started pinned and its free-space record went red
// for a reason no ranking change could explain.
const store = require('./core/store').create(ROOT, process.env.DATA_DIR ? {
  dataDir: process.env.DATA_DIR,
} : OFFLINE_PREVIEW ? {
  dataDir: offlinePreview.dataDir,
  profilesSeedFile: offlinePreview.profilesSeedFile,
} : undefined);
// Two traps a long-running household process needs. A rejected promise no one awaited used to print
// and vanish; a throw inside one now logs and keeps serving — the TV must never go dark because a
// background cache write promised something. An uncaughtException is different: the process state is
// not trustworthy, so flush the store to disk (the same hook core/store.js already installs for
// SIGINT/SIGTERM/exit) and leave with a non-zero code for the supervisor to restart from.
process.on('unhandledRejection', (reason) => {
  log('UNHANDLED REJECTION', reason && (reason.stack || reason.message) ? (reason.stack || reason.message) : String(reason));
});
process.on('uncaughtException', (e) => {
  log('UNCAUGHT EXCEPTION', e && (e.stack || e.message) ? (e.stack || e.message) : String(e));
  try { store.flush(); } catch (err) { /* exiting anyway */ }
  process.exit(1);
});
const merge = require('./core/merge');
const shelves = require('./core/catalogs');
const taste = require('./core/taste');
const homeDiscovery = require('./core/home-discovery');
const prefs = require('./core/prefs');
const gateway = require('./core/gateway');
const matroskaOpening = require('./core/matroska-opening');
const liveHealth = require('./core/live-health');
// The wall's own reader: /app/v1/live/channels and rows/live.js must hand out the same channels, so
// they ask the same question of the same providers.
const liveRow = require('./rows/live');
const channelItems = liveRow.channelItems;
// Optional: a paid resolver, off unless the owner configures a provider and a token. It is tried before
// the gateway and is never a hard dependency of the play path.
const debrid = require('./core/debrid');
// Account-free speed path: cached-hash intelligence and debrid-backed instance recognition.
// Off unless DEBRIDGE_* environment variables are set; see core/debridge.js.
const debridge = require('./core/debridge');
const addons = require('./core/addons');
const reviewedAddons = require('./core/reviewed-addons');
const communityDirectory = require('./core/community-directory');
const sourceSetupCore = require('./core/source-setup');
const sourceSetup = sourceSetupCore.create();
const trailers = require('./core/trailers');
// Phone remote: an in-memory key/text queue the TV polls while Settings is open. The phone carries
// only the session token from the QR; see core/remote.js for the endpoint contract.
const remote = require('./core/remote');
// Watch-party rooms live in memory on purpose: a code outlives the evening, not the hub.
const partyRooms = require('./core/party').createParty();
setInterval(() => partyRooms.sweep(), 10 * 60 * 1000).unref?.();
// Remote sessions survive a restart: the QR the TV drew keeps working across a hub bounce, and the
// phone's token stops answering 404 after an update reboot. Writes are debounced inside the module;
// a bad day for the disk is not a bad day for the remote, so every failure here is silent.
remote.configurePersist(() => {
  try {
    fs.mkdirSync(store.dataDir, { recursive: true });
    fs.writeFileSync(path.join(store.dataDir, 'remote-sessions.json'), JSON.stringify(remote.serialize()));
  } catch (e) { /* ignore */ }
});
try {
  const saved = JSON.parse(fs.readFileSync(path.join(store.dataDir, 'remote-sessions.json'), 'utf8'));
  const kept = remote.restore(saved);
  if (kept) console.log(new Date().toISOString(), 'REMOTE SESSIONS RESTORED', kept);
} catch (e) { /* no file yet, or a corrupt one: sessions start empty */ }
const ratings = require('./core/ratings');
const castApi = require('./core/cast');
const probe = require('./core/probe');
// The one grade/band parser, shared with rules/source_ranking.js and core/addons.js so a release name
// means the same thing on the shelf, in the picker, on the web sheet and on the TV (task-10).
const qualityCore = require('./core/quality');
const webui = require('./core/webui');
const immich = require('./core/immich').create({ dataDir: store.dataDir });
const tubeAccountRoutes = require('./core/tube-account');
const tubeAccount = tubeAccountRoutes.create({ dataDir: store.dataDir });
const { origin } = require('./core/origin');
// What a copy actually contains (core/media.js) and how to re-wrap it for a browser (core/remux.js).
// Both are read-only against the engine's own stream URL and both report themselves in /healthz.
const media = require('./core/media');
const remux = require('./core/remux');
const hlsSource = require('./core/hls-source');
const ladder = require('./core/ladder');
const fingerprint = require('./core/fingerprint');
const introdb = require('./core/introdb');
// The hub's own read-ahead: one bounded cushion of torrent bytes per copy, shared by the player, the
// remuxer and the Play press that measures the copy before promising it. See core/readahead.js.
const readahead = require('./core/readahead');
// The packet cache: every ranked copy feeds checksummed chunks into one stream, so a thin swarm slows
// the backup pool instead of the picture. See core/segcache.js.
const segcacheCore = require('./core/segcache');
const hostrep = require('./core/hostrep');
// Owner of the recent-slow-screen ledger that /healthz exposes below; the home pack writes to it.
const slowpacks = require('./core/slowpacks');

// build 96 loop: the pass-through proxy path reports its settled reads into the same ledger the
// read-ahead cushion feeds, so one origin's reputation covers every route a http copy can take.
function repRecordHost(url, ok, bytes, t0) {
  let origin = '';
  try { origin = new URL(String(url || '')).origin; } catch (e) { return; }
  if (!origin) return;
  hostrep.record(origin, {
    ok: !!ok,
    bytes: Number(bytes) || 0,
    ms: Date.now() - (Number(t0) || Date.now()),
  });
}
// The hub keeping itself current: this checkout is the repo, so a fast-forward pull is its release
// channel and one route lets the TV, the browser and the hub's own timer all ask for it. See core/update.js.
const hubupdate = require('./core/update');
// What the owner chose (core/settings.js) and what this hub says about itself on the LAN
// (core/discovery.js). Both are read when a request asks, so a change made in the hub's own UI lands on
// the next request: a setting that needs a restart to take effect is a setting nobody really made.
const settings = require('./core/settings');
const langdb = require('./core/langdb');
const avatars = require('./core/avatars');
const thumbcache = require('./core/thumbcache');
/*
 * Avatar endpoint health — a burst of failures from the generated-face service used to be invisible
 * in the hub log: every request answered its own error and moved on. Count the failures and speak up
 * once per threshold crossing (every tenth failure, or the first of a burst after a quiet minute)
 * instead of per request; a success quietly re-baselines the count so the next burst starts clean.
 * Logging only - no response shape changes, no UI change.
 */
const avatarHealth = { n: 0, reported: 0, reportedAt: 0 };
const AVATAR_LOG_EVERY = 10;
const AVATAR_LOG_GAP_MS = 60000;
function noteAvatarOutcome(ok, route, disabled) {
  if (ok) {
    avatarHealth.reported = avatarHealth.n;
    avatarHealth.reportedAt = Date.now();
    return;
  }
  avatarHealth.n += 1;
  const sinceLast = avatarHealth.n - avatarHealth.reported;
  const quietAgain = Date.now() - avatarHealth.reportedAt >= AVATAR_LOG_GAP_MS;
  if (sinceLast >= AVATAR_LOG_EVERY || (quietAgain && sinceLast > 0)) {
    log('AVATAR ENDPOINT FAILURE', route, 'status=' + (disabled ? 503 : 502), 'recent=' + sinceLast);
    avatarHealth.reported = avatarHealth.n;
    avatarHealth.reportedAt = Date.now();
  }
}
const discovery = require('./core/discovery');
const gamesApi = require('./core/games');
const maturityRule = require('./rules/maturity');
const ranking = require('./rules/source_ranking');
const localRanking = require('./core/ranking');


// Home must answer from cache: /app/v1 never waits on the network for more than ~1.5 s.
// A cold hub used to answer Home inside 1.5 s and drop every row whose addon was still waking up:
// the first screen after a restart was missing Continue, the installed-addon shelf or the billboard.
// Three seconds is the point where those rows are in the answer on a cold cache; after that the
// addon caches make Home fast again. The client shows its skeleton, not a half-empty page.
const HOME_BUDGET_MS = Number(process.env.HOME_BUDGET_MS || 3000);
// Round 134 observability thresholds for the Home screen. Rows fan out in parallel under one budget,
// so a slow pack used to be unattributable: the BUDGET line only fires at cutoff, and a leg finishing
// just under it left no trace at all. These name the lagging shelf (or the whole pack) in the log only
// when a threshold was crossed, so a healthy box stays quiet and a storm box says which rail lagged.
const SLOW_ROW_LOG_MS = Number(process.env.HOME_SLOW_ROW_MS || 800);
const SLOW_PACK_LOG_MS = Number(process.env.HOME_SLOW_PACK_MS || 1200);
const ROW_BUDGET_MS = Number(process.env.ROW_BUDGET_MS || 1200);
const CATALOG_BUDGET_MS = Number(process.env.CATALOG_BUDGET_MS || 800);
const META_BUDGET_MS = Number(process.env.META_BUDGET_MS || 3000); // a detail page may take a round trip
const HEALTH_BUDGET_MS = Number(process.env.HEALTH_BUDGET_MS || 800);
const SOURCE_BUDGET_MS = Number(process.env.SOURCE_BUDGET_MS || 120); // cache-only, so this is generous
const SUBS_BUDGET_MS = Number(process.env.SUBS_BUDGET_MS || 4000);
// A cold torrent can take 20+ s to produce its first byte: the engine has to find peers and pull the
// head of the file. The player waits on the hub, and the hub waits here, so this has to be longer than
// a first-byte wait or the proxy answers 502 while the copy is still arriving.
const PROXY_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS || 30000);
// The engine gets its own, longer patience, and it is not a bigger number chosen at random: the TV app's
// player (media3) gives a read 60 s of its own, so the hub must answer *before* the player gives up, and
// the reopening a cold torrent pays was measured here at 19 s (ffprobe header) to 108 s (a full play
// reopen after the engine idled the swarm out). 45 s is inside the player's patience and outside the
// engine's usual reopen; past that we stop waiting and say what happened.
const PROXY_ENGINE_HEADERS_MS = Number(process.env.PROXY_ENGINE_HEADERS_MS || 45000);
const ROW_MAX = Number(process.env.ROW_MAX || 80);
const SEARCH_MAX = Number(process.env.SEARCH_MAX || 60);
// The settings screen asks every mounted addon what catalogues it publishes. That is a cache read for a
// warmed addon and a short wait for a cold one; it must not hold the settings page open longer than this.
const CATALOG_OPTIONS_BUDGET_MS = Number(process.env.CATALOG_OPTIONS_BUDGET_MS || 600);
// A person typed this, so it is worth a round trip; a home row is never allowed one.
const SEARCH_BUDGET_MS = Number(process.env.SEARCH_BUDGET_MS || 3000);
// The Quality sheet's length cap. Nine was a layout convenience and became a hidden-option bug: a title
// with thirty copies on the shelf showed nine of them, and the owner's request was "all source must be
// there with proper peer counts + media resolution". The cap now only bounds one response's bytes — it no
// longer decides which copies exist — because nothing is dropped for being unmeasured or unpeered.
const ALT_MAX = Number(process.env.ALT_MAX || 60);
// The picker's own budgets. `PLAY_TOTAL_BUDGET_MS` is how long one Play press may spend looking for a
// link that actually answers; `GATEWAY_DELIVER_MS` is how long a single cold torrent is allowed to
// prove it can put bytes on the wire. Both are generous on purpose: a viewer waiting 8s for a film
// that starts and keeps going beats a link that "succeeds" in 0.3s and dies in the player. The total
// stays inside the 12s read timeout the TV app puts on this call, so the last candidate tried is one
// that has actually been measured rather than one the app gave up waiting for.
// How many copies one press is allowed to check, in ranked order, before it gives up. This used to
// be 2 "to bound the walk", but the walk is already bounded by PLAY_TOTAL_BUDGET_MS (the deadline
// check inside it stops trying when the press is out of time). Two seats let a title with 13 copies
// fail on two junk links: an aggregator's wrong-title answer and one dead hoster link occupied both
// seats while five working torrent copies waited untried below. Seats only decide how far down the
// ranking a press may reach; the clock still decides how many it can actually afford.
const PLAY_MAX_TRIES = Number(process.env.PLAY_MAX_TRIES || 6);
// Wave 312: when a press's walk dies having buffered nothing, how many UNTRIED non-torrent spare seats
// the walk may still admit and measure before it gives up. readyToOpen() is torrent-only by design - it
// means "the engine can already open this" - so an HLS or direct spare below cold torrent seats is never
// swapped in, and the press spends its whole budget proving swarms dry while a warmer copy one rank
// lower stands unasked. Bounded and additive: it rescues seats the ranking already placed; it
// re-orders nothing and changes no locked constant. See the rescue pass in pickMeasured.
const PLAY_RESCUE_SEATS = Number(process.env.PLAY_RESCUE_SEATS || 2);
const PLAY_RESCUE_MS = Number(process.env.PLAY_RESCUE_MS || 6000);
// Wall-clock the whole picker walk may spend before it answers. The walk is also what gives a torrent
// its first 256 KB, so on a title whose HTTP copies are all dead this is the time it takes the engine
// to prove a swarm works - 5 s was measured too tight for one engine mint plus proof.
const PLAY_TOTAL_BUDGET_MS = Number(process.env.PLAY_TOTAL_BUDGET_MS || 8000);
const PLAY_TORRENT_FALLBACK_MS = 2500;
const PLAY_HLS_RETRY_MS = 15000;
const PLAY_HLS_PARALLEL = 4;
// Round 60: how many seats ahead of the walk get their cushion started in parallel.
const PLAY_CUSHION_PARALLEL = 5;
const PLAY_HLS_OPEN_MS = 2600;
const PLAY_DIRECT_OPEN_MS = 5000;
const PLAY_DIRECT_PARALLEL = 4;
// Asking the engine what it already holds costs one list call plus a few per-hash confirmations. Both are
// capped here so the question can never eat the press that asked it: an engine on a busy box answers the
// list late or not at all, and "we do not know what it holds" must stay cheaper than a cold start.
const ENGINE_HOLD_LIST_MS = Number(process.env.ENGINE_HOLD_LIST_MS || 900);
const ENGINE_HOLD_CONFIRM_SEATS = Number(process.env.ENGINE_HOLD_CONFIRM_SEATS || 4);
// How many peers make a swarm count as alive for this press. Torrentio writes the number into every row,
// so on a healthy shelf these are not guesses: a copy stating four figures is carrying viewers now, and a
// copy stating one or two is a coin toss that costs the press seconds of cold metadata to find out.
const PLAY_LIVE_SEEDERS = Number(process.env.PLAY_LIVE_SEEDERS || 25);
const PLAY_WEAK_SEEDERS = Number(process.env.PLAY_WEAK_SEEDERS || 3);
// How long one press waits for the first bytes of the seat it chose, and the longer look a known-live seat
// is owed. Measured against the built-in engine on a real swarm: a cold head delivers 0.6-0.8 Mbps, which
// is ~0.1 MB in the 1.5 s this used to allow — usually not one byte inside the sample window, so the press
// answered "still being prepared" over a swarm that was answering. Patience follows the same rule as seat
// order (R18): spend it where the peers demonstrably are. A copy the shelf or the engine calls live gets
// PLAY_PREROLL_LIVE_MS; every other seat keeps the short look so the walk can still reach its next try.
// The long look is also withheld from a seat this press *measured* below its own bitrate bar: a stated
// seeder count says bytes are possible, a measurement says what the pipe is doing right now, and the
// second outranks the first (see the pre-roll block in `pickMeasured`).
const PLAY_PREROLL_MS = Number(process.env.PLAY_PREROLL_MS || 1500);
const PLAY_PREROLL_LIVE_MS = Number(process.env.PLAY_PREROLL_LIVE_MS || 4000);
// How long a warming title asks the player to wait before pressing again. The hub says it rather than
// the client guessing, because only the hub knows whether it is talking to an engine that is awake.
const PLAY_RETRY_AFTER_MS = Number(process.env.PLAY_RETRY_AFTER_MS || 2000);
// How many presses in a row a gateway copy may answer with not one byte before the hub stops calling it
// "still being prepared" and says what it actually knows. Measured on this box: a 720p copy measured 0
// Mbps over 4 s and produced nothing in the 1.5 s pre-roll either, so the hub answered `warming` and the
// television pressed again every 7.6 s — nine identical refusals, ~70 s of "the hub is preparing this
// copy", in front of a copy that had never handed over a single byte. The retry is what warms a cold
// torrent, so require multiple samples and a startup allowance before treating it as silence.
const PLAY_NOBYTE_TRIES = Number(process.env.PLAY_NOBYTE_TRIES || 2);
const PLAY_SWARM_STARTUP_MS = 17000;
const EPISODE_WARM_ROTATION_MS = 30000;
const recentEpisodeOpens = new Map();
// Presses further apart than this are separate attempts rather than one retry loop, so each gets its
// evidence again: a swarm can gain a peer at any moment.
const PLAY_NOBYTE_WINDOW_MS = Number(process.env.PLAY_NOBYTE_WINDOW_MS || 90000);
// How long one timed read of a copy counts as an answer about that copy. Measured on this box against a
// live TorrServer: a title whose six copies had all just been measured paid `walk=8420ms measure=8413ms`
// on the first press and `walk=8417ms measure=8410ms` on a second press two minutes later — the same
// eight seconds twice, because nothing remembered that the 2160p seat needs ~6.1 Mbps while this engine
// was carrying ~1.0. The swarm can gain a peer at any moment, so this is a short memory and it never
// refuses a copy; it only declines to spend another window proving a number the viewer is still waiting on.
const PLAY_RATE_MEMORY_MS = Number(process.env.PLAY_RATE_MEMORY_MS || 120000);
// How long one press may spend opening timed windows at all. Measured on this box with six torrent seats
// none of which clears its own bitrate bar: the walk paid `measure=8413ms` — a 1 s window on every seat in
// turn — and the viewer stood there for ten seconds before anything appeared on screen. One copy having
// been judged is enough to answer honestly about the rest, so after this much measuring the remaining
// copies keep their place in Quality and are named in `tried[]` without being re-probed.
// build 95: a dead seat used to burn four full seconds of every press before the walk moved on, and a
// living seat finishes measuring in one or two anyway. Two-and-a-half seconds keeps the honest measurement
// room while cutting the cost of the presses that end in "nothing arrived".
const PLAY_MEASURE_BUDGET_MS = Number(process.env.PLAY_MEASURE_BUDGET_MS || 2500);
// A television that carries its own BitTorrent engine — the installed Android app does, and standalone
// has played magnets with it for months — does not need this box to turn a magnet into an address. It
// mints a loopback one for itself. `torrentClient: true` is that client saying it owns an engine, and
// `engineFreeMB` is what it says it has room for in its own cache. Neither changes which copy the
// household ranking puts first; the only thing that changes is who fetches it. Measured on a default
// install (GATEWAY unset, no debrid account): every torrentio title answered 404 `torrents-need-gateway`,
// which is why "almost nothing plays" in hub mode.
const CLIENT_TORRENT_MODE = 'client-torrent';
// Space a device keeps back from a torrent: its player's buffer plus the rest of the television. The app
// applies the same number to its own cache (core/TorrentEngine.kt); here it only stops a copy that
// cannot fit from taking the front seat ahead of one that can.
const CLIENT_ENGINE_RESERVE_BYTES = Number(process.env.CLIENT_ENGINE_RESERVE_MB || 300) * 1024 * 1024;
const GATEWAY_DELIVER_MS = Number(process.env.GATEWAY_DELIVER_MS || 1500);
// A direct/adaptive addon can mint its playable URL at play time, so the hub has no measurement of that
// exact link and cannot rank it honestly. One short check catches a service page answering 200 before a
// player does; this many more ranked copies are woken when that check refuses one.
const PLAY_VALIDATE_TIMEOUT_MS = Number(process.env.PLAY_VALIDATE_TIMEOUT_MS || 1200);
// A blank environment variable is not a zero: `Number('')` is 0 and finite, so the naive guard let a
// stray `PLAY_VALIDATE_RETRIES=` in a service file silently mean "no mint retries at all".
const PLAY_VALIDATE_RETRIES = String(process.env.PLAY_VALIDATE_RETRIES ?? '').trim() !== ''
    && Number.isFinite(Number(process.env.PLAY_VALIDATE_RETRIES))
  ? Math.max(0, Math.min(5, Number(process.env.PLAY_VALIDATE_RETRIES))) : 2;
// How much of the ranking rule's speed bar applies to a client that plays the copy itself.
//
// A browser over MSE and a native player on a TV are not equally nervous about a swarm that delivers at
// the file's own average bitrate. Measured on the BRAVIA: the picker marked a Spider-Verse copy `slow`
// (its sample came in under the ~2.8 Mbps the file needs with the rule's 25% headroom) and the TV then
// played that exact copy at 1920x808 with 4:38 of buffer ahead and recovered from a buffering blip by
// itself. media3 buffers minutes ahead, and the hub reads one sequential stream for it, so a native
// client gets a relaxed bar (0.7x the headroom, i.e. a wider ceiling) while a browser keeps the rule's
// full demand. This scales a *risk threshold*, never the language or seeder rules: a Hindi copy still
// wins on language, and a dead swarm is still disqualified.
const PLAY_NATIVE_HEADROOM_SCALE = Math.min(1, Math.max(0.2, Number(process.env.PLAY_NATIVE_HEADROOM_SCALE || 0.7)));

// What this line can carry, learned from the bytes it actually delivered. Measured here: plain HTTP
// download reaches 70+ Mbps while BitTorrent on the same box and the same trackers delivers around
// 1 Mbps, so a 4K copy needing 8 Mbps is not a quality choice, it is a broken promise. The picker feeds
// these numbers back into its own ordering, which is what "Auto" quality on a paid app really means —
// the sharpest copy the connection can feed, worked out by measurement. Two numbers, not one average:
// an addon host's speed says nothing about what a swarm will carry, and one fast HTTP link mixing into
// the swarm figure demoted 4K torrents that the box happily streamed all evening.
let directMbps = null;   // measured through core/readahead.js against a direct/adaptive host
let swarmMbps = null;    // measured through the torrent engine
function linkMbpsNow() {
  const v = [directMbps, swarmMbps].filter((x) => Number.isFinite(x));
  return v.length ? Math.max.apply(null, v) : null;
}
const GATEWAY_FIT = 0.85; // keep 15% of the measured pipe for the player's own buffer
// A play decision is the one place a page view is allowed to touch the internet: the hub measures the
// links it is about to hand over, but never waits more than this for the measurement (core/probe.js
// keeps probing in the background so the NEXT view of the same title is answered from cache).
const PLAY_PROBE_BUDGET_MS = Number(process.env.PLAY_PROBE_BUDGET_MS || probe.limits.BUDGET_MS);
const PLAY_PROBE_MAX = Number(process.env.PLAY_PROBE_MAX || 6); // measured candidates per decision
const DAYS = Number(process.env.DAYS || 45); // "just added" window
const THEME_ID = process.env.THEME_ID || 'scenix-ps5';
const HEALTH_CACHE_MS = 15000;
/* A cold build can sit far past the per-row budget: one addon whose upstream
   TCP timeout outlives its row budget stalls the whole Promise.all fan-out, and
   every concurrent poller waits on the single in-flight build (observed: 45s
   for the first /healthz after an idle gap, then 65ms warm). The endpoint's own
   contract is "never hangs" - honor it structurally: cap the wait, serve the
   last good body meanwhile, and let the finished build land for the next caller. */
const HEALTH_DEADLINE_MS = Number(process.env.HEALTH_DEADLINE_MS || 1500);
const UPSTREAM_UA = process.env.ADDON_UA || 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 ScenixHub/0.1';

const log = (...a) => console.log(new Date().toISOString(), ...a);

// This is surfaced only on the loopback preview's health response.  It gives the focused test a
// machine-readable proof that the startup lane did not quietly start a provider, compat, avatar or
// genre job.  Production never creates or reports this object.
const previewTelemetry = OFFLINE_PREVIEW ? {
  enabled: true,
  bind: HUB_BIND,
  dataDir: offlinePreview.dataDir,
  externalNetwork: false,
  readOnly: true,
  warmups: { providerStarts: 0, compatibility: 0, avatars: 0, genres: 0 },
  skipped: { providerStarts: 0, compatibility: 0, avatars: 0, genres: 0 },
} : null;

// ---- plugin lifecycle -----------------------------------------------------------------------------

for (const p of registry.providers) {
  if (OFFLINE_PREVIEW) {
    previewTelemetry.skipped.providerStarts++;
    continue;
  }
  if (typeof p.start === 'function') {
    try {
      p.start();
    } catch (e) {
      log('PROVIDER START FAIL', p.id, e.message);
    }
  }
}
log('PLUGINS', registry.providers.length, 'providers,', registry.rows.length, 'rows,',
  registry.rules.length, 'rules loaded',
  registry.failures.length ? '(' + registry.failures.length + ' failed)' : '');
for (const f of registry.failures) log('  FAILED', f.kind, f.file, '-', f.error);

/**
 * Boot the addon host: every native addon is mirrored into data/addons.json (so the same
 * enable/disable surface works for both kinds) and every installed external addon is hot-mounted,
 * which puts it in registry.providers before the first request is served.
 */
const addonBoot = addons.init(registry, store, { offlinePreview: OFFLINE_PREVIEW });
log('ADDONS', addonBoot.external, 'external mounted from', addonBoot.file,
  '+', registry.providers.filter((p) => p.native).length, 'native');

/** Stale the operator caches whenever the plugin set changes. */
function invalidateCaches() {
  invalidateLibraryMemo();
  healthCache = null;
  healthCacheAt = 0;
  suggestDirty = true; // an add-on toggled: its names join or leave the suggestion index
  answerMemo.clear();  // a source came or went: every replayed seat order is history now
}

/**
 * What this hub can do, as a fact about this install rather than about which build it is. The client
 * branches on these and never on the hub's version or identity, because one contract is answered by a
 * separate hub process and, in standalone mode, by the app on the TV with no server anywhere: the UI may
 * branch on whether a capability exists, never on who is answering.
 *
 * Each entry is a fact about this install, not a transient measurement. A gateway that is configured but
 * briefly unreachable still has the capability; a hub with no ffmpeg never acquires one.
 */
function capabilities() {
  const g = gateway.status();
  const d = debrid.status();
  const live = registry.byId['live-tv'];
  const caps = {
    gateway: g.enabled === true, // torrents are served through an engine here, not handed to the client
    live: !!live && !!String((settings.get().live || {}).playlist || '').trim(),
    localFiles: !!registry.byId['local-files'],
    remux: remux.status().binFound === true, // a browser can be handed fragmented MP4 / HLS
    tracks: media.status().binFound === true, // audio and subtitle languages are read from the files
    audioMix: remux.status().binFound === true, // a donor audio stream can be muxed into the picture
    announce: process.env.ANNOUNCE !== '0', // a client can find this hub without being told its address

    // The rest of the vocabulary is about what a client may *change*, not about what it may watch. The
    // rule it encodes is the deployment rule: configuration lives with whatever backend owns the
    // household, so a hub install configures through the hub and a standalone TV configures itself. A
    // client never learns which kind of box it is facing - it hides a control whose name is absent.
    search: true, // /app/v1/search answers across every mounted addon
    subtitles: hasSubtitleSource(), // an addon here supplies subtitle files
    immichGallery: !OFFLINE_PREVIEW,
    immichConnected: !OFFLINE_PREVIEW && immich.configured,
    settingsAdmin: true, // languages, channels and rows: GET+PUT /app/v1/settings
    addonAdmin: true, // addons are added, enabled, disabled and removed over HTTP
    prefsEdit: true, // the per-profile definition of "the stream I want"
    profileEdit: true, // profiles are created, renamed and removed over HTTP,
    cacheAdmin: true, // the answers this backend cached can be thrown away on purpose,
    avatarFaces: true, // profile faces are offered and served by this backend
    hubUpdate: true, // this backend can pull its own newest build (core/update.js); a copied
                     // folder with no git still reports itself honestly through that route
  };
  if (OFFLINE_PREVIEW) {
    // The preview is a renderer inspection surface, not an alternate household backend.  Do not let a
    // browser imply that it can change state, install a source, fetch a face or start playback.
    Object.assign(caps, {
      gateway: false,
      live: false,
      localFiles: false,
      remux: false,
      tracks: false,
      audioMix: false,
      announce: false,
      search: false,
      subtitles: false,
      settingsAdmin: false,
      addonAdmin: false,
      prefsEdit: false,
      profileEdit: false,
      cacheAdmin: false,
      avatarFaces: false,
      preview: true,
    });
  }
  // A flag only when the resolver can actually do something. Off, unconfigured or missing a token means
  // the capability is absent, exactly like an uninstalled addon: the clients need no "debrid is off" state.
  if (d.ready === true) caps.debrid = true;
  // The ladder exists only when this build has ffmpeg; the setting still decides whether a play uses it.
  if (remux.status().binFound === true) caps.adaptive = true;
  return caps;
}

/** Does anything mounted here answer the subtitle resource? A capability is a route that exists, not a hope. */
function hasSubtitleSource() {
  return registry.providers.some((p) => {
    const src = (p && (p.legacy || p.source || p)) || {};
    return typeof src.has === 'function' && src.has('subtitles');
  });
}

/**
 * The optional modes this household actually installed. Live TV is the live-tv add-on with a playlist
 * pointing somewhere real, and Games is an enabled add-on that declares the games resource — the tab is
 * a door to a room the household built, so a hub that never had either must not draw one. Presence here
 * is a fact about the install, never about which build the client is talking to.
 */
async function navCaps(profile) {
  const list = await addons.list();
  const games = list.some((a) => a.enabled !== false &&
    Array.isArray(a.resources) && a.resources.includes('games'));
  // Live is a door, not a paint job: a profile whose scope refuses the live row (a child, by
  // default) must not be offered a tab that opens on a refusal. The global capability still has to
  // say yes — a household with no live add-on has no live row to show anyone.
  const liveRow = registry.rows.find((r) => r.id === 'live');
  const live = capabilities().live && (!liveRow || !profile || rowVisible(liveRow, profile));
  return { live, games };
}

/**
 * A profile on the wire. The PIN is deliberately absent: it travels inbound, never outbound, so a code
 * typed on a TV cannot be read off the network by whoever is listening, and a client that wants to know
 * whether to show a keypad asks with `pinSet`.
 */
/*
 * A profile PIN never leaves the box in a form anyone can read, and it never sits on disk in one either.
 * A four-digit code has only ten thousand answers, so the defence is not a longer hash: it is a slow hash
 * (scrypt, per-profile salt) plus a rate limit on the unlock route. The tag in front of the hash is what
 * lets a record written before this change still be opened once, and be rewritten hashed on its next save.
 */
const PIN_TAG = 'scrypt';
function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return PIN_TAG + ':' + salt + ':' + hash;
}
function isHashedPin(v) { return typeof v === 'string' && v.startsWith(PIN_TAG + ':'); }
function safeEqual(a, b) {
  const x = Buffer.from(String(a == null ? '' : a));
  const y = Buffer.from(String(b == null ? '' : b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function profileHasPin(p) {
  return !!(p && (isHashedPin(p.pinHash) || (p.pin != null && String(p.pin).trim() !== '')));
}
function pinMatches(p, given) {
  if (!p || given == null) return false;
  if (isHashedPin(p.pinHash)) {
    const parts = String(p.pinHash).split(':');
    if (parts.length !== 3) return false;
    const got = crypto.scryptSync(String(given), parts[1], 32);
    const want = Buffer.from(parts[2], 'hex');
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
  // A record written before the hash existed is compared once, in constant time, and hashed on next save.
  return p.pin != null && safeEqual(p.pin, given);
}

/** One slow attempt per profile, counted in memory; ten wrong numbers in five minutes is a brute force. */
const unlockTries = new Map(); // profile id -> { count, until }
function unlockAllowed(id) {
  const now = Date.now();
  const row = unlockTries.get(String(id));
  if (!row || row.until <= now) return true;
  return row.count < 10;
}
function unlockFailed(id) {
  const now = Date.now();
  const row = unlockTries.get(String(id)) || { count: 0, until: now + 5 * 60e3 };
  row.count++;
  if (row.until <= now) row.until = now + 5 * 60e3;
  unlockTries.set(String(id), row);
}
function unlockSucceeded(id) { unlockTries.delete(String(id)); }

/**
 * The same shape as the PIN's unlockTries, applied to the hub token: per-source-IP failure backoff.
 * The gate is a single household token, so an address that keeps failing is a guesser, not a member —
 * and it used to be able to guess at wire speed. After the window, the count restarts, so the real TV
 * coming back (or a person who mistyped twice) is never locked out for longer than five minutes.
 */
const AUTH_RETRY_MS = Number(process.env.AUTH_RETRY_MS || 5 * 60e3);
const authTries = new Map(); // ip -> { count, until }
function authAttemptAllowed(ip) {
  const now = Date.now();
  const row = authTries.get(String(ip));
  if (!row || row.until <= now) return true;
  return row.count < 10;
}
function noteAuthFailure(ip) {
  const now = Date.now();
  const key = String(ip);
  const row = authTries.get(key) || { count: 0, until: now + AUTH_RETRY_MS };
  row.count++;
  if (row.until <= now) row.until = now + AUTH_RETRY_MS;
  authTries.set(key, row);
  // Addresses churn on a LAN; the map must not be able to grow for ever with them.
  if (authTries.size > 4096) {
    for (const [k, r] of authTries) {
      if (!r || r.until <= now) authTries.delete(k);
      if (authTries.size <= 4096) break;
    }
  }
}
function authSucceeded(ip) { authTries.delete(String(ip)); }

// A successful PIN entry grants a short-lived, client-bound capability. The old implementation
// returned `{ok:true}` but never attached that proof to later writes, so a direct request could
// change household settings while the on-screen PIN pad was locked.
const ADMIN_SESSION_HEADER = 'x-scenix-admin-session';
const ADMIN_SESSION_TTL_MS = Math.max(60e3, Math.min(60 * 60e3,
  Number(process.env.ADMIN_SESSION_TTL_MS || 30 * 60e3) || 30 * 60e3));
const adminSessions = new Map(); // opaque token -> { client, expiresAt }

function tubeAccountProfile(id) {
  const profile = store.profileById(id);
  const row = registry.byId['row:scenix-tube-home'];
  if (!profile) return null;
  return {
    id: profile.id,
    name: profile.name,
    kind: profile.kind,
    visible: !!row && rowVisible(row, profile),
    pinVersion: profileHasPin(profile) ? String(profile.pinHash || profile.pin || '') : '',
  };
}

function requestLogPath(url) {
  // The phone QR and OAuth callback carry single-use capabilities in their query strings.
  try {
    const requestPath = decodeURIComponent(new URL(url || '/', 'http://localhost').pathname);
    return requestPath.startsWith(tubeAccountRoutes.ROOT) ? requestPath : url;
  } catch { return String(url || '').split('?')[0]; }
}

function adminLockActive() {
  const lock = settings.get().lock || {};
  return lock.enabled === true && typeof lock.pinHash === 'string' && lock.pinHash.length > 0;
}

function adminClientKey(req) {
  const address = String((req && req.socket && req.socket.remoteAddress) || '');
  const userAgent = String((req && req.headers && req.headers['user-agent']) || '').slice(0, 512);
  // A bearer hub token is already a client secret. Hash it into the binding rather than keeping it
  // in session memory or returning it in an error/log.
  const authorization = String((req && req.headers && req.headers.authorization) || '');
  return crypto.createHash('sha256').update(address + '\n' + userAgent + '\n' + authorization).digest('hex');
}

function pruneAdminSessions(now = Date.now()) {
  for (const [token, session] of adminSessions.entries()) {
    if (!session || session.expiresAt <= now) adminSessions.delete(token);
  }
}

function mintAdminSession(req) {
  pruneAdminSessions();
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + ADMIN_SESSION_TTL_MS;
  adminSessions.set(token, { client: adminClientKey(req), expiresAt });
  return { token, expiresAt };
}

function validAdminSession(req) {
  const token = String((req && req.headers && req.headers[ADMIN_SESSION_HEADER]) || '').trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) return false;
  const session = adminSessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (session) adminSessions.delete(token);
    return false;
  }
  return safeEqual(session.client, adminClientKey(req));
}

function clearAdminSessions() { adminSessions.clear(); }

/** Older callers may omit a profile. An explicit stale ID must never inherit a different viewer. */
function contentProfile(id, res) {
  if (id == null || id === '') return store.profile();
  const profile = store.profileById(id);
  if (!profile) send(res, 404, { error: 'Choose a profile to continue', code: 'profile-not-found' });
  return profile;
}

/** Enforce the server-side half of the household lock only while it is enabled. */
function requireAdminSession(req, res) {
  if (!adminLockActive() || validAdminSession(req)) return true;
  send(res, 403, {
    error: 'the household settings PIN is needed',
    gate: 'settings-lock',
    sessionRequired: true,
  });
  return false;
}

/** Preview is a renderer-only lane: sources may be inspected there but never altered or fetched. */
function rejectPreviewSourceMutation(res) {
  if (!OFFLINE_PREVIEW) return false;
  send(res, 403, {
    error: 'offline preview is read-only',
    code: 'preview-read-only',
  });
  return true;
}

/** Hash every plaintext PIN the seed or an older build left behind, once, at boot. */
function migratePins() {
  let changed = 0;
  for (const p of store.profiles()) {
    if (p && p.pin != null && String(p.pin).trim() !== '' && !isHashedPin(p.pinHash)) {
      store.patchProfile(p.id, { pinHash: hashPin(String(p.pin).trim()), pin: null });
      changed++;
    }
  }
  if (changed) log('PINS hashed at rest:', changed);
}

migratePins();

function wireProfile(p) {
  const { pin, pinHash, ...rest } = p || {};
  const pinSet = profileHasPin(p);
  // One honest answer instead of two flags a screen has to combine right. `pinRequired` without a PIN is a
  // gate that checks nothing, and a client that only reads the flag builds a wall the viewer cannot pass -
  // which is what happened to a profile here whose PIN was removed during testing. The hub knows whether an
  // unlock would actually be asked for, so it says so.
  // `prefs` is what the owner wrote; `effectivePrefs` is what the hub will actually rank with, after
  // the household defaults fill the gaps. A settings screen edits the first and must see it untouched,
  // while anything that plays needs the second - a profile that inherits its languages from the hub was
  // sending an empty list to the player, so the household's first-choice audio silently stopped applying.
  return { ...rest, pinSet, locked: pinSet && !!p.pinRequired, effectivePrefs: prefs.resolve(p) };
}

/* ------------------------------------------------------------------ adult acts

   The lock on a profile holds *that profile's* settings down, and it has never covered making a profile or
   taking one away. On a hub where the grown-ups' profiles are the ones with numbers and the children's are not,
   that leaves a door a child can walk through without touching a lock: add an adult profile, read the whole
   catalogue through it, remove it again, and the household is left exactly as it was - which is what the owner
   found, with the latenight row switched off and adult titles still on the home screen, because a profile whose
   kind is `adult` has no age ceiling at all (rules/maturity.js) and tier-2 titles need no switch.

   So these are named as adult acts, whoever is standing in front of the TV when they happen:

     · adding a profile that is not a Kids one. A new Kids profile is harmless and stays free: whatever age is
       written on it, the hub holds it to its own ceiling, and a child adding a playmate costs nothing.
     · removing a profile that has no number of its own to produce.
     · raising a Kids profile into the adult band, or raising the age it is held to.
     · switching on the dark-red zone, which rules/maturity.js calls "a switch the household turns on".

   The proof is the PIN of a profile that is already an adult's. If nobody on this hub has a number there is
   nothing to ask, and the act stays free: the hub never invents a PIN, and a guard that refused everything
   would be a lock-out of this file's making. Every refusal says so in the same shape - `gate: 'profiles'` -
   so a screen can tell "this act belongs to an adult" apart from "you typed the wrong number".
*/
function pinHolders() {
  return store.profiles().filter((p) => profileHasPin(p));
}

/**
 * The numbers that open an adult act: an adult profile's, and on a hub that has put a number only on a child's
 * profile, that number too. There it is the only proof anyone here has, and refusing it would lock the
 * household out of its own settings rather than keep anyone out of anything.
 */
function adultHolders() {
  const held = pinHolders();
  const grown = held.filter((p) => p.kind !== 'kids');
  return grown.length ? grown : held;
}

function proofGiven(body) {
  return !body || body.pinCurrent == null ? '' : String(body.pinCurrent).trim();
}

/** Does this request carry a number an adult act needs? True when there is no number here to need. */
function adultProofOk(body) {
  const holders = adultHolders();
  if (!holders.length) return true;
  const given = proofGiven(body);
  if (!given) return false;
  return holders.some((p) => pinMatches(p, given));
}

/** The refusal itself, worded by whether a wrong number was typed or none was offered. */
function refuseAdult(res, body, act) {
  const given = proofGiven(body);
  const error = given
    ? `that PIN is not the PIN of an adult profile here, and one is needed to ${act}`
    : `an adult PIN is needed to ${act}`;
  log('PROFILE LOCK REFUSED', act, given ? 'the number offered is not an adult profile’s' : 'no number offered');
  return send(res, 403, { error, gate: 'profiles' });
}

/**
 * Is this proposed change one an adult has to make? Two ways it can be: the ceiling a profile is held to goes up
 * (a Kids profile moved into the adult band, or a child's age raised past where it was), or the filters that
 * decide what a Kids profile may see are rewritten at all.
 *
 * The second half is deliberately coarse. The hub can tell that a Kids profile's rules or language list is being
 * edited, not whether this particular edit widens the shelf or narrows it, and a child who narrows their own
 * shelf today can widen it again tomorrow with nothing on the screen to notice. Tightening stays free in the two
 * places the hub can see the direction for certain: the kind and the age.
 */
function isAdultChange(held, patch) {
  if (!held) return false;
  if ('kind' in patch && patch.kind !== 'kids' && held.kind === 'kids') return true;
  if ('age' in patch && held.kind === 'kids'
    && maturityRule.ceilingOf({ kind: 'kids', age: patch.age }) > maturityRule.ceilingOf(held)) return true;
  if (held.kind === 'kids' && ('rules' in patch || 'languages' in patch)) return true;
  return false;
}

/**
 * Legacy addon-compat keeps the old behaviour exactly: the request waits for the playlist (the
 * single-file addon did `await refresh()` before routing). App routes never wait - they read cache.
 */
const COMPAT_BUDGET_MS = Number(process.env.COMPAT_BUDGET_MS || 20000);

async function ensureCompat(provider) {
  if (OFFLINE_PREVIEW) {
    previewTelemetry.skipped.compatibility++;
    return null;
  }
  if (typeof provider.legacy.ensure !== 'function') return;
  await withBudget(Promise.resolve().then(() => provider.legacy.ensure()), COMPAT_BUDGET_MS,
    null, 'compat warmup ' + provider.id);
}

/** Resolve `promise`, but never later than `ms`; a slow plugin degrades to `fallback`, no crash. */
function withBudget(promise, ms, fallback, label) {
  let timer;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => {
      log('BUDGET', label || 'task', 'exceeded', ms + 'ms - serving cached/partial');
      resolve(fallback);
    }, ms);
    if (timer.unref) timer.unref();
  });
  const safe = Promise.resolve(promise)
    .then((v) => (v === undefined ? fallback : v))
    .catch((e) => {
      log('PLUGIN ERROR', label || '', e.message);
      return fallback;
    });
  return Promise.race([safe, guard]).finally(() => clearTimeout(timer));
}

/**
 * Round 59: drain a fan-out as soon as one answer is worth having. Promise.all waited for the slowest
 * leg even after the useful ones had spoken, so a single hung plugin held its whole budget hostage:
 * measured tonight, one dead catalogue turned a successful play's meta phase into six seconds while the
 * walk itself cost milliseconds. This waits the full budget only while nothing useful has arrived; once
 * one does, the stragglers get a short grace window and the answer ships with whatever landed. Late
 * arrivals still reach their own caches, so the next press merges the complete picture.
 */
function firstAnswerDrain(promises, budgetMs, isUseful, graceMs = 700) {
  const seen = [];
  const wrapped = promises.map((p) => Promise.resolve(p).then(
    (v) => { const r = { v, hit: !!isUseful(v) }; seen.push(r); return r; },
    () => { const r = { v: null, hit: false }; seen.push(r); return r; },
  ));
  const all = Promise.all(wrapped);
  const early = new Promise((resolve) => {
    let armed = false;
    const tryArm = () => {
      if (armed || !seen.some((r) => r && r.hit)) return;
      armed = true;
      const t = setTimeout(() => resolve(seen.filter(Boolean).map((r) => r.v)), graceMs);
      if (t.unref) t.unref();
    };
    wrapped.forEach((w) => w.then(tryArm));
  });
  const cap = new Promise((resolve) => {
    const t = setTimeout(() => resolve(all), budgetMs);
    if (t.unref) t.unref();
  });
  return Promise.race([early, cap]);
}

// ---- the tile cache -------------------------------------------------------------------------------
//
// A row already carries fully resolved items. The detail and play routes used to throw that away and
// ask every addon again with a few hundred milliseconds; a slow catalogue addon (DesiFlix) then turned
// a tile the viewer could see into "not found". Keeping the tile by identity makes the detail page
// answer with the same object the row showed, and the provider pass below only enriches it.
const ITEM_CACHE_MAX = Number(process.env.ITEM_CACHE_MAX || 6000);
const ITEM_CACHE_FILE = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'item-cache.json');
const itemCache = new Map();

(function loadItemCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(ITEM_CACHE_FILE, 'utf8'));
    let n = 0;
    for (const [id, it] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (it && it.identity) { itemCache.set(String(id), it); n++; }
    }
    while (itemCache.size > ITEM_CACHE_MAX) itemCache.delete(itemCache.keys().next().value);
    if (n) log('ITEM cache restored', n, 'tiles from', ITEM_CACHE_FILE);
  } catch (e) {
    if (e.code !== 'ENOENT') log('ITEM cache restore failed', e.message);
  }
})();

/* One-time reconciliation for installs upgraded across the tombstone rule: add-ons removed before this
   code existed left tiles behind with no memory of the removal. Every carrier id the tile cache names
   that the installed list does not know is an add-on this household took away; seed its tombstone once so
   the ghosts stop speaking through search on the very first query after the upgrade. */
(function reconcileTombstonesOnce() {
  try {
    const known = new Set(((addons.entries && addons.entries()) || []).map((e) => String(e.id)));
    const seen = new Set();
    for (const it of itemCache.values()) {
      for (const id of Array.isArray(it && it._addons) ? it._addons : []) {
        const key = String(id || '');
        if (!key || known.has(key) || seen.has(key)) continue;
        seen.add(key);
        log('ADDON TOMBSTONE seeded', key, 'carrier of cached tiles, no longer installed');
        addons.markRemoved(key);
      }
    }
  } catch (e) {
    log('ADDON TOMBSTONE RECONCILE FAILED', String((e && e.message) || e));
  }
})();

// Same rule as the add-on cache: this file is a restart convenience, not a live object, and a
// synchronously stringified write after every row froze the event loop mid-request. At most one save
// per ITEM_SAVE_MIN_MS, never while another is in flight, and skipped entirely when nothing changed.
const ITEM_SAVE_MIN_MS = Number(process.env.SCENIX_ITEM_SAVE_MIN_MS || 30 * 1000);
let itemCacheSave = null;
let itemSaveDirty = false;
let itemSaveRunning = false;
let itemLastSavedAt = 0;
function scheduleItemCacheSave() {
  itemSaveDirty = true;
  if (itemCacheSave) return;
  const wait = Math.max(500, ITEM_SAVE_MIN_MS - (Date.now() - itemLastSavedAt));
  itemCacheSave = setTimeout(() => { itemCacheSave = null; persistItemCache(); }, wait);
  if (itemCacheSave.unref) itemCacheSave.unref();
}

async function fsWriteChunk(fd, chunk) {
  await new Promise((resolve, reject) => fs.write(fd, chunk, (e) => e ? reject(e) : resolve()));
  await new Promise((resolve) => setImmediate(resolve));
}

/* Removal must not leave tiles behind forever. A tile remembers which add-ons carried it; when every one
   of them is switched off OR removed, the tile is exactly as stale as those add-ons would be live, and
   keeping it means search keeps answering with titles whose only source the household took away. Tiles
   without a recorded source keep their place — they were never switchable in the first place — and so do
   rows still carried by somebody living. This runs on removal; the read path in /search filters the same
   way for tiles that predate the rule, so an install upgraded mid-life stops showing ghosts too. */
function deadAddonIds() {
  const dead = new Set(((addons.entries && addons.entries()) || [])
    .filter((e) => e && e.enabled === false).map((e) => String(e.id)));
  for (const id of (addons.tombstoned ? addons.tombstoned() : [])) dead.add(String(id));
  return dead;
}
function pruneTileCache() {
  const dead = deadAddonIds();
  let dropped = 0;
  for (const [key, it] of [...itemCache.entries()]) {
    const srcs = Array.isArray(it && it._addons) ? it._addons : [];
    if (srcs.length && srcs.every((id) => dead.has(String(id)))) { itemCache.delete(key); dropped++; }
  }
  if (dropped) {
    scheduleItemCacheSave();
    log('ITEM cache pruned', dropped, 'tiles whose every add-on is gone or disabled');
  }
  return dropped;
}
/* An identity namespace belongs to one add-on: `xporn:xp_abc` can only have come from `xporn`. A tile
   with no recorded carriers has nothing else to judge it by, so its prefix IS the provenance check. */
function ghostIdentity(identity, dead) {
  const id = String(identity || '');
  for (const g of dead) {
    if (!g) continue;
    if (id === g || id.startsWith(g + ':')) return true;
  }
  return false;
}

async function persistItemCache() {
  if (itemSaveRunning || !itemSaveDirty) return;
  itemSaveRunning = true;
  itemSaveDirty = false;
  try {
    fs.mkdirSync(path.dirname(ITEM_CACHE_FILE), { recursive: true });
    const tmp = ITEM_CACHE_FILE + '.tmp';
    const fd = await new Promise((resolve, reject) =>
      fs.open(tmp, 'w', (e, f) => e ? reject(e) : resolve(f)));
    try {
      let buf = '{';
      let first = true;
      for (const [id, it] of itemCache) {
        buf += (first ? '' : ',') + JSON.stringify(id) + ':' + JSON.stringify(it);
        first = false;
        if (buf.length > 256 * 1024) { await fsWriteChunk(fd, buf); buf = ''; }
      }
      await fsWriteChunk(fd, buf + '}');
    } finally {
      await new Promise((resolve) => fs.close(fd, resolve));
    }
    fs.renameSync(tmp, ITEM_CACHE_FILE);
    itemLastSavedAt = Date.now();
  } catch (e) { /* a tile that fails to persist cold-reopens once; the row will remember it again */ }
  finally {
    itemSaveRunning = false;
    if (itemSaveDirty) scheduleItemCacheSave();
  }
}

function rememberItems(items) {
  if (!Array.isArray(items)) return;
  // Every route that remembers a tile list also hands its posters to the thumb cache behind the scenes:
  // by the time a finger taps, the bytes are on disk and the picture lands at LAN speed instead of
  // waiting on a distant CDN inside the tile itself.
  thumbcache.warmPosters(items);
  let changed = false;
  for (const it of items) {
    if (!it || !it.identity) continue;
    // A row re-resolving a show from its thin catalog tile knows less than the detail page that
    // already adopted the sibling's 4,862 episodes. Replacing every other field is right; the
    // episode list never shrinks. Measured live: this overwrite is how a restart restored the thin
    // record and the first open after it said "Season 1 - 1 episode" again.
    const old = itemCache.get(it.identity);
    if (old?._adultContent || Number(old?.tier) === 3) it._adultContent = true;
    if (old && Array.isArray(old.episodes) && old.episodes.length > (it.episodes || []).length)
      it.episodes = merge.unionEpisodes(it.episodes, old.episodes);
    if (old?._verifiedEpisodeSources) it._verifiedEpisodeSources = old._verifiedEpisodeSources;
    itemCache.delete(it.identity);
    itemCache.set(it.identity, it);
    changed = true;
  }
  while (itemCache.size > ITEM_CACHE_MAX) {
    const first = itemCache.keys().next();
    if (first.done) break;
    itemCache.delete(first.value);
    changed = true;
  }
  if (changed) {
    scheduleItemCacheSave();
    suggestDirty = true; // the name index is derived from these tiles; let it rebuild lazily
  }
}

function cachedItem(identity) {
  const it = itemCache.get(String(identity));
  // Art is normalised on the way out as well as on merge: entries written before the hub stopped
  // publishing TMDB `original` URLs keep their over-sized art in the cache file.
  return it ? merge.normalizeArt(JSON.parse(JSON.stringify(it))) : null;
}

// ---- name suggestions -----------------------------------------------------------------------------
//
// Typing a title should offer names, not only the viewer's past searches. Every tile the hub has
// resolved already lives in the item cache above, so a prefix answer is assembled from memory:
// one sorted array, a binary search for the first name that starts with the prefix, then a short
// forward scan. Nothing here touches the network - the point is that the suggestion lands while
// the finger is still on the key.
const SUGGEST_MAX = Number(process.env.SUGGEST_MAX || 8);
const SUGGEST_SCAN_MAX = Number(process.env.SUGGEST_SCAN_MAX || 64);
const SUGGEST_INDEX_TTL_MS = Number(process.env.SUGGEST_INDEX_TTL_MS || 30000);
let suggestIndex = { at: 0, entries: [] };
let suggestDirty = true;

/** Identities of add-ons the operator switched off keep their cached tiles, but not their names. */
function disabledAddonPrefixes() {
  const out = new Set();
  try {
    const file = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'addons.json');
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const a of Array.isArray(list) ? list : []) {
      if (a && a.id && a.enabled === false) out.add(String(a.id));
    }
  } catch (e) { /* an unreadable list keeps every prefix: suggestions stay generous, never empty */ }
  return out;
}

function rebuildSuggestIndex() {
  const disabled = disabledAddonPrefixes();
  const byIdentity = new Map();
  const adultAddons = ratings.adultAddonIds();
  const ratingOf = (id, item) => ratings.know(id, item, { adultAddons, recordVote: false });
  for (const [, it] of itemCache) {
    if (!it || !it.identity) continue;
    const name = String(it.title || it.name || '').trim();
    if (!name) continue;
    const identity = String(it.identity);
    const colon = identity.indexOf(':');
    if (colon > 0 && disabled.has(identity.slice(0, colon))) continue;
    if (it.type === 'genre') continue; // shelf rows, not titles
    byIdentity.set(identity, {
      id: identity,
      name,
      type: String(it.type || 'movie'),
      poster: String(it.poster || ''),
      // Round 99: a suggestion row with no poster used to answer "which title" with the name alone.
      // The tile already carries the year; handing it down costs one string and lets the row tell two
      // same-named-prefix titles apart before either is opened.
      year: String(it.year || ''),
      rating: ratingOf(identity, it),
      lower: name.toLowerCase(),
    });
  }
  // The ratings file remembers titles (and what the age heuristics decided) for identities the
  // tile cache never saw. Its records fill gaps; a shared identity is already answered by the tile.
  try {
    const file = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'ratings.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const records = raw && typeof raw === 'object' ? raw.ratings : null;
    if (records && typeof records === 'object') {
      for (const [identity, rec] of Object.entries(records)) {
        if (!rec || byIdentity.has(String(identity))) continue;
        const name = String(rec.title || '').trim();
        if (!name) continue;
        byIdentity.set(String(identity), {
          id: String(identity),
          name,
          type: String(rec.type || 'movie'),
          poster: '',
          year: String((rec && rec.year) || ''),
          rating: ratingOf(identity, { ...rec, identity, type: rec.type || 'movie' }),
          lower: name.toLowerCase(),
        });
      }
    }
  } catch (e) { /* the ratings file is optional; its absence costs nothing */ }
  const seenNames = new Set();
  const entries = [];
  for (const e of [...byIdentity.values()].sort((a, b) => (a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : 0))) {
    // Two add-ons can publish the same title under two identities. The viewer should see one name.
    if (seenNames.has(e.lower)) continue;
    seenNames.add(e.lower);
    entries.push(e);
  }
  suggestIndex = { at: Date.now(), entries };
  suggestDirty = false;
}

function ensureSuggestIndex() {
  if (suggestDirty || Date.now() - suggestIndex.at >= SUGGEST_INDEX_TTL_MS) rebuildSuggestIndex();
}

/**
 * Up to SUGGEST_MAX names for a typed prefix, honouring the profile's adult ceiling. Names that
 * START with the prefix come first (sorted order makes them contiguous); when too few remain, names
 * that merely CONTAIN it fill the rest, so a middle fragment like "eet" still completes a title.
 */
function suggestNames(prefix, profile) {
  ensureSuggestIndex();
  const q = String(prefix || '').trim().toLowerCase();
  const entries = suggestIndex.entries;
  const allowAdult = prefs.resolve(profile).xxxEnabled;
  const kids = profile.kind === 'kids';
  const ceiling = maturityRule.ceilingOf(profile);
  const visible = ({ rating }) => (allowAdult || rating.tier < 3)
    && (!kids || (rating.minAge <= ceiling && (!rating.defaulted || rating.inferred)));
  if (!q || !entries.length || (!allowAdult && ratings.isAdultQuery(q))) return [];
  const chosen = [];
  const taken = new Set();
  const keep = (e) => {
    if (taken.has(e.id)) return false;
    taken.add(e.id);
    chosen.push({ id: e.id, name: e.name, type: e.type, ...(e.poster ? { poster: e.poster } : {}), ...(e.year ? { year: e.year } : {}) });
    return chosen.length >= SUGGEST_MAX;
  };
  // Phase 1: the contiguous run of names that begin with the prefix, found by binary search.
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (entries[mid].lower < q) lo = mid + 1; else hi = mid;
  }
  for (let i = lo; i < entries.length && chosen.length < SUGGEST_MAX; i++) {
    const e = entries[i];
    if (!e.lower.startsWith(q)) break;
    if (!visible(e)) continue;
    if (keep(e)) break;
  }
  // Phase 2: a middle fragment. Only reached when the prefix run was too short; the scan is
  // bounded so a pathological pile of near-duplicates cannot cost more than SUGGEST_SCAN_MAX hits.
  if (chosen.length < SUGGEST_MAX) {
    let scanned = 0;
    for (const e of entries) {
      if (chosen.length >= SUGGEST_MAX) break;
      if (!visible(e)) continue;
      if (e.lower.indexOf(q) < 0) continue;
      if (++scanned > SUGGEST_SCAN_MAX * 8) break;
      keep(e);
    }
  }
  return chosen;
}

// ---- the row context (what a row's build(ctx) gets) -----------------------------------------------

// ---- the shared library memo ------------------------------------------------------------
// Every keystroke in search used to rebuild the WHOLE library: walk every provider, every catalog,
// dedupe. Between two keystrokes nothing in the library changes except when an addon is added,
// removed or toggled - and those handlers run invalidateCaches(), which drops this memo outright.
// The TTL only bounds staleness against events that bypass the handlers (an upstream refreshing
// itself), so a typing burst costs one walk instead of one walk per character.
const LIBRARY_MEMO_TTL_MS = Number(process.env.LIBRARY_MEMO_TTL_MS || 90000);
let sharedLib = { promise: null, at: 0 };
function invalidateLibraryMemo() { sharedLib = { promise: null, at: 0 }; }

function makeCtx(profile, metaBudget, languageHeader = '') {
  const memo = { metadata: new Map() };
  /**
   * The resume position a card is allowed to show. The record stays in the store even while the
   * dark-red switch is closed, but a profile that turned the shelf off is not handed a way back
   * into it: the resume chip, and with it the footprint, disappears from every surface at once.
   */
  function adultProgress(it) { return adultGate(ctx, it); }
  const ctx = {
    profile,
    store,
    providers: registry.byId,
    rules: registry.rules,
    // id -> priority, the order merge.dedupe keeps a channel or a title from when two providers
    // publish the same identity. A row that reads one class of provider directly (rows/live.js)
    // still has to dedupe like the whole-library walk does.
    priorities: registry.priorities,
    prefs: prefs.resolve(profile),
    languageHeader,
    days: DAYS,
    now: Date.now(),

    /** Cache-only addon catalog. Never blocks on the network, unless the caller asks and pays. */
    async catalog(addonId, catalogId, extra = {}, budget = CATALOG_BUDGET_MS) {
      const p = registry.byId[addonId];
      if (!p || typeof p.catalog !== 'function') return [];
      return withBudget(
        Promise.resolve().then(() => p.catalog(catalogId, extra || {})),
        budget, [], 'catalog ' + addonId + '/' + catalogId,
      );
    },

    /** Every item every addon currently publishes, deduped, addedAt stamped. */
    async library() {
      // Memoised as a PROMISE shared across requests: several rows of the same request ask in
      // parallel, and the next keystroke reuses the walk instead of paying for it again.
      if (sharedLib.promise && Date.now() - sharedLib.at < LIBRARY_MEMO_TTL_MS) return sharedLib.promise;
      const build = (async () => {
          // Task-57 (standalone): providers are walked IN PARALLEL, each page inside its own budget.
          // Walked one after another, every unreachable add-on burned CATALOG_BUDGET_MS in sequence,
          // so a hub with no always-on backbone — offline, or a standalone install whose add-ons are
          // not reachable yet — answered Home only after N dead timeouts stacked up. Parallel, the
          // whole library costs one budget however many sources are down, and the built-in providers
          // that DO answer are no longer stuck behind a dead aggregator. The item order is kept
          // identical to the serial walk (provider order, then catalog order), so rows that read
          // the library as-ranked — Trending keeps the addons' own upstream order — see no change.
          // A provider that fails outright costs only its own pages, never the whole library.
          const perProvider = await Promise.all(registry.providers.map(async (p) => {
            if (typeof p.catalog !== 'function') return [];
            let cats = [];
            try {
              cats = (typeof p.catalogs === 'function' ? await p.catalogs() : []) || [];
            } catch (e) {
              log('CATALOGS FAIL', p.id, e.message);
            }
            try {
              const pages = await Promise.all(cats.map((c) => ctx.catalog(p.id, c.id)));
              return pages.flat();
            } catch (e) {
              log('CATALOG FAIL', p.id, e.message);
              return [];
            }
          }));
          const all = perProvider.flat();
          const items = merge.dedupe(all, registry.priorities);
          store.touchItems(items);
          return items;
      })();
      build.catch(() => {
        // A failed walk must not occupy the memo for the whole TTL; drop it so the next ask retries.
        if (sharedLib.promise === build) sharedLib = { promise: null, at: 0 };
      });
      sharedLib = { promise: build, at: Date.now() };
      return build;
    },

    /** One identity across every addon, merged into one tile with all its sources. */
    async resolve(identity, hint, requestedEpisode, opts = {}) {
      // Round 59: the play route's meta phase bundled merge, settle, source contribution and stream
      // expansion into one number, so "meta=6s" named no culprit. One line per resolve splits it.
      const tResolve = Date.now();
      let tMerge = 0;
      let tSettle = 0;
      let tContrib = 0;
      let tExpand = 0;
      const known = cachedItem(identity);
      const parts = known ? [known] : [];
      // Ask the addons together, not one after another: ten providers at 300 ms each made a cold
      // detail page a three-second wait, and the route's own budget then served nothing.
      // One exception, and it is an ownership question rather than a performance one: an identity a native
      // provider minted out of its own list — a Live TV channel from this hub's playlist — belongs to that
      // provider. The add-ons never published it, so they cannot answer for it, and their combined silence
      // used to be reported as "the sources that carry this title are not answering right now".
      const owner = nativeOwnerOf(identity);
      const askers = (owner ? [owner] : registry.providers)
        .filter((p) => typeof p.meta === 'function');
      const raw = askers.map((p) => Promise.resolve().then(() => p.meta(identity, hint)));
      // Task-57: merge.dedupe lets the FIRST part win every contested field, so "first wins" only
      // means "best wins" when the parts arrive in priority order. The cached leg sat at position
      // zero whatever its provider's priority, so a built-in copy remembered earlier silently beat
      // an add-on the household installed today. Order every leg by the trust of whoever published
      // it - the addon ids the copy itself carries - before the merge; equal trust keeps arrival
      // order (the sort is stable). An item that names nobody is trusted least.
      const trust = (it) => {
        if (!it) return 99;
        const owners = new Set([
          ...(it._addons || []),
          ...(Array.isArray(it.sources) ? it.sources : []).map((s) => s && s._addon).filter(Boolean),
        ]);
        let best = 99;
        for (const id of owners) {
          const p = Number(registry.priorities[id]);
          if (Number.isFinite(p) && p < best) best = p;
        }
        return best;
      };
      /** The shared tail: episode addressing, cached source rows, then a drained stream expansion. */
      const finishTail = async (it2) => {
        store.touch(it2.identity);
        // A series is addressed episode by episode. The detail page has to list the sources of the same
        // episode Play will fetch, or the "Source 1..N" menu names torrents from a different episode than
        // the one that starts. The tile's identity stays the show: rows, dedupe and Continue all depend
        // on that.
        if (it2.type === 'series') {
          it2.progress = adultProgress(it2);
          it2.inList = store.inList(ctx.profile.id, it2.identity);
          const ep2 = episodeOf(it2, requestedEpisode?.season, requestedEpisode?.episode);
          if (ep2) it2.streamId = episodeStreamId(it2, ep2);
        }
        const tContribAt = Date.now();
        await contributeSources(it2);
        tContrib = Date.now() - tContribAt;
        // Details and Play can expand the active source list in one bounded round trip. Providers
        // with a separate set of announced alternates may expand even after contributing cached rows.
        const present = new Set((it2.sources || []).map((s) => s._addon));
        const streamProviders = registry.providers.filter((p) => (!owner || p === owner)
          && typeof p.fetchStreams === 'function' && (p.refreshStreamsOnResolve || !present.has(p.id)));
        // Round 59: same drain for the stream expansion; one hung streams addon no longer adds its whole
        // budget to every cold press while three others already listed this title's copies.
        const tExpandAt = Date.now();
        const expanded = await firstAnswerDrain(streamProviders.map((p) => withBudget(
          Promise.resolve().then(() => p.fetchStreams(it2.streamId || identity)),
          it2.type === 'series' ? Math.max(META_BUDGET_MS, p.episodeStreamBudgetMs || 0) : META_BUDGET_MS,
          [], 'streams ' + p.id,
        )), META_BUDGET_MS + 200, (v) => Array.isArray(v) && v.length > 0);
        tExpand = Date.now() - tExpandAt;
        for (const fresh of expanded) if (fresh && fresh.length) it2.sources.push(...fresh);
        it2.sources = merge.rankSources(it2.sources, registry.priorities);
        rememberItems([it2]);
      };
      /* Round 59: a remembered tile is good enough to PLAY from right now. Tonight's slowest cold press
         spent six seconds merging and expanding catalogues that answered nothing for it, while the copies
         the walk needed were already sitting in cache. When memory carries a usable item and the caller
         said fast (the play route does), hand the tile over at once and let the fan-out refresh the
         remembered copy in the background for the next reader. The detail page keeps the full resolve. */
      if (known && known.type && opts && opts.fast) {
        const base = { ...known };
        if (base.type === 'series') {
          base.progress = adultProgress(base);
          base.inList = store.inList(ctx.profile.id, base.identity);
          const ep0 = episodeOf(base, requestedEpisode?.season, requestedEpisode?.episode);
          if (ep0) base.streamId = episodeStreamId(base, ep0);
        }
        store.touch(base.identity);
        log('META PHASES', identity, 'fastlane=remembered tile',
          'total=' + (Date.now() - tResolve) + 'ms');
        void (async () => {
          try {
            const bg = await firstAnswerDrain(
              raw.map((pr, i) => withBudget(pr, metaBudget || 300, null, 'meta bg ' + askers[i].id)),
              (metaBudget || 300) + 200, (v) => !!v);
            const bgParts = [base, ...bg.filter(Boolean)];
            bgParts.sort((a, b) => trust(a) - trust(b));
            const refreshed = merge.mergeItems(bgParts, registry.priorities);
            if (refreshed) await finishTail(refreshed);
            log('META REFRESHED', identity, 'background merge landed after the press went out');
          } catch (e) {
            log('META REFRESH FAILED', identity, e.message);
          }
        })();
        return base;
      }
      // Round 59: drain on first useful answer instead of holding for the slowest catalogue leg.
      const answers = await firstAnswerDrain(
        raw.map((pr, i) => withBudget(pr, metaBudget || 300, null, 'meta ' + askers[i].id)),
        (metaBudget || 300) + 200, (v) => !!v);
      tMerge = Date.now() - tResolve;
      for (const it of answers) if (it) parts.push(it);
      parts.sort((a, b) => trust(a) - trust(b));
      let item = merge.mergeItems(parts, registry.priorities);
      // Nothing answered inside the budget, but at least one addon is still talking to its upstream
      // about this exact title. "Not found" here is a lie the viewer punishes with a second tap — and
      // the second tap works, which is exactly how this bug reads in the living room. The call is in
      // flight, not missing: wait for it to land (capped), then ask once more — that ask is a cache hit.
      if (!item && addons.pendingFor(identity)) {
        const settleMs = Math.min(9000, Math.max(2000, (metaBudget || 300) * 2));
        log('META SETTLE', identity, 'budget=' + (metaBudget || 300) + 'ms', 'waiting=' + settleMs + 'ms',
          'upstreams still answering');
        const tSettleAt = Date.now();
        await Promise.race([
          Promise.allSettled(raw),
          new Promise((r) => { const t = setTimeout(r, settleMs); if (t.unref) t.unref(); }),
        ]);
        const again = await Promise.all(askers.map((p) => withBudget(
          Promise.resolve().then(() => p.meta(identity, hint)), 1500, null, 'meta settle ' + p.id,
        )));
        for (const it of again) if (it) parts.push(it);
        parts.sort((a, b) => trust(a) - trust(b));
        item = merge.mergeItems(parts, registry.priorities);
        tSettle = Date.now() - tSettleAt;
        if (item) log('META SETTLE', item.identity, 'answered once the upstream landed');
      }
      if (item) await finishTail(item);
      log('META PHASES', identity,
        'merge=' + tMerge + 'ms', 'settle=' + tSettle + 'ms',
        'contrib=' + tContrib + 'ms', 'expand=' + tExpand + 'ms',
        'total=' + (Date.now() - tResolve) + 'ms');
      return item;
    },

    /**
     * Metadata only, for a card that is not about to be played. The full resolve below also asks every
     * streams addon and warms every play link, which is right for a detail page and far too much for
     * Continue Watching: twenty of those in a row is how the row missed its budget and disappeared.
     */
    async metaOnly(identity, hint, budget = 400) {
      const known = cachedItem(identity);
      const key = JSON.stringify([identity, hint || null, budget]);
      if (!known && !memo.metadata.has(key)) memo.metadata.set(key, metaOnly(identity, hint, budget));
      const item = known || await memo.metadata.get(key);
      if (item) {
        return {
          ...item,
          progress: adultProgress(item),
          inList: store.inList(ctx.profile.id, item.identity),
        };
      }
      return item;
    },

    /** Tiles this hub has already resolved, for a section whose live walk came back thin.
     *  The item cache outlives restarts, so an upstream rate-limit window at midnight does not
     *  blank the Movies and Series tabs: the tiles the viewer has seen remain answerable. */
    cachedTiles(type) {
      const out = [];
      for (const [, it] of itemCache) {
        if (it && it.type === type && it.identity && it.poster) out.push(cachedItem(it.identity));
      }
      return out.filter(Boolean);
    },
  };
  return ctx;
}

/**
 * A streams-only addon (catalogs of its own? no) still feeds sources to a tile another addon
 * published. This is how metadata from one addon and streams from another become ONE tile with a
 * ranked picker, and it is the only place that asks. Cache-only: sources() reads the addon's warmed
 * stream cache; the background warm is kicked separately so the next request has it.
 */
async function contributeSources(item, owner) {
  if (!item || !Array.isArray(item.sources)) return;
  // A caller that did not name an owner gets one derived from the item: copies for an identity a native
  // provider minted (a Live TV channel, a local file row) come from that provider, not from every add-on
  // that speaks `stream`. `null` means "nobody owns it", which is the old fan-out and stays the default.
  const who = owner === undefined ? nativeOwnerOf(item.identity || '') : owner;
  for (const p of registry.providers) {
    if (who && p !== who) continue;
    if (typeof p.sources !== 'function') continue;
    const extra = await withBudget(
      Promise.resolve().then(() => p.sources(item)), SOURCE_BUDGET_MS, [], 'sources ' + p.id,
    );
    if (extra && extra.length) item.sources.push(...extra);
  }
  // Account-free speed signals before ranking: stamp _cacheKnown on copies whose info hash any
  // configured service says is cached. A silent no-op while DEBRIDGE_CACHE_URL is unset.
  await debridge.decorateSources(item.sources);
  item.sources = merge.rankSources(item.sources, registry.priorities);
}

/** Warm streams for what is actually going on screen (fire and forget, capped by the addon). */
function warmStreams(identities) {
  if (!identities.length) return;
  for (const p of registry.providers) {
    if (typeof p.warmStreams !== 'function') continue;
    try {
      p.warmStreams(identities);
    } catch (e) { /* a cold lookup is fine; the detail page retries */ }
  }
}

/**
 * The one item pipeline every /app/v1 response goes through:
 * dedupe -> record addedAt -> contribute sources from every addon -> rules in order (a rule returning
 * null drops the item) -> progress.
 */
/**
 * A title a rule hid is not a title that does not exist. The app shows these words, so naming the rule
 * is the difference between "this profile can't watch this title" and a status code.
 */
function ruleDropBody(identity, drops) {
  const by = (drops || [])[(drops || []).length - 1];
  const rule = by && by.rule ? by.rule : true;
  const words = {
    'language-allowlist': 'this title is not in the languages this profile allows',
    'maturity': "adult title - above this profile's age allowance; raise the profile age in Settings, or open the title on an older profile",
    'kids-allowlist': 'this title is not on the kids list for this profile',
    'size-cap': 'no copy of this title fits the file-size limit this profile uses',
    'live-lineup': 'this channel is hidden by the Live TV lineup',
  }[by && by.rule];
  // The household can fix a setting only if they can see what the hub believed.
  const detail = words || 'a hub rule hides this title for this profile';
  const named = by && by.because && by.because.claimed && by.because.claimed.length
    ? detail + ' (it says ' + by.because.claimed.join(', ')
      + '; this profile allows ' + (by.because.allowed || []).join(', ') + ')'
    : detail;
  // A rule that removed copies says how many it removed, and a title dropped because nothing was left
  // is a different answer from a title dropped on its own merits. Measured live: a kids profile whose
  // only copies were torrents got "this title is not on the kids list for this profile" -- true about
  // the rule, useless about the reason, because the family could not see that the copies existed and
  // were merely not offered to them. The rule leaves the count on the item; the answer reads it here.
  const removed = by && by.removedByRule;
  const withCount = removed && removed.removed > 0
    ? named + ' (' + removed.removed + ' ' + (removed.kind || 'copies') + ' of this title are not offered'
      + ' to this profile' + (removed.reason ? ': ' + removed.reason : '') + ')'
    : named;
  return {
    identity,
    droppedByRule: rule,
    error: 'dropped by rule',
    detail: withCount,
    ...(removed && removed.removed > 0
      ? { removedByRule: { rule: removed.rule, removed: removed.removed, kind: removed.kind || null } }
      : {}),
  };
}

/**
 * The resume position a card may show. A tier-3 title whose dark-red switch is closed keeps its
 * record in the store but shows no way back into it, so history, resume chips and Continue all
 * forget it at once on every surface, on every client.
 */
function adultGate(ctx, it) {
  if (!it) return null;
  if (!ctx.prefs.xxxEnabled && hiddenIdentity(ctx.profile, it.identity, it)) return null;
  return ctx.store.progressFor(ctx.profile.id, it.identity);
}
// Legacy history and list entries may only carry an identity. Reuse the catalog's maturity evidence.
function hiddenIdentity(profile, identity, record) {
  if (prefs.resolve(profile).xxxEnabled) return false;
  const item = itemCache.get(String(identity)) || { ...record, identity: String(identity) };
  const rating = ratings.know(String(identity), item, { recordVote: false });
  return Number(record?.tier) === 3 || rating.tier === 3
    || (profile.kind === 'kids' && (rating.minAge > maturityRule.ceilingOf(profile)
      || (rating.defaulted && !rating.inferred && item.type !== 'channel')));
}
function visibleList(profile) {
  return store.myListIds(profile.id, 400).filter((id) => !hiddenIdentity(profile, id));
}


async function pipeline(items, ctx, drops, { prewarm = true, manageLive = false } = {}) {
  const deduped = merge.dedupe(items, registry.priorities);
  store.touchItems(deduped);
  for (const it of deduped) await contributeSources(it);
  if (prewarm) warmStreams(deduped.slice(0, addons.limits.WARM_STREAMS).map((it) => it.identity));
  const kept = [];
  for (const start of deduped) {
    const remembered = itemCache.get(String(start.identity));
    // build 95: inherit ONLY the explicit adult flag. A stored numeric tier could itself have been
    // polluted by an earlier polluted verdict, and re-reading it here made every later pass re-assert
    // tier 3 forever — an unrated Hindi film slowly turning into "xxx" by memory. The explicit flag is
    // set where a carrier actually says adult (addon ns/flag), never from arithmetic on old state.
    if (remembered && remembered._adultContent === true) start._adultContent = true;
    if ((start.type === 'channel' || start.live) && !liveRow.visibleChannel(start, ctx.profile, manageLive)) {
      if (drops) drops.push({ identity: start.identity, rule: 'live-lineup' });
      continue;
    }
    let it = start;
    for (const rule of registry.rules) {
      try {
        it = await rule.apply(it, ctx);
      } catch (e) {
        log('RULE ERROR', rule.id, e.message); // a broken rule must not lose the item
      }
      if (it === null || it === undefined) {
        // A title that vanishes with no name attached to it is the hardest thing in this product to
        // debug, and the viewer deserves better than a 403: one rule said no, and which one it was is
        // the whole answer. `drops` is how the route passes that to the app's message.
        if (drops) drops.push({
          identity: start && start.identity,
          rule: rule.id,
          because: start && start._langDroppedBecause,
          // A rule that removed copies before it dropped the title leaves the count on the item, so
          // the answer can say "23 copies are not offered to this profile" instead of "this title is
          // not on the kids list" -- which is true and tells the family nothing about the copies.
          removedByRule: start && start._copiesRemovedByRule,
        });
        log('DROP BY RULE', (start && start.identity) || '?', rule.id,
          'tier', start && start.tier, 'minAge', start && start.minAge,
          'langs', JSON.stringify((start && start.languages) || null),
          'for profile', ctx.profile && ctx.profile.id);
        break;
      }
    }
    if (!it) continue;
    it.progress = adultGate(ctx, it);
    // Whether THIS profile has saved it. One in-memory set lookup per item — every card, row and
    // detail page on every screen (app and browser) can then speak the truth about My List.
    it.inList = ctx.store.inList(ctx.profile.id, it.identity);
    kept.push(it);
  }
  return kept;
}

/**
 * A catalog descriptor can state the genres it answers, either as `genreOptions` (the hub's own
 * providers) or in the addon-protocol form `extra: [{ name: 'genre', options: [...] }]`. Reading both
 * here is what lets the Categories screen offer real choices without carrying a genre list of its own.
 */
function genreOptionsOf(cat) {
  const out = [];
  const add = (value) => {
    const name = String(value == null ? '' : value).trim().slice(0, 80);
    if (name && !out.includes(name)) out.push(name);
  };
  if (Array.isArray(cat.genreOptions)) {
    for (const g of cat.genreOptions) add(g);
  }
  if (!out.length && Array.isArray(cat.extra)) {
    for (const e of cat.extra) {
      if (!e || typeof e !== 'object') continue;
      if (e.name !== 'genre' && e.key !== 'genre') continue;
      if (Array.isArray(e.options)) for (const g of e.options) add(g);
    }
  }
  return out;
}

/** The catalogues an owner can build a category from, in the order the providers asked for. */
async function catalogOptions() {
  const groups = await Promise.all(registry.providers.map(async (p) => {
    if (typeof p.catalogs !== 'function' || typeof p.catalog !== 'function') return [];
    let cats = [];
    try {
      cats = await withBudget(
        Promise.resolve().then(() => p.catalogs()),
        CATALOG_OPTIONS_BUDGET_MS, [], 'catalogs ' + p.id,
      );
    } catch (e) {
      return []; // an addon that cannot list its catalogues is not offered as a source
    }
    return (Array.isArray(cats) ? cats : []).filter((c) => c && c.id).map((c) => ({
      provider: p.id,
      providerName: p.name || p.id,
      catalog: String(c.id),
      name: c.name || String(c.id),
      type: c.type || null,
      // What the home screen should draw. A live/TV catalogue is a channel wall; everything else is a
      // poster rail. The decision is a fact about the catalogue, not a setting the owner has to make.
      card: (c.type === 'tv' || c.type === 'channel' || p.kind === 'channel') ? 'channel' : 'poster',
      genres: genreOptionsOf(c),
    }));
  }));
  return groups.flat();
}

const CATEGORY_ROW_PREFIX = 'category:';

/** The id a category has on /home and in `rows.hidden` / `rows.order`. */
function categoryRowId(category) {
  return CATEGORY_ROW_PREFIX + category.id;
}

/**
 * One owner-made shelf, shaped exactly like a plugin row so it walks the same pipeline: build -> budget
 * -> dedupe -> rules -> trim. It names a provider and a catalogue rather than importing one, so an
 * addon that is slow, disabled or gone simply yields an empty row which /home drops. Nothing here can
 * take the home screen down with it.
 */
function categoryRow(category) {
  const provider = registry.byId[category.provider];
  const extra = category.genre ? { genre: category.genre } : {};
  return {
    id: categoryRowId(category),
    title: category.title || category.genre || category.catalog,
    card: provider && (provider.kind === 'channel' || provider.kind === 'tv') ? 'channel' : 'poster',
    // Plugin rows keep their own order; categories start behind them. `rows.order` can still place a
    // category explicitly because the home route sorts the finished list by that same list.
    order: 1000 + (Number(category.order) || 0),
    scope: 'all',
    category,
    build(ctx) {
      return ctx.catalog(category.provider, category.catalog, extra);
    },
  };
}

/** A category by its virtual row id or its bare id, for the one-row route. */
function categoryById(id) {
  const key = String(id || '');
  const category = (settings.get().categories || [])
    .find((c) => c.id === key || categoryRowId(c) === key);
  return category ? categoryRow(category) : null;
}

/** Every category the owner left switched on, as virtual home rows. */
function enabledCategoryRows() {
  return (settings.get().categories || [])
    .filter((c) => c.enabled !== false)
    .map(categoryRow);
}

function rowVisible(row, profile) {
  const scope = row.scope || 'all';
  // The household's hidden list is final; a profile may also hide a row of its own (one viewer does not
  // want Live TV, another does), but cannot un-hide what the owner removed for everyone.
  const local = (profile && profile.prefs && profile.prefs.rows) || {};
  const hidden = new Set([
    ...(((settings.get().rows || {}).hidden) || []),
    ...(Array.isArray(local.hidden) ? local.hidden : []),
  ]);
  if (hidden.has(row.id)) return false;
  // A billboard is a SHAPE, not a content tier, so every profile gets one — including a child, whose
  // billboard is decided by the rules that run over its items (maturity, then the kids allowlist) rather
  // than by a second hero row for kids. rows/hero.js is scope 'all' and carries no adult-only content.
  if (row.card === 'hero') return true;
  if (row.id === 'continue' || row.id === 'mylist' || row.id === 'scenix-tube-home') return true;
  if (profile.kind === 'kids') return scope === 'kids'; // kids: kids rows only
  return scope === 'all' || scope === 'adult';
}

/*
 * Task-57: the rows whose order is a FACT, not a ranking, so a language lift must not touch them.
 * A billboard is a shaped pool, Continue Watching is progress order, My List is the viewer's own
 * sequence, the Live wall is a zap ring and the Tube library is the household's saved clips — none
 * of those means "most popular first", so re-ranking them by locale would answer a question nobody
 * asked. Every other content shelf gets the lift below.
 */
const LOCALE_EXEMPT_ROWS = new Set(['hero', 'continue', 'mylist', 'live', 'scenix-tube-home']);

async function buildRow(row, ctx, budgetMs, maxOverride) {
  const raw = await withBudget(
    Promise.resolve().then(() => row.build(ctx)), budgetMs || ROW_BUDGET_MS, [], 'row ' + row.id,
  );
  // Discover rotates through older catalog pages. Probe a title once the viewer opens it instead
  // of spending upstream stream requests on titles that may never leave this candidate pool.
  const items = await pipeline(raw || [], ctx, null, { prewarm: row.id !== 'discover' && row.prewarm !== false });
  rememberItems(items);
  // Task-57: the household's own language and region lead every content shelf, through the same
  // core/ranking.js boost search and the discover shelf already use. The lift is stable — items
  // with the same boost keep the order the row's own editor chose — so a rating-ordered or
  // date-ordered shelf keeps its shape and simply floats Hindi/regional titles to its front.
  const ranked = LOCALE_EXEMPT_ROWS.has(row.id) ? items : localRanking.sortByLocaleBoost(items, ctx);
  // Apply visibility before trimming so hidden candidates do not consume one of the ranked spots.
  // Section pages may grow a preview, while a ranked row keeps its published size on both routes.
  const max = row.max || ROW_MAX;
  return generalItems(row.id, ranked,
    row.home === false && !!(ctx.prefs && ctx.prefs.xxxEnabled)).slice(0, row.card === 'rank' ? max : maxOverride || max);
}

/**
 * Tier 3 ("the dark-red zone") lives on Late Night, and on the deliberate pages only: turning the
 * switch on must not turn Just Added, Top 10, Continue Watching or a taste row into a porn wall; that
 * is not what the switch says and it is not what a household expects to see when it opens Home. A
 * viewer who walks to a section tab, a genre grid or one addon's catalog has made the decision
 * themselves, so those pages carry the zone once the switch is open (generalItems, adultSection).
 * Direct detail/meta/play still work either way, so a title the owner asked for can be opened by name.
 */
const ADULT_ROW_ID = 'latenight';
// Keep previews bounded for the TV, then let See all load the rest on demand.
const HOME_ROW_MAX = Number(process.env.HOME_ROW_MAX || 24);
const HOME_UTILITY_MAX = 18;
// The section page a "See all" tile opens is the shelf itself, not the rail: deeper, but bounded,
// so one page can never ask an addon for its entire catalogue.
const SECTION_MAX = Number(process.env.SECTION_MAX || 120);
// The live wall is a wall, not a shelf: one playlist publishes 350-400 channels and the remote's zap
// ring has to be able to reach the last one. The budget is wider than a row's because this one is read
// out of the live provider's memory, and the row that used to walk the entire catalogue blew its
// 1200 ms here and answered empty — an empty Live TV tab and a remote that could not change channel.
const LIVE_WALL_MAX = Number(process.env.LIVE_WALL_MAX || 700);
const LIVE_WALL_BUDGET_MS = Number(process.env.LIVE_WALL_BUDGET_MS || 4000);
function generalItems(rowId, items, adultSection = false) {
  if (!Array.isArray(items)) return items;
  if (rowId === ADULT_ROW_ID) return items;
  // Pipeline already unions the sources for a shared catalog identity. A matching display title
  // and year alone can describe a different program and cannot replace its playback address.
  // A page the viewer opened on purpose - a section tab, a genre grid, one addon's own catalog - is
  // not a home rail: with the household switch open it carries the dark-red catalogue too, because
  // that is exactly the audience who asked for it by walking to that page. Home rails keep their
  // curated shape whatever the switch says; the deliberate pages honour it.
  if (adultSection) return items;
  return items.filter((it) => Number(it && it.tier) !== 3);
}

/**
 * What a shelf tile actually is: the fields a card draws. `sources` (every copy of a title) and
 * `episodes` (a whole season list) belong to the detail record, not to a poster — and every client
 * asks for them again by identity when a tile is opened (`/app/v1/meta`). Shipping them on the rail
 * made `/app/v1/home` ~1.9 MB, 83% of it data no card reads; on a 2 GB TV that parse was a visible
 * part of opening Home, and a Continue-watching tile alone could carry sixty episode stills.
 * Home, See all, search and genre lists are tile lists, so they all get the same shelf shape.
 */
function shelfItem(it) {
  if (!it || typeof it !== 'object') return it;
  const { sources, episodes, ...tile } = it;
  // A shelf still tells the truth about depth: the web billboard prints "N seasons" from the tile,
  // and an episode array is the only place that number lived. Compute it before the array is
  // dropped, so the tile keeps the fact without the sixty stills behind it.
  if (Array.isArray(episodes) && episodes.length) {
    const seasons = new Set();
    for (const ep of episodes) seasons.add(ep && ep.season !== undefined ? ep.season : 1);
    tile.seasonCount = seasons.size;
  }
  return tile;
}
function shelfItems(items) {
  return Array.isArray(items) ? items.map(shelfItem) : items;
}

// How many billboard tiles to answer with. The app paints the first one full-bleed; the rest are the
// alternates it can cycle, and rows/hero.js proposes several times this many on purpose.
const HERO_MAX = Number(process.env.HERO_MAX || 5);

/**
 * The home screen's shape, decided in one place rather than inside a row: the billboard goes first, and
 * it never repeats a title already sitting on a shelf under it. Someone scrolling down should find the
 * rest of the screen, not the poster they were just shown at arm's length.
 *
 * `title: null` on a hero row says out loud what the app already draws — a full-bleed billboard with no
 * shelf header — while core/registry.js still requires every row module to name itself, and /app/v1/
 * manifest reports that name to a settings screen that lists the shelves this hub can build.
 *
 * Shared preview allocation gives the discovery shelves distinct cards before those cards are reserved
 * against the billboard. The billboard fills from its own best candidates in a small catalogue.
 */
function arrangeHome(rows) {
  const heroes = rows.filter((r) => r.card === 'hero');
  const rest = rows.filter((r) => r.card !== 'hero');
  homeDiscovery.allocatePreviews(rest, HOME_ROW_MAX);
  const below = new Set();
  for (const r of rest) for (const it of r.items) below.add(it.identity);
  for (const h of heroes) {
    const unique = h.items.filter((it) => !below.has(it.identity));
    let chosen = unique.slice();
    // A carousel of one is not a carousel. The billboard's preview strip only exists with two or
    // more slides, and a profile whose shelves overlap the hero pool (or whose rules leave a narrow
    // pool) was collapsing to a single static frame. Uniqueness against the shelves below is a
    // nicety; once it would cost the carousel, fill the remaining slides from the ranked pool even
    // if one of them is also on a shelf.
    if (chosen.length < 2) {
      for (const it of h.items) {
        if (chosen.length >= HERO_MAX) break;
        if (!chosen.includes(it)) chosen.push(it);
      }
    }
    h.items = chosen.slice(0, HERO_MAX);
    h.title = null;
  }
  return [...heroes, ...rest].filter((row) => row.items.length);
}

// ---- legacy addon-compat surface -------------------------------------------------------------------

const compatProviders = () => registry.providers.filter((p) => p.legacy);

/**
 * Title match for search. Every query word has to appear as the start of some word in the title, so
 * "break" finds "Breaking Bad" and "and tv" finds "&TV" (punctuation is not a word boundary here).
 */
function titleMatches(title, q) {
  const words = String(q || '').toLowerCase().replace(/[^a-z0-9\u0900-\u097F\u0A00-\u0A7F]+/g, ' ')
    .split(' ').filter(Boolean);
  if (!words.length) return false;
  const hay = String(title || '').toLowerCase().replace(/[^a-z0-9\u0900-\u097F\u0A00-\u0A7F]+/g, ' ');
  const tokens = hay.split(' ').filter(Boolean);
  return words.every((w) => tokens.some((t) => t.startsWith(w)));
}

/**
 * Search what the hub already publishes: every item from every addon's catalogs, already deduped and
 * already carrying its sources. Instant and offline, and it covers titles no addon search catalog has
 * surfaced. Addon search catalogs are queried on top of this by the route that calls it.
 *
 * `prefs` is the profile's resolved preferences (core/prefs.js), used to boost titles that
 * match the user's preferred audio language and region. See core/ranking.js.
 */
/** Provider ids that name their own adultness ("onlyporn", "porn-tube", "xxxclub", "adult-*").
 * The pattern lives in core/ratings.js because the addon list needs the same test: one source of
 * truth, two readers. Containment, not a leading boundary: joined names like "onlyporn" hide the
 * token behind a letter ("only"+"porn"), and a boundary check would miss exactly the addon this
 * rule exists for. The token set is distinctive enough that ordinary addon ids do not collide. */
const ADULT_PROVIDER_ID = ratings.ADULT_TOKEN_RE;

function searchLibrary(items, q, prefs, languageHeader = '') {
  const first = String(q || '').trim().toLowerCase().split(/\s+/)[0] || '';
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  return items
    .filter((it) => titleMatches(it.title, q) || genreWordMatch(it, words))
    .sort((a, b) => relevance(b, first, prefs, languageHeader) - relevance(a, first, prefs, languageHeader));
}

/**
 * Adult shelf words ("milf", "anal", "lesbian", "threesome") ride on GENRES, not titles: a profile
 * that switched adult content on must be able to FIND them by word. Title matching alone hid every
 * catalogue that labels its shelf by genre only (xxxclub/porn-tube publish genre tags, never the
 * word inside the title), so those items were unreachable from search even on adult profiles. The
 * tier ceiling still decides who sees them: xxxEnabled profiles keep tier 3, everyone else drops it.
 */
function genreWordMatch(it, words) {
  if (!words.length) return false;
  const genres = Array.isArray(it.genres) ? it.genres : [];
  // Whole words, or a genre word OPENING with the query word. Raw substring matching dragged
  // unrelated genres into every short query: "art" sat inside "Cartoon" and sold cartoons as art,
  // "sex" sat inside " Essex " style accidents. Equality keeps "Foot fetish" reachable by "fetish";
  // the prefix arm keeps ordinary morphology ("comedy" finding "Comedies") without the substrings.
  return words.some((w) => genres.some((g) => {
    const low = String(g).toLowerCase();
    const gw = low.match(/[a-z]+/g) || [];
    return gw.indexOf(w) >= 0 || gw.some((x) => x.indexOf(w) === 0);
  }));
}

/** A title that starts with the word beats a later match; a popular title beats an obscure one.
 * A whole-word genre hit earns a small rank contribution too, so a genuine genre query ("horror")
 * outranks an incidental title match instead of losing to it. */
function relevance(it, first, prefs, languageHeader = '') {
  const title = String(it.title || '').toLowerCase();
  const base = (title.startsWith(first) ? 4 : 0)
    + (it.inCinemas ? 1 : 0)
    + Math.min(3, (Number(it.match) || 0) / 40)
    + (first && genreWordMatch(it, [first]) ? 1 : 0);
  // Language/region preference boost, scaled to sit within the existing relevance range
  // so it can tip close ties without overriding a strong title-match signal. Carrying the
  // request language header lets the same region fallback apply when the profile sets no
  // explicit audio-language preference (see core/ranking.js).
  if (prefs) {
    const boost = localRanking.boostFor(it, { prefs, languageHeader });
    return base + boost / 50;
  }
  return base;
}

function uniq(list) {
  return [...new Set(list)];
}

/**
 * Merge every compat addon's manifest fragment. Scalars come from the highest-priority addon that
 * names them; catalogs / resources / idPrefixes are unioned in addon order — which reproduces the
 * single-file addon's manifest byte for byte, so a TV with that addon installed keeps working.
 */
function addonManifest() {
  const out = {};
  for (const p of compatProviders()) {
    let part;
    try {
      part = (p.legacy.manifestPart && p.legacy.manifestPart()) || {};
    } catch (e) {
      log('MANIFEST PART FAIL', p.id, e.message);
      continue;
    }
    // Keys are taken in the order the highest-priority addon names them, so the merged object
    // serialises with exactly the key order the single-file addon produced.
    for (const [key, value] of Object.entries(part)) {
      if (key === 'resources') {
        out.resources = out.resources || [];
        for (const r of value || []) {
          const found = out.resources.find(
            (x) => x.name === r.name && JSON.stringify(x.types) === JSON.stringify(r.types));
          if (found) found.idPrefixes = uniq([...(found.idPrefixes || []), ...(r.idPrefixes || [])]);
          else out.resources.push({ name: r.name, types: r.types, idPrefixes: uniq(r.idPrefixes || []) });
        }
      } else if (key === 'catalogs' || key === 'idPrefixes') {
        out[key] = uniq([...(out[key] || []), ...(value || [])]);
      } else if (!(key in out)) {
        out[key] = value;
      }
    }
  }
  return out;
}

/** Route a compat id to the addon that claims its prefix (so ids stay stable per addon). */
function claimsPrefix(p, id) {
  const prefixes = (p.legacy && p.legacy.idPrefixes) || [];
  return prefixes.some((prefix) => String(id).startsWith(prefix));
}

/**
 * The native provider that minted this identity itself, if one did.
 *
 * A live TV channel is not a title somebody else indexes: its id comes out of this hub's own playlist —
 * `inlive___…` on the compat rails, `norm:<slug>` on the hub contract (`providers/live-tv.js`). So this hub
 * is the source of record for it, exactly as the app's own `LocalHub` resolves the channels it publishes.
 * Measured before this existed: a press on a channel that streams fine through `/stream/tv/<id>.json` went
 * to the video add-ons instead, and `/app/v1/play` answered 404 `upstream-unavailable` naming demo-arcade
 * and torrentio — sources that never carried the title in the first place.
 */
function nativeOwnerOf(identity) {
  const id = String(identity || '');
  if (!id) return null;
  return registry.providers.find((p) =>
    p.native === true && ((p.namespaces || []).some((n) => id.startsWith(n)) || claimsPrefix(p, id))
  ) || null;
}

// ---- HTTP ------------------------------------------------------------------------------------------

/** Internal plugin fields (`_addon`, `_addons`) are hub plumbing and never cross the wire. */
function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!k.startsWith('_')) out[k] = scrub(v);
    return out;
  }
  return value;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,range,accept-encoding,x-scenix-admin-session,x-scenix-tube-session',
    'Access-Control-Expose-Headers': 'content-range,accept-ranges,content-length',
  };
}

function send(res, code, body, type = 'application/json', extra = null) {
  const req = res.req;
  if (process.env.LOG_REQUESTS === '1' && req) {
    console.log(new Date().toISOString(), 'REQ', req.method, requestLogPath(req.url), '->', code);
  }
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ...corsHeaders(), ...(extra || {}) };
  let data = type === 'application/json' ? JSON.stringify(scrub(body)) : body;
  // A warm home is ~120 KB of JSON; every client (TV, browser, phone) accepts gzip.
  if (type === 'application/json' && req && /gzip/i.test(String(req.headers['accept-encoding'] || ''))
      && data.length > 860) {
    data = zlib.gzipSync(data);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(code, headers);
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) {
        resolve('');
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

let healthCache = null;
let healthCacheAt = 0;
let healthInflight = null; // the single build in flight, shared by concurrent /healthz callers

async function buildHealthBody() {
  if (healthCache && Date.now() - healthCacheAt < HEALTH_CACHE_MS) return healthCache;
  const addonStats = {};
  for (const p of registry.providers) {
    let stats = {};
    try {
      stats = (typeof p.stats === 'function' ? p.stats() : {}) || {};
    } catch (e) {
      stats = { error: e.message };
    }
    addonStats[p.id] = { kind: p.kind, priority: p.priority, native: p.native === true, ...stats };
  }
  // Per-row counts: every row built once with a profile that can see it, through the same
  // pipeline home uses (cache-only addons + a budget, so /healthz cannot hang).
  const rows = {};
  const kidsProfile = store.profiles().find((p) => p.kind === 'kids') || { id: '-', kind: 'kids' };
  const bigProfile = store.profiles().find((p) => p.kind !== 'kids') || { id: '-', kind: 'adult' };
  const counts = await Promise.all(registry.rows.map(async (row) => {
    const ctx = makeCtx(row.scope === 'kids' ? kidsProfile : bigProfile, HEALTH_BUDGET_MS);
    const items = await buildRow(row, ctx, HEALTH_BUDGET_MS);
    return [row.id, { items: items.length, order: row.order, scope: row.scope || 'all', card: row.card }];
  }));
  for (const [id, value] of counts) rows[id] = value;
  // Which shelves cost the last few slow builds, newest first: the attribution the HOME PACK log line
  // carries, kept in memory so an operator can ask the running hub instead of tailing a file. Re-stamped
  // live per request further down; the memoised copy is only a fallback for a failed read.
  const slowScreens = slowpacks.summary();
  const body = {
    status: 'ok',
    hub: HUB_ID,
    version: HUB_VERSION,
    port: PORT,
    scheme: SCHEME,
    tls: !!tlsOptions,
    addons: addonStats,
    rows,
    slowScreens,
    rules: registry.rules.map((r) => ({ id: r.id, order: r.order })),
    store: store.stats(),
    gateway: Object.assign({}, gateway.status(), {
      // The rate the engine has last been measured delivering, so the number the picker orders by is
      // visible from outside rather than inferred from which copy it happened to choose.
      linkMbps: linkMbpsNow() == null ? null : Number(linkMbpsNow().toFixed(2)),
    }),
    // Optional paid resolver. Off is a normal, expected state; when on, this says which provider is
    // selected and whether a token is stored, never what it is. The check is not performed here so
    // /healthz never waits on a third party.
    debrid: debrid.status(),
    probe: probe.status(), // how many links this hub has actually measured, and what they answered
    // What the copies contain, and whether the tooling that says so is installed: an operator with a
    // missing ffprobe sees "binFound: false" here rather than wondering why every source says
    // "audio: not stated" forever.
    tracks: media.status(),
    // Whether a browser can be handed MP4 at all: the binary, how many ffmpeg are running, how many
    // requests were refused because the box is already remuxing.
    remux: remux.status(),
    introdb: introdb.status(),
    // Opt-in transcoded ladder: whether jobs are running, their variants and binary. Empty jobs is the
    // normal state when the setting is off or a title is played copy-only.
    ladder: ladder.status(),
    // The cushion in front of the player: what is buffered, how fast the swarm is actually feeding it,
    // and which copies this hub has watched fail to carry a film. This is the block to read when the
    // question is "why did the picture stop".
    readahead: readahead.status(),
    // The owner's choices as this request sees them, and what the LAN responder is currently saying.
    // A hub that "works" but has lost its announce socket shows that here rather than in a support call
    // about a TV that cannot find it.
    settings: settings.status(),
    discovery: discovery.status(),
    trailers: trailers.status(),
    // What this box knows about the languages of what it catalogues: the number that says how much of the
    // owner's language rule is actually enforceable, and how much is still guesswork.
    avatars: avatars.status(),
    languages: { file: langdb.FILE, ...langdb.coverage() },
    ratings: ratings.status(),
    // The front-end the hub itself serves: whether it is on disk, how many files, how many bytes. A
    // half-copied deploy shows up here instead of as a blank page on someone's TV.
    web: webui.status(),
    compat: { routes: ['/manifest.json', '/catalog/', '/meta/', '/stream/'], addons: compatProviders().map((p) => p.id) },
    plugins: {
      loaded: {
        providers: registry.providers.map((p) => p.id),
        rows: registry.rows.map((r) => r.id),
        rules: registry.rules.map((r) => r.id),
      },
      failed: registry.failures,
    },
    ...(previewTelemetry ? {
      // Keep the preview proof useful without exposing its temporary filesystem directory.
      preview: {
        enabled: true,
        bind: previewTelemetry.bind,
        externalNetwork: false,
        readOnly: true,
        warmups: { ...previewTelemetry.warmups },
        skipped: { ...previewTelemetry.skipped },
      },
    } : {}),
  };
  healthCache = body;
  healthCacheAt = Date.now();
  return body;
}

async function healthBody() {
  if (healthCache && Date.now() - healthCacheAt < HEALTH_CACHE_MS) return healthCache;
  const built = buildHealthBody();
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), HEALTH_DEADLINE_MS);
  });
  const winner = await Promise.race([built, deadline]);
  clearTimeout(timer);
  if (winner) return winner;
  /* Deadline won: the build is still running behind dead upstream timeouts. Let
     it finish unobserved - it stamps the cache itself - and answer now from the
     last good body rather than holding this caller for a third party. */
  built.catch(() => {});
  if (healthCache) return Object.assign({}, healthCache, { staleMs: Date.now() - healthCacheAt });
  /* Never built once (cold boot): say so honestly instead of inventing counts. */
  return { status: 'ok', hub: HUB_ID, version: HUB_VERSION, port: PORT, rows: {}, healthPending: true };
}

/**
 * Hub-side proxy: a browser cannot set request headers, so a source that needs them (a Referer, a
 * particular User-Agent) is unplayable there. /app/v1/proxy replays the request with the headers the
 * addon asked for and passes byte ranges straight through, so seeking works from any client.
 *
 * Two different failures live behind this one route and they used to be treated the same way.
 *
 * A CDN refusing a link is a broken source: answer fast, the player should switch. The engine taking a
 * long time to answer is a *cold torrent* — it has to rejoin the swarm, and that was measured here at
 * 19-108 s. Cutting that off at 30 s and calling it "proxy failed" is what made playback die in the
 * middle of a scene: the player's read timeout (media3: 60 s) had not even expired yet, so the hub was
 * the one giving up first. So the header wait is now engine-specific (PROXY_ENGINE_HEADERS_MS, 45 s by
 * default, under the player's own 60 s so the player hears from us rather than timing out in silence),
 * and when the engine does not answer even then we say what it is — 503 with `warming:true` and a
 * `Retry-After` — instead of a generic 502. Honest and quick beats patient and vague.
 *
 * Once the headers are in, the body is never cut on a timer at all. Torrents go quiet for a minute now
 * and then; that is the swarm, not a broken stream.
 *
 * Every read also registers itself with the gateway as an active reader for that hash, which is what
 * lets the keep-warm timer tell "someone is watching this torrent" from "nobody is, and the engine is
 * about to close it".
 */
/**
 * Which http(s) URLs are this hub's OWN engine and therefore allowed to be loopback.
 *
 * The play path hands /app/v1/proxy the address the hub itself minted for the P2P engine
 * (core/gateway.js: TORR_URL, or the built-in engine's ephemeral loopback port) and the media root via
 * file:// — both must keep working, and both are a LAN-harmless loopback read. Everything else goes
 * through the public-address wall below. The check mirrors gateway.js rather than asking it: engine
 * paths exist in both dialects (`/play/<hash>/<fileId>` and the current release's
 * `/api/stream/<hash>/<fileId>`, where gateway.parsePlayUrl only answers the first), and the engine's
 * live origin is asked of gateway.enginePlayUrl so a built-in engine adopted onto a fresh ephemeral
 * port after boot is still recognised.
 */
const TORR_ENGINE_ORIGIN = (() => {
  try { return new URL(String(process.env.TORR_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '')).origin; }
  catch (e) { return null; }
})();
const ENGINE_PATH_RE = /^\/(?:play|api\/stream)\/([0-9a-fA-F]{40})(?:\/(\d+))?$/;
function engineTarget(target) {
  try {
    const parsed = new URL(String(target));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!ENGINE_PATH_RE.test(parsed.pathname)) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const loopback = host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
      || host === '0.0.0.0';
    if (loopback) return true;
    if (TORR_ENGINE_ORIGIN && parsed.origin === TORR_ENGINE_ORIGIN) return true;
    // The engine this process adopted (the built-in one may listen on an ephemeral loopback port).
    try {
      const minted = gateway.enginePlayUrl('0'.repeat(40), 0);
      return Boolean(minted) && parsed.origin === new URL(minted).origin;
    } catch (e) {
      return false;
    }
  } catch (e) {
    return false;
  }
}

const MAX_UPSTREAM_REDIRECTS = Math.min(8, Math.max(0, Number(process.env.PROXY_MAX_REDIRECTS) || 4));

/**
 * Follow a CDN's redirect while keeping the headers the addon asked for. Google Video answers a
 * proxied trailer with a 302 to a signed host; handing that 302 back to a <video> element makes the
 * browser request it without the User-Agent/Referer the link requires, and the trailer just fails.
 * Torrent-engine URLs never redirect, so this only changes the ordinary-URL path.
 *
 * Every hop of every non-engine target now goes through the same public-address transport the addons
 * use (core/addons.js): the host must resolve to a public address before a socket is opened, and the
 * validated answer is pinned into the connect, so a redirect chain cannot walk the hub into its own
 * loopback or LAN. Engine URLs — which this hub minted — skip the wall; the file:// branch above never
 * comes here. An operator who runs media on the LAN can open it with ADDON_ALLOW_PRIVATE=1.
 */
async function upstreamGet(target, headers, timeoutMs, depth = 0) {
  let current = String(target);
  const engineHop = engineTarget(current);
  for (;;) {
    if (depth > MAX_UPSTREAM_REDIRECTS) return { error: new Error('too many redirects') };
    let pinned = null;
    if (!engineHop) {
      try {
        pinned = await addons.util.resolvePublicAddresses(current, Math.max(1000, timeoutMs));
      } catch (e) {
        // Name the refusal instead of leaving it indistinguishable from a dead CDN: the player is
        // told the address was refused, and the log says why.
        return { error: e };
      }
    }
    const mod = current.startsWith('https:') ? https : http;
    const got = await new Promise((resolve) => {
      const options = { headers, timeout: timeoutMs };
      // The validated answer is pinned into the connect, closing the DNS-rebinding gap between the
      // check above and the socket the proxy actually opens.
      if (pinned) options.lookup = addons.util.pinnedLookup(pinned);
      const r = mod.get(current, options, (res) => {
        // Headers in: the body is never cut on a timer at all (see the note above — a cold swarm may
        // stream silently for a minute). The old code cleared the request timeout exactly here.
        r.setTimeout(0);
        resolve(res);
      });
      r.on('error', (e) => resolve({ error: e }));
      r.on('timeout', () => { r.destroy(); resolve({ error: new Error('upstream timeout after ' + timeoutMs + 'ms') }); });
    });
    if (got.error) return got;
    const loc = got.headers && got.headers.location;
    if (loc && got.statusCode >= 300 && got.statusCode < 400) {
      got.resume();
      let next;
      try { next = new URL(loc, current); } catch (e) { return got; }
      if (engineHop && (next.origin !== new URL(current).origin || !ENGINE_PATH_RE.test(next.pathname))) {
        return { error: new Error('engine redirect left its stream origin') };
      }
      current = next.toString();
      depth++;
      continue;
    }
    return got;
  }
}

/**
 * A local file, served with the same Range semantics as the network proxy so a browser <video> or an
 * ExoPlayer can seek it. This is the other half of `providers/local-files.js`: that provider hands
 * out `/app/v1/proxy?u=file://…`, and without this branch the proxy refused its own provider's URL.
 *
 * Only a path inside a directory a provider declared in `rootDirs` is readable. The query is a path,
 * not a capability, so the check has to be done after resolving `..` and symlinks; comparing the
 * requested string would let `/media/../../etc/passwd` through.
 */
const FILE_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.opus': 'audio/ogg', '.flac': 'audio/flac',
};

function localRoots() {
  const roots = [];
  for (const mod of Object.values(registry.byId || {})) {
    for (const dir of (mod && mod.rootDirs) || []) {
      try { roots.push(fs.realpathSync.native(dir)); } catch (e) { /* a missing root grants nothing */ }
    }
  }
  return [...new Set(roots)];
}

function parseRange(header, total) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? total - 1 : Number(m[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return { invalid: true };
  if (start >= total) return { invalid: true };
  return { start, end: Math.min(end, total - 1) };
}

async function resolveLocalMediaPath(target) {
  let filePath;
  try {
    filePath = fileURLToPath(target);
  } catch (e) {
    return { status: 400, error: 'u is not a file url' };
  }
  let real;
  try {
    real = await fs.promises.realpath(filePath);
  } catch (e) {
    return { status: 404, error: 'no such file' };
  }
  const inside = localRoots().some((root) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  if (!inside) return { status: 403, error: 'this file is outside every media root' };
  let stat;
  try {
    stat = await fs.promises.stat(real);
  } catch (e) {
    return { status: 404, error: 'no such file' };
  }
  if (!stat.isFile()) return { status: 404, error: 'not a file' };
  return { real, stat };
}

async function serveLocalFile(req, res, target) {
  const { real, stat, status: errorStatus, error } = await resolveLocalMediaPath(target);
  if (error) return send(res, errorStatus, { error });
  const total = stat.size;
  const type = FILE_MIME[path.extname(real).toLowerCase()] || 'application/octet-stream';
  const base = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    ...corsHeaders(),
  };
  const asked = parseRange(req.headers.range, total);
  if (asked && asked.invalid) {
    res.writeHead(416, { ...base, 'Content-Range': 'bytes */' + total });
    return res.end();
  }
  const start = asked ? asked.start : 0;
  const end = asked ? asked.end : total - 1;
  const status = asked ? 206 : 200;
  const headers = { ...base, 'Content-Length': String(end - start + 1) };
  if (asked) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
  if (process.env.LOG_REQUESTS === '1') log('REQ', req.method, req.url, '->', status, '(local file)');
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(real, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

function localMediaInput(relativeUrl) {
  try {
    const url = new URL(relativeUrl, 'http://scenix.invalid');
    const input = url.searchParams.get('u');
    if (url.pathname === '/app/v1/proxy' && /^file:\/\//i.test(input || '')) return input;
  } catch (e) { /* The upstream can be an ordinary HTTP URL. */ }
  return null;
}

function browserVideoFormat(input, probe) {
  if (probe?.mediaFormat) return probe.mediaFormat;
  const type = String(probe && probe.contentType || '').split(';')[0].trim().toLowerCase();
  const subtype = {
    'video/x-matroska': 'mkv',
    'video/x-msvideo': 'avi',
    'video/mp2t': 'ts',
    'video/quicktime': 'mov',
    'video/x-ms-wmv': 'wmv',
  }[type];
  if (subtype) return subtype;
  try { return path.extname(new URL(input).pathname).slice(1).toLowerCase(); }
  catch (e) { return ''; }
}

async function proxyStream(req, res, u) {
  const target = u.searchParams.get('u');
  if (target && /^file:\/\//i.test(target)) return serveLocalFile(req, res, target);
  if (!target || !/^https?:\/\//i.test(target)) return send(res, 400, { error: 'u must be an http(s) or file url' });
  const headers = { 'User-Agent': UPSTREAM_UA };
  for (const pair of String(u.searchParams.get('h') || '').split('||')) {
    const at = pair.indexOf(':');
    if (at > 0) headers[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  if (req.headers.range) headers.Range = req.headers.range;
  const who = gateway.parsePlayUrl(target);
  const hash = who.hash;
  const fileId = who.fileId;
  const headersMs = hash ? PROXY_ENGINE_HEADERS_MS : PROXY_TIMEOUT_MS;
  if (hash) {
    // A torrent goes through the read-ahead buffer, not straight to the engine. The player reads at LAN
    // speed out of RAM while the swarm bursts and pauses, and the hub's single sequential reader is the
    // only thing touching the engine's one cache per torrent. It falls through to the plain pass-through
    // when read-ahead is switched off or asks something the buffer cannot answer (a suffix range).
    const served = await readahead.serve(req, res, who, {
      headersMs,
      needMbps: Number(u.searchParams.get('need')) || 0,
      retryAfterMs: PLAY_RETRY_AFTER_MS,
      onReader: () => gateway.readBegin(hash, fileId),
      onCold: (waited) => gateway.noteCold(hash, waited),
    });
    if (served) return;
  }
  const t0 = Date.now();
  const tag = 'hash=' + (hash ? hash.slice(0, 12) : '-') + ' file=' + (fileId == null ? '-' : fileId);
  const upstream = await upstreamGet(target, headers, headersMs);
  if (upstream.error) {
    // build 96 loop: a refused http origin tells the reputation ledger too — this is the pass-through
    // path engine copies never take, so without this hook half the household's sources stay unjudged.
    if (!hash) repRecordHost(target, false, 0, t0);
    // The one line that says whether the failure was the player's or the upstream's, and which phase of
    // the request it happened in.
    const waited = Date.now() - t0;
    log('PROXY FAIL', 'phase=headers', 'cause=' + (hash ? 'engine-no-answer' : 'upstream-refused'),
      'elapsed=' + waited + 'ms', tag, String(target).slice(0, 96), upstream.error.message);
    if (hash) {
      gateway.noteCold(hash, waited);
      return send(res, 503, {
        error: 'warming',
        warming: true,
        detail: 'the P2P engine did not start this copy within ' + waited + 'ms',
        retryAfterMs: 5000,
        hash,
        fileId,
      }, 'application/json', { 'Retry-After': '5' });
    }
    // A non-public address is a refusal, not a broken link: the proxy is a play surface, and a URL
    // pointing at this hub's loopback or LAN must not turn it into a port scanner.
    if (upstream.error && upstream.error.code === 'ADDON_URL_BLOCKED') {
      return send(res, 403, { error: 'proxy target refused', detail: 'address is not a public endpoint' });
    }
    return send(res, 502, { error: 'proxy failed', detail: upstream.error.message });
  }
  const ttfb = Date.now() - t0;
  if (hash) {
    // Every engine first-byte measurement this box makes, one grep away: `grep 'PROXY TTFB' hub.log`.
    log('PROXY TTFB', tag, 'ms=' + ttfb, 'status=' + upstream.statusCode,
      'range=' + (req.headers.range || 'none'));
    if (ttfb > 10000) gateway.noteCold(hash, ttfb); // reopening cost something: worth knowing at next play
  }
  const release = gateway.readBegin(hash, fileId);
  // release must fire exactly once per read: `end`, `error` and the response's `close` all overlap on a
  // normal completed response, and readEnd deletes the entry at n<=0 — a double release with a second
  // reader open tells the keep-warm heartbeat nobody is watching, and its offset-0 touch then drags
  // the engine's sequential cache backwards under a mid-film viewer.
  let released = false;
  const done = () => { if (!released) { released = true; release(); } };
  let bytes = 0;
  let ended = false;
  const pass = { ...corsHeaders() };
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
    if (upstream.headers[k]) pass[k] = upstream.headers[k];
  }
  if (process.env.LOG_REQUESTS === '1') log('REQ', req.method, req.url, '->', upstream.statusCode, '(proxy)');
  res.writeHead(upstream.statusCode || 200, pass);
  upstream.on('data', (c) => { bytes += c.length; });
  upstream.pipe(res);
  upstream.on('error', (e) => {
    // A stream that ends early is a stalled swarm; a stream that was refused is a broken link. The
    // player sees a truncation either way, so the log has to be able to tell them apart.
    ended = true;
    done();
    log('PROXY CUT', 'phase=body', 'cause=' + (e.message || 'upstream error'),
      'elapsed=' + (Date.now() - t0) + 'ms', 'bytes=' + bytes, tag);
    res.destroy();
  });
  upstream.on('end', () => {
    done();
    if (!hash) repRecordHost(target, bytes > 0, bytes, t0);
    const expected = Number(upstream.headers['content-length']);
    // A 206 whose body stops short of the requested range is a swarm that ran out of willing peers.
    if (Number.isFinite(expected) && bytes < expected && !ended) {
      log('PROXY CUT', 'phase=body', 'cause=short-read', 'elapsed=' + (Date.now() - t0) + 'ms',
        'bytes=' + bytes + '/' + expected, tag);
    }
  });
  // The viewer walking away (Back, a seek, the next episode) has to close the engine read as well, or
  // every seek in the evening leaves another reader open on the same torrent and the engine's single
  // sequential cache starts jumping backwards.
  res.on('close', () => {
    done();
    upstream.destroy();
    if (!ended) {
      log('PROXY CUT', 'phase=body', 'cause=client-disconnect', 'elapsed=' + (Date.now() - t0) + 'ms',
        'bytes=' + bytes, tag);
      ended = true;
    }
  });
}

/**
 * A cushion, addressed.
 *
 * The picker measured a plain internet copy through core/readahead.js and kept the bytes it pulled; this
 * map is the bridge from the token in the player's address back to the origin URL and the headers that
 * origin insists on (`iKey`, `Referer`). Those stay here, where the screen never has to know them, and
 * the TV gets one address that is always a fast local server — which is the whole difference between a
 * copy a rationed host feeds at 2 Mbps on one socket and the same copy playing for two and a half hours.
 *
 * Tokens are per Play press on purpose: a direct addon link is signed and unique per resolve, and a
 * cushion keyed by that URL can never serve someone else's stale bytes. They live as long as a film.
 */
const BUFFER_SESSION_MS = 3 * 60 * 60e3;
const bufferSessions = new Map(); // token -> { url, headers, need, at, lastUsed, alts?, hash?, fileId?, fileSize?, label?, quality?, annotation? }

function mintBuffer(target) {
  let tok = '';
  do {
    tok = crypto.randomBytes(9).toString('hex');
  } while (bufferSessions.has(tok));
  bufferSessions.set(tok, {
    url: String(target.url),
    headers: (target.headers && typeof target.headers === 'object') ? target.headers : {},
    need: Number.isFinite(Number(target.need)) ? Number(target.need) : null,
    // Everything below is additive: a session minted without them behaves exactly as it always did,
    // and the packet cache simply serves the single copy it was given.
    alts: Array.isArray(target.alts) ? target.alts.slice(0, 8) : undefined,
    hash: typeof target.hash === 'string' && target.hash ? target.hash : undefined,
    fileId: target.fileId !== undefined && target.fileId !== null ? target.fileId : undefined,
    fileSize: Number.isFinite(Number(target.fileSize)) && Number(target.fileSize) > 0 ? Number(target.fileSize) : undefined,
    label: typeof target.label === 'string' && target.label ? target.label : undefined,
    quality: target.quality && typeof target.quality === 'object' ? target.quality : undefined,
    annotation: target.annotation && typeof target.annotation === 'object' ? target.annotation : undefined,
    // Where this press sits in the film, so a session opened mid-story can fetch the viewer's window
    // before the chunks below it. Additive like everything above: absent means a from-zero press.
    positionMs: Number.isFinite(Number(target.positionMs)) && Number(target.positionMs) > 0 ? Number(target.positionMs) : undefined,
    durationMs: Number.isFinite(Number(target.durationMs)) && Number(target.durationMs) > 0 ? Number(target.durationMs) : undefined,
    at: Date.now(),
    lastUsed: Date.now(),
  });
  // Nothing schedules this: a hub that serves one film at a time holds a handful of entries, and the
  // sweep rides along with the press that needs one.
  if (bufferSessions.size > 12) {
    for (const [k, s] of bufferSessions) {
      if (Date.now() - s.lastUsed > BUFFER_SESSION_MS) bufferSessions.delete(k);
    }
  }
  return tok;
}

// The pressed copy's true length is stated by the finished answer, long after its buffer session was
// minted - a gateway pick carries no per-copy duration at mint time and starts on the title's cached
// guess. When the number lands, correct the live session in place: segcache re-anchors any resume
// window whose inputs moved, chunks already fetched stay fetched, so a correction costs one plan
// revision and nothing else. Called with every address form that can carry a session token.
function settleBufferDuration(urlLike, durationMs) {
  const want = Number(durationMs);
  if (!Number.isFinite(want) || want <= 0 || typeof urlLike !== 'string' || !urlLike) return;
  const m = /[?&]t=([0-9a-f]{18})/.exec(urlLike);
  if (!m) return;
  const s = bufferSessions.get(m[1]);
  if (!s) return;
  const had = s.durationMs;
  if (had === want) return;
  s.durationMs = want;
  log('BUFFER DURATION SETTLED', m[1], 'ms=' + want, 'was=' + (had || 'none'));
}

/**
 * The packet cache, made on first use and never rebuilt after a failed boot.
 *
 * Lazy because a hub that only ever plays direct links should not pay for it, and because the disk
 * census at boot should not delay a server nobody has asked to play yet. A failed init is logged loudly
 * once and then this hub keeps answering through the cushion alone: losing the cache costs speed, never
 * correctness.
 */
let segcacheInstance; // undefined = not tried yet, false = init failed, object = ready
const segwatched = new Set(); // "hash:fileId" keys already counted toward the engine's read tally
function segcache() {
  if (segcacheInstance !== undefined) return segcacheInstance;
  try {
    segcacheInstance = segcacheCore.createSegCache({
      dir: path.join(store.dataDir, 'segcache'),
      log: (tag, ...rest) => log(tag, ...rest),
      // The engine addresses a copy the same way the read-ahead does, so a watched copy warms in the
      // engine's own dialect without this file knowing which dialect it is.
      engineUrl: (who) => readahead.engineUrlOf(who),
      onWatched: (hash, fileId) => {
        // Counted once per distinct copy: the engine's heartbeat reads an in-flight read as a reason
        // not to re-pump, and segcache watching a copy IS this hub reading it. serveHttp calls this on
        // every request, so the dedupe below is what keeps the tally honest.
        const key = String(hash) + ':' + String(fileId);
        if (segwatched.has(key)) return;
        segwatched.add(key);
        try { gateway.readBegin(hash, fileId); } catch (e) { /* the tally is a hint, never a gate */ }
      },
    });
    const c = segcacheInstance.cfg();
    log('SEGCACHE READY', 'chunk=' + Math.round(c.chunkBytes / 104857.6) / 10 + 'MB',
      'cap=' + Math.round(c.maxBytes / 1048576) + 'MB', 'floor=' + c.floorMbps + 'Mbps');
    // TIER-F recall defaults on inside core/segcache.js (SEGCACHE_RECALL=0 opts out); this line only
    // tells the operator which regime this boot is in. A quiet box prints nothing extra.
    if (c.recall) {
      log('SEGCACHE RECALL ON', 'storeCap=' + Math.round(c.storeMaxBytes / 1048576) + 'MB',
        'memChunks=' + c.memChunks, 'repeat viewing served from this box');
    }
  } catch (e) {
    segcacheInstance = false;
    log('SEGCACHE INIT FAIL', String(e && e.message || e), 'playing through the read-ahead cushion alone');
  }
  return segcacheInstance;
}

// What a copy claims about its picture, in the shape the packet cache freezes and re-states on a
// degraded answer: honest numbers or nulls, never invented ones.
function qualitySeat(s) {
  try {
    const q = qualityCore.describe(s, s && s.heightPx);
    return { resolution: q.resolution || null, band: q.band || null, grade: q.grade || null, gradeName: q.gradeName || null };
  } catch (e) { return null; }
}

// The honesty the selection half earned about the copy it chose, carried onto the address the screen
// uses: `degraded` says the survivor sat under the promised quality, `measuredKbps` is the number it
// was measured at. Absent measurements stay absent — an annotation is evidence, never decoration.
function annotationOf(out) {
  const kbps = Number.isFinite(Number(out.measuredKbps)) ? Math.round(Number(out.measuredKbps))
    : (Number.isFinite(Number(out.measuredMbps)) ? Math.round(Number(out.measuredMbps) * 1000) : null);
  return { degraded: out.degraded === true, measuredKbps: kbps };
}

/**
 * Backup copies for the packet cache, in the shape segcache consumes: ranked as the picker left them,
 * each either an engine seat (`hash` + `fileId`) or a plain http seat (`url` + `headers`), at most four.
 *
 * Best-effort by design. An engine seat is offered only when the engine already named its file — a
 * backup the engine must still go fetch metadata for is not a backup this press can lean on. A seat
 * that cannot be named is skipped, never guessed: the cache wins by having MORE honest copies to pull
 * from, so an omitted backup costs speed, never truth.
 */
async function bufferAlternatives(candidates, source, identity, ep, streamIdHint) {
  const out = [];
  const seen = new Set();
  for (const s of Array.isArray(candidates) ? candidates : []) {
    if (!s || s === source || out.length >= 4) continue;
    try {
      if (s.kind === 'torrent' && gateway.MODE === 'http') {
        // The same memory read the seat ordering uses (see `engineInfo` in the picker): prepared,
        // never asks the engine, never waits.
        const info = gateway.peekPrepared({ ...s, url: magnetOf(s._streamId || streamIdHint || identity, s) },
          ep ? { season: ep.season, episode: ep.episode } : null);
        if (!info || info.hash == null || info.fileId === undefined || info.fileId === null) continue;
        const key = 'h:' + info.hash + ':' + info.fileId;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ hash: info.hash, fileId: info.fileId, label: labelOf(s) });
      } else {
        const t = sourceTarget(s, identity);
        if (!t) continue;
        const key = 'u:' + t.url;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ url: t.url, headers: t.headers, label: labelOf(s) });
      }
    } catch (e) {
      log('SEGS ALT SKIP', identity, labelOf(s), String(e && e.message || e)); // one bad seat never sinks the list
    }
  }
  return out;
}

/**
 * GET /app/v1/buffer?t=… — read a cushioned copy out of this box's RAM.
 *
 * The range handling, the window and the "the origin stopped feeding us" behaviour are all the torrent
 * path's own code (readahead.serve), because a throttled file host and a thin swarm are the same
 * problem wearing different clothes: the screen must never be the one waiting on the internet.
 */
async function bufferStream(req, res, u) {
  const tok = String(u.searchParams.get('t') || '');
  const s = bufferSessions.get(tok);
  if (!s) {
    // The hub restarted, or this address outlived its film. Say so in the shape the app already reads
    // for a warming answer, so the screen re-presses /play instead of calling the file broken.
    return send(res, 410, {
      error: 'buffer gone',
      warming: true,
      detail: 'this buffered address is older than the film it pointed at',
      retryAfterMs: 800,
    }, 'application/json', { 'Retry-After': '1' });
  }
  s.lastUsed = Date.now();
  const need = Number(u.searchParams.get('need'));
  const seg = segcache();
  if (seg) {
    // The packet cache answers first whenever it can: every ranked copy feeds checksummed chunks into
    // one stream, so a thin swarm slows the backup pool instead of the picture. Whatever it cannot name
    // (multi-range, unknown-size suffix, open failure) falls through to the cushion untouched.
    try {
      const r = await seg.serveHttp(req, res, tok, {
        url: s.url, headers: s.headers,
        needMbps: Number.isFinite(need) && need > 0 ? need : s.need,
        alts: s.alts, hash: s.hash, fileId: s.fileId, fileSize: s.fileSize,
        label: s.label, quality: s.quality, annotation: s.annotation,
        positionMs: s.positionMs, durationMs: s.durationMs,
      });
      if (r && r.handled) return;
      if (r && r.reason) log('SEGS SKIP', tok.slice(0, 8), r.reason, 'answering through the cushion instead');
    } catch (e) {
      log('SEGS SERVE FAIL', tok.slice(0, 8), String(e && e.message || e), 'answering through the cushion instead');
    }
  }
  const served = await readahead.serve(req, res, { url: s.url, headers: s.headers }, {
    needMbps: Number.isFinite(need) && need > 0 ? need : s.need,
    // Shorter than the engine's header wait, and deliberately so: the hub has been pulling this copy with
    // several sockets since it promised it, so fifteen seconds without a single byte means the host has
    // stopped cooperating. Say so quickly and let the screen step down to a lighter copy while it still has
    // picture, rather than sitting on one rationed read until the player gives up on its own.
    headersMs: 15000,
    retryAfterMs: PLAY_RETRY_AFTER_MS,
    onCold: (waited, err) => log('BUFFER COLD', 'url=' + String(s.url).slice(0, 90),
      'waited=' + waited + 'ms', String(err || 'no bytes')),
  });
  if (served) return;
  // A suffix range (`bytes=-N`, a player probing the end of a container) or a cushion switched off in
  // Settings: fall back to the plain pass-through with the origin's headers put back the way it wants.
  const back = new URL(req.url, 'http://127.0.0.1:' + PORT);
  back.searchParams.set('u', s.url);
  const hh = Object.entries(s.headers || {}).map(([k, v]) => k + ':' + v).join('||');
  if (hh) back.searchParams.set('h', hh);
  return proxyStream(req, res, back);
}

/**
 * Merged meta for one identity, sources left alone: what a guard needs to know about a title without
 * paying for the stream warm-up ctx.resolve() does for a detail page.
 */
async function metaOnly(identity, hint, budgetMs = 300) {
  const owner = nativeOwnerOf(identity);
  const askers = (owner ? [owner] : registry.providers).filter((p) => typeof p.meta === 'function');
  const parts = await Promise.all(askers.map((p) =>
    withBudget(Promise.resolve().then(() => p.meta(identity, hint)), budgetMs, null, 'meta ' + p.id)));
  return merge.mergeItems(parts.filter(Boolean), registry.priorities);
}

/**
 * The routes that answer about a single title WITHOUT going through pipeline() (subs, trailer) ask the
 * maturity rule the same question the shelves ask, so a hidden title cannot leak its subtitles or its
 * trailer. The policy itself stays in rules/maturity.js; this only asks it.
 */
async function visibleTo(identity, profile, type) {
  const item = await metaOnly(identity, type);
  if (!item) return { ok: true, item: null }; // nothing to judge: the route's own 404 decides
  const kept = maturityRule.apply(item, { profile, prefs: prefs.resolve(profile) });
  return kept ? { ok: true, item: kept } : { ok: false, tier: item.tier, minAge: item.minAge };
}

/**
 * The URL this source would hand the player, plus the headers that request needs — asked WITHOUT a
 * round trip or a child process. An addon answers cheaply through `sourceTarget()`; a source that
 * carries its own URL (live-tv's variants) needs no asking. A magnet, a signed URL that costs a
 * yt-dlp run to mint, or a service landing page has nothing to measure here, which the app sees as
 * `checked: false` rather than as a guessed green light.
 */
function sourceTarget(source, identity) {
  if (!source || source.link) return null; // a page to open is not a stream to measure
  const addon = registry.byId[source._addon] || registry.byId[source.provider];
  if (addon && typeof addon.sourceTarget === 'function') {
    try {
      const t = addon.sourceTarget(identity, source);
      const url = typeof t === 'string' ? t : t && t.url;
      if (url && probe.probeable(url)) return { url, headers: (t && t.headers) || {} };
      return null;
    } catch (e) {
      log('SOURCE TARGET FAIL', identity, e.message); // a resolver that throws is still just "unknown"
      return null;
    }
  }
  if (source._url && probe.probeable(source._url)) return { url: source._url, headers: {} };
  return null;
}

/** Sources the app already tried and rejected: accepts the id, the label, or "provider:label". */
function exclusions(raw) {
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  return new Set(list.map((x) => String(x)));
}
function isExcluded(source, skip) {
  if (!skip.size) return false;
  return skip.has(source.id) || (source.label && skip.has(source.label))
    || (source.provider && skip.has(source.provider + ':' + source.label))
    || (source._url && skip.has(source._url));
}

/**
 * Measure the candidates this title could actually play, inside one wall-clock budget, and mark every
 * source `checked` — true means a number came back, false means the ranking is still metadata.
 * A probe that cannot answer contributes nothing: the source keeps exactly the score it had before
 * probing existed, and the response shape is unchanged apart from the documented `checked` marker.
 */
async function probePass(sources, identity, { force = false, budgetMs = PLAY_PROBE_BUDGET_MS } = {}) {
  if (!probe.ENABLED || !sources.length) return 0;
  const targets = [];
  for (const s of sources) {
    s.checked = false; // measured only if a result says so
    s.probe = null; // checked:false must never travel beside a stale measurement
    // Opaque resolvers have their own bounded opening race. Filling the shared probe queue here
    // would leave a lower-band fallback waiting for every high-band resolver to time out first.
    if (s._opaqueMedia) continue;
    if (targets.length >= PLAY_PROBE_MAX) continue;
    const t = sourceTarget(s, identity);
    if (t) targets.push({ source: s, url: t.url, headers: t.headers });
  }
  if (!targets.length) return 0;
  let results;
  try {
    results = await probe.probeAll(targets, { budgetMs, force });
  } catch (e) {
    log('PROBE PASS FAIL', identity, e.message); // a measurement must never break playback
    return 0;
  }
  let measured = 0;
  targets.forEach((t, i) => {
    const r = results[i];
    if (!r) return;
    t.source.probe = r;
    t.source.checked = true;
    measured++;
  });
  return measured;
}

/** Attach what we already measured, waiting for nothing: the detail page warms the next decision. */
function peekPass(sources, identity) {
  if (!probe.ENABLED) return 0;
  let attached = 0;
  for (const s of sources) {
    const t = sourceTarget(s, identity);
    if (!t) {
      s.checked = false; // nothing to measure here, and the app should know that rather than guess
      s.probe = null;
      continue;
    }
    const p = probe.peek(t.url, t.headers);
    if (p) {
      s.probe = p;
      s.checked = true;
      attached++;
    } else {
      s.checked = false;
      s.probe = null;
    }
  }
  return attached;
}

/** `<imdbid>:2:5` -> { season: 2, episode: 5 }, so a cache lookup uses the same key the writer used. */
function wantFromStreamId(streamId) {
  const m = /:(\d+):(\d+)$/.exec(String(streamId || ''));
  return m ? { season: Number(m[1]), episode: Number(m[2]) } : null;
}

/**
 * Attach what the file itself carries — audio languages, subtitles — from caches only, waiting for
 * nothing. Two caches have to agree for this to be possible: the engine has to have told us which file
 * inside the torrent is the one (core/gateway.js), and ffprobe has to have read that file
 * (core/media.js). Both are warmed while the title page is being looked at, so by the time this runs the
 * answer is a memory read. A source without either stays exactly as it was: the ranking rule then says
 * "audio: not stated" rather than inventing a language from a filename.
 */
/**
 * The magnet behind a ranked row, from the addon's own index.
 *
 * A ranked source carries what a row displays — label, quality, size, seeders — and deliberately not the
 * magnet: it is a 300-byte string, and the list is sent to every client. So any server-side decision that
 * needs to know *which torrent* a row is (registering it with the engine, reading its tracks, ranking on
 * the languages its file states) has to ask the addon that produced the row, exactly as play() does.
 */
function magnetOf(streamId, s) {
  if (!s || s.kind !== 'torrent') return null;
  const a = registry.byId[s && s._addon];
  // A copy keeps the address it was found at when that differs from the one this press is using —
  // the season-pack copies a series press carries alongside the episode's own. Asking the addon to
  // re-resolve a copy under an address it never published it under is a question it cannot answer.
  return a && typeof a.magnetFor === 'function' ? a.magnetFor(s._streamId || streamId, s) : null;
}

/**
 * What a magnet says about itself: the v1 info hash and the announce list the addon published.
 * The hash is how every engine on the network names this torrent — the hub's gateway, the TV's
 * libtorrent session, and the `/app/v1/torrent/<hash>/<fileId>` address the player reads — so it is
 * read from the string rather than trusted from whatever field the addon happened to fill. A base32
 * btih is deliberately not decoded: both engines here name torrents by 40 hex characters, and handing
 * one a hash it cannot look up is a play press spent on nothing.
 */
function readMagnet(url) {
  const s = String(url || '');
  const hex = /btih:([a-fA-F0-9]{40})/i.exec(s);
  const trackers = [];
  for (const m of s.matchAll(/[?&]tr=([^&\s]+)/g)) {
    let t = m[1];
    try { t = decodeURIComponent(t); } catch (e) { /* already literal */ }
    if (t && !trackers.includes(t)) trackers.push(t);
  }
  return { hash: hex ? hex[1].toLowerCase() : null, trackers };
}

/**
 * The answer for a client that runs its own engine: the magnet, named in the pieces that client needs.
 * This is deliberately the same copy the hub would have pushed through a gateway — the picker reached it
 * first in the seated order, and nothing below re-ranks on the way out. `url` stays the magnet: no part
 * of this hub can fetch it, so inventing an address here would be the lie that produced "unknown
 * protocol: magnet" on the television.
 *
 * Returns null when the mint produced no hash this client's engine could look up; the caller then falls
 * back to the honest refusal every older client already gets.
 */
function handToClientEngine(o, cand, ep) {
  const raw = String(o && o.url || '');
  const magnet = /^magnet:/i.test(raw) ? raw
    : (/^[a-fA-F0-9]{40}$/.test(String((o && o.infoHash) || ''))
      ? 'magnet:?xt=urn:btih:' + String(o.infoHash).toLowerCase() : null);
  if (!magnet) return null;
  const read = readMagnet(magnet);
  const hash = read.hash || (/^[a-fA-F0-9]{40}$/.test(String((o && o.infoHash) || ''))
    ? String(o.infoHash).toLowerCase() : null);
  if (!hash) return null;
  const size = Number(cand.sizeBytes) > 0 ? Number(cand.sizeBytes) : Number(o.sizeBytes) || 0;
  const seeders = Number.isFinite(Number(cand.seeders)) ? Number(cand.seeders) : null;
  o.mode = CLIENT_TORRENT_MODE;
  o.kind = 'torrent';
  // The magnet is kept as the URL on purpose: this hub never opened the copy, so there is no address of
  // ours to hand over. The client builds its own loopback one from `hash` once its engine has read the
  // file list, which is the same route standalone already takes.
  o.url = magnet;
  o.magnet = magnet;
  o.proxied = false;
  o.headers = {};
  o.hash = hash;
  o.trackers = read.trackers;
  o.torrent = { hash, fileId: null, fileName: null, fileSize: size || null, seeders };
  // Nothing has been measured here, and the answer must not pretend otherwise: a copy served by the
  // viewer's own engine is unproven, not "warming", because nothing on this box is warming.
  o.unproven = true;
  o.checked = false;
  o.label = labelOf(cand);
  o.provider = cand.provider || cand._addon || null;
  // The id every other mode returns for the Quality menu and for `exclude` on a failover.
  o.id = cand.id === undefined ? null : cand.id;
  o.sizeBytes = size || null;
  o.seeders = seeders;
  if (ep) {
    o.season = ep.season;
    // `episode` stays the object the rest of this contract uses (the player labels its button and
    // autoplay rolls from it); the plain number rides beside it for an engine that only wants S/E.
    o.episodeNumber = ep.episode;
    o.torrent.season = ep.season;
    o.torrent.episode = ep.episode;
  }
  return o;
}

function attachTracks(sources, want, streamId) {
  let attached = 0;
  for (const s of sources || []) {
    if (!s || s.kind !== 'torrent') continue;
    // The hash comes from the addon's index, not from the row: a ranked row carries no magnet of its own.
    const addr = { ...s, url: magnetOf(streamId, s) };
    const hash = gateway.hashOf(s) || gateway.hashOf(addr);
    if (!hash) continue;
    // The engine's file id when something already asked the engine for this torrent, and if not, whatever
    // file of it the title page measured. The language a copy states is the fact that decides its place in
    // the list, and the play path knows the hash long before it knows the file id — refusing to answer on
    // the hash alone would throw away a measurement this hub already paid for.
    const info = gateway.peekPrepared(addr, want);
    const entry = (info && info.fileId !== undefined ? media.peek(hash, info.fileId) : null)
      || media.peekByHash(hash);
    if (!entry) continue;
    // Copies: the cache entry is shared by every response, and each caller may rewrite a subtitle URL for
    // its own origin.
    s.audioTracks = (entry.audioTracks || []).map((t) => ({ ...t }));
    s.subtitleTracks = (entry.subtitleTracks || []).map((t) => ({ ...t }));
    if (entry.video && entry.video.codec) s.videoCodec = entry.video.codec;
    // The picture the file actually draws. This is the only quality fact worth more than the uploader's
    // words: a row named `1080p` that carries a 720x576 stream is a mislabel, and core/quality.js lets this
    // number overrule the name (`bandFrom: 'probe'`) instead of trusting the label twice.
    if (entry.video && Number(entry.video.height) > 0) s.heightPx = Number(entry.video.height);
    // The same facts in the shape a list row can render and a picker can grey out without walking the
    // track arrays: which languages this file states its audio and subtitles are in, and that they came
    // from the file rather than from the uploader's filename.
    s.audioLangs = ranking.statedLanguages(s);
    s.subLangs = s.subtitleTracks
      .map((t) => String(t.language || '').toLowerCase())
      .filter((l) => l && l !== 'und')
      .filter((l, i, a) => a.indexOf(l) === i);
    s.langsStated = true;
    attached++;
  }
  return attached;
}

/** Re-run the ranking rule now that there is a measurement to rank on. */
async function rerank(item, ctx) {
  const rule = registry.byId['rule:source-ranking'];
  if (rule && typeof rule.apply === 'function') {
    try {
      await rule.apply(item, ctx);
    } catch (e) {
      log('RERANK FAIL', item.identity, e.message);
    }
  }
  seatByTrust(item);
}

/**
 * Task-57: the quality rule orders copies by how good they LOOK; the household's trust is a
 * different axis. Addons the owner installed lead the sheet, the shipped indexers sit behind them
 * as the fallback they became, and the rule's own quality ordering is kept INSIDE each group - a
 * trusted addon's weaker copy still leads a built-in's perfect one. That inversion is the point:
 * content resolves primarily from what the household installed. Copies that name no addon keep the
 * rule's order at the back.
 */
function seatByTrust(item) {
  if (!item || !Array.isArray(item.sources) || item.sources.length < 2) return;
  const groupOf = (s) => {
    const p = Number(registry.priorities[s && s._addon]);
    if (!Number.isFinite(p)) return 2;
    return p < addons.BUILT_IN_PRIORITY_FLOOR ? 0 : 1;
  };
  item.sources.sort((a, b) => (groupOf(a) - groupOf(b))
    || ((Number(b.score) || 0) - (Number(a.score) || 0)));
}

/**
 * Ask the addon that offered a source for its playable URL, then wrap it in the client contract.
 * `opts.exclude` names sources the app already tried (buffering, dead) and `opts.reprobe` ignores the
 * measurement cache — together they are the "give me another link" path the player needs mid-film.
 */
/**
 * Which episode a Play press means.
 *
 * A series tile is ONE merge key with many addresses. The community protocol wants
 * `<imdbid>:<season>:<episode>`, and asking for the bare show id returns whichever single episode the
 * addon feels like — pressing Play on Pluribus landed the viewer on S01E04. So Play always names an
 * episode: the one the client asks for, else the one it stopped watching, else the first one that
 * exists. A show with no episode list still gets S01E01, never "the show".
 */
function episodeOf(item, season, episode) {
  if (item.type !== 'series') return null;
  const eps = Array.isArray(item.episodes) ? item.episodes : [];
  const want = (s, e) => eps.find((x) => x.season === Number(s) && x.episode === Number(e)) || null;
  const s = Number(season); const e = Number(episode);
  if (s > 0 && e > 0) return want(s, e) || { season: s, episode: e, title: null };
  const last = item.progress && item.progress.episode;
  if (last && want(last.season, last.episode)) return want(last.season, last.episode);
  if (eps.length) return eps[0];
  return { season: 1, episode: 1, title: null };
}

/**
 * The address to stream one episode of this item.
 *
 * The community protocol says `<show>:<season>:<episode>`, and addons like Torrentio answer that.
 * Catalogue addons like DesiFlix publish each video under its own upstream id and answer streams only
 * for it — asking `<show>:1:1` there is a question the addon cannot hear, so a show with a full episode
 * list played none of them. When the episode list carried an id from upstream, ask with that.
 */
function episodeStreamId(item, ep) {
  const built = item.identity + ':' + ep.season + ':' + ep.episode;
  const alt = addons.episodeAddress(ep._addon || (item._addons || [])[0], ep.remoteId);
  return alt && alt !== built ? alt : built;
}

function cachedEpisodePacks(item, ep) {
  if (!ep || gateway.MODE !== 'http') return [];
  const published = registry.providers.flatMap((p) => p.cachedEpisodePacks?.(item.identity,
    (filename) => gateway.matchesEpisodeFile(filename, ep), episodeStreamId(item, ep)) || []);
  const retained = (itemCache.get(item.identity)?._verifiedEpisodeSources || [])
    .filter(entry => entry.season === ep.season && entry.episode === ep.episode
      && entry.at + VERIFIED_EPISODE_SOURCE_TTL_MS > Date.now()
      && registry.providers.some(p => p.id === entry.source?._addon
        && episodeSourceProviderKey(p) === entry.providerKey));
  return [...retained.map(entry => ({ ...entry.source, _priorOpening: true })), ...published];
}

const VERIFIED_EPISODE_SOURCE_TTL_MS = 24 * 60 * 60 * 1000;

function episodeSourceProviderKey(provider) {
  return provider?.url && typeof provider.cachedEpisodePacks === 'function'
    ? crypto.createHash('sha256').update(provider.url).digest('hex') : null;
}

function rememberEpisodeSource(identity, ep, source, file) {
  if (!ep || !source?._torrent || !file || !gateway.matchesEpisodeFile(file.fileName, ep)) return;
  const record = itemCache.get(identity);
  const providerKey = episodeSourceProviderKey(registry.providers.find(p => p.id === source._addon));
  const head = readahead.get(file)?.find(0)?.buf;
  if (!record || !providerKey || !head?.subarray(0, 32).some(byte => byte !== 0)) return;
  const at = Date.now();
  const earlier = (record._verifiedEpisodeSources || []).filter(entry =>
    entry.at + VERIFIED_EPISODE_SOURCE_TTL_MS > at && (entry.season !== ep.season || entry.episode !== ep.episode));
  const { status, probe, score, why, ...copy } = source;
  record._verifiedEpisodeSources = [{
    season: ep.season, episode: ep.episode, at, providerKey, source: { ...copy, _exactEpisode: true },
  }, ...earlier].slice(0, 8);
  scheduleItemCacheSave();
}

/** Streams for an address nobody has asked for yet — the detail page's waiting path, reused by Play. */
async function fetchEpisodeSources(item) {
  const askers = registry.providers.filter((p) => typeof p.fetchStreams === 'function');
  const ask = async () => {
    // Every addon at once. Asked one after another — which is how this read until it was measured — a
    // press waited on the SUM of their round trips: four addons at this hub each get three seconds,
    // and a Play on a series episode spent 12.7 s of a 8 s budget collecting a copy list before it
    // looked at a single copy. The calls are independent, `withBudget` caps each one on its own, and
    // the list is re-ranked below whatever order they land in.
    await Promise.all(askers.map(async (p) => {
      const t0 = Date.now();
      const extra = await withBudget(Promise.resolve().then(() => p.fetchStreams(item.streamId)),
        Math.max(META_BUDGET_MS, p.episodeStreamBudgetMs || 0), [], 'episode streams ' + p.id);
      // Round 61: name the leg that held the sources phase. A single slow or empty ask inside the
      // Promise.all used to show up only as a fat `sources=` number on PLAY TIMING.
      log('EPISODE ASK', p.id, (Date.now() - t0) + 'ms', 'n=' + ((extra && extra.length) || 0));
      if (extra && extra.length) item.sources.push(...extra);
    }));
  };
  await ask();
  // The episode question was the right one and an addon is still fetching that very stream. Say
  // "one moment" with a bounded wait and ask again — the second ask is a cache hit — instead of
  // answering "no sources" for a stream that lands a second later and makes the viewer press again.
  if (!(item.sources || []).length && addons.pendingFor(item.streamId)) {
    const until = Date.now() + Math.min(6000, META_BUDGET_MS * 2);
    log('EPISODE SETTLE', item.streamId, 'waiting up to', until - Date.now(), 'ms for in-flight streams');
    while (addons.pendingFor(item.streamId) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
    }
    await ask();
  }
  item.sources = merge.rankSources(item.sources || [], registry.priorities);
}

/**
 * A catalogue addon that publishes the same show twice, with different episode lists.
 *
 * The DesiFlix case: the series row lists "Dead-End Job" under one key that upstream answers with
 * an empty episode list, while the addon's own search finds the same show under a second key that
 * carries the full list, real streams, playable episodes. The viewer is looking at one show. Before
 * answering "no sources" to an episode, ask what a search for this exact title would return, and if
 * a sibling has what this tile lacks, adopt its episode list onto this tile — the identity stays the
 * one rows, progress and Continue are built on. Returns the addressed episode, or null.
 */
const adoptingSiblings = new Set(); // identities whose episode-sibling lookup is already running
async function adoptEpisodeSibling(item, ctx, opts) {
  const title = String(item.title || '').trim();
  if (!title || item.type !== 'series') return null;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const want = norm(title);
  const year = Number(item.year);
  // The hub has often already completed this exact show under another id — the same soap under
  // its imdb tile while the aggregator tile stays thin. Re-learning it from a throttled upstream
  // is how \"one episode\" came back for a show the hub knew had 4,862: take what is already in
  // the store before asking anyone.
  for (const [, rec] of itemCache) {
    if (!rec || rec.identity === item.identity || rec.type !== 'series') continue;
    if (norm(rec.title) !== norm(title)) continue;
    const have = (item.episodes || []).length;
    if (Array.isArray(rec.episodes) && rec.episodes.length > have) {
      item.episodes = merge.unionEpisodes(item.episodes, rec.episodes);
      log('EPISODE SIBLING', item.identity, '<- remembered', rec.identity,
        'episodes=' + item.episodes.length);
    }
  }
  if ((item.episodes || []).length >= 5 && opts.fetchSources === false) {
    rememberItems([item]);
    return episodeOf(item, opts.season, opts.episode) || true;
  }
  for (const p of registry.providers) {
    if (typeof p.catalog !== 'function') continue;
    let cats = [];
    try { cats = (typeof p.catalogs === 'function' ? await p.catalogs() : []) || []; } catch (e) { continue; }
    for (const c of cats) {
      if (!(c.extra || []).includes('search')) continue;
      const hits = await ctx.catalog(p.id, c.id, { search: title }, SEARCH_BUDGET_MS);
      const sib = (hits || []).find((h) => h && h.identity !== item.identity && h.type === 'series'
        && norm(h.title) === want
        && (!Number.isFinite(year) || !Number.isFinite(Number(h.year)) || Number(h.year) === year));
      if (!sib) continue;
      const full = await ctx.metaOnly(sib.identity, 'series', opts.metaBudget || 1500);
      if (!full || !Array.isArray(full.episodes) || !full.episodes.length) continue;
      // Union, never replace. DesiFlix knowing 20 of Breaking Bad's 62 episodes must not erase the
      // 62 — the tile lost seasons 1-3 that way, and with the full list the copies indexed by the
      // show's shared ids.
      item.episodes = merge.unionEpisodes(item.episodes, full.episodes);
      log('EPISODE SIBLING', item.identity, '->', sib.identity, 'episodes=' + item.episodes.length);
      if (opts.fetchSources === false) {
        // The detail page only wants the episode list — the seasons and numbers it will print. An
        // Indian soap whose global tile carries one episode sits complete under the catalogue addon's
        // own id (4,922 of them for Taarak Mehta); the next press of that show lists them from cache.
        // A thin sibling is not that: only a list with real depth ends the hunt, so a sibling that
        // knows four episodes does not stop the search for the one that knows four thousand.
        rememberItems([item]);
        if ((item.episodes || []).length >= 5) return episodeOf(item, opts.season, opts.episode) || true;
        continue;
      }
      const ep = episodeOf(item, opts.season, opts.episode);
      if (!ep) continue;
      // Ask both addresses for the episode: the sibling's (the reason to adopt is that its addon
      // indexes streams under its own ids) and this tile's own, when it differs — so adopting never
      // loses the addons that answer at the shared id. The viewer gets the union of the answers.
      const sibEp = full.episodes.find((x) => x.season === ep.season && x.episode === ep.episode) || ep;
      const addrs = [episodeStreamId(item, sibEp)];
      const own = episodeStreamId(item, ep);
      if (own !== addrs[0]) addrs.push(own);
      let adopted = [];
      for (const addr of addrs) {
        item.streamId = addr;
        item.sources = [];
        await fetchEpisodeSources(item);
        adopted.push(...(item.sources || []));
      }
      if (adopted.length) {
        item.sources = merge.rankSources(adopted, registry.priorities);
        rememberItems([item]); // the detail page listing this show now sees the same episodes
        return ep;
      }
    }
  }
  return null;
}

/**
 * The byte of the file a viewer at `positionMs` is sitting on.
 *
 * Seconds of film and bytes of file meet at the average bitrate, which is the same arithmetic
 * rules/source_ranking.js uses to estimate what a copy needs. A variable-bitrate file is off by a few
 * percent; starting a pre-roll a few percent early costs nothing, and starting one at the wrong place
 * costs the whole point of it.
 */
function resumeOffset(source, item, positionMs) {
  const pos = Number(positionMs);
  const dur = Number(item && item.durationMs);
  const size = Number((source && source.sizeBytes) || (item && item.sizeBytes) || 0);
  if (!(pos > 0) || !(dur > 0) || !(size > 0)) return 0;
  return Math.max(0, Math.min(size - 1, Math.floor(size * (pos / dur))));
}

// One-off size lookup for the hosts that never announce a file size. A resume has to place its cushion on a
// byte, and a byte only exists once the file length is known; plenty of direct hosts answer with no size in
// their metadata and no content-length up front. This spends a single one-byte ranged read to pull the total
// out of the content-range header (falling back to content-length when the host ignores the range), caches it
// per URL for a minute so a switch does not pay twice, and returns 0 on any doubt so the caller degrades to a
// head roll rather than guessing wrong. Only ever called when there is a real position to honour.
const sizeDiscovery = new Map();
async function discoverSizeBytes(url, headers, timeoutMs) {
  const raw = String(url || '');
  if (!/^https?:\/\//i.test(raw)) return 0;
  const hit = sizeDiscovery.get(raw);
  if (hit && Date.now() - hit.at < 60000) return hit.sizeBytes;
  let sizeBytes = 0;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(timeoutMs) || 2500);
  try {
    const res = await fetch(raw, {
      method: 'GET',
      headers: Object.assign({}, headers || {}, { range: 'bytes=0-0' }),
      signal: ctrl.signal,
    });
    const cr = res.headers.get('content-range');
    if (cr) {
      const m = /\/(\d+)\s*$/.exec(String(cr)); // "bytes 0-0/<total>"
      if (m) sizeBytes = Number(m[1]);
    }
    if (!(sizeBytes > 0)) {
      const cl = Number(res.headers.get('content-length'));
      if (Number.isFinite(cl) && cl > 0) sizeBytes = cl;
    }
    try { if (res.body && res.body.cancel) await res.body.cancel(); } catch { /* socket frees anyway */ }
  } catch { /* timeout, refusal or a non-network error: leave the size unknown */ }
  finally { clearTimeout(timer); }
  sizeDiscovery.set(raw, { sizeBytes, at: Date.now() });
  return sizeBytes;
}

/**
 * What a source says about one language. `fromTracks` is the file's own measurement; `fromClaims` is the
 * addon's label. When a copy's tracks have been read, the tracks win, exactly as the ranking rule does.
 */
function audioEvidence(source, lang) {
  const tracks = Array.isArray(source.audioTracks) ? source.audioTracks : [];
  const fromTracks = tracks.some((t) => media.langOf(t.language) === lang);
  const claims = Array.isArray(source.audioLangs) ? source.audioLangs
    : (Array.isArray(source._langs) ? source._langs : []);
  // A direct provider often states the languages in the release name rather than in a track list.
  // "…Hindi.Line-English.x264…" is exactly the fact a donor search needs.
  const named = languageClaimsFromText((source.probe && source.probe.fileName) || source.label || '');
  const fromClaims = claims.some((l) => media.langOf(l) === lang)
    || named.some((l) => media.langOf(l) === lang);
  return { fromTracks, fromClaims };
}

/** Languages a release name or label states, e.g. "Hindi.Line-English" -> hin, eng. */
function languageClaimsFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return [];
  const out = [];
  for (const [code, name] of Object.entries(ranking.LANG_NAMES || {})) {
    if (name && lower.includes(String(name).toLowerCase()) && !out.includes(code)) out.push(code);
  }
  return out;
}

function hasAudioLanguage(source, lang) {
  const e = audioEvidence(source, lang);
  if (Array.isArray(source.audioTracks) && source.audioTracks.length) return e.fromTracks;
  return e.fromClaims;
}

/** Does this source's MEASURED track list carry the language? A filename claim does not count. */
function hasAudioTrack(source, lang) {
  if (!lang) return false;
  const list = source && Array.isArray(source.audioTracks) ? source.audioTracks : [];
  return list.some((t) => t && media.langOf(t.language) === lang);
}

/** The donor track's container index, or null when the source only claims a language. */
function audioOrdinal(source, lang) {
  return ordinalFromTracks(Array.isArray(source.audioTracks) ? source.audioTracks : [], lang);
}

/** The global stream index of the track in `lang` in an ffprobe-shaped track list. */
function ordinalFromTracks(tracks, lang) {
  const t = (tracks || []).find((x) => media.langOf(x.language) === lang);
  if (!t || !/^a:(\d+)$/.test(String(t.id))) return null;
  return Number(String(t.id).slice(2));
}

/** How a donor's audio may enter MP4: copy when its codec fits, otherwise AAC. */
function audioPlanFor(source, lang) {
  const tracks = Array.isArray(source.audioTracks) ? source.audioTracks : [];
  if (!tracks.length) return 'aac';
  const ord = audioOrdinal(source, lang);
  if (ord == null) return 'aac';
  const plan = remux.planFor({ audioTracks: tracks }, ord);
  return plan === 'copy' ? 'copy' : 'aac';
}

/**
 * Measure a donor's own length and audio codec before trusting it against a picture.
 *
 * A donor row only promises a language; nothing says the file is the same cut as the film on screen.
 * One archive rip measured 2 h 00 m for a 1 h 49 m film: mapped as-is, that is eleven minutes of drift
 * past the closing credits, mixed with total confidence. So the hub reads the donor's header the same
 * way it reads any other file — ffmpeg prints `Duration:` before it has read the body, so a 1.5 s wait
 * is enough — and the play path compares it against the title's runtime. An unreadable header is not a
 * refusal: a donor whose length the hub cannot check is still offered, because a hub with no ffmpeg
 * cannot check anything and must not become worse than a hub with no donor feature at all.
 */
const donorProbe = new Map(); // url -> { at, durationMs, audioCodec }
// A picture copy's track list and runtime are properties of its bytes, not of the press that reads them.
// The answer memo above keys by position, so every mid-film seek re-open walks again - and a language-mix
// ask then pays the picture probe's two-second toll before the hub may even pick. The copy identity
// outlives the press, so the probe answer is kept per copy and replayed while it stays fresh.
const pictureProbeMemo = new Map(); // hash:file -> { at, probe }
const PICTURE_PROBE_MEMO_MS = 30 * 60 * 1000;
// A failed probe is often a moment in a sick stretch, not a verdict on the copy: remembering it for half
// an hour would hide the recovery, so a failure is kept only long enough to cover the next re-press of the
// same evening - the seek chain that asks twice in ten seconds must not pay the toll twice.
const PICTURE_PROBE_FAIL_MEMO_MS = 90 * 1000;
const PICTURE_PROBE_MEMO_MAX = 64;
const DONOR_PROBE_TTL_MS = 30 * 60 * 1000;
// The map keyed by URL grew for the life of the process: every donor a night ever touched stayed
// resident. Expired rows are dropped on every write, and a hard cap evicts oldest-first, so a
// long-running hub holds a bounded set. Eviction only ever discards a measurement the TTL would
// have thrown away next; nothing in the audio-mix path reads past this map.
const DONOR_PROBE_MAX = 4000;
function donorProbeEvict() {
  const now = Date.now();
  for (const [url, entry] of donorProbe) {
    if (now - entry.at >= DONOR_PROBE_TTL_MS) donorProbe.delete(url);
  }
  if (donorProbe.size <= DONOR_PROBE_MAX) return;
  const oldestFirst = [...donorProbe.entries()].sort((a, b) => a[1].at - b[1].at);
  let excess = donorProbe.size - DONOR_PROBE_MAX;
  for (const row of oldestFirst) {
    if (excess <= 0) break;
    donorProbe.delete(row[0]);
    excess--;
  }
}
// A dub that runs within this fraction of the film's length is treated as the same cut. Real rips
// differ by a few seconds of logo and credit padding, not by minutes.
// An audio donor only has to line up with the picture, not be the same release. Five minutes of
// credits or a 105-minute cut against a 110-minute catalogue runtime is still the same film; a
// 20-minute gap is not. Video copies keep the stricter 4% fingerprint above.
const DONOR_FIT_SLACK = 0.06;

function probeDonorUrl(url, headers, timeoutMs) {
  const hit = donorProbe.get(url);
  if (hit && Date.now() - hit.at < DONOR_PROBE_TTL_MS) return Promise.resolve(hit);
  return new Promise((resolveP) => {
    const args = ['-hide_banner', '-loglevel', 'info'];
    if (headers && Object.keys(headers).length) {
      args.push('-headers', Object.entries(headers).map(([k, v]) => k + ': ' + String(v)).join('\r\n') + '\r\n');
    }
    args.push('-i', url, '-t', '0.01', '-f', 'null', '-');
    let child = null;
    try {
      // The hub's deploy passes FFMPEG_BIN; the login PATH does not carry the static binary.
      child = require('child_process').spawn(process.env.FFMPEG_BIN || 'ffmpeg', args,
        { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) { resolveP(null); return; }
    let err = '';
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch (e) { /* gone */ }
      resolveP(val);
    };
    const timer = setTimeout(() => finish(null), Math.max(300, timeoutMs || 1500));
    if (timer.unref) timer.unref();
    child.stderr.on('data', (c) => {
      err += c;
      if (err.length > 8000) err = err.slice(0, 8000);
      const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      const am = /Audio:\s*([a-z0-9_]+)/i.exec(err);
      if (dm) {
        const durationMs = Math.round((Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3])) * 1000);
        const entry = { at: Date.now(), durationMs, audioCodec: am ? am[1].toLowerCase() : null };
        donorProbe.set(url, entry);
        donorProbeEvict();
        clearTimeout(timer);
        finish(entry);
      }
    });
    child.on('error', (e) => {
      log('AUDIO DONOR PROBE FAIL', url.replace(/^https?:\/\//, '').slice(0, 60), e.code || e.message);
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', () => { clearTimeout(timer); finish(null); });
  });
}

// The measured verdict for a donor URL, if the hub already has one. Slow CDNs hand over a header in
// 15+ seconds — longer than a Play press may spend — so the first mix against such a donor is blind,
// and this kick fills the cache for the next one. One flight per URL, generous timeout.
const donorFlights = new Set();
function donorPeek(url) {
  const hit = donorProbe.get(url);
  return hit && Date.now() - hit.at < DONOR_PROBE_TTL_MS ? hit : null;
}
function donorProbeAsync(url, headers) {
  if (donorFlights.has(url)) return;
  donorFlights.add(url);
  probeDonorUrl(url, headers, 30000).then((p) => {
    donorFlights.delete(url);
    if (p) log('AUDIO DONOR MEASURED', url.replace(/^https?:\/\//, '').slice(0, 60),
      Math.round(p.durationMs / 60000) + ' min', p.audioCodec || '');
  });
}

/**
 * Ask the donor addon for a playable URL. A torrent donor needs the gateway; an audio-only or direct
 * donor is already an HTTP stream. This is deliberately separate from the primary picker: the donor is
 * allowed to be an audio-only row, and it must never be used as the picture.
 */
async function resolveAudioDonor(source, identity, opts, deadline, want) {
  const addon = registry.byId[source && source._addon];
  if (!addon || typeof addon.play !== 'function') return null;
  const left = deadline - Date.now();
  if (left <= 0) return null;
  let o = null;
  try {
    o = await withBudget(Promise.resolve().then(() => addon.play(identity, source)),
      Math.min(META_BUDGET_MS, left), null, 'audio donor ' + addon.id);
  } catch (e) {
    log('AUDIO DONOR FAIL', identity, addon.id + ': ' + e.message);
    return null;
  }
  if (!o || !o.url) return null;
  const headers = o.headers || source._headers || {};
  let url = o.url;
  let audioTracks = null;
  let durationMs = null;
  let audioCodec = null;
  if (source.kind === 'torrent') {
    const r = await gateway.resolve(
      { ...source, url: o.url, infoHash: o.infoHash },
      { clientOrigin: opts.clientOrigin,
        budgetMs: Math.max(1000, Math.min(2500, deadline - Date.now())),
        // A season pack holding the donor language still has to be opened at *this* episode: mapping
        // the audio of S02E12 over the picture of S02E35 is the silent wrong-film again.
        want: want || null },
    );
    if (!r.url) return null;
    url = r.url;
    // The row's attached tracks can belong to another file of the same torrent (the engine's file id
    // is chosen at play time). Read the file we are about to hand ffmpeg, so the donor is mapped by
    // its real global stream index rather than by a stale one — and only when there is budget left.
    if (deadline - Date.now() > 900) {
      const entry = await media.probe(r.hash, r.fileId, r.url, { timeoutMs: 1500, force: true })
        .catch(() => null);
      if (entry) {
        if (Array.isArray(entry.audioTracks) && entry.audioTracks.length) audioTracks = entry.audioTracks;
        durationMs = Number(entry.durationMs) > 0 ? Number(entry.durationMs) : null;
        // With one audio track the codec is unambiguous; with several, the wanted track's codec is
        // read from donorTracks below, never from track 0.
        audioCodec = (Array.isArray(entry.audioTracks) && entry.audioTracks.length === 1)
          ? (entry.audioTracks[0].codec || null) : null;
      }
    }
  } else if (/^https?:/i.test(url)) {
    // A direct donor gets the same header read the hub gives every other file it is about to map: its
    // length and the codec the muxer will have to accept. An unreadable header is no opinion.
    const hit = donorPeek(url);
    if (hit) {
      durationMs = hit.durationMs;
      audioCodec = hit.audioCodec;
    } else if (deadline - Date.now() > 1400) {
      const p2 = await probeDonorUrl(url, headers, 1200);
      if (p2) {
        durationMs = p2.durationMs;
        audioCodec = p2.audioCodec;
      } else {
        donorProbeAsync(url, headers);
      }
    } else {
      donorProbeAsync(url, headers);
    }
  }
  return { url, headers, kind: o.kind || source.kind, audioTracks, durationMs, audioCodec };
}

/**
 * Refuse a direct/adaptive link the hub has never measured, and only that.
 *
 * An addon that mints its URL inside play() gives the picker a link with no probe result: every ranking
 * number on the row describes some other address. Nothing checked it, so a service page answering 200
 * (Prime Video detail page, a parked CDN, an addon's landing page) was handed to the player and read
 * there as a corrupt file. One short ranged read settles which kind of answer it is.
 *
 * This never waits on a link the hub has already measured (the probe cache is consulted synchronously),
 * never touches a torrent/gateway URL (not HTTP), and never touches the audio donor (that is resolved
 * after the picture is chosen). `null` means "no opinion, hand the link over": probing is off, the link
 * is not HTTP, it is already in the probe cache, or the play budget is spent.
 */
async function mintedRefusal(o, deadline) {
  if (!probe.ENABLED || !probe.probeable(o && o.url)) return null;
  const headers = o.headers || {};
  // Cloudflare Workers relays are the other cold-start family: the mint hands over a
  // `*.workers.dev/?origin=…` address, and the first request pays the worker's start-up plus the
  // origin's own round trip. Measured on the play path: the same relay answered in 4.6 s once and
  // missed a 1.2 s budget twice, which turned a real copy into "no answer in 1200ms".
  const coldHost = /herokuapp\.com|onrender\.com|koyeb\.app|railway\.app|fly\.dev|web\.app|workers\.dev/i
    .test(String((o && o.url) || ''));
  const known = probe.peek(o.url, headers);
  // Already measured: a working link needs nothing from this check, and a failure we still believe is
  // refused without spending a millisecond on it. An old failure is re-checked like any other mint,
  // because a link coming back to life must not be refused on a stale verdict.
  if (known) {
    if (known.ok === true) return null;
    // On a cold-start host, a failure whose shape is "it never answered in time" is the dyno still
    // asleep — not evidence the link is dead. Re-ask it with the wake-up window instead of honouring
    // that verdict for a minute.
    const silence = /timeout|no answer|silence|stream read failed|ECONN|socket|closed/i
      .test(String(known.error || ''));
    if (Number(known.ageMs) <= probe.limits.FAIL_TTL_MS && !(coldHost && silence)) {
      return known.error || 'measured dead';
    }
  }
  const left = deadline - Date.now();
  if (left < 400) return null; // no time to judge it: answer as the hub did before this check existed
  // Free-tier Heroku (and its friends on Render/Koyeb/Railway) is where these scraper APIs live, and a
  // sleeping dyno answers the first request in 2-6 s and every one after it fast. Judging that silence
  // "dead" at 1.2 s is what made a viewer's second tap work when the first one said "no playable
  // source". Give a cold-start host the time its wake-up actually costs.
  const capMs = coldHost ? Math.max(PLAY_VALIDATE_TIMEOUT_MS, 6000) : PLAY_VALIDATE_TIMEOUT_MS;
  try {
    const v = await probe.check(o.url, headers, {
      timeoutMs: Math.max(300, Math.min(capMs, left)),
    });
    if (!v) return null;
    // Keep the measurement (including the filename) on the answer the picker is about to inspect.
    o.probe = v;
    if (v.ok !== false) return null;
    return v.reason || 'not a stream';
  } catch (e) {
    log('PLAY VALIDATE FAIL', e.message); // a check must never break a play
    return null;
  }
}

/**
 * The filename behind a direct answer, compared with the title the viewer asked for.
 *
 * A provider can answer a perfect MP4 for a different film. The URL is opaque; the file's own name is
 * the one cheap fact that says which film arrived. A generic name ("video.mp4", "stream", a bare hash)
 * is no opinion; a name carrying a different title is enough to refuse the copy and walk on.
 */
function fileLooksLikeTitle(fileName, title) {
  const file = String(fileName || '').toLowerCase().trim();
  if (!file) return true;
  const stem = file.replace(/\.[a-z0-9]{2,5}$/i, '');
  if (/^(video|movie|stream|download|file|play|watch|media|index|master|chunk|source|untitled)$/i.test(stem)) return true;
  if (stem.length < 3) return true;
  const words = String(title || '').toLowerCase().split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !['the', 'and', 'of', 'for', 'with'].includes(w));
  if (!words.length) return true;
  return words.some((w) => stem.includes(w));
}

function verifiedDirectMedia(measurement, item, ep) {
  return !!measurement?.ok && !!measurement.mediaFormat
    && fileLooksLikeTitle(measurement.fileName, item.title) && episodeInLabel(measurement.fileName, ep);
}

function measureDirectMedia(url, headers, timeoutMs, force = false) {
  const cached = probe.peek(url, headers);
  return probe.probeUrl(url, headers, {
    timeoutMs,
    force: force || (cached?.ok === true && cached.mediaFormat === undefined),
  });
}

// Words that describe a release rather than name a film. A source label is often the only clue an
// HLS provider gives before the player opens it: `480p · Hindi · Bowler XVIII (Citadel)` is a
// perfectly valid stream, and the wrong title for the row that asked for The Office.
/** The codec a release name states, when no probe measured the container. */
function codecFromName(name) {
  const n = String(name || '').toLowerCase();
  if (/\b(hevc|x265|h265)\b/.test(n)) return 'hevc';
  if (/\bav1\b/.test(n)) return 'av1';
  if (/\b(vp9)\b/.test(n)) return 'vp9';
  if (/\b(x264|h264|avc)\b/.test(n)) return 'h264';
  return null;
}

/** The codec a URL states, when neither a probe nor the release name did. Tube CDNs bake it into the
 *  path ("-480p-av1.mp4", ".../hevc/..."), and for those copies the address is the only witness the
 *  hub gets before the player opens it. Without it an AV1 copy sailed past the decoder gate with an
 *  unstated codec and handed the TV a picture it cannot decode: sound, black screen. */
function codecFromUrl(url) {
  const u = String(url || '').toLowerCase();
  if (/(?:^|[\/\-_.])(av0?1)(?:$|[\/\-_.])/ .test(u)) return 'av1';
  if (/(?:^|[\/\-_.])(hevc|h265|x265)(?:$|[\/\-_.])/ .test(u)) return 'hevc';
  if (/(?:^|[\/\-_.])(vp9|vp09)(?:$|[\/\-_.])/ .test(u)) return 'vp9';
  if (/(?:^|[\/\-_.])(h264|avc1?)(?:$|[\/\-_.])/ .test(u)) return 'h264';
  return null;
}

const LABEL_NOISE = new Set([
  '480p', '720p', '1080p', '1440p', '2160p', '4k', 'uhd', 'hdr', 'hdr10', 'sdr', 'dv', 'dolby',
  'vision', 'atmos', 'hindi', 'english', 'tamil', 'telugu', 'malayalam', 'kannada', 'bengali',
  'marathi', 'punjabi', 'urdu', 'gujarati', 'spanish', 'french', 'german', 'japanese', 'korean',
  'chinese', 'arabic', 'russian', 'portuguese', 'italian', 'dutch', 'turkish', 'thai', 'vietnamese',
  'indonesian', 'multi', 'dual', 'audio', 'sub', 'subs', 'subtitle', 'subtitles', 'web', 'webrip',
  'webdl', 'bluray', 'blu', 'ray', 'hdtv', 'dvdrip', 'dvd', 'remux', 'proper', 'repack', 'extended',
  'uncut', 'director', 'imax', 'cam', 'hdrip', 'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'av1',
  '10bit', '8bit', 'mb', 'gb', 'kb', 'fps', 'hls', 'dash', 'stream', 'direct', 'auto', 'best',
  'source', 'season', 'episode', 'series', 'movie', 'special', 'complete',
  // Three-letter language codes are common in parentheses: `(Eng)`, `(Hin)`, `(Tam)`.
  'eng', 'hin', 'tam', 'tel', 'mal', 'kan', 'ben', 'mar', 'pan', 'urd', 'guj', 'spa', 'fre',
  'fra', 'ger', 'deu', 'jpn', 'kor', 'chi', 'zho', 'ara', 'rus', 'por', 'ita', 'dut', 'nld',
  'tur', 'tha', 'vie', 'ind', 'ddp', 'ddp5', 'aac2', 'ac3', 'eac3', 'truehd', 'flac', 'opus',
  // Edition words sit in parentheses as often as titles do: `(Unrated)`, `(Theatrical)`.
  'unrated', 'rated', 'theatrical', 'directors', 'collectors', 'edition', 'version', 'dubbed',
  'dub', 'subbed', 'remastered', 'restored', 'anniversary', 'criterion', 'ultimate', 'final',
  'limited', 'international', 'original', 'classic', 'cut',
]);

const LABEL_STOPWORDS = new Set(['the', 'and', 'of', 'for', 'with']);

/** The words in a label that could name a film, with quality, language and edition tags removed. */
function labelWords(text) {
  const clean = String(text || '').toLowerCase()
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\bs\d{1,2}e\d{1,3}\b/g, ' ')
    .replace(/\b\d{1,2}x\d{1,3}\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return clean.split(/\s+/).filter((w) => w.length >= 3 && !/^\d+$/.test(w)
    && !LABEL_NOISE.has(w) && !LABEL_STOPWORDS.has(w)
    && !/^(?:aac|ac3|eac3|ddp|dd|h26[45]|x26[45]|hevc|avc|av1|hdr|uhd|1080|720|480|2160|1440)/.test(w));
}

function looksLikeAnotherTitle(candidate, title) {
  const words = labelWords(candidate);
  if (!words.length) return false;
  const wanted = labelWords(title);
  if (!wanted.length) return false;
  const clean = String(candidate || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  return !wanted.some((w) => clean.includes(w));
}

/** The URL itself is stronger evidence than a provider's label when it names the requested title. */
function urlLooksLikeTitle(url, title) {
  const wanted = labelWords(title);
  if (!wanted.length) return false;
  let text;
  try {
    text = decodeURIComponent(String(url || '')).toLowerCase();
  } catch (e) {
    text = String(url || '').toLowerCase();
  }
  return wanted.some((w) => text.includes(w));
}

// Provider/service words that say who serves a copy, not what film it is.
const RELEASE_SERVICE_WORDS = new Set([
  'amazon', 'prime', 'video', 'netflix', 'hotstar', 'disney', 'hulu', 'max', 'apple', 'paramount',
  'peacock', 'jiocinema', 'zee', 'sony', 'youtube', 'archive', 'internet', 'org', 'direct',
  'adaptive', 'torrent', 'hls', 'dash', 'stream', 'source', 'file', 'mp4', 'mkv', 'web', 'dl',
  'opensubtitles', 'subtitle', 'subtitles',
]);

/**
 * Interface text that leaked into data. An upstream scraper echoing its own empty-state hint ("Nothing
 * here? Hunt it down") arrives wearing the costume of a release name; sentence punctuation or an emoji
 * says prose, and prose claims nothing about the film, so every name guard stays silent around it.
 */
function isProseLabel(label) {
  const s = String(label || '');
  return /[?!]/.test(s) || /\p{Extended_Pictographic}/u.test(s);
}

/**
 * A label that names a release, not just a quality/size/service. `Titan VII - Direct MP4` on a page
 * for Schindler's List is a different film (or a lure); `1080p · 3.15 GB`, `Hindi`, `Amazon Prime
 * Video` and `Archive.org · 415 MB` are copy descriptions and stay eligible. An explicit pick is
 * still refused here: playing the wrong film is worse than saying that copy is not this title.
 */
function labelNamesARelease(label, title) {
  if (isProseLabel(label)) return false;
  const words = labelWords(label).filter((w) => !RELEASE_SERVICE_WORDS.has(w));
  if (!words.length) return false;
  const wanted = labelWords(title);
  if (!wanted.length) return false;
  const clean = String(label || '').toLowerCase();
  if (wanted.some((w) => clean.includes(w))) return false;
  return true;
}

const labelOf = (s) => (s && (s.label || s.provider || s.id)) || 'source';
const releaseLabelOf = (s) => s?._releaseLabel ?? labelOf(s);

/**
 * Does this copy's own name disagree with the title the page is about? Two tests: the label is a
 * release name for something else, or a parenthetical names another show. Auto-play treats a yes as
 * "do not silently hand this over"; a person choosing the copy by name overrules it (see the play
 * ladder), because they are the only one who can decide that a provider mislabelled the right film.
 */
function nameIsntTheTitle(label, title) {
  return labelNamesARelease(label, title) || labelNamesOtherTitle(label, title);
}

/* The page was opened on one catalogue entry and its own code sits inside the title the viewer pressed
   (`freejav:123av:ult-058` under "ULT-058 - Teen Hunting Vol.06"). An aggregator that answers with only
   its house name ("FreeJav") has said nothing at all about the film; a bare service word is silence, not
   a claim, and silence must not read as contradiction. The code carried by the pressed identity IS the
   confirmation left, so a copy bearing it passes the name guards even when its own label says nothing. */
function identityConfirmsTitle(identity, title) {
  const parts = String(identity || '').split(':');
  const code = (parts[parts.length - 1] || '').toLowerCase();
  if (code.length < 4) return false;
  return String(title || '').toLowerCase().includes(code);
}

/* Strips the carrier's own name out of a copy's label. Aggregators answer with only their house name
   ("FreeJav") far more often than they name the release; left whole, that word reads as a claim about
   another picture and kills the only copy on the page. What survives stripping the house words is what
   the copy says about the film itself — usually nothing at all, and nothing stays silence. */
function withoutHouseWords(label, addon) {
  const raw = String(label || '');
  const words = labelWords(raw);
  if (!words.length) return raw;
  const house = [addon && addon.id, addon && addon.name, addon && addon.transportName]
    .flatMap((n) => labelWords(String(n || '')).map((w) => w.toLowerCase()));
  if (!house.length) return raw;
  const rest = words.filter((w) => !house.includes(w.toLowerCase()));
  return rest.length === words.length ? raw : rest.join(' ');
}

/**
 * The season/episode a file name states, or null. A season pack or an aggregator that answers the
 * wrong episode is the other way a "play S01E01" turns into a different programme; unlike a release
 * name, this is a fact about the copy, so it is never allowed to override the requested episode.
 */
function episodeInLabel(label, ep) {
  if (!ep) return true;
  const m = /(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,3})(?:[^0-9]|$)/i.exec(String(label || ''));
  if (!m) return true;
  return Number(m[1]) === Number(ep.season) && Number(m[2]) === Number(ep.episode);
}

/**
 * A parenthetical in a label is where providers put the real title: `(Citadel)`, `(2005)`, `(US)`.
 * Only trust it when the rest of the label also carries title-like words. `S01E01 (Pilot)` is an
 * episode reference, not a claim about a different show.
 */
function labelNamesOtherTitle(label, title) {
  const text = String(label || '');
  const parens = [...text.matchAll(/\(([^)]{3,80})\)/g)].map((m) => m[1]);
  if (!parens.length) return false;
  const outside = labelWords(text.replace(/\([^)]*\)/g, ' '));
  if (!outside.length) return false;
  const wanted = labelWords(title);
  // The label already names the requested show outside the parentheses; the parenthetical is then
  // an episode, edition or language (`The Office (Pilot)`), not a claim about a different film.
  if (wanted.length && outside.some((w) => wanted.includes(w))) return false;
  return parens.some((part) => looksLikeAnotherTitle(part, title));
}

/**
 * The copies the Quality menu offers. A source whose own name is another release stays on the list
 * with `mislabeled: true` and sorts after the honest ones: hiding it took the better copy out of the
 * viewer's reach, and the only person who can tell a mislabelled file from a wrong film is the one
 * watching it.
 */
/**
 * The copy's resolution in initials — `1080P`. A file's name is not a quality: `Titan VII - Direct
 * MP4` says nothing about the picture, and the app's source rows need one word the viewer can
 * compare copies by. Order of trust: the addon's own field, then the label, then the tagline.
 */
/**
 * Attach the two quality facts that stop a row being just a string: `band` (the picture size — probed when
 * a file has been measured, otherwise read off the release name) and `grade` (how that picture was made:
 * camcorder, DVD screener, web rip, BluRay). One parser for both, core/quality.js, shared with the ranking
 * rule and the picker, so `2160p · CAM` on a sheet and the copy the walk seats say the same thing.
 * Unknowns stay absent: an unlabelled row is not a low-grade row.
 */
function attachQuality(sources) {
  for (const s of sources) {
    if (!s) continue;
    // A row measured after it was labelled must be graded again: `1080p BluRay` in the uploader's name and
    // a file that actually draws 720 lines is a mislabel, and the tier filter would otherwise seat a 720-row
    // under a "1080p" heading. Cheap (a regex over strings the row already carries) and idempotent.
    const q = qualityCore.describe(s, s.heightPx);
    s.band = q.band;
    s.bandRank = q.bandRank;
    s.bandFrom = q.bandFrom;
    s.grade = q.grade;
    s.gradeName = q.gradeName;
    s.gradeRank = q.gradeRank;
    s.gradeFrom = q.gradeFrom;
    // The peer count, stated once for every surface under one name. Add-ons spell it `seeders`, an engine
    // reports what it has seen, and a client should not have to know which of the three spoke. Unknown
    // stays absent rather than becoming 0 — "nobody counted" and "nobody is sharing" are different answers
    // to a viewer holding a remote.
    const peers = qualityCore.peersOf(s);
    if (peers !== null) s.peers = peers;
    if (q.resolution || s.resolution) s.resolution = q.resolution;
  }
  return sources;
}

function resolutionOf(source) {
  // One parser for every surface (core/quality.js): the initials a row prints come from the same band the
  // ranking rule scores on and the manual switch offers, so `1080P` on the sheet, `1080p` in the picker and
  // the tier the viewer can choose are the same statement about the same file.
  const q = qualityCore.describe(source, source && source.heightPx);
  return q.resolution;
}

/**
 * Does this label state the exact episode being asked for? `episodeInLabel` answers true for a label
 * that states no episode at all, so this is the stronger test: the file names the episode itself.
 * Aggregators name files after themselves ("Titan VII - S01E01 Direct MP4"), and the episode number is
 * then the only identity claim the copy makes — and it is a correct one. Treating the unfamiliar
 * house name as another film was refusing a copy of the right episode.
 */
function statesTheEpisode(label, ep) {
  if (!ep || !ep.season || !ep.episode) return false;
  const text = String(label || '');
  if (!/(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,3})(?:[^0-9]|$)/i.test(text)) return false;
  return episodeInLabel(text, ep);
}

/**
 * Presses in a row, per gateway copy, on which the hub's own read produced not one byte.
 *
 * The retry the player makes is what warms a cold torrent, so one or two zero-byte presses mean
 * nothing — they are the hub's own reader still open on the copy, still waiting. What they add up to is
 * the point: a third press that finds the same open read having heard nothing is the hub watching a copy
 * that is not answering, and the viewer has been told "preparing" for a minute. A copy that hands over a
 * byte clears this, and so does pressing again after the window closes.
 */
const noByte = new Map(); // hash:file -> { streak, since, at }
function noByteKey(who) {
  return who && who.hash ? String(who.hash) + ':' + who.fileId : '';
}
function noteNoByte(who, waitedMs) {
  const k = noByteKey(who);
  if (!k) return 0;
  const now = Date.now();
  const last = noByte.get(k);
  const prev = last && last.at + PLAY_NOBYTE_WINDOW_MS >= now ? last : null;
  const streak = (prev?.streak || 0) + 1;
  const since = prev?.since ?? now - Math.max(0, Number(waitedMs) || 0);
  noByte.set(k, { streak, since, at: now });
  // Entries are only ever added here and expire when the copy is asked about again, so a hub that met a
  // handful of dead torrents does not carry them forever.
  if (noByte.size > 200) for (const [k2, v] of noByte) if (v.at + PLAY_NOBYTE_WINDOW_MS < now) noByte.delete(k2);
  return streak;
}
function clearNoByte(who) {
  const k = noByteKey(who);
  if (k) noByte.delete(k);
}

const recentHlsFailures = new Map();
function hlsFailureKey(identity, streamId, source) {
  return JSON.stringify([identity, streamId, source._addon, source._renditionKey || merge.sourceKey(source)]);
}
function rememberHlsFailure(key, message) {
  recentHlsFailures.delete(key);
  recentHlsFailures.set(key, { message, until: Date.now() + PLAY_HLS_RETRY_MS });
  if (recentHlsFailures.size > 256) recentHlsFailures.delete(recentHlsFailures.keys().next().value);
}

// One measured rate per file, for as long as it counts as an answer about that file. This is not a ranking
// cache and it never promotes a copy: a seat that measured below its own bitrate bar stays on the list and
// stays last-resort-eligible exactly as before. What it removes is the walk opening another 1 s window on
// a copy this hub timed seconds ago, which is where a press on a marginal link spends its patience.
const rateMemory = new Map(); // hash/fileId -> { mbps, needMbps, at }
function noteRate(who, mbps, needMbps) {
  const k = noByteKey(who);
  if (!k || !Number.isFinite(mbps)) return;
  rateMemory.set(k, {
    mbps, needMbps: Number.isFinite(needMbps) ? needMbps : null, at: Date.now(),
    // Which engine this number belongs to. Prepared copies and their buffers do not survive an engine
    // switch, so a throughput answer recorded against the previous one is not an answer at all.
    epoch: gateway.engineGeneration(),
  });
  if (rateMemory.size > 200) {
    for (const [k2, v] of rateMemory) if (v.at + PLAY_RATE_MEMORY_MS < Date.now()) rateMemory.delete(k2);
  }
}
function recallRate(who) {
  const k = noByteKey(who);
  const hit = k ? rateMemory.get(k) : null;
  if (!hit) return null;
  if (hit.at + PLAY_RATE_MEMORY_MS < Date.now()) { rateMemory.delete(k); return null; }
  if (hit.epoch !== gateway.engineGeneration()) { rateMemory.delete(k); return null; }
  return hit;
}
/*
 * Honest copy-health flags for the quality menu - payload only: nothing is reordered, dropped or
 * renamed here. `dead` says the ranking has already marked this copy down (a host that refused bytes,
 * or a zero-seeder copy while probing is on). `empty` says the addon's own count states nobody is
 * sharing this torrent, so there is nothing to fetch from that swarm right now. A count the addon
 * never stated stays false rather than guessed: unknown is not empty, the same discipline `peersOf`
 * keeps. Clients grey out what they are told; the hub only tells.
 */
function markCopyHealth(rows) {
  for (const s of rows || []) {
    if (!s || typeof s !== 'object') continue;
    const seeders = Number(s.seeders);
    s.dead = s.status === 'down' || s.deadSwarm === true;
    s.empty = s.kind === 'torrent' && Number.isFinite(seeders) && seeders === 0;
  }
  return rows;
}

function listAlternatives(candidates, source, title, ep = null) {
  const others = candidates.filter((s) => s !== source);
  // Entries that are links to a watch service rather than files — the same predicate play() uses to
  // refuse them (`link === true || kind === 'link'`). Add-ons dress those up as streams ("Join the
  // Discord server", "Donation needed.", "Watch on X"); beside real copies in Quality they read as
  // one more quality choice, which they are not. Kept out while real files remain; when a title has
  // nothing but links the list stays whole, so the "watch it on X" option is never hidden away —
  // the ranking rule already seats those last.
  const files = others.filter((s) => !(s.link === true || s.kind === 'link'));
  const base = files.length ? files : others;
  // A copy whose parenthetical names a different title, or whose own SxxEyy is another episode,
  // is not a quality choice — it is a different programme. Keep them out of Quality while any
  // honest copy remains; if every copy is odd, keep the list (flagged) rather than empty it.
  const honest = base.filter((s) => !labelNamesOtherTitle(releaseLabelOf(s), title)
    && episodeInLabel(releaseLabelOf(s), ep));
  const pool = honest.length ? honest : base;
  const flagged = pool.map((s) => (
    // The episode number in the file's own name outranks an unfamiliar house name on it.
    nameIsntTheTitle(releaseLabelOf(s), title) && !statesTheEpisode(releaseLabelOf(s), ep)
      ? Object.assign({}, s, { mislabeled: true }) : s
  ));
  // Best first, exactly as the ranking rule left it, with mislabelled copies after the honest ones. This
  // function reorders nothing else: "sorted best-first but never hiding options" means the order comes from
  // the rules and the list stays whole.
  flagged.sort((a, b) => (a.mislabeled === true ? 1 : 0) - (b.mislabeled === true ? 1 : 0));
  return flagged.slice(0, ALT_MAX).map((s) => {
    const q = qualityCore.describe(s, s.heightPx);
    const o = Object.assign({}, s, {
      // Every row states its size class and its source print, in the same words the picker ranked on. An
      // unknown stays absent rather than becoming an empty box or a made-up grade.
      resolution: s.resolution || q.resolution,
      band: s.band || q.band,
      grade: s.grade || q.grade,
      gradeName: s.gradeName || q.gradeName,
      // The swarm count as the last answer stated it, and `null` renders as "peers unknown", never as 0.
      // The live count for a copy nobody has opened yet costs an engine round trip per row, so this route
      // never pays one: the walk's own `engineHoldings` reads the engine's whole list in a single call and
      // logs `PLAY ENGINE HELD shelf=N engine=N usable=N`, which is where tonight's numbers come from.
      peers: qualityCore.peersOf(s),
    });
    // Copy health stated once, here, so every surface carrying these rows can grey out what the
    // ranking already knows is dead or empty. Flags only - the order above is untouched.
    markCopyHealth([o]);
    // The picker needs to say which copy speaks the household's language before anyone presses it.
    // Measured tracks only - a filename claim ("Hindi Dub") is not evidence, same rule as hasAudioTrack.
    const langs = (Array.isArray(o.audioTracks) ? o.audioTracks : [])
      .map((t) => (t && media.langOf(t.language)) || null).filter(Boolean);
    const uniq = Array.from(new Set(langs));
    if (!uniq.length) return o;
    return o === s ? Object.assign({}, o, { audioLanguages: uniq }) : Object.assign(o, { audioLanguages: uniq });
  });
}

/**
 * The Quality control's state, in the shape both clients draw it from: the level this title is pinned to
 * (`current`, null when the hub is choosing), and the levels its copies can honestly be switched to.
 * `detail`/`nextAction` are what make a refusal inside a pinned level actionable instead of mysterious —
 * "the 1080p copies you picked did not start" is a different problem from "this title has nothing", and
 * the viewer holding the remote is the only one who can decide whether to drop a level.
 */
function qualityBody(q) {
  if (!q) return null;
  return {
    current: q.applied || null,
    auto: !q.applied,
    asked: q.asked || null,
    unavailable: q.chosen && !q.applied ? q.chosen : null,
    offered: q.offered || [],
    // The pairing a pinned press settled on, so the sheet can say "picture 1080p, Hindi sound from the
    // 720p copy" instead of leaving the viewer to notice the language silently is not theirs.
    mixedFrom: q.mixedFrom || null,
    // And when that pairing was impossible: why, in machine-readable form, rather than a band that moved.
    mixBlocked: q.mixBlocked || null,
  };
}

/** A sentence naming the other levels this title really has, for a refusal that stayed inside one tier. */
function tierAdvice(q) {
  if (!q || !q.applied || !(q.offered || []).length) return null;
  const others = q.offered.filter((t) => t.band !== q.applied);
  if (!others.length) return null;
  return 'The ' + q.applied + ' copies you chose are the only ones this press will try. Other levels this'
    + ' title has: ' + others.map((t) => t.name + ' (' + t.count + ')').join(', ') + '.'
    // A pinned level that had to borrow its sound from another copy says so here too: the other levels
    // listed are NOT a suggestion to drop down, and a viewer who sees "Hindi from the 720p" must be able
    // to tell that from "the picture went to 720p".
    + (q.mixedFrom
      ? ' Sound stays paired: ' + (ranking.LANG_NAMES[q.mixedFrom.language] || q.mixedFrom.language)
        + ' comes from ' + (q.mixedFrom.band ? q.mixedFrom.band + ' ' : '')
        + (q.mixedFrom.label || 'another copy') + ' while the picture keeps ' + q.applied + '.'
      : '');
}

/**
 * Where a Play press spent its seconds, logged as one line per press.
 *
 * "Play takes a minute" is the complaint, and without the split every fix for it is a guess: this is the
 * same wall clock the viewer waits, broken into the steps that cost it. Phases are summed across every
 * copy a press walks, so the line reads as the press rather than as one candidate.
 */
function playClock(identity) {
  const start = Date.now();
  const phases = new Map();
  const counts = { sources: 0, seats: 0, tries: 0 };
  return {
    counts,
    mark(name, ms) { if (ms > 0) phases.set(name, (phases.get(name) || 0) + ms); },
    /** Await one step and keep what it cost, without changing what it returns. */
    async time(name, fn) {
      const at = Date.now();
      try { return await fn(); } finally { this.mark(name, Date.now() - at); }
    },
    report(answer) {
      const parts = [...phases.entries()]
        .filter(([, ms]) => ms >= 5)
        .sort((a, b) => b[1] - a[1])
        .map(([name, ms]) => name + '=' + ms + 'ms');
      log('PLAY TIMING', identity, 'total=' + (Date.now() - start) + 'ms',
        'status=' + ((answer && answer.status) || '?'),
        'sources=' + counts.sources, 'seats=' + counts.seats, 'tries=' + counts.tries,
        // A press that seated inside a level the viewer picked must say so on the same line: "the 1080p
        // choice buffered" and "auto chose 1080p and buffered" are different bugs to chase.
        ...(this.quality && this.quality.applied
          ? ['tier=' + this.quality.applied
            + ' copies=' + (this.quality.offered.find((t) => t.band === this.quality.applied) || {}).count]
          : []),
        parts.join(' ').slice(0, 300));
    },
  };
}

/**
 * Did the host refuse this hub, rather than merely stay silent?
 *
 * A 401/403/404/410/451 is a verdict about this connection or the stored address: asking again in a
 * couple of seconds finds the same wall. Silence — a timeout, no bytes, a dropped socket — is a copy
 * that may still wake. The picker's warming bargain is only honest for the second kind, so the two
 * must be told apart before an answer is chosen.
 */
function isRefusal(text) {
  return /(?:HTTP\s*)?(?:401|403|404|410|451)\b|forbidden|blocked|geo-?blocked/i.test(String(text || ''));
}

/**
 * Round 58: one sentence naming which sources were quiet while a press failed. shelfReport() already keeps
 * per-source state; failure bodies carry this so the viewer's card can diagnose the outage instead of
 * shrugging with "no playable source". Returns null when nothing is worth saying.
 */
function carrierCensus() {
  try {
    const rows = (addons.shelfReport() || []).filter((r) => r && r.enabled && !r.native);
    if (!rows.length) return null;
    const dead = rows.filter((r) => r.state !== 'answering');
    if (!dead.length) return null;
    return (rows.length - dead.length) + ' of ' + rows.length + ' sources answering; quiet now: '
      + dead.slice(0, 4).map((r) => r.id + ' (' + String(r.state) + ')').join(', ');
  } catch (e) { return null; }
}

/** True while every installed source this hub can serve from is in a refusal or failure cooldown. */
function allSourcesQuiet() {
  try {
    const rows = (addons.shelfReport() || []).filter((r) => r && r.enabled && !r.native);
    return rows.length > 0 && rows.every((r) => r.state !== 'answering');
  } catch (e) { return false; }
}

/**
 * What this hub's engine already holds, read once per press and keyed by info hash.
 *
 * An add-on shelf is a photograph of a swarm taken whenever someone last looked at it. Measured on
 * `imdb:tt7526136`: nine copies came off a cached shelf, four of them stating no seeder count at all, and
 * every one that reached the engine sat at "Torrent added, 0 files, peers=0" for over a minute because
 * nobody in those swarms has metadata — while that same TorrServer carried another release of the same
 * film at 409 peers. Nothing in the play path had ever asked it. A copy the engine can already name costs
 * this press no cold add and no metadata round trip; a copy it has never heard of may still be perfect and
 * simply has to pay first. Ranking cannot tell those apart without being told.
 *
 * The list route alone is not trustworthy about peers — measured here, entries whose list row reports
 * `peers=0` answer a per-hash status with live peers — so anything the list under-reports is confirmed
 * individually, bounded to the seats a press could actually try. An engine that will not answer leaves the
 * map empty, and the press is ranked exactly as it was before this function existed.
 */
async function engineHoldings(want, identity, held, episode) {
  if (gateway.MODE !== 'http' || !Array.isArray(want) || !want.length) return held;
  const at = Date.now();
  let listed = [];
  try {
    listed = await gateway.resident(ENGINE_HOLD_LIST_MS, episode);
  } catch (e) {
    // gateway.resident() does not throw today; a surprise here is still only a missing fact.
    log('PLAY ENGINE HELD FAILED', identity, String((e && e.message) || e));
    listed = [];
  }
  for (const t of listed) {
    if (t && t.hash && want.includes(t.hash)) {
      held.set(t.hash, { peers: Number(t.peers) || 0, files: Number(t.files) || 0,
        hasEpisode: !!t.hasEpisode, episodeHeadBytes: Number(t.episodeHeadBytes) || 0 });
    }
  }
  // Confirm the ones the list claims are unpeered, because that is where the list and the status route
  // disagree in practice. `gateway.peers` answers null when the engine is idle or does not know the hash —
  // an unknown number stays unknown rather than becoming a zero the ranking would punish.
  const unsure = want.filter((h) => held.has(h) && held.get(h).peers === 0)
    .slice(0, ENGINE_HOLD_CONFIRM_SEATS);
  if (unsure.length) {
    await Promise.all(unsure.map(async (h) => {
      let n = null;
      try { n = await gateway.peers(h); } catch (e) { n = null; }
      if (Number.isFinite(n)) held.get(h).peers = n;
    }));
  }
  const live = [...held.values()].filter((v) => v.peers > 0 || v.files > 0).length;
  log('PLAY ENGINE HELD', identity,
    'shelf=' + want.length, 'engine=' + held.size, 'usable=' + live, 'ms=' + (Date.now() - at));
  return held;
}

async function pickAndPlay(identity, profile, wanted, type, opts = {}) {
  const clock = playClock(identity);
  const answer = await pickMeasured(identity, profile, wanted, type, opts, clock);
  clock.report(answer);
  return answer;
}

/*
 * The warming memo — one honest "not ready yet", replayed instead of re-walked.
 *
 * Measured on the household hub: while a title was not ready, the player re-pressed /app/v1/play every
 * retryAfterMs (observed at 1 s), and every press re-walked the title and re-asked the engine, so one
 * warming answer became a storm of identical questions — part of what drove the engine's list to hang
 * under load. The last warming answer per press shape is kept in memory and replayed for at least the
 * retryAfterMs it advertised: the same body, the same honesty, zero engine seconds. Only `warming` is
 * memorised, and only for the wait it asked for; a playable 200 or a 404 is a claim about the title
 * rather than about time, so it clears the memo and the next press walks again.
 */
const warmingMemo = new Map();
const WARMING_MEMO_MAX = 256;

/*
 * The answer memo — a playable 200 replayed for a minute instead of re-walked.
 *
 * The warming memo above replays "not ready yet"; this one replays "ready", which is the half the viewer
 * actually presses twice: Try again after a stall, leaving and coming back, a second screen asking for the
 * same title. Forty-five seconds is long enough to cover the habit and short enough that a dead swarm is
 * not quoted as alive forever; anything that changes the ranking (a switch, an addon toggle, a different
 * exclusion list) either misses the key by construction or clears the whole memo.
 */
const answerMemo = new Map();
const ANSWER_MEMO_MAX = 64;
const ANSWER_MEMO_MS = 45_000;
function answerMemoGet(key) {
  const hit = answerMemo.get(key);
  if (!hit) return null;
  if (Date.now() >= hit.until) { answerMemo.delete(key); return null; }
  return hit;
}
function answerMemoSet(key, picked) {
  if (!picked || picked.status !== 200 || !picked.body || !picked.body.url) return;
  answerMemo.set(key, { status: 200, body: picked.body, at: Date.now(), until: Date.now() + ANSWER_MEMO_MS });
  while (answerMemo.size > ANSWER_MEMO_MAX) answerMemo.delete(answerMemo.keys().next().value);
}

/**
 * Everything about a press that can change its answer. positionMs and fast are deliberately out: they
 * describe where the viewer is and how impatient they are, not which copies exist.
 */
function playMemoKey(body, profile) {
  return JSON.stringify([
    String(body.identity || ''), String(body.type || ''), String((profile && profile.id) || ''),
    String(body.provider || ''),
    body.source ? String(body.source.id || body.source.label || body.source.provider || '') : '',
    body.season == null ? '' : String(body.season),
    body.episode == null ? '' : String(body.episode),
    String(body.container || ''),
    Array.isArray(body.codecs) ? body.codecs.join(',') : String(body.codecs || ''),
    String(body.quality || ''),
    Math.max(0, Math.floor(Number(body.positionMs) || 0)),
    body.ladder === true, body.nativeHls === true, body.torrentClient === true,
    Number(body.displayMaxHeight) || 0, body.reprobe === true,
    Array.isArray(body.exclude) ? body.exclude.join('|') : String(body.exclude || ''),
    String(body.audio || ''), String(body.sub || ''),
  ]);
}

function playMemoGet(key) {
  const hit = warmingMemo.get(key);
  if (!hit) return null;
  if (Date.now() >= hit.until) { warmingMemo.delete(key); return null; }
  return hit;
}

function playMemoSet(key, picked) {
  const body = picked && picked.body;
  const retry = Number(body && body.retryAfterMs) || 0;
  if (picked && picked.status === 503 && body && body.warming && retry > 0) {
    warmingMemo.set(key, { status: picked.status, body, until: Date.now() + retry });
    while (warmingMemo.size > WARMING_MEMO_MAX) warmingMemo.delete(warmingMemo.keys().next().value);
    warmBudgetNote(key, String((body && body.identity) || ''));
    log('PLAY WARMING MEMO', String(body.identity || ''), 'kept for ' + retry + 'ms');
  } else {
    // A definitive answer supersedes any earlier wait: the next press must walk again rather than
    // replay a "not ready yet" the title has already outgrown. The patience accounting resets with it.
    warmingMemo.delete(key);
    warmBudget.delete(key);
  }
}

/*
 * The warming budget — how much "not ready yet" one press shape may be handed before the hub must
 * settle for an honest degraded seat instead of another silent wait.
 *
 * The lesson from the cold titles that never woke: the player re-pressed on every retryAfterMs, the
 * hub answered warming each time, and the viewer's own patience ran out before the swarm did — the
 * screen went quiet with the title still unanswered. Every walked warming answer spends one strike
 * against this press shape; once the strikes or the elapsed time pass the budget, the next press
 * converts a would-be warming answer into the PLAY_FLOOR policy applied to patience itself: seat the
 * best copy that exists, marked degraded at its measured rate, so the viewer judges a real picture
 * instead of watching the same spinner. Memo replays never reach the walk, so they never spend a
 * strike; only walked presses do. A definitive answer (200 or 404) clears the accounting above.
 */
const warmBudget = new Map();
const WARM_BUDGET_MAX = 256;
const PLAY_WARM_BUDGET_MS = Number(process.env.PLAY_WARM_BUDGET_MS || 30000);
const PLAY_WARM_STRIKE_MAX = Number(process.env.PLAY_WARM_STRIKE_MAX || 4);

// Direct addon links are signed and unique per press, so a per-url memory never meets the next press:
// the copy that went silent two minutes ago looks brand new now. Silence is a fact about the HOST, not
// about one url — remember it there for a few minutes, escalating with repeats, and let the picker skip
// it while other copies stand. Dead-host bookkeeping elsewhere covers 4xx refusals; this covers hosts
// that answer headers and then say nothing, which is the EETHA-shaped failure.
const quietHost = new Map(); // host -> { until, strikes }
const QUIET_HOST_STEP_MS = 3 * 60 * 1000;
const QUIET_HOST_MAX_MS = 15 * 60 * 1000;
function hostKeyOf(url) {
  try { return new URL(String(url || '')).host; } catch (e) { return ''; }
}
function markQuietHost(url) {
  const h = hostKeyOf(url);
  if (!h) return;
  const cur = quietHost.get(h);
  const strikes = (cur && cur.until > Date.now() ? cur.strikes : 0) + 1;
  quietHost.set(h, { until: Date.now() + Math.min(QUIET_HOST_MAX_MS, strikes * QUIET_HOST_STEP_MS), strikes });
}
function quietHostFor(url) {
  const h = hostKeyOf(url);
  if (!h) return null;
  const s = quietHost.get(h);
  if (!s) return null;
  if (s.until < Date.now()) { quietHost.delete(h); return null; }
  return s;
}

function warmBudgetNote(key, identity) {
  const w = warmBudget.get(key) || { strikes: 0, first: Date.now(), spent: false };
  w.strikes += 1;
  if (!w.spent && (w.strikes >= PLAY_WARM_STRIKE_MAX
      || Date.now() - w.first >= PLAY_WARM_BUDGET_MS)) {
    w.spent = true;
    log('PLAY WARMING BUDGET SPENT', identity, 'strikes=' + w.strikes);
  }
  warmBudget.set(key, w);
  while (warmBudget.size > WARM_BUDGET_MAX) warmBudget.delete(warmBudget.keys().next().value);
  return w;
}

function warmBudgetSpent(key) {
  const w = warmBudget.get(key);
  return !!(w && w.spent);
}

/**
 * Run the ranking over a gate's own rows, in this process, without touching anything outside it.
 *
 * Why this exists: the seat order is a claim about the arithmetic in `pickMeasured`, and the only gates
 * that could see it were ones that spawn a whole hub on a port. A gate that opens no port cannot reach
 * that arithmetic at all, so the previous liveness gate read the shelf instead of the ranking, and the
 * defect it was written to catch - an uncounted swarm losing only to a size bonus - sat in the arithmetic
 * undisturbed. This hands the same rows to the same function, reads the terms back through `seatReport`,
 * and returns before anything is measured, minted or fetched.
 *
 * It is deliberately not a second ranking: no comparator is reimplemented here, and the numbers the gate
 * asserts on are the ones `rankDown`/`cutScore`/`seedersOf` produced for the real sort.
 */
/** One gate row -> the source shape the ranking already reads. Unknown stays absent, never 0. */
function rankOnlyRow(raw) {
  const s = {
    provider: 'torrent', kind: 'torrent', _addon: 'gate-fixture',
    label: String((raw && (raw.label || raw.name)) || 'copy'),
    quality: (raw && raw.quality) || null, band: (raw && raw.band) || (raw && raw.quality) || null,
    sizeBytes: Number.isFinite(raw && raw.sizeBytes) ? raw.sizeBytes : null,
    status: (raw && raw.status) || null, link: null,
    videoCodec: (raw && raw.videoCodec) || null,
  };
  if (raw && raw.kind) s.kind = raw.kind;
  // The peer field is copied exactly as stated. A gate row that says `peers: null` means "nobody has
  // counted this", which is the whole distinction this gate is about; `Number(null)` anywhere in this
  // path would collapse it back into a dead swarm and the check would pass for the wrong reason.
  if (raw && Object.prototype.hasOwnProperty.call(raw, 'peers')) s.peers = raw.peers;
  if (raw && Object.prototype.hasOwnProperty.call(raw, 'seeders')) s.seeders = raw.seeders;
  return s;
}

async function rankOnlySources(sources) {
  if (!Array.isArray(sources) || !sources.length) {
    return { error: 'rankOnly needs a non-empty sources[] to rank', status: 400 };
  }
  const rows = sources.filter((r) => r && typeof r === 'object').map(rankOnlyRow);
  const clock = playClock('gate:rank-only');
  // The item the ranking scores against: the same fields a shelf's tile carries, and nothing that could
  // veto a seat (no per-profile size cap, no language list, no pinned level). A veto here would be the
  // gate measuring the fixture rather than the liveness rung.
  const item = {
    identity: 'gate:rank-only', type: 'movie', name: 'Gate Fixture', year: '2026',
    sources: rows.map((s) => Object.assign({}, s)),
  };
  // `seatFixture` routes these rows into `candidates` and restates no explicit copy, so every row enters
  // the same `tierSeats` filter, the same `cutScore` sort and the same comparator chain a real press uses.
  // Nothing in the module is instrumented globally: the report is handed to one call and this process has
  // no other listener.
  //
  // The seat decision sits behind the rules pipeline, which is asynchronous even when every rule answers
  // synchronously, so this waits for `seatReport` rather than assuming a tick. It waits on the report and
  // never on the walk that follows it - the promise is caught so a later failure cannot go unhandled, and
  // this returns as soon as the queue exists rather than spending a press's seconds on a walk nobody asked
  // about. If the report never arrives the caller is told, because an empty order would read exactly like a
  // ranking that agreed with itself.
  let reported = null;
  let failed = null;
  const run = pickMeasured(item.identity, store.profile('gate-rank-only'), null, 'movie',
    {
      seatFixture: rows, clientOrigin: null, fast: true,
      seatReport: (terms) => { reported = terms; },
    }, clock);
  Promise.resolve(run).catch((e) => { failed = e; });
  const deadline = Date.now() + 5000;
  while (!reported && !failed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  // A silent miss here would turn this gate into a vacuous pass - an empty order reads exactly like a
  // ranking that agreed with itself - so it names the structural cause instead.
  if (!reported) {
    return { error: 'the seat decision never reported: ' + (failed ? 'the ranking threw (' + failed.message + ')'
      : 'no queue was cut within 5 s, so the ranking moved behind a wait this door does not cover'),
      status: 500 };
  }
  return { seats: reported.length, order: reported, unseated: rows.length - reported.length };
}

async function pickMeasured(identity, profile, wanted, type, opts, clock) {
  const ctx = makeCtx(profile, META_BUDGET_MS);
  // The picture level this title's own sheet picked (task-10). Stated on the context BEFORE the resolve,
  // because `source-ranking` is what sorts these rows and it must score on the same level the seat filter
  // below will honour: one notion of fit, not two that can disagree about which copy suits this title.
  // The pin is the title's, not one file inside it: on a series this press names an episode, and the
  // level the viewer picked was picked for the show.
  ctx.qualityTier = store.qualityFor(profile.id, qualityCore.titleKey(identity));
  // A gate that handed in its own rows has already supplied the resolved item they hang off, so the
  // resolve below - which reaches for add-ons over a network - is skipped rather than faked. Nothing
  // about a real press changes: `seatFixture` is null for every one of them, and the resolve runs.
  const item = opts.seatFixture
    ? { identity, type, name: 'Gate Fixture', sources: opts.seatFixture.map((s) => Object.assign({}, s)) }
    // Round 59: the play lane asks for the fast resolve - a remembered tile goes out at once and the
    // catalogue fan-out refreshes memory in the background, because tonight's cold presses spent six of
    // their seconds on fan-outs that answered nothing while the walk needed milliseconds.
    : await clock.time('meta', () => ctx.resolve(identity, type, null, { fast: true }));
  if (!item) {
    if (addons.pendingFor(identity)) {
      return { status: 503, body: {
        error: 'warming', warming: true, retryAfterMs: 1500, identity,
        detail: 'the hub is still resolving this title with its addons',
      } };
    }
    // "Not found" is a claim about the title, and it is the same class of lie the play path already
    // stopped telling. Measured on the live hub: a source that timed out once was put into its
    // failure cooldown, the hub then refused to ask it again, and the catalogue came back empty --
    // so the detail screen answered "not found" for a title that exists, and the app had nothing to
    // show but a title that does not exist. The ledger already knew which source was refusing; the
    // answer simply never read it. A cooled source and an absent title are different facts and need
    // different sentences: one clears by waiting, the other does not.
    const metaUpstream = addons.upstreamFailures;
    if (metaUpstream.length) {
      const metaNames = metaUpstream.slice(0, 4).map((u) => u.addon + ' (' + u.count + ')');
      log('META UPSTREAM DOWN', identity, metaNames.join(', '),
        'the catalogue came back empty while these sources were refusing');
      return { status: 404, body: {
        error: 'not found',
        code: 'upstream-unavailable',
        identity,
        detail: 'The sources that carry this title are not answering right now'
          + (metaNames.length ? ' (' + metaNames.join(', ') + ')' : '') + '.',
        nextAction: 'This is a fault at the source, not with this title. Wait a few minutes and try again.',
        upstream: metaUpstream,
      } };
    }
    return { status: 404, body: { error: 'not found', identity } };
  }
  // Address the episode before anything ranks or filters sources, so the rules and the picker all see
  // the streams for the episode the viewer is about to watch.
  let ep = episodeOf(item, opts.season, opts.episode);
  if (!ep && type === 'series' && Number(opts.episode) > 0) {
    // The wanted number is not in the list this tile carries — typical of a thin cached tile
    // ("one episode, numbered 4863") that predates the full-list adoption. A sibling that indexes
    // the complete run may hold this very number: adopt before treating the episode as absent.
    await clock.time('adopt', () => adoptEpisodeSibling(item, ctx, opts));
    ep = episodeOf(item, opts.season, opts.episode);
  }
  const epAddr = ep ? episodeStreamId(item, ep) : null;
  let packCopies = [];
  if (ep) {
    item.sources = (item.sources || []).filter((source) => !source._exactEpisode);
    if (process.env.PLAY_DEBUG) {
      log('PLAY EP ADDR', identity, 'tile=' + String(item.streamId || item.identity).slice(0, 30),
        'want=' + String(epAddr).slice(0, 30), 'had=' + (item.sources || []).length);
    }
    if (item.streamId !== epAddr) {
      // The show address and the episode address answer with two different sets of copies: season
      // packs and whole-season torrents answer `tt7678620`, per-episode files answer
      // `tt7678620:2:35`. This branch used to throw the first set away, and the cost was measured on
      // a cold episode: the engine already had the season pack open (`Torrent working`, 785 files,
      // 186 peers) while the press spent its whole walk on per-episode magnets it had never met, and
      // answered `warming`. Keep them, tagged with the address they were published under, and fetch
      // the episode's own copies on top. The picker's episode tests below decide whether a pack copy
      // is this episode — the engine is told which file inside the pack the press means.
      const showAddr = item.streamId || item.identity;
      packCopies = (item.sources || [])
        // Only copies that could be THIS episode carry over. A list this hub addressed at a previous
        // episode holds that episode's own copies too, and re-inheriting them made the tile grow by a
        // handful of copies on every press — measured at 160 rows for one children's show, with the
        // seats drawn from a list mostly about other episodes. Tagged copies and the untagged list of a
        // tile addressed at the show itself pass, and so does a season pack: its label names no
        // episode (`1080p · 2.4 GB`), and it is the copy the engine is most likely to have open.
        .filter((s) => s && s.kind === 'torrent'
          && (s._streamId || !item.streamId || item.streamId === item.identity
            || episodeInLabel(labelOf(s), ep)))
        .map((s) => Object.assign({}, s, { _streamId: showAddr }));
      item.streamId = epAddr;
      item.sources = [];
    }
    packCopies.push(...cachedEpisodePacks(item, ep));
    let usedWarmPack = false;
    if (!(item.sources || []).length && packCopies.length && gateway.MODE === 'http') {
      // A show-address copy the engine has already resolved is the fastest start this press can get:
      // its file list costs a millisecond, while the episode's own addresses cost the hub a three-second
      // round trip to the addons before the walk may begin (measured: `sources=3564ms` on a press whose
      // winning copy was the season pack). When such a copy exists, walk it now and fetch the episode
      // list in the background, so the NEXT press has it cached instead of paying for it twice.
      const warmPack = packCopies.some((s) => episodeInLabel(labelOf(s), ep)
        && gateway.holds({ ...s, url: magnetOf(s._streamId, s) }));
      if (warmPack) {
        // A separate item so the background fetch cannot mutate the list this press is walking.
        const fill = Object.assign({}, item, { sources: [] });
        fetchEpisodeSources(fill).then(() => {
          // Keep what it found on the tile for the next press — the addons' own cache already has it,
          // but a tile whose list is non-empty never asks again, so the copies have to land here too.
          if (item.streamId !== epAddr) return; // the tile moved on to another address while it ran
          const have = new Set((item.sources || []).map((s) => merge.sourceKey(s)));
          for (const s of fill.sources || []) if (!have.has(merge.sourceKey(s))) item.sources.push(s);
        }).catch(() => {});
        item.sources = packCopies.slice();
        usedWarmPack = true;
      }
    }
    if (!usedWarmPack && !(item.sources || []).length) {
      await clock.time('sources', () => fetchEpisodeSources(item)); // cheap when resolve already asked
    }
    if (packCopies.length && !usedWarmPack) {
      item.sources = merge.rankSources([...packCopies, ...item.sources], registry.priorities);
    }
    // "Sources answered, but not one of them is this title" — the walk below would reject every copy
    // with `its name is not <title>` — is the same dead end as silence, and must not block the join
    // that exists for it: an aggregator that replies to an episode address with some other show's
    // releases (measured live: "Grand Warden I" for a Taarak Mehta episode) is answering, wrongly.
    const nothingRight = (item.sources || []).length > 0 && type === 'series'
      && (item.sources || []).every((s) => labelNamesOtherTitle(releaseLabelOf(s), item.title));
    if ((!(item.sources || []).length || nothingRight) && type === 'series'
        && await adoptEpisodeSibling(item, ctx, opts)) {
      // The sibling carried the episode the show itself could not. Sources are on the item now.
    } else if (!(item.sources || []).length || nothingRight) {
      log('EPISODE MISS', item.streamId, 'no copies for the requested episode');
      item.sources = [];
    }
  }
  // The intro window does not depend on which copy wins, so ask IntroDB while the sources rank. A
  // missing window is a promise of null, never a reason to fail the play. Only a series episode has one.
  const introPromise = (type === 'series' && ep && ep.season > 0 && ep.episode > 0)
    ? introdb.introFor(identity, ep.season, ep.episode, { timeoutMs: 1200 })
    : Promise.resolve(null);
  // Proposal cards healed out of the tile before the rules see them. item-cache.json outlives every
  // restart and still holds copies written before the intake filter existed ("Join the Discord server"
  // riding along as a source); each one costs a mint opening a page only to be told "service page", so
  // they leave here once and stay out of the walk, the badges and the picker alike.
  if (Array.isArray(item.sources) && item.sources.some(addons.util.isProposalCopy)) {
    item.sources = item.sources.filter((s) => !addons.util.isProposalCopy(s));
  }
  const drops = [];
  const [kept] = await clock.time('rules',
    () => pipeline([item], ctx, drops)); // rules rank sources and enforce the profile's scope
  if (!kept) return { status: 403, body: ruleDropBody(identity, drops) };
  let sources = kept.sources || [];
  clock.counts.sources = sources.length;
  if (process.env.PLAY_DEBUG) {
    log('PLAY SOURCES', identity, kept.type + ' x' + sources.length,
      sources.map((s) => (s._addon || '?') + ':' + String(s.label || s.name || '').slice(0, 28)).join(' | ').slice(0, 600));
  }
  if (!sources.length) {
    // Same bargain as the missing item: if an addon is still fetching this title's streams, the
    // copies are in transit. The app's warming path retries; a bare 404 sends it to an error card.
    if (addons.pendingFor(identity) || addons.pendingFor(kept.streamId || identity)) {
      return { status: 503, body: {
        error: 'warming', warming: true, retryAfterMs: 1500, identity,
        detail: 'the hub is still fetching sources for this title',
      } };
    }
    // No addon offered a copy for this title. That is a verdict, not a spinner: answer once in the
    // same terminal shape the app's error card reads (code/detail/nextAction), so the press ends in
    // a card instead of a retry loop that can learn nothing new.
    // But an empty shelf and a silent source are different sentences. When the sources are failing,
    // say that instead -- "this title has no copies" is a claim about the title, and it is false.
    //
    // The rules case comes first here for the same reason it comes first after the walk: a profile
    // that removed the copies will not get them back by waiting, so it is the one fact the family can
    // act on. Measured live and caught by the new gate: a kids profile whose copies were all torrents
    // left an empty shelf, the ledger held one failing source, and this branch answered "the sources
    // are not answering" -- true about the add-ons, false about why the shelf was empty. The rule had
    // left the fact on the item; the answer simply was not reading it here.
    const emptyRemoved = kept && kept._copiesRemovedByRule;
    if (emptyRemoved && emptyRemoved.removed > 0) {
      log('PLAY RULES REMOVED', identity, emptyRemoved.rule,
        emptyRemoved.removed + ' ' + (emptyRemoved.kind || 'copies') + ' removed for this profile');
      return { status: 404, body: {
        error: 'no playable source',
        code: 'rules-removed-copies',
        identity, title: kept.title || null,
        detail: 'This profile is not allowed ' + emptyRemoved.removed + ' of the copies of this title'
          + ' (' + (emptyRemoved.reason || 'removed by this profile\'s rules') + '),'
          + ' and no copy remains that this profile can open.',
        nextAction: 'Ask an adult profile to play this title, or choose something this profile is allowed.',
        removedByRule: { rule: emptyRemoved.rule, removed: emptyRemoved.removed, kind: emptyRemoved.kind || null },
        tried: [],
      } };
    }
    const upstreamEmpty = addons.upstreamFailures;
    /* Round 58: the failure ledger remembers a network-wide outage for half an hour after the network comes
       back, and this gate used to answer every press with an instant "no playable source" for that whole
       tail - naming sources that were already answering again. Measured twice tonight: once with the gate
       open on any quiet source (cards during a merely bumpy night) and once shut entirely (walks paying
       full budgets over a dead fleet). The shortcut now belongs to the total outage only: it answers fast
       while EVERY installed source is quiet, and hands the press to the walk the moment one source speaks. */
    if (upstreamEmpty.length && allSourcesQuiet()) {
      const namesEmpty = upstreamEmpty.slice(0, 4).map((u) => u.addon + ' (' + u.count + ')');
      log('PLAY UPSTREAM DOWN', identity, namesEmpty.join(', '),
        'no copy at all, and the sources are not answering');
      return { status: 404, body: {
        error: 'no playable source',
        code: 'upstream-unavailable',
        identity, title: kept.title || null,
        detail: 'The sources that carry this title are not answering right now'
          + (namesEmpty.length ? ' (' + namesEmpty.join(', ') + ')' : '') + '.',
        nextAction: 'This is a fault at the source, not with this title. Wait a few minutes and try again.',
        carriersNote: carrierCensus(),
        upstream: upstreamEmpty,
        tried: [],
      } };
    }
    return { status: 404, body: {
      error: 'no playable source',
      code: 'no-copy',
      identity, title: kept.title || null,
      detail: 'No add-on returned a copy of this title for this household.',
      nextAction: 'Add a source that carries this title, or try another copy from Quality.',
      tried: [],
    } };
  }
  if (kept.type !== 'channel' && sources.length
      && sources.every((s) => labelNamesOtherTitle(releaseLabelOf(s), kept.title))) {
    // Every saved copy for this id carries some OTHER title's name (measured live: "Grand Warden I"
    // answers for Taarak Mehta and for The Housemaid) — the aggregator's stored answer is for the
    // wrong show, and the walk below would reject each copy with `its name is not`. Once per press,
    // throw the saved answer away and let the addons mint a fresh one.
    addons.forgetStreams(kept.streamId || identity);
    log('PLAY REMINT', identity, sources.length + ' saved copies all named another title',
      'asking the addons for fresh ones');
    await clock.time('sources', () => contributeSources(kept));
    sources = kept.sources || [];
    if (!sources.length) {
      return { status: 404, body: {
        error: 'no playable source',
        code: 'no-copy',
        identity, title: kept.title || null,
        detail: 'The saved copies for this id named another title, and a fresh ask returned nothing.',
        nextAction: 'Add a source that carries this title, or try another copy from Quality.',
        tried: [],
      } };
    }
  }
  for (const s of sources) s.id = probe.sourceId(s); // the handle `exclude` names, assigned before filtering

  // Touch the links before handing any of them over, then let the ranking rule use what came back.
  const skip = exclusions(opts.exclude);
  // An explicit pick is a decision, not a hint: the copy a person tapped must not be filtered out by
  // the screen's own "already tried" list. Without this, re-choosing a copy that stalled once silently
  // fell back to a different one.
  if (wanted && (wanted.id || wanted.label)) {
    for (const s of sources) {
      if (wanted.id ? String(s.id) === String(wanted.id) : wanted.label === s.label) {
        skip.delete(s.id);
        if (s.label) skip.delete(s.label);
        if (s.provider && s.label) skip.delete(s.provider + ':' + s.label);
        if (s._url) skip.delete(s._url);
      }
    }
  }
  const open = sources.filter((s) => !isExcluded(s, skip));
  await clock.time('probe', () => probePass(open.length ? open : sources,
    kept.streamId || identity, { force: opts.reprobe === true }));
  // A live channel that comes BACK to the hub (`/switch` with exclusions — the TV's own failover after
  // a stall or an error) is the freshest evidence that exists about this feed: a screen tried to watch
  // it and could not. The scheduled probe re-checks only every 30 minutes, so without this the dead
  // feed the viewer just left keeps its working badge — and keeps winning the tune — until tonight is
  // over. Report it, so the next tune picks another variant and the wall marks it honestly.
  if (kept.type === 'channel' && Array.isArray(opts.exclude) && opts.exclude.length) {
    const h = liveHealth.get(identity);
    if (h && h.ok && h.url) liveHealth.report(identity, false, h.url, 'a viewer could not play this feed');
  }
  // And the languages the copies state, from the track cache: the ranking rule prefers a proven Hindi
  // track over a filename that promises one, and the response has to carry the same list the picker
  // ranked on. Cache-only, so this costs the play budget nothing.
  const attached = attachTracks(sources, ep || wantFromStreamId(kept.streamId || identity),
    kept.streamId || identity);
  // Re-run the ranking rule with the measurement in hand. When probing is off this does not happen at
  // all, so a hub with PROBE_ENABLED=0 answers exactly as it did before any of this existed — except
  // that when the files themselves stated a language, ranking on that is worth the pass, and the rule
  // still refuses to invent a status or tagline without a measurement.
  // Grade every copy the ranking is about to score, not only the ones an addon's parseStream labelled: a
  // debrid row, a built-in engine file and an adaptive ladder reach this point by other routes, and the rule
  // ranks on `band`/`gradeRank`. Runs before the rerank pass so the sheet order and the seat order come from
  // the same reading of the same names.
  attachQuality(sources);
  if (probe.ENABLED || attached) {
    await clock.time('rerank', () => rerank(kept, ctx));
    sources = kept.sources || sources;
  }

  // A client may ask for a specific source (the "Source 1..N" menu); otherwise the top of the
  // ranking wins. Either way the ranking is the rules' output, not this file's opinion.
  const pool = sources.filter((s) => !isExcluded(s, skip));
  const allExcluded = !pool.length;
  const broad = allExcluded ? sources : pool;
  // An audio-only row is a donor, not a picture: it must never become the primary source when any video
  // copy exists. It stays in the candidate list only when a title has no picture at all.
  const videoPool = broad.filter((s) => !(s.audioOnly === true || s.kind === 'audio'));
  let candidates = videoPool.length ? videoPool : broad;
  // A gate may hand the ranking its own rows instead of a shelf's (see `rankOnlySources`). Same shape,
  // same chain, same comparator — only the source of the list differs. `null` here is every ordinary
  // press in the hub's life; this line changes nothing for any of them.
  if (Array.isArray(opts && opts.seatFixture) && opts.seatFixture.length) {
    candidates = opts.seatFixture.slice();
    opts = { ...opts, explicit: null };
  }
  // Every copy this press can reach gets its two quality facts attached once, here, from the one parser
  // (core/quality.js): what band it is (`2160p`, read from the file if it has been probed, otherwise from
  // the release name) and how the picture was made (`grade`: CAM → BluRay). Debrid copies, built-in engine
  // rows and adaptive ladders arrive through paths that never went through an addon's parseStream, so this
  // is where a row stops being a label each client interprets for itself.
  attachQuality(candidates);
  // The manual switch: "allow me to change video resolution from 'auto' to my choice for that particular
  // title". The tier is this title's own stored choice unless the press names one now, and the choice is
  // remembered per profile+identity so the next press of this film honours it without being asked again.
  // What this client has told us about itself, settled BEFORE any copy is seated: a screen that owns a
  // BitTorrent engine can be handed the magnet instead of being refused for want of one, and a screen
  // that states its free space cannot be handed a file its engine will refuse to write. These are hints
  // about the device, never facts about a file — which copy wins among the ones that CAN play stays the
  // ranking's decision, exactly as it is on a hub that serves the torrents itself.
  const clientEngine = opts.torrentClient === true;
  // `engineFreeMB` is what the client says its cache has room for. Absent means "the client did not say",
  // which is not the same as "there is no room": an older client imposes no constraint here.
  const engineRoom = Number.isFinite(Number(opts.engineFreeMB)) && Number(opts.engineFreeMB) >= 0
    ? Math.round(Number(opts.engineFreeMB) * 1024 * 1024) : null;
  // build 94: the client may also report the downlink it has MEASURED on this panel. swarmMbps measures
  // the hub's own pipe; clientMbps describes the pipe this seat will actually drink through, so fitRank
  // can price a torrent against the client's real link instead of abstaining on clientEngine seats.
  // Absent means "not measured yet", never "roomy": an absent report keeps the old abstention.
  const clientMbps = Number.isFinite(Number(opts.clientMbps)) && Number(opts.clientMbps) > 0
    ? Number(opts.clientMbps) : null;
  // The reserve is the same number fitRank already prices torrents against, so there is one answer in
  // this file to "can this device hold this file" — stated once here and used by the seat cut below.
  const roomCeiling = engineRoom == null ? null : engineRoom - CLIENT_ENGINE_RESERVE_BYTES;
  const overDeviceRoom = (s) => roomCeiling != null && s && s.kind === 'torrent'
    && Number.isFinite(Number(s.sizeBytes)) && Number(s.sizeBytes) > roomCeiling;
  const offeredTiers = qualityCore.tiersOffered(candidates);
  const tierAskedRaw = opts.quality !== undefined && opts.quality !== null
    ? String(opts.quality).trim().toLowerCase() : null;
  // Clients spell the same shelf of copies different ways — "4k", "uhd", "2160p". Canonicalise once, here,
  // so the stored pin, the seat filter below and the ranking rule all compare one word. A spelling this
  // core cannot resolve is kept as asked, so the refusal can quote it back instead of dropping it.
  const tierAsked = tierAskedRaw && tierAskedRaw !== 'auto'
    ? (qualityCore.bandOf(tierAskedRaw) || tierAskedRaw) : tierAskedRaw;
  const pinKey = qualityCore.titleKey(identity);
  if (tierAsked && tierAsked !== 'auto') store.setQuality(profile.id, pinKey, tierAsked);
  else if (tierAsked === 'auto' && store.qualityFor(profile.id, pinKey)) store.setQuality(profile.id, pinKey, null);
  const tierChosen = tierAsked && tierAsked !== 'auto'
    ? tierAsked : store.qualityFor(profile.id, pinKey);
  // A level is only real if copies exist at it: the allowed set comes from what the shelf offers, never
  // from a hardcoded menu. Asking for a band this title has no copy in is reported, not guessed at.
  const tierReal = tierChosen && offeredTiers.some((t) => t.band === tierChosen) ? tierChosen : null;
  // The rule that ranked these very rows must score on the same level this press will seat on, or the sheet
  // and the walk disagree about which copy "fits" — one notion of fit, stated once on the context.
  ctx.qualityTier = tierReal;
  if (tierChosen && !tierReal) {
    log('PLAY TIER UNAVAILABLE', identity, 'asked=' + tierChosen,
      'offered=' + (offeredTiers.map((t) => t.band).join(',') || 'none'));
  }
  clock.quality = { asked: tierAsked, chosen: tierChosen || null, applied: tierReal, offered: offeredTiers };
  const playPrefs = prefs.resolve(profile);
  const prefAudio = (playPrefs.audioLanguages || [])
    .map((code) => media.langOf(code)).filter((code) => code !== 'und');
  // `explicit` means the viewer named one copy by id or label. It changes the whole walk below: an
  // explicit copy is played or refused, never swapped for the automatic pick — and it outranks a quality
  // tier too, because clicking one copy is the more specific instruction of the two. Settled before the
  // seats are cut for the same reason.
  let explicit = false;
  let source = candidates[0];
  const wantsExact = !!(wanted && (wanted.id || wanted.label));
  if (wanted) {
    // The id is the exact handle the picker sent. Label/provider are only fallbacks: several copies
    // can share a provider, and choosing the first of them is how "try this 1080p copy" became a
    // different file.
    // Precedence matters: the id is the exact copy, the label is the next-closest identity, and a
    // provider is only a family. Using one OR chain let a missing id fall through to the first copy
    // from the same provider, which is how choosing an audio language quietly changed the film.
    let match = wanted.id
      ? candidates.find((s) => String(s.id) === String(wanted.id)) : null;
    if (!wanted.id && wanted.label) match = candidates.find((s) => s.label === wanted.label);
    if (!match && !wanted.id && !wanted.label && wanted.provider) {
      match = candidates.find((s) => s._addon === wanted.provider || s.provider === wanted.provider);
    }
    if (match) {
      source = match;
      explicit = wantsExact;
    }
  }
  // The row is stale (the hub's addon changed its list, or the title moved). Say so; do not answer
  // with a different copy while the Quality menu still shows the one that was tapped.
  if (wantsExact && !explicit) {
    return { status: 404, body: {
      error: 'that copy is no longer offered for this title; choose another in Quality',
      identity,
    } };
  }
  // The viewer picked a level; this press seats inside it. Quietly falling back a level is what would make
  // the control useless — "a chosen resolution is honoured absolutely… buffers there until the viewer
  // switches" — so out-of-tier copies stay on the sheet and in every refusal (the switch has to be able to
  // reach them, and a refusal that names what else exists is a shorter road back to a playing film) but
  // take no seat here.
  const tierSeatsAll = tierReal && !explicit
    ? candidates.filter((s) => s.band === tierReal) : candidates;
  // Free bytes are not a preference the ranking may outvote: a 2.68 GB torrent handed to a panel with
  // 900 MB free is a file the device's own engine refuses, so it never becomes a seat at all — this is
  // where scripts/check-client-torrent-handoff.mjs's `a tight panel is handed a copy it can write` was
  // decided, long before fitRank could sort it (fitRank prices LINK rate and abstains when the link is
  // unknown, which every fixture press here reads as `link=unknown`). Copies the device cannot store stay
  // on the sheet and in alternatives[]; they just do not take a seat this press.
  const fittableSeats = tierSeatsAll.filter((s) => !overDeviceRoom(s));
  if (tierReal && explicit !== true && !fittableSeats.length && tierSeatsAll.length) {
    // The viewer pinned a level this device has no room for. Honouring the pin absolutely means NOT
    // quietly playing another level, and there is nothing inside the pin that can play — so refuse, and
    // hand back the same quality block the switch itself is drawn from, with the levels that do fit named.
    const smallestInTier = Math.min(...tierSeatsAll.map((x) => Number(x.sizeBytes) || 0));
    log('PLAY TIER NO ROOM', identity, 'band=' + tierReal, 'freeMB=' + Math.round(engineRoom / 1048576),
      'smallestCopyMB=' + Math.round(smallestInTier / 1048576));
    clock.counts.seats = 0;
    const qNoRoom = { ...clock.quality, applied: null };
    return { status: 409, body: {
      error: 'the quality you chose does not fit this device',
      code: 'pinned-tier-no-room',
      identity,
      title: kept.title || null,
      detail: 'You set this title to ' + tierReal + '. The smallest copy at that level is '
        + (Math.round(smallestInTier / 1048576)) + ' MB and this screen has room for about '
        + (Math.round((engineRoom - CLIENT_ENGINE_RESERVE_BYTES) / 1048576)) + ' MB more, so its own player'
        + ' could not hold the file.',
      nextAction: 'Free space on this device, or set Quality for this title to one of: '
        + (offeredTiers.filter((t) => t.band !== tierReal)
          .map((t) => t.name + ' (' + t.count + ')').join(', ') || 'no other level') + '.',
      quality: qualityBody(qNoRoom),
      tried: ['the ' + tierReal + ' copies you chose: none of them fit in the space this device reported'],
      alternatives: listAlternatives(candidates, null, kept.title, ep),
    } };
  }
  const tierSeats = fittableSeats.length ? fittableSeats : tierSeatsAll;
  if (!tierSeats.length) source = candidates[0];
  const addonOf = (s) => registry.byId[s && s._addon];
  // Which wrapper the caller can read — settled BEFORE the picker runs, because the speed bar a copy has
  // to clear is a property of the client as much as of the file (PLAY_NATIVE_HEADROOM_SCALE explains why
  // a TV and a browser are not held to the same number).
  const asked = String(opts.container || 'any').toLowerCase();
  let container = ['any', 'mp4', 'hls'].includes(asked) ? asked : 'any';
  const nativeClient = container === 'any';
  const nativeVodHls = nativeClient || (container === 'mp4' && opts.nativeHls === true);
  const profileHeight = ['4k', 'auto'].includes(playPrefs.qualityCap) ? 2160
    : Number.parseInt(playPrefs.qualityCap, 10) || 1080;
  const upstreamAdaptation = nativeVodHls && playPrefs.preferAdaptive && playPrefs.quality !== 'lowest'
    && !explicit && !tierChosen && !prefAudio.length && !opts.audio && !opts.audioMix
    ? { maxHeight: Math.min(profileHeight, Number(opts.displayMaxHeight) || 2160),
      maxBitrateMbps: playPrefs.maxBitrateMbps }
    : null;
  // Which codecs this device says it can decode, in the device's own words. A client that names nothing
  // imposes no constraint - the TV plays whatever the torrent holds - so this only ever narrows the
  // choices for a client that has actually checked.
  const decodable = (Array.isArray(opts.codecs) ? opts.codecs : [])
    .map((c) => ranking.codecFamily(c)).filter(Boolean);
  const canConvertVideo = remux.status().binFound
    && (nativeClient || (container === 'mp4' && decodable.includes('h264')));
  const speedBar = ranking.HEADROOM * (nativeClient ? PLAY_NATIVE_HEADROOM_SCALE : 1);
  const fitCeiling = GATEWAY_FIT / (nativeClient ? PLAY_NATIVE_HEADROOM_SCALE : 1);

  // ---- the picker -------------------------------------------------------------------------
  //
  // The top of the ranking used to be handed over on trust, and that is how the household lost
  // evenings. A torrent whose swarm has not produced a single byte yet still resolves to a perfectly
  // shaped gateway URL; the engine answers it with an empty body; the player sniffs nothing and calls
  // the file corrupt. So the picker walks the ranked list instead of trusting its head, and a torrent
  // only wins after 256 KB has actually been read back through the engine. That read is not wasted
  // waiting: it is the first minutes of the film sitting in the engine's cache, which is exactly what
  // makes the player that follows start at once.
  //
  // `wanted` (the "Source 1..N" menu) still leads the queue — an explicit choice is honoured first and
  // abandoned only when it cannot deliver.
  // Three kinds of known-bad are held back rather than dropped: a link the prober watched die, a torrent
  // the addon says nobody is sharing, and a copy this device has no decoder for. Held back, not deleted —
  // when every copy of a title is H.265 a browser still deserves an answer, and an honest one.
  // A direct source is probed for bytes, not always for codecs. Its release name still says
  // "x265"/"HEVC" often enough to keep an unplayable 10-bit copy from taking a seat.
  for (const s of sources) {
    if (!s || s.videoCodec) continue;
    const name = (s.probe && s.probe.fileName) || s.label || '';
    const codec = codecFromName(name) || codecFromUrl(s.url);
    if (codec) s.videoCodec = codec;
  }
  // What the engine knows about this copy already. Both the seat order and the fit arithmetic ask
  // it, and it is a memory read: `prepared` is filled by the title page's warm and by every earlier
  // press, and `pickFile` inside it was given the very episode this press means.
  const engineInfo = (s) => (s && s.kind === 'torrent' && gateway.MODE === 'http')
    ? gateway.peekPrepared({ ...s, url: magnetOf(s._streamId || kept.streamId || identity, s) },
      ep ? { season: ep.season, episode: ep.episode } : null)
    : null;
  const engineHas = (s) => { const i = engineInfo(s); return !!(i && i.fileId !== undefined); };
  // A copy that handed over nothing on an earlier press must not spend this press's front seat on a
  // repeat of that. The pack that is warm in metadata but whose pieces nobody in the swarm has
  // measured 0 Mbps for four seconds, twice, while per-episode copies of the same episode played.
  // The end of a press already records these strikes; the seat order is where they belong.
  const recentNoByte = (s) => {
    const i = engineInfo(s);
    if (!i || i.fileId === undefined) return null;
    const who = { hash: i.hash, fileId: i.fileId };
    const hit = noByte.get(noByteKey(who));
    if (!hit) return null;
    if (readahead.get(who)?.held() > 0) {
      clearNoByte(who);
      gateway.clearCold(i.hash);
      if (recallRate(who)?.mbps === 0) rateMemory.delete(noByteKey(who));
      return null;
    }
    return hit.at + PLAY_NOBYTE_WINDOW_MS > Date.now() ? hit : null;
  };
  // What the engine itself already holds for this title — see `engineHoldings`, which fills the map just
  // below, before any seat is chosen. This is the one fact a shelf cannot state: whether the box two feet
  // away can name the file now, or has to go ask the swarm for it.
  const held = new Map();
  // The same hash the walk will ask the engine for, derived the same way: the magnet this add-on published
  // for the copy (it carries the hash and its trackers), falling back to whatever address the row has. A row
  // whose only P2P handle is a bare info hash in `link` is invisible to `hashOf` until it is made a magnet,
  // and then the seat ordering silently never sees what the engine was just asked about.
  const torrentHash = (s) => (s && s.kind === 'torrent')
    ? gateway.hashOf({ ...s, url: magnetOf(kept.streamId || identity, s) || s.link || '' }) : null;
  const engineHeld = (s) => (s && s.kind === 'torrent' && gateway.MODE === 'http')
    ? (held.get(torrentHash(s) || '') || null) : null;
  const heldNow = (s) => { const h = engineHeld(s); return Boolean(h && (h.files > 0 || h.peers > 0)); };
  /**
   * How alive this copy's swarm is, from the two numbers that know: what the add-on stated and what the
   * engine counted. An unknown number stays unknown — no boost, no penalty — because a shelf that does not
   * report peers is a formatting fact about the shelf, not a verdict on the copy.
   */
  const seedersOf = (s) => {
    // `Number(null)` is 0, so a shelf row that states no count must be tested before it is converted —
    // otherwise "this add-on does not report peers" is filed with "this swarm has nobody in it", and a
    // copy loses its seat to a number nobody ever counted. core/quality.js answers null for unknown.
    const stated = qualityCore.peersOf(s);
    const h = engineHeld(s);
    const seen = h ? Number(h.peers) : NaN;
    if (stated !== null) {
      return Number.isFinite(seen) && seen > stated ? seen : stated;
    }
    return Number.isFinite(seen) ? seen : null;
  };
  // Whether a copy can be watched at all is decided by its swarm; how sharp it looks only decides what
  // watching it is like. Measured on `imdb:tt7526136`: six seats went to the best quality/size pairs on
  // the shelf, their swarms gave the engine no peer, the walk stopped at two cold copies — and a release of
  // the same film stating 3,340 seeders sat untried in the very same answer. So liveness is seated first,
  // and the household's ranking breaks ties between copies equally able to play.
  // The held branch of this tier is a WARMTH BONUS, not a liveness reading: "the engine already holds this
  // copy" says nothing about whether its swarm is alive. It is split out so it can travel with the other hold
  // bonuses when the owner rule puts warmth below the household's language and below fit (task-21: holdings may
  // break ties within a rung, never across one). Measured as the second half of the `-2` in PLAY QUEUE: `engineHas`
  // contributes one and this branch contributes the other, and leaving it welded here let a warm copy keep jumping
  // the queue even after the two explicit terms moved.
  const swarmHeldBonus = (s) => (s && s.kind === 'torrent' && seedersOf(s) == null && heldNow(s)) ? -1 : 0;
  // Every torrent is placed somewhere on this ladder, and the ladder is strictly ordered:
  //
  //   LIVE    a proven healthy swarm          -2
  //   COUNTED a swarm somebody has counted    -1   (4 .. PLAY_LIVE_SEEDERS-1 peers)
  //   UNKNOWN nobody has counted this copy     0
  //   WEAK    a proven-weak swarm             +1   (< PLAY_WEAK_SEEDERS peers)
  //
  // Three rungs was the original shape and only two numbers were ever used: unknown returned 0 and so
  // did a merely-mediocre swarm, so an uncounted copy was ranked EQUAL to a counted one - which is not
  // "no opinion", it is a tie the household's ranking then broke. Measured on this household's own hub
  // (`imdb:tt0111161`, profile 1000, the owner's buffering title), the answer's own alternatives[] carry
  // the rule's scores: the 480p/542MB copy stating NOTHING scored 672, above the 89-peer 1080p at 596,
  // and the picked 2.37GB copy stating nothing scored 174 - at the top of the table for a swarm nobody
  // had ever counted. The size bonus broke those ties, which is how a press lands on a dead swarm.
  //
  // The honest order is known-good -> counted -> unknown -> known-bad, and the numbers have to be
  // DISTINCT or the ordering is a comment rather than a comparator. The previous revision learned half
  // of this: it left unknown at 0 and gave the middle rung its own +1, which put the middle exactly
  // where the weak rung already was - so a 10-peer copy still lost to an uncounted one, the same defect
  // one tier down, and scripts/check-seat-swarm-liveness.mjs caught it on the first run.
  //
  // `null` still never becomes 0: unknown is its own rung and not a weak one, so an add-on that reports
  // no peers is not punished as a dead swarm - it only stops being *free* to outrank a copy the swarm
  // can actually feed. Liveness is still seated ahead of the household's ranking (the comment above is
  // the ruling); this moves the rungs so that ordering is expressible at all.
  const SEAT_LIVE = -2;    // proven healthy: PLAY_LIVE_SEEDERS or more peers
  const SEAT_COUNTED = -1; // counted, and neither healthy nor weak
  const SEAT_UNKNOWN = 0;  // nobody has counted this copy - not a verdict, but not a free pass either
  const SEAT_WEAK = 1;     // proven weak: below PLAY_WEAK_SEEDERS peers
  const swarmTierCore = (s) => {
    if (!s || s.kind !== 'torrent') return 0; // an HTTP source has no swarm to be alive or dead
    const n = seedersOf(s);
    if (n == null) return SEAT_UNKNOWN;
    if (n >= PLAY_LIVE_SEEDERS) return SEAT_LIVE;
    if (n < PLAY_WEAK_SEEDERS) return SEAT_WEAK;
    return SEAT_COUNTED;
  };
  // build 96 loop: tonight's pattern in one place — an addon's manifest answers in half a second while
  // the file host behind its links serves ranges at tens of bytes per second. The seat order hears about
  // that from the reputation ledger instead of rediscovering it from the first byte on every press.
  // Torrent seats carry no http origin and are never touched by this term; unknown hosts stay trusted.
  const coldHostPenalty = (s) => {
    const u = s && (s.url || s.link);
    if (!u || !/^https?:/i.test(String(u))) return null;
    let origin = '';
    try { origin = new URL(String(u)).origin; } catch (e) { return null; }
    const verdict = hostrep.coldFor(origin);
    return verdict ? Object.assign({ origin }, verdict) : null;
  };
  const rankDown = (s) => (s && s.status === 'down' ? 2 : 0) + (s && s.seeders === 0 ? 1 : 0)
    + (decodable.length && s && s.videoCodec
      && !decodable.includes(ranking.codecFamily(s.videoCodec)) ? (canConvertVideo ? 1 : 3) : 0)
    // A copy whose own release name states another programme cannot pass the walk's name test — it
    // is a certain rejection wearing a seat. Measured live: three such copies occupied the front of
    // a 10-copy title while five working torrent copies waited behind a 5-second budget. Same
    // predicates the walk applies (channels exempt, their labels are qualities, not release names;
    // a copy that states the wanted episode is not treated as another film).
    + (s && kept.type !== 'channel' && !kept.live
      && !statesTheEpisode(releaseLabelOf(s), ep)
      && nameIsntTheTitle(releaseLabelOf(s), kept.title) ? 4 : 0)
    // A copy the engine has already read is the one this press can start now: its file list costs a
    // millisecond, a cold magnet costs the engine ten to twenty seconds of metadata. Seated behind
    // cold copies, the season pack this hub had warmed never got a press — the walk gave up after
    // two cold per-episode magnets with the warm pack still untried. A copy that has already failed
    // to hand over a byte is the one exception, and is pushed behind everything that has not.
    - (engineHas(s) ? 1 : 0)
    // A copy this engine is already holding, with a file list or peers on it, is the seat that can start
    // inside a second; the cold magnets above it on the shelf will each spend the press's patience first.
    - (heldNow(s) && !engineHas(s) ? 1 : 0)
    // The four swarm rungs, already strictly ordered by `swarmTierCore` (SEAT_LIVE < SEAT_COUNTED <
    // SEAT_UNKNOWN < SEAT_WEAK), so this one term separates them and no second term has to be kept in
    // agreement with it. A counted-but-mediocre swarm therefore wins a tie against an uncounted copy
    // without any extra arithmetic here: "we asked and got an answer" is worth something on its own.
    + swarmTierCore(s) + swarmHeldBonus(s)
    + (recentNoByte(s) ? 2 : 0)
    + (coldHostPenalty(s) ? 3 : 0);
  /** The terms one copy contributed to the seat order, read from the very functions that decide it. */
  const seatTerms = (s) => ({
    label: labelOf(s), kind: (s && s.kind) || null, peers: seedersOf(s),
    swarm: swarmTierCore(s), held: swarmHeldBonus(s), counted: seedersOf(s) != null,
    base: rankDown(s), cut: cutScore(s), dead: recentNoByte(s) ? 2 : 0,
    engineHas: engineHas(s), heldNow: heldNow(s),
  });
  // Call sites that want the tier as one number keep using this.
  const swarmTier = (s) => swarmTierCore(s) + swarmHeldBonus(s);

  // task-21, measured not argued: rankDown welds two kinds of fact together - a PENALTY (down, no seeders,
  // undecodable codec, wrong release name, dead strikes) and a BONUS for copies the engine already read or is
  // already holding (the two negative terms above, plus a held branch inside swarmTier). The owner thread that
  // opened this started because the same wrong-language copy won twice in a row on warmth alone, so the bonus
  // may deserve to stop outranking the household's audio language while the penalty stays first. SEAT_HOLD_BONUS
  // selects where the bonus sits; `first` is tonight's behaviour exactly, and the other two orders move ONLY
  // these two explicit terms - swarmTier's held component still rides inside the first tier and needs its own
  // split by whoever owns that function. Numbers for all three orders are what the ruling needs; today's
  // fixtures cannot separate `after-lang` from `after-fit`, because fitRank abstains (-1 for every seat) when
  // the pipe was never measured through this hub.
  const holdBonus = (s) => -(engineHas(s) ? 1 : 0) - (heldNow(s) && !engineHas(s) ? 1 : 0)
    + swarmHeldBonus(s);   // rankDown carries it once, via swarmTier, so subtracting here unbonds both halves
  const HOLD_BONUS_ORDER = ['first', 'after-lang', 'after-fit'].includes(process.env.SEAT_HOLD_BONUS)
    ? process.env.SEAT_HOLD_BONUS : 'first';
  const rankBase = (x) => (HOLD_BONUS_ORDER === 'first' ? rankDown(x) : rankDown(x) - holdBonus(x));
  const holdSeat = (x) => (HOLD_BONUS_ORDER === 'first' ? 0 : holdBonus(x));
  // When every copy measured down, the fallback is not the first one the walk happened to meet: it is
  // the copy that asks the least of the link. An adult HLS source hands the hub four separate rungs
  // (1080p/720p/480p/240p); the 1080p one needs ~8 Mbps, measured 0 in its window, and was handed to
  // the player anyway while a 240p rung of the same title was in the list. The low rung is the one
  // that can actually start on a slow night.
  const fallbackNeed = (s) => {
    const n = Number(ranking.estimateMbps(s, kept));
    return Number.isFinite(n) && n > 0 ? n : Number.POSITIVE_INFINITY;
  };
  // The walk only ever seats PLAY_MAX_TRIES copies, so those seats go to what can fail this device least,
  // with the household's ranking intact underneath. Taking the seats straight off the top of the ranking
  // let an unplayable file hold one a playable copy was waiting further down for: measured on a series
  // whose two H.264 copies ranked fourth and fifth of twelve, a browser that had already said it cannot
  // draw H.265 was handed a black screen with sound because three better-ranked H.265 files got there
  // first. A viewer who picked a source by hand still leads.
  // Ask the engine what it holds before the seats are cut, because the answer changes which copies deserve
  // a seat at all. The hashes come from the same place the walk reads them — the magnet the add-on published
  // for this copy, falling back to whatever address the row carries. Bounded inside `engineHoldings`; an
  // engine that will not list costs this press about a second and leaves the ranking exactly as it was.
  if (gateway.MODE === 'http') {
    const want = [];
    for (const s of candidates) {
      if (!s || s.kind !== 'torrent') continue;
      const h = torrentHash(s);
      if (h && !want.includes(h)) want.push(h);
    }
    await engineHoldings(want, identity, held, ep);
  }
  // The CUT is decided before any comparator runs, so the ruling has to reach it too: with the bonus welded into
  // rankDown, `SEAT_HOLD_BONUS=after-lang`/`after-fit` changed the ORDER of the seats but never which copies were
  // seated at all, and no fixture could tell the two placements apart. `cutScore` removes the warmth bonus from
  // the membership decision whenever the placement says it must not outrank language or fit.
  const cutScore = (x) => (HOLD_BONUS_ORDER === 'first' ? rankDown(x) : rankBase(x));
  // A verified on-demand HLS rendition can begin while cold swarms are resolving metadata.
  const checkedHls = (s) => !kept.live && kept.type !== 'channel'
    && s.kind === 'hls' && s._addon === 'framextv'
    && ((nativeVodHls && s._releaseLabel !== undefined) || (container === 'mp4' && remux.status().binFound));
  const streamAddress = (copy) => copy._streamId || kept.streamId || identity;
  const hlsKeyFor = (copy) => checkedHls(copy) ? hlsFailureKey(identity, streamAddress(copy), copy) : null;
  const viableHlsOpening = (copy) => {
    const key = hlsKeyFor(copy);
    if (!key || (recentHlsFailures.get(key)?.until || 0) > Date.now()) return false;
    const release = releaseLabelOf(copy);
    return episodeInLabel(release, ep) && !labelNamesOtherTitle(release, kept.title)
      && (statesTheEpisode(release, ep) || !nameIsntTheTitle(release, kept.title));
  };
  const readinessLimits = readahead.cfg();
  const readyFloorMB = Math.max((readinessLimits.preMB || 0) / (1024 * 1024), 8);
  const readySec = Math.max(readinessLimits.preSec || 0, 15);
  const slowOpeningSec = Math.max(readySec, readinessLimits.graceSec + 1, 30);
  const openingBuffer = (file, candidate) => {
    const who = { hash: file.hash, fileId: file.fileId };
    const copy = readahead.get(who);
    const stats = copy && readahead.statsFor(who);
    // All decoders open at the container header. Bytes held at a different playhead do not
    // make this opening ready, and a failed reader may still retain bytes from an old attempt.
    if (!stats || copy.givenUp || stats.starved) return null;
    if (Number(opts.positionMs) > 0) {
      // A fast opening at byte zero says nothing about a distant resume.
      // Only count bytes ahead of the estimated playback point.
      const sizeBytes = Number(file.fileSize) || Number(file.sizeBytes)
        || Number(candidate?.sizeBytes) || Number(copy.fileSize) || 0;
      const at = resumeOffset({ sizeBytes }, kept, opts.positionMs);
      if (!at || at < copy.base || at >= copy.pos) return null;
      const forward = copy.pos - at;
      stats.bufferedMB = forward / (1024 * 1024);
      if (stats.bufferedSec != null) stats.bufferedSec *= forward / copy.held();
    } else if (copy.base !== 0) return null;
    // A quiet rate window should not block a buffered opening long enough to absorb it.
    const deep = stats.bufferedSec >= slowOpeningSec;
    if (stats.slowRun > 0 && !deep) return null;
    const via = stats.bufferedMB >= readyFloorMB ? 'bytes'
      : stats.bufferedSec >= readySec ? 'seconds' : null;
    return via ? { stats, via, deep } : null;
  };
  const autoDirectOpening = !wanted && !opts.fast && !opts.audio
    && !(opts.audioMix && typeof opts.audioMix === 'object') && !kept.live && kept.type !== 'channel';
  const autoOpening = autoDirectOpening && !opts.reprobe;
  const readyToOpen = (s) => {
    if (!autoOpening || s.kind !== 'torrent' || s.status === 'down'
        || (!canConvertVideo && s.videoCodec && decodable.length
          && !decodable.includes(ranking.codecFamily(s.videoCodec)))) return false;
    const file = engineInfo(s);
    if (!file || file.fileId === undefined || gateway.isCold(file.hash)
        || (nativeClient && matroskaOpening.pending(file))
        || (!nativeClient && remux.openingFailed(file))) return false;
    const opening = openingBuffer(file, s);
    if (!opening || opening.deep) return !!opening;
    const memo = recallRate(file);
    const needs = ranking.estimateMbps({ ...s, sizeBytes: file.fileSize || s.sizeBytes }, kept);
    return !(memo && Number.isFinite(needs) && memo.mbps < needs * GATEWAY_FIT);
  };
  const openingLanguage = (s) => {
    const index = prefAudio.findIndex(language => hasAudioTrack(s, language));
    return index < 0 ? prefAudio.length : index;
  };
  const readyPriority = (a, b) => {
    const readyA = readyToOpen(a);
    const readyB = readyToOpen(b);
    return Number(readyB) - Number(readyA) || (readyA && readyB ? openingLanguage(a) - openingLanguage(b) : 0);
  };
  // Race a few opaque resolvers before a cold torrent or playlist can consume the opening seats.
  // Keep one lower picture band in the race so equally labelled copies cannot fill every slot.
  const directTargets = autoDirectOpening && probe.ENABLED && !tierSeats.some(readyToOpen)
    ? tierSeats.flatMap((copy) => {
      if (copy.kind !== 'http' || copy.link || (ep && copy._streamId !== kept.streamId)) return [];
      const release = releaseLabelOf(copy);
      if (!episodeInLabel(release, ep) || labelNamesOtherTitle(release, kept.title)
          || (!statesTheEpisode(release, ep) && nameIsntTheTitle(release, kept.title))) return [];
      const target = sourceTarget(copy, copy._streamId || kept.streamId || identity);
      if (!target) return [];
      const measured = probe.peek(target.url, target.headers);
      if (!copy._opaqueMedia && !verifiedDirectMedia(measured, kept, ep)) return [];
      if (measured?.ok === false && !opts.reprobe) return [];
      return [{ copy, target }];
    }) : [];
  const readyDirect = (copy) => {
    const entry = directTargets.find((row) => row.copy === copy);
    if (!entry) return false;
    return verifiedDirectMedia(probe.peek(entry.target.url, entry.target.headers), kept, ep);
  };
  if (directTargets.length && (opts.reprobe || !directTargets.some(({ copy }) => readyDirect(copy)))) {
    const firstBand = directTargets[0].copy.bandRank;
    const lower = directTargets.find(({ copy }) => copy.bandRank > 0 && copy.bandRank < firstBand);
    const race = lower ? [lower, ...directTargets.filter((row) => row !== lower)] : directTargets;
    let opened;
    const firstMedia = new Promise((resolve) => { opened = resolve; });
    const checks = race.slice(0, PLAY_DIRECT_PARALLEL).map(async ({ target }) => {
      const measured = await measureDirectMedia(target.url, target.headers, PLAY_DIRECT_OPEN_MS, opts.reprobe);
      if (verifiedDirectMedia(measured, kept, ep)) opened();
    });
    await clock.time('direct opening', () => withBudget(Promise.race([firstMedia, Promise.all(checks)]),
      PLAY_DIRECT_OPEN_MS, null, 'direct opening'));
  }
  const directPriority = (a, b) => Number(readyDirect(b)) - Number(readyDirect(a));
  const hlsPriority = (a, b) => Number(checkedHls(b)) - Number(checkedHls(a));
  const hlsLanguage = (s) => {
    const index = prefAudio.findIndex((language) => hasAudioLanguage(s, language));
    return index < 0 ? prefAudio.length : index;
  };
  const hlsAudioPriority = (a, b) => checkedHls(a) && checkedHls(b) ? hlsLanguage(a) - hlsLanguage(b) : 0;
  const seated = tierSeats.slice().sort((a, b) =>
    readyPriority(a, b) || directPriority(a, b) || hlsPriority(a, b) || hlsAudioPriority(a, b) || cutScore(a) - cutScore(b));
  // The seats arrive from the ranking rule already ordered inside each picture level — core/quality.js
  // `withinTierCompare` is the last term of that rule's own sort, and this sort is stable, so "smaller
  // file first, then the healthier swarm" survives into the cut without this line repeating it. It does
  // NOT belong here as an active tiebreak: read across bands it hands a roomy link the 120 MB 480p copy
  // instead of the 1080p one (measured: scripts/check-client-torrent-handoff.mjs went 21/22), and it also
  // steps over a household's audio preference, which outranks picture size (scripts/check-seat-language-
  // ranking.mjs, 5/6 when size was consulted across bands). Language and fit reorder this queue below.
  // The whole ranked walk is kept: an ordinary press only seats PLAY_MAX_TRIES copies, but a minted link
  // refused below may wake one more copy from further down the same ranking (bounded by the retry count).
  const unusable = [];
  const seatedFiles = new Set();
  const exactFiles = new Set(seated.filter(copy => copy._exactEpisode).map(engineInfo).filter(Boolean).map(noByteKey));
  const ranked = explicit ? [source] : seated.filter((copy) => {
    const file = engineInfo(copy);
    if (!file) return true;
    if (!nativeClient && remux.openingFailed(file)) {
      unusable.push(copy);
      return false;
    }
    // Add-ons can list one episode file under several labels. Leave room for distinct copies in
    // the measured queue while keeping all of the original rows available for manual selection.
    const key = noByteKey(file);
    if (seatedFiles.has(key) || (!copy._exactEpisode && exactFiles.has(key))) return false;
    seatedFiles.add(key);
    return true;
  });
  // Mirrors from one episode provider can share the same failed opening. Keep the best-ranked
  // valid copy from each provider in contention before a second mirror takes a seat.
  const episodeHlsLeads = new Set();
  if (ep && autoDirectOpening) {
    const groups = new Set();
    for (const copy of ranked) {
      if (!viableHlsOpening(copy)) continue;
      const group = copy._framexGroup || copy._framexProvider || 'primary';
      if (groups.has(group)) continue;
      groups.add(group);
      episodeHlsLeads.add(copy);
      if (episodeHlsLeads.size >= PLAY_HLS_PARALLEL) break;
    }
    const mirrors = ranked.filter(copy => checkedHls(copy) && !episodeHlsLeads.has(copy));
    const openings = [...episodeHlsLeads, ...mirrors];
    let next = 0;
    for (let index = 0; index < ranked.length; index++) {
      if (checkedHls(ranked[index])) ranked[index] = openings[next++];
    }
  }
  const episodeHlsPriority = (a, b) => checkedHls(a) && checkedHls(b)
    ? Number(episodeHlsLeads.has(b)) - Number(episodeHlsLeads.has(a)) : 0;
  const episodeHashes = new Set();
  const exactCandidates = autoOpening && ep ? ranked.filter((copy) => {
    const hash = copy._exactEpisode && torrentHash(copy);
    if (!hash || copy.status === 'down' || (seedersOf(copy) === 0 && !engineHeld(copy)?.episodeHeadBytes)
        || (gateway.isCold(hash) && !engineHeld(copy)?.episodeHeadBytes)
        || episodeHashes.has(hash)) return false;
    episodeHashes.add(hash);
    return true;
  }) : [];
  const rotationKey = ep && JSON.stringify([profile.id, identity, ep.season, ep.episode, tierReal || '', nativeClient]);
  const attempts = recentEpisodeOpens.get(rotationKey) || new Map();
  const lastOpen = (copy) => {
    const at = attempts.get(torrentHash(copy)) || 0;
    return Date.now() - at < EPISODE_WARM_ROTATION_MS ? at : 0;
  };
  const episodeEvidence = (copy) => {
    const known = engineHeld(copy);
    if (known?.episodeHeadBytes > 0) return 2;
    return known?.hasEpisode && known.peers > 0 && !recentNoByte(copy) ? 1 : 0;
  };
  const knownEpisode = exactCandidates.slice().sort((a, b) =>
    episodeEvidence(b) - episodeEvidence(a) || Number(!!b._priorOpening) - Number(!!a._priorOpening))
    .find(copy => episodeEvidence(copy) > 0);
  const rotated = exactCandidates.filter(copy => copy !== knownEpisode)
    .sort((a, b) => lastOpen(a) - lastOpen(b) || Number(!!b._priorOpening) - Number(!!a._priorOpening));
  const verifiedEpisodes = (knownEpisode ? [knownEpisode, ...rotated] : rotated).slice(0, 2);
  const verifiedEpisodePriority = (copy) => {
    const found = verifiedEpisodes.indexOf(copy);
    return found < 0 ? verifiedEpisodes.length : found;
  };
  for (const copy of verifiedEpisodes) {
    const at = ranked.indexOf(copy);
    if (at < PLAY_MAX_TRIES) continue;
    const replace = ranked.slice(0, PLAY_MAX_TRIES)
      .findLastIndex(row => !verifiedEpisodes.includes(row) && !readyToOpen(row) && !readyDirect(row));
    if (replace >= 0) [ranked[replace], ranked[at]] = [ranked[at], ranked[replace]];
  }
  // Several renditions of one failing HLS upstream must not use every opening seat.
  if (autoOpening && gateway.MODE === 'http' && ranked.length > PLAY_MAX_TRIES
      && ranked.slice(0, PLAY_MAX_TRIES).every(checkedHls)) {
    const fallback = ranked.findIndex((s) => s.kind === 'torrent' && s.status !== 'down' && s.seeders !== 0);
    if (fallback >= PLAY_MAX_TRIES) {
      [ranked[PLAY_MAX_TRIES - 1], ranked[fallback]] = [ranked[fallback], ranked[PLAY_MAX_TRIES - 1]];
    }
  }
  /* Round 58: swarm reserve. A seated list built only from what ranks warm can fill every seat with one
     carrier's HTTP copies - measured tonight: thirteen refusing hosted links took all six seats while
     torrentio held 260 streams in the wings, and the press then answered "no playable source" over a live
     swarm. Reserve two seats for the best torrent copies whenever this hub can serve swarms; ranking still
     decides the winner, the reserve only decides who gets asked. */
  if ((gateway.MODE === 'http' || debrid.ready()) && ranked.length > PLAY_MAX_TRIES) {
    let seated = 0;
    for (let i = 0; i < PLAY_MAX_TRIES; i++) {
      if (ranked[i] && ranked[i].kind === 'torrent') seated++;
    }
    let need = 2 - seated;
    for (let j = PLAY_MAX_TRIES; j < ranked.length && need > 0; j++) {
      const tor = ranked[j];
      if (!tor || tor.kind !== 'torrent' || tor.status === 'down' || tor.seeders === 0) continue;
      let drop = -1;
      for (let i = PLAY_MAX_TRIES - 1; i >= 0; i--) {
        if (ranked[i] && ranked[i].kind !== 'torrent') { drop = i; break; }
      }
      if (drop < 0) break;
      [ranked[drop], ranked[j]] = [ranked[j], ranked[drop]];
      need--;
    }
  }
  const queue = ranked.slice(0, PLAY_MAX_TRIES);
  clock.counts.seats = queue.length;
  // What the seat order actually read, handed to whoever asked for it. scripts/check-seat-swarm-liveness.mjs
  // is the only caller: it hands this function its own rows through `seatFixture` and reads the terms back
  // here, so it asserts on the arithmetic that decided a real press instead of re-deriving it. Undefined on
  // every ordinary press in the hub's life - the line is one `typeof` and changes nothing. It fires at the
  // seat decision, not inside `rankDown`, because a comparator may run before this point (kanban order) and
  // after it (the fit pass), and the queue is the answer both of them were racing to produce.
  if (typeof opts.seatReport === 'function') opts.seatReport(queue.map(seatTerms));
  // Ask the engine about every seated copy at once, before the walk starts.
  //
  // A cold torrent costs the press a couple of seconds of metadata wait each, and the walk used to pay
  // that one copy at a time: a measured press spent 7.8 s of its 24 s asking the engine about three
  // copies in turn. The title page already warms the top four of the list it was showing, but a series
  // press addresses the EPISODE, whose copies are a different set of torrents — so that warm lands on
  // hashes this press never asks about. Firing the same warm here, over the seats this press will
  // actually walk, waits on nothing and makes the second and third copies arrive already resolved.
  if (gateway.MODE === 'http' && queue.length && !queue.some(readyToOpen)) {
    const openingHashes = verifiedEpisodes.map(torrentHash);
    if (openingHashes.length) {
      const now = Date.now();
      const recent = new Map([...attempts].filter(([, at]) => now - at < EPISODE_WARM_ROTATION_MS));
      openingHashes.forEach(hash => recent.set(hash, now));
      recentEpisodeOpens.delete(rotationKey);
      recentEpisodeOpens.set(rotationKey, recent);
      while (recentEpisodeOpens.size > 256) recentEpisodeOpens.delete(recentEpisodeOpens.keys().next().value);
    }
    // Hand the walk queue over exactly as the walk will see it: prewarm already skips every seat that
    // is not a torrent, and magnetOf answers null for them, so a filter here would only hide seats
    // from the warm without changing what it warms.
    gateway.prewarm(queue.map((s) => {
      const magnet = magnetOf(kept.streamId || identity, s);
      return magnet ? Object.assign({}, s, { url: magnet }) : s;
    }), ep ? { season: ep.season, episode: ep.episode } : null, {
      estimateNeed: (copy, file) => ranking.estimateMbps({ ...copy, sizeBytes: file.fileSize || copy.sizeBytes }, kept),
      openingHashes,
    });
  }
  // Then the copies this connection can actually feed. Once the hub has measured the engine's rate, a
  // 6 GB 4K copy stops competing with a 900 MB 720p one: the smaller is tried first because the bigger
  // one is known to stall. A source that is not a torrent gets the same standing as one that fits,
  // because it is the 70 Mbps HTTP path rather than the 1 Mbps BitTorrent one. The viewer asked for top
  // quality and gets the top quality that plays — which is what "Auto" means in a paid app.
  // What this pipe can carry, for the purpose of seating. Only a measurement of the swarm path counts:
  // measured tonight, the panel's read of this hub ran at 23 Mbps through loopback while the swarm behind
  // the hub carried 0.7, so a client's own downlink number describes a different pipe and seats nothing.
  const seatLinkMbps = () => swarmMbps;
  // Language belongs to the copy, so it has to be weighed where copies are weighed - not only after a
  // copy is chosen, which is what the post-hoc track pick at the answer stage does today (byPref/desiredLang
  // far below). A household that asks for Hindi gets a 720p copy whose measured track list contains Hindi
  // ahead of an English-only 1080p copy; a copy whose audio tracks were never probed abstains rather than
  // being guessed at, exactly like `link == null` does in fitRank. This demotes provably-wrong copies; it
  // never promotes past a rankDown tier, and it reads prefAudio, the same resolved household list the
  // answer stage uses, so there is one source for the number.
  const wantLang = (Array.isArray(prefAudio) ? prefAudio : []).filter(Boolean);
  const probedCopies = (list) => list.filter((x) => Array.isArray(x && x.audioTracks) && x.audioTracks.length);
  // Which rung of the household's ordered list each copy actually satisfies. The owner's setting is
  // "1. Hindi -> 2. English -> default", an ORDER tried rung by rung, and a set test broke it: with
  // ['hin','eng'] an English-only copy counted as carrying the request through its second rung and was
  // never demoted, which is the owner's "i selected hindi but it played english anyway".
  const langRung = (x) => {
    if (!wantLang.length) return 0;
    const tracks = x && Array.isArray(x.audioTracks) ? x.audioTracks : [];
    if (!tracks.length) return 0;                     // unprobed: no opinion, ranking alone decides
    for (let i = 0; i < wantLang.length; i++) if (hasAudioTrack(x, wantLang[i])) return i;
    return wantLang.length;                            // probed and carries none of them
  };
  // Measured against the best rung this title can actually satisfy, not against rung 0. The first version
  // of the ordered rule put unprobed copies at 0 and a fallback-language copy above them, which handed a
  // roomy panel 480p/120 MB instead of the best-ranked 1080p: a copy whose audio was never probed is not
  // evidence of anything, so it must not outrank a copy that provably speaks one of the household's
  // languages. baseline = the best rung any PROBED copy reaches while carrying a listed language; carriers
  // at that level and ignorant copies both sit at 0, and only copies strictly below what this title can do
  // step down. With no preference, or nothing probed, baseline is 0 and every seat is unchanged.
  // Over the WHOLE ranked walk, not the cut queue: the queue's membership now depends on a score that has
  // language removed from it, so measuring the best achievable rung against the cut would be circular -
  // langSeat needs baseline, baseline would need the cut, and the cut would be choosing copies without ever
  // having seen what this title can do for the household's languages.
  let baseline = -1;
  for (const x of ranked) {
    if (!wantLang.length || !Array.isArray(x && x.audioTracks) || !x.audioTracks.length) continue;
    if (!wantLang.some((l) => hasAudioTrack(x, l))) continue;   // carries none of them: not a carrier
    const r = langRung(x);
    if (baseline < 0 || r < baseline) baseline = r;
  }
  if (baseline < 0) baseline = 0;
  const langSeat = (x) => {
    if (!Array.isArray(x && x.audioTracks) || !(x.audioTracks || []).length) return 0;
    return Math.max(0, langRung(x) - baseline);
  };
  const firstRungCarries = (list) => list.filter((x) => Array.isArray(x && x.audioTracks)
    && x.audioTracks.length && hasAudioTrack(x, wantLang[0])).length;
  const anyRungCarries = (list) => list.filter((x) => Array.isArray(x && x.audioTracks)
    && x.audioTracks.length && wantLang.some((l) => hasAudioTrack(x, l))).length;
  // build 94: peer count prices the claim, it does not merely report it. A copy sitting in a crowded
  // swarm warms for less of the pipe than an equally sized copy alone in a dead one, so when bandwidth
  // is the binding limit a populated copy legitimately takes the seat ahead of a richer but lonely one.
  // Unknown peers stay neutral (1), exactly as every other peer rule in this file treats "unknown".
  const swarmClaim = (s) => {
    const n = seedersOf(s);
    if (n == null || !Number.isFinite(n)) return 1;
    return n >= 60 ? 0.9 : (n >= 20 ? 1 : 1.12);
  };
  const fitRank = (s) => {
    // On this device a copy larger than its free cache minus the reserve it keeps for everything else
    // does not fit, whatever the swarm says: its own engine refuses it, after the press has spent its
    // patience waiting. The seat order learns that from the number the client sent, instead of letting
    // the player discover it twenty seconds later.
    if (engineRoom != null && s && s.kind === 'torrent' && Number(s.sizeBytes) > 0
        && Number(s.sizeBytes) > engineRoom - CLIENT_ENGINE_RESERVE_BYTES) return Number(s.sizeBytes);
    // A panel that owns its BitTorrent engine fetches the swarm itself; this hub never carries those
    // bytes, so what this box's pipe can feed says nothing about what that copy will do. Only the room
    // on the device constrains the seat. (Measured the other way round: with the hub as fetcher the same
    // rule demoted the best copy for a link the client was never going to use.)
    // build 94: when the client has measured its own downlink and reported it, THAT number is the pipe
    // this seat will drink through, so the fit rule applies to it instead of abstaining - a 2.9 GB 1080p
    // copy priced against the panel's real link no longer outranks what that link can actually feed.
    // Without the report the old abstention stands: the hub's own swarm measurement says nothing about
    // the client's link, and guessing capacity wrong is a quality loss on every good connection.
    if (clientEngine) {
      if (clientMbps == null || !s || s.kind !== 'torrent') return -1;
      const insideMb = s._streamId ? Number((engineInfo(s) || {}).fileSize) || 0 : 0;
      const needClient = insideMb > 0
        ? ranking.estimateMbps({ ...s, sizeBytes: insideMb }, kept)
        : (s._streamId ? null : ranking.estimateMbps(s, kept));
      if (!needClient) return -1;
      const pricedClient = needClient * swarmClaim(s);
      return pricedClient <= clientMbps * fitCeiling ? 0 : pricedClient;
    }
    const link = seatLinkMbps();
    if (!s || s.kind !== 'torrent') return -1;
    // Nothing has been measured through this engine yet - the first press of a session. An unknown pipe is
    // not a wide one: measured on the household hub (TorrServer :8090, imdb:tt7526136), the first walk of
    // a session seated 2160p/4.6 GB ahead of everything because quality was the only remaining tiebreak,
    // then spent the press on copies its 0.7 Mbps could never feed. Until the pipe is known, the copy with
    // the smallest claim on it takes the seat. This is seating only; the ladder the viewer reads is still
    // quality then size, and the first measurement replaces this guess from the next press onward.
    // An unmeasured pipe gets no opinion here. The first draft of this rule treated "unknown" as "thin"
    // and seated the smallest claim first, because the household hub's first walk of a session did exactly
    // that on a 0.7 Mbps swarm and spent the press on copies it could not feed. Measured the other side of
    // the same rule: on a healthy line the first press then handed viewers 480p/120 MB instead of the
    // 1080p they asked for, because the only evidence in hand was the size of the claim. Guessing capacity
    // wrong is a quality loss on every good connection; waiting for the measurement now costs little,
    // since a copy that delivers no byte is failed over inside 15 s rather than two minutes
    // (core/StallBudget.kt + PlayerActivity). Margin applies to a measured pipe; an unmeasured one is
    // ordered by the ranking alone, with the ignorance stated in PLAY QUEUE.
    if (link == null) return -1;
    // A season pack's `sizeBytes` is the whole season, while this press plays one file inside it.
    // Judged on that number a 2.4 GB pack needs 45 Mbps against this swarm's 2 and sorts behind every
    // per-episode copy — which is how the pack the engine already had open never took a seat. The
    // file this episode actually plays is the one that has to be carried: the engine knows its size
    // once it has resolved the pack, and an unknown size is not a reason to seat a copy last.
    const inside = s._streamId ? Number((engineInfo(s) || {}).fileSize) || 0 : 0;
    const need = inside > 0
      ? ranking.estimateMbps({ ...s, sizeBytes: inside }, kept)
      : (s._streamId ? null : ranking.estimateMbps(s, kept));
    if (!need) return -1; // an adaptive ladder has no fixed bitrate; it adjusts itself
    // build 94: price the claim by swarm health before weighing it against the pipe, so a denser copy
    // wins ties the old rule settled on size alone.
    const priced = need * swarmClaim(s);
    return priced <= link * fitCeiling ? 0 : priced;
  };
  // The seats keep their known-bad order under the fit pass: fitRank reorders WITHIN a rankDown tier,
  // it may not promote past one. Reordering by fit alone let a dead hoster link and an aggregator's
  // wrong-title answer keep the two front seats of a 13-copy title - they are HTTP (fit -1) so they
  // led every time, while five working torrent copies waited below the 5-second budget.
  queue.sort((a, b) => readyPriority(a, b) || directPriority(a, b) || hlsPriority(a, b)
    || episodeHlsPriority(a, b) || hlsAudioPriority(a, b)
    || verifiedEpisodePriority(a) - verifiedEpisodePriority(b) || (rankBase(a) - rankBase(b))
    || (langSeat(a) - langSeat(b))
    || (HOLD_BONUS_ORDER === 'after-lang' ? (holdSeat(a) - holdSeat(b)) : 0)
    || (fitRank(a) - fitRank(b))
    || (HOLD_BONUS_ORDER === 'after-fit' ? (holdSeat(a) - holdSeat(b)) : 0)
    // Last, and only between two copies of the SAME level: the owner's order inside a tier is fewer bytes
    // first, then the healthier swarm. Ahead of it sit liveness, the household's audio language and what
    // the link can feed, because on this owner's list those outrank "fewer bytes" (their words: within one
    // tier smaller first; and the language gate at scripts/check-seat-language-ranking.mjs).
    || qualityCore.tierOrderCompare(a, b));
  if (process.env.PLAY_DEBUG) {
    const seenLink = seatLinkMbps();
    log('PLAY QUEUE', identity, queue.length + ' seats: '
      + queue.map((s) => (s._addon || '?') + '/' + rankDown(s) + '/' + fitRank(s)
        + ':' + String(labelOf(s)).slice(0, 22)).join(' | ').slice(0, 700)
      // Which number ordered this walk, so "why did the 2160p lose" is answered from the log rather than
      // argued about. Copies demoted by the margin are never tried, so they never appear in tried[].
      + ' | link=' + (seenLink == null ? 'unknown' : seenLink.toFixed(2))
      + ' fits-under=' + (seenLink == null ? '?' : (seenLink * fitCeiling).toFixed(2))
      // Which languages this household asked for and how many of these seats actually carry them, so
      // "why did the 1080p lose" is answered from the line too. Unprobed copies are counted as unknown
      // rather than as missing.
      + ' | langs=' + (wantLang.length ? wantLang.join(',') : 'none-asked')
      // Both counts, because they answer different questions: how many seats satisfy the request at all,
      // and how many satisfy its FIRST rung - the difference between the two is exactly the set-vs-order
      // bug this rule used to have, and it is the number to read when a household's fallback language wins.
      + ' carry=' + (wantLang.length ? anyRungCarries(queue) : 0)
      + '/' + probedCopies(queue).length
      + ' carry-first=' + (wantLang.length ? firstRungCarries(queue) : 0)
      + '/' + probedCopies(queue).length);
  }
  // An explicit copy is the only copy this press may start: "try this copy" is a person's decision,
  // and the answer is either that copy or an honest refusal. Copies past the first seats are only
  // woken by an automatic walk.
  const spare = explicit ? [] : ranked.slice(PLAY_MAX_TRIES)
    .sort((a, b) => readyPriority(a, b) || directPriority(a, b) || hlsPriority(a, b) || hlsAudioPriority(a, b) || (rankBase(a) - rankBase(b))
      || (langSeat(a) - langSeat(b))
      || (HOLD_BONUS_ORDER === 'after-lang' ? (holdSeat(a) - holdSeat(b)) : 0)
      || (fitRank(a) - fitRank(b))
      || (HOLD_BONUS_ORDER === 'after-fit' ? (holdSeat(a) - holdSeat(b)) : 0)
      || qualityCore.tierOrderCompare(a, b));

  const deadline = Date.now() + PLAY_TOTAL_BUDGET_MS;
  // Exact packs begin resolving together. Allow one shared metadata window while HLS opens and keep
  // the rest of the Play budget for bytes. Each cold alias must not spend another 2.5 seconds.
  const episodeMetadataDeadline = verifiedEpisodes.length ? Date.now() + 4000 : null;
  const tried = [];
  // Wave 312: which seats this press has already questioned, by identity. The rescue pass below must
  // not spend the same seconds proving the same copy twice, so every seat the walk enters is marked
  // here and the rescue skips anything already marked.
  const walkedIds = new Set();
  const seatKey = (s) => String((s && s.id != null) ? s.id : labelOf(s) || '');
  // A torrent only becomes an address the TV can open through a P2P gateway or a paid resolver. With
  // both off, a torrent seat is a press this hub cannot finish, and a magnet is not a stream: the
  // walk must not spend its seconds on copies whose only possible answer is a "warming" that will
  // never warm. Keep the best magnet for clients that do own an engine, and for the log.
  const canServeTorrents = gateway.MODE === 'http' || debrid.ready();
  // A client that owns an engine does not need this hub to serve the swarm: it can be handed the magnet.
  // This is only ever the case when the hub itself cannot serve one, so every press on a hub with a
  // gateway or a debrid account keeps the answer it has always given, measurement included.
  const canTakeTorrents = clientEngine && !canServeTorrents;
  const hasTorrentFallback = !explicit && (canServeTorrents || canTakeTorrents)
    && queue.some((s) => s.kind === 'torrent');
  let deferredHls = false;
  let walkTimedOut = false;
  let magnetOnly = null; // the best torrent copy when this hub has no way to hand one over
  let mintedTries = 0; // how many minted links this press has actually had to check
  // What this response adds to the source's own reasoning: the container it chose and why, and whether
  // the engine is the one holding the copy back. Appended to `source.why` at the end, never replacing it.
  const extraWhy = [];
  let out = null;
  let vodInput = null;
  let lastResort = null; // a torrent the gateway could not serve: unplayable here, fine on an engine client
  let slowGateway = null; // a gateway link that resolved but has not proved it can carry this file
  let tooSlow = null; // a gateway link that produced bytes, just not fast enough for this file
  let coldEngine = 0; // copies the engine has not read yet this press
  let reseated = 0;   // times this press has cut in a live copy after the engine went cold on two
  let cueDeadline = null;
  let cuesWaiting = false;
  const cueProbes = new Map();
  const pendingCues = (file) => nativeClient && matroskaOpening.pending(file);
  const checkCues = (file) => {
    const cues = pendingCues(file);
    if (!cues) return true;
    if (!cueProbes.has(cues.key) && cueProbes.size < 4) {
      cueDeadline ??= Math.min(deadline - 250, Date.now() + 1000);
      cueProbes.set(cues.key, matroskaOpening.verify(file, cues, cueDeadline));
    }
    return cueProbes.get(cues.key) || false;
  };
  const cueBlocked = async (file, copy) => {
    if (await checkCues(file)) return false;
    cuesWaiting = true;
    tried.push(labelOf(copy) + ': its Matroska seek index is still arriving');
    log('PLAY CUES WARMING', identity, labelOf(copy));
    return true;
  };

  const hlsDeadline = hasTorrentFallback ? deadline - PLAY_TORRENT_FALLBACK_MS : deadline;
  const mintCopy = (cand, addon, cutoff, cached = false) => {
    const tube = addon.id === 'kids-yt';
    const mintOpts = tube ? { maxHeight: Math.min(profileHeight, Number(opts.displayMaxHeight) || 720),
      reprobe: opts.reprobe === true } : { cached };
    return withBudget(Promise.resolve().then(() => addon.play(streamAddress(cand), cand, mintOpts)),
      Math.max(1, Math.min(tube ? PLAY_TOTAL_BUDGET_MS : META_BUDGET_MS, cutoff - Date.now())), null, 'play ' + addon.id);
  };
  const requestedHlsAudio = remux.streamIndex(opts.audio, 'a');
  const hlsAudioSelection = container === 'mp4' && nativeVodHls ? {
    trackId: requestedHlsAudio == null ? null : 'a:' + requestedHlsAudio,
    languages: typeof opts.audio === 'string' && /^[a-z]{2,3}$/i.test(opts.audio)
      ? [media.langOf(opts.audio), ...prefAudio] : prefAudio,
    languageOf: media.langOf,
    maxHeight: Math.min(profileHeight, Number(opts.displayMaxHeight) || 2160),
    maxBitrateMbps: playPrefs.maxBitrateMbps,
  } : null;
  const prepareHls = (target, cutoff) => hlsSource.prepare(target.url, target.headers || {},
    Math.max(100, Math.min(PLAY_HLS_OPEN_MS, cutoff - Date.now())), upstreamAdaptation, true,
    hlsAudioSelection);

  // Validate a bounded set of VOD alternatives concurrently. The walk still considers results in
  // preference order, so a quick English copy doesn't leapfrog one carrying the preferred Hindi audio.
  const hlsOpenings = new Map();
  if (autoOpening && !queue.some(readyToOpen)) {
    const eligible = queue.filter(viableHlsOpening).slice(0, PLAY_HLS_PARALLEL);
    for (const cand of eligible) {
      const addon = addonOf(cand);
      if (typeof addon?.play !== 'function') continue;
      const cutoff = Math.min(hlsDeadline, Date.now() + PLAY_HLS_OPEN_MS);
      const opening = (async () => {
        let target = await mintCopy(cand, addon, cutoff, true);
        if (!target?.url || target.kind !== 'hls') return { target };
        try {
          return { target, input: await prepareHls(target, cutoff) };
        } catch (error) {
          const status = readahead.originRefusal(error.message);
          if (![401, 403, 404, 410].includes(status) || cutoff - Date.now() < 400) return { target, error };
          // The current discovery result can contain an expired link. Re-mint just this rendition.
          const fresh = await mintCopy(cand, addon, cutoff);
          if (!fresh?.url || fresh.url === target.url || fresh.kind !== 'hls') return { target, error };
          target = fresh;
          try { return { target, input: await prepareHls(target, cutoff) }; }
          catch (refused) { return { target, error: refused }; }
        }
      })();
      hlsOpenings.set(cand, opening.catch((error) => ({ target: null, error })));
    }
  }
  // The engine can warm each known index while the HLS checks run. All checks share one deadline.
  if (nativeClient && !queue.some(readyToOpen)) {
    for (const copy of queue) {
      const file = copy.kind === 'torrent' && engineInfo(copy);
      if (file) checkCues(file);
    }
  }

  /* Round 60: cushion pre-warm. A serial walk measures each seat one at a time, so a press against
     several refused copies pays the SUM of their probe windows - measured live at 8.7 s on imdb:tt0104431 -
     while the hosts themselves could answer in parallel. Same shape as the HLS opening warm above: mint and
     cushion the next few seats now, keyed by seat, and let the walk below consume an answer that already
     landed instead of starting its own socket. Selection semantics do not change: the walk still adopts the
     first seat that passes in rank order; it no longer waits for the network to discover verdicts the
     ranking already committed to accepting. One socket per host at most, depth capped, everything else
     falls through to the original fresh-measure path untouched. */
  const cushionPrep = new Map();
  if (process.env.PLAY_PREWARM !== '0' && autoOpening && !explicit
      && readahead.cfg().direct && kept.type !== 'channel') {
    const warmedHosts = new Set();
    for (const [idx, cand] of queue.slice(0, PLAY_CUSHION_PARALLEL + 2).entries()) {
      if (cushionPrep.size >= PLAY_CUSHION_PARALLEL) break;
      const addon = addonOf(cand);
      if (!addon || typeof addon.play !== 'function') continue;
      const key = seatKey(cand);
      if (cushionPrep.has(key)) continue;
      const prep = (async () => {
        const t = await mintCopy(cand, addon, deadline, true);
        if (!t || !t.url) {
          log('PLAY PREWARM MISS', identity, labelOf(cand), 'mint gave no target');
          return null;
        }
        // Torrent seats: the engine's resolve and the sustain window are exactly what the walk pays for
        // one after another, so both legs start here instead. The resolve and sustain budgets copy the
        // walk's own formulas for this seat's rank; a swap inside the walk may hand a copy a different
        // rank later, which only shifts how long a cold metadata wait or a fair-share window is allowed
        // to run - the bytes measured stay the bytes the press would have measured.
        if (cand.kind === 'torrent') {
          const r = await gateway.resolve(
            { ...cand, url: t.url, infoHash: t.infoHash },
            { clientOrigin: opts.clientOrigin,
              budgetMs: episodeMetadataDeadline === null
                ? Math.max(1200, Math.min(idx === 0 ? 4000 : 2500, deadline - Date.now() - 1200))
                : Math.max(0, Math.min(episodeMetadataDeadline - Date.now(), deadline - Date.now() - 1200)),
              want: ep ? { season: ep.season, episode: ep.episode } : null },
          );
          if (!r.url) {
            log('PLAY PREWARM MISS', identity, labelOf(cand), 'engine gave no file (' + (r.reason || '?') + ')');
            return null;
          }
          const needsT = ranking.estimateMbps(
            Number(r.fileSize) > 0 && (!Number(cand.sizeBytes) || Number(r.fileSize) < Number(cand.sizeBytes))
              ? { ...cand, sizeBytes: Number(r.fileSize) } : cand, kept);
          const engBase = String((gateway.status() || {}).engine || '').replace(/\/+$/, '');
          const buf = readahead.acquire({
            hash: r.hash, fileId: r.fileId,
            engineUrl: engBase ? gateway.enginePlayUrl(r.hash, r.fileId) : r.url,
          });
          if (!buf) {
            log('PLAY PREWARM MISS', identity, labelOf(cand), 'readahead held no reader');
            return null;
          }
          readahead.noteNeed({ hash: r.hash, fileId: r.fileId }, needsT);
          const atT = resumeOffset(
            { sizeBytes: Number(r.fileSize) || Number(r.sizeBytes) || Number(cand.sizeBytes) || 0 },
            { durationMs: Number(kept.durationMs) || 0 },
            opts.positionMs,
          );
          const mT = readahead.sustain(buf, {
            needMbps: needsT,
            at: atT,
            budgetMs: Math.max(1000, Math.min(readahead.cfg().sustainMs,
              idx === 0
                ? Math.max(0, deadline - Date.now() - 900)
                : Math.floor(Math.max(0, deadline - Date.now() - 900)
                  / Math.max(1, queue.length - idx)))),
          });
          return { kind: 'torrent', hash: r.hash, fileId: r.fileId, needs: needsT, at: atT, m: mT };
        }
        if (t.link === true || t.kind === 'link' || t.kind === 'hls') {
          log('PLAY PREWARM MISS', identity, labelOf(cand), 'not a plain http copy (' + t.kind + ')');
          return null;
        }
        if (!/^https?:\/\//i.test(String(t.url))) return null;
        const need = ranking.estimateMbps(cand, kept);
        const readyOpening = t.opaqueMedia && t.probe && t.probe.seekable && t.probe.rateReliable
          && t.probe.kbps >= ((need || 1) * speedBar * 1000);
        if (readyOpening || t.live || cand._noCushion === true) {
          log('PLAY PREWARM MISS', identity, labelOf(cand), 'opening already proven fast');
          return null;
        }
        const host = String(t.url).split('/')[2] || '';
        if (warmedHosts.has(host)) {
          log('PLAY PREWARM MISS', identity, labelOf(cand), 'host already warmed this press');
          return null;
        }
        warmedHosts.add(host);
        const at = resumeOffset(
          { sizeBytes: Number(cand.sizeBytes) || Number(t.sizeBytes)
            || Number(t.probe && t.probe.sizeBytes) || 0 },
          { durationMs: Number(kept.durationMs) || Number(t.probe && t.probe.durationMs) || 0 },
          opts.positionMs,
        );
        const md = readahead.cushionUrl(t.url, t.headers || {}, {
          needMbps: need, at, leftMs: deadline - Date.now(),
        });
        return { url: t.url, headers: t.headers || {}, need, at, md };
      })().catch((e) => { log('PLAY PREWARM FAIL', identity, e.message); return null; });
      cushionPrep.set(key, prep);
    }
  }
  if (cushionPrep.size) log('PLAY PREWARM KICK', identity, 'seats=' + cushionPrep.size);

  /**
   * The optional paid resolver, tried before the gateway. It only ever *adds* an answer: disabled, slow
   * or refused and the caller falls through to the code below unchanged. The budget is deliberately
   * smaller than a Play press, so a provider that is thinking cannot spend the time the gateway needs.
   */
  const tryDebrid = async (o, cand) => {
    if (cand._exactEpisode || !debrid.ready()) return null;
    const isTorrent = cand.kind === 'torrent' || /^magnet:/i.test(String(o.url || ''))
      || /^[a-fA-F0-9]{40}$/.test(String(o.infoHash || ''));
    const isHoster = cand.kind === 'hoster' || o.kind === 'hoster' || debrid.isHosterUrl(o.url);
    if (!isTorrent && !isHoster) return null;
    const left = deadline - Date.now();
    if (left < 2000) return null;
    const budgetMs = Math.max(700, Math.min(3200, left - 1200));
    let r = null;
    try {
      r = await debrid.resolve(
        { kind: isTorrent ? 'torrent' : 'hoster', url: o.url, magnet: o.url, infoHash: o.infoHash },
        { want: ep ? { season: ep.season, episode: ep.episode } : null, budgetMs },
      );
    } catch (e) {
      // debrid.resolve() itself never throws; this is belt-and-braces for a future adapter.
      r = { url: null, reason: 'debrid failed' };
    }
    if (!r || !r.url) {
      if (r && !r.skipped) {
        tried.push(labelOf(cand) + ': debrid ' + (r.reason || 'no answer'));
        log('DEBRID MISS', identity, labelOf(cand), r.reason || 'no answer');
      }
      return null;
    }
    const value = Object.assign({}, o);
    value.mode = 'direct';
    value.kind = r.kind === 'hls' ? 'hls' : 'http';
    value.url = r.url;
    value.provider = r.provider;
    value.providerLabel = r.providerLabel || r.provider;
    value.expiresAt = r.expiresAt || null;
    value.debrid = {
      provider: r.provider || null,
      providerLabel: value.providerLabel || null,
      kind: value.kind,
      expiresAt: value.expiresAt,
      fileName: r.fileName || null,
      fileSize: r.fileSize || null,
      cached: r.cached === true,
    };
    if (isTorrent) value.magnet = o.url;
    value.headers = {};
    extraWhy.push('debrid: served by ' + (value.providerLabel || 'your provider')
      + ' as ordinary HTTP, no P2P engine involved');
    return value;
  };

  for (const copy of unusable) tried.push(labelOf(copy) + ': this file has an unreadable video header');
  const resolvedTorrentFiles = new Set();
  let labelOverride = null; // set when a named pick plays despite its own release name
  let reminted = false; // one throw-away of the cached stream answer per play press
  const walkAt = Date.now();
  let windowsPaid = 0; // timed measurement windows this press has paid for
  let deadMeasured = false; // this press already measured a copy at ~0 bytes — stop paying for more
  let touchedTorrent = false; // did this press actually open any swarm copy before failing?
  for (let seat = 0; seat < queue.length; seat++) {
    // The parallel warm may have filled a source while the first provider was answering.
    const readySeat = queue.findIndex((copy, i) => i >= seat && readyToOpen(copy));
    if (readySeat > seat) [queue[seat], queue[readySeat]] = [queue[readySeat], queue[seat]];
    else if (readySeat < 0) {
      const readySpare = spare.findIndex(readyToOpen);
      if (readySpare >= 0) [queue[seat], spare[readySpare]] = [spare[readySpare], queue[seat]];
    }
    const cand = queue[seat];
    clock.counts.tries++;
    walkedIds.add(seatKey(cand));
    if (cand.kind === 'torrent') touchedTorrent = true;
    const addon = addonOf(cand);
    if (!addon || typeof addon.play !== 'function') continue;
    // A short zero-byte sample cannot rule out an open reader. Keep it eligible until the full
    // startup allowance has passed, and always reconsider it when the reader gains usable bytes.
    const silent = recentNoByte(cand);
    if (!explicit && silent && silent.streak >= PLAY_NOBYTE_TRIES
        && silent.at - silent.since >= PLAY_SWARM_STARTUP_MS) {
      tried.push(labelOf(cand) + ': no bytes across recent attempts');
      continue;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      walkTimedOut = true;
      tried.push('out of time after ' + queue.indexOf(cand) + ' tries');
      break;
    }
    const hlsKey = hlsKeyFor(cand);
    const copyDeadline = hlsKey ? hlsDeadline : deadline;
    if (hlsKey && !explicit) {
      const recent = recentHlsFailures.get(hlsKey);
      if (recent && recent.until > Date.now()) {
        tried.push(labelOf(cand) + ': ' + recent.message + ' (recent attempt)');
        continue;
      }
      if (!hlsOpenings.has(cand) && Date.now() + 400 > copyDeadline) {
        deferredHls = true;
        tried.push(labelOf(cand) + ': reserved time for the other copies');
        continue;
      }
    }
    // The label tests, run BEFORE paying for the mint. Asking an aggregator for an address costs
    // ~3 s per copy on this hub, and the copy it mints is the one its label already named: when the
    // label states another programme the mint is spent and the rejection is certain. Measured live:
    // three aggregator junk copies spent nine of a press's eight seconds minting answers the walk
    // then threw away. An explicit Quality-menu pick still pays the mint first (it may play despite
    // an odd release name), and every test below is re-applied to the minted copy unchanged.
    const liveChannel = kept.type === 'channel' || !!kept.live;
    const named = wanted && (wanted.id ? String(cand.id) === String(wanted.id)
      : wanted.label && labelOf(cand) === wanted.label);
    const release = releaseLabelOf(cand);
    // The title guards read this stripped label: a carrier's own name is not a claim about the film.
    const titleGuardLabel = withoutHouseWords(release, addon);
    if (!named && !liveChannel) {
      // A code the pressed identity carries and the title repeats is proof enough for the name guards:
      // the house-named copy of exactly this catalogue entry cannot be another film.
      const confirms = identityConfirmsTitle(identity, kept.title);
      if (labelNamesOtherTitle(titleGuardLabel, kept.title)) {
        tried.push(labelOf(cand) + ': its name is another title');
        log('PLAY WRONG TITLE', identity, labelOf(cand), kept.title);
        continue;
      }
      if (!episodeInLabel(release, ep)) {
        tried.push(labelOf(cand) + ': its name is another episode');
        log('PLAY WRONG EPISODE', identity, labelOf(cand), ep ? ('S' + ep.season + 'E' + ep.episode) : '?');
        continue;
      }
      if (!confirms && !statesTheEpisode(release, ep) && nameIsntTheTitle(titleGuardLabel, kept.title)) {
        tried.push(labelOf(cand) + ': its name is not ' + (kept.title || 'this title'));
        log('PLAY LABEL MISMATCH', identity, labelOf(cand), kept.title);
        continue;
      }
    }
    const prepared = hlsOpenings.has(cand)
      ? await clock.time('HLS opening', () => hlsOpenings.get(cand)) : null;
    const o = prepared ? prepared.target : await clock.time('mint', () => mintCopy(cand, addon, copyDeadline));
    if (!o || !o.url) {
      // The addon named this copy and then had no address for it. Saying which addon is the whole
      // diagnosis: one aggregator whose mint endpoint is failing looks nothing like a dead internet.
      tried.push(labelOf(cand) + ': no play target from ' + addon.id);
      if (hlsKey && !explicit) rememberHlsFailure(hlsKey, 'no play target from ' + addon.id);
      log('PLAY NO TARGET', identity, addon.id, labelOf(cand),
        'copyKeys=' + Object.keys(cand || {}).slice(0, 12).join(','),
        'mintKeys=' + Object.keys(o || {}).slice(0, 8).join(','));
      continue;
    }
    // The two label tests. A copy whose own name is another release is the most common way a free
    // source turns out to be the wrong film, so the ladder will not pick one by itself.
    // A live channel's "label" is a quality ("576p stream"), not a release name. The film title
    // guard does not apply: it rejected every channel whose label was not its name, which was most
    // of the wall. Identity is the channel; the variants are its feeds.
    const otherTitle = liveChannel ? false : labelNamesOtherTitle(titleGuardLabel, kept.title);
    // The episode number the file states about itself is a fact about the copy, and it is the strongest
    // one an aggregator's release name offers. "Titan VII - S01E01 Direct MP4" asked for as S01E01 is
    // the right episode under a house name, so it is not treated as another film. A label that claims a
    // different title in parentheses still is.
    const rightEpisode = !liveChannel && statesTheEpisode(release, ep);
    // Same silence rule as the pre-mint guards: a house-named copy of an identity whose code the title
    // repeats has not claimed another film, so it is not mislabeled and must not be refused or demoted.
    const confirmedByIdentity = identityConfirmsTitle(identity, kept.title);
    const mislabeled = liveChannel ? false
      : (rightEpisode || confirmedByIdentity) ? false : nameIsntTheTitle(titleGuardLabel, kept.title);
    // A person who named this copy in the Quality menu outranks an odd release name: providers
    // mislabel real copies, and the better-quality one is often exactly the odd-named file. That
    // grace does NOT extend to a copy whose own name (or SxxEyy) is a different programme: an
    // explicit pick must never put another title or another episode on screen. (`named` was settled
    // before the mint above.)
    if (otherTitle) {
      tried.push(labelOf(cand) + ': its name is another title');
      log('PLAY WRONG TITLE', identity, labelOf(cand), kept.title);
      continue;
    }
    if (!liveChannel && !episodeInLabel(release, ep)) {
      tried.push(labelOf(cand) + ': its name is another episode');
      log('PLAY WRONG EPISODE', identity, labelOf(cand), ep ? ('S' + ep.season + 'E' + ep.episode) : '?');
      continue;
    }
    if (mislabeled && !named) {
      tried.push(labelOf(cand) + ': its name is not ' + (kept.title || 'this title'));
      log('PLAY LABEL MISMATCH', identity, labelOf(cand), kept.title);
      continue;
    }
    if (mislabeled && named) {
      labelOverride = labelOf(cand);
      log('PLAY LABEL OVERRIDE', identity, labelOf(cand), kept.title);
    }

    if (o.opaqueMedia) {
      const measured = autoDirectOpening ? probe.peek(o.url, o.headers)
        : await withBudget(measureDirectMedia(o.url, o.headers, PLAY_DIRECT_OPEN_MS, opts.reprobe),
          Math.max(1, Math.min(PLAY_DIRECT_OPEN_MS, deadline - Date.now())), null, 'opaque media');
      if ((ep && cand._streamId !== kept.streamId) || !verifiedDirectMedia(measured, kept, ep)) {
        tried.push(labelOf(cand) + ': ' + (measured?.error || 'media for this title could not be verified'));
        continue;
      }
      o.probe = measured;
      o.checked = true;
      if (measured.mediaFormat === 'hls') o.kind = 'hls';
    }

    // Debrid first: a magnet or a hoster link becomes ordinary HTTP and skips the swarm entirely. If it
    // says no, the torrent branch asks the gateway exactly as it did before this file existed.
    const viaDebrid = await tryDebrid(o, cand);
    if (viaDebrid) {
      if (!fileLooksLikeTitle(viaDebrid.fileName, kept.title)) {
        tried.push(labelOf(cand) + ': file is named ' + viaDebrid.fileName);
        log('PLAY TITLE MISMATCH', identity, labelOf(cand), viaDebrid.fileName);
        continue;
      }
      out = viaDebrid; source = cand; break;
    }

    if (cand.kind !== 'torrent') {
      // A service-page link — a Prime Video / Hotstar / Jio detail URL — is not media. It used to be
      // accepted here because it answers instantly and "succeeds", and the TV's player then sniffed an
      // HTML page and reported a corrupt file: that is the whole of "error playing any movie/series".
      // These links belong on the title page as "Watch on <service>", never behind the Play button.
      if (o.link === true || o.kind === 'link') {
        tried.push(labelOf(cand) + ': a service page, not a stream');
        continue;
      }
      if (hlsKey && o.kind === 'hls') {
        try {
          if (prepared?.error) throw prepared.error;
          const input = prepared?.input || await clock.time('HLS source', () => prepareHls(o, copyDeadline));
          if (kept.type === 'movie' && Number(kept.durationMs) > 0
              && !fingerprint.matches(kept.durationMs, input.durationMs) && !explicit) {
            tried.push(labelOf(cand) + ': the playlist duration does not match this film');
            continue;
          }
          input.publish();
          o.url = input.path;
          o.headers = {};
          o.mode = 'hls-source';
          o.durationMs = input.durationMs;
          vodInput = input;
          o.checked = true;
          recentHlsFailures.delete(hlsKey);
          out = o;
          source = cand;
          break;
        } catch (error) {
          // The native player can open the original manifest when it requires features the relay does not handle.
          if (!(nativeClient && error instanceof hlsSource.UnsupportedPlaylist)) {
            const message = error.message || 'HLS opening timed out';
            tried.push(labelOf(cand) + ': ' + message);
            if (!explicit && !(error instanceof hlsSource.UnsupportedPlaylist)) {
              rememberHlsFailure(hlsKey, message);
            }
            log('PLAY HLS SKIP', identity, labelOf(cand), message);
            continue;
          }
        }
      }
      if (!o.opaqueMedia && rankDown(cand) && queue.length > 1) {
        const down = (cand.probe && cand.probe.error) || 'no bytes';
        tried.push(labelOf(cand) + ': measured down (' + down + ')');
        // Keep the least demanding down copy as the fallback, not the first one met: the rungs of an
        // adaptive source arrive sharpest-first, and the sharpest is the one that just failed.
        if (!lastResort || fallbackNeed(cand) < fallbackNeed(lastResort.cand)) lastResort = { o, cand };
        // A measured 4xx proves the link the hub cached is dead, not that the title is — and the
        // cached answer is exactly what the next press reads back for six hours. Once per press,
        // drop the addon's stream answer for this title and give this copy one fresh mint at the
        // addon itself; the unprobed clone walks the normal validation road, so a new link gets a
        // real chance and a re-minted death stops here.
        const refused = readahead.originRefusal(down);
        if (!reminted && refused >= 400 && refused < 500) {
          reminted = true;
          addons.forgetStreams(kept.streamId || identity);
          log('PLAY REMINT', identity, labelOf(cand),
            'measured ' + down + ': asking ' + addon.id + ' for a fresh link');
          queue.push(Object.assign({}, cand, { probe: null, checked: false }));
        }
        continue;
      }
      // A link the addon minted inside play() has no probe result of its own, so nothing has asked what
      // kind of answer it is. One short ranged read, and a refusal walks the ranking instead of handing
      // the player an HTML page. Cached measurements are trusted above (mintedRefusal reads them first),
      // so a link the hub already probed never waits here.
      if (!o.opaqueMedia && !(addon.id === 'kids-yt' && o.progressiveMp4 && o.probe?.ok === true)
          && mintedTries < 1 + PLAY_VALIDATE_RETRIES) {
        mintedTries++;
        const refusal = await mintedRefusal(o, deadline);
        if (refusal) {
          // Round 58: a refusal without its address is a guess about which link died. The walk already
          // knows it; printing it once here turns "six copies refused" into something a human can curl.
          log('PLAY REJECT', identity, labelOf(cand), refusal,
            'url=' + String(o.url || o.magnet || (cand && cand.magnet) || '').slice(0, 140));
          tried.push(labelOf(cand) + ': ' + refusal);
          // A direct copy that the hub's short validation window could not reach is not proof it
          // cannot play: a busy archive/CDN node often takes longer than the window to first byte.
          // When it is the last candidate, keep it as the fallback and let the player's own read
          // timeout decide, instead of answering "warming" forever on a URL that is fine.
          const silent = /no answer|timed out|timeout|socket/i.test(refusal);
          if (silent && queue.indexOf(cand) === queue.length - 1
              && /^https?:\/\//i.test(String(o.url || ''))) {
            lastResort = lastResort || { o, cand };
            break;
          }
          // The ranked list was longer than the seats. Waking its next copy is only for a refused mint,
          // only while another validation attempt is still allowed, and only once the current walk has
          // nothing left queued behind it — the retry copies are appended in ranked order.
          if (mintedTries < 1 + PLAY_VALIDATE_RETRIES && queue.indexOf(cand) === queue.length - 1) {
            const next = spare.shift();
            if (next) queue.push(next);
          }
          continue;
        }
      }
      if (!fileLooksLikeTitle((o.probe && o.probe.fileName) || (cand.probe && cand.probe.fileName), kept.title)) {
        tried.push(labelOf(cand) + ': file is named ' + ((o.probe && o.probe.fileName) || ''));
        log('PLAY TITLE MISMATCH', identity, labelOf(cand), (o.probe && o.probe.fileName) || '');
        continue;
      }
      // A file with the right name can still be a different cut. Its own duration is the cheapest
      // content fingerprint available before the player opens it.
      if (kept.type === 'movie' && Number(kept.durationMs) > 0) {
        const fp = await fingerprint.duration(o.url, o.headers, 2600);
        if (fp && fp.ok && !fingerprint.matches(kept.durationMs, fp.durationMs)) {
          const note = 'runs ' + Math.round(fp.durationMs / 60000)
            + ' min against a ' + Math.round(Number(kept.durationMs) / 60000) + ' min film';
          log('PLAY DURATION MISMATCH', identity, labelOf(cand),
            'file=' + Math.round(fp.durationMs / 60000) + 'min',
            'title=' + Math.round(Number(kept.durationMs) / 60000) + 'min',
            explicit ? 'kept: the viewer picked this copy' : 'skipped');
          if (!explicit) {
            tried.push(labelOf(cand) + ': ' + note);
            continue;
          }
          // A person chose this exact copy. A shorter/longer cut is a fact to report, not a reason
          // to play a different film under the same Play press.
          extraWhy.push('you chose this copy; it ' + note);
        }
      }
      // ---- measure the copy the way the screen is going to read it ---------------------------
      //
      // Everything above proves this link *answers*. It does not prove it can carry a picture, and for a
      // direct addon link that is the whole game: one HTTP connection to a free file host, and those
      // hosts ration each connection. Measured tonight on the copy this house watches: one socket ran
      // 5 Mbps for ten megabytes, decayed to 2 Mbps by 25 MB, then handed over 30 MB in ninety seconds
      // and stopped; four ranged reads in parallel carried 48 MB in 36 s. The 256 KB probe only ever
      // sees the burst at the front of that curve — it reported "3.9 Mbps, enough for the 1.7 Mbps this
      // file needs" — so the picker promised a 1080p copy the host could not feed, and the film froze
      // four minutes in, which is exactly the complaint about this app.
      //
      // So the hub measures *through* its own read-ahead buffer, which reads with several ranged
      // connections at once, and the verdict is the worst one-second window of that read: the number
      // that predicts a freeze. The bytes it pulls are kept as the pre-roll, so a viewer who gets a
      // green light here starts with a cushion already under them, and the screen then reads the hub at
      // LAN speed instead of sitting on one rationed socket.
      const needDirect = ranking.estimateMbps(cand, kept);
      // A live channel is not a file. Its "copy" is a moving playlist: measuring it through the
      // read-ahead buffer spends the play budget sustaining a window nobody will read, opens four
      // extra sockets per zap against an IPTV host that reads them as abuse, and the bytes it parks
      // in RAM are dead weight — the answer hands the origin URL to the screen directly (out.live).
      // probePass is the only live check the picker needs; it already GETs the manifest.
      const measuredOpening = o.opaqueMedia && o.probe.seekable && o.probe.rateReliable
        && o.probe.kbps >= ((needDirect || 1) * speedBar * 1000);
      const directOn = readahead.cfg().direct && kept.type !== 'channel' && !o.live && o.kind !== 'hls'
        && opts.fast !== true
        && !measuredOpening
        && cand._noCushion !== true
        && /^https?:\/\//i.test(String(o.url || ''));
      if (directOn) {
        const who = { url: o.url, headers: o.headers || {} };
        // A host that stayed silent on recent presses is skipped while others stand; the last copy
        // still gets its chance because "quiet" is a guess about a host, not a verdict on this file.
        if (queue.length > 1) {
          const quiet = quietHostFor(o.url);
          if (quiet) {
            tried.push(labelOf(cand) + ': its host went quiet on ' + quiet.strikes
              + ' recent press' + (quiet.strikes > 1 ? 'es' : '') + ' — skipped while others stand');
            o.checked = true;
            o.slow = true;
            slowGateway = slowGateway || { o, cand };
            continue;
          }
        }
        const shunned = readahead.slowFor(who);
        if (shunned && queue.length > 1) {
          tried.push(labelOf(cand) + ': starved a viewer '
            + Math.round((Date.now() - shunned.at) / 1000) + 's ago at ' + shunned.mbps
            + ' Mbps against the ~' + shunned.needMbps + ' Mbps this file needs');
          o.checked = true;
          o.slow = true;
          o.neededMbps = shunned.needMbps;
          o.measuredMbps = shunned.mbps;
          slowGateway = slowGateway || { o, cand };
          continue;
        }
        // Anchor the cushion where this press actually reads. A cold press (no position, or at the front)
        // rolls the head, exactly as before. A resume or a mid-film switch pre-rolls the byte the viewer sits
        // on: the player still parses the container from byte 0, but that read is a bounded probe the cushion
        // answers off-book without moving the window, and the picture read that follows lands on a playhead
        // already filled in this box's RAM instead of a cold hop to the host. Rolling only the head left the
        // playhead cold, so every resume and every seek paid the host's time-to-first-byte again — the
        // unevenness this press is meant to remove. Same arithmetic the audio-mix cushion further down runs,
        // and the resumeOffset helper kept for exactly this purpose.
        let resumeAt = resumeOffset(
          { sizeBytes: Number(cand.sizeBytes) || Number(o.sizeBytes)
            || Number(o.probe && o.probe.sizeBytes) || 0 },
          { durationMs: Number(kept.durationMs) || Number(o.probe && o.probe.durationMs) || 0 },
          opts.positionMs,
        );
        // Metadata rarely carries a direct host's file size, so when there is a real position and the size is
        // still unknown, spend one tiny ranged read to learn it before placing the cushion on the playhead.
        if (!(resumeAt > 0) && Number(opts.positionMs) > 0) {
          const discovered = await discoverSizeBytes(o.url, o.headers, 2500);
          if (discovered > 0) {
            resumeAt = resumeOffset(
              { sizeBytes: discovered },
              { durationMs: Number(kept.durationMs) || Number(o.probe && o.probe.durationMs) || 0 },
              opts.positionMs,
            );
          }
        }
        // Round 60: a pre-warmed cushion replaces a fresh socket whenever this seat's address, cushion
        // anchor and bitrate need all agree with what the warm started; a warm that has not landed within
        // the race window loses to the original path rather than stretching the press.
        const prepHit = cushionPrep.get(seatKey(cand));
        let warmed = null;
        if (prepHit) {
          const giveUp = new Promise((r) => {
            const t = setTimeout(() => r(null), 1500);
            if (t.unref) t.unref();
          });
          warmed = await Promise.race([prepHit, giveUp]);
        }
        let md;
        if (warmed && warmed.url === o.url && warmed.at === resumeAt && warmed.need === needDirect) {
          cushionPrep.delete(seatKey(cand));
          log('PLAY CUSHION PREWARM HIT', identity, labelOf(cand));
          md = await clock.time('measure', () => warmed.md);
        } else {
          if (prepHit) {
            log('PLAY PREWARM MISMATCH', identity, labelOf(cand),
              'landed=' + !!warmed,
              'urlSame=' + !!(warmed && warmed.url === o.url),
              'atSame=' + !!(warmed && warmed.at === resumeAt),
              'needSame=' + !!(warmed && warmed.need === needDirect));
          }
          const cushion = () => readahead.cushionUrl(o.url, o.headers || {}, {
            needMbps: needDirect,
            at: resumeAt,
            leftMs: deadline - Date.now(),
          });
          md = await clock.time('measure', cushion);
        }
        const gotD = md && Number.isFinite(md.mbps) ? md.mbps : null;
        const realD = !!md && !!md.real && gotD != null;
        if (md && md.bufferedMB != null) o.bufferedMB = md.bufferedMB;
        if (md && md.prebuffer) o.prebuffer = md.prebuffer;
        if (realD) {
          directMbps = directMbps ? directMbps * 0.6 + gotD * 0.4 : gotD;
          log('PLAY RATE MEASURED', identity, labelOf(cand),
            'mbps=' + gotD.toFixed(1), 'need=' + (needDirect == null ? '?' : needDirect.toFixed(1)),
            'avg=' + md.avgMbps, 'over=' + md.ms + 'ms', 'windows=' + JSON.stringify(md.windows || []),
            'bufferedMB=' + md.bufferedMB, 'note=cushion');
          if (needDirect && gotD >= needDirect * speedBar) readahead.clearSlowFor(who);
        }
        if (md && md.cached) {
          // Its bytes are already in this box's RAM: nothing left to learn, and the fastest answer in
          // the house. This is the paid service's advantage, arrived at with a buffer.
          log('PLAY RATE CACHED', identity, labelOf(cand), 'bufferedMB=' + md.bufferedMB,
            'need=' + (needDirect == null ? '?' : needDirect.toFixed(1)), 'note=cushion');
          o.checked = true;
          o.cached = true;
          o.cushioned = true;
          o.neededMbps = Number.isFinite(needDirect) ? Number(needDirect.toFixed(2)) : null;
          if (gotD != null) o.measuredMbps = Number(gotD.toFixed(2));
        } else if (realD && (gotD <= 0 || (needDirect && gotD < needDirect * speedBar))) {
          // Carried bytes, at a rate this file cannot live on — or no bytes at all. The old test only
          // stepped down when the file's bitrate was known: a 1080p release with no stated size that
          // served 0 bytes therefore passed as "measured", and the player spent 25 s discovering it.
          // Zero is zero whatever the estimate. The bar is the same one the torrent path uses.
          const headroom = needDirect ? gotD / needDirect : 0;
          tried.push(labelOf(cand) + ': cushion carried ' + gotD.toFixed(1) + ' Mbps over ' + md.ms
            + 'ms' + (needDirect ? ' against ~' + needDirect.toFixed(1) + ' Mbps this file needs' : '')
            + (speedBar < ranking.HEADROOM ? ' (bar relaxed to ' + speedBar.toFixed(2)
              + 'x for a client that plays the copy itself)' : ''));
          o.checked = true;
          o.slow = true;
          o.neededMbps = needDirect ? Number(needDirect.toFixed(2)) : null;
          o.measuredMbps = Number(gotD.toFixed(2));
          o.measuredBytes = md.bytes || 0;
          readahead.noteFreshFail({ url: o.url }, { mbps: gotD, error: null, needMbps: needDirect });
          if (explicit) {
            // The viewer chose the sharper copy. Report the measurement, but do not quietly play a
            // different one; the player's own buffer is allowed to prove the measurement wrong.
            extraWhy.push('you chose this copy; its first ' + (md.bytes || 0)
              + ' bytes measured ' + gotD.toFixed(1) + ' Mbps'
              + (needDirect ? ' against ~' + needDirect.toFixed(1) + ' Mbps needed' : '')
              + ', but it is playing because you picked it');
          } else {
            if (!tooSlow || headroom > tooSlow.headroom) tooSlow = { o, cand, headroom };
            continue;
          }
        } else if (realD) {
          o.checked = true;
          o.cushioned = true;
          o.neededMbps = Number.isFinite(needDirect) ? Number(needDirect.toFixed(2)) : null;
          o.measuredMbps = Number(gotD.toFixed(2));
        } else if (md && md.bytes > 0 && queue.length > queue.indexOf(cand) + 1) {
          // Bytes, but a sample too short to be a rate. Not a green light while another copy is still
          // queued to be tried; the reader stays open, so this one keeps filling for the next press.
          log('PLAY RATE IGNORED', identity, 'kbps=' + (gotD == null ? '?' : Math.round(gotD * 1000)),
            'reason=shortWindow', 'bytes=' + md.bytes, 'over=' + md.ms + 'ms', 'note=cushion');
          tried.push(labelOf(cand) + ': only ' + ((md.windows || []).length) + ' timed window of it ('
            + md.bytes + ' bytes in ' + md.ms + 'ms) — no rate to judge');
          o.checked = true;
          o.measuredBytes = md.bytes;
          o.neededMbps = Number.isFinite(needDirect) ? Number(needDirect.toFixed(2)) : null;
          o.measuredMbps = gotD == null ? null : Number(gotD.toFixed(2));
          slowGateway = slowGateway || { o, cand };
          continue;
        } else if (md && md.bytes > 0) {
          // Last copy on the list and it moved: play it. Unproven is not the same as proven slow, and
          // the hub's own cushion is what will catch it if the host collapses later.
          o.checked = true;
          o.cushioned = true;
          o.unproven = true;
          o.neededMbps = Number.isFinite(needDirect) ? Number(needDirect.toFixed(2)) : null;
          o.measuredBytes = md.bytes;
          if (gotD != null) o.measuredMbps = Number(gotD.toFixed(2));
        } else if (md && queue.length > queue.indexOf(cand) + 1) {
          // Headers answered and then silence: a host that is throttling us or a link that has gone
          // stale mid-play. Ask the next copy, and remember this one as a fallback.
          tried.push(labelOf(cand) + ': no byte of it arrived in ' + md.ms + 'ms (host silent)');
          markQuietHost(o.url);
          readahead.noteFreshFail({ url: o.url }, { mbps: 0, error: 'host silent', needMbps: needDirect });
          o.checked = true;
          o.measuredBytes = 0;
          slowGateway = slowGateway || { o, cand };
          continue;
        }
      }
      out = o; source = cand; break;
    }

    if (!canServeTorrents) {
      // The copy is a torrent and this hub has neither a gateway nor a debrid account. Asking the
      // gateway here returns "gateway off" and leaves a magnet as the fallback, which the next
      // branch then reports as "still warming" — true for nobody, since nothing is warming. Record
      // the fact once per copy and keep the best magnet for the terminal answer below.
      //
      // A screen that said it runs its own engine is the whole exception, and it is answered here
      // rather than at the end of the walk: the seat the ranking already gave this copy is honoured,
      // and the magnet goes back as a 200 in `client-torrent` mode instead of a refusal. It is the same
      // copy a hub with a gateway would have pushed through that gateway, because nothing re-ranks on
      // the way out — the walk reached this one first, and the first seat is the household's order.
      if (canTakeTorrents) {
        const handed = handToClientEngine(o, cand, ep);
        if (handed) {
          tried.push(labelOf(cand) + ": fetched by this device's own peer-to-peer engine");
          extraWhy.push('peer-to-peer: this screen is fetching the swarm itself; this hub chose the copy and named it');
          log('PLAY CLIENT TORRENT', identity, labelOf(cand), 'hash=' + handed.hash.slice(0, 12),
            'trackers=' + handed.trackers.length, 'seat=' + (queue.indexOf(cand) + 1) + '/' + queue.length);
          out = handed; source = cand; break;
        }
        // The mint stated no hash this client could look up — a base32 btih, or a hoster link filed as a
        // torrent. Say which, instead of the generic refusal or a warming nobody is waiting on.
        tried.push(labelOf(cand) + ': its magnet states no hash a client engine can resolve');
      }
      tried.push(labelOf(cand) + ': a torrent, and this hub has no P2P gateway or debrid account to serve it');
      if (!magnetOnly || fallbackNeed(cand) < fallbackNeed(magnetOnly.cand)) magnetOnly = { o, cand };
      o.checked = true;
      continue;
    }

    // mode is the whole difference between our three playback paths; the client contract never changes.
    // Async on purpose: the gateway has to ask the engine which file inside the torrent is the film.
    //
    // The gateway is given the *resolved* source, not the ranked row: an addon's entry in the list is a
    // display shape (label, quality, size) and the actual magnet/hash only exists in the answer play()
    // just built. Reading the link out of `out` is the one place where the two are guaranteed to agree.
    const gwAt = Date.now();
    const r = await gateway.resolve(
      { ...cand, url: o.url, infoHash: o.infoHash },
      // The prepare budget is clamped to the time left, not left at its own default: the app puts a
      // 12 s read timeout on this call, and a hub that answers at 15 s might as well not have answered.
      { clientOrigin: opts.clientOrigin,
        // A cold torrent's metadata can take much longer than a Play press may. One press gets a short
        // look; the engine keeps the torrent, so the client's own retry finds it already resolved.
        // The seat at the front of the walk gets the long look, because it is the copy this press is
        // most likely to play: measured on a cold episode, three copies handed two and a half seconds
        // each produced three failures and a 24 s press, while the metadata the engine was fetching
        // arrived a second or two after the last one gave up.
        budgetMs: episodeMetadataDeadline === null
          ? Math.max(1200, Math.min(queue.indexOf(cand) === 0 ? 4000 : 2500, deadline - Date.now() - 1200))
          : Math.max(0, Math.min(episodeMetadataDeadline - Date.now(), deadline - Date.now() - 1200)),
        // A season pack is one torrent holding the whole season. The engine has to be told which file
        // inside it this press means, or the biggest file wins and a Play on S01E04 plays S01E01.
        want: ep ? { season: ep.season, episode: ep.episode } : null },
    );
    clock.mark('gateway', Date.now() - gwAt);
    if (!r.url) {
      // The reason comes from the gateway itself, so the log can tell an engine that is down from a
      // torrent whose metadata never resolved and an addon that never gave us a hash.
      tried.push(labelOf(cand) + ': ' + r.reason);
      if (gateway.MODE === 'http') log('GATEWAY MISS', identity, r.reason);
      if (r.code === 'episode-missing') continue;
      o.mode = 'direct';
      if (!cand._exactEpisode && (!lastResort || fallbackNeed(cand) < fallbackNeed(lastResort.cand))) {
        lastResort = { o, cand };
      }
      // One cold copy is a fact about that copy. Two of them is a fact about this press: the engine is
      // behind on the swarms and asking it about a third, fourth and fifth torrent in turn is how a
      // 24 s press with nothing to show for it happens. Stop, answer honestly, and let the engine
      // catch up on the conversations this press already started — the client's retry lands on them.
      if (/metadata still arriving|has not read this copy/.test(r.reason)) coldEngine++;
      // Two cold copies is a fact about this press: the engine is behind on these swarms and asking it about
      // a third and fourth in turn is how a 24 s press with nothing to show for it happens. It is not a
      // licence to quit while the queue still holds a copy somebody says is alive. Measured on
      // `imdb:tt7526136`: the walk stopped here with four copies untried — one of them stating 3,340 seeders
      // for the same film — because the two seats that had just gone cold were chosen on quality alone. So
      // the live seat is cut in ahead of the remaining cold ones, once per press, inside the deadline; the
      // conversations this press already started keep warming for the client's retry either way.
      const next = queue.indexOf(cand) + 1;
      const ahead = queue.slice(next);
      if (coldEngine >= 2 && ahead.length && deadline - Date.now() > 1200) {
        // The cold limit applies to metadata waits. An exact episode file already resolved by
        // prewarming can be measured immediately. A resident pack's file list is also available
        // after a Hub restart, even before this process caches the episode file it needs.
        const remaining = [...ahead, ...spare];
        const prepared = remaining.find((copy) => {
          const file = engineInfo(copy);
          return file && !gateway.isCold(file.hash) && !recentNoByte(copy);
        }) || remaining.find((copy) => engineHeld(copy)?.files > 0 && !gateway.isCold(torrentHash(copy)));
        if (prepared) {
          if (ahead.includes(prepared)) queue.splice(queue.indexOf(prepared), 1);
          else {
            spare.splice(spare.indexOf(prepared), 1);
            spare.unshift(queue.pop());
          }
          queue.splice(next, 0, prepared);
          continue;
        }
      }
      const live = ahead.filter((s) => heldNow(s) || Number(seedersOf(s)) >= PLAY_LIVE_SEEDERS)
        .sort((a, b) => ((heldNow(b) ? 1 : 0) - (heldNow(a) ? 1 : 0))
          || ((Number(seedersOf(b)) || 0) - (Number(seedersOf(a)) || 0)));
      if (coldEngine >= 2 && live.length && reseated < 1 && deadline - Date.now() > 2500) {
        reseated++;
        const pick = live[0];
        const at = queue.indexOf(cand);
        queue.splice(queue.indexOf(pick), 1);
        queue.splice(at + 1, 0, pick);
        log('PLAY WALK RESEATED', identity, 'cold=' + coldEngine,
          'untried=' + (queue.length - at - 1),
          'next=' + String(labelOf(pick)).slice(0, 34),
          'seeders=' + (seedersOf(pick) == null ? '?' : seedersOf(pick)),
          'engine=' + (heldNow(pick) ? 'holds' : 'cold'));
        continue;
      }
      if (coldEngine >= 2 && queue.indexOf(cand) < queue.length - 1) {
        tried.push('the engine is still reading two copies, so the walk stopped and left it catching up');
        log('PLAY COLD ENGINE', identity, coldEngine + ' copies not read yet',
          'stopping the walk with ' + (queue.length - queue.indexOf(cand) - 1) + ' copies untried');
        break;
      }
      continue;
    }
    const fileKey = noByteKey(r);
    if (resolvedTorrentFiles.has(fileKey)) {
      tried.push(labelOf(cand) + ': same torrent file as a copy already checked');
      continue;
    }
    resolvedTorrentFiles.add(fileKey);
    if (await cueBlocked(r, cand)) continue;
    if (!nativeClient && remux.openingFailed(r)) {
      tried.push(labelOf(cand) + ': this file has an unreadable video header');
      continue;
    }
    o.mode = 'gateway';
    o.magnet = o.url; // kept: a client with its own engine plays the magnet, and a warming answer falls back to it
    o.url = r.url;
    o.torrent = { hash: r.hash, fileId: r.fileId, fileName: r.fileName, fileSize: r.fileSize, seeders: r.seeders };
    // A copy that is streaming has peers, whatever the add-on said when nobody had looked recently. If this
    // press counted them from the engine, that number is both newer and truer than the shelf's zero, and a
    // viewer reading "0 seeders" under a moving picture reasonably concludes it is about to stop.
    if (o.torrent.seeders == null || o.torrent.seeders === 0) {
      const n = Number(seedersOf(cand));
      if (Number.isFinite(n) && n > 0) o.torrent.seeders = n;
    }
    // The engine's seeder count is read seconds after the torrent is added, before the swarm has had a
    // chance to connect, so a zero there proves nothing. The number the addon states — Torrentio writes
    // it into every stream — is the one that predicts whether a copy can play.
    if (cand.seeders === 0 && queue.length > 1) {
      tried.push(labelOf(cand) + ': nobody is seeding this copy');
      lastResort = lastResort || { o, cand };
      continue;
    }
    // Prove the bytes flow, and prove they flow *fast enough*. `null` means there is nothing to measure
    // (probing switched off) and is not a reason to refuse the link; `ok === false` means bytes were
    // asked for and none arrived. This is the same arithmetic the ranking rule uses on a measured HTTP
    // link — file size over runtime is the bitrate this copy needs, and the measured rate has to clear
    // it with headroom — which is what "auto" means on a paid app: keep the sharpest copy the swarm can
    // actually feed, and walk down a rung when it cannot.
    // The probe is clamped to the time actually left: the TV app puts a 12 s read timeout on this call,
    // so the last candidate the viewer hears about has to be one that was measured, not one the app gave
    // up waiting for. The 800 ms floor keeps a final try from being a zero-length measurement.
    // Measure before promising. `size / duration` is the bitrate this copy needs, and the rate the hub
    // can actually pull out of it has to clear that — which is what "auto quality" means on the apps this
    // household compares us to: keep the sharpest copy the swarm can feed, and step down a rung when it
    // cannot. There are two ways to learn that rate and the difference between them is the difference
    // between a film and a freeze:
    //
    //   · Read-ahead on (the default): read the copy continuously through core/readahead.js for
    //     playback.sustainBudgetMs and score the WORST playback.rateWindowMs window inside it. Tonight's
    //     copy handed over 171 MB in five seconds out of the engine's cache and then sent close to
    //     nothing for 45; an average over that sample flatters it and a 256 KB sample cannot see it at
    //     all. Playback dies in the worst window, so the worst window is the verdict. The bytes this
    //     read pulls are not thrown away afterwards — they are the pre-roll the film starts with.
    //   · Read-ahead off: the old 256 KB probe, which can only ever produce a floor.
    // What the link has to carry is the FILE this press plays, not the torrent it lives in: a season
    // pack's `sizeBytes` is the whole season, and judging a 110 MB episode by it demands 45 Mbps and
    // fails every measurement. The engine has just named the file, so its size is the honest number.
    const needs = ranking.estimateMbps(
      Number(r.fileSize) > 0 && (!Number(cand.sizeBytes) || Number(r.fileSize) < Number(cand.sizeBytes))
        ? { ...cand, sizeBytes: Number(r.fileSize) } : cand, kept);
    // A window this hub already timed on this file counts as an answer about it, briefly. The copy stays on
    // the list and stays last-resort-eligible exactly as a slow one does; what is skipped is spending
    // another second of the viewer's patience re-timing a number that has not had time to change. When this
    // is the only copy left standing — the usual shape of a torrentio movie once the size cap and language
    // rules have spoken — the skip applies only while the buffer still holds that file open, because an open
    // reader is live evidence and a closed one could have been re-added to a different swarm.
    let memo = recallRate({ hash: r.hash, fileId: r.fileId });

    // A memo older than the moment this copy became known to the engine measured a cold path that no longer
    // exists: the gateway has since pulled it in, its reader may be open, and its swarm is a different one.
    // The TTL is only a backstop for the case where nothing tells us sooner -- one press must not be steered
    // away from a prepared copy by a measurement taken before it was prepared.
    const preparedWhen = gateway.preparedAt(r.hash);
    if (memo && preparedWhen && memo.at < preparedWhen) {
      log('PLAY RATE MEMO DROPPED', identity, labelOf(cand), 'mbps=' + memo.mbps.toFixed(2),
        'measured=' + Math.round((Date.now() - memo.at) / 1000) + 's ago',
        'prepared=' + Math.round((Date.now() - preparedWhen) / 1000) + 's ago — using current evidence for the newly prepared copy');
      rateMemory.delete(noByteKey({ hash: r.hash, fileId: r.fileId }));
      memo = null;
    }
    const opening = openingBuffer(r, cand);
    if (memo && !explicit && !opening?.deep && Number.isFinite(needs) && memo.mbps < needs * GATEWAY_FIT
      && (queue.length > 1 || heldNow(cand))) {
      tried.push(labelOf(cand) + ': timed ' + memo.mbps.toFixed(1) + ' Mbps '
        + Math.round((Date.now() - memo.at) / 1000) + 's ago against the ~' + needs.toFixed(1)
        + ' Mbps this file needs — not re-timed while that answer still stands');
      log('PLAY RATE MEMO', identity, labelOf(cand), 'mbps=' + memo.mbps.toFixed(2),
        'need=' + needs.toFixed(1), 'age=' + Math.round((Date.now() - memo.at) / 1000) + 's');
      o.checked = true;
      o.slow = true;
      o.measuredMbps = Number(memo.mbps.toFixed(2));
      o.neededMbps = Number(needs.toFixed(2));
      slowGateway = slowGateway || { o, cand };
      continue;
    }
    // One press may not spend the viewer’s whole patience timing every copy. After this much measuring,
    // and at least one window actually paid, the copies still unjudged keep their seat in Quality and are
    // named in tried[] — the walk simply stops opening new windows over them.
    if (windowsPaid >= 1 && clock.counts.tries > 1
      && Date.now() - walkAt > PLAY_MEASURE_BUDGET_MS
      && !deadMeasured) {
      tried.push(labelOf(cand) + ': not timed in this press — ' + windowsPaid
        + ' other ' + (windowsPaid === 1 ? 'copy was' : 'copies were')
        + ' measured and this press has spent its ' + PLAY_MEASURE_BUDGET_MS + 'ms of measuring');
      o.checked = true;
      o.slow = true;
      o.neededMbps = Number.isFinite(needs) ? Number(needs.toFixed(2)) : null;
      slowGateway = slowGateway || { o, cand };
      continue;
    }
    // The engine has recently failed to answer for this torrent at all. Asking it again on the very next
    // press spends the viewer's whole patience budget finding that out again, so while any other copy is
    // on the list this one waits for its turn.
    const frozen = gateway.isCold(r.hash);
    if (frozen && queue.length > 1) {
      tried.push(labelOf(cand) + ': the engine has not answered for this copy for '
        + Math.round((frozen.until - Date.now()) / 1000) + 's ('
        + (frozen.reason || 'no header ' + (frozen.tries || 1) + 'x, last after ' + frozen.waitedMs + 'ms') + ')');
      o.cold = true;
      slowGateway = slowGateway || { o, cand };
      continue;
    }
    let m = null;
    // A copy this engine has prepared *and* this hub's cushion is already full of needs no re-timing.
    // The sustain window below always waits out its budget watching bytes that landed before the press
    // began: measured on the same fixture, an unopened copy answered in 10,336 ms and the same copy after
    // warming in 1,537 ms, and the difference was not the swarm - it was four seconds of standing still in
    // front of bytes already sitting in RAM. Skipping is only free when the bytes are demonstrably there
    // right now, so all of these have to hold: the gateway does not consider this torrent cold and
    // readahead says this exact hash:fileId is holding a full pre-roll and has not starved. A slow
    // window or rate memo only yields to a longer opening. A full pre-roll uses the byte cushion it
    // promises (cfg().preMB, named in bytes) or the seconds of playback that cushion already covers
    // (cfg().preSec), whichever the copy satisfies - a primed copy holds 24 MB, under the byte floor and
    // over a minute of a 3 Mbps film, which is why the seconds rule is what makes a title page's warm
    // count. The safety net for getting this wrong is not a measurement but the byte deadline the panel
    // enforces (core/StallBudget.kt): a source that promises and delivers nothing is failed over inside
    // 15 s, not two minutes.
    const buffered = opening?.stats || readahead.statsFor({ hash: r.hash, fileId: r.fileId });
    const readyVia = opening?.via;
    const memoSaysSlow = !!(memo && Number.isFinite(needs) && memo.mbps < needs * GATEWAY_FIT);
    if (!frozen && opening && (!memoSaysSlow || opening.deep)) {
      m = { ok: true, cached: true, mbps: buffered.mbps, real: false, bytes: 0, ms: 0,
        bufferedMB: buffered.bufferedMB, preparedBuffered: true };
      clock.mark('measure', 0);
      log('PLAY SEAT', identity, labelOf(cand), 'evidence=prepared-buffered', 'lookMs=0',
        'via=' + readyVia, 'bufferedMB=' + buffered.bufferedMB,
        'bufferedSec=' + (buffered.bufferedSec == null ? '?' : buffered.bufferedSec),
        'readyFloorMB=' + readyFloorMB.toFixed(0), 'readySec=' + readySec,
        'need=' + (needs == null ? '?' : needs.toFixed(1)),
        'lastMbps=' + (buffered.mbps == null ? 'never' : buffered.mbps.toFixed(1)));
      // build 95: the byte count is arithmetic, not a certificate; six decimals of megabytes made the
      // refusal line read like a stack trace. One decimal is all a person can use.
      tried.push(labelOf(cand) + ': the engine holds it and ' + (Math.round(Number(buffered.bufferedMB) * 10) / 10)
        + ' MB are already in this hub\u2019s buffer \u2014 seated without re-timing a number that has not had time to change');
    } else {
      if (buffered) log('PLAY SEAT HELD', identity, labelOf(cand),
        'why=' + (!heldNow(cand) ? 'engine-not-holding' : memoSaysSlow ? 'memo-says-slow'
          : buffered.starved ? 'starved' : (buffered.slowRun > 0 ? 'slow-run'
            : 'buffered-' + buffered.bufferedMB + 'MB/' + (buffered.bufferedSec == null ? '?' : buffered.bufferedSec)
              + 's-under-ready-' + readyFloorMB.toFixed(0) + 'MB-or-' + readySec + 's')),
        'bufferedMB=' + buffered.bufferedMB, 'need=' + (needs == null ? '?' : needs.toFixed(1)));
    // Before measuring, give this file the torrent's whole pipe: the title page's warm, an earlier
    // press and this one can all be holding readers on the same torrent at different files, and a
    // sample taken while the swarm is feeding those sees nothing arrive and calls a working copy dead.
    try { readahead.dropSiblings(r.hash, r.fileId, 'this file is being measured now'); }
    catch (e) { /* nothing open is nothing to close */ }
    // Read this copy from where the gateway says it lives, not from the address in the environment. With
    // GATEWAY=auto this hub spawned an engine of its own on a random port while TORR_URL still named the
    // one it had been told to probe; the sample and the pre-roll then read a host that refused every
    // connection, reported zero bytes press after press, and the picker buried a copy that streams fine.
    const engBase = String((gateway.status() || {}).engine || '').replace(/\/+$/, '');
    const buf = readahead.acquire({
      hash: r.hash, fileId: r.fileId,
      engineUrl: engBase ? gateway.enginePlayUrl(r.hash, r.fileId) : r.url,
    });
    if (buf) {
      readahead.noteNeed({ hash: r.hash, fileId: r.fileId }, needs);
      // Anchor the cushion where this press reads: the head for a cold press, the resume byte for a resume
      // or a mid-film switch. Same reasoning as the direct path above and the audio-mix cushion below — the
      // container parse is a bounded probe answered off-book, so the playhead window survives intact.
      const resumeAtT = resumeOffset(
        { sizeBytes: Number(r.fileSize) || Number(r.sizeBytes) || Number(cand.sizeBytes) || 0 },
        { durationMs: Number(kept.durationMs) || 0 },
        opts.positionMs,
      );
      const susAt = Date.now();
      windowsPaid++;
      // Round 60: a pre-warmed sustain for this exact file replaces a fresh window whenever the engine
      // named the same hash and file and the bitrate need and cushion anchor agree; a warm that has not
      // landed within the race window loses to the original path rather than stretching the press.
      const prepT = cushionPrep.get(seatKey(cand));
      let warmedT = null;
      if (prepT) {
        const giveUp = new Promise((res) => {
          const t = setTimeout(() => res(null), 1500);
          if (t.unref) t.unref();
        });
        warmedT = await Promise.race([prepT, giveUp]);
      }
      if (warmedT && warmedT.kind === 'torrent' && warmedT.hash === r.hash
          && warmedT.fileId === r.fileId && warmedT.needs === needs && warmedT.at === resumeAtT) {
        cushionPrep.delete(seatKey(cand));
        log('PLAY PREWARM HIT', identity, labelOf(cand), 'engine-window');
        m = await warmedT.m;
      } else {
        if (prepT) {
          log('PLAY PREWARM MISMATCH', identity, labelOf(cand),
            'landed=' + !!warmedT, 'kind=' + ((warmedT && warmedT.kind) || '-'));
        }
        m = await readahead.sustain(buf, {
          needMbps: needs,
          at: resumeAtT,
          // A fair share of the time that is left, not all of it: three copies inside eleven seconds means
          // the copy tested third must not be judged on a 1.5 s glance while the first had four. The reader
          // is left open either way, so a copy passed over keeps warming in the background and the next
          // press finds its bytes already in RAM. The front seat is the exception: it is the copy this
          // press is about to play (and, since seats are ordered by what the engine has already read,
          // usually the warm one), and a sixth of the budget was measured to be less than this engine's
          // own first-byte time on a season pack — six copies at 1.1 s each proved nothing about any of
          // them, while one copy given four seconds proved everything.
          budgetMs: Math.max(1000, Math.min(readahead.cfg().sustainMs,
            queue.indexOf(cand) === 0
              ? Math.max(0, deadline - Date.now() - 900)
              : Math.floor(Math.max(0, deadline - Date.now() - 900)
                / Math.max(1, queue.length - queue.indexOf(cand))))),
        });
      }
      clock.mark('measure', Date.now() - susAt);
    } else {
      const probeAt = Date.now();
      const p = await probe.probeUrl(r.url, o.headers || {}, {
        timeoutMs: Math.max(800, Math.min(GATEWAY_DELIVER_MS, deadline - Date.now())),
        force: true,
        // A torrent copy's URL is the hub's own engine on loopback — hub-minted, and the thing the play
        // walk exists to measure. Only an address on the engine allowlist may be loopback here.
        allowLoopback: engineTarget(r.url),
      });
      clock.mark('measure', Date.now() - probeAt);
      // A sample that arrived faster than it can be timed is a floor, not a rate — and a floor taken out
      // of the engine's own cache is not even that. One 100 KB sample served from RAM divided by its own
      // millisecond of transfer once looked like 8388 kbps, and the picker then ordered a 6 GB copy that
      // had never put a byte on the wire. Only a real, timed transfer may move the link estimate.
      m = p && {
        ok: p.ok !== false,
        error: p.error || p.status || 'no bytes',
        mbps: Number.isFinite(p.kbps) ? p.kbps / 1000 : null,
        real: !!p.ok && p.rateReliable !== false && !p.rateFloor,
        bytes: Number(p.bytes) || 0,
        ms: Number(p.ms) || 0,
        probe: p,
      };
    }
    }
    // Measuring a cold file can expose its SeekHead for the first time.
    if (await cueBlocked(r, cand)) continue;
    if (!nativeClient && remux.openingFailed(r)) {
      tried.push(labelOf(cand) + ': this file has an unreadable video header');
      continue;
    }
    if (m && m.ok === false) {
      tried.push(labelOf(cand) + ': engine served nothing (' + m.error + ')');
      // A gateway link that was merely slow still beats a magnet on a TV that has no engine of its
      // own, so it is kept as the last resort rather than thrown away.
      o.warming = true;
      slowGateway = slowGateway || { o, cand };
      if (!explicit) continue;
      extraWhy.push('you chose this copy; the engine has not served a byte of it yet, so it may start cold');
    }
    const got = m && Number.isFinite(m.mbps) ? m.mbps : null;
    // A zero-byte window cannot pass the rate comparison when the copy has no bitrate estimate.
    // Send it through the existing cold-copy path so the next source still gets a turn.
    const rateIsReal = !!m && !!m.real && got != null && (m.bytes > 0 || needs > 0);
    if (m && m.cached) {
      // The cushion is already full of this copy, so it is sitting on a fast server — the one advantage a
      // paid caching service sells, arrived at with RAM instead of money. Nothing left to measure.
      log('PLAY RATE CACHED', identity, labelOf(cand),
        'bufferedMB=' + m.bufferedMB, 'need=' + (needs == null ? '?' : needs.toFixed(1)));
      gateway.clearCold(r.hash);
      readahead.clearSlow(r.hash);
      clearNoByte({ hash: r.hash, fileId: r.fileId });
    } else if (rateIsReal) {
      swarmMbps = swarmMbps ? swarmMbps * 0.6 + got * 0.4 : got;
      // A low verdict that the measurement itself disproved. The rule above takes the WORST window on
      // purpose (a hub that measured the average played a copy that stalled 30 s in, and its viewer paid
      // for that reading), but a swarm does not deliver evenly: it bursts its whole head into window one
      // and then waits on the pieces the remaining windows were hoping for. When the burst landed in the
      // cushion the seconds it bought now cover the film the viewer is about to watch — 20.6 MB is 86 s
      // of a 1.9 Mbps release — the same `prepared-buffered` evidence this function seats an untouched
      // copy on, just built by the measurement rather than inherited from a warm engine. Measured on the
      // emulator: the engine handed over 20.6 MB in window one at 134 Mbps, three windows behind it went
      // quiet, and the press refused the copy out of hand while those bytes sat in RAM — and every press
      // after that paid the expiry again, since a refused copy is re-measured from cold.
      //
      // The decay is deliberately NOT forgiven. `starved` is the one verdict this module trusts about a dying
      // cushion, and it is gated on far more than a quiet window: `declareStarved` refuses to set it while
      // the cushion still holds more than `graceSec` of picture ("a deep cushion and a slow window is a
      // blip the buffer is there to absorb") and refuses it entirely unless a screen was actually reading.
      // The raw `slowRun` counter is NOT that verdict — it counts the closed windows of the sample this very
      // measurement is taking, so it is high on every bursty swarm and low on none. Measured on
      // imdb:tt43655467: a copy that delivered 20.6 MB in window one and then went quiet scored
      // `slowRun=3` against a 90-second cushion, and testing that counter refused the copy while its own
      // starve detector had declined to record anything against it.
      const filled = readahead.statsFor({ hash: r.hash, fileId: r.fileId });
      const fillSec = filled && Number.isFinite(Number(filled.bufferedSec)) ? Number(filled.bufferedSec) : null;
      const filledEnough = (filled && Number(filled.bufferedMB) >= readyFloorMB)
        || (fillSec != null && fillSec >= readySec);
      const failedOnTheFloor = !!(buffered && buffered.starved) || !!(filled && filled.starved);
      // `heldNow` is deliberately NOT reused here. It is read from a snapshot the engine's list route gave
      // the walk before it started, and the engine answers `0 files` while it is still resolving the
      // metadata of exactly the torrent it then served 20 MB of — measured on imdb:tt43655467, where the
      // snapshot said unheld and the socket in this copy's own buffer then read 20.6 MB of it. The proof
      // that the engine serves this file is the bytes the sample itself moved, not a map filled before
      // the sample ran. A dead engine moves none, so nothing is loosened.
      const provedThisSample = Number(m && m.bytes) > 0;
      if (filledEnough && provedThisSample && !failedOnTheFloor
        && Boolean(needs) && got > 0 && got < needs * speedBar) {
        log('PLAY SEAT', identity, labelOf(cand), 'evidence=prepared-buffered',
          'bufferedMB=' + Math.round(filled.bufferedMB * 10) / 10,
          'bufferedSec=' + (fillSec == null ? '?' : Math.round(fillSec)),
          'need=' + (needs == null ? '?' : needs.toFixed(1)) + ' Mbps',
          'worst-window ' + got.toFixed(1) + ' Mbps' + (buffered && buffered.neverMoved ? ' neverMoved' : ''));
        o.checked = true;
        o.cached = true;
        o.bufferedMB = Math.round(filled.bufferedMB * 10) / 10;
        if (Number.isFinite(needs)) o.neededMbps = Number(needs.toFixed(2));
        if (Number.isFinite(got)) o.measuredMbps = Number(got.toFixed(2));
        gateway.clearCold(r.hash);
        readahead.clearSlow(r.hash);
        clearNoByte({ hash: r.hash, fileId: r.fileId });
        out = o; source = cand;
        clock.mark('walk', Date.now() - walkAt);
        break;
      }
      noteRate({ hash: r.hash, fileId: r.fileId }, got, needs);
      log('PLAY RATE MEASURED', identity, labelOf(cand),
        'mbps=' + got.toFixed(1), 'need=' + (needs == null ? '?' : needs.toFixed(1)),
        'avg=' + m.avgMbps, 'over=' + m.ms + 'ms', 'windows=' + JSON.stringify(m.windows || []),
        'bufferedMB=' + m.bufferedMB);
      // A copy that has now been measured carrying its own bitrate is not the copy that starved someone.
      if (needs && got >= needs * speedBar) {
        gateway.clearCold(r.hash);
        readahead.clearSlow(r.hash);
        clearNoByte({ hash: r.hash, fileId: r.fileId });
      }
    } else if (m && !m.bytes) {
      // Nothing arrived at all. That is a cold torrent still handshaking with its swarm, not a slow one,
      // and the difference matters: the answer is to keep reading (this buffer's reader stays open, and
      // the engine's first byte has been measured arriving seventeen seconds after we asked) rather than
      // to call the copy a failure. The bytes land in RAM anyway, and a later press finds them there.
      log('PLAY RATE WARMING', identity, labelOf(cand), 'over=' + m.ms + 'ms',
        'seeders=' + (cand.seeders != null ? cand.seeders : '?'),
        'need=' + (needs == null ? '?' : needs.toFixed(1)));
      tried.push(labelOf(cand) + ': no byte of it arrived in ' + m.ms + 'ms (cold copy, still reading)');
      // A look this long that produced nothing is evidence the file itself is not in the swarm — the
      // season pack that is warm in metadata while its later episodes are unseeded is the measured case.
      // Record it so the next press seats the copy behind the ones that have not failed, instead of
      // spending the same four seconds proving the same thing again. Zero bytes over any paid window is
      // itself a dead signal — do not wait for a particular elapsed time, because under load each
      // measurement window is shorter and the strike would never reach the seat order before the next
      // press. The strike expires after PLAY_NOBYTE_WINDOW_MS (90 s), so a cold-but-real copy gets a
      // fresh try on the viewer's next retry.
      if (m.bytes === 0) {
        deadMeasured = true;
        noteNoByte({ hash: r.hash, fileId: r.fileId }, m.ms);
        readahead.noteFreshFail({ hash: r.hash, fileId: r.fileId },
          { mbps: 0, error: 'no byte in ' + m.ms + 'ms', needMbps: needs });
      } else if (m.ms >= 3000 && (m.windows || []).length >= 2) noteNoByte({ hash: r.hash, fileId: r.fileId }, m.ms);
      o.warming = true;
      o.measuredBytes = 0;
      o.neededMbps = Number.isFinite(needs) ? Number(needs.toFixed(2)) : null;
      slowGateway = slowGateway || { o, cand };
      if (!explicit) continue;
      extraWhy.push('you chose this copy; it is still cold, so its first frame may take a moment');
    } else if (got != null) {
      // The sample was too short, or was a floor rather than a rate: the number cannot be trusted either
      // way, which is precisely the situation that used to end in `PLAY RATE IGNORED … reason=rateFloor`
      // and the same 1.8 GB copy being chosen every night. An unproven copy is not a green light; it goes
      // into the same limbo as a cold one, its reader stays open so it keeps proving itself, and the
      // choice is made among the copies that did measure.
      log('PLAY RATE IGNORED', identity, 'kbps=' + Math.round(got * 1000),
        'reason=' + (m.probe ? (m.probe.rateFloor ? 'rateFloor' : 'rateReliable=false') : 'shortWindow'),
        'bytes=' + (m.bytes || 0), 'over=' + (m.ms || 0) + 'ms');
      tried.push(labelOf(cand) + ': only ' + ((m.windows || []).length) + ' timed window of it ('
        + (m.bytes || 0) + ' bytes in ' + (m.ms || 0) + 'ms) — no rate to judge');
      o.checked = true;
      o.measuredBytes = m.bytes || 0;
      o.measuredMbps = Number(got.toFixed(2));
      o.neededMbps = Number.isFinite(needs) ? Number(needs.toFixed(2)) : null;
      slowGateway = slowGateway || { o, cand };
      if (!explicit) continue;
      extraWhy.push('you chose this copy; its first sample was too short to rate, so it is playing unmeasured');
    }
    // A copy this hub watched starve a viewer minutes ago is not offered again as though nothing had
    // happened. It stays available — a different evening's swarm may feed it — but it stops being the
    // automatic first choice while anything else is on the list.
    const shunned = readahead.isSlow(r.hash);
    if (shunned && queue.length > 1) {
      tried.push(labelOf(cand) + ': starved a viewer '
        + Math.round((Date.now() - shunned.at) / 1000) + 's ago at ' + shunned.mbps
        + ' Mbps against the ~' + shunned.needMbps + ' Mbps this file needs');
      o.checked = true;
      o.slow = true;
      o.measuredBytes = 0;
      o.neededMbps = shunned.needMbps;
      o.measuredMbps = shunned.mbps;
      slowGateway = slowGateway || { o, cand };
      continue;
    }
    // Refusing a link on a number we cannot trust is worse than playing it. The bar itself is the
    // client's: a native player that buffers minutes ahead is given the relaxed one (speedBar), a
    // browser re-wrapping the copy keeps the rule's full demand.
    if (rateIsReal && needs && got < needs * speedBar) {
      tried.push(labelOf(cand) + ': measured ' + got.toFixed(1) + ' Mbps over ' + m.ms + 'ms, this file needs ~'
        + needs.toFixed(1) + ' Mbps'
        + (speedBar < ranking.HEADROOM ? ' (bar relaxed to ' + speedBar.toFixed(2)
        + 'x for a client that plays the copy itself)' : ''));
      o.checked = true;
      if (m.probe) o.probe = m.probe;
      o.measuredBytes = m.bytes || 0;
      // A copy that delivered zero bytes over a paid window is proven dead this press:
      // record the strike so the next press does not pay to measure it again, and tell
      // the walk to keep measuring the remaining copies instead of serving an unmeasured one.
      if (m.bytes === 0) {
        deadMeasured = true;
        noteNoByte({ hash: r.hash, fileId: r.fileId }, m.ms);
        readahead.noteFreshFail({ hash: r.hash, fileId: r.fileId },
          { mbps: 0, error: 'no byte in ' + m.ms + 'ms', needMbps: needs });
      }
      o.slow = true;
      o.neededMbps = Number(needs.toFixed(2));
      o.measuredMbps = Number(got.toFixed(2));
      const headroom = got / needs;
      if (explicit) {
        extraWhy.push('you chose this copy; its first ' + (m.bytes || 0) + ' bytes measured '
          + got.toFixed(1) + ' Mbps against ~' + needs.toFixed(1)
          + ' Mbps needed, but it is playing because you picked it');
      } else {
        if (!tooSlow || headroom > tooSlow.headroom) tooSlow = { o, cand, headroom };
        continue;
      }
    }
    if (m) {
      o.checked = true;
      if (m.probe) o.probe = m.probe;
      // What this copy needs and what it was measured at, kept on the answer: the screen can say why it
      // picked this one, and the proxy address can carry the number to every later reader of the same film.
      if (Number.isFinite(needs)) o.neededMbps = Number(needs.toFixed(2));
      if (got != null) o.measuredMbps = Number(got.toFixed(2));
      if (m.cached) o.cached = true;
    }
    out = o; source = cand; break;
  }
  // Wave 312: the walk ended with nothing buffered and every seat it walked was cold. readyToOpen() is
  // torrent-only by design ("the engine can already open this"), so an HLS or direct spare sitting below
  // the cold torrent seats is never swapped in, and the press answers a bare 503 while a warmer copy one
  // rank lower stands unasked. Rescue: admit up to PLAY_RESCUE_SEATS untried NON-torrent spares, measure
  // each within PLAY_RESCUE_MS, and serve the first that clears the same bar the walk uses. Bounded and
  // additive: it rescues seats the ranking already placed; it re-orders nothing, honours every guard the
  // walk uses (seats already questioned, quiet hosts, slow shuns), and never runs when the viewer chose
  // a copy or the budget is already spent.
  if (!out && !explicit && !walkTimedOut && spare.length && deadline - Date.now() > 2500) {
    let rescueAttempts = 0;
    for (let si = 0; si < spare.length && rescueAttempts < PLAY_RESCUE_SEATS; si++) {
      const left = deadline - Date.now();
      if (left < 1500) break;
      const cand = spare[si];
      if (!cand || walkedIds.has(seatKey(cand))) continue;
      const kind = String(cand.kind || '').toLowerCase();
      if (kind === 'torrent' || kind === 'link') continue; // the engine-held seats are what just failed
      const addon = addonOf(cand);
      if (!addon || typeof addon.play !== 'function') continue;
      walkedIds.add(seatKey(cand));
      rescueAttempts++;
      let ro;
      try {
        ro = await clock.time('mint', () => mintCopy(cand, addon, deadline));
      } catch (e) {
        tried.push(labelOf(cand) + ': rescue could not mint it (' + ((e && e.message) || e) + ')');
        continue;
      }
      if (!ro || !ro.url) {
        tried.push(labelOf(cand) + ': rescue found no play target');
        continue;
      }
      const needR = ranking.estimateMbps(cand, kept);
      const md = await clock.time('measure', () => readahead.cushionUrl(ro.url, ro.headers || {}, {
        needMbps: needR,
        at: 0,
        leftMs: Math.max(1000, Math.min(left - 600, PLAY_RESCUE_MS)),
      }));
      const gotR = md && Number.isFinite(md.mbps) ? md.mbps : null;
      const realR = !!md && !!md.real && gotR != null;
      if (md && md.cached) {
        log('PLAY RESCUED', identity, labelOf(cand), 'bufferedMB=' + md.bufferedMB, 'note=cushion');
        ro.checked = true;
        ro.cached = true;
        ro.cushioned = true;
        ro.neededMbps = Number.isFinite(needR) ? Number(needR.toFixed(2)) : null;
        if (gotR != null) ro.measuredMbps = Number(gotR.toFixed(2));
        out = ro;
        source = cand;
        tried.push(labelOf(cand) + ': rescued from the spare seats - its bytes were already buffered');
        break;
      }
      if (realR && gotR >= needR * speedBar) {
        readahead.clearSlowFor({ url: ro.url });
        log('PLAY RESCUED', identity, labelOf(cand), 'mbps=' + gotR.toFixed(1),
          'need=' + (needR == null ? '?' : needR.toFixed(1)), 'tried=' + tried.length);
        ro.checked = true;
        ro.cushioned = true;
        ro.neededMbps = Number.isFinite(needR) ? Number(needR.toFixed(2)) : null;
        ro.measuredMbps = Number(gotR.toFixed(2));
        out = ro;
        source = cand;
        tried.push(labelOf(cand) + ': rescued from the spare seats at ' + gotR.toFixed(1) + ' Mbps');
        break;
      }
      if (realR) {
        // Measured, but under the bar this file lives on: remember it so the next press seats it lower,
        // and try the next untried spare instead of serving a copy the walk would have called slow.
        readahead.noteFreshFail({ url: ro.url }, { mbps: gotR, error: null, needMbps: needR });
        tried.push(labelOf(cand) + ': rescue measured ' + gotR.toFixed(1) + ' Mbps over ' + md.ms
          + 'ms' + (needR ? ' against ~' + needR.toFixed(1) + ' Mbps this file needs' : '') + ' - too slow');
        continue;
      }
      // Zero bytes or a sample too short to rate. Remember the silence, keep the copy as a fallback,
      // and let the walk's own fallback verdict speak for it.
      if (md && md.bytes === 0) {
        markQuietHost(ro.url);
        readahead.noteFreshFail({ url: ro.url },
          { mbps: 0, error: 'no byte in ' + md.ms + 'ms', needMbps: needR });
      }
      ro.checked = true;
      ro.measuredBytes = md ? md.bytes || 0 : 0;
      ro.neededMbps = Number.isFinite(needR) ? Number(needR.toFixed(2)) : null;
      if (gotR != null) ro.measuredMbps = Number(gotR.toFixed(2));
      slowGateway = slowGateway || { o: ro, cand };
      tried.push(labelOf(cand) + ': rescue '
        + (md && md.bytes > 0 ? 'carried bytes but no rate' : 'heard nothing'));
    }
    if (rescueAttempts > 0 && !out) {
      log('PLAY RESCUE EXHAUSTED', identity, 'seats=' + rescueAttempts, 'tried=' + tried.length);
    }
  }
  clock.mark('walk', Date.now() - walkAt);

  // A copy that is merely slow is a better answer than one that never answered, which is better than a
  // magnet this TV cannot open at all.
  // Nothing cleared the bar, so the question is which failure is most likely to play: the copy that
  // actually moved bytes beats one that never started, and among those that tie, the one with more people
  // sharing it and a smaller file is the one a swarm can carry. The candidate list is already in the
  // household's own preference order and the sort is stable, so a tie leaves the preference alone.
  const canOpenFallback = (f) => {
    if (!f) return false;
    if (pendingCues(f.o.torrent)) { cuesWaiting = true; return false; }
    return nativeClient || !f.o.torrent || !remux.openingFailed(f.o.torrent);
  };
  const scored = [tooSlow, slowGateway].filter(canOpenFallback).map((f) => ({
    f,
    bytes: (f.o && f.o.measuredBytes) || 0,
    seeders: Number(f.cand && f.cand.seeders) || 0,
    size: Number(f.cand && f.cand.sizeBytes) || Infinity,
  }));
  scored.sort((x, y) => (y.bytes - x.bytes) || (y.seeders - x.seeders) || (x.size - y.size));
  // The sort above prefers the copy that moved the most bytes, and a copy that moved ZERO bytes is still
  // eligible. That is the whole defect: a copy this press watched deliver nothing, over a window it paid
  // for, is not "the best of a bad lot" — it is a copy the hub has already proven cannot carry the
  // picture, and handing it over spends the viewer's patience twice (once measuring it, once discovering
  // it on the TV). It stays a legal answer only when nothing at all is known against it: a missing
  // `measuredBytes` means no timed window ever ran on this seat, which is an absence of evidence and not
  // evidence of absence.
  const priced = scored.find((x) => (x.f.o && x.f.o.measuredBytes) > 0) || null;
  const unpriced = scored.find((x) => !(x.f.o && x.f.o.measuredBytes > 0)) || null;
  const fallback = (priced && priced.f) || (unpriced && unpriced.f)
    || (canOpenFallback(lastResort) ? lastResort : null);
  if (!out && !fallback && cuesWaiting) {
    return { status: 503, body: {
      error: 'this copy is still preparing its seek index', code: 'container-preparing',
      warming: true, retryable: true, retryAfterMs: 1000, identity, tried, quality: qualityBody(clock.quality),
    } };
  }
  const fallbackCanPlay = priced && Number(priced.f.o.measuredMbps) >= 0.35;
  if (!out && !fallbackCanPlay && !explicit && ep) {
    const progressing = ranked.some((copy) => {
      const file = engineInfo(copy);
      if (!file) return gateway.episodeConnecting({ ...copy, url: magnetOf(kept.streamId || identity, copy) }, ep);
      if (!gateway.matchesEpisodeFile(file.fileName, ep) || gateway.isCold(file.hash)) return false;
      const reader = readahead.get(file);
      if (!reader?.isActive() || reader.base !== 0 || reader.givenUp || reader.starved) return false;
      const now = Date.now();
      const since = noByte.get(noByteKey(file))?.since ?? file.at;
      const recentlyMoved = reader.held() > 0 && (reader.win?.bytes > 0 && now - reader.win.at < 2000
        || reader.windows.some((window) => window.bytes > 0 && now - window.at < 2000));
      return recentlyMoved || (file.seeders > 0 && now - since < PLAY_SWARM_STARTUP_MS);
    });
    const opened = recentEpisodeOpens.get(rotationKey);
    const alternate = !progressing && rotated.find(copy => !opened?.has(torrentHash(copy)));
    if (alternate) {
      const magnet = magnetOf(kept.streamId || identity, alternate);
      gateway.prewarm([{ ...alternate, url: magnet }], ep, {
        openingHashes: [torrentHash(alternate)],
        estimateNeed: (copy, file) => ranking.estimateMbps({ ...copy, sizeBytes: file.fileSize || copy.sizeBytes }, kept),
      });
    }
    if (progressing || alternate) {
      return { status: 503, body: {
        error: 'this episode is still being prepared', code: 'episode-preparing',
        warming: true, retryAfterMs: Math.max(250, Math.min(PLAY_RETRY_AFTER_MS, 1000)), identity, tried,
        quality: qualityBody(clock.quality),
      } };
    }
  }
  if (!out && !fallback && magnetOnly && !explicit) {
    // This is the honest end of the adult/late-night report: every copy the hub found is a torrent,
    // and this hub has no way to turn one into an address the TV can open. It is a capability fact,
    // not a copy that is still preparing, so answer once — not with a 503 the app will retry seven
    // times while the spinner sits there. The magnet stays in the answer for a client with its own
    // engine, and the alternatives let the app offer a different copy if one ever becomes playable.
    log('PLAY NO GATEWAY', identity, 'only torrent copies; ' + tried.join(' | '));
    return { status: 404, body: {
      error: 'no playable source',
      code: 'torrents-need-gateway',
      identity,
      title: kept.title || null,
      copy: explicit ? labelOf(source) : null,
      detail: 'Every copy of this title the hub found is a torrent. This hub has P2P streaming off'
        + ' and no debrid account, so it cannot turn one into a link the TV can play.',
      nextAction: 'Turn on P2P streaming in the hub (set GATEWAY=http with a torrent engine) or connect'
        + ' a debrid account, then try again.',
      magnet: (magnetOnly.o && magnetOnly.o.url) || null,
      quality: qualityBody(clock.quality),
      tried,
      alternatives: listAlternatives(candidates, magnetOnly.cand, kept.title, ep),
    } };
  }
  if (!out && explicit) {
    // A direct copy whose short validation window was silent is not proof it cannot play: a busy
    // archive/CDN node often takes longer to first byte than the window. Hand the player the URL it
    // chose and let its own read timeout decide, exactly as the automatic path does.
    if (canOpenFallback(lastResort) && lastResort.o.url) {
      out = lastResort.o;
      source = lastResort.cand;
      tried.push('letting the player read the chosen copy directly');
    }
  }
  if (!out && explicit) {
    // The chosen copy could not be opened. The Quality menu must not be left claiming it is on.
    const reason = tried.find((t) => t.startsWith(labelOf(source))) || tried[0]
      || 'it answered with nothing the player could open';
    log('PLAY EXPLICIT FAIL', identity, labelOf(source), reason);
    // The viewer picked a torrent on a hub that cannot serve one. Say that specifically instead of
    // the generic "that copy could not be opened", and do not imply another torrent would help.
    const pickedTorrent = magnetOnly && !canServeTorrents
      && (magnetOnly.cand === source
        || (source && magnetOnly.cand
          && String(magnetOnly.cand.id || '') === String(source.id || '')));
    if (pickedTorrent) {
      return { status: 404, body: {
        error: 'no playable source',
        code: 'torrents-need-gateway',
        identity, title: kept.title || null,
        copy: labelOf(source),
        detail: 'You picked a torrent copy, and this hub has P2P streaming off and no debrid account,'
          + ' so it cannot hand the TV a link.',
        nextAction: 'Turn on P2P streaming in the hub (set GATEWAY=http with a torrent engine) or connect'
          + ' a debrid account, then try again. Or pick a direct copy in Quality.',
        magnet: (magnetOnly.o && magnetOnly.o.url) || null,
        tried,
        alternatives: listAlternatives(candidates, magnetOnly.cand, kept.title, ep),
      } };
    }
    // A 4xx is the host refusing this hub, not a copy that needs another second. Retrying it only
    // repeats the same wall, so it is a terminal answer even though "measured down" also appears on
    // silent hosts.
    if (tried.length > 0 && tried.every((t) => isRefusal(t))) {
      return { status: 404, body: {
        error: 'no playable source',
        code: 'blocked',
        identity, title: kept.title || null,
        copy: labelOf(source),
        detail: 'The host refuses this hub for that copy (it blocked the request or the copy is gone).',
        nextAction: 'Pick another copy in Quality, or add a direct source that will serve this hub.',
        tried,
        alternatives: listAlternatives(candidates, source, kept.title, ep),
      } };
    }
    const silenceOnly = tried.length > 0 && tried.every((t) =>
      /timeout|no answer|silence|stream read failed|ECONN|socket|closed|measured down|cold copy/i.test(t));
    if (silenceOnly) {
      return { status: 503, body: {
        error: 'warming', warming: true, retryAfterMs: 2500, identity,
        copy: labelOf(source),
        detail: 'the copy you picked has not sent a byte yet; keep waiting and it may start',
        tried,
      } };
    }
    return { status: 404, body: {
      error: 'that copy could not be opened: ' + reason.replace(labelOf(source) + ': ', ''),
      identity,
      copy: labelOf(source),
      tried,
    } };
  }
  if (!out && fallback) {
    // Every copy on this title was priced and none of them can carry it. Serving the least-bad one is how
    // a measured 0.0 Mbps copy reached a television and froze 73 minutes into a film. A 0 Mbps measurement
    // is not a slow copy, it is a copy that is not there; the difference between this and the warming
    // answer is that warming is a promise time can keep and this is not.
    const fb = fallback.o || {};
    const fbMbps = Number(fb.measuredMbps);
    const fbNeed = Number(fb.neededMbps);
    const neverMoved = !(Number(fb.measuredBytes) > 0);
    // 0.35 is MIN_TRUSTED_MBPS from hub/core/readahead.js, which already justifies the number: below it an
    // estimate is not a rate. Deliberately NOT `fbMbps < fbNeed` — a copy measuring 0.9 Mbps against a
    // 0.8 Mbps need is genuinely watchable and must still be served. Only the "effectively nothing" band
    // is refused, because only that band is certain to freeze the picture.
    const warmReader = fb.mode === 'gateway' && fb.torrent && readahead.get(fb.torrent);
    /* A swarm that has begun answering is warming even if a trickle of bytes already landed: the engine
       spends its first minute describing the file before it feeds it, and a trickle measured inside that
       minute is the swarm's pace, not a verdict. Young-plus-effectively-silent therefore earns the same
       promise-time answer as silence; only a mature reader that still delivers nothing is dead. */
    const youngReader = !!(warmReader && Number(warmReader.openedAt || 0) > 0
      && Date.now() - Number(warmReader.openedAt) < PLAY_SWARM_STARTUP_MS
      && Number.isFinite(Number(fb.measuredMbps)) && Number(fb.measuredMbps) < 0.35);
    const warming = (warmReader && (!warmReader.everBytes || warmReader.held() > 0)
      && (noByte.get(noByteKey(fb.torrent))?.since ?? Date.now()) + PLAY_SWARM_STARTUP_MS > Date.now())
      || youngReader;
    // The product floor, judged by the one arithmetic the hub and the gate both consult. With the
    // press budget spent, a copy at or above the floor still carries a picture and deserves the seat,
    // honestly marked degraded at its measured rate; nobody at the floor means no promise is worth
    // making today. PLAY_FLOOR_KBPS is an environment knob because "watchable" belongs to the
    // household, and the inline mirror keeps the policy alive even if segcache failed to load.
    const floorMbps = Number(process.env.PLAY_FLOOR_KBPS) > 0
      ? Number(process.env.PLAY_FLOOR_KBPS) / 1000 : 0.5;
    const pool = [fallback, tooSlow, slowGateway, lastResort].filter(canOpenFallback);
    const rates = pool.map((x) => Number(x.o && x.o.measuredMbps));
    const verdict = segcacheCore && typeof segcacheCore.floorVerdict === 'function'
      ? segcacheCore.floorVerdict(rates, { floorMbps })
      : (() => {
          let best = 0;
          for (const v of rates) if (Number.isFinite(v) && v >= floorMbps && v > best) best = v;
          return best > 0
            ? { serve: true, degraded: true, measuredKbps: Math.round(best * 1000) }
            : { serve: false, degraded: false, measuredKbps: null };
        })();
    if (verdict.serve) {
      // Seat the best copy at or above the floor. Who carries the packets may change; what the
      // viewer was promised never does — degraded and rated is the whole honesty of this answer.
      let seat = null;
      for (const x of pool) {
        const v = Number(x.o && x.o.measuredMbps);
        if (Number.isFinite(v) && v >= floorMbps && (!seat || v > Number(seat.o.measuredMbps))) seat = x;
      }
      const seatMbps = Number(seat.o.measuredMbps);
      out = seat.o;
      source = seat.cand;
      out.degraded = true;
      out.measuredKbps = verdict.measuredKbps;
      tried.push(labelOf(source) + ': seated degraded at ' + seatMbps.toFixed(2) + ' Mbps against the ~'
        + (Number.isFinite(fbNeed) ? fbNeed.toFixed(1) : '?') + ' Mbps this file needs');
      log('PLAY FLOOR SEAT', identity, labelOf(source), 'mbps=' + seatMbps.toFixed(2),
        'floor=' + floorMbps, 'kbps=' + verdict.measuredKbps, 'tried=' + tried.length);
    } else if (opts.warmSpent === true && pool.length) {
      // The warming budget for this press shape is spent: the wait itself has become the answer. The
      // floor said no copy earns a promise today; patience now says show one anyway. Seat the best
      // copy that exists - highest measured rate first, then the most peers - marked degraded at
      // whatever rate was measured, so the viewer judges a real picture instead of watching the same
      // spinner until their own client gives up. Never above the floor: a copy at or above it took the
      // seat branch above, and an unspent budget still answers the clean warming 503 below.
      let seat = null;
      for (const x of pool) {
        if (!seat) { seat = x; continue; }
        const vx = Number(x.o && x.o.measuredMbps), vs = Number(seat.o && seat.o.measuredMbps);
        const fx = Number.isFinite(vx), fs = Number.isFinite(vs);
        if (fx !== fs) { if (fx) seat = x; continue; }
        if (fx && vx > vs) { seat = x; continue; }
        const px = seedersOf(x.cand), ps = seedersOf(seat.cand);
        if (px > ps) { seat = x; }
      }
      const seatMbps = Number(seat.o.measuredMbps);
      out = seat.o;
      source = seat.cand;
      out.degraded = true;
      if (Number.isFinite(seatMbps)) out.measuredKbps = Math.round(seatMbps * 1000);
      tried.push(labelOf(source) + ': warmed as long as this press shape\'s budget allows - seated'
        + (Number.isFinite(seatMbps) ? ' degraded at ' + seatMbps.toFixed(2) + ' Mbps'
            : ' degraded with no measured rate')
        + '; the warming budget is spent');
      log('PLAY WARMING SPENT', identity, labelOf(source),
        'mbps=' + (Number.isFinite(seatMbps) ? seatMbps.toFixed(2) : 'none'),
        'tried=' + tried.length);
    } else if (!warming && !verdict.serve && rates.some((v) => Number.isFinite(v))) {
      // Something was measured and nothing reached the floor. The old answer was a 404 error card;
      // the floor makes that a lie of emphasis — a cold swarm is often warm in a minute, so the
      // honest answer buys time. retryAfterMs is the hub's own pacing knob; the body names the
      // floor so the screen can say what it is waiting on instead of blaming the viewer.
      const label = labelOf(fallback.cand);
      tried.push(label + ': measured ' + fbMbps.toFixed(1) + ' Mbps against the ~' + fbNeed.toFixed(1)
        + ' Mbps this file needs — the best of ' + tried.length + ' copies this press priced');
      log('PLAY ALL COPIES DEAD', identity, labelOf(fallback.cand),
        'mbps=' + fbMbps.toFixed(1), 'need=' + fbNeed.toFixed(1),
        'tried=' + tried.length, 'neverMoved=' + neverMoved);
      return { status: 503, body: {
        error: 'warming',
        warming: true,
        retryable: true,
        retryAfterMs: PLAY_RETRY_AFTER_MS,
        floorMbps,
        bestMbps: rates.reduce((m, v) => (Number.isFinite(v) && v > m ? v : m), 0),
        identity, title: kept.title || null, tried,
        detail: 'Every copy of this title was measured and none reaches the ' + Math.round(floorMbps * 1000)
          + ' kbps floor this household plays at. ' + (neverMoved
            ? 'None of them sent the hub a single byte.'
            : 'They are sending bytes, just not enough of them.')
          + ' The hub keeps them warm; try again shortly.',
        quality: qualityBody(clock.quality),
        picked: { id: fallback.cand.id, label: fallback.cand.label },
        alternatives: listAlternatives(candidates, fallback.cand, kept.title, ep),
      } };
    }
    out = fallback.o;
    source = fallback.cand;
    // The young-swarm exception earned this seat on hope, not on a rate: carry the honest number
    // anyway, so the relay freezes an annotation and the screen never mistakes hope for quality.
    if (Number.isFinite(fbMbps) && Number.isFinite(fbNeed) && fbMbps < fbNeed) {
      out.degraded = true;
      out.measuredKbps = Math.round(fbMbps * 1000);
    }
    tried.push('nothing better than ' + labelOf(source));
  }
  // One torrent, one pipe. The readers this box keeps open for other files of the same torrent split
  // whatever the swarm delivers, and a measured press then sees nothing arrive for the very file it is
  // judging. The copy that won keeps its cushion; its siblings in the same torrent are closed.
  if (out && out.mode === 'gateway' && out.torrent) {
    try { readahead.dropSiblings(out.torrent.hash, out.torrent.fileId, 'press picked another file of this torrent'); }
    catch (e) { /* a buffer that is already gone is not a reason to fail a press */ }
  }
  if (!out || !out.url) {
    // The viewer sees "nothing played" either way; the difference is whether the log can say why.
    log('PLAY FAIL', identity, tried.join(' | '));
    if (!explicit && (deferredHls || (walkTimedOut && hasTorrentFallback))) {
      return { status: 503, body: {
        error: 'warming', warming: true, retryable: true, retryAfterMs: PLAY_RETRY_AFTER_MS, identity, tried,
        quality: qualityBody(clock.quality), detail: 'the hub is still checking the other copies',
      } };
    }
    // "No play target" means the candidate list named copies that had no address behind them — the
    // addon's stream answer was a shrug, or its mint failed at play time. Drop the cached answers for
    // this identity and answer with the warming bargain: the retry the app already makes goes back to
    // the addons instead of reading the same shrug off the cache.
    if (tried.length > 0 && tried.some((t) => /no play target/i.test(t))
      && tried.every((t) => /no play target|nothing better/i.test(t))) {
      addons.forgetStreams(identity);
      return { status: 503, body: {
        error: 'warming', warming: true, retryable: true, retryAfterMs: 1500, identity, tried,
        quality: qualityBody(clock.quality),
        detail: 'the copies this hub was told about had no address behind them; asking the addons again',
        carriersNote: carrierCensus(),
      } };
    }
    // A 4xx from every copy is not a sleeping swarm: it is the host refusing this hub (geo/Cloudflare
    // blocks are the common adult-catalogue case) or a cached address that is gone. There is nothing
    // to warm and the old "measured down" silence test wrongly put it behind a 503, which the app
    // retried for a minute. Say it once.
    /* Round 58: a wall of host refusals condemns the hosted copies, not the title. Measured tonight: every
       HTTP carrier answered dead while torrentio still held hundreds of seeds, yet this press spent its whole
       budget minting and measuring the refusing links and never opened one torrent - so the viewer got a
       "no playable source" card over a swarm that was alive all along. When the swarms were in the queue and
       never touched, answer the warming bargain instead and let the retry open them. */
    if (tried.length > 0 && tried.every((t) => isRefusal(t)) && hasTorrentFallback && !touchedTorrent) {
      return { status: 503, body: {
        error: 'warming', warming: true, retryable: true, retryAfterMs: PLAY_RETRY_AFTER_MS,
        identity, title: kept.title || null, tried,
        quality: qualityBody(clock.quality),
        detail: 'Every hosted copy refused this hub, but this press never opened a torrent copy and this'
          + ' household can serve swarms; asking again wakes the peers sharing them.',
        carriersNote: carrierCensus(),
        alternatives: listAlternatives(candidates, source, kept.title, ep),
      } };
    }
    if (tried.length > 0 && tried.every((t) => isRefusal(t))) {
      return { status: 404, body: {
        error: 'no playable source',
        code: 'blocked',
        identity, title: kept.title || null,
        detail: 'The copies of this title were refused by their host (blocked or unavailable from this'
          + ' hub).',
        nextAction: tierAdvice(clock.quality)
          || 'Try another copy in Quality, or add a direct source that will serve this hub.',
        quality: qualityBody(clock.quality),
        carriersNote: carrierCensus(),
        tried,
        alternatives: listAlternatives(candidates, source, kept.title, ep),
      } };
    }
    // When every refusal was of the silence kind — timeouts, no bytes, dropped sockets — rather than
    // a refusal of the content (an HTML page, the wrong film's filename), the copies may simply be
    // sleeping hosts that have not woken yet. Answer the hub's warming bargain and the app waits and
    // asks again quietly; the second attempt finds a woken box. A refusal that was about the content
    // itself stays an honest 404.
    const silenceOnly = tried.length > 0 && tried.every((t) =>
      /timeout|no answer|silence|stream read failed|ECONN|socket|closed|measured down/i.test(t));
    if (silenceOnly) {
      return { status: 503, body: {
        error: 'warming', warming: true, retryable: true, retryAfterMs: 2500, identity, tried,
        quality: qualityBody(clock.quality),
        detail: 'every copy answered too slowly to measure; they stay candidates, not verdicts'
          + (clock.quality && clock.quality.applied
            ? ' — still inside the ' + clock.quality.applied + ' you chose for this title' : ''),
      } };
    }
    // Every copy was refused. Three different reasons can produce that, and they need three different
    // sentences -- the family can act on "the source is down" (wait) and on "your profile is not
    // allowed these copies" (ask an adult), but neither action helps when the screen says "a service
    // page, not a stream".
    //
    // The rules case comes first, because it is the one that is true regardless of what the add-ons
    // are doing. Measured live: the TV sat on a kids profile, every torrent copy had been removed by
    // `rules/kids_allowlist.js` ("a torrent is never offered to a kid"), and the only copies left were
    // service pages the player cannot open. The screen said the copy was unopenable. The truth was that
    // this profile is not allowed the copies that exist -- and no amount of waiting changes that.
    // The rule leaves the fact on the item (`_copiesRemovedByRule`), so this does not have to guess.
    const removedByRule = kept && kept._copiesRemovedByRule;
    if (removedByRule && removedByRule.removed > 0) {
      log('PLAY RULES REMOVED', identity, removedByRule.rule,
        removedByRule.removed + ' ' + (removedByRule.kind || 'copies') + ' removed for this profile');
      return { status: 404, body: {
        error: 'no playable source',
        code: 'rules-removed-copies',
        identity, title: kept.title || null,
        detail: 'This profile is not allowed ' + removedByRule.removed + ' of the copies of this title'
          + ' (' + (removedByRule.reason || 'removed by this profile\'s rules') + '),'
          + ' and the copies that remain cannot be opened as a stream.',
        nextAction: 'Ask an adult profile to play this title, or choose something this profile is allowed.',
        removedByRule: { rule: removedByRule.rule, removed: removedByRule.removed, kind: removedByRule.kind || null },
        quality: qualityBody(clock.quality),
        tried,
        alternatives: listAlternatives(candidates, source, kept.title, ep),
      } };
    }
    // Every copy was refused, and the reason on the record is that the sources are not answering.
    // This is the case that told the family "this title has no copies" when the truth was "the source
    // that carries it is refusing us right now" -- measured live on the main hub, where 18,238 upstream
    // failures over twelve hours were invisible to every viewer. Name the source instead of the copy.
    const upstream = addons.upstreamFailures;
    if (upstream.length) {
      const names = upstream.slice(0, 4).map((u) => u.addon + ' (' + u.count + ')');
      log('PLAY UPSTREAM DOWN', identity, names.join(', '),
        'every copy refused; the sources that carry them are not answering');
      return { status: 404, body: {
        error: 'no playable source',
        code: 'upstream-unavailable',
        identity, title: kept.title || null,
        detail: 'The sources that carry this title are not answering right now'
          + (names.length ? ' (' + names.join(', ') + ')' : '') + '.',
        nextAction: 'This is a fault at the source, not with this title. Wait a few minutes and try again,'
          + ' or pick a different copy in Quality.',
        upstream,
        quality: qualityBody(clock.quality),
        tried,
        alternatives: listAlternatives(candidates, source, kept.title, ep),
      } };
    }
    return { status: 404, body: {
      error: 'no playable source',
      code: 'no-copy',
      identity, title: kept.title || null,
      detail: 'The hub found copies of this title, but none of them could be opened as a stream.',
      nextAction: tierAdvice(clock.quality)
        || 'Try another copy in Quality, or add a source that serves direct video.',
      quality: qualityBody(clock.quality),
      tried,
      alternatives: listAlternatives(candidates, source, kept.title, ep),
    } };
  }

  // A native provider may answer with a hub-relative address (`/app/v1/proxy?u=file://…` for a file
  // on this box, for example). That is a real stream on this server, not a magnet, so it must not fall
  // into the "still warming" branch below. Resolve it against the origin the client called from — a TV
  // cannot read a path that does not name the hub.
  const hubOrigin = opts.clientOrigin || ('http://127.0.0.1:' + PORT);
  const hubRelative = typeof out.url === 'string' && out.url.startsWith('/');
  const localInput = hubRelative ? localMediaInput(out.url) : null;
  // A magnet is not a stream. It is an invitation to run a BitTorrent client, and no client of this
  // route is one: the TV passes it to a media decoder that reports "unknown protocol: magnet", and a
  // browser tab cannot open it either. So when the gateway produced HTTP for nothing, say what is
  // actually true — the hub has no copy ready to serve yet, and here is how long to wait — instead of
  // answering 200 with something unopenable and letting the screen call it a broken file. The magnet is
  // still in the answer, for the sake of any client that can use one and for the log.
  // A `client-torrent` answer is the one case where that is already settled: the caller declared an
  // engine before the press started, so the magnet is the hand-off and not a failure. Rewriting its URL
  // into a hub proxy would point the player at a route this hub cannot fetch.
  if (out.mode !== CLIENT_TORRENT_MODE && !hubRelative && !/^https?:\/\//i.test(String(out.url || ''))) {
    if (!canServeTorrents) {
      // Defence in depth: a candidate shaped as "direct" handed back a magnet even though no gateway
      // or debrid can serve it. Waiting cannot change that, so it is the same terminal answer as the
      // all-torrents case above.
      log('PLAY NO GATEWAY', identity, labelOf(source), String(out.url).slice(0, 42));
      return { status: 404, body: {
        error: 'no playable source',
        code: 'torrents-need-gateway',
        identity, title: kept.title || null,
        detail: 'The only copy the hub could find is a torrent, and this hub has P2P streaming off and'
          + ' no debrid account, so it cannot turn it into a link the TV can play.',
        nextAction: 'Turn on P2P streaming in the hub (set GATEWAY=http with a torrent engine) or connect'
          + ' a debrid account, then try again.',
        magnet: out.url,
        tried,
        alternatives: listAlternatives(candidates, source, kept.title, ep),
      } };
    }
    log('PLAY WARMING', identity, labelOf(source), String(out.url).slice(0, 42));
    return {
      status: 503,
      body: {
        identity, title: kept.title || null, tried,
        error: 'no copy of this is ready to stream from the hub yet',
        warming: true, retryable: true, retryAfterMs: PLAY_RETRY_AFTER_MS,
        magnet: out.url,
        alternatives: listAlternatives(candidates, source, kept.title, ep),
      },
    };
  }
  // Buffer the film, then start it. A paid service starts instantly because the file already sits on a
  // fast server; the free version of that is to pull a window of the copy into this box's RAM *before*
  // the first frame is promised, and to tell the screen how much of the film that bought. The Play press
  // has already been reading this copy to measure it, so on a warm one this waits for nothing at all.
  if (out.mode === 'gateway' && out.torrent && readahead.cfg().on) {
    const bufWho = { hash: out.torrent.hash, fileId: out.torrent.fileId };
    const buf = readahead.get(bufWho);
    if (buf) {
      // Enough to prove the copy is moving, not a six-second wait in front of a black screen. The
      // cushion keeps filling while the player reads it, so the rest of the pre-roll is free.
      // The look is as long as the evidence about this swarm justifies, never longer than what the press
      // has left: one live seat waited on for 4 s plays; six seats waited on for 1.3 s each spin.
      // A rate this press measured outranks a peer count some shelf stated. On the household hub
      // (TorrServer at :8090, imdb:tt7526136, 2026-11-15) the chosen copy came back `PLAY RATE MEASURED
      // mbps=0.5 need=3.0 over=4080ms`, and because its row stated thousands of seeders the live look
      // then spent 3505 ms collecting 2.3 MB it already had — the press answered 9.1 s after the button,
      // and the copy starved in front of the viewer regardless. A stated swarm says bytes are *possible*;
      // a measurement says what this pipe is actually doing, and patience belongs with the second.
      const liveSeat = gateway.MODE === 'http' &&
        (heldNow(source) || Number(seedersOf(source)) >= PLAY_LIVE_SEEDERS);
      const need = ranking.estimateMbps(source, kept);
      const measured = Number(out.measuredMbps);
      const starving = Number.isFinite(measured) && Number.isFinite(Number(need)) && Number(need) > 0 &&
        measured < Number(need) * GATEWAY_FIT;
      const lookMs = liveSeat && !starving ? PLAY_PREROLL_LIVE_MS : PLAY_PREROLL_MS;
      // The opening can already cover enough playback time below preBuffer's 8 MiB floor.
      const bufferedOpening = out.cached && !!openingBuffer(bufWho, source);
      const leftMs = bufferedOpening ? 0 : Math.max(0, Math.min(lookMs, deadline - Date.now() - 400));
      const preAt = Date.now();
      const pb = await readahead.preBuffer(buf, { budgetMs: leftMs });
      clock.mark('prebuffer', Date.now() - preAt);
      out.prebuffer = {
        ms: pb.ms,
        bytes: Math.round(pb.bytes || 0),
        sec: pb.sec,
        neededSec: readahead.cfg().preSec,
        neededMbps: need == null ? null : Number(need.toFixed(2)),
        complete: !!pb.complete,
      };
      log('PLAY PREBUFFER', identity, labelOf(source),
        'MB=' + pb.MB, 'sec=' + (pb.sec == null ? '?' : pb.sec), 'ms=' + pb.ms,
        'complete=' + pb.complete, 'targetMB=' + (pb.targetMB == null ? '?' : pb.targetMB),
        // Which evidence sized this wait, so a press can be argued about instead of guessed at.
        'lookMs=' + leftMs, 'evidence=' + (
          bufferedOpening ? 'buffered-opening'
            : starving ? 'measured-' + measured + 'Mbps-below-' + (need == null ? '?' : need.toFixed(2))
            : liveSeat ? 'swarm-live' : 'unproven'));
      // A gateway link that produced no byte at all is not a stream yet, however honest the ranking was
      // about its peers. Answer "preparing" and leave the reader open; the client asks again a beat later
      // and finds the head already in RAM. A 200 here is what produced "This copy has not started moving
      // yet" on the TV after a twelve-second wait.
      const bufferedHead = bufferedOpening && pb.bytes > 0 && !!openingBuffer(bufWho, source) && !buf.givenUp && !buf.starved;
      if (!pb.complete && !bufferedHead && !(Number(out.measuredBytes) > 0) && out.warming !== false) {
        // A strike is a claim about the copy — "this host has handed us nothing" — so only an absence of
        // bytes of ANY kind earns one. Two things used to say louder than that absence:
        //   · The target. It was derived from the copy's own bitrate estimate, and on a copy with no known
        //     duration that guess is ~0.04 Mbps — a 75 KB cushion printed as `targetMB=0`, judged one
        //     millisecond after the wait began. Presses were counted against a number that meant nothing.
        //   · Which read this press happened to open. Under load (three hubs and two fixture engines alive
        //     at once) the pre-roll's own read lost every race for six presses while the same viewer pulled
        //     262 KB proxy reads of the same file in 5 ms each. Both readings say the same thing about the
        //     copy: it is answering. Bytes in the cushion, or any byte this copy has ever put on the wire,
        //     clear the count; a genuinely silent copy still accumulates them and still gets buried.
        const strikes = (Number(pb.bytes) > 0 || buf.everBytes) ? (clearNoByte(bufWho), 0) : noteNoByte(bufWho, pb.ms);
        // The first byte has been measured arriving seventeen seconds after an open read began.
        // Require both elapsed time and multiple samples before asking the viewer to try another copy.
        const firstMiss = noByte.get(noByteKey(bufWho))?.since;
        if (strikes >= PLAY_NOBYTE_TRIES && !buf.everBytes
          && firstMiss != null && Date.now() - firstMiss >= PLAY_SWARM_STARTUP_MS) {
          gateway.noteCold(out.torrent.hash, pb.ms, 'not one byte in ' + strikes + ' presses of an open read');
          log('PLAY COPY SILENT', identity, labelOf(source), 'presses=' + strikes, 'ms=' + pb.ms,
            'the hub has had this copy open and never received a byte of it');
          return {
            status: 404,
            body: {
              identity, title: kept.title || null, tried,
              error: 'this copy has not handed the hub a single byte, ' + strikes + ' presses in a row',
              detail: 'This copy has not sent the hub one byte, ' + strikes
                + ' presses in a row, while the hub was reading it. Another copy of this title is likelier to play.',
              silent: true, strikes,
              alternatives: listAlternatives(candidates, source, kept.title, ep),
            },
          };
        }
        log('PLAY WARMING', identity, labelOf(source), 'prebuffer incomplete, no measured byte',
          'presses=' + strikes);
        return {
          status: 503,
          body: {
            identity, title: kept.title || null, tried,
            error: 'this copy is still being prepared',
            picked: { id: source?.id, label: source?.label },
            warming: true, retryable: true, retryAfterMs: PLAY_RETRY_AFTER_MS,
            alternatives: listAlternatives(candidates, source, kept.title, ep),
          },
        };
      }
      // A byte is a byte: the copy is answering, so the count that would have condemned it starts over.
      if (Number(pb.bytes) > 0 || Number(out.measuredBytes) > 0) clearNoByte(bufWho);
    }
  }

  if (hubRelative) {
    // Already a hub route. Keep the relative form for callers that want it, and hand the player an
    // absolute one: this is what makes a file on the hub's own disk play at all.
    out.proxiedUrl = out.url;
    out.url = hubOrigin + out.url;
    out.proxied = true;
  } else if (/^https?:\/\//i.test(out.url)) {
    const h = Object.entries(out.headers || {}).map(([k, v]) => k + ':' + v).join('||');
    // The proxy opens this address *from the hub*, so it must be the address the hub configured, not the
    // one we would hand a client. Measured on an emulator against a TorrServer sharing the hub's box: the
    // client-facing rewrite turned the loopback engine into http://10.0.2.2:8090, keep-warm streamed
    // 262144 bytes through the real address, and the byte path the player then used spent 30 s being
    // refused by an address that exists only inside the emulator (`PROXY FAIL cause=upstream-refused`).
    // Two sides of one copy disagreed about where the engine lives; this is the line where they split.
    const gwRef = out.torrent || out;
    const proxyTarget = (out.mode === 'gateway'
      && typeof gwRef.hash === 'string' && gwRef.hash
      && gwRef.fileId !== undefined && gwRef.fileId !== null)
      ? gateway.enginePlayUrl(gwRef.hash, gwRef.fileId)
      : out.url;
    // The packet cache serves a gateway copy the same way the cushion serves an internet copy: one
    // token, and every ranked backup feeding checksummed chunks into the stream the screen reads. Only
    // when the file is already named and the engine is in http mode; anything else keeps the proxy
    // address below untouched.
    const seg = (out.mode === 'gateway' && typeof gwRef.hash === 'string' && gwRef.hash
      && gwRef.fileId !== undefined && gwRef.fileId !== null) ? segcache() : null;
    let segWrapped = false;
    if (seg) {
      try {
        const alts = await bufferAlternatives(candidates, source, identity, ep, kept.streamId);
        // build 96 loop: a resume press asks the engine for bytes far into the file while its piece
        // order still guesses the head matters most — which is why every cold resume starved while the
        // same title opened from zero in seconds. The built-in engine already speaks `enginefs-prio`
        // (a per-request fetch priority) and nobody was sending it; a resume press lifts the chosen
        // copy's fetches so the swarm warms the window the screen actually sits on.
        const resumePrio = Number.isFinite(Number(opts.positionMs)) && Number(opts.positionMs) > 30_000
          ? { 'enginefs-prio': '90' } : {};
        const tok = mintBuffer({
          url: proxyTarget, headers: resumePrio, need: out.neededMbps,
          alts, hash: gwRef.hash, fileId: gwRef.fileId, fileSize: gwRef.fileSize,
          label: labelOf(source), quality: qualitySeat(source), annotation: annotationOf(out),
          // The press's own playhead, so the packet cache fetches the window the screen sits on first.
          // Best-known length leads: this copy's VOD input or probe if present, else the title's cached
          // guess - and settleBufferDuration corrects the session the moment the final answer states a
          // different one, re-anchoring the window instead of stranding it on the wrong cut.
          positionMs: opts.positionMs,
          durationMs: Number(vodInput && vodInput.durationMs)
            || Number(source && source.probe && source.probe.durationMs)
            || Number(source && source.durationMs) || Number(kept.durationMs) || undefined,
        });
        out.proxiedUrl = '/app/v1/buffer?t=' + tok
          + (Number.isFinite(out.neededMbps) ? '&need=' + out.neededMbps : '');
        segWrapped = true;
        log('SEGS PLAY HANDOFF', identity, labelOf(source), 't=' + tok,
          'fileId=' + gwRef.fileId, 'alts=' + alts.length);
      } catch (e) {
        log('SEGS GATEWAY WRAP FAIL', String(e && e.message || e), 'keeping the proxy address');
      }
    }
    if (!segWrapped) {
      out.proxiedUrl = '/app/v1/proxy?u=' + encodeURIComponent(proxyTarget)
        + (h ? '&h=' + encodeURIComponent(h) : '')
        // What this copy has to sustain, carried on the address the player will use, so a reconnect an
        // hour later still knows what "slow" is supposed to mean for this file.
        + (out.mode === 'gateway' && Number.isFinite(out.neededMbps) ? '&need=' + out.neededMbps : '');
    }
    // A torrent is served through the hub, not straight from the engine, for two reasons measured on
    // this TV: (1) a cold copy answers slowly and the player's own HTTP timeout kills the connection
    // while the first bytes are still arriving, and the hub can wait far longer than a TV can; (2) every
    // extra reader on one torrent — the player, a retry, the hub's own read-ahead — makes the engine's
    // single sequential reader jump backwards. One reader, the hub, is the difference between a film and
    // an error. The engine port also stops needing to be reachable from every device in the house.
    if (out.mode === 'gateway' && opts.clientOrigin) {
      out.url = opts.clientOrigin + out.proxiedUrl;
      out.proxied = true;
    }
  }
  // ---- container: which wrapper the copy is handed over in ----------------------------------------
  //
  // `any` (the default, and what the installed TV app sends) is the copy's own container with its packets
  // untouched: the only way an E-AC3 or DTS bitstream reaches a receiver intact, and the reason the TV
  // path never goes near a re-wrap. `mp4` is the browser's answer — the same video packets re-wrapped as
  // fragmented MP4 by core/remux.js, audio copied when MP4 can carry it and AAC only when it cannot.
  // `hls` is the optional playlist for players that want segments.
  //
  // When the chosen copy's video codec is not decodable on this screen, the picker below forces
  // `container = mp4` and the hub re-encodes video to H.264 in core/remux.js (`-c:v libx264`) instead of
  // copying packets. This box has an i5-8500T and no GPU; a 1080p24 re-encode is a fallback, not the
  // default — screens that can decode the codec still get `-c:v copy`.
  out.container = out.mode === 'hls-source' ? 'hls' : container;
  const tubeProgressive = source._addon === 'kids-yt' && out.progressiveMp4 === true;
  out.remuxed = false;
  const localHub = SCHEME + '://127.0.0.1:' + PORT;
  const vodUrl = vodInput ? localHub + vodInput.path : null;
  // The app hands this straight to DefaultHttpDataSource. An empty object is an answer, not an
  // omission: a torrent needs no headers, and the field being *present* is what lets one client code
  // path serve every mode.
  out.headers = out.headers || {};

  // The tracks of the copy actually chosen. At play time this is a cache read, or at most the remainder
  // of a probe that was already running from the title page — never a new ffprobe, and never more than
  // the time the play budget has left. A non-torrent copy has no hash but may still hold several audio
  // tracks; when the ladder is asked for, one short probe of its URL supplies the languages and the true
  // picture height, so the ladder neither drops a language nor upscales a small file.
  const playHash = out.torrent && out.torrent.hash;
  // A copy handed to the viewer's own engine was never opened here, so this box has no probe of it to
  // read and no business starting one: ffprobe against a gateway that is switched off spends the press's
  // last seconds hearing nothing. The languages the addon stated on the row are the honest answer.
  const clientHanded = out.mode === CLIENT_TORRENT_MODE;
  const adaptiveWanted = !tubeProgressive && opts.ladder === true && !tierReal && !explicit
    && (settings.get().adaptive || {}).enabled === true
    && (settings.get().adaptive || {}).transcode !== false
    && out.kind !== 'hls' && !out.remuxed && !out.audioMix && !clientHanded;
  const tracks = playHash && !clientHanded
    ? await clock.time('picture', () => media.tracksFor(out.torrent.hash, out.torrent.fileId,
      container === 'mp4' ? gateway.enginePlayUrl(out.torrent.hash, out.torrent.fileId) : null,
      { waitMs: Math.max(0, Math.min(1200, deadline - Date.now())) }))
    : null;
  const pictureUrl = vodInput && !vodInput.alternateAudio && (prefAudio.length || opts.audio || opts.audioMix?.language)
    ? localHub + vodInput.probePath : (adaptiveWanted && /^https?:\/\//i.test(out.url) ? out.url : null);
  const probed = !tracks && pictureUrl
    ? await clock.time('picture', () => media.probeUrl(pictureUrl, {
      timeoutMs: Math.max(600, Math.min(vodUrl ? 1700 : 3000, deadline - Date.now() - 300)),
    })) : null;
  const browserFormat = container === 'mp4'
    ? browserVideoFormat(localInput || out.url, out.probe || source.probe) : '';
  const gatewayAvi = (container === 'any' || container === 'mp4') && out.mode === 'gateway'
    && /\.avi$/i.test(String(out.torrent?.fileName || '')) && remux.status().binFound;
  const legacyVideo = ['ts', 'm2ts', 'avi', 'wmv'].includes(browserFormat);
  const needsBrowserContainer = legacyVideo || browserFormat === 'mkv' || browserFormat === 'mov';
  const canRemux = container === 'mp4' && remux.status().binFound;
  const localPicture = canRemux && localInput && needsBrowserContainer && await clock.time('local picture', async () => {
    const { real, stat } = await resolveLocalMediaPath(localInput);
    const format = real && remux.localVideoFormat(real);
    return format ? media.probeLocal(real, stat, format, {
      timeoutMs: Math.max(250, Math.min(1200, deadline - Date.now())),
    }) : null;
  });
  const picture = tracks || probed || localPicture || (vodInput?.alternateAudio
    ? { audioTracks: vodInput.alternateAudio } : null);
  const pictureHeight = picture && picture.video && Number(picture.video.height) > 0
    ? Number(picture.video.height) : null;
  // Copies, not the cache's own objects: the TV needs absolute subtitle URLs and the browser needs the
  // relative ones, and both read the same cached entry.
  // The codec the picture is in, so the player can say "this browser cannot draw H.265" instead of
  // serving a black screen with sound. Entries written before the probe recorded video have nothing to
  // report, and are left unknown rather than guessed at.
  out.videoCodec = (picture && picture.video && picture.video.codec)
    || (tubeProgressive && out.videoCodec) || source.videoCodec || null;
  // A cold gateway file can begin delivering before its track probe finishes. Older episodes may
  // contain MPEG-2 video that fits in MP4 but cannot play in the browser. Give a browser that
  // advertises H.264 a compatible first stream and let the background probe inform later starts.
  const unknownBrowserCodec = canRemux && out.mode === 'gateway' && !out.videoCodec
    && decodable.includes('h264');
  if (unknownBrowserCodec) {
    out.needsTranscode = true;
    extraWhy.push('video codec still being checked — transcoding to H.264 for this browser');
  } else if (gatewayAvi || (out.videoCodec && ((decodable.length && !decodable.includes(ranking.codecFamily(out.videoCodec)))
      || (legacyVideo && !decodable.length && ranking.codecFamily(out.videoCodec) !== 'h264')))) {
    // This screen cannot draw the copy's native video codec. Rather than refusing, transcode it:
    // force the mp4 container so ffmpeg can re-encode to H.264 while the player still gets one
    // seekable address. The actual `-c:v libx264` happens in core/remux.js when `tc=1`.
    out.needsTranscode = !gatewayAvi || ranking.codecFamily(out.videoCodec) !== 'h264';
    if (container === 'any') {
      container = 'mp4';
      out.container = 'mp4';
    }
    extraWhy.push(gatewayAvi ? 'AVI copied into MP4 for this player'
      : 'this device cannot decode ' + ranking.codecFamily(out.videoCodec) + ' — transcoding to H.264 so it can play');
  }
  // The picture probe is the best truth, but it is not always there: a cold torrent's header read
  // runs out of the play budget, and the addon's own track list is then the only fact about the copy
  // being served. Dropping it left the player with no audio language at all, so the packager's
  // default (usually English) won and a Hindi profile saw no Hindi in the Audio menu — even when the
  // chosen file stated it. For a native pass-through (container "any") the addon's stream indices are
  // the very indices media3 addresses, so its list is safe to hand over.
  const sourceTracks = (container === 'any' && Array.isArray(source.audioTracks))
    ? source.audioTracks : [];
  out.audioTracks = ((picture && picture.audioTracks) || sourceTracks).map((t) => ({ ...t }));

  out.subtitleTracks = ((picture && picture.subtitleTracks) || []).map((t) => {
    const c = { ...t };
    // A browser is same-origin with the hub, so the relative path the cache stores is enough; a TV is
    // not, and a subtitle URL it can open has to name this hub.
    if (c.url && opts.clientOrigin && !/^https?:/i.test(c.url)) c.url = opts.clientOrigin + c.url;
    return c;
  });
  const wantAudio = remux.streamIndex(opts.audio, 'a');
  const wantSub = remux.streamIndex(opts.sub, 's');
  const byIndex = (list, prefix, idx) => (idx == null ? null : list.find((t) => t.id === prefix + ':' + idx)) || null;
  const byLanguage = (list, raw) => (typeof raw === 'string' && /^[a-z]{2,3}$/i.test(raw) && !/^\d+$/.test(raw)
    ? list.find((t) => media.langOf(t.language) === media.langOf(raw)) : null) || null;
  // The household's codes and the file's codes are not always spelled alike, so both sides go through the
  // same normalizer this hub uses for every other language claim it makes. `prefAudio` was resolved with
  // the profile before ranking, so the audio picker and the donor search use the same order.
  // Preference order, not set membership: a profile that asked for Hindi then English must start in
  // Hindi even when the file happens to list English first and flags it as the container default.
  const byPref = prefAudio
    .map((lang) => out.audioTracks.find((t) => media.langOf(t.language) === lang))
    .find(Boolean) || null;
  let chosenAudio = byIndex(out.audioTracks, 'a', wantAudio) || byLanguage(out.audioTracks, opts.audio)
    // Nothing asked for: name the track the hub would recommend. The profile's own language order comes
    // first, and only then whatever flag the packager stamped on the file — measured on a torrent whose
    // Italian track carries the container's default bit while its English one sits second, and honouring
    // the file over the household played a Hindi-first viewer an Italian film. The native player takes
    // this as its starting selection, so a Hindi copy starts in Hindi without the viewer knowing the word
    // "audio" exists.
    || byPref
    || out.audioTracks.find((t) => t.default)
    || out.audioTracks[0] || null;
  out.selectedAudio = chosenAudio ? chosenAudio.id : null;
  const chosenSub = byIndex(out.subtitleTracks, 's', wantSub) || byLanguage(out.subtitleTracks, opts.sub);
  // A subtitle nobody asked for is not a subtitle to burn in: the browser starts with them off and the
  // native player keeps its own default.
  out.selectedSub = chosenSub ? chosenSub.id : null;

  // ---- separate audio donor ---------------------------------------------------------------
  //
  // A picture and its audio do not have to come from the same copy. If the chosen video copy does not
  // state the household's language, the hub looks for an audio-only row, or another copy whose file
  // states that track, and re-wraps the picture with the donor's audio as a second input. The donor is
  // never the primary video source; it is an input to remux, not a replacement for the picture.
  const mixOpt = opts.audioMix && typeof opts.audioMix === 'object' ? opts.audioMix : null;
  const mixRequested = !tubeProgressive && opts.audioMix !== false && !(mixOpt && mixOpt.enabled === false);
  let desiredLang = null;
  if (mixRequested) {
    if (mixOpt && mixOpt.language) desiredLang = media.langOf(mixOpt.language);
    else if (typeof opts.audio === 'string' && !/^a:?\d+$/i.test(opts.audio)) desiredLang = media.langOf(opts.audio);
    else if (opts.audio == null && prefAudio.length) desiredLang = prefAudio[0];
    else if (chosenAudio) desiredLang = media.langOf(chosenAudio.language);
  }
  const primaryHas = desiredLang ? hasAudioLanguage(source, desiredLang) : false;
  const forcedMix = !!(mixOpt && mixOpt.force === true);
  // A hand pick says "give me this language even if the filename only claims it". It does not mean
  // "replace the track this file already carries". So measure the picture before honouring it: several
  // of this household's 1080p copies ship BOTH Hindi and English, and the old code re-muxed a donor
  // over the file's own Hindi track — the viewer pressed "Hindi", ffmpeg started a fresh read of a
  // 666 MB file, and the sound changed (if at all) many seconds later. A track in the picture is both
  // the better answer and the instant one.
  let pictureProbe = null;
  // ffmpeg and the header probe should read the bytes this box is already paying for, not a fresh
  // connection to a host that rationes them. On a direct internet copy that address is this hub's own
  // cushion: several ranged reads, the head of the file in RAM, cut reads retried by the hub. The probe
  // below and the remux further down both read it, so one fill serves both.
  let engineUrl = vodUrl || out.url;
  let engineHeadersIn = out.headers;
  if (desiredLang && mixRequested && !vodUrl && out.mode !== 'gateway' && readahead.cfg().direct
      && /^https?:\/\//i.test(String(out.url || ''))) {
    const buf = readahead.acquire({ url: out.url, headers: out.headers || {} });
    if (buf) {
      const tok = mintBuffer({
        url: out.url, headers: out.headers, need: out.neededMbps,
        positionMs: opts.positionMs,
        durationMs: Number(vodInput && vodInput.durationMs)
          || Number(source && source.probe && source.probe.durationMs)
          || Number(source && source.durationMs) || Number(kept.durationMs) || undefined,
      });
      const base = opts.clientOrigin || ('http://127.0.0.1:' + PORT);
      engineUrl = base + '/app/v1/buffer?t=' + tok
        + (Number.isFinite(out.neededMbps) ? '&need=' + out.neededMbps : '');
      // The cushion carries the origin's signed link and Referer on the hub side; nothing downstream
      // should send its own copy of them back to the hub.
      engineHeadersIn = {};
      // Pull the bytes ffmpeg will read while the /play request is still open. It parses the container
      // from byte 0 and then jumps to the playhead, so warm both ends: the head is always wanted, and
      // the playhead is where the film is. ffmpeg would otherwise fetch each of them itself at the front
      // of a 25 s first-byte budget, and on a host that rationes reads that wait is the difference
      // between switching language in a second and the viewer giving up.
      const bufAt = Date.now();
      const head = await readahead.preBuffer(buf, {
        bytes: 8, sec: readahead.cfg().preSec, budgetMs: Math.max(500, Math.min(1500, deadline - Date.now())),
      });
      const size = Number(source && source.sizeBytes) || 0;
      const durMs = Number(vodInput && vodInput.durationMs)
        || Number(source && source.probe && source.probe.durationMs)
        || Number(source && source.durationMs) || Number(kept.durationMs) || 0;
      const at = size && durMs
        ? Math.floor(size * (Math.max(0, Number(opts.positionMs) || 0) / durMs)) : 0;
      const warm = at > 0 ? await readahead.sustain(buf, {
        at,
        needMbps: Number.isFinite(out.neededMbps) ? out.neededMbps : 0,
        budgetMs: Math.max(500, Math.min(2000, deadline - Date.now())),
      }) : head;
      clock.mark('prebuffer', Date.now() - bufAt);
      log('REMUX INPUT CUSHIONED', identity, labelOf(source), 't=' + tok, 'at=' + at,
        'headMB=' + (head && head.MB != null ? head.MB : '?'),
        'mbps=' + (warm && Number.isFinite(warm.mbps) ? warm.mbps.toFixed(1) : '?'),
        'heldMB=' + Math.round(buf.held() / 1048576));
    }
  }
  if (desiredLang && mixRequested && !vodUrl && !hasAudioTrack(source, desiredLang)
      && /^https?:\/\//i.test(String(engineUrl || '')) && deadline - Date.now() > 1200) {
    // The same copy probed twice in one evening is a toll paid for nothing: keep the answer per copy and
    // replay it. A miss walks as before; only a fresh copy identity ever pays the probe again.
    // The seat id is the one string that names this exact copy across every walk - addons rarely carry a
    // plain hash field down here - so the probe answer hangs off it, with a hash:file shape as fallback.
    const ppKey = source && source.id != null ? 'id:' + String(source.id)
      : (source && (source.hash || source.infoHash) != null && source.fileId != null
        ? String(source.hash || source.infoHash) + ':' + String(source.fileId) : '');
    let ppHit = ppKey ? pictureProbeMemo.get(ppKey) : null;
    if (ppHit && Date.now() - ppHit.at > (ppHit.probe ? PICTURE_PROBE_MEMO_MS : PICTURE_PROBE_FAIL_MEMO_MS)) {
      pictureProbeMemo.delete(ppKey); ppHit = null;
    }
    if (ppHit) {
      pictureProbe = ppHit.probe;
      clock.mark('audio-probe', 0);
      log('AUDIO PICTURE PROBE REPLAYED', identity, labelOf(source),
        'age=' + Math.round((Date.now() - ppHit.at) / 1000) + 's', ppHit.probe ? 'hit=track' : 'hit=fail');
    } else {
      const audioProbeAt = Date.now();
      pictureProbe = await media.probeUrl(engineUrl, {
        timeoutMs: Math.max(700, Math.min(2000, deadline - Date.now() - 400)),
      });
      clock.mark('audio-probe', Date.now() - audioProbeAt);
      if (!pictureProbe) {
        log('AUDIO PICTURE PROBE FAIL', identity, labelOf(source), String(out.url).slice(0, 70));
      }
      if (pictureProbe && Array.isArray(pictureProbe.audioTracks) && pictureProbe.audioTracks.length) {
        out.audioTracks = pictureProbe.audioTracks.map((t) => ({ ...t }));
        out.probe = Object.assign({}, out.probe || {}, {
          durationMs: pictureProbe.durationMs || null,
          sizeBytes: pictureProbe.sizeBytes || null,
        });
        log('AUDIO PICTURE PROBED', identity, labelOf(source),
          pictureProbe.audioTracks.map((t) => (t.language || '?') + '@' + t.id).join(','),
          'memoKey=' + (ppKey ? ppKey.slice(0, 16) : '-'));
      }
      if (ppKey) {
        pictureProbeMemo.set(ppKey, { at: Date.now(), probe: pictureProbe || null });
        while (pictureProbeMemo.size > PICTURE_PROBE_MEMO_MAX) {
          pictureProbeMemo.delete(pictureProbeMemo.keys().next().value);
        }
      }
    }
  }
  const pictureHasTrack = desiredLang ? hasAudioTrack(source, desiredLang) || hasAudioTrack(picture, desiredLang)
    || hasAudioTrack(pictureProbe, desiredLang) : false;
  let donor = null;
  // A donor mix is ffmpeg over bytes, so the search only makes sense on a box that has ffmpeg. Without
  // it the picker would promise a pairing (`audioMix` in the answer, `mixedAudio` on the stream) that the
  // serve path then cannot deliver, which is worse than refusing: the viewer sees two languages arriving
  // and hears one. Refusing here also routes the answer to the `no-mix-binary` reason below, which blames
  // this box instead of the shelf.
  const canMix = remux.status().binFound === true;
  // The picture's own runtime, needed again by the mix metadata after the donor block closes.
  let pictureMs = 0;
  if (pictureHasTrack) {
    // Nothing to mix: the picture copy IS the language the viewer asked for. Select it as a track.
    const own = (out.audioTracks || []).find((t) => media.langOf(t.language) === desiredLang);
    if (own) {
      out.selectedAudio = own.id;
      chosenAudio = own;
      extraWhy.push('audio: this copy carries ' + (ranking.LANG_NAMES[desiredLang] || desiredLang)
        + ' itself, so its own track was selected — no donor, no re-mux');
    }
  }
  if (canMix && desiredLang && mixRequested && !pictureHasTrack && (forcedMix || !primaryHas)
    && !clientHanded) {
    // A donor mix is ffmpeg over bytes. The hub never holds the bytes of a copy it handed to the
    // viewer's own engine, so promising a language here would mean fetching the whole torrent through
    // this box to change its sound — the answer is to say which language the chosen copy lacks and let
    // the Audio menu pick a copy that carries it.
    const donorPool = (allExcluded ? sources : pool).filter((s) => s !== source && !isExcluded(s, skip));
    let list = donorPool.filter((s) =>
      audioEvidence(s, desiredLang).fromTracks || audioEvidence(s, desiredLang).fromClaims);
    if (!list.length) {
      // A missing mix with nothing said about it is the hardest thing to diagnose afterwards: the copy
      // list the picker shows is a trimmed one, so "no donor" usually means "no donor was ever kept".
      log('AUDIO DONOR NONE', identity, desiredLang,
        'copies=' + donorPool.length,
        'byName=' + donorPool.filter((s) => audioEvidence(s, desiredLang).fromClaims).length,
        'byTrack=' + donorPool.filter((s) => audioEvidence(s, desiredLang).fromTracks).length);
    }
    if (mixOpt && mixOpt.source) {
      const want = mixOpt.source;
      list = list.filter((s) => String(s.id) === String(want) || s.label === want
        || (s._addon && (s._addon === want || s.provider === want)));
    }
    // build 95: "no donor" usually means "no donor ever kept an evidence field" — labels that state no
    // language and rows nobody probed yet. When the evidence pool is empty, probe the unlisted http copies
    // as a last resort inside the same deadline: a real Hindi track found here starts the mix instead of
    // refusing the viewer's choice. Torrents stay out — they need the swarm first and this press is
    // already late on time.
    if (!list.length) {
      list = donorPool.filter((s) => s.kind !== 'torrent');
    }
    // A donor that needs no swarm is first, and a track the file itself states beats a filename claim.
    list.sort((a, b) => {
      const pa = (a.audioOnly ? 0 : 2) + (audioEvidence(a, desiredLang).fromTracks ? 0 : 1)
        + (a.kind === 'torrent' ? 1 : 0);
      const pb = (b.audioOnly ? 0 : 2) + (audioEvidence(b, desiredLang).fromTracks ? 0 : 1)
        + (b.kind === 'torrent' ? 1 : 0);
      return pa - pb;
    });
    // The file we picked is the picture whose length matters; a title's runtime is a fallback for a
    // movie only. A series' `kept.durationMs` is the show, not the episode, and comparing an episode
    // donor against it would refuse every valid series mix.
    const fileMs = Number(source.durationMs) || Number(source.probe && source.probe.durationMs)
      || Number(out.probe && out.probe.durationMs) || 0;
    pictureMs = fileMs || ((type === 'movie' || kept.type === 'movie')
      ? (Number(kept.durationMs) || 0) : 0);
    // A direct picture can be measured the same way as a donor: ffmpeg prints its duration from the
    // header. This is what makes the fit check work for a series episode (where the title runtime is
    // the show, not the episode) without ever comparing an episode to that show runtime.
    if (!pictureMs && list.length && out && out.url && source.kind !== 'torrent'
        && /^https?:/i.test(out.url) && deadline - Date.now() > 1400) {
      const hit = donorPeek(out.url);
      const p = hit || await clock.time('audio',
        () => probeDonorUrl(out.url, out.headers || {}, 1200));
      if (p && Number(p.durationMs) > 0) pictureMs = Number(p.durationMs);
    }
    for (const cand of list.slice(0, 6)) {
      if (Date.now() >= deadline) break;
      const target = await clock.time('audio',
        () => resolveAudioDonor(cand, cand._streamId || kept.streamId || identity, opts, deadline,
          ep ? { season: ep.season, episode: ep.episode } : null));
      if (!target) continue;
      // A donor measured a different length than the film is a different cut; mapping it would play
      // the right language over the wrong scene, silently. Only a measured disagreement refuses —
      // an unreadable header is no opinion.
      const filmMs = pictureMs;
      const donorMs = Number(target.durationMs) || 0;
      if (filmMs > 0 && donorMs > 0 && Math.abs(donorMs - filmMs) > filmMs * DONOR_FIT_SLACK) {
        log('AUDIO DONOR SKIP', identity, (cand.label || cand.provider)
          + ': runs ' + Math.round(donorMs / 60000) + ' min against a '
          + Math.round(filmMs / 60000) + ' min picture');
        continue;
      }
      donor = { source: cand, target };
      break;
    }
  }
  // A pinned level that cannot carry the household's language and found no donor is the moment where a
  // hub is most tempted to move the picture down a band to get the sound. The owner ruled that out twice:
  // the chosen level is honoured absolutely, so what the answer must do instead is name why the pairing
  // failed. Without this field the viewer gets 1080p English and no way to tell "no Hindi exists" from
  // "this box cannot mix" from "the copy was handed to my own engine, which does not mix".
  if (desiredLang && !donor && !pictureHasTrack && mixRequested) {
    const blocked = remux.status().binFound !== true ? 'no-mix-binary'
      : clientHanded ? 'handed-to-device-engine'
        // The picture row claimed the language in its name but the file does not carry it, so the donor
        // search never ran at all unless the viewer forced the mix. Saying so beats a silent downgrade.
        : (primaryHas && !forcedMix) ? 'claimed-not-proven'
          : 'no-donor-for-that-language';
    if (clock.quality) clock.quality.mixBlocked = blocked;
    log('AUDIO MIX BLOCKED', identity,
      'lang=' + desiredLang, 'why=' + blocked,
      'picture=' + ((clock.quality && clock.quality.applied) || 'auto') + ' ' + labelOf(source),
      'band=' + (source.band || '?'));
    extraWhy.push('audio: ' + (ranking.LANG_NAMES[desiredLang] || desiredLang)
      + ' is not on this copy and could not be mixed in (' + blocked
      + ') — the picture stayed where you put it');
  }
  let audioUrl = null;
  let audioOrd = null;
  let audioPlan = null;
  if (donor) {
    audioUrl = donor.target.url;
    // Null means "we did not measure this donor's stream index": the remux then maps its first audio
    // stream. Coercing that to 0 would map stream 0 of a video copy, which is the picture, not audio.
    // Prefer the donor file's own probed tracks: they are the truth about what ffmpeg will open.
    const donorTracks = Array.isArray(donor.target.audioTracks) ? donor.target.audioTracks : null;
    audioOrd = donorTracks ? ordinalFromTracks(donorTracks, desiredLang) : audioOrdinal(donor.source, desiredLang);
    audioPlan = donorTracks
      ? (remux.planFor({ audioTracks: donorTracks }, audioOrd) === 'copy' ? 'copy' : 'aac')
      : audioPlanFor(donor.source, desiredLang);
    // A codec read from the donor's own header overrides the row's claim: MP4 may carry AAC or MP3
    // untouched, and re-encoding something that needed no re-encoding is a quality loss nobody asked for.
    if (donor.target.audioCodec) {
      audioPlan = ['aac', 'mp3'].includes(donor.target.audioCodec) ? 'copy' : 'aac';
    }
    const track = {
      id: 'a:1',
      language: desiredLang,
      title: donor.source.label || donor.source.provider || 'audio donor',
      codec: null,
      default: true,
      kind: 'audio-mix',
    };
    // The remux output has one audio track, the donor, so the list the player sees is that output,
    // not the primary copy's original tracks.
    out.audioTracks = [track];
    out.selectedAudio = 'a:1';
    out.audioMix = {
      language: desiredLang,
      languageName: ranking.LANG_NAMES[desiredLang] || desiredLang,
      source: donor.source.label || donor.source.provider || null,
      provider: donor.source.provider || null,
      addon: donor.source._addon || null,
      confirmed: audioEvidence(donor.source, desiredLang).fromTracks,
      claimed: audioEvidence(donor.source, desiredLang).fromClaims,
      audioTrack: 'a:1',
      plan: audioPlan,
      // What the hub measured about the donor file itself: its length, and the drift against the
      // picture it was accepted for. Null means the header was never readable.
      donorDurationMs: donor.target.durationMs || null,
      driftMs: (donor.target.durationMs && pictureMs)
        ? donor.target.durationMs - pictureMs : null,
    };
    // The same facts on the quality answer, because a pinned press that borrows its sound is exactly the
    // case where "did it drop my resolution?" is the question. `band` is what the donor row draws, never a
    // guess from its label; `confirmed` says whether the language was measured in the file or claimed by
    // its name, which is the difference between "this plays Hindi" and "someone called a file Hindi".
    if (clock.quality) {
      clock.quality.mixedFrom = {
        band: donor.source.band || qualityCore.bandOf(donor.source),
        label: donor.source.label || donor.source.provider || null,
        language: desiredLang,
        plan: audioPlan,
        confirmed: audioEvidence(donor.source, desiredLang).fromTracks,
      };
    }
    log('AUDIO MIX', identity,
      'picture=' + ((clock.quality && clock.quality.applied) || 'auto') + ' ' + labelOf(source),
      'sound=' + (donor.source.band || '?') + ' ' + (donor.source.label || donor.source.provider || '?'),
      'lang=' + desiredLang, 'plan=' + audioPlan,
      'proven=' + (audioEvidence(donor.source, desiredLang).fromTracks ? 'track' : 'name'));
    extraWhy.push('audio: mixed ' + (ranking.LANG_NAMES[desiredLang] || desiredLang)
      + ' from ' + (donor.source.label || donor.source.provider || 'a donor')
      + ' while keeping the picture copy');
  }

  // Every language this title can actually offer, not just the one track the chosen file happens
  // to carry. A mixed output replaces the file's audio with one donor; this list is what lets the
  // Quality/Audio menu ask for another language without changing the picture copy.
  const audioOptions = [];
  // Two keys, because the two kinds answer different questions. A "track" row is a stream inside
  // the copy on screen and a language can hold several of them (the Bluey copy carries AC3 5.1 and
  // AAC 2.0, both English) — keying those by language hid the AAC one, so a panel that refuses AC3
  // was offered the very track it had already failed on. A "mix" row is a donor language the hub
  // can remux, and there is only ever one of those per language.
  const optionByKey = new Map();
  const optionScore = (o) => (o.kind === 'track' ? 4 : 0) + (o.confirmed ? 2 : 0)
    + (o.provider !== 'torrent' ? 1 : 0);
  const addAudioOption = (raw, kind, sourceLabel, confirmed, trackId, codec, channels) => {
    const lang = media.langOf(raw);
    if (!lang || lang === 'und' || lang === 'mis') return;
    const key = kind === 'track' ? 't:' + (trackId || lang) : 'm:' + lang;
    const next = {
      id: (kind === 'track' && trackId ? trackId : 'mix:' + lang),
      language: lang,
      languageName: ranking.LANG_NAMES[lang] || lang,
      kind,
      source: sourceLabel || null,
      confirmed: confirmed === true,
      // What the stream is, so two rows in the same language read differently: "English · AC3 5.1"
      // next to "English · AAC 2.0". Without this the menu showed two identical English rows.
      codec: kind === 'track' ? (codec || null) : null,
      channels: kind === 'track' ? (channels || null) : null,
      title: kind === 'track'
        ? (ranking.LANG_NAMES[lang] || lang) + ' · in this copy'
        : (ranking.LANG_NAMES[lang] || lang) + (sourceLabel ? ' · from ' + sourceLabel : ''),
    };
    const before = optionByKey.get(key);
    if (!before || optionScore(next) > optionScore(before)) optionByKey.set(key, next);
  };
  const pickedLabel = (out.picked && out.picked.label) || source.label || null;
  // When a donor is active the output carries only that track; the picture's original language is
  // the "Original audio" toggle, not a second track in this list.
  for (const t of out.audioTracks || []) {
    // build 94: probes often stamp the ripping site's domain onto the track name ("www.Bolly4u.org").
    // That is provenance, not a name. Drop domain-shaped titles here so the language leads the row and
    // the domain never poses as the track's name in the audio menu; the provenance still rides on the
    // source label and the probe log, and a titled track that is not a domain is left untouched.
    const stamp = typeof t.title === 'string' ? t.title.trim() : '';
    if (stamp && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/.*)?$/i.test(stamp)) t.title = '';
    // A domain used as a prefix ("www.5MovieRulz.group - [DD+5.1 - ATMOS 448Kbps]") is the same
    // watermark with a codec tail attached. Strip the leading domain token and keep the real name.
    else if (stamp && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/\S*)?\s*[-–—·|]\s*(\S.*)$/i.test(stamp)) {
      t.title = stamp.replace(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/\S*)?\s*[-–—·|]\s*/i, '');
    }
    const mixed = t.kind === 'audio-mix';
    addAudioOption(t.language, mixed ? 'mix' : 'track',
      mixed ? (donor && donor.source.label) : pickedLabel, true, mixed ? null : t.id,
      mixed ? null : t.codec, mixed ? null : t.channels);
  }
  // The audio menu is a property of the TITLE, not of the copy the viewer happens to be watching.
  // Deriving it from the playable pool meant the language list changed with the resolution: a copy
  // switched to 4K hid the Hindi donor that only existed in a 480p file, and switching back brought
  // it again. Every copy of the title is a possible donor; `exclude` names failed pictures, not
  // failed audio tracks, so it does not apply here either.
  const donorCandidates = sources.filter((s) => s !== source);
  for (const cand of donorCandidates) {
    const provider = cand.kind === 'torrent' ? 'torrent' : (cand.provider || cand._addon || null);
    for (const t of (cand.audioTracks || [])) {
      addAudioOption(t.language, 'mix', cand.label || provider, true, null);
    }
    const claims = new Set([
      ...(Array.isArray(cand._langs) ? cand._langs : []),
      ...(Array.isArray(cand.audioLangs) ? cand.audioLangs : []),
      ...languageClaimsFromText((cand.probe && cand.probe.fileName) || cand.label || ''),
    ]);
    for (const l of claims) addAudioOption(l, 'mix', cand.label || provider, false, null);
  }
  // Deterministic order: the household's own languages first, then the rest alphabetically, so the
  // menu reads the same after every quality/source switch.
  const langRank = (o) => {
    const i = prefAudio.indexOf(media.langOf(o.language));
    return i < 0 ? 99 : i;
  };
  // A language the picture already carries is not a donor request. Keeping both a track row and a
  // "mix from another copy" row for English made the menu offer to replace a track with itself.
  const trackLangs = new Set([...optionByKey.values()]
    .filter((o) => o.kind === 'track').map((o) => o.language));
  out.audioOptions = [...optionByKey.values()]
    .filter((o) => o.kind === 'track' || !trackLangs.has(o.language))
    .sort((a, b) => langRank(a) - langRank(b)
      || (a.kind === 'track' ? 0 : 1) - (b.kind === 'track' ? 0 : 1)
      || String(a.languageName).localeCompare(String(b.languageName)))
    .slice(0, 12);

  // Progressive browser copies still need a playable wrapper and codec. Keep compatible HTTP
  // copies on the direct path and use the same remux pipeline as gateway copies for the rest.
  const gatewayCopy = out.mode === 'gateway' && out.torrent;
  const browserCopy = container === 'mp4' && !gatewayCopy && (!hubRelative || localInput)
    && out.kind !== 'hls' && canRemux
    && (out.needsTranscode || needsBrowserContainer || opts.seekUnindexed === true);
  // Media3's HLS MPEG-TS extractor exposes only the first PID of each codec. Remux an alternate
  // same-codec track so the TV decoder receives the language it has been asked to play.
  const firstOfCodec = chosenAudio && out.audioTracks.find((track) => track.codec === chosenAudio.codec);
  const nativeAlternate = nativeVodHls && vodInput?.format === 'ts' && !vodInput.alternateAudio
    && firstOfCodec !== chosenAudio;
  const vodRemux = !!vodUrl && remux.status().binFound
    && (!nativeVodHls || nativeAlternate || out.needsTranscode || donor);
  if (browserCopy && legacyVideo && !out.videoCodec) out.needsTranscode = true;
  const remuxNeeded = !!donor || browserCopy || vodRemux || (gatewayCopy
    && (out.container === 'mp4' || out.container === 'hls'));
  if (remuxNeeded) {
    if (donor && out.container === 'any') out.container = 'mp4';
    if (vodRemux) {
      out.container = 'mp4';
      out.kind = 'http';
      out.mode = 'hls-remux';
    }
    const engine = gatewayCopy
      ? gateway.enginePlayUrl(out.torrent.hash, out.torrent.fileId)
      : localInput || (browserCopy ? out.url : engineUrl);
    const engineHeaders = gatewayCopy || browserCopy ? out.headers : engineHeadersIn;
    const audioIdx = donor ? null
      : (wantAudio != null ? wantAudio
        : (chosenAudio ? Number(String(chosenAudio.id).slice(2)) : null));
    const explicitAudioPlan = browserCopy || vodRemux || gatewayAvi || (unknownBrowserCodec && !tracks?.ok);
    const plan = donor ? audioPlan : explicitAudioPlan ? 'aac'
      : remux.planFor(tracks, Number.isInteger(audioIdx) ? audioIdx : null);
    const common = {
      url: engine,
      audio: out.selectedAudio,
      sub: out.selectedSub,
      audioUrl,
      audioOrd,
      audioPlan: donor || explicitAudioPlan ? plan : undefined,
      tracks: picture,
      // For a direct copy there is no probe entry; carry the facts the remux needs to map a byte
      // range to a time so seeking does not restart the film.
      sizeBytes: (picture && picture.sizeBytes) || (source && source.sizeBytes) || 0,
      durationMs: vodInput?.durationMs || (picture && picture.durationMs) || Number(kept.durationMs) || 0,
      // A remux is a fresh ffmpeg run from this film position. The client must add it back to its
      // own timeline; without it a seek looks like the film restarted at zero.
      startMs: Math.max(0, Number(opts.positionMs) || 0),
      headers: engineHeaders,
      audioHeaders: donor && donor.target.headers ? donor.target.headers : null,
      // The chosen copy's video codec is not decodable on this screen — ffmpeg re-encodes it to
      // H.264 instead of copying packets.
      transcode: out.needsTranscode === true,
      streamOpening: !nativeClient && out.needsTranscode === true && gatewayCopy
        && /\.mkv$/i.test(String(out.torrent.fileName || '')),
    };
    const rel = out.container === 'mp4'
      ? remux.mp4Url(common)
      : remux.hlsUrl(common);
    out.proxiedUrl = rel;
    out.url = (opts.clientOrigin || 'http://127.0.0.1:' + PORT) + rel;
    out.proxied = true;
    out.remuxed = true;
    out.remux = {
      container: out.container,
      video: out.needsTranscode ? 'libx264' : 'copy',
      audio: plan,
      audioCodec: donor ? null : (chosenAudio ? chosenAudio.codec : null),
      subtitle: out.selectedSub ? 'mov_text' : null,
      mixedAudio: !!donor,
      startMs: Math.max(0, Number(opts.positionMs) || 0),
      transcode: out.needsTranscode === true,
    };
    const videoPlan = out.needsTranscode ? 'video converted to H.264' : 'video copied';
    extraWhy.push(donor
      ? 'container: fragmented MP4, ' + videoPlan + ', donor audio mixed into the film'
      : out.container === 'mp4'
        ? 'container: fragmented MP4, ' + videoPlan
          + (plan === 'aac'
            ? ', audio re-encoded to AAC because '
              + (chosenAudio && chosenAudio.codec ? chosenAudio.codec.toUpperCase() : 'that codec')
              + ' cannot live in an MP4 a browser will play'
            : plan === 'none' ? ', this copy has no audio track' : ', audio copied')
        : 'container: HLS segments, video copied');
  } else if (vodInput?.adaptive && nativeVodHls) {
    const { path, ...adaptive } = vodInput.adaptive;
    out.proxiedUrl = path;
    out.url = hubOrigin + path;
    out.adaptive = adaptive;
  } else if (out.container !== 'any') {
    extraWhy.push(out.mode === 'gateway'
      ? 'container: asked for ' + out.container + ', but this copy is not a P2P copy — handed over as it is'
      : 'container: this source is already an HTTP stream the player reads directly, no re-wrap needed');
  }
  // The TV path keeps the file's own container, and says so, because that is the difference between a
  // receiver that decodes Dolby and one that gets a stereo downmix nobody asked for.
  if (out.container === 'any' && out.mode === 'gateway') {
    extraWhy.push('container: native copy, no re-wrap (bitstream left intact)');
  }
  // A gateway link the engine has recently failed to open is not a playable answer, and the app already
  // knows what to do with a warming one: it re-presses the same source a beat later rather than starting
  // a player on a copy that has not been opened. Rejoining the swarm costs 19-108 s here — longer than
  // any player's patience, shorter than the keep-warm window — so pressing again is the correct move, and
  // the hub saying so is what makes the app do it instead of showing an error.
  if (out.warming === true && out.mode === 'gateway' && out.torrent && out.container === 'any'
      && gateway.isCold(out.torrent.hash)) {
    extraWhy.push('the engine opened this copy and lost it: pulling it back from the swarm takes longer than the player will wait, so press Play again in a moment');
    out.warmingUrl = out.url; // still here for a client that would rather wait on the stream itself
    out.url = out.magnet || '';
    out.proxied = false;
  }
  // The engine counts peers seconds after the torrent is added, before the swarm has connected, and the
  // app gates its own retry on this number. Hand it the count the hub actually believes.
  if (out.torrent && !out.torrent.seeders && Number.isFinite(source.seeders) && source.seeders > 0) {
    out.torrent.seeders = source.seeders;
  }
  // The legacy top-level `seeders` field, for a client reading the flat shape: same number, one place.
  if (Number.isFinite(source.seeders)) out.seeders = source.seeders;
  // Every copy of this title states zero seeders: that is not a pick that went slightly wrong, it is a
  // title nobody is sharing, and the answer has to say so instead of handing out an unwatchable link.
  // A debrid answer is the exception: the provider already has the file, so a torrent with no peers can
  // still be a perfectly good direct stream and must not be labelled down.
  if (!out.debrid && candidates.length && candidates.every((s) => s.kind === 'torrent' && s.seeders === 0)) {
    tried.push('every copy of this title states 0 seeders: nobody is sharing any of them');
    extraWhy.push('nobody is seeding any copy of this title (0 seeders everywhere)');
    out.deadSwarm = true;
    if (!out.status || out.status === 'available') out.status = 'down';
  }
  // The one line that answers "why did the player fail?": which link the hub actually handed over. A
  // magnet and a gateway URL look the same to the caller until the player sniffs one and finds HTML.
  log('PLAY PICK', identity, [
    'mode=' + (out.mode || '?'), 'kind=' + (out.kind || '?'),
    'slow=' + (out.slow === true), 'warming=' + (out.warming === true),
    'tried=' + tried.length, String(out.url).slice(0, 96),
  ].join(' '));
  // One sequential read-ahead for the copy the viewer is actually about to watch. The engine caches
  // whatever a reader asked for, so this is the difference between "28 seconds then stall" and a film:
  // the player starts with a cushion instead of pulling the swarm up from a standing start. Only when
  // the player reads the engine directly — through the proxy the player's own read IS the read-ahead,
  // and a second reader on the same file would fight it for the engine's sequential cache.
  if (out.mode === 'gateway' && out.torrent && !out.proxied) {
    gateway.pump(out.torrent.hash, out.torrent.fileId, out.torrent.fileSize);
  }
  // The gateway read is the only real measurement a torrent ever gets — before this the ranked row for
  // a magnet had nothing to score but its label and size. Writing it back onto the row means the next
  // time this title is opened the ranking already knows how fast this exact link put bytes on the wire.
  if (out.probe && out.probe !== source.probe) {
    source.probe = out.probe;
    source.checked = true;
    if (out.probe.ok) source.status = 'available';
  }
  if (tubeProgressive && out.heightPx > 0) {
    source.heightPx = out.heightPx;
    source.label = 'YouTube · ' + out.heightPx + 'p';
    source.resolution = out.heightPx + 'p';
  }
  out.picked = source;
  out.why = (source.why || []).concat(extraWhy);
  // build 96 loop: say it out loud when the seat that won still sits on a host tonight's wire proved slow,
  // so an honest stall afterwards reads as "that host is crawling" and not as "the hub chose wrong".
  {
    const u = source && (source.url || source.link);
    let origin = '';
    try { origin = u && /^https?:/i.test(String(u)) ? new URL(String(u)).origin : ''; } catch (e) { origin = ''; }
    const verdict = origin && hostrep.coldFor(origin);
    if (verdict) {
      log('PLAY REP NOTE', String(identity), labelOf(source), 'host=' + origin,
        Math.round(verdict.bps / 1024) + 'KB/s ok=' + verdict.ok + ' fail=' + verdict.fail,
        '- seated despite a crawling host');
    }
  }
  // The three things the player actually asks: is this one known to stream, what was measured, and
  // which link to try if this one buffers. `checked:false` means the hub could not measure this one
  // cheaply (a magnet, a URL that costs a child process to mint), so it is choosing on metadata.
  out.checked = out.checked === true || source.checked === true;
  out.probe = out.probe || source.probe || null;
  // How long this copy is, stated by the hub rather than guessed at by whoever plays it. A player cannot
  // tell a film that finished from a source that stopped answering: both arrive as a closed connection, and
  // guessing wrong drops the viewer back to the row they came from halfway through a movie. With the length
  // here, an ending that shows up minutes early is recognisable as a stall and gets healed instead.
  // The probe of the file we are about to play wins over the title's metadata: they disagree when the copy
  // is a different cut, and the file on disk is what the client will actually be watching.
  out.durationMs = vodInput?.durationMs || (out.probe && out.probe.durationMs) || (picture && picture.durationMs) || out.durationMs
    || kept.durationMs || null;
  // Correct any buffer session this press minted: the finished answer states the played copy's real
  // length, and a resumed window re-anchors on it (the next SEGS RESUME WINDOW line logs reanchored).
  settleBufferDuration(out.proxiedUrl, out.durationMs);
  settleBufferDuration(engineUrl, out.durationMs);
  // The kind of thing this is, so a player that arrived by identity (a deep link, a zap) does not have to
  // guess whether it is holding a film or a channel.
  out.type = kept.type || (out.kind === 'hls' ? 'channel' : 'movie');
  out.live = out.type === 'channel';
  out.title = kept.title || null;
  // The identity this answer belongs to. A client can refuse a reply that names another title rather
  // than putting a different film on screen because a provider answered the wrong address.
  out.identity = identity;
  // A provider that returned a URL has already proved the copy exists somewhere reachable, so a source
  // row that said "down" because nobody was seeding it stops being the answer the player sees.
  out.status = out.debrid ? 'available' : (source.status || null);
  out.tagline = source.tagline || null;
  // The one line a source sheet reads. A debrid answer is still ordinary HTTP, but it is worth saying
  // whose server is sending it: this is the difference between "torrent, waiting for peers" and "ready".
  if (out.debrid) {
    const who = out.debrid.providerLabel || 'Debrid';
    out.tagline = (out.tagline ? out.tagline + ' \u00b7 ' : '') + who;
  }
  // What the picker rejected on the way here. When playback fails this is the difference between a
  // log line that explains the evening and one that says "no playable source".
  out.tried = tried;
  const next = candidates.find((s) => s !== source && (s.id !== source.id));
  out.nextSource = next ? {
    id: next.id || null,
    label: next.label || null,
    provider: next.provider || null,
    tagline: next.tagline || null,
    status: next.status || null,
    checked: next.checked === true,
  } : null;
  if (allExcluded) out.allExcluded = true;
  // The row for the copy that is playing needs the same one-word label as every other row.
  if (out.picked && !out.picked.resolution) {
    out.picked = Object.assign({}, out.picked, { resolution: resolutionOf(source) });
  }
  // build 96 loop: copies served from memory deserve to say so. A screen that knows the difference can
  // tell the viewer why picture arrived slow, or why trying again in an hour might find something newer.
  if (out.picked && out.picked._staleCache === true && !out.note) {
    out.staleCopies = true;
    out.note = 'The addon carrying these copies is not answering right now - playing remembered ones.';
  }
  out.alternatives = listAlternatives(candidates, source, kept.title, ep);
  // The Quality control's own state: what level this title is pinned to (null = auto), and the levels it
  // can honestly be switched to, counted from the copies that exist. Nothing hardcoded on the client.
  out.quality = Object.assign(qualityBody(clock.quality) || {
    current: null, auto: true, asked: null, unavailable: null,
    offered: qualityCore.tiersOffered(candidates),
  }, { copies: out.alternatives.length + 1 });
  // A copy this panel's decoder cannot draw is not a quality choice. Say so on the row instead of
  // letting the viewer pick it and land back on the current picture with no explanation.
  if (decodable.length) {
    for (const alt of out.alternatives) {
      const fam = alt.videoCodec ? ranking.codecFamily(alt.videoCodec) : null;
      if (fam && !decodable.includes(fam)) alt.unsupported = true;
    }
  }
  if (labelOverride) out.labelMismatch = labelOverride;
  out.title = kept.title || null;
  // Which episode the Play button actually resolved, and the one after it, so the player can label its
  // button "Play S1 E4" and "Autoplay next" can step a series instead of replaying the same one.
  if (ep) {
    out.episode = { season: ep.season, episode: ep.episode, title: ep.title || null };
    const eps = Array.isArray(kept.episodes) ? kept.episodes : [];
    const nx = eps.find((x) => x.season === ep.season && x.episode === ep.episode + 1)
      || eps.find((x) => x.season === ep.season + 1) || null;
    out.nextEpisode = nx ? { season: nx.season, episode: nx.episode, title: nx.title || null } : null;
  }
  const intro = await clock.time('intro', () => introPromise);
  if (intro) {
    out.introStartMs = intro.startMs;
    out.introEndMs = intro.endMs;
    out.why = (out.why || []).concat(
      'intro: IntroDB marks the opening at ' + Math.round(intro.startMs / 1000) + '–'
      + Math.round(intro.endMs / 1000) + ' s',
    );
  }
  // Optional adaptive ladder. It is deliberately the last step: the picker has already chosen a
  // copy, audio/subtitles have been settled, and a donor mix is not something a transcoder should
  // silently replace. Only one source, transcoded into aligned variants, so the player switches
  // between renditions of the same timeline rather than between unrelated files.
  const adaptive = settings.get().adaptive || {};
  if (adaptiveWanted && out && out.url && !out.live
      && !out.remuxed && !out.audioMix && out.kind !== 'hls') {
    try {
      const sourceTracks = Array.isArray(out.audioTracks)
        ? out.audioTracks.filter((t) => t && t.streamIndex != null)
        : [];
      const chosen = sourceTracks.find((t) => t && t.id === out.selectedAudio) || sourceTracks[0] || null;
      const built = await clock.time('ladder', () => ladder.create({
        url: out.url,
        headers: out.headers || {},
        quality: out.picked && out.picked.quality,
        // The probed picture height, when there is one, decides the ladder's top rung. A 360p file
        // must not get a 720p transcode, and a 1080p file named without a quality must still be 1080.
        sourceHeightPx: pictureHeight,
        audio: chosen ? { streamIndex: chosen.streamIndex, language: chosen.language } : null,
        // Every track the file states, so a language change is a rendition change at a segment
        // boundary rather than a new /play that could land on a different copy.
        audioTracks: sourceTracks,
        // The owner's ceiling and the client's own display ceiling; the lower wins. A 4K source on a
        // 1080 panel must not spend CPU producing a 2160 rung the decoder will refuse.
        maxHeight: Math.min(Number(adaptive.maxHeight) || 1080, Number(opts.displayMaxHeight) || 1080),
        // Resume keeps the ladder instead of falling back to the direct copy: the transcoder seeks to
        // the playhead, and the player carries `startMs` so the timeline still reads in film time.
        positionMs: Number(opts.positionMs || 0),
        sourceDurationMs: picture && Number(picture.durationMs) > 0 ? Number(picture.durationMs) : 0,
      }));
      if (built && built.ready) {
        const base = opts.clientOrigin || ('http://127.0.0.1:' + PORT);
        out.url = base + built.path;
        out.kind = 'hls';
        out.mode = 'ladder';
        out.container = 'hls';
        out.proxied = true;
        out.remuxed = true;
        // A multi-audio ladder carries an EXT-X-MEDIA group; each entry is a real rendition of the
        // same timeline, so the player can switch tracks without re-opening the copy. A single-audio
        // ladder stays muxed and keeps the old empty list.
        if ((built.audioTracks || []).length > 1) {
          out.audioTracks = built.audioTracks;
          out.selectedAudio = built.selectedAudio;
        } else {
          out.audioTracks = [];
          out.selectedAudio = null;
        }
        out.subtitleTracks = [];
        out.selectedSub = null;
        out.ladder = {
          id: built.id,
          variants: built.variants || [],
          audio: (built.audioTracks || []).length,
          startMs: built.startMs || 0,
        };
        out.why = (out.why || []).concat('adaptive ladder: ' + (built.variants || []).join('/')
          + ((built.audioTracks || []).length > 1 ? ', ' + built.audioTracks.length + ' audio renditions' : '')
          + (built.startMs > 0 ? ', from ' + Math.round(built.startMs / 1000) + ' s' : '')
          + ', aligned segments');
        log('LADDER PLAY', identity, built.id, 'from=' + (built.startMs || 0) + 'ms',
          'source=' + String(out.picked && out.picked.label || '').slice(0, 60));
      } else if (built) {
        out.why = (out.why || []).concat('adaptive ladder warming; playing the chosen copy directly');
      }
    } catch (e) {
      log('LADDER FAIL', identity, e.message);
    }
  }
  // ---- hand the screen the hub, not the host ---------------------------------------------------
  // This route used to give a direct addon link straight to the player, which put one rationed socket
  // between the viewer and the film: measured on this host, 5 Mbps for the first ten megabytes, 2 Mbps by
  // 25 MB, a stall at 30 MB, and a picture that froze four minutes into a 1080p copy. Every copy the
  // player opens out of the internet now goes through the cushion in this box's RAM — the screen reads at
  // LAN speed while the hub keeps several ranged reads going and paces itself. The origin's own headers
  // (a signed link's key, the Referer a host insists on) stay here, where the screen never has to know
  // them, and a host that refuses a suffix range can no longer kill playback of an otherwise fine file.
  const cushioned = readahead.cfg().direct
    && source && source._noCushion !== true
    && !out.remuxed && !out.audioMix && !out.live && out.kind !== 'hls'
    && out.mode !== 'gateway' && out.mode !== 'ladder'
    && /^https?:\/\//i.test(String(out.url || ''));
  if (cushioned) {
    // The picker normally arrives here with the copy already measured through its cushion. A copy that
    // was chosen by the fallback scoring (nothing cleared the bar, so the least bad one wins) never got
    // that far, and it still deserves the buffer: it is the copy the household is about to watch.
    const buf = readahead.acquire({ url: out.url, headers: out.headers || {} });
    if (buf) {
      if (!Number.isFinite(out.neededMbps)) {
        const need = ranking.estimateMbps(source, kept);
        if (Number.isFinite(need)) out.neededMbps = Number(need.toFixed(2));
      }
      readahead.noteNeed({ url: out.url }, out.neededMbps);
      if (!out.prebuffer) {
        const preAt2 = Date.now();
        const pb = await readahead.preBuffer(buf, {
          bytes: 6, sec: readahead.cfg().preSec, budgetMs: 1200,
        });
        clock.mark('prebuffer', Date.now() - preAt2);
        out.prebuffer = {
          ms: pb.ms, bytes: pb.bytes, sec: pb.sec, MB: pb.MB,
          neededMbps: out.neededMbps, complete: pb.complete,
        };
      }
      out.buffered = true;
      const base = opts.clientOrigin || ('http://127.0.0.1:' + PORT);
      // Backups for the packet cache: the copies the picker ranked but did not win. Best-effort — a
      // failure here leaves the session single-copy, exactly what this block was before the cache.
      const alts = await bufferAlternatives(candidates, source, identity, ep, kept.streamId).catch(() => []);
      const tok = mintBuffer({
        url: out.url, headers: out.headers, need: out.neededMbps,
        alts, label: labelOf(source), quality: qualitySeat(source), annotation: annotationOf(out),
        positionMs: opts.positionMs, durationMs: out.durationMs,
      });
      out.originUrl = out.url;
      out.proxiedUrl = '/app/v1/buffer?t=' + tok
        + (Number.isFinite(out.neededMbps) ? '&need=' + out.neededMbps : '');
      out.url = base + out.proxiedUrl;
      out.proxied = true;
      out.headers = {};
      out.why = (out.why || []).concat(
        'buffered at the hub: it holds ~' + ((out.prebuffer && out.prebuffer.MB) || out.bufferedMB || 0)
        + ' MB and reads the host with ' + readahead.cfg().conns + ' connections, so this screen never waits on one',
      );
      log('PLAY BUFFERED', identity, labelOf(source), 't=' + tok,
        'bufferedMB=' + ((out.prebuffer && out.prebuffer.MB) != null ? out.prebuffer.MB : out.bufferedMB),
        'need=' + (out.neededMbps == null ? '?' : out.neededMbps),
        'measured=' + (out.measuredMbps == null ? '?' : out.measuredMbps));
    }
  }
  if (!out.proxied && !out.remuxed && out.kind === 'http' && out.proxiedUrl
      && (out.opaqueMedia || out.needsProxy)) {
    out.url = hubOrigin + out.proxiedUrl;
    out.proxied = true;
    out.headers = {};
  }
  // Be honest when the household's first language is nowhere in what is about to play, after the
  // donor block has had its chance: the client can say so instead of quietly starting in another
  // language. A missing Hindi track is a fact about this title's copies, not about the player.
  if (!tubeProgressive && prefAudio.length) {
    const have = new Set((out.audioTracks || []).map((t) => media.langOf(t.language)));
    if (!have.has(prefAudio[0])) {
      out.audioMissing = prefAudio[0];
      out.audioMissingName = ranking.LANG_NAMES[prefAudio[0]] || prefAudio[0];
    }
  }
  // Round 109: the cushion already knows when its host keeps refusing bytes - six reads in a row sit it
  // sick for three minutes. A viewer watching that copy deserves the fact on the answer itself, so the
  // screen can narrate the stall before it happens instead of letting silence look like their own fault.
  try {
    const sickWho = String(out.originUrl || out.url || '');
    const sick = readahead.dataSickFor(sickWho);
    if (sick) out.strain = {
      host: new URL(sickWho).host,
      fails: sick.fails,
      untilMs: Math.max(0, sick.until - Date.now()),
    };
  } catch (e) { /* a strain note is never worth failing a press over */ }
  if (out.mode === 'gateway') rememberEpisodeSource(identity, ep, source, out.torrent);
  return { status: 200, body: out };
}

/** The browser projection of the curated registry, for web boot and its settings picker. */
function themeCatalog() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(THEME_DIR, 'themes.json'), 'utf8'));
    return Array.isArray(j.themes) ? j.themes.filter((theme) => (
      theme && typeof theme.id === 'string' && typeof theme.asset === 'string'
      && Array.isArray(theme.targets) && theme.targets.includes('web')
    )) : [];
  } catch (e) {
    return [];
  }
}

/** A requested theme and the browser renderer's truthful effective choice. */
function resolveWebTheme(requested = String(settings.get().theme || 'scenix-ps5')) {
  const themes = themeCatalog();
  const wanted = String(requested || '').trim() || 'scenix-ps5';
  const requestedChoice = themes.find((theme) => theme.id === wanted);
  const fallback = themes.find((theme) => theme.id === 'scenix-ps5') || themes[0]
    || { id: 'scenix-ps5', name: 'Console', asset: 'theme-ps5.json', targets: ['web'] };
  return {
    themes,
    wanted,
    choice: requestedChoice || fallback,
    available: !!requestedChoice,
  };
}

function isSharedTheme(id) {
  return themeCatalog().some((theme) => theme.id === String(id || '').trim());
}

function themePayload(profile = null) {
  const appearance = profile?.prefs?.appearance;
  const { themes, wanted, choice, available } = resolveWebTheme(appearance?.theme || undefined);
  let tokens = null;
  try {
    // The manifest is the allow-list; an id from a request never becomes a path.
    tokens = JSON.parse(fs.readFileSync(path.join(THEME_DIR, path.basename(String(choice.asset))), 'utf8'));
  } catch (e) { /* the page keeps app.css defaults */ }
  return {
    // `id` keeps older web shells working. New callers must render effectiveId and can surface a
    // clear explanation when an old household setting names a TV-only pack.
    id: choice.id,
    name: choice.name,
    requestedId: wanted,
    effectiveId: choice.id,
    available,
    reason: available ? '' : 'This theme is available on this TV only',
    themes,
    tokens,
    ...(profile ? { profile: profile.id, appearance: appearance || {} } : {}),
  };
}

/** Registry ids are kept in local provenance, so browse state never needs to expose an add-on URL. */
function reviewedInstalledIds() {
  const ids = new Set();
  for (const addon of addons.entries()) {
    const provenance = addon && addon.provenance;
    if (provenance && provenance.kind === 'reviewed' && typeof provenance.registryId === 'string') {
      ids.add(provenance.registryId);
    }
  }
  return ids;
}

function reviewedDirectoryOptions(u) {
  return {
    category: u.searchParams.get('category'),
    type: u.searchParams.get('type'),
    q: u.searchParams.has('q') ? u.searchParams.get('q') : u.searchParams.get('query'),
    installedIds: reviewedInstalledIds(),
  };
}

/** Community provenance remains separate from reviewed provenance even after a source is installed. */
function communityInstalledIds() {
  const ids = new Set();
  for (const addon of addons.entries()) {
    const provenance = addon && addon.provenance;
    if (provenance && provenance.kind === 'community' && typeof provenance.directoryId === 'string') {
      ids.add(provenance.directoryId);
    }
  }
  return ids;
}

function communityDirectoryOptions(u) {
  return {
    type: u.searchParams.get('type'),
    q: u.searchParams.has('q') ? u.searchParams.get('q') : u.searchParams.get('query'),
    installedIds: communityInstalledIds(),
  };
}

/** Safe data retained in a one-time configuration handoff — never a manifest/config address. */
function sourceSetupSessionSource(kind, entry) {
  if (!entry || !entry.configurationRequired) return null;
  return {
    kind,
    id: kind === 'reviewed' ? entry.id : entry.id,
    name: entry.name,
    revision: entry.version,
  };
}

/** A registry/cache refresh while somebody is configuring is a safety event, not an install fallback. */
function sourceSetupMatches(sessionSource, entry, kind) {
  return !!(sessionSource && entry && sessionSource.kind === kind
    && sessionSource.id === entry.id && sessionSource.name === entry.name
    && sessionSource.revision === entry.version && entry.configurationRequired === true);
}

/**
 * Resolve and install the original descriptor only after a one-time code has been reserved.  The
 * configured address comes from the web body, is validated against the original HTTPS origin, and
 * is passed straight to the existing add-on boundary; it is never included in a response or log.
 */
async function installConfiguredSourceSetup(sessionSource, configuredManifest) {
  if (sessionSource.kind === 'reviewed') {
    let entry;
    try { entry = reviewedAddons.find(sessionSource.id); } catch (error) {
      return { ok: false, status: 503, error: 'reviewed source setup is unavailable' };
    }
    if (!sourceSetupMatches(sessionSource, entry, 'reviewed')) {
      return { ok: false, status: 409, error: 'this reviewed source changed; start setup again' };
    }
    const url = sourceSetupCore.configuredManifestUrl(configuredManifest, entry.manifest);
    if (!url.ok) return { ok: false, status: 422, error: url.error };
    return addons.add(url.value, entry.name, {
      provenance: { kind: 'reviewed', registryId: entry.id, revision: entry.version },
      redirectPolicy: 'same-origin',
      validateManifest: (manifest) => reviewedAddons.validateRemoteManifest(entry, manifest),
    });
  }
  if (sessionSource.kind === 'community') {
    let entry;
    try { entry = await communityDirectory.find(sessionSource.id); } catch (error) {
      return { ok: false, status: 503, error: 'community source setup is unavailable' };
    }
    if (!sourceSetupMatches(sessionSource, entry, 'community')) {
      return { ok: false, status: 409, error: 'this Community source changed; start setup again' };
    }
    const url = sourceSetupCore.configuredManifestUrl(configuredManifest, entry.manifestUrl);
    if (!url.ok) return { ok: false, status: 422, error: url.error };
    return addons.add(url.value, entry.name, {
      provenance: { kind: 'community', directoryId: entry.id, revision: entry.version },
      redirectPolicy: 'same-origin',
      validateManifest: (manifest) => communityDirectory.validateConfiguredManifest(entry, manifest),
    });
  }
  return { ok: false, status: 409, error: 'this setup code has an unsupported source' };
}

async function handle(req, res) {
  const raw = req.url || '/';
  // A bad URL is a bad request, not a broken hub. `decodeURIComponent` THROWS on a malformed escape (a
  // scanner asking for "/%%", a TV app that percent-encoded half an identity), and these two lines used to
  // sit above the try below — so one unparsed request took the process down and every screen in the house
  // went blank until the hub was restarted. Answer 400 and carry on.
  let u;
  let path;
  try {
    u = new URL(raw, 'http://localhost');
    path = decodeURIComponent(u.pathname);
  } catch (e) {
    return send(res, 400, { error: 'malformed request URI', uri: raw });
  }
  res.req = req;
  // The one line that answers "did this request even reach the hub?" — a stream URL the screen re-opens
  // with a Range header is where playback problems are decided, and without the incoming Range in the
  // log the hub can only report what it answered, not what it was asked.
  if (process.env.LOG_REQUESTS === '1') {
    log('REQ IN', req.method, requestLogPath(raw), 'range=' + (req.headers.range || '-'),
      'ua=' + String(req.headers['user-agent'] || '-').slice(0, 40));
  }

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      return res.end();
    }

    // Liveness checks must not rebuild catalog diagnostics or depend on upstream services.
    if ((req.method === 'GET' || req.method === 'HEAD') &&
        path === '/healthz' && u.searchParams.get('probe') === '1') {
      return send(res, 200, { status: 'ok', hub: HUB_ID, version: HUB_VERSION });
    }

    // Cross-origin writes are refused, reads stay open (the browser UI reads with CORS `*`).
    // A state-changing request that carries an Origin header must be this hub's own origin —
    // scheme, host and port of the Host header the browser actually reached (core/origin.js knows
    // about the TLS terminator). Requests with NO Origin (the TV native app, curl, adb) keep
    // working, and same-origin web UI fetches keep working, because the browser sends the hub's
    // own origin back on those. Without this, any page on the internet could POST at the hub's
    // routes with CORS `*` on reads and `POST` in the allowed methods.
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const originHeader = String((req.headers && req.headers.origin) || '').trim();
      if (originHeader) {
        const own = origin(req);
        const same = own && (() => {
          try {
            const want = new URL(own);
            const got = new URL(originHeader);
            // Browsers elide the default port of a scheme, so compare it that way on both sides.
            const port = (x) => Number(x.port) || (x.protocol === 'https:' ? 443 : x.protocol === 'http:' ? 80 : NaN);
            return got.protocol === want.protocol && got.hostname.toLowerCase() === want.hostname.toLowerCase()
              && port(got) === port(want);
          } catch (e) {
            return false; // a malformed or `null` Origin is a stranger's Origin
          }
        })();
        if (!same) return send(res, 403, { error: 'cross-origin write refused', origin: originHeader.slice(0, 96) });
      }
    }

    // A token is an access gate, not a second identity system. The public health answer is the one
    // thing pairing needs before it has a token, and it carries no library, paths or counts.
    // The scanned remote page and its session routes are the other exception: a phone has only the
    // random token from the QR, not the household's hub credential. Registering and closing a
    // session still pass the normal gate inside core/remote.js.
    const phoneRemote = path === '/remote' || path === '/remote/' ||
      path === '/app/v1/remote/events' || path === '/app/v1/remote/state' || path === '/app/v1/remote/send';
    const clientIp = (req.socket && req.socket.remoteAddress) || 'unknown';
    const authed = authorized(req);
    if (authed) authSucceeded(clientIp);
    if (!authed && !phoneRemote && !tubeAccountRoutes.isPhoneRoute(path, req.method)) {
      // An online guesser used to be able to try the token at wire speed. Failures now buy silence
      // for that address (the same shape as the admin PIN's unlockTries below), long enough to turn
      // brute force into years, short enough that one typo by a human is invisible.
      if (!authAttemptAllowed(clientIp)) {
        return send(res, 429, { error: 'too many failed attempts', retryAfterMs: AUTH_RETRY_MS },
          'application/json', { 'Retry-After': String(Math.ceil(AUTH_RETRY_MS / 1000)) });
      }
      if (path === '/healthz') {
        return send(res, 200, { status: 'ok', hub: HUB_ID, version: HUB_VERSION });
      }
      noteAuthFailure(clientIp);
      return send(res, 401, { error: 'authentication required' }, 'application/json', {
        'WWW-Authenticate': 'Basic realm="Scenix", charset="UTF-8"',
      });
    }

    // The phone remote's routes and page. The page is served by webui below; these are the queue.
    if (await remote.handle(req, res, path, u, send, readBody, authorized)) return;

    if (path === tubeAccountRoutes.ROOT || path.startsWith(tubeAccountRoutes.ROOT + '/')) {
      return await tubeAccount.handle(req, res, path, u, {
        disabled: OFFLINE_PREVIEW,
        origin: origin(req),
        client: adminClientKey(req),
        profile: tubeAccountProfile,
        send,
        readBody,
      });
    }

    if (path === '/app/v1/immich' || path.startsWith('/app/v1/immich/')) {
      const own = origin(req);
      const source = String(req.headers.origin || '');
      const fetchSite = String(req.headers['sec-fetch-site'] || '');
      return await immich.handle(req, res, path, u.searchParams, {
        disabled: OFFLINE_PREVIEW,
        protected: !!HUB_TOKEN || adminLockActive(),
        secure: !!own && own.startsWith('https:'),
        client: adminClientKey(req),
        lockVersion: adminLockActive() ? settings.get().lock.pinHash : '',
        crossSite: (source && source !== own) || ['cross-site', 'same-site'].includes(fetchSite),
        profile: (id) => id == null || id === '' ? null : store.profileById(id),
        admin: () => requireAdminSession(req, res),
        readBody,
      });
    }

    // ---- the front-end itself ----
    // One UI everywhere: a browser loads the app straight from the hub, and the TV app shows the very
    // same files over a native video surface. Served before the API so `/` can be the app while the
    // machine-readable health body keeps its own path.
    if (webui.serve(req, res, path)) return;

    // ---- health ----
    if (path === '/healthz') {
      // The body is memoised for HEALTH_CACHE_MS, but two pollers landing inside the same gap used to
      // each build a fresh one — every row through the pipeline, twice, while the TV waited. One
      // in-flight build serves them all.
      if (!healthInflight) healthInflight = healthBody().finally(() => { healthInflight = null; });
      const body = await healthInflight;
      // Rows and add-on stats cost a pipeline pass, so they stay memoised for HEALTH_CACHE_MS. What the
      // cushion holds costs nothing to ask, and answering it from a 15-second-old snapshot lied about the
      // present: /healthz reported `copies: 0, heldMB: 0` for four seconds while 11 MB of the film sat in
      // RAM behind the player, because the cached body was built before the copy was opened. Anything
      // watching a playback start — the seam harness, an operator, the TV's own wait screen — read that as
      // "read-ahead is not holding anything" and concluded the buffer had collapsed. Re-stamp the live
      // blocks with what this second says.
      try { if (body) body.readahead = readahead.status(); } catch (e) { /* keep the memoised snapshot */ }
      // Same reason for the engine block: which copies are being held open, which are being read right now
      // and which the engine recently refused is the difference between "the cushion collapsed" and "that
      // torrent is cold on this box", and all three of those change within a second of a press. It costs a
      // handful of map reads, so it is asked live rather than read from a 15-second-old answer.
      try {
        if (body) body.gateway = Object.assign({}, body.gateway || {}, gateway.status());
      } catch (e) { /* keep the memoised snapshot */ }
      // Which add-on sources are refusing us right now. Asked live for the same reason as the blocks
      // above: it changes within a minute, and a snapshot would let a recovered source keep claiming
      // the silence. The family needs this to tell "the title has no copies" from "the source is down".
      try {
        if (body) body.addonUpstream = { failing: addons.upstreamFailures };
      } catch (e) { /* keep the memoised snapshot */ }
      // build 96 loop: the reputation ledger belongs on the same diagnostic surface — which file hosts
      // this hub believes are crawling is exactly the question an operator asks during a bad evening.
      try {
        if (body) body.hostrep = hostrep.snapshot();
      } catch (e) { /* keep the memoised snapshot */ }
      // build 96 loop: the cache sizes an operator asks about when the box is slow or the disk is
      // full. Live for the same reason as the blocks above - eviction, recall and the tile cache all
      // move within a second of a press, and a memoised snapshot would misreport the present.
      try {
        const sc = segcache();
        if (body) body.caches = {
          segcache: sc && sc.bounds ? sc.bounds() : null,
          itemCacheEntries: itemCache.size,
          preparedCount: gateway.status().prepared,
          readaheadHeldMB: readahead.status().heldMB,
        };
      } catch (e) { /* keep the memoised snapshot */ }
      // Same reason as the blocks above: a new slow build lands between polls, and a memoised body would
      // present the previous evening's ledger as the current one. One map read to tell the truth now.
      try { if (body) body.slowScreens = slowpacks.summary(); } catch (e) { /* keep the memoised snapshot */ }
      return send(res, 200, body);
    }

    // ---- legacy addon-compat (byte-compatible with the predecessor addon) ----
    if (path === '/manifest.json') {
      await Promise.all(compatProviders().map((p) => ensureCompat(p)));
      return send(res, 200, addonManifest());
    }

    let m = /^\/catalog\/([^/]+)\/([^/]+?)(?:\/(.*))?\.json$/.exec(path);
    if (m) {
      const [, type, catId, rest] = m;
      // No "default" sentinel: the reference protocol simply omits the extra segment when a
      // caller passes none, and an invented value would become a junk filter downstream.
      const extra = new URLSearchParams(rest || '');
      // The manifest merge above (addonManifestPart) accepts any type a provider part declares,
      // so the route must not hard-gate on "tv" either; each provider's legacy.catalog still
      // answers null for a type it does not serve, which becomes an honest 404 below.
      const hit = compatProviders().find((p) => (p.legacy.catalogIds || []).includes(catId));
      if (!hit) return send(res, 404, { metas: [] });
      await ensureCompat(hit);
      const out = await withBudget(Promise.resolve().then(() => hit.legacy.catalog(type, catId, extra)),
        COMPAT_BUDGET_MS, null, 'compat catalog ' + hit.id + '/' + catId);
      if (!out) return send(res, 404, { metas: [] });
      return send(res, out.status, out.body);
    }

    m = /^\/meta\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (m) {
      // The type segment is part of the protocol rail; carrying it lets a provider that ever
      // serves more than one type answer correctly instead of every type collapsing to one.
      const [, type, id] = m;
      const hit = compatProviders().find((p) => claimsPrefix(p, id));
      // Spec clients read `metas`; the predecessor addon answered `meta`. Both shapes on the
      // miss paths too, so a 404 is legible to every reader.
      if (!hit) return send(res, 404, { meta: null, metas: [] });
      await ensureCompat(hit);
      const out = await withBudget(Promise.resolve().then(() => hit.legacy.meta(id, type)),
        COMPAT_BUDGET_MS, null, 'compat meta ' + hit.id);
      if (!out) return send(res, 404, { meta: null, metas: [] });
      return send(res, out.status, out.body);
    }

    m = /^\/stream\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (m) {
      const [, , id] = m;
      const hit = compatProviders().find((p) => claimsPrefix(p, id));
      if (!hit) return send(res, 404, { streams: [] });
      await ensureCompat(hit);
      const out = await withBudget(Promise.resolve().then(() => hit.legacy.stream(id)),
        COMPAT_BUDGET_MS, null, 'compat stream ' + hit.id);
      if (!out) return send(res, 404, { streams: [] });
      return send(res, out.status, out.body);
    }

    // ---- product API ----
    // What the navigation may offer, in one small answer: the app asks this at start-up instead of
    // downloading the manifest to count add-ons. A household without the games add-on, or without a
    // live playlist, gets no tab for a mode it cannot enter.
    if (path === '/app/v1/caps') {
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      return send(res, 200, await navCaps(profile));
    }

    // ---- the hub's own build ----
    // The household updates its television from GitHub Releases; this route is how the hub follows
    // on the same day instead of becoming the one stale piece. GET answers the git facts (current
    // commit, how far behind, and the honest reason when a self-pull is not allowed); POST pulls and
    // restarts the process — which is why any client may press it: the TV after installing a new
    // APK, the browser's Settings, or the hub's own six-hourly pass.
    if (path === '/app/v1/hub/update') {
      if (req.method === 'GET' || req.method === 'HEAD') { if (u.searchParams.has('apk')) return hubupdate.serveApk(req, res); }
      if (req.method === 'POST') {
        const r = await hubupdate.update();
        if (r.updated && hubupdate.selfRestart()) {
          log('HUB SELF UPDATE', r.from + ' -> ' + r.to, 'restarting for the new code');
        }
        return send(res, 200, r);
      }
      return send(res, 200, await hubupdate.status(u.searchParams.has('check')));
    }

    if (path === '/app/v1/manifest') {
      return send(res, 200, {
        id: HUB_ID,
        version: HUB_VERSION,
        theme: THEME_ID,
        api: '/app/v1',
        addons: await addons.list(),
        rows: registry.rows.map((r) => ({
          id: r.id, title: r.title, card: r.card, order: r.order, scope: r.scope || 'all', max: r.max || ROW_MAX,
        })),
        cards: uniq(registry.rows.map((r) => r.card)),
        rules: registry.rules.map((r) => ({ id: r.id, order: r.order })),
        players: ['http', 'hls', 'dash', 'torrent', 'gateway'],
        gateway: Object.assign({}, gateway.status(), {
      // The rate the engine has last been measured delivering, so the number the picker orders by is
      // visible from outside rather than inferred from which copy it happened to choose.
      linkMbps: linkMbpsNow() == null ? null : Number(linkMbpsNow().toFixed(2)),
    }),
        // What this hub can actually do, so a client UI decides from facts rather than from guessing
        // which build of the hub it happens to be talking to — the same contract is answered by the app
        // itself with no server at all, and that difference has to be visible in the answer.
        // How long this hub gives an unstarted copy before it admits the peers are not feeding it. The
        // player needs the number to tell "still warming" from "this copy is dead" without guessing.
        remux: { warmingMs: remux.limits.FIRST_BYTE_MS },
        capabilities: capabilities(),
        compat: { routes: ['/manifest.json', '/catalog/', '/meta/', '/stream/'] },
      });
    }

    // ---- the owner's settings -------------------------------------------------------------
    // Everything a household would want to change is here rather than in an environment variable,
    // because a value only changeable by editing a file on the server is a value the household does not
    // control. GET answers the current values plus what each means; PUT merges a patch and re-applies
    // whatever other subsystems derived from the old one.
    if (path === '/app/v1/settings/unlock' && req.method === 'POST') {
      const body = await readBody(req);
      const lock = settings.get().lock || {};
      if (!lock.pinHash) return send(res, 200, { ok: true, pinSet: false });
      if (!unlockAllowed('settings-lock')) {
        return send(res, 429, { error: 'too many attempts', retryAfterMs: 300000 });
      }
      if (pinMatches({ pinHash: lock.pinHash }, body && body.pin)) {
        unlockSucceeded('settings-lock');
        const session = mintAdminSession(req);
        return send(res, 200, {
          ok: true,
          pinSet: true,
          adminSession: session.token,
          adminSessionExpiresAt: session.expiresAt,
        });
      }
      unlockFailed('settings-lock');
      return send(res, 403, { error: 'wrong PIN', ok: false });
    }

    if (path === '/app/v1/settings/lock' && req.method === 'POST') {
      const body = await readBody(req);
      const cur = settings.get().lock || {};
      const wantsEnabled = body && body.enabled === true;
      const sessionIsValid = validAdminSession(req);
      if (cur.pinHash) {
        const given = (body && (body.pinCurrent || body.current)) || '';
        if (!sessionIsValid) {
          // Changing or disabling the lock is also a PIN-verification route.  It must share the
          // unlock rate limit; otherwise this endpoint becomes an unlimited PIN oracle.
          if (!unlockAllowed('settings-lock')) {
            return send(res, 429, { error: 'too many attempts', retryAfterMs: 300000 });
          }
          if (!pinMatches({ pinHash: cur.pinHash }, given)) {
            unlockFailed('settings-lock');
            return send(res, 403, { error: 'the current settings PIN is needed', gate: 'settings-lock' });
          }
          unlockSucceeded('settings-lock');
        }
      }
      let pinHash = cur.pinHash || '';
      const fresh = body && typeof body.pin === 'string' ? body.pin.trim() : '';
      if (body && body.pin === null) {
        // Explicit null removes the stored PIN (after the current one was proved above).
        pinHash = '';
      } else if (fresh) {
        if (!/^\d{4,8}$/.test(fresh)) return send(res, 400, { error: 'the PIN must be 4 to 8 digits' });
        pinHash = hashPin(fresh);
      }
      if (wantsEnabled && !pinHash) {
        return send(res, 400, { error: 'set a PIN before turning the lock on' });
      }
      const next = settings.set({ lock: { enabled: wantsEnabled, pinHash } });
      // A changed lock/PIN invalidates every outstanding capability. When it remains enabled, the
      // request that just proved the PIN receives one fresh session so the settings visit continues.
      clearAdminSessions();
      const session = (next.lock || {}).enabled === true && (next.lock || {}).pinHash
        ? mintAdminSession(req) : null;
      return send(res, 200, {
        ok: true,
        lock: { enabled: (next.lock || {}).enabled === true, pinSet: !!((next.lock || {}).pinHash) },
        ...(session ? {
          adminSession: session.token,
          adminSessionExpiresAt: session.expiresAt,
        } : {}),
      });
    }

    if (path === '/app/v1/theme') {
      const id = u.searchParams.get('profile') || u.searchParams.get('profileId');
      const profile = id ? contentProfile(id, res) : null;
      if (id && !profile) return;
      return send(res, 200, themePayload(profile));
    }

    if (path === '/app/v1/settings' && req.method === 'GET') {
      const options = await catalogOptions();
      return send(res, 200, {
        // A debrid token is write-only. This shape carries `tokenSet` instead; the settings screen can
        // say "set" or "not set" and never receives the secret back over the network.
        settings: settings.redacted(settings.get()),
        defaults: settings.redacted(settings.DEFAULTS),
        themes: themeCatalog(),
        // The resolver's own view: which providers this build loaded, whether one is configured, and
        // what it last did. It cannot contain the token.
        debrid: debrid.status(),
        // The language names are returned so a settings screen can label the codes it is choosing
        // between without carrying its own translation table.
        // One entry per language: this map carries both ISO 639-2/T and the older bibliographic
        // spelling of the same language, and a screen that draws every key shows "French" twice.
        languageNames: ranking.LANG_UI,
        // The rows this hub can put on a home screen, so a settings screen offers an owner the choice
        // over exactly what exists here rather than a guessed-at list. A backend that hosts no rows of
        // its own simply omits the key, and the control does not appear anywhere.
        rows: registry.rows.map((r) => ({
          id: r.id, title: r.title, card: r.card || 'card', scope: r.scope || 'all',
        })),
        // The owner's virtual home rows and the raw material for making more. `catalogOptions` is one
        // entry per mounted provider catalogue, with the genres that catalogue says it publishes, so
        // the screen can offer a real choice on any hub without naming a provider or a genre here.
        categories: settings.get().categories,
        catalogOptions: options,
        // Live TV's published channels and groups, with the owner's current selection state. The
        // channel manager needs the list the playlist published, not the filtered one it shows.
        live: (() => {
          const p = registry.byId['live-tv'];
          return p && typeof p.channelList === 'function'
            ? {
              channels: p.channelList(), groups: p.channelGroups(),
              // What core/guide.js last saw: {configured, channels, programmes, updatedAt, error}.
              // The Live settings screen shows it under the guide address, and the wall's tiles
              // already carry `now`/`next` from the same source.
              guide: require('./core/guide').status(),
            }
            : { channels: [], groups: [] };
        })(),
      });
    }
    if (path === '/app/v1/settings' && req.method === 'PUT') {
      if (!requireAdminSession(req, res)) return;
      const raw = await readBody(req);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return send(res, 400, { error: 'expected a JSON object of settings' });
      }
      // Two shapes reach this route: the settings object itself, or that object wrapped in
      // `{ settings: ... }`, which is what our own screens send. Merging the wrapper as if it were one
      // more setting meant every change made from the interface was filed under a key nothing reads, and
      // the hub answered 200 without changing anything - a settings screen that looked saved and wasn't.
      const body = (raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings))
        ? raw.settings : raw;
      // The lock is changed only through its own route (it needs the current PIN, and the GET redacts
      // the hash). Settings screens send back the whole settings object they read, so an unmodified
      // `lock: {enabled, pinSet}` in this PUT must never be allowed to erase the stored hash.
      delete body.lock;
      if (Object.prototype.hasOwnProperty.call(body, 'theme') && !isSharedTheme(body.theme)) {
        return send(res, 400, {
          error: 'this theme is available on this TV only',
          requestedId: String(body.theme || ''),
          themes: themeCatalog().map((theme) => ({
            id: theme.id, name: theme.name, targets: theme.targets,
          })),
        });
      }
      const before = settings.get();
      const next = settings.set(body);
      const effects = {};
      // A community addon's configuration *is* its URL, so changing the hub's languages or size bands
      // means re-asking the addon: the answer it gave the old question is not an answer to the new one.
      effects.addonsResynced = addons.resyncSeeds().changed;
      const live = registry.byId['live-tv'];
      if (live && typeof live.reload === 'function'
        && ((before.live || {}).playlist !== (next.live || {}).playlist
          || before.languages.join(',') !== next.languages.join(','))) {
        live.reload();
        effects.liveReload = 'requested';
      } else if (live && typeof live.reselect === 'function') {
        // Same playlist, different selection: filtering the list already in memory is enough, and a
        // network fetch here would make a toggle in Settings wait on iptv-org.
        const was = before.live || {};
        const now = next.live || {};
        if (String(was.hidden || '') !== String(now.hidden || '')
          || String(was.groupsHidden || '') !== String(now.groupsHidden || '')
          || String(was.order || '') !== String(now.order || '')) {
          live.reselect();
          effects.liveSelection = 'applied';
        }
      }
      invalidateCaches();
      log('SETTINGS changed', JSON.stringify({
        languages: next.languages.join(',') || '(no filter)',
        hubName: next.hubName,
        playlist: (next.live || {}).playlist || '(none)',
        addons: effects.addonsResynced + ' remounted',
        rows: next.rows.hidden.length + ' hidden, ' + (next.rows.order.length ? 'owner order' : 'plugin order'),
        categories: next.categories.length + ' (' + next.categories.filter((c) => c.enabled !== false).length + ' on)',
        // Provider and on/off only: the token itself must never appear in a log, including this one.
        debrid: next.debrid.enabled
          ? (next.debrid.provider || 'no provider') + ', token ' + (next.debrid.token ? 'set' : 'missing')
          : 'off',
      }));
      return send(res, 200, {
        ok: true,
        settings: settings.redacted(next),
        debrid: debrid.status(),
        effects,
      });
    }

    if (path === '/app/v1/profiles' && req.method !== 'POST') {
      // Every verb but create lands here: a listing is a read, and POST is the one thing this path also
      // means (a new profile), so the method guard is what keeps a create from being answered with a list.
      return send(res, 200, {
        profiles: store.profiles().map((p) => ({
          ...wireProfile(p),
          prefs: prefs.resolve(p),
          rows: registry.rows.filter((r) => rowVisible(r, p)).map((r) => r.id),
        })),
      });
    }

    // build 96 loop: the profile gate is where a household starts every evening, and a face with nothing
    // under it says only WHO, never WHAT waits there. Two titles per person from the catalogue cache and
    // the progress file — no addon round trips, so the gate stays instant even on a cold hub. Screens use
    // it to hang a resume chip under each avatar; a person with no history simply gets no chip.
    if (path === '/app/v1/recents' && req.method === 'GET') {
      const out = [];
      for (const p of store.profiles()) {
        const ids = (store.continueIdentities(p.id, 2) || [])
          .filter((id) => id && !String(id).startsWith('norm:'));
        const recents = [];
        for (const id of ids) {
          const it = itemCache.get(String(id));
          const pr = store.progressFor(p.id, id);
          if (!it || !pr || !(Number(pr.positionMs) > 0)) continue;
          // A chip under a face promises what that person can open tonight. A title this profile could
          // never see on home or search must not wait under their avatar: an adult name under a child's
          // face is the leak parents notice first. Same engine as every other path - the rating facts
          // plus this profile's own ceiling and xxx switch - so a chip can never disagree with the shelf.
          const known = ratings.know(id, it);
          const tier = Number(known.tier);
          const minAge = Number(known.minAge);
          if (p.kind === 'kids') {
            const missingEvidence = it.type === 'movie' || it.type === 'series'
              ? known.defaulted && !known.inferred : false;
            if (minAge > maturityRule.ceilingOf(p) || tier === 3 || missingEvidence) continue;
          } else if (tier === 3 && !prefs.resolve(p).xxxEnabled) {
            continue;
          }
          // File-based titles carry their whole filename into the chip: bracket sizes and seeder counts
          // are bookkeeping, not a name nobody reads under a face.
          // Trim before the extension cut: the bracket split leaves the tail carrying its separator
          // space, and an anchored regex never sees the extension behind it.
          const chipTitle = String(id).startsWith('ci:')
            ? String(it.title || '').split('[')[0].trim().replace(/\.(mkv|mp4|avi|mk3d)$/i, '')
            : String(it.title || '');
          recents.push({
            identity: id,
            type: it.type || 'movie',
            title: chipTitle,
            poster: it.poster || null,
            positionMs: Number(pr.positionMs) || 0,
            durationMs: Number(pr.durationMs) || 0,
          });
        }
        out.push({ id: p.id, name: p.name || '', kind: p.kind || 'adult', recents });
      }
      return send(res, 200, { profiles: out });
    }

    // Create, change and remove a profile on whichever backend owns the household. A PIN set here is
    // verified by this process and never read back, which is what turns "ask for four digits" from
    // theatre into a gate.
    if (path === '/app/v1/profiles' && req.method === 'POST') {
      // The household Settings lock protects the whole administration surface, including profile
      // creation. Profile *unlock* below stays reachable without this capability: it proves a
      // profile's own PIN and must not become circular when an owner needs either proof.
      if (!requireAdminSession(req, res)) return;
      const body = await readBody(req);
      /* The ceiling a new profile starts behind is the whole point of the household's locks, so choosing it is
         an adult act: a Kids profile is held to the hub's ceiling by its rules whatever the number on it says,
         and an adult one has no ceiling at all. A hub where nobody has a PIN yet adds freely. */
      if (body && body.kind !== 'kids' && !adultProofOk(body)) return refuseAdult(res, body, 'add a profile');
      const out = store.addProfile(body);
      if (out.error) return send(res, 400, { error: out.error });
      invalidateCaches();
      return send(res, 200, { ok: true, profile: wireProfile(out.profile) });
    }
    m = /^\/app\/v1\/profiles\/([^/]+)$/.exec(path);
    if (m && (req.method === 'PUT' || req.method === 'PATCH')) {
      if (!requireAdminSession(req, res)) return;
      const body = await readBody(req);
      const patch = {};
      for (const k of ['name', 'kind', 'age', 'languages', 'rules', 'prefs', 'pin', 'pinRequired', 'avatar']) {
        if (body && body[k] !== undefined) patch[k] = body[k];
      }
      // A face is the profile's own choice, and it travels as a path this backend serves, so a TV never
      // needs an image host to draw its start screen.
      if (patch.avatar !== undefined) {
        const v = String(patch.avatar).trim().slice(0, 400);
        if (v && !v.startsWith('/') && !/^https?:\/\//.test(v)) return send(res, 400, { error: 'avatar must be a path this backend serves or an http(s) URL' });
        patch.avatar = v;
      }
      // A PIN and the wish to be asked for one are a single decision, not two fields that happen to sit next
      // to each other. A stored number with no flag is a gate that never opens; the flag without a number is
      // a wall that checks nothing - one profile was left standing behind exactly that when a test PIN was
      // deleted, and an older client could put any household there. So the backend keeps them together and
      // refuses to hold the half-state at all.
      if ('pin' in patch) {
        const v = patch.pin == null ? '' : String(patch.pin).trim().slice(0, 12);
        // The television, the web pad and the hub all promise the same thing: a profile PIN is 4 to 8
        // digits. A shorter number stored by an older client left a profile its own gate could never
        // accept, so new numbers are held to the rule even when a client forgets to ask.
        if (v && (v.length < 4 || v.length > 8)) {
          return send(res, 400, { error: 'a profile PIN is 4 to 8 digits' });
        }
        // The client sends digits; the box keeps a scrypt hash and a per-profile salt, never the digits.
        patch.pinHash = v ? hashPin(v) : null;
        patch.pin = null;
        patch.pinRequired = !!v;
      } else if (patch.pinRequired === true) {
        const held = store.profile(m[1]);
        if (!held || !profileHasPin(held)) {
          return send(res, 400, { error: 'set a PIN before asking for one' });
        }
      }
      /* A lock that anyone who reaches Settings can take off is not a lock. The number already on a
         profile has to be produced before the profile's own settings - its PIN, its mode, its ceiling,
         the rules that decide what it may see - can be moved, so one household member cannot quietly
         change another's gate, and a child cannot lift their own ceiling by posting parameters. */
      /* `store.profile(id)` falls back to the household's first profile when the id is unknown, and a lock is
         judged against the person named in the URL or against nobody: the record is looked up by id here, so a
         request for a profile that does not exist is answered 404 further down instead of being refused with
         somebody else's PIN. */
      const held = store.profiles().find((p) => String(p.id) === String(m[1]));
      /* And the id has to exist. `store.patchProfile` builds a record out of a patch for a profile it has never
         heard of, which is a second way to mint a profile - one that answered to no rule on the create route at
         all, since it was never a create. */
      if (!held) return send(res, 404, { error: 'no such profile', id: m[1] });
      const holdsGate = ['pin', 'pinHash', 'pinRequired', 'kind', 'age', 'rules', 'prefs', 'languages'].some((k) => k in patch);
      if (held && profileHasPin(held) && holdsGate) {
        const given = !body || body.pinCurrent == null ? '' : String(body.pinCurrent).trim();
        if (!pinMatches(held, given)) {
          log('PROFILE LOCK REFUSED', m[1], 'gate change without the current PIN');
          return send(res, 403, { error: 'this profile is locked: its current PIN is needed to change that', locked: m[1] });
        }
      }
      /* That lock only speaks for a profile which has a number of its own. A profile with none — the one a child
         minted this afternoon — can still have its ceiling lifted, so the ceiling is guarded on its own terms as
         well: into the adult band, up past the age a child was held to, or rewriting the filters a Kids profile
         is screened by. Producing that profile's own number answers this too, deliberately: the request carries
         one field, and a change asked for twice would leave a screen holding two answers for it. */
      const ownProof = !!(held && profileHasPin(held) && pinMatches(held, proofGiven(body)));
      if (isAdultChange(held, patch) && !ownProof && !adultProofOk(body)) {
        return refuseAdult(res, body, 'change that profile');
      }
      if (!Object.keys(patch).length) return send(res, 400, { error: 'nothing to change' });
      const updated = store.patchProfile(m[1], patch);
      if (!updated) return send(res, 404, { error: 'no such profile', id: m[1] });
      invalidateCaches();
      return send(res, 200, { ok: true, profile: wireProfile(store.profile(m[1])) });
    }
    if (m && req.method === 'DELETE') {
      if (!requireAdminSession(req, res)) return;
      /* Removing a person takes their gate down with them, so the number on the profile has to be produced to
         remove it. Without this, every lock in this file could be undone by a DELETE that asks nothing — a child
         cannot lift their own ceiling, but they could delete the profile that had it and start a new one.
         `store.profile(id)` falls back to the household's first profile when the id is unknown, so the lock is
         looked up by id in the list itself: the number compared has to be the one on the person being removed. */
      const body = await readBody(req);
      const held = store.profiles().find((p) => String(p.id) === String(m[1]));
      if (held && profileHasPin(held)) {
        const given = !body || body.pinCurrent == null ? '' : String(body.pinCurrent).trim();
        if (!pinMatches(held, given)) {
          log('PROFILE LOCK REFUSED', m[1], 'removal without the current PIN');
          return send(res, 403, { error: 'this profile is locked: its current PIN is needed to remove it', locked: m[1] });
        }
      } else if (!adultProofOk(body)) {
        /* A profile with no number on it has none to produce, which is exactly the profile a child can add in the
           morning and erase at night — the evidence of an afternoon spent in somebody else's ceiling. So removal
           is an adult act here too, answered by the number of an adult profile, and a hub where nobody has one
           still lets the household tidy itself freely. */
        return refuseAdult(res, body, 'remove a profile');
      }
      const out = store.removeProfile(m[1]);
      if (out.error) return send(res, 400, { error: out.error });
      invalidateCaches();
      return send(res, 200, { ok: true, removed: out.removed });
    }
    m = /^\/app\/v1\/profiles\/([^/]+)\/unlock$/.exec(path);
    if (m && req.method === 'POST') {
      if (!unlockAllowed(m[1])) {
        return send(res, 429, { error: 'too many attempts; wait a few minutes', retryAfterMs: 300000 });
      }
      const body = await readBody(req);
      const held = store.profileById(m[1]);
      if (!held) return send(res, 404, { error: 'no such profile' });
      const asked = String((body && body.pin) || '');
      if (!profileHasPin(held)) return send(res, 200, { ok: true, unlocked: m[1], noPin: true });
      if (pinMatches(held, asked)) {
        unlockSucceeded(m[1]);
        return send(res, 200, {
          ok: true,
          unlocked: m[1],
          tubeSession: !OFFLINE_PREVIEW ? tubeAccount.unlocked(tubeAccountProfile(m[1]), adminClientKey(req)) : undefined,
        }, 'application/json', { 'Cache-Control': 'no-store' });
      }
      unlockFailed(m[1]);
      return send(res, 403, { error: 'wrong PIN', unlocked: null });
    }

    if (path === '/app/v1/home') {
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      const ctx = makeCtx(profile, HEALTH_BUDGET_MS, req.headers['accept-language']);
      // Rows build in parallel, each inside the home budget: /app/v1/home never waits on a slow
      // upstream, it answers from addon cache and degrades to a shorter row. The owner's categories are
      // virtual rows built the same way and appended after the plugin rows, so a category from a slow
      // or removed addon becomes an empty row here and is dropped below like any other.
      // `home: false` marks a row as a section rather than a shelf: the Movies and Series rows answer
      // the nav tab and /app/v1/row/<id>, but Home keeps its curated shape without two more strips of
      // the entire library.
      const rowsToBuild = registry.rows.filter((r) => rowVisible(r, profile) && r.home !== false)
        .concat(enabledCategoryRows().filter((r) => rowVisible(r, profile)));
      const packT0 = performance.now();
      const rowTimes = new Map();
      const built = await Promise.all(
        rowsToBuild.map(async (row) => {
          const rowT0 = performance.now();
          const shared = homeDiscovery.sharesPreview(row);
          const rowMax = row.max || ROW_MAX;
          const cap = shared ? Math.max(rowMax, SECTION_MAX) : rowMax;
          const full = await buildRow(row, ctx, HOME_BUDGET_MS, cap);
          // Preview selection runs after policy and maturity checks. Keep the section's depth so a
          // viewer can still open titles already featured on a different Home shelf.
          const previewLimit = row.card === 'genre' ? rowMax
            : Math.min(rowMax, shared ? HOME_ROW_MAX : HOME_UTILITY_MAX);
          // A row that can read the viewer's own history writes its headline per request —
          // "Because you watched City Hunter", not a template. `label` falls back to the static
          // title when it has nothing to say, so every consumer still always receives a string.
          const title = typeof row.label === 'function'
            ? (await Promise.resolve(row.label(ctx)).catch(() => null)) || row.title
            : row.title;
          rowTimes.set(row.id, Math.round(performance.now() - rowT0));
          return {
            id: row.id,
            title,
            card: row.card,
            order: row.order,
            scope: row.scope || 'all',
            total: full.length,
            previewLimit,
            items: full,
          };
        }),
      );
      // One line per slow screen, never per request: total pack time plus every leg that crossed
      // SLOW_ROW_LOG_MS, worst first. This is the attribution the rule storms kept hiding - when a
      // viewer stares at skeletons for three seconds, the log now says which shelf spent them.
      const packMs = Math.round(performance.now() - packT0);
      const slowLegs = [...rowTimes.entries()].filter(([, ms]) => ms >= SLOW_ROW_LOG_MS)
        .sort((a, b) => b[1] - a[1]);
      const slowRows = slowLegs.map(([id, ms]) => id + ':' + ms + 'ms');
      if (slowRows.length || packMs >= SLOW_PACK_LOG_MS) {
        // Both sinks fire from one trigger so they can never disagree about what happened: the log line
        // for whoever has the file open, the ledger for whoever asks /healthz.
        slowpacks.noteScreen(packMs, slowLegs.map(([id, ms]) => ({ id, ms })));
        log('HOME PACK', 'total=' + packMs + 'ms', 'rows=' + built.length,
          slowRows.length ? 'slow=' + slowRows.join(',') : 'slow=none');
      }
      // Owner order, applied once the rows exist: names in `rows.order` come first in that sequence and
      // everything else keeps the order its plugin asked for, so a hub gains a row plugin and the screen
      // still places it sensibly without the owner having to re-list every row.
      // A profile's own order runs first, then the household's, then the plugin's. This is what lets one
      // person put Live TV above the shelves and another leave the default.
      const localOrder = (profile.prefs && profile.prefs.rows && Array.isArray(profile.prefs.rows.order))
        ? profile.prefs.rows.order : [];
      const globalOrder = (settings.get().rows || {}).order || [];
      const wanted = [...localOrder, ...globalOrder.filter((id) => !localOrder.includes(id))];
      if (wanted.length) {
        const rank = new Map(wanted.map((id, i) => [id, i]));
        built.sort((a, b) => (rank.has(a.id) ? rank.get(a.id) : wanted.length)
          - (rank.has(b.id) ? rank.get(b.id) : wanted.length));
      }
      // Then one pass over the finished screen: billboard to the front, and not the same title twice
      // (see arrangeHome). Every row is already built and ruled, so this costs nothing but a Set.
      // A row that ends up with nothing in it is not a shelf with no posters on it: it is a heading over
      // an empty strip, which is what "the tiles below are empty" really was. A cold addon cache, a strict
      // language allowlist or a maturity rule can each empty a row, and the honest answer is that this
      // screen has no such row right now.
      const filled = built.filter((r) => r.items.length);
      if (filled.length !== built.length) {
        log('HOME', 'dropped empty row(s):', built.filter((r) => !r.items.length).map((r) => r.id).join(','));
      }
      // Every tile carries this viewer's own match percentage and one shared definition of "New".
      // The fingerprint is built from data/progress.json only; no recommendation service is involved.
      const arranged = arrangeHome(filled);
      await taste.decorate(ctx, arranged.flatMap((r) => r.items));
      return send(res, 200, {
        xxxEnabled: ctx.prefs.xxxEnabled,
        rows: arranged.map(({ previewLimit, ...row }) => ({ ...row, items: shelfItems(row.items) })),
      });
    }

    if (path === '/app/v1/games') {
      // Games are not titles: they carry `playUrl` and a controller flag instead of sources, which
      // is why they ride their own endpoint. Built-in shelves answer at once; game-carrying addons
      // are asked in parallel from cache, and a dead one costs a cached miss, never a hung request.
      return send(res, 200, { rows: await gamesApi.rows() });
    }

    if (path === '/app/v1/tube/library' && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      const body = await readBody(req);
      const watchLater = body?.watchLater;
      const history = body?.history;
      const now = Date.now();
      const checkedList = (edits, valid) => Array.isArray(edits) && edits.length <= 1000
        && edits.every((edit) => /^yt:[A-Za-z0-9_-]{11}$/.test(edit?.identity)
          && Number.isSafeInteger(edit.at) && edit.at > 0 && edit.at <= now + 5 * 60_000 && valid(edit));
      const checkedMs = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 7 * 24 * 60 * 60_000;
      if (typeof body?.profile !== 'string' || !body.profile
          || !checkedList(watchLater, (edit) => typeof edit.add === 'boolean')
          || !checkedList(history, (edit) => checkedMs(edit.positionMs) && checkedMs(edit.durationMs))) {
        return send(res, 400, { error: 'Provide a profile and valid ScenixTube library changes' });
      }
      const profile = contentProfile(body.profile, res);
      if (!profile) return;
      const row = registry.byId['row:scenix-tube-home'];
      if (!row || !rowVisible(row, profile)) return send(res, 403, { error: 'ScenixTube is hidden for this profile' });
      const ctx = makeCtx(profile, HEALTH_BUDGET_MS, req.headers['accept-language']);
      const items = await buildRow(row, ctx, undefined, Math.max(SECTION_MAX, 400));
      const byId = new Map(items.map((item) => [item.identity, item]));
      // Both the phone and the TV can write, but only the profile's eligible clips can cross the Hub.
      // An unavailable clip stays in the TV's outbox and can rejoin the shared library on a later pass.
      const allowedSaves = watchLater.filter((edit) => byId.has(edit.identity));
      const allowedHistory = history.filter((edit) => byId.has(edit.identity));
      for (const edit of allowedSaves) store.syncTubeList(profile.id, edit.identity, edit);
      for (const edit of allowedHistory) store.syncTubeHistory(profile.id, edit.identity, edit);
      // The TV can discard these operations as soon as it receives the snapshot. Persist first.
      if ((allowedSaves.length || allowedHistory.length) && !store.flush()) {
        return send(res, 503, { error: 'Could not save the ScenixTube library. Try again.' });
      }
      const card = (identity) => {
        const { name, title, thumb, thumbnail, poster, durationMs, tubeChannel } = byId.get(identity);
        return { identity, title: title || name, thumb: thumb || thumbnail || poster, durationMs,
          meta: tubeChannel?.name || '' };
      };
      return send(res, 200, {
        profile: profile.id,
        eligible: [...byId.keys()],
        watchLater: store.myListIds(profile.id, 1000).filter((id) => byId.has(id)).slice(0, 100)
          .map((id) => ({ ...card(id), at: store.tubeListEditedAt(profile.id, id) })),
        history: store.tubeHistoryIds(profile.id, 1000).filter((id) => byId.has(id)).slice(0, 100)
          .map((id) => ({ ...card(id), ...store.tubeHistoryEntry(profile.id, id) })),
      });
    }

    if (path === '/app/v1/tube' && req.method === 'GET') {
      const profile = contentProfile(u.searchParams.get('profile'), res);
      if (!profile) return;
      const row = registry.byId['row:scenix-tube-home'];
      if (!row || !rowVisible(row, profile)) return send(res, 403, { error: 'ScenixTube is hidden for this profile' });
      const ctx = makeCtx(profile, HEALTH_BUDGET_MS, req.headers['accept-language']);
      const items = await buildRow(row, ctx, undefined, Math.max(SECTION_MAX, 400));
      const visible = new Set(items.map((item) => item.identity));
      return send(res, 200, {
        items: shelfItems(items),
        history: store.tubeHistoryIds(profile.id, 1000).filter((id) => visible.has(id)).slice(0, 100),
        watchLater: store.myListIds(profile.id, 1000).filter((id) => visible.has(id)),
        followed: Array.isArray(profile.tubeFollowedChannels) ? profile.tubeFollowedChannels : [],
      });
    }

    if (path === '/app/v1/tube/follow' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body?.profile || !/^UC[A-Za-z0-9_-]{22}$/.test(body.channel) || typeof body.follow !== 'boolean') {
        return send(res, 400, { error: 'Choose a ScenixTube channel and profile' });
      }
      const profile = contentProfile(body.profile, res);
      if (!profile) return;
      const row = registry.byId['row:scenix-tube-home'];
      if (!row || !rowVisible(row, profile)) return send(res, 403, { error: 'ScenixTube is hidden for this profile' });
      if (body.follow) {
        const ctx = makeCtx(profile, HEALTH_BUDGET_MS, req.headers['accept-language']);
        const items = await buildRow(row, ctx, undefined, Math.max(SECTION_MAX, 400));
        if (!items.some((item) => item.tubeChannel?.id === body.channel)) {
          return send(res, 404, { error: 'This channel is unavailable for the current profile' });
        }
      }
      const latest = contentProfile(body.profile, res);
      if (!latest) return;
      const previous = Array.isArray(latest.tubeFollowedChannels) ? latest.tubeFollowedChannels : [];
      const remaining = previous.filter((id) => id !== body.channel);
      const followed = body.follow ? [body.channel, ...remaining].slice(0, 100) : remaining;
      const changed = store.patchProfile(profile.id, { tubeFollowedChannels: followed });
      if (!changed || changed.error) return send(res, 503, { error: 'Could not save this channel. Try again.' });
      return send(res, 200, { followed });
    }

    m = /^\/app\/v1\/row\/([^/]+)$/.exec(path);
    if (m) {
      // Plugin rows come from the registry; a category is a virtual row that exists only in settings.
      // Both answer the same shape, which is what lets "See all" open an owner-made shelf too.
      const row = registry.rows.find((r) => r.id === m[1]) || categoryById(m[1]);
      if (!row) return send(res, 404, { error: 'no such row', rowId: m[1] });
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      if (!rowVisible(row, profile)) {
        return send(res, 403, { error: 'row not for this profile', rowId: row.id, scope: row.scope });
      }
      const ctx = makeCtx(profile, HEALTH_BUDGET_MS, req.headers['accept-language']);
      // A section page is the shelf itself, so it gets the deeper cap — but a row that says "I am a
      // wall" (rows/live.js declares 700 channels) gets its own number. Capping a 358-channel wall at
      // 120 is how the remote's zap ring ran out of channels it had never heard of.
      const cap = Math.max(SECTION_MAX, Number(row.max) || 0);
      const items = await buildRow(row, ctx, undefined, cap);
      await taste.decorate(ctx, items);
      const title = typeof row.label === 'function'
        ? (await Promise.resolve(row.label(ctx)).catch(() => null)) || row.title
        : row.title;
      return send(res, 200, {
        id: row.id, title, card: row.card, order: row.order, scope: row.scope || 'all',
        xxxEnabled: ctx.prefs.xxxEnabled,
        items: shelfItems(items),
      });
    }

    if (path === '/app/v1/live/channels') {
      // The channel manager's list, and the zap ring's list, from one place: the live row itself, with
      // the profile's rules and lineup already applied. `channels` is in zap order — the order the
      // remote walks — and `unlisted` says how many channels the profile's lineup is holding back, so a
      // screen can say "your lineup shows 12 of 358" instead of quietly hiding the rest.
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      const row = registry.rows.find((r) => r.id === 'live');
      const live = registry.byId['live-tv'];
      if (!row) {
        return send(res, 200, {
          channels: [], lineup: { only: [], order: [], hidden: [] },
          status: { playlist: null, channels: 0, lastError: 'this hub has no live row' },
        });
      }
      if (!rowVisible(row, profile)) {
        return send(res, 403, { error: 'live TV is not for this profile', scope: row.scope });
      }
      const ctx = makeCtx(profile, HEALTH_BUDGET_MS);
      const items = await buildRow(row, ctx, LIVE_WALL_BUDGET_MS, LIVE_WALL_MAX);
      const local = (profile.prefs && profile.prefs.live) || {};
      const manage = u.searchParams.get('manage') === '1';
      const wall = manage ? await pipeline(await channelItems(ctx), ctx, null,
        { prewarm: false, manageLive: true }) : await channelItems(ctx);
      // The lineup vocabulary is the profile's channel ids. The provider's tvg id would be nicer for
      // a person editing by hand, but the prefs editor, the live-health numbers and the zap ring all
      // speak `norm:<slug>` today, so the wall's identity is the lineup key everywhere. `channel` is
      // still published so a future editor can show the operator's name beside it.
      const only = Array.isArray(local.only) ? local.only : [];
      const order = Array.isArray(local.order) ? local.order : [];
      const hiddenLocal = Array.isArray(local.hidden) ? local.hidden : [];
      const groupsHidden = Array.isArray(local.groupsHidden) ? local.groupsHidden : [];
      const channelOf = (it) => (it.live && it.live.channel) || it.identity;
      // In the lineup = it is one of the profile's chosen channels: in the watch-only gate OR anywhere
      // in the favourites order. Order alone still means "chosen" — the gate only decides whether the
      // OTHER channels are hidden from Live TV, not whether these belong to the viewer.
      const inLineup = (it) => only.includes(it.identity) || only.includes(channelOf(it))
        || order.includes(it.identity) || order.includes(channelOf(it));
      const projectChannel = (it) => {
          const lv = it.live || {};
          return {
            identity: it.identity,
            channel: channelOf(it),
            name: it.title,
            group: (it.genres || [])[0] || '',
            groups: it.genres || [],
            logo: it.logo || it.poster || null,
            number: lv.number || null,
            quality: lv.quality || null,
            health: lv.health || 'unknown',
            error: lv.error || null,
            checkedAt: lv.checkedAt || null,
            now: lv.now || null,
            next: lv.next || null,
            inLineup: inLineup(it),
            languages: it.languages || null,
          };
        };
      return send(res, 200, {
        xxxEnabled: ctx.prefs.xxxEnabled,
        channels: items.map(projectChannel),
        ...(manage ? { editable: wall.map(projectChannel) } : {}),
        lineup: { only, order, hidden: hiddenLocal, groupsHidden },
        unlisted: Math.max(0, (wall?.length ?? 0) - items.length),
        groups: (() => {
          const set = new Set();
          for (const it of (manage ? wall : items)) for (const g of it.genres || []) set.add(g);
          return [...set].sort((a, b) => a.localeCompare(b));
        })(),
        // Why the wall is what it is: the playlist address, how many channels it published, and the
        // last thing that went wrong fetching it. A wall that came up empty after a DNS blip used to
        // be indistinguishable from a hub with no live TV at all.
        status: (live && typeof live.status === 'function')
          ? live.status()
          : { playlist: null, channels: 0, lastError: null },
      });
    }

    // Name completion while typing: a prefix of a title, answered from the tile cache already in
    // memory. No add-on is contacted, so the answer lands while the finger is still on the key.
    if (path === '/app/v1/search/suggest') {
      const q = u.searchParams.get('q') || '';
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      return send(res, 200, suggestNames(q, profile));
    }

    if (path === '/app/v1/search') {
      const q = u.searchParams.get('q') || '';
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      const ctx = makeCtx(profile, HEALTH_BUDGET_MS, req.headers['accept-language']);
      const allowAdult = ctx.prefs.xxxEnabled;
      if (!allowAdult && ratings.isAdultQuery(q)) return send(res, 200, { q, items: [] });
      // Two sources of answers, one pipeline: what the hub already carries (instant, offline) and any
      // addon whose catalog declares a search extra. Both then pass the same profile rules.
      const local = ctx.library().then(items => searchLibrary(items, q, ctx.prefs, ctx.languageHeader));
      const pages = registry.providers.map(async (provider) => {
        if (typeof provider.catalog !== 'function') return [];
        const adult = ADULT_PROVIDER_ID.test(String(provider.id || ''))
          || provider.legacy?.manifest?.behaviorHints?.adult === true;
        if (adult && !allowAdult) return [];
        const catalogs = await withBudget(Promise.resolve().then(() => provider.catalogs?.()), CATALOG_BUDGET_MS, [], 'search catalogs');
        return Promise.all((catalogs || []).map(async catalog => {
          const searchable = (catalog.extra || []).includes('search');
          if (!searchable && !(adult && ratings.isAdultQuery(q))) return { items: [] };
          const found = await ctx.catalog(provider.id, catalog.id, searchable ? { search: q } : {}, SEARCH_BUDGET_MS);
          const items = Array.isArray(found) ? (adult ? found.map(it => ({ ...it, _adultContent: true })) : found) : [];
          return searchable ? { items } : { seed: true, items: items.slice(0, 12) };
        }));
      });
      const [matches, providers] = await Promise.all([local, Promise.all(pages)]);
      const results = providers.flat();
      const seeds = results.filter(page => page.seed).flatMap(page => page.items).slice(0, 48);
      const candidates = [...matches, ...results.filter(page => !page.seed).flatMap(page => page.items), ...seeds];
      // build 96 loop: a night when every addon naps must still answer what this hub has already shown
      // somebody. The tile cache holds every identity that ever reached a screen; scanning it costs
      // microseconds and keeps search honest exactly when the network is not answering anything.
      const needle = q.trim().toLowerCase();
      if (needle) {
        // An addon the household switched off must not speak through the cache either: a tile remembers
        // WHICH addons carried it, and when every one of them is disabled the memory is exactly as stale
        // as the addon would have been live. Items without a recorded source (native providers, catalog
        // merges) keep their place — they were never switchable in the first place.
        // Disabled AND removed add-ons are both silent now: a tile carried only by either is exactly as
        // stale as the add-on would be live, and search must not speak for them through the cache.
        const offIds = deadAddonIds();
        const seenIds = new Set(candidates.map((c) => c && c.identity));
        for (const it of itemCache.values()) {
          const title = String((it && it.title) || '').toLowerCase();
          if (!title) continue;
          if (!(title.includes(needle) || needle.includes(title))) continue;
          if (seenIds.has(it.identity)) continue;
          const srcs = Array.isArray(it._addons) ? it._addons : [];
          if (srcs.length && srcs.every((id) => offIds.has(String(id)))) continue;
          // No recorded carriers: the identity prefix still names an add-on this household removed.
          if (!srcs.length && ghostIdentity(it.identity, offIds)) continue;
          seenIds.add(it.identity);
          candidates.push(it);
        }
      }
      const kept = await pipeline(candidates, ctx);
      const items = kept.slice(0, SEARCH_MAX);
      // A search hit the viewer can see is a tile the next tap will ask for by identity. If search
      // results are the one place the tile cache was not filled, a first tap on a fresh result is
      // cold: the addon meta has to beat the route budget from scratch, and "not found" appears
      // where a result card was on screen a second ago.
      rememberItems(items);
      await taste.decorate(ctx, items);
      const viewer = store.profileById(profile.id);
      const visible = viewer ? items.filter(it => !hiddenIdentity(viewer, it.identity, it)) : [];
      return send(res, 200, { q, items: shelfItems(visible) });
    }

    if (path === '/app/v1/genre') {
      const genre = (u.searchParams.get('name') || u.searchParams.get('genre') || '').trim();
      if (!genre) return send(res, 400, { error: 'genre name required' });
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      const ctx = makeCtx(profile, SEARCH_BUDGET_MS);
      // A category is a genre query, not a title-word search: "Crime" must bring crime films, not
      // films whose name happens to contain Crime. And a category page must hold the CATEGORY, not
      // one page of one addon: the cached library answers instantly AND the addons' live genre
      // shelves are always asked alongside it, so the grid keeps going past the first cached page.
      const local = await Promise.race([
        ctx.library().catch(() => []),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve([]), 1500);
          if (t.unref) t.unref();
        }),
      ]);
      const want = genre.toLowerCase();
      const held = (local || []).filter((it) => (it.genres || [])
        .some((g) => String(g).toLowerCase() === want));
      // A tile carries a slug ("sci-fi"); addons match their genre word exactly ("Sci-Fi"). The
      // library's own spelling resolves the tile back to the word the addons actually filter on.
      let display = genre;
      for (const it of held.slice(0, 40)) {
        const exact = (it.genres || []).find((g) => String(g).toLowerCase() === want);
        if (exact) { display = String(exact); break; }
      }
      // A canonical tile with nothing cached yet: the tile's slug still has to become the word the
      // addons filter on, or the page answers zero for a spelling mismatch and not for an absence.
      if (!held.length) display = shelves.resolveGenreName(genre);
      // The cache answers now and the addons answer too — always both. A category page that only
      // reads the cache is one addon's first page wearing a genre's clothes; the live genre shelves
      // are what makes the grid deep enough to keep scrolling.
      const live = await shelves.genreTitles(ctx, display,
        { limit: SEARCH_MAX * 3, budget: SEARCH_BUDGET_MS }).catch(() => []);
      const raw = merge.dedupe([...held, ...(live || [])], registry.priorities);
      const items = generalItems('genre', await pipeline(raw, ctx),
        !!(ctx.prefs && ctx.prefs.xxxEnabled)).slice(0, SEARCH_MAX * 4);
      rememberItems(items);
      await taste.decorate(ctx, items);
      return send(res, 200, { genre, items: shelfItems(items) });
    }

    if (path === '/app/v1/addon-catalog') {
      const addonId = (u.searchParams.get('addon') || '').trim();
      const catalogId = (u.searchParams.get('catalog') || '').trim();
      const provider = registry.byId[addonId];
      if (!provider || typeof provider.catalog !== 'function' || !catalogId) {
        return send(res, 404, { error: 'no such addon catalog' });
      }
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      const ctx = makeCtx(profile, SEARCH_BUDGET_MS);
      const raw = await withBudget(
        Promise.resolve().then(() => provider.catalog(catalogId, {})),
        SEARCH_BUDGET_MS, [], 'catalog ' + addonId + '/' + catalogId,
      );
      const items = generalItems('addon-catalog:' + addonId,
        await pipeline(raw || [], ctx), !!(ctx.prefs && ctx.prefs.xxxEnabled)).slice(0, 120);
      rememberItems(items);
      await taste.decorate(ctx, items);
      return send(res, 200, { addon: addonId, catalog: catalogId, items: shelfItems(items) });
    }

    m = /^\/app\/v1\/meta\/(.+)$/.exec(path);
    if (m) {
      const identity = m[1];
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      // A viewer opening a detail page must not wait on a slow addon, so this route answers inside
      // META_BUDGET_MS and serves a cached/partial item when the upstream call is still running. That
      // is the right trade for a person holding a remote and the wrong trade for a background learner:
      // a learner that keeps being served the partial item never teaches the hub anything, which is how
      // a catalogue of 1500 titles ended up with 21 known languages. `?budgetMs=` buys a longer wait for
      // exactly that job, clamped so a typo cannot make the hub wait on an addon forever.
      const askedBudget = Number(u.searchParams.get('budgetMs'));
      const budget = Number.isFinite(askedBudget) ? Math.min(20000, Math.max(300, askedBudget)) : META_BUDGET_MS;
      const ctx = makeCtx(profile, budget);
      // The title's own picture choice (task-10) reaches the ranking rule on this route too, so the list a
      // viewer is reading is ordered the way their next press will seat — the sheet never shows a copy as
      // "best" that the picker is going to ignore.
      ctx.qualityTier = store.qualityFor(profile.id, qualityCore.titleKey(identity));
      // The client knows the tile's type; passing it stops an addon guessing the wrong one.
      const requestedEpisode = { season: u.searchParams.get('season'), episode: u.searchParams.get('episode') };
      const item = await ctx.resolve(identity, u.searchParams.get('type'), requestedEpisode);
      if (!item) {
        // An upstream that is still past its budget is not an absence: answer the hub's warming bargain
        // (the same one the play route makes) so the app retries and the same tap succeeds. A settled
        // silence — the addon answered, and answered nothing — keeps the honest 404.
        if (addons.pendingFor(identity)) {
          return send(res, 503, {
            error: 'warming', warming: true, retryAfterMs: 1500, identity,
            detail: 'the hub is still asking its addons for this title',
          });
        }
        return send(res, 404, { error: 'not found', identity });
      }
      const detailEpisode = episodeOf(item, requestedEpisode.season, requestedEpisode.episode);
      if (detailEpisode) {
        item.sources = merge.rankSources([
          ...cachedEpisodePacks(item, detailEpisode), ...(item.sources || []).filter((source) => !source._exactEpisode),
        ], registry.priorities);
      }
      // The same healing as the play walk: a cached tile can still carry proposal cards written before
      // the intake filter existed, and the detail picker would offer "Join the Discord server" as a copy.
      if (Array.isArray(item.sources) && item.sources.some(addons.util.isProposalCopy)) {
        item.sources = item.sources.filter((s) => !addons.util.isProposalCopy(s));
      }
      const metaDrops = [];
      const [kept] = await pipeline([item], ctx, metaDrops);
      // Anything already measured is free, so the detail page shows the same status the play path
      // will use. Nothing here waits on the network: the meta response is exactly as fast as it was.
      // Files first, and only from caches: the ranking rule reads the languages a copy states, and it can
      // only do that if the tracks are on the source before the rule runs. The detail page is where that
      // measurement is worth having — it is what turns "audio language not stated" into "Hindi audio".
      const attached = kept
        ? attachTracks(kept.sources || [], detailEpisode || wantFromStreamId(kept.streamId || identity),
          kept.streamId || identity) : 0;
      if (kept && probe.ENABLED) {
        // The stream index is keyed by the address that was fetched — for a series that is the episode,
        // not the show, so every lookup below has to use the same key or it finds nothing.
        peekPass(kept.sources || [], kept.streamId || identity);
        await rerank(kept, ctx); // the rule turns any measurement into status + tagline on each source
      } else if (kept && attached) {
        // Probing off, but the files spoke: rank on what they said. The rule still refuses to set
        // status/tagline without a measurement, so the response keeps its old shape.
        await rerank(kept, ctx);
      }
      // Task-57: seat trusted copies first whatever this branch did. The seating step keeps the
      // rule's quality order INSIDE each trust group, so this also covers the branch where neither a
      // measurement nor attached tracks triggered a rerank: the sheet never shows a built-in copy
      // above an addon the household installed. Idempotent when rerank already ran.
      seatByTrust(kept);
      // The cast list is the one place a detail page needs a face rather than a name. It is cached per
      // title forever, so this costs a round trip once; a slow network falls back to the addon's names.
      if (kept) {
        const faces = await castApi.enrich(kept, Math.min(2200, budget));
        if (faces && faces.length) kept.cast = faces;
        // The detail page prints the same personal match and New state as the card that opened it.
        await taste.decorate(ctx, [kept]);
      }
      if (kept) {
        kept.reaction = store.reactionFor(profile.id, identity) || null;
        kept.seen = store.seenFor(profile.id, identity);
        // Quality, stated once by the hub for every surface: each copy carries its band (`2160p`) and the
        // grade of the print (`CAM`, `DVDSCR`, `WEB`, `BLURAY`), and the title carries the levels its copies
        // actually offer plus the one this viewer pinned it to. A label then means the same thing on the web
        // sheet and on the TV, and neither client guesses at a release name.
        attachQuality(kept.sources || []);
        // The same honest health flags the alternatives carry, on the sheet's own rows: the quality
        // menu greys out what the ranking has already marked down or empty. Payload only.
        markCopyHealth(kept.sources || []);
        const tiers = qualityCore.tiersOffered(kept.sources || []);
        const pinned = store.qualityFor(profile.id, qualityCore.titleKey(identity));
        kept.qualityChoice = {
          current: tiers.some((t) => t.band === pinned) ? pinned : null,
          auto: !tiers.some((t) => t.band === pinned),
          offered: tiers,
        };
      }
      // A series whose tile is thin is usually complete somewhere else under its own title. Run
      // that join BEFORE the answer goes out: a sibling that answers inside the window is listed on
      // THIS open - the first open of a thin soap no longer shows "one episode" while the family
      // waits for a second tap to list the 4,862. A sibling that is slower ships the thin record
      // and lands in the store for the next open, exactly as the old post-send behaviour did.
      if (kept && kept.type === 'series' && (!Array.isArray(kept.episodes) || kept.episodes.length < 5)
          && !adoptingSiblings.has(kept.identity)) {
        adoptingSiblings.add(kept.identity);
        const job = adoptEpisodeSibling(kept, makeCtx(profile, 9000),
          { fetchSources: false, metaBudget: 9000 })
          .then((got) => {
            if (got) log('META EPISODES ADOPTED', kept.identity,
              'episodes=' + ((kept.episodes || []).length));
            return !!got;
          })
          .catch((e) => { log('META EPISODES ADOPT FAIL', kept.identity, e.message); return false; })
          .finally(() => adoptingSiblings.delete(kept.identity));
        // The job is not cancelled by the race: a late sibling still lands in the store for the
        // next open - the old post-send behaviour is the floor, not the plan.
        const late = await Promise.race([
          job.then(() => false),
          new Promise((r) => setTimeout(() => r(true), 9000)),
        ]);
        if (late && (!Array.isArray(kept.episodes) || kept.episodes.length < 5)) {
          log('META EPISODES ADOPT LATE', kept.identity,
            'this open carries the cached list; the full one lands when the sibling answers');
        }
      }
      if (process.env.PLAY_DEBUG) {
        log('META SEND', identity, 'type=' + (kept && kept.type) +
          ' eps=' + (kept && Array.isArray(kept.episodes) ? kept.episodes.length : 'none'));
      }
      send(res, kept ? 200 : 403, kept || ruleDropBody(identity, metaDrops));
      // Then start measuring the rest, after the bytes are out: the person is reading the synopsis,
      // and by the time they press play the answer is in the cache instead of costing 1.5 s.
      if (kept) {
        probePass(kept.sources || [], kept.streamId || identity, {})
          .catch((e) => log('PROBE WARM FAIL', identity, e.message));
        // Same trick for the torrent engine: registering a magnet and learning which file inside it is
        // the film costs seconds the Play button does not have. Doing it while the synopsis is being
        // read is what makes the press instant. The ranked rows only carry the display shape, so the
        // magnet comes from the addon's own index — the same lookup play() will do a moment later.
        // A resumed title fills where its story left off: priming byte 0 of a two-hour film buys bytes
        // nobody reads before the first frame, and the press then starts cold at the real offset.
        let primeAt;
        if (kept.type === 'movie') {
          const prog = store.progressFor(profile.id, identity);
          const posMs = Number(prog && prog.positionMs) || 0;
          const durMs = Number(kept.durationMs || (kept.meta && kept.meta.durationMs)) || 0;
          if (durMs > 120000 && posMs > 60000 && posMs < durMs * 0.98) primeAt = posMs / durMs;
        }
        gateway.prewarm((kept.sources || []).map((s) => {
          const magnet = magnetOf(kept.streamId || identity, s);
          return magnet ? { ...s, url: magnet } : s;
        }), detailEpisode || wantFromStreamId(kept.streamId || identity), {
          estimateNeed: (copy, file) => ranking.estimateMbps({ ...copy, sizeBytes: file.fileSize || copy.sizeBytes }, kept),
          primeAt,
        });
      }
      // Must not fall through: the next matcher would answer this same request a second time, and a
      // second send on a finished response takes the whole hub down (ERR_HTTP_HEADERS_SENT).
      return;
    }

    // A trailer is a preview, not a playback decision. It is looked up on this box by the title the hub
    // itself knows (core/trailers.js shells out to yt-dlp), and answered in exactly the shape
    // /app/v1/play uses — { url, headers, kind, expiresAt } — so the app has one player path, not two.
    // 404 with a reason when there is nothing to show; an empty shelf of a trailer is not an error state.
    m = /^\/app\/v1\/trailer\/(.+)$/.exec(path);
    if (m) {
      // A malformed percent-escape is a bad identity, not a broken hub: decodeURIComponent throws, and the
      // app would read the resulting 500 as "the hub is down" when the truth is "that is not a title".
      let identity;
      try { identity = decodeURIComponent(m[1]); } catch (e) {
        return send(res, 404, { error: 'no trailer', identity: m[1], reason: 'unreadable identity' });
      }
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      // A title hidden from this profile does not have a trailer either.
      const seen = await visibleTo(identity, profile, u.searchParams.get('type'));
      if (!seen.ok) return send(res, 403, {
        identity, droppedByRule: true, error: 'dropped by rule', tier: seen.tier, minAge: seen.minAge,
        detail: (Number.isFinite(seen.minAge)
          ? 'this title is above the age this profile allows (this profile allows ' + seen.minAge + '+)'
          : 'a hub rule hides this title for this profile')
          + ' - raise the profile age in Settings, or open the title on an older profile',
      });
      // Already looked up once? Then the record carries the title, and no addon needs to be asked.
      let known = trailers.peek(identity);
      if (!known || !known.title) {
        const ctx = makeCtx(profile, META_BUDGET_MS);
        known = await ctx.resolve(identity, u.searchParams.get('type')) || {};
      }
      if (!known.title) return send(res, 404, { error: 'no trailer', identity, reason: 'unknown identity' });
      const t = await withBudget(
        Promise.resolve().then(() => trailers.forTitle(identity, known)),
        trailers.TIME_BUDGET_MS, null, 'trailer ' + identity,
      );
      if (!t || !t.url) {
        return send(res, 404, {
          identity, title: known.title || null,
          error: (t && t.error) || 'no trailer within ' + trailers.TIME_BUDGET_MS + 'ms',
        });
      }
      const out = {
        identity,
        url: t.url,
        headers: t.headers || {},
        kind: t.kind || 'http',
        // The clip this url is a copy of. A client with its own YouTube player can take the id and ignore
        // the signed url entirely; the signed url is here because it is what a plain TV player opens.
        videoId: t.videoId || null,
        expiresAt: t.expiresAt || null,
        title: known.title || null,
        quality: t.quality || null,
        durationMs: t.durationMs || null,
        sizeBytes: t.sizeBytes || null,
        cached: Boolean(t.cached),
      };
      // A signed googlevideo URL needs the headers that produced it replayed, so the proxy is offered
      // beside it exactly as play() offers it — the app picks whichever its player can use.
      const h = Object.entries(out.headers).map(([k, v]) => k + ':' + v).join('||');
      out.proxiedUrl = '/app/v1/proxy?u=' + encodeURIComponent(out.url) + (h ? '&h=' + encodeURIComponent(h) : '');
      return send(res, 200, out);
    }

    // Subtitles are addons too: merge every installed addon's subtitles catalog.
    m = /^\/app\/v1\/subs\/(.+)$/.exec(path);
    if (m) {
      const identity = m[1];
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      const seen = await visibleTo(identity, profile, u.searchParams.get('type'));
      if (!seen.ok) return send(res, 403, {
        identity, droppedByRule: true, error: 'dropped by rule', tier: seen.tier, minAge: seen.minAge,
        detail: (Number.isFinite(seen.minAge)
          ? 'this title is above the age this profile allows (this profile allows ' + seen.minAge + '+)'
          : 'a hub rule hides this title for this profile')
          + ' - raise the profile age in Settings, or open the title on an older profile',
      });
      const want = String(u.searchParams.get('lang') || prefs.resolve(profile).audioLanguages.join(','))
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      const found = [];
      for (const p of registry.providers) {
        if (typeof p.subtitles !== 'function') continue;
        const list = await withBudget(Promise.resolve().then(() => p.subtitles(identity, want)),
          SUBS_BUDGET_MS, [], 'subs ' + p.id);
        for (const s of list || []) {
          // A subtitle provider that sniffed its file (see core/addons.js sniffSubtitleFormats) states
          // `format` as a fact about the bytes, so it wins. Only when a provider did not (or could not)
          // sniff does the extension inside the name the addon chose remain as the fallback: when both
          // are missing `format` stays absent rather than being guessed at.
          const normalizeFmt = addons.util && typeof addons.util.normalizeSubtitleFormat === 'function'
            ? addons.util.normalizeSubtitleFormat : null;
          const declared = normalizeFmt
            ? normalizeFmt(s.format)
            : (() => {
              const bare = String(s.format || '').trim().toLowerCase().replace(/^\./, '');
              return ['srt', 'ass', 'ssa', 'vtt', 'ttml', 'dfxp', 'sub'].includes(bare)
                ? (bare === 'webvtt' ? 'vtt' : bare) : null;
            })();
          const ext = /\.(srt|ass|ssa|vtt|webvtt|ttml|dfxp|sub)\b/i.exec(String(s.name || ''));
          let format = declared || null;
          if (!format && ext) format = ext[1].toLowerCase() === 'webvtt' ? 'vtt' : ext[1].toLowerCase();
          const next = { ...s, addon: p.name || p.id };
          if (format) {
            next.format = format;
            if (typeof next.name === 'string' && next.name
              && !new RegExp('\\.' + format + '\\b', 'i').test(next.name)
              && /\.(srt|ass|ssa|vtt|webvtt|ttml|dfxp|sub)\b/i.test(next.name)) {
              next.name = next.name.replace(/\.(srt|ass|ssa|vtt|webvtt|ttml|dfxp|sub)\b/i, '.' + format);
            }
          } else {
            delete next.format;
          }
          found.push(next);
        }
      }
      // One file asked for twice is one row: a provider queried per language can hand back the same
      // subtitle under every query, and a sheet that repeats one pick under each spelling is noise, not
      // choice. The cap keeps the addon tail out of a sheet meant for a couch remote; the ranking below
      // decides which survive when more come back than anyone can scroll.
      const seenSub = new Set();
      const uniq = [];
      for (const s of found) {
        const key = String(s.id || '') + '|' + String(s.url || '');
        if (seenSub.has(key)) continue;
        seenSub.add(key);
        uniq.push(s);
      }
      uniq.length = Math.min(uniq.length, 40);
      found.splice(0, found.length, ...uniq);
      found.sort((a, b) => {
        const ai = want.indexOf(String(a.lang || '').toLowerCase());
        const bi = want.indexOf(String(b.lang || '').toLowerCase());
        return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
      });
      return send(res, 200, { identity, langs: want, subs: found });
    }

    // Reviewed sources are an intentionally small, repository-owned catalogue — never a remote
    // marketplace. Its public projection omits the upstream manifest URL; install accepts only an
    // immutable registry id and verifies the fetched manifest before it is persisted.
    if (path === '/app/v1/addon-registry' && req.method === 'GET') {
      try {
        const directory = reviewedAddons.publicDirectory(reviewedDirectoryOptions(u));
        return send(res, 200, {
          // The legacy reviewed array remains for clients already on the original endpoint. It now
          // carries the same safe metadata as the explicit directory envelope, never a manifest URL.
          reviewed: directory.entries,
          directory,
          manualInstall: { available: true, safety: 'advanced-unreviewed' },
        });
      } catch (error) {
        log('REVIEWED ADDON REGISTRY FAIL', error.message);
        return send(res, 503, { error: 'reviewed sources are unavailable' });
      }
    }
    if (path === '/app/v1/addon-registry/directory' && req.method === 'GET') {
      try {
        const directory = reviewedAddons.publicDirectory(reviewedDirectoryOptions(u));
        return send(res, 200, {
          ...directory,
          manualInstall: { available: true, safety: 'advanced-unreviewed' },
        });
      } catch (error) {
        log('REVIEWED ADDON REGISTRY FAIL', error.message);
        return send(res, 503, { error: 'reviewed sources are unavailable' });
      }
    }
    m = /^\/app\/v1\/addon-registry\/([a-z0-9-]+)$/.exec(path);
    if (m && req.method === 'GET') {
      try {
        const entry = reviewedAddons.publicEntry(m[1], { installedIds: reviewedInstalledIds() });
        if (!entry) return send(res, 404, { error: 'no such reviewed source', id: m[1] });
        return send(res, 200, { entry });
      } catch (error) {
        log('REVIEWED ADDON REGISTRY FAIL', error.message);
        return send(res, 503, { error: 'reviewed sources are unavailable' });
      }
    }
    m = /^\/app\/v1\/addon-registry\/([a-z0-9-]+)\/setup-session$/.exec(path);
    if (m && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      let entry;
      try {
        entry = reviewedAddons.find(m[1]);
      } catch (error) {
        log('REVIEWED ADDON REGISTRY FAIL', error.message);
        return send(res, 503, { error: 'reviewed source setup is unavailable' });
      }
      if (!entry) return send(res, 404, { error: 'no such reviewed source', id: m[1] });
      const source = sourceSetupSessionSource('reviewed', entry);
      if (!source) return send(res, 409, {
        error: 'this reviewed source does not require browser setup',
        code: 'configuration-not-required',
        id: entry.id,
      });
      const setup = sourceSetup.createSession(source);
      return send(res, 200, { ok: true, setup });
    }
    m = /^\/app\/v1\/addon-registry\/([a-z0-9-]+)\/install$/.exec(path);
    if (m && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      let entry;
      try {
        entry = reviewedAddons.find(m[1]);
      } catch (error) {
        log('REVIEWED ADDON REGISTRY FAIL', error.message);
        return send(res, 503, { error: 'reviewed sources are unavailable' });
      }
      if (!entry) return send(res, 404, { error: 'no such reviewed source', id: m[1] });
      if (entry.configurationRequired) {
        return send(res, 409, {
          error: 'this reviewed source requires browser setup before installation',
          code: 'configuration-required',
          id: entry.id,
        });
      }
      const out = await addons.add(entry.manifest, entry.name, {
        provenance: { kind: 'reviewed', registryId: entry.id, revision: entry.version },
        validateManifest: (manifest) => reviewedAddons.validateRemoteManifest(entry, manifest),
      });
      if (!out.ok) return send(res, out.status || 502, { error: out.error, id: entry.id });
      invalidateCaches();
      return send(res, 200, {
        ok: true,
        addon: out.addon.stats(),
        addons: await addons.list(),
      });
    }

    // Community sources are intentionally a separate, non-endorsed directory. The Hub fetches only
    // the fixed protocol catalogue, returns a redacted projection, and accepts only its opaque cached
    // descriptor id for installation. This route never treats a caller-supplied URL as a community item.
    if (path === '/app/v1/community-addon-directory' && req.method === 'GET') {
      try {
        return send(res, 200, await communityDirectory.publicDirectory(communityDirectoryOptions(u)));
      } catch (error) {
        log('COMMUNITY ADDON DIRECTORY FAIL', error.message);
        return send(res, 503, { error: 'community sources are unavailable', code: 'community-directory-unavailable' });
      }
    }
    m = /^\/app\/v1\/community-addon-directory\/(community-[a-f0-9]{24})$/.exec(path);
    if (m && req.method === 'GET') {
      try {
        const entry = await communityDirectory.publicEntry(m[1], { installedIds: communityInstalledIds() });
        if (!entry) return send(res, 404, { error: 'no such community source', id: m[1] });
        return send(res, 200, { entry });
      } catch (error) {
        log('COMMUNITY ADDON DIRECTORY FAIL', error.message);
        return send(res, 503, { error: 'community sources are unavailable', code: 'community-directory-unavailable' });
      }
    }
    m = /^\/app\/v1\/community-addon-directory\/(community-[a-f0-9]{24})\/setup-session$/.exec(path);
    if (m && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      const body = await readBody(req);
      if (!communityDirectory.hasNonEndorsementAcknowledgement(body)) {
        return send(res, 428, {
          error: 'community setup requires an explicit non-endorsement acknowledgement',
          code: 'community-acknowledgement-required',
          id: m[1],
          acknowledgement: { field: 'nonEndorsementAcknowledged', value: true },
        });
      }
      let entry;
      try {
        entry = await communityDirectory.find(m[1]);
      } catch (error) {
        log('COMMUNITY ADDON DIRECTORY FAIL', error.message);
        return send(res, 503, { error: 'community source setup is unavailable', code: 'community-directory-unavailable' });
      }
      if (!entry) return send(res, 404, { error: 'no such community source', id: m[1] });
      const source = sourceSetupSessionSource('community', entry);
      if (!source) return send(res, 409, {
        error: 'this Community source does not require browser setup',
        code: 'configuration-not-required',
        id: entry.id,
      });
      const setup = sourceSetup.createSession(source);
      return send(res, 200, { ok: true, setup });
    }
    m = /^\/app\/v1\/community-addon-directory\/(community-[a-f0-9]{24})\/install$/.exec(path);
    if (m && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      const body = await readBody(req);
      if (!communityDirectory.hasNonEndorsementAcknowledgement(body)) {
        return send(res, 428, {
          error: 'community installation requires an explicit non-endorsement acknowledgement',
          code: 'community-acknowledgement-required',
          id: m[1],
          acknowledgement: { field: 'nonEndorsementAcknowledged', value: true },
        });
      }
      let entry;
      try {
        entry = await communityDirectory.find(m[1]);
      } catch (error) {
        log('COMMUNITY ADDON DIRECTORY FAIL', error.message);
        return send(res, 503, { error: 'community sources are unavailable', code: 'community-directory-unavailable' });
      }
      // An id is useful only while it resolves from the bounded server-side cache. A guessed or expired
      // id fails closed rather than becoming a pass-through URL installer.
      if (!entry) return send(res, 404, { error: 'no such community source', id: m[1] });
      if (entry.configurationRequired) {
        return send(res, 409, {
          error: 'this community source requires browser setup before installation',
          code: 'configuration-required',
          id: entry.id,
        });
      }
      const out = await addons.add(entry.manifestUrl, entry.name, {
        provenance: { kind: 'community', directoryId: entry.id, revision: entry.version },
        // Same-origin redirects, like the reviewed lane and the configured handoff: a community
        // host must not 301 the install onto a different origin's manifest.
        redirectPolicy: 'same-origin',
        validateManifest: (manifest) => communityDirectory.validateRemoteManifest(entry, manifest),
      });
      if (!out.ok) return send(res, out.status || 502, { error: out.error, id: entry.id });
      invalidateCaches();
      return send(res, 200, {
        ok: true,
        addon: out.addon.stats(),
        addons: await addons.list(),
      });
    }

    // The generic handoff endpoints deliberately accept only an opaque one-time code. They are
    // administrator-gated even for GET, so a code does not become a LAN-visible source probe.
    m = /^\/app\/v1\/source-setups\/([^/]+)$/.exec(path);
    if (m && req.method === 'GET') {
      if (!requireAdminSession(req, res)) return;
      const setup = sourceSetup.status(m[1]);
      return setup
        ? send(res, 200, { ok: true, setup })
        : send(res, 404, { error: 'setup code is unavailable or expired' });
    }
    m = /^\/app\/v1\/source-setups\/([^/]+)\/complete$/.exec(path);
    if (m && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      const body = await readBody(req);
      const reservation = sourceSetup.beginCompletion(m[1]);
      if (!reservation.ok) return send(res, reservation.status, { error: reservation.error });
      const out = await installConfiguredSourceSetup(reservation.source, body && body.manifestUrl);
      if (!out.ok) {
        sourceSetup.releaseCompletion(reservation.code);
        return send(res, out.status || 502, { error: out.error || 'configured source could not be installed' });
      }
      const setup = sourceSetup.complete(reservation.code);
      invalidateCaches();
      return send(res, 200, {
        ok: true,
        setup,
        addon: out.addon.stats(),
        addons: await addons.list(),
      });
    }

    // Add-ons: the list the app's Settings renders, and the explicitly advanced manual install/remove surface.
    if (path === '/app/v1/addons' && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      const body = await readBody(req);
      const out = await addons.add(body && body.url, body && body.name);
      invalidateCaches();
      if (!out.ok) return send(res, out.status || 500, { error: out.error });
      return send(res, 200, { ok: true, addon: out.addon.stats(), addons: await addons.list() });
    }
    m = /^\/app\/v1\/addons\/([^/]+)\/(enable|disable)$/.exec(path);
    if (m && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      const st = addons.setEnabled(m[1], m[2] === 'enable');
      invalidateCaches();
      return st
        ? send(res, 200, { ok: true, addon: st })
        : send(res, 404, { error: 'no such addon', id: m[1] });
    }
    // How a source the owner already installed is tuned, discovered, and audited. Three things a support
    // conversation needs and the list route cannot answer: what can be configured on this source without
    // printing its token, whether the community add-on catalogues can name another source for the thing
    // being asked about, and whether the sources that are installed are answering or have gone quiet.
    // Same four shapes in standalone mode (core/LocalHub.kt), because one Settings screen serves both.
    if (path === '/app/v1/addons/shelf') {
      return send(res, 200, { shelf: addons.shelfReport() });
    }
    if (path === '/app/v1/addons/discover') {
      const found = await addons.discoverAddons({
        query: u.searchParams.get('q') || '',
        limit: Math.max(1, Math.min(50, Number(u.searchParams.get('limit') || 12))),
      });
      return send(res, 200, { addons: found, curated: false });
    }
    m = /^\/app\/v1\/addons\/([^/]+)\/configure$/.exec(path);
    if (m && req.method === 'GET') {
      // `?reveal=1` is the whole difference between a Settings page that can show an owner their own key and
      // one that only promises it. The core already understands the flag (`configureInfo(id, { reveal })`) and
      // uses it internally; dropping it here meant Reveal on a real hub flipped a label over an unchanged
      // string, and masked-with-no-way-back is how a household ends up retyping a debrid token.
      const info = addons.configureInfo(m[1], { reveal: u.searchParams.get('reveal') === '1' });
      return info
        ? send(res, 200, { addon: info })
        : send(res, 404, { error: 'no such addon', id: m[1] });
    }
    if (m && req.method === 'POST') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      const body = await readBody(req);
      // `options` is the path segment(s) a configure page hands back — `stream/200MB-1.5GB` for a size
      // filter, `debrid provider/token` for a premium link — or a whole manifest address. An empty value
      // means "take the options off", which is a real setting, not an absent one.
      const given = body && (body.options !== undefined ? body.options : body.config);
      if (given === undefined) {
        return send(res, 400, { error: 'send the options to set, or an empty string to clear them' });
      }
      const out = await addons.setConfig(m[1], given);
      if (!out.ok) return send(res, out.status || 500, { error: out.error, id: m[1] });
      invalidateCaches();
      return send(res, 200, out);
    }
    // ---- faces ---------------------------------------------------------------------------
    // Character pictures, cached here, plus a proxy for whatever generated-avatar service the owner
    // configured. A TV asks its own hub for both and never learns a third-party hostname.
    if (path === '/app/v1/avatars/characters') {
      const ask = u.searchParams.get('refresh') === '1';
      const list = await avatars.characters({
        limit: Number(u.searchParams.get('limit') || 40),
        refresh: ask,
        wait: ask, // only an explicit refresh waits on the image host
        seed: u.searchParams.get('seed') || '',
      });
      // Whatever is missing lands in the background, never in this request; a background failure is
      // counted like any other, so a face service that is quietly down becomes visible in the log.
      Promise.resolve(avatars.warm()).catch(() => noteAvatarOutcome(false, 'warm-background', false));
      return send(res, 200, { characters: list });
    }
    m = /^\/app\/v1\/avatars\/character\/([a-z0-9-]+)$/.exec(path);
    if (m) {
      const img = avatars.characterImage(m[1]);
      if (!img) return send(res, 404, { error: 'no cached face', id: m[1] });
      res.writeHead(200, { ...corsHeaders(), 'content-type': img.type, 'cache-control': 'public, max-age=86400' });
      return res.end(img.buf);
    }
    m = /^\/app\/v1\/avatars\/proxy\/(.+)$/.exec(path);
    if (m) {
      const got = await avatars.proxy(m[1], u.searchParams.toString());
      if (got.error) {
        noteAvatarOutcome(false, 'proxy', got.disabled === true);
        return send(res, got.disabled ? 503 : 502, { error: got.error });
      }
      noteAvatarOutcome(true, 'proxy');
      res.writeHead(200, { ...corsHeaders(), 'content-type': got.type, 'cache-control': 'public, max-age=86400' });
      return res.end(got.buf);
    }
    if (path === '/app/v1/avatars/warm' && req.method === 'POST') {
      const n = await avatars.warm();
      return send(res, 200, { ok: true, faces: n });
    }

    // What this backend cached from upstream, on purpose: an addon whose address or filters just changed
    // should not keep serving hour-old answers, and "clear the cache" is the first thing a support
    // conversation reaches for. Standalone hosts answer the same route, so one UI can offer one button.
    if (path === '/app/v1/cache/clear' && req.method === 'POST') {
      if (!requireAdminSession(req, res)) return;
      // Everything this process remembers about the outside world, not just the addon responses: a stale
      // track listing or a link written off last week is just as much cache as a catalog page, and an
      // owner pressing "clear" cannot tell which of the three the button actually meant.
      const cleared = addons.clearCache();
      const tracks = media.clearCache();
      const links = probe.clearCache();
      invalidateCaches();
      return send(res, 200, { ok: true, cleared, tracks, links });
    }

    // Forget what this process remembers about ONE copy: its file list and any failure verdict. The whole
    // reason this is a route rather than a test-only export is ordering. A throughput memo is keyed to the
    // engine epoch, so inside one epoch the only way to ask "what would this press look like if the copy had
    // been prepared after the measurement instead of before" is to drop the preparation record - and doing
    // that by restarting the engine moves the epoch, which expires the memo by a different rule and proves
    // nothing. `hub/test/play-rate-memo.mjs` probes this route and switches its ordering assertions on when
    // it answers. It also has a real use beyond the suite: an operator who knows a copy lied about what it
    // holds can say so without flushing every add-on response the hub has.
    if (path === '/app/v1/gateway/forget' && req.method === 'POST') {
      if (!requireAdminSession(req, res)) return;
      // readBody already parses JSON and resolves an object (or null on malformed input), so
      // re-parsing its result here silently dropped every body-form request.
      const body = (await readBody(req)) || {};
      const hash = String((body && (body.hash || body.infoHash)) || u.searchParams.get('hash') || '')
        .toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(hash)) {
        return send(res, 400, { error: 'needs a 40-character info hash', hash });
      }
      const forgotten = gateway.forgetCopy(hash);
      return send(res, 200, { ok: true, hash, forgotten, prepared: gateway.preparedAt(hash) });
    }

    m = /^\/app\/v1\/addons\/([^/]+)$/.exec(path);
    if (m && req.method === 'DELETE') {
      if (rejectPreviewSourceMutation(res)) return;
      if (!requireAdminSession(req, res)) return;
      const ok = addons.remove(m[1]);
      // Tiles carried only by this add-on go with it: search reads them back out of the tile cache, and
      // a removal that leaves them behind answers queries with titles nothing can play anymore.
      if (ok) pruneTileCache();
      invalidateCaches();
      return ok
        ? send(res, 200, { ok: true, removed: m[1], addons: await addons.list() })
        : send(res, 404, { error: 'no such addon', id: m[1] });
    }
    if (path === '/app/v1/addons') {
      return send(res, 200, {
        addons: await addons.list(),
        limits: addons.limits,
      });
    }

    // Per-profile playback preference: what this household wants a stream to be.
    // The client spells these in bytes and bps; the rule reads GB and Mbps. Both travel.
    const toWire = (p) => ({
      ...p,
      maxFileSizeBytes: Number.isFinite(p.maxSizeGB) ? Math.round(p.maxSizeGB * 1e9) : 0,
      maxBitrate: p.maxBitrateMbps ? Math.round(p.maxBitrateMbps * 1e6) : 0,
      subtitleLanguages: p.subtitleLanguages || p.audioLanguages,
      qualityLevels: ['auto', '4k', '1080p', '720p', '480p'], // what a settings screen can offer
    });
    const fromWire = (body) => {
      const src = (body && (body.prefs || body)) || {};
      const out = {};
      if (Array.isArray(src.audioLanguages) && src.audioLanguages.length) out.audioLanguages = src.audioLanguages;
      if (Array.isArray(src.subtitleLanguages) && src.subtitleLanguages.length) out.subtitleLanguages = src.subtitleLanguages;
      if (src.quality) out.quality = src.quality;
      if (typeof src.preferAdaptive === 'boolean') out.preferAdaptive = src.preferAdaptive;
      // The picture level this profile asks for. Stored as the canonical word, so a settings screen can
      // send "Full HD" or "2160p" and core/prefs.js resolves the same ceiling either way.
      if (src.qualityCap !== undefined) {
        const cap = prefs.CAP_ALIASES[String(src.qualityCap).trim().toLowerCase()];
        if (cap) out.qualityCap = cap;
        else out.qualityCap = String(src.qualityCap).trim(); // kept so the app can show what it sent
      }
      // The dark-red-zone switch. A settings screen may send a boolean or the word "on"; anything else is
      // a no. Off, tier-3 titles are not in home, search, history or Continue Watching for that profile.
      if (src.xxxEnabled !== undefined) {
        out.xxxEnabled = src.xxxEnabled === true || ['true', '1', 'yes', 'on'].includes(String(src.xxxEnabled).toLowerCase());
      }
      // Per-profile Home rows and live lineup. The household's settings.rows/settings.live remain the
      // default; these lists only add to or narrow them for the person this prefs call names.
      const cleanIds = (v) => Array.isArray(v)
        ? v.filter((x) => typeof x === 'string' && x.length > 0 && x.length < 200).slice(0, 600)
        : null;
      if (src.rows && typeof src.rows === 'object') {
        const rows = {};
        // Same rule as the live lineup: an empty list says "nothing hidden" / "no order of my own", and
        // dropping it left a profile unable to put a Home row back.
        if (Array.isArray(src.rows.hidden)) rows.hidden = cleanIds(src.rows.hidden);
        if (Array.isArray(src.rows.order)) rows.order = cleanIds(src.rows.order);
        if (Object.keys(rows).length) out.rows = rows;
      }
      if (src.live && typeof src.live === 'object') {
        const live = {};
        for (const k of ['hidden', 'order', 'only', 'groupsHidden']) {
          // An absent key leaves the stored list alone; an EMPTY array is a decision — "this profile has
          // no lineup" — and dropping it (the old behaviour) meant a lineup could never be switched off.
          if (!Array.isArray(src.live[k])) continue;
          live[k] = cleanIds(src.live[k]);
        }
        if (Object.keys(live).length) out.live = live;
      }
      if (src.appearance && typeof src.appearance === 'object') {
        const appearance = {};
        const raw = src.appearance;
        if (typeof raw.theme === 'string' && isSharedTheme(raw.theme)) appearance.theme = raw.theme.trim();
        if ([1, 1.15, 1.3, 1.5].includes(raw.textScale)) appearance.textScale = raw.textScale;
        if (Number.isInteger(raw.tubeCardScale) && raw.tubeCardScale >= 100 && raw.tubeCardScale <= 150) {
          appearance.tubeCardScale = raw.tubeCardScale;
        }
        if (Object.keys(appearance).length) out.appearance = appearance;
      }
      const bytes = Number(src.maxFileSizeBytes || src.maxSizeBytes || 0);
      if (bytes > 0) out.maxSizeGB = Number((bytes / 1e9).toFixed(3));
      // The web settings screen speaks GB directly rather than bytes, and its patch travels inside a copy
      // of the last GET response — which carries the *previous* maxFileSizeBytes. Read the plain field
      // after the derived ones so the change someone just made wins over the byte echo they didn't touch.
      if (src.maxSizeGB !== undefined && src.maxSizeGB !== null && Number.isFinite(Number(src.maxSizeGB))) {
        out.maxSizeGB = Math.max(0, Number(src.maxSizeGB));
      }
      const rate = Number(src.maxBitrate || src.maxBitrateBps || 0);
      if (rate > 0) out.maxBitrateMbps = rate > 1000 ? Number((rate / 1e6).toFixed(2)) : rate;
      if (src.maxBitrateMbps !== undefined && src.maxBitrateMbps !== null && Number.isFinite(Number(src.maxBitrateMbps))) {
        out.maxBitrateMbps = Math.max(0, Number(src.maxBitrateMbps));
      }
      return out;
    };
    if (path === '/app/v1/prefs' && req.method === 'POST') {
      const body = await readBody(req);
      const wanted = (body && (body.profile || body.profileId)) || u.searchParams.get('profile') || u.searchParams.get('profileId') || '';
      if (!wanted) return send(res, 400, { error: 'profile required' });
      /* A write may only ever touch the person it names. `store.profile()` supplies the first viewer
         for unnamed legacy calls, so named writes use the exact profile ID. Resolve strictly,
         the same way the lock route does: the record must carry the id that was asked for, or refuse. */
      const current = store.profiles().find((p) => String(p.id) === String(wanted));
      if (!current || !current.id) return send(res, 404, { error: 'no such profile', profile: wanted });
      const patchPrefs = fromWire(body);
      /* A child's dark-red switch is inert: whatever a screen writes for a kids profile, the hub keeps it
         off, so no reader of these prefs can conclude the zone is open for that person. The adult proof
         below is therefore never asked of a child - there is nothing adult about the write to prove for. */
      if (String(current.kind || '').trim().toLowerCase() === 'kids' && patchPrefs.xxxEnabled !== undefined) {
        patchPrefs.xxxEnabled = false;
      }
      /* The dark-red zone is a switch the household turns on, and while it is off rules/maturity.js hides
         tier-3 titles from everyone - including a profile that has no number of its own. Switching it on is an
         adult act for the same reason adding an adult profile is. Switching it off is free: nobody is punished
         for tightening their own shelf, and a grown-up turning it off at the end of the night should not be
         stopped by a number they cannot remember. */
      if (patchPrefs.xxxEnabled === true && !prefs.resolve(current).xxxEnabled && !adultProofOk(body)) {
        return refuseAdult(res, body, 'turn the adult switch on for that profile');
      }
      const previous = current.prefs || {};
      for (const key of ['appearance', 'live', 'rows']) {
        if (patchPrefs[key]) patchPrefs[key] = { ...previous[key], ...patchPrefs[key] };
      }
      const saved = store.patchProfile(current.id, { prefs: { ...previous, ...patchPrefs } });
      // Turning the shelf off ERASES this viewer's dark-red footprint instead of merely hiding it:
      // the stored records are deleted, so no row, resume chip or history list can bring one back
      // while the switch stays off. Turning it on again starts that history clean, which is the
      // promise the switch makes to the person who tightens it.
      if (patchPrefs.xxxEnabled === false) {
        const removed = store.purgeProgress(current.id, (identity, record) => hiddenIdentity(saved, identity, record));
        if (removed) log('PREFS ADULT PURGE', current.id, removed + ' records');
      }
      return send(res, 200, {
        profile: current.id,
        prefs: toWire(prefs.resolve(saved || current)),
        defaults: toWire(prefs.DEFAULTS),
      });
    }
    if (path === '/app/v1/prefs') {
      // `profile` and `profileId` are the same question in two spellings; the app uses the second.
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      return send(res, 200, { profile: profile.id, prefs: toWire(prefs.resolve(profile)), defaults: toWire(prefs.DEFAULTS) });
    }

    if (path === '/app/v1/proxy') return await proxyStream(req, res, u);
    // Cached artwork: one copy per picture on this hub, resized to the variant the caller displays.
    // Screens point their `<img>` at this instead of the publisher's master so a cold household shelf
    // costs one trip to the CDN per image, not one per client. See core/thumbcache.js.
    if (path === '/app/v1/thumb' && req.method === 'GET') return thumbcache.serve(req, res, u, corsHeaders());
    // A direct internet copy this hub is cushioning for the screen. The player reads this address rather
    // than the host that published the file; see bufferStream.
    if (path === '/app/v1/buffer') return await bufferStream(req, res, u);
    if (path.startsWith(hlsSource.PREFIX) && req.method === 'GET') {
      return hlsSource.serve(req, res, path, corsHeaders());
    }

    // A browser cannot play Matroska, and a TV does not want its Dolby re-encoded on the way to it, so
    // the caller says which container it can read. `any` (the default, and what the installed app sends)
    // is the copy untouched; `mp4` is fragmented MP4 from core/remux.js; `hls` is the optional playlist.
    // `audio` and `sub` are track ids from the source list (`a:1`, `s:2`) — the container's own stream
    // indexes, which is what lets the same id drive a native track selection and an ffmpeg `-map`.
    if (path === '/app/v1/remux' && req.method === 'GET') {
      return remux.serve(req, res, u, corsHeaders(), media.peek, resolveLocalMediaPath,
        SCHEME + '://127.0.0.1:' + PORT);
    }

    m = /^\/app\/v1\/ladder\/([a-f0-9]+)\/(.+)$/.exec(path);
    if (m && req.method === 'GET') return ladder.serve(req, res, corsHeaders(), m[1], m[2]);

    m = /^\/app\/v1\/hls\/([^/]+)\/([^/]+)$/.exec(path);
    if (m && req.method === 'GET') return remux.hlsServe(req, res, u, corsHeaders(), m[1], m[2]);

    // An embedded subtitle track, converted to WebVTT by the hub: a browser `<track>` element is blocked
    // by CORS on the engine, and an ASS stream is not a format any browser reads in the first place.
    if (path === '/app/v1/subtitle' && req.method === 'GET') return remux.subtitle(req, res, u, corsHeaders(), media.peek);

    if (path === '/app/v1/play' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const profile = contentProfile(body.profile || body.profileId, res);
      if (!profile) return;
      // `rankOnly` is the offline gate's door: the seat order is computed from the sources the gate
      // handed in, its terms are read from the hook, and the press stops before a byte is measured or a
      // link minted. It exists so scripts/check-seat-swarm-liveness.mjs can drive the REAL ranking chain
      // - addon-shaped sources, tierSeats, cutScore, the comparator - on a gate that boots no network
      // port of its own and finishes well inside two seconds. Nothing else sets it, and it never reaches
      // the walk. `sources` is what makes the fixture independent of any add-on.
      if (body.rankOnly === true) {
        const got = await rankOnlySources(Array.isArray(body.sources) ? body.sources : null);
        return got.error ? send(res, got.status || 400, { error: got.error })
          : send(res, 200, { seats: got.seats, order: got.order.map((s) => labelOf(s)) });
      }
      // One honest "not ready yet" answered from memory for as long as it asked the player to wait:
      // the player re-presses every retryAfterMs, and a re-walk per press is what turned one warming
      // title into a storm of identical questions against the engine. See the warming memo above.
      const memoKey = playMemoKey(body, profile);
      const memo = playMemoGet(memoKey);
      if (memo) return send(res, memo.status, memo.body);
      // build 96 loop: a press repeated inside a minute must not re-walk. The viewer taps Try again, or
      // leaves and comes back, and every one of those presses paid the whole walk again for an answer the
      // hub gave seconds ago and nothing about which has changed since. Forty-five seconds of replay is
      // Stremio's snappiness without pretending a ranking cache is truth forever; a switch, an addon change
      // or any exclusion difference clears it by construction.
      const replay = answerMemoGet(memoKey);
      if (replay) {
        log('PLAY REPLAY', String(body.identity || ''),
          'ageSec=' + Math.round((Date.now() - replay.at) / 1000),
          '->', (replay.body && replay.body.picked && replay.body.picked.label) || '-');
        return send(res, replay.status, Object.assign({}, replay.body, { replayed: true }));
      }
      // Patience already spent on this exact press shape: the walk below may turn a would-be warming
      // answer into an honest degraded seat. See the warming budget above.
      const warmSpent = warmBudgetSpent(memoKey);
      const pressOpts = { exclude: body.exclude, reprobe: body.reprobe === true, clientOrigin: origin(req),
          warmSpent,
          season: body.season, episode: body.episode,
          container: body.container, nativeHls: body.nativeHls === true,
          audio: body.audio, sub: body.sub, audioMix: body.audioMix,
          // Where the viewer already is: the hub measures and pre-buffers the part of the file they are
          // about to watch, not the part of it they finished an hour ago.
          positionMs: body.positionMs,
          // Which video codecs this device can draw. Not a preference and never inferred here: the client
          // states it, and it decides which copies are worth offering this screen at all.
          codecs: body.codecs, ladder: body.ladder === true, displayMaxHeight: body.displayMaxHeight,
          fast: body.fast === true,
          // This screen runs its own BitTorrent engine (the installed TV app does). It changes who fetches
          // the swarm, never which copy the ranking chooses; a client that says nothing keeps the old
          // 404 `torrents-need-gateway` answer.
          torrentClient: body.torrentClient === true, engineFreeMB: body.engineFreeMB,
          // build 94: the downlink this panel measured on itself, so a clientEngine seat is priced
          // against the pipe that will actually drink it. Absent keeps the old abstention.
          clientMbps: body.clientMbps,
          // "change video resolution from 'auto' to my choice for that particular title": the level this
          // sheet is pinned to. Stored per title on the hub, so it survives an app restart and needs no
          // second copy of the ladder on either client. `auto` clears it.
          quality: body.quality };
      let picked = await pickAndPlay(body.identity, profile,
        body.source || (body.provider ? { provider: body.provider } : null), body.type, pressOpts);
      // build 96 loop: when the thing refusing is the RESUME WINDOW (swarm never warmed it) the same
      // title usually opens from zero in seconds. One hub-side retry at zero means every client — older
      // APKs included — degrades gracefully instead of showing a card nobody can act on. The answer
      // carries resumedFromZero so a screen that knows the word can say why picture began at the top.
      // Round 97 widened the trigger: a resume-window refusal does not always arrive as 404. When no seat
      // holds bytes ahead of the estimated playhead the walk ends as a warming 503 instead, and a viewer
      // parked mid-film waited out the whole budget for a window that never opened - the same disease as
      // the 404 below, wearing a different status code. Both now get the one retry at zero.
      if ((picked.status === 404 || picked.status === 503) && Number(pressOpts.positionMs) > 30_000) {
        log('PLAY RESUME-FALLBACK', body.identity, 'positionMs=' + pressOpts.positionMs,
          'status=' + picked.status, '- retrying from zero');
        const again = await pickAndPlay(body.identity, profile,
          body.source || (body.provider ? { provider: body.provider } : null), body.type,
          Object.assign({}, pressOpts, { positionMs: 0 }));
        if (again.status === 200) {
          again.body = Object.assign({}, again.body, {
            resumedFromZero: Number(pressOpts.positionMs),
            note: 'The swarm had not reached this point yet - starting from the beginning; your spot stays saved.',
          });
          picked = again;
        }
      }
      playMemoSet(memoKey, picked);
      answerMemoSet(memoKey, picked);
      return send(res, picked.status, picked.body);
    }

    // "This link is buffering — give me another one." Same answer as /app/v1/play, but the measurement
    // cache is ignored: the viewer is complaining about a source that measured fine a minute ago, so
    // the hub re-measures the alternatives and ranks again. `exclude` names what has already been
    // tried (id, label, or "provider:label" — the id comes back on every source object).
    if (path === '/app/v1/switch' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const profile = contentProfile(body.profile || body.profileId, res);
      if (!profile) return;
      // build 96 loop: a switch asks to measure again on purpose; whatever the answer memo holds for this
      // press shape is exactly the thing it came here to replace.
      answerMemo.delete(playMemoKey(body, profile));
      const swOpts = { exclude: body.exclude, reprobe: body.reprobe !== false, clientOrigin: origin(req), seekUnindexed: body.seekUnindexed === true,
        season: body.season, episode: body.episode,
        container: body.container, nativeHls: body.nativeHls === true,
        audio: body.audio, sub: body.sub, audioMix: body.audioMix,
        // Where the viewer already is, so the hub measures and pre-buffers the part of the file they are
        // about to watch instead of the part they watched an hour ago.
        positionMs: body.positionMs,
        codecs: body.codecs, ladder: body.ladder === true, displayMaxHeight: body.displayMaxHeight,
        // The failover ask carries the same capability as the first press; without it a switch would
        // hand back a 404 for the very copies the press before had played on this screen's engine.
        torrentClient: body.torrentClient === true, engineFreeMB: body.engineFreeMB,
        // build 94: the downlink this panel measured on itself, so a clientEngine seat is priced
        // against the pipe that will actually drink it. Absent keeps the old abstention.
        clientMbps: body.clientMbps,
        // A switch can change the level at the same time it changes the copy — which is the whole point
        // of the mid-playback control: one press, same position, different picture level.
        quality: body.quality };
      let picked = await pickAndPlay(body.identity, profile,
        body.source || (body.provider ? { provider: body.provider } : null), body.type, swOpts);
      // Round 97 gave the hop the same one-degradation move as the first press: a switch carrying the
      // viewer's spot must not freeze on a resume window the swarm never reached. A refusal (404) or a
      // warming that will not end (503) past thirty seconds in gets one retry at zero; the saved spot
      // stays stored either way, so the next open resumes where the viewer left.
      if ((picked.status === 404 || picked.status === 503) && Number(body.positionMs) > 30_000) {
        log('SWITCH RESUME-FALLBACK', body.identity, 'positionMs=' + body.positionMs,
          'status=' + picked.status, '- retrying from zero');
        const again = await pickAndPlay(body.identity, profile,
          body.source || (body.provider ? { provider: body.provider } : null), body.type,
          Object.assign({}, swOpts, { positionMs: 0 }));
        if (again.status === 200) {
          again.body = Object.assign({}, again.body, {
            resumedFromZero: Number(body.positionMs),
            note: 'The swarm had not reached this point yet - starting from the beginning; your spot stays saved.',
          });
          picked = again;
        }
      }
      return send(res, picked.status, picked.body);
    }

    // Read the stored position for one identity on one profile. The POST below writes; this answers.
    // A screen that opens a title without carrying a position can ask here instead of starting a
    // finished-but-half-watched film from zero — the saved truth lives on the hub, not in whichever
    // list the press happened to come from.
    if (path === '/app/v1/progress' && req.method === 'GET') {
      const identity = String(u.searchParams.get('identity') || '').trim();
      if (!identity) return send(res, 400, { error: 'identity required' });
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      const entry = store.progressFor(profile.id, identity);
      if (hiddenIdentity(profile, identity, entry)) return send(res, 200, { ok: true, identity, progress: null });
      return send(res, 200, { ok: true, identity, progress: entry });
    }

    if (path === '/app/v1/progress' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const named = body.profile || body.profileId;
      const profile = contentProfile(named, res);
      if (!profile) return;
      // A tier-3 title whose switch is off does not exist for this profile, so it cannot have a history
      // entry either: refuse the write instead of storing something no view is allowed to show. Turning
      // the switch back on brings the stored entries of the person who switched it on out again — the
      // records are kept, only the views filter them (rows/continue.js runs through the same rule).
      // Judge the real item, not whatever the client chose to send: the folder a file lives in, or the
      // addon that published a title, is what marks it tier 3, and neither is in the request body.
      const item = itemCache.get(String(body.identity)) || await metaOnly(body.identity, body.type);
      const known = ratings.know(body.identity, item || { identity: body.identity, title: body.title, genres: body.genres, type: body.type });
      if (known.tier === 3 && !prefs.resolve(profile).xxxEnabled) {
        return send(res, 403, { error: 'not stored: the adult switch is off for this profile', identity: body.identity, tier: 3 });
      }
      if (item && !itemCache.has(String(body.identity))) rememberItems([item]);
      // Name the writer of this heartbeat. One profile is watched from several screens at once, and
      // untagged heartbeats braid their positions together in hub.log - which is how a resume complaint
      // became three rounds of arithmetic over numbers nobody could attribute. The buffer token joins
      // when present so two screens on the same device class stay distinguishable.
      const uaTag = (function () {
        const ua = String(req.headers['user-agent'] || '');
        // The Android app identifies itself explicitly ("Scenix/0.1" from the player, "Scenix-TV" from
        // updaters); everything else arrives wearing a browser or Dalvik coat, so classify by coat.
        if (/Scenix/i.test(ua)) return 'app';
        if (/Android\s*TV|BRAVIA|GoogleTV|SMART-TV|AFT\/|SHIELD|Android.*TV/i.test(ua)) return 'tv';
        if (/Android/i.test(ua)) return 'phone';
        if (/Edg\//.test(ua)) return 'edge';
        if (/Chrome\//.test(ua)) return 'chrome';
        if (/Firefox\//.test(ua)) return 'firefox';
        if (/Safari\//.test(ua)) return 'safari';
        if (/Dalvik/.test(ua)) return 'dalvik';
        return ua.slice(0, 16) || 'unknown';
      })();
      const heldTok = /\/app\/v1\/buffer\?t=([a-f0-9]{6})/.exec(String(body.stream || ''));
      const clientTag = heldTok ? uaTag + '+' + heldTok[1] : uaTag;
      const progress = store.setProgress(profile.id, body.identity, { ...body, tier: known.tier, clientTag });
      // The answer carries what the hub is doing with the bytes of the film this profile is watching:
      // the rate the swarm is really delivering against the bitrate the copy needs, and how many seconds
      // of picture are sitting in RAM in front of the screen. A client that asks every
      // playback.progressPostMs gets the downgrade decision handed to it instead of having to discover a
      // frozen frame on its own.
      //
      // A client that TELLS us which copy it holds (the url its /play answer handed it) gets stats about
      // its OWN copy. Without that, live() answered "the most recently touched watched copy" — on two
      // simultaneous screens, one viewer's starved buffer made the hub downgrade the other's healthy
      // stream. A direct third-party url matches a cushion by url too; anything we never buffered
      // answers null and the client judges its own buffer instead.
      let stream = null;
      const held = String(body.stream || '');
      const bm = /\/app\/v1\/buffer\?t=([a-f0-9]+)/.exec(held);
      if (bm && bufferSessions.get(bm[1])) {
        const s = bufferSessions.get(bm[1]);
        stream = readahead.statsFor({ url: s.url, headers: s.headers });
      } else if (held) {
        // The url a client holds is usually OUR proxy wrapper, and inside it the engine's own
        // /play/<hash>/<fileId> address is percent-encoded — parseWho cannot see through %2F.
        // Try the raw string first (a direct engine url matches as-is), then the decoded one.
        let eng = readahead.parseWho(held);
        if (!eng.hash) {
          try { eng = readahead.parseWho(decodeURIComponent(held)); } catch (e) { /* not utf8: raw stands */ }
        }
        stream = readahead.statsFor(eng.hash ? eng : { url: held });
      }
      if (!stream) stream = readahead.live(); // a client that has not learned to name its copy yet
      // The engine's live peer count for the copy this screen named. It changes while a torrent
      // warms, which is exactly the number a viewer wants beside the resolution.
      let peers = null;
      if (body.hash) peers = await gateway.peers(String(body.hash));
      return send(res, 200, { ok: true, identity: body.identity, progress, stream, peers });
    }

    // "Remove from Continue watching" — the tile goes, the position stays (see core/store.js).
    // Any later progress post brings the title back, so resuming re-arms the row by itself.
    if (path === '/app/v1/progress/dismiss' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const profile = contentProfile(body.profile || body.profileId, res);
      if (!profile) return;
      const done = store.dismissProgress(profile.id, body.identity);
      return send(res, 200, { ok: true, dismissed: done, identity: body.identity });
    }

    // "Start over": the record is rewound to never-started, so the detail button says Play again
    // and the Continue bar empties. The screen does this BEFORE seeking, so a resumed viewer is not
    // left with a hub that thinks they are at 0:00 while they watch from 40:00.
    if (path === '/app/v1/progress/reset' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const who = body.profile || body.profileId || 'default';
      const fresh = store.resetProgress(who, body.identity);
      return send(res, 200, { ok: true, progress: fresh, identity: body.identity });
    }

    // Watch parties: one room per code, last touch wins, everything expires. The store answers in plain
    // objects; the client decides who leads and polls for what changed - see core/party.js for the rules.
    if (path === '/app/v1/party/create' && req.method === 'POST') {
      const body = await readBody(req);
      const made = partyRooms.create({ name: body && body.name, profileId: body && (body.profile || body.profileId) });
      if (!made.ok) return send(res, 503, { error: made.error, message: made.message });
      return send(res, 200, made);
    }
    if (path === '/app/v1/party/join' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.code) return send(res, 400, { error: 'code required' });
      const joined = partyRooms.join({ code: body.code, name: body.name, profileId: body.profile || body.profileId });
      if (joined.error === 'full') return send(res, 409, joined);
      if (joined.error) return send(res, 404, joined);
      return send(res, 200, joined);
    }
    if (path.startsWith('/app/v1/party/') && (req.method === 'GET' || req.method === 'POST')) {
      const segs = path.split('/').filter(Boolean); // ['app','v1','party',CODE,...]
      const code = segs[3];
      const action = segs[4] || '';
      const room = partyRooms.state({ code });
      if (!room) return send(res, 404, { error: 'no-room', message: 'No room answers to that code.' });
      if (req.method === 'GET' && !action) return send(res, 200, room);
      const body = await readBody(req);
      if (action === 'sync' && req.method === 'POST') {
        const synced = partyRooms.sync({ code, memberId: body && body.memberId, positionMs: body && body.positionMs, playing: body && body.playing, identity: body && body.identity, label: body && body.label });
        if (synced.error === 'unknown-member') return send(res, 409, synced);
        if (synced.error) return send(res, 404, synced);
        return send(res, 200, synced);
      }
      if (action === 'leave' && req.method === 'POST') {
        return send(res, 200, partyRooms.leave({ code, memberId: body && body.memberId }));
      }
      return send(res, 404, { error: 'unknown-action', message: 'That door does not exist.' });
    }

    // My List, on the hub: the living room's list IS the bedroom's list and the browser's list.
    // GET answers the whole array (the app caches it per profile), POST adds or removes.
    if (path === '/app/v1/list' && req.method === 'GET') {
      const profile = contentProfile(u.searchParams.get('profile') || u.searchParams.get('profileId'), res);
      if (!profile) return;
      return send(res, 200, { profile: profile.id, ids: visibleList(profile) });
    }
    if (path === '/app/v1/list' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const profile = contentProfile(body.profile || body.profileId, res);
      if (!profile) return;
      const who = profile.id;
      const on = body.add === undefined ? !store.inList(who, body.identity) : Boolean(body.add);
      if (on && hiddenIdentity(profile, body.identity, body)) return send(res, 403, { error: 'Title unavailable for this profile' });
      if (on) store.listAdd(who, body.identity); else store.listRemove(who, body.identity);
      return send(res, 200, { ok: true, identity: body.identity, inList: on,
        ids: visibleList(profile) });
    }

    // Reactions and seen state, per profile. "Like"/"love" feed the taste fingerprint; "dislike"
    // subtracts; "seen" keeps a watched title out of the mood board while it stays on My List.
    if (path === '/app/v1/reaction' && req.method === 'GET') {
      const who = u.searchParams.get('profile') || u.searchParams.get('profileId') || 'default';
      const profile = contentProfile(who, res);
      if (!profile) return;
      const reactions = Object.fromEntries(Object.entries(store.reactionsFor(who)).filter(([id]) => !hiddenIdentity(profile, id)));
      return send(res, 200, { profile: profile.id, reactions });
    }
    if (path === '/app/v1/reaction' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const who = body.profile || body.profileId || 'default';
      const allowed = ['like', 'love', 'dislike', 'none'];
      const reaction = String(body.reaction || 'none').toLowerCase();
      if (!allowed.includes(reaction)) {
        return send(res, 400, { error: 'reaction must be like, love, dislike or none', reaction });
      }
      const now = store.setReaction(who, body.identity, reaction);
      return send(res, 200, { ok: true, identity: body.identity, reaction: now });
    }
    if (path === '/app/v1/seen' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.identity) return send(res, 400, { error: 'identity required' });
      const who = body.profile || body.profileId || 'default';
      const seen = store.setSeen(who, body.identity, body.seen !== false);
      return send(res, 200, { ok: true, identity: body.identity, seen });
    }

    return send(res, 404, { error: 'not found', path });
  } catch (e) {
    log('REQUEST FAIL', path, e.stack || e.message);
    return send(res, 500, { error: String(e.message || e) });
  }
}

// A certificate pair turns the hub into an https server directly. A household that puts the hub behind
// a TLS terminator instead still gets the right scheme from `core/origin.js`, because the proxy is the
// machine the television actually talks to.
const server = tlsOptions ? https.createServer(tlsOptions, handle) : http.createServer(handle);

server.listen(PORT, HUB_BIND, () => {
  const bindLabel = HUB_BIND.includes(':') ? '[' + HUB_BIND + ']' : HUB_BIND;
  log(HUB_ID, HUB_VERSION, 'on ' + SCHEME + '://' + bindLabel + ':' + PORT
    + '  (clients: /app/v1/home?profile=<id>)');
  // ffmpeg reads a torrent through this hub's own proxy so the cushion sits in front of it too; it needs
  // to know the address to loop back to.
  readahead.setSelfOrigin(SCHEME + '://127.0.0.1:' + PORT);
  // The hub follows its own origin on a slow timer, so "update the app" never leaves an old hub
  // behind — and a hub that cannot self-pull (dirty checkout, no git) logs why once per pass.
  // A loopback offline preview is deliberately a sealed renderer-inspection lane: even its delayed
  // status check must not fetch a remote Git origin while someone is evaluating the UI.
  if (!OFFLINE_PREVIEW) hubupdate.start(log);
  log('addons:', registry.providers.map((p) => p.id + (p.native ? '' : '@' + p.priority)).join(', '));
  log('rows:', registry.rows.map((r) => r.id + '/' + (r.scope || 'all') + '@' + r.order).join(', '));
  log('rules:', registry.rules.map((r) => r.id + '@' + r.order).join(', '));
  log('gateway:', gateway.status().mode, '-', gateway.status().note);
  {
    const d = debrid.status();
    log('debrid:', d.enabled ? ((d.providerLabel || d.provider || 'no provider') + ' - ' + d.note) : d.note);
  }
  {
    const ra = readahead.cfg();
    log('readahead:', ra.on
      ? Math.round(ra.maxBytes / 1048576) + 'MB or ' + ra.maxSec + 's of media per copy, '
        + ra.copies + ' copies, pre-roll ' + ra.preSec + 's/' + Math.round(ra.preMB / 1048576) + 'MB'
        + ' (' + ra.preMs + 'ms max), rate sample ' + ra.sustainMs + 'ms in ' + ra.windowMs
        + 'ms windows, downgrade after ' + ra.starvedWindows + ' slow windows'
      : 'off (playback.readAhead=false) - torrent bytes are piped straight to the player');
  }
  log('probe:', probe.ENABLED
    ? 'measures ' + Math.round(probe.limits.PROBE_BYTES / 1024) + ' KB per link, '
      + probe.limits.CONCURRENCY + ' at a time, max ' + probe.limits.BUDGET_MS
      + 'ms per play decision, cache ' + probe.FILE
    : 'off (PROBE_ENABLED=0) - every source is ranked on metadata alone');
  // The two things that read the files themselves. Both fail the same way when the binary is missing —
  // every copy looks like it states no language, or a browser is handed a container it cannot open — so
  // the state of the tooling belongs on the console next to the gateway line, not buried in /healthz.
  log('tracks:', media.status().binFound
    ? (media.status().binVersion || 'ffprobe') + ' at ' + media.status().bin + ' - cache ' + media.status().file
      + ', ' + media.limits.PREWARM_MAX + ' probed per title page, ' + media.limits.PLAY_WAIT_MS
      + 'ms max wait at play'
    : 'NO ffprobe (' + media.status().binNote + ') - audio languages stay "not stated"');
  // Pairing by typing an address with a remote is the worst interaction in the product, so the hub says
  // what it is called and where it lives on the LAN. Off with ANNOUNCE=0.
  discovery.start(PORT, SCHEME);
  log('remux:', remux.status().binFound
    ? (remux.status().binVersion || 'ffmpeg') + ' at ' + remux.status().bin + ' - fragmented MP4 and HLS, '
      + remux.status().max + ' concurrent, video always copied'
    : 'NO ffmpeg (' + remux.status().binNote + ') - container "mp4"/"hls" answer 503, native playback unaffected');
  // Addons warm their own caches on their own schedule (see each addon's start()).
  // Kick the legacy compat load in the background too, exactly as the old addon did on listen.
  for (const p of compatProviders()) ensureCompat(p);
  // Faces are the first thing a household sees, before they have watched a single thing, so the pictures
  // are fetched at boot and kept. A profile screen then answers from this box in milliseconds.
  if (OFFLINE_PREVIEW) {
    previewTelemetry.skipped.avatars++;
    previewTelemetry.skipped.genres++;
  } else {
    avatars.warm();
    // Genre shelves read whatever the addons have already said. On a fresh process that is nothing, so the
    // first home page a household sees after a restart is missing Action, Comedy and Horror entirely, and it
    // only fills in once someone happens to look at them. Warm the genres the addons themselves declare, in
    // the background, never inside a request.
    addons.warmGenres()
      .then((n) => { if (n) console.log('genres: ' + n + ' catalog pages warmed from what the addons declare'); })
      .catch(() => {});
  }
});

// The one export this file has ever needed. A gate that wants the seat arithmetic used to have no way to
// reach it: `hub/index.js` is a server, and the only door in was a port. scripts/check-seat-swarm-liveness.mjs
// boots this module with `http.Server.prototype.listen` stubbed out (it never binds anything) and then calls
// this with fixture rows, so the real ranking runs in-process, in milliseconds, in a gate that opens no port.
module.exports = { rankOnlySources, pickAndPlay };
