/* ==========================================================================
   packages/shell-web/screens/search.js - composition only.

   Debounce lives in the container (ctx.search, 240ms); this screen races
   tokens so a slow answer never paints over a newer question. The empty
   state is honest: the source says how many titles exist and that "no
   match" is a fact, not an error.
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

  const results = document.createElement('div');
  results.className = 'sc-search__grid';

  root.append(field, status, results);

  let seq = 0;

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

  input.addEventListener('input', async () => {
    const my = ++seq;
    const q = input.value.trim();
    if (!q) {
      showEmpty('Nothing typed yet', 'Type a title, a genre, or a word from a synopsis.');
      return;
    }
    showSkeleton();
    const hits = await ctx.search(q);
    if (my !== seq) return;
    if (!hits.length) {
      const facts = await ctx.source.searchFacts(q);
      if (my !== seq) return;
      showEmpty(`No match for "${q}"`, facts.note);
      return;
    }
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
  });

  requestAnimationFrame(() => input.focus({ preventScroll: true }));
  return root;
}

export default renderSearch;