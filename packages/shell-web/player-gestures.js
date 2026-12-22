/* r208: the phone gesture layer (P8) with exactly one owner. YouTube/Netflix
 * mobile contract, adapted: double-tap left/right seeks -10/+10 seconds with a
 * ripple at the touch point; vertical swipe on the left half rides volume and
 * on the right half brightness; a single tap toggles the chrome. The whole
 * module gates to (pointer: coarse) at attach time - a fine pointer keeps the
 * bar, keys and hover previews it already has, and never receives these doors.
 *
 * Every door defers to an owner that already exists: the seek arithmetic is
 * nudge(), the mute state is setMuted(), the chrome idle flag is root.dataset.idle
 * driven through wake(). Nothing here re-implements them. Controls swallow their
 * own taps first (the closest() guard), so a thumb aimed at the bar or a button
 * never also lands as a stage gesture.
 */

const TAP_MS = 300; /* the window a second tap must land inside to be a double */
const TAP_SLOP_PX = 48; /* beyond this the pair reads as two drags, not a double */
const SWIPE_SLOPE_Y = 14; /* px of vertical travel that locks the swipe axis */
const SWIPE_SLOPE_X = 70; /* px of horizontal travel allowed while locking */
const HIDE_MS = 900; /* the HUD lingers briefly after the hand lifts */
const HINT_KEY = 'scenix.gestureHint';

export function attachPlayerGestures(opts) {
  /* The gate is the module's first sentence: desktop and TV pointers get no
     listeners at all, so the layer cannot leak into tiers it was written for. */
  if (!window.matchMedia || !window.matchMedia('(pointer: coarse)').matches) return () => {};

  const { stage, root, video, nudge, wake, ctx } = opts;
  const ac = new AbortController();
  const sig = { signal: ac.signal };
  let hud = null;
  let hideTimer = 0;
  let tapTimer = 0;
  let lastTap = null;
  let drag = null;
  /* The root's passive wake listener answers the same pointerdown and flips
     idle to '0' before the tap-vs-double decision matures - and an input burst
     even carries a synthetic pointermove ahead of the press, waking the chrome
     microseconds before our own handler runs. Reading the flag live therefore
     lies about the state the thumb actually found. The history below records
     every idle flip with its clock; the verdict reads the state as of
     IDLE_GUARD_MS before landing, skipping only the burst's own pre-wake. */
  const IDLE_GUARD_MS = 120;
  const idleLog = [{ v: root.dataset.idle === '1', t: performance.now() }];
  const idleMo = new MutationObserver(() => {
    idleLog.push({ v: root.dataset.idle === '1', t: performance.now() });
    if (idleLog.length > 40) idleLog.shift();
  });
  idleMo.observe(root, { attributes: true, attributeFilter: ['data-idle'] });
  const foldedBefore = () => {
    const cut = performance.now() - IDLE_GUARD_MS;
    let v = idleLog[0].v;
    for (const entry of idleLog) {
      if (entry.t > cut) break;
      v = entry.v;
    }
    return v;
  };
  let pendingWasFolded = false;

  const halfOf = (e) => {
    const rect = stage.getBoundingClientRect();
    return e.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
  };

  /* Single tap mirrors the Escape key's first press: reveal when folded, fold
     when awake - read from pendingWasFolded, the flag captured at landing. */

  const ensureHud = () => {
    if (hud) return hud;
    hud = document.createElement('div');
    hud.className = 'sc-player__hud';
    hud.hidden = true;
    const track = document.createElement('i');
    track.className = 'sc-player__hud-track';
    const fill = document.createElement('b');
    fill.className = 'sc-player__hud-fill';
    track.append(fill);
    const label = document.createElement('span');
    label.className = 'sc-player__hud-label';
    hud.append(track, label);
    stage.append(hud);
    return hud;
  };

  const paintHud = (side, value, note) => {
    const box = ensureHud();
    box.hidden = false;
    box.style.left = side === 'left' ? '6%' : '';
    box.style.right = side === 'right' ? '6%' : '';
    box.querySelector('.sc-player__hud-fill').style.height = `${Math.round(value * 100)}%`;
    box.querySelector('.sc-player__hud-label').textContent =
      side === 'left' ? `Volume ${Math.round(value * 100)}%${note}` : `Brightness ${Math.round(value * 100)}%`;
  };

  const ripple = (x, y, label) => {
    const rect = stage.getBoundingClientRect();
    const el = document.createElement('div');
    el.className = 'sc-player__ripple';
    el.style.left = `${x - rect.left}px`;
    el.style.top = `${y - rect.top}px`;
    const tag = document.createElement('span');
    tag.textContent = label;
    el.append(tag);
    el.addEventListener('animationend', () => el.remove(), { once: true });
    stage.append(el);
  };

  const onDown = (e) => {
    /* Controls keep their own taps: anything actionable under the thumb wins
       before the stage gets to interpret it. */
    if (e.target.closest && e.target.closest(
      'button, input, select, textarea, a, .sc-player__scrub, .sc-player__hud')) return;
    const now = performance.now();
    const side = halfOf(e);
    const dbl = lastTap
      && now - lastTap.t < TAP_MS
      && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < TAP_SLOP_PX
      && side === lastTap.side;
    if (dbl) {
      clearTimeout(tapTimer);
      tapTimer = 0;
      lastTap = null;
      nudge(side === 'left' ? -10 : 10);
      ripple(e.clientX, e.clientY, side === 'left' ? '-10s' : '+10s');
      wake();
      return;
    }
    lastTap = { t: now, x: e.clientX, y: e.clientY, side };
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, lastY: e.clientY, side, mode: 'tap', vol: 0, bri: 1 };
    pendingWasFolded = foldedBefore();
    tapTimer = setTimeout(() => {
      tapTimer = 0;
      if (pendingWasFolded) wake();
      else root.dataset.idle = '1';
    }, TAP_MS);
  };

  const onMove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    if (drag.mode === 'tap') {
      if (Math.abs(dy) < SWIPE_SLOPE_Y || Math.abs(dx) > SWIPE_SLOPE_X) return;
      drag.mode = 'swipe';
      clearTimeout(tapTimer);
      tapTimer = 0;
      try { stage.setPointerCapture(e.pointerId); } catch { /* capture is a nicety */ }
      drag.vol = video.volume;
      const f = String(video.style.filter || '').match(/brightness\(([\d.]+)\)/);
      drag.bri = f ? Number(f[1]) : 1;
    }
    if (drag.mode !== 'swipe') return;
    const rect = stage.getBoundingClientRect();
    const step = (drag.lastY - e.clientY) / rect.height;
    drag.lastY = e.clientY;
    if (drag.side === 'left') {
      drag.vol = Math.min(1, Math.max(0, drag.vol + step));
      video.volume = drag.vol;
      if (mutedish() && step > 0) setMutedDoor(false);
      paintHud('left', drag.vol, video.muted ? ' - muted' : '');
    } else {
      drag.bri = Math.min(1.8, Math.max(0.3, drag.bri + step));
      video.style.filter = `brightness(${drag.bri.toFixed(3)})`;
      paintHud('right', (drag.bri - 0.3) / 1.5, '');
    }
  };

  const onUp = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const swiped = drag.mode === 'swipe';
    drag = null;
    if (swiped) {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { if (hud) hud.hidden = true; }, HIDE_MS);
    }
  };

  /* The mute door lives in the wiring; read it lazily so this module stays the
     only place that knows HOW a swipe may un-mute, not what mute currently is. */
  const mutedish = () => typeof opts.isMuted === 'function' ? opts.isMuted() : video.muted;
  const setMutedDoor = (v) => { if (typeof opts.setMuted === 'function') opts.setMuted(v); };

  stage.style.touchAction = 'none';
  stage.addEventListener('pointerdown', onDown, sig);
  stage.addEventListener('pointermove', onMove, sig);
  stage.addEventListener('pointerup', onUp, sig);
  stage.addEventListener('pointercancel', onUp, sig);

  if (!window.localStorage || !window.localStorage.getItem(HINT_KEY)) {
    if (window.localStorage) window.localStorage.setItem(HINT_KEY, '1');
    ctx.toast('Touch controls ready', 'Double-tap either side to seek; swipe up on the left for volume, the right for brightness.', 'neutral');
  }

  return () => {
    ac.abort();
    clearTimeout(tapTimer);
    clearTimeout(hideTimer);
    idleMo.disconnect();
    if (hud) hud.remove();
    stage.style.touchAction = '';
  };
}