/**
 * js/nav-rail.js — the web left rail: one door list for every navigation surface.
 *
 * The television keeps a single list of doors (the LeftRail contract) and every surface renders that
 * list; a door the hub cannot fill is simply absent. This module is the browser half of that law. It
 * exports DESTINATIONS, the one ordered list of doors, and app.js renders the top strip from the same
 * array, so the two surfaces can never disagree about what exists or where it stands.
 *
 * Two layouts, one behaviour. On a wide view with a fine pointer the rail is persistent: it owns a
 * reserved column at the left of the stage and folds down to an icon strip on demand, while the
 * redundant top-strip destinations stand down (the wordmark and the profile chip stay in the bar).
 * Below that breakpoint, or on touch, the same rail becomes a drawer behind a hamburger and the strip
 * keeps every destination. Which layout is live is one media query, mirrored here and in the sheet, so
 * the script's state and the CSS's state cannot part ways.
 *
 * The focus law is the television's law. Opening the rail lands the ring on the row of the section the
 * viewer is in; Up and Down walk the rows. At the ends of the list — and for Left and Right in the
 * persistent layout — the keys are handed back to the engine so the ring can cross the rail's boundary
 * into the page; the drawer keeps swallowing them, because its scrim covers the page and there is
 * nothing honest to land on behind it. Back closes the drawer and hands the ring to the exact control
 * that opened it; picking a destination closes the drawer before the page changes. Those keys are
 * answered here through the input stack (pushHandler), which runs ahead of the generic arrow routing,
 * so the rail's clamp never competes with the page behind it. Enter and Space are deliberately left to
 * the engine: it already cancels the browser's own key synthesis and clicks whatever holds the ring,
 * which is one press, not two.
 */

import { el, clear } from '/ui/js/dom.js';
import { icon, hasIcon } from '/ui/js/icons.js';
import * as focus from '/ui/js/focus.js';
import { pushHandler } from '/ui/js/input.js';

/* ------------------------------------------------------------ the door list */

/**
 * The doors, in the television's order, plus the one door the web already carries in its strip: My list
 * stands after Live TV where the strip has always put it. `arg` rides into `browse` exactly the way the
 * strip carries it. The hub's caps trim this list through railSetSections and railHideDestination, the
 * same answers the strip takes, so neither surface can offer a door the hub cannot fill.
 */
export const DESTINATIONS = [
  { key: 'profiles', label: 'Switch profile', route: 'profiles', mark: 'user' },
  { key: 'search', label: 'Search', route: 'search', mark: 'search' },
  { key: 'home', label: 'Home', route: 'home', mark: 'home' },
  { key: 'movies', label: 'Movies', route: 'browse', arg: 'movies', mark: 'film' },
  { key: 'series', label: 'Series', route: 'browse', arg: 'series', mark: 'series' },
  { key: 'tube', label: 'ScenixTube', route: 'tube', mark: 'tube' },
  { key: 'games', label: 'Games', route: 'games', mark: 'games' },
  { key: 'live', label: 'Live TV', route: 'channels', mark: 'tv' },
  { key: 'list', label: 'My list', route: 'list', mark: 'ribbon' },
  { key: 'gallery', label: 'Gallery', route: 'gallery', mark: 'photo' },
  { key: 'party', label: 'Watch together', route: 'party', mark: 'people' },
  { key: 'settings', label: 'Settings', route: 'settings', mark: 'gear' },
];

/* Marks the shared table does not carry. Drawn to the same hand as js/icons.js: one stroke weight,
   currentColor, a 24-unit canvas, so the rail's icons sit beside the strip's without a seam. */
const GLYPHS = {
  // Series: stacked plates, a collection rather than a single screen.
  series: '<path d="M12 3.6 4.4 7.8 12 12l7.6-4.2L12 3.6z"/><path d="M4.4 12.2 12 16.4l7.6-4.2"/><path d="M4.4 16.4 12 20.6l7.6-4.2"/>',
  // ScenixTube: a clip waiting to be played, not a second bare triangle.
  tube: '<circle cx="12" cy="12" r="8.4"/><path d="M10.3 8.7v6.6l5.6-3.3-5.6-3.3z" fill="currentColor" stroke="none"/>',
  // Games: a controller body with a cross and two buttons.
  games: '<path d="M8.2 7h7.6a4.3 4.3 0 0 1 4.2 5.3l-.7 3.8a2.4 2.4 0 0 1-4.2 1.2l-1.9-1.8h-2.4l-1.9 1.8a2.4 2.4 0 0 1-4.2-1.2l-.7-3.8A4.3 4.3 0 0 1 8.2 7z"/><path d="M8 10.4v3.4M6.3 12.1h3.4"/><circle cx="15.5" cy="10.8" r=".9" fill="currentColor" stroke="none"/><circle cx="17.6" cy="13.2" r=".9" fill="currentColor" stroke="none"/>',
  // My list: a saved marker, the way a ribbon stays in a book.
  ribbon: '<path d="M7.2 3.8h9.6a1 1 0 0 1 1 1V20l-5.8-4.3L6.2 20V4.8a1 1 0 0 1 1-1z"/>',
  // Gallery: a framed photograph with a sun and hills inside it.
  photo: '<rect x="3.6" y="5.2" width="16.8" height="13.6" rx="2.4"/><circle cx="9" cy="9.8" r="1.6"/><path d="M4.6 17.6 9.4 12.8l3.6 3.6 2.6-2.6 4.2 4.2"/>',
  // The drawer's own handle: three lines, the one gesture everyone already knows.
  menu: '<path d="M4 7.2h16M4 12h16M4 16.8h16"/>',
  // The fold control's left-pointing chevron, mirroring the table's own right-pointing one: the
  // shared table carries no left variant, and assuming one would leave the folded rail silent.
  chevLeft: '<path d="M15 5l-7 7 7 7"/>',
};

function glyph(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ico');
  // The marks are ours (the table above), not data from the network, so innerHTML is safe here.
  svg.innerHTML = GLYPHS[name] || '';
  return svg;
}

function destMark(mark) {
  return hasIcon(mark) ? icon(mark) : glyph(mark);
}

/* ------------------------------------------------------------- rail state */

const COLLAPSE_KEY = 'scenix.wl.collapsed';
// Mirrored verbatim in the sheet: this one query decides whether the rail owns a column or hides
// behind the hamburger, so the script and the CSS can never settle on different layouts.
const PERSIST_MQ = '(min-width: 1100px) and (hover: hover) and (pointer: fine)';

let navigateFn = null;
let navEl = null;
let railEl = null;
let scrimEl = null;
let openBtn = null;
let collapseBtn = null;
let drawerOpen = false;
let drawerOpener = null;
let collapsed = false;

function persistMode() { return document.documentElement.dataset.railMode === 'persist'; }

function visibleRows() {
  return railEl ? Array.from(railEl.querySelectorAll('.wl-item:not([hidden])')) : [];
}

function rowButton(dest) {
  return el('button', {
    class: 'wl-item', type: 'button', tabindex: '0', title: dest.label,
    dataset: { tab: dest.key, route: dest.route, arg: dest.arg == null ? '' : dest.arg },
    onclick: () => choose(dest),
  }, destMark(dest.mark), el('span', { class: 'wl-label', text: dest.label }));
}

/* Choosing a door closes the drawer before the page changes, the way the television's rail does it:
   the panel is gone by the time the new screen takes the ring. */
function choose(dest) {
  if (drawerOpen) closeDrawer(false);
  navigateFn(dest.route, dest.arg);
}

function openDrawer() {
  if (persistMode() || drawerOpen || !railEl) return;
  drawerOpen = true;
  const ae = document.activeElement;
  drawerOpener = ae && ae !== document.body && ae instanceof HTMLElement ? ae : openBtn;
  railEl.classList.add('open');
  scrimEl.classList.add('open');
  if (openBtn) openBtn.setAttribute('aria-expanded', 'true');
  // Opening lands on the row of the section the viewer is in; the first door stands in when none is lit.
  const target = railEl.querySelector('.wl-item.on:not([hidden])')
    || railEl.querySelector('.wl-item:not([hidden])');
  if (target) {
    focus.setFocus(target, { scroll: true });
    /* The engine's scroll step knows the screens' scrollers, not this column: on a short viewport the
       lit row can sit below the fold of the drawer, so it is walked into view with the rail's own
       arithmetic — the same one every jumped-to row gets. */
    revealInRail(target);
  }
}

function closeDrawer(restore) {
  if (!drawerOpen) return;
  drawerOpen = false;
  railEl.classList.remove('open');
  scrimEl.classList.remove('open');
  if (openBtn) openBtn.setAttribute('aria-expanded', 'false');
  // Back hands the ring to the exact control that opened the drawer, never to a stand-in.
  if (restore && drawerOpener && drawerOpener.isConnected && focus.isFocusable(drawerOpener)) {
    focus.setFocus(drawerOpener, { scroll: false });
  }
  drawerOpener = null;
}

/* ------------------------------------------------------- the key law */

/**
 * The rail's share of the key law, answered through the input stack ahead of the generic arrow
 * routing. Returning true consumes the key here; returning false lets it fall through, which is how
 * Enter, Space and Tab stay with the engine that already prevents the browser's double press.
 * Held keys never reach this handler at all: the input layer drops repeats before consulting the
 * stack, so a held arrow walks one row per physical press and the clamp ends the walk.
 */
function railKeys(e, key) {
  if (!railEl || (!persistMode() && !drawerOpen)) return false;
  // Back closes the drawer wherever the ring happens to be, and stops there: the page behind it keeps
  // its own Back once the panel is gone.
  if (drawerOpen && (key === 'Escape' || key === 'GoBack' || key === 'BrowserBack' || key === 'Back'
    || key === 'Backspace')) {
    closeDrawer(true);
    e.preventDefault();
    return true;
  }
  const f = focus.getFocus();
  const ae = document.activeElement;
  const anchor = ae && railEl.contains(ae) ? ae : f;
  if (!anchor || !railEl.contains(anchor)) return false;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    /* In the persistent layout the rail owns a reserved column beside the page, so a sideways key at
       its edge is handed back to the engine: refusing it stranded the ring in a column with nothing
       sideways to reach. The drawer is different — its scrim covers the page, and there is nothing
       honest to move onto beside it — so it keeps swallowing. */
    if (!persistMode()) {
      e.preventDefault();
      return true;
    }
    return false;
  }
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const rows = visibleRows();
    if (!rows.length) return true;
    if (anchor === collapseBtn) {
      // The fold control sits under the rows: Up climbs into them. Down is the end of the panel and
      // follows the same hand-off rule as the last row.
      if (key === 'ArrowUp') {
        jumpTo(rows[rows.length - 1]);
        e.preventDefault();
        return true;
      }
      if (!persistMode()) {
        e.preventDefault();
        return true;
      }
      return false;
    }
    let i = rows.indexOf(anchor);
    if (i < 0) i = rows.findIndex((r) => r.classList.contains('on'));
    if (i < 0) i = 0;
    const goingDown = key === 'ArrowDown';
    const atEnd = goingDown ? i >= rows.length - 1 : i <= 0;
    /* At an end of the list the panel has nothing more to give. Persistent mode hands the key back so
       the engine can walk the ring out of the rail — Up from the first row towards the bar, Down from
       the last towards the shelves — instead of stopping dead at a boundary the page can answer. The
       drawer keeps swallowing: its scrim covers the page, and a step "out of it" would land on pixels
       the viewer cannot see. */
    if (atEnd) {
      if (!persistMode()) {
        e.preventDefault();
        return true;
      }
      return false;
    }
    jumpTo(goingDown ? rows[i + 1] : rows[i - 1]);
    e.preventDefault();
    return true;
  }
  // Tab moved the browser's ring inside the rail while the engine still holds another node: heal the
  // split, then let the engine press the row that is actually lit.
  if (ae !== f) focus.setFocus(ae, { scroll: false });
  return false;
}

function jumpTo(node) {
  if (!node || node === focus.getFocus()) return;
  focus.setFocus(node, { scroll: true });
  revealInRail(node);
}

/* The engine's scroll step knows the screens' scrollers, not this column, so the row is walked into
   view here with the engine's own arithmetic: nearest edge, a small clearance, straight lines only. */
function revealInRail(node) {
  const view = railEl.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  const clearance = 8;
  if (r.top < view.top + clearance) railEl.scrollTop -= view.top + clearance - r.top;
  else if (r.bottom > view.bottom - clearance) railEl.scrollTop += r.bottom - (view.bottom - clearance);
}

/* ------------------------------------------------------- layout modes */

function applyMode() {
  const persist = window.matchMedia(PERSIST_MQ).matches;
  document.documentElement.dataset.railMode = persist ? 'persist' : 'drawer';
  // Shrinking past the breakpoint mid-drawer leaves the drawer homeless: close it quietly and let the
  // strip carry the destinations again.
  if (!persist) closeDrawer(false);
}

function applyCollapse() {
  if (!railEl || !collapseBtn) return;
  railEl.classList.toggle('collapsed', collapsed);
  const label = collapsed ? 'Expand rail' : 'Collapse rail';
  collapseBtn.setAttribute('aria-expanded', String(!collapsed));
  collapseBtn.setAttribute('aria-label', label);
  collapseBtn.title = label;
  clear(collapseBtn);
  collapseBtn.appendChild(destMark(collapsed ? 'chevLeft' : 'chevRight'));
  collapseBtn.appendChild(el('span', { class: 'wl-clabel', text: label }));
  try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0'); } catch (e) { /* a preference only */ }
}

function toggleCollapse() {
  collapsed = !collapsed;
  applyCollapse();
}

/* ------------------------------------------------------------- public surface */

/**
 * Builds the rail once and wires every law above. `navigate` and `nav` come from the router and the
 * bar it built; the rail is prepended to the stage ahead of everything else, so its focus band sits
 * above the bar's band and the page can always be walked up into it.
 */
export function initRail({ navigate, nav }) {
  if (railEl) return;                          // one rail per page, whoever boots first
  navigateFn = navigate;
  navEl = nav || null;

  let remember = null;
  try { remember = localStorage.getItem(COLLAPSE_KEY); } catch (e) { /* a blocked store only loses the preference */ }
  collapsed = remember === '1';

  const rows = el('div', { class: 'wl-rows' });
  for (const d of DESTINATIONS) rows.appendChild(rowButton(d));

  collapseBtn = el('button', {
    class: 'wl-collapse', type: 'button', tabindex: '0', onclick: toggleCollapse,
  }, icon('chevRight'), el('span', { class: 'wl-clabel', text: 'Collapse rail' }));

  railEl = el('aside', {
    class: 'wl-rail', id: 'wl-rail', role: 'navigation', 'aria-label': 'Quick navigation',
    dataset: { nav: 'v' },
  }, rows, collapseBtn);
  scrimEl = el('div', { class: 'wl-scrim', onclick: () => closeDrawer(true) });

  const s = document.getElementById('stage');
  if (s) { s.prepend(scrimEl); s.prepend(railEl); }

  openBtn = el('button', {
    class: 'wl-open', type: 'button', tabindex: '0',
    'aria-label': 'Open navigation', 'aria-controls': 'wl-rail', 'aria-expanded': 'false',
    onclick: () => openDrawer(),
  }, glyph('menu'));

  // The preset tabindex survives focus.focusable, so Tab reaches the rail in document order and the
  // engine still owns the ring from the first keystroke.
  for (const r of rows.querySelectorAll('.wl-item')) focus.focusable(r);
  focus.focusable(collapseBtn);
  focus.focusable(openBtn);
  if (navEl) navEl.prepend(openBtn);           // left of the wordmark, where a drawer earns its place

  railEl.addEventListener('focusin', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('.wl-item, .wl-collapse') : null;
    // Tabbing into the rail must move the engine's ring with the browser's, or the next Enter would
    // press whatever the engine last held instead of the row under the pointer.
    if (t && focus.getFocus() !== t) focus.setFocus(t, { scroll: false });
  });

  pushHandler(railKeys);                       // registered once for the life of the page; no pop path

  applyMode();
  const mq = window.matchMedia(PERSIST_MQ);
  if (mq.addEventListener) mq.addEventListener('change', applyMode);
  else if (mq.addListener) mq.addListener(applyMode);
  applyCollapse();
}

/**
 * Surface switches driven by the router. Each mirrors the strip's equivalent so the two stay in
 * lockstep: visibility follows the bar's own chromeless and Home-owned rule, the lit row follows the
 * lit tab, the cap filter follows syncSectionTabs, and a broken screen's door leaves both surfaces.
 */
export function railSetVisible(visible) {
  document.documentElement.dataset.rail = visible ? 'on' : 'off';
  if (!visible) closeDrawer(false);
}

export function railSetActive(tab) {
  if (!railEl) return;
  for (const r of railEl.querySelectorAll('.wl-item')) {
    const on = r.dataset.tab === tab;
    r.classList.toggle('on', on);
    if (on) r.setAttribute('aria-current', 'page');
    else r.removeAttribute('aria-current');
  }
}

export function railSetSections(on) {
  if (!railEl) return;
  for (const [tab, show] of Object.entries(on || {})) {
    const r = railEl.querySelector(`.wl-item[data-tab="${tab}"]`);
    if (r) r.hidden = !show;
  }
}

export function railHideDestination(name) {
  if (!railEl) return;
  const r = railEl.querySelector(`.wl-item[data-tab="${name}"]`);
  if (r) r.remove();
}