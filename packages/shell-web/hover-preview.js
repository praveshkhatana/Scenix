/* ==========================================================================
   packages/shell-web/hover-preview.js - the dwell-gated hover preview.

   Netflix case study, one owner: a single fixed-position panel over the rail,
   fed by whichever sc-card earned the dwell. The card itself stays pure
   (data + dispatch only, see sc-card.js) and the wave-17 in-art overlay stays
   as the instant hint; this layer is the slower, richer beat that only fine
   pointers get, so the touch tier never sees it and no layout ever shifts
   (position: fixed, out of flow).

   Rules this module owns alone:
   - Dwell gate: a card must hold the pointer DWELL_MS before the panel opens,
     so a sweeping cursor across a rail never strobes panels.
   - Pointer gate: matchMedia('(hover: hover) and (pointer: fine)') is checked
     at event time, never cached - a device change takes effect immediately.
   - Keyboard parity: focus-visible on a card opens the panel at once (no
     dwell), Escape or focus loss closes it.
   - Honesty: the panel repeats only facts the hovered card already carries
     (title, meta, match, score chip, now badge, art). Nothing invented.
   - Dismissal: pointer leaving both card and panel, any press outside the
     panel, scroll, resize, route change, or activation all close it.
      Leaving the pair is graceful, though: r240 measures a 10px dead band
      between card edge and panel, and a pointer crossing it fires pointerout
      with the rail under the cursor - an instant hide killed the flyout
      mid-travel to its own Play button. Card/panel exits now wait one grace
      beat that re-entering the pair cancels; every other vector still closes
      at once.

   Activation rides the existing delegated path: the panel's buttons re-dispatch
   "sc-play" / "sc-activate" ON the card node, so app.js routing and the focal
    morph stay the single owners of what activation means.
    ========================================================================== */

import { buildRatingChip } from '../design-kit/components/rating-chip.js';

const DWELL_MS = 360;
const EDGE = 12; /* viewport margin for the clamped placement */
const CLOSE_GRACE_MS = 140; /* travel time across the dead band, measured */

export function initHoverPreview() {
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  const gate = () => finePointer.matches;

  let panel = null;
  let parts = null;
  let activeCard = null;
  let pendingCard = null;
  let dwellTimer = 0;
  let hideTimer = 0;


  function build() {
    panel = document.createElement('div');
    panel.className = 'sc-hpreview';
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', 'Title preview');
    panel.hidden = true;

    const art = document.createElement('div');
    art.className = 'sc-hpreview__art';

    const body = document.createElement('div');
    body.className = 'sc-hpreview__body';

    const title = document.createElement('p');
    title.className = 'sc-hpreview__title';

    const meta = document.createElement('p');
    meta.className = 'sc-hpreview__meta';

    /* r198: synopsis slot - filled from the hovered card only when the card
       actually carries one (the honesty rule at the top of this file). */
    const desc = document.createElement('p');
    desc.className = 'sc-hpreview__desc';
    desc.hidden = true;

    const facts = document.createElement('div');
    facts.className = 'sc-hpreview__facts';
    const matchSpan = document.createElement('span');
    matchSpan.className = 'sc-hpreview__match';
    const ratingSpan = document.createElement('span');
    ratingSpan.className = 'sc-hpreview__rating';
    facts.append(matchSpan, ratingSpan);

    const actions = document.createElement('div');
    actions.className = 'sc-hpreview__actions';
    const playBtn = document.createElement('sc-button');
    playBtn.setAttribute('variant', 'primary');
    playBtn.setAttribute('size', 'small');
    playBtn.setAttribute('label', 'Play');
    const detailsBtn = document.createElement('sc-button');
    detailsBtn.setAttribute('variant', 'line');
    detailsBtn.setAttribute('size', 'small');
    detailsBtn.setAttribute('label', 'Details');
    actions.append(playBtn, detailsBtn);

    body.append(title, meta, desc, facts, actions);
    panel.append(art, body);
    document.body.append(panel);
    parts = { art, title, meta, desc, matchSpan, ratingSpan };

    /* Panel-local activation: re-dispatch on the card so the ONE delegated
       listener in app.js remains the only router. */
    playBtn.addEventListener('click', () => fire(activeCard, 'sc-play'));
    detailsBtn.addEventListener('click', () => fire(activeCard, 'sc-activate'));
  }

  function fire(card, name) {
    if (!card || !card.dataset || !card.dataset.id) return;
    card.dispatchEvent(new CustomEvent(name, { bubbles: true }));
  }

  function fill(card) {
    const spec = card.posterSpec || {};
    parts.art.classList.remove('sc-hpreview--land');
    panel.classList.toggle('sc-hpreview--land', card.getAttribute('data-shape') === 'land');
    const hueA = typeof spec.hueA === 'number' ? spec.hueA : 222;
    const hueB = typeof spec.hueB === 'number' ? spec.hueB : 262;
    parts.art.style.background = `linear-gradient(135deg, hsl(${hueA} 42% 26%), hsl(${hueB} 48% 14%))`;
    /* Carry the loaded poster bytes over: cloning the live img keeps its src
       (cache hit, no second fetch) and drops nothing the gradient was hiding. */
    parts.art.querySelectorAll('img').forEach((n) => n.remove());
    const live = card.querySelector('.sc-card__img');
    if (live) parts.art.append(live.cloneNode(false));

    parts.title.textContent = spec.title || '';
    parts.meta.textContent = card.meta || '';
    parts.meta.hidden = !parts.meta.textContent;

    /* r198: the flyout says what the title is about before the viewer pays
       for a detail visit; no synopsis fact, no line. */
    const syn = typeof card.synopsis === 'string' ? card.synopsis : null;
    parts.desc.hidden = syn == null || syn === '';
    if (!parts.desc.hidden) parts.desc.textContent = syn;

    const pct = card.match;
    parts.matchSpan.textContent = typeof pct === 'number' && pct > 0 ? `${Math.round(pct)}% match` : '';
    parts.matchSpan.hidden = !parts.matchSpan.textContent;

    /* r179: chip semantics live in one owner (rating-chip.js); the panel used
       to stamp its own IMDb tick and mislabelled cert classes. */
    const score = card.rating;
    parts.ratingSpan.hidden = !score;
    if (score) {
      const { kind, nodes } = buildRatingChip(score);
      parts.ratingSpan.className = 'sc-hpreview__rating' + (kind === 'cert' ? ' sc-rating-cert' : '');
      parts.ratingSpan.replaceChildren(...nodes);
    }

    const nowText = card.now;
    let nowChip = parts.art.querySelector('.sc-hpreview__now');
    if (nowText && !nowChip) {
      nowChip = document.createElement('span');
      nowChip.className = 'sc-hpreview__now';
      parts.art.append(nowChip);
    }
    if (nowChip) {
      nowChip.textContent = String(nowText);
      nowChip.hidden = !nowText;
      nowChip.classList.toggle('sc-hpreview__now--live', nowText === 'live');
    }
  }

  function place(card) {
    panel.hidden = false;
    const rect = card.getBoundingClientRect();
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    /* Prefer under the card; flip above when the viewport is short; clamp
       horizontally so edge cards never push the panel off-screen. */
    let top = rect.bottom + 10;
    if (top + ph > vh - EDGE) top = rect.top - ph - 10;
    /* r256: a short viewport can refuse BOTH vertical homes (tall card plus
       tall panel in less room than either needs). Clamping to EDGE then parked
       the panel on top of its own card and the hover context vanished. The
       side doors open before that clamp: beside the card when the row has the
       width for it, clamped only as the last resort. */
    if (top < EDGE || top + ph > vh - EDGE) {
      const sideRight = rect.right + 12;
      const sideLeft = rect.left - pw - 12;
      const sideTop = Math.min(Math.max(rect.top, EDGE), Math.max(EDGE, vh - ph - EDGE));
      if (sideRight + pw <= vw - EDGE) {
        panel.style.top = `${Math.round(sideTop)}px`;
        panel.style.left = `${Math.round(sideRight)}px`;
        return;
      }
      if (sideLeft >= EDGE) {
        panel.style.top = `${Math.round(sideTop)}px`;
        panel.style.left = `${Math.round(sideLeft)}px`;
        return;
      }
      top = Math.min(Math.max(top, EDGE), Math.max(EDGE, vh - ph - EDGE));
    }
    let left = rect.left;
    if (left + pw > vw - EDGE) left = vw - EDGE - pw;
    if (left < EDGE) left = EDGE;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.left = `${Math.round(left)}px`;
  }

  function show(card) {
    clearTimeout(dwellTimer);
    clearTimeout(hideTimer);
    pendingCard = null;
    activeCard = card;
    /* Lazy build: the touch tier never opens a panel, so it never pays for
       the node either - one singleton, created the moment it is first earned. */
    if (!panel) build();
    fill(card);
    place(card);
  }

  function hide() {
    clearTimeout(dwellTimer);
    clearTimeout(hideTimer);
    hideTimer = 0;
    pendingCard = null;
    activeCard = null;
    if (panel) panel.hidden = true;
  }

  /* r240: a graceful exit waits one grace beat; re-entering the pair cancels
     it. Every hard vector (scroll, escape, press-out, route) calls hide()
     straight, which clears this timer too. */
  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      hide();
    }, CLOSE_GRACE_MS);
  }

  document.addEventListener('pointerover', (e) => {
    const insidePair = e.target && e.target.closest
      ? (e.target.closest('.sc-hpreview') || e.target.closest('sc-card')) : null;
    if (insidePair) clearTimeout(hideTimer); /* crossing back cancels the exit */
    if (!gate()) return;
    const card = e.target && e.target.closest ? e.target.closest('sc-card') : null;
    if (!card || card === activeCard || card === pendingCard) return;
    pendingCard = card;
    clearTimeout(dwellTimer);
    dwellTimer = setTimeout(() => show(card), DWELL_MS);
  });

  document.addEventListener('pointerout', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('sc-card') : null;
    if (!card) return;
    if (card !== activeCard && card !== pendingCard) return;
    const rt = e.relatedTarget;
    /* r240: directed containment - only a landing spot INSIDE the pair
       counts. The old undirected has(rt, panel) read any ancestor of the
       panel (body!) as "still inside", so exits to plain background never
       scheduled and the flyout stuck open over dead rails. */
    if (rt && (card.contains(rt) || panel.contains(rt))) return;
    scheduleHide();
  });

  document.addEventListener('focusin', (e) => {
    if (!gate()) return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    const card = t.closest('sc-card');
    if (!card) return;
    if (typeof t.matches === 'function' && t.matches(':focus-visible')) show(card);
  });

  document.addEventListener('focusout', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('sc-card') : null;
    if (!card || card !== activeCard) return;
    const rt = e.relatedTarget;
    if (rt && (card.contains(rt) || panel.contains(rt))) return;
    scheduleHide();
  });

  /* Any dismiss vector: press outside the panel, escape, scroll (capture -
     rails scroll without bubbling), resize, route swap, activation. */
  document.addEventListener('pointerdown', (e) => {
    if (e.target && e.target.closest && e.target.closest('.sc-hpreview')) return;
    hide();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide();
  });
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  document.addEventListener('sc-activate', hide);
  document.addEventListener('sc-play', hide);
  window.addEventListener('hashchange', hide);
}

export default initHoverPreview;
