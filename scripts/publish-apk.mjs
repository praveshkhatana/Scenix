#!/usr/bin/env node
/*
 * scripts/publish-apk.mjs — put a built APK where the television can get it from its own hub.
 *
 * The repository never holds a binary (`*.apk` is gitignored), so "publishing" for a self-hosted
 * household means dropping the file into the hub's data folder and writing the small JSON that
 * describes it. `hub/core/update.js` reads that back on every status answer and streams the bytes at
 * `GET /app/v1/hub/update?apk=1`, which is how a TV on a LAN that cannot reach a release host — or a
 * build somebody cut on this machine — still gets updated. Nothing here goes through git, and
 * `hub/data/` is untracked, so a hub self-update can never delete what was published.
 *
 * The honest part: the version code is read OUT OF THE APK. A release note that says "build 6" over a
 * file Android still thinks is 5 is how a TV refuses an update forever (or installs the same build
 * twice). If aapt2 is available — `$AAPT2_BIN`, `--aapt2 <path>`, or the newest one under
 * `$ANDROID_HOME/build-tools` — the real package identity is extracted and cross-checked against
 * VERSION; a mismatch stops the publish instead of shipping the lie. Without any aapt2 the script
 * falls back to the numbers in VERSION and records `verifiedBy: "version-file"` so the hub, the check
 * script and whoever reads the log all know the file itself was never opened.
 *
 *   usage: node scripts/publish-apk.mjs [--apk <file.apk>] [--variant debug|qa|release]
 *                                       [--channel stable|qa] [--dest <data-dir>] [--dry-run]
 *
 * With no --apk it takes the newest APK Gradle produced for --variant (default: the newest of any
 * variant), because the person publishing just ran ./gradlew assemble<Variant> a minute ago.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, existsSync, mkdirSync, copyFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : null;
};
const flag = (name) => process.argv.includes('--' + name);

function fail(message) {
  console.error('publish-apk: ' + message);
  process.exit(1);
}

/* ---- the version contract, straight from VERSION ------------------------------------------------ */
function readVersionFile() {
  const file = path.join(ROOT, 'VERSION');
  if (!existsSync(file)) fail('no VERSION file at ' + file + ' — the release identity has to come from somewhere.');
  const out = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  for (const key of ['channel', 'appVersionName', 'appVersionCode']) {
    if (!out[key]) fail('VERSION is missing ' + key);
  }
  return out;
}
const VERSION = readVersionFile();

/* ---- which file is being published ---------------------------------------------------------------- */
function findApk() {
  const asked = arg('apk');
  if (asked) return path.resolve(asked);
  const variant = arg('variant') || null;
  const base = path.join(ROOT, 'app', 'build', 'outputs', 'apk');
  if (!existsSync(base)) fail('no Gradle output under app/build/outputs/apk — build one first (cd app && ./gradlew assembleDebug).');
  const variants = variant ? [variant] : readdirSync(base);
  const found = [];
  for (const v of variants) {
    const dir = path.join(base, v);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.apk')) found.push(path.join(dir, f));
    }
  }
  if (!found.length) fail('no .apk under ' + base + (variant ? ' for variant ' + variant : '') + '.');
  found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return found[0];
}

/* ---- what the APK really is ------------------------------------------------------------------------ */
function locateAapt2() {
  const asked = arg('aapt2') || process.env.AAPT2_BIN || null;
  if (asked) return existsSync(asked) ? asked : fail('--aapt2/AAPT2_BIN points at nothing readable: ' + asked);
  const sdks = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean);
  const tools = sdks.flatMap((sdk) => {
    const dir = path.join(sdk, 'build-tools');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((v) => path.join(dir, v, 'aapt2'));
  }).filter((p) => existsSync(p));
  tools.sort(); // highest build-tools last, so the newest one wins
  return tools.length ? tools[tools.length - 1] : null;
}

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 30000 }, (err, out) => resolve({ ok: !err, out: String(out || '') }));
  });
}

/** `package: name='com.scenix.tv' versionCode='5' versionName='0.2-p5' …` from aapt2 badging. */
async function readApkIdentity(apk) {
  const aapt2 = locateAapt2();
  if (!aapt2) return { verifiedBy: 'version-file', aapt2: null };
  const dump = await run(aapt2, ['dump', 'badging', apk]);
  if (!dump.ok) return { verifiedBy: 'version-file', aapt2, warning: 'aapt2 could not open this APK' };
  const m = /package:\s+name='([^']*)'\s+versionCode='(\d+)'(?:\s+versionName='([^']*)')?/.exec(dump.out);
  if (!m) return { verifiedBy: 'version-file', aapt2, warning: 'aapt2 printed no package line' };
  return { packageName: m[1], versionCode: Number.parseInt(m[2], 10), versionName: m[3] || '', verifiedBy: 'aapt2', aapt2 };
}

function sha256(file) {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const got = readSync(fd, buf, 0, buf.length, null);
      if (!got) break;
      hash.update(buf.subarray(0, got));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/* ---- drop it in place ------------------------------------------------------------------------------ */
const apk = findApk();
if (!existsSync(apk)) fail('APK not found: ' + apk);
const size = statSync(apk).size;
if (size < 100 * 1024) fail('that APK is only ' + size + ' bytes — it looks truncated, refusing to publish it.');
const variant = arg('variant') || path.basename(path.dirname(apk));
const identity = await readApkIdentity(apk);
const channel = arg('channel') || (variant === 'qa' ? 'qa' : VERSION.channel);

// Numbers, not strings: latest.json is read by the hub route and compared as an integer by the
// television, and "5" !== 5 is how an update gets offered to a TV that already has the build.
let versionCode = Number.parseInt(VERSION.appVersionCode, 10);
if (!Number.isInteger(versionCode) || versionCode <= 0) {
  fail('VERSION at ' + path.join(ROOT, 'VERSION') + ' must define a positive integer appVersionCode; got '
    + VERSION.appVersionCode + '.');
}
let versionName = VERSION.appVersionName;
if (identity.versionCode != null) {
  versionCode = identity.versionCode;
  versionName = identity.versionName || versionName;
  if (Number.parseInt(VERSION.appVersionCode, 10) !== versionCode) {
    // The APK and VERSION disagree: one of them is wrong, and shipping either silently is how a TV
    // ends up permanently "up to date" on an old build.
    fail('the APK at ' + apk + ' really is versionCode ' + versionCode + ' (' + versionName + ') but VERSION says '
      + VERSION.appVersionCode + '. Fix the build or bump VERSION, then publish again.');
  }
} else if (identity.warning) {
  console.warn('publish-apk: ' + identity.warning + '; publishing on VERSION’s numbers. Android will refuse'
    + ' the install if the package itself disagrees, and the hub records verifiedBy=' + identity.verifiedBy + '.');
}

const destDir = path.resolve(arg('dest') || process.env.DATA_DIR || path.join(ROOT, 'hub', 'data'));
const file = 'scenix-' + versionCode + '-' + channel + '.apk';
const digest = sha256(apk);
const meta = {
  file,
  versionCode,
  versionName,
  channel,
  variant,
  size,
  sha256: digest,
  verifiedBy: identity.verifiedBy,
  packageName: identity.packageName || '',
  builtFromCommit: (await run('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'])).out.trim() || null,
  sourceFile: path.relative(ROOT, apk),
  publishedAt: new Date().toISOString(),
};

if (flag('dry-run')) {
  console.log(JSON.stringify({ wouldWrite: path.join(destDir, 'apk'), apk, meta }, null, 1));
  process.exit(0);
}
mkdirSync(path.join(destDir, 'apk'), { recursive: true });
copyFileSync(apk, path.join(destDir, 'apk', file));
// Written last: a half-copied APK is never announced as publishable.
writeFileSync(path.join(destDir, 'apk', 'latest.json'), JSON.stringify(meta, null, 1) + '\n');

console.log('publish-apk: ' + meta.sourceFile + ' (' + size + ' bytes) -> ' + path.join(destDir, 'apk', file));
console.log('  versionCode ' + versionCode + '  versionName ' + versionName + '  channel ' + channel
  + '  identity read by ' + identity.verifiedBy);
console.log('  sha256 ' + digest);
console.log('  the hub serves it at GET /app/v1/hub/update?apk=1 (no hub restart needed).');
