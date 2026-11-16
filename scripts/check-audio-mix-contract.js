'use strict';
/*
 * No-network regression coverage for the listening experience:
 * - profile language order beats resolution when the file proves a preferred track;
 * - measured track evidence beats an uploader's filename claim; and
 * - the TV distinguishes a claimed donor from a confirmed mix candidate before the viewer picks it.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ranking = require('../hub/rules/source_ranking');

const profile = {
  prefs: {
    audioLanguages: ['hin', 'eng'],
    quality: '1080p',
    maxSizeGB: 10,
    maxBitrateMbps: 0,
    preferAdaptive: false,
  },
};

function source(id, quality, audioTracks, audioLangs) {
  return {
    id,
    label: id,
    kind: 'http',
    quality,
    sizeBytes: 1_000_000_000,
    ...(audioTracks ? { audioTracks } : {}),
    ...(audioLangs ? { audioLangs } : {}),
  };
}

async function ranked(sources) {
  const item = { type: 'movie', sources };
  const answer = await ranking.apply(item, { profile });
  return answer.sources;
}

(async () => {
  const preferred = await ranked([
    source('english-1080', '1080p', [{ id: 'a:1', language: 'eng' }]),
    source('hindi-720', '720p', [{ id: 'a:1', language: 'hin' }]),
  ]);
  assert.strictEqual(preferred[0].id, 'hindi-720',
    'a verified first-choice language must beat a sharper fallback-language copy');

  const evidence = await ranked([
    source('hindi-in-name-1080', '1080p', null, ['hin']),
    source('hindi-track-720', '720p', [{ id: 'a:1', language: 'hin' }]),
  ]);
  assert.strictEqual(evidence[0].id, 'hindi-track-720',
    'a measured Hindi track must beat an unverified Hindi filename claim');

  const player = fs.readFileSync(path.join(
    __dirname, '..', 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'PlayerActivity.kt',
  ), 'utf8');
  assert.match(player, /val confirmed = o\.optBoolean\("confirmed"\)/,
    'the TV must inspect donor-confidence metadata');
  // The disclosure is a named constant now, not a sentence in one screen. It used to be the literal
  // `verify before mixing` inside PlayerActivity; that phrase is gone from the whole module, and the hedge
  // lives once in AudioPreference.MIX_UNVERIFIED_SUFFIX, referenced by both note builders that face a viewer
  // (the mixed row in the Audio sheet, and the donor row beside the ladder). Grepping prose would have gone
  // red on a rephrase that changed nothing about what is disclosed — grepping the symbol goes red only when
  // the disclosure itself moves.
  const prefSrc = fs.readFileSync(path.join(
    __dirname, '..', 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'core', 'AudioPreference.kt',
  ), 'utf8');
  assert.match(prefSrc, /const val MIX_UNVERIFIED_SUFFIX\s*=\s*"named, not measured"/,
    'the unverified-donor hedge exists as one named constant rather than prose scattered per screen');
  assert.ok((prefSrc.match(/MIX_UNVERIFIED_SUFFIX/g) || []).length >= 3,
    'both note bodies build their hedge from that constant (declaration + two uses)');
  assert.ok((player.match(/AudioPreference\.(pairingNote|donorRowNote)\(/g) || []).length >= 2,
    'a constant nobody renders cannot satisfy this contract: the player draws these notes at both spots');
  assert.doesNotMatch(
    fs.readdirSync(path.join(__dirname, '..', 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv'), { recursive: true })
      .filter((f) => String(f).endsWith('.kt'))
      // Code only: this catches a second rendered phrasing of the same claim, and must not be tripped by a
      // comment explaining why the old wording was retired.
      .map((f) => fs.readFileSync(path.join(__dirname, '..', 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', String(f)), 'utf8')
        .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n'))
      .join('\n'),
    /verify before mixing/,
    'the old inline phrasing must not come back beside the constant — two mouths, one claim');
  assert.match(player, /body\.put\("force", true\)/,
    'the explicit audio choice must still be sent as a request to the Hub');

  console.log('AUDIO MIX CONTRACT GATE OK');
})().catch((error) => {
  console.error('AUDIO MIX CONTRACT GATE FAILED:', error.message);
  process.exitCode = 1;
});
