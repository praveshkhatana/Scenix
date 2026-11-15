#!/usr/bin/env node
/*
 * Add-on control that Stremio users expect and this hub did not have: read an installed source's own
 * options, change them, and see whether anything actually changed — plus community discovery through the
 * `addon_catalog` extension, kept visibly separate from hub/registry's curated directory.
 *
 * Everything here runs against scripts/fake-torrent-engine.mjs's fixture add-on, which answers a manifest
 * at `/<options>/manifest.json`, changes its copy list when the options say so, and 404s one option path.
 * That is what makes "a configure string that does not work" testable instead of something a user discovers
 * by watching an empty shelf. No network, no swarm, ~2 s.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const PORT = Number(process.env.GS_ADDON_FIXTURE_PORT || 8407);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-addcfg-'));

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// One installed source, written the way the hub's own file stores it, so this exercises the real load path.
fs.writeFileSync(path.join(DATA, 'addons.json'), JSON.stringify([{
  id: 'fixture', name: 'Fixture add-on', url: `http://127.0.0.1:${PORT}/manifest.json`,
  enabled: true, addedAt: Date.now(), priority: 40, configured: true, provenance: { kind: 'manual' },
}]));

const fixture = spawn(process.execPath, [path.join(ROOT, 'scripts', 'fake-torrent-engine.mjs'),
  '--addon-port', String(PORT), '--engine-port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
let fixtureLog = '';
fixture.stdout.on('data', (b) => { fixtureLog += b.toString(); });
fixture.stderr.on('data', (b) => { fixtureLog += b.toString(); });

const cleanup = () => {
  try { fixture.kill('SIGTERM'); } catch (e) { /* already gone */ }
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) { /* temp dir, best effort */ }
};

async function waitForFixture() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/manifest.json`, { signal: AbortSignal.timeout(500) });
      if (r.ok) return true;
    } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function main() {
  if (!await waitForFixture()) {
    record('fixture add-on came up', false, fixtureLog.slice(0, 300));
    return;
  }
  record('fixture add-on came up', true, `http://127.0.0.1:${PORT}`);

  process.env.DATA_DIR = DATA;
  process.env.ADDON_ALLOW_PRIVATE = '1'; // the fixture is loopback; installing it must not need a fake DNS
  const addons = require(path.join(ROOT, 'hub/core/addons.js'));
  const registryStub = { providers: [], byId: {}, add() {}, remove() {} };
  await addons.init(registryStub, {});

  const addon = addons.byId('fixture');
  if (!addon) {
    record('the installed source mounted', false, 'byId returned nothing');
    return;
  }
  record('the installed source mounted', true, addon.url);

  const before = await addon.fetchStreams('imdb:tt0000001');
  record('the unconfigured source offers one copy', Array.isArray(before) && before.length === 1,
    `${Array.isArray(before) ? before.length : typeof before} copies`);

  // What the Settings screen would render: the protocol's own configurable flag, the landing page the
  // add-on author ships, and the options currently baked into the address.
  const info0 = addons.configureInfo('fixture');
  record('a configurable source says so and names its own configure page',
    info0 && info0.configurable === true && /\/configure$/.test(info0.configPage || ''),
    info0 ? info0.configPage : 'no info');
  record('idPrefixes are reported for the install filter',
    Array.isArray(info0.idPrefixes), `${(info0.idPrefixes || []).length} prefixes`);

  // Change the options through the hub, not by editing a file.
  const changed = await addons.setConfig('fixture', 'two=1');
  record('options can be changed on a running source', changed && changed.ok === true,
    changed && changed.error ? changed.error : (changed.after || ''));
  const addon1 = addons.byId('fixture');
  const after = addon1 ? await addon1.fetchStreams('imdb:tt0000001') : null;
  record('the configured path is what actually answers — the option took effect',
    Array.isArray(after) && after.length === 2,
    `${Array.isArray(after) ? after.length : typeof after} copies after configuring`);
  record('nothing about the source was lost by reconfiguring it',
    changed && changed.capabilities && changed.capabilities.before.length === changed.capabilities.after.length,
    `${JSON.stringify(changed && changed.capabilities)}`);

  // Community discovery runs before the deliberate failure below, because a refused path puts that host in
  // its normal one-minute silence and a test that reads nothing afterwards would prove nothing.
  const discovered = await addons.discoverAddons({});
  const neighbor = discovered.find((f) => f.name === 'Discovered Neighbor');
  record('community catalogs are read from installed sources', Boolean(neighbor),
    `${discovered.length} discovered`);
  record('a discovered source is marked unreviewed and carries its manifest address',
    neighbor && neighbor.reviewed === false && /\/configured\/manifest\.json$/.test(neighbor.manifestUrl)
      && neighbor.discoveredFrom === 'fixture',
    neighbor ? `${neighbor.name} reviewed=${neighbor.reviewed} from ${neighbor.discoveredFrom}` : '');

  // The failure that used to be silent: an option string pointing at nothing.
  const bad = await addons.setConfig('fixture', 'broken=1');
  record('a configure string that does not answer is refused',
    bad && bad.ok === false && bad.status === 422, `${bad && bad.status} ${(bad && bad.error) || ''}`);
  const infoAfterBad = addons.configureInfo('fixture');
  record('a refused change leaves the working options in place',
    JSON.stringify(infoAfterBad.options) === JSON.stringify(['two=1']),
    JSON.stringify(infoAfterBad.options));

  // A debrid token is the common case, and a screenshot of it is a leaked account.
  const tokenish = 'debrid=real-debrid:Sq8Kd9mZlP2tR7yB4nQ6xV1c';
  const withToken = await addons.setConfig('fixture', tokenish);
  const shown = addons.configureInfo('fixture');
  const open = addons.configureInfo('fixture', { reveal: true });
  record('an option carrying credentials is masked by default and revealed on request',
    withToken.ok === true && /debrid=\*\*\*/.test(shown.options.join('|'))
      && open.options.join('|').includes('Sq8Kd9mZlP2tR7yB4nQ6xV1c')
      && !JSON.stringify(shown).includes('Sq8Kd9mZlP2tR7yB4nQ6xV1c'),
    `${shown.options.join(' ')} | revealed: ${open.options.join(' ')} | ${withToken.ok ? '' : withToken.error} | shown=${JSON.stringify(shown)}`);
  record('the change report never repeats the raw secret either',
    !String(withToken.after || '').includes('Sq8Kd9mZlP2tR7yB4nQ6xV1c'),
    String(withToken.after || ''));

  // Discovery must not offer a source this hub already has: point this hub at the very address the
  // community catalog advertises, and that row should disappear.
  await addons.setConfig('fixture', 'configured');
  const again = await addons.discoverAddons({});
  record('discovery does not offer back an address this hub already has',
    !again.some((f) => f.manifestUrl === `http://127.0.0.1:${PORT}/configured/manifest.json`),
    `${again.length} rows after installing that address`);

  // The shelf view that explains "nothing plays" without guessing.
  const shelf = addons.shelfReport();
  record('the shelf report answers per installed source, with ages',
    shelf.length >= 1 && shelf[0].cachedStreamAnswers >= 0 && typeof shelf[0].host === 'string',
    shelf.map((s) => `${s.host}:${s.state}:${s.cachedStreamAnswers}`).join(' '));
}

main()
  .catch((e) => record('add-on control checks ran', false, e && (e.stack || e.message)))
  .finally(() => {
    cleanup();
    const bad = results.filter((r) => !r.ok);
    if (bad.length) console.log('failed: ' + bad.map((b) => b.name).join(' | '));
    process.exit(bad.length ? 1 : 0);
  });
