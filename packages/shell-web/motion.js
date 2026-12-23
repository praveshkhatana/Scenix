/* ==========================================================================
   packages/shell-web/motion.js - the one owner of motion. Every GSAP
   timeline in the shell is created here, the reduced-motion flag is read
   here (and mirrored by the CSS gate in design-kit/motion.css), and route
   changes kill in-flight timelines through killRoute().

   GSAP 3.15.1 + Flip are vendored at packages/design-kit/vendor/ and loaded
   as classic UMD scripts before this module, so window.gsap / window.Flip
   exist. Everything here is guarded: if the vendor files are missing, the
   morph degrades to a plain cross-fade instead of throwing.

   The focal morph (MOTION-SPEC choreography 3):
   1. captureMorph(card) records Flip state for the card's art and title;
   2. the router swaps screens;
   3. playMorph(slot) moves the captured nodes into the detail hero and runs
      Flip.from over --morph-ms (420-520ms window) on --ease-arrive.
   Reduced motion swaps the whole thing for a 120ms opacity cross-fade.
   ========================================================================== */

/* ---- cubic-bezier solver: the CSS curves, available as GSAP eases ---- */
function cubicBezier(p1x, p1y, p2x, p2y) {
  const cx = 3 * p1x;
  const bx = 3 * (p2x - p1x) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * p1y;
  const by = 3 * (p2y - p1y) - cy;
  const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const sampleDX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  function solveX(x) {
    let t = x;
    for (let i = 0; i < 8; i += 1) {
      const dx = sampleX(t) - x;
      if (Math.abs(dx) < 1e-6) return t;
      const d = sampleDX(t);
      if (Math.abs(d) < 1e-6) break;
      t -= dx / d;
    }
    let lo = 0;
    let hi = 1;
    t = x;
    for (let i = 0; i < 24; i += 1) {
      const dx = sampleX(t);
      if (Math.abs(dx - x) < 1e-6) break;
      if (dx < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return t;
  }
  return (x) => (x <= 0 ? 0 : x >= 1 ? 1 : sampleY(solveX(x)));
}

/* ---- reduced-motion ownership ---- */
const mq = matchMedia('(prefers-reduced-motion: reduce)');
let reduced = mq.matches;
const reducedListeners = new Set();
mq.addEventListener('change', (e) => {
  reduced = e.matches;
  for (const cb of reducedListeners) cb(reduced);
});

export function reducedMotion() {
  return reduced;
}

export function onReducedChange(cb) {
  reducedListeners.add(cb);
  return () => reducedListeners.delete(cb);
}

/* ---- GSAP setup ---- */
let easesRegistered = false;

export function initMotion() {
  const gsap = window.gsap;
  if (gsap && !easesRegistered) {
    easesRegistered = true;
    gsap.registerEase('sc-arrive', cubicBezier(0.16, 1, 0.3, 1));
    gsap.registerEase('sc-exit', cubicBezier(0.3, 0, 0.4, 1));
    gsap.registerEase('sc-spring', cubicBezier(0.34, 1.3, 0.5, 1));
    if (window.Flip) gsap.registerPlugin(window.Flip);
  }
  return { gsap: gsap || null, flip: window.Flip || null };
}

/* ---- timeline bookkeeping: route changes kill what is in flight ---- */
const active = new Set();

function track(tl) {
  active.add(tl);
  const clear = () => active.delete(tl);
  tl.eventCallback('onComplete', clear);
  return tl;
}

export function killRoute() {
  for (const tl of active) {
    try { tl.kill(); } catch { /* already dead */ }
  }
  active.clear();
  /* r278: pending is NOT touched here. killRoute owns in-flight timelines;
     the capture->play contract owns pending, and its two clearers are
     playMorph (consumes it) and cancelMorph (every render that is not a
     detail hero calls it). Wiping pending here killed every morph one line
     into the router: capture ran, renderRoute opened with killRoute, and the
     detail branch then found nothing pending and silently fell back. */
}

/* ---- the focal morph ---- */
let pending = null; // {state, artEl, titleEl, cardEl}

function morphDuration() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--morph-ms').trim();
  const ms = parseFloat(raw);
  return Number.isFinite(ms) ? ms / 1000 : 0.48;
}

/**
 * Record the Flip state of a card's art and title before the route swaps.
 * The nodes themselves stay referenced; playMorph() migrates them.
 */
export function captureMorph(cardEl) {
  if (!cardEl || reduced || !window.Flip || !window.gsap) {
    pending = null;
    return;
  }
  const artEl = cardEl.querySelector('.sc-card__art');
  const titleEl = cardEl.querySelector('.sc-card__title');
  if (!artEl || !titleEl) {
    pending = null;
    return;
  }
  const state = window.Flip.getState([artEl, titleEl], { props: 'transform,opacity' });
  pending = { state, artEl, titleEl, cardEl };
}

/**
 * Migrate the captured nodes into the detail hero slot and run the morph.
 * Reduced motion (or a missing vendor) degrades to a 120ms opacity fade.
 * @param {Element} slot the hero container inside the freshly rendered detail
 * @param {{onDone?: () => void}} [opts]
 */
export function playMorph(slot, opts = {}) {
  const onDone = opts.onDone || (() => {});
  if (!pending || !slot || !slot.isConnected) {
    onDone();
    return;
  }
  const { state, artEl, titleEl } = pending;
  pending = null;

  const gsap = window.gsap;
  const flip = window.Flip;
  if (reduced || !gsap || !flip) {
    /* 120ms opacity cross-fade: the fact travels, the motion does not. */
    slot.append(artEl, titleEl);
    artEl.style.opacity = '0';
    titleEl.style.opacity = '0';
    requestAnimationFrame(() => {
      artEl.style.transition = `opacity ${120}ms linear`;
      titleEl.style.transition = `opacity ${120}ms linear`;
      artEl.style.opacity = '1';
      titleEl.style.opacity = '1';
    });
    setTimeout(onDone, 140);
    return;
  }

  slot.append(artEl, titleEl);
  const tl = flip.from(state, {
    duration: morphDuration(),
    ease: 'sc-arrive',
    absolute: true,
    onComplete: onDone,
    onInterrupt: onDone,
  });
  track(tl);
}

/** Abandon a pending morph (route changed without a detail hero). */
export function cancelMorph() {
  pending = null;
}

/** True when a capture is waiting for its detail hero. */
export function hasPendingMorph() {
  return pending != null;
}

/** Live timeline count, for the W8 interrupt eval (no orphans after routes). */
export function activeTimelines() {
  return active.size;
}

/* ---- screen entrance ----
   The cross-fade + 8px slide is CSS (sc-screen-fade + sc-screen-slide in
   motion.css); this hook exists so screens have one place to ask for the
   treatment and so the JS side owns the timing contract. */
export function screenEnter(el) {
  if (!el) return;
  el.classList.add('sc-screen');
}

/* ---- r226: GSAP kit entrances (user directive: motion through gsap.com v3) ----
   Two small owned effects join the morph above. Both defer to the same three
   decisions this module already makes: the registered eases, the track()
   bookkeeping so killRoute() cleans them up, and the reduced-motion flag.
   Neither installs a timeline anywhere else in the app. */

/** Pop a freshly mounted surface in: scale + rise on sc-arrive. Used by the
 *  PIN pad panel and the lock gate card - one owner of "how dialogs arrive". */
export function popIn(el) {
  if (!el) return;
  const gsap = window.gsap;
  if (reduced || !gsap) return; /* the element simply appears, honestly still */
  const tl = gsap.fromTo(
    el,
    { opacity: 0, y: 14, scale: 0.96 },
    { opacity: 1, y: 0, scale: 1, duration: 0.3, ease: 'sc-arrive', clearProps: 'transform' },
  );
  track(tl);
}

/** Stagger-rise a list of freshly painted nodes (grids of cards). Each node
 *  fades up on sc-arrive half a beat after the previous one; clearProps hands
 *  the inline styles back so hover lifts are not fighting leftover transforms.
 *  selector scopes the query inside root; reduced motion or missing vendor =
 *  the nodes are already visible, nothing runs. */
export function staggerRise(root, selector) {
  if (!root) return;
  const els = Array.from(root.querySelectorAll(selector || 'sc-card'));
  if (!els.length) return;
  const gsap = window.gsap;
  if (reduced || !gsap) return;
  const tl = gsap.fromTo(
    els,
    { opacity: 0, y: 18 },
    {
      opacity: 1,
      y: 0,
      duration: 0.45,
      ease: 'sc-arrive',
      stagger: { each: 0.05, from: 'start' },
      clearProps: 'opacity,transform',
    },
  );
  track(tl);
}

export default {
  initMotion,
  reducedMotion,
  onReducedChange,
  captureMorph,
  playMorph,
  cancelMorph,
  killRoute,
  screenEnter,
  popIn,
  staggerRise,
};