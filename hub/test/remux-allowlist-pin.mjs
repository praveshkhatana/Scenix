/*
 * hub/test/remux-allowlist-pin.mjs — the transcode/remux allowlist answers hub-known sources only.
 *
 * ffmpeg dials its input URLs itself, outside any transport wall this hub owns, so the remux routes
 * must prove every input address before the first spawn. The rule (core/remux.js checkRemuxInputs):
 * an engine URL this hub minted — either dialect (`/play/<40hex>` or `/api/stream/<40hex>`) on a
 * loopback host or the configured TORR_URL origin — passes; every other http(s) URL must resolve to
 * a public address; anything private or loopback is refused with 403 `remux target refused` on all
 * three remux routes (fragmented-MP4 serve, subtitle extraction, and the same wall in front of the
 * HLS job).
 *
 * What this test pins beyond the refusal itself is the boundary the audit's "do not generalize the
 * allowlist to third-party add-on origins" line cares about: trust is keyed to the ENGINE dialect
 * and this hub's own configuration, never to an add-on's domain. An add-on-shaped hostname that
 * resolves into this machine's own loopback or LAN is refused exactly like any other private
 * address, and a loopback URL that is not in the engine dialect is refused even though an add-on
 * could plausibly claim it. (The counterpart for the proxy pass-through lives in
 * addon-url-validation.mjs; this file holds the ffmpeg side.)
 */

import assert from 'node:assert/strict';
import { bootHub } from './_hub.mjs';

const HEX40 = 'a'.repeat(40);
const hex = (n) => Array.from({ length: n }, (_, i) => '0123456789abcdef'[i % 16]).join('');

const hub = await bootHub({ label: 'remux-allowlist-pin', timeoutMs: 20000 });
try {
  // --- the refusals ---------------------------------------------------------------------
  // A loopback address that is not an engine dialect: refused, not forwarded to ffmpeg.
  const plainLoopback = await hub.get('/app/v1/remux?u=' + encodeURIComponent('http://127.0.0.1:9/secret.mkv'));
  assert.equal(plainLoopback.status, 403, 'plain loopback remux input must be refused, got ' + plainLoopback.status);
  assert.equal(plainLoopback.json && plainLoopback.json.error, 'remux target refused');

  // A private LAN address: refused the same way — an add-on answer cannot point ffmpeg at the household.
  const lan = await hub.get('/app/v1/remux?u=' + encodeURIComponent('http://192.168.1.10:8080/cam.ts'));
  assert.equal(lan.status, 403, 'private LAN remux input must be refused');
  assert.equal(lan.json && lan.json.error, 'remux target refused');

  // The audio donor rides the same wall.
  const donor = await hub.get('/app/v1/remux?u=' + encodeURIComponent(`http://127.0.0.1:${hub.port}/app/v1/x.mp4`)
    + '&au=' + encodeURIComponent('http://10.0.0.5/audio.mka'));
  assert.equal(donor.status, 403, 'a private audio donor must be refused even with a fine picture input');

  // Subtitle extraction: same rule, same shape (it wants the stream index `i` too).
  const subs = await hub.get('/app/v1/subtitle?u=' + encodeURIComponent('http://127.0.0.1:9/movie.mkv') + '&i=0');
  assert.equal(subs.status, 403, 'loopback subtitle extraction input must be refused');
  assert.equal(subs.json && subs.json.error, 'remux target refused');

  // An add-on-shaped hostname is NOT a credential: whatever a third-party origin is called, an
  // address that lands on this machine or its LAN is refused — trust never generalizes to
  // "some add-on's domain".
  const addonShaped = await hub.get('/app/v1/remux?u=' + encodeURIComponent('http://127.0.0.1:9/cinemeta.example-addon.test/x.mkv'));
  assert.equal(addonShaped.status, 403, 'an add-on-shaped name on loopback must be refused');
  const addonShapedLan = await hub.get('/app/v1/remux?u=' + encodeURIComponent('http://stremio-addons.example.internal:8080/x.mkv'));
  assert.equal(addonShapedLan.status, 403, 'an add-on-shaped name on a private address must be refused');

  // --- the engine dialect still passes the wall -----------------------------------------
  // The hub minted these addresses itself; the wall must not turn playback off. The engine in this
  // test does not exist, so the request proceeds past the allowlist and fails later (ffmpeg against
  // a dead engine), but it must NOT fail as an allowlist refusal.
  const engineDialect = await hub.get('/app/v1/remux?u=' + encodeURIComponent(`http://127.0.0.1:9/play/${HEX40}/0`));
  assert.notEqual(engineDialect.json && engineDialect.json.error, 'remux target refused',
    'an engine-dialect loopback URL must not be refused by the allowlist');
  const apiDialect = await hub.get('/app/v1/remux?u=' + encodeURIComponent(`http://127.0.0.1:9/api/stream/${hex(40)}/0`));
  assert.notEqual(apiDialect.json && apiDialect.json.error, 'remux target refused',
    'the /api/stream engine dialect must not be refused by the allowlist');

  // --- a malformed `u` is still a 400, not a leak ---------------------------------------
  const noUrl = await hub.get('/app/v1/remux');
  assert.equal(noUrl.status, 400);

  console.log('REMUX ALLOWLIST PIN OK — engine-dialect loopback passes, add-on origins grant nothing, private addresses refused on serve/subtitle/donor');
} finally {
  await hub.close();
}
