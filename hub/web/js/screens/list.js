/**
 * js/screens/list.js — My list: the titles this profile saved, and nowhere else.
 *
 * The list itself syncs from the hub (api.myList) and mirrors per profile in js/state.js, so the only
 * question this screen asks the hub is *what* each saved identity is, asked through the same
 * /app/v1/meta the detail page uses and answered from the same cache the detail page fills. A
 * profile switching is a different person's list, so the screen is mounted per profile and never
 * shares a row with another one.
 *
 * A saved title that no longer resolves is not dropped: it stays in the list — the owner may add an
 * addon that brings it back — and is drawn with the only name we have for it, so nothing the viewer
 * saved ever vanishes because a shelf did. Removing is the card's own list action: it removes here
 * too, and the grid repaints under the ring.
 */

import { el, clear } from '/ui/js/dom.js';
import { pageBack } from '/ui/js/components/page-back.js';
import * as focus from '/ui/js/focus.js';
import { api } from '/ui/js/api.js';
import { cardFor } from '/ui/js/plugins.js';
import * as state from '/ui/js/state.js';

/* Some addons pack their own label into the identity they hand out: desiflix stores a base64 JSON
   hint ({ s, k, t }) precisely so an offline UI can still name what it saved. When meta cannot answer,
   that hint beats the raw tail of the identity, which reads as a serial number beside real titles. */
function packedLabel(identity) {
  const m = /^desiflix:dsx:c:([A-Za-z0-9_-]+)$/.exec(identity);
  if (!m) return null;
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const hint = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    return hint && typeof hint.t === 'string' && hint.t.trim() ? hint.t.trim() : null;
  } catch (e) {
    return null;
  }
}

export function screen(ctx) {
  const root = el('div', { class: 'screen list' });

  const head = el('div', { class: 'page-head' },
    pageBack(ctx),
    el('h1', { text: 'My list' }),
    el('p', { class: 'sub', text: 'Loading…' }));
  const grid = el('div', { class: 'grid' });
  const findSomething = el('button', { class: 'btn white big', type: 'button', text: 'Find something',
    onclick: () => ctx.navigate('search') });
  focus.focusable(findSomething);
  const empty = el('div', { class: 'screen-empty' },
    el('div', { class: 'big', text: 'Nothing saved yet' }),
    el('p', { text: 'Press + on a poster you want to come back to, and it waits here for this profile.' }),
    findSomething);
  empty.hidden = true;
  root.appendChild(head);
  root.appendChild(grid);
  root.appendChild(empty);

  let dead = false;
  let painted = false;
  const sub = head.querySelector('.sub');

  async function load() {
    const ids = [...state.session.myList];
    const profile = ctx.profile && ctx.profile.id;
    sub.textContent = ids.length
      ? `${ids.length} title${ids.length === 1 ? '' : 's'} saved on this profile.`
      : '';
    if (dead) return;
    if (!ids.length) { empty.hidden = false; paint([]); return; }

    // build 95: metas arrived one round-trip at a time, so a saved list of twenty titles stared at an
    // empty grid for as long as twenty slow answers took. Ask for all of them at once and show shaped
    // placeholders meanwhile — the count in the header already promised something was coming.
    clear(grid);
    for (let i = 0; i < Math.min(6, ids.length); i++) {
      grid.appendChild(el('div', { class: 'card skeleton' }, el('i'), el('i'), el('i')));
    }
    const items = await Promise.all(ids.map(async (id) => {
      let it = state.metaCache.get(id);
      if (!it) {
        try {
          const r = await api.meta(id, profile);
          it = (r && r.item) || r || null;
          if (it && it.identity) state.rememberMeta(it);
        } catch (e) { it = null; }
      }
      // Unresolvable but still saved: name it by the label packed into the identity when there is one,
      // else by the raw tail, flagged so the card wears the muted unresolved plate instead of passing
      // a serial number off as a title.
      if (it) return it;
      const tail = id.replace(/^[^:]+:/, '') || id;
      return { identity: id, title: packedLabel(id) || tail, __off: true };
    }));
    if (dead) return;
    paint(items);
  }

  function paint(items) {
    // Remember where the ring stands before the grid comes down: saving or removing from a card repaints
    // this list, and a repaint must not teleport the viewer back to the first tile.
    const held = focus.getFocus();
    const heldCard = held && held.closest ? held.closest('.card') : null;
    const heldIndex = heldCard ? Array.prototype.indexOf.call(grid.children, heldCard) : -1;
    clear(grid);
    empty.hidden = items.length > 0;
    const render = cardFor({ card: 'poster', id: 'list' });
    const nodes = [];
    items.forEach((it, i) => {
      const node = render(it, {
        index: i,
        play: (x, opts) => ctx.play(x, opts),
        open: (x) => ctx.open(x),
        list: async (x, requested) => {
          if (await ctx.list(x, requested) !== null && !dead) load();
        },
        cardActions: ctx.cardActions,
        explore: null,
      });
      node.style.setProperty('--i', String(i));
      if (it.__off) { node.classList.add('unresolved'); node.title = it.identity; node.dataset.id = it.identity; }
      nodes.push(node);
      grid.appendChild(node);
    });
    if (!items.length) {
      // An emptied list leaves the ring nowhere; hand it the honest way out instead of stranding it.
      const btn = empty.querySelector('.btn');
      if (btn) focus.focusDefault(btn);
      return;
    }
    if (!painted) { painted = true; focus.focusDefault(nodes[0]); return; }
    if (heldIndex >= 0) focus.focusDefault(nodes[Math.min(heldIndex, nodes.length - 1)]);
  }

  root.__defaultFocus = () => grid.querySelector('.card') || empty.querySelector('.btn');
  load();

  root.__dispose = () => { dead = true; };
  return root;
}
