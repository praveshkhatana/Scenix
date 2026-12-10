// Verifier for the adult-detection hardening (ratings.js). Positive + negative + query cases.
import { heuristic, isAdultQuery } from '../core/ratings.js';

let allPass = true;
const t = (name, item, expectTier3) => {
  const h = heuristic(item, { adultAddons: [] });
  const got = h ? h.tier : null;
  const ok = expectTier3 ? got === 3 : got !== 3;
  allPass = allPass && ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} -> tier=${got}${h ? ' (' + h.because + ')' : ''}`);
};

// POSITIVE — must reach tier 3
t('porn-identity',    { identity: 'porn-tube:pornodb:4542466', title: 'Shadows of the Heart', type: 'movie', genres: ['Horror'], _addons: ['porn-tube'] }, true);
t('foot-fetish-genre',{ identity: 'imdb:tt123', title: 'Some Film', type: 'movie', genres: ['Foot fetish', 'Horror'], _addons: ['cinemeta'] }, true);
t('lesbian-genre',    { identity: 'imdb:tt124', title: 'Some Film', type: 'movie', genres: ['Lesbian', 'Drama'], _addons: ['torrentio'] }, true);
t('cunnilingus-orgasm',{ identity: 'imdb:tt125', title: 'X', type: 'movie', genres: ['Cunnilingus', 'Orgasm'], _addons: ['x'] }, true);
t('adult-query',      { identity: 'imdb:tt126', title: 'Neutral Title', type: 'movie', genres: ['Drama'], _queryAdult: true }, true);
t('faye-pussy-dick',  { identity: 'onlyporn:https://www.eporner.com/video-x/', title: 'Faye Reagan Gets Pretty Pussy Filled With Dick', type: 'movie', genres: [], _addons: ['onlyporn'] }, true);
t('five-creampies',   { identity: 'porn-tube:pornodb:99', title: 'She Takes 5 Creampies', type: 'movie', genres: [], _addons: ['porn-tube'] }, true);
t('hardcore-fucking', { identity: 'imdb:tt129', title: 'FR Rough Hardcore Fucking Punishment', type: 'movie', genres: ['Drama'], _addons: ['torrentio'] }, true);

// NEGATIVE — must NOT be promoted to tier 3
t('class-not-ass',    { identity: 'imdb:tt127', title: 'Classic Drama', type: 'movie', genres: ['Class', 'Drama'], _addons: ['cinemeta'] }, false);
t('assassin-not-ass', { identity: 'imdb:tt130', title: 'The Assassin', type: 'movie', genres: ['Action'], _addons: ['cinemeta'] }, false);
t('midnight-clean',   { identity: 'imdb:tt0100150', title: 'Midnight in Paris', type: 'movie', genres: ['Romance'], _addons: ['cinemeta'] }, false);
t('girl-next-door',   { identity: 'imdb:tt0265056', title: 'The Girl Next Door', type: 'movie', genres: ['Comedy'], _addons: ['cinemeta'] }, false);
t('clean-shawshank',  { identity: 'imdb:tt0111161', title: 'The Shawshank Redemption', type: 'movie', genres: ['Drama'], _addons: ['cinemeta'] }, false);
t('action-adventure', { identity: 'imdb:tt128', title: 'Action Film', type: 'movie', genres: ['Action', 'Adventure'], _addons: ['cinemeta'] }, false);

for (const [q, exp] of [['porn', true], ['PornHub', true], ['xxx', true], ['sex education', true], ['spiderman', false], ['the darkest mind', false], ['', false]]) {
  const got = isAdultQuery(q);
  const ok = got === exp;
  allPass = allPass && ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} isAdultQuery(${JSON.stringify(q)}) -> ${got} (expect ${exp})`);
}

console.log(allPass ? 'ALL_PASS' : 'SOME_FAIL');
process.exit(allPass ? 0 : 1);