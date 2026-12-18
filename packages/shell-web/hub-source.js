/* ==========================================================================
   packages/shell-web/hub-source.js - wave 12: the hub-backed adapter.

   The mock source stays the only place item() lives (contract (e)); this
   file is the SEPARATE adapter that answers from the hub on this network
   when it is up. Every endpoint: probe gate first (cached 30s so a keystroke
   does not re-probe), then a GET against the probe base with its own
   timeout. Any refusal - 401, 403, 404, timeout, bad JSON - resolves null
   and the screen says so on one honest line. No mixing: a screen renders
   from exactly one source, and the state line names that source.

   Endpoints touched (all open, same-origin or ?hub= override):
     /app/v1/home, /app/v1/search?q=, /app/v1/meta/<id>, /app/v1/profiles.
   Admin-locked paths are never called from here.
   ========================================================================== */

const PROBE_CACHE_MS = 30000;

/* Verbatim state lines. Home's two are contract-verbatim; the rest follow
   the same one-line-per-state honesty. */
export const HOME_SOURCE_HUB = 'Rows from the hub on this network.';
export const HOME_SOURCE_MOCK = 'Mock fixture rows - hub not answering.';
export const SEARCH_SOURCE_HUB = 'Live results from the hub on this network.';
export const SEARCH_FALLBACK_LINE = 'Hub search refused or silent - these results are mock.';
export const DETAIL_FALLBACK_LINE = 'Hub meta unavailable - showing the mock shelf copy.';
export const DETAIL_MISS_LINE = 'The hub did not answer for this id and the mock shelf does not carry it';
export const MODE_LINE_HUB =
  'Mode: hub-backed - home rows, search and detail ask the hub on this network first; a refusal falls back to the mock shelf, said on screen.';
export const MODE_LINE_MOCK =
  'Mode: mock - no hub answering on this network, every shelf runs on fixtures.';

export function createHubSource(hub) {
  let cached = null; /* { present, at } - the probe gate, cached briefly */

  async function hubOn() {
    if (cached && Date.now() - cached.at < PROBE_CACHE_MS) return cached.present;
    const st = await hub.probe();
    cached = { present: st.present, at: Date.now() };
    return st.present;
  }

  /* Settings re-probe clears the cache so the next screen sees the new truth. */
  function invalidate() {
    cached = null;
  }

  /* hub item -> shell item shape. Absolute poster/backdrop URLs ride
     through; missing fields stay missing instead of being invented. The
     hue pair is decorative stage-light for the gradient fallback only. */
  /* Hub ratings arrive as {value, source} objects or plain strings; the
     shell meta line wants one readable string, never "[object Object]". */
  function ratingText(r) {
    if (typeof r === 'string') return r;
    if (typeof r === 'number') return String(r);
    if (r && typeof r === 'object') return String(r.value ?? r.label ?? '');
    return '';
  }

  /* A genre literally named "Undefined" is missing data, not a fact about
     the content; it drops out of the chip row instead of shipping as noise. */
  function genreList(g) {
    if (!Array.isArray(g)) return [];
    return g.filter((x) => typeof x === 'string' && x && x !== 'Undefined' && x !== 'Unknown');
  }

  function toItem(it) {
    return {
      id: it.identity,
      title: it.title || it.identity,
      year: it.year || null,
      durationMin: it.durationMs ? Math.round(it.durationMs / 60000) : 0,
      genres: genreList(it.genres),
      match: typeof it.match === 'number' ? it.match : null,
      rating: ratingText(it.rating),
      poster: it.poster || null,
      posterFallback: null,
      backdrop: it.backdrop || null,
      backdropFallback: null,
      progress: typeof it.progress === 'number' && it.progress > 0 ? it.progress : 0,
      posterSpec: { hueA: 214, hueB: 252, title: it.title || it.identity },
      synopsis: it.overview || '',
      cast: Array.isArray(it.cast) ? it.cast : [],
    };
  }

  /* Hub rows -> shell rails. The genre row and the hub my-list row are
     skipped: the shell's categories shelf and my-list screen stay mock, and
     a hub rail there would mix sources on one screen. Preferred order
     first, capped at six rails. */
  const RAIL_ORDER = ['continue', 'top10', 'discover', 'justadded', 'live', 'taste-action'];
  function toRails(rows) {
    const usable = rows.filter(
      (r) => Array.isArray(r.items) && r.items.length && r.card !== 'genre' && r.id !== 'mylist',
    );
    const ordered = [];
    for (const key of RAIL_ORDER) {
      const hit = usable.find((r) => r.id === key);
      if (hit) ordered.push(hit);
    }
    for (const r of usable) {
      if (ordered.length >= 6) break;
      if (!ordered.includes(r)) ordered.push(r);
    }
    return ordered.map((r) => ({
      key: r.id,
      title: r.title || r.id,
      note: `${r.items.length} of ${r.total} titles from the hub.`,
      items: r.items.map(toItem),
    }));
  }

  return {
    hubOn,
    invalidate,
    toItem,
    toRails,
    async getHome() {
      if (!(await hubOn())) return null;
      const j = await hub.request('/app/v1/home', 4000);
      return j && Array.isArray(j.rows) ? j : null;
    },
    async search(q) {
      if (!(await hubOn())) return null;
      const j = await hub.request(`/app/v1/search?q=${encodeURIComponent(q)}`, 8000);
      return j && Array.isArray(j.items) ? j.items.map(toItem) : null;
    },
    async meta(id) {
      if (!(await hubOn())) return null;
      const j = await hub.request(`/app/v1/meta/${encodeURIComponent(id)}`, 12000);
      return j && j.identity ? j : null;
    },
    async profiles() {
      if (!(await hubOn())) return null;
      const j = await hub.request('/app/v1/profiles', 3000);
      return j && Array.isArray(j.profiles) ? j : null;
    },
  };
}