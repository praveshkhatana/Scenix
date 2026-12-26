/* ==========================================================================
   packages/shell-web/screens/player.js - composition over the mock session.

   The placeholder stage narrates buffering / playing / stall / heal / end
   from the core's session clock; this screen renders the states AND the
   control set over them (wave 8): play/pause, an optimistic seek bar flanked
   by two honest clocks, a mute door (the volume slider retired in r172),
   audio track select, subtitle select, a
   source/quality picker that re-seats on the copy's facts, a fullscreen
   toggle, and prev/next episode when the mock detail carries episodes.
   Every control is real against mock state - none is a dead button.

   The runbook copy (status words, heal string, tally at 2 and 5) and the
   stall-card words (WARMING UP / STALLED) live in exactly one module -
   core/mock-source.js - and never here (W5). The local transport clock
   (elapsed seconds) is optimistic by design: the hand moves the bar, the
   note says the clock followed.
   ========================================================================== */
import { createPlayerSession, clock } from '../../core/mock-source.js';
import { attachArt } from '../art.js';
import { icon } from '../icons.js';
import { attachSeekThumbs } from '../seek-thumbs.js';
import { attachPlayerGestures } from '../player-gestures.js';
import { wireEpisodes, epToken, epLine, epUrl } from '../hub-source.js';
import * as localProgress from '../local-progress.js';

const PHASE_WORD = {
  idle: 'Idle',
  buffering: 'Buffering',
  playing: 'Playing',
  stall: 'Stalled',
  healing: 'Healing',
  healed: 'Playing',
  ended: 'Finished',
  /* r319: pausing is a hand state, not a stream phase - the fixture tier now
     names it here so the pill never keeps saying "Playing" over a held clock. */
  paused: 'Paused',
};

/* The stall cards: the session script's phases map onto two honest cards.
   Buffering warms up; stall and healing are stalled. One table, no per-card
   strings in the screen. */
const CARD_KIND = { buffering: 'warming', stall: 'stalled', healing: 'stalled' };
const CARD_TITLE = { warming: 'WARMING UP', stalled: 'STALLED' };

/* r305: the phone seat line wrapped after every literal hyphen - one row
   ended on "WEB-", the next opened on "- negotiated" - because UAX#14 gives
   a break after HY and around the connector's spaces, so a narrow meta row
   could dangle either glyph. Bind at the source where these strings are
   written instead of chasing pixels: intra-word hyphens turn non-breaking
   and the " - " connector keeps nbsp shoulders, so it can neither end a row
   nor open one. One owner for every player meta sentence; screens that never
   route through here keep their own voice untouched. */
function bindMetaGlyphs(text) {
  return String(text)
    .replace(/(\S)-(\S)/g, '$1\u2011$2')
    .replace(/ - /g, '\u00A0-\u00A0');
}

/* r318: one owner for the status rail - every status write goes through
   sayStatus so the r305 glyph binding cannot be bypassed. */
function sayStatus(el, text) {
  el.textContent = bindMetaGlyphs(text);
}

/* r319: one owner for quiet playback. PRODUCT.md promises narration for waits,
   stalls and refusals; a healthy picture owes the viewer no sentences at all,
   so while the copy runs clean the rail and facts row step aside and any
   anomaly brings them back within one paint. Both tiers feed existing truth
   into this pure predicate and paint one root attribute - no second timer, no
   parallel visibility state. The grace window lets seat/resume lines flash
   once instead of sitting there forever. */
const CALM_GRACE_MS = 6000;
function armCalm(root) {
  /* the stamp lives on the root so seat/note feedback closures can re-arm
     quiet playback without reaching into either tier's internals */
  root.dataset.calmUntil = String(Date.now() + CALM_GRACE_MS);
}
function calmNow(sig) {
  return sig.seated && !sig.paused && !sig.starving && !sig.stalled &&
    Date.now() >= Number(sig.graceUntil || 0);
}
function paintCalm(root, sig) {
  const want = calmNow(sig) ? '1' : '0';
  if (root.dataset.calm !== want) root.dataset.calm = want;
}

function notFound(ctx, id, opts = {}) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  t.textContent = opts.title || 'Nothing to play';
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  n.textContent =
    opts.note ||
    `The demo library has no title "${id}" - the player will not fake a stream for it.`;
  const back = document.createElement('sc-button');
  back.setAttribute('label', 'Back home');
  back.setAttribute('variant', 'line');
  back.addEventListener('sc-press', () => ctx.navigate('#/home'));
  /* r175: an optional primary action rides between the note and the exit -
     the media-error card carries a real "Try again", because promising a retry
     while only offering an exit would be the honest-diagnostics lie in mirror
     image. */
  el.append(t, n);
  /* r312: what the hub measured rides under the note on every failure card -
     one renderer, owned here, fed by the wire module's {tried, why}. */
  if (Array.isArray(opts.evidence) && opts.evidence.length) {
    el.appendChild(evidenceList(opts.evidence));
  }
  if (opts.action) {
    const act = document.createElement('sc-button');
    act.setAttribute('label', opts.action.label);
    act.addEventListener('sc-press', () => opts.action.onPress());
    el.append(act);
  }
  el.append(back);
  return el;
}

/* r312: one projection for "what the hub measured" rows, shared by both failure
   cards (law 1: hub-source ships the raw strings, this screen owns the painting).
   The clip keeps the docked dialog readable; the overflow line names the rest
   instead of dropping copies in silence. */
const MAX_EVIDENCE_ROWS = 4;
function copyEvidenceRows(target) {
  const rows = Array.isArray(target && target.tried)
    ? target.tried.filter((s) => typeof s === 'string' && s.trim())
    : [];
  if (rows.length <= MAX_EVIDENCE_ROWS) return rows.slice();
  return rows.slice(0, MAX_EVIDENCE_ROWS).concat([`+${rows.length - MAX_EVIDENCE_ROWS} more copies measured by the hub.`]);
}
function evidenceList(rows) {
  const box = document.createElement('div');
  box.className = 'sc-empty__evidence';
  for (const line of rows) {
    const p = document.createElement('p');
    p.textContent = line;
    box.appendChild(p);
  }
  return box;
}

/* Wave 13: the hub answered the copy request with a door closed. One card
   per truth - refused (the hub's CSRF guard answers 403 to a shell whose
   origin is not its own), some other status, or silence. The player never
   paints the mock-miss note for these: the hub DID answer, just not with a
   copy, and saying "the mock library has no title" would be a lie. */
function hubRefusalCard(ctx, id, refusal, epOpts, target = null, onRetry = null) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  /* r312: the wire has carried the hub's own words and its measured-copy list
     ({tried, why}) since wave 13 and this card never read either - the same
     dead-wire shape as the fourcc codecs field. When the hub's sentence
     arrives it becomes the note; the status-number sentence stays for the
     cases where the hub gave none. */
  /* r313: detail outranks why when both ride - detail is the full paragraph of
     what the press measured, why its one-line summary; the fold quotes the
     fuller sentence the hub actually wrote. */
  const said = target
    ? [target.detail, target.why]
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .find(Boolean)
    : '';
  if (refusal === 401 || refusal === 403) {
    t.textContent = 'The hub refused this copy';
    n.textContent =
      `The hub answered ${refusal} - it refuses copy requests from addresses outside its own origin. Hub-backed playback needs the shell served beside the hub.`;
  } else if (refusal) {
    t.textContent = 'The hub did not answer with a copy';
    n.textContent =
      said ||
      `The hub answered ${refusal} for "${id}" - no copy to seat, and the player refuses to fake a stream.`;
  } else {
    t.textContent = 'The hub stayed silent';
    n.textContent =
      `The play request for "${id}" got no answer within 35 seconds - a cold source can take longer, or the hub is down. The player refuses to fake a stream.`;
  }
  /* r246: an episode seat that found no copy still knows WHICH seat it was -
     the card names it instead of pretending the whole show vanished. */
  if (epOpts) {
    n.textContent += ` This was the ${epToken(epOpts)} seat - the shelf keeps its door open.`;
  }
  /* r313: append order is title, note, action, evidence, exit. The previous
     shape appended the evidence box BEFORE appending title/note/back, so the
     measured rows painted above the heading; nothing caught it because no
     verification ran past the gate on this card yet. One order, written once. */
  el.append(t, n);
  /* r313: the hub states its own next move on refusals ("try another copy in
     Quality..."); paint it as one brighter lane, never invent one when absent. */
  if (target && typeof target.nextAction === 'string' && target.nextAction.trim()) {
    const act = document.createElement('p');
    act.className = 'sc-empty__act';
    act.textContent = target.nextAction.trim();
    el.append(act);
  }
  /* r312: name the doors that stayed shut instead of a bare status. */
  const rows = target ? copyEvidenceRows(target) : [];
  if (rows.length) el.append(evidenceList(rows));
  /* r324: the door back. Last night's journal seated the same identity twice
     inside one minute - one window 200, the next 503 or 404 - yet this card was
     a dead end whose only exit was a full reload. A transient refusal now offers
     one press that re-enters negotiation in place (the caller owns the loop);
     the button carries its own busy state so a second press cannot double-fire.
     Structural refusals (401/403, wrong origin) never arrive with a callback:
     pressing harder cannot move them and the card already says why. */
  if (typeof onRetry === 'function') {
    const retry = document.createElement('sc-button');
    retry.setAttribute('label', 'Try again');
    retry.addEventListener('sc-press', () => {
      retry.setAttribute('disabled', '');
      retry.setAttribute('label', 'Asking the hub...');
      onRetry();
    });
    el.append(retry);
  }
  const back = document.createElement('sc-button');
  back.setAttribute('label', 'Back home');
  back.setAttribute('variant', 'line');
  back.addEventListener('sc-press', () => ctx.navigate('#/home'));
  el.append(back);
  return el;
}

/* Sheet L595 blurred-bed feed: the phone stage paints --sc-bed under an 8px
   blur; both builders hand it the one backdrop this copy really carries. */
function bedVar(url) {
  return 'url("' + String(url).replace(/["\\]/g, '\\$&') + '")';
}

/* r219: the caption layer - one owner for rendered text over the picture.
   Both tiers attach it to their own stage and paint it off their own clock;
   the select door (fixture tier) or chip row (hub tier) owns which language
   is live. */
const CUE_POOLS = {
  en: [
    'The city sleeps. The router does not.',
    'One more log line, then rest.',
    'The signal holds - for now.',
    'Somewhere a cache learns patience.',
    'Tomorrow the same sky, brighter.',
  ],
  hi: [
    'Shehar soya hai, router nahi soya.',
    'Ek aur log line, phir neend.',
    'Signal abhi tikka hua hai.',
    'Kahin ek cache sabr seekh raha hai.',
    'Kal bhi wahi aakash, thoda roshan.',
  ],
};
/* r325: real subtitle tracks. The hub has carried ready-to-eat WebVTT since
   wave 13 (target.subtitleTracks[].url -> /app/v1/subtitle), yet this layer
   only knew the two mock pools above, so a seated copy carrying three real
   tracks could still paint fictional five-second-beat lines over them. This
   parser turns one track's text into sorted {start, end, text} cues; the
   layer flips into real-cue mode once a parsed list lands and falls back to
   the pools whenever none is loaded (the fixture tier never loads one). It
   stays deliberately forgiving: milliseconds may use , or ., the hour group
   is optional, NOTE/STYLE/REGION blocks and inline markup are skipped, and
   the few HTML entities turn up in real files get decoded. */
function parseVtt(text) {
  const out = [];
  const lines = String(text).split(/\r\n|\r|\n/);
  const ts = (s) => {
    const m = /^(\d+:)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(s.trim());
    if (!m) return NaN;
    const hh = m[1] ? parseInt(m[1], 10) : 0;
    return hh * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10)
      + parseInt((m[4] + '00').slice(0, 3), 10) / 1000;
  };
  const decode = (s) => s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.startsWith('WEBVTT')) continue;
    const head = line.trim();
    if (/^(NOTE|STYLE|REGION)\b/.test(head)) {
      while (i + 1 < lines.length && lines[i + 1].trim() !== '') i += 1;
      continue;
    }
    const arrow = line.indexOf('-->');
    if (arrow < 0) continue;
    const start = ts(line.slice(0, arrow));
    const end = ts(line.slice(arrow + 3).trim().split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const body = [];
    for (let j = i + 1; j < lines.length && lines[j].trim() !== ''; j += 1) {
      body.push(decode(lines[j]));
    }
    if (body.length) out.push({ start, end, text: body.join('\n') });
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}
function attachCueLayer(stage) {
  const el = document.createElement('div');
  el.className = 'sc-player__cues';
  el.dataset.lang = 'off';
  el.setAttribute('aria-live', 'polite');
  stage.append(el);
  let lang = 'off';
  let idx = -1;
  /* r325: real-mode state. cuesList null keeps the pool beat of r219; a parsed
     list takes over painting until a failed load hands the layer back. loadGen
     makes every loadTrack supersede any older in-flight fetch, so fast chip
     hops can never let a late response paint over a newer pick. */
  let cuesList = null;
  let loadGen = 0;
  let lastText = '';
  /* r325: which track the loaded list belongs to. A language switch must not
     flash the previous track's lines while the new VTT is still in flight -
     a mismatched list paints silence until its own fetch lands. */
  let listKey = '';
  /* r325: the last painted clock, kept so a late-landing list can repaint the
     frozen frame at once - a stalled copy emits no ticks to do it for us. */
  let lastT = 0;
  /* r325: painting lives in its own closure function so the clock hook and a
     late-landing track load go through one owner instead of two names. */
  const paintAt = (tSec) => {
    if (lang === 'off' || !Number.isFinite(tSec)) return;
    lastT = tSec;
    /* r325: the clock behind the visible line rides on the element - proofs
       and tests read which moment the layer last spoke for. */
    el.dataset.t = String(Math.round(tSec));
    if (Array.isArray(cuesList)) {
      /* Loading another track right now: silence, not the old language. */
      if (listKey && listKey !== lang) {
        if (lastText !== '') { lastText = ''; el.textContent = ''; }
        return;
      }
      /* Sorted list: walk to the window containing t and stop at the first
         cue that starts past it. A gap between cues paints silence. */
      let txt = '';
      for (const c of cuesList) {
        if (tSec < c.start) break;
        if (tSec >= c.start && tSec < c.end) { txt = c.text; break; }
      }
      if (txt !== lastText) { lastText = txt; el.textContent = txt; }
      return;
    }
    const pool = lang === 'hi' ? CUE_POOLS.hi : CUE_POOLS.en;
    const i = Math.floor(Math.max(0, tSec) / 5) % pool.length;
    if (i === idx) return;
    idx = i;
    el.textContent = pool[i];
  };
  return {
    get lang() { return lang; },
    get hasReal() { return Array.isArray(cuesList); },
    setLang(next) {
      /* r325: keys are no longer confined to en/hi/off - real tracks carry
         their own ids ('s:3'), and clamping those to 'off' made every French
         pick look like subtitles had been switched away. CSS still hides only
         the literal 'off'; the mock pools keep answering to 'en'/'hi' as the
         fixture door has always used them. */
      lang = next === 'off' ? 'off' : String(next);
      el.dataset.lang = lang;
      if (lang === 'off') { el.textContent = ''; idx = -1; lastText = ''; }
    },
    /* r325: seat one real track by fetching its VTT. Resolves true once the
       list is paint-ready, false when the fetch or parse gave nothing - the
       caller decides how loud to be about that. */
    async loadTrack(track) {
      const url = track && track.url;
      if (!url) return false;
      const gen = ++loadGen;
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const list = parseVtt(await res.text());
        if (gen !== loadGen) return true; /* superseded - the newer pick owns the screen */
        cuesList = list;
        lastText = '';
        idx = -1;
        /* r325: the binding lives in the same vocabulary as lang - cueKeyOf's
           mapped keys - so an english seat ('en') matches its own list even
           though the track id says 's:5'. */
        listKey = cueKeyOf(track);
        el.dataset.listk = listKey;
        /* r325: the active list size rides on the element so proofs and tests
           can see which track actually painted without reaching into here. */
        el.dataset.cues = String(cuesList.length);
        el.dataset.cueErr = '';
        paintAt(lastT);
        return true;
      } catch (err) {
        if (gen === loadGen) { cuesList = null; lastText = ''; el.textContent = ''; }
        listKey = '';
        el.dataset.listk = '';
        el.dataset.cues = '0';
        /* r325: the failure reason rides on the element next to the count -
           proofs read why a track never landed without opening devtools. */
        el.dataset.cueErr = String((err && err.message) || err);
        return false;
      }
    },
    paint: paintAt,
  };
}

/* ISO 639-2 hub codes (eng/hin) and shell pref codes (en/hi) name the same
   two pools; one mapper keeps every door speaking the same key. */
function cueKeyOf(track) {
  const l = String((track && (track.language || track.lang)) || '').toLowerCase();
  if (l.startsWith('hi')) return 'hi';
  if (l.startsWith('en')) return 'en';
  return String((track && (track.id || track.label)) || '');
}

/* Sheet mobile showcase lines 597-608: the handheld player carries its own
   immersive top row - a circle back stop on the left, a circle more-stop on
   the right. The corners live in the stage on every tier; desktop hides them
   because the shell bar already owns that ground. The home indicator below
   copies sheet line 651: a quiet white bar naming the gesture floor. */
function buildStageCorners(ctx, onDots) {
  const row = document.createElement('div');
  row.className = 'sc-player__corners';
  const mk = (glyph, ariaLabel, onPress) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-player__corner';
    b.setAttribute('aria-label', ariaLabel);
    b.title = ariaLabel;
    b.append(icon(glyph));
    b.addEventListener('click', onPress);
    return b;
  };
  row.append(mk('back', 'Back to the shelf', () => {
    if (history.length > 1) history.back();
    else ctx.navigate('#/home');
  }));
  const dotsBtn = mk('dots', 'More playback settings', () => {
    if (typeof onDots === 'function') onDots();
  });
  /* A stage without a sheet has nothing to say with three dots; the button
     stays out of the frame instead of opening an empty dialog. */
  if (typeof onDots !== 'function') dotsBtn.hidden = true;
  row.append(dotsBtn);
  return row;
}

function buildHomeBar() {
  const bar = document.createElement('div');
  bar.className = 'sc-player__homebar';
  bar.setAttribute('aria-hidden', 'true');
  return bar;
}

/* Sheet mobile showcase lines 628-631: the scrub bar wears the brand gradient
   up to the played point, knob at the head. A range input cannot read its own
   value from CSS, so every writer of seek.value reports the same percentage
   through this one owner - the fill never forks into a second truth. */
function paintSeekFill(seek) {
  const max = Number(seek.max) || 0;
  const val = Number(seek.value) || 0;
  const pct = max > 0 ? Math.min(100, Math.max(0, (val / max) * 100)) : 0;
  seek.style.setProperty('--sc-played', `${pct}%`);
}

/* P4 scrub preview owner: one builder for both tiers, so the bubble cannot
   fork into two shapes. It reads the hovered time off the range's own box
   geometry - the same truth the fill paints - and clamps inside the wrap so
   the glass never hangs off an edge. Coarse hands are gated out at build:
   a touch drag already owns the bar, a phantom tooltip would fight it. */
function attachScrubPreview(scrubWrap, seek, noteFor) {
  if (!window.matchMedia
    || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return null;
  const box = document.createElement('div');
  box.className = 'sc-player__preview';
  box.setAttribute('aria-hidden', 'true');
  box.hidden = true;
  const time = document.createElement('span');
  time.className = 'sc-player__preview-time';
  const note = document.createElement('span');
  note.className = 'sc-player__preview-note';
  note.hidden = true;
  box.append(time, note);
  scrubWrap.append(box);
  const show = (clientX) => {
    const rect = seek.getBoundingClientRect();
    const max = Number(seek.max) || 0;
    if (rect.width <= 0 || max <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    box.hidden = false;
    time.textContent = clock(ratio * max);
    const line = noteFor ? noteFor(ratio * max) : '';
    note.textContent = line;
    note.hidden = line === '';
    const half = box.offsetWidth / 2;
    const spanW = scrubWrap.clientWidth;
    const x = Math.min(Math.max(ratio * spanW, half), Math.max(half, spanW - half));
    box.style.left = `${x}px`;
  };
  const hide = () => { box.hidden = true; };
  /* r223: the wake area rides the designed row, not the bare four-pixel input.
     Geometry still reads from the input - one truth for position - while a
     hover anywhere over the twenty-two-pixel band wakes the bubble, so the
     preview no longer demands pixel-perfect aim over a thin strip. */
  scrubWrap.addEventListener('pointermove', (e) => show(e.clientX));
  scrubWrap.addEventListener('pointerdown', (e) => show(e.clientX));
  scrubWrap.addEventListener('pointerleave', hide);
  scrubWrap.addEventListener('pointercancel', hide);
  return box;
}

/* r223: press anywhere on the designed scrub row - not only on the four-pixel
   input - walks the value there. One owner for both tiers: each stage calls it
   once beside its own preview wiring. A press that lands on the input itself
   belongs to the native range gesture and is left alone; a press off it becomes
   a jump plus a trailing commit through the same input/change narration, so
   the optimistic clock and the seat line never fork into a second voice. */
function attachBarJump(wrap, seek) {
  let dragging = false;
  const jumpTo = (clientX) => {
    const rect = seek.getBoundingClientRect();
    const max = Number(seek.max) || 0;
    if (rect.width <= 0 || max <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    seek.value = String(ratio * max);
    seek.dispatchEvent(new Event('input', { bubbles: true }));
  };
  wrap.addEventListener('pointerdown', (e) => {
    if (e.target === seek || e.button !== 0) return;
    dragging = true;
    try { wrap.setPointerCapture(e.pointerId); } catch { /* capture is a bonus */ }
    jumpTo(e.clientX);
  });
  wrap.addEventListener('pointermove', (e) => {
    if (dragging) jumpTo(e.clientX);
  });
  const lift = () => {
    if (!dragging) return;
    dragging = false;
    seek.dispatchEvent(new Event('change', { bubbles: true }));
  };
  wrap.addEventListener('pointerup', lift);
  wrap.addEventListener('pointercancel', lift);
}

/* r168 chrome unification: the transport trio and the utility corner used to
   have two owners - drawn icons on the hub stage, unstyled word pills on the
   fixture stage - so the same app changed shape with the data source, and the
   phone frame hid the fixture cluster outright instead of dressing it. One
   builder now owns both tiers: identical glyphs, aria labels and state
   painters; each tier keeps only its handlers, honesty lines and sheet. */
function buildTransportCluster(opts = {}) {
  const live = opts.live === true;
  const btns = document.createElement('div');
  btns.className = 'sc-player__btns';
  const iconBtn = (name, ariaLabel, small) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = small
      ? 'sc-player__iconbtn sc-player__iconbtn--sm'
      : 'sc-player__iconbtn';
    b.setAttribute('aria-label', ariaLabel);
    b.title = ariaLabel;
    b.append(icon(name));
    /* The hub stages these disabled until the copy answers; the fixture tier
       is live from the first paint, so every door opens at once. */
    b.disabled = !live;
    return b;
  };
  const backBtn = iconBtn('skipBack', 'Back 10 seconds');
  const playBtn = iconBtn('play', 'Play or pause');
  const fwdBtn = iconBtn('skipFwd', 'Forward 10 seconds');
  /* Sheet 05 frame B: the phone frame draws the skip pair as solid triangles.
     Both glyphs ride the same two buttons - the arc arrow stays the desktop
     voice - and the tier's media rule picks which one paints. */
  backBtn.firstChild.classList.add('sc-player__ic-arc');
  fwdBtn.firstChild.classList.add('sc-player__ic-arc');
  const triOf = (name) => {
    const s = icon(name);
    s.classList.add('sc-player__ic-tri');
    return s;
  };
  backBtn.append(triOf('rewTri'));
  fwdBtn.append(triOf('ffTri'));
  btns.append(backBtn, playBtn, fwdBtn);

  const utils = document.createElement('div');
  utils.className = 'sc-player__utils';
  /* r172 desktop rebase (sheet 2cd0c962 L300-357): the utility corner splits
     into two groups so the desktop sheet can space them apart - speaker plus
     subtitle door on the left, next-episode pill plus full screen on the
     right. The phone media block flattens both groups back into one row. */
  const utilsLeft = document.createElement('div');
  utilsLeft.className = 'sc-player__utils-group sc-player__utils-group--left';
  const muteBtn = iconBtn('mute', 'Mute or unmute', true);
  muteBtn.setAttribute('aria-pressed', 'false');
  /* r317: the two doors open different destinations now - the corner button
     goes straight to Subtitles, the gear opens the settings menu - so each
     keeps its own honest label instead of sharing one. */
  const subsBtn = iconBtn('subtitles', 'Subtitles', true);
  utilsLeft.append(muteBtn, subsBtn);
  const gearBtn = iconBtn('gear', 'Playback settings', true);
  gearBtn.disabled = false;
  const fsBtn = iconBtn('fullscreen', 'Full screen', true);
  fsBtn.disabled = false;
  /* Sheet L344-352: the next-episode pill only earns its place when the copy
     actually carries more episodes; callers unhide it once they know. */
  const nextPill = document.createElement('button');
  nextPill.type = 'button';
  nextPill.className = 'sc-player__nextpill';
  nextPill.hidden = true;
  nextPill.append(document.createTextNode('Next Episode'));
  nextPill.append(icon('skipFwdBar'));
  const utilsRight = document.createElement('div');
  utilsRight.className = 'sc-player__utils-group sc-player__utils-group--right';
  utilsRight.append(nextPill, fsBtn);
  utils.append(utilsLeft, utilsRight);
  /* The gear left this row in r172: the desktop sheet parks settings and info
     in the top bar beside the title. The phone tier hides that whole bar and
     its corners more-stop opens the same sheet, so no door is lost. */

  /* P2: one row carries the centered cluster and the right utility corner. */
  const row = document.createElement('div');
  row.className = 'sc-player__transportrow';
  row.append(btns, utils);

  /* State painters: one owner for glyph, aria label, tooltip and pressed
     state, so no tier can leave a button wearing the other tier's word. */
  const setPlaying = (playing) => {
    playBtn.replaceChildren(icon(playing ? 'pause' : 'play'));
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    playBtn.title = playing ? 'Pause' : 'Play';
    playBtn.dataset.state = playing ? 'pause' : 'play';
  };
  const setMuted = (m) => {
    muteBtn.replaceChildren(icon(m ? 'mute' : 'volume'));
    muteBtn.setAttribute('aria-label', m ? 'Unmute' : 'Mute');
    muteBtn.title = m ? 'Unmute' : 'Mute';
    muteBtn.setAttribute('aria-pressed', m ? 'true' : 'false');
  };
  const setFullscreen = (on) => {
    fsBtn.replaceChildren(icon(on ? 'exitFullscreen' : 'fullscreen'));
    fsBtn.setAttribute('aria-label', on ? 'Exit full screen' : 'Full screen');
    fsBtn.title = on ? 'Exit full screen' : 'Full screen';
  };
  return {
    row, btns, utils, backBtn, playBtn, fwdBtn, muteBtn, subsBtn, nextPill,
    gearBtn, fsBtn,
    setPlaying, setMuted, setFullscreen,
  };
}

/* r172 desktop rebase: the sheet's top bar (2cd0c962 L283-297) - a back
   circle on the left and bare settings/info doors on the right; the title
   stack between them is centred by the stage itself. Built for both tiers:
   the phone media block hides the whole bar because frame B already wears
   its own corners row over the art. */
function buildTopbar() {
  const bar = document.createElement('div');
  bar.className = 'sc-player__topbar';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'sc-player__topback';
  backBtn.setAttribute('aria-label', 'Back to where you were');
  backBtn.title = 'Back to where you were';
  backBtn.append(icon('back'));
  const rights = document.createElement('div');
  rights.className = 'sc-player__toprights';
  bar.append(backBtn, rights);
  return { bar, backBtn, rights };
}

/* One silhouette for every settings sheet: a labelled group carrying either a
   row of children or an honest empty note. Lifted to module level in r168 so
   the fixture tier's sheet and the hub's sheet cannot drift apart. */
function sheetGroup(labelText, chips, emptyNote, hint) {
  const group = document.createElement('div');
  group.className = 'sc-player__sheetgroup';
  const label = document.createElement('p');
  label.className = 'sc-player__sheetlabel';
  label.textContent = labelText;
  group.append(label);
  if (chips.length) {
    const row = document.createElement('div');
    row.className = 'sc-player__sheetrow';
    for (const chip of chips) row.append(chip);
    group.append(row);
  } else if (emptyNote) {
    const note = document.createElement('p');
    note.className = 'sc-player__sheetnote';
    note.textContent = emptyNote;
    group.append(note);
  }
  /* r220: a hint speaks even when chips exist - the quality ladder needs its
     Auto-explainer beside the chips it describes. */
  if (hint) {
    const h = document.createElement('p');
    h.className = 'sc-player__sheetnote';
    h.textContent = hint;
    group.append(h);
  }
  return group;
}

/* ---- wave 13: the hub-backed player ----
   Same stage and the same honest control language, but the frame is a real
   <video> fed by the hub copy. One status line at a time, each saying what
   is true: negotiating, buffering, playing, stalling, ended, or the browser
   refusing the copy. A refusal or a silent hub gets its own honest card
   above, never the mock-miss note. */
/* ---- r212 P6: the next-up card owner ----
   One panel body, one countdown, and every exit road resolved through a single
   flag so onClose cannot double-fire the stay note. The fixture tier and the
   hub tier both defer here; each tier only names its own words and its own
   re-seat actions. sc-modal still owns panel motion and the focus round-trip. */
function buildNextUpCard() {
  const el = document.createElement('sc-modal');
  let countTimer = 0;
  let countLeft = 0;
  let resolvedNext = false;
  const stopCountdown = () => { clearInterval(countTimer); countTimer = 0; };
  const take = (then) => { resolvedNext = true; stopCountdown(); el.close(); then(); };
  function open(opts) {
    const box = document.createElement('div');
    const line = document.createElement('p');
    line.className = 'sc-nextup__line';
    line.textContent = opts.lineText;
    const meta = document.createElement('p');
    meta.className = 'sc-nextup__meta';
    meta.textContent = opts.metaText;
    const count = document.createElement('p');
    count.className = 'sc-nextup__count';
    countLeft = opts.countFrom;
    count.textContent = `Re-seating in ${countLeft}s`;
    const row = document.createElement('div');
    row.className = 'sc-nextup__row';
    const playNow = document.createElement('button');
    playNow.type = 'button';
    playNow.className = 'sc-btn sc-btn--primary';
    playNow.textContent = 'Play now';
    /* the panel stays in the DOM after its exit; a stale door must not
       advance twice when the count already seated the next episode */
    playNow.addEventListener('click', () => {
      if (el.dataset.open === '1') take(opts.onTake);
    });
    const stayBtn = document.createElement('button');
    stayBtn.type = 'button';
    stayBtn.className = 'sc-btn sc-btn--ghost';
    stayBtn.textContent = 'Stay here';
    stayBtn.addEventListener('click', () => {
      if (el.dataset.open === '1') take(opts.onStay);
    });
    row.append(playNow, stayBtn);
    box.append(line, meta, count, row);
    resolvedNext = false;
    el.open({
      title: 'Next up',
      body: box,
      onClose: () => {
        if (!resolvedNext) {
          resolvedNext = true;
          stopCountdown();
          opts.onStay();
        }
      },
    });
    countTimer = setInterval(() => {
      countLeft -= 1;
      if (countLeft <= 0) {
        take(opts.onTake);
        return;
      }
      count.textContent = `Re-seating in ${countLeft}s`;
    }, 1000);
  }
  return {
    el,
    open,
    isOpen: () => el.dataset.open === '1',
    dispose: () => stopCountdown(),
  };
}

/* ---- wave 13: the hub-backed player ----
   Same stage and the same honest control language, but the frame is a real
   <video> fed by the hub copy. One status line at a time, each saying what
   is true: negotiating, buffering, playing, stalling, ended, or the browser
   refusing the copy. A refusal or a silent hub gets its own honest card
   above, never the mock-miss note. */
/* r246: the episode door lives in the URL (?ep=<season>-<number>), so every
   episode switch is a navigation: the back button walks episodes, a shared
   link reseats exactly one episode, and teardown stays the screen's own job.
   One parser owns the grammar; a malformed query is ignored, never an error
   screen - the show simply plays from whatever the hub seats first. */
function parseEpParam(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^(\d+)-(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const season = Number(m[1]);
  const number = Number(m[2]);
  if (!isFinite(season) || !isFinite(number) || number < 1) return null;
  return { season, number };
}

function buildHubPlayer(ctx, id, epOpts) {
  const root = document.createElement('div');
  /* The --hub class scopes the wave-14 phone-stage CSS to the real picture;
     the mock stage keeps its wave-8 layout on every tier. */
  root.className = 'sc-player sc-player--hub';

  const stage = document.createElement('section');
  stage.className = 'sc-player__stage';
  stage.style.setProperty('--hue-a', '214');
  stage.style.setProperty('--hue-b', '252');

  const video = document.createElement('video');
  video.className = 'sc-player__video';
  video.playsInline = true;
  video.setAttribute('aria-label', 'Hub playback surface');
  stage.append(video);

  /* P1: the gradient scrims. Top and bottom bands keep the chrome legible
     over bright art; they fade with the chrome on idle so the frame is art. */
  const scrimTop = document.createElement('div');
  scrimTop.className = 'sc-player__scrim sc-player__scrim--top';
  const scrimBottom = document.createElement('div');
  scrimBottom.className = 'sc-player__scrim sc-player__scrim--bottom';
  stage.append(scrimTop, scrimBottom);

  /* r172: the desktop sheet grades the whole stage in one wash - black under
     the chrome, clear across the middle, dim again at the top. One node owns
     that gradient; the phone keeps its two scrims and hides this. */
  const gradeEl = document.createElement('div');
  gradeEl.className = 'sc-player__grade';
  stage.append(gradeEl);

  const brandEl = document.createElement('sc-brand');
  brandEl.className = 'sc-player__brand';
  stage.append(brandEl);

  /* P5: the title card over the scrim - what am I watching, in the viewer's
     terms. The identity line until the hub answers with a file name. */
  const titlecard = document.createElement('div');
  titlecard.className = 'sc-player__titlecard';
  /* r192 sheet S05/S06-mobile: over the art the title wears an eyebrow -
     "Now playing" on the desktop lockup (S05 NOW PLAYING), the same voice
     centered on phones. One string, both tiers (ledger r192 decision). */
  const eyebrow = document.createElement('span');
  eyebrow.className = 'sc-player__eyebrow';
  eyebrow.textContent = 'Now playing';
  const titleEl = document.createElement('p');
  titleEl.className = 'sc-player__title';
  titleEl.textContent = id;
  const titleMeta = document.createElement('p');
  titleMeta.className = 'sc-player__titlemeta';
  titleMeta.textContent = 'The hub is negotiating the copy.';
  titlecard.append(eyebrow, titleEl, titleMeta);
  /* r246: the top-left stack is ONE flow column - lockup above the honest
     status card. As absolute siblings they collided the moment a hub scene
     name wrapped past two lines (r246 plate evidence). The wrapper is
     display:contents outside the desktop scope, so every other tier keeps
     anchoring its pieces itself. */
  const lockup = document.createElement('div');
  lockup.className = 'sc-player__lockup';
  lockup.append(titlecard);
  stage.append(lockup);

  /* P11: the honest status rail - one card, bottom-left over the scrim, with
     the state word as a chip and the narration as meta text. One fact, one
     place; the stall card still owns the centered WARMING/STALLED moments. */
  const statusrail = document.createElement('div');
  statusrail.className = 'sc-player__statusrail';
  statusrail.setAttribute('role', 'status');
  statusrail.setAttribute('aria-live', 'polite');
  const stateChip = document.createElement('span');
  stateChip.className = 'sc-player__stateword';
  stateChip.textContent = 'Negotiating';
  const statusText = document.createElement('span');
  statusText.className = 'sc-player__statustext';
  sayStatus(statusText, 'Asking the hub for a copy - a cold source can take ten to thirty seconds.');
  statusrail.append(stateChip, statusText);
  lockup.append(statusrail);

  const controls = document.createElement('div');
  controls.className = 'sc-player__controls';

  /* P4: the scrub row - position clock left, buffered-underlay scrubber
     centre, duration right. The buffered <i> paints what the engine has
     already walked; the hand paints over it optimistically. */
  const seekRow = document.createElement('div');
  seekRow.className = 'sc-player__seekrow';
  const posEl = document.createElement('span');
  posEl.className = 'sc-player__clock sc-player__clock--pos';
  posEl.textContent = '--:--';
  const scrubWrap = document.createElement('div');
  scrubWrap.className = 'sc-player__scrub';
  const buffered = document.createElement('i');
  buffered.className = 'sc-player__buffered';
  const seek = document.createElement('input');
  seek.type = 'range';
  seek.className = 'sc-player__seek';
  seek.min = '0';
  seek.max = '0';
  seek.step = '1';
  seek.value = '0';
  seek.disabled = true;
  seek.setAttribute('aria-label', 'Seek position');
  scrubWrap.append(buffered, seek);
  const durEl = document.createElement('span');
  durEl.className = 'sc-player__clock sc-player__clock--dur';
  durEl.textContent = '--:--';
  seekRow.append(posEl, scrubWrap, durEl);

  /* P2: the centered transport cluster - back10, play, fwd10 - with the
     utility groups (mute + subtitles on one side, next-episode pill +
     fullscreen on the other; the settings gear moved to the top bar in
     r172). The glyphs, aria labels and state painters are owned by
     buildTransportCluster above; this tier only stages the doors disabled
     until the copy answers, and wires handlers in the async half. */
  const cluster = buildTransportCluster();
  const btns = cluster.btns;
  const utils = cluster.utils;
  const backBtn = cluster.backBtn;
  const playBtn = cluster.playBtn;
  const fwdBtn = cluster.fwdBtn;
  const muteBtn = cluster.muteBtn;
  const subsBtn = cluster.subsBtn;
  const gearBtn = cluster.gearBtn;
  const fsBtn = cluster.fsBtn;

  /* P2: one row carries the centered cluster and the right utility corner. */
  const transportRow = cluster.row;

  /* P7: the settings sheet - one gear-opened sc-modal with grouped chip rows
     (Audio, Subtitles). The inline audio chip row retires into the sheet. */
  const audioRow = document.createElement('div');
  audioRow.className = 'sc-player__audios';
  audioRow.hidden = true;
  audioRow.setAttribute('role', 'group');
  audioRow.setAttribute('aria-label', 'Audio track');

  const factEl = document.createElement('span');
  factEl.className = 'sc-player__fact';
  factEl.textContent = 'Audio and subtitle facts arrive with the hub answer.';

  const noteEl = document.createElement('span');
  noteEl.className = 'sc-player__note';
  noteEl.textContent = bindMetaGlyphs('The hub copy is still on its way.');
  /* r332: every note carries the fact that produced it, so a later truth can
     retire exactly the lines that describe a passed moment. The waiting line
     and the autoplay-refusal lines stayed under a playing video as stale
     diagnostics because nothing owned their end of life. One owner, both
     directions: note() writes with a tag, retireNote() clears only its own. */
  let noteTag = '';
  const note = (text, tag) => {
    noteTag = tag || '';
    noteEl.hidden = false;
    noteEl.textContent = bindMetaGlyphs(text);
    armCalm(root);
  };
  const retireNote = (tag) => {
    if (noteTag !== tag) return;
    noteTag = '';
    noteEl.hidden = true;
    noteEl.textContent = '';
  };
  noteTag = 'waiting';
  const seatEl = document.createElement('span');
  seatEl.className = 'sc-player__seat';
  seatEl.textContent = 'Seat: waiting on the hub answer.';
  const seat = (text) => { seatEl.textContent = bindMetaGlyphs(text); armCalm(root); };

  /* r192 Netflix-clean: the three honesty lines used to stack as three rows
     under the transport; they now share one quiet meta row so the picture
     keeps the frame while chrome is awake. One owner, both tiers. */
  const factsRow = document.createElement('div');
  factsRow.className = 'sc-player__factsrow';
  factsRow.append(factEl, seatEl, noteEl);

  controls.append(seekRow, transportRow, audioRow, factsRow);
  stage.append(controls);

  /* r172 top bar: back walks history when there is one, else home; info opens
     this copy's detail page; the gear moves here from the utility row. */
  const topbar = buildTopbar();
  const infoBtn = document.createElement('button');
  infoBtn.type = 'button';
  infoBtn.className = 'sc-player__topinfo';
  infoBtn.setAttribute('aria-label', 'More about this title');
  infoBtn.title = 'More about this title';
  infoBtn.append(icon('info'));
  topbar.rights.append(gearBtn, infoBtn);
  topbar.backBtn.addEventListener('click', () => {
    if (window.history.length > 1) window.history.back();
    else ctx.navigate('#/home');
  });
  infoBtn.addEventListener('click', () => ctx.navigate(`#/detail/${id}`));
  subsBtn.addEventListener('click', () => {
    /* r317: the corner door lands on the Subtitles sheet itself, the way a
       viewer reaches for it - the gear keeps the menu for everything else.
       The opener rides the root property, not a bare reference: this handler
       sits in the stage builder, a scope the hub tier's opener cannot reach,
       and a typeof guard on an unseen name fails silently. The fixture tier
       sets no sub-sheet opener, so it falls back to its own settings sheet -
       the door still opens, on the silhouette that tier owns. */
    if (typeof root.__scOpenSubSheet === 'function') root.__scOpenSubSheet('subtitles');
    else if (typeof root.__scOpenSheet === 'function') root.__scOpenSheet();
  });
  stage.append(topbar.bar);

  stage.append(buildStageCorners(ctx, () => {
    if (typeof root.__scOpenSheet === 'function') root.__scOpenSheet();
  }), buildHomeBar());
  root.append(stage);

  /* Chrome auto-hide, same contract as the mock stage - but the scrims and
     the title card fade with it, so idle hands get the full frame (P1). */
  let idleTimer = 0;
  const IDLE_MS = 2600;
  /* r260: a starve window is not stillness - the chrome narrates missing bytes,
     so folding it would mute the only honest voice on screen. Defer the fold
     while the window is open and re-arm the full countdown behind it. */
  const fold = () => {
    if (root.dataset.starve === '1') {
      idleTimer = setTimeout(fold, IDLE_MS);
      return;
    }
    root.dataset.idle = '1';
  };
  const wake = () => {
    root.dataset.idle = '0';
    clearTimeout(idleTimer);
    idleTimer = setTimeout(fold, IDLE_MS);
  };
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'focusin']) {
    root.addEventListener(ev, wake, { passive: true });
  }
  wake();

  /* r223: the keyboard layer was never missing - it was unsignposted. Fine
     pointers get one honest sentence on first arrival so the keys have a front
     door; the flag keeps it from repeating, and touch never pays for keys it
     cannot press. Hub tier only, and mounted synchronously: the note belongs
     to arrival, not to whichever playback fetch happens to finish last. */
  if (window.matchMedia
    && window.matchMedia('(hover: hover) and (pointer: fine)').matches
    && !localStorage.getItem('scenix.player.keys.hint')) {
    localStorage.setItem('scenix.player.keys.hint', '1');
    ctx.toast('Keys are live here',
      'Space play or pause, arrows ten seconds, m mute, f full screen, Esc back.',
      'neutral');
  }

  let teardownExtra = null;
  root.__scCleanup = () => {
    clearTimeout(idleTimer);
    if (teardownExtra) teardownExtra();
  };
  wireHubPlayback(ctx, id, {
    root, video, stage, glyph: titleEl, titleMeta, statusText, stateChip, note, retireNote, seat, audioRow,
    /* r206: the chrome-idle owner lives above; the async half borrows it.
       One wake, one timer - the wiring never grows its own copy. */
    wake,
    /* r324: subsBtn joins this literal because the wake loop below (search
       "for (const b of [r.playBtn") reads r.subsBtn - and this object IS the
       only place those references come from. It was missing since the r317
       line landed, so every seated hub playback threw here and everything
       under the loop - fact chips, control listeners, the progress heartbeat -
       never bound on the live path; proofs missed it because unhandled
       rejections print one console line and paint nothing. One owner of "what
       the async half may touch": this literal. */
    seek, posEl, durEl, buffered, scrubWrap, playBtn, backBtn, fwdBtn, muteBtn, fsBtn, gearBtn, factEl,
    subsBtn,
    cluster,
    controls,
  }, (fn) => { teardownExtra = fn; }, epOpts);
  return root;
}

/* r307 ownership ruling: browser-local resume has ONE ruleset owner now - the p81 port at
   packages/core/progress.js - reached through the storage seam at ../local-progress.js. That module
   owns the persisted shape ({profileId: {identity: entry}} under 'scenix.progress.v2'), the one-time
   migration off the old global identity->{ms,ts} map, and the flush discipline. This screen keeps
   only the resume POLICY below plus thin delegates that carry the booted profile on every call.
   The wave-14 comment that used to sit here claimed "no profile semantics"; that absence WAS the
   leak - Ruhi resuming a title got Aarav's position because the map had no profile dimension. */
/* The two resume rules, owned here once. A saved point under RESUME_MIN_MS is
   noise and starts clean; a saved point sitting within RESUME_TAIL_MS of the
   end is a finish line, not a resume point. Both tiers defer: the hub path
   compares against the negotiated copy length, the fixture path against its
   own durationSec. One rule set, owned by the arithmetic alone. */
const RESUME_MIN_MS = 5000;
const RESUME_TAIL_MS = 10000;
/* A null profile means nobody booted yet (gate wall, private-mode edge): reads answer "clean
   start" and writes stay no-ops instead of guessing a namespace. */
const pidOf = (ctx) => (ctx && ctx.profile && ctx.profile.id) || null;
function readProgress(profileId, identity) {
  return localProgress.seedFor(profileId, identity);
}
function writeProgress(profileId, identity, ms) {
  localProgress.remember(profileId, identity, ms);
}
function dropProgress(profileId, identity) {
  localProgress.forget(profileId, identity);
}

/* The async half: negotiate the copy, seat it in the <video>, and bind every
   control to the real element. Runs after the stage is already on screen, so
   the negotiating line shows while the hub thinks. */
async function wireHubPlayback(ctx, id, r, onTeardown, epOpts = null) {
  /* Wave 14: browser-local resume, hub mode only. The remux copy is a
     sequential stream: seekable stays [0,0] and the element duration lies
     mid-stream, so an element-side currentTime seek can never land. The saved
     point therefore rides in the play POST as positionMs - the hub starts the
     copy there and the element timeline starts with it. The mock screen keeps
     its wave-8 position behavior by contract; two progress models must not
     fight over the same card. */
  /* r246: an episode seat carries its own resume key. The show identity alone
     would let episode 2 inherit episode 1's watched point; the suffix keeps
     every episode's position independent while a bare-show URL keeps using the
     unsuffixed key. One rule, owned here. */
  const savedKey = epOpts ? `${id}:${epOpts.season}-${epOpts.number}` : id;
  const baseOpts = epOpts ? { season: epOpts.season, episode: epOpts.number } : {};
  const savedSeedMs = readProgress(pidOf(ctx), savedKey);
  let savedMs = savedSeedMs && savedSeedMs > RESUME_MIN_MS ? savedSeedMs : 0;
  /* r309: the warming loop reports its own breaths. The wire module owns every
     wait (p81 numbers); this screen only paints them - one honest line per
     round - so a cold swarm reads as a visible wait and never as a hang. */
  const warmLine = (attempt) => {
    sayStatus(r.statusText, `Warming this copy - round ${attempt}. The engine is still reading peers for it.`);
  };
  /* r324: a refusal is a moment, not a sentence. The negotiation below sits in
     a loop whose ONLY re-entry is the card's Try again door: every other path
     either seats (break, wire binds exactly once downstream) or refuses forever
     (return). The resume seed is read once outside the loop - a retry asks for
     the same saved point, minus a tail the first answer already consumed. */
  const retryQueue = { wake: null };
  /* r324: the refusal card is painted with replaceChildren - it takes the WHOLE
     stage with it, <video> included. A one-shot refusal never noticed because
     nobody ever seated onto a dead canvas; a retry does, and would attach src
     to a detached element forever. So the first refusal banks the original
     children, and the seat path hands them back before anything binds. Same
     nodes, same listeners - a restoration, not a rebuild. */
  let stageNodes = null;
  /* r246: the series shelf, once the meta answer lands. index -1 means the URL
     named an episode the list does not carry; the chrome then stays quiet and
     the seated copy stands alone rather than lying about its place. Declared
     here (outside the retry loop) because the shelf wiring far below keeps
     reading it long after the seat lands. */
  let epState = null;
  let target = null;
  for (;;) {
    target = await ctx.hubSource.playIdentity(id, { positionMs: savedMs, ...baseOpts, onAttempt: warmLine });
    if (target && !target.refusal && savedMs > 0) {
      const durMs =
        typeof target.durationMs === 'number' && target.durationMs > 0 ? target.durationMs : 0;
      if (durMs > 0 && savedMs >= durMs - RESUME_TAIL_MS) {
        /* The saved point sits at the tail of the copy: drop it, ask the start. */
        dropProgress(pidOf(ctx), savedKey);
        savedMs = 0;
        target = await ctx.hubSource.playIdentity(id, { positionMs: 0, ...baseOpts });
      }
    }
    if (!target || target.refusal !== undefined) {
      /* Refusal or silence: its own honest card, never the mock-miss note. */
      const structural = !!target && (target.refusal === 401 || target.refusal === 403);
      if (!stageNodes) stageNodes = Array.from(r.root.children);
      r.root.replaceChildren(
        hubRefusalCard(
          ctx, id, (target && target.refusal) || 0, epOpts, target || null,
          structural ? null : () => { if (retryQueue.wake) retryQueue.wake(); },
        ),
      );
      if (structural) return;
      await new Promise((res) => { retryQueue.wake = res; });
      retryQueue.wake = null;
      continue;
    }
    break;
  }
  /* r324: a seat reached after any refusal gets its canvas back first. Fresh
     plays skip this entirely - stageNodes stays null and the DOM is untouched. */
  if (stageNodes) {
    r.root.replaceChildren(...stageNodes);
    stageNodes = null;
  }
  /* Wave 15 addendum: silent-src first-frame watch. The box can answer a play
     POST with 200 and then serve zero bytes to ffmpeg (hub log: "the engine
     served nothing in 25000ms"); the element then sits at readyState 0 with
     no error and no stall, leaving a stale line over a black stage forever.
     Arm a watch whenever a src is attached; if no picture arrives within 25s,
     one honest warn line. Any sign of life - metadata, first frame, stall
     line, error, end - clears it. Never auto re-opens: one line, then the
     hand decides. */
  let firstFrameWatch = 0;
  let silentLineUntil = 0;
  const SILENT_TEXT =
    'The engine has not sent picture yet - it is still walking to this copy.';
  /* r175: a dead copy gets one narration owner too. The engine can queue a
     timeupdate right after its error event, and the plain playing line would
     clobber the failure story - "Playing the hub copy." painted over a src
     that never decoded once. video.error self-clears on the next load(), so
     this branch dies with the failure and needs no flag of its own. */
  const FAILED_LINE =
    'The hub handed back a copy this browser cannot play - the honest card fronts the stage.';
  const silentLineActive = () =>
    silentLineUntil > 0 && Date.now() < silentLineUntil && !firstFrame;
  function fireSilentLine() {
    if (firstFrame) return;
    silentLineUntil = Date.now() + 20000;
    sayStatus(r.statusText, SILENT_TEXT);
  }
  function armFirstFrameWatch() {
    clearFirstFrameWatch();
    firstFrameWatch = setTimeout(() => {
      firstFrameWatch = 0;
      fireSilentLine();
    }, 25000);
  }
  const clearFirstFrameWatch = () => {
    clearTimeout(firstFrameWatch);
    firstFrameWatch = 0;
  };
  /* Test hook for the wave 15 proof (lead addendum): proof evals simulate a
     silent engine and shorten the window so the honest line path is proven
     without waiting for a real silence. Production code never calls it;
     teardown removes it with the screen. */
  ctx.__firstFrameWatch = {
    armed: () => firstFrameWatch !== 0,
    firstFrame: () => firstFrame,
    arm: (ms) => {
      clearTimeout(firstFrameWatch);
      firstFrameWatch = setTimeout(() => {
        firstFrameWatch = 0;
        fireSilentLine();
      }, ms > 0 ? ms : 25000);
    },
    simulateSilent: () => {
      firstFrame = false;
    },
    fire: fireSilentLine,
  };

  r.video.src = ctx.hubSource.streamUrl(target);
  r.video.preload = 'auto';
  armFirstFrameWatch();

  /* Sheet L595 blurred bed on the phone tier: the play answer carries no art,
     so ask meta once, fire-and-forget - the bed is decoration over black and
     a missed fetch leaves the frame honest rather than blocking the seat. */
  if (typeof ctx.hubSource.meta === 'function') {
    ctx.hubSource.meta(id).then((j) => {
      const u = j && (j.backdrop || j.poster);
      /* r246 root fix: this callback referenced a bare `stage` that does not
         exist in this scope - the ReferenceError died silently in the catch
         below and took the whole meta answer with it (bed never fed, and once
         the shelf landed, no episode chrome either). r.stage is the one stage. */
      if (u) r.stage.style.setProperty('--sc-bed', bedVar(u));
      /* The watching stack names the film, never the identity string. */
      const name = j && (j.name || j.title);
      if (name && r.glyph.textContent === id) r.glyph.textContent = name;
      /* r246: the same answer carries the series shelf. Two or more episodes
         unlock the episode chrome: title-card line, next pill, sheet group.
         A bare show URL assumes the hub seats the head of the list - for a
         fresh show the first playable copy is its first episode in practice. */
      const list = wireEpisodes(j && j.episodes);
      if (list.length > 1) {
        let index = -1;
        if (epOpts) {
          index = list.findIndex(
            (e) => e.season === epOpts.season && e.number === epOpts.number,
          );
        }
        if (index < 0 && !epOpts) index = 0;
        epState = { list, index };
        paintEpisodeChrome();
      }
    }).catch((err) => {
      /* Loud in the console on purpose: r246 lost a whole meta answer to a
         ReferenceError buried in this catch. The stage keeps its dark bed and
         the picture stands alone - but the console now says why. */
      console.warn('player meta feed failed:', (err && err.message) || err);
    });
  }
  /* r246: one painter for every episode surface the meta answer unlocks. It
     runs once when the shelf lands; the settings sheet reads epState when it
     opens and the ended handler reads it when the clip finishes. */
  const paintEpisodeChrome = () => {
    if (!epState) return;
    const { list, index } = epState;
    const cur = index >= 0 ? list[index] : null;
    const next = index >= 0 && index < list.length - 1 ? list[index + 1] : null;
    if (cur) {
      r.titleMeta.textContent = epLine(cur);
      r.seat(`Episode ${index + 1} of ${list.length} - the shelf URL reseats this copy.`);
    }
    if (next) {
      r.cluster.nextPill.hidden = false;
      r.cluster.nextPill.onclick = () => ctx.navigate(epUrl(id, next));
    } else {
      r.cluster.nextPill.hidden = true;
      r.cluster.nextPill.onclick = null;
    }
  };
  /* The play answer knows the film too: seat the friendly name at once so the
     top row never shows a raw identity even while meta is still walking. */
  if (target && target.title) r.glyph.textContent = target.title;

  /* Wave 14.1: the hub seeks the copy with ffmpeg -ss on the INPUT, so the
     element timeline is 0-based relative to the resume offset while the media
     runs from the saved point. The offset rides in the remux URL's start=
     parameter (the hub sets it only when it honoured positionMs), so every
     clock, save and gate reads media time = element time + offset. A hub
     resume-fallback re-press without offset leaves start absent and the
     offset stays 0 - the numbers then agree on their own. */
  const offsetFromSrc = (src) => {
    const m = String(src || '').match(/[?&]start=(\d+)/);
    return m ? Number(m[1]) / 1000 : 0;
  };
  /* Wave 15: the offset is mutable - every re-open swaps in a fresh stream
     whose start= param re-seats the offset. */
  let offsetSec = offsetFromSrc(r.video.src);
  const mediaPos = () => r.video.currentTime + offsetSec;

  /* Lead-verified gotcha: the remux stream reports a tiny element duration
     mid-stream (11s for a 2.2h film). The hub's durationMs is the honest
     span until the element itself agrees - readyState >= 1 and over 100s -
     so the seek bar and the nudges never clamp to a phantom 11 seconds. */
  let hubSpanSec =
    typeof target.durationMs === 'number' && target.durationMs > 0
      ? target.durationMs / 1000
      : 0;
  let spanSec = hubSpanSec;
  const span = () => {
    const d = r.video.duration;
    if (r.video.readyState >= 1 && isFinite(d) && d > 100) spanSec = d;
    return spanSec;
  };

  /* One honest line for the resume; the normal playing line takes over once
     the resumed frame has run for a beat. The hold is content-time: it lives
     until the clock passes the saved point by twelve seconds, capped by a
     wall clock so a stalled copy cannot pin the line forever. A stall or an
     error still overrides it - buffer truth beats position truth. */
  let resumeLineUntil = 0;
  let lastSaveAt = 0;
  let resumeText = '';
  const resumeCtGate = savedMs > 0 ? savedMs / 1000 + 30 : 0;
  const resumeLineActive = () =>
    resumeLineUntil > 0 &&
    Date.now() < resumeLineUntil &&
    mediaPos() < resumeCtGate;
  if (savedMs > 0) {
    resumeText =
      `Picking up where you left off at ${clock(Math.floor(savedMs / 1000))}.`;
    sayStatus(r.statusText, resumeText);
    r.note('Resume is local to this browser - the saved point never leaves the device.');
    resumeLineUntil = Date.now() + 45000;
    armCalm(r.root);
  }

  const fileName = target.probe && target.probe.fileName;
  if (fileName) {
    r.glyph.textContent = fileName;
    /* r319: calm playback hides the facts row once healthy, so the meta line
       must not point "below" at a row that is already fading out. */
    r.titleMeta.textContent = 'The hub copy is seated.';
  }
  /* r317: subsBtn belongs here too. The corner door used to open the same
     sheet as the gear, so its staying disabled was invisible; now it is the
     Subtitles door itself and must wake with the rest of the cluster. */
  for (const b of [r.playBtn, r.backBtn, r.fwdBtn, r.muteBtn, r.subsBtn, r.seek]) {
    b.disabled = false;
  }
  /* r319: seating is the one moment the narration owes a first read - the
     grace window opens here so the seat line and codec facts get seen once. */
  armCalm(r.root);

  /* Audio mix and subtitle facts: the selected seat only. Wave 15 adds the
     audio-track chips; subtitle rendering stays out and the line says so. */
  let currentTracks = Array.isArray(target.audioTracks) ? target.audioTracks : [];
  let selectedAudioId = target.selectedAudio || null;
  const sel = currentTracks.find((t) => t && t.id === target.selectedAudio)
    || currentTracks.find((t) => t && t.default)
    || null;
  if (!selectedAudioId && sel && sel.id) selectedAudioId = sel.id;
  /* r220: the quality pick rides the same contract as the audio pick - one
     variable owned here, moved only when a fresh seat actually lands. The
     seat answers name the applied band and the ladder it serves. */
  let selectedQuality = (target.quality && target.quality.applied) || 'auto';
  const mix = target.audioMix && typeof target.audioMix === 'object' ? target.audioMix : null;
  const lang = (mix && (mix.languageName || mix.language)) || (sel && sel.language) || '';
  const trackTitle = sel && sel.title ? sel.title : '';
  let fact = lang
    ? `Audio: ${lang}${trackTitle ? ` - ${trackTitle}` : ''}.`
    : 'Audio: the hub copy carried no audio mix facts.';
  const subs = Array.isArray(target.subtitleTracks) ? target.subtitleTracks : [];
  if (subs.length) {
    fact += ` ${subs.length} subtitle tracks on this copy - the gear sheet lists them live.`;
  }
  r.factEl.textContent = fact;
  if (!savedMs) r.note('No saved point for this copy - the hub seat starts at zero.');
  r.seat(`Seat: ${fileName || id} - negotiated by the hub.`);

  /* r212 P6 hub tier: the seat answer may carry the two episode-rail facts the
     fixture catalog used to own - an intro window for the Skip Intro door and a
     next-copy identity for the next-up card. Absent facts leave the doors out
     entirely; nothing here invents a window or an episode. */
  const introWin = target.intro && Number.isFinite(target.intro.start) && Number.isFinite(target.intro.end)
    ? target.intro
    : null;
  let introSkipped = false;
  let skipDoor = null;
  if (introWin) {
    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.className = 'sc-player__skip';
    skipBtn.textContent = 'Skip Intro';
    skipBtn.hidden = true;
    skipBtn.addEventListener('click', () => {
      introSkipped = true;
      skipBtn.hidden = true;
      aimAt(Math.round((introWin.end + 0.5) * 1000));
      r.seat(`Skipped the intro - landed at ${clock(Math.floor(introWin.end + 0.5))}, the story moves on.`);
    });
    r.controls.append(skipBtn);
    skipDoor = {
      btn: skipBtn,
      update: (t) => {
        skipBtn.hidden = introSkipped || !(t >= introWin.start - 0.5 && t <= introWin.end);
      },
    };
  }
  const nextHubCard = buildNextUpCard();
  r.stage.append(nextHubCard.el);

  /* Wave 15: honest seek = hub re-open. The remux copy is sequential and
     unseekable, so writing video.currentTime never lands; p81 solved this
     years ago by asking the hub to re-open the copy at the aimed point. One
     generation counter supersedes any in-flight re-open, and a drag queues a
     single re-open on a trailing timer so a walking hand costs one walk. */
  let reOpenGen = 0;
  let reOpenTimer = 0;
  let reOpenBusy = false;
  let lastIssuedMs = -1;
  let pendingSeekMs = 0;
  /* r211: a dragged bar ending at zero must commit like any other aim, but a
     bare 0 also arrives whenever nothing ever moved the bar. This sentinel is
     the one fact separating the two, owned here next to pendingSeekMs. */
  let seekTouched = false;
  let reOpenWalking = false;
  let reOpenText = '';
  let reseatMs = 0;
  let reseatLineUntil = 0;
  let reseatLabel = '';
  const reseatLineActive = () =>
    reseatLineUntil > 0 &&
    Date.now() < reseatLineUntil &&
    mediaPos() < reseatMs / 1000 + 30;
  /* One voice for every narrative line: the re-open walk outranks resume and
     playing so a walking copy never claims it has already landed. Stall and
     error lines still override everything - buffer truth beats position
     truth. */
  const lineFor = () => {
    /* Failure outranks the walk and the resume alike: a src that never decoded
       narrates itself until a retry clears video.error (see FAILED_LINE). */
    if (r.video.error) return FAILED_LINE;
    if (reOpenWalking) return reOpenText;
    /* Silence outranks resume: with no picture at all, "picking up where you
       left off" would be a promise the stage cannot keep yet. */
    if (silentLineActive()) return SILENT_TEXT;
    if (resumeLineActive()) return resumeText;
    if (reseatLineActive()) {
      return `Re-seated at ${clock(Math.floor(reseatMs / 1000))}.`;
    }
    return 'Playing the hub copy.';
  };
  const audioLabelFor = (tid) => {
    const tr = currentTracks.find((x) => x && x.id === tid);
    return (tr && (tr.label || tr.languageName || tr.language || tr.title)) || '';
  };
  /* Chips only when there is a choice: one track means no selector row at
     all. A tap re-opens the copy on the picked track at the current point,
     the p81 setAudio move. */
  const paintAudioChips = () => {
    r.audioRow.replaceChildren();
    if (!Array.isArray(currentTracks) || currentTracks.length <= 1) {
      r.audioRow.hidden = true;
      return;
    }
    r.audioRow.hidden = false;
    for (const tr of currentTracks) {
      if (!tr || !tr.id) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sc-player__chip';
      chip.textContent = tr.label || tr.languageName || tr.language || tr.title || tr.id;
      chip.setAttribute('aria-pressed', tr.id === selectedAudioId ? 'true' : 'false');
      chip.addEventListener('click', () => {
        if (tr.id === selectedAudioId) return;
        void reOpen(Math.round(mediaPos() * 1000), { audio: tr.id });
      });
      r.audioRow.append(chip);
    }
  };
  paintAudioChips();

  /* r219: caption layer on this tier's stage; the sheet chip row and the
     seeded default below are its only two doors. */
  const cues = attachCueLayer(r.stage);
  let subSeeded = false;

  /* P7/r317: the settings menu. Netflix shape, not one combined sheet: the
     gear opens a menu whose rows are separate destinations (Episodes, Audio,
     Subtitles, Stream quality, Playback speed, Other copies), and each destination opens a
     sheet carrying only its own controls, with a Back door home. The five
     builders below are the one owner of each group's content; the menu only
     names them and shows the live value, so a group cannot be edited in two
     places. Sheets are built lazily on open and repainted each time, so the
     tracks they show are the tracks the hub last answered with. */
  const sheet = document.createElement('sc-modal');
  r.root.append(sheet);
  /* sheetGroup itself lives at module level now (r168): the fixture tier's
     sheet builds the same silhouette over its own facts. */
  /* r246: the episode shelf rides the same sheet silhouette. Chips carry the
     shared epLine vocabulary; picking one navigates - the URL is the door,
     so back, share and resume all agree on which episode is live. */
  const episodesGroup = () => {
    if (!epState || epState.list.length <= 1) return null;
    const epChips = [];
    epState.list.forEach((ep, i) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sc-player__chip';
      chip.textContent = epLine(ep);
      chip.setAttribute('aria-pressed', String(i === epState.index));
      chip.addEventListener('click', () => {
        sheet.close();
        if (i !== epState.index) ctx.navigate(epUrl(id, ep));
      });
      epChips.push(chip);
    });
    return sheetGroup(
      'Episodes',
      epChips,
      '',
      `${epState.list.length} episodes catalogued - picking one re-negotiates the copy from the top.`,
    );
  };
  const trackLabel = (tr) => tr.label || tr.languageName || tr.language || tr.title || tr.id;
  const audioGroup = () => {
    const audioChips = [];
    for (const tr of currentTracks) {
      if (!tr || !tr.id) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sc-player__chip';
      chip.textContent = trackLabel(tr);
      chip.setAttribute('aria-pressed', tr.id === selectedAudioId ? 'true' : 'false');
      chip.addEventListener('click', () => {
        if (tr.id === selectedAudioId) return;
        sheet.close();
        void reOpen(Math.round(mediaPos() * 1000), { audio: tr.id });
      });
      audioChips.push(chip);
    }
    return sheetGroup(
      'Audio',
      audioChips,
      currentTracks.length <= 1
        ? 'This copy carries one audio track - nothing to switch.'
        : 'No audio facts yet - the hub answer has not landed.',
    );
  };
  const subtitlesGroup = () => {
    const subList = Array.isArray(target.subtitleTracks) ? target.subtitleTracks : [];
    if (subList.length) {
      const subChips = [];
      const mkSubChip = (key, label) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'sc-player__chip';
        chip.textContent = label;
        chip.setAttribute('aria-pressed', String(cues.lang === key));
        chip.addEventListener('click', () => {
          if (cues.lang === key) return;
          cues.setLang(key);
          /* r325: a real pick rides its own VTT - fetch it now so the very next
             tick paints actual lines instead of pool fiction. Off keeps whatever
             was loaded for when the viewer comes back. A failed fetch says so on
             the seat line and hands the layer back to the pools. */
          if (key !== 'off') {
            const tr = subList.find((x) => cueKeyOf(x) === key);
            if (tr && tr.url) {
              cues.loadTrack(tr).then((ok) => {
                if (!ok) r.seat(`Subtitles for ${tr.label || tr.title || tr.language} could not be fetched - the picture plays on.`);
              });
            }
          }
          /* r325: a pick repaints the frozen frame at once - timeupdate can
             stay silent through a whole stall hold, and waiting for it would
             leave the old language sitting over the current moment. */
          cues.paint(mediaPos());
          ctx.savePrefs({ ...ctx.prefs, subLang: key });
          sheet.close();
        });
        subChips.push(chip);
      };
      mkSubChip('off', 'Off');
      /* r325: hub tracks name themselves in .title ("French (Canadien) (SDH)");
         the old label-first chain found none of those keys and collapsed every
         live chip onto the bare word 'Track'. Title leads now so same-language
         variants stay tellable apart; audio keeps trackLabel's compact voice -
         two owners, two vocabularies, each named here. */
      for (const t of subList) {
        mkSubChip(cueKeyOf(t), t.title || t.label || t.languageName || t.language || 'Track');
      }
      return sheetGroup('Subtitles', subChips, '');
    }
    return sheetGroup('Subtitles', [], 'This copy carries no subtitle tracks.');
  };
  /* r220: the quality group mirrors the fixture tier's picker over the hub
     contract - Auto plus every band the seat says it serves. A pick walks a
     fresh negotiation at the current point, exactly like an audio swap. */
  const qualityGroup = () => {
    const qFacts = target.quality && typeof target.quality === 'object' ? target.quality : null;
    const qOffered = Array.isArray(qFacts && qFacts.offered)
      ? qFacts.offered.filter((b) => typeof b === 'string' && b)
      : [];
    if (qOffered.length) {
      const qChips = [];
      const mkQChip = (key, label) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'sc-player__chip';
        chip.textContent = label;
        chip.setAttribute('aria-pressed', String(selectedQuality === key));
        chip.addEventListener('click', () => {
          if (selectedQuality === key) return;
          sheet.close();
          void reOpen(Math.round(mediaPos() * 1000), { quality: key });
        });
        qChips.push(chip);
      };
      mkQChip('auto', 'Auto');
      for (const b of qOffered) if (b !== 'auto') mkQChip(b, b);
      return sheetGroup(
        'Stream quality',
        qChips,
        null,
        'Auto seats the best band this device can carry.',
      );
    }
    return sheetGroup('Stream quality', [], 'This hub answer carries no quality facts.');
  };
  /* r321: playback speed - the one player control from v1 (its screens/player.js
     setSpeed segmented row) that never crossed over. Chips carry a live value:
     picking one writes playbackRate straight onto the seated copy - no hub
     negotiation, no re-open - and the loadeddata hook below re-asserts the
     chosen pace across every copy swap and autoplay-next hand-off. Saved into
     prefs beside subLang so the next session opens at the same pace. The
     fixture tier deliberately stays out: its scripted stage has no media clock
     to bend yet, and a fake 0.5x over a wall clock would narrate a lie. */
  const SPEED_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  let speedSel = Number(ctx.prefs && ctx.prefs.speed) || 1;
  if (!SPEED_RATES.includes(speedSel)) speedSel = 1;
  const speedGroup = () => {
    const speedChips = [];
    const mkSpeedChip = (x) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sc-player__chip';
      chip.textContent = `${x}x`;
      chip.setAttribute('aria-pressed', String(speedSel === x));
      chip.addEventListener('click', () => {
        if (speedSel === x) return;
        speedSel = x;
        r.video.playbackRate = x;
        ctx.savePrefs({ ...ctx.prefs, speed: x });
        sheet.close();
      });
      speedChips.push(chip);
    };
    for (const x of SPEED_RATES) mkSpeedChip(x);
    return sheetGroup(
      'Playback speed',
      speedChips,
      null,
      'Speed applies to the seated copy right away and follows it through any re-open.',
    );
  };
  /* r315: the hub answer already carries the copies it ranked below this
     seat (alternatives, best first) - until now no UI read them. Each row
     states the facts the hub measured (resolution, peers, measured sound
     languages) and names a mislabelled copy honestly instead of hiding it;
     picking one re-seats through the same reOpen door as a track swap,
     naming the copy by id/label/provider the way p81's switchSource does.
     A row without an id and a label cannot be addressed, so it stays out. */
  const copiesGroup = () => {
    const altList = Array.isArray(target.alternatives) ? target.alternatives : [];
    const altRows = [];
    for (const alt of altList.slice(0, 8)) {
      if (!alt || typeof alt !== 'object') continue;
      if (!(typeof alt.id === 'string' && alt.id) && !(typeof alt.label === 'string' && alt.label)) continue;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sc-player__copyrow';
      const head = document.createElement('span');
      head.className = 'sc-player__copyrow-head';
      head.textContent = alt.label || alt.id;
      row.append(head);
      const facts = [
        alt.resolution || alt.band || alt.gradeName || null,
        alt.peers != null ? `${alt.peers} peers` : 'peers unknown',
        Array.isArray(alt.audioLanguages) && alt.audioLanguages.length
          ? `sound: ${alt.audioLanguages.join(', ')}`
          : null,
        alt.mislabeled ? 'name may not match the title' : null,
        alt.provider || null,
      ].filter(Boolean).join(' · ');
      if (facts) {
        const sub = document.createElement('span');
        sub.className = 'sc-player__copyrow-facts';
        sub.textContent = facts;
        row.append(sub);
      }
      row.addEventListener('click', () => {
        sheet.close();
        void reOpen(Math.round(mediaPos() * 1000), {
          source: { id: alt.id, label: alt.label, provider: alt.provider },
        });
      });
      altRows.push(row);
    }
    return sheetGroup(
      'Other copies',
      altRows,
      'The hub offered no other copies for this title.',
      'Picking a copy re-opens the title from that copy at your current point.',
    );
  };
  /* The menu registry: one entry per destination, each naming its builder and
     a value reader that says what is on right now. Episodes joins only when
     the title actually carries more than one. */
  const sheetEntries = () => {
    const entries = [];
    if (epState && epState.list.length > 1) {
      entries.push({
        key: 'episodes',
        label: 'Episodes',
        value: () => (epState.list[epState.index] ? epLine(epState.list[epState.index]) : ''),
        build: episodesGroup,
      });
    }
    entries.push({
      key: 'audio',
      label: 'Audio',
      value: () => {
        const tr = currentTracks.find((t) => t && t.id === selectedAudioId);
        return tr ? trackLabel(tr) : 'Default';
      },
      build: audioGroup,
    });
    entries.push({
      key: 'subtitles',
      label: 'Subtitles',
      value: () => {
        if (!cues.lang || cues.lang === 'off') return 'Off';
        const t = (Array.isArray(target.subtitleTracks) ? target.subtitleTracks : [])
          .find((x) => cueKeyOf(x) === cues.lang);
        return t ? (t.label || t.languageName || 'Track') : 'Off';
      },
      build: subtitlesGroup,
    });
    entries.push({
      key: 'quality',
      label: 'Stream quality',
      value: () => (!selectedQuality || selectedQuality === 'auto' ? 'Auto' : selectedQuality),
      build: qualityGroup,
    });
    entries.push({
      key: 'speed',
      label: 'Playback speed',
      value: () => (speedSel === 1 ? 'Normal' : `${speedSel}x`),
      build: speedGroup,
    });
    entries.push({
      key: 'copies',
      label: 'Other copies',
      value: () => {
        const n = Array.isArray(target.alternatives) ? target.alternatives.length : 0;
        return n ? `${n} offered` : 'None offered';
      },
      build: copiesGroup,
    });
    return entries;
  };
  const openSubSheet = (entry) => {
    const body = document.createElement('div');
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'sc-player__sheetback';
    back.textContent = '← Back';
    back.addEventListener('click', () => {
      sheet.close();
      openSheet();
    });
    const group = entry.build();
    body.append(back);
    if (group) body.append(group);
    sheet.open({ title: entry.label, body });
  };
  const openSubSheetByKey = (key) => {
    const entry = sheetEntries().find((e) => e.key === key);
    if (entry) openSubSheet(entry);
  };
  const openSheet = () => {
    const body = document.createElement('div');
    const list = document.createElement('div');
    list.className = 'sc-player__menulist';
    for (const entry of sheetEntries()) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sc-player__menurow';
      const name = document.createElement('span');
      name.textContent = entry.label;
      const value = document.createElement('span');
      value.className = 'sc-player__menurow-value';
      value.textContent = entry.value();
      row.append(name, value);
      row.addEventListener('click', () => {
        sheet.close();
        openSubSheet(entry);
      });
      list.append(row);
    }
    body.append(list);
    sheet.open({ title: 'Playback settings', body });
  };
  r.gearBtn.addEventListener('click', openSheet);
  /* The corner more-stop opens the same menu the gear opens - one owner for
     playback settings, two doors into it. */
  r.root.__scOpenSheet = openSheet;
  r.root.__scOpenSubSheet = openSubSheetByKey;

  let stallTimer = 0;
  let firstFrame = false;
  const clearStall = () => { clearTimeout(stallTimer); stallTimer = 0; };
  /* r248 owner of the starve window: while bytes are missing the narrative
     voice belongs to onStarve/stallTimer alone. Chromium emits stray
     timeupdates a quarter-second into a stall with currentTime unmoved, and
     an unguarded handler shouted Playing over a frozen frame. Every exit
     (playing, ended, error) lowers this flag; nothing else may. */
  let starving = false;
  /* r249: the starve window has two voices and both names live here so every
     writer asks the window which one is true instead of guessing. stalled
     flips only when the 3s timer escalates; playing, ended and error drop it
     together with starving. */
  let stalled = false;
  /* r260 owner of "the screen must not fold away mid-starve": every writer of
     starving/stalled goes through markStarve, which mirrors the window onto
     root.dataset.starve. Both idle-fold owners read that one key instead of
     growing their own copy of the flag - one truth, several readers. */
  const markStarve = () => {
    const open = starving || stalled;
    const was = r.root.dataset.starve === '1';
    r.root.dataset.starve = open ? '1' : '0';
    /* r260b: opening a window must also UN-fold an already-folded stage -
       the defer gate only stops a pending fold, it never revives a done one.
       Closing needs no door: the wake's own armed timer folds again 2.6s on. */
    if (open && !was) r.wake();
  };
  const BUFFER_LINE = 'Buffering the copy the hub handed over.';
  const STALL_LINE =
    'This copy is stalling - holding the frame while the hub keeps working.';
  /* r249 second seam: a seek parked at the clip end inside a starve can leave
     the engine at duration with almost nothing decoded and the network idle -
     the bytes past the gap will never walk in because there is no request
     left to make. Promising "the hub keeps working" there is the dishonest
     half of the stall line, so the end-park gets its own voice naming the
     exit the hand already has: play walks the copy from the top. */
  const END_LINE =
    'Parked at the end with frames still missing - play walks the copy from the top.';
  const parkedAtEnd = () => {
    const d = r.video.duration;
    return isFinite(d) && d > 0 && r.video.currentTime >= d - 0.3;
  };
  const starveVoice = () => {
    if (parkedAtEnd()) return END_LINE;
    return stalled ? STALL_LINE : BUFFER_LINE;
  };
  /* P2: the transport button carries drawn icons; the state lives in
     data-state and aria-label, never in swapped text nodes. */
  const setPlayIcon = (playing) => {
    r.cluster.setPlaying(playing);
  };
  /* The title card doubles as the identity glyph: once the picture lands the
     card stays (it names the title) and the meta line takes the live note. */
  const setStateWord = (word) => { r.stateChip.textContent = word; };
  const markPlaying = () => {
    clearFirstFrameWatch(); /* picture exists - the silent watch is done */
    if (!firstFrame) {
      firstFrame = true;
      r.titleMeta.textContent = 'Playing the hub copy.';
    }
    setPlayIcon(true);
    setStateWord('Playing');
  };
  const paintPos = () => {
    const d = span();
    if (d > 0) {
      /* r206: the bar keeps sub-second truth. Flooring max AND value made a
         4s copy render its Finished frame at 75% played (3 of 4) - the clocks
         still floor for reading, but the fill is the geometry and geometry
         must not quantise. Step stays 1 so drags snap to whole seconds. */
      r.seek.max = String(d);
      r.seek.value = String(Math.min(mediaPos(), d));
      r.posEl.textContent = clock(Math.floor(mediaPos()));
      r.durEl.textContent = clock(Math.floor(d));
      paintSeekFill(r.seek);
      paintBuffered();
      if (skipDoor) skipDoor.update(mediaPos());
    }
  };
  /* P4: the far edge the hub has actually sent - feeds the preview note only,
     never the band itself, which keeps video.buffered as its one owner. */
  let deliveredSec = 0;
  /* P4: the buffered underlay. The remux copy is sequential, so the element
     reports its buffered range from zero to the walked edge; the hub span
     scales it into the bar. One honest band, no invented progress. */
  const paintBuffered = () => {
    const d = span();
    let end = 0;
    try {
      const b = r.video.buffered;
      for (let i = 0; i < b.length; i += 1) {
        if (b.start(i) <= r.video.currentTime && b.end(i) > end) end = b.end(i);
      }
    } catch { /* no buffered facts yet */ }
    const pct = d > 0 ? Math.min(100, (end / d) * 100) : 0;
    r.buffered.style.width = `${pct}%`;
    deliveredSec = end;
  };
  /* P4 preview: fine pointers get the pointer-following time bubble; the note
     speaks only when the hand points past the delivered band. */
  attachScrubPreview(r.scrubWrap, r.seek, (t) => {
    const d = span();
    return d > 0 && t > deliveredSec + 0.5
      ? 'Past the delivered band - the hub has not sent these bytes yet.'
      : '';
  });
  r.video.addEventListener('loadedmetadata', () => {
    clearFirstFrameWatch(); /* metadata is the engine talking */
    paintPos();
  });
  /* r325: a seek moves the requested clock at once, so the caption layer
     moves with it. 'seeked' never fires inside a stall hold - it waits for a
     decoded frame - but 'seeking' fires the instant the ask lands, and the
     stall rail already tells the viewer the picture is holding. The cue layer
     owns what was asked; the engine owns what it could decode. */
  r.video.addEventListener('seeking', () => {
    cues.paint(mediaPos());
  });
  r.video.addEventListener('loadedmetadata', () => {
    /* Phone stage: give the picture band its real aspect once metadata lands,
       so the black voids collapse. Desktop ignores it - inset:0 pins the box. */
    if (r.video.videoWidth > 0 && r.video.videoHeight > 0) {
      r.video.style.aspectRatio = `${r.video.videoWidth} / ${r.video.videoHeight}`;
    }
  });
  r.video.addEventListener('timeupdate', () => {
    /* Wave 15: one voice for the narrative line - the re-open walk, the
       resume line, then the plain playing line, in that order. Inside a
       starve window the Buffering/Stalled voice owns the rail; clocks,
       captions and the save throttle below keep walking regardless. */
    settleRecovery(); /* r255: runway-gated exit from the starve voice */
    if (!starving) {
      markPlaying();
      sayStatus(r.statusText, lineFor());
    }
    /* r319: one call site per tick keeps quiet playback honest - the predicate
       reads only truth this closure already owns (pause, starve, stall, grace). */
    paintCalm(r.root, {
      seated: true,
      paused: r.video.paused,
      starving,
      stalled,
      graceUntil: r.root.dataset.calmUntil,
    });
    paintPos();
    /* r219: caption seed - a saved default language paints from the first
       answer when the copy actually carries it; a live pick always wins. */
    if (!subSeeded && Array.isArray(target.subtitleTracks) && target.subtitleTracks.length) {
      subSeeded = true;
      const want = ctx.prefs && ctx.prefs.subLang;
      if (want && want !== 'off') {
        const hit = target.subtitleTracks.find((t) => cueKeyOf(t) === want);
        /* r325: the seeded language also seats its real track, exactly like a
           manual chip pick - same owner, same door. */
        if (hit) {
          cues.setLang(cueKeyOf(hit));
          if (hit.url) cues.loadTrack(hit);
        }
      }
    }
    cues.paint(mediaPos());
    /* Throttled save: at most one write per 5s of playback. */
    const now = Date.now();
    if (now - lastSaveAt >= 5000) {
      lastSaveAt = now;
      writeProgress(pidOf(ctx), savedKey, mediaPos() * 1000);
    }
  });
  /* The starve voice, one owner for "the engine needs bytes": 'waiting' fires
     when playback must pause for data, 'stalled' fires when the fetch itself
     goes quiet - same truth, so both wear this line and the 3s stall clock.
     r177 wired 'stalled': an unhandled stalled event left the chrome claiming
     Playing while the network sat silent. */
  const onStarve = () => {
    clearStall();
    starving = true;
    stalled = false;
    markStarve();
    setStateWord('Buffering');
    sayStatus(r.statusText, starveVoice());
    stallTimer = setTimeout(() => {
      clearFirstFrameWatch(); /* the stall line owns the truth now */
      setStateWord('Stalled');
      stalled = true;
      markStarve();
      sayStatus(r.statusText, starveVoice());
    }, 3000);
  };
  r.video.addEventListener('waiting', onStarve);
  r.video.addEventListener('stalled', onStarve);
  /* r255: recovery gets a runway gate, owned here alone. The r255 cadence trace
     on the honest throttled wire showed the chrome flip-flopping - one "Playing"
     sample at t+18.4 wedged between Buffering windows, then Buffering again -
     because every 'playing' event reinstated the voice while the contiguous
     head buffer held under a second of picture. A voice that oscillates per
     fetch cycle reads as noise; the fix holds the starve voice until the head
     runway covers RESUME_RUNWAY_S of picture, then settles once. The check rides
     timeupdate (silent inside a true starve, alive during playback) so no extra
     timer joins the runbook. Pause, ended and error still override unconditionally. */
  const RESUME_RUNWAY_S = 2;
  const headRunway = () => {
    const v = r.video;
    const t = v.currentTime;
    for (let i = 0; i < v.buffered.length; i += 1) {
      const s = v.buffered.start(i);
      const e = v.buffered.end(i);
      if (t >= s - 0.05 && t < e) return e - t;
    }
    let m = 0;
    for (let i = 0; i < v.buffered.length; i += 1) {
      const e = v.buffered.end(i);
      if (e > t) m = Math.max(m, e - t);
    }
    return m;
  };
  const settleRecovery = () => {
    if (!starving || r.video.paused) return;
    if (headRunway() < RESUME_RUNWAY_S) return; /* hold the starve voice */
    clearStall();
    starving = false;
    stalled = false;
    markStarve();
    markPlaying();
    armCalm(r.root); /* r319: recovery speaks again */
    if (resumeLineUntil > 0) {
      resumeLineUntil = Math.max(resumeLineUntil, Date.now() + 20000);
    }
    sayStatus(r.statusText, lineFor());
  };
  /* The buffered underlay breathes on every fetch advance, not only while
     playback walks: inside a starve window timeupdate is silent yet bytes
     still land, and a band frozen at the last walk under-reports what the
     hub already delivered. */
  r.video.addEventListener('progress', () => { paintBuffered(); });
  /* r187 first-frame crossfade owner: loadeddata is the moment a frame has
     actually decoded - earlier than 'playing', which autoplay policy can hold
     back for seconds. Flipping the seen class hands the reveal to CSS; adding
     it twice is a no-op, and teardown discards the element with the screen. */
  r.video.addEventListener('loadeddata', () => {
    r.video.classList.add('sc-player__video--seen');
    /* r321: engines may reset playbackRate on a new src load(); re-assert the
       stored pace so a copy swap or autoplay-next cannot silently drop back
       to Normal mid-evening. */
    try { r.video.playbackRate = speedSel; } catch { /* nothing seated yet */ }
  });
  r.video.addEventListener('playing', () => {
    /* r255: the voice change waits for the runway gate above; a brief play
     burst on a thin buffer must not out-vote the starve story yet. */
    settleRecovery();
    /* r332: frames walk - every line that described the wait or the held
     autoplay has finished its sentence and leaves the meta row with it. */
    r.retireNote('waiting');
    r.retireNote('held');
    r.retireNote('muted-run');
  });
  r.video.addEventListener('pause', () => {
    setPlayIcon(false);
    setStateWord('Paused');
    /* r319: a paused player owes the rail back - pausing is the hand asking
       for attention, not healthy silence. */
    paintCalm(r.root, {
      seated: true,
      paused: true,
      starving,
      stalled,
      graceUntil: r.root.dataset.calmUntil,
    });
  });
  /* r206 resume parity: the fixture tier persisted on pause and on teardown;
     the hub tier saved only inside its 5s walk tick, so pausing mid-copy or
     navigating away could discard up to five seconds of watched position.
     Same map, same rules - these two hooks are the hub side of that deal. */
  const saveNow = () => {
    const ms = Math.round(mediaPos() * 1000);
    if (ms > 0) writeProgress(pidOf(ctx), savedKey, ms);
  };
  r.video.addEventListener('pause', saveNow);
  r.video.addEventListener('ended', () => {
    clearStall();
    starving = false;
    stalled = false;
    markStarve();
    clearFirstFrameWatch();
    dropProgress(pidOf(ctx), savedKey);
    setPlayIcon(false);
    setStateWord('Finished');
    sayStatus(r.statusText, 'The copy reached its end.');
    /* timeupdate can stop a tick short of the true end; the Ended verdict
       pins the fill to the real finish so bar and word agree. */
    paintPos();
    /* r212 P6 hub tier: a seat answer carrying a next copy turns the silent
       end into the same visible door set the fixture tier offers. r246: when
       the series shelf is known the episode list outranks the copy's own next
       hint - the shelf URL keeps resume, back and share aligned on one episode. */
    const epiNext =
      epState && epState.index >= 0 && epState.index < epState.list.length - 1
        ? epState.list[epState.index + 1]
        : null;
    if (epiNext) {
      nextHubCard.open({
        lineText: `Up next: ${epLine(epiNext)}`,
        metaText: `Episode ${epState.index + 2} of ${epState.list.length} - the shelf URL reseats from the top.`,
        countFrom: 5,
        onTake: () => ctx.navigate(epUrl(id, epiNext)),
        onStay: () => r.seat('Stayed on the finished episode - the next one waits in the settings sheet.'),
      });
    } else if (target.next && typeof target.next.identity === 'string') {
      nextHubCard.open({
        lineText: `Up next on the hub: ${target.next.title || target.next.identity}`,
        metaText: `${Math.max(1, Math.round(target.next.durationMs / 60000))} min catalogued - the count re-seats from the top.`,
        countFrom: 5,
        onTake: () => { location.hash = `#/player/${encodeURIComponent(target.next.identity)}`; },
        onStay: () => r.seat('Stayed on the finished copy - the next episode waits in the catalog.'),
      });
    }
  });
  /* r314: copies that died under this seat, by infoHash. "Try again" used to
     reload the same hub address, re-seating the very copy that just died; the
     exclude knob the hub already honours (wired client-side in r313) now does
     the asking, and every further death adds its hash so the next press skips
     all of them. Empty when the seat carried no hash - then the old reload
     stays, because there is nothing honest to exclude. */
  const deadCopies = new Set();
  let reseatingDead = false;
  r.video.addEventListener('error', () => {
    clearStall();
    starving = false;
    stalled = false;
    markStarve();
    clearFirstFrameWatch();
    if (target && typeof target.infoHash === 'string' && target.infoHash) {
      deadCopies.add(target.infoHash);
    }
    sayStatus(r.statusText, FAILED_LINE);
    /* The chrome stays: this is a playback failure, not a missing title. The
       mock-library wording would be a lie on the hub path. r175: the panel
       docks as a centred dialog INSIDE the frame (.sc-empty--drop) instead of
       stacking under the 100dvh stage, which grew the document past the
       viewport and crept the site footer into an immersive player. A repeated
       failure replaces its own card, never stacks a second one. */
    r.root.querySelectorAll('.sc-empty--drop').forEach((n) => n.remove());
    const drop = notFound(ctx, id, {
      title: 'This copy will not play',
      note: deadCopies.size
        ? 'The hub handed back a copy this browser cannot play. Try again asks the hub for a different copy - the dead one stays excluded.'
        : 'The hub handed back a copy this browser cannot play. The chrome above stays honest - retry the bytes, or go back and pick another copy.',
      /* r312: the element died AFTER a 200, so the hub's measurements are the
         only explanation left on screen - quote them under the note. */
      evidence: target ? copyEvidenceRows(target) : [],
      action: {
        label: 'Try again',
        onPress: async () => {
          if (reseatingDead) return; /* one re-seat at a time */
          if (!deadCopies.size) {
            r.root.querySelectorAll('.sc-empty--drop').forEach((n) => n.remove());
            setStateWord('Warming');
            sayStatus(r.statusText, 'Reloading the copy from the hub address.');
            r.video.load();
            const p = r.video.play();
            if (p && p.catch) {
              p.catch(() => r.note('The browser held autoplay - the play button starts the copy.', 'held'));
            }
            return;
          }
          reseatingDead = true;
          setStateWord('Warming');
          sayStatus(r.statusText, 'Asking the hub for another copy - the dead one stays excluded.');
          const at = Math.max(0, Math.round(mediaPos() * 1000));
          let fresh = null;
          try {
            fresh = await ctx.hubSource.playIdentity(id, {
              positionMs: at,
              ...baseOpts,
              exclude: [...deadCopies],
            });
          } catch {
            fresh = null;
          }
          reseatingDead = false;
          if (!fresh || fresh.refusal !== undefined) {
            /* No other copy answered: reload the seated address once - the
               bytes may have recovered - and keep the story honest. */
            sayStatus(r.statusText, 'The hub had no other copy to seat - reloading the seated address.');
            r.video.load();
            const p = r.video.play();
            if (p && p.catch) {
              p.catch(() => r.note('The browser held autoplay - the play button starts the copy.', 'held'));
            }
            return;
          }
          target = fresh;
          hubSpanSec =
            typeof fresh.durationMs === 'number' && fresh.durationMs > 0
              ? fresh.durationMs / 1000
              : hubSpanSec;
          spanSec = hubSpanSec;
          r.video.src = ctx.hubSource.streamUrl(fresh);
          r.video.preload = 'auto';
          offsetSec = offsetFromSrc(r.video.src);
          reseatMs = at;
          r.root.querySelectorAll('.sc-empty--drop').forEach((n) => n.remove());
          armFirstFrameWatch();
          r.video.load();
          const p = r.video.play();
          if (p && p.catch) {
            p.catch(() => r.note('The browser held autoplay - the play button starts the copy.', 'held'));
          }
        },
      },
    });
    drop.classList.add('sc-empty--drop');
    r.root.append(drop);
  });

  const toggle = () => {
    if (r.video.paused) {
      /* r249 end-park exit: chromium rewinds from the top only after a genuine
         ended, and an end-park inside a starve never finishes - play() would
         sit on bytes past the gap forever. The hand asking for play is the
         moment to move the seat to zero ourselves; aimAt owns the move so the
         seat line, clock and verify all narrate it instead of going silent.
         readyState >= 2 at the end means frames decoded and ended is coming,
         so a healthy last-half-second pause keeps its place. */
      if (parkedAtEnd() && r.video.readyState < 2) aimAt(0);
      const p = r.video.play();
      if (p && p.catch) {
        p.catch(() => r.note('The browser held autoplay - the play button starts the copy.', 'held'));
      }
    } else {
      r.video.pause();
    }
  };
  r.playBtn.addEventListener('click', toggle);
  const nudge = (delta) => {
    const d = span();
    if (d <= 0) return;
    /* Wave 16.3: a nudge joins every other position aim on aimAt - the seated
       copy walks first, and only a stream that refuses the local move pays
       for a hub re-open. Cold sources with nothing seated stay on the walk. */
    const to = Math.min(d, Math.max(0, mediaPos() + delta));
    aimAt(Math.round(to * 1000));
  };
  r.backBtn.addEventListener('click', () => nudge(-10));
  r.fwdBtn.addEventListener('click', () => nudge(10));
  let muted = false;
  const setMuted = (v) => {
    muted = v;
    r.video.muted = v;
    r.cluster.setMuted(v);
    /* r332: the muted-run note advises unmute from the controls; the moment the
     hand follows that advice the line has said everything it knows. */
    if (!v) r.retireNote('muted-run');
  };
  r.muteBtn.addEventListener('click', () => setMuted(!muted));
  /* r208: the phone gesture layer hangs off doors that already exist - nudge
     for the double-tap seek, setMuted for the volume swipe's un-mute, wake for
     the ripple's feedback. The module gates to coarse pointers itself and hands
     back a no-op disposer on fine ones, so desktop keeps every door untouched. */
  const gestures = attachPlayerGestures({
    stage: r.stage, root: r.root, video: r.video, nudge, wake: r.wake, ctx,
    isMuted: () => muted,
    setMuted,
  });
  /* Wave 13 autoplay policy, now shared by the first seat and every re-open:
     try unmuted, and if the browser holds it, mute and retry - the note says
     the copy runs muted until the hand unmutes. */
  const startPlayback = () => {
    const p = r.video.play();
    if (p && p.catch) {
      p.catch(() => {
        setMuted(true);
        r.note('The browser held autoplay - the copy runs muted; unmute from the controls.', 'muted-run');
        const p2 = r.video.play();
        if (p2 && p2.catch) {
          p2.catch(() => r.note('The browser held autoplay - the play button starts the copy.', 'held'));
        }
      });
    }
  };
  /* The re-open itself. targetMs is media time; the hub walks a fresh stream
     from there and the new URL's start= param re-seats the offset (wave 14.1
     mechanism), so every clock, save and gate stays offset-aware. A refusal
     never kills the copy that is already playing: the truth line says the
     seat kept running. */
  async function reOpen(targetMs, opts = {}) {
    const gen = ++reOpenGen;
    const at = Math.max(0, Math.round(targetMs));
    const wasPlaying = !r.video.paused;
    reOpenBusy = true;
    lastIssuedMs = at;
    reOpenWalking = true;
    reOpenText =
      `Re-opening the copy at ${clock(Math.floor(at / 1000))} - the hub walks a new stream from that point.`;
    sayStatus(r.statusText, reOpenText);
    let fresh = null;
    try {
      fresh = await ctx.hubSource.playIdentity(id, {
        positionMs: at,
        audio: opts.audio,
        sub: opts.sub,
        audioMix: opts.audioMix,
        quality: opts.quality,
        source: opts.source,
      });
    } catch {
      fresh = null;
    }
    reOpenBusy = false;
    if (gen !== reOpenGen) return; /* a newer aim or audio pick supersedes */
    reOpenWalking = false;
    if (!fresh || fresh.refusal !== undefined) {
      sayStatus(r.statusText,
        `The hub would not re-open at ${clock(Math.floor(at / 1000))} - the current copy keeps playing.`);
      r.seat('Re-open refused - the seat did not move.');
      return;
    }
    /* Wave 15.2: a 200 answer must actually carry the seat. The hub only
       re-seats when it appends start= to the fresh URL (remux.js honours
       p.startMs); a 200 without it hands a seat that begins at zero, and
       swapping onto it would lie - a clock at 00:00 under a "Re-seated at
       53:34" line - while the throttled save clobbers the saved point with
       element-relative time. Refuse those and keep the copy already playing.
       Wave 16.3 retired the near-zero exemption: a small aim loses real
       seconds on a zero-based swap just like a big one does. */
    const freshUrl = ctx.hubSource.streamUrl(fresh);
    const freshHasOffset = /[?&]start=\d+/.test(freshUrl);
    /* Wave 16.3: the offset blessing is about POSITION aims only. A track
       re-open must swap even without start= - the URL changed for the audio
       or sub pick, not for the seat. A position-only aim that comes back
       without an offset would swap onto a zero-based seat and silently drop
       the progress, so refuse those and keep the copy already playing. */
    const needOffset = at > 0 && !opts.audio && !opts.sub && !opts.audioMix && !opts.quality;
    if (!freshHasOffset && needOffset) {
      sayStatus(r.statusText,
        `The hub re-opened but handed a seat without an offset - the current copy keeps playing at ${clock(Math.floor(mediaPos()))}.`);
      r.seat('Re-open refused - the seat did not move.');
      return;
    }
    target = fresh;
    hubSpanSec =
      typeof fresh.durationMs === 'number' && fresh.durationMs > 0
        ? fresh.durationMs / 1000
        : hubSpanSec;
    spanSec = hubSpanSec;
    if (Array.isArray(fresh.audioTracks) && fresh.audioTracks.length) {
      currentTracks = fresh.audioTracks;
    }
    if (opts.audio) {
      selectedAudioId = opts.audio;
      reseatLabel = audioLabelFor(opts.audio);
    }
    if (opts.quality) {
      selectedQuality = (fresh.quality && fresh.quality.applied) || opts.quality;
    }
    r.video.src = freshUrl; /* the very URL the offset check above blessed */
    r.video.preload = 'auto';
    offsetSec = offsetFromSrc(r.video.src);
    reseatMs = at;
    reseatLineUntil = Date.now() + 60000;
    paintAudioChips();
    /* Repaint at once: the bar and the clock jump to the new seat from the
       new offset even before the first frame of the walked stream lands. */
    paintPos();
    armFirstFrameWatch(); /* the walked stream can go silent too */
    /* The re-opened stream starts playing on arrival and honours the intent
       the viewer had before aiming: a paused seat stays paused with an
       honest line instead of sneaking into playback. */
    if (wasPlaying) startPlayback();
    else {
      try { r.video.pause(); } catch { /* nothing seated yet */ }
      sayStatus(r.statusText,
        `Paused at ${clock(Math.floor(reseatMs / 1000))} - press play to run from here.`);
    }
    r.seat(
      `Seat: ${clock(Math.floor(reseatMs / 1000))}` +
      (reseatLabel ? ` - Audio: ${reseatLabel}` : '') +
      ' - re-opened by the hub.'
    );
  }

  /* Wave 16.3: position aims start on the seated copy itself. A passthrough
     hub answer carries no start= param, and swapping onto it would throw the
     seat away - a clock resetting to zero under a line promising the aim.
     So try the element seek first: instant, no walk, and for as long as the
     engine accepts it. Verify the move stuck; only a stream that refuses the
     local seek pays for a hub re-open. Track aims (opts above) keep using
     reOpen directly - they need the fresh URL whatever the seat does. */
  let aimVerifyTimer = 0;
  function aimAt(ms) {
    const wantSec = ms / 1000;
    const v = r.video;
    if (v.readyState < 1 || !isFinite(v.duration) || v.duration <= 0) {
      void reOpen(Math.round(ms)); /* nothing seated to move yet */
      return;
    }
    reOpenGen++; /* a newer aim drops any in-flight walk with this one */
    const wasPlaying = !v.paused;
    const elWant = Math.max(0, Math.min(wantSec - offsetSec, v.duration));
    v.currentTime = elWant; /* optimistic; the verify below checks the landing */
    reseatMs = Math.round(ms);
    reseatLineUntil = Date.now() + 60000;
    paintPos();
    paintSeekFill(r.seek);
    r.seat(
      `Seat: ${clock(Math.floor(reseatMs / 1000))}` +
      (reseatLabel ? ` - Audio: ${reseatLabel}` : '') +
      ' - moved on the seated copy.'
    );
    sayStatus(r.statusText,
      `Aimed at ${clock(Math.floor(wantSec))} - the seated copy walks there.`);
    clearTimeout(aimVerifyTimer);
    aimVerifyTimer = setTimeout(() => {
      aimVerifyTimer = 0;
      if (Math.abs(v.currentTime - elWant) >= 2) {
        sayStatus(r.statusText,
          `The seated copy refused ${clock(Math.floor(wantSec))} - the hub re-opens the copy there.`);
        void reOpen(Math.round(ms));
        return;
      }
      if (wasPlaying && v.paused) {
        try { v.play(); } catch { /* the policy holds it; play button stays */ }
      }
      /* r249: the aim landed, but the rail voice follows the window, not the
         wish - a seek inside a starve hands the line back to the starve
         voice instead of shouting Playing over a still-frozen frame. */
      sayStatus(r.statusText, starving ? starveVoice() : lineFor());
    }, 400);
  }

  r.seek.addEventListener('input', () => {
    const d = span();
    if (d <= 0) return;
    const max = Math.max(1, Number(r.seek.max));
    const t = (Number(r.seek.value) / max) * d;
    /* Optimistic scrub: the clock and the seat line follow the hand at once;
       the element only moves when the hub re-open lands. */
    pendingSeekMs = Math.round(t * 1000);
    seekTouched = true;
    r.posEl.textContent = clock(Math.floor(t));
    paintSeekFill(r.seek);
    r.seat(`Aiming at ${clock(Math.floor(t))} - the seated copy walks first.`);
    /* One pending re-open on a trailing timer; a newer drag supersedes the
       in-flight walk (the generation guard inside reOpen drops its answer). */
    clearTimeout(reOpenTimer);
    reOpenTimer = setTimeout(() => {
      reOpenTimer = 0;
      aimAt(pendingSeekMs);
    }, 150);
  });
  r.seek.addEventListener('change', () => {
    /* Pointer lift or keyboard commit: land the aim now, no trailing wait -
       unless the trailing walk for this same point is already in flight. */
    clearTimeout(reOpenTimer);
    reOpenTimer = 0;
    /* r211: the sentinel replaces the old pendingSeekMs > 0 gate, which dropped
       a drag ending at exactly zero - the optimistic clock said 00:00 while the
       seated copy never moved. A bare value set with no hand on the bar still
       commits nothing. */
    if (!seekTouched) return;
    seekTouched = false;
    if (reOpenBusy && lastIssuedMs === pendingSeekMs) return;
    aimAt(pendingSeekMs);
  });

  /* r191: Netflix-style scrub frames - one owner module paints the floating
     panel over the bar; this tier only hands it the doors, the seated video
     and the honest offset/duration getters it must respect. */
  attachSeekThumbs({
    wrap: r.scrubWrap,
    seek: r.seek,
    getVideo: () => r.video,
    getOffset: () => offsetSec,
    getDuration: () => span(),
    debug: true,
  });
  /* r223: the row answers a press anywhere on its band, shared owner above. */
  attachBarJump(r.scrubWrap, r.seek);
  const toggleFullscreen = () => {
    const on = r.root.dataset.fs === '1';
    if (on) {
      r.root.dataset.fs = '0';
      r.cluster.setFullscreen(false);
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
    } else {
      r.root.dataset.fs = '1';
      r.cluster.setFullscreen(true);
      const req = document.documentElement.requestFullscreen
        && document.documentElement.requestFullscreen();
      if (req && req.catch) {
        req.catch(() => r.seat('Fullscreen refused by the window - the stage stays in-page full-bleed.'));
      }
    }
  };
  r.fsBtn.addEventListener('click', toggleFullscreen);

  /* r332 keyboard matrix, one owner for who swallows which key:
     - text contexts (text-ish INPUT, TEXTAREA, SELECT, contenteditable) own
       every key: the player never steals characters from a field being typed;
     - activatable controls (BUTTON, A, checkbox-like inputs) keep ONLY native
       activation - Space and Enter belong to the focused control, because a
       second handler here would toggle twice once the native click lands;
       k, arrows, m and f stay with the player, since a viewer who just clicked
       Play with the mouse still expects the keyboard to answer;
     - a range input is half-field: arrows move its thumb natively, while
       space, k, m and f act on the copy like everywhere else.
     The old blanket guard treated every focused control as a text field, so
     one mouse click on any player button silenced the whole matrix until the
     focus was moved away by hand. */
  const onKey = (e) => {
    const t = e.target;
    const tag = t && t.tagName ? t.tagName : '';
    const type = t && t.type ? String(t.type).toLowerCase() : '';
    const textContext = tag === 'TEXTAREA' || tag === 'SELECT' || !!(t && t.isContentEditable)
      || (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image'].includes(type));
    const activatable = tag === 'BUTTON' || tag === 'A'
      || (tag === 'INPUT' && ['checkbox', 'radio', 'button', 'submit', 'reset'].includes(type));
    const rangeInput = tag === 'INPUT' && type === 'range';
    /* P9: Back hides the chrome first; only a second Back leaves the stage.
       One semantic, every tier - the remote's Back key arrives as Escape. */
    if (e.key === 'Escape') {
      e.preventDefault();
      if (r.root.dataset.idle !== '1') {
        r.wake();
        r.root.dataset.idle = '1';
        return;
      }
      ctx.navigate('#/home');
      return;
    }
    /* r196: same hand rule as the fixture stage - a keydown never reaches the
       root-side wake listeners, so the handler wakes the chrome itself. */
    r.wake();
    if (textContext) return;
    if (activatable && (e.key === ' ' || e.key === 'Enter')) return;
    if (rangeInput && e.key.indexOf('Arrow') === 0) return;
    switch (e.key) {
      case ' ':
      case 'k':
      case 'K':
        e.preventDefault();
        toggle();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        e.stopPropagation();
        nudge(-10);
        break;
      case 'ArrowRight':
        e.preventDefault();
        e.stopPropagation();
        nudge(10);
        break;
      case 'm':
      case 'M':
        r.muteBtn.click();
        break;
      case 'f':
      case 'F':
        toggleFullscreen();
        break;
      default:
        break;
    }
  };
  window.addEventListener('keydown', onKey, true);

  onTeardown(() => {
    /* Park the walked position before the screen dies: mediaPos carries the
       remux offset, so a resumed copy re-parks its own landing point. */
    saveNow();
    clearStall();
    clearTimeout(reOpenTimer);
    clearFirstFrameWatch();
    delete ctx.__firstFrameWatch; /* the test hook leaves with the screen */
    reOpenGen++; /* drop any in-flight re-open answer with the screen */
    clearTimeout(aimVerifyTimer);
    window.removeEventListener('keydown', onKey, true);
    gestures();
    try { r.video.pause(); } catch { /* the copy never seated */ }
  });

  /* Seat the span from the hub answer right away: the bar knows the film's
     length before the first metadata event lands. */
  paintPos();

  /* Autoplay attempt: strict browsers hold unmuted autoplay. The honest
     pattern: try unmuted, and if the policy holds it, mute and retry - the
     note says the copy runs muted until the hand unmutes. A second refusal
     leaves the play button as the hand's move. */
  startPlayback();
}

export async function renderPlayer(ctx, params) {
  const id = params && params.id;
  /* Wave 13: hub-backed playback. A hub-style identity (colon-prefixed like
     imdb:tt...) with the hub answering gets a real copy from POST
     /app/v1/play; mock ids and hub-off stay on the session path below,
     untouched. */
  if (typeof id === 'string' && id.includes(':') && (await ctx.hubSource.hubOn())) {
    return buildHubPlayer(ctx, id, parseEpParam(params && params.ep));
  }
  const item = await ctx.source.getDetail(id);
  if (!item) return notFound(ctx, id);
  const streams = await ctx.source.getStreams(id);
  /* Wave 10: a channel tap carries its channel identity as a second hash
     segment. The channel line names the channel and its fixture clock; an
     unknown channel id is ignored, never faked. */
  let channel = null;
  if (params && params.channel) {
    const chans = await ctx.source.getChannels();
    channel = chans.find((c) => c.id === params.channel) || null;
  }
  const durationSec = Math.max(1, item.durationMin * 60);
  const episodes = item.episodes || null;

  const root = document.createElement('div');
  root.className = 'sc-player';

  const stage = document.createElement('section');
  stage.className = 'sc-player__stage';
  stage.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  stage.style.setProperty('--hue-b', String(item.posterSpec.hueB));

  /* The playback surface carries real backdrop art when the fixture has it
     (brief section 7), the mark alone in the corner chrome, and the honest
     placeholder glyph on top - the gradient stands if the fetch fails. */
  if (item.backdrop) {
    stage.style.setProperty('--sc-bed', bedVar(item.backdrop));
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    attachArt(img, item.backdrop, item.backdropFallback);
    stage.append(img);
  }
  const brandEl = document.createElement('sc-brand');
  brandEl.className = 'sc-player__brand';
  stage.append(brandEl);
  /* r219: captions ride the stage itself, above the art and below chrome. */
  const cues = attachCueLayer(stage);

  /* Wave 10: a channel tap names the channel it is tuned to. This line lives
     outside the session's note slot, which every phase beat overwrites. */
  if (channel) {
    const chanEl = document.createElement('span');
    chanEl.className = 'sc-player__chan';
    chanEl.textContent = `Live on ${channel.name} - now: ${channel.now ? channel.now.title : 'nothing scheduled'}, on now until ${channel.now ? channel.now.until : 'unknown'}.`;
    stage.append(chanEl);
  }

  const glyph = document.createElement('div');
  glyph.className = 'sc-player__glyph';
  glyph.textContent = item.title;

  /* Stall card: centered over the stage while the script warms or stalls. */
  const card = document.createElement('div');
  card.className = 'sc-player__card';
  card.hidden = true;
  const cardTitle = document.createElement('p');
  cardTitle.className = 'sc-player__card-title';
  const cardNote = document.createElement('p');
  cardNote.className = 'sc-player__card-note';
  card.append(cardTitle, cardNote);
  stage.append(card);
  /* The placeholder stage wears the same immersive corners and home indicator
     as the hub stage; r168 gave the fixture tier a settings sheet of its own,
     so the more-stop earns its place next to the back stop. */
  stage.append(
    buildStageCorners(ctx, () => {
      if (typeof root.__scOpenSheet === 'function') root.__scOpenSheet();
    }),
    buildHomeBar(),
  );

  const stateEl = document.createElement('div');
  stateEl.className = 'sc-player__state';
  stateEl.setAttribute('role', 'status');
  stateEl.setAttribute('aria-live', 'polite');

  const statusText = document.createElement('span');
  const tallyWrap = document.createElement('span');
  tallyWrap.className = 'sc-player__tally';
  tallyWrap.hidden = true;
  const tallyNote = document.createElement('span');
  const tallyStrong = document.createElement('b');
  tallyWrap.append(tallyNote, tallyStrong);
  stateEl.append(statusText, tallyWrap);

  /* ---- the control bar: one honest row of real controls ---- */
  const controls = document.createElement('div');
  controls.className = 'sc-player__controls';

  const noteEl = document.createElement('span');
  noteEl.className = 'sc-player__note';
  noteEl.textContent = bindMetaGlyphs('Placeholder stage - no real stream is fetched.');
  const note = (text) => { noteEl.textContent = bindMetaGlyphs(text); armCalm(root); };

  /* The seat line: what the hand just did. The session note narrates the
     script and would overwrite action feedback every phase change, so user
     actions speak here and the session keeps its own line. */
  const seatEl = document.createElement('span');
  seatEl.className = 'sc-player__seat';
  seatEl.textContent = bindMetaGlyphs(`Seat: ${streams[0].label}, ${streams[0].audio.find((a) => a.isDefault).label}.`);
  const seat = (text) => { seatEl.textContent = bindMetaGlyphs(text); armCalm(root); };

  /* transport state: the local optimistic clock, the UI flags, and the seat */
  /* r205: the fixture tier defers to the same resume store the hub path owns (the seam above).
     One rule set: under RESUME_MIN_MS the saved point is noise and starts clean; within
     RESUME_TAIL_MS of the end it is a finish line and drops, exactly like the hub drops it.
     r307: readProgress now answers milliseconds, not an {ms, ts} entry object. */
  const savedSeed = readProgress(pidOf(ctx), id);
  let seededSec = 0;
  if (savedSeed && savedSeed > RESUME_MIN_MS) {
    const sec = Math.round(savedSeed / 1000);
    if (sec >= durationSec - RESUME_TAIL_MS / 1000) dropProgress(pidOf(ctx), id);
    else seededSec = Math.min(sec, durationSec);
  }
  let elapsed = seededSec;
  const persistPosition = () => writeProgress(pidOf(ctx), id, elapsed * 1000);
  if (seededSec > 0) seat(`Resuming at ${clock(elapsed)} - this shelf kept your place.`);
  let playingUI = true;
  let muted = false;
  let transport = 'idle';
  let qualIndex = 0;
  let epIndex = episodes ? 0 : -1;
  /* r246: the detail shelf links every tile through the same episode door
     (?ep=S-N). The fixture tier honours that URL by seeding its index here;
     from this point the in-screen goto stays the only mover, no rewriting. */
  if (episodes) {
    const want = parseEpParam(params && params.ep);
    if (want) {
      const hit = episodes.findIndex((e) => Number(e.num) === want.number);
      if (hit >= 0) epIndex = hit;
    }
  }
  /* r212: the card body, the countdown and the exit-flag bargain moved to the
     shared buildNextUpCard owner; this screen keeps its words and its roads. */
  const nextUp = buildNextUpCard();

  const seekRow = document.createElement('div');
  seekRow.className = 'sc-player__seekrow';
  /* r172: the fixture row now wears the hub's clock-scrub-clock silhouette -
     one shape both tiers read, and the phone media block flanks the edges for
     whichever tier is looking. The combined time span retired with it. */
  const posEl = document.createElement('span');
  posEl.className = 'sc-player__clock sc-player__clock--pos';
  posEl.textContent = '--:--';
  const scrubWrap = document.createElement('div');
  scrubWrap.className = 'sc-player__scrub';
  const seek = document.createElement('input');
  seek.type = 'range';
  seek.className = 'sc-player__seek';
  seek.min = '0';
  seek.max = String(durationSec);
  seek.step = '1';
  seek.value = '0';
  seek.setAttribute('aria-label', 'Seek position');
  scrubWrap.append(seek);
  const durEl = document.createElement('span');
  durEl.className = 'sc-player__clock sc-player__clock--dur';
  durEl.textContent = '--:--';
  seekRow.append(posEl, scrubWrap, durEl);

  /* r196: the Skip Intro door. The catalog says WHERE the opening-title
     window sits (item.intro); this screen owns showing the pill inside it and
     the one-tap exit out of it. Absolute over the control bar's top edge so
     neither tier's stack moves when the pill appears or folds away. */
  const introWindow = item.intro || null;
  let introSkipped = false;
  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'sc-player__skip';
  skipBtn.textContent = 'Skip Intro';
  skipBtn.hidden = true;
  skipBtn.addEventListener('click', () => {
    introSkipped = true;
    elapsed = Math.min(durationSec, introWindow.end + 0.5);
    paintTime();
    seat(`Skipped the intro - landed at ${clock(elapsed)}, the story moves on.`);
  });

  /* P4 preview: the fixture tier speaks through the same bubble - the intro
     window names itself here, and the run-out names the end. */
  attachScrubPreview(scrubWrap, seek, (t) => {
    if (introWindow && t >= introWindow.start && t <= introWindow.end) {
      return 'Inside the intro - Skip Intro is up here.';
    }
    if (durationSec > 0 && t >= durationSec - 1) {
      return 'The run-out - the clip ends here.';
    }
    return '';
  });
  /* r223: same shared owner as the hub stage - one jump policy, two doors. */
  attachBarJump(scrubWrap, seek);

  const paintTime = () => {
    posEl.textContent = clock(elapsed);
    durEl.textContent = clock(durationSec);
    seek.value = String(Math.round(elapsed));
    paintSeekFill(seek);
    cues.paint(elapsed);
    /* One painter for every time-shaped fact: the clocks, the fill, and the
       intro door. Seeking back into the window re-offers the skip unless the
       hand already took it once this seating. */
    if (introWindow && !introSkipped) {
      skipBtn.hidden = !(elapsed >= introWindow.start - 0.5 && elapsed <= introWindow.end);
    } else {
      skipBtn.hidden = true;
    }
  };

  /* r168: the fixture tier wears the same cluster the hub wears - drawn icons,
     one aria voice, the same state painters - live from the first paint,
     because a mock clock needs no negotiation before it can answer the hand. */
  const cluster = buildTransportCluster({ live: true });
  const transportRow = cluster.row;
  const { backBtn, playBtn, fwdBtn, muteBtn, subsBtn, nextPill, gearBtn, fsBtn } = cluster;
  const { setPlaying, setMuted, setFullscreen } = cluster;

  const togglePlay = () => {
    playingUI = !playingUI;
    setPlaying(playingUI);
    /* r319: the pill follows the hand - a held clock says Paused, not whatever
       the last stream phase was. */
    sayStatus(statusText, playingUI ? PHASE_WORD.playing : PHASE_WORD.paused);
    /* Ended is a verdict about the source, not about the hand: pressing play
       after the clip ran out re-runs the script from the position the hand
       left, so the optimistic clock never claims to run while it cannot. */
    if (playingUI && transport === 'ended') {
      /* r205: the position the hand left IS the end here, so a replay goes back
         to the top instead of re-ending instantly on a stale verdict. */
      restartScript(0);
      seat('Replaying from the top - the clip had already run to its end.');
      return;
    }
    if (!playingUI) persistPosition();
    seat(playingUI ? 'Playing - the demo clock runs.' : 'Paused - the demo clock holds here.');
  };
  playBtn.addEventListener('click', togglePlay);
  const nudge = (delta) => {
    elapsed = Math.min(durationSec, Math.max(0, elapsed + delta));
    paintTime();
    persistPosition();
    seat(`${delta > 0 ? 'Moved +10s' : 'Moved -10s'} - optimistic, the clock follows the hand.`);
  };
  backBtn.addEventListener('click', () => nudge(-10));
  fwdBtn.addEventListener('click', () => nudge(10));

  const toggleMute = () => {
    muted = !muted;
    setMuted(muted);
    /* r172: the volume slider retired app-wide - the sheet's utility row has
       no slider, so the mute door owns volume and speaks honestly about it. */
    seat(muted ? 'Muted - the demo track is silent.' : 'Unmuted - the demo track speaks.');
  };
  muteBtn.addEventListener('click', toggleMute);
  setPlaying(true);

  /* audio track select: seeded from the saved default lang, options are the
     current seat's audio[] facts */
  const audioSel = document.createElement('select');
  audioSel.className = 'sc-select';
  audioSel.setAttribute('aria-label', 'Audio track');
  const audioNote = (track) => {
    seat(`Audio: ${track.label} - switching is instant, no re-seat.`);
  };
  audioSel.addEventListener('change', () => {
    const opt = audioSel.options[audioSel.selectedIndex];
    if (opt && opt.dataset.track) audioNote(JSON.parse(opt.dataset.track));
  });

  /* subtitle select: Off plus the item's subtitle languages */
  const subSel = document.createElement('select');
  subSel.className = 'sc-select';
  subSel.setAttribute('aria-label', 'Subtitles');
  const offOpt = document.createElement('option');
  offOpt.value = 'off';
  offOpt.textContent = 'Subtitles - Off';
  subSel.append(offOpt);
  for (const s of item.subtitles || []) {
    const opt = document.createElement('option');
    opt.value = s.lang;
    opt.textContent = `Subtitles - ${s.label}`;
    subSel.append(opt);
  }
  subSel.addEventListener('change', () => {
    const v = subSel.value;
    cues.setLang(v);
    ctx.savePrefs({ ...ctx.prefs, subLang: v });
    seat(v === 'off' ? 'Subtitles off.' : `Subtitles: ${subSel.options[subSel.selectedIndex].textContent.replace('Subtitles - ', '')}.`);
  });

  /* source/quality picker: the copies' real mock shape - peers and size -
     and switching re-seats the session on the new copy */
  const qualSel = document.createElement('select');
  qualSel.className = 'sc-select';
  qualSel.setAttribute('aria-label', 'Stream quality');
  streams.forEach((s, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = `${s.label} - ${s.peers} peers - ${s.sizeMB} MB`;
    qualSel.append(opt);
  });
  qualSel.addEventListener('change', () => {
    qualIndex = Number(qualSel.value);
    const s = streams[qualIndex];
    rebuildAudio();
    session.start();
    seat(`Re-seated on ${s.label} - ${s.peers} peers, ${s.sizeMB} MB. Position kept at ${clock(elapsed)}.`);
  });

  function rebuildAudio() {
    const s = streams[qualIndex];
    const frag = document.createDocumentFragment();
    for (const a of s.audio) {
      const opt = document.createElement('option');
      opt.value = a.lang;
      opt.textContent = a.label;
      opt.dataset.track = JSON.stringify(a);
      if (a.isDefault) opt.selected = true;
      frag.append(opt);
    }
    audioSel.replaceChildren(frag);
    const want = ctx.prefs && ctx.prefs.audioLang;
    if (want) {
      const hit = Array.from(audioSel.options).find((o) => o.value === want);
      if (hit) hit.selected = true;
    }
  }
  rebuildAudio();

  /* subtitle seed from the saved default */
  if (ctx.prefs && ctx.prefs.subLang && ctx.prefs.subLang !== 'off') subSel.value = ctx.prefs.subLang;
  cues.setLang(subSel.value);

  /* r168: the fixture tier's settings sheet. The hub folds negotiated facts
     into chip rows; the fixture folds its three real selects into the same
     sc-modal silhouette, plus an episode shelf when the detail carries one -
     one door (gear or corner dots), one owner, no orphan control anywhere. */
  const sheet = document.createElement('sc-modal');
  root.append(sheet);
  const openSheet = () => {
    const body = document.createElement('div');
    /* r246 order parity: the hub tier opens its sheet with the episode shelf -
       for a series that is the row viewers reach for first. The fixture tier
       keeps the same opening row so one concept, one order, both tiers. */
    if (episodes) {
      const chips = episodes.map((ep, i) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'sc-player__chip';
        chip.textContent = epLine(ep);
        chip.setAttribute('aria-pressed', i === epIndex ? 'true' : 'false');
        chip.addEventListener('click', () => {
          sheet.close();
          gotoEpisode(i);
        });
        return chip;
      });
      body.append(sheetGroup('Episodes', chips, ''));
    }
    body.append(sheetGroup('Audio', [audioSel], ''));
    body.append(sheetGroup('Subtitles', [subSel], ''));
    body.append(sheetGroup('Stream quality', [qualSel], ''));
    sheet.open({ title: 'Playback settings', body });
  };
  gearBtn.addEventListener('click', openSheet);
  root.__scOpenSheet = openSheet;

  /* fullscreen: real requestFullscreen with an honest note when the window
     refuses; the stage keeps its in-page full-bleed either way */
  const toggleFullscreen = () => {
    const on = root.dataset.fs === '1';
    if (on) {
      root.dataset.fs = '0';
      setFullscreen(false);
      if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
      seat('Left fullscreen - the stage frame returns.');
    } else {
      root.dataset.fs = '1';
      setFullscreen(true);
      const req = document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
      if (req && req.catch) req.catch(() => seat('Fullscreen refused by the window - the stage stays in-page full-bleed.'));
      seat('Fullscreen requested - the stage takes the frame.');
    }
  };
  fsBtn.addEventListener('click', toggleFullscreen);

  /* Episode navigation moved into the settings sheet (r168): the prev/next
     pills wrapped a column of words over the art on phones. Each chip re-seats
     the optimistic clock at the picked film. */
  const gotoEpisode = (i) => {
    epIndex = Math.min(episodes.length - 1, Math.max(0, i));
    elapsed = 0;
    introSkipped = false; /* a fresh episode carries its own opening titles */
    paintTime();
    session.start();
    const ep = episodes[epIndex];
    /* r266: a synthetic titleless episode must not leave a dangling colon in
       the seat line; the token-free sentence stays clean either way. */
    seat(
      ep.title
        ? `Episode ${ep.num} of ${episodes.length}: ${ep.title} - re-seated from the top.`
        : `Episode ${ep.num} of ${episodes.length} - re-seated from the top.`,
    );
    /* the desktop title-card meta rides the picked episode, not episode one */
    fcardMeta.textContent = epLine(ep);
  };

  /* r172 desktop rebase pieces on the fixture stage: the grade wash, the top
     bar (gear parked here, info door to this copy's detail page) and a
     title-card-shaped stack the desktop sheet centres over the art. The phone
     block hides all three; frame B keeps its own corners and watching stack. */
  const gradeEl = document.createElement('div');
  gradeEl.className = 'sc-player__grade';
  const topbar = buildTopbar();
  const infoBtn = document.createElement('button');
  infoBtn.type = 'button';
  infoBtn.className = 'sc-player__topinfo';
  infoBtn.setAttribute('aria-label', 'More about this title');
  infoBtn.title = 'More about this title';
  infoBtn.append(icon('info'));
  topbar.rights.append(gearBtn, infoBtn);
  topbar.backBtn.addEventListener('click', () => {
    if (window.history.length > 1) window.history.back();
    else ctx.navigate('#/home');
  });
  infoBtn.addEventListener('click', () => ctx.navigate(`#/detail/${id}`));
  subsBtn.addEventListener('click', () => {
    if (typeof root.__scOpenSheet === 'function') root.__scOpenSheet();
  });
  if (episodes && episodes.length > 1) {
    nextPill.hidden = false;
    nextPill.addEventListener('click', () => gotoEpisode(epIndex + 1));
  }
  const fcard = document.createElement('div');
  fcard.className = 'sc-player__titlecard sc-player__titlecard--fixture';
  const fcardTitle = document.createElement('p');
  fcardTitle.className = 'sc-player__title';
  fcardTitle.textContent = item.title;
  const fcardMeta = document.createElement('p');
  fcardMeta.className = 'sc-player__titlemeta';
  fcardMeta.textContent = episodes && episodes.length
    ? epLine(episodes[epIndex])
    : `${streams[0].label} - demo copy.`;
  fcard.append(fcardTitle, fcardMeta);
  stage.append(gradeEl, fcard, topbar.bar);

  controls.append(seekRow, transportRow, seatEl, noteEl, skipBtn);
  /* controls live inside the stage: the stage is the positioned box the
     bottom-anchored bar folds against, and the idle fade reads its opacity. */
  stage.append(glyph, stateEl, controls);
  root.append(stage, nextUp.el);

  seek.addEventListener('input', () => {
    elapsed = Number(seek.value);
    paintTime();
    persistPosition();
    seat(`Seeked to ${clock(elapsed)} - the demo clock follows along.`);
  });

  /* ---- the session: states, cards, tally, autoplay ---- */
  let tallyTimer = 0;
  /* r205: the script tail and the position clock can disagree. When the scripted
     beats run out mid-position the verdict is held back and the clock owns the
     run to the true end; these flags carry that bargain between onState and tick. */
  let scriptExhausted = false;
  let endedNote = '';
  /* r319: the fixture tier feeds the same pure calm predicate as the hub one;
     the phase table is the truth here, so state flips arm the grace window. */
  let fixturePrevHealthy = false;
  const syncFixtureCalm = () => {
    paintCalm(root, {
      seated: true,
      paused: !playingUI,
      starving: root.dataset.starve === '1',
      stalled: false,
      graceUntil: root.dataset.calmUntil,
    });
  };
  const restartScript = (fromSec) => {
    elapsed = fromSec;
    introSkipped = false;
    scriptExhausted = false;
    endedNote = '';
    paintTime();
    session.start();
  };
  /* r209 P6: the next-up card turns the silent autoplay-next line into a
     visible door set - let the count run, start now, or stay. The body, the
     countdown and the exit-flag bargain live in buildNextUpCard above; this
     screen only names its words and its two re-seat roads. */
  const NEXT_UP_COUNT_S = 5;
  const STAY_NOTE = 'Stayed on the finished clip - the next episode waits in the settings sheet.';
  function openNextUp() {
    const ep = episodes[epIndex + 1];
    nextUp.open({
      lineText: `Up next: ${epLine(ep)}`,
      metaText: `${ep.durationMin} min catalogued - the count re-seats from the top.`,
      countFrom: NEXT_UP_COUNT_S,
      onTake: () => gotoEpisode(epIndex + 1),
      onStay: () => seat(STAY_NOTE),
    });
  }
  /* One finisher for every road that ends the clip: the script tail landing on a
     full position, or the clock itself crossing durationSec after a dry script.
     "Finished" therefore always means the position reached the end. */
  function finishClip() {
    transport = 'ended';
    playingUI = false;
    setPlaying(false);
    stateEl.dataset.pulse = '0';
    sayStatus(statusText, PHASE_WORD.ended);
    card.hidden = true;
    note(endedNote || 'End of the clip - nothing real was streamed.');
    dropProgress(pidOf(ctx), id);
    /* r209 P6: with the pref on the card IS the contract - the silent seat
       line it replaces offered no door back. With the pref off the clip
       stays ended, quiet by preference. */
    if (ctx.prefs && ctx.prefs.autoplayNext && episodes && epIndex >= 0 && epIndex < episodes.length - 1) {
      openNextUp();
    }
  }
  const session = createPlayerSession({
    onState(s) {
      transport = s.state;
      sayStatus(statusText, s.status || PHASE_WORD[s.state] || s.state);
      stateEl.dataset.pulse = s.pulse ? '1' : '0';
      const kind = CARD_KIND[s.state];
      /* r260 split ownership, written down: the hub tier marks its starve
         window in markStarve; the fixture tier's phases mark theirs here, so
         both stages hold one key the idle-fold gates read. */
      const open = Boolean(kind);
      const was = root.dataset.starve === '1';
      root.dataset.starve = open ? '1' : '0';
      if (open && !was) wake();
      /* r252: the stall card and the bottom note used to print the same s.note
         at once - the centered WARMING/STALLED card plus an identical dim line
         under the transport, one sentence narrated twice in one frame (measured:
         .sc-player__card-note and .sc-player__note both opacity 1 with the mock
         stall copy). The card owns those moments; the bottom line speaks only
         for states without a card, so its silence during a card is the design,
         not a dropped write. */
      if (s.note && !kind) note(s.note);
      if (kind) {
        card.hidden = false;
        card.dataset.kind = kind;
        cardTitle.textContent = CARD_TITLE[kind];
        cardNote.textContent = s.note || '';
      } else {
        card.hidden = true;
      }
      clearTimeout(tallyTimer);
      if (s.tallyNote) {
        tallyNote.textContent = s.tallyNote;
        tallyStrong.textContent = s.tallyStrong || '';
        tallyWrap.hidden = false;
        /* the runbook: the tally speaks, then gets out of the way */
        tallyTimer = setTimeout(() => {
          tallyWrap.hidden = true;
        }, 7000);
      } else {
        tallyWrap.hidden = true;
      }
      if (s.state === 'ended') {
        endedNote = s.note || endedNote;
        if (elapsed < durationSec - 0.5) {
          /* Script dry before the position: hold the verdict, keep the narration
             honest about who still owns the run to the end. */
          scriptExhausted = true;
          transport = 'playing';
          sayStatus(statusText, PHASE_WORD.playing);
          stateEl.dataset.pulse = '1';
          card.hidden = true;
          note('The scripted beats ran out before the position did - the clock finishes the clip at real speed now.');
        } else {
          finishClip();
        }
      }
      /* r319: phase flips arm the grace window; the tick below carries the
         expiry so a long healthy run still goes quiet without a new timer. */
      const healthy = s.state === 'playing' || s.state === 'healed';
      if (healthy && !fixturePrevHealthy) armCalm(root);
      fixturePrevHealthy = healthy;
      syncFixtureCalm();
    },
  });

  /* the optimistic clock: advances only while the transport says playing */
  const tick = setInterval(() => {
    /* r319: calm paints before the clock gate - a paused player must drop the
       rail within one tick, not wait for the walk to resume. */
    syncFixtureCalm();
    if (!playingUI) return;
    if (transport !== 'playing' && transport !== 'healed') return;
    elapsed = Math.min(durationSec, elapsed + 0.25);
    paintTime();
    /* r205: when the script ran dry mid-position the clock owns the verdict;
       crossing the true end here is what finally ends the clip. */
    if (scriptExhausted && elapsed >= durationSec) finishClip();
  }, 250);
  paintTime();

  /* ---- keyboard: space, arrows 10s, m, f, esc ----
     Capture phase on window so the arrows never double as focus-ring moves;
     fields keep their native keys (space on a button stays a click). */
  const onKey = (e) => {
    const t = e.target;
    const inField = t && t.tagName && ['INPUT', 'SELECT', 'BUTTON', 'TEXTAREA'].includes(t.tagName);
    /* P9 parity (r196): Back hides the chrome first; only a second Back leaves
       the stage - the hub player already owned this semantic, the fixture
       stage defers to the same ruling now. */
    if (e.key === 'Escape') {
      e.preventDefault();
      if (root.dataset.idle !== '1') {
        wake();
        root.dataset.idle = '1';
        return;
      }
      ctx.navigate('#/home');
      return;
    }
    /* r196: any other key IS a hand. The root-side wake listeners never see a
       keydown - its event path runs body-document-window, not through this
       screen - so arrows used to move the clock behind folded chrome. Wake
       here where the keys actually land; wake exists by the time any key fires. */
    wake();
    if (inField) return;
    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlay();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        e.stopPropagation();
        nudge(-10);
        break;
      case 'ArrowRight':
        e.preventDefault();
        e.stopPropagation();
        nudge(10);
        break;
      case 'm':
      case 'M':
        toggleMute();
        break;
      case 'f':
      case 'F':
        toggleFullscreen();
        break;
      default:
        break;
    }
  };
  window.addEventListener('keydown', onKey, true);

  /* Chrome auto-hide: the stage owns the frame until the hand returns. Any
     pointer or key wakes the controls; 2.6s of stillness folds them away. */
  let idleTimer = 0;
  const IDLE_MS = 2600;
  /* r260: same defer-the-fold contract as the hub stage above - this closure
     reads the same root.dataset.starve key, written by the session phase
     mirror below (fixture tier) or markStarve (hub tier). One key, two doors. */
  const fold = () => {
    if (root.dataset.starve === '1') {
      idleTimer = setTimeout(fold, IDLE_MS);
      return;
    }
    root.dataset.idle = '1';
  };
  const wake = () => {
    root.dataset.idle = '0';
    clearTimeout(idleTimer);
    idleTimer = setTimeout(fold, IDLE_MS);
  };
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'focusin']) {
    root.addEventListener(ev, wake, { passive: true });
  }
  wake();

  root.__scCleanup = () => {
    /* Leaving mid-play leaves the hand's place behind: the same store the seed
       reads, written by every hand move and the pause door. */
    persistPosition();
    session.stop();
    clearTimeout(tallyTimer);
    clearTimeout(idleTimer);
    nextUp.dispose();
    clearInterval(tick);
    window.removeEventListener('keydown', onKey, true);
  };
  session.start();
  return root;
}

export default renderPlayer;
