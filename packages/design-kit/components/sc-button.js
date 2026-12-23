/* ==========================================================================
   packages/design-kit/components/sc-button.js - the one button element.
   Variants: primary (filled ink), ghost (translucent), line (outlined),
   danger (destructive red, r298), size: small. Press feedback is a scale(.97)
   on --motion-instant. The label comes from the slot or the `label`
   attribute; screens never restyle a button, they pick a variant.
   ========================================================================== */

export class ScButton extends HTMLElement {
  static get observedAttributes() {
    /* r232: 'label' joins the observed set. The header promises the label can
       come from the attribute, and screens legitimately swap it live (the pin
       pad's "Unlock" -> "Checking..." -> "Unlock" round trip proved the gap:
       an unobserved label only repaints when some OTHER observed attribute
       happens to sync, so a mid-flight change could stick forever). */
    return ['variant', 'size', 'disabled', 'label'];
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-btn';
    btn.addEventListener('click', (e) => {
      if (this.disabled) {
        e.stopImmediatePropagation();
        return;
      }
      this.dispatchEvent(new CustomEvent('sc-press', { bubbles: true }));
    });
    this.append(btn);
    this._btn = btn;
  }

  _sync() {
    if (!this._built) this._build();
    const variant = this.getAttribute('variant') || 'primary';
    const size = this.getAttribute('size');
    this._btn.className = `sc-btn sc-btn--${variant}${size ? ` sc-btn--${size}` : ''}`;
    this._btn.disabled = this.hasAttribute('disabled');
    const label = this.getAttribute('label');
    if (label != null) this._btn.textContent = label;
    else if (this.textContent.trim() === '') this._btn.textContent = 'Action';
    else this._btn.textContent = this.textContent;
  }

  attributeChangedCallback() {
    if (this._built) this._sync();
  }
}

if (!customElements.get('sc-button')) customElements.define('sc-button', ScButton);
export default ScButton;