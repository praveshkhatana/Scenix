import { api, apiUrl } from '/ui/js/api.js';
import { el } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { scenixButton } from '/ui/js/components/button.js';
import { token } from '/ui/js/theme.js';

const NEXT_MEDIA_KEYS = new Set(['ChannelUp', 'PageUp', 'MediaTrackNext']);
const PREVIOUS_MEDIA_KEYS = new Set(['ChannelDown', 'PageDown', 'MediaTrackPrevious']);

let unlocked = null;
let idle = null;
let timer;
let lastActivity = Date.now();
let running = false;

export function gallerySession(profile) {
  return unlocked?.profile === String(profile?.id) && unlocked.expires > Date.now() ? unlocked : null;
}

export function rememberGallerySession(profile, answer) {
  unlocked = { profile: String(profile.id), prefs: answer.prefs, expires: answer.expires };
  activity();
}

export function updateGalleryPrefs(profile, prefs) {
  const active = gallerySession(profile);
  if (active) {
    active.prefs = prefs;
    activity();
  }
}

export function forgetGallerySession() {
  if (unlocked) api.immichClose().catch(() => {});
  unlocked = null;
  clearTimeout(timer);
}

function activity() {
  lastActivity = Date.now();
  if (!running) schedule();
}

function schedule() {
  clearTimeout(timer);
  const current = idle && gallerySession(idle.ctx.profile);
  if (!current || document.hidden || current.prefs.screensaverMode === 'off') return;
  const remaining = current.prefs.idleMinutes * 60_000 - (Date.now() - lastActivity);
  timer = setTimeout(async () => {
    if (!idle.allowed() || document.hidden || running) {
      activity();
      return;
    }
    running = true;
    try {
      const now = lastActivity;
      const result = await api.immichAssets('screensaver');
      if (now !== lastActivity || !idle.allowed() || current !== gallerySession(idle.ctx.profile) || !result.items.length) return;
      showImmichViewer(idle.ctx, result.items, 0, {
        automatic: true,
        onClose: () => { running = false; activity(); },
      });
      return;
    } catch (error) {
      if (error.status === 401 && current === gallerySession(idle.ctx.profile)) forgetGallerySession();
    } finally {
      if (!document.querySelector('.immich-idle')) {
        running = false;
        activity();
      }
    }
  }, Math.max(0, remaining));
}

export function initImmichIdle(ctx, allowed) {
  if (idle) return;
  idle = { ctx, allowed };
  for (const name of ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'scroll', 'visibilitychange']) {
    document.addEventListener(name, activity, { capture: true, passive: true });
  }
}

function control(label, press, kind = 'secondary') {
  return focus.focusable(scenixButton({ label, kind, press }));
}

export function showImmichViewer(ctx, entries, start, { automatic = false, preview = false, onClose } = {}) {
  const slideshow = automatic || preview;
  const sample = entries.slice();
  const screen = el('section', {
    class: 'immich-viewer' + (automatic ? ' immich-idle' : ''),
    role: 'dialog', 'aria-modal': 'true',
    'aria-label': slideshow ? 'Immich screensaver' : 'Immich media viewer',
  });
  const stage = el('div', { class: 'immich-picture' });
  const caption = el('span', { class: 'immich-caption' });
  const close = control(slideshow ? 'Exit screensaver' : 'Close', () => ctx.back());
  const previous = sample.length > 1 && !automatic ? control('Previous', () => show(at - 1)) : null;
  const next = sample.length > 1 && !automatic ? control('Next', () => show(at + 1)) : null;
  const bar = el('div', { class: 'immich-viewer-bar', 'data-nav': 'h' }, caption, previous, next, close);
  let at = start;
  let changeTimer;
  let controlsTimer;
  let media;
  let closed = false;

  function playingVideo() {
    return media?.tagName === 'VIDEO' && !media.paused && !media.ended && media.readyState >= 2;
  }

  function setBarHidden(hidden) {
    if (hidden && bar.contains(focus.getFocus())) focus.setFocus(media, { scroll: false });
    bar.inert = hidden;
    bar.classList.toggle('immich-viewer-bar-hidden', hidden);
  }

  function showControls(schedule = true) {
    if (slideshow || closed) return;
    clearTimeout(controlsTimer);
    setBarHidden(false);
    if (schedule && playingVideo()) {
      const delay = Math.max(1500, Number(token('player', 'controlsHideMs', 6000)) || 6000);
      controlsTimer = setTimeout(() => { if (playingVideo()) setBarHidden(true); }, delay);
    }
  }

  function release() {
    clearTimeout(changeTimer);
    clearTimeout(controlsTimer);
    if (!media) return;
    if (media.tagName === 'VIDEO') media.pause();
    media.removeAttribute('src');
    if (media.tagName === 'VIDEO') media.load();
    media = null;
  }

  function show(index) {
    release();
    showControls(false);
    at = (index + sample.length) % sample.length;
    const entry = sample[at];
    caption.textContent = slideshow ? '' : entry.caption;
    const loading = el('p', { role: 'status', text: 'Loading…' });
    stage.replaceChildren(loading);
    const next = () => show(at + 1);
    const failed = () => {
      if (!media || closed) return;
      showControls(false);
      if (slideshow) { clearTimeout(changeTimer); changeTimer = setTimeout(next, 3_000); }
      stage.replaceChildren(el('p', { role: 'status', text: 'Immich media could not be opened' }));
    };
    if (entry.type === 'video') {
      const clip = el('video', {
        controls: !slideshow, playsinline: true, muted: slideshow, preload: 'metadata',
        poster: apiUrl(entry.thumb), 'aria-label': entry.caption,
        onloadeddata: () => { if (media === clip) loading.remove(); },
        onplaying: () => { if (media === clip) showControls(); },
        onpause: () => { if (media === clip) showControls(false); },
        onwaiting: () => { if (media === clip) showControls(false); },
        onended: () => {
          if (media !== clip) return;
          if (slideshow) next();
          else showControls(false);
        },
        onerror: () => { if (media === clip) failed(); },
      });
      if (!slideshow) focus.focusable(clip);
      media = clip;
      // Keep it connected for iOS to enable inline playback and media controls.
      stage.append(clip);
      clip.muted = slideshow;
      clip.src = apiUrl(entry.media);
      if (slideshow) {
        changeTimer = setTimeout(next, 40_000);
        clip.play().catch(() => { if (media === clip) failed(); });
      }
    } else {
      const picture = el('img', { alt: slideshow ? '' : entry.caption, decoding: 'async',
        onload: () => { if (!closed && media === picture) stage.replaceChildren(picture); }, onerror: () => { if (media === picture) failed(); } });
      media = picture;
      picture.src = apiUrl(entry.media);
      if (slideshow) changeTimer = setTimeout(next, 8_000);
    }
  }

  screen.append(stage, bar);
  screen.addEventListener('pointerdown', () => showControls(), { passive: true, capture: true });
  screen.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'mouse') showControls();
  }, { passive: true, capture: true });
  const wake = (event) => {
    if (event.type === 'pointermove' && (event.pointerType !== 'mouse' || event.buttons)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    ctx.back();
  };
  const onKey = (event) => {
    const video = media?.tagName === 'VIDEO';
    const hidden = bar.inert;
    showControls();
    const step = NEXT_MEDIA_KEYS.has(event.key) ? 1 : PREVIOUS_MEDIA_KEYS.has(event.key) ? -1 : 0;
    if (previous && step) {
      event.preventDefault();
      event.stopImmediatePropagation();
      show(at + step);
      if (media?.tagName === 'VIDEO') focus.setFocus(media, { scroll: false });
      else focus.setFocus(close, { scroll: false });
      return;
    }
    if (video && hidden && event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopImmediatePropagation();
      focus.setFocus(previous || close, { scroll: false });
      return;
    }
    if (!previous || video || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    show(at + (event.key === 'ArrowLeft' ? -1 : 1));
  };
  // Consume the completed tap. Removing the layer on pointerdown would let the browser turn
  // the same gesture into a click on whatever thumbnail was underneath the screensaver.
  const wakeEvents = ['keydown', 'click', 'pointermove'];
  const wrap = ctx.mountModal(screen, () => {
    closed = true;
    release();
    document.removeEventListener('keydown', onKey, true);
    for (const name of wakeEvents) document.removeEventListener(name, wake, true);
    onClose?.();
  });
  wrap.classList.add('immich-modal');
  if (automatic) {
    for (const name of wakeEvents) document.addEventListener(name, wake, { capture: true, passive: false });
  } else {
    document.addEventListener('keydown', onKey, true);
  }
  show(start);
  focus.focusDefault(close);
}
