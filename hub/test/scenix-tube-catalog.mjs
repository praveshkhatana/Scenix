import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bootHub } from './_hub.mjs';

const dir = mkdtempSync(join(tmpdir(), 'scenix-tube-catalog-'));
const video = 'abcdefghijk';
const second = 'lmnopqrstuv';
const unlisted = 'abcdefghij2';
const channel = 'UCabcdefghijklmnopqrstuvwxyz'.slice(0, 24);

// One argv contract on every platform: the last argument is the target, `--flat-playlist` selects the
// channel listing, anything else prints one playable URL. What differs is how a platform lets a process
// reach that script. Here an extension-less shebang file cannot be started by execFile (ENOENT), a `.cmd`
// wrapper comes back EINVAL and a `.js` EFTYPE, so Windows gets a real executable compiled with the C#
// compiler that ships with the operating system: it bakes in this machine's node and forwards every
// argument verbatim, quoting each one itself. POSIX keeps the shebang, which that kernel executes directly.
const fixtureBody = `const args = process.argv.slice(2);
const target = args.at(-1);
if (args.includes('--flat-playlist') && target.endsWith('@fixture/videos')) {
  console.log(JSON.stringify({channel: 'Fixture kids creator', channel_id: '${channel}', entries: [
    {id:'${video}',title:'First approved clip',duration:120},
    {id:'${second}',title:'Second approved clip'},
    {id:'${video}',title:'Duplicate approved clip'},
    {id:'${unlisted}',title:'Unlisted clip',availability:'unlisted'},
    {id:'abcdefghij3',title:'Upcoming clip',live_status:'is_upcoming'},
    {id:'malformed/id',title:'Malformed entry'},
  ]}));
} else if (args.includes('--flat-playlist')) {
  process.exitCode = 1;
} else {
  console.log('https://example.com/fixture.mp4');
}
`;

let bin;
if (process.platform === 'win32') {
  const compilers = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  const csc = compilers.find((p) => existsSync(p));
  if (!csc) {
    console.log(`SKIP scenix-tube-catalog — no C# compiler found to build the Windows launcher (${compilers.join(', ')}), install the .NET Framework or set YT_BIN to a runnable binary to run this check`);
    process.exit(0);
  }
  bin = join(dir, 'yt-dlp.exe');
  const cli = join(dir, 'yt-dlp-cli.cjs');
  writeFileSync(cli, fixtureBody);
  // C# string literal escape: double backslashes, escape embedded quotes.
  const lit = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  writeFileSync(join(dir, 'shim.cs'), `using System;
using System.Diagnostics;
class YtDlpLauncher {
  static string Quote(string s) {
    string o = "\\"";
    int bs = 0;
    foreach (char c in s) {
      if (c == '\\\\') { bs++; continue; }
      if (c == '"') { o += new string('\\\\', bs + 1) + "\\""; bs = 0; continue; }
      o += new string('\\\\', bs) + c;
      bs = 0;
    }
    return o + new string('\\\\', bs) + "\\"";
  }
  static int Main(string[] argv) {
    ProcessStartInfo psi = new ProcessStartInfo(${lit(process.execPath)});
    string a = Quote(${lit(cli)});
    foreach (string x in argv) a += " " + Quote(x);
    psi.Arguments = a;
    psi.UseShellExecute = false;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    using (Process p = Process.Start(psi)) {
      p.StandardOutput.BaseStream.CopyTo(Console.OpenStandardOutput());
      p.StandardError.BaseStream.CopyTo(Console.OpenStandardError());
      p.WaitForExit();
      return p.ExitCode;
    }
  }
}
`);
  const built = spawnSync(csc, ['/nologo', '/r:System.dll', '/out:' + bin, join(dir, 'shim.cs')],
    { encoding: 'utf8', timeout: 60000 });
  if (built.status !== 0 || !existsSync(bin)) {
    console.log(`SKIP scenix-tube-catalog — the C# compiler could not build the Windows launcher (exit ${built.status}): ${(built.stderr || built.stdout || '').trim().slice(0, 300)}, set YT_BIN to a runnable binary to run this check`);
    process.exit(0);
  }
} else {
  bin = join(dir, 'yt-dlp');
  writeFileSync(bin, `#!/usr/bin/env node\n${fixtureBody}`, { mode: 0o700 });
}

let hub;
try {
  hub = await bootHub({
    label: 'scenix-tube-catalog',
    env: {
      YT_BIN: bin,
      YT_CHANNELS: 'https://www.youtube.com/@fixture/videos,https://www.youtube.com/@offline/videos',
      LIVE_URL: 'off', FRAMEXTV_ENABLED: '0',
    },
    profiles: [
      { id: 'adult', name: 'Adult', kind: 'adult' },
      { id: 'child', name: 'Child', kind: 'kids', age: 6 },
      { id: 'restricted', name: 'Restricted', kind: 'kids', age: 6,
        rules: { 'kids-allowlist': { allowAddons: ['local-files'] } } },
    ],
  });

  let catalog;
  for (let i = 0; i < 25; i++) {
    catalog = (await hub.get('/app/v1/row/scenix-tube-home?profile=adult')).json;
    if (catalog.items.length) break;
    await delay(300);
  }
  assert.equal(catalog.items.length, 2);

  const expected = [`yt:${video}`, `yt:${second}`];
  for (const id of ['adult', 'child']) {
    const section = await hub.get(`/app/v1/row/scenix-tube-home?profile=${id}`);
    assert.equal(section.status, 200);
    assert.deepEqual(section.json.items.map((item) => item.identity), expected);
    assert.equal(section.json.items[0].durationMs, 120000);
    assert.deepEqual(section.json.items[0].tubeChannel, { id: channel, name: 'Fixture kids creator' });
    const home = await hub.get(`/app/v1/home?profile=${id}`);
    assert.deepEqual(home.json.rows.find((row) => row.id === 'scenix-tube-home').items.map((item) => item.identity), expected);
    assert.ok(!home.json.rows.find((row) => row.id === 'kids_videos')?.items.some((item) => item.identity.startsWith('yt:')));
  }

  const restricted = await hub.get('/app/v1/row/scenix-tube-home?profile=restricted');
  assert.deepEqual(restricted.json.items, []);
  const rejected = await hub.get(`/stream/tv/ytv___${unlisted}.json`);
  assert.deepEqual(rejected.json.streams, []);

  const identity = expected[0];
  const tube = async (profile) => (await hub.get(`/app/v1/tube?profile=${profile}`)).json;
  const follow = (profile, on) => hub.post('/app/v1/tube/follow', { profile, channel, follow: on });
  assert.equal((await follow('restricted', true)).status, 404);
  assert.equal((await follow('child', true)).status, 200);
  assert.deepEqual((await tube('child')).followed, [channel]);
  assert.deepEqual((await tube('adult')).followed, []);
  assert.equal((await follow('child', false)).status, 200);
  assert.deepEqual((await tube('child')).followed, []);
  assert.equal((await hub.post('/app/v1/list', { profile: 'child', identity, add: true })).status, 200);
  assert.deepEqual((await tube('child')).watchLater, [identity]);
  assert.deepEqual((await tube('adult')).watchLater, []);
  const progress = (positionMs, watchMs) => hub.post('/app/v1/progress', {
    profile: 'child', identity, positionMs, watchMs, durationMs: 120000,
  });
  assert.equal((await progress(90000, 29000)).status, 200);
  assert.deepEqual((await tube('child')).history, []);
  assert.equal((await progress(120000, 1000)).status, 200);
  assert.deepEqual((await tube('child')).history, [identity]);
  assert.deepEqual((await tube('adult')).history, []);

  const sync = (profile, watchLater = [], history = []) => hub.post('/app/v1/tube/library', {
    profile, watchLater, history,
  });
  const older = Date.now() - 10000;
  const secondId = expected[1];
  const legacySave = { identity: secondId, at: older, add: true, seed: true };
  const tvProgress = { identity: secondId, at: older, positionMs: 44000, durationMs: 72000 };
  const imported = await sync('child', [legacySave], [tvProgress]);
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.json.eligible, expected);
  assert.deepEqual(imported.json.watchLater.map((entry) => entry.identity), [secondId, identity]);
  assert.equal(imported.json.watchLater[0].title, 'Second approved clip');
  assert.deepEqual(imported.json.history.map((entry) => entry.identity), [identity, secondId]);
  assert.equal(imported.json.history[0].positionMs, 120000);
  assert.equal(imported.json.history[1].positionMs, 44000);
  assert.equal(imported.json.history[1].durationMs, 72000);
  const persisted = JSON.parse(readFileSync(join(hub.dataDir, 'progress.json'), 'utf8'));
  assert.equal(persisted.child[secondId].watchedMs, 30000);
  assert.deepEqual((await sync('child', [legacySave], [tvProgress])).json, imported.json);
  assert.deepEqual((await tube('child')).watchLater, [secondId, identity]);
  assert.deepEqual((await tube('child')).history, [identity, secondId]);
  assert.deepEqual((await sync('adult')).json.history, []);
  assert.deepEqual((await sync('adult')).json.watchLater, []);
  assert.deepEqual((await sync('restricted', [legacySave], [tvProgress])).json.eligible, []);
  assert.equal((await sync('stale-profile', [legacySave], [tvProgress])).status, 404);
  const unlistedId = 'yt:' + unlisted;
  const rejectedSync = await sync('child', [{ ...legacySave, identity: unlistedId }],
    [{ ...tvProgress, identity: unlistedId }]);
  assert.ok(!rejectedSync.json.eligible.includes(unlistedId));
  assert.deepEqual(rejectedSync.json, imported.json);

  assert.equal((await hub.post('/app/v1/list', { profile: 'child', identity: secondId, add: false })).status, 200);
  const staleChanges = await sync('child', [legacySave, { ...legacySave, seed: false }], [
    { ...tvProgress, positionMs: 1000, at: older - 10 },
  ]);
  assert.deepEqual(staleChanges.json.watchLater.map((entry) => entry.identity), [identity]);
  assert.equal(staleChanges.json.history[1].positionMs, 44000);
  const savedList = JSON.parse(readFileSync(join(hub.dataDir, 'list.json'), 'utf8')).child;
  assert.ok(savedList.tubeEdits[secondId] > older);
  assert.ok(!savedList.ids.includes(secondId));

  const rules = { 'kids-allowlist': { allowAddons: ['local-files'] } };
  assert.equal((await hub.put('/app/v1/profiles/child', { rules })).status, 200);
  const newerProgress = { ...tvProgress, positionMs: 55000, at: Date.now() };
  const emptySnapshot = await sync('child', [], [newerProgress]);
  assert.equal(emptySnapshot.status, 200);
  assert.deepEqual(emptySnapshot.json.eligible, []);
  assert.deepEqual(emptySnapshot.json.history, []);
  assert.equal(JSON.parse(readFileSync(join(hub.dataDir, 'progress.json'), 'utf8')).child[secondId].positionMs, 44000);
  assert.equal((await hub.put('/app/v1/profiles/child', { rules: {} })).status, 200);
  const recovered = await sync('child', [], [newerProgress]);
  assert.equal(recovered.json.history.find((entry) => entry.identity === secondId).positionMs, 55000);

  assert.equal((await hub.post('/app/v1/progress/reset', { profile: 'child', identity: secondId })).status, 200);
  assert.deepEqual((await sync('child', [], [tvProgress])).json.history.map((entry) => entry.identity), [identity]);
  console.log('SCENIX TUBE CATALOG OK — curated clips, private library sync, legacy imports, retries and removals');
} finally {
  if (hub) await hub.close();
  rmSync(dir, { recursive: true, force: true });
}
