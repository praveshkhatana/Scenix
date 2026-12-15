/**
 * js/format.js — turning the hub's numbers into words a person on a sofa can read.
 *
 * Nothing here knows about the API; it only formats values it is handed, so every screen and every card
 * plugin says the same thing about a duration, a file size or a language.
 */

const LANG_NAMES = {
  hin: 'Hindi', eng: 'English', pan: 'Punjabi', urd: 'Urdu', tam: 'Tamil', tel: 'Telugu',
  mal: 'Malayalam', kan: 'Kannada', ben: 'Bengali', mar: 'Marathi', guj: 'Gujarati',
  spa: 'Spanish', fra: 'French', ger: 'German', deu: 'German', ita: 'Italian', por: 'Portuguese',
  ron: 'Romanian', pol: 'Polish', rus: 'Russian', tur: 'Turkish', ara: 'Arabic', kor: 'Korean',
  jpn: 'Japanese', zho: 'Chinese', nld: 'Dutch', swe: 'Swedish', nor: 'Norwegian', dan: 'Danish',
  fin: 'Finnish', ces: 'Czech', ell: 'Greek', heb: 'Hebrew', hrv: 'Croatian', hun: 'Hungarian',
  ind: 'Indonesian', it: 'Italian', 'en': 'English', 'hi': 'Hindi', 'pa': 'Punjabi', 'ur': 'Urdu',
};

export function langName(code) {
  if (!code) return '';
  const c = String(code).toLowerCase();
  return LANG_NAMES[c] || String(code).toUpperCase();
}

export function langList(codes) {
  if (!codes || !codes.length) return '';
  return codes.map(langName).join(' · ');
}

/** mm:ss or h:mm:ss — the clock next to the seek bar. */
export function clock(ms) {
  if (ms === null || ms === undefined || !isFinite(ms) || ms < 0) return '--:--';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** "1h 49m" / "34m" — the runtime chip on a card. */
export function runtime(ms) {
  if (!ms || !isFinite(ms)) return '';
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** "4.59 GB" — matching how the hub already spells sizes in its own labels. */
export function size(bytes) {
  if (!bytes || !isFinite(bytes)) return '';
  const gb = bytes / 1e9;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

/** "42m left" on a Continue Watching tile. */
export function timeLeft(positionMs, totalMs) {
  if (!totalMs || !isFinite(totalMs)) return '';
  const left = totalMs - (positionMs || 0);
  if (left <= 0) return 'Almost done';
  return `${Math.ceil(left / 60000)}m left`;
}

export function seasonLabel(season) {
  return `Season ${season}`;
}

export function episodeLabel(season, episode) {
  return `S${String(season).padStart(2, '0')} E${String(episode).padStart(2, '0')}`;
}

/*
 * The certificate, in the hub's own word — "PG-13", or "13+" when it only carries an age. The detail screen
 * and the player's identity line both show it, and two spellings of the same rating across the two is the
 * kind of thing that makes a viewer doubt the number.
 */
export function maturityLabel(item) {
  if (!item) return '';
  return item.maturity || (item.minAge ? `${item.minAge}+` : '');
}

/** Quality words the hub uses in source labels, normalised for menu rows. */
export function qualityWord(q) {
  const s = String(q || '').toLowerCase();
  if (!s) return '';
  if (s === '4k' || s === '2160p' || s === 'uhd') return '4K';
  if (s === '1080p' || s === 'fullhd' || s === 'fhd') return '1080p';
  if (s === '720p') return '720p';
  if (s === '480p' || s === 'sd') return 'SD';
  return q;
}

/** "Today", "3 days ago" — for "Just added" style notes. */
export function since(ts) {
  if (!ts) return '';
  const d = Date.now() - Number(ts);
  const day = 86400000;
  if (d < day) return 'today';
  const days = Math.round(d / day);
  if (days < 31) return `${days} day${days === 1 ? '' : 's'} ago`;
  const months = Math.round(days / 30);
  return `${months} month${months === 1 ? '' : 's'} ago`;
}

/** "ac3" is noise on a menu; "Dolby Digital" is what the box on the back of a Blu-ray says. */
export function codecName(code) {
  const raw = String(code || '').trim();
  if (!raw) return '';
  const c = raw.toLowerCase().replace(/^audio[_\s-]+/, '');
  const names = {
    ac3: 'Dolby Digital', eac3: 'Dolby Digital+', ec3: 'Dolby Digital+',
    dts: 'DTS', 'dts-hd': 'DTS-HD', dts_hd: 'DTS-HD', dtshd: 'DTS-HD', dca: 'DTS',
    truehd: 'Dolby TrueHD',
    aac: 'AAC', aac_lc: 'AAC', mp3: 'MP3', opus: 'Opus', vorbis: 'Vorbis',
    flac: 'FLAC', alac: 'ALAC', pcm: 'Uncompressed', pcm_s16le: 'Uncompressed', wav: 'Uncompressed',
  };
  return names[c] || raw;
}

export function initials(name) {
  const s = String(name || '?').trim();
  if (!s) return '?';
  const parts = s.split(/\s+/);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : s.slice(0, 1)).toUpperCase();
}

/**
 * The print a release was struck from, read off its own filename: Remux, Blu-ray, WEB-DL, HDTV or CAM,
 * then the video codec the scene named, then the high dynamic range claim. Borrowed from the reference app's stream
 * parser because the question it answers is the same one a viewer asks mid-menu: "is this the real thing
 * or a stretched copy?" A name that states nothing returns nothing - an absent tag stays absent rather
 * than becoming a guess, the same discipline every other stated field here keeps.
 */
export function releasePrints(text) {
  const t = String(text || '');
  const out = [];
  if (/\bremux\b/i.test(t)) out.push('Remux');
  else if (/\bblu[ .-]?ray\b|\bbdrip\b|\bbrrip\b|\bbdremux\b|\bbd(25|50)\b/i.test(t)) out.push('Blu-ray');
  else if (/\bweb-(dl|rip)\b|\bweb(dl|rip)\b/i.test(t)) out.push('WEB-DL');
  else if (/\bhdtv\b/i.test(t)) out.push('HDTV');
  else if (/\b(hdcam|camrip|telesync|hdts)\b|\bcam\b/i.test(t)) out.push('CAM');
  if (/\b(x265|h\.?265|hevc)\b/i.test(t)) out.push('HEVC');
  else if (/\bav1\b/i.test(t)) out.push('AV1');
  else if (/\b(x264|h\.?264|avc)\b/i.test(t)) out.push('H.264');
  if (/\bdolby[ .-]?vision\b|\bdovi\b|\bdv\b/i.test(t)) out.push('Dolby Vision');
  else if (/\bhdr(10+)?\b/i.test(t)) out.push('HDR');
  return out;
}

/** The honest note for copies whose sharpness was bought with interpolation: a stretched or frame-doubled
 *  print claims a quality it never had, and the menu should say so before the viewer blames the stream. */
export function releaseLooksStretched(text) {
  return /\b(ai[ ._-]?upscal\w*|upscal\w*|\d{3}\s*fps|hfr|3d|h?sbs)\b/i.test(String(text || ''));
}
