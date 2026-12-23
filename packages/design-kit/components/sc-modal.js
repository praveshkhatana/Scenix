/* ==========================================================================
   packages/design-kit/components/sc-modal.js - the one modal surface.
   Light DOM: scrim and panel are the element's children. Scrim fade with the
   only allowed blur (--motion-fast); panel 0.96 to 1 on --ease-spring over
   --motion-slow; exit faster on --ease-exit. Esc and scrim click close;
   focus moves to the first control on open and returns to the opener on
   close. The screen passes content in; the modal owns the motion and the
   focus round-trip, nothing else.
   ========================================================================== */

export class ScModal extends HTMLElement {
  constructor() {
    super();
    this._built = false;
    this._opener = null;
    this._closeTimer = 0;
    this._onClose = null;
    this._onKey = this._onKey.bind(this);
  }

  connectedCallback() {
    if (!this._built) this._build();
  }

  disconnectedCallback() {
    clearTimeout(this._closeTimer);
    document.removeEventListener('keydown', this._onKey);
  }

  _build() {
    this._built = true;
    const scrim = document.createElement('div');
    scrim.className = 'sc-modal__scrim';
    scrim.setAttribute('part', 'scrim');
    const panel = document.createElement('div');
    panel.className = 'sc-modal__panel';
    panel.setAttribute('part', 'panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    const title = document.createElement('h2');
    title.className = 'sc-modal__title';
    const body = document.createElement('div');
    body.className = 'sc-modal__body';
    const footer = document.createElement('div');
    footer.className = 'sc-modal__footer';
    const close = document.createElement('button');
    close.className = 'sc-modal__close';
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    close.textContent = '\u2715';
    close.addEventListener('click', () => this.close());
    panel.append(title, body, footer, close);
    this.append(scrim, panel);
    scrim.addEventListener('click', () => this.close());
    this._scrim = scrim;
    this._panel = panel;
    this._title = title;
    this._body = body;
    this._footer = footer;
  }

  /**
   * Open with a title and body. `body` is a Node (the screen composes it) and
   * scrolls inside the panel; optional `footer` is a second Node pinned outside
   * the scroller so primary actions stay reachable on short viewports (r271);
   * `onClose` runs after the exit animation finishes.
   */
  open({ title = '', body = null, footer = null, onClose = null } = {}) {
    if (!this._built) this._build();
    clearTimeout(this._closeTimer);
    this._opener = document.activeElement;
    this._onClose = onClose;
    this._title.textContent = title;
    this._body.replaceChildren();
    if (body) this._body.append(body);
    this._footer.replaceChildren();
    if (footer) this._footer.append(footer);
    this.removeAttribute('data-closing');
    this.dataset.open = '1';
    document.addEventListener('keydown', this._onKey);
    // Focus the first control inside the panel once the entrance has started.
    requestAnimationFrame(() => {
      const first = this._panel.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (first) first.focus({ preventScroll: true });
    });
    this.dispatchEvent(new CustomEvent('sc-modal-open', { bubbles: true }));
  }

  close() {
    if (this.dataset.open !== '1') return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.dataset.closing = '1';
    document.removeEventListener('keydown', this._onKey);
    const finish = () => {
      this.removeAttribute('data-open');
      this.removeAttribute('data-closing');
      if (this._opener && this._opener.isConnected) this._opener.focus({ preventScroll: true });
      if (this._onClose) this._onClose();
      this.dispatchEvent(new CustomEvent('sc-modal-close', { bubbles: true }));
    };
    this._closeTimer = setTimeout(finish, reduce ? 0 : 180);
  }

  _onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
      return;
    }
    if (e.key !== 'Tab') return;
    // Focus trap: Tab cycles inside the panel while the modal is open.
    const focusables = [...this._panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && (document.activeElement === first || !this._panel.contains(document.activeElement))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

if (!customElements.get('sc-modal')) customElements.define('sc-modal', ScModal);
export default ScModal;
