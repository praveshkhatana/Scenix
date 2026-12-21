/**
 * js/screens/browse.js — a section tab opens shelves, not a search box.
 *
 * Movies and Series used to route to the search screen pre-loaded with their hub row: a heading, a text
 * field, and one long grid — the layout for typing, standing in for the layout for browsing. Netflix opens
 * a category as rails you walk. The hub already ships each section as one flat row (/app/v1/row/movies);
 * this page splits that same payload into shelves: by genre, by the mood wording the hub's own shelf
 * already uses, and a closing rail that carries whatever no other rail took. No new endpoint, nothing
 * invented: every rail is titles the hub actually delivered, grouped by metadata it already sent.
 */

import { api } from '/ui/js/api.js';
import { pageBack } from '/ui/js/components/page-back.js';
import { el, plural } from '/ui/js/dom.js';
import { rowFor, lazyMount, dropMountedRows } from '/ui/js/plugins.js';
import * as focus from '/ui/js/focus.js';
import { session } from '/ui/js/state.js';

const GENRE_SHELVES = 6;   // the six genres this section actually has most of
const PER_SHELF = 18;      // keep in step with MAX_CARDS in plugins.js

export function screen(ctx, arg) {
  const kind = arg === 'series' ? 'series' : 'movies';
  const label = kind === 'series' ? 'Series' : 'Movies';

  const root = el('div', { class: 'screen browse' });
  const head = el('div', { class: 'page-head' },
    pageBack(ctx),
    el('h1', { text: label }),
    el('p', { class: 'sub', text: 'Loading…' }));
  // Plain `rows`, not home's `pulled`: the hero-pull overlap belongs under a billboard, and against a
  // page heading it just lands the first shelf's title on top of the count line.
  const shelves = el('div', { class: 'rows' });
  root.appendChild(head);
  root.appendChild(shelves);

  let dead = false;
  root.__dispose = () => { dead = true; dropMountedRows(root); };

  /**
   * The hub did not answer, or has not answered yet: say so plainly and leave a retry on the page. A
   * screen that only prints an apology makes the viewer reload the whole app to get one request retried.
   */
  function showFailure(text) {
    head.querySelector('.sub').textContent = text;
    if (shelves.querySelector('.row-err')) return;
    const retry = el('button', { class: 'btn ghost', type: 'button', onclick: () => load() }, 'Try again');
    focus.focusable(retry);
    shelves.appendChild(el('div', { class: 'row-err' }, el('span', { text }), retry));
  }

  /**
   * One shelf. A synthetic row (id, title, items, total) is indistinguishable from a hub row at this
   * level — plugins.js mounts it like any other, and fitRow keeps its promise: the See-all tile only
   * appears when titles were left off the rail, and it opens the search grid for that genre.
   */
  function buildRow(row, index) {
    const node = rowFor(row)(row, {
      index,
      play: (item) => ctx.play(item),
      open: (item) => ctx.open(item),
      list: ctx.list,
      cardActions: ctx.cardActions,
      // A genre shelf's "all" is a search for the genre word — that is exactly what the hub's search
      // answers with the full list. The recent shelf has no word to carry, so its header button is
      // removed below rather than pointed at something it cannot name.
      explore: (r) => ctx.navigate('search', r.q || ''),
    });
    node.style.setProperty('--i', String(index));
    shelves.appendChild(node);
    if (!row.q && node.querySelector('h3 .explore')) node.querySelector('h3 .explore').remove();
    /* An unnamed rail cannot name its query either: the See-all tile fitRow adds at the end of the
       cards would open a search pane with nothing in it (the header button above was removed for the
       same reason). The tile appears when the cards mount, which lazyMount may defer until the rail
       is reached, so the sweep rides the mount itself rather than running once here against an empty
       list. */
    if (!row.q) {
      const mount = node.__mount;
      node.__mount = (items) => {
        const list = mount(items);
        if (list) list.querySelectorAll('.card.seeall').forEach((n) => n.remove());
        return list;
      };
    }
    lazyMount(node, { root, preload: '700px' });
  }

  async function load() {
    const profile = session.profile && session.profile.id;
    const r = await api.row(kind, profile).catch(() => null);
    if (dead || !root.isConnected) return;
    const stale = shelves.querySelector('.row-err');
    if (stale) stale.remove();
    if (!r) {
      // A hub that has just started is still building its biggest rows. "Nothing in this section" is a
      // promise the screen cannot make about a request that merely did not answer in time.
      showFailure('The hub is still warming up — open this again in a moment.');
      return;
    }
    const items = ((r && r.items) || []).filter((it) => it && it.identity);
    head.querySelector('.sub').textContent = items.length
      ? `${items.length} ${kind === 'series' ? plural(items.length, 'show', 'shows') : plural(items.length, 'title', 'titles')} on this hub.`
      : 'Nothing in this section yet.';
    if (!items.length) return;

    // Group once by the genre tags the hub already carries, and keep only genres this section has real
    // depth in — three Action titles is not an Action shelf. A shelf below four names would just repeat
    // the poster wall; the closing rail below catches everything the kept shelves leave out.
    const byGenre = new Map();
    for (const it of items) {
      for (const g of (it.genres || [])) {
        const list = byGenre.get(g) || [];
        list.push(it);
        byGenre.set(g, list);
      }
    }
    const genres = [...byGenre.entries()]
      .filter(([, list]) => list.length >= 4)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, GENRE_SHELVES);

    // The same genre tags, named the way the hub's own mood shelf names them — the wording already ships
    // from rows/moodboard.js, so no phrase here is invented on this page. At most two mood rails, so a
    // catalogue does not grow a second rail beside every genre rail it already has.
    const moodWords = [
      ['comedy', 'In the mood for a laugh'],
      ['action', 'In the mood for action'],
      ['mystery', 'A mystery to get lost in'],
      ['thriller', 'In the mood for suspense'],
      ['romance', 'In the mood for romance'],
      ['sci-fi', 'Explore more sci-fi'],
    ];
    const moodHit = (genre, word) => {
      const g = String(genre || '').toLowerCase();
      return !!g && (g === word || g.includes(word) || word.includes(g));
    };

    /* Identities a rail has taken responsibility for. A rail carrying a search word reaches its
       overflow through the header, so its whole list counts as carried; a rail without one only
       carries the titles it visibly shows, and the rest fall to the closing rail. */
    const carried = new Set();
    const carry = (list, whole) => {
      for (const it of whole ? list : list.slice(0, PER_SHELF)) carried.add(it.identity);
    };

    let index = 0;
    const added = items.filter((it) => it.addedAt).sort((a, b) => Number(b.addedAt) - Number(a.addedAt));
    if (added.length >= 4) {
      buildRow({ id: `${kind}-recent`, title: `New on ${label}`, card: 'poster',
        items: added.slice(0, PER_SHELF), total: added.length }, index++);
      carry(added, false);
    }
    // The hub's own cinema flag, when the payload carries one: a rail of what is still on the big
    // screen. A payload without the flag simply never grows this rail.
    const cinemas = items.filter((it) => it.inCinemas === true);
    if (cinemas.length >= 4) {
      buildRow({ id: `${kind}-cinemas`, title: 'In cinemas', card: 'poster',
        items: cinemas.slice(0, PER_SHELF), total: cinemas.length }, index++);
      carry(cinemas, false);
    }
    for (const [g, list] of genres) {
      buildRow({ id: `${kind}-${g}`, q: g, title: g, card: 'poster',
        items: list.slice(0, PER_SHELF), total: list.length }, index++);
      carry(list, true);
    }
    const moodHits = [];
    for (const [word, phrase] of moodWords) {
      const hits = items.filter((it) => (it.genres || []).some((g) => moodHit(g, word)));
      if (hits.length >= 4) moodHits.push([word, phrase, hits]);
    }
    moodHits.sort((a, b) => b[2].length - a[2].length);
    for (const [word, phrase, hits] of moodHits.slice(0, 2)) {
      buildRow({ id: `${kind}-mood-${word}`, title: phrase, card: 'poster',
        items: hits.slice(0, PER_SHELF), total: hits.length }, index++);
      carry(hits, false);
    }
    // The closing rail: titles that landed in none of the rails above — no genre tags at all, or tags
    // too thin for a shelf of their own. Fewer than a shelf deserves, but not invisible.
    const left = items.filter((it) => !carried.has(it.identity));
    if (left.length) {
      buildRow({ id: `${kind}-more`, title: kind === 'series' ? 'More shows' : 'More titles',
        card: 'poster', items: left.slice(0, PER_SHELF), total: left.length }, index++);
    }
    // The heading is not a ring stop (no data-f): prefer the retry control when a failure left one, and
    // otherwise let focusDefault fall back to the first real candidate instead of lighting a heading that
    // keyboard navigation cannot leave.
    root.__defaultFocus = () => shelves.querySelector('.card') || shelves.querySelector('.row-err .btn') || null;
  }

  load().catch(() => {
    if (!dead && root.isConnected) showFailure('The hub is not answering right now.');
  });
  return root;
}
