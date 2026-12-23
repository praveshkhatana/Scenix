/* ==========================================================================
   packages/design-kit/components/sc-toast.js - the honest voice of the app.
   One stack element fixed to the bottom-right; pushToast() adds an item that
   fades in on --motion-med and leaves on --motion-fast. Used for profile
   switches, theme applications and config saves - facts stated in plain
   words, never a silent state change.

   Canonical selectors, owned here (r284 probe-honesty note): the container is
   the CUSTOM ELEMENT tag <sc-toast> carrying id #sc-toast-stack (exported
   below as STACK_ID); items are div.sc-toast__item with data-tone and an
   optional [data-out='1']. There is NO .sc-toast class anywhere - a probe or
   test that greps for one will find nothing while toasts visibly render (the
   r281 lesson, written down where the next probe writer will see it).

   Ownership split (one-source-of-truth law, documented half): the reduced
   MOTION flag has one owner for the shell (shell-web/motion.js reads the media
   query once and exports reducedMotion()). This file lives in design-kit, the
   layer BELOW shell-web, and the kit stays portable: it may not import shell
   modules, so the dismiss timer below reads the same media query directly.
   Both readers watch the identical query, so they cannot disagree.
   ========================================================================== */

export const STACK_ID = 'sc-toast-stack';

/** Add a toast. Returns the item element (with .dismiss()). */
export function pushToast({ title, body = '', tone = 'plain', ms = 3600 } = {}) {
  let stack = document.getElementById(STACK_ID);
  if (!stack) {
    stack = document.createElement('sc-toast');
    stack.id = STACK_ID;
    document.body.append(stack);
  }
  return stack.push({ title, body, tone, ms });
}

export class ScToast extends HTMLElement {
  push({ title, body = '', tone = 'plain', ms = 3600 }) {
    const item = document.createElement('div');
    item.className = 'sc-toast__item';
    item.setAttribute('data-tone', tone);
    const titleEl = document.createElement('p');
    titleEl.className = 'sc-toast__title';
    titleEl.textContent = title || '';
    item.append(titleEl);
    if (body) {
      const bodyEl = document.createElement('p');
      bodyEl.className = 'sc-toast__body';
      bodyEl.textContent = body;
      item.append(bodyEl);
    }
    item.dismiss = () => {
      if (item.dataset.out === '1') return;
      clearTimeout(item._timer);
      item.dataset.out = '1';
      /* Portable-layer read of the reduced query - see the header split note;
         the shell-side owner (motion.js) answers the same question identically. */
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      setTimeout(() => item.remove(), reduce ? 0 : 180);
    };
    this.append(item);
    // Cap the stack at three: the fourth pushes the oldest one out early.
    const items = [...this.querySelectorAll('.sc-toast__item')];
    if (items.length > 3) items[0].dismiss();
    item._timer = setTimeout(() => item.dismiss(), ms);
    return item;
  }
}

if (!customElements.get('sc-toast')) customElements.define('sc-toast', ScToast);
export default ScToast;
