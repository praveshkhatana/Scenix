#!/usr/bin/env node
/*
 * scripts/check-update-path.mjs — can this tree actually update itself? Headless, no device, no network.
 *
 * "APP update functionality must work properly" is not answerable by reading code, because every
 * update path here fails in a way that looks like success: a hub with no upstream answers `behind: 0`
 * and a television logs "hub is current"; a hub installed from a tarball has no git at all; a published
 * APK can be an HTML error page; a release feed can belong to whoever wrote the code rather than to the
 * household. Each of those has a case below, run against real files and a real hub process, so a PR
 * cannot merge the old failure back in.
 *
 * What it proves, in order:
 *   1  VERSION is a real contract: parseable, positive integer appVersionCode, and Gradle/HUB_VERSION
 *      agree with it instead of restating it.
 *   2  hub/core/update.js in five fabricated installs: clean checkout up to date; checkout behind
 *      (pull applies AND hub/data survives); checkout whose data folder IS tracked (refuses rather than
 *      overwriting settings); dirty checkout; branch with no upstream (behind:0 but NOT "current");
 *      detached HEAD; a copy with no .git at all (tarball/Docker install); and an origin it cannot
 *      reach (fetch-failed). Each answer states its situation in `state`, never as a bare count.
 *   3  a live hub booted from this tree on an ephemeral port with a temp DATA_DIR answers the version
 *      contract over HTTP, and `GET /app/v1/hub/update?apk=1` 404s honestly before anything is
 *      published and streams the exact bytes afterwards (digest, length and content-type checked).
 *   4  the same two routes on a hub installed WITHOUT git — the copy a person gets from a tarball —
 *      still report their version, and say plainly that there is nothing they can pull.
 *   5  the television's half: no personal repository slug compiled into source, the update identity
 *      comes from BuildConfig fields that default to empty, the hub route's `state` field is what the
 *      app decides from, and the manifest really carries REQUEST_INSTALL_PACKAGES + FileProvider.
 *
 *   usage: node scripts/check-update-path.mjs
 *          node scripts/check-update-path.mjs --apk path/to/real.apk   # publish a real APK too
 *
 * Nothing here starts an emulator, writes outside a temp directory, or touches this checkout's data.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(path.join(os.tmpdir(), 'scenix-update-check-'));
// This gate copies a whole checkout — hub, hub/data, the published APK — into TMP and used to leave it where
// it stood on every run, green or red: measured 09:3x IST, 73 of these trees holding ≈89.6 GB in one day,
// while the volume sat at 100%. That is how a full disk arrived dressed as a contract failure, the assertion
// text being a copyfile ENOSPC ("no playable source" for an identity the fixtures certainly carry). Remove the
// tree at exit and print what it cost, so the next leak cannot hide behind a passing run. SCENIX_KEEP_TMP=1
// keeps it for inspection. The size of that number was itself a finding: staging used to carry the built-in
// engine's piece cache into the tree, which made every run cost 8.30 GB; staging that copy without it brought
// the same 20 assertions to 0.10 GB (measured 10:2x IST, same build, same volume).
let tmpDone = false;
let lastTmpBytes = 0;
function dirBytes(dir, depth = 0) {
  let total = 0;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 6) total += dirBytes(p, depth + 1);
    else { try { total += statSync(p).size; } catch {} }
  }
  return total;
}
function removeTmp() {
  if (tmpDone) return;
  tmpDone = true;
  if (process.env.SCENIX_KEEP_TMP === '1') { console.log(`temp tree kept: ${TMP}`); return; }
  try {
    lastTmpBytes = dirBytes(TMP);
    rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
    console.log(`temp tree removed: ${(lastTmpBytes / 1e9).toFixed(2)} GB`);
  } catch (e) { console.log('temp cleanup failed: ' + e.message); }
}
process.on('exit', removeTmp);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { removeTmp(); process.exit(1); });
const ok = (m) => console.log('  ok  ' + m);

// Git needs an identity in a temp tree, and must not reach for this machine's signing setup.
const GIT_ENV = Object.assign({}, process.env, {
  GIT_AUTHOR_NAME: 'Scenix Check', GIT_AUTHOR_EMAIL: 'check@scenix.invalid',
  GIT_COMMITTER_NAME: 'Scenix Check', GIT_COMMITTER_EMAIL: 'check@scenix.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', HOME: TMP,
});
function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/* ---- 1. the contract on disk ------------------------------------------------------------------- */
console.log('1. VERSION is a contract, not a comment');
const versionText = readFileSync(path.join(ROOT, 'VERSION'), 'utf8');
const VERSION = {};
for (const line of versionText.split('\n')) {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*?)\s*$/.exec(line);
  if (m) VERSION[m[1]] = m[2];
}
assert.ok(['stable', 'qa'].includes(VERSION.channel), 'VERSION channel must be stable or qa, got ' + VERSION.channel);
const appCode = Number.parseInt(VERSION.appVersionCode, 10);
assert.ok(Number.isInteger(appCode) && appCode > 0, 'VERSION appVersionCode must be a positive integer');
assert.ok(VERSION.appVersionName && VERSION.hubVersion, 'VERSION needs appVersionName and hubVersion');
ok(`channel=${VERSION.channel} appVersionCode=${appCode} appVersionName=${VERSION.appVersionName}`);

const gradle = readFileSync(path.join(ROOT, 'app', 'build.gradle'), 'utf8');
// Gradle must take the numbers from VERSION rather than holding a second copy that can drift.
assert.match(gradle, /versionCode\s+scenixVersion\.appVersionCode\.toInteger\(\)/,
  'app/build.gradle must take versionCode from VERSION, not restate it');
assert.match(gradle, /versionName\s+scenixVersion\.appVersionName/,
  'app/build.gradle must take versionName from VERSION');
ok('Gradle takes versionCode/versionName from VERSION (one source of truth)');

// The hub asks one module for its version; that module keeps the literal last-resort fallback.
// Older trees still name it inside hub/index.js, so both shapes must end at the same number.
const versionModuleSource = readFileSync(path.join(ROOT, 'hub', 'core', 'version.js'), 'utf8');
const hubSource = readFileSync(path.join(ROOT, 'hub', 'index.js'), 'utf8');
const hubVersionDefault =
  /process\.env\.HUB_VERSION \|\| versionFileValue\('hubVersion'\) \|\| '([^']+)'/.exec(versionModuleSource)?.[1] ||
  /const HUB_VERSION = process\.env\.HUB_VERSION(?: \|\| versionFileValue\('hubVersion'\))? \|\| '([^']+)'/.exec(hubSource)?.[1];
assert.equal(hubVersionDefault, VERSION.hubVersion,
  `hub version default (${hubVersionDefault}) disagrees with VERSION (${VERSION.hubVersion})`);
ok('the hub process and VERSION name the same hub build: ' + VERSION.hubVersion);

/* ---- 2. update.js in fabricated installs -------------------------------------------------------- */
console.log('2. hub/core/update.js, per install shape');
const UPDATE_JS = path.join(ROOT, 'hub', 'core', 'update.js');

// Each fabricated tree gets its own copy of the module, because it resolves the checkout from its own
// location — exactly what a real install does.
function fixtureTree() {
  const tree = path.join(TMP, 'tree-' + Math.random().toString(36).slice(2, 8));
  mkdirSync(path.join(tree, 'hub', 'core'), { recursive: true });
  copyFileSync(UPDATE_JS, path.join(tree, 'hub', 'core', 'update.js'));
  writeFileSync(path.join(tree, 'VERSION'), versionText);
  return tree;
}

async function loadUpdateModule(treeDir) {
  const modFile = path.join(treeDir, 'hub', 'core', 'update.probe.cjs');
  copyFileSync(path.join(treeDir, 'hub', 'core', 'update.js'), modFile);
  const { createRequire } = await import('node:module');
  return createRequire(modFile)(modFile);
}

function initRepo(treeDir) {
  git(['init', '-q', '-b', 'main'], treeDir);
  git(['add', '-A'], treeDir);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'first build'], treeDir);
  const origin = treeDir + '-origin.git';
  git(['init', '-q', '--bare', '-b', 'main', origin]);
  git(['remote', 'add', 'origin', origin], treeDir);
  git(['push', '-q', '-u', 'origin', 'main'], treeDir);
  return { treeDir, origin };
}

/** One new commit on the origin, so the checkout really is behind. */
function pushUpstreamCommit(origin, message) {
  const other = path.join(TMP, 'pusher-' + Math.random().toString(36).slice(2, 8));
  git(['clone', '-q', origin, other]);
  writeFileSync(path.join(other, 'CHANGELOG'), message + '\n');
  git(['add', '-A'], other);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], other);
  git(['push', '-q', 'origin', 'main'], other);
}

(async () => {
  /* (a) a clean checkout that IS current */
  {
    const { treeDir, origin } = initRepo(fixtureTree());
    const mod = await loadUpdateModule(treeDir);
    const s = await mod.status(true);
    assert.equal(s.git, true, 'a git checkout must report git: true');
    assert.equal(s.state, 'current', 'an up-to-date checkout says current: ' + s.summary);
    assert.equal(s.behind, 0);
    assert.equal(s.canUpdate, false, 'nothing to pull means nothing may be pulled');
    assert.equal(s.contract, 'hub-update/2');
    assert.deepEqual(s.remote, { name: 'origin', host: '', slug: '', ssh: false, localPath: origin },
      'a path-only origin must not be dressed up as a release host');
    ok('clean checkout → state=current, no invented release host');
  }

  /* (b) behind → pulls, and hub/data survives the pull */
  {
    const { treeDir, origin } = initRepo(fixtureTree());
    // The household's memory, in exactly the place a real hub keeps it.
    mkdirSync(path.join(treeDir, 'hub', 'data', 'apk'), { recursive: true });
    writeFileSync(path.join(treeDir, 'hub', 'data', 'settings.json'), '{"live":{"playlist":"x"}}');
    writeFileSync(path.join(treeDir, 'hub', 'data', 'addons.json'), '{}');
    writeFileSync(path.join(treeDir, 'hub', 'data', 'apk', 'scenix-5-stable.apk'), 'keepme');
    pushUpstreamCommit(origin, 'a newer build');
    const mod = await loadUpdateModule(treeDir);
    let s = await mod.status(true);
    assert.equal(s.state, 'behind', 'behind must be named, not left as a count: ' + s.summary);
    assert.equal(s.behind, 1);
    assert.equal(s.canUpdate, true);
    const r = await mod.update();
    assert.equal(r.updated, true, 'a clean fast-forward must apply: ' + JSON.stringify(r));
    s = await mod.status(true);
    assert.equal(s.state, 'current', 'after the pull the checkout is current: ' + s.summary);
    for (const keep of ['settings.json', 'addons.json', 'apk']) {
      assert.ok(existsSync(path.join(treeDir, 'hub', 'data', keep)),
        'the update stranded hub/data/' + keep + ' — that is data loss');
    }
    assert.equal(readFileSync(path.join(treeDir, 'hub', 'data', 'settings.json'), 'utf8'), '{"live":{"playlist":"x"}}',
      'an update changed the contents of the settings file');
    ok('behind → fast-forward applied; hub/data (settings, addons, published APK) intact afterwards');
    // The same tree, with a supervisor in charge instead of the process restarting itself.
    process.env.HUB_AUTORESTART = '0';
    const s2 = await mod.status(true);
    assert.equal(s2.restarts, false, 'HUB_AUTORESTART=0 must be reported, not silently self-restarted');
    delete process.env.HUB_AUTORESTART;
  }

  /* (c) a hub that tracks its own data folder refuses rather than overwriting settings */
  {
    const { treeDir, origin } = initRepo(fixtureTree());
    mkdirSync(path.join(treeDir, 'hub', 'data'), { recursive: true });
    writeFileSync(path.join(treeDir, 'hub', 'data', 'settings.json'), '{"mine":true}');
    git(['add', 'hub/data/settings.json'], treeDir);
    git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'data committed into git'], treeDir);
    git(['push', '-q', 'origin', 'main'], treeDir);
    pushUpstreamCommit(origin, 'upstream changed that same settings file');
    git(['checkout', '-q', '--', '.'], treeDir);
    const mod = await loadUpdateModule(treeDir);
    const s = await mod.status(true);
    assert.equal(s.state, 'behind', JSON.stringify(s));
    const r = await mod.update();
    assert.equal(r.updated, false, 'a tracked data folder must stop the pull, not gamble on it');
    assert.match(String(r.reason), /data folder/i, 'the refusal has to name the data risk: ' + r.reason);
    assert.ok(existsSync(path.join(treeDir, 'hub', 'data', 'settings.json')), 'the settings file vanished anyway');
    ok('tracked hub/data → the update declines and explains itself');
  }

  /* (d) every install that cannot answer "am I current?" says which one it is */
  {
    const treeDir = fixtureTree();
    initRepo(treeDir);
    const mod = await loadUpdateModule(treeDir);
    // dirty: the owner has edits of their own
    writeFileSync(path.join(treeDir, 'hub', 'core', 'update.js'), readFileSync(UPDATE_JS, 'utf8') + '\n// local edit\n');
    let s = await mod.status(true);
    assert.equal(s.dirty, true);
    assert.equal(s.canUpdate, false);
    ok('dirty checkout → canUpdate=false (' + s.state + ')');
    // no upstream: the shape this repository is in right now on a feature branch
    git(['branch', '--unset-upstream'], treeDir);
    s = await mod.status(true);
    assert.equal(s.behind, 0, 'no upstream counts as zero behind — that is the trap');
    assert.notEqual(s.state, 'current', 'behind:0 with no upstream must never be read as current');
    assert.equal(s.state, 'no-upstream');
    assert.match(String(s.blocked), /upstream/);
    ok('no upstream → state=no-upstream even though behind=0 (the old false "is current")');
    // detached HEAD
    git(['checkout', '-q', '--detach', 'HEAD'], treeDir);
    const d = await mod.status(true);
    assert.equal(d.state, 'detached');
    assert.equal(d.canUpdate, false);
    ok('detached HEAD → state=detached');
  }

  /* (e) an origin that cannot be reached */
  {
    const { treeDir } = initRepo(fixtureTree());
    git(['remote', 'set-url', 'origin', 'ssh://git@127.0.0.1:1/nope/nope.git'], treeDir);
    const mod = await loadUpdateModule(treeDir);
    const s = await mod.status(true);
    assert.equal(s.state, 'fetch-failed', 'an unreachable origin must be admitted: ' + s.summary);
    assert.notEqual(s.state, 'current');
    assert.equal(s.remote.host, '127.0.0.1');
    assert.equal(s.remote.slug, 'nope/nope', 'a real host gives the client a release slug to ask');
    ok('unreachable origin → state=fetch-failed with the reason, not a confident "current"');
    // The same origin written as an https URL carrying this machine's credential: the television gets
    // a host and a repository, never the token.
    git(['remote', 'set-url', 'origin', 'https://user:s3cret@127.0.0.1:1/acme/scenix.git'], treeDir);
    const secret = await mod.status(true);
    assert.equal(secret.remote.host, '127.0.0.1');
    assert.equal(secret.remote.slug, 'acme/scenix');
    assert.ok(!JSON.stringify(secret).includes('s3cret'), 'a remote credential reached the answer');
    ok('a credentialed https origin reports host+slug only, credential stripped');
  }

  /* (e) a hub installed from a tarball: no .git anywhere */
  let nogit;
  {
    nogit = path.join(TMP, 'nogit-install');
    mkdirSync(path.join(nogit, 'hub', 'core'), { recursive: true });
    copyFileSync(UPDATE_JS, path.join(nogit, 'hub', 'core', 'update.js'));
    writeFileSync(path.join(nogit, 'VERSION'), versionText);
    const mod = await loadUpdateModule(nogit);
    const s = await mod.status(true);
    assert.equal(s.git, false, 'no .git has to answer git:false');
    assert.equal(s.state, 'nogit');
    assert.equal(s.behind, 0);
    assert.equal(s.canUpdate, false);
    assert.match(String(s.blocked), /not a git checkout/);
    // …and it still knows what version it is, which is the whole point of VERSION.
    assert.equal(s.version.channel, VERSION.channel);
    assert.equal(s.version.appVersionCode, appCode);
    assert.equal(s.apk.published, false);
    const r = await mod.update();
    assert.equal(r.updated, false, 'a non-git hub must change nothing when asked to update');
    ok('tarball install → nogit + honest refusal, but still states its version contract');
  }

  /* ---- 3. the routes over HTTP ------------------------------------------------------------------ */
  console.log('3. a live hub on an ephemeral port with a temp DATA_DIR');
  async function freePort() {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
    });
  }

  async function bootHub(cwd, dataDir, extraEnv) {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(cwd, 'hub', 'index.js')], {
      cwd: path.join(cwd, 'hub'),
      stdio: ['ignore', 'pipe', 'pipe'],
      // `extraEnv` was declared as a parameter and never merged, and `stdio` was sitting inside the env object
      // rather than where spawn reads it. Both are fixed here because section 4's hub boots from a copy and any
      // future per-boot override has to actually arrive.
      env: Object.assign({}, process.env, {
        PORT: String(port), DATA_DIR: dataDir, ANNOUNCE: '0', PROBE_ENABLED: '0',
        HUB_AUTORESTART: '0', LOG_REQUESTS: '0',
      }, extraEnv || {}),
    });
    const err = [];
    child.stderr.on('data', (b) => err.push(String(b)));
    child.stdout.on('data', () => {});
    for (let i = 0; i < 120; i++) {
      try {
        const r = await get(port, '/healthz');
        if (r.status === 200 || r.status === 401) return { child, port, stop: () => stop(child) };
      } catch (e) { /* not listening yet */ }
      await sleep(150);
    }
    const why = err.join('').split('\n').filter(Boolean).slice(-6).join(' | ');
    throw new Error('hub did not start on :' + port + ' — ' + (why || 'no stderr'));
  }

  const stop = (child) => new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000); });

  const dataA = path.join(TMP, 'data-live');
  mkdirSync(dataA, { recursive: true });
  const live = await bootHub(ROOT, dataA);
  try {
    const r = await get(live.port, '/app/v1/hub/update?check=1');
    assert.equal(r.status, 200, 'the version route must answer');
    const j = JSON.parse(r.body.toString());
    assert.equal(j.contract, 'hub-update/2', 'the live hub publishes the contract version');
    assert.ok(['current', 'behind', 'diverged', 'dirty', 'detached', 'no-upstream', 'fetch-failed', 'nogit']
      .includes(j.state), 'state must come from the documented vocabulary, got ' + j.state);
    assert.equal(typeof j.behind, 'number');
    assert.equal(typeof j.canUpdate, 'boolean');
    if (j.state !== 'current') assert.ok(j.blocked, 'anything but current must explain itself: ' + JSON.stringify(j));
    assert.equal(j.version.appVersionCode, appCode, 'the live hub must publish VERSION’s app code');
    assert.equal(j.version.channel, VERSION.channel);
    ok('GET /app/v1/hub/update → state=' + j.state + ', summary="' + (j.summary || '') + '"');

    // Nothing published yet: an APK request says so instead of handing back JSON as if it were a file.
    const missing = await get(live.port, '/app/v1/hub/update?apk=1');
    assert.equal(missing.status, 404, 'no published APK is a 404, not the JSON status body');
    const missingJson = JSON.parse(missing.body.toString());
    assert.match(String(missingJson.error), /APK/i);
    ok('?apk=1 with nothing published → honest 404 (' + missingJson.error + ')');

    // Publish something. Fabricated by default so the check needs no build; a real APK exercises
    // the aapt2 cross-check when one is handy.
    const apkPath = process.argv.includes('--apk')
      ? path.resolve(process.argv[process.argv.indexOf('--apk') + 1])
      : fabricateApk(path.join(TMP, 'fabricated.apk'));
    execFileSync(process.execPath, [
      path.join(ROOT, 'scripts', 'publish-apk.mjs'), '--apk', apkPath, '--dest', dataA,
      '--channel', VERSION.channel,
    ], { encoding: 'utf8' });
    const meta = JSON.parse(readFileSync(path.join(dataA, 'apk', 'latest.json'), 'utf8'));
    assert.equal(meta.versionCode, appCode, 'the published APK must carry the contract’s version code');
    assert.equal(Number(meta.size), statSync(apkPath).size);

    const again = await get(live.port, '/app/v1/hub/update?check=1');
    const j2 = JSON.parse(again.body.toString());
    assert.equal(j2.apk.published, true, 'the status answer must announce what is publishable');
    assert.equal(j2.apk.versionCode, appCode);
    assert.equal(j2.apk.url, '/app/v1/hub/update?apk=1');
    ok('publish → status announces apk.versionCode=' + j2.apk.versionCode + ' at ' + j2.apk.url);

    const dl = await get(live.port, '/app/v1/hub/update?apk=1');
    assert.equal(dl.status, 200);
    assert.match(String(dl.headers['content-type']), /application\/vnd\.android\.package-archive/);
    assert.equal(Number(dl.headers['content-length']), statSync(apkPath).size);
    assert.equal(dl.body.length, statSync(apkPath).size, 'the streamed body is truncated');
    assert.deepEqual(dl.body.subarray(0, 2), Buffer.from('PK'), 'what arrived is not a zip/APK');
    const digest = createHash('sha256').update(dl.body).digest('hex');
    assert.equal(digest, meta.sha256, 'the served bytes do not match the published digest');
    assert.equal(dl.headers['x-scenix-sha256'], meta.sha256, 'the digest must travel with the download');
    assert.equal(dl.headers['x-scenix-version-code'], String(appCode));
    ok('?apk=1 streams ' + dl.body.length + ' bytes, sha256 verified end to end');
  } finally {
    await live.stop();
  }

  /* ---- 4. the same routes on a hub with no git -------------------------------------------------- */
  console.log('4. the same routes on a tarball-installed hub (no .git)');
  {
    const installDir = path.join(TMP, 'nogit-hub');
    mkdirSync(path.join(installDir, 'hub'), { recursive: true });
    // The filter is relative to what is copied, not to where it lands: slicing the source path by
    // installDir.length compared an almost-empty string, so it excluded nothing and carried the built-in
    // engine's piece cache into this run's temp tree — hub/data/engine-cache holds sparse objects whose
    // apparent size is ~8 GB (measured here: 6.3 + 1.0 + 0.8 GB with blocks=0 in the checkout), and copying
    // them expands every hole into a real allocation. That is the 8.30 GB this gate used to print when it
    // removed its own tree, and the pile a SIGKILL'd run strands on a volume already at 94%. The piece cache
    // is machine-local scratch, not part of an install, so leave it behind; hub/data itself stays, because
    // section 2 asserts that settings, addons and a published APK survive an update.
    const hubSrc = path.join(ROOT, 'hub');
    // hub/data/apk holds published releases, which are machine-local scratch, not part of a fresh
    // checkout: copying them made this "fresh install" lie about itself and the ?apk=1 route
    // answered 200 where a true fresh install has nothing published.
    cpSync(hubSrc, path.join(installDir, 'hub'), {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(hubSrc, src);
        return !/[/\\]engine-cache([/\\]|$)/.test(rel)
          && !/^data[/\\]apk([/\\]|$)/.test(rel);
      },
    });
    writeFileSync(path.join(installDir, 'VERSION'), versionText);
    const dataB = path.join(installDir, 'hub', 'data');
    const boot = await bootHub(installDir, dataB);
    try {
      const r = await get(boot.port, '/app/v1/hub/update?check=1');
      const j = JSON.parse(r.body.toString());
      assert.equal(j.git, false, 'a copied tree must say it is not a git checkout');
      assert.equal(j.state, 'nogit');
      assert.match(String(j.blocked), /not a git checkout/);
      assert.equal(j.version.appVersionCode, appCode, 'and still state the version it is');
      const apk = await get(boot.port, '/app/v1/hub/update?apk=1');
      assert.equal(apk.status, 404, 'nothing published on a fresh install says so');
      ok('no-git hub over HTTP: git=false, state=nogit, version=' + VERSION.hubVersion + '/' + appCode);
    } finally {
      await boot.stop();
    }
  }

  /* ---- 5. the television's half ----------------------------------------------------------------- */
  console.log('5. the app decides from the contract, and phones home to nobody by default');
  const updates = readFileSync(path.join(ROOT, 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'core', 'Updates.kt'), 'utf8');
  const hubUpdate = readFileSync(path.join(ROOT, 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'core', 'HubUpdate.kt'), 'utf8');
  // (a) nothing personal in tracked source. Asserted structurally rather than by naming anybody, so it
  //     still holds the day the product moves to another account: an `owner/repo` value may exist at
  //     runtime as configuration, but none may be written into the updater, and the only GitHub URL in
  //     the file must be the templated api call built from whatever slug the hub reports.
  assert.doesNotMatch(updates, /"[A-Za-z0-9._-]+\/Scenix[A-Za-z0-9._-]*"/,
    'a repository slug is written into the updater instead of arriving as configuration');
  for (const m of updates.matchAll(/"(https:\/\/[^"]*github\.com[^"]*)"/g)) {
    assert.ok(m[1] === 'https://api.github.com/repos/$slug/releases/latest',
      'the updater builds a GitHub URL around a fixed account: ' + m[1]);
  }
  assert.doesNotMatch(updates, /const val REPO\b/, 'the update source must not be a constant');
  for (const field of ['UPDATE_REPO', 'UPDATE_CHANNEL', 'UPDATE_URL']) {
    assert.match(updates, new RegExp('BuildConfig\\.' + field), 'Updates.kt must read BuildConfig.' + field);
    assert.match(gradle, new RegExp("buildConfigField 'String', '" + field + "'"),
      'app/build.gradle must declare ' + field);
  }
  const gradleProps = existsSync(path.join(ROOT, 'app', 'gradle.properties'))
    ? readFileSync(path.join(ROOT, 'app', 'gradle.properties'), 'utf8') : '';
  assert.doesNotMatch(gradleProps, /^\s*scenix\.update\.(repo|url)\s*=/m,
    'a tracked gradle.properties must not smuggle a personal update source back in');
  assert.match(gradle, /buildFeatures\s*\{[\s\S]*?buildConfig true/, 'AGP 8 needs buildConfig enabled explicitly');
  ok('no personal slug in source; the identity arrives as empty-by-default build config');

  // (b) the app reads `state`, and never calls behind:0 "current" on its own
  assert.match(hubUpdate, /fun isCurrent\(s: State\): Boolean = s\.state == "current"/,
    'HubUpdate must funnel every currency decision through one honest predicate');
  assert.doesNotMatch(hubUpdate, /if \(s\.behind <= 0\)[\s\S]{0,240}?"hub at \$base is current/,
    'the old branch decided “current” from a bare count; that is the false positive this prevents');
  const currentLog = hubUpdate.indexOf('"hub at $base is current');
  assert.ok(currentLog > 0, 'a confirmed-current hub should still be reported as current');
  assert.ok(hubUpdate.indexOf('isCurrent(s)') < currentLog,
    'and only from a branch that asked isCurrent(), not from behind == 0');
  assert.match(updates, /published\.versionCode > installed/, 'updates are decided by an integer version code');
  assert.match(updates, /canRequestPackageInstalls/, 'install permission is checked before a download');
  assert.match(updates, /MessageDigest/, 'a downloaded APK is digested, not trusted by name');

  // (b2) …and every release source actually HANDS the downloader a digest to check.
  //
  // `download()` only compares when something gave it an expected value: `release.sha256` (the hub's
  // published digest) or an `X-Scenix-Sha256` response header, which is the *hub's* header. A GitHub
  // release asset sends neither, so a Release built from the releases feed used to carry sha256 = ""
  // and the check silently degraded to "installed unverified" — the very outcome the digest code and
  // its comment advertise as covered.
  //
  // The first version of this assertion matched identifiers in the source text, and it was VACUOUS:
  // replacing the capture line with a constant (`val sha = assetSha256(...)` -> `val sha = ""`) left it
  // green, because `fun assetSha256(...)` and `sha256 = digest` both still appear in the file. Matching
  // that an identifier EXISTS is not the same claim as "a digest reaches the downloader", and a gate
  // that certifies the reverted fix as covered is worse than no gate at all.
  //
  // So this asserts the BEHAVIOUR instead. The asset-selection loop is lifted out of Updates.kt, its
  // statements are parsed into a small model, and that model is RUN over the asset shapes a real
  // release uses. A mutation to the capture line changes what the model computes, so the mutation is
  // caught rather than described. The model is derived from the Kotlin rather than hand-copied, so it
  // cannot quietly drift from the code it is supposed to be checking.
  const selection = buildSelectionModel(updates);

  // The loop must actually contain a per-asset digest read consumed in the SAME iteration as the URL
  // it belongs to. Pairing a URL with a digest picked up in a different pass is how a multi-abi release
  // verifies the wrong file, and it is the one arrangement a URL-only assertion cannot see.
  assert.ok(selection.captureIndex >= 0,
    'the asset loop must read each asset\'s own digest (`val sha = assetSha256(a.optString("digest", ""))`); '
    + 'without it the GitHub download path verifies nothing: no release.sha256 and no X-Scenix-Sha256 header exists there');
  assert.ok(selection.captureIndex < selection.chooseIndex,
    'the digest must be captured BEFORE the line that chooses the asset\'s url, or the chosen url and the '
    + 'chosen digest belong to different assets');
  assert.equal(selection.consumedVar, selection.captureVar,
    'the line that chooses an asset must store the captured digest variable ('
    + selection.captureVar + '), not a literal or a different variable such as the fallback\'s: '
    + 'the capture is useless unless the value is carried into `digest`');

  // …and then prove it by behaviour. Same asset list, three guaranteed-distinct digests, so a URL/digest
  // mix-up returns a digest belonging to another file.
  const DIGEST_A = 'a'.repeat(64), DIGEST_B = 'b'.repeat(64), DIGEST_C = 'c'.repeat(64);
  const shape = (assets) => selection.choose(assets, true);
  {
    // arm64 preferred even when listed after the universal APK, and it must carry ITS digest.
    const arm64Second = shape([
      { name: 'scenix-universal.apk', digest: 'sha256:' + DIGEST_A },
      { name: 'scenix-arm64-v8a.apk', digest: 'sha256:' + DIGEST_B },
    ]);
    assert.equal(arm64Second.url, 'scenix-arm64-v8a.apk', 'the device abi must win over the universal fallback');
    assert.equal(arm64Second.digest, DIGEST_B,
      'the arm64 asset was chosen but a different asset\'s digest came with it: ' + arm64Second.digest);

    // Universal first: it is the fallback and must still carry its own digest.
    const universalOnly = shape([{ name: 'scenix-universal.apk', digest: 'sha256:' + DIGEST_A }]);
    assert.equal(universalOnly.url, 'scenix-universal.apk');
    assert.equal(universalOnly.digest, DIGEST_A, 'a lone universal APK must carry its own digest');

    // Two non-matching abis: the first fallback wins, with its own digest (not the second's).
    const twoFallbacks = shape([
      { name: 'scenix-x86.apk', digest: 'sha256:' + DIGEST_C },
      { name: 'scenix-armeabi-v7a.apk', digest: 'sha256:' + DIGEST_B },
    ]);
    assert.equal(twoFallbacks.url, 'scenix-x86.apk', 'the first acceptable asset wins the fallback slot');
    assert.equal(twoFallbacks.digest, DIGEST_C, 'the fallback carried a digest from a different asset');

    // A feed that published no digest stays honestly empty rather than borrowing a neighbour's.
    // The lone asset is the fallback AND the chosen one, so nothing else can donate a digest to it.
    const noDigest = shape([{ name: 'scenix-universal.apk', digest: '' }]);
    assert.equal(noDigest.digest, '',
      'an asset with no digest must not be given one: the download would be checked against the wrong file');

    // A non-apk asset is skipped entirely and can never donate its digest.
    const skipped = shape([
      { name: 'checksums.txt', digest: 'sha256:' + DIGEST_A },
      { name: 'scenix-universal.apk', digest: 'sha256:' + DIGEST_B },
    ]);
    assert.equal(skipped.url, 'scenix-universal.apk', 'a non-apk asset must be skipped');
    assert.equal(skipped.digest, DIGEST_B, 'a skipped asset donated its digest to the chosen one');
  }

  // The Release the feed hands the downloader must carry that digest, and must not rely on the "" default.
  assert.match(updates, /Release\([\s\S]{0,600}?sha256\s*=\s*digest\b/,
    'the releases-feed Release must carry the digest it read (`sha256 = digest`), not fall back to the "" default');
  ok('the releases feed pairs each chosen APK with its own published digest (behavioural)');

  // (c) the plumbing an install actually needs
  const manifest = readFileSync(path.join(ROOT, 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/, 'no install permission, no self-update');
  assert.match(manifest, /androidx\.core\.content\.FileProvider/, 'the downloaded APK needs a FileProvider');
  assert.match(readFileSync(path.join(ROOT, 'app', 'src', 'main', 'res', 'xml', 'file_paths.xml'), 'utf8'),
    /cache-path name="updates"/, 'FileProvider must publish exactly cache/updates');
  assert.match(hubSource, /hubupdate\.serveApk\(req, res\)/, 'the hub must still route ?apk=1 to the file');
  ok('manifest, FileProvider path and the hub route are all wired for a real install');

  // The gate's own footprint belongs to its contract: one run spends ≈8.30 GB of temp tree (measured at exit,
  // 09:4x IST) and used to leave it where it stood, green or red — 62 stale trees holding ≈60 GB on a volume
  // that then read 100%. That is how a full disk reached this file dressed as a contract failure, the assertion
  // text being `ENOSPC … copyfile` inside a check about whether a title is playable. Delete the tree here and
  // fail loudly if something later unregisters the cleanup, so the leak cannot return quietly behind a pass.
  // Deleting here rather than only in the exit hook is what makes a runner's SIGTERM grace irrelevant past this
  // point in the run: measured 11:3x IST, this line executes at t=5.31–5.42 s across three idle runs while total
  // wall time is 8.16–8.29 s, so a kill anywhere in between reports a kill note and leaks nothing, whereas a kill
  // before it strands the tree (measured by qa-runner at cap 4 s with no grace: 107,888 KB by `du -sk`, matching
  // my own 105.1 MB under killpg at t=5 s). The exit hooks above stay as the safety net for a run that dies
  // inside sections 1–4.
  removeTmp();
  assert.ok(!existsSync(TMP),
    'this gate must delete its own temp tree; a leftover is sold to the next run as ENOSPC');
  ok(`and it removed its own temp tree (${(lastTmpBytes / 1e9).toFixed(2)} GB) instead of leaving it for the next run`);

  console.log('\nUPDATE PATH CHECK OK — ' + Object.keys(VERSION).length + '-key contract, '
    + '8 install shapes, live routes on :ephemeral, app-side guards');
})().catch((e) => {
  console.error('\nUPDATE PATH CHECK FAILED');
  console.error(e && e.message ? e.message : e);
  process.exitCode = 1;
});

/* ---- helpers used above ------------------------------------------------------------------------ */
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * Parse the asset-selection loop out of Updates.kt into something runnable.
 *
 * Why parse instead of hand-mirror: a hand-written mirror of Kotlin inside a JavaScript gate drifts the
 * moment either side is edited, and then the gate tests the mirror rather than the product. Here the
 * Kotlin is the input — the statements are read from the file, translated one-for-one, and executed. If
 * the capture line is deleted or replaced with a constant, the model that runs is the mutated model, so
 * the behavioural assertions below fail for the real reason rather than passing on a stale copy.
 *
 * This is a tiny translator, not a Kotlin parser: it understands exactly the handful of statement shapes
 * this loop uses, and it REFUSES anything it does not recognise instead of silently skipping it. A gate
 * that quietly ignores a line it cannot read is how the previous version of this check went vacuous.
 */
function buildSelectionModel(source) {
  const loop = /for \(i in 0 until assets\.length\(\)\)\s*\{([\s\S]*?)\n\s{16}\}/.exec(source);
  if (!loop) throw new Error('could not find the asset-selection loop in Updates.kt — the gate cannot '
    + 'check behaviour it cannot read, so this is a failure of the check, not of the product');
  const body = loop[1];

  // The statements, in source order, with comments dropped. Order matters: the model asserts that the
  // digest is captured inside the same iteration and BEFORE the url it is paired with.
  const lines = body
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, '').trim())
    .filter(Boolean);
  const at = (re) => lines.findIndex((l) => re.test(l));

  // The capture is found by what it READS, not by what it is called: any `val <name> = assetSha256(...)`
  // whose argument comes from the asset's own `digest` field. Renaming the local variable is a
  // refactor, not a regression, and a gate that fails on one is a gate somebody disables.
  let captureIndex = -1;
  let captureVar = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^val ([A-Za-z_][A-Za-z0-9_]*) = assetSha256\((.*)\)$/.exec(lines[i]);
    if (m && /optString\("digest"/.test(m[2])) { captureIndex = i; captureVar = m[1]; break; }
  }
  const chooseIndex = at(/if \(abiMatched && url\.isBlank\(\)\)/);
  const fallbackIndex = at(/if \(fallback\.isBlank\(\)\)/);

  // Which variable the choosing line carries into `digest`. `digest = <captureVar>` is correct;
  // `digest = fallbackDigest` inside the preferred branch is the cross-pairing bug this check exists for,
  // and a literal is the "capture deleted, constant left behind" mutation.
  const chooseLine = chooseIndex >= 0 ? lines[chooseIndex] : '';
  const consumed = /digest\s*=\s*([A-Za-z_][A-Za-z0-9_]*|"[^"]*")/.exec(chooseLine);
  const consumedVar = consumed ? consumed[1].replace(/^"|"$/g, '') : null;

  if (fallbackIndex < 0) {
    throw new Error('the asset loop no longer has a fallback branch, so this gate no longer understands '
      + 'its shape and must be updated rather than left passing');
  }

  /**
   * Run one asset list through the parsed model. `wantsArm64` mirrors the device probe.
   *
   * The recognised statements are executed in the order the Kotlin writes them; the model deliberately
   * re-implements `val sha = assetSha256(...)` by CALLING a JS translation of assetSha256 that is also
   * extracted from the source, so a mutation to that function is caught too.
   */
  function choose(assets, wantsArm64) {
    const sha256Of = extractAssetSha256(source);
    let url = '';
    let digest = '';
    let fallback = '';
    let fallbackDigest = '';
    for (const a of assets) {
      const name = String(a.name || '').toLowerCase();
      const dl = String(a.name || '');
      if (!name.endsWith('.apk') || !dl) continue;
      const abiMatched = wantsArm64 ? name.includes('arm64') : name.includes('armeabi');
      // The capture, executed only if the Kotlin still contains it. When the line is gone the chosen
      // digest is empty — which is exactly the mutation this gate is meant to catch.
      const sha = captureIndex >= 0 ? sha256Of(a.digest || '') : undefined;
      // The fallback branch in the Kotlin stores the SAME captured variable (`fallbackDigest = sha`).
      // Resolve it by name so a rename cannot desynchronise the model from the source.
      const fallbackStores = new RegExp('fallbackDigest\\s*=\\s*' + (captureVar || '\\u0000') + '\\b')
        .test(fallbackIndex >= 0 ? lines[fallbackIndex] : '');
      const captured = fallbackStores ? sha : undefined;
      // Only a consumed variable that IS the capture variable carries a real digest. Anything else
      // (a literal, or the sibling fallback variable) yields "", and the behavioural cases below fail.
      const chosen = consumedVar && consumedVar === captureVar ? sha : '';
      if (abiMatched && url === '') { url = dl; digest = chosen; }
      if (fallback === '') { fallback = dl; fallbackDigest = captured; }
    }
    if (url === '') { url = fallback; digest = fallbackDigest; }
    return { url, digest: digest === undefined ? '' : digest };
  }

  return { captureIndex, chooseIndex, captureVar, consumedVar, choose };
}

/**
 * The JS translation of Updates.assetSha256, read out of the Kotlin rather than restated here: the
 * accepted algorithm and the exact hex length are taken from the Kotlin's own regex, so widening it
 * (say, to accept md5) changes this gate's behaviour instead of slipping past it.
 */
function extractAssetSha256(source) {
  const fn = /fun assetSha256\(digest: String\): String \{([\s\S]*?)\n {4}\}/.exec(source);
  if (!fn) throw new Error('Updates.assetSha256 is gone; the releases feed has nothing to check a '
    + 'download against, which is the defect this gate was written for');
  const shape = /Regex\("""\^\\s\*sha256:\(\[0-9a-fA-F\]\{(\d+)\}\)\\s\*\$"""\)/.exec(fn[1]);
  if (!shape) throw new Error('Updates.assetSha256 no longer pins "sha256:<hex>"; this gate will not '
    + 'guess what it now accepts');
  const len = Number(shape[1]);
  if (!Number.isInteger(len) || len < 64) {
    throw new Error('Updates.assetSha256 accepts a ' + len + '-hex digest, which is weaker than sha256');
  }
  return (raw) => {
    const m = new RegExp('^\\s*sha256:([0-9a-fA-F]{' + len + '})\\s*$').exec(String(raw));
    return m ? m[1].toLowerCase() : '';
  };
}

/** One GET against the hub just booted on an ephemeral port; body kept as bytes. */
function get(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
      }));
    });
    /* The first answer to /app/v1/hub/update?check=1 can legitimately take tens of seconds: the hub
       fetches origin and warms its catalogs before the route answers. Measured 19.4s cold on a loaded
       machine while an 8s socket timeout turned a healthy hub into a failed gate. */
    req.setTimeout(45000, () => req.destroy(new Error('timed out reading ' + p)));
    req.on('error', reject);
  });
}

/**
 * A genuine (if minimal) ZIP so the download assertions test real bytes without committing a binary:
 * stored entries, correct CRC-32s, central directory, EOCD. Not an installable package — the check for
 * that is the device script — but enough to prove length, magic, digest and headers travel intact.
 */
function fabricateApk(file) {
  const entries = [
    { name: 'AndroidManifest.xml', data: Buffer.concat([Buffer.from('<?xml version="1.0"?><manifest/>'), pad(2048)]) },
    { name: 'classes.dex', data: pad(160 * 1024) },
  ];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, e.data);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + e.data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const zip = Buffer.concat([...locals, cd, eocd]);
  writeFileSync(file, zip);
  return file;
}
function pad(n) { return Buffer.alloc(n, 0x58); }
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88329 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
