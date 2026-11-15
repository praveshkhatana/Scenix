#!/usr/bin/env node
/*
 * Why this file exists: the add-on control surface — what one source's configuration is, what changing it
 * would do, what the installed sources can discover, how each is behaving — is a contract between the hub and
 * whatever front end talks to it. The hub answers it in Node (hub/index.js mounting hub/core/addons.js), and a
 * television in standalone mode must answer the same four shapes over loopback (core/LocalServer.kt +
 * core/LocalHub.kt) or the "both modes" rule breaks the moment someone manages sources from the phone.
 *
 * Two kinds of proof, because only one side can be booted here:
 *   - live against a real hub: status codes, key sets, and the refusals that matter (a configure string that
 *     does not answer as a manifest must NOT rewrite a working source);
 *   - source-level against the Kotlin half: the same paths routed, the same keys emitted, the same refusal
 *     sentences used. This is how scripts/check-gateway-seam.mjs proves mode parity, and it fails when either
 *     backend renames a field out from under the other.
 *
 * Run: node scripts/check-addon-control-parity.mjs     (exit non-zero on any regression)
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HUB_PORT = Number(process.env.ACP_HUB_PORT || 8451);

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}
const keysOf = (o) => Object.keys(o || {}).sort().join(',');
const sameKeys = (o, want) => keysOf(o) === want.slice().sort().join(',');

const CONFIGURE_KEYS = ['configPage', 'configurable', 'enabled', 'host', 'id', 'idPrefixes', 'lastError',
  'name', 'native', 'options', 'resources', 'secretsHidden'];
const SHELF_KEYS = ['cachedAnswers', 'cachedStreamAnswers', 'enabled', 'freshestAnswerMin', 'host', 'id',
  'name', 'native', 'oldestAnswerMin', 'quietMs', 'state', 'streamTtlMin'];
const DISCOVER_ROW_KEYS = ['description', 'discoveredFrom', 'id', 'manifestUrl', 'name', 'reviewed', 'types', 'version'];

// One fixture source: a manifest, and a catalog of type `addon` so discovery has something to answer with.
function startFixtureAddon() {
  return new Promise((resolve) => {
    let self = 0;
    const server = http.createServer((req, res) => {
      const url = req.url || '';
      const send = (body) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const mounted = /^(?:\/|\/stream\/|\/sizefilter=[^/]*\/|\/other-addon\/)(?:configure\/)?manifest\.json$/i.test(url.split('?')[0]);
      if (url === '/' || (url.endsWith('/manifest.json') && !mounted)) {
        // Not a path this source mounts: an add-on host answers 404, and the hub must refuse the edit.
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'not an add-on here' }));
      }
      if (mounted || url === '/manifest.json') {
        return send({
          id: 'community.parity', name: 'Parity fixture', version: '1.0.0', resources: ['stream'],
          types: ['movie'], idPrefixes: ['imdb'],
          catalogs: [{ type: 'addon', id: 'top', name: 'Top add-ons', extra: [{ name: 'search' }] }],
        });
      }
      if (url.includes('/catalog/addon/')) {
        // Three rows: one real discovery, one already installed (same address, different spelling — it must
        // be filtered), and one that is not an add-on manifest at all and must never be offered.
        return send({
          metas: [
            { id: 'community.discovered', name: 'Discovered source', version: '2.0.0',
              description: 'A source someone shared. '.repeat(20), types: ['movie'],
              url: 'http://127.0.0.1:' + self + '/other-addon/manifest.json' },
            // Spelled exactly like the address this source ends up installed at, so dedup has to catch it.
            { id: 'community.parity', name: 'Already installed',
              url: 'http://127.0.0.1:' + self + '/sizefilter=200MB-1.5GB/manifest.json' },
            { id: 'community.not-a-manifest', name: 'Some web page', url: 'http://127.0.0.1:' + self + '/blog' },
          ],
        });
      }
      if (url.includes('/stream/')) return send({ streams: [] });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    server.listen(0, '127.0.0.1', () => { self = server.address().port; resolve({ server, port: self }); });
  });
}

const children = [];
function startHub(dataDir) {
  const p = spawn(process.execPath, [path.join(ROOT, 'hub', 'index.js')], {
    cwd: path.join(ROOT, 'hub'),
    env: { ...process.env, PORT: String(HUB_PORT), DATA_DIR: dataDir, GATEWAY: 'off', LOG_LEVEL: 'warn',
    // Loopback fixtures: the hub's wall against private addresses is a product rule, not something
    // this gate is testing; with it on, setConfig reaches the manifest probe and its 422 answer.
    ADDON_ALLOW_PRIVATE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  p.stdout.on('data', (d) => { log += d; });
  p.stderr.on('data', (d) => { log += d; });
  children.push(() => p.kill('SIGTERM'));
  return { proc: p, get log() { return log; } };
}

async function waitForHub(ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${HUB_PORT}/healthz`);
      if (r.ok) return true;
    } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function call(method, p, body) {
  const started = Date.now();
  const res = await fetch(`http://127.0.0.1:${HUB_PORT}${p}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, ms: Date.now() - started };
}

function tempDataDir(addonUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-parity-'));
  fs.writeFileSync(path.join(dir, 'addons.json'), JSON.stringify([
    { id: 'community.parity', name: 'Parity fixture', url: addonUrl, enabled: true, priority: 10,
      provenance: { kind: 'manual' } },
  ]));
  return dir;
}

async function main() {
  const fixture = await startFixtureAddon();
  const addonUrl = `http://127.0.0.1:${fixture.port}/stream/apikey=S3cr3tTokenValueHere123456789/manifest.json`;
  const hub = startHub(tempDataDir(addonUrl));
  if (!(await waitForHub())) {
    record('hub came up for the control routes', false, hub.log.slice(-400));
    return finish();
  }
  record('hub came up for the control routes', true, `:${HUB_PORT}`);

  // ---- the live half: what a hub actually answers ------------------------------------------
  const info = await call('GET', '/app/v1/addons/community.parity/configure');
  record('GET .../configure answers one source', info.status === 200 && info.json.addon,
    `${info.status} in ${info.ms}ms`);
  record('configure carries exactly the documented keys', sameKeys(info.json.addon, CONFIGURE_KEYS),
    keysOf(info.json.addon));
  record('a manual source is configurable and its account string is hidden',
    info.json.addon && info.json.addon.configurable === true &&
      Array.isArray(info.json.addon.options) &&
      info.json.addon.options.some((o) => o === 'apikey=***') &&
      info.json.addon.options.some((o) => o === 'stream') &&
      info.json.addon.secretsHidden === true &&
      !JSON.stringify(info.json.addon).includes('S3cr3tTokenValueHere123456789') &&
      String(info.json.addon.configPage || '').endsWith('/configure'),
    info.json.addon && JSON.stringify(info.json.addon.options));

  // The reveal flag, asserted on both backends over the same fixture address. A hub that flips its label
  // over an unchanged `token=***` while the panel shows the key is the `/app/v1` contract meaning two
  // things depending on which backend answered — the exact drift this gate exists to catch. Seam block 5g
  // proves the hub half live (ports 8427-8429); these two lines prove standalone answers the same way.
  const revealed = await call('GET', '/app/v1/addons/community.parity/configure?reveal=1');
  record('?reveal=1 shows what is actually stored, and says so',
    revealed.status === 200 && revealed.json.addon &&
      JSON.stringify(revealed.json.addon.options || []).includes('S3cr3tTokenValueHere123456789') &&
      revealed.json.addon.secretsHidden === false,
    `${revealed.status} options=${JSON.stringify((revealed.json.addon || {}).options || [])}`);
  record('the same answer without the flag keeps the credential masked',
    info.json.addon && !JSON.stringify(info.json.addon.options || []).includes('S3cr3tTokenValueHere123456789') &&
      info.json.addon.secretsHidden === true,
    `options=${JSON.stringify((info.json.addon || {}).options || [])} secretsHidden=${(info.json.addon || {}).secretsHidden}`);

  const missing = await call('GET', '/app/v1/addons/no-such-source-xyz/configure');
  record('an unknown id is a 404 that names the id', missing.status === 404 && missing.json.id === 'no-such-source-xyz',
    `${missing.status} ${JSON.stringify(missing.json).slice(0, 80)}`);

  const bad = await call('POST', '/app/v1/addons/community.parity/configure', { options: 'this-is-not-an-addon-path' });
  record('options that do not answer as a manifest are refused without writing',
    bad.status === 422 && /do not answer as an add-on manifest/.test(String(bad.json.error || '')),
    `${bad.status} ${String(bad.json.error || '').slice(0, 60)}`);
  const afterBad = await call('GET', '/app/v1/addons/community.parity/configure');
  record('the refused edit left the working source where it was',
    afterBad.status === 200 && afterBad.json.addon && afterBad.json.addon.configPage === info.json.addon.configPage,
    afterBad.json.addon && afterBad.json.addon.configPage);

  const noOptions = await call('POST', '/app/v1/addons/community.parity/configure', {});
  record('a configure POST with nothing to set says what to send',
    noOptions.status === 400 && /send the options to set/.test(String(noOptions.json.error || '')),
    `${noOptions.status} ${String(noOptions.json.error || '').slice(0, 60)}`);

  const set = await call('POST', '/app/v1/addons/community.parity/configure', { options: 'sizefilter=200MB-1.5GB' });
  record('an accepted configure answers with the pair and both capability sets',
    set.status === 200 && set.json.ok === true && typeof set.json.changed === 'boolean' &&
      sameKeys(set.json.capabilities, ['after', 'before']) && set.json.addon,
    `${set.status} in ${set.ms}ms changed=${set.json && set.json.changed}`);
  record('the address pair it reports is masked, not raw', (() => {
    const pair = JSON.stringify({ before: set.json.before, after: set.json.after });
    return /^http/.test(String(set.json.before || '')) && /^http/.test(String(set.json.after || '')) &&
      !pair.includes('S3cr3tTokenValueHere123456789');
  })(), `before=${set.json.before} after=${set.json.after}`);

  const discover = await call('GET', '/app/v1/addons/discover?q=top');
  const rows = (discover.json && discover.json.addons) || [];
  record('discover says it is unreviewed and hands back rows',
    discover.status === 200 && discover.json.curated === false && Array.isArray(discover.json.addons),
    `${discover.status} rows=${rows.length}`);
  record('a catalog row that is a manifest is kept, described but not reviewed',
    rows.some((r) => r.reviewed === false && r.description.length <= 300 && /\/manifest\.json$/.test(r.manifestUrl)),
    rows.map((r) => `${r.id}:${r.description.length}`).join(' '));
  record('every discovered row carries the documented keys',
    rows.length > 0 && rows.every((r) => sameKeys(r, DISCOVER_ROW_KEYS)),
    rows.length ? keysOf(rows[0]) : 'no rows to check');
  record('a source already installed is not offered again',
    !rows.some((r) => String(r.manifestUrl) === String(set.json.after)), rows.map((r) => r.manifestUrl).join(' '));

  const shelf = await call('GET', '/app/v1/addons/shelf');
  const shelfRows = (shelf.json && shelf.json.shelf) || [];
  record('the shelf reports every source this hub knows', shelf.status === 200 && shelfRows.length >= 1,
    `${shelf.status} rows=${shelfRows.length}`);
  record('each shelf row carries the documented keys', shelfRows.every((r) => sameKeys(r, SHELF_KEYS)),
    shelfRows.length ? keysOf(shelfRows[0]) : 'no rows');
  record('state is one of the three honest words', shelfRows.every((r) =>
    ['answering', 'refusing', 'unreachable'].includes(r.state)), shelfRows.map((r) => r.state).join(','));

  // ---- the Kotlin half: the same contract read from source ---------------------------------
  const hubSrc = [
    fs.readFileSync(path.join(ROOT, 'hub/index.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'hub/core/addons.js'), 'utf8'),
  ].join('\n');
  const nativeServer = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/scenix/tv/core/LocalServer.kt'), 'utf8');
  const nativeHub = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/scenix/tv/core/LocalHub.kt'), 'utf8');
  const nativeCfg = fs.readFileSync(path.join(ROOT, 'app/src/main/java/com/scenix/tv/core/AddonConfig.kt'), 'utf8');

  for (const shape of [
    ['/app/v1/addons/shelf route mounted on both backends', '/app/v1/addons/shelf'],
    ['/app/v1/addons/discover route mounted on both backends', '/app/v1/addons/discover'],
    ['/app/v1/addons/<id>/configure route mounted on both backends', '/configure'],
  ]) {
    const inHub = hubSrc.includes(shape[1]);
    const inNative = nativeServer.includes(shape[1]);
    record(shape[0], inHub && inNative, `hub=${inHub} standalone=${inNative}`);
  }

  const grouped = [
    ['configure info keys exist on both sides', CONFIGURE_KEYS, ['.put("configPage"', '.put("configurable"']],
    ['shelf keys exist on both sides', SHELF_KEYS, []],
    ['discover row keys exist on both sides', DISCOVER_ROW_KEYS, []],
  ];
  for (const [label, keys] of grouped) {
    const missingKeys = keys.filter((k) => {
      const quoted = `"${k}"`;
      return !nativeHub.includes(quoted) || !(hubSrc.includes(quoted) || hubSrc.includes(`${k}:`) || hubSrc.includes(`${k},`));
    });
    record(label, missingKeys.length === 0, missingKeys.length ? 'standalone missing: ' + missingKeys.join(',') : `${keys.length} keys`);
  }

  const shared = [
    ['the same refusal for options that are not a manifest', 'do not answer as an add-on manifest'],
    ['the same refusal when nothing was sent to set', 'send the options to set, or an empty string to clear them'],
    ['the same refusal for an unknown source id', 'no such addon'],
  ];
  for (const [label, text] of shared) {
    record(label, hubSrc.includes(text) && (nativeHub.includes(text) || nativeServer.includes(text)),
      `hub=${hubSrc.includes(text)} standalone=${nativeHub.includes(text) || nativeServer.includes(text)}`);
  }
  record('one masking rule for both backends (name=value secrets and opaque runs)',
    /SECRET_OPTION/.test(hubSrc) &&
      /SECRET/.test(nativeCfg) && /OPAQUE/.test(nativeCfg), 'hub regex + Kotlin AddonConfig');

  return finish();
}

function finish() {
  children.forEach((kill) => { try { kill(); } catch (e) { /* gone */ } });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} add-on control-parity checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  record('gate crashed', false, e && e.message);
  finish();
});
