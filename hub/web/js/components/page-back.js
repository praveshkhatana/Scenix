/**
 * js/components/page-back.js — the way back every page owes its viewer.
 *
 * A television carries a remote with a BACK key on it, and the screens that wear the chrome draw their own
 * way out. A browser has neither: its BACK lives in the browser's own furniture, and a page reached from
 * somewhere else still owes a way home that does not depend on that furniture surviving a reload or a
 * shared link. This is that button — one label, one glyph, and the router's own history step
 * (`ctx.back()`), wherever it appears, so walking back is the same motion on every page.
 *
 * Inside the Scenix shell it returns nothing: the remote's BACK key is the way out there, and a second
 * control beside it is clutter.
 */

import { el } from '/ui/js/dom.js';
import { icon } from '/ui/js/icons.js';
import * as focus from '/ui/js/focus.js';

export function pageBack(ctx) {
  if (window.Scenix) return null;
  const button = el('button', {
    class: 'page-back', type: 'button', 'aria-label': 'Back',
    onclick: () => ctx.back(),
  }, icon('back'), el('span', { text: 'Back' }));
  focus.focusable(button);
  return button;
}