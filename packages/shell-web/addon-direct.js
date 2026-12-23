/* ==========================================================================
   packages/shell-web/addon-direct.js - the direct add-on door (r230).

   Owner ruling for add-on facts, three doors and one keeper each:
     - core/mock-source.js createAddonAdmin owns the curated community
       directory (the rows the Add-ons shelf paints by default);
     - hub-source.js owns the household hub wire (/app/v1/* when a hub answers);
     - THIS module owns the browser-direct protocol: add-on URLs a person
       pasted themselves, fetched straight from this device with no hub in
       the path at all. That is the standalone promise - the hub becomes an
       accelerator, never a requirement.

   The module speaks plain community add-on protocol: GET <base>/manifest.json,
   expect JSON with id, name, version, description, types, resources. Nothing
   here touches the DOM or storage keys beyond DIRECT_KEY; screens render what
   probeManifest answers and stay honest about refusals.
   ========================================================================== */

/** localStorage key owning the list of direct add-on doors on this device. */
export const DIRECT_KEY = 'scenix.addons.direct';

/** How long a manifest fetch may take before we call it refused. */
export const PROBE_TIMEOUT_MS = 8000;

const MANIFEST_SUFFIX = '/manifest.json';

/**
 * Turn whatever a person typed into a full manifest URL.
 * Accepts http(s) bases with or without the suffix (both Stremio conventions);
 * refuses anything else so the screen can say why out loud. Returns null on
 * refusal instead of throwing.
 */
export function normalizeAddonUrl(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!/^https?:\/\/\S+$/i.test(text)) return null;
  let u;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  // Strip trailing slashes first: "https://x.dev/" must not become "...//manifest.json".
  let href = u.toString().replace(/\/+$/, '');
  const bare = new URL(href);
  if (!/\.json$/i.test(bare.pathname) && !bare.pathname.endsWith(MANIFEST_SUFFIX)) {
    // An origin-only base carries pathname "/", which must be REPLACED, not appended to:
    // appending yields "//manifest.json" and every strict host answers that with a 404.
    bare.pathname = bare.pathname === '/' ? MANIFEST_SUFFIX : bare.pathname + MANIFEST_SUFFIX;
    href = bare.toString();
  }
  return href;
}

/**
 * The stable identity of a door: origin plus path without the manifest suffix.
 * Used for de-duplication and row keys so two spellings of the same base
 * ("https://x.dev" and "https://x.dev/manifest.json") are one entry.
 */
export function baseUrlOf(manifestUrl) {
  try {
    const u = new URL(manifestUrl);
    let p = u.pathname;
    if (p.endsWith(MANIFEST_SUFFIX)) p = p.slice(0, -MANIFEST_SUFFIX.length);
    if (p.endsWith('/')) p = p.slice(0, -1);
    return u.origin + (p === '' ? '/' : p);
  } catch {
    return String(manifestUrl);
  }
}

/** Read the saved doors; corrupt or foreign shapes drop out silently. */
export function readDirect() {
  try {
    const raw = localStorage.getItem(DIRECT_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((e) => e && typeof e.url === 'string' && /^https?:\/\//i.test(e.url))
      .map((e) => ({ url: e.url, addedAt: Number(e.addedAt) || 0 }));
  } catch {
    return [];
  }
}

/** Save the doors; private-mode storage failures stay inside this device. */
export function saveDirect(list) {
  try {
    localStorage.setItem(DIRECT_KEY, JSON.stringify(list));
  } catch {
    // Storage refused (private window): the session keeps its list in memory.
  }
}

/**
 * Fetch and sanitize one manifest. Never throws: every failure comes back as
 * {status:'fail', reason} phrased for a human, because this shell's rule is
 * that diagnostics answer honestly instead of crashing politely.
 */
export async function probeManifest(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return { status: 'fail', reason: `HTTP ${res.status}` };
    let data;
    try {
      data = await res.json();
    } catch {
      return { status: 'fail', reason: 'answer was not JSON' };
    }
    if (!data || typeof data.id !== 'string' || typeof data.name !== 'string') {
      return { status: 'fail', reason: 'manifest had no id/name' };
    }
    return {
      status: 'ok',
      manifest: {
        id: data.id,
        name: data.name,
        version: typeof data.version === 'string' ? data.version : '',
        description: typeof data.description === 'string' ? data.description : '',
        types: Array.isArray(data.types) ? data.types.filter((t) => typeof t === 'string') : [],
        resources: Array.isArray(data.resources)
          ? data.resources.map((r) => (r && typeof r.name === 'string' ? r.name : null)).filter(Boolean)
          : [],
      },
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { status: 'fail', reason: `timed out after ${Math.round(PROBE_TIMEOUT_MS / 1000)}s` };
    }
    return { status: 'fail', reason: (err && err.message) || 'network refused' };
  } finally {
    clearTimeout(timer);
  }
}