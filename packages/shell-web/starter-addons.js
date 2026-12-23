/* ==========================================================================
   packages/shell-web/starter-addons.js - the first-run starter door arrangement
   (r281).

   Borrows dx.bi's starter-addons laws verbatim where Scenix can carry them and
   records every divergence here so nobody re-litigates them silently:

   - LAW (dx.bi L9960-9963): plan() is PURE. Given the starter set, the doors
     already on the device, and the hosts a previous arrangement handled, it
     answers which starter URLs are still worth fetching. Nothing else.
   - LAW (dx.bi L9966-9984): arrange() is PURE. It answers the whole saved
     list: starter doors first in starter order, everything a person pasted
     themselves kept after them. A starter already present is moved, never
     duplicated.
   - LAW (dx.bi L9951-9952, L10019-10039): two keys, one memory each. The
     HANDLED key remembers hosts an arrangement saw (present or installed), so
     a door a person removes later stays removed - plan() skips what the memory
     knows about. The SETUP key marks "the shelf was arranged once", after
     which only genuinely missing doors trigger work again.
   - LAW (dx.bi L10002-10003): one arrangement in flight at a time; a second
     caller while busy is answered, not stacked.
   - LAW (dx.bi L9994-9999): a refused fetch is NOT remembered. Offline today
     means retried tomorrow, not silently dropped forever.

   Divergences, each on purpose:
   - No KEEP_ONLY / DROP sets. dx.bi needed them because Stremio core ships
     protected addons dx.bi must reorder or evict. Scenix's DIRECT_KEY
     (owner ruling r230, addon-direct.js) is entirely person-made, so there is
     nothing protected to spare and no stale default to evict.
   - No signed-in branch. dx.bi swaps in account addons on login. Scenix
     standalone has no account; the household hub accelerates directories but
     never owns these doors, so hub presence changes nothing here.
   - Identity is baseUrlOf(), not new URL().host. addon-direct.js already rules
     the stable identity of a door (origin + path without the manifest
     suffix), so two spellings of one base stay one row. Reusing that owner
     beats a second host parser here.
   - Failures answer with a reason string straight from probeManifest(), the
     same honest phrasing the paste-URL band already prints.

   Environment facts (storage, probes, clock, gate) arrive injected so
   starter-addons.test.mjs runs the whole law set under plain node.
   ========================================================================== */
import { baseUrlOf } from './addon-direct.js';

export const HANDLED_KEY = 'scenix.starterAddons';
export const SETUP_KEY = 'scenix.starterSetup';

/** The curated starter doors, in the order the shelf arranges them. Plain,
    unconfigured community addons only - no keys, no query-string tricks -
    because first run must work on a machine that has never configured
    anything. Each entry carries the honest reason it ships. */
export const STARTER_DOORS = [
  {
    url: 'https://v3-cinemeta.strem.io/manifest.json',
    why: 'Catalog depth: movies and series metadata beyond the fixture shelf.',
  },
  {
    url: 'https://opensubtitles-v3.strem.io/manifest.json',
    why: 'Subtitles out of the box; dx.bi treats this host as keep-in-place.',
  },
  {
    url: 'https://torrentio.strem.fun/manifest.json',
    why: 'Streams out of the box; dx.bi installs the plain unconfigured one.',
  },
];

/** Pure: which starter URLs still deserve a fetch. See the header laws. */
export function plan(starterUrls, haveBases, doneBases) {
  const have = new Set(haveBases || []);
  const done = new Set(doneBases || []);
  return starterUrls.filter((u) => {
    const base = baseUrlOf(u);
    return !have.has(base) && !done.has(base);
  });
}

/** Pure: the whole saved list after arrangement. Starters lead in starter
    order (a present starter moves, a fetched-missing starter joins), then
    every person-made door keeps its place and its addedAt untouched. */
export function arrange(entries, fetchedByBase) {
  const starterBases = STARTER_DOORS.map((d) => baseUrlOf(d.url));
  const byBase = new Map();
  for (const e of entries || []) byBase.set(baseUrlOf(e.url), e);
  const out = [];
  for (const d of STARTER_DOORS) {
    const base = baseUrlOf(d.url);
    const existing = byBase.get(base);
    if (existing) {
      out.push(existing);
    } else if (fetchedByBase && fetchedByBase[base]) {
      // addedAt stays 0 here; the side-effect layer stamps the real clock.
      out.push({ url: d.url, addedAt: 0, starter: true });
    }
  }
  for (const e of entries || []) {
    if (!starterBases.includes(baseUrlOf(e.url))) out.push(e);
  }
  return out;
}

function readHandled(storage) {
  try {
    const raw = storage.get(HANDLED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Build the arranger. Every environment fact is injected:
 *   enabled()        - the community gate; false means hands off the shelf
 *   readDoors()      - the saved direct list ({url, addedAt} entries)
 *   saveDoors(list)  - persist a new list
 *   onChange()       - optional; fired once after a saving run leaves storage
 *                      consistent, so a shelf already on screen can repaint
 *   probe(url)       - promise of {status:'ok',manifest}|{status:'fail',reason}
 *   storage          - {get,set} narrow surface over localStorage
 *   now()            - clock for fresh-door stamps
 * Returns { arrangeOnce() } resolving to an outcome report the shell can say
 * out loud: {outcome, changed, added[], failed[]}.
 */
export function createStarterArranger(deps) {
  let busy = false;

  async function arrangeOnce() {
    if (busy) return { outcome: 'busy', changed: false, added: [], failed: [] };
    if (typeof deps.enabled === 'function' && !deps.enabled()) {
      return { outcome: 'gated', changed: false, added: [], failed: [] };
    }
    busy = true;
    try {
      const entries = deps.readDoors() || [];
      const haveBases = entries.map((e) => baseUrlOf(e.url));
      const doneBases = readHandled(deps.storage);
      const setUp = !!deps.storage.get(SETUP_KEY);

      // Present starter doors count as handled even before any fetch: that is
      // how a door the person removes later stays removed (dx.bi L10017-10019).
      const present = STARTER_DOORS.map((d) => baseUrlOf(d.url)).filter((b) => haveBases.includes(b));
      if (present.length) remember(present, doneBases);

      const todo = plan(STARTER_DOORS.map((d) => d.url), haveBases, doneBases);
      if (setUp && todo.length === 0) {
        return { outcome: 'settled', changed: false, added: [], failed: [] };
      }

      const results = await Promise.all(todo.map((u) => deps.probe(u)));
      const fetchedByBase = {};
      const added = [];
      const failed = [];
      todo.forEach((u, i) => {
        const base = baseUrlOf(u);
        const res = results[i];
        if (res && res.status === 'ok') {
          fetchedByBase[base] = res.manifest;
          added.push({ base, name: res.manifest.name || base });
        } else {
          failed.push({ base, reason: (res && res.reason) || 'refused' });
        }
      });

      const list = arrange(entries, fetchedByBase);
      const stamped = list.map((e) => (e.addedAt === 0 && fetchedByBase[baseUrlOf(e.url)] ? { ...e, addedAt: deps.now() } : e));
      const changed = stamped.some((e, i) => {
        const old = entries[i];
        return !old || old.url !== e.url || old.addedAt !== e.addedAt;
      }) || stamped.length !== entries.length;
      if (changed) deps.saveDoors(stamped);

      const okBases = added.map((a) => a.base);
      if (okBases.length || present.length) remember(okBases.concat(present), undefined);
      if (!setUp) {
        try {
          deps.storage.set(SETUP_KEY, '1');
        } catch {
          /* private mode: arrange again next start, harmless */
        }
      }
      /* Measured r281: saving behind the open addons screen left the painted rows
         empty until the next visit - paintDirect reads storage only at render time.
         One hook, fired last, lets the shell refresh exactly what the save changed. */
      if (changed && typeof deps.onChange === 'function') {
        try { deps.onChange(); } catch { /* a failed repaint must not lose the outcome */ }
      }
      return {
        outcome: setUp ? 'topped-up' : 'arranged',
        changed,
        added,
        failed,
      };
    } finally {
      busy = false;
    }
  }

  function remember(bases, seedList) {
    const current = seedList || readHandled(deps.storage);
    const merged = [...new Set([...current, ...bases])];
    try {
      deps.storage.set(HANDLED_KEY, JSON.stringify(merged));
    } catch {
      /* tried again next start (dx.bi L9991) */
    }
  }

  return { arrangeOnce };
}
