/**
 * js/screens/player.js — the picture and the chrome that floats over it.
 *
 * This screen never touches a media element. It drives the controller in js/player.js, which owns whichever
 * backend this TV can actually decode: the shell's own player (codecs, track switching, ASS captions) or a
 * plain `<video>`. The chrome is therefore the same on both paths, and the page paints nothing opaque over
 * the picture area, because in a native shell the film is *behind* this WebView.
 *
 * Three things this screen insists on:
 *
 *   · Every control is a real control. Audio, Subtitles (including Off), Quality, speed, skip-intro,
 *     next-episode, and a position bar that scrubs. Nothing is drawn as decoration. The value each menu
 *     chip stands for is painted on the chip itself and repainted whenever the choice or the track
 *     reports change, so "what am I watching this in" never needs a button pressed to find out.
 *   · The hub's honesty is shown, not hidden. `describePlayback` turns what the hub said about a copy —
 *     slow, re-muxing, capped, not measured — into one line in the corner, because a viewer who is told
 *     which of "slow" and "broken" they have stops blaming the television.
 *   · The chrome gets out of the way. It appears on any input and leaves after a few seconds of playback,
 *     but it never hides out from under a ring that is standing on one of its buttons. The entrance and
 *     exit are slide-and-fade only — each part slides along the edge it lives on, never a layout
 *     property — and the settings sheet slides up over the bar the same way, so the D-pad always sees
 *     where it is.
 *   · A live feed behaves like a set-top box: no scrubber, no speed, left/right zap, and a number badge
 *     naming the channel that just came up.
 */

import { el } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { icon } from '/ui/js/icons.js';
import { api, streamUrl } from '/ui/js/api.js';
import { createPlayer, describePlayback } from '/ui/js/player.js';
import { session, hasNativePlayer, effectivePrefs } from '/ui/js/state.js';
import { clock, langName, qualityWord, codecName, episodeLabel, maturityLabel, size as fmtSize,
  releasePrints, releaseLooksStretched } from '/ui/js/format.js';
import { token, px } from '/ui/js/theme.js';
import { setFeatureVisible, setSurfaceLive } from '/ui/js/video.js';
import { readPartySeat, clearPartySeat } from '/ui/js/screens/party.js';
import { pushHandler, popHandler } from '/ui/js/input.js';
import { themeScreen, themeSlot } from '/ui/js/components/screen.js';
import { themeTemplates } from '/ui/js/components/screen-contract.js';
import { scenixButton } from '/ui/js/components/button.js';

const playerPresentation = themeTemplates.player.presentation;


// An intro window is data from the hub, not a guess from the clock. The old 5 s..90 s window put a
// Skip intro button over the first minute and a half of every series, whether or not it had an intro.
const SKIP_DEFAULT_LENGTH = 90000;
const NEXT_WINDOW = 7000;       // spec B: the next-episode card appears in the last 7 s
/* How far the playhead must travel from where the frozen-copy card went up before the picture counts
   as moving again: "playing" alone is a flag a frozen stream can still wear, and answering the card
   on the flag pulled it down the moment it appeared. */
const STUCK_RESUME_MS = 1000;

/* build 96 loop: one parked film at a time. When a player screen is disposed while its picture rides in
   the system's picture-in-picture window, the parts of the teardown that would pull the stream out of
   the element are held back here instead — timers, listeners, and the promise that the resume point
   keeps following the parked playhead. The next player screen consumes it before building anything;
   closing the floating window ends the ride the same way Back would. One entry, because js/video.js
   owns exactly one feature element: a second park would have nowhere to put its film. */
let parkedTeardown = null;

export function screen(ctx, identity) {
  // A film parked by the last player screen (its picture left into the floating window) hands its
  // element over to this screen: release the held teardown first so no timer of the old screen outlives
  // the hand-over. The element itself stays connected — js/video.js reuses it — and whatever this
  // screen negotiates next simply takes over the same nodes. The picture comes home with the viewer:
  // a film that was riding in the corner plays on the page again, not twice over.
  /* build 96 loop follow-up: the hand-over also carries the playhead. The element kept the film's own
     clock alive through the whole ride — every second that advanced in the corner is in it — while the
     hub's progress store only knows what the last screen managed to post, and masks entries entirely for
     a profile whose maturity rule hides the title. So the next screen reads the clock off the element
     itself before negotiating, and aims the new copy at exactly where the floating window left it. */
  let consumedParkMs = null;
  if (parkedTeardown) {
    const release = parkedTeardown; parkedTeardown = null; release();
    const held = document.querySelector('#video-host video');
    if (held && held.currentTime > 0) consumedParkMs = Math.round(held.currentTime * 1000);
    if (document.pictureInPictureElement && document.exitPictureInPicture) {
      void document.exitPictureInPicture().catch(() => {});
    }
  }
  const spec = session.pendingPlay?.identity === identity ? { ...session.pendingPlay } : { identity };
  const profile = session.profile?.id;
  const isTubeClip = /^yt:[A-Za-z0-9_-]{11}$/.test(identity);
  const native = hasNativePlayer();
  const root = themeScreen('player', native ? 'screen player' : 'screen player browser-player');
  let waitingForTap = false;
  let trackedPosition = null;
  let elapsedWatch = 0;
  let savedWatch = 0;
  let postedPosition = null;
  let pendingProgress = null;
  let progressAttemptAt = 0;

  /* The hub's own word for the title decides what the floor looks like. A channel is a live feed: there is
     no position to scrub to, so no line to scrub and no buttons that move along it. A series has a next
     episode waiting; a feature does not. A stream that has not reported a length yet is a different thing
     again — that is the `live` flag below, and it only ever decides whether the bar can be moved along,
     never which controls exist. */
  const kind = String(spec.type || '').toLowerCase()
    // An episode window only ever arrives with a series, so a route that carries one is a series even if the
    // hand-off forgot to say so.
    || (spec.season || spec.episode ? 'series' : '');
  let isLiveFeed = kind === 'channel' || kind === 'live';
  const isSeries = kind === 'series';

  /* ---------------------------------------------------------------- picture */

  // In the browser path the feature element is already on the page and only needs to be allowed to paint.
  // In the shell it was never appended at all; the transparent background is the whole contract.
  const player = createPlayer();
  // A debug flag on the address hands the controller to the console: evidence scripts need to raise bus
  // events by hand (a refusal over a moving picture) exactly as the real ones would, not guess at them.
  if (/[?&]debug=1/.test(location.search)) window.__scenixPlayer = player;
  if (native) setSurfaceLive(true); else setFeatureVisible(true);

  /* ------------------------------------------------------------------ nodes */

  const stage = el('div', { class: 'ply-stage' });

  const title = el('div', { class: 'pt', text: spec.title || '' });
  // A hand-off that carries an episode window but not its label still has to say which episode is playing.
  const subtitle = el('div', { class: 'ps',
    text: spec.subtitle || (spec.season && spec.episode ? episodeLabel(spec.season, spec.episode) : '') });
  // The certificate and its chip line render only on evidence: a rating tier guessed from the title is
  // not a fact about the item. ratingEvidence travels with the hand-off (app.js) and arrives with the
  // hub's meta answers; without it the player says nothing about maturity instead of inventing a warning.
  const evidenced = (rec) => !!rec && !!rec.ratingEvidence
    && Array.isArray(rec.advisories) && rec.advisories.length > 0;
  const cert = evidenced(spec) ? maturityLabel(spec) : '';
  const advisories = evidenced(spec) ? spec.advisories : [];
  // A channel says so beside its own name too, not only in the transport mark that fades with the bar —
  // the same habit as the native player's red LIVE badge. If the hub names the feed later (a deep link or
  // a zap played by identity), the target handler inserts this where a card's certificate sits.
  const liveBadge = el('span', { class: 'plive', text: 'LIVE' });
  const content = el('div', { class: 'pcontent' },
    isLiveFeed ? liveBadge : null,
    el('span', { class: 'pccert', text: cert, hidden: !cert || isLiveFeed }),
    advisories.length ? el('span', { class: 'pcadv', text: advisories.join(' · ') }) : null);
  const status = el('div', { class: 'ply-status', role: 'status' });
  /* The status line keeps the top of the picture: it has to be able to say "stalled", "playing the copy you
     picked" or "subtitles are off" without moving the transport out from under anyone's ring. What the
     picture *is* — its name, the channel's LIVE pill, the certificate — rides the bottom bar above the
     timeline instead, which is where the television's player puts that line. Two clients, one line-up. */
  const hud = el('div', { class: 'ply-hud ply-fade' },
    el('div', { class: 'right' }, status));
  const resolution = el('span', { class: 'ply-resolution', hidden: true });
  const titleRow = themeSlot(root, 'title', el('div', { class: 'ply-title ply-fade' }, title, content, subtitle, resolution));
  const top = el('div', { class: 'ply-top ply-fade' });

  /* Watch parties ride along into the film: a viewer seated in a room keeps that seat while the picture
     plays, and the player says so beside the certificate instead of hiding it in another screen. The push
     below names what is on screen once per attach; the slow beat keeps the roster's playhead honest
     without a socket the hub does not own. A seat the hub has forgotten answers unknown-member, and the
     pill leaves quietly rather than pretending the room still waits. */
  const partySeat = readPartySeat();
  let partyBeat = null;
  let partyPill = null;
  const partyDrop = (e) => {
    const err = e && e.body && e.body.error;
    if (err === 'unknown-member' || err === 'no-room') {
      clearPartySeat();
      partyAlive = false;
      if (partyPill) partyPill.hidden = true;
      if (partyBeat) clearInterval(partyBeat);
      partyBeat = null;
      if (partyPull) clearInterval(partyPull);
      partyPull = null;
    }
  };
  const partyPush = (body) => {
    if (!partySeat) return;
    void api.partySync(partySeat.code, Object.assign({ memberId: partySeat.memberId }, body)).catch(partyDrop);
  };
  /* Following is the other half of a room. The pull below looks at where the room says the playhead stands
     and only moves this screen when someone else moved it first, by more than jitter, and not within a few
     seconds of this screen's own touch - otherwise two viewers seeking back and forth would fight over one
     film. Every applied move says so in the status line, because a picture jumping without a word reads as
     a bug even when the room caused it. */
  let partyAlive = true;
  let partyPull = null;
  let partyLocalTouchAt = 0;
  let partyFollowedAt = -1;
  let partyKnownContent = spec.identity || '';
  let partyCard = null;
  let partyCardTimer = 0;
  let partyOffered = null;
  const hidePartyCard = () => {
    if (partyCardTimer) { clearTimeout(partyCardTimer); partyCardTimer = 0; }
    if (partyCard) partyCard.hidden = true;
  };
  /* A member putting a different film on screen is an offer, not a command: the card names who and what,
     and dies of its own accord after twelve seconds because a room that keeps asking becomes noise.
     Following carries the name along so the next top line is right before the hub answers again. */
  const showPartyCard = (who, identity, label) => {
    if (!partyCard) return;
    partyOffered = { identity, label: label || identity };
    partyCard.querySelector('.ply-party-follow-txt').textContent =
      who + ' put ' + (label || identity) + ' on screen';
    partyCard.hidden = false;
    if (partyCardTimer) clearTimeout(partyCardTimer);
    partyCardTimer = setTimeout(hidePartyCard, 12000);
  };
  if (partySeat) {
    partyPill = el('button', {
      class: 'ply-party', type: 'button', title: 'You are seated in a watch-party room',
      text: 'room ' + String(partySeat.code).toUpperCase(),
      onclick: () => ctx.navigate('party'),
    });
    focus.focusable(partyPill);
    content.appendChild(partyPill);
    partyCard = el('div', { class: 'ply-party-follow', hidden: true },
      el('span', { class: 'ply-party-follow-txt' }),
      el('div', { class: 'ply-party-follow-btns' },
        focus.focusable(scenixButton({ label: 'Follow', kind: 'primary', press: () => {
          const off = partyOffered;
          hidePartyCard();
          if (off) ctx.play({ identity: off.identity, title: off.label });
        } })),
        focus.focusable(scenixButton({ label: 'Stay here', kind: 'ghost', press: () => hidePartyCard() }))));
    partyPush({ identity: spec.identity, label: spec.title || (title.textContent || '') });
    partyBeat = setInterval(() => {
      const st = player.state();
      partyPush({ positionMs: Math.max(0, Math.round(st.positionMs) || 0), playing: Boolean(st.playing) });
    }, 15000);
    // A beat reports where this screen stands; it does not move it. Only a real seek or a play/pause marks
    // a local touch, and those are marked here rather than guessed from position events.
    const nativeSeek = player.seek.bind(player);
    player.seek = (ms) => { partyLocalTouchAt = performance.now(); return nativeSeek(ms); };
    partyPull = setInterval(() => {
      if (!partyAlive || !partySeat) return;
      void api.partyState(partySeat.code).then((st) => {
        if (!partyAlive || !st || !st.pos) return;
        const pos = st.pos;
        const mine = player.state();
        if (pos.by !== partySeat.memberId && pos.at > partyFollowedAt && performance.now() - partyLocalTouchAt > 5000) {
          const delta = Math.abs(pos.positionMs - (Number(mine.positionMs) || 0));
          const jumped = delta > 4000;
          const flipped = Boolean(pos.playing) !== Boolean(mine.playing);
          if (jumped || flipped) {
            partyFollowedAt = pos.at;
            if (jumped) player.seek(Math.max(0, Math.round(pos.positionMs)));
            if (flipped) togglePlayback();
            const mover = (st.members || []).find((m) => m.id === pos.by);
            const who = mover ? mover.name : 'The room';
            const say = [];
            if (jumped) say.push('moved the playhead to ' + clock(pos.positionMs));
            if (flipped) say.push(pos.playing ? 'started it' : 'paused it');
            setStatus(who + ' ' + (say.join(' and ') || 'moved'), 'wait');
          }
        }
        if (st.content && st.content.identity && st.content.identity !== partyKnownContent) {
          partyKnownContent = st.content.identity;
          const who = (st.members || []).find((m) => m.id === (pos.by || ''));
          showPartyCard(who ? who.name : 'Someone', st.content.identity, st.content.label);
        }
      }).catch(() => {});
    }, 5000);
  }

  /*
    The television is always told what it is playing, because the screen that launched it names the thing. A
    deep link typed into a browser, or a channel reached by identity, arrives with an address and nothing
    else, and then the identity line says "Not rated" over a blank where a name should be. So the name is
    looked up: first in the shelf this device is already holding, which costs nothing, then from the hub. A
    player that cannot say what it is showing reads as a broken player even when the film is fine.
  */
  if (!spec.title || !cert) {
    const cached = ((session.home && session.home.rows) || [])
      .flatMap((r) => r.items || [])
      .find((x) => x.identity === identity);
    const fills = (rec) => !!rec && ((!spec.title && rec.title) || (!cert && evidenced(rec)));
    const fill = (rec) => {
      if (!rec) return;
      if (!spec.title && rec.title) title.textContent = spec.title = rec.title;
      if (!cert && evidenced(rec)) {
        const word = maturityLabel(rec);
        if (word) {
          const badge = content.querySelector('.pccert');
          badge.textContent = word;
          badge.hidden = isLiveFeed;
        }
      }
    };
    if (fills(cached)) fill(cached);
    else api.meta(identity, session.profile && session.profile.id).then(fill, () => {});
  }

  // The theme owns how far a seek jumps; a label that promises ten seconds while the token says thirty
  // is a lie on every box that retunes it.
  const SEEK_BACK = Math.max(1000, Number(token('player', 'seekBackMs', 10000)) || 10000);
  const SEEK_FWD = Math.max(1000, Number(token('player', 'seekForwardMs', 30000)) || 30000);

  const buf = el('i', { class: 'buf' });
  const fill = el('i', { class: 'pl' });
  // A decorative layer of minute marks, drawn once per duration: a faint tick every twenty minutes and
  // a stronger one on every hour. It sits above the fills and below the knob, never takes a pointer,
  // and empties whenever the title has no length — a live channel has nothing to mark.
  const ticks = el('i', { class: 'tk', 'aria-hidden': 'true' });
  const knob = el('i', { class: 'kn' });
  const trk = themeSlot(root, 'timeline', el('div', {
    class: 'trk', role: 'slider', 'aria-label': 'Seek',
    'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0,
    dataset: { component: 'molecule.seek-bar' },
  }, buf, fill, ticks, knob));
  const tLeft = el('span', { text: '0:00' });
  const tRight = el('span', { text: '' });
  const pbtn = (name, cls, label, press, ico = name) => {
    const b = scenixButton({
      label, kind: 'ghost', className: `pbtn ${cls}`, press,
      content: [icon(ico, { solid: name === 'play' }), el('span', { class: 'lbl', text: label })],
    });
    b.title = label;
    focus.focusable(b);
    b.addEventListener('focus', () => sayFor(b));
    return b;
  };
  const btnBack = pbtn('back', '', 'Back', () => { if (openKind) backOut(); else ctx.back(); });
  const btnRew = pbtn('rew', 'rewind', `Back ${Math.round(SEEK_BACK / 1000)} seconds`, () => {
    player.seekBy(-SEEK_BACK);
    showGhost();
  }, 'rew');
  const btnPlay = pbtn('play', 'play', 'Play', () => togglePlayback());
  // js/icons.js spells this glyph `fwd`; asking for `forward` drew an empty circle where Next belongs.
  const btnNext = pbtn('fwd', 'ply-next', 'Next episode', () => playNext());
  const tool = (name, label, press) => {
    const b = scenixButton({
      label, kind: 'ghost', className: 'iconbtn', press,
      content: [icon(name), el('span', { text: label }), el('b', { class: 'val' })],
    });
    b.title = label;
    focus.focusable(b);
    b.addEventListener('focus', () => sayFor(b));
    return b;
  };
  const chip = (label, primary, press) => focus.focusable(scenixButton({
    label, kind: primary ? 'primary' : 'secondary', className: `ply-chip${primary ? ' go' : ''}`, press,
  }));
  const btnSub = tool('cc', 'Subtitles', () => openMenu('sub', btnSub));
  const btnAudio = tool('audio', 'Audio', () => openMenu('audio', btnAudio));
  const btnSpeed = tool('speed', 'Speed', () => openMenu('speed', btnSpeed));
  const btnQuality = tool('globe', 'Quality', () => openMenu('quality', btnQuality));
  /* The television carries a Stream stats button over the same bar, and the web player keeps it too: what
     this browser itself saw - decoded picture size, dropped frames, how far ahead the buffer stands. These
     are the numbers that answer "why is my picture stuttering" without asking the viewer to open devtools,
     and they describe this machine and this network, which no hub-side measurement can vouch for. */
  const btnStats = tool('pulse', 'Stats', () => openMenu('stats', btnStats));

  /*
   * The film arrives with its own shape, and the television letters it into the black rather than cropping
   * the top and bottom of the picture away. That is the default here too, and the one control that changes
   * it is the one the television has: Picture size, cycling letterboxed to full-screen. A native surface
   * draws its own picture, so the button is not offered where pressing it would do nothing.
   */
  const ASPECTS = [['', 'Fit'], ['fill', 'Fill'], ['zoom', 'Zoom']];
  let aspectAt = 0;
  const btnAspect = native ? null : tool('expand', 'Picture size', () => {
    aspectAt = (aspectAt + 1) % ASPECTS.length;
    const [cls, label] = ASPECTS[aspectAt];
    const host = document.getElementById('video-host');
    if (host) {
      host.classList.toggle('fill', cls === 'fill');
      host.classList.toggle('zoom', cls === 'zoom');
    }
    const v = btnAspect.querySelector('.val');
    if (v) v.textContent = label;
    btnAspect.setAttribute('aria-label', 'Picture size · ' + label);
    setStatus(`Picture size · ${label}`, null);
  });
  if (btnAspect) {
    const v = btnAspect.querySelector('.val');
    if (v) v.textContent = ASPECTS[0][1];
  }
  /* Fullscreen is the browser player's counterpart to the television's picture control: the same kind of
     icon button on the bar, riding beside Picture size where the native row keeps its picture affordance.
     The native shell is already the whole screen, so the button exists only where pressing it can do
     something. Phones whose browser lacks Element.requestFullscreen (older iOS Safari) get the same
     button backed by the video element's own webkit fullscreen, so the affordance never vanishes on
     mobile. The television has no fullscreen key to match - its key dispatch has none - so this adds
     no shortcut either; the browser's own Escape leaves fullscreen. */
  const fsVideo = () => document.querySelector('#video-host video');
  const docFullscreen = typeof document.body.requestFullscreen === 'function' && document.fullscreenEnabled !== false;
  const iosVideoFullscreen = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const canFullscreen = !native && (docFullscreen || iosVideoFullscreen);
  const fsActive = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  /* The element's own player comes first on the iOS family. It is the platform's projector: it turns
     with the device, carries the position already reached into the projection, and keeps the one media
     pipeline running — the same element and the same address throughout, nothing re-opened. Page-level
     requestFullscreen exists on newer iOS as well, but there it projects an empty page shell around a
     small inline picture, which reads as a button that does nothing. Everywhere else the page is
     projected whole, chrome and films included. */
  function enterFullscreen() {
    const v = fsVideo();
    if (iosVideoFullscreen && v && typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); return; } catch (e) { /* fall through to the page */ }
    }
    if (docFullscreen) void document.body.requestFullscreen().catch(() => {});
    else if (v && typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); } catch { /* already projecting */ }
    }
  }
  function exitFullscreen() {
    if (document.fullscreenElement) {
      if (document.exitFullscreen) void document.exitFullscreen().catch(() => {});
    } else if (document.webkitFullscreenElement) {
      const v = fsVideo();
      if (v && typeof v.webkitExitFullscreen === 'function') {
        try { v.webkitExitFullscreen(); } catch { /* ignore */ }
      }
    }
  }
  const btnFullscreen = canFullscreen ? tool('fullscreen', 'Fullscreen', () => {
    if (fsActive()) exitFullscreen();
    // The whole body is the player: the film lives in #video-host behind the stage, and the chrome,
    // sheets and dialogs live in front of it. Projecting any one piece would strand the others, so
    // the button projects the page - except on the video-backed path, which projects the picture.
    else enterFullscreen();
  }) : null;
  /* Handing the picture back can leave the inline element parked: the platform player releases the
     media when it closes, and the page's clock does not always start again with it. If the film was
     playing when the projection began and no pause arrived in between, it resumes the moment the page
     owns the picture again. */
  let resumeOnExit = false;
  function paintFullscreen() {
    if (!btnFullscreen) return;
    const on = fsActive();
    const svg = btnFullscreen.querySelector('svg');
    const lbl = btnFullscreen.querySelector('span');
    if (svg) svg.replaceWith(icon(on ? 'fullscreenExit' : 'fullscreen'));
    if (lbl) lbl.textContent = on ? 'Exit fullscreen' : 'Fullscreen';
    btnFullscreen.title = on ? 'Exit fullscreen' : 'Fullscreen';
    btnFullscreen.setAttribute('aria-label', btnFullscreen.title);
    if (on) { resumeOnExit = !!player.state().playing; return; }
    const v = fsVideo();
    if (resumeOnExit && v && v.paused) void v.play().catch(() => {});
    resumeOnExit = false;
  }
  if (btnFullscreen) {
    document.addEventListener('fullscreenchange', paintFullscreen);
    document.addEventListener('webkitbeginfullscreen', paintFullscreen);
    document.addEventListener('webkitendfullscreen', paintFullscreen);
  }
  /* build 96 loop borrow from the reference app's mini player: the film leaves the page but stays on screen. The
     system's own picture-in-picture window carries the very same element — same decoder, same clock,
     same position — so nothing is handed over and nothing has to resume: bring the page back and the
     film is exactly where it was left. Where the browser cannot float a window (the native shell
     decodes outside the page; an old browser has no API at all) the button is not offered, because an
     affordance that does nothing is worse than no affordance. */
  const pipActive = () => !!(document.pictureInPictureElement || document.webkitPictureInPictureElement);
  const canPip = !native && typeof HTMLVideoElement !== 'undefined'
    && typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function'
    && document.pictureInPictureEnabled !== false;
  async function togglePip() {
    const v = fsVideo();
    if (!v) return;
    try {
      if (pipActive()) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch (e) {
      // The two honest refusals: the press was not counted as a gesture, or the film has not drawn its
      // first metadata yet. Both disappear on the next press once the picture exists.
      setStatus('Picture-in-picture could not open — press again once the picture appears', null);
    }
  }
  const btnPip = canPip ? tool('pip', 'Picture-in-picture', () => { void togglePip(); }) : null;
  function paintPip() {
    if (!btnPip) return;
    const on = pipActive();
    const txt = on ? 'Leave picture-in-picture' : 'Picture-in-picture';
    const lbl = btnPip.querySelector('span');
    if (lbl) lbl.textContent = txt;
    btnPip.title = txt;
    btnPip.setAttribute('aria-label', txt);
    btnPip.classList.toggle('on', on);
  }
  if (btnPip) {
    document.addEventListener('enterpictureinpicture', paintPip);
    document.addEventListener('leavepictureinpicture', paintPip);
  }
  /* Turning the phone sideways projects the player by itself, and turning it back stands the page down
     again - but only while we were the ones who rotated it, so a manual Exit sticks. */
  const landscapeQuery = !native && typeof window.matchMedia === 'function'
    ? window.matchMedia('(orientation: landscape)') : null;
  let rotatedByUs = false;
  function onOrientation() {
    if (!landscapeQuery || !canFullscreen) return;
    const v = fsVideo();
    const playing = !!(v && !v.paused && v.readyState >= 2);
    const active = fsActive();
    if (landscapeQuery.matches && playing && !active) { enterFullscreen(); rotatedByUs = true; }
    else if (!landscapeQuery.matches && active && rotatedByUs) { exitFullscreen(); rotatedByUs = false; }
    if (!landscapeQuery.matches) rotatedByUs = false;
  }
  if (landscapeQuery) landscapeQuery.addEventListener('change', onOrientation);
  const btnEp = (isSeries && !isLiveFeed) ? tool('list', 'Episodes', () => openMenu('episodes', btnEp)) : null;

  /* Two rows and no panel: where the programme is (elapsed, the line, what is left) and what you can do to it
     (the transport at one end, the menus that open panels at the other). The scrims app.css fades over the top
     and bottom of the picture are the whole background — a painted surface on top of those reads as a box
     floating in the film. Nothing here carries a `data-nav` band: the ring walks these controls by geometry,
     which is only safe while they are all on the same floor, so every one of them lives inside the chrome that
     fades in and out together. */
  const times = el('div', { class: 'times' }, trk);
  // The clock belongs at the end of the control row - `0:00 / 1:37:20`, where the eye finishes the line -
  // not pinned to the two ends of the timeline, which is the television's arrangement and reads better
  // beside the buttons it describes.
  const clockLine = el('span', { class: 'ptimes' }, tLeft, tRight);

  // The scrub preview Netflix answers every Left/Right with: the time you landed on, shown over the
  // picture just above the bar, fading out by itself. Thumbnails would need a seekable sprite endpoint
  // the hub does not serve yet, so the honest version is the timestamp.
  const ghost = el('div', { class: 'ply-ghost' });
  ghost.hidden = true;
  root.appendChild(ghost);
  let ghostTimer = null;
  /* The bar stacks itself differently at every size — one row on a television, wrapped rows on a tablet,
     two rows with the picture-in-picture key beneath on a desktop browser — so any plate that means "just
     above the bar" has to ask the bar where its top edge actually is. A fixed offset tuned to the
     single-row arrangement landed this timestamp on top of the audio chip whenever the bar grew taller. */
  function placeAboveBar(node, gapPx) {
    const bar = root.querySelector('.ply-bar');
    const r = bar && bar.getBoundingClientRect();
    if (!r || !r.height) return;
    node.style.bottom = `${Math.round(window.innerHeight - r.top + (gapPx || 0))}px`;
  }
  /* The element reports its length only once metadata lands, which on a cold copy is after every press
     that matters most has already happened: the shelf knew the runtime long ago, so the bar answers from
     the record until the copy measures itself instead of refusing seeks in silence during the boot wait. */
  function durKnown() {
    const d = Number(player.state().durationMs);
    if (d > 0) return d;
    const t = player.target;
    return t && Number(t.durationMs) > 0 ? Number(t.durationMs) : 0;
  }
  function showGhost() {
    const st = player.state();
    const dur = durKnown();
    if (live || isLiveFeed || !dur) return;
    ghost.textContent = clock(Math.max(0, Math.min(dur, Number(st.positionMs) || 0)));
    ghost.hidden = false;
    placeAboveBar(ghost, 10);
    if (ghostTimer) clearTimeout(ghostTimer);
    ghostTimer = setTimeout(() => { ghost.hidden = true; }, 1400);
  }

  /* ------------------------------------------------------------------ gestures */

  // build 96 loop: a phone in someone's hand has no remote and no keyboard, and until now the only way
  // to move through a film was to open the bar and aim at a thin strip. The habits every streaming app
  // trained everyone on live here instead: double-tap either half jumps ten seconds, a vertical drag is
  // volume on the left and brightness on the right, a horizontal drag scrubs with the same timestamp the
  // keyboard seek shows. One pointer stream decides its own mode by distance, so a tap never turns into
  // a scrub by accident and a drag never doubles as a jump.
  const gestBubble = el('div', { class: 'gest-bubble' });
  gestBubble.hidden = true;
  root.appendChild(gestBubble);
  let gestBubbleTimer = null;
  function showGesture(text) {
    gestBubble.textContent = text;
    gestBubble.hidden = false;
    placeAboveBar(gestBubble, 64);
    if (gestBubbleTimer) clearTimeout(gestBubbleTimer);
    gestBubbleTimer = setTimeout(() => { gestBubble.hidden = true; }, 900);
  }
  let brightness = 1;
  function applyBrightness(v) {
    brightness = Math.min(1.25, Math.max(0.35, v));
    const vEl = document.querySelector('#video-host video');
    if (vEl) vEl.style.filter = brightness === 1 ? '' : `brightness(${brightness.toFixed(2)})`;
    return brightness;
  }
  const gest = { id: null, x0: 0, y0: 0, t0: 0, mode: '', lastTapAt: 0, vol0: 0, bri0: 1, anchorMs: 0 };
  stage.style.touchAction = 'none';
  stage.addEventListener('pointerdown', (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    gest.id = ev.pointerId;
    gest.x0 = ev.clientX; gest.y0 = ev.clientY; gest.t0 = Date.now();
    gest.mode = '';
    const vol = player.volume();
    gest.vol0 = vol ? vol.volume : 1;
    gest.bri0 = brightness;
    gest.anchorMs = Number(player.state().positionMs) || 0;
    try { stage.setPointerCapture(ev.pointerId); } catch (e) { /* capture optional */ }
  });
  stage.addEventListener('pointermove', (ev) => {
    if (gest.id !== ev.pointerId) return;
    const dx = ev.clientX - gest.x0;
    const dy = ev.clientY - gest.y0;
    const box = stage.getBoundingClientRect();
    if (!gest.mode) {
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.4) gest.mode = 'scrub';
      else if (Math.abs(dy) > 14) gest.mode = 'slide';
      else return;
    }
    if (gest.mode === 'scrub') {
      const dur = durKnown();
      if (dur <= 0) return;
      const at = Math.max(0, Math.min(dur, gest.anchorMs + (dx / Math.max(1, box.width)) * dur));
      player.seek(Math.round(at));
      showGesture(clock(Math.round(at)));
    } else if (gest.mode === 'slide') {
      if (gest.x0 < box.left + box.width / 2) {
        const vol = player.volume();
        if (vol) {
          player.setVolume(Math.min(1, Math.max(0, gest.vol0 - dy / Math.max(1, box.height))));
          flashVolume();
        }
      } else {
        showGesture('Brightness ' + Math.round(applyBrightness(gest.bri0 - dy / Math.max(1, box.height)) * 100) + '%');
      }
    }
  });
  function endGesture(ev) {
    if (gest.id !== ev.pointerId) return;
    const quick = Date.now() - gest.t0 < 300;
    const still = !gest.mode;
    gest.id = null;
    const mode = gest.mode;
    gest.mode = '';
    if (!quick || !still || live || isLiveFeed) return;
    // Two taps inside one habit window are a jump; one tap stays the chrome toggle it always was.
    const now = Date.now();
    if (now - gest.lastTapAt < 320) {
      gest.lastTapAt = 0;
      const box = stage.getBoundingClientRect();
      const side = ev.clientX < box.left + box.width / 2 ? -1 : 1;
      player.seekBy(side * 10_000);
      showGesture(side < 0 ? '-10 sec' : '+10 sec');
      showGhost();
    } else {
      gest.lastTapAt = now;
    }
  }
  stage.addEventListener('pointerup', endGesture);
  stage.addEventListener('pointercancel', () => { gest.id = null; gest.mode = ''; });
  // A channel has no position to move along, so the line that shows one is replaced by the only fact that
  // stream supports: it is happening now.
  const liveMark = el('div', { class: 'live-mark' }, el('i', { class: 'dot' }), el('span', { text: 'Live' }));
  /* One quiet line above the transport names whichever control the ring is standing on. The words under the
     buttons were dropped because they fit three huge circles and nothing else, so without this a focused
     glyph is anonymous — and this is exactly how the television's player says it too. */
  const hintLine = el('div', { class: 'ply-hint' });
  const sayFor = (b) => {
    const name = b.getAttribute('aria-label') || '';
    hintLine.textContent = name;
    b.addEventListener('blur', () => { if (hintLine.textContent === name) hintLine.textContent = ''; }, { once: true });
  };
  const buttons = {
    PLAY: btnPlay, BACK_10: btnRew, SUBTITLES: btnSub, AUDIO: btnAudio, SPEED: btnSpeed,
    QUALITY: btnQuality, PICTURE_SIZE: btnAspect, STATS: btnStats, NEXT: btnNext, EPISODES: btnEp,
  };
  const dividers = new Map();
  const transport = themeSlot(root, 'transport', el('div', {
    class: 'pbtns', role: 'group', 'aria-label': 'Playback controls', 'data-nav': 'h',
  }));
  for (const key of playerPresentation.householdTransport) {
    const control = buttons[key];
    if (!control) continue;
    if (playerPresentation.dividersBefore.includes(key)) {
      const divider = el('span', { class: 'ply-div', 'aria-hidden': 'true' });
      dividers.set(key, divider);
      transport.appendChild(divider);
    }
    control.dataset.control = key;
    transport.appendChild(control);
    // The browser's fullscreen button rides with the picture control, where the native row keeps its
    // picture affordance. The picture-in-picture seat belongs to the same family of projections.
    if (key === 'PICTURE_SIZE' && btnFullscreen && !btnFullscreen.isConnected) {
      btnFullscreen.dataset.control = 'FULLSCREEN';
      transport.appendChild(btnFullscreen);
      if (btnPip && !btnPip.isConnected) {
        btnPip.dataset.control = 'PIP';
        transport.appendChild(btnPip);
      }
    }
  }
  // A theme row without a picture slot still gets the button: the row simply ends with it.
  if (btnFullscreen && !btnFullscreen.isConnected) {
    btnFullscreen.dataset.control = 'FULLSCREEN';
    transport.appendChild(btnFullscreen);
  }
  if (btnPip && !btnPip.isConnected) {
    btnPip.dataset.control = 'PIP';
    transport.appendChild(btnPip);
  }
  const bar = el('div', { class: 'ply-bar' }, liveMark, times, hintLine,
    el('div', { class: 'ply-controls' }, transport, clockLine));
  top.appendChild(btnBack);
  const bottom = el('div', { class: 'ply-bottom ply-fade' }, titleRow, bar);
  // The room's offer sits between the title row and the transport: above what it offers to move, below the
  // names of the film it offers to change. It hides itself until a member actually changes something.
  if (partyCard) bottom.insertBefore(partyCard, bar);

  function syncTransport() {
    for (const key of playerPresentation.liveHidden) {
      if (buttons[key]) buttons[key].hidden = isLiveFeed;
    }
    root.dataset.mode = isLiveFeed ? 'live' : 'vod';
    times.hidden = isLiveFeed;
    clockLine.hidden = isLiveFeed;
    liveMark.hidden = !isLiveFeed;
    if (btnEp) btnEp.hidden = isLiveFeed;
    btnNext.hidden = isLiveFeed || !isSeries || !nextEpisode();
    if (dividers.has('NEXT')) dividers.get('NEXT').hidden = btnNext.hidden;
    if (isLiveFeed) content.querySelector('.pccert').hidden = true;
  }

  /* An intro is a thing the hub marks on an episode, and the first frame of a film has not been watched long
     enough for anyone to want out of it. So the button starts put away — `gone` is opacity 0, which is also
     how focus.js decides a control is not there — and only a position report that lands inside an intro brings
     it back. */
  let skipToMs = 0;
  const skip = themeSlot(root, 'skip', scenixButton({
    label: 'Skip intro', className: 'skip gone',
    press: () => { if (skipToMs > 0) { player.seek(skipToMs); showGhost(); } hideSkip(); },
  }));
  focus.focusable(skip);
  let skipShown = false;

  const nextUp = themeSlot(root, 'cards', el('div', { class: 'nextup ply-fade' }));
  nextUp.hidden = true;

  /* Behind-live: a channel carried through the hub carries a seekable window, and a viewer who joins
     late sits behind its edge. The chip names the distance and offers the edge itself. It exists only
     where the backend reports a seekable end - the shell reports none, and a chip claiming a wall that
     is not there would be worse than no chip at all. */
  function deltaWord(ms) {
    const s = Math.round(Math.abs(ms) / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m}m ${r}s` : `${m}m`;
  }
  let behindText = null;
  const goLiveNow = () => {
    const st = player.state();
    const edge = Number(st.seekableEndMs) || 0;
    const pos = Number(st.positionMs) || 0;
    // Land one second inside the reported edge: the remuxed edge is the last produced fragment, not a
    // promise, so pressing exactly the wall can leave the chip standing.
    if (edge > 0) { player.seek(Math.max(pos, edge - 1000)); showGhost(); }
    behindWrap.hidden = true;
  };
  const behindWrap = el('div', { class: 'ply-behind ply-fade', hidden: true },
    focus.focusable(scenixButton({
      label: 'Behind live', kind: 'secondary', className: 'ply-chip', press: goLiveNow,
      content: [(behindText = el('span', { text: 'Behind live' }))],
    })),
    focus.focusable(scenixButton({
      label: 'Go live', kind: 'primary', className: 'ply-chip go', press: goLiveNow,
      content: [el('span', { text: 'Go live' })],
    })));
  root.appendChild(behindWrap);

  function updateBehind() {
    if (!isLiveFeed) { behindWrap.hidden = true; return; }
    const st = player.state();
    const edge = Number(st.seekableEndMs) || 0;
    const lag = edge > 0 ? edge - (Number(st.positionMs) || 0) : 0;
    if (edge > 0 && lag > 3000) {
      behindWrap.hidden = false;
      if (behindText) behindText.textContent = `Behind live +${deltaWord(lag)}`;
    } else {
      behindWrap.hidden = true;
    }
  }

  /* Hover-scrub: a mouse or pen pointed along the timeline previews the time under the cursor. The
     bubble is portalled to the body so it floats above every piece of chrome, never takes a pointer of
     its own, and is removed when this screen is disposed. Touch never arms it. */
  const tip = el('div', { class: 'ply-tip', 'aria-hidden': 'true', hidden: true });
  document.body.appendChild(tip);
  // Borrowed from the reference app: the bubble answers with the picture under the cursor, not only its clock. A
  // hidden video element seeks the playing source in ten-second buckets and paints each landed frame
  // into the bubble's canvas; the main film never notices - this element keeps its own buffer - and
  // while the film itself waits on bytes everything stands down, because two streams opening at once
  // is how a shallow stall becomes a deep one. Buckets cache per source, so sweeping back over ground
  // already seen costs no second open, and a page without a readable source keeps the clock alone.
  const tipCanvas = el('canvas', { width: '320', height: '180' });
  const tipTime = el('span');
  tip.appendChild(tipCanvas);
  tip.appendChild(tipTime);
  const pv = document.createElement('video');
  pv.muted = true;
  pv.playsInline = true;
  pv.preload = 'auto';
  pv.setAttribute('aria-hidden', 'true');
  Object.assign(pv.style, {
    position: 'fixed', left: '-9999px', top: '0', width: '320px', height: '180px', pointerEvents: 'none',
  });
  document.body.appendChild(pv);
  const tipFrames = new Map();   // bucket ms -> painted canvas
  let tipKey = '';               // which source URL the cache belongs to
  let tipWant = null;            // the bucket the cursor points at right now
  let tipBusy = false;
  let tipPauseUntil = 0;
  let tipWatching = false;
  function tipPaint(ms) {
    const c = tipFrames.get(ms);
    if (!c) return false;
    const ctx = tipCanvas.getContext('2d');
    ctx.clearRect(0, 0, tipCanvas.width, tipCanvas.height);
    ctx.drawImage(c, 0, 0);
    tipCanvas.hidden = false;
    return true;
  }
  function tipLand() {
    tipBusy = false;
    const b = Number(pv.dataset.bucket);
    if (!Number.isFinite(b)) return;
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 180;
    try {
      c.getContext('2d').drawImage(pv, 0, 0, 320, 180);
    } catch (_) {
      return;   // a zero-size or unreadable frame leaves the clock as the whole answer
    }
    tipFrames.set(b, c);
    if (tipWant === b) tipPaint(b);
  }
  pv.addEventListener('seeked', tipLand);
  const finePointer = !native && typeof window.matchMedia === 'function'
    && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  let tipOn = false;
  function hideTip() {
    if (!tipOn) return;
    tipOn = false;
    tipWant = null;
    tip.hidden = true;
  }
  function moveTip(ev) {
    if (!finePointer || (ev.pointerType !== 'mouse' && ev.pointerType !== 'pen')) return;
    const st = player.state();
    const total = Number(st.durationMs) || 0;
    if (!total || isLiveFeed) { hideTip(); return; }
    const rect = trk.getBoundingClientRect();
    if (!rect.width) { hideTip(); return; }
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    tipTime.textContent = clock(Math.round(total * ratio));
    tip.hidden = false;
    tipOn = true;
    const w = tip.offsetWidth || 0;
    const h = tip.offsetHeight || 0;
    const x = Math.max(8, Math.min(window.innerWidth - w - 8, ev.clientX - w / 2));
    const y = Math.max(8, rect.top - h - 10);
    tip.style.left = `${Math.round(x)}px`;
    tip.style.top = `${Math.round(y)}px`;
    // The frame half of the bubble: stated sources only, and nothing while the tab hides or the film
    // itself is waiting, so previews never compete with the picture the viewer came for. The playing
    // element lives in the page's video host, behind this screen's own chrome tree.
    const mainV = document.querySelector('#video-host video');
    const srcUrl = (mainV && mainV.currentSrc) || '';
    if (!srcUrl) { tipCanvas.hidden = true; return; }
    if (!tipWatching && mainV) {
      // While the film waits on bytes the preview stands down with it; the pause lifts on its own timer.
      tipWatching = true;
      mainV.addEventListener('waiting', () => { tipPauseUntil = performance.now() + 6000; });
    }
    if (srcUrl !== tipKey) {
      tipFrames.clear();
      tipKey = srcUrl;
      pv.src = srcUrl;
    }
    const bucket = Math.floor((total * ratio) / 10000) * 10000;
    tipWant = bucket;
    if (tipPaint(bucket)) return;
    tipCanvas.hidden = true;
    if (tipBusy || document.hidden || performance.now() < tipPauseUntil) return;
    tipBusy = true;
    const sec = (bucket + 5000) / 1000;
    pv.dataset.bucket = String(bucket);
    if (pv.readyState >= 1 && Math.abs(pv.currentTime - sec) < 0.3) tipLand();
    else pv.currentTime = sec;
  }
  trk.addEventListener('pointermove', moveTip);
  trk.addEventListener('pointerleave', hideTip);
  trk.addEventListener('pointerdown', hideTip);

  /* The stall tally: a viewer who has watched for a while does not need the buffer line again, but they do
     deserve to know when the copy keeps letting go. Every 'waiting' event after play has begun lands on the
     counter; at the second and fifth stall a quiet chip floats above the transport naming the count and
     pointing at the Quality sheet, where every other copy already waits with its health printed. It never
     replaces the status line, because the status line answers "what is happening now" and this answers
     "what has been happening", and the two questions have different lifetimes. */
  const stallNote = el('div', { class: 'ply-stallnote', hidden: true });
  root.appendChild(stallNote);
  let stallNoteTimer = null;
  let stallCount = 0;
  let stallStarted = false;
  let stallArmed = false;
  const STALL_NOTES_AT = [2, 5];
  function maybeStallNote() {
    if (!STALL_NOTES_AT.includes(stallCount)) return;
    stallNote.textContent = '';
    stallNote.appendChild(el('span', { text: `This source has stalled ${stallCount} times since play began` }));
    stallNote.appendChild(el('b', { text: 'Quality lists the others' }));
    stallNote.hidden = false;
    if (stallNoteTimer) clearTimeout(stallNoteTimer);
    stallNoteTimer = setTimeout(() => { stallNote.hidden = true; }, 7000);
  }

  /* The volume indicator: every adjustment - key or slider - confirms itself for a moment and fades,
     the way a receiver's on-screen display does. Nothing is stored; the next opening of the sheet
     reads the element's live value. */
  const volFlash = el('div', { class: 'ply-volflash', hidden: true });
  root.appendChild(volFlash);
  let volFlashTimer = null;
  function flashVolume() {
    const now = player.volume();
    if (!now) return;
    volFlash.textContent = `Volume ${Math.round(now.volume * 100)}%${now.muted ? ' · muted' : ''}`;
    volFlash.hidden = false;
    if (volFlashTimer) clearTimeout(volFlashTimer);
    volFlashTimer = setTimeout(() => { volFlash.hidden = true; volFlashTimer = null; }, 1200);
  }

  /* One volume row for the settings sheet: a real range input, because the page's own key router hands
     a focused input straight to the page - arrow keys adjust it natively, and this row keeps the keys
     the router cannot reach: minus, plus, and Escape to leave the sheet. It is rebuilt from the
     element's live value every time the sheet opens, so nothing is remembered that the element does
     not already carry. */
  function volumeRow(current) {
    const wrap = el('div', { class: 'pvol' });
    wrap.appendChild(el('span', { class: 'pvol-lbl', text: 'Volume' }));
    const start = Math.round(((current && current.volume != null ? current.volume : 1)) * 100);
    const pct = el('span', { class: 'pvol-val', text: `${start}%` });
    const slider = el('input', {
      class: 'pvol-slider', type: 'range', min: '0', max: '100', step: '1',
      value: String(start), 'aria-label': 'Volume',
    });
    slider.addEventListener('input', () => {
      player.setVolume(Number(slider.value) / 100);
      pct.textContent = `${slider.value}%`;
      flashVolume();
    });
    slider.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); backOut(); return; }
      const k = e.key;
      // Arrows, Home and End belong to the range itself; only the signs and Escape are ours.
      if (k !== '+' && k !== '=' && k !== '-' && k !== '_') return;
      e.preventDefault();
      e.stopPropagation();
      const now = player.volume();
      if (!now) return;
      const up = k === '+' || k === '=';
      player.setVolume(Math.min(1, Math.max(0, now.volume + (up ? 0.05 : -0.05))));
      const v = Math.round(((player.volume() || { volume: 1 }).volume) * 100);
      slider.value = String(v);
      pct.textContent = `${v}%`;
      flashVolume();
    });
    wrap.appendChild(slider);
    wrap.appendChild(pct);
    focus.focusable(slider);
    return wrap;
  }

  /* The set-top-box habit on a live feed: when a zap lands, the channel's number and name flash up in the
     top-left and fade out on their own, so the viewer knows which feed answered without the chrome in the
     way. `session.zapping` (js/state.js, set by the router for every channel play) names the feed this
     screen was built to show, so arriving while it matches is the whole test for "this screen is a tune".
     The number rides on the hub's channel items and on its play answer; when neither has it, the name is
     still worth flashing. */
  const zapBadge = el('div', { class: 'ply-zap' });
  zapBadge.hidden = true;
  let zapTimer = null;
  let zapShownFor = null;   // one badge per (number, name): a quality switch must not re-flash it

  function channelNumber() {
    if (spec.number != null) return spec.number;
    const rows = (session.home && session.home.rows) || [];
    for (const r of rows) {
      if (r.id !== 'live' && r.card !== 'channel') continue;
      const it = (r.items || []).find((x) => x.identity === identity);
      if (it && it.number != null) return it.number;
    }
    return null;
  }

  function showZapBadge(number, name) {
    zapShownFor = `${number == null ? '' : number}|${name || ''}`;
    zapBadge.textContent = '';
    if (number != null && number !== '') zapBadge.appendChild(el('b', { class: 'num', text: String(number) }));
    zapBadge.appendChild(el('span', { class: 'nm', text: name || '' }));
    zapBadge.hidden = false;
    requestAnimationFrame(() => zapBadge.classList.add('in'));
    if (zapTimer) clearTimeout(zapTimer);
    zapTimer = setTimeout(() => zapBadge.classList.remove('in'), 2500);
  }

  /** Called on arrival and again when the hub names the feed: the play answer may be the first thing
      that knows the channel's number. */
  function maybeZapBadge(t) {
    const who = (t && t.identity) || identity;
    if (!session.zapping || String(session.zapping) !== String(who)) return;
    const number = (t && t.live && t.live.number) || (t && t.number) || channelNumber();
    const name = (t && t.title) || spec.title || '';
    if (`${number == null ? '' : number}|${name}` === zapShownFor) return;
    showZapBadge(number, name);
  }

  const center = themeSlot(root, 'cards', el('div', { class: 'ply-center' }));

  /* The loading surface: the title's own artwork in the middle, with a bar that fills as the hub gets
     the copy ready. A spinner is a generic "wait"; the logo says which film is being fetched, and the bar
     says the wait is moving. The nodes are kept and refilled so the bar animates instead of restarting. */
  const loadLogo = el('div', { class: 'ply-loadlogo' });
  if (spec.logo) {
    const img = el('img', { src: spec.logo, alt: spec.title || '' });
    img.addEventListener('error', () => img.replaceWith(el('div', { class: 'ply-loadtitle', text: spec.title || 'Scenix' })));
    loadLogo.appendChild(img);
  } else {
    loadLogo.appendChild(el('div', { class: 'ply-loadtitle', text: spec.title || 'Scenix' }));
  }
  const loadFill = el('i');
  const loadBar = el('div', { class: 'ply-loadbar' }, loadFill);
  const loadText = el('div', { class: 'ply-loadtext' });
  function showLoading(text, pct) {
    if (waitingForTap) return;
    // The loading surface is only worth drawing where it can be seen: a re-ask after the failure card
    // was dismissed must bring the cover back, not write into a hidden slot.
    center.hidden = false;
    if (!center.contains(loadBar)) {
      center.textContent = '';
      center.appendChild(loadLogo);
      center.appendChild(loadBar);
      center.appendChild(loadText);
    }
    loadText.textContent = text || '';
    loadFill.style.width = `${Math.max(6, Math.min(92, Number(pct) || 12))}%`;
    center.hidden = false;
  }

  /* A centred wait with no face reads as a dead screen. The shelf knows the art before the hub does, so a
     direct link borrows the poster from the card that launched it, or asks the hub once; logo first, then
     poster, then backdrop, and each failure steps to the next source instead of stranding the middle on a
     word. The name under the art stays whatever happens above it - it was never decoration. */
  function paintLoadArt(rec) {
    if (!rec) return;
    // A deep link mounts with no name to print, so the caption stood on the product word while the hub was
    // still answering; the record that brings the art brings the name the caption should have carried.
    const cap = loadLogo.querySelector('.ply-loadtitle');
    if (cap && !spec.title && rec.title) { spec.title = rec.title; cap.textContent = rec.title; }
    const chain = [rec.logo, rec.poster, rec.backdrop].filter(Boolean);
    const tryAt = (i) => {
      if (i >= chain.length || loadLogo.querySelector('img')) return;
      const img = el('img', { src: chain[i], alt: rec.title || spec.title || '' });
      if (i > 0) img.className = 'poster';
      img.addEventListener('error', () => { img.remove(); tryAt(i + 1); });
      loadLogo.insertBefore(img, loadLogo.firstChild);
    };
    tryAt(0);
  }
  if (!spec.logo && !spec.poster && !spec.backdrop) {
    const known = ((session.home && session.home.rows) || [])
      .flatMap((r) => r.items || []).find((x) => x.identity === identity);
    if (known) paintLoadArt(known);
    else api.meta(identity, session.profile && session.profile.id).then(paintLoadArt, () => {});
  }

  const panelScrim = el('div', { class: 'ply-menu-scrim', hidden: true, onclick: () => backOut() });
  const panel = themeSlot(root, 'cards', el('div', {
    class: 'panel ply-menu', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'player-menu-heading',
  }));
  const panelBack = pbtn('back', 'ply-menu-back', 'Back to playback', () => backOut());
  function panelHeading(glyph, label) {
    const heading = el('h4', {}, icon(glyph), el('span', { id: 'player-menu-heading', text: label }), panelBack);
    panel.appendChild(heading);
  }
  panel.hidden = true;
  // build 96: the sheet lives INSIDE the bar cluster, not beside it on the screen root. Every positioning
  // rule written for this panel ("opens upward from the bar") assumed a .ply-bottom ancestor; on the root
  // those rules bound to nothing and the sheet floated wherever the nearest positioned ancestor threw it.
  root.appendChild(panelScrim);
  bottom.appendChild(panel);

  root.appendChild(stage);
  root.appendChild(top);
  root.appendChild(hud);
  root.appendChild(zapBadge);
  root.appendChild(center);
  root.appendChild(skip);
  root.appendChild(nextUp);
  root.appendChild(bottom);
  skip.style.zIndex = '8';

  /* --------------------------------------------------------------------- undo */
  // The roll into the next episode is reversible for as long as this chip stands: Undo re-enters the
  // episode that just ended, and the hub puts the playhead back where Continue Watching left it.
  if (spec.undo && spec.undo.identity) {
    const u = spec.undo;
    let gone = false;
    const kill = () => { if (gone) return; gone = true; undoChip.remove(); };
    const undoBtn = el('button', { class: 'btn white', type: 'button', text: 'Undo', onclick: () => {
      kill();
      ctx.play({ identity: u.identity, type: u.type, title: u.title }, {
        season: u.season, episode: u.episode,
        subtitle: episodeLabel(u.season ?? 1, u.episode ?? 1),
      });
    } });
    const undoChip = el('div', { class: 'ply-undo' },
      el('span', { text: 'Started the next episode automatically' }), undoBtn);
    root.appendChild(undoChip);
    focus.focusable(undoBtn);
    setTimeout(kill, 8000);
  }

  /* ------------------------------------------------------------------- chrome */

  let hidden = false;
  let keyboardPlayback = native || !matchMedia('(hover: none) and (pointer: coarse)').matches;
  root.classList.toggle('ply-pointer', !keyboardPlayback);
  let idle = null;
  let openKind = null;
  /* The Stats sheet repaints once a second while it stands, because its whole promise is liveness: a
     dropped-frame count frozen at open time would misreport the next minute of watching. */
  let statsTimer = null;

  // Netflix rolls straight into the next episode and gives a window to change your mind. The length of that
  // roll is the theme's `autoplayCountdownMs`; zero means the card waits for a press like it used to.
  const AUTO_MS = Math.max(0, Number(token('player', 'autoplayCountdownMs', 7000)) || 0);
  let stayed = false;      // "Stay" on the card: this viewer finishes the episode on purpose
  let autoAt = 0;          // media position at which the countdown hits zero
  let autoPlayed = false;  // so the roll can only fire once per screen
  let cdEl = null;

  function chromeVisible() { return !hidden; }

  // Everything that fades with the chrome, in one list, so no control can be left shining over a film that
  // has decided to hide its buttons.
  const chrome = [top, hud, bottom, nextUp];

  function show() {
    hidden = false;
    for (const n of chrome) n.classList.remove('hide');
    arm();
  }

  function hide() {
    if (openKind) return;
    const a = document.activeElement;
    if (keyboardPlayback && a && skip.parentNode === root && a === skip) { arm(); return; }
    if (player.state().playing === false) { arm(); return; }
    // Netflix never drops the overlay out from under the ring: a viewer whose focus sits inside the
    // chrome is working in it, not idling, so the timer re-arms instead of fading the controls away
    // and leaving an invisible caret. The chrome only leaves once focus has stepped out of it (or the
    // page holds no focus at all) and playback has settled — the first key press brings everything
    // back, the ring included.
    if (keyboardPlayback && a && a !== document.body && a !== root
        && chrome.some((n) => n.contains(a))) { arm(); return; }
    hidden = true;
    for (const n of chrome) n.classList.add('hide');
  }

  function arm() {
    if (idle) clearTimeout(idle);
    // The theme owns this number: `player.controlsHideMs` in theme.json, floored so a mis-set token
    // cannot make the bar flicker out between two key presses.
    const ms = Math.max(1500, Number(token('player', 'controlsHideMs', 6000)) || 6000);
    idle = setTimeout(hide, ms);
  }

  /* One voice at a time: raised while a blocking card owns the screen so the counting status line stays
     silent behind it, and lowered by whichever close routine takes the card down. Reading the two dialog
     handles from up here would trip over their declarations further down the file, so the rule travels
     under a name of its own. */
  let voiceBlocked = false;

  function setStatus(txt, tone) {
    // Same words twice is not news: rebuilding the node under a reading eye costs flicker and focus,
    // and the position tick will ask this every half second from here on.
    const cur = txt + '|' + (tone || '');
    if (status.dataset.cur === cur) return;
    status.dataset.cur = cur;
    status.textContent = '';
    if (!txt) { status.hidden = true; return; }
    status.hidden = false;
    status.className = `ply-status${tone === 'warn' ? ' warn' : tone === 'bad' ? ' bad' : ''}`;
    if (tone === 'wait') status.appendChild(el('i', { class: 'spin' }));
    status.appendChild(el('span', { text: txt }));
  }
  /* Round 126: the counted wait and the event words are both true writers to this one line, and until
     tonight neither yielded to the other - a heal spent over a silent copy spoke "asking the hub for it
     again..." and the count overwrote it within a second, so a viewer watched a hung source climb to
     150 seconds with no sign anything had tried to rescue it. One precedence rule ends the tie: a word
     an event just spoke holds the line for as long as it takes to read it, then the count takes it back
     (the count never stops climbing, so nothing is lost by yielding to it for six seconds). */
  const NEWS_HOLD_MS = 6000;
  let freshNews = null;
  function announceNews(text, tone) {
    freshNews = { text, tone: tone || 'wait', at: Date.now() };
    setStatus(text, tone);
  }
  /* Both counted writers ask this one question before speaking, so neither can overwrite fresh news:
     the status refresh below and the one-second watch interval are the two mouths of the count. */
  function newsHolds() {
    if (!freshNews) return false;
    if (Date.now() - freshNews.at < NEWS_HOLD_MS) return true;
    freshNews = null; // stale: the word has finished holding and the count takes the line back
    return false;
  }

  /** One honest line, refreshed whenever the hub or the backend says something new. */
  function refreshStatus(extra = {}) {
    /* Round 61: bus events alone do not open the first-frame watch - tonight's capture proved a screen can
       sit in buffering state with no waiting/stalled event on the element at all (the pill counted 21s of
       silence over a black picture). State changes pass through here often enough to be the second trigger. */
    if (!waitingForTap) {
      const stw = player.state();
      if (firstFrameSilent(stw)) armFirstFrameWatch();
      else stopFirstFrameWatch();
    }
    if (waitingForTap) return;
    // One voice at a time: while a blocking card owns the screen its centred words are the news, and a
    // counting status ticking underneath told the same story twice at two volumes - once on the phone's
    // top strip over the back chip, once in the middle of the panel.
    if (voiceBlocked) return;
    // A refusal that landed over a moving picture speaks in the status line and stays there: erasing it
    // on the next tick would tell the viewer nothing about why the last copy went quiet.
    if (errNote && !player.state().buffering) return setStatus(errNote, 'wait');
    const d = describePlayback(player, extra);
    // A refusal this loud outranks any wait: erasing it with a count would hide why the last copy died.
    if (d && d.tone === 'bad') return setStatus(d.text, 'wait');
    // A freshly spoken event word (a heal, a re-ask) holds the line ahead of the count: the count was
    // winning every half second and speaking over news the viewer had not had time to read yet.
    if (newsHolds()) return setStatus(freshNews.text, freshNews.tone);
    // Before any other competing word: the count of a silent wait owns the pre-frame narrative. A rate
    // warning measured mid-silence says the same thing the count plus its alt-copy tail already says,
    // and letting it overwrite the count every half second makes the number jump around between words.
    const pageAge = prepareLineAge();
    if (pageAge >= 8) return setStatus(prepareLineShort(pageAge), 'wait');
    // The buffer line is true and useful once; left up for the whole film it is a debug readout. A viewer
    // who has been watching for a moment does not need to be told the hub is holding bytes for them.
    if (d && /^The hub (is holding|started with)/.test(d.text) && playingSince && Date.now() - playingSince > 7000) {
      return setStatus('', null);
    }
    if (d && (native || d.tone !== 'info')) return setStatus(d.text, d.tone === 'info' ? 'wait' : d.tone);
    const st = player.state();
    if (st.buffering) return setStatus('Buffering…', 'wait');
    // A film that has never drawn a frame is not paused; it is arriving. Tonight's stall capture caught
    // "Paused" sitting over a copy the hub was still measuring - the viewer had touched no control, and the
    // word blamed them for the slowness. Until a first frame exists, the count owns this line; a pause the
    // viewer actually asked for still says Paused.
    if (!playingSince && !pausedIntent && !player.ended) {
      const age = prepareLineAge();
      return setStatus(age >= 8 ? prepareLineShort(age) : 'Starting picture…', 'wait');
    }
    if (!st.playing && !player.ended) return setStatus('Paused', null);
    setStatus('', null);
  }

  function setPlayIcon() {
    const playing = player.state().playing;
    const label = playing ? 'Pause' : 'Play';
    // Already wearing the right glyph: the position tick asks this every half second, and rebuilding the
    // icon for an answer that has not changed is waste.
    if (btnPlay.getAttribute('aria-label') === label) return;
    // Only the triangle is a solid shape; the pause bars are two strokes, and `.ico.solid` switches the
    // stroke off — asking for solid here would paint a pause that cannot be seen.
    const ico = icon(playing ? 'pause' : 'play', { solid: !playing });
    // Ask the button for the glyph it is wearing rather than trusting a node captured at build time: the
    // first swap detaches that node, and a second call would then add a glyph beside the one already there.
    const worn = btnPlay.querySelector('.ico');
    if (worn) worn.replaceWith(ico);
    else btnPlay.insertBefore(ico, btnPlay.firstChild);
    const lbl = btnPlay.querySelector('.lbl');
    if (lbl) lbl.textContent = label;
    btnPlay.setAttribute('aria-label', label);
    btnPlay.setAttribute('title', label);
  }

  // Play and pause from one place, whichever path asked for it. The native player writes the position down
  // the moment the film stops; the web player waits ten seconds between posts otherwise, so pausing and
  // walking away loses up to that beat of "continue watching".
  function togglePlayback() {
    // Remember whose pause this is: the status line must not call an arriving film paused just because no
    // frame exists yet, but a viewer who pressed pause themselves gets their word back.
    pausedIntent = !player.state().playing;
    player.toggle();
    setPlayIcon();
    postProgress();
  }

  /* ----------------------------------------------------------------- transport */

  let live = false;   // a channel has no position to scrub to

  /* The minute-mark layer: a faint tick every twenty minutes and a stronger one on every hour. It is
     redrawn only when the duration changes, so the per-frame redraw never touches it, and marks stop
     before the end of the track — the last stretch of an hour does not earn a tick of its own. */
  let tickFor = -1;
  function drawTicks(total) {
    ticks.textContent = '';
    const step = 20 * 60 * 1000;
    for (let t = step; t < total; t += step) {
      const mark = el('i');
      if (t % 3600000 === 0) mark.className = 'maj';
      mark.style.left = `${((t / total) * 100).toFixed(3)}%`;
      ticks.appendChild(mark);
    }
  }

  function drawPosition() {
    const st = player.state();
    const total = Number(st.durationMs) || 0;
    const pos = Number(st.positionMs) || 0;
    // The tally only begins once the picture has provably moved: before this line every hold is
    // preparation, and a copy should not be judged for loading.
    if (!stallStarted && pos > 500) stallStarted = true;
    const buffered = Number(st.bufferedMs) || 0;
    live = total <= 0;
    // Recomputed on every tick, so the chip disappears the moment the feed catches up to its edge.
    updateBehind();
    trk.setAttribute('aria-disabled', String(live || isLiveFeed));
    if (live) {
      trk.setAttribute('aria-valuenow', '0');
      trk.removeAttribute('aria-valuetext');
      fill.style.transform = 'scaleX(0)';
      buf.style.transform = 'scaleX(1)';
      knob.style.left = '0%';
      // No length, no marks: the layer empties and stays empty for as long as the feed has no duration.
      if (tickFor !== 0) { ticks.textContent = ''; tickFor = 0; }
      /* A film or an episode whose length the hub has not measured yet is not live — it has simply not
         started, and a torrent being probed can take a dozen seconds. Saying "Live" there sends a person
         looking for a broadcast that is not happening. A real channel has no line at all: the marker above
         the transport says it is happening now. */
      tLeft.textContent = isLiveFeed ? 'Live' : '0:00';
      tRight.textContent = '';
      return;
    }
    if (total !== tickFor) { drawTicks(total); tickFor = total; }
    const p = Math.max(0, Math.min(1, pos / total));
    fill.style.transform = `scaleX(${p})`;
    buf.style.transform = `scaleX(${Math.max(0, Math.min(1, buffered / total))})`;
    knob.style.left = `${(p * 100).toFixed(2)}%`;
    const seek = Math.round(p * 100);
    if (trk.getAttribute('aria-valuenow') !== String(seek)) {
      trk.setAttribute('aria-valuenow', String(seek));
      trk.setAttribute('aria-valuetext', clock(pos) + ' of ' + clock(total));
    }
    tLeft.textContent = clock(pos);
    tRight.textContent = `-${clock(total - pos)}`;
  }

  function showSkip() {
    if (skipShown) return;
    skipShown = true;
    skip.classList.remove('gone');
  }
  function hideSkip() {
    if (!skipShown) return;
    skipShown = false;
    skip.classList.add('gone');
  }
  hideSkip();

  function nextEpisode() {
    const n = spec.next || (player.target && player.target.nextEpisode) || null;
    return n && (n.title || n.episode) ? n : null;
  }
  function playNext(fromAuto) {
    const n = nextEpisode();
    if (!n) return;
    ctx.play(Object.assign({ identity: n.identity || spec.identity, title: n.title || spec.title }, n.type ? { type: n.type } : {}), {
      season: n.season !== undefined ? n.season : (spec.season + 1),
      episode: n.episode !== undefined ? n.episode : ((spec.episode || 0) + 1),
      next: n.next || null,
      title: n.title || spec.title,
      subtitle: episodeLabel(n.season !== undefined ? n.season : spec.season + 1, n.episode !== undefined ? n.episode : (spec.episode || 0) + 1),
      // The next screen carries one window to undo the roll — after an automatic roll or a pressed
      // "Play next" alike. A viewer who pressed it on the remote can still change their mind mid-episode,
      // and the native player offers the chip in both cases.
      ...(AUTO_MS > 0 ? { undo: {
        identity: spec.identity, type: spec.type, title: spec.title,
        season: spec.season, episode: spec.episode,
      } } : {}),
    });
  }
  function drawNext() {
    syncTransport();
    const n = nextEpisode();
    const st = player.state();
    const total = Number(st.durationMs) || 0;
    if (!n || live || !total || total - st.positionMs > NEXT_WINDOW) { nextUp.hidden = true; return; }
    if (nextUp.hidden) {
      nextUp.hidden = false;
      nextUp.textContent = '';
      cdEl = null;
      autoAt = st.positionMs + AUTO_MS;
      autoPlayed = false;
      if (n.poster || n.backdrop) nextUp.appendChild(el('img', { src: n.backdrop || n.poster, alt: '' }));
      nextUp.appendChild(el('div', { class: 'nt', text: `Up next · ${episodeLabel(n.season ?? spec.season, n.episode ?? spec.episode)}` }));
      nextUp.appendChild(el('div', { class: 'nx', text: n.title || '' }));
      if (AUTO_MS > 0 && !stayed) cdEl = el('div', { class: 'cd' });
      const go = el('button', { class: 'btn white', type: 'button', text: 'Play', onclick: () => playNext() });
      const stay = el('button', { class: 'btn ghost', type: 'button', text: 'Stay',
        onclick: () => { stayed = true; nextUp.hidden = true; } });
      const row2 = el('div', { class: 'row2' }, go, stay);
      if (cdEl) nextUp.appendChild(cdEl);
      nextUp.appendChild(row2);
      focus.focusable(go);
      focus.focusable(stay);
    }
    // The countdown is the number Netflix puts on the card: seconds left before the roll, driven by the
    // media position so pausing holds it and seeking moves it honestly.
    if (cdEl) {
      const left = Math.max(0, Math.ceil((autoAt - st.positionMs) / 1000));
      cdEl.textContent = '';
      cdEl.appendChild(el('span', { text: `Starting in ` }));
      cdEl.appendChild(el('b', { text: `${left}s` }));
      if (!stayed && !autoPlayed && st.positionMs >= autoAt) { autoPlayed = true; playNext(true); return; }
    }
    nextUp.classList.remove('hide');
  }

  /* -------------------------------------------------------------------- menus */

  function audioLabel() {
    const id = player.selectedAudio;
    const t = (player.audioTracks || []).find((x) => String(x.id) === String(id));
    if (t) return ((native || t.language !== 'und') && langName(t.language)) || t.title || `Track ${t.id}`;
    return 'Auto';
  }
  function subLabel() {
    const id = player.selectedSub;
    if (!id) return 'Off';
    const t = (player.textTracks || []).find((x) => String(x.id) === String(id));
    if (t) return langName(t.language) || t.title || `Sub ${t.id}`;
    return 'On';
  }
  function qualityLabel() {
    if (!native) {
      const height = player.state().videoHeight;
      if (height) return height === 2160 ? '4K' : `${height}p`;
      return 'Auto';
    }
    const picked = player.target && player.target.picked;
    if (!picked) return 'Auto';
    return qualityWord(picked.quality) || picked.label || 'Chosen by hub';
  }

  /* One panel, refilled per request. Opening a menu is an input, so the chrome stays up while one is open —
     the panel is inside the bottom bar, and hiding the bar would hide the thing being chosen from.
     The sheet opens upward from the bar and closes back into it (transform + opacity only, in
     css/screens.css), and while it is open the ring belongs to it: Back leaves one level at a time —
     submenu to sheet, sheet to the bar — because a viewer who cannot tell which level they are on has no
     way to get out. */
  const PANEL_MS = 220;                 // the sheet's slide duration; keep in step with screens.css
  let returnTo = null;                  // the sheet a submenu was opened from, so Back can return to it
  let panelOpener = null;               // who opened the panel: the ring goes back there on close
  let panelScoped = false;              // whether focus.pushScope(panel) is still owed its pop
  let panelTimer = null;                // finishes the hide once the slide-out has played

  /**
   * A row of a panel. `on` marks the row that answers what is playing now — the fill plus a brand tick,
   * because a viewer walking a list with a remote decides by what is marked, not by memory. `val` is the
   * current value right-aligned (the sheet), and `chev` says the row opens something rather than choosing.
   */
  function row(label, sub, on, fn, opts = {}) {
    // `sub` is normally a plain string; a quality row hands it a composed node so part of the note can
    // carry its own colour. Either way it sits in the same `.sub` slot, so focus and layout do not move.
    const subEl = sub instanceof Node ? sub : (sub ? el('span', { class: 'sub', text: sub }) : null);
    const b = el('button', { class: `prow${on ? ' on' : ''}`, type: 'button', onclick: () => fn() },
      el('span', { class: 'lbl' }, el('span', { text: label }), subEl));
    if (opts.val) b.appendChild(el('span', { class: 'val', text: opts.val }));
    else if (on) b.appendChild(el('span', { class: 'val tick' }, icon('check')));
    if (opts.chev) b.appendChild(el('span', { class: 'chev' }, icon('chevRight')));
    focus.focusable(b);
    return b;
  }

  /**
   * Repaints what the four bar chips promise: their current value, and the fill that says the choice is
   * real rather than default. The value on a chip is a claim about what is playing, so everything that
   * changes a track, a copy or a speed — a press, a hub answer, a track report — goes through here.
   */
  function paintChips() {
    const q = (b) => b.querySelector('.val');
    q(btnSub).textContent = subLabel();
    q(btnAudio).textContent = audioLabel();
    q(btnQuality).textContent = qualityLabel();
    const r = Number(player.rate) || 1;
    if (!isLiveFeed) q(btnSpeed).textContent = `${r}x`;
    const height = Number(player.state().videoHeight);
    resolution.textContent = height === 2160 ? '4K' : height > 0 ? `${height}p` : '';
    resolution.hidden = !resolution.textContent;
    btnSub.classList.toggle('on', !!player.selectedSub);
    btnAudio.classList.toggle('on', !!player.selectedAudio
      && (player.audioTracks || []).some((t) => String(t.id) === String(player.selectedAudio)));
    btnQuality.classList.toggle('on', !!player.pinned);
    btnSpeed.classList.toggle('on', r !== 1);
    for (const button of [btnSub, btnAudio, btnQuality, btnSpeed, btnAspect].filter(Boolean)) {
      button.setAttribute('aria-label', button.title + ' · ' + button.querySelector('.val').textContent);
    }
  }

  /* The episode list is not part of the play answer, so it is asked for once per film and kept: a viewer
     who opens Episodes twice should not wait for the hub twice. */
  let episodesRecord = null;
  function episodesFor() {
    if (episodesRecord) return Promise.resolve(episodesRecord);
    return api.meta(identity, session.profile && session.profile.id)
      .then((r) => { episodesRecord = r; return r; });
  }

  function openMenu(kind, opener) {
    hideTip();   // a sheet rising over the bar must not leave a hover bubble stranded above it
    /* The sheet lives inside the bottom chrome, so a sheet opened while the film had already faded its
       buttons would rise into an invisible house: bring the chrome back first, on every device. */
    show();
    // A card owns the screen until the viewer answers it: a sheet opened behind one is two panels stacked,
    // and only one of them has the way out. The loading surface is not a card — the transport still works
    // while the hub is fetching the first seconds.
    if (!center.hidden && center.querySelector('.ply-panel')) return;
    if (openKind === kind) return closeMenu();
    if (!openKind) {
      // The sheet was opened from the bar (a chip, or the first Down): the ring belongs to the sheet now.
      panelOpener = opener || document.activeElement;
      focus.pushScope(panel);
      panelScoped = true;
    } else if (openKind === 'all') {
      // The sheet opened this submenu, so Back returns to the sheet rather than to the film.
      returnTo = 'all';
    }
    if (kind === 'all') returnTo = null;
    openKind = kind;
    if (panelTimer) { clearTimeout(panelTimer); panelTimer = null; }
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    panel.textContent = '';
    panel.hidden = false;
    panelScrim.hidden = false;
    /* A sheet is capped in height by the theme, and a quality ladder carrying a band per source is longer
       than any viewport. The sheet therefore scrolls inside itself and never hands the gesture to the page
       behind it; walking the rows with the ring is unchanged either way. */
    panel.style.overflowY = 'auto';
    panel.style.overscrollBehavior = 'contain';
    panel.style.webkitOverflowScrolling = 'touch';
    // The slide is something that happens *to* a laid-out panel: un-hiding it and adding the open class
    // in the same breath lets the browser skip straight to the end state and show no motion at all.
    requestAnimationFrame(() => panel.classList.add('open'));
    if (kind === 'all') {
      panelHeading('sliders', 'Playback settings');
      // Volume is a property of the browser's element, not of the hub: the row exists only where the
      // backend answers for it, and the shell's sheet simply omits it.
      const vol = player.volume();
      if (vol) panel.appendChild(volumeRow(vol));
      const nAudio = (player.audioTracks || []).length;
      panel.appendChild(row('Audio', nAudio ? `${nAudio} track${nAudio === 1 ? '' : 's'}` : null,
        false, () => openMenu('audio'), { val: audioLabel(), chev: true }));
      panel.appendChild(row('Subtitles', null, false, () => openMenu('sub'),
        { val: subLabel(), chev: true }));
      panel.appendChild(row('Quality', null, false, () => openMenu('quality'),
        { val: qualityLabel(), chev: true }));
      if (!isLiveFeed) panel.appendChild(row('Speed', null, false, () => openMenu('speed'),
        { val: `${Number(player.rate) || 1}x`, chev: true }));
      /* The sheet is the bar in a list, so a series carries the same Episodes entry the bar does. */
      if (btnEp) panel.appendChild(row('Episodes', null, false, () => openMenu('episodes'), { chev: true }));
    } else if (kind === 'episodes') {
      /* The television's Episodes menu, in the same place: the list the hub holds for this series, the one
         playing marked, and picking a row starts that episode instead of making the viewer leave the film to
         go back to the detail page. The next episode is already at the edge of the picture; this is for the
         want that is not "next". */
      panelHeading('list', 'Episodes');
      panel.appendChild(el('div', { class: 'note', text: 'Asking the hub for this series…' }));
      const paintList = (rec) => {
        if (openKind !== 'episodes') return;
        panel.textContent = '';
        panelHeading('list', 'Episodes');
        const eps = (rec && rec.episodes) || [];
        if (!eps.length) {
          panel.appendChild(el('div', { class: 'note', text: 'The hub has no episode list for this series yet.' }));
          return;
        }
        for (const e of eps) {
          const s = e.season == null ? 1 : Number(e.season);
          const n = e.episode == null ? 1 : Number(e.episode);
          const on = Number(spec.season) === s && Number(spec.episode) === n;
          panel.appendChild(row(episodeLabel(s, n), e.title || '', on, () => {
            ctx.play({ identity, type: 'series', title: (rec && rec.title) || spec.title }, {
              season: s, episode: n, subtitle: episodeLabel(s, n),
            });
          }, { val: e.runtimeMs ? clock(Math.round(Number(e.runtimeMs) / 1000)) : '' }));
        }
        /* The list arrives after the sheet is open, so the ring was standing on the "asking" note that this
           repaint just removed. It goes to the first episode only if it had nowhere else to be — a viewer
           already sitting on a row keeps their place. */
        if (!panel.contains(document.activeElement)) focus.focusDefault(panel.querySelector('.prow'));
      };
      episodesFor().then(paintList, () => {
        if (openKind !== 'episodes') return;
        panel.textContent = '';
        panelHeading('list', 'Episodes');
        panel.appendChild(el('div', { class: 'note', text: 'The hub could not answer for this series.' }));
      });
    } else if (kind === 'audio') {
      panelHeading('audio', 'Audio');
      // Symmetric with Subtitles' "Off": one row that gives up any manual pick and lets the hub rank
      // tracks by the profile's languages again.
      panel.appendChild(row('Auto', 'best match for your languages',
        !player.selectedAudio,
        () => { player.setAudio(null).then(() => { paintChips(); menuDone(); refreshStatus(); }); }));
      const list = player.audioTracks || [];
      if (!list.length) panel.appendChild(el('div', { class: 'note', text: 'The hub has not reported the audio tracks for this copy yet. It usually arrives with the first frame.' }));
      for (const t of list) {
        panel.appendChild(row(langName(t.language) || t.title || `Track ${t.id}`,
          [codecName(t.codec), t.default ? 'default' : ''].filter(Boolean).join(' · '),
          String(t.id) === String(player.selectedAudio),
          () => { player.setAudio(t.id).then(() => { paintChips(); menuDone(); refreshStatus(); }); }));
      }
      if (player.audioMix) {
        panel.appendChild(el('div', { class: 'note', text:
          `${player.audioMix.languageName || player.audioMix.language} audio mixed from ${player.audioMix.source || 'another source'} into this picture.` }));
      }
    } else if (kind === 'sub') {
      panelHeading('cc', 'Subtitles');
      panel.appendChild(row('Off', '', !player.selectedSub,
        () => { player.setSub('off').then(() => { paintChips(); menuDone(); }); }));
      const list = player.tracks().text || [];
      if (!list.length) panel.appendChild(el('div', { class: 'note', text: 'No subtitles came back for this title. The hub looks for them by your profile’s languages.' }));
      for (const t of list) {
        panel.appendChild(row(langName(t.language) || t.title || t.label || `Subtitle ${t.id}`,
          t.kind === 'addon' ? 'from the subtitle addon' : (t.codec || 'in the file'),
          String(t.id) === String(player.selectedSub),
          () => { player.setSub(t.id).then(() => { paintChips(); menuDone(); }); }));
      }
      /* Timing beside the pick: a rip cut against another edition leaves the words early or late, and the
         person who notices is standing right here. Quarter-second steps, ten seconds each way, and the
         number under the ring says what the captions are doing now. */
      // Timing only means something when a track's text comes from a file we can fetch and rewrite;
      // captions decoded straight out of the container have no bytes behind them to shift.
      if (list.some((t) => !!t.url) && typeof player.setSubDelay === 'function') {
        const fmt = (ms) => ms === 0 ? 'original timing'
          : `${ms > 0 ? '+' : '-'}${(Math.abs(ms) / 1000).toFixed(Math.abs(ms) % 1000 ? 1 : 0)}s`;
        const val = el('b', { text: fmt(player.subDelayMs || 0) });
        const press = (d) => { val.textContent = fmt(player.setSubDelay((player.subDelayMs || 0) + d)); };
        const ctl = (ico, label, fn) => {
          const b = el('button', { class: 'timingbtn', type: 'button', title: label, 'aria-label': label, onclick: fn }, icon(ico));
          focus.focusable(b);
          return b;
        };
        panel.appendChild(el('div', { class: 'subtiming' },
          ctl('minus', 'Earlier by a quarter second', () => press(-250)),
          val,
          ctl('plus', 'Later by a quarter second', () => press(250)),
          ctl('refresh', 'Back to original timing', () => { player.setSubDelay(0); val.textContent = fmt(0); })));
      }
    } else if (kind === 'quality') {
      // The heading names the copy playing right now, so opening the menu answers "what am I watching"
      // before the viewer has to read down the list looking for the ticked row.
      panelHeading('globe', `Quality · ${qualityLabel()}`);
      panel.appendChild(row('Let the hub choose', 'it ranks every copy it can find',
        !(player.target && player.target.picked && player.pinned),
        () => { player.pinned = false; player.setQuality('auto').then(() => { paintChips(); menuDone(); refreshStatus(); }); }));
      for (const s of player.sources) {
        // Spec D: a copy that already froze on this title stays offered - it may be the biggest file and the
        // viewer may want to gamble - but it is dimmed and labelled, because pretending it is as good as the
        // others is how someone ends up re-choosing the broken link five times in a row.
        const bad = player.isFailed(s);
        // Dead or empty marks from the hub, when it sends them: the copy stays selectable, dimmed and
        // named. Absent marks say nothing - silence is not a verdict.
        const dead = s.dead === true || s.empty === true;
        // What the filename itself vouches for - the print it was struck from, the codec the scene named,
        // the HDR claim - so this row answers "real copy or stretched copy" before anyone commits to
        // opening it. Stated names only: a source that says nothing adds nothing. The label is the menu's
        // own word for the copy; the raw stream name behind it carries the scene text when present.
        const printSource = s.label || s.name || s.title || '';
        const prints = releasePrints(printSource);
        const bits = [s.provider, s.quality && qualityWord(s.quality), ...prints,
          s.sizeBytes ? fmtSize(s.sizeBytes) : null,
          releaseLooksStretched(printSource) ? 'sharpness looks interpolated' : null,
          s.mislabeled === true ? 'may be a different title' : null,
          bad ? 'stalled here before' : null, dead ? 'not answering' : null].filter(Boolean);
        // The swarm count is its own coloured fragment: the match green on a well-shared copy, the
        // warning amber on a handful, the muted ink on none. A missing count renders nothing at all.
        const n = Number(s.seeders);
        const hasSeeds = s.seeders != null && Number.isFinite(n);
        const seedCls = n >= 5 ? 'seeds-strong' : (n >= 1 ? 'seeds-few' : 'seeds-none');
        let sub = null;
        if (bits.length || hasSeeds) {
          sub = el('span', { class: 'sub' });
          if (bits.length) sub.appendChild(document.createTextNode(bits.join(' · ') + (hasSeeds ? ' · ' : '')));
          if (hasSeeds) sub.appendChild(el('span', { class: `seeds ${seedCls}`, text: `${n} seeds` }));
        }
        const r = row(s.label || s.quality || 'copy', sub,
          !!(player.target && player.target.picked && String(player.target.picked.id) === String(s.id)),
          () => { player.pinned = true; player.setQuality(s.id).then(() => { paintChips(); menuDone(); refreshStatus(); },
            () => { panel.appendChild(el('div', { class: 'note', text: 'That copy could not be opened. The hub kept the one that works.' })); }); });
        if (bad || dead) r.classList.add('dim');
        panel.appendChild(r);
      }
      panel.appendChild(el('div', { class: 'note', text: 'Switching quality re-opens the title from the new copy, a few seconds in.' }));
    } else if (kind === 'speed') {
      panelHeading('speed', 'Speed');
      const segs = el('div', { class: 'segs' });
      for (const x of [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]) {
        const b = el('button', { class: `seg${player.rate === x ? ' on' : ''}`, type: 'button', text: `${x}x`,
          onclick: () => { player.setSpeed(x); paintChips(); menuDone(); } });
        focus.focusable(b);
        segs.appendChild(b);
      }
      panel.appendChild(segs);
      panel.appendChild(el('div', { class: 'note', text: 'Live channels play at their own speed.' }));
    } else if (kind === 'stats') {
      /* The measurements sheet. Every line names a fact this browser observed itself - picture size the
         decoder drew, frames it threw away, seconds of picture already downloaded past the clock - because
         a stat that borrows its voice from the hub would answer a different question than "how is my
         picture doing right here". */
      panelHeading('pulse', 'Stream stats');
      const grid = el('div', { class: 'stats' });
      const cells = {};
      const statRow = (key, label) => {
        const val = el('b');
        cells[key] = val;
        grid.appendChild(el('div', { class: 'statrow' }, el('span', {}, label), val));
      };
      statRow('picture', 'Picture');
      statRow('frames', 'Dropped frames');
      statRow('buffer', 'Buffered ahead');
      statRow('rate', 'Speed');
      statRow('audio', 'Audio');
      statRow('subs', 'Subtitles');
      panel.appendChild(grid);
      panel.appendChild(el('div', { class: 'note', text: 'These numbers come from this browser, not from the hub: they describe the picture you are watching on this machine, this minute.' }));
      const paintStats = () => {
        if (openKind !== 'stats') return;
        const st = player.state();
        cells.picture.textContent = st.videoWidth && st.videoHeight
          ? `${st.videoWidth} × ${st.videoHeight}` : 'no picture decoded yet';
        const total = Number(st.totalFrames) || 0;
        if (total > 0) {
          const dropped = Number(st.droppedFrames) || 0;
          const pct = Math.round((dropped / total) * 1000) / 10;
          cells.frames.textContent = `${dropped} of ${total} (${pct}%)`;
        } else cells.frames.textContent = 'this engine keeps no count here';
        const ahead = Math.max(0, Math.round(((Number(st.bufferedMs) || 0) - (Number(st.positionMs) || 0)) / 1000));
        cells.buffer.textContent = `${ahead}s`;
        const vol = player.volume() || {};
        cells.rate.textContent = `${Number(player.rate) || 1}x${vol.muted ? ' · muted' : ''}`;
        cells.audio.textContent = audioLabel();
        cells.subs.textContent = subLabel();
      };
      paintStats();
      statsTimer = setInterval(paintStats, 1000);
    }
    focus.focusDefault(panel.querySelector('.prow, .seg'));
  }

  /**
   * A choice has been made. If the viewer got here from the sheet, go back to the sheet — the value next
   * to the row just changed, and that is the proof the choice took. Straight from a bar chip, close.
   */
  function menuDone() {
    if (openKind !== 'all' && returnTo === 'all') openMenu('all');
    else closeMenu();
  }

  /** Back leaves one level at a time: submenu to sheet, sheet to the bar. */
  function backOut() {
    if (openKind !== 'all' && returnTo === 'all') openMenu('all');
    else closeMenu();
  }

  function closeMenu() {
    openKind = null;
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    returnTo = null;
    if (panelScoped) { panelScoped = false; focus.popScope(); }
    panel.classList.remove('open');
    // The slide-out plays over `hidden`: the panel is only unmounted once it has finished, and only if
    // nothing re-opened it in the meantime.
    if (panelTimer) clearTimeout(panelTimer);
    panelTimer = setTimeout(() => {
      if (openKind) return;
      panel.hidden = true;
      panelScrim.hidden = true;
      panel.textContent = '';
      // The scroll allowance belongs to an open sheet only: a stale one would leave the closed panel
      // scrollable for the next viewer to trip over.
      panel.style.overflowY = '';
      panel.style.overscrollBehavior = '';
      panel.style.webkitOverflowScrolling = '';
    }, PANEL_MS);
    // The ring goes back to whoever opened the panel: a control that was just closed is a dead key, and
    // the viewer pressing Back expects the bar they came from, not the top of the page.
    if (chromeVisible()) {
      const to = panelOpener && panelOpener.isConnected && focus.isFocusable(panelOpener) ? panelOpener : btnPlay;
      focus.focusDefault(to);
    }
    panelOpener = null;
    arm();
  }

  /* ------------------------------------------------------------------- events */

  // True while a decision we asked for is on screen. The shell reports READY whenever it feels like it -
  // it flips between READY and BUFFERING all through a normal film - so an unrelated READY must not wipe
  // away a question the viewer has not answered yet. Only their own choice, or the picture actually
  // starting to move again, closes it.
  let asking = false;
  /* Where the playhead stood when the frozen-copy card went up, so the position handler can tell a
     picture that really started again from one that merely reports itself playing. The two cards that
     ask the viewer something over the picture are dialogs like the failure card below: Back and Escape
     belong to the router on this screen, so plain centre content would make the remote's way out leave
     the player instead of answering the card. */
  let askedAtPositionMs = 0;
  let stuckDialog = null;
  let startDialog = null;
  /* The tap card carries its own counted wait while it is up: every other wait voice is muted for this
     window on purpose, so the card cannot stay frozen over a starved source. */
  let startNoteTimer = null;
  let startNoteNode = null;
  /* Which hand closed the start card: its own Play button and the programmatic replacements set this true;
     the modal system's walk-out paths (scrim, Escape, Back) leave it false so the close callback can tell
     "answered" from "stood down". */
  let startCloseProgrammatic = false;
  // What resolved the frozen-card dialog: 'hop' declines the keep-watching answer every other way out gives.
  let stuckAnswer = null;
  let playingSince = 0;
  // True only when the transport's own button parked a film that has not drawn its first frame yet; see
  // refreshStatus, which must not call an arriving film paused.
  let pausedIntent = false;
  let bufferNoteTimer = null;

  const offs = [];
  offs.push(player.on('negotiating', () => {
    waitingForTap = false;
    // A new negotiation is a fresh arrival, not a parked film: whatever pause intent the last copy left
    // behind must not label this one.
    pausedIntent = false;
    root.classList.remove('awaiting-play');
    setStatus('Getting playback ready…', 'wait');
    showLoading('Getting playback ready…', 14);
    armPrepareWatch();
  }));
  // build 96 loop: the controller's plain spoken notes (the cold-swarm restart and anything else that
  // deserves a sentence) land on the status line without screens having to know their shape in advance.
  offs.push(player.on('note', (d) => { if (d && d.text) setStatus(d.text, 'wait'); }));
  // build 96 loop: while one copy warms, the other copies become three presses instead of a secret menu.
  // Stremio lets a viewer hop between streams mid-spin; this is that move without leaving the screen.
  const altsRow = el('div', { class: 'ply-alts' });
  altsRow.hidden = true;
  root.appendChild(altsRow);
  let altChipStamp = '';
  /* One painter for the alternative-copy chips, called by the preparing news and by the error path below:
     a viewer who can hop between copies mid-spin must never lose that row because a card replaced it. */
  function paintAltChips(alts) {
    const list = Array.isArray(alts) ? alts.filter((a) => a && a.label) : [];
    const stamp = list.map((a) => String(a.id || a.label)).join('|');
    // Same copies offered again is not news: rebuilding identical buttons under a finger mid-tap would
    // swallow the press. Repaint only when the offer actually changes.
    if (stamp === altChipStamp && !altsRow.hidden) return;
    altChipStamp = stamp;
    altsRow.replaceChildren();
    let shown = 0;
    for (const a of list) {
      if (!a || !a.label) continue;
      const chipBtn = el('button', {
        class: 'btn ghost alt-chip', type: 'button',
        title: 'Play ' + String(a.label) + ' now',
        onclick: () => { player.pickWarmingSource(a.id); },
      }, String(a.label).slice(0, 30));
      focus.focusable(chipBtn);
      altsRow.appendChild(chipBtn);
      shown++;
      if (shown >= 3) break;
    }
    altsRow.hidden = shown === 0;
    if (!altsRow.hidden) placeAboveBar(altsRow, 100);
  }
  offs.push(player.on('preparing', (d) => {
    // The hub has the copy but has not put a byte on the wire yet. Keep the screen calm and say what
    // is happening; the controller asks again by itself, so there is nothing for the viewer to press.
    const attempt = Number(d && d.attempt) || 1;
    prepareAlts = Array.isArray(d && d.alts) ? d.alts.filter((a) => a && a.label).length : 0;
    // The chips name the copies standing behind this one. Over a living picture they are three identical
    // quality labels floating over faces mid-film — the transport's Quality menu already lists every copy,
    // so the row is restraint-free only when there is no picture to cover yet.
    if (!livingPicture()) paintAltChips(d && d.alts);
    // build 96 loop: name the slow party in plain words and count the tries, so a waiting viewer knows
    // whether the hub is working the swarm or waiting on a silent host — and that fallbacks exist.
    const detailText = String((d && d.detail) || '');
    const why = /floor|swarm/i.test(detailText) ? 'the swarm is still feeding it'
      : /no byte|cold|headers/i.test(detailText) ? 'nothing has arrived from this host yet' : '';
    const pool = Number(d && d.copies) > 1 ? `, ${d.copies} other copies stand ready behind it` : '';
    setStatus(`Preparing this copy — try ${attempt}${why ? ': ' + why : ''}${pool}`, 'wait');
    showLoading(`Preparing this copy… (try ${attempt})`, Math.min(58, 24 + attempt * 10));
  }));
  function armBufferNote() {
    if (bufferNoteTimer) clearTimeout(bufferNoteTimer);
    bufferNoteTimer = setTimeout(() => {
      if (status && /^The hub is holding/.test(status.textContent)) setStatus('', null);
    }, 7000);
  }
  /* A silent source sends nothing to react to: no preparing news, no buffer flip, sometimes no position
     tick for ten seconds or more, and one unchanging sentence across that silence reads as a frozen
     screen. The wait ages itself instead: past eight seconds the line starts counting, because a counted
     wait is a wait a viewer can sit through, and past twenty it names the way out when another copy
     stands behind this one. One builder feeds both the watchdog and the status row, so the tick cannot
     overwrite the count with a plainer word for the same silence. */
  let prepareStartedAt = 0;
  let prepareWatch = null;
  let prepareAlts = 0;
  let prepareSeeders = null;
  /* One owner for "when did this silence begin": every counted voice below stamps through here so the
     chip, the centre panel and the tap card can never print two different ages for one wait. */
  function stampPrepareClock() { prepareStartedAt = prepareStartedAt || Date.now(); }
  function prepareLineAge() {
    if (waitingForTap) return 0;
    const st = player.state();
    // The gate is a decoded picture, nothing else: a resumed film carries positionMs and a play intent
    // before its first frame exists, and stopping on either would silence the count in the exact
    // window tonight's sick hosts spend longest in. Width counts only once this response has played:
    // a re-open keeps the old picture's width in the element while its own frame is still coming.
    if (st.frameReady || (st.videoWidth > 0 && st.decoded) || player.ended) return 0;
    return Math.max(0, Math.round((Date.now() - prepareStartedAt) / 1000));
  }
  function prepareLineText(age) {
    const share = prepareSeeders === 0 ? ', nobody has it right now'
      : (prepareSeeders !== null ? `, ${prepareSeeders} sharing` : '');
    const tail = age < 20
      ? (share ? '.' : '. Slow sources can take a minute.')
      : (prepareAlts > 1 ? '. Another copy stands behind it in Quality.'
        : '. Some sources take a minute to answer.');
    return `Still buffering — ${age}s${share}${tail}`;
  }
  /* The tap dialog mutes every other wait voice on purpose, so during that window the card itself must
     carry the count: a frozen "your browser wants one tap" over a starved source reads as a dead screen.
     Same clock and same facts as the counted watch above, in opening voice instead of buffering voice. */
  function startWaitLine(age) {
    const share = prepareSeeders === 0 ? ', nobody has it right now'
      : (prepareSeeders !== null ? `, ${prepareSeeders} sharing` : '');
    const head = age < 3 ? `Opening ${spec.title || 'this film'}…` : `Still opening — ${age}s${share}`;
    if (age < 20) return `${head}. Slow sources can take a minute.`;
    return `${head}${prepareAlts > 1 ? '. Another copy stands behind it in Quality.' : '. Some sources take a minute to answer.'}`;
  }
  function paintStartNote() {
    // Painting a detached node is the point: the first tick must land before the modal system attaches
    // the card, or the opening second shows an empty line. Closing clears the node, so nothing stale paints.
    if (!startNoteNode) return;
    const age = Math.max(0, Math.round((Date.now() - prepareStartedAt) / 1000));
    startNoteNode.textContent = startWaitLine(age);
  }
  function stopStartNote() {
    if (startNoteTimer) clearInterval(startNoteTimer);
    startNoteTimer = null;
    startNoteNode = null;
  }
  // The centred panel and the top strip tell one story at two volumes; printing the same full sentence in
  // both made the most common wait state read as an echo. The centre keeps the patient whole sentence, the
  // strip carries the glanceable count: same truth, different lengths, neither repeating the other word
  // for word.
  function prepareLineShort(age) {
    const share = prepareSeeders === 0 ? ', nobody has it right now'
      : (prepareSeeders !== null ? `, ${prepareSeeders} sharing` : '');
    return `Still buffering — ${age}s${share}`;
  }
  function stopPrepareWatch() {
    if (prepareWatch) { clearInterval(prepareWatch); prepareWatch = null; }
  }
  // Debug mirror of the counted-wait state, same spirit as the player's __ply: when a status line misbehaves
  // the first question is always "was the watch even armed", and that answer lived nowhere observable.
  window.__prepDbg = () => {
    const st = player.state();
    return { watch: !!prepareWatch, tap: waitingForTap, startedAt: prepareStartedAt,
      age: prepareLineAge(), dec: st.decoded, fr: st.frameReady, w: st.videoWidth };
  };
  function armPrepareWatch() {
    stopPrepareWatch();
    // One clock for every counted word on the screen. The first-frame watch may already have stamped an
    // earlier start when the silence began; re-stamping here would rewind the centre's sentence while the
    // chip counts forward from a later second, and two numbers for one wait read as a fault.
    stampPrepareClock();
    prepareWatch = setInterval(() => {
      const age = prepareLineAge();
      if (age === 0) { stopPrepareWatch(); return; }
      if (age < 8) return;
      // The counted wait is a second writer to the status line, outside refreshStatus: without this gate
      // the count keeps ticking behind an open blocking card - or behind the tap dialog over a refused
      // autoplay - and tells the same news twice at two volumes.
      if (voiceBlocked || waitingForTap) return;
      // Fresh event words (a heal spent, a re-ask started) hold both mouths of this count for their
      // reading window. Round 126 measured the alternative: the one-hertz count spoke over every heal
      // within a second, so a viewer watched a hung source climb past 150 seconds with no sign that
      // anything had tried to rescue it.
      if (newsHolds()) return;
      const text = prepareLineText(age);
      setStatus(prepareLineShort(age), 'wait');
      // The first-frame watch owns the centred panel while a picture has never arrived: it names the
      // pickup spot and the hub's own ranking phase, which this line cannot. Two one-hertz writers over
      // one paragraph would flip the sentence back and forth every second.
      if (center.contains(loadBar) && !firstFrameWatch) loadText.textContent = text;
    }, 1000);
  }
  offs.push(player.on('ready', () => {
    if (!playingSince) playingSince = Date.now();
    stopPrepareWatch();
    autoMoves = 0;
    altsRow.hidden = true;
    altChipStamp = '';
    // A fresh picture is news that supersedes any refusal note left over from before it arrived.
    errNote = '';
    // Metadata arrived: whatever card was up described a copy that is now answering, so it comes down.
    closeErrorDialog();
    /* A refusal can land after the tap that answered it, remounting the card over a picture that is already
       moving. Once the film runs - or the tap has plainly been spent - the card has nothing left to ask
       for, and "your browser wants one tap" printed over living pictures is a lie with a Play button. */
    if (!waitingForTap || player.state().playing) closeStartDialog();
    loadFill.style.width = '100%';
    armBufferNote();
    const st = player.state();
    if (!asking && !waitingForTap && !st.buffering && (st.positionMs > 400 || st.playing)) center.hidden = true;
    setPlayIcon();
    drawPosition();
    paintChips();
    refreshStatus();
    // Native captions are painted by the shell, which does not know our bar is there.
    player.subMargin(Math.round(bottom.getBoundingClientRect().height || px(140)));
  }));
  offs.push(player.on('position', () => {
    drawPosition(); drawNext(); tickSkip();
    const st = player.state();
    // The line must not outlive its reason: a negotiating note or an old buffer warning left over
    // from a mid-play hop hangs over a moving picture until some event happens to refresh the row.
    // Asking on the tick - cheap now that setStatus ignores unchanged words - retires it on its own.
    refreshStatus();
    // A pause that did not come from the play button - a seek re-open honouring the viewer's paused
    // intent, or the shell stopping the picture on its own - still owes the button its true glyph.
    if (!st.playing) setPlayIcon();
    const now = performance.now();
    const position = Math.round(st.positionMs);
    if (trackedPosition && st.playing && (native || st.videoWidth > 0)) {
      const elapsed = now - trackedPosition.at;
      const moved = position - trackedPosition.position;
      if (elapsed < 3000 && (isLiveFeed || (moved > 0 && moved < Math.max(1500, elapsed * 3)))) {
        elapsedWatch += Math.round(elapsed);
      }
      if (savedWatch === 0 && elapsedWatch >= 2000 && now - progressAttemptAt > 2500) postProgress();
    }
    trackedPosition = { at: now, position };
    if (!asking && !waitingForTap && !st.buffering && (st.frameReady || (st.playing && st.positionMs > 400)) && center.contains(loadBar)) {
      center.hidden = true;
      setPlayIcon();
    }
    // A question about a frozen copy is answered by the picture moving again, not only by a keypress.
    // "Playing" on its own is not movement — a stream can report itself playing while the playhead is
    // frozen — so the playhead has to have travelled on from where the card went up (the same delta
    // idea as the watch-time tracker above).
    if (asking) {
      if (st.playing && !st.buffering && st.positionMs > 0
          && st.positionMs - askedAtPositionMs >= STUCK_RESUME_MS) {
        closeStuckDialog();       // its close callback answers the stay and resets asking/centre/status
        asking = false;
        center.hidden = true;
        refreshStatus();
      }
    }
  }));
  /* Round 61: a picture that has not arrived yet can go quiet - Chrome stops emitting waiting/stalled
     when a fetch hangs outright, and the clock rule in stall.js keeps its own startup grace and its
     never-moved exclusions. Measured live under a 100kbps throttle: black screen, at most a stale stall
     toast, and no word about the wait. This watch re-feeds the loading surface once a second while the
     buffer stays empty and no frame has decoded, says how long that has been true (and how many peers are
     sharing when the hub knows), and after FIRST_FRAME_ASK_MS puts a way out inside the overlay so a hung
     copy is never the only thing on screen. */
  const FIRST_FRAME_ASK_MS = 10000;
  let firstFrameWatch = null;
  let ffAsk = null;
  /* One predicate for every trigger. Tonight's capture showed a screen where the engine claimed playing,
     the element sat paused at zero, the pill fell through to silence and the loading overlay never rose:
     every existing gate waited on st.buffering, which that copy never set. "Wanted, no frame yet, no move"
     is the honest definition of the silence, whatever flags surround it - except a pause the viewer asked
     for, which already has its own word on the status line. */
  function firstFrameSilent(st) {
    if (waitingForTap || player.ended) return false;
    /* Ground truth is the element, never state().positionMs: while a resume or seek sits pending the
       projected state reports the TARGET (measured: pos58989 on an element still at zero seconds), which
       once silenced this watch over a black resume screen. A frame that decoded, or an element clock past
       the opening with data behind it, ends the silence; a pending seek does not. */
    if (st.frameReady) return false;
    const v = fsVideo();
    if (v && !v.seeking && v.readyState >= 2 && v.currentTime > 0.3) return false;
    if (pausedIntent && !st.buffering) return false;
    /* The element itself is the last witness: tonight's stuck copy left state.playing true on an element
       that sat paused at zero seconds, and every gate trusting the flags stayed silent over a black screen.
       A pause the viewer ordered was already refused above, so a paused element at zero here can only mean
       the picture we wanted has not arrived. */
    return !!st.buffering || !st.playing || !!(v && v.paused && v.currentTime < 0.3);
  }
  function stopFirstFrameWatch() {
    if (firstFrameWatch) clearInterval(firstFrameWatch);
    firstFrameWatch = null;
  }
  function mountFirstFrameAsk() {
    if (ffAsk) return;
    const alts = player.target && Array.isArray(player.target.alternatives)
      ? player.target.alternatives.length : 0;
    /* Round 126: a chip used to need another copy to point at, and the whole public-domain shelf has
       exactly one copy each - so a hung opening on those titles offered nothing at all past the count:
       no heal word survived (see NEWS_HOLD_MS above), no button existed. The honest replacement for
       "choose another stream" when no other stream exists is "ask this one again": retry() re-opens the
       very address at the very point, which is the only move left that is not a lie. */
    ffAsk = chip(alts > 0 ? 'Choose another stream' : 'Try this copy again', true, () => {
      if (alts > 0) {
        setStatus('Looking for another copy...', 'wait');
        player.giveUpOnCurrent().then(null, () => setStatus('No other copy would open', 'bad'));
      } else {
        player.retry(); // its 'retrying' word rides the event and holds the line via announceNews
      }
    });
    center.appendChild(ffAsk);
  }
  function armFirstFrameWatch() {
    if (!firstFrameSilent(player.state())) return;
    if (firstFrameWatch) return;
    const t0 = Date.now();
    // Whoever hears the silence first owns the clock: the counted words on the chip and in the centre must
    // never disagree about how long the viewer has waited.
    stampPrepareClock();
    firstFrameWatch = setInterval(() => {
      const dbg = window.__ffdbg || (window.__ffdbg = {});
      dbg.ticks = (dbg.ticks || 0) + 1;
      const st = player.state();
      if (!firstFrameSilent(st)) { stopFirstFrameWatch(); return; }
      const age = Math.max(prepareLineAge(), Math.round((Date.now() - t0) / 1000));
      dbg.age = age;
      let tail = prepareSeeders ? ` — ${prepareSeeders} sharing` : '';
      /* A resumed film boots its copy aimed halfway in; naming the spot turns the wait from "something is
         happening" into "your place is being fetched", which is the same promise the shelf made. */
      if (st.resumePending && Number(st.positionMs) > 30_000) tail += ` · picking up at ${clock(Number(st.positionMs))}`;
      /* Before a seat exists the count reads as if bytes were already coming, and a phone that spends
         half a minute ranking copies looks frozen. Naming the phase keeps the wait honest either way. */
      if (!player.target) tail += ' · the hub is still choosing a copy';
      showLoading(st.buffering
        ? `Buffering the first seconds… ${age}s${tail}`
        : `The picture has not arrived yet… ${age}s`, 68);
      if (age * 1000 >= FIRST_FRAME_ASK_MS) mountFirstFrameAsk();
    }, 1000);
  }
  /* A one-hertz sweep is the third trigger and the one that cannot miss: tonight's black-screen capture had
     neither a bus event nor a refreshStatus pass arriving while the copy starved, so relying on either left
     the overlay absent exactly when the viewer needed it. State is read here once a second and nothing else. */
  /* Round 101: the self-heal events were invisible to headless captures - every freeze proof had to scrape
     rendered sentences out of the page text. Tally them here and let the same debug object carry the counts,
     so a run can say "two heals, one question" instead of guessing from pixels. */
  const stallTally = { heal: 0, stuck: 0 };
  let firstFrameSweep = null;
  firstFrameSweep = setInterval(() => {
    try {
      const silent = firstFrameSilent(player.state());
      if (silent) armFirstFrameWatch();
      else stopFirstFrameWatch();
      /* One debug object for headless captures: the sweep proves itself alive and reports exactly which
         clause of the predicate the state satisfies when the screen looks wrong but every channel is quiet. */
      const stb = player.state();
      window.__ffdbg = Object.assign(window.__ffdbg || {}, {
        s: silent ? 1 : 0, b: !!stb.buffering, p: !!stb.playing, f: !!stb.frameReady,
        pos: Math.round(stb.positionMs || 0), td: Math.round(Number(player.target && player.target.durationMs) || 0),
        d: Math.round(Number(stb.durationMs) || 0),
        tk: player.target ? Object.keys(player.target).slice(0, 14).join(",") : "none",
        hl: stallTally.heal, sk: stallTally.stuck,
        sw: player.debug ? JSON.stringify(player.debug()) : "-",
      });
    } catch (e) { window.__ffdbg = Object.assign(window.__ffdbg || {}, { err: String(e && e.message || e) }); }
  }, 1000);
  offs.push(player.on('buffering', (d) => {
    /* The event names its own state (`buffering`) and carries the seeder count with it: hand both to
       describePlayback or its "Buffering slowly — N people sharing" lines could never be reached.
       The old call passed an empty object on either branch, and tested a field (`on`) the event
       does not carry. */
    refreshStatus(d && d.buffering ? { buffering: true, seeders: d.seeders } : {});
    if (d && d.seeders !== undefined) prepareSeeders = d.seeders;
    /* One entry per stall episode, not per event: the bus can repeat `buffering: true` for a single hold
       (`waiting` and then `stalled` both fire), and a tally that double-counts one freeze would accuse
       every copy twice. The first hold of a title is preparation and stays uncounted until play begins. */
    if (d?.buffering) {
      if (!stallArmed) {
        stallArmed = true;
        if (stallStarted) {
          stallCount += 1;
          maybeStallNote();
        }
      }
    } else {
      stallArmed = false;
    }
    drawPosition();
    /* The bus event is the authority here, not the merged state: the state can lag a tick behind the
       event (and on some backends never carries the flag), and gating the honesty card on it left the
       viewer staring at a black picture with one small spinner pill while the hub held every byte - the
       exact "stuck on loading" night a flaky addon turned Eetha into a mystery. A buffering answer now
       always raises the prepared card; the state only chooses which sentence it speaks. */
    if (d?.buffering && !waitingForTap && !asking) {
      const st2 = player.state();
      showLoading(st2.positionMs < 800 ? 'Buffering the first seconds…' : 'Buffering…', 68);
    }
    // Round 61: the watch owns the silence between events; the events only open and close it.
    if (d?.buffering) armFirstFrameWatch();
    else if (!firstFrameSilent(player.state())) stopFirstFrameWatch();
  }));
  offs.push(player.on('tracks', () => paintChips()));
  offs.push(player.on('resize', () => paintChips()));
  offs.push(player.on('speed', () => paintChips()));
  // Play and pause reach the room the moment they happen; the slow beat keeps carrying the playhead.
  offs.push(player.on('playstate', (p) => {
    if (!partySeat) return;
    partyPush({ playing: Boolean(p), positionMs: Math.max(0, Math.round(player.state().positionMs) || 0) });
  }));
  offs.push(player.on('target', (t) => {
    playingSince = 0;
    trackedPosition = null;
    // A new copy is a new story: the heal and question counts belong to the copy being watched now.
    stallTally.heal = 0;
    stallTally.stuck = 0;
    // A channel played by identity (a deep link, a zap) has no `type` in the URL. The hub names the kind
    // in its answer, so the floor becomes a live floor even when the route did not say so.
    if (t && (t.live === true || String(t.type || '').toLowerCase() === 'channel')) {
      isLiveFeed = true;
      if (!liveBadge.isConnected) content.insertBefore(liveBadge, content.firstChild);
    }
    player.setSources(t.alternatives || t.sources || []);
    paintChips();
    // The play answer is often the first thing that knows the channel's stable number, so the badge gets
    // a second look here — with the number the hub itself named.
    maybeZapBadge(t);
    if (t.title && !spec.title) title.textContent = t.title;
    if (native && t.tagline && !spec.subtitle) subtitle.textContent = t.tagline;
    live = !(Number(t.durationMs) > 0);
    syncTransport();
    refreshStatus();
  }));
  offs.push(player.on('retrying', () => {
    // A retry is still the loading screen, not a black picture: keep the title mark and the bar.
    announceNews('Asking for this copy again...', 'wait');
    showLoading('Asking for this copy again…', 58);
  }));
  // Self-heal, in order: the playhead froze, we asked the hub for this same copy at this same point, and if
  // that brought it back the note disappears on its own. Only a second freeze interrupts anyone.
  offs.push(player.on('healing', (d) => {
    stallTally.heal += 1;
    announceNews(
      `This copy stopped at ${clock(Math.max(0, Number(d && d.positionMs) || 0))} - asking the hub for it again...`, 'wait');
  }));
  // If the copy came back on its own while the question was still on screen, the question is moot.
  offs.push(player.on('healed', () => {
    freshNews = null;             // the resolution landed: the count may take the line back at once
    closeStuckDialog();           // goes down the way "Keep watching" does, answering the hub too
    center.hidden = true;
    asking = false;
    refreshStatus();
  }));
  offs.push(player.on('stuck', (d) => { stallTally.stuck += 1; drawStuck(d); }));
  /* One error UI. The failure card is a dialog mounted over the film through the app's modal system:
     Back and Escape dismiss it the way every other dialog here is dismissed, and its buttons take the
     ring while it is open. `errorDialog` remembers what is up so a second failure replaces it instead
     of stacking a second card on the first. */
  let errorDialog = null;
  /* The honest line a refusal over a moving picture leaves behind. The status refresher runs on every
     event and would erase it within a tick; this flag keeps it up while the picture lives and lets the
     next real news (a hold, a new answer, a ready) take the line back. */
  let errNote = '';
  /* Whether the stage carries a picture that is actually moving. A refusal, a preparation round or a
     stall landing over one must not bury it: those screens owe the viewer a line of news, not a centred
     card or a row of copy chips over the faces. Motion is part of the test on purpose: a frozen frame at
     zero is what an autoplay refusal leaves behind, and that viewer is owed the tap target, not a note
     claiming the picture keeps running while nothing runs. */
  function livingPicture() {
    const st = player.state();
    const moved = st.playing || Number(st.positionMs) > 400;
    return !!(moved && (st.frameReady || Number(st.videoWidth) > 0));
  }
  /* The three cards that ask something over the picture close the same way: one card at a time, and a
     newer answer replaces whichever was up rather than stacking on it. */
  function closeStuckDialog() {
    if (!stuckDialog) return;
    ctx.closeModals();
    stuckDialog = null;
    voiceBlocked = false;
  }
  function closeStartDialog() {
    if (!startDialog) return;
    startCloseProgrammatic = true;
    ctx.closeModals();
    startDialog = null;
  }
  function closeErrorDialog() {
    if (!errorDialog) return;
    ctx.closeModals();
    errorDialog = null;
    voiceBlocked = false;
  }
  /* How many silent hop-to-another-copy moves this viewing has spent. A seat that refuses on contact
     costs the viewer nothing the first two times; the budget resets the moment a picture arrives. */
  let autoMoves = 0;
  offs.push(player.on('error', (e) => {
    waitingForTap = e?.code === 'autoplay';
    altsRow.hidden = true;
    altChipStamp = '';
    errNote = '';
    root.classList.toggle('awaiting-play', waitingForTap);
    // Whichever card was up described a situation this error replaces.
    closeStuckDialog();
    closeStartDialog();
    closeErrorDialog();
    center.hidden = false;
    center.textContent = '';
    if (waitingForTap) {
      setPlayIcon();
      /* The browser refused to start the film by itself. Like the failure card below this is a dialog,
         not plain centre content: Back and Escape belong to the router on this screen, so a card that
         ignores them would make the remote's way out leave the player instead of answering it. */
      const box = el('div', {
        class: 'mbox ply-panel ply-start', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Start playback',
      });
      /* An empty glass card holding one pill read as an unfinished screen. The refusal is news, so the
         card says it: which film waits behind the tap, and whose policy asked for the tap. */
      if (spec.title) box.appendChild(el('h2', { text: spec.title }));
      /* A resumed film waits behind this tap too, and the shelf already promised a spot. Naming it here
         keeps the refusal from reading as "start from zero" when the transport below says otherwise. */
      const stTap = player.state();
      const pickup = !isLiveFeed && stTap.resumePending && Number(stTap.positionMs) > 30_000
        ? ` We'll pick up at ${clock(Number(stTap.positionMs))}.` : '';
      box.appendChild(el('p', {
        text: (isLiveFeed ? 'Your browser wants one tap before the live feed begins.'
          : 'Your browser wants one tap before the picture and sound begin.') + pickup,
      }));
      const start = chip('Play', true, () => {
        closeStartDialog();       // the close callback clears the awaiting state and seats the ring
        player.play();
        setPlayIcon();
      });
      box.appendChild(start);
      /* The counted wait lives inside the card while the card is up, and nowhere else: the watch chips
         and the centre panel stay muted until this dialog stands down (see the waitingForTap gates). */
      const note = el('p', { class: 'ply-start-note note', 'data-probe': 'start-wait' });
      box.appendChild(note);
      startNoteNode = note;
      stampPrepareClock();
      if (startNoteTimer) clearInterval(startNoteTimer);
      startNoteTimer = setInterval(paintStartNote, 1000);
      paintStartNote();
      startDialog = ctx.mountModal(box, () => {
        stopStartNote();
        const walkout = !startCloseProgrammatic;
        startCloseProgrammatic = false;
        startDialog = null;
        // Walked out without pressing Play (Back, Escape, the scrim): the card stands down and the
        // transport stays available — Play there starts the film exactly as this button did.
        waitingForTap = false;
        root.classList.remove('awaiting-play');
        center.hidden = true;
        /* Round 62: standing down is not cancelling. The refusal was the browser's policy about sound, not
           the viewer's wish about the film, and the tap that walked the card out IS user activation - so
           re-arm playback under it instead of leaving a paused element behind an honest-looking overlay
           (which the first-frame watch above would then correctly call silence). A viewer who truly wants
         nothing here pauses one second later and means it. */
        /* Round 124: the gate asks "is a picture already moving?", and frameReady cannot answer it -
           it is readyState >= 2 (engine :886), true from loadedmetadata onward even over a film that
           sat paused at zero with never one frame shown. Gating on it made this re-arm dead code on
           every browser that fetched metadata, so walking the card out dismissed it and left the
           paused element behind. `playing` is the truth the comment always meant. */
        if (walkout && !player.ended && !player.state().playing) {
          player.play();
          setPlayIcon();
        }
        if (chromeVisible()) focus.focusDefault(btnPlay);
      });
      center.hidden = true;       // the card lives in the dialog now, not behind the centre overlay
      setStatus('', null);
      return;
    }
    // Two different dead streams. One is a copy the swarm has not started feeding yet, and the answer is
    // to wait and re-ask the same address; only a copy that died after it began, or that this browser
    // cannot decode at all, is worth sending the viewer off to look for another.
    const waiting = !!(e && e.waiting);
    /* The television's failure card, carried over as the app's own dialog: one centred card over a scrim,
       mounted through ctx.mountModal so Back and Escape dismiss it the way every other dialog here is
       dismissed, and so the ring belongs to it while it is open. One shape, one error UI - the status
       line under the picture no longer repeats the news. The primary way out is Try again, focused,
       exactly where the television focuses it. A live channel has no "another copy": it has another
       channel, so its card offers what the television's card offers - Try again, Next channel, Back. */
    const heading = waiting ? 'This copy is still being prepared'
      : (e && e.starvedFast) ? 'This copy went quiet on the hub'
      : (isLiveFeed ? 'This channel is off the air' : 'This copy would not play');
    closeErrorDialog();
    center.hidden = true;
    setStatus('', null);
    /* A copy that refuses on contact should not spend a dialog on the viewer. Hop silently to another
       copy twice - the same move the Next copy button makes - and only interrupt when the hub has
       nothing else to offer or the hops ran out. A waiting copy and a live feed keep their own cards. */
    if (!waiting && !isLiveFeed && !player.pinned && !['403', 'no-source'].includes(e?.code) && autoMoves < 2 && Array.isArray(player.tried) && player.tried.length > 0) {
      autoMoves += 1;
      /* Naming the refusal when the copy's own codec says why: a viewer told "that copy refused" hunts
         for a broken stream, and is told the truth instead — this decoder cannot draw it. */
      const pk = (player.target && player.target.picked) || {};
      const cc = (player.target && player.target.videoCodec) || pk.videoCodec || '';
      setStatus(e && e.starvedFast
        ? 'That copy stopped answering - asking the hub for another one...'
        : (cc
          ? `This browser cannot draw ${codecName(cc) || String(cc).toUpperCase()} - asking the hub for another copy...`
          : 'That copy refused to play - asking the hub for another one...'), 'wait');
      void player.giveUpOnCurrent();
      return;
    }
    /* A refusal that arrives over a picture already moving must not bury it. The swarm can go quiet on
       one copy while another keeps feeding this screen - a stall healed, a warm retry failed - and a scrim
       with a centred card would then claim the film is gone when it plainly is not. Say it in the status
       line instead, keep the alternative-copy chips as the way out, and let the transport stay unmasked.
       Only a screen with no living picture yet owes the viewer the full blocking card. */
    const pictureAlive = livingPicture();
    if (pictureAlive) {
      center.hidden = true;
      errNote = waiting
        ? 'One copy went quiet on the hub - your picture keeps running.'
        : ((e && e.message) || 'The hub could not open it.') + ' - your picture keeps running.';
      setStatus(errNote, 'wait');
      paintAltChips(player.target && (player.target.alternatives || player.target.sources));
      return;
    }
    const box = el('div', {
      class: 'mbox ply-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': heading,
    });
    box.appendChild(el('div', { class: 'big', text: heading }));
    /* Which thing failed, named the way the television's card names it: for a channel, the number and name
       the viewer put into the remote; for a copy, the copy it was being watched in. A card that only says
       "cannot play" leaves the viewer guessing which of four things broke. A copy still arriving has not
       refused anything - peers are owed bytes, not a verdict - so its kicker says warming up and lets the
       heading keep the news of preparation; a terminal refusal keeps "Cannot play". */
    const tag = [waiting ? 'Warming up' : (isLiveFeed ? 'Off the air' : ((e && e.starvedFast) ? 'Stalled' : 'Cannot play'))];
    if (isLiveFeed) {
      const n = channelNumber();
      if (n != null && n !== '') tag.push(String(n));
      if (spec.title) tag.push(spec.title);
    } else {
      const picked = player.target && player.target.picked;
      const which = picked && (qualityWord(picked.quality) || picked.label);
      if (which) tag.push(which);
    }
    box.appendChild(el('div', { class: 'kick', text: tag.join('  ·  ') }));
    box.appendChild(el('div', { class: 'small', text: waiting
      ? 'The hub asked the peers sharing it and nothing has arrived. Waiting longer often fixes it — '
        + 'another copy is usually ready right away.'
      : (e && e.message) || 'The hub could not open it.' }));
    // What the hub ruled out, one line each, and the number it left out stated rather than dropped.
    const verdicts = ((e && e.tried) || []).map((r) => String(r).trim()).filter(Boolean);
    for (const r of verdicts.slice(0, 3)) box.appendChild(el('div', { class: 'why', text: `· ${r}` }));
    if (verdicts.length > 3) {
      box.appendChild(el('div', { class: 'why', text: `· and ${verdicts.length - 3} more this hub tried` }));
    }
    /* The hub's own sentence for why the press found nothing rides with the refusal. Showing it beside the
       per-source verdicts turns three dead ends into one explained outage; skipped whenever the headline
       message or a verdict already carries the same words. */
    const hubWhy = String((e && e.detail) || '').trim();
    const hubMsg = String((e && e.message) || '').trim();
    if (hubWhy && hubWhy !== hubMsg && !verdicts.some((v) => v.includes(hubWhy))) {
      box.appendChild(el('div', { class: 'why', text: `· ${hubWhy}` }));
    }
    /* Round 58: the carrier census rides under the verdicts. "This copy would not play" next to a line
       naming the sources that were quiet while the press walked turns a dead end into a diagnosis. */
    const census = e && e.carriersNote ? String(e.carriersNote).trim() : '';
    if (census) box.appendChild(el('div', { class: 'why carriers-line', text: `· sources: ${census}` }));
    if (isLiveFeed) {
      box.appendChild(el('div', { class: 'btns' },
        chip('Try again', true, () => { closeErrorDialog(); player.retry(); }),
        chip('Next channel', false, () => { closeErrorDialog(); ctx.zap(1); }),
        chip('Back', false, () => { closeErrorDialog(); ctx.back(); })));
    } else {
      const again = chip('Try again', true, () => { closeErrorDialog(); player.retry(); });
      const qualityChip = chip('Quality', false, () => { closeErrorDialog(); openMenu('quality', qualityChip); });
      const home = chip('Back', false, () => { closeErrorDialog(); ctx.back(); });
      box.appendChild(el('div', { class: 'btns' }, again, qualityChip, home));
    }
    voiceBlocked = true;
    errorDialog = ctx.mountModal(box, () => {
      errorDialog = null;
      // Whatever dismissed the card - button, Back key or the router walking the stack - the status line
      // owes its voice back on the next tick.
      voiceBlocked = false;
      // Whatever dismissed the card, the ring lands back on the transport instead of nowhere.
      if (chromeVisible()) focus.focusDefault(btnPlay);
    });
    // Clicking the scrim away is the mouse's equivalent of the Back key.
    errorDialog.addEventListener('click', (ev) => { if (ev.target === errorDialog) closeErrorDialog(); });
    focus.focusDefault(box.querySelector('button'));
  }));
  offs.push(player.on('ended', () => {
    setPlayIcon();
    // The countdown usually rolls before this fires; ended is the safety net for a stream that stops
    // short of the last position event. A viewer who pressed "Stay" finishes here on purpose.
    if (nextEpisode()) {
      if (AUTO_MS > 0 && !stayed && !autoPlayed) { autoPlayed = true; playNext(true); return; }
      drawNext(); nextUp.classList.remove('hide'); return;
    }
    ctx.back();
  }));

  /**
   * The reload has already been spent and the picture is still frozen, so this is the viewer's decision and
   * not ours: take one of the other copies, or stay with this one and let the peers catch up. Nothing is
   * offered as a third option that is really just the retry we already tried.
   */
  function drawStuck(d) {
    show();
    // A newer freeze replaces the card rather than stacking a second one on the first.
    if (stuckDialog) { stuckAnswer = 'replace'; closeStuckDialog(); }
    asking = true;
    /* Where the playhead stood when the card went up: the position handler only answers the question
       once the picture has provably moved on from here (STUCK_RESUME_MS), because "playing" alone is
       a flag a frozen stream can still wear. */
    askedAtPositionMs = Math.round(Number(player.state().positionMs) || 0);
    center.textContent = '';
    /* The same card as the unplayable one: heading, the quiet uppercase line that says which copy, one
       sentence about what happened, then the ways out as chips — and mounted through ctx.mountModal
       like that card, so Back, Escape and the scrim answer it instead of falling through to the
       router. Two failure states, one shape. */
    const box = el('div', {
      class: 'mbox ply-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'This copy has stopped moving',
    });
    box.appendChild(el('div', { class: 'big', text: 'This copy has stopped moving' }));
    box.appendChild(el('div', { class: 'kick', text: `Still frozen · ${d.label}` }));
    const alt = Number((d && d.alternates) || 0);
    box.appendChild(el('div', { class: 'small', text: `${d.label} froze here and asking the hub for it again did not start it up. `
      + (alt ? `${alt} other cop${alt === 1 ? 'y is' : 'ies are'} available on this title.`
        : 'Nothing else was offered for this title, so the only choice is to wait it out.') }));
    const buttons = [];
    if (alt) {
      const other = chip('Choose another stream', true, () => {
        stuckAnswer = 'hop';            // a hop is not a stay: the close callback must not also answer keep-watching
        closeStuckDialog();
        setStatus('Looking for another copy...', 'wait');
        player.giveUpOnCurrent().then(null, () => setStatus('No other copy would open', 'bad'));
      });
      buttons.push(other);
    }
    const stay = chip('Keep watching this one', !alt, () => {
      closeStuckDialog();               // the close callback answers the stay: keepWatching and the resets
    });
    buttons.push(stay);
    /* Round 126: with no other copy there is exactly one honest move left - ask this one again. The card
       already admits "asking the hub for it again did not start it up", so offering the ask as a button
       turns the dead end into a choice the viewer can repeat. retry() re-opens the same address at the
       same point; its event word holds the status line through NEWS_HOLD_MS like every other remedy. */
    if (!alt) {
      buttons.push(chip('Ask the hub again', false, () => {
        closeStuckDialog();               // answers the stay first, then the ask rides in behind it
        player.retry();
      }));
    }
    box.appendChild(el('div', { class: 'btns' }, ...buttons));
    voiceBlocked = true;
    stuckDialog = ctx.mountModal(box, () => {
      stuckDialog = null;
      voiceBlocked = false;
      asking = false;
      center.hidden = true;
      /* Every way out of the card is an answer. Walking away without choosing — Back, Escape, the
         scrim — means staying with this copy and letting the peers catch up, the same answer the
         "Keep watching" button gives; only an explicit hop to another copy declines it. */
      if (stuckAnswer !== 'hop') player.keepWatching();
      stuckAnswer = null;
      refreshStatus();
      /* The first-frame chip lives in the centre this card empties, and the mount guard keeps it from
         coming back on its own. If the opening is still silent when the card closes, hand the chip back:
         the viewer's way back must not die together with the dialog that covered it. */
      if (ffAsk && !ffAsk.isConnected && firstFrameSilent(player.state())) center.appendChild(ffAsk);
      // Whatever dismissed the card, the ring lands back on the transport instead of nowhere.
      if (chromeVisible()) focus.focusDefault(btnPlay);
    });
    focus.focusDefault(buttons[0]);
  }

  function tickSkip() {
    const st = player.state();
    if (live || player.ended) return hideSkip();
    // An intro is a thing the hub marks on an episode. No window, no button: a control that guesses is
    // worse than a control that is absent. A future intro source only has to send `introEndMs`
    // (and optionally `introStartMs`) in the play answer.
    if (isLiveFeed) return hideSkip();
    const introEnd = Number(spec.introEndMs) || 0;
    if (introEnd <= 0) return hideSkip();
    const introStart = Number(spec.introStartMs) > 0
      ? Number(spec.introStartMs)
      : Math.max(0, introEnd - SKIP_DEFAULT_LENGTH);
    if (st.positionMs >= introStart && st.positionMs < introEnd) { skipToMs = introEnd; showSkip(); }
    else hideSkip();
  }

  /** The keyboard habits this screen answers, in one card instead of in folklore. '?' opens it; a remote
   *  viewer never meets it, which is exactly right — these are the keys only a keyboard has. */
  let helpDialog = null;
  function closeHelpDialog() {
    if (!helpDialog) return;
    ctx.closeModals();
    helpDialog = null;
    if (chromeVisible()) focus.focusDefault(btnPlay);
  }
  function drawHelp() {
    if (helpDialog) return;
    show();
    const box = el('div', { class: 'mbox kbdhelp' });
    box.appendChild(el('div', { class: 'head', text: 'Keyboard' }));
    const rows = [
      ['Space / K', 'play and pause'],
      ['J / L', 'back or forward ten seconds'],
      ['Left / Right', 'seek; holding keeps seeking'],
      ['Up / Down', 'volume'],
      ['F', 'fullscreen'],
      // The picture-in-picture row exists only where the button does — the card lists what this player
      // answers, not what a player somewhere else might.
      ...(canPip ? [['P', 'picture-in-picture']] : []),
      ['M', 'mute'],
      ['0 - 9', 'jump to a tenth of the film'],
      ['Escape', 'back out'],
    ];
    for (const pair of rows) {
      box.appendChild(el('div', { class: 'why' },
        el('b', { text: pair[0] }), el('span', { text: '  ' + pair[1] })));
    }
    box.appendChild(el('div', { class: 'btns' }, chip('Close', true, closeHelpDialog)));
    helpDialog = ctx.mountModal(box, closeHelpDialog);
    helpDialog.addEventListener('click', (ev) => { if (ev.target === helpDialog) closeHelpDialog(); });
    focus.focusDefault(box.querySelector('button'));
  }

  /* -------------------------------------------------------------------- keys */

  // Topmost while this screen lives: the transport owns left/right/OK, and digits mean "jump to".
  const handler = (e, key) => {
    keyboardPlayback = true;
    root.classList.remove('ply-pointer');
    show();
    if (key === 'Escape' || key === 'GoBack' || key === 'BrowserBack' || key === 'Back') {
      if (openKind) { backOut(); return true; }
      return false;                       // let the router unwind the route
    }
    if (key === 'Backspace') {
      if (openKind) { backOut(); return true; }
      return false;
    }
    // build 96 loop: the shortcuts below are real but invisible until now; '?' is the one key every
    // keyboard already has for "show me what I can press".
    if ((key === '?' || (key === '/' && e.shiftKey)) && !openKind) { drawHelp(); return true; }
    if (key === 'MediaPlayPause' || key === 'PlayPause') { togglePlayback(); return true; }
    if (!openKind && !asking && center.hidden) {
      const active = focus.getFocus();
      if (key === 'ArrowDown' && active === trk) {
        focus.focusDefault(btnPlay);
        return true;
      }
      if (key === 'ArrowUp' && !isLiveFeed && transport.contains(active)) {
        focus.focusDefault(trk);
        return true;
      }
      if (key === 'ArrowDown' && transport.contains(active)) return true;
    }
    // A live feed has no position for a remote to jump around, so the transport keys are left to the router
    // rather than spending them on a seek that cannot land.
    // A channel has no position, so left/right are the channel keys. This is the same habit as a
    // set-top box: the remote's arrows change the channel, and there is no scrubber to land on. A sheet
    // that is open owns left/right instead — the ring has to be able to walk the panel's rows.
    if (isLiveFeed && !openKind && !transport.contains(focus.getFocus())
        && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      ctx.zap(key === 'ArrowLeft' ? -1 : 1);
      return true;
    }
    if (isLiveFeed && (key === 'MediaTrackNext' || key === 'MediaTrackPrevious')) {
      ctx.zap(key === 'MediaTrackNext' ? 1 : -1);
      return true;
    }
    // The remote's own Channel Up/Down keys tune the live row, exactly as the native player answers them.
    if (isLiveFeed && (key === 'ChannelUp' || key === 'ChannelDown')) {
      ctx.zap(key === 'ChannelUp' ? 1 : -1);
      return true;
    }
    if (key === 'MediaFastForward' && !isLiveFeed) { player.seekBy(SEEK_FWD); showGhost(); return true; }
    if (key === 'MediaRewind' && !isLiveFeed) { player.seekBy(-SEEK_BACK); showGhost(); return true; }
    if (key === 'MediaTrackNext' && nextEpisode()) { playNext(); return true; }
    // On a film or an episode, the remote's Previous-track key goes back to the top of what is playing —
    // the same habit as skipping to the start of a track. (On a channel the key zaps, handled above.)
    if (key === 'MediaTrackPrevious' && !isLiveFeed) { player.seek(0); showGhost(); return true; }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const a = document.activeElement;
      // The track is the scrubber; the transport buttons and the menu chips in the same row step along the
      // band instead. Same rule as before the chips moved into the bar — they just have to be named now.
      if (a === trk || (a && bar.contains(a) && !a.classList.contains('pbtn') && !a.classList.contains('iconbtn'))) {
        player.seekBy(key === 'ArrowLeft' ? -SEEK_BACK : SEEK_FWD);
        showGhost();
        return true;
      }
      return false;
    }
    if (/^[0-9]$/.test(key)) {
      const dur = durKnown();
      if (!live && dur) { player.seek(Math.floor(dur * (Number(key) / 10))); showGhost(); }
      return true;
    }
    // Volume: hardware keys arrive as VolumeUp/VolumeDown in the browser, and the signs are the
    // desktop habit. Answered only where the backend carries a volume; everywhere else the keys fall
    // through to whatever sits behind this screen, and a typing field above never reaches here anyway.
    if (key === 'VolumeUp' || key === 'VolumeDown' || key === 'VolumeMute'
        || key === '+' || key === '=' || key === '-' || key === '_') {
      const vol = player.volume();
      if (!vol) return false;
      if (key === 'VolumeMute') {
        player.setMuted(!vol.muted);
      } else {
        const up = key === 'VolumeUp' || key === '+' || key === '=';
        player.setVolume(Math.min(1, Math.max(0, vol.volume + (up ? 0.05 : -0.05))));
      }
      flashVolume();
      return true;
    }
    // build 96 loop: the desktop habit keys. A keyboard parked in front of this screen expects what
    // every streaming box trained everyone on: space or k plays and pauses, f fills the display, m
    // silences it, j and l step the picture ten seconds at a time. Typing fields never reach this
    // handler and an open sheet owns its own keys above, so these fire only where nothing else claims
    // them — including the space bar, which elsewhere on the web scrolls the page under the film.
    if (!openKind) {
      if (key === ' ' || key === 'k' || key === 'K') { togglePlayback(); return true; }
      if ((key === 'f' || key === 'F') && canFullscreen) {
        if (fsActive()) exitFullscreen(); else enterFullscreen();
        return true;
      }
      // build 96 loop: p lifts the picture off the page into the system's floating window, and p again
      // brings it back — the same one-key promise fullscreen keeps with f.
      if ((key === 'p' || key === 'P') && canPip) { void togglePip(); return true; }
      if (key === 'm' || key === 'M') {
        const vol = player.volume();
        if (!vol) return false;
        player.setMuted(!vol.muted);
        flashVolume();
        return true;
      }
      if (!isLiveFeed && (key === 'j' || key === 'J' || key === 'l' || key === 'L')) {
        player.seekBy((key === 'j' || key === 'J') ? -10_000 : 10_000);
        showGhost();
        return true;
      }
    }
    return false;
  };
  pushHandler(handler);

  // Holding Left or Right on the scrubber keeps seeking: the remote auto-repeats the key while it is held,
  // and input.js swallows repeats on purpose everywhere else. Here a repeat is the whole point, so this
  // screen listens for them directly at the window — same band rule as a single press, one step per repeat.
  const holdSeek = (e) => {
    if (!e.repeat || isLiveFeed || openKind) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const a = document.activeElement;
    if (a === trk || (a && bar.contains(a) && !a.classList.contains('pbtn') && !a.classList.contains('iconbtn'))) {
      player.seekBy(e.key === 'ArrowLeft' ? -SEEK_BACK : SEEK_FWD);
      showGhost();
      e.preventDefault();
    }
  };
  window.addEventListener('keydown', holdSeek);
  offs.push(() => window.removeEventListener('keydown', holdSeek));
  // The scrubber is only a control when there is a position to scrub to.
  if (!isLiveFeed) {
    focus.focusable(trk);
    /* Scrubbing by pointer. A press lands on the point that was pointed at, and a finger or mouse that keeps
       holding drags the picture along the line. A tap-only bar makes a phone viewer aim at a thin strip
       over and over and never shows where they are going; a held drag is the gesture a set-top box already
       answers, and the throttled drag below keeps the picture from chasing every move event. */
    let scrubbing = false;
    let lastScrubAt = 0;
    let lastGhostAt = 0;
    const SCRUB_MS = 120;
    const GHOST_MS = 250;
    const scrubReady = () => {
      const r = trk.getBoundingClientRect();
      return !!r.width && !live && !openKind && durKnown() > 0;
    };
    const ratioAt = (ev) => {
      const r = trk.getBoundingClientRect();
      return r.width ? Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) : 0;
    };
    const scrubTo = (ratio, soft) => {
      const dur = durKnown();
      if (!dur) return;
      const now = Date.now();
      // Dragging fires tens of moves a second; the picture needs a handful, and the lift always lands.
      if (soft && now - lastScrubAt < SCRUB_MS) return;
      lastScrubAt = now;
      player.seek(Math.max(0, Math.min(1, ratio)) * dur);
      if (!soft || now - lastGhostAt > GHOST_MS) { lastGhostAt = now; showGhost(); }
    };
    trk.addEventListener('pointerdown', (e) => {
      if (!scrubReady() || (e.button != null && e.button !== 0)) return;
      scrubbing = true;
      lastScrubAt = 0;
      // Holding the pointer keeps the drag alive even when the finger slips off the thin line.
      try { trk.setPointerCapture(e.pointerId); } catch { /* a stale pointer is not fatal */ }
      scrubTo(ratioAt(e), false);
    });
    trk.addEventListener('pointermove', (e) => { if (scrubbing) scrubTo(ratioAt(e), true); });
    const endScrub = (e) => {
      if (!scrubbing) return;
      scrubbing = false;
      try { trk.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      scrubTo(ratioAt(e), false);
      lastScrubAt = Date.now();
    };
    trk.addEventListener('pointerup', endScrub);
    trk.addEventListener('pointercancel', endScrub);
    // A drag that scrolls the page instead of the picture is a dead gesture on a phone.
    trk.style.touchAction = 'none';
    trk.style.userSelect = 'none';
    /* A click with no coordinates is the remote pressing OK on the bar, not a pointer: reading one would
       throw the ring at 0:00. A click that follows a drag is the same answer the drag already gave. */
    trk.addEventListener('click', (e) => {
      if (!e.detail || Date.now() - lastScrubAt < SCRUB_MS * 2 || !scrubReady()) return;
      scrubTo(ratioAt(e), false);
    });
    /* Home and End are the two keys a keyboard viewer looks for on a slider. Neither costs the navigator
       anything while the bar holds the ring, and both are answered here rather than by the page. */
    trk.addEventListener('keydown', (e) => {
      if (openKind) return;
      if (e.key !== 'Home' && e.key !== 'End') return;
      const dur = durKnown();
      if (!dur) return;
      player.seek(e.key === 'Home' ? 0 : dur);
      showGhost();
      e.preventDefault();
      e.stopPropagation();
    });
  }

  /* ------------------------------------------------------------------ start */

  /* Where the ring lands when the film opens. app.js asks the screen this question after the screen has
     finished building, and with nothing to point at it takes the first control in the document — which since
     the way out moved to the top-left would be Back, so the very first press of OK on arrival would leave
     the film. Play is the answer for a touched surface: it is the biggest thing on the floor and the one a
     person arrives to press, and a round button wears the entry ring without drawing a box around it.
     A live feed is the same answer, because play/pause is the only transport a channel offers.
     A surface with a physical keyboard lands on the scrub track instead, so the first arrow key seeks
     without walking ten controls to get there. The measured consequence, kept knowingly: a fine-pointer
     window squeezed down to the touch tier grows the track's transparent touch borders, and that border
     box — not the painted band — is what a box-shadow ring follows, so the resting ring reads as a boxed
     field until a key moves it. Phones are coarse pointers and take the Play branch, where the ring sits
     on one round button; verified both ways at 1886x949 and 390x844 against the live hub. */
  root.__defaultFocus = () => isLiveFeed || !keyboardPlayback ? btnPlay : trk;

  // Temporary verification door: a hash carrying plydbg exposes this screen's controller so headless
  // probes can read gates and state directly instead of guessing from pixels.
  if (location.hash.indexOf('plydbg') >= 0) window.__ply = player;

  setPlayIcon();
  paintChips();
  drawPosition();
  syncTransport();
  show();
  // Arriving on a channel *is* a tune, however we got here — from a card, a zap, or the error card's
  // channel buttons — so the badge is checked at build time with the name we were given, and again when
  // the hub's answer names the feed and its number.
  maybeZapBadge(null);

  player.start({
    identity: spec.identity,
    profile,
    type: spec.type,
    season: spec.season,
    episode: spec.episode,
    positionMs: spec.positionMs != null ? spec.positionMs : consumedParkMs,
    title: spec.title,
  }).then((target) => {
    if (!target) return;
    if (!waitingForTap && !player.state().buffering) center.hidden = true;
    // Subtitles from the addon are worth fetching even when the file has none of its own.
    const langs = (effectivePrefs().subtitleLanguages || []).join(',');
    api.subs(spec.identity, session.profile && session.profile.id, langs)
      .then((r) => player.useHubSubs((r && r.subs) || []))
      .catch(() => {});
    // The hub's answer names the feed and its number for live taps; for a film it confirms the title the
    // room should show, so the push repeats once with whatever name survived the lookup above.
    partyPush({ identity: spec.identity, label: target.title || spec.title });
  });

  // The hub keeps "continue watching" alive from what we post, so a TV that is turned off mid-film is not a
  // title that was finished.
  const postMs = Math.max(3000, Number(token('player', 'progressPostMs', 10000)) || 10000);
  function postProgress() {
    if (pendingProgress) return pendingProgress;
    if (!profile || !player.target || elapsedWatch <= 0) return;
    const st = player.state();
    const positionMs = Math.round(st.positionMs);
    const watch = elapsedWatch;
    const countActualWatch = isLiveFeed || isTubeClip;
    if (postedPosition === positionMs && (watch === savedWatch || !countActualWatch)) return;
    if (!isLiveFeed && positionMs <= 0) return;
    // build 96 loop: while the cold-swarm restart runs below the saved spot, posting this run's playhead
    // would overwrite the very resume point we are protecting — the same promise the TV app makes. The
    // moment the viewer passes the spot (or seeks past it), normal saving resumes by itself.
    if (player.resumeAimedMs && positionMs < player.resumeAimedMs - 60_000) return;
    // The same promise for a healthy resume whose seek has not landed yet: until the first frame shows,
    // the saved spot is still the newest truth about where this title left off, and a post taken from a
    // playhead pinned near zero would burn it before the picture ever moved toward it.
    const aim = Number(player.session && player.session.positionMs) || 0;
    if (aim > 30_000 && positionMs < aim - 60_000 && !(st.frameReady || st.playing)) return;
    const target = player.target;
    progressAttemptAt = performance.now();
    const episode = target.episode || (spec.season && spec.episode
      ? { season: spec.season, episode: spec.episode } : undefined);
    pendingProgress = api.progress({
      identity: spec.identity, profile, type: target.type || spec.type,
      episode, title: target.title || spec.title,
      positionMs, durationMs: Math.round(st.durationMs || target.durationMs || 0),
      ...(countActualWatch ? { watchMs: watch - savedWatch } : { watchedMs: positionMs }),
      // Name the copy this screen holds, so the hub's starvation report is about THIS film and not
      // "whichever watched copy was touched last" (two tabs, two screens: one starved buffer used to
      // downgrade the other's healthy stream).
      stream: streamUrl(target) || undefined,
    }).then((r) => {
      postedPosition = positionMs;
      savedWatch = watch;
      if (session.profile?.id === profile) session.home = null;
      // The hub answers this with what it is doing with the bytes of this film: the rate the swarm is
      // actually delivering against the bitrate the copy needs, and how much picture is sitting in its
      // memory in front of the screen. The player keeps that so the one silent heal moves to a smaller
      // copy instead of reloading one the hub can already prove is too slow.
      player.noteStream(r && r.stream);
    }).catch(() => {}).finally(() => { pendingProgress = null; });
    return pendingProgress;
  }
  const post = setInterval(postProgress, postMs);
  const flushProgress = () => { void postProgress(); };
  const onVisibility = () => { if (document.hidden) flushProgress(); };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', flushProgress);
  root.__beforeLeave = async () => {
    if (session.profile?.id === profile && elapsedWatch > 0) session.home = null;
    let deadline;
    try {
      await Promise.race([
        Promise.resolve(pendingProgress).then(postProgress),
        new Promise((resolve) => { deadline = setTimeout(resolve, 500); }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  };

  root.addEventListener('pointermove', show);
  root.addEventListener('pointerdown', () => {
    keyboardPlayback = false;
    if (!native) root.classList.add('ply-pointer');
    show();
    // A browser that refuses sound-on-arrival parks the film behind a Play control. On a phone the
    // next touch is the gesture that was missing, so it is the one that starts the film — the same
    // press the Play control would have taken.
    if (waitingForTap) {
      waitingForTap = false;
      root.classList.remove('awaiting-play');
      center.hidden = true;
      /* The tap that started the film was not necessarily the Play pill's own press - a thumb landing on
         the picture is the same gesture - so the card that asked for it steps down here too. Leaving it
         mounted printed "your browser wants one tap" over a film that had already been tapped awake. */
      closeStartDialog();
      player.play();
      setPlayIcon();
    }
  });
  root.__dispose = () => {
    clearTimeout(idle);
    /* build 96 loop: while the picture rides in the system's picture-in-picture window, leaving the
       player must not kill the film. Everything below still runs; only the parts that would pull the
       stream out of the element are held back, and the held teardown waits in `parkedTeardown` until
       the next player screen mounts — or until the viewer closes the floating window, which ends the
       ride the same way Back would. */
    const keepStreaming = !native && pipActive();
    if (!keepStreaming) clearInterval(post);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', flushProgress);
    // Leaving mid-film is exactly when the next screen needs to know where the film was. The native player
    // writes the position down on exit; without this the web player loses up to one post interval.
    postProgress();
    popHandler(handler);
    if (openKind) closeMenu();
    clearTimeout(idle);
    // A zap to another channel disposes this screen with the sheet mid-slide and the badge mid-flash:
    // the timers belong to a page nobody is looking at anymore.
    if (panelTimer) { clearTimeout(panelTimer); panelTimer = null; }
    if (zapTimer) { clearTimeout(zapTimer); zapTimer = null; }
    if (ghostTimer) clearTimeout(ghostTimer);
    if (volFlashTimer) clearTimeout(volFlashTimer);
    tip.remove();   // the hover bubble lives on the body, outside this screen's own tree
    pv.remove();    // its frame source leaves with it; the next visit opens a fresh cache
    if (stallNoteTimer) clearTimeout(stallNoteTimer);
    stallNote.remove();
    // Round 61: the first-frame watch and its chip leave with the screen.
    if (firstFrameSweep) clearInterval(firstFrameSweep);
    // The room's playhead stops following a screen that is no longer on it; the seat itself stays, because
    // walking back into the player must resume telling the room where the film stands.
    partyAlive = false;
    if (partyBeat) { clearInterval(partyBeat); partyBeat = null; }
    if (partyPull) { clearInterval(partyPull); partyPull = null; }
    if (partyCardTimer) { clearTimeout(partyCardTimer); partyCardTimer = 0; }
    stopFirstFrameWatch();
    if (ffAsk) { ffAsk.remove(); ffAsk = null; }
    document.getElementById('video-host')?.classList.remove('fill', 'zoom');
    if (btnFullscreen) {
      document.removeEventListener('fullscreenchange', paintFullscreen);
      document.removeEventListener('webkitbeginfullscreen', paintFullscreen);
      document.removeEventListener('webkitendfullscreen', paintFullscreen);
    }
    if (btnPip) {
      document.removeEventListener('enterpictureinpicture', paintPip);
      document.removeEventListener('leavepictureinpicture', paintPip);
    }
    if (landscapeQuery) landscapeQuery.removeEventListener('change', onOrientation);
    rotatedByUs = false;
    // Leaving the player leaves fullscreen with it: the next screen is browsed, not projected.
    if ((document.fullscreenElement === document.body || document.webkitFullscreenElement) && document.exitFullscreen) {
      void document.exitFullscreen().catch(() => {});
    }
    if (keepStreaming) {
      // The film keeps its address, its buffer and its clock inside the element; the progress post keeps
      // running so the resume point follows the parked playhead instead of freezing at the doorway.
      player.dispose({ keepStream: true });
      const release = () => {
        clearInterval(post);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pagehide', flushProgress);
        document.removeEventListener('leavepictureinpicture', onPipGone);
      };
      // Closing the floating window is the viewer choosing to stop the ride: the element gives the
      // stream back exactly as a normal dispose would have taken it.
      function onPipGone() {
        release();
        if (parkedTeardown === release) parkedTeardown = null;
        player.stop();
      }
      document.addEventListener('leavepictureinpicture', onPipGone);
      parkedTeardown = release;
    } else {
      player.stop();
      player.dispose();
    }
    setFeatureVisible(false);
    if (bufferNoteTimer) clearTimeout(bufferNoteTimer);
    if (native) setSurfaceLive(false);
    for (const off of offs) { try { off(); } catch (e) { /* already gone */ } }
  };
  return root;
}
