/* ==========================================================================
   packages/design-kit/components/sc-card.js - one card on a rail or grid.
   Light DOM on purpose: components.css styles the card's internals directly,
   and a screen may need to reach into the card (the focal morph grabs the
   .sc-card__art node and migrates it). The element composes data
   (posterSpec, progress, rank, now badge) into the measured card shape; it
   never decides what activation means - it dispatches an "sc-activate"
   event and the screen routes.

   posterSpec: { hueA, hueB, title } - deterministic gradient stage-lighting
   art, no external images. The lift lives on the child .sc-card__art (see
   components.css); this element stays put under the pointer.
   ========================================================================== */

export class ScCard extends HTMLElement {
  static get observedAttributes() {
    return ['now', 'rank'];
  }

  constructor() {
    super();
    this._spec = null;
    this._progress = null;
    this._built = false;
  }

  connectedCallback() {
    if (!this.hasAttribute('tabindex')) this.setAttribute('tabindex', '0');
    if (!this.hasAttribute('role')) this.setAttribute('role', 'button');
    if (!this._built) this._build();
    this._render();
  }

  disconnectedCallback() {
    /* listeners live on the host and die with it */
  }

  /** posterSpec: { hueA, hueB, title }. Hues are degrees on the HSL wheel. */
  set posterSpec(spec) {
    this._spec = spec;
    this._render();
  }
  get posterSpec() {
    return this._spec;
  }

  /** Watch progress 0..1; null or 0 hides the bar. */
  set progress(v) {
    this._progress = typeof v === 'number' && v > 0 ? Math.min(1, v) : null;
    this._render();
  }
  get progress() {
    return this._progress;
  }

  /** Rank numeral 1..10 for a top-10 rail; null hides it. */
  set rank(v) {
    if (v == null) this.removeAttribute('rank');
    else this.setAttribute('rank', String(v));
  }
  get rank() {
    const v = this.getAttribute('rank');
    return v == null ? null : Number(v);
  }

  /** "now" badge text, e.g. "NEW"; value "live" paints the live red. */
  set now(v) {
    if (v == null || v === '') this.removeAttribute('now');
    else this.setAttribute('now', String(v));
  }
  get now() {
    return this.getAttribute('now');
  }

  _build() {
    this._built = true;
    const art = document.createElement('div');
    art.className = 'sc-card__art';
    art.setAttribute('part', 'art');
    const title = document.createElement('p');
    title.className = 'sc-card__title';
    const now = document.createElement('div');
    now.className = 'sc-card__now';
    now.hidden = true;
    const rankEl = document.createElement('div');
    rankEl.className = 'sc-card__rank';
    rankEl.hidden = true;
    const bar = document.createElement('div');
    bar.className = 'sc-card__progress';
    bar.hidden = true;
    const fill = document.createElement('i');
    bar.append(fill);
    this.append(art, title, now, rankEl, bar);
    this._art = art;
    this._title = title;
    this._now = now;
    this._rank = rankEl;
    this._bar = bar;
    this._fill = fill;
    this.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('sc-activate', { bubbles: true, composed: true }));
    });
    this.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.dispatchEvent(new CustomEvent('sc-activate', { bubbles: true, composed: true }));
      }
    });
  }

  _render() {
    if (!this._built) return;
    const spec = this._spec || { hueA: 220, hueB: 250, title: this.textContent || '' };
    this._art.style.setProperty('--hue-a', String(spec.hueA));
    this._art.style.setProperty('--hue-b', String(spec.hueB));
    this._title.textContent = spec.title;

    const nowText = this.now;
    this._now.hidden = !nowText;
    if (nowText) this._now.textContent = nowText;

    const rank = this.rank;
    this._rank.hidden = rank == null;
    if (rank != null) this._rank.textContent = String(rank);

    const p = this._progress;
    this._bar.hidden = p == null;
    if (p != null) this._fill.style.width = `${Math.round(p * 100)}%`;

    this.setAttribute('aria-label', `${spec.title} - open details`);
  }
}

if (!customElements.get('sc-card')) customElements.define('sc-card', ScCard);
export default ScCard;