/* ==========================================================================
   packages/design-kit/components/sc-chip.js - a selectable chip. aria-pressed
   carries the state; selecting ticks once on --motion-instant (the tick
   keyframe, no bounce). Chips are used for search filters and settings
   toggles where a checkbox would be too heavy.
   ========================================================================== */

export class ScChip extends HTMLElement {
  static get observedAttributes() {
    return ['pressed', 'label'];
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
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'sc-chip';
    chip.setAttribute('aria-pressed', this.hasAttribute('pressed') ? 'true' : 'false');
    chip.addEventListener('click', () => {
      const next = chip.getAttribute('aria-pressed') !== 'true';
      chip.setAttribute('aria-pressed', next ? 'true' : 'false');
      // Restart the tick keyframe on every press.
      chip.setAttribute('data-tick', '1');
      requestAnimationFrame(() => chip.removeAttribute('data-tick'));
      this.dispatchEvent(new CustomEvent('sc-toggle', {
        bubbles: true,
        detail: { pressed: next, value: this.getAttribute('value') },
      }));
    });
    this.append(chip);
    this._chip = chip;
  }

  _sync() {
    if (!this._built) this._build();
    this._chip.setAttribute('aria-pressed', this.hasAttribute('pressed') ? 'true' : 'false');
    const label = this.getAttribute('label');
    if (label != null) this._chip.textContent = label;
    else if (this.textContent.trim() === '') this._chip.textContent = 'Chip';
    else this._chip.textContent = this.textContent;
  }

  attributeChangedCallback() {
    if (this._built) this._sync();
  }

  get pressed() {
    return this._chip ? this._chip.getAttribute('aria-pressed') === 'true' : false;
  }
  set pressed(v) {
    if (v) this.setAttribute('pressed', '');
    else this.removeAttribute('pressed');
  }
}

if (!customElements.get('sc-chip')) customElements.define('sc-chip', ScChip);
export default ScChip;