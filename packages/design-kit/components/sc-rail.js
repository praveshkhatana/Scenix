/* ==========================================================================
   packages/design-kit/components/sc-rail.js - one horizontal rail: a heading
   plus a track of children (usually sc-card). Light DOM, same reason as
   sc-card: components.css styles the internals and screens reach the track.

   The entrance stagger is owned here: each child gets an --i index custom
   property, and components.css turns that into a capped --stagger delay
   (cap 12 items / 360ms desktop, 6 on the phone tier - both tokens live in
   motion.css). The rail keeps `contain: paint` so the stagger and the hover
   lift never repaint the page around it.
   ========================================================================== */

export class ScRail extends HTMLElement {
  constructor() {
    super();
    this._built = false;
  }

  connectedCallback() {
    if (!this._built) this._build();
    this._indexChildren();
    // Children streamed in later still get indexed.
    if (!this._observer) {
      this._observer = new MutationObserver(() => this._indexChildren());
      this._observer.observe(this._track, { childList: true });
    }
    if (this._syncArrows) requestAnimationFrame(this._syncArrows);
  }

  disconnectedCallback() {
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
  }

  _build() {
    this._built = true;
    const head = document.createElement('div');
    head.className = 'sc-rail__head';
    const title = document.createElement('h2');
    title.className = 'sc-rail__title';
    const note = document.createElement('span');
    note.className = 'sc-rail__note';
    head.append(title, note);
    /* Wave 17 (Netflix layout): the row frame. The track sits between two
       circular chevron buttons; the arrows scroll one viewport page per tap
       and hide themselves at the ends (the shell CSS gates their paint). */
    const frame = document.createElement('div');
    frame.className = 'sc-rail__frame';
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'sc-rail__arrow sc-rail__arrow--prev';
    prev.setAttribute('aria-label', 'Scroll left');
    prev.tabIndex = -1;
    prev.append(arrowSvg('M14.5 5 8 12l6.5 7'));
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'sc-rail__arrow sc-rail__arrow--next';
    next.setAttribute('aria-label', 'Scroll right');
    next.tabIndex = -1;
    next.append(arrowSvg('M9.5 5 16 12l-6.5 7'));
    const track = document.createElement('div');
    track.className = 'sc-rail__track';
    track.setAttribute('part', 'track');
    frame.append(prev, track, next);
    this.append(head, frame);
    this._title = title;
    this._note = note;
    this._track = track;
    this._prev = prev;
    this._next = next;

    /* One page per tap, smooth; the end state follows every scroll event so
       an arrow never shows at an end it cannot move from. */
    const page = () => Math.max(this._track.clientWidth * 0.9, 240);
    const syncArrows = () => {
      const max = this._track.scrollWidth - this._track.clientWidth - 4;
      prev.hidden = this._track.scrollLeft <= 4;
      next.hidden = this._track.scrollLeft >= max;
    };
    prev.addEventListener('click', () => {
      this._track.scrollBy({ left: -page(), behavior: 'smooth' });
    });
    next.addEventListener('click', () => {
      this._track.scrollBy({ left: page(), behavior: 'smooth' });
    });
    this._track.addEventListener('scroll', syncArrows, { passive: true });
    this._syncArrows = syncArrows;

    /* r274: mouse users had no way to grab the row - native drag does nothing
       on an overflow scroller and a wheel only turns vertical. Pointer-captured
       dragging gives the desktop tier the same grab feel touch gets free from
       native scrolling; touch pointers stay out of this path so the two never
       double-apply. A drag that actually moved swallows the click that follows
       it, so letting go over a card never opens a detail the user did not aim. */
    let drag = null;
    const trackEl = this._track;
    trackEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      drag = { x: e.clientX, left: trackEl.scrollLeft, moved: false };
      // Capture keeps the gesture alive outside the track; a synthetic or
      // already-released pointer has no active id to capture, which must not
      // kill the drag itself.
      try { trackEl.setPointerCapture(e.pointerId); } catch (err) { /* uncaptured still drags */ }
    });
    trackEl.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) < 6) return;
      drag.moved = true;
      trackEl.classList.add('is-dragging');
      trackEl.scrollLeft = drag.left - dx;
    });
    const endDrag = () => {
      if (!drag) return;
      const wasMoved = drag.moved;
      drag = null;
      trackEl.classList.remove('is-dragging');
      if (wasMoved) this._draggedAt = performance.now();
    };
    trackEl.addEventListener('pointerup', endDrag);
    trackEl.addEventListener('pointercancel', endDrag);
    trackEl.addEventListener('click', (e) => {
      if (performance.now() - (this._draggedAt == null ? -1e9 : this._draggedAt) < 250) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  /** Set the rail heading and optional note from the screen. */
  set heading(value) {
    if (!this._built) this._build();
    this._title.textContent = value || '';
  }
  get heading() {
    return this._title ? this._title.textContent : '';
  }

  set note(value) {
    if (!this._built) this._build();
    this._note.textContent = value || '';
  }

  /** The track element: screens append sc-card children to it. */
  get track() {
    if (!this._built) this._build();
    return this._track;
  }

  _indexChildren() {
    [...this._track.children].forEach((child, i) => {
      child.style.setProperty('--i', String(i));
    });
  }
}

if (!customElements.get('sc-rail')) customElements.define('sc-rail', ScRail);
export default ScRail;

/* The chevron: a drawn stroke, not a glyph font - the same rule the card and
   billboard buttons follow. 24x24 viewBox, stroked at the CSS-set size. */
function arrowSvg(d) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2.4');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}
