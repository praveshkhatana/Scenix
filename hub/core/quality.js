'use strict';
/*
 * core/quality.js — one parser for "what kind of copy is this file", said once, read by everyone.
 *
 * The owner's complaint was not that the hub picks badly. It was that they could not see what they were
 * being offered: a list of rows that all say `1080p · 3.9 GB`, where one is a camcorder print and another
 * is a Blu-ray remux, and no way to say "give me 720p, this one is buffering" for this one title. Both
 * fixes need the same knowledge, and until now three places had their own private version of it:
 *
 *   core/addons.js    QUALITY_RANK (:1291) for banding the shelf spread
 *   rules/source_ranking.js  its own QUALITY_RANK (:96) for scoring, plus LEVEL_NAME for the words
 *   app PlayerActivity.kt    a private qualityScore(label) (:2064) for "pick something smaller"
 *
 * Three parsers means three answers to "is this a good copy", and the app's is the one the viewer sees.
 * This module is the one implementation: it turns a release name (and, when we have probed the file, its
 * actual frame size) into two independent facts — how the picture was MADE (`grade`: CAM → TS → SCREENER
 * → DVD → WEB → BluRay) and how BIG it is (`band`: 360p … 2160p) — plus what tiers this title can
 * honestly offer a manual switch. Nothing here scores anything; scoring stays in rules/source_ranking.js,
 * which now reads these numbers instead of re-deriving them.
 *
 * The discipline that matters most, because every other part of this hub already learned it the hard way:
 * an unknown number stays unknown. A copy whose name states no grade gets `grade: null`, not 'WEB'; one
 * whose swarm nobody has counted gets `peers: null`, not 0. Turning unknown into zero is how nine live
 * copies got seated behind dead ones, and turning unknown into a grade is how a cam print got presented
 * as a decent rip.
 */

// ---- picture size -----------------------------------------------------------------------------
//
// `rank` is the ordinal every comparison in this hub uses. 1440p sits between 1080p and 4K at 4.5 rather
// than renumbering the ladder: core/prefs.js sizes its per-level caps around 480p=2 / 720p=3 / 1080p=4 /
// 4K=5, and the owner explicitly wants to be able to choose 1440p on a panel that reports it. A fractional
// step keeps that choice expressible without invalidating every stored preference.
const BANDS = [
  { band: '360p', rank: 1, name: '360p' },
  { band: '480p', rank: 2, name: '480p' },
  { band: '576p', rank: 2, name: '576p' },
  { band: '720p', rank: 3, name: '720p' },
  { band: '1080p', rank: 4, name: '1080p' },
  { band: '1440p', rank: 4.5, name: '1440p' },
  { band: '2160p', rank: 5, name: '4K' },
];

const BAND_BY_NAME = new Map(BANDS.map((b) => [b.band, b]));
const BAND_RANK = Object.fromEntries(BANDS.map((b) => [b.band, b.rank]));

/** The ordinal for a band name; 0 for anything unnamed, so `rankOf(null) === 0` behaves like the old table. */
function rankOf(band) {
  const r = BAND_RANK[String(band || '').toLowerCase()];
  return Number.isFinite(r) ? r : 0;
}

/** What to print next to a band: `4K` rather than `2160p`, which is what a viewer reads on the shelf. */
function bandName(band) {
  const b = BAND_BY_NAME.get(String(band || '').toLowerCase());
  return b ? b.name : (band || null);
}

/** The band as source rows have always spelled it for clients: `1080P`. Unknown stays null. */
function initials(band) {
  const b = BAND_BY_NAME.get(String(band || '').toLowerCase());
  return b ? b.band.toUpperCase() : null;
}

/**
 * Which band a frame size belongs to, taking the larger edge when the video is portrait.
 *
 * A phone-recorded rip of 720x1280 is an 1080-class encode of a vertical picture, not a 720p one; and
 * ffprobe reports whichever edge the container calls height. Below 360 lines there is no band to name,
 * and saying so is better than calling 240p "360p".
 */
function bandFromFrame(frame) {
  const h = Number(frame && frame.height);
  const w = Number(frame && frame.width);
  const edges = [h, w].filter((n) => Number.isFinite(n) && n > 0);
  if (!edges.length) return null;
  const lines = Math.max(...edges);
  // The band named by the closest size at or below what the file actually draws: 1280 lines is an
  // 1080-class encode, not something between two bands.
  const under = BANDS.filter((b) => lines >= parseInt(b.band, 10));
  if (!under.length) return null;
  return under[under.length - 1].band;
}

/**
 * The band a release name states: `Movie.2024.2160p.WEB-DL…`, `… HD 4K …`, `…1080i…`.
 * Order matters: an explicit `\d{3,4}[pi]` wins over the word "4K", because addons that spell their
 * quality field `2160p` and labels that say both are the common case.
 */
function bandOf(text) {
  const t = String(text || '');
  const m = /\b(\d{3,4})[pi]\b/i.exec(t);
  if (m) {
    const n = Number(m[1]);
    if (n >= 2160) return '2160p';
    for (const b of BANDS) if (parseInt(b.band, 10) === n) return b.band;
    // An oddball like `540p` or `1600p` still deserves its nearest band rather than nothing.
    const near = BANDS.filter((b) => parseInt(b.band, 10) <= n).pop();
    return near ? near.band : null;
  }
  if (/\b(4k|uhd|2160)\b/i.test(t)) return '2160p';
  if (/\bhd\b/i.test(t) && !/\bfhd\b/i.test(t)) return null; // "HD" alone is marketing, not a size
  return null;
}

// ---- how the picture was made -------------------------------------------------------------------
//
// The owner's words: "in some cases media also marked as SDRip, DVD, CAM, etc. it defines the video
// quality". These are grades, and they are independent of size: a 1080p CAM is a sharpened camcorder
// print, and a 720p BluRay remux beats it. So the shelf must be able to say BOTH, and rank low grades
// last without hiding them.
const GRADES = [
  { grade: 'cam', name: 'CAM', rank: 1, words: ['cam', 'camrip', 'cam-rip', 'cinema'] },
  { grade: 'ts', name: 'TS', rank: 2, words: ['ts', 'telesync', 'telecine'] },
  { grade: 'screener', name: 'SCREENER', rank: 3, words: ['screener', 'scr', 'dvdscr', 'bdscr', 'preair'] },
  { grade: 'dvd', name: 'DVD', rank: 4, words: ['dvd', 'dvdr', 'dvdiso', 'dvdrip', 'sdrip', 'hdtv', 'sdtv',
    'tvrip', 'dvb', 'vhs', 'laserdisc', 'pdtv'] },
  { grade: 'web', name: 'WEB', rank: 5, words: ['web-dl', 'webdl', 'web-rip', 'webrip', 'web', 'amzn', 'hulu',
    'atvp', 'dsny', 'hmax', 'netflix', 'prime', 'crunchyroll'] },
  { grade: 'bluray', name: 'BLURAY', rank: 6, words: ['bluray', 'blu-ray', 'bdrip', 'brrip', 'bdmv', 'remux',
    'bd50', 'bd25', 'uhd-remux'] },
];

const GRADE_BY_KEY = new Map(GRADES.map((g) => [g.grade, g]));

/** True when a word in the list appears as its own token in `t`. */
function namesToken(t, word) {
  const esc = word.replace(/[.*+?^${}()|[\]\\-]/g, (c) => '\\' + c);
  // Hyphen/underscore/dot/space are all release-name separators; `\b` alone treats `_` as a word char and
  // would miss `.TS.` — so the delimiters are named instead.
  const re = new RegExp('(?:^|[^a-z0-9])(' + esc + ')(?:[^a-z0-9]|$)', 'i');
  return re.test(t);
}

/**
 * The grade this name claims, best claim winning, or null when the name says nothing.
 *
 * Two edge cases are handled on purpose because both were live bugs elsewhere in this hub:
 *  - `movie.ts` names a container, not a TeleSync. A trailing `.ts` is never read as a grade.
 *  - `WEB-DL` also contains `web`, and `BluRay REMUX` matches twice; the better grade wins rather than
 *    whichever token happens to come first in the table.
 */
function gradeOf(text) {
  let t = String(text || '');
  if (!t) return null;
  // Cut the container extension off the end of a filename before looking for `TS`.
  t = t.replace(/\.(mkv|mp4|avi|mov|webm|m4v|m2ts|flv|wmv|ts)$/i, (all) => all.slice(0, -3));
  let best = null;
  for (const g of GRADES) {
    for (const w of g.words) {
      if (namesToken(t, w)) {
        if (!best || g.rank > best.rank) best = g;
        break;
      }
    }
  }
  return best ? { grade: best.grade, gradeName: best.name, gradeRank: best.rank } : null;
}

// ---- putting it on a source row -----------------------------------------------------------------

/** Every text field a release name can hide in, most trustworthy first. */
function nameFields(source) {
  const out = [];
  for (const f of ['filename', 'label', 'tagline', 'title', 'quality']) {
    const v = String((source && source[f]) || '');
    if (v && !out.includes(v)) out.push(v);
  }
  const dn = /dn=([^&]+)/.exec(String((source && source.magnet) || ''));
  if (dn) {
    try { out.push(decodeURIComponent(dn[1])); } catch (e) { out.push(dn[1]); }
  }
  return out.join(' \u00b7 ');
}

/**
 * The two facts about one copy, and where each came from.
 *
 * Trust order for size is: the file itself (ffprobe measured `heightPx`) → the addon's own quality field
 * → the release name. A file probed at 1280x720 is 720p whatever its name promises, and the owner reads
 * this number to choose, so promising what the container says is the whole point.
 *
 * Grade follows the same ladder minus the probe, which has nothing to say about how a print was made:
 * the grade an addon stated on its own field → the release name. The row a shelf hands on usually keeps
 * only its label (`720p · 2.6 GB`) after the merge, so re-parsing that label alone would lose a CAM or a
 * WEB-DL the add-on named in its filename; keeping the stated grade is what preserves the evidence rather
 * than the copy of it.
 *
 * Returns `{ band, bandRank, grade, gradeName, gradeRank, resolution, bandFrom, gradeFrom }` with every
 * unknown as null. Never throws, and never invents.
 */
function describe(source, heightPx) {
  const name = nameFields(source);
  let band = null;
  let bandFrom = null;
  const probeBand = bandFromFrame(
    Number.isFinite(Number(heightPx)) ? { height: Number(heightPx) }
      : (source && source.video ? { height: source.video.height, width: source.video.width } : null));
  if (probeBand) { band = probeBand; bandFrom = 'probe'; }
  if (!band) {
    const stated = bandOf(String((source && source.quality) || ''));
    if (stated) { band = stated; bandFrom = 'addon'; }
  }
  if (!band) {
    const fromName = bandOf(name);
    if (fromName) { band = fromName; bandFrom = 'name'; }
  }
  const g = (source && source.grade) || (source && source.gradeName)
    ? gradeOf([(source && source.grade) || '', (source && source.gradeName) || ''].filter(Boolean).join(' '))
    : null;
  const fromName = g ? null : gradeOf(name);
  const gradeFrom = g ? 'addon' : (fromName ? 'name' : null);
  const best = g || fromName;
  return {
    band,
    bandRank: rankOf(band),
    bandFrom,
    grade: best ? best.grade : null,
    gradeName: best ? best.gradeName : null,
    gradeRank: best ? best.gradeRank : null,
    gradeFrom,
    resolution: initials(band),
  };
}

/**
 * The tiers a manual switch can honestly offer for this title.
 *
 * The owner asked for "auto → my choice" and the choice must come from what exists: offering 1440p on a
 * title nobody uploaded at 1440p is a control that does nothing. Service-page rows (`link`) are excluded —
 * they carry no picture of their own to switch to.
 */
function tiersOffered(sources) {
  const seen = new Map();
  for (const s of sources || []) {
    if (!s || s.link) continue;
    const band = s.band || describe(s).band;
    if (!band) continue; // an unstated size stays unstated rather than becoming a menu entry
    const e = seen.get(band) || { band, name: bandName(band), rank: rankOf(band), count: 0, seeders: null };
    e.count += 1;
    // The most peers any copy in this band has stated — the one number a menu can honestly print
    // beside the tier. Unknown on every copy stays unknown (null), never summed into 0: the same
    // discipline `peersOf` and `withinTierCompare` already keep.
    const p = peersOf(s);
    if (p !== null && (e.seeders === null || p > e.seeders)) e.seeders = p;
    seen.set(band, e);
  }
  return [...seen.values()].sort((a, b) => b.rank - a.rank || a.band.localeCompare(b.band));
}

/**
 * The owner's order WITHIN one tier: smaller file first, then more peers.
 *
 * Bitrate ramps slowly at the start of a torrent, so the copy that has to move fewer bytes wins the race
 * to playable, and among equals the one with more hands is the one that finishes. Unknown size sorts after
 * known size and unknown peers after known peers — never treated as free or as empty.
 */
function withinTierCompare(a, b) {
  const sa = Number(a && a.sizeBytes), sb = Number(b && b.sizeBytes);
  const ka = Number.isFinite(sa) && sa > 0, kb = Number.isFinite(sb) && sb > 0;
  if (ka && kb && sa !== sb) return sa - sb;
  if (ka !== kb) return ka ? -1 : 1;
  const pa = peersOf(a), pb = peersOf(b);
  const ja = pa !== null, jb = pb !== null;
  if (ja && jb && pa !== pb) return pb - pa;
  if (ja !== jb) return ja ? -1 : 1;
  return 0;
}

/**
 * `withinTierCompare`, and nothing else: two copies of DIFFERENT picture levels are not compared here.
 *
 * This matters because a seat list is sorted across bands. Read straight, "smaller file first" would put a
 * 120 MB 480p copy ahead of a 1080p one on a wide-open link — the size rule answering a question the ladder
 * (fitRank, bandwidth, the panel's own sharpness) had already answered. Measured: scripts/check-client-
 * torrent-handoff.mjs flipped to 21/22 exactly that way, handing a roomy panel the 480p. Across tiers this
 * returns 0 and leaves the ordering the ranking rules chose.
 */
function tierOrderCompare(a, b) {
  const ba = (a && a.band) || (a && a.quality) || null;
  const bb = (b && b.band) || (b && b.quality) || null;
  if (!ba || !bb || ba !== bb) return 0;
  return withinTierCompare(a, b);
}

/** A swarm count, or null when nobody has counted it. Never 0 for "unknown". */
function peersOf(source) {
  if (!source) return null;
  // `Number(null)` is 0, so a field that is merely absent must be tested before it is ever converted —
  // otherwise an addon that states no peer count is filed with the dead swarms. This was the bug in
  // `seedersOf` (hub/index.js), which read `Number(s.seeders)` straight; it now comes through here.
  const count = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const peers = count(source.peers);
  if (peers !== null) return peers;
  return count(source.seeders);
}

/**
 * The identity a picture choice belongs to.
 *
 * A series play address is `<show>:<season>:<episode>`; a viewer who puts a show on 720p because the line
 * is busy means the show, not one file inside it. So the pin — and the sheet that offers it — is keyed on
 * the show, while progress stays per episode (core/store.js keeps those records separately for a reason).
 * Movies already answer as themselves: no trailing `:<s>:<e>` pair to strip.
 */
function titleKey(identity) {
  const id = String(identity || '');
  const m = /^(.*):(\d{1,2}):(\d{1,4})$/.exec(id);
  return m ? m[1] : id;
}

module.exports = {
  BANDS,
  GRADES,
  rankOf,
  bandName,
  initials,
  bandFromFrame,
  bandOf,
  gradeOf,
  nameFields,
  describe,
  tiersOffered,
  withinTierCompare,
  tierOrderCompare,
  peersOf,
  titleKey,
};
