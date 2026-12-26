/* ==========================================================================
   packages/shell-web/stream-voice.js - r326: the voice owner for stream copy.

   core/source-ranking.js emits diagnostic sentences and the p81 golden harness
   pins those strings byte-for-byte, so the rule's voice never gets reworded at
   the source. Screens own the human voice. This module is the single bridge:
   known diagnostics map to plain sentences, unknown lines pass through
   verbatim, and every surface defers to this one map - the detail rail first,
   player sheets when they adopt it. Same split as hub-source.js: facts stay
   where they are decided, words are chosen at the edge that shows them.
   ========================================================================== */

/* Diagnostic sentence -> what a viewer reads. Exact matches only; anything
   the rule grows later simply passes through until it is mapped here. */
const WHY_VOICE = {
  'audio: not stated': 'Audio tracks unknown',
  'no size cap (adaptive ladder)': 'Size unknown - quality adapts',
  'adaptive ladder, no peers to wait for': 'No peers needed - quality adapts live',
};

export function humanizeWhy(line) {
  return WHY_VOICE[line] || line;
}

/* Internal quality codes -> the words a TV guide uses. */
const QUALITY_WORDS = { fhd: 'Full HD', hd: 'HD', sd: 'SD', uhd: '4K' };
export function qualityWord(code) {
  return QUALITY_WORDS[code] || code || '';
}

const LANG_WORDS = { en: 'English', hi: 'Hindi', pa: 'Punjabi', ta: 'Tamil', te: 'Telugu' };
export function langWord(code) {
  return LANG_WORDS[code] || (code ? String(code).toUpperCase() : '');
}

const CHANNEL_WORDS = { stereo: 'Stereo', mono: 'Mono', '5.1': '5.1 surround', '7.1': '7.1 surround' };
export function channelWord(ch) {
  return CHANNEL_WORDS[ch] || ch || '';
}

/* One audio fact per line, label-first: the track's own name when it carries
   one, else language + channels in words. Raw wire codes stay off the screen. */
export function audioLine(a) {
  if (!a) return '';
  if (a.label) return a.label;
  return [langWord(a.lang), channelWord(a.channels)].filter(Boolean).join(' · ');
}