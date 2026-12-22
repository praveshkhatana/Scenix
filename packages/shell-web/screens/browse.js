/* ==========================================================================
   packages/shell-web/screens/browse.js - the whole mock catalog, one grid.

   Wave 10: genre chips (single-select), a newest-first sort chip, and
   load-more at twelve titles a page. Cards ride the design kit's ratio and
   carry the My list star from mylist.js; the empty state says plainly that a
   chip narrowed the shelf to nothing. A genre preset arrives from the home
   rail's See-all link or a category row; the chip stays pressable, so the
   preset is always clearable.
   ========================================================================== */

import { makeSaveToggle, LIST_NAME } from '../mylist.js';

const PAGE = 12;

export async function renderBrowse(ctx, params) {
  const items = await ctx.source.getLibrary();

  const root = document.createElement('div');
  root.className = 'sc-browse';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-browse__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-browse__title';
  title.textContent = 'Browse';
  titleRow.append(brand, title);

  const note = document.createElement('p');
  note.className = 'sc-browse__note';

  const chips = document.createElement('div');
  chips.className = 'sc-browse__chips';
  const status = document.createElement('p');
  status.className = 'sc-browse__status';
  const grid = document.createElement('div');
  grid.className = 'sc-browse__grid';
  const moreWrap = document.createElement('div');
  moreWrap.className = 'sc-browse__more';

  root.append(titleRow, note, chips, status, grid, moreWrap);

  const preset = params && params.genre ? params.genre : null;
  let genre = preset;
  let newest = false;
  let shown = PAGE;

  /* Genre chips in catalog order of frequency; ties break alphabetically so
     the row never reshuffles between visits. */
  const counts = new Map();
  for (const it of items) {
    for (const g of it.genres) counts.set(g, (counts.get(g) || 0) + 1);
  }
  const genres = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));

  const sortChip = document.createElement('sc-chip');
  sortChip.setAttribute('label', 'Newest first');
  sortChip.setAttribute('value', 'sort:year');
  sortChip.addEventListener('sc-toggle', (e) => {
    newest = !!e.detail.pressed;
    shown = PAGE;
    paint();
  });

  function makeCard(it) {
    const card = document.createElement('sc-card');
    card.dataset.id = it.id;
    card.posterSpec = it.posterSpec;
    /* Wave 17 (Netflix layout): the grid card is a 16:9 box now, so it rides
       the backdrop still when the title has one; a portrait poster would be
       stretched to fill. The fallback chain still walks real -> seed -> light. */
    if (it.backdrop) card.art = it.backdrop;
    else if (it.poster) card.art = it.poster;
    card.artFallback = it.backdropFallback || it.posterFallback || null;
    card.meta = `${it.year} · ${it.durationMin}m`;
    /* r198: the grid hover scrim gets the same honest synopsis the rails carry. */
    if (it.synopsis) card.synopsis = it.synopsis;
    const star = makeSaveToggle(it, (saved) => {
      ctx.toast(saved ? 'Saved to My list' : `Removed from ${LIST_NAME}`, it.title, 'neutral');
    });
    card.append(star);
    return card;
  }

  function emptyBlock() {
    const el = document.createElement('div');
    el.className = 'sc-empty';
    const t = document.createElement('p');
    t.className = 'sc-empty__title';
    t.textContent = 'No titles under that chip';
    const n = document.createElement('p');
    n.className = 'sc-empty__note';
    n.textContent = 'The chip row is honest: a genre with no mock title shows nothing, never a fake shelf.';
    el.append(t, n);
    return el;
  }

  function filtered() {
    const list = genre ? items.filter((it) => it.genres.includes(genre)) : items.slice();
    return newest ? list.slice().sort((a, b) => b.year - a.year) : list;
  }

  function paintChips() {
    const frag = document.createDocumentFragment();
    for (const g of genres) {
      const chip = document.createElement('sc-chip');
      chip.setAttribute('label', g);
      chip.setAttribute('value', `genre:${g}`);
      if (genre === g) chip.setAttribute('pressed', '');
      chip.addEventListener('sc-toggle', (e) => {
        genre = e.detail.pressed ? g : null;
        shown = PAGE;
        paint();
      });
      frag.append(chip);
    }
    if (newest) sortChip.setAttribute('pressed', '');
    else sortChip.removeAttribute('pressed');
    frag.append(sortChip);
    chips.replaceChildren(frag);
  }

  function paint() {
    paintChips();
    note.textContent = genre
      ? `Preset to ${genre}. Press the chip again to clear it and show all ${items.length} titles.`
      : `The whole mock catalog - ${items.length} titles. Chips narrow by genre; the sort chip flips year order.`;
    const list = filtered();
    if (!list.length) {
      status.textContent = '';
      grid.replaceChildren(emptyBlock());
      moreWrap.replaceChildren();
      return;
    }
    const slice = list.slice(0, shown);
    status.textContent = `Showing ${slice.length} of ${list.length} title${list.length === 1 ? '' : 's'}.`;
    grid.replaceChildren(...slice.map(makeCard));
    moreWrap.replaceChildren();
    if (slice.length < list.length) {
      const more = document.createElement('sc-button');
      more.setAttribute('label', `Show ${Math.min(PAGE, list.length - slice.length)} more`);
      more.setAttribute('variant', 'line');
      more.dataset.action = 'more';
      more.addEventListener('sc-press', () => {
        shown += PAGE;
        paint();
      });
      moreWrap.append(more);
    }
  }

  paint();
  return root;
}
