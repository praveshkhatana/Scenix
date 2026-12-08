'use strict';
/*
 * core/update.js — what this hub is, and how it may change.
 *
 * Three separate things used to be decided by one git commit hash, and a hash answers none of them:
 *   · which build is this, when the hub was installed from a tarball, a Docker image or a folder
 *     whose `.git` someone deleted — there is no hash, and an old television read that as "current";
 *   · which build is newer — `82e6ac0` vs `361 commits of work` is not a comparison;
 *   · which APK the television should install — the hub never said anything about the app at all.
 * So this file now answers a version contract instead of dumping git output, and the contract is the
 * same in every deployment: a committed `VERSION` file (repo root) plus the integers inside it.
 *
 * THE CONTRACT — GET /app/v1/hub/update answers:
 *   contract        'hub-update/2'; a client that does not understand it reads the legacy fields below.
 *   git             true only when this checkout really is a git working tree.
 *   commit branch behind ahead dirty remoteCommit upstream
 *                   the git facts, for a person who wants them. `behind`/`ahead` count commits against
 *                   this branch's upstream; they are 0 whenever there is nothing to compare against —
 *                   which is exactly why they must never be read as "up to date" on their own.
 *   state           one of: current | behind | diverged | dirty | detached | no-upstream |
 *                   fetch-failed | nogit. This is the field a client should decide from: it tells
 *                   "up to date" apart from "I could not possibly know", which `behind == 0` cannot.
 *   canUpdate       a fast-forward self-pull is allowed right now.
 *   blocked         the plain-English reason when it is not. Never null when state != current.
 *   summary         one honest sentence for any screen, built from the same facts.
 *   version         what this install calls itself (from VERSION): channel, hubVersion, and the
 *                   app identity this build was cut from — appVersionCode/appVersionName.
 *   apk             the newest APK this hub will hand out at `GET /app/v1/hub/update?apk=1`:
 *                   published, versionCode/versionName/channel, size, sha256, and how those numbers
 *                   were obtained (read out of the APK with aapt2, or asserted by VERSION).
 *                   A television compares that integer against its own installed version code, so an
 *                   older file can never be offered as an update, and nothing ever installs across
 *                   channels (stable vs qa) by accident.
 *
 * The rules about changing this checkout stay deliberately conservative:
 *   · A hub that is not a git checkout says so and changes nothing — there is no mystery updater for
 *     a folder git has never seen. It still answers the version contract from VERSION, because a
 *     tarball hub is allowed to know what version it is.
 *   · A checkout carrying someone's own uncommitted edits is never pulled over; a branch with commits
 *     of its own needs a merge, and merges belong to a human. Both are reported, not decided.
 *   · `hub/data/` (settings, add-ons, profiles, ratings, and the APKs this hub publishes) is not
 *     git-tracked here, so a fast-forward pull cannot touch it — and this file checks that promise
 *     instead of trusting it: it refuses outright if the data folder is tracked in git, and it
 *     verifies after a pull that everything that was there is still there. Losing a household's
 *     settings to an update is data loss, not a side effect.
 *   · An update restarts the process only when nothing supervises it. A fresh detached child is
 *     spawned with the same cwd and environment and this one exits; set HUB_AUTORESTART=0 when
 *     systemd/launchd already owns the process, and every answer then says `restarts: false` so the
 *     client knows the owner must restart it (or the supervisor will).
 *
 * The "are we behind?" fetch is throttled to one per minute, so a TV polling status every 30 s never
 * hammers GitHub. Beyond the on-demand route, start() keeps the household current on its own: one
 * pass at boot, then every six hours.
 */
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');            // hub/, which git resolves the whole checkout from
const REPO_ROOT = path.join(ROOT, '..');            // where VERSION lives
const VERSION_FILE = process.env.VERSION_FILE || path.join(REPO_ROOT, 'VERSION');
const FETCH_MIN_MS = 60 * 1000;
const AUTO_MS = 6 * 60 * 60 * 1000;
const CONTRACT = 'hub-update/2';
const APK_URL = '/app/v1/hub/update?apk=1';

/** Where this hub keeps what it remembers — same resolution as index.js, so an update cannot move it. */
function dataDir() {
  return process.env.DATA_DIR || path.join(ROOT, 'data');
}

/** The folder this hub hands published APKs out of. Inside DATA_DIR, so a pull never touches it. */
function apkDir() {
  return path.join(dataDir(), 'apk');
}

/** Run git in the hub's checkout. Failures answer as data, never as exceptions. */
function git() {
  const args = ['-C', ROOT].concat(Array.from(arguments));
  return new Promise((res) => {
    execFile('git', args, {
      timeout: 45000,
      // A private origin on https would otherwise wait for a password prompt forever.
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
    }, (err, out, errOut) => res({
      ok: !err,
      out: String(out || '').trim(),
      err: String((err && (errOut || err.message)) || '').trim().split('\n').pop(),
    }));
  });
}

/**
 * The release identity this install was cut from — the committed VERSION file, key=value lines.
 * Read per status pass so an owner editing one text file changes what the household is told, with no
 * rebuild and no restart. `source: 'missing'` is reported rather than papered over with a guess: a
 * hub with no VERSION can still run, it just cannot claim to be any particular build.
 */
function readVersionFile() {
  try {
    const text = fs.readFileSync(VERSION_FILE, 'utf8');
    const out = {};
    for (const line of text.split('\n')) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) out[m[1]] = m[2];
    }
    const code = Number.parseInt(out.appVersionCode, 10);
    return {
      source: 'VERSION',
      path: VERSION_FILE,
      channel: out.channel || 'stable',
      hubVersion: out.hubVersion || '',
      appVersionName: out.appVersionName || '',
      appVersionCode: Number.isFinite(code) && code > 0 ? code : null,
      incomplete: !out.channel || !out.hubVersion || !out.appVersionName || !Number.isFinite(code),
    };
  } catch (e) {
    return {
      source: 'missing', path: VERSION_FILE, channel: '', hubVersion: '', appVersionName: '',
      appVersionCode: null, incomplete: true, reason: 'no VERSION file at ' + VERSION_FILE,
    };
  }
}

/**
 * The newest APK published for this household. `scripts/publish-apk.mjs` writes latest.json beside the
 * file itself, having read the real version code out of the APK rather than trusting a release note;
 * this only reads it back and re-checks the bytes are still there and still the size they claim.
 */
function publishedApk() {
  const dir = apkDir();
  const missing = (reason) => ({ published: false, reason, dir, url: APK_URL });
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
  } catch (e) {
    return missing(e.code === 'ENOENT' ? 'no APK has been published to this hub' : 'latest.json is unreadable');
  }
  const file = path.join(dir, String(meta.file || ''));
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    return missing('the published APK file is gone from ' + dir);
  }
  const code = Number.parseInt(meta.versionCode, 10);
  if (!Number.isFinite(code) || code <= 0) return missing('the published APK states no usable version code');
  if (meta.size && Number(meta.size) !== st.size) {
    return missing('the published APK no longer matches its recorded size (' + meta.size + ' vs ' + st.size + ')');
  }
  return {
    published: true,
    versionCode: code,
    versionName: String(meta.versionName || ''),
    channel: String(meta.channel || 'stable'),
    size: st.size,
    sha256: String(meta.sha256 || ''),
    verifiedBy: String(meta.verifiedBy || 'unknown'),
    publishedAt: meta.publishedAt || null,
    variant: String(meta.variant || ''),
    file: path.basename(file),
    url: APK_URL,
  };
}

/**
 * Where this hub's own history comes from. A television that has to ask a release host by name should
 * ask the one this household actually pulls from, not one baked into the APK; `git remote` is the only
 * place that fact reliably lives. Returned as data, and never as a URL with credentials in it.
 */
async function originOf(upstreamRef) {
  const up = upstreamRef || '';
  const remoteName = /^[^/]+\/.+/.test(up) ? up.split('/')[0] : 'origin';
  const u = await git('remote', 'get-url', remoteName);
  if (!u.ok || !u.out) return { name: remoteName, host: '', slug: '', ssh: false };
  let raw = u.out.replace(/\s+/g, '');
  // Three shapes a real remote takes, and one that is not a remote host at all:
  //   git@github.com:owner/repo.git        the scp-style shorthand
  //   https://user:token@host/owner/repo   a URL, possibly carrying this machine's credential
  //   /volumes/nas/scenix.git              a path on this machine (a mirror, or a test origin)
  const scpStyle = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/.test(raw) && !/\/\//.test(raw);
  const urlForm = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (!scpStyle && !urlForm) {
    return { name: remoteName, host: '', slug: '', ssh: false, localPath: raw };
  }
  // Only the host and the repository path are reported. A television needs to know which release API
  // to ask; it has no business seeing the token somebody put in their own remote URL.
  let host = '';
  let tail = '';
  if (scpStyle) {
    const m = /^([^@/:]+)@([^/:]+):(.*)$/.exec(raw);
    host = m[2];
    tail = m[3];
  } else {
    const afterScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const slash = afterScheme.indexOf('/');
    const authority = slash >= 0 ? afterScheme.slice(0, slash) : afterScheme;
    tail = slash >= 0 ? afterScheme.slice(slash + 1) : '';
    host = (authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority)
      .replace(/:\d+$/, ''); // a port belongs to the transport, not to who publishes the releases
  }
  const parts = String(tail).replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '').split('/').filter(Boolean);
  return {
    name: remoteName,
    host,
    ssh: scpStyle || /^ssh:\/\//i.test(raw),
    // A slug is only useful next to a host. Without one, a client that guessed a release API would be
    // inventing an update source the household never configured — so it gets '' and falls back to what
    // its own build was configured with.
    slug: host && parts.length >= 2 ? parts.slice(-2).join('/') : '',
  };
}

let lastFetch = 0; // when the origin was last asked
let state = null;  // the last full picture, with its age
let busy = null;   // the one in-flight update, so two clients pressing at once pull once

/** One honest sentence for any screen, from the same facts the machine-readable fields carry. */
function summaryOf(s) {
  if (!s.git) return 'this hub is not a git checkout, so it updates by being replaced, not by pulling';
  if (s.state === 'current') {
    return 'this hub is up to date with ' + (s.upstream || 'its origin') + ' at ' + s.commit +
      (s.dirty ? ', though this checkout carries uncommitted edits of its own' : '');
  }
  if (s.state === 'fetch-failed') return 'this hub could not reach its origin: ' + (s.fetchError || 'no detail');
  if (s.state === 'no-upstream') {
    return 'branch ' + s.branch + ' has no upstream branch, so this hub cannot tell whether it is current';
  }
  if (s.state === 'detached') return 'this hub is on a detached commit rather than a branch';
  if (s.state === 'dirty') {
    return 'this hub carries uncommitted edits, and those are never pulled over' +
      (s.behind > 0 ? ' — ' + s.behind + ' commit(s) of updates are waiting' : '');
  }
  if (s.state === 'diverged') {
    return 'this hub has ' + s.ahead + ' commit(s) of its own and is ' + s.behind + ' behind, so a pull would be a merge';
  }
  return 'this hub is ' + s.behind + ' commit(s) behind ' + (s.upstream || 'its origin') + ' and can pull them now';
}

/**
 * The truth about this install: which version it is, what commit it runs, whether the origin has moved
 * ahead, and — when it has — whether a self-pull is allowed. [force] re-asks the origin; without it a
 * fetch younger than a minute is reused.
 */
async function status(force) {
  const now = Date.now();
  if (state && !force && now - state.measuredAt < FETCH_MIN_MS) return state;

  const version = readVersionFile();
  const apk = publishedApk();

  const inside = await git('rev-parse', '--is-inside-work-tree');
  if (!inside.ok || inside.out !== 'true') {
    // A tarball, a Docker layer, an unzipped build: no history to pull, but still a version.
    state = {
      measuredAt: now, contract: CONTRACT, git: false, state: 'nogit',
      branch: null, commit: null, commitDate: null, dirty: false,
      behind: 0, ahead: 0, remoteCommit: null, upstream: null, remote: null,
      canUpdate: false, blocked: 'this hub is not a git checkout, so there is nothing it can pull',
      summary: 'this hub is not a git checkout, so it updates by being replaced, not by pulling',
      restarts: process.env.HUB_AUTORESTART !== '0',
      version, apk,
    };
    return state;
  }

  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
  const head = await git('rev-parse', '--short', 'HEAD');
  const headDate = await git('log', '-1', '--format=%ct');
  const dirty = await git('status', '--porcelain', '--untracked-files=no');
  const s = {
    measuredAt: now,
    contract: CONTRACT,
    git: true,
    branch: branch.out,
    commit: head.out,
    commitDate: (Number(headDate.out) * 1000) || null,
    dirty: !!dirty.out,
    behind: 0,
    ahead: 0,
    remoteCommit: null,
    upstream: null,
    remote: null,
    fetchError: null,
    blocked: null,
    state: 'current',
  };

  if (s.branch === 'HEAD') {
    s.state = 'detached';
    s.blocked = 'this hub is on a detached commit rather than a branch';
  } else {
    // The upstream and its host are read even when this checkout cannot act on them: a television
    // asking "where do my updates come from?" deserves an answer from a hub that happens to carry the
    // owner's uncommitted edits too. Only the fetch itself is withheld while nothing can be pulled.
    const up = await git('rev-parse', '--abbrev-ref', '@{upstream}');
    if (!up.ok) {
      s.state = 'no-upstream';
      s.blocked = 'this branch has no upstream branch to pull from, so "up to date" would be a guess';
    } else {
      s.upstream = up.out;
      s.remote = await originOf(up.out);
      if ((force || now - lastFetch > FETCH_MIN_MS) && !s.dirty) {
        const f = await git('fetch', '--quiet', '--prune');
        if (!f.ok) s.fetchError = f.err || 'git fetch did not run';
        lastFetch = now;
      }
      const behind = await git('rev-list', '--count', 'HEAD..@{upstream}');
      s.behind = Number(behind.out) || 0;
      const ahead = await git('rev-list', '--count', '@{upstream}..HEAD');
      s.ahead = Number(ahead.out) || 0;
      const rc = await git('rev-parse', '--short', '@{upstream}');
      if (rc.ok) s.remoteCommit = rc.out;
      if (s.fetchError) {
        // The counts below came from refs the origin has not confirmed lately — say so.
        s.state = 'fetch-failed';
        s.blocked = 'this hub could not reach its origin: ' + s.fetchError;
      } else if (s.behind > 0) {
        // Behind is only actionable when this commit is an ancestor of the origin's: a checkout with
        // commits of its own needs a merge, and merges belong to a human.
        const ff = await git('merge-base', '--is-ancestor', 'HEAD', '@{upstream}');
        if (!ff.ok) {
          s.state = 'diverged';
          s.blocked = 'this hub carries commits of its own, so a plain pull would be a merge';
        } else if (s.dirty) {
          // There is an update waiting and this checkout is standing in its way. Named as `dirty`
          // rather than left at `behind`, because a client that pressed "update" must be told why it
          // declined instead of being shown a count and a silence.
          s.state = 'dirty';
          s.blocked = 'this hub checkout carries uncommitted edits, and those are never pulled over';
        } else s.state = 'behind';
      } else {
        s.state = 'current';
      }
    }
  }
  // Report the configured origin even when this checkout is detached or its branch tracks
  // nothing: a television asking where updates come from deserves the repo's origin regardless
  // of whether THIS checkout can pull from it. (goal-2 G2)
  if (!s.remote) {
    const originUrl = await git('remote', 'get-url', 'origin');
    if (originUrl.ok && originUrl.out) s.remote = originUrl.out.trim();
  }
  s.canUpdate = s.git === true && s.behind > 0 && !s.blocked;
  s.restarts = process.env.HUB_AUTORESTART !== '0';
  s.summary = summaryOf(s);
  s.version = version;
  s.apk = apk;
  if (version.source === 'missing') {
    s.versionWarning = 'this install has no VERSION file, so it cannot state which build it is';
  }
  state = s;
  return s;
}

/** The household's memory, as the pull is about to see it. */
function dataInventory() {
  try {
    return fs.readdirSync(dataDir()).sort();
  } catch (e) {
    return null; // nothing there yet: an empty hub has no settings to lose
  }
}

/**
 * Bring this checkout up to its upstream: fetch, refuse anything that is not a clean fast-forward,
 * then pull. The caller restarts the process on success — the new code needs a fresh process, not a
 * hot swap — and `restarts: false` says plainly that nobody will.
 */
async function update() {
  if (busy) return busy;
  busy = (async () => {
    const s = await status(true);
    if (!s.git) return { updated: false, reason: s.blocked, state: s.state, restarts: s.restarts };
    if (s.behind === 0) {
      return {
        updated: false, upToDate: s.state === 'current', commit: s.commit, state: s.state,
        reason: s.state === 'current' ? null : s.blocked, summary: s.summary, restarts: s.restarts,
      };
    }
    if (s.blocked) {
      return { updated: false, reason: s.blocked, behind: s.behind, state: s.state, restarts: s.restarts };
    }
    // hub/data is this household's settings, add-ons, profiles and published APKs. It is untracked
    // here, which is precisely why a fast-forward pull cannot damage it — but "should be safe" is not
    // good enough to bet someone's library on, so the promise is checked rather than assumed.
    const trackedData = await git('ls-files', '--', path.relative(ROOT, dataDir()) || '.');
    if (trackedData.ok && trackedData.out) {
      return {
        updated: false, state: s.state, behind: s.behind, restarts: s.restarts,
        reason: 'this hub tracks its own data folder in git, so a pull could overwrite your settings; '
          + 'move DATA_DIR outside the checkout or update by hand',
      };
    }
    const before = dataInventory();
    const pull = await git('pull', '--ff-only');
    if (!pull.ok) {
      return {
        updated: false, reason: 'git pull refused: ' + (pull.err || 'no detail'),
        commit: s.commit, state: s.state, behind: s.behind, restarts: s.restarts,
      };
    }
    const after = await git('rev-parse', '--short', 'HEAD');
    const kept = dataInventory();
    const lost = before && kept ? before.filter((n) => kept.indexOf(n) < 0) : [];
    const out = {
      updated: true, from: s.commit, to: after.out, version: readVersionFile(), apk: publishedApk(),
      restarts: process.env.HUB_AUTORESTART !== '0',
    };
    if (lost.length) out.dataLoss = lost; // loud in the log and on the client, never silent
    return out;
  })().finally(() => { busy = null; });
  return busy;
}

/**
 * Hand out the published APK. Streaming, not JSON: this is the bytes a television installs, so the
 * hub's own download route is what a TV without GitHub access (or a household whose build was cut
 * locally) points at. Range requests are answered as one whole file: an APK install reads it front
 * to back and the app re-checks the sha256 afterwards.
 */
function serveApk(req, res) {
  const meta = publishedApk();
  if (!meta.published) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'no APK is published on this hub', reason: meta.reason, dir: meta.dir }));
    return true;
  }
  const file = path.join(apkDir(), meta.file);
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'the published APK vanished mid-request', file }));
    return true;
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, apkHeaders(meta, st.size));
    res.end();
    return true;
  }
  res.writeHead(200, apkHeaders(meta, st.size));
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return true;
}

function apkHeaders(meta, size) {
  return {
    'content-type': 'application/vnd.android.package-archive',
    'content-length': String(size),
    // The digest travels in a header too, so a television that cannot read latest.json can still tell
    // a truncated download from a complete one.
    'x-scenix-sha256': meta.sha256 || '',
    'x-scenix-version-code': String(meta.versionCode),
    'cache-control': 'no-cache',
  };
}

/**
 * Start the next build as a fresh detached process (same cwd, same environment, same open log —
 * inherited descriptors keep writing to wherever the hub's output was going) and let this one exit.
 */
function selfRestart() {
  if (process.env.HUB_AUTORESTART === '0') return false; // a supervisor owns this process, not us
  try {
    const child = spawn(process.execPath, process.argv.slice(1), {
      cwd: process.cwd(), env: process.env, detached: true, stdio: 'inherit',
    });
    child.unref();
  } catch (e) {
    /* If the spawn failed, exiting would take the only hub down for nothing. */
    return false;
  }
  setTimeout(() => process.exit(0), 150);
  return true;
}

/**
 * Keep the household current without anyone asking: one pass once the hub has warmed, then on a
 * slow timer. A hub that is behind but blocked says so once per pass in the log — the owner's cue —
 * and never pulls over their own work. A hub that is "current" only because git could not tell says
 * that too, which is the whole point of `state`.
 */
function start(log) {
  const pass = async () => {
    try {
      const s = await status(true);
      if (!s.git || s.state === 'fetch-failed' || s.behind === 0) {
        if (s.state !== 'current') log('HUB UPDATE', s.summary);
        return;
      }
      if (s.blocked) {
        log('HUB UPDATE BEHIND', s.behind + ' commit(s) behind:', s.blocked);
        return;
      }
      const r = await update();
      if (r.updated) {
        log('HUB SELF UPDATE', r.from + ' -> ' + r.to,
          r.restarts ? 'restarting the hub process' : 'a supervisor must restart this process');
        if (r.dataLoss && r.dataLoss.length) log('HUB UPDATE DATA LOSS', r.dataLoss.join(', '));
        selfRestart();
      } else {
        log('HUB UPDATE FAIL', r.reason || 'no detail');
      }
    } catch (e) {
      log('HUB UPDATE FAIL', e.message);
    }
  };
  setTimeout(pass, 20000); // let catalogues warm first; a restart mid-boot is just rude
  const timer = setInterval(pass, AUTO_MS);
  if (timer.unref) timer.unref();
}

module.exports = { status, update, selfRestart, start, serveApk, publishedApk, CONTRACT, APK_URL, dataDir, apkDir };
