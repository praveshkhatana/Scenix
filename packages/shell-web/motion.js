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
  /* r304: a killed entrance frees anyone waiting on it - a rapid route leave
     must not hold the detail upgrade closure hostage forever. */
  settleArrival();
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
   treatment and so the JS side owns the timing contract.
   r330 ownership split: screenEnter grants the LAYOUT CONTRACT class
   (sc-screen: gutters + well shrink guard) and, unless opts.fresh === false,
   the entrance kit class (sc-screen--enter). A screen that rebuilds its own
   node mid-read (detail's upgrade swap) re-takes the contract silently by
   calling with fresh:false - same owner, no replayed fade. */
export function screenEnter(el, opts) {
  if (!el) return;
  el.classList.add('sc-screen');
  if (!opts || opts.fresh !== false) el.classList.add('sc-screen--enter');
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

/* ---- r303: entrance kit (user directive: GSAP wow on every surface) ----
   Three owned arrivals for the surfaces a viewer meets first. All three obey
   the module laws the two r226 effects established: the registered eases,
   track() bookkeeping so killRoute() cleans them up, and the reduced-motion
   flag - reduced or missing vendor means the surface simply appears, honestly
   still. None of them touches layout: transform + opacity only, inline styles
   handed back via clearProps so hover lifts and CSS transitions never fight
   leftover transforms. */

/** Profile gate choreography: brand drops in, the question rises, every tile
 *  pops on sc-spring half a beat apart, the manage pill fades in last.
 *  Runs once per gate paint. Animating all gate buttons by class is safe on
 *  every tier - the add tile is one more button in the row, not a special case. */
export function gateIn(root) {
  if (!root) return;
  const gsap = window.gsap;
  if (reduced || !gsap) return;
  const brand = root.querySelector('.sc-gate__brand');
  const head = root.querySelector('.sc-gate__head');
  const tiles = root.querySelectorAll('.sc-gate__btn');
  const manage = root.querySelector('.sc-gate__manage');
  const tl = gsap.timeline();
  if (brand) tl.fromTo(brand, { opacity: 0, y: -16 }, { opacity: 1, y: 0, duration: 0.45, ease: 'sc-arrive' }, 0);
  if (head) tl.fromTo(head, { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.5, ease: 'sc-arrive' }, 0.08);
  if (tiles.length)
    tl.fromTo(
      tiles,
      { opacity: 0, y: 26, scale: 0.85 },
      { opacity: 1, y: 0, scale: 1, duration: 0.55, ease: 'sc-spring', stagger: 0.07, clearProps: 'transform' },
      0.16,
    );
  if (manage) tl.fromTo(manage, { opacity: 0, y: 10 }, { opacity: 1, y: 0, duration: 0.4, ease: 'sc-arrive' }, 0.16 + tiles.length * 0.07 + 0.05);
  track(tl);
}

/** Billboard copy arrival: chips, title, synopsis and actions rise in
 *  sequence on the slide that just became active - first paint AND every
 *  auto-rotation, so the hero keeps announcing itself. The caller hands the
 *  activating slide's .sc-bill__content; hidden slides are never animated. */
export function heroCopyIn(contentEl) {
  if (!contentEl) return;
  const gsap = window.gsap;
  if (reduced || !gsap) return;
  const parts = ['sc-bill__chips', 'sc-bill__title', 'sc-bill__desc', 'sc-bill__actions']
    .map((cls) => contentEl.querySelector('.' + cls))
    .filter(Boolean);
  if (!parts.length) return;
  const tl = gsap.fromTo(
    parts,
    { opacity: 0, y: 22 },
    { opacity: 1, y: 0, duration: 0.55, ease: 'sc-arrive', stagger: 0.08, clearProps: 'transform' },
  );
  track(tl);
}

/** Shelf-row arrival: each rail head+track rises as ONE unit, one beat apart,
 *  on sc-arrive. Rows animate, not cards - a hub home can carry 50+ cards and
 *  per-card stagger there is busywork the eye cannot read; the addons and
 *  mylist grids keep their own per-card staggerRise. Display:none rows (the
 *  desktop reco grid) can take the inline styles harmlessly: display:none
 *  paints neither, and clearProps hands everything back. */
export function railRowsIn(railsEl) {
  if (!railsEl) return;
  const rows = Array.from(railsEl.querySelectorAll(':scope > sc-rail'));
  if (!rows.length) return;
  const gsap = window.gsap;
  if (reduced || !gsap) return;
  const tl = gsap.fromTo(
    rows,
    { opacity: 0, y: 28 },
    { opacity: 1, y: 0, duration: 0.5, ease: 'sc-arrive', stagger: 0.06, clearProps: 'transform' },
  );
  track(tl);
}

/* Detail-sheet arrival (wave 2, r304). The focal morph owns hero ART and TITLE
 * travel, so this kit never writes transform on morph targets: the hero copy
 * (.sc-detail__heroinfo + .sc-detail__actions) gets an opacity-only fade tucked
 * under the morph window, then the body columns rise as region blocks in reading
 * order (:scope-level children of .sc-detail__main and .sc-detail__side - the
 * selector follows whatever sections the item actually carries). Runs on the
 * detached root like railRowsIn: fromTo immediateRender hides the regions before
 * attach, so nothing flashes ahead of screenEnter(). The hub-upgrade rebuild in
 * screens/detail.js passes { arrival: false } - a scroll-held replaceWith must
 * not replay the entrance mid-read. */
export function detailArrival(root) {
  if (!root || reduced || !window.gsap) return;
  const gsap = window.gsap;
  const heroCopy = Array.from(
    root.querySelectorAll('.sc-detail__heroinfo, .sc-detail__actions'),
  );
  const regions = Array.from(
    root.querySelectorAll('.sc-detail__main > *, .sc-detail__side > *'),
  );
  if (!heroCopy.length && !regions.length) return;
  const tl = gsap.timeline();
  if (heroCopy.length) {
    tl.fromTo(
      heroCopy,
      { opacity: 0 },
      { opacity: 1, duration: 0.45, ease: 'sc-arrive', stagger: 0.06 },
      0.1,
    );
  }
  if (regions.length) {
    tl.fromTo(
      regions,
      { opacity: 0, y: 26 },
      { opacity: 1, y: 0, duration: 0.55, ease: 'sc-arrive', stagger: 0.07, clearProps: 'transform' },
    );
  }
  track(tl);
  arrivalInFlight = true;
  /* r304: announce the finish so the hub upgrade in screens/detail.js can hold
     its replaceWith until the entrance is done instead of erasing it pre-frame
     on fast tiers. The prior onComplete is preserved: track() installed it. */
  const priorComplete = tl.eventCallback('onComplete');
  tl.eventCallback('onComplete', () => {
    if (priorComplete) priorComplete();
    settleArrival();
  });
}

/* ---- detail entrance settling (owner: this module, r304) ----
   arrivalInFlight marks a live entrance; waiters queue on it and are flushed on
   completion or killRoute. No flight = callers proceed at once, which is the
   reduced-door and missing-vendor behaviour for free. A killed timeline never
   fires onComplete, so only killRoute flushes - no stray clears mid-chain. */
let settleWaiters = [];
let arrivalInFlight = false;

function settleArrival() {
  arrivalInFlight = false;
  const waiting = settleWaiters;
  settleWaiters = [];
  for (const resolve of waiting) resolve();
}

/** Resolves when the in-flight detail entrance completes; settles at once when
 *  none is running. The hub upgrade awaits this before swapping sheets. */
export function whenDetailArrivalSettled() {
  if (!arrivalInFlight) return Promise.resolve();
  return new Promise((resolve) => settleWaiters.push(resolve));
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
  gateIn,
  heroCopyIn,
  railRowsIn,
  detailArrival,
  whenDetailArrivalSettled,
};
