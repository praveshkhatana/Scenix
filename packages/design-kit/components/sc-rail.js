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
    const track = document.createElement('div');
    track.className = 'sc-rail__track';
    track.setAttribute('part', 'track');
    this.append(head, track);
    this._title = title;
    this._note = note;
    this._track = track;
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