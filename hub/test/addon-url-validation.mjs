#!/usr/bin/env node
/*
 * hub/test/addon-url-validation.mjs — the install route is where an arbitrary string becomes a source.
 *
 * check-addon-boundary.js already proves what core/addons.js does to a request once it is allowed to
 * happen (redirect limits, body caps, DNS-pinned connects). What nothing proved is the door in front of it:
 * the POST /app/v1/addons contract on a live hub — which addresses may be installed at all, and whether a
 * rejection leaves the household in half-installed state. That is the boundary a TV or a phone can drive,
 * and the one where "it looked fine locally" turns into an SSRF hop to the router.
 *
 * It also covers the sibling rule on the other side of the same feature: /app/v1/proxy serves `file://`
 * URLs only inside a media root an installed addon declared. A query string must never walk out of it.
 *
 *   node hub/test/addon-url-validation.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, fetchRaw, finish, fixtureBytes } from './_hub.mjs';

const REJECTED = [
  ['no scheme at all', 'example.com/manifest.json'],
  ['empty', ''],
  ['not a url', ':::'],
  ['file read', 'file:///etc/passwd'],
  ['javascript pseudo-protocol', 'javascript:alert(1)'],
  ['bare host, no host part', 'http://'],
  ['ftp', 'ftp://example.com/manifest.json'],
  ['loopback v4', 'https://127.0.0.1:9/manifest.json'],
  ['loopback hostname', 'http://localhost:8788/manifest.json'],
  ['loopback uppercase', 'https://LOCALHOST/manifest.json'],
  ['loopback decimal form', 'http://2130706433/manifest.json'],
  ['loopback hex form', 'http://0x7f000001/manifest.json'],
  ['loopback short form', 'http://127.1/manifest.json'],
  ['loopback v6', 'https://[::1]/manifest.json'],
  ['this hub itself', 'http://0/manifest.json'],
  ['private LAN', 'https://192.168.1.10:8788/manifest.json'],
  ['private 10/8', 'https://10.0.0.5/manifest.json'],
  ['link-local / cloud metadata', 'https://169.254.169.254/latest/meta-data/manifest.json'],
  ['carrier-grade NAT', 'https://100.64.0.1/manifest.json'],
  ['internal name', 'https://scenix.local/manifest.json'],
  ['userinfo hides the real host', 'http://user:sekret@127.0.0.1/manifest.json'],
];

async function main() {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-addon-boundary-media-'));
  const bytes = fixtureBytes(64_000);
  fs.writeFileSync(path.join(mediaDir, 'in-root.mkv'), bytes);

  const hub = await bootHub({ env: { MEDIA_DIR: mediaDir }, label: 'addon-boundary' });
  try {
    const before = await hub.get('/app/v1/addons');
    assert.equal(before.status, 200);
    const baselineIds = (before.json.addons || []).map((addon) => addon.id);
    assert.ok(baselineIds.length, 'a fresh hub seeds its native providers; otherwise this test proves nothing');

    // Every hostile address is refused at the door with one honest sentence, in milliseconds.
    for (const [label, url] of REJECTED) {
      const answer = await hub.post('/app/v1/addons', { url });
      assert.equal(answer.status, 400, `${label}: "${url}" must be refused with 400, got ${answer.status}: ${answer.text.slice(0, 160)}`);
      assert.match(String(answer.json?.error), /public HTTP\(S\) address/,
        `${label}: the refusal has to name the rule, not a stack trace (${answer.text.slice(0, 160)})`);
    }

    // A rejection may not leak what was typed — manifest URLs carry paid tokens on real installs.
    const leaky = await hub.post('/app/v1/addons', { url: 'http://user:sekret@127.0.0.1/manifest.json' });
    assert.doesNotMatch(leaky.text, /sekret/, 'the answer must not echo credentials back to the caller');

    // Nothing half-installed: the addon list is exactly what it was.
    const after = await hub.get('/app/v1/addons');
    assert.deepEqual((after.json.addons || []).map((addon) => addon.id), baselineIds,
      'a rejected install leaves no row behind');

    // The same honesty one route over: file serving stays inside the roots an addon declared.
    const inside = encodeURIComponent('file://' + path.join(mediaDir, 'in-root.mkv'));
    const served = await fetchRaw(`${hub.base}/app/v1/proxy?u=${inside}`);
    assert.equal(served.status, 200, 'a file inside the media root is served');
    assert.deepEqual(served.body, bytes, 'with its real bytes');

    // On Windows a drive-less file url (`file:///etc/hosts`) dies inside fileURLToPath itself
    // (ERR_INVALID_FILE_URL_PATH — "/etc/hosts" is not absolute on win32), so the hub answers 400 before
    // the root check ever runs. Asking for a Windows-native path outside the root exercises the very same
    // rule the POSIX branch proves, and the refusal text stays identical on both platforms.
    const outsideTarget = process.platform === 'win32'
      ? 'file:///C:/Windows/System32/drivers/etc/hosts'
      : 'file:///etc/hosts';
    const refused = await hub.get(`/app/v1/proxy?u=${encodeURIComponent(outsideTarget)}`);
    assert.equal(refused.status, 403, `${outsideTarget} may not be readable through the proxy (got ${refused.status})`);
    assert.match(String(refused.json?.error), /outside every media root/, 'and the refusal says why');

    const traversal = encodeURIComponent('file://' + path.join(mediaDir, '..', '..', 'etc', 'passwd'));
    const walked = await hub.get(`/app/v1/proxy?u=${traversal}`);
    assert.ok(walked.status === 403 || walked.status === 404,
      `a ".." walk out of the media root must not return the file (got ${walked.status}: ${walked.text.slice(0, 160)})`);
    if (walked.status === 200) assert.ok(!/^root:/m.test(walked.text), 'a walked path must not hand over /etc/passwd');

    // A seek inside the root still costs one range request, like any other source.
    const ranged = await fetchRaw(`${hub.base}/app/v1/proxy?u=${inside}`, { Range: 'bytes=10-19' });
    assert.equal(ranged.status, 206, 'ranges are honoured inside the root');
    assert.deepEqual(ranged.body, bytes.subarray(10, 20));

    finish('ADDON URL VALIDATION', `${REJECTED.length} hostile installs refused, media roots held`);
  } finally {
    await hub.close();
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
}

main().catch(die);
