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

export async function renderSearch(ctx) {
  const root = document.createElement('div');

  const field = document.createElement('div');
  field.className = 'sc-search__field';
  const label = document.createElement('label');
  label.className = 'sc-field__label';
  label.setAttribute('for', 'sc-search-input');
  label.textContent = 'Search the mock catalogue';
  const input = document.createElement('input');
  input.id = 'sc-search-input';
  input.className = 'sc-search__input';
  input.type = 'search';
  input.placeholder = 'Title, genre, or synopsis';
  input.autocomplete = 'off';
  field.append(label, input);

  const status = document.createElement('p');
  status.className = 'sc-search__note';
  status.textContent =
    'The mock source holds 24 titles across three rails. Type to search it - an empty result is a fact, not an error.';

  const filters = document.createElement('div');
  filters.className = 'sc-search__filters';
  filters.hidden = true;

  const results = document.createElement('div');
  results.className = 'sc-search__grid';

  root.append(field, status, filters, results);

  let seq = 0;
  let lastHits = [];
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
      ...hits.map((item) => {
        const card = document.createElement('sc-card');
        card.dataset.id = item.id;
        card.posterSpec = item.posterSpec;
        if (item.poster) card.art = item.poster;
        if (item.posterFallback) card.artFallback = item.posterFallback;
        card.meta = `${item.year} · ${item.durationMin}m`;
        return card;
      }),
    );
  }

  /* The chip row: one chip per distinct genre and year in the last answer,
     pressed carries the active filter, pressing again clears it. */
  function renderFilters() {
    const genres = [...new Set(lastHits.flatMap((h) => h.genres || []))].slice(0, 8);
    const years = [...new Set(lastHits.map((h) => h.year))].sort((a, b) => b - a).slice(0, 6);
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
    if (!shown.length) {
      status.textContent = 'No mock title matches those chips. The empty state is honest, not an error.';
      showEmpty('No match for those filters', 'Press the chip again to clear it, or type a new question.');
      return;
    }
    status.textContent = `${shown.length} of ${lastHits.length} mock titles match the chips.`;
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
    const hits = await ctx.search(q);
    if (my !== seq) return;
    if (!hits.length) {
      const facts = await ctx.source.searchFacts(q);
      if (my !== seq) return;
      lastHits = [];
      filters.hidden = true;
      showEmpty(`No match for "${q}"`, facts.note);
      return;
    }
    lastHits = hits;
    activeGenre = null;
    activeYear = null;
    status.textContent = `${hits.length} mock title${hits.length === 1 ? '' : 's'} match "${q}". Chips narrow them.`;
    renderFilters();
    renderCards(hits);
  });

  requestAnimationFrame(() => input.focus({ preventScroll: true }));
  return root;
}

export default renderSearch;