/* ==========================================================================
   packages/design-kit/components/sc-skeleton.js - the honest loading shape.
   A shimmering raised-surface block shaped like what is loading (a card, a
   line, a billboard). Skeletons announce themselves: aria-busy on the host
   and a polite label, because a screen that fakes readiness is a lie the
   design system does not tell.
   ========================================================================== */

export class ScSkeleton extends HTMLElement {
  static get observedAttributes() {
    return ['kind', 'w', 'h'];
  }

  constructor() {
    super();
    this._built = false;
  }

  connectedCallback() {
    if (!this._built) this._build();
    this._sync();
  }

  _build() {
    this._built = true;
    const fill = document.createElement('div');
    fill.className = 'sc-skeleton__fill';
    this.append(fill);
    this.setAttribute('aria-busy', 'true');
    if (!this.hasAttribute('aria-label')) {
      this.setAttribute('aria-label', 'Loading');
    }
  }

  _sync() {
    if (!this._built) this._build();
    const kind = this.getAttribute('kind');
    if (kind) this.dataset.kind = kind;
    const w = this.getAttribute('w');
    const h = this.getAttribute('h');
    if (w) this.style.setProperty('--sk-w', w);
    if (h) this.style.setProperty('--sk-h', h);
  }

  attributeChangedCallback() {
    if (this._built) this._sync();
  }
}

if (!customElements.get('sc-skeleton')) customElements.define('sc-skeleton', ScSkeleton);
export default ScSkeleton;