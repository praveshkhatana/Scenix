#!/usr/bin/env node
/*
 * hub/test/task57-standalone.mjs - Task-57, defect 3: the app and hub must work for basic browsing
 * WITHOUT the always-on backbone hub.
 *
 * STANDALONE TEST NOTE (the audit this gate proves)
 * ------------------------------------------------
 * What breaks without the backbone: add-on catalogs and sources go unanswered, and a title that
 * only an add-on could answer has no copy to press. What must NOT break: browsing what the install
 * itself can answer, playback of what it holds, and honest refusals for the rest.
 *
 *   - Catalog (fixed here): providers are walked IN PARALLEL, each page inside its own budget
 *     (index.js, ctx.library). Walked serially, every unreachable add-on stacked its catalog
 *     budget in sequence, so a standalone hub answered Home only after N dead timeouts piled up.
 *     Parallel, the library costs one budget however many sources are down, and a provider that
 *     fails costs only its own pages, never the whole screen. Item order is unchanged, so rows
 *     that read the library as-ranked see no difference.
 *   - Sources: a title answered by a built-in provider (Public Domain Movies, Local Files) needs
 *     no add-on at all. Debrid stays off by default and the gateway is never required on this
 *     path; the user's own add-ons simply rank first when present (task57-user-addon-precedence).
 *   - Playback: local files serve over /app/v1/proxy with byte ranges - fully offline. A torrent
 *     with no gateway answers a terminal 404 (torrents-need-gateway) carrying the winning magnet,
 *     never a spinner; a client-torrent handoff covers the rest. Unknown identities answer a bounded
 *     refusal that says why: 404 when every asker has answered nothing, 503 while a connected but
 *     silent asker is still pending within the bounded settle - never a hang, never a 500.
 *   - Screen: rows that empty out are dropped, so a standalone Home shows what CAN be answered
 *     instead of headings over nothing, and capabilities() keeps reporting facts about this install.
 *
 * This gate mounts two dead hosts and one connected-but-silent add-on beside the built-ins and
 * holds that line: Home answers with real browsable items inside a bounded time, search and meta
 * answer, local playback delivers the file's bytes, and every refusal is terminal and explanatory.
 *
 *   node hub/test/task57-standalone.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bootHub, die, fetchRaw, finish, fixtureBytes } from './_hub.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FIXTURE = fixtureBytes(65536);
const MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-task57-standalone-media-'));
// describe() turns this into the title "Household Film 2024"; the slug is the local identity.
fs.writeFileSync(path.join(MEDIA_DIR, 'Household Film 2024.mkv'), FIXTURE);
// The local-files identity keys on the file NAME without its extension (two encodes of the same
// film collapse to one tile): 'Household Film 2024.mkv' -> 'local:household-film-2024'.
const LOCAL_IDENTITY = 'local:household-film-2024';
const LOCAL_TITLE = 'Household Film 2024';

// Connected, acknowledged, and then silence: this add-on answers its manifest at once and never
// answers anything else within any budget - the shape of an install whose add-on host is up but
// whose backend is not reachable yet.
const slowConns = new Set();
const slow = http.createServer((req, res) => {
  if (req.url === '/manifest.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'silent.fixture', version: '1.0.0', name: 'Silent Fixture',
      resources: ['catalog', 'meta', 'stream'], types: ['movie'],
      catalogs: [{ type: 'movie', id: 'silent', name: 'Silent Shelf' }],
    }));
    return;
  }
  // Nothing else is ever answered; the socket simply stays open.
});
slow.on('connection', (sock) => { slowConns.add(sock); sock.on('close', () => slowConns.delete(sock)); });

// Two configured add-ons whose hosts are gone outright: connection refused at once.
const DEAD_A = 'http://127.0.0.1:1/dead-a';
const DEAD_B = 'http://127.0.0.1:1/dead-b';

const OTHER_NATIVES = ['live-tv', 'kids-yt', 'framextv', 'igc', 'audio-pack']
  .map((id) => ({ id, name: id, native: true, enabled: false }));
// The bundled community seeds ride along unless listed: an empty SEED_ADDON_URLS is falsy and does
// not block the seed merge, so cinemeta/watchhub would be re-added enabled and their unreachable
// hosts would burn budget this test is measuring. Listed disabled, without urls, they stay out.
const SEED_OFF = ['cinemeta', 'opensubtitles', 'watchhub']
  .map((id) => ({ id, name: id, enabled: false }));

async function main() {
  const watchdog = setTimeout(() => die(new Error('task57-standalone exceeded its 120s watchdog')), 120000);
  let hub = null;
  let okDetail = null;
  try {
    await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve));
    hub = await bootHub({
      label: 'task57-standalone',
      env: {
        ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: '',
        // No backbone: announcements off (harness default), gateway off (harness default),
        // and the household's own media directory as the only local library.
        MEDIA_DIR: MEDIA_DIR,
      },
      profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult', age: 18 }],
      seedFiles: {
        'settings.json': {},
        'addons.json': {
          addons: [
            {
              id: 'silent.fixture', name: 'Silent Fixture',
              url: `http://127.0.0.1:${slow.address().port}/manifest.json`,
              enabled: true, provenance: { kind: 'manual' },
            },
            { id: 'dead.a', name: 'Dead A', url: DEAD_A, enabled: true, provenance: { kind: 'manual' } },
            { id: 'dead.b', name: 'Dead B', url: DEAD_B, enabled: true, provenance: { kind: 'manual' } },
            { id: 'local-files', name: 'Local files', native: true, enabled: true },
            { id: 'public-domain', name: 'Public Domain Movies', native: true, enabled: true },
            ...OTHER_NATIVES,
            ...SEED_OFF,
          ],
        },
      },
    });

    // 0. The hub itself is healthy with three sources refusing to speak.
    const health = await hub.get('/healthz');
    assert.equal(health.status, 200, `healthz must answer, got ${health.status}`);

    // 1. Home answers, bounded, and carries what the install can actually serve.
    const startedAt = Date.now();
    let home = null;
    let homeRows = [];
    let localSeen = false;
    for (let attempt = 0; attempt < 10 && !localSeen; attempt++) {
      const res = await hub.get('/app/v1/home?profile=viewer');
      assert.equal(res.status, 200, `home must answer, got ${res.status}: ${(res.text || '').slice(0, 300)}`);
      homeRows = (res.json && res.json.rows) || [];
      localSeen = homeRows.some((r) => (r.items || []).some((it) => String(it.identity || '').startsWith('local:')));
      if (!localSeen) await sleep(500);
    }
    const homeElapsed = Date.now() - startedAt;
    assert.ok(localSeen, `the household's own file never reached a home row; rows: ${homeRows.map((r) => r.id).join(',')}`);
    assert.ok(homeRows.length >= 1, 'a standalone home must still show shelves');
    assert.ok(homeElapsed < 8000,
      `home took ${homeElapsed}ms with three non-speaking sources mounted; a stacked dead-timeout `
      + 'storm would push this well past the bound');
    home = { rows: homeRows.length };

    // 2. Search answers from what the hub already publishes - instant and offline.
    const search = await hub.get('/app/v1/search?q=Household&profile=viewer');
    assert.equal(search.status, 200, `search must answer, got ${search.status}`);
    const found = ((search.json && search.json.items) || []).find((it) => it.identity === LOCAL_IDENTITY);
    assert.ok(found, `search must find the household file; got ${JSON.stringify((search.json || {}).items || []).slice(0, 200)}`);

    // 3. Meta for a built-in identity answers with no add-on reachable.
    const meta = await hub.get(`/app/v1/meta/${LOCAL_IDENTITY}?type=video&profile=viewer`);
    assert.equal(meta.status, 200, `meta must answer for the local title, got ${meta.status}: ${(meta.text || '').slice(0, 300)}`);
    assert.equal(meta.json.title, LOCAL_TITLE, `meta must name the household file, got "${meta.json && meta.json.title}"`);

    // 4. A title nobody can answer is a bounded refusal that says why, not a hang or a 500. The
    //    connected-but-silent add-on is an asker here: while it stays pending the hub honestly
    //    answers 503 (it cannot yet conclude the title is missing); once every asker has answered
    //    nothing the refusal is a terminal 404. Either way it is bounded and explained.
    const ghostMeta = await hub.get('/app/v1/meta/imdb:tt0000000?type=movie&profile=viewer&budgetMs=300', { timeoutMs: 15000 });
    assert.ok(ghostMeta.status === 404 || ghostMeta.status === 503,
      `an unanswerable meta must refuse terminally (404) or as still-pending (503), got ${ghostMeta.status}`);
    assert.ok(ghostMeta.json && (ghostMeta.json.error || ghostMeta.json.detail || ghostMeta.json.code),
      `the refusal has to say why: ${(ghostMeta.text || '').slice(0, 200)}`);

    // 5. Playback of the household's own file works end to end, fully offline.
    const played = await hub.post('/app/v1/play', { identity: LOCAL_IDENTITY, profile: 'viewer' });
    assert.equal(played.status, 200, `playing the local file must return 200, got ${played.status}: ${(played.text || '').slice(0, 300)}`);
    assert.match(String(played.json && played.json.url), /^https?:\/\//, 'the player needs an absolute URL');
    assert.match(String(played.json && played.json.proxiedUrl), /^\/app\/v1\//, 'and the hub-relative form for clients');
    assert.notEqual(played.json && played.json.warming, true, 'a local copy is never "warming"');
    // The press primes the read-ahead cushion; give it a moment, then demand the whole file.
    await sleep(400);
    const served = await fetchRaw(played.json.url, {}, 15000);
    assert.ok(served.status === 200 || served.status === 206,
      `the promised URL must serve the file, got ${served.status}`);
    assert.ok(served.complete, 'the body must end rather than stop mid-promise');
    assert.ok(served.body.equals(FIXTURE), 'byte for byte, or the screen shows garbage');

    // 6. A press on a title with no source anywhere is a terminal refusal that says why.
    const missing = await hub.post('/app/v1/play', { identity: 'local:ghost-not-in-this-household', profile: 'viewer' });
    assert.ok(missing.status >= 400 && missing.status < 500,
      `no-copy must be a terminal 4xx, got ${missing.status}: ${(missing.text || '').slice(0, 200)}`);
    assert.notEqual(missing.json && missing.json.warming, true, 'nothing is warming when no gateway exists');
    assert.ok(missing.json && (missing.json.error || missing.json.detail || missing.json.code),
      `a refusal has to say why: ${(missing.text || '').slice(0, 200)}`);

    okDetail = `home ${home.rows} shelves in ${homeElapsed}ms with 3 mute sources; local file searched, `
      + 'metadatas, played byte-for-byte; unknown title refused terminally';
  } catch (error) {
    console.error('--- hub log (last 30) ---\n'
      + (hub ? hub.log().split('\n').slice(-30).join('\n') : '(hub never booted)'));
    throw error;
  } finally {
    clearTimeout(watchdog);
    try { if (hub) await hub.close(); } catch (e) { /* already closed */ }
    for (const sock of slowConns) { try { sock.destroy(); } catch (e) { /* already gone */ } }
    try { await new Promise((resolve) => slow.close(resolve)); } catch (e) { /* already closed */ }
    try { fs.rmSync(MEDIA_DIR, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  }
  finish('TASK57 STANDALONE', okDetail);
}

main().catch(die);