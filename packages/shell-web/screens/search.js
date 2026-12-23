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
import { makeCard } from '../card-factory.js';

export async function renderSearch(ctx) {
  const root = document.createElement('div');
  /* r192 reference-language rebase: one centred column owns the page layout;
     the screen CSS (.sc-search) carries the geometry so this file stays
     composition-only like its header says. */
  root.className = 'sc-search';
  /* r288 fast first answer: the probe no longer gates the paint. The chrome
     lands immediately; until the first question settles the standing copy
     stays tier-neutral and the probe verdict rewrites it once in background. */
  const probeP = ctx.hub.probe();
  let typedOnce = false;

  const label = document.createElement('label');
  label.className = 'sc-search__head';
  label.setAttribute('for', 'sc-search-input');
  label.textContent = 'Ask in plain words';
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
  status.textContent = 'Answers from this network and the local shelf land on one wall.';
  probeP
    .then((st) => {
      if (typedOnce) return; /* the first settled answer owns the line already */
      label.textContent = st.present ? 'Search titles on this network' : 'Search the mock catalogue';
      status.textContent = st.present
        ? SEARCH_SOURCE_HUB
        : 'The mock source holds 24 titles across three rails. Type to search it - an empty result is a fact, not an error.';
    })
    .catch(() => {
      /* A refused probe simply never rewrites the copy; typing still works. */
    });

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
  let lastScope = 'local'; /* 'local' | 'merged': which tiers feed the wall */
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
    /* r200 consolidation: wiring owns itself in card-factory.js. Surface rules
       stay declared here: r192 sheet S06 makes the wall a dense portrait grid,
       r193 sheet S06 gives the first hit the cinema-badge treatment so the
       answer leads the wall instead of hiding among equals. */
    results.replaceChildren(
      ...hits.map((item, idx) =>
        makeCard(item, idx === 0
          ? { shape: 'poster', now: '#1', topClass: 'sc-search__top' }
          : { shape: 'poster' }),
      ),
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
    const what = lastScope === 'merged' ? 'titles' : 'local titles';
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
    typedOnce = true;
    showSkeleton();
    /* r288: both tiers race. The local shelf answers inside the debounce
       window and paints the first wall; the hub fan-out upgrades underneath
       when its addons settle, so typing never waits on the slowest tier. */
    const [st, localHits] = await Promise.all([probeP, ctx.search(q)]);
    if (my !== seq) return;
    /* Any settled question earns a recent token - hit or honest miss. */
    commitRecent(q);
    if (localHits.length) {
      lastHits = [...localHits];
      lastScope = 'local';
      activeGenre = null;
      activeYear = null;
      renderFilters();
      status.textContent = localHits.length === 1
        ? `1 local title matches "${q}"`
        : `${localHits.length} local titles match "${q}"`;
      status.textContent += st.present ? '. This network is still answering.' : '. Chips narrow them.';
      renderCards(localHits);
    }
    /* With nothing local the skeleton holds until the merge settles: a
       local-only empty state would be a lie while the hub is still out. */
    let hubHits = null;
    if (st.present) hubHits = await ctx.hubSource.search(q);
    if (my !== seq) return;
    const keyOf = (h) => String(h.id || h.identity || h.title || '');
    const seenKeys = new Set(lastHits.map(keyOf));
    const hubOnly = hubHits && hubHits.length
      ? hubHits.filter((h) => !seenKeys.has(keyOf(h)))
      : [];
    if (hubOnly.length) {
      lastHits = [...lastHits, ...hubOnly];
      lastScope = 'merged';
      activeGenre = null;
      activeYear = null;
      renderFilters();
      status.textContent = localHits.length
        ? `${lastHits.length} titles match "${q}": ${localHits.length} local, ${hubOnly.length} from this network. Chips narrow them.`
        : `${hubOnly.length} titles from this network match "${q}". The local shelf added nothing - chips narrow them.`;
      renderCards(lastHits);
      return;
    }
    if (localHits.length) {
      /* The wall already stands; only the honesty clause arrives late. */
      if (st.present) {
        status.textContent = `${localHits.length} local title${localHits.length === 1 ? '' : 's'} match "${q}". ${SEARCH_FALLBACK_LINE}`;
      }
      return;
    }
    /* Both tiers silent: one honest miss that names every door knocked on. */
    lastHits = [];
    lastScope = 'local';
    activeGenre = null;
    activeYear = null;
    filters.hidden = true;
    const facts = await ctx.source.searchFacts(q);
    if (my !== seq) return;
    showEmpty(
      `No match for "${q}"`,
      st.present
        ? `${facts.note} This network answered with nothing for the same question.`
        : facts.note,
    );
  });

  requestAnimationFrame(() => input.focus({ preventScroll: true }));
  paintRecents();
  return root;
}

export default renderSearch;
