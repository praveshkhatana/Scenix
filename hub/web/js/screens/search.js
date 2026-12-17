/**
 * js/screens/search.js — one field and whatever this hub can find.
 *
 * Two devices, one screen:
 *
 *   · a television has a D-pad and no keyboard, so the left rail is a compact pad of keys and the
 *     results are a pane on the right. The pad never covers the answer, and the ring stays on the keys
 *     while a person is typing;
 *   · a laptop, phone or tablet already has a keyboard and a clipboard, so the rail is a real <input>
 *     and there is no second keyboard drawn over the page. Paste is the browser's own paste.
 *
 * The hub decides what a search means; this page only draws the answer. `#/search/row:<id>` is the
 * "Explore all" path: it loads the whole shelf into the same results pane.
 */

import { el, clear, posterImg } from '/ui/js/dom.js';
import { pageBack } from '/ui/js/components/page-back.js';
import * as focus from '/ui/js/focus.js';
import { api, apiBase } from '/ui/js/api.js';
import { returnMemoryFor, effectivePrefs } from '/ui/js/state.js';
import { cardFor } from '/ui/js/plugins.js';
import { setTypingTarget, pushHandler, popHandler } from '/ui/js/input.js';
import { entryField } from '/ui/js/keyboard.js';
import { themeTemplates } from '/ui/js/components/screen-contract.js';

/* This screen is drawn from the SDK contract (template.search): one keyboard model per device class —
   touch raises the device keyboard, a remote raises the single on-screen pad (molecule.entry-field),
   so the two keyboards are never stacked. Behaviour knobs come from the contract so web and native
   tune together; the fallbacks keep this page working if the contract is missing. */
const SCREEN_CONTRACT = (themeTemplates && themeTemplates.search) || {};
const SEARCH_PRESENTATION = SCREEN_CONTRACT.presentation || {};
const SEARCH_INPUT = SEARCH_PRESENTATION.input || {};
const SEARCH_RECENTS = SEARCH_PRESENTATION.recents || {};
const DEBOUNCE_MS = Number(SEARCH_INPUT.debounceMs) > 0 ? Number(SEARCH_INPUT.debounceMs) : 280;
// Name completion answers from the hub's memory, so it may run on a shorter fuse than the search
// itself: the name is on screen while the finger is still moving toward the next letter.
const SUGGEST_DEBOUNCE_MS = Number(SEARCH_INPUT.suggestDebounceMs) > 0
  ? Number(SEARCH_INPUT.suggestDebounceMs) : 120;
const RECENTS_MAX = Number(SEARCH_RECENTS.max) > 0 ? Number(SEARCH_RECENTS.max) : 6;
const RECENT_KEY = 'scenix.search.visible.v2';

function recentKey(profileId) {
  return `${RECENT_KEY}.${encodeURIComponent(apiBase())}.${encodeURIComponent(profileId || 'default')}`;
}

export function clearRecentSearches(profileId) {
  try {
    localStorage.removeItem(recentKey(profileId));
    localStorage.removeItem(`scenix.search.recent.${encodeURIComponent(apiBase())}.${encodeURIComponent(profileId || 'default')}`);
  } catch { /* private storage */ }
}

function recent(key) {
  try {
    const raw = localStorage.getItem(key);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()).slice(0, RECENTS_MAX) : [];
  } catch (e) { return []; }
}
function remember(key, q) {
  const word = String(q || '').trim();
  if (!word) return;
  try {
    const list = [word, ...recent(key).filter((x) => x.toLowerCase() !== word.toLowerCase())].slice(0, RECENTS_MAX);
    localStorage.setItem(key, JSON.stringify(list));
  } catch (e) { /* private mode */ }
}

export function screen(ctx, arg) {
  const tv = !!window.Scenix;
  const root = el('div', { class: 'screen search' });
  const profile = ctx.profile || {};
  const historyKey = recentKey(profile.id);
  const rowId = typeof arg === 'string' && arg.startsWith('row:') ? arg.slice(4) : null;

  const rail = el('div', { class: 'search-rail' });
  const results = el('div', { class: 'search-results' });
  const shell = el('div', { class: 'search-shell' }, rail, results);
  root.appendChild(shell);

  // build 95: this line carries every answer the hub gives ("Asking…", counts, errors); without a status
  // role a screen reader hears the page change but never learns what changed.
  const status = el('p', { class: 'sub search-status', role: 'status', 'aria-live': 'polite' });
  rail.appendChild(el('div', { class: 'page-head' },
    pageBack(ctx),
    el('h1', { text: rowId ? 'Browsing' : 'Search' }), status));

  /* Round 57: the adult switch is a per-profile decision that silently decides half of every grid on
     this screen. A wall of torrent titles on a profile where it is OFF reads as "the filter is broken";
     the same wall on a profile where it is ON gives no credit to whoever allowed it. One chip beside
     the heading now says which side of the switch this session sits on, refreshed with every answer. */
  const adultChip = el('span', { class: 'chip search-adult-chip' });
  const refreshAdultChip = () => {
    const on = effectivePrefs().xxxEnabled === true;
    adultChip.textContent = on ? 'Adult titles included' : 'Adult titles hidden';
    adultChip.title = on
      ? 'This profile keeps adult (tier-3) titles in its results.'
      : 'This profile hides adult (tier-3) titles from its results.';
  };
  refreshAdultChip();
  rail.appendChild(el('div', { class: 'chips search-head-chips' }, adultChip));

  let ready = false;
  const entry = entryField({
    placeholder: rowId ? 'Type to search instead' : 'Search this hub',
    glyph: 'search',
    native: !tv,
    onChange: () => { if (ready) { schedule(); scheduleSuggest(); } },
    onCommit: () => { if (timers) { clearTimeout(timers); timers = null; } runSearch(); },
  });

  rail.appendChild(entry.field);
  if (tv) rail.appendChild(entry.kbd);

  /* The last few things this person looked for belong in the empty state on both devices — the way
     Netflix offers them before you type. On a pointer device they sit under the field; on a TV, where
     the key pad already fills the left rail, they stand in the results pane until a query answers. */
  const suggestions = el('div', { class: 'search-suggest' });

  const empty = el('div', { class: 'search-empty' },
    el('div', { class: 'big', text: 'Find something to watch' }),
    el('p', { text: 'Search by title, actor, language or mood.' }));
  if (!tv) rail.appendChild(suggestions);
  else results.appendChild(suggestions);
  results.appendChild(empty);
  // build 95: one place that rewrites the standing panel's two lines, so every state of the screen —
  // ready, empty, forbidden, hub-down — speaks with a single voice on both the status line and the panel.
  const setEmptyPanel = (big, sub) => {
    const b = empty.querySelector('.big');
    const p = empty.querySelector('p');
    if (b) b.textContent = big;
    if (p) p.textContent = sub;
  };
  const grid = el('div', { class: 'grid' });
  results.appendChild(grid);

  let seq = 0;
  let items = [];
  let cardStyle = 'poster';
  let timers = null;
  let shelfLabel = '';
  let suggestSeq = 0;
  let suggestTimer = null;

  function paintSuggestions() {
    clear(suggestions);
    const words = recent(historyKey);
    if (!words.length) return;
    const clearHistory = el('button', {
      class: 'btn line search-clear-history', type: 'button', tabindex: '0',
      text: 'Clear history', 'aria-label': 'Clear search history',
      onclick: () => {
        try {
          localStorage.removeItem(historyKey);
        } catch (e) {
          ctx.toast('Search history could not be cleared.');
          return;
        }
        if (timers) { clearTimeout(timers); timers = null; }
        const wasFocused = focus.getFocus() === clearHistory;
        paintSuggestions();
        if (wasFocused) focus.focusDefault(tv ? entry.firstKey() : entry.input);
        ctx.toast('Search history cleared');
      },
    });
    focus.focusable(clearHistory);
    suggestions.appendChild(el('div', { class: 'search-history-head' },
      el('p', { class: 'note', text: 'Recent searches' }), clearHistory));
    const list = el('div', { class: 'sug' });
    for (const word of words) {
      const b = el('button', { class: 'sugbtn', type: 'button', text: word });
      focus.focusable(b);
      b.onclick = () => setQuery(word);
      list.appendChild(b);
    }
    suggestions.appendChild(list);
  }

  /* Titles the hub can already complete from its own cache, drawn the way a streaming box draws
     them: a thumbnail and a name, one press away from searching. A missing poster leaves the row
     intact — posterImg drops the picture and keeps the name. */
  function paintNameSuggestions(hits) {
    clear(suggestions);
    suggestions.appendChild(el('div', { class: 'search-history-head' },
      el('p', { class: 'note', text: 'Suggestions' })));
    const list = el('div', { class: 'sug names' });
    for (const hit of hits) {
      const row = el('button', { class: 'sugbtn sug-row', type: 'button' });
      row.appendChild(posterImg(hit.poster, '', 'sug-thumb'));
      row.appendChild(el('span', { class: 'sug-name', text: String(hit.name || '') }));
      // Round 99: the year sits at the far end of the row, the same fact the bare tile carries under
      // its name - two titles sharing a prefix are told apart before either is opened.
      if (hit.year) row.appendChild(el('span', { class: 'sug-year', text: String(hit.year) }));
      focus.focusable(row);
      row.onclick = () => setQuery(String(hit.name || ''));
      list.appendChild(row);
    }
    suggestions.appendChild(list);
  }

  function scheduleSuggest() {
    if (suggestTimer) clearTimeout(suggestTimer);
    suggestTimer = setTimeout(() => { suggestTimer = null; fetchSuggestions(); }, SUGGEST_DEBOUNCE_MS);
  }

  async function fetchSuggestions() {
    const mine = ++suggestSeq;
    const q = String(entry.value || '').trim();
    if (!q) { paintSuggestions(); return; } // an emptied field owes the recent words again
    try {
      const hits = await api.suggest(q, profile.id || '');
      if (mine !== suggestSeq || !root.isConnected) return;
      // Round 99: the field is the truth at answer time, not at ask time. A completion that lands
      // after the viewer moved on belongs to a prefix no longer on screen and must not paint over
      // the newer answer - or, when nothing newer asked yet, over the words the box still owes.
      if (String(entry.value || '').trim().toLowerCase() !== q.toLowerCase()) return;
      if (Array.isArray(hits) && hits.length) paintNameSuggestions(hits);
      else paintSuggestions();
    } catch (e) { /* a miss leaves the recent words standing; the field still works */ }
  }

  function paint() {
    grid.textContent = '';
    empty.hidden = items.length > 0;
    const render = cardFor({ card: cardStyle, id: 'search' });
    for (let i = 0; i < items.length; i++) {
      const node = render(items[i], {
        index: i,
        row: { id: itemRowId || 'search', items },
        play: (it, opts) => ctx.play(it, opts),
        open: (it) => ctx.open(it),
        list: ctx.list,
        cardActions: ctx.cardActions,
        explore: null,
      });
      node.style.setProperty('--i', String(i));
      grid.appendChild(node);
    }
    results.scrollTop = 0;
    // The ring is on the pad while a person is still choosing letters — but when the pause says the word
    // is finished and the hub answers back, the ring steps into the results on its own: Down from there
    // continues exactly where typing left off, which is how Netflix search carries you across. Desktop
    // web keeps its long-standing land-on-the-first-result; phones and tablets keep whatever the finger
    // last touched — a settled repaint must not yank the ring or the scroll out of a tapping hand.
    const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;
    if (items.length && (tv ? autoStep : finePointer) && root.isConnected) {
      autoStep = false;
      const first = grid.querySelector('.card');
      if (first) focus.focusDefault(first);
    }
  }

  let itemRowId = null;
  async function runSearch(save = true) {
    const mine = ++seq;
    // Round 99: the search used to drop every completion in flight when a query began - including the
    // one asking about this very prefix, which the 120 ms suggest debounce had already sent before
    // the 280 ms search debounce got here. Completions now guard themselves against a moved-on field
    // at answer time, so a live search no longer silences the names that answer for its own prefix.
    if (suggestTimer) { clearTimeout(suggestTimer); suggestTimer = null; }
    const q = String(entry.value || '').trim();
    if (!q) {
      items = [];
      paint();
      status.textContent = rowId ? shelfLabel : '';
      return;
    }
    itemRowId = null;
    // Round 99: do not clear the completion box here. Name suggestions come back off the in-memory
    // index inside one LAN round trip, while this search debounce waits 280 ms - painting recent words
    // first meant every typed query ended on words, over names that had already answered. The box now
    // keeps the last answer (names for this very prefix) until the next keystroke earns new ones, or
    // the field empties and owes the words again.
    status.textContent = `Asking the hub about “${q}”…`;
    try {
      const r = await api.search(q, profile.id || '');
      if (mine !== seq) return;
      items = (r && Array.isArray(r.items)) ? r.items : [];
      refreshAdultChip();
      if (save && items.length) remember(historyKey, q);
      cardStyle = 'poster';
      setEmptyPanel('Find something to watch', 'Search by title, actor, language or mood.');
      status.textContent = items.length
        ? `${items.length} title${items.length > 1 ? 's' : ''} match “${q}”.`
        : `Nothing in this hub matches “${q}”. A shorter word usually finds it.`;
    } catch (e) {
      if (mine !== seq) return;
      items = [];
      const forbidden = e && e.status === 403;
      // build 95: the status line and the standing panel used to tell two different stories on a failure
      // ("still reachable from this page" above, "Find something to watch" below). One story now.
      setEmptyPanel(forbidden ? 'This profile may not search.' : 'The hub did not answer.',
        forbidden
          ? 'Choose a profile with search rights, or ask the owner to lift the rule.'
          : 'Wait a moment and search again — the field and this page stay live.');
      status.textContent = forbidden
        ? 'This profile may not search.'
        : 'The hub did not answer. It is still reachable from this page.';
    }
    paint();
  }

  function setQuery(word, save = true) {
    ready = false;
    if (timers) clearTimeout(timers);
    timers = null;
    if (suggestTimer) clearTimeout(suggestTimer);
    suggestTimer = null;
    suggestSeq++;
    entry.set(word);
    ready = true;
    return runSearch(save);
  }

  ready = true;
  // The debounce ending is the signal that a person stopped typing: only such a run gets to move the
  // ring into the results, so an initial load or an OK-press never yanks the ring out of their hands.
  let autoStep = false;
  function schedule() {
    if (timers) clearTimeout(timers);
    timers = setTimeout(() => { timers = null; autoStep = true; runSearch(); }, DEBOUNCE_MS);
  }

  /* Typed characters. The native field already receives them; the TV pad needs the shared buffer. */
  let backLane = null;
  if (tv) {
    setTypingTarget({
      insert: (ch) => entry.insert(ch),
      backspace: () => entry.back(false),
      clear: () => entry.back(true),
      commit: () => { if (timers) { clearTimeout(timers); timers = null; } runSearch(); },
    });

    /* The first BACK on a TV clears the word instead of leaving the screen — the same verb the pad's
       Clear key runs, wired in ahead of the router's back-step. A wrong letter or two is erased where
       you stand and the empty pane with the recent words comes back; it takes a second BACK, with an
       empty field, to actually go anywhere. */
    backLane = (e, key) => {
      if (key !== 'Escape' && key !== 'GoBack' && key !== 'BrowserBack') return false;
      if (!String(entry.value || '').trim()) return false;
      entry.back(true);                 // onChange fires, so the debounced search unwinds itself
      focus.focusDefault(entry.firstKey());
      return true;
    };
    pushHandler(backLane);
  }

  async function loadShelf() {
    status.textContent = 'Opening this shelf…';
    try {
      const r = await api.row(rowId, profile.id || '');
      const row = (r && r.row) || r || {};
      itemRowId = rowId;
      items = Array.isArray(row.items) ? row.items : [];
      cardStyle = row.card || 'poster';
      shelfLabel = `${row.title || 'This shelf'} — ${items.length} title${items.length === 1 ? '' : 's'}.`;
      const h = rail.querySelector('h1');
      if (h) h.textContent = row.title || 'Browsing';
      status.textContent = shelfLabel;
      // A shelf that answers with nothing says so in its own words, not with the search screen's hint.
      if (!items.length) {
        empty.querySelector('.big').textContent = `No ${String(row.title || 'titles').toLowerCase()} here yet`;
        empty.querySelector('p').textContent = 'The hub has nothing to put on this shelf right now. '
          + 'Adding an addon or a playlist in Settings can change that.';
      }
      paint();
    } catch (e) {
      status.textContent = 'That shelf could not be opened. Try searching instead.';
    }
  }

  paintSuggestions();
  const mem = returnMemoryFor(rowId ? `search:${arg}` : 'search');
  if (rowId) loadShelf();
  else if (mem && mem.q) {
    // Coming back to search means coming back to the word: it is retyped, the hub is asked again, and
    // when the answers land the ring returns to the card it stood on. Leaving with an empty field (the
    // two-BACK exit) remembers nothing of the sort, so the next visit starts at the pad.
    setQuery(mem.q, false).then(() => ctx.restoreRing());
  }
  else if (typeof arg === 'string' && arg && !arg.startsWith('row:')) setQuery(arg);
  else runSearch();

  root.__captureReturn = () => ({ q: String(entry.value || '') });
  root.__defaultFocus = () => (tv ? entry.firstKey() : (entry.input || grid.querySelector('.card') || entry.firstKey()));
  root.__dispose = () => {
    if (tv) { setTypingTarget(null); if (backLane) popHandler(backLane); }
    if (timers) clearTimeout(timers);
    if (suggestTimer) clearTimeout(suggestTimer);
    seq++;
    suggestSeq++;
  };
  return root;
}
