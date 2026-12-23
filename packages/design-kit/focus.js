/* ==========================================================================
   packages/design-kit/focus.js - ONE focus manager for pointer, keyboard and
   D-pad. SSOT rule: focus logic lives only here. Screens never implement
   their own arrow handling; the manager owns the ring element, the spatial
   search and the rail scroll-into-view.

   The ring is a single fixed element (.sc-focus-ring, styled in motion.css)
   that glides between targets at --row-scroll-ms. Keyboard arrows, Tab order
   and pointer hover all feed the same ring, so the three input devices read
   as one system. D-pad keys arrive as arrow keys from the TV shell, so the
   same handler covers them.
   ========================================================================== */

/* r192 ruling: text-entry surfaces wear their OWN focus language - the search
   field draws a violet border plus bloom from :focus-within (sheet S06) - so
   inputs/tareas stay out of the D-pad ring; a 12px pad frame around a full-
   width field read as a stray second box. Discrete controls keep the ring. */
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  'sc-card[tabindex]',
].join(',');

let ring = null;
let current = null;
let installed = false;

function ensureRing() {
  if (ring && ring.isConnected) return ring;
  ring = document.createElement('div');
  ring.className = 'sc-focus-ring';
  ring.setAttribute('aria-hidden', 'true');
  ring.dataset.on = '0';
  document.body.append(ring);
  return ring;
}

function rectOf(el) {
  const r = el.getBoundingClientRect();
  // Round to whole pixels: sub-pixel ring positions shimmer on some panels.
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
}

/* r264: a computed radius of empty or 0 means the surface has no shape of its
   own; drawing that verbatim turns every focus into a square bounding cage.
   The shared card radius is the house fallback so the ring always reads
   shaped, never boxy. */
function ringRadius(el) {
  const br = getComputedStyle(el).borderRadius;
  if (!br || br === 'auto' || br === '0px') return 'var(--r-card, 12px)';
  return br;
}

/* r264: composite controls must not be caged whole - a gate button wraps tile
   plus label, and boxing the pair reads as a bounding rectangle. A screen
   marks its visual face with [data-ring-anchor]; geometry stays here, screens
   only declare which child is the face. */
function ringAnchor(el) {
  if (typeof el.querySelector !== 'function') return el;
  return el.querySelector('[data-ring-anchor]') || el;
}

/** Move the ring onto an element. Pass null to hide it. */
export function ringTo(el) {
  const r = ensureRing();
  if (!el || !el.isConnected) {
    r.dataset.on = '0';
    current = null;
    return;
  }
  const face = ringAnchor(el);
  const rect = rectOf(face);
  const pad = Math.max(2, Math.round(rect.w * 0.012));
  r.style.left = `${rect.x - pad}px`;
  r.style.top = `${rect.y - pad}px`;
  r.style.width = `${rect.w + pad * 2}px`;
  r.style.height = `${rect.h + pad * 2}px`;
  r.style.borderRadius = ringRadius(face);
  r.dataset.on = '1';
  current = el;
}

export function focused() {
  return current;
}

function visibleFocusables(root = document) {
  return [...root.querySelectorAll(FOCUSABLE)].filter((el) => {
    if (!el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    /* r242: the spatial graph holds CONTENT stops only. A card is atomic - its
       inner overlay play button duplicates the stop the card already is - and a
       hover-preview panel is transient chrome that opens over the gap between
       rows, so its action buttons used to hijack Down mid-grid (measured trail:
       card, flyout button, card instead of card, card). Both stay fully reachable
       by Tab and pointer; only arrow/D-pad steps skip them, keeping rows intact
       for every directional device at once. Owner of the ruling: this file. */
    const hostCard = el.closest('sc-card');
    if (hostCard && el !== hostCard) return false;
    if (el.closest('.sc-hpreview')) return false;
    /* r257 ruling, extending r242: the billboard carousel dots are positional
       chrome, not content stops - they paginate slides inside one block. A
       measured trail had the ring park on dot-after-dot (card, billinfo,
       dot, dot...) so leaving the hero zone took as many presses as the slide
       count. Dots stay fully reachable by Tab and pointer; arrow/D-pad steps
       skip them, keeping the hero-to-shelf hop one press for every device. */
    if (el.matches('.sc-bill__dot')) return false;
    return true;
  });
}

/* ---- spatial search: nearest focusable in a direction ---- */
/* r214: arrows never leave the topmost open modal layer. A D-pad Down on a
   settings sheet used to land on buttons hidden behind its scrim - the stacking
   rule sc-modal already applies to Tab, owned here so every tier inherits it.
   With a modal up and no in-layer target the ring holds still instead of
   teleporting to a covered layer; with no modal up nothing changes. */
function topOpenModal() {
  const open = [...document.querySelectorAll('sc-modal[data-open="1"]')];
  return open.length ? open[open.length - 1] : null;
}

function nearest(from, dir) {
  const a = rectOf(from);
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const layer = topOpenModal();
  let best = null;
  let bestScore = Infinity;
  for (const el of visibleFocusables()) {
    if (el === from) continue;
    if (layer && el.closest('sc-modal') !== layer) continue;
    const b = rectOf(el);
    const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    const dx = bc.x - ac.x;
    const dy = bc.y - ac.y;
    // The direction quadrant must contain the target, with a tolerance so a
    // slightly-off-centre neighbour still counts as "in that direction".
    let forward;
    if (dir === 'left') forward = dx < -8;
    else if (dir === 'right') forward = dx > 8;
    else if (dir === 'up') forward = dy < -8;
    else forward = dy > 8;
    if (!forward) continue;
    // Cross-axis distance is weighted so the search prefers alignment.
    const primary = dir === 'left' || dir === 'right' ? Math.abs(dx) : Math.abs(dy);
    const cross = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx);
    const score = primary + cross * 2.2;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

function railOf(el) {
  return el.closest('sc-rail');
}

function focusAndGlide(el, { scrollRail = true } = {}) {
  if (!el) return;
  if (document.activeElement !== el) {
    // focus({preventScroll}) keeps the browser from double-scrolling; the
    // manager does its own rail scroll with the motion budget in mind.
    el.focus({ preventScroll: true });
  }
  ringTo(el);
  if (scrollRail) {
    const rail = railOf(el);
    if (rail) {
      const track = rail.querySelector('.sc-rail__track');
      if (track) {
        const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
        el.scrollIntoView({
          block: 'nearest',
          inline: 'nearest',
          behavior: reduce ? 'auto' : 'smooth',
        });
      }
    }
  }
}

function onKeyDown(e) {
  const dirs = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
  const dir = dirs[e.key];
  if (!dir) return;
  const from = current && current.isConnected ? current : document.activeElement;
  if (!from || from === document.body) {
    // Nothing focused yet: enter at the first focusable.
    const first = visibleFocusables()[0];
    if (first) {
      e.preventDefault();
      focusAndGlide(first);
    }
    return;
  }
  // Within a rail, left/right stay in the rail; up/down leave it.
  const inRail = railOf(from);
  if (inRail && (dir === 'left' || dir === 'right')) {
    const cards = [...inRail.querySelectorAll('sc-card')];
    const i = cards.indexOf(from);
    /* r258b: measured burst-trace glitch - when the walk reaches the rail tail
       the spatial chain could step onto rail chrome (the edge arrow button).
       A hidden arrow cannot take focus at all (verified: focus() on a hidden
       chevron is a no-op, which once masqueraded as a branch failure), but a
       VISIBLE one has indexOf -1 in the card list, so cards[-1+1] silently
       wrapped focus back to the FIRST card and a held Right appeared to loop
       the shelf. Chrome inside a rail now enters the card list at the edge
       matching its direction: the next arrow takes the first card, the prev
       arrow the last (verified: unhidden prev arrow + ArrowLeft lands on the
       last card). Pointer users get the same semantics from the chevrons. */
    if (i === -1) {
      const edge = dir === 'right' ? cards[0] : cards[cards.length - 1];
      if (edge) {
        e.preventDefault();
        focusAndGlide(edge);
        return;
      }
    }
    const next = cards[i + (dir === 'right' ? 1 : -1)];
    if (next) {
      e.preventDefault();
      focusAndGlide(next);
      return;
    }
    /* r258: boundary guard - page the track instead of leaving the rail while
       the track still has room in this direction. Characterization first: the
       opening reading ("cards past the fold unreachable, ejection yanks the
       track to scrollLeft 0") was WRONG. Paced and burst trails both show the
       walk revealing every card (each focusAndGlide scrollIntoViews inline,
       and Chromium fast-forwards repeatedly cancelled smooth scrolls), so at
       the DOM tail scrollLeft already pins to max: measured sl 190/421/652/
       883/1154 with room shrinking 964..0 on the fixture Top-10 rail. The old
       "sl reset to 0" was spatial re-entry from OUTSIDE the rail gliding back
       to card 0, not a broken fold. So this block is labelled GUARD, not fix:
       it fires only on geometry where the DOM edge precedes the scroll edge
       (a last card that leaves slack, hub-fed rows of different widths); in
       the fixture room reaches 0 exactly at the tail and the guard stays
       silent. When it does fire it scrolls ~one viewport page and holds the
       ring on the edge card; at the true scroll boundary the fall-through to
       spatial search remains, which is when leaving sideways is correct. No
       settle-timer: the page scrolls, selection holds, geometry stays read at
       press time. Owner of the rule: this file. */
    const track = inRail.querySelector('.sc-rail__track');
    if (track) {
      const delta = dir === 'right' ? 1 : -1;
      const room = delta > 0
        ? track.scrollWidth - track.clientWidth - track.scrollLeft
        : track.scrollLeft;
      if (room > 4) {
        e.preventDefault();
        const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
        track.scrollBy({
          left: delta * Math.round(track.clientWidth * 0.8),
          behavior: reduce ? 'auto' : 'smooth',
        });
        return;
      }
    }
    // Edge of the rail: fall through to spatial search.
  }
  const target = nearest(from, dir);
  if (target) {
    e.preventDefault();
    focusAndGlide(target, { scrollRail: !inRail });
  }
}

function onPointerOver(e) {
  // Pointer hover rings the target only on fine pointers; a touch screen has
  // no hover, and ringing on tap would fight the click.
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  const el = e.target instanceof Element ? e.target.closest(FOCUSABLE) : null;
  if (el && el.isConnected) ringTo(el);
}

function onPointerOut(e) {
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  const el = e.target instanceof Element ? e.target.closest(FOCUSABLE) : null;
  if (!el) return;
  const to = e.relatedTarget;
  if (to instanceof Element && to.closest(FOCUSABLE) === el) return;
  // Leaving to nothing: keep the last ring until something else takes it,
  // matching the television behaviour where the ring rests on the last card.
  if (!to || !(to instanceof Element && to.closest(FOCUSABLE))) ringTo(null);
}

function onFocusIn(e) {
  const el = e.target instanceof Element ? e.target.closest(FOCUSABLE) : null;
  if (el) ringTo(el);
}

/** Install the manager on the document. Idempotent. */
export function installFocus() {
  if (installed) return { ringTo, focused };
  installed = true;
  ensureRing();
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('pointerover', onPointerOver, { passive: true });
  document.addEventListener('pointerout', onPointerOut, { passive: true });
  // Keep the ring glued to its target across layout changes (rail scrolls,
  // screen swaps, pack repaints). rAF-throttled so a scroll storm stays cheap.
  let queued = false;
  const resync = () => {
    queued = false;
    if (current && current.isConnected) ringTo(current);
    else ringTo(null);
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(resync);
  };
  window.addEventListener('scroll', queue, true);
  window.addEventListener('resize', queue);
  /* Layout can move the target without firing scroll or resize: web fonts
     swapping in reflow the chrome, async rows insert above the focused
     control, rails repaint. None of those are events this manager hears, so
     the ring used to rest at stale coordinates (the phantom band over the
     nav on #/search). The invariant is "ring box equals target box", so
     track it: while the ring is on, compare rects each animation frame and
     re-place on a real delta. One getBoundingClientRect per frame is free
     next to the paint budget, and the loop stops the moment the ring hides. */
  let lastX = NaN;
  let lastY = NaN;
  let lastW = NaN;
  let lastH = NaN;
  const follow = () => {
    if (ring.dataset.on !== '1' || !current || !current.isConnected) {
      lastX = NaN;
    } else {
      const r = rectOf(current);
      if (r.x !== lastX || r.y !== lastY || r.w !== lastW || r.h !== lastH) {
        ringTo(current);
        lastX = r.x;
        lastY = r.y;
        lastW = r.w;
        lastH = r.h;
      }
    }
    requestAnimationFrame(follow);
  };
  requestAnimationFrame(follow);
  // One-shot nudge for the font-swap reflow specifically, ahead of the
  // first frame the tracker would otherwise catch it on.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => queue());
  return { ringTo, focused };
}

export default { installFocus, ringTo, focused };
