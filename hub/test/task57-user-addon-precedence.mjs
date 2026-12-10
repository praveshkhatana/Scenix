#!/usr/bin/env node
/*
 * hub/test/task57-user-addon-precedence.mjs - Task-57, defect 1: a user-installed add-on must win
 * over the built-in indexers it collides with.
 *
 * The collision is deliberate. This hub ships a built-in Public Domain Movies provider answering
 * curated `pd:archive-...` identities at priority 35. The gate installs a stub add-on under the id
 * `pd` - the one name that makes it addressable for exactly those identities - and has it answer
 * one of them with a distinctive title plus a torrent stream. Before the fix every external
 * defaulted to a priority at or above 40, above the built-in's 35, so the built-in won every
 * collision. After the fix (core/addons.js, userAddonPriority) every user add-on is folded below
 * the built-in floor, so the add-on's own metadata and stream come back FIRST and the built-in
 * remains behind them as a fallback. Debrid and the gateway stay off by default and are irrelevant
 * to this path: nothing here negotiates a torrent, it only watches who answers first.
 *
 * Asserted:
 *   1. /app/v1/meta for the collided identity returns the ADDON's title, not the built-in's.
 *   2. Its sources rank the addon's stream first (provider 'torrent') and keep the built-in's
 *      'Archive.org' source behind it as the fallback.
 *   3. /app/v1/addons exposes the fold structurally: the user row is `native: false` with a
 *      priority below 10, and below the built-in row's 35.
 *
 *   node hub/test/task57-user-addon-precedence.mjs
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub, die, finish } from './_hub.mjs';

const STUB_TITLE = 'ZZZ User Pick Of The Living Dead';
const STUB_REMOTE_ID = 'archive-night_of_the_living_dead_ipod';
// identityFor() rebuilds exactly the built-in provider's curated identity from this remote id,
// which is the collision: 'pd:archive-night_of_the_living_dead_ipod'.
const PD_IDENTITY = 'pd:' + STUB_REMOTE_ID;
const INFO_HASH = 'a1b2c3d4e5f60123456789abcdefabba1234567'; // 40 hex chars, a well-formed info hash

// One stub add-on answering manifest, meta and stream for every path it is asked.
const seen = [];
const addon = http.createServer((req, res) => {
  seen.push(req.method + ' ' + req.url);
  let body = null;
  if (req.url === '/manifest.json') {
    body = {
      id: 'user.pd.fixture', version: '1.0.0', name: 'User PD Fixture',
      resources: ['meta', 'stream'], types: ['movie'],
    };
  } else if (req.url.startsWith('/meta/')) {
    body = { meta: { id: STUB_REMOTE_ID, type: 'movie', name: STUB_TITLE, imdbRating: 9.1 } };
  } else if (req.url.startsWith('/stream/')) {
    body = { streams: [{ name: 'User Pick 720p WEB-DL', infoHash: INFO_HASH, videoSize: 734003200 }] };
  }
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body || {}));
});

// Every other native stays off so the only two voices in this room are the colliding pair.
const OTHER_NATIVES = ['live-tv', 'kids-yt', 'local-files', 'framextv', 'igc', 'audio-pack']
  .map((id) => ({ id, name: id, native: true, enabled: false }));

async function main() {
  const watchdog = setTimeout(() => die(new Error('task57-user-addon-precedence exceeded its 120s watchdog')), 120000);
  let hub = null;
  let okDetail = null;
  const debug = { addonsRow: null, meta: null };
  try {
    await new Promise((resolve) => addon.listen(0, '127.0.0.1', resolve));
    hub = await bootHub({
      label: 'task57-user-addon-precedence',
      env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: '' },
      profiles: [{ id: 'viewer', name: 'Viewer', kind: 'adult', age: 18 }],
      seedFiles: {
        'settings.json': {},
        'addons.json': {
          addons: [
            {
              id: 'pd', name: 'User PD Fixture',
              url: `http://127.0.0.1:${addon.address().port}/manifest.json`,
              enabled: true, provenance: { kind: 'manual' },
            },
            { id: 'public-domain', name: 'Public Domain Movies', native: true, enabled: true },
            ...OTHER_NATIVES,
          ],
        },
      },
    });

    // 1 + 2. One press on the collided identity: the add-on's content wins, its stream ranks
    // first, and the built-in survives behind it as a fallback rather than disappearing.
    const pre = await hub.get('/app/v1/addons');
    debug.addonsRow = ((pre.json || {}).addons || []).find((r) => r.id === 'pd') || null;
    const detail = await hub.get(`/app/v1/meta/${PD_IDENTITY}?type=movie&profile=viewer`);
    debug.meta = detail.json || null;
    assert.equal(detail.status, 200, `meta must answer, got ${detail.status}: ${(detail.text || '').slice(0, 400)}`);
    assert.equal(detail.json.title, STUB_TITLE,
      `the user add-on must win the title merge, got "${detail.json && detail.json.title}"`);
    const sources = (detail.json && detail.json.sources) || [];
    assert.ok(sources.length >= 2, `both contributors must remain: ${JSON.stringify(sources)}`);
    assert.equal(sources[0].provider, 'torrent',
      `the add-on's stream must outrank the built-in: ${JSON.stringify(sources[0])}`);
    assert.equal(sources[0].kind, 'torrent');
    assert.ok(sources.some((s) => String(s.label || '').startsWith('Archive.org')),
      `the built-in must remain as fallback: ${JSON.stringify(sources.map((s) => s.label))}`);

    // 3. The priority book shows the fold: a user add-on sits below every built-in floor.
    const list = await hub.get('/app/v1/addons');
    assert.equal(list.status, 200, `addons list must answer, got ${list.status}`);
    const rows = (list.json && list.json.addons) || [];
    const mine = rows.find((r) => r.id === 'pd');
    const builtIn = rows.find((r) => r.id === 'public-domain');
    assert.ok(mine, 'the installed add-on must be listed');
    assert.ok(builtIn, 'the built-in provider must be listed');
    assert.equal(mine.native, false, 'a user add-on is never native');
    assert.equal(builtIn.native, true);
    assert.ok(Number(mine.priority) < 10,
      `user add-on priority must sit below the built-in floor, got ${mine.priority}`);
    assert.ok(Number(mine.priority) < Number(builtIn.priority),
      `user add-on (${mine.priority}) must outrank the built-in (${builtIn.priority})`);
    assert.equal(Number(builtIn.priority), 35, 'the built-in keeps its own priority');

    okDetail = `"${detail.json.title}" won the collision; ${sources.length} sources led by the add-on torrent `
      + `with the built-in behind it; priorities pd=${mine.priority} < public-domain=${builtIn.priority}`;
  } catch (error) {
    console.error('--- stub requests ---\n' + (seen.length ? seen.join('\n') : '(none)'));
    console.error('--- meta sources ---\n' + JSON.stringify((debug.meta || {}).sources || null, null, 2));
    console.error('--- debug ---\n' + JSON.stringify(debug.addonsRow, null, 2));
    console.error('--- hub log (last 30) ---\n'
      + (hub ? hub.log().split('\n').slice(-30).join('\n') : '(hub never booted)'));
    throw error;
  } finally {
    clearTimeout(watchdog);
    try { if (hub) await hub.close(); } catch (e) { /* already closed */ }
    try { await new Promise((resolve) => addon.close(resolve)); } catch (e) { /* already closed */ }
  }
  finish('TASK57 USER ADDON PRECEDENCE', okDetail);
}

main().catch(die);