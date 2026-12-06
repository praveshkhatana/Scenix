import assert from 'node:assert/strict';
import http from 'node:http';
import { bootHub } from './_hub.mjs';

const fixtureChannels = [
  ['news-a', 'Alpha News', 'News'],
  ['news-b', 'Beta News', 'News'],
  ['music', 'Fixture Music', 'Music'],
  ['shared-hidden', 'Household Hidden', 'Household'],
];
const upstream = http.createServer((_, res) => res.writeHead(503).end());

await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + upstream.address().port;
const playlist = origin + '/lineup.m3u';
let hub;
try {
  hub = await bootHub({
    label: 'profile-appearance-live',
    env: { ADDON_ALLOW_PRIVATE: '1', SEED_ADDON_URLS: '', FRAMEXTV_ENABLED: '0' },
    profiles: [
      { id: 'alpha', name: 'Alpha', kind: 'adult' },
      { id: 'beta', name: 'Beta', kind: 'adult' },
      { id: 'kid', name: 'Kid', kind: 'kids', age: 11 },
    ],
    seedFiles: {
      'settings.json': {
        theme: 'scenix-dark',
        live: {
          playlist,
          groupsHidden: ['Household'],
        },
      },
      // The saved lineup isolates profile checks from refresh, which waits on external mirror data.
      'live-playlist.json': {
        url: playlist,
        fetchedAt: Date.now(),
        channels: fixtureChannels.map(([tvgId, name, group]) => ({
          id: 'inlive___' + tvgId.replace(/-/g, '_'),
          name,
          tvgId,
          group,
          groups: [group],
          logo: '',
          url: `${origin}/${tvgId}.m3u8`,
          quality: '',
        })),
      },
    },
  });

  const get = async route => {
    const response = await hub.get('/app/v1/' + route);
    assert.equal(response.status, 200, response.text);
    return response.json;
  };
  const theme = profile => get('theme' + (profile ? '?profile=' + profile : ''));
  const lineup = (profile, manage = false) =>
    get('live/channels?profile=' + profile + (manage ? '&manage=1' : ''));
  const save = async (profile, patch) => {
    const response = await hub.post('/app/v1/prefs', { profile, ...patch });
    assert.equal(response.status, 200, response.text);
    return response.json.prefs;
  };
  const names = list => list.map(channel => channel.name);
  const shared = ['Alpha News', 'Beta News', 'Fixture Music'];

  assert.equal((await get('caps?profile=alpha')).live, true);
  assert.equal((await get('caps?profile=kid')).live, false);
  assert.equal((await hub.get('/app/v1/live/channels?profile=kid')).status, 403);

  assert.equal((await theme()).id, 'scenix-dark', 'legacy callers retain the household default');
  assert.equal((await theme('alpha')).id, 'scenix-dark');
  assert.equal((await theme('beta')).id, 'scenix-dark');
  await save('alpha', { appearance: { theme: 'scenix-ps5', textScale: 1.3, tubeCardScale: 140 } });
  const partial = await save('alpha', { appearance: { tubeCardScale: 125 } });
  assert.deepEqual(partial.appearance, { theme: 'scenix-ps5', textScale: 1.3, tubeCardScale: 125 });
  assert.equal((await theme('alpha')).id, 'scenix-ps5');
  assert.equal((await theme('beta')).id, 'scenix-dark');
  await save('beta', { appearance: { theme: 'scenix-kids' } });
  const invalid = await save('alpha', { appearance: { theme: 'tv-only-fixture', textScale: 9, tubeCardScale: 99 } });
  assert.deepEqual(invalid.appearance, partial.appearance, 'invalid and TV-only values preserve the existing settings');
  assert.equal((await theme('beta')).id, 'scenix-kids');
  assert.deepEqual((await theme('alpha')).appearance, partial.appearance);
  assert.equal((await theme()).id, 'scenix-dark');
  assert.equal((await hub.get('/app/v1/theme?profile=unknown')).status, 404);

  await save('alpha', { qualityCap: '720p', maxBitrateMbps: 3, maxSizeGB: 2 });
  const qualityDefaults = await save('alpha', { maxBitrateMbps: 0, maxSizeGB: 0 });
  assert.equal(qualityDefaults.maxBitrateMbps, 8, 'resetting the bitrate uses the selected quality’s default');
  assert.equal(qualityDefaults.maxSizeGB, 4, 'resetting the file limit uses the selected quality’s default');
  assert.equal((await get('prefs?profile=beta')).prefs.maxBitrateMbps, null, 'no playback override leaks to another profile');

  const before = await lineup('alpha', true);
  assert.deepEqual(names(before.channels).sort(), shared);
  assert.deepEqual(names(before.editable).sort(), shared, 'a profile cannot restore household-hidden channels');
  const byName = Object.fromEntries(before.channels.map(channel => [channel.name, channel.identity]));
  const [alpha, beta, music] = shared.map(name => byName[name]);

  await save('alpha', { live: { only: [alpha, music], order: [music, alpha], hidden: [beta] } });
  assert.deepEqual(names((await lineup('alpha')).channels), ['Fixture Music', 'Alpha News']);
  assert.deepEqual(names((await lineup('beta')).channels).sort(), shared);
  const patch = await save('alpha', { live: { groupsHidden: ['Music'] } });
  assert.deepEqual(patch.live, { only: [alpha, music], order: [music, alpha], hidden: [beta], groupsHidden: ['Music'] });

  const alphaWall = await lineup('alpha', true);
  assert.deepEqual(names(alphaWall.channels), ['Alpha News']);
  assert.deepEqual(names(alphaWall.editable).sort(), shared, 'locally hidden channels remain recoverable');
  assert.deepEqual(names((await lineup('beta')).channels).sort(), shared);
  const gated = await hub.get('/app/v1/meta/' + encodeURIComponent(music) + '?type=channel&profile=alpha');
  assert.equal(gated.status, 403, gated.text);
  assert.equal(gated.json.droppedByRule, 'live-lineup', gated.text);

  await save('alpha', { live: { only: [], order: [], hidden: [], groupsHidden: [] } });
  assert.deepEqual(names((await lineup('alpha')).channels).sort(), shared);
  assert.deepEqual(names((await lineup('beta')).channels).sort(), shared);
  console.log('PROFILE APPEARANCE AND LIVE OK — isolated preferences, legacy defaults, and a recoverable lineup');
} finally {
  if (hub) await hub.close();
  await new Promise(resolve => upstream.close(resolve));
}
