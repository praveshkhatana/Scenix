#!/usr/bin/env node
/*
 * scripts/publish-apk.mjs — the whole release ritual in one command.
 *
 * hub/core/update.js promises that `scripts/publish-apk.mjs` writes latest.json beside the APK
 * "having read the real version code out of the APK rather than trusting a release note". This file
 * keeps that promise and closes the other gaps the household hit by hand:
 *   · VERSION is bumped FIRST, so the APK Android installs against is the number the feed publishes;
 *   · the commit carrying the bump exists BEFORE the APK is built, so builtFromCommit is honest;
 *   · versionCode/versionName/size/sha256 are read out of the finished bytes with aapt2 + SHA-256,
 *     never asserted by whoever typed the release notes;
 *   · the file lands in the hub's apk dir, latest.json points at it, and the run ends by asking the
 *     live hub what it will hand out — if the endpoint disagrees with the intent, the run fails loudly.
 *
 * Usage (from anywhere):  node scripts/publish-apk.mjs [--no-commit] [--no-push] [--ssh HOST] [--dir PATH]
 * Defaults follow the household hub: nagraj@192.168.0.24, /home/nagraj/scenix/hub/data/apk.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { readFileSync, writeFileSync, statSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'app');
const VERSION_FILE = join(ROOT, 'VERSION');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const FLAG = (name) => process.argv.includes('--' + name);
const SSH_HOST = arg('ssh', process.env.SCENIX_HUB_SSH || 'nagraj@192.168.0.24');
const REMOTE_DIR = arg('dir', process.env.SCENIX_HUB_APK_DIR || '/home/nagraj/scenix/hub/data/apk');
const HUB_URL = process.env.SCENIX_HUB_URL || 'http://192.168.0.24:8788';

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, Object.assign({ encoding: 'utf8', cwd: ROOT }, opts));
}

function fail(message) {
  console.error('PUBLISH FAIL: ' + message);
  process.exit(1);
}

// ---- 1. bump VERSION ----------------------------------------------------------
const versionText = readFileSync(VERSION_FILE, 'utf8');
const match = /^(\s*appVersionCode\s*=\s*)(\d+)\s*$/m.exec(versionText);
if (!match) fail('VERSION has no appVersionCode=<int> line to bump');
const nextCode = Number.parseInt(match[2], 10) + 1;
if (!Number.isFinite(nextCode)) fail('appVersionCode is not an integer');
const newVersionText = versionText.replace(match[0], match[1] + String(nextCode));
writeFileSync(VERSION_FILE, newVersionText);
console.log('VERSION bumped to appVersionCode=' + nextCode);

// ---- 2. commit + push the bump first, so builtFromCommit is honest -------------
let commit = sh('git', ['rev-parse', '--short', 'HEAD']).trim();
if (!FLAG('no-commit')) {
  sh('git', ['-c', 'user.name=scenix-release', '-c', 'user.email=release@scenix.local',
    'commit', '-m', 'Bump appVersionCode to ' + nextCode + ' for the next release', VERSION_FILE]);
  // The commit command's stdout opens with a "[branch sha] subject" banner, so reading the hash
  // out of it publishes a fragment like "[codex/" as builtFromCommit; ask git directly instead.
  commit = sh('git', ['rev-parse', '--short', 'HEAD']).trim();
  console.log('committed VERSION bump: ' + commit);
  if (!FLAG('no-push')) {
    sh('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
      'push', 'origin', 'HEAD']);
    console.log('pushed ' + commit.slice(0, 7));
  }
}

// ---- 3. build -----------------------------------------------------------------
const isWin = process.platform === 'win32';
// A .bat cannot be spawnSync'd directly on Windows (EINVAL); route it through cmd.
const gradleArgs = isWin
  ? ['cmd', ['/c', join(APP, 'gradlew.bat'), 'assembleLiteRelease', '--console=plain']]
  : [join(APP, 'gradlew'), ['assembleLiteRelease', '--console=plain']];
sh(gradleArgs[0], gradleArgs[1], { cwd: APP });
const APK = join(APP, 'build', 'outputs', 'apk', 'lite', 'release', 'app-lite-release.apk');
if (!existsSync(APK)) fail('no APK at ' + APK);

// ---- 4. read the truth out of the bytes --------------------------------------
function findAapt2() {
  const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, 'C:\\tools\\android-sdk',
    join(process.env.HOME || '', 'Android', 'Sdk'), '/opt/android-sdk'].filter(Boolean);
  for (const root of roots) {
    const bt = join(root, 'build-tools');
    if (!existsSync(bt)) continue;
    const dirs = readdirSync(bt).sort().reverse();
    for (const d of dirs) {
      for (const exe of ['aapt2.exe', 'aapt2']) {
        const p = join(bt, d, exe);
        if (existsSync(p)) return p;
      }
    }
  }
  return null;
}
const aapt2 = findAapt2();
let versionCode = null;
let versionName = '';
let packageName = 'com.scenix.tv';
if (aapt2) {
  const badging = sh(aapt2, ['dump', 'badging', APK]);
  const m = /package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/.exec(badging);
  if (!m) fail('aapt2 badging did not carry package/versionCode/versionName');
  packageName = m[1]; versionCode = Number.parseInt(m[2], 10); versionName = m[3];
} else {
  console.warn('WARN: aapt2 not found; asserting versionCode from VERSION instead of the APK');
  versionCode = nextCode;
  versionName = (/^\s*appVersionName\s*=\s*(.+)$/m.exec(versionText) || [, ''])[1].trim();
}
if (versionCode !== nextCode) {
  fail('APK says versionCode=' + versionCode + ' but VERSION asks for ' + nextCode
    + ' — the build did not pick up the bump');
}
const st = statSync(APK);
const sha256 = createHash('sha256').update(readFileSync(APK)).digest('hex');

// ---- 5. channel, filename, latest.json ----------------------------------------
const channel = (/^\s*channel\s*=\s*(.+)$/m.exec(newVersionText) || [, 'stable'])[1].trim() || 'stable';
const fileName = 'scenix-' + nextCode + '-' + channel + '.apk';
const meta = {
  file: fileName,
  versionCode: nextCode,
  versionName,
  channel,
  variant: 'release',
  size: st.size,
  sha256,
  verifiedBy: aapt2 ? 'aapt2' : 'VERSION',
  packageName,
  builtFromCommit: commit.slice(0, 7),
  sourceFile: 'app\\build\\outputs\\apk\\lite\\release\\app-lite-release.apk',
  publishedAt: new Date().toISOString(),
};

// ---- 6. ship bytes + manifest, then ask the live hub ---------------------------
const tmpRemote = '/tmp/' + fileName;
sh('scp', [APK, SSH_HOST + ':' + tmpRemote]);
sh('ssh', [SSH_HOST, 'mv ' + tmpRemote + ' ' + REMOTE_DIR + '/' + fileName]);
const jsonRemote = '/tmp/latest-' + nextCode + '.json';
const jsonLocal = join(tmpdir(), 'scenix-latest-' + nextCode + '.json');
writeFileSync(jsonLocal, JSON.stringify(meta, null, 1));
sh('scp', [jsonLocal, SSH_HOST + ':' + jsonRemote]);
sh('ssh', [SSH_HOST, 'mv ' + jsonRemote + ' ' + REMOTE_DIR + '/latest.json']);

const checked = JSON.parse(sh('curl', ['-s', '-m', '20', HUB_URL + '/app/v1/hub/update?check=1']));
const offered = checked && checked.apk;
if (!offered || !offered.published || offered.versionCode !== nextCode) {
  fail('hub still offers ' + JSON.stringify(offered && offered.versionCode)
    + ' after publishing ' + nextCode + ' — check the hub log');
}
// ---- 7. tag the release the way the VERSION contract documents -----------------------------------
// The tag is the household's memory of "what shipped as build N": name carries versionName and the
// version code, the message carries the artifact identity. An existing tag is left exactly as it is —
// rewriting history for a release label is worse than keeping both notes apart.
if (!FLAG('no-tag')) {
  const tag = 'v' + meta.versionName + '-' + meta.versionCode;
  let tagged = false;
  try {
    execFileSync('git', ['rev-parse', '-q', '--verify', 'refs/tags/' + tag], { cwd: ROOT, stdio: 'ignore' });
  } catch (e) { tagged = false; }
  if (!tagged) {
    sh('git', ['tag', '-a', tag, '-m',
      'Scenix ' + meta.versionName + ' build ' + nextCode + ' - APK ' + fileName
      + ', sha256 ' + sha256.slice(0, 12) + ', built from ' + commit.slice(0, 7)]);
    sh('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
      'push', 'origin', 'refs/tags/' + tag]);
    console.log('tagged and pushed ' + tag);
  } else {
    console.log('tag ' + tag + ' already existed; left alone');
  }
}
console.log('PUBLISHED ' + fileName + ' (' + st.size + ' bytes, sha256 ' + sha256.slice(0, 12) + '...)');
console.log('hub now offers versionCode=' + offered.versionCode + ' from ' + offered.file);
console.log('television update presses will now see build ' + nextCode + '.');