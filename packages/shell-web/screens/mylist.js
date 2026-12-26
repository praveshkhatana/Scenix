/* ==========================================================================
   packages/shell-web/screens/mylist.js - My Library, the saved-titles shelf.

   r225 fidelity pass against the owner's design export
   (design-af19874e-8cbd-471e-9c13-5f3986fab223.html, the "My Library"
   sheet). Mode: faithful adaptation. The sheet's marquee pieces land here
   one by one: the live count badge beside the title, the sort pill with a
   real menu (Recently added / Title A-Z / Year newest), the sticky filter
   bar (All / Movies / Series / Not finished chips riding the shared sc-chip
   element plus a local search field), portrait poster cards carrying the
   watch-progress bar from the continue rail, the trailing "Browse Addons"
   tile inside the grid, and the upgraded empty state with its gradient
   Discover Titles button.

   Deviations, written down on purpose:
   - The sheet's sidebar and header chrome are the app shell's job; the nav
     and tabbar already own navigation, so this screen renders the content
     column only.
   - Chips carry live counts; the sheet's chips are static labels.
   - "Not finished" needs the progress map, which needs a profile. With no
     profile picked the chip hides itself instead of counting a fake zero.
   - The sheet shows "S4:E8" episode meta and an "8.7 Rating" number; the
     mock catalog carries neither, so cards keep card-factory's honest
     year-runtime meta and the certification rating chip sc-card already
     draws. Nothing is invented to fill the sheet.
   - Doc-kind titles answer to All and to search only; the Movies/Series
     chips mirror the sheet exactly and never widen into a Films bucket.

   Data owners stay put: ids in ../mylist.js (one scoped key per profile,
   r331), item facts from ctx.source.getLibrary(), progress ratios from the
   continue rail of the active profile. This screen adds no storage of its own.
   ========================================================================== */

import { makeSaveToggle, readIds, LIST_NAME } from '../mylist.js';
import { makeCard } from '../card-factory.js';
import { icon } from '../icons.js';
import { staggerRise } from '../motion.js';

const SORTS = [
  { id: 'recent', label: 'Recently added' },
  { id: 'az', label: 'Title A-Z' },
  { id: 'year', label: 'Year (newest)' },
];

export async function renderMyList(ctx) {
  const catalog = await ctx.source.getLibrary();
  const byId = new Map(catalog.map((it) => [it.id, it]));

  /* Progress ratios ride the continue rail of the picked profile only.
     No profile means no bars anywhere on this screen, and the status line
     says so instead of the grid pretending everything is unwatched. */
  const progress = new Map();
  if (ctx.profile) {
    let cont = null;
    try {
      cont = await ctx.source.getCatalog({ rail: 'continue', profileId: ctx.profile.id });
    } catch {
      cont = null; /* a failed pull reads as "no bars", never as a crash */
    }
    for (const it of (cont && cont.items) || []) {
      if (typeof it.progress === 'number' && it.progress > 0) progress.set(it.id, it.progress);
    }
  }

  /* The saved ids are re-read on EVERY paint, not once per visit: the star on
     this screen removes or adds an id mid-visit, and a per-visit snapshot
     would keep painting the pre-toggle counts until the next route entry. */
  let savedOrder = [];
  let rank = new Map();
  let known = [];
  let stale = 0;
  const refreshSaved = () => {
    savedOrder = readIds(); /* oldest save first; the rank map reverses it */
    rank = new Map(savedOrder.map((id, i) => [id, i]));
    known = savedOrder.map((id) => byId.get(id)).filter(Boolean);
    stale = savedOrder.length - known.length;
  };
  refreshSaved();

  let facet = 'all';
  let query = '';
  let sortId = 'recent';

  const root = document.createElement('div');
  root.className = 'sc-mylist';

  /* ---- header row: brand, title, live count, sort pill ---- */
  const titleRow = document.createElement('div');
  titleRow.className = 'sc-mylist__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-mylist__title';
  title.textContent = LIST_NAME;
  const count = document.createElement('span');
  count.className = 'sc-mylist__count';
  count.hidden = true;
  titleRow.append(brand, title, count);

  const sortWrap = document.createElement('div');
  sortWrap.className = 'sc-mylist__sortwrap';
  const sortBtn = document.createElement('button');
  sortBtn.type = 'button';
  sortBtn.className = 'sc-mylist__sortbtn';
  sortBtn.setAttribute('aria-haspopup', 'menu');
  sortBtn.setAttribute('aria-expanded', 'false');
  const sortLabel = document.createElement('span');
  sortBtn.append(icon('sortAsc'), sortLabel, icon('chevronDown'));
  const sortMenu = document.createElement('div');
  sortMenu.className = 'sc-mylist__sortmenu';
  sortMenu.setAttribute('role', 'menu');
  sortMenu.hidden = true;
  const sortOpts = SORTS.map((s) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-mylist__sortopt';
    b.setAttribute('role', 'menuitemradio');
    b.dataset.sort = s.id;
    const check = document.createElement('span');
    check.className = 'sc-mylist__sortcheck';
    check.append(icon('check'));
    const lab = document.createElement('span');
    lab.textContent = s.label;
    b.append(check, lab);
    b.addEventListener('click', () => {
      sortId = s.id;
      closeSort(false);
      paint();
    });
    sortMenu.append(b);
    return b;
  });
  sortWrap.append(sortBtn, sortMenu);
  titleRow.append(sortWrap);

  function openSort() {
    sortMenu.hidden = false;
    sortBtn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outsideSort);
    document.addEventListener('keydown', escSort);
  }
  function closeSort(refocus) {
    if (sortMenu.hidden) return;
    sortMenu.hidden = true;
    sortBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outsideSort);
    document.removeEventListener('keydown', escSort);
    if (refocus) sortBtn.focus();
  }
  function outsideSort(e) {
    if (!sortWrap.contains(e.target)) closeSort(false);
  }
  function escSort(e) {
    if (e.key === 'Escape') closeSort(true);
  }
  sortBtn.addEventListener('click', () => {
    if (sortMenu.hidden) openSort();
    else closeSort(false);
  });

  const note = document.createElement('p');
  note.className = 'sc-mylist__note';
    note.textContent = 'Saved titles live in this browser, scoped to the active profile; no hub is asked about them.';
  const status = document.createElement('p');
  status.className = 'sc-mylist__status';

  /* ---- sticky filter bar: facet chips + local search ---- */
  const filters = document.createElement('div');
  filters.className = 'sc-mylist__filters';
  const chips = document.createElement('div');
  chips.className = 'sc-mylist__chips';
  const searchWrap = document.createElement('label');
  searchWrap.className = 'sc-mylist__search';
  searchWrap.append(icon('search'));
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Search library...';
  input.setAttribute('aria-label', 'Search saved titles');
  searchWrap.append(input);
  input.addEventListener('input', () => {
    query = input.value.trim().toLowerCase();
    paint();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && query) {
      input.value = '';
      query = '';
      paint();
    }
  });
  filters.append(chips, searchWrap);

  const bodyHost = document.createElement('div');
  root.append(titleRow, note, status, filters, bodyHost);

  /* ---- filtering, sorting, painting ---- */
  function facetMatch(it) {
    if (facet === 'movie') return it.kind === 'movie';
    if (facet === 'series') return it.kind === 'series';
    if (facet === 'progress') return progress.has(it.id);
    return true;
  }

  function sorted(list) {
    const out = list.slice();
    if (sortId === 'az') out.sort((a, b) => a.title.localeCompare(b.title));
    else if (sortId === 'year') out.sort((a, b) => (b.year || 0) - (a.year || 0) || a.title.localeCompare(b.title));
    else out.sort((a, b) => (rank.get(b.id) ?? -1) - (rank.get(a.id) ?? -1));
    return out;
  }

  function viewList() {
    const filtered = known.filter(facetMatch);
    const searched = query ? filtered.filter((it) => it.title.toLowerCase().includes(query)) : filtered;
    return sorted(searched);
  }

  function cardFor(it) {
    const star = makeSaveToggle(it, (saved) => {
      ctx.toast(saved ? 'Saved to My list' : `Removed from ${LIST_NAME}`, it.title, 'neutral');
      paint();
    });
    /* Shallow clone: the injected progress must not leak back onto the
       shared catalog objects other screens hold. */
    return makeCard({ ...it, progress: progress.get(it.id) ?? null }, { shape: 'poster', star });
  }

  function ctaTile() {
    const a = document.createElement('a');
    a.className = 'sc-mylist__ctatile';
    a.href = '#/addons';
    a.append(icon('plus'));
    const span = document.createElement('span');
    span.textContent = 'Browse Addons';
    a.append(span);
    return a;
  }

  function emptyState() {
    const el = document.createElement('div');
    el.className = 'sc-empty sc-mylist__empty';
    const well = document.createElement('div');
    well.className = 'sc-mylist__well';
    well.append(icon('bookmark'));
    const t = document.createElement('p');
    t.className = 'sc-empty__title';
    t.textContent = `${LIST_NAME} is empty`;
    const n = document.createElement('p');
    n.className = 'sc-empty__note';
    n.textContent = stale > 0
      ? 'The saved ids no longer resolve in the catalog - they were likely removed upstream. Re-save any title to start fresh.'
      : 'Start adding movies and series with the star on any card. Saved titles stay in this browser, ready when you are.';
    const cta = document.createElement('a');
    cta.className = 'sc-mylist__discover';
    cta.href = '#/browse';
    cta.append(icon('search'));
    const cs = document.createElement('span');
    cs.textContent = 'Discover Titles';
    cta.append(cs);
    el.append(well, t, n, cta);
    return el;
  }

  function narrowedEmpty() {
    const el = document.createElement('div');
    el.className = 'sc-empty sc-mylist__empty';
    const t = document.createElement('p');
    t.className = 'sc-empty__title';
    const searching = Boolean(query);
    t.textContent = searching ? 'Nothing matches that search' : 'No titles under that chip';
    const n = document.createElement('p');
    n.className = 'sc-empty__note';
    n.textContent = searching
      ? `No saved title contains "${input.value.trim()}". The list itself is intact.`
      : 'Every saved title answers to the All chip; the narrowing ones simply are not saved yet.';
    const act = document.createElement('div');
    act.className = 'sc-mylist__emptyact';
    const btn = document.createElement('sc-button');
    btn.setAttribute('variant', 'line');
    if (searching) {
      btn.setAttribute('label', 'Clear search');
      btn.addEventListener('sc-press', () => {
        input.value = '';
        query = '';
        paint();
        input.focus();
      });
    } else {
      btn.setAttribute('label', 'Show all saved');
      btn.addEventListener('sc-press', () => {
        facet = 'all';
        paint();
      });
    }
    act.append(btn);
    el.append(t, n, act);
    return el;
  }

  function paintChips() {
    const defs = [
      { id: 'all', label: 'All', n: known.length },
      { id: 'movie', label: 'Movies', n: known.filter((it) => it.kind === 'movie').length },
      { id: 'series', label: 'Series', n: known.filter((it) => it.kind === 'series').length },
    ];
    if (ctx.profile) {
      defs.push({ id: 'progress', label: 'Not finished', n: known.filter((it) => progress.has(it.id)).length });
    }
    const frag = document.createDocumentFragment();
    for (const d of defs) {
      const chip = document.createElement('sc-chip');
      chip.setAttribute('label', `${d.label} ${d.n}`);
      chip.setAttribute('value', `facet:${d.id}`);
      if (facet === d.id) chip.setAttribute('pressed', '');
      chip.addEventListener('sc-toggle', (e) => {
        /* Radio semantics: pressing the live chip drops back to All. */
        facet = e.detail.pressed ? d.id : 'all';
        paint();
      });
      frag.append(chip);
    }
    chips.replaceChildren(frag);
  }

  function paintSort() {
    const cur = SORTS.find((s) => s.id === sortId) || SORTS[0];
    sortLabel.textContent = cur.label;
    for (const b of sortOpts) {
      b.setAttribute('aria-checked', b.dataset.sort === sortId ? 'true' : 'false');
    }
  }

  /* r226: the saved shelf rises in on GSAP sc-arrive, once per visit - chips
     and sort repaint without replaying the entrance. */
  let gridRose = false;
  function paint() {
    refreshSaved();
    paintChips();
    paintSort();
    count.hidden = known.length === 0;
    count.textContent = `${known.length} title${known.length === 1 ? '' : 's'}`;
    const list = viewList();
    if (!known.length) {
      status.textContent = '';
      bodyHost.replaceChildren(emptyState());
      return;
    }
    const parts = [];
    if (list.length !== known.length || facet !== 'all' || query) {
      parts.push(`Showing ${list.length} of ${known.length} saved titles.`);
    } else {
      parts.push(`All ${known.length} saved titles, newest save first unless the sort says otherwise.`);
    }
    if (stale > 0) parts.push(`${stale} saved id${stale === 1 ? '' : 's'} no longer resolve in the catalog.`);
    if (!ctx.profile) parts.push('Pick a profile to draw watch-progress bars.');
    status.textContent = parts.join(' ');
    if (!list.length) {
      bodyHost.replaceChildren(narrowedEmpty());
      return;
    }
    const grid = document.createElement('div');
    grid.className = 'sc-mylist__grid';
    grid.replaceChildren(...list.map(cardFor), ctaTile());
    bodyHost.replaceChildren(grid);
    if (!gridRose) {
      gridRose = true;
      staggerRise(grid, 'sc-card');
    }
  }

  root.__scCleanup = () => closeSort(false);

  paint();
  return root;
}
