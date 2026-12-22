/* ==========================================================================
   packages/shell-web/screens/search.js - composition only.

   Debounce lives in the container (ctx.search, 240ms); this screen races
   tokens so a slow answer never paints over a newer question. The empty
   state is honest: the source says how many titles exist and that "no
   match" is a fact, not an error.

   Wave 8 adds the filter row: genre and year chips derived from the current
   hits, pressed state on the chip, client-side narrowing of the last answer.
   The chips are the design kit's own component - search filters are exactly
   what sc-chip's comment says it is for.
   ========================================================================== */

import { SEARCH_SOURCE_HUB, SEARCH_FALLBACK_LINE } from '../hub-source.js';
import { icon } from '../icons.js';

export async function renderSearch(ctx) {
  const root = document.createElement('div');
  /* r192 reference-language rebase: one centred column owns the page layout;
     the screen CSS (.sc-search) carries the geometry so this file stays
     composition-only like its header says. */
  root.className = 'sc-search';
  /* Wave 12 dual mode: one probe decides the source for this render. While
     the hub answers, questions go to it; a refusal falls back to the mock
     shelf and the status line says which one answered. */
  const st = await ctx.hub.probe();
  const hubOn = st.present;

  const label = document.createElement('label');
  label.className = 'sc-search__head';
  label.setAttribute('for', 'sc-search-input');
  label.textContent = hubOn ? 'Search titles on this network' : 'Search the mock catalogue';
  const field = document.createElement('div');
  field.className = 'sc-search__field';
  /* The sheet's glass field wears a violet glyph on the left and a bare
     transparent input - no inner border, no fill of its own. */
  const glyph = document.createElement('span');
  glyph.className = 'sc-search__icon';
  glyph.setAttribute('aria-hidden', 'true');
  glyph.append(icon('search'));
  const input = document.createElement('input');
  input.id = 'sc-search-input';
  input.className = 'sc-search__input';
  input.type = 'search';
  input.placeholder = 'Title, genre, or synopsis';
  input.autocomplete = 'off';
  field.append(glyph, input);

  const status = document.createElement('p');
  status.className = 'sc-search__note';
  status.textContent = hubOn
    ? SEARCH_SOURCE_HUB
    : 'The mock source holds 24 titles across three rails. Type to search it - an empty result is a fact, not an error.';

  /* r193 sheet S06: recent searches wear quiet round tokens with a clock mark;
     pressing one re-runs the query. Storage is best-effort - private mode
     simply loses the row and the screen reads that as "no history yet". */
  const RECENT_KEY = 'scenix.recentSearches';
  const loadRecents = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter((t) => typeof t === 'string' && t.trim()) : [];
    } catch {
      return [];
    }
  };
  const saveRecents = (list) => {
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(list));
    } catch {
      /* private mode: the row stays session-only, which is honest enough */
    }
  };
  let recentsList = loadRecents().slice(0, 6);
  const recents = document.createElement('div');
  recents.className = 'sc-search__recents';
  recents.hidden = true;
  const recentsHead = document.createElement('span');
  recentsHead.className = 'sc-search__recents-head';
  recentsHead.textContent = 'Recent';

  function paintRecents() {
    const frag = document.createDocumentFragment();
    for (const term of recentsList) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sc-search__recent';
      btn.append(icon('clock'));
      const span = document.createElement('span');
      span.textContent = term;
      btn.append(span);
      btn.addEventListener('click', () => {
        input.value = term;
        input.dispatchEvent(new Event('input'));
        input.focus({ preventScroll: true });
      });
      frag.append(btn);
    }
    recents.replaceChildren(recentsHead, frag);
    recents.hidden = recentsList.length === 0;
  }
  function commitRecent(q) {
    const key = q.toLowerCase();
    recentsList = [q, ...recentsList.filter((t) => t.toLowerCase() !== key)].slice(0, 6);
    saveRecents(recentsList);
    paintRecents();
  }

  const filters = document.createElement('div');
  filters.className = 'sc-search__filters';
  filters.hidden = true;

  const results = document.createElement('div');
  results.className = 'sc-search__grid';

  root.append(label, field, status, recents, filters, results);

  let seq = 0;
  let lastHits = [];
  let lastFromHub = false;
  let activeGenre = null;
  let activeYear = null;

  function showEmpty(title, note) {
    const el = document.createElement('div');
    el.className = 'sc-empty';
    const t = document.createElement('p');
    t.className = 'sc-empty__title';
    t.textContent = title;
    const n = document.createElement('p');
    n.className = 'sc-empty__note';
    n.textContent = note;
    el.append(t, n);
    results.replaceChildren(el);
  }

  function showSkeleton() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 6; i += 1) {
      const sk = document.createElement('sc-skeleton');
      sk.setAttribute('kind', 'card');
      frag.append(sk);
    }
    results.replaceChildren(frag);
  }

  function renderCards(hits) {
    results.replaceChildren(
      ...hits.map((item, idx) => {
        const card = document.createElement('sc-card');
        card.dataset.id = item.id;
        /* r193 sheet S06: the first hit wears the cinema-badge treatment -
           lime "#1" plate plus a violet ring - so the answer to a question
           leads the wall instead of hiding among equals. */
        if (idx === 0) {
          card.classList.add('sc-search__top');
          card.now = '#1';
        }
        card.posterSpec = item.posterSpec;
        /* r192 sheet S06: the search grid is a dense PORTRAIT wall (aspect 2/3
           posters, title+meta below) - poster first, backdrop as the degrade.
           Supersedes the wave-17 16:9 choice on this surface only. */
        card.setAttribute('data-shape', 'poster');
        if (item.poster) card.art = item.poster;
        else if (item.backdrop) card.art = item.backdrop;
        card.artFallback = item.backdropFallback || item.posterFallback || null;
        const mparts = [];
        if (item.year) mparts.push(String(item.year));
        if (item.durationMin) mparts.push(`${item.durationMin}m`);
        card.meta = mparts.join(' · ');
        /* r198: search hits hover with synopsis too - the wall answers before
           the click. Hub and mock both carry the field. */
        if (item.synopsis) card.synopsis = item.synopsis;
        return card;
      }),
    );
  }

  /* The chip row: one chip per distinct genre and year in the last answer,
     pressed carries the active filter, pressing again clears it. */
  function renderFilters() {
    const genres = [...new Set(lastHits.flatMap((h) => h.genres || []))].slice(0, 8);
    const years = [...new Set(lastHits.map((h) => h.year).filter((y) => y != null))].sort((a, b) => b - a).slice(0, 6);
    const frag = document.createDocumentFragment();
    for (const g of genres) {
      const chip = document.createElement('sc-chip');
      chip.setAttribute('label', g);
      chip.setAttribute('value', `genre:${g}`);
      if (activeGenre === g) chip.setAttribute('pressed', '');
      chip.addEventListener('sc-toggle', (e) => {
        activeGenre = e.detail.pressed ? g : null;
        applyFilters();
      });
      frag.append(chip);
    }
    for (const y of years) {
      const chip = document.createElement('sc-chip');
      chip.setAttribute('label', String(y));
      chip.setAttribute('value', `year:${y}`);
      if (activeYear === y) chip.setAttribute('pressed', '');
      chip.addEventListener('sc-toggle', (e) => {
        activeYear = e.detail.pressed ? y : null;
        applyFilters();
      });
      frag.append(chip);
    }
    filters.replaceChildren(frag);
    filters.hidden = !(genres.length || years.length);
  }

  function applyFilters() {
    const shown = lastHits.filter(
      (h) => (!activeGenre || (h.genres || []).includes(activeGenre)) && (!activeYear || h.year === activeYear),
    );
    renderFilters();
    const what = lastFromHub ? 'hub titles' : 'mock titles';
    if (!shown.length) {
      status.textContent = `No ${what} match those chips. The empty state is honest, not an error.`;
      showEmpty('No match for those filters', 'Press the chip again to clear it, or type a new question.');
      return;
    }
    status.textContent = `${shown.length} of ${lastHits.length} ${what} match the chips.`;
    renderCards(shown);
  }

  input.addEventListener('input', async () => {
    const my = ++seq;
    const q = input.value.trim();
    if (!q) {
      lastHits = [];
      activeGenre = null;
      activeYear = null;
      filters.hidden = true;
      showEmpty('Nothing typed yet', 'Type a title, a genre, or a word from a synopsis.');
      return;
    }
    showSkeleton();
    let hits = hubOn ? await ctx.hubSource.search(q) : null;
    const fromHub = !!hits;
    if (!hits) hits = await ctx.search(q);
    if (my !== seq) return;
    /* Any settled question earns a recent token - hit or honest miss. */
    commitRecent(q);
    if (!hits.length) {
      lastHits = [];
      lastFromHub = fromHub;
      filters.hidden = true;
      if (fromHub) {
        status.textContent = `The hub answered with nothing for "${q}". That is a fact, not an error.`;
        showEmpty(`No hub title matches "${q}"`, 'The hub answered with an empty item list - an empty result is a fact, not an error.');
      } else {
        const facts = await ctx.source.searchFacts(q);
        if (my !== seq) return;
        showEmpty(`No match for "${q}"`, facts.note);
      }
      return;
    }
    lastHits = hits;
    lastFromHub = fromHub;
    activeGenre = null;
    activeYear = null;
    status.textContent = fromHub
      ? `${hits.length} titles from the hub match "${q}". Chips narrow them.`
      : hubOn
        ? `${SEARCH_FALLBACK_LINE} ${hits.length} mock title${hits.length === 1 ? '' : 's'} match "${q}".`
        : `${hits.length} mock title${hits.length === 1 ? '' : 's'} match "${q}". Chips narrow them.`;
    renderFilters();
    renderCards(hits);
  });

  requestAnimationFrame(() => input.focus({ preventScroll: true }));
  paintRecents();
  return root;
}

export default renderSearch;
