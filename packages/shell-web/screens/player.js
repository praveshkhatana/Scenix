/* ==========================================================================
   packages/shell-web/screens/player.js - composition over the mock session.

   The placeholder stage narrates buffering / playing / stall / heal / end
   from the core's session clock; this screen renders the states AND the
   control set over them (wave 8): play/pause, an optimistic seek bar with a
   time label, volume + mute, audio track select, subtitle select, a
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

const PHASE_WORD = {
  idle: 'Idle',
  buffering: 'Buffering',
  playing: 'Playing',
  stall: 'Stalled',
  healing: 'Healing',
  healed: 'Playing',
  ended: 'Finished',
};

/* The stall cards: the session script's phases map onto two honest cards.
   Buffering warms up; stall and healing are stalled. One table, no per-card
   strings in the screen. */
const CARD_KIND = { buffering: 'warming', stall: 'stalled', healing: 'stalled' };
const CARD_TITLE = { warming: 'WARMING UP', stalled: 'STALLED' };

function notFound(ctx, id) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  t.textContent = 'Nothing to play';
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  n.textContent = `The mock library has no title "${id}". The player refuses to fake a stream for it.`;
  const back = document.createElement('sc-button');
  back.setAttribute('label', 'Back home');
  back.setAttribute('variant', 'line');
  back.addEventListener('sc-press', () => ctx.navigate('#/home'));
  el.append(t, n, back);
  return el;
}

export async function renderPlayer(ctx, params) {
  const id = params && params.id;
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
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    attachArt(img, item.backdrop, item.backdropFallback);
    stage.append(img);
  }
  const brandEl = document.createElement('sc-brand');
  brandEl.className = 'sc-player__brand';
  stage.append(brandEl);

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
  noteEl.textContent = 'Placeholder stage - no real stream is fetched.';
  const note = (text) => { noteEl.textContent = text; };

  /* The seat line: what the hand just did. The session note narrates the
     script and would overwrite action feedback every phase change, so user
     actions speak here and the session keeps its own line. */
  const seatEl = document.createElement('span');
  seatEl.className = 'sc-player__seat';
  seatEl.textContent = `Seat: ${streams[0].label}, ${streams[0].audio.find((a) => a.isDefault).label}.`;
  const seat = (text) => { seatEl.textContent = text; };

  /* transport state: the local optimistic clock, the UI flags, and the seat */
  let elapsed = 0;
  let playingUI = true;
  let muted = false;
  let volume = 80;
  let transport = 'idle';
  let qualIndex = 0;
  let epIndex = episodes ? 0 : -1;
  let autoTimer = 0;

  const seekRow = document.createElement('div');
  seekRow.className = 'sc-player__seekrow';
  const seek = document.createElement('input');
  seek.type = 'range';
  seek.className = 'sc-player__seek';
  seek.min = '0';
  seek.max = String(durationSec);
  seek.step = '1';
  seek.value = '0';
  seek.setAttribute('aria-label', 'Seek position');
  const timeEl = document.createElement('span');
  timeEl.className = 'sc-player__time';
  seekRow.append(seek, timeEl);

  const paintTime = () => {
    timeEl.textContent = `${clock(elapsed)} / ${clock(durationSec)}`;
    seek.value = String(Math.round(elapsed));
  };

  const btns = document.createElement('div');
  btns.className = 'sc-player__btns';
  function textBtn(label, onPress, ariaLabel) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-player__btn';
    b.textContent = label;
    if (ariaLabel) b.setAttribute('aria-label', ariaLabel);
    b.addEventListener('click', onPress);
    return b;
  }

  const playBtn = textBtn('Pause', () => togglePlay(), 'Play or pause');
  const togglePlay = () => {
    playingUI = !playingUI;
    playBtn.textContent = playingUI ? 'Pause' : 'Play';
    seat(playingUI ? 'Playing - the mock clock runs.' : 'Paused - the mock clock holds here.');
  };
  const nudge = (delta) => {
    elapsed = Math.min(durationSec, Math.max(0, elapsed + delta));
    paintTime();
    seat(`${delta > 0 ? 'Moved +10s' : 'Moved -10s'} - optimistic, the clock follows the hand.`);
  };
  btns.append(
    playBtn,
    textBtn('-10s', () => nudge(-10)),
    textBtn('+10s', () => nudge(10)),
  );

  const muteBtn = textBtn('Mute', () => toggleMute(), 'Mute or unmute');
  const toggleMute = () => {
    muted = !muted;
    muteBtn.textContent = muted ? 'Unmute' : 'Mute';
    muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    seat(muted ? 'Muted - the mock track is silent.' : `Unmuted - volume at ${volume}%.`);
  };
  const vol = document.createElement('input');
  vol.type = 'range';
  vol.className = 'sc-player__vol';
  vol.min = '0';
  vol.max = '100';
  vol.step = '5';
  vol.value = String(volume);
  vol.setAttribute('aria-label', 'Volume');
  vol.addEventListener('input', () => {
    volume = Number(vol.value);
    seat(`Volume ${volume}% (mock).`);
  });
  btns.append(muteBtn, vol);

  /* audio track select: seeded from the saved default lang, options are the
     current seat's audio[] facts */
  const audioSel = document.createElement('select');
  audioSel.className = 'sc-select';
  audioSel.setAttribute('aria-label', 'Audio track');
  const audioNote = (track) => {
    seat(`Audio: ${track.label} - the mock switch is instant, no re-seat.`);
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

  /* fullscreen: real requestFullscreen with an honest note when the window
     refuses; the stage keeps its in-page full-bleed either way */
  const fsBtn = textBtn('Full screen', () => toggleFullscreen());
  const toggleFullscreen = () => {
    const on = root.dataset.fs === '1';
    if (on) {
      root.dataset.fs = '0';
      fsBtn.textContent = 'Full screen';
      if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
      seat('Left fullscreen - the stage frame returns.');
    } else {
      root.dataset.fs = '1';
      fsBtn.textContent = 'Exit full screen';
      const req = document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
      if (req && req.catch) req.catch(() => seat('Fullscreen refused by the window - the stage stays in-page full-bleed.'));
      seat('Fullscreen requested - the stage takes the frame.');
    }
  };
  btns.append(fsBtn);

  /* episodes: prev/next only when the mock detail carries a shelf */
  if (episodes) {
    const gotoEpisode = (i) => {
      epIndex = Math.min(episodes.length - 1, Math.max(0, i));
      elapsed = 0;
      paintTime();
      session.start();
      const ep = episodes[epIndex];
      seat(`Episode ${ep.num} of ${episodes.length}: ${ep.title} - re-seated from the top.`);
    };
    btns.append(
      textBtn('Prev ep', () => gotoEpisode(epIndex - 1)),
      textBtn('Next ep', () => gotoEpisode(epIndex + 1)),
    );
  }

  controls.append(seekRow, btns, seatEl, noteEl);
  /* controls live inside the stage: the stage is the positioned box the
     bottom-anchored bar folds against, and the idle fade reads its opacity. */
  stage.append(glyph, stateEl, controls);
  root.append(stage);

  seek.addEventListener('input', () => {
    elapsed = Number(seek.value);
    paintTime();
    seat(`Seeked to ${clock(elapsed)} - optimistic, the mock clock follows.`);
  });

  /* ---- the session: states, cards, tally, autoplay ---- */
  let tallyTimer = 0;
  const session = createPlayerSession({
    onState(s) {
      transport = s.state;
      statusText.textContent = s.status || PHASE_WORD[s.state] || s.state;
      stateEl.dataset.pulse = s.pulse ? '1' : '0';
      if (s.note) note(s.note);
      const kind = CARD_KIND[s.state];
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
        playingUI = false;
        playBtn.textContent = 'Play';
        if (ctx.prefs && ctx.prefs.autoplayNext && episodes && epIndex >= 0 && epIndex < episodes.length - 1) {
          seat('Autoplay-next is on - the next episode re-seats in a moment.');
          autoTimer = setTimeout(() => {
            const next = epIndex + 1;
            elapsed = 0;
            paintTime();
            epIndex = next;
            session.start();
            seat(`Autoplay-next: Episode ${episodes[next].num} of ${episodes.length} - re-seated.`);
          }, 1400);
        }
      }
    },
  });

  /* the optimistic clock: advances only while the transport says playing */
  const tick = setInterval(() => {
    if (!playingUI) return;
    if (transport !== 'playing' && transport !== 'healed') return;
    elapsed = Math.min(durationSec, elapsed + 0.25);
    paintTime();
  }, 250);
  paintTime();

  /* ---- keyboard: space, arrows 10s, m, f, esc ----
     Capture phase on window so the arrows never double as focus-ring moves;
     fields keep their native keys (space on a button stays a click). */
  const onKey = (e) => {
    const t = e.target;
    const inField = t && t.tagName && ['INPUT', 'SELECT', 'BUTTON', 'TEXTAREA'].includes(t.tagName);
    if (e.key === 'Escape') {
      e.preventDefault();
      ctx.navigate('#/home');
      return;
    }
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
  const wake = () => {
    root.dataset.idle = '0';
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { root.dataset.idle = '1'; }, IDLE_MS);
  };
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'focusin']) {
    root.addEventListener(ev, wake, { passive: true });
  }
  wake();

  root.__scCleanup = () => {
    session.stop();
    clearTimeout(tallyTimer);
    clearTimeout(idleTimer);
    clearTimeout(autoTimer);
    clearInterval(tick);
    window.removeEventListener('keydown', onKey, true);
  };
  session.start();
  return root;
}

export default renderPlayer;