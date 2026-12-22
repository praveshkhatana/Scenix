/* ==========================================================================
   packages/shell-web/screens/mylist.js - the saved grid.

   Wave 10: saved titles read from localStorage under one key; every card
   carries its star pressed, so the star is the remove action. A stored id the
   mock catalog no longer holds is named honestly instead of rendered. The
   empty state is the contract's copy, verbatim.
   ========================================================================== */

import { readIds, makeSaveToggle, LIST_NAME } from '../mylist.js';
import { makeCard } from '../card-factory.js';

export async function renderMyList(ctx) {
  const items = await ctx.source.getLibrary();
  const byId = new Map(items.map((it) => [it.id, it]));

  const root = document.createElement('div');
  root.className = 'sc-mylist';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-mylist__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-mylist__title';
  title.textContent = LIST_NAME;
  titleRow.append(brand, title);

  const note = document.createElement('p');
  note.className = 'sc-mylist__note';
  note.textContent = `Saved titles live in this browser under one key; no hub is asked about them.`;

  const status = document.createElement('p');
  status.className = 'sc-mylist__status';
  const grid = document.createElement('div');
  grid.className = 'sc-mylist__grid';

  root.append(titleRow, note, status, grid);

  function emptyBlock() {
    const el = document.createElement('div');
    el.className = 'sc-empty';
    const t = document.createElement('p');
    t.className = 'sc-empty__title';
    t.textContent = `${LIST_NAME} is empty`;
    const n = document.createElement('p');
    n.className = 'sc-empty__note';
    n.textContent = 'Nothing saved yet - the star on a card puts it here.';
    el.append(t, n);
    return el;
  }

  /* r200 consolidation: shared wiring lives in card-factory.js; this wrapper
     keeps the pressed-star remove action and its repaint hook local. */
  function cardFor(it) {
    const star = makeSaveToggle(it, (saved) => {
      ctx.toast(saved ? 'Saved to My list' : `Removed from ${LIST_NAME}`, it.title, 'neutral');
      paint();
    });
    return makeCard(it, { star });
  }

  function paint() {
    const ids = readIds();
    const known = ids.map((id) => byId.get(id)).filter(Boolean);
    const stale = ids.length - known.length;
    status.textContent = known.length
      ? `${known.length} title${known.length === 1 ? '' : 's'} saved in this browser.` +
        (stale ? ` ${stale} stored id no longer exists in the mock catalog.` : '')
      : '';
    if (!known.length) {
      grid.replaceChildren(emptyBlock());
      return;
    }
    grid.replaceChildren(...known.map(cardFor));
  }

  paint();
  return root;
}
