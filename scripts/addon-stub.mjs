/*
 * hub/core/addons.js already answers four questions about every source: whether the hub finds it answering,
 * what the author baked into its address, what changing that address would let it answer, and what other
 * sources an installed one publishes. The web Sources pane renders all four, but the HTTP half of that
 * contract (`GET /app/v1/addons/shelf`, `GET+POST /app/v1/addons/:id/configure`, `GET /app/v1/addons/discover`)
 * arrives with the stream hand-off, so a browser probe run before then would measure an empty pane and call
 * it a pass.
 *
 * These fixtures carry the payload shapes that file returns, attached to the sources this hub actually has
 * installed - a harness never invents a source the hub does not have. They are installed as the first script
 * of every page, answering only those four paths; when the routes are mounted nothing is stubbed at all and
 * the same assertions read the hub's own answers. Every probe prints which of the two it measured.
 */
export const FIX_TOKEN = 'ScenixProbeKeySq8Kd9mZlP';

/** Fallback identities for a hub that reports no sources at all. */
export const FIX_ADDONS = [
  { id: 'cinemeta', name: 'Cinemeta', native: false },
  { id: 'torrentio', name: 'Torrentio', native: false },
];

async function listSources(base) {
  try {
    const body = await (await fetch(`${base}/app/v1/addons`)).json();
    const listed = Array.isArray(body && body.addons) ? body.addons : [];
    return listed.length ? listed : FIX_ADDONS;
  } catch { return FIX_ADDONS; }
}

/** shaped by shelfReport(): state, how long the host has been left alone, and how old the held answers are */
function shelfRows(sources) {
  return sources.map((a, i) => ({
    id: String(a.id), name: a.name || String(a.id), host: a.host || String(a.id),
    enabled: a.enabled !== false, native: !!a.native,
    state: i === 0 ? 'answering' : (i === 1 ? 'refusing' : 'unreachable'),
    quietMs: i === 1 ? 240000 : 0,
    cachedAnswers: Math.max(1, 42 - i * 9), cachedStreamAnswers: 3,
    oldestAnswerMin: Math.max(5, 140 - i * 12), freshestAnswerMin: 6 + i * 4, streamTtlMin: 60,
  }));
}

/** shaped by discoverAddons(): listings installed sources publish, each explicitly unreviewed */
function discoverRows(sources) {
  return [{
    id: 'scenix-probe-neighbor', name: 'Discovered Neighbor', version: '1.2.0',
    description: 'A shelf somebody else keeps.', manifestUrl: 'http://127.0.0.1:8407/configured/manifest.json',
    reviewed: false, discoveredFrom: String((sources[0] || FIX_ADDONS[0]).id), types: ['movie'],
  }];
}

/*
 * Runs inside the page. It wraps window.fetch for exactly the four add-on paths and leaves every other
 * request - the document, fonts, posters, the rest of the API - to the hub. CDP's Fetch domain was the first
 * attempt: its paused requests hung the page (a fulfilled response is not accepted by every build), which
 * reads as a screen that failed to build rather than as a harness problem.
 */
function scenixAddonFixtures(FIX) {
  const json = (payload, status) => new Response(JSON.stringify(payload), {
    status: status || 200, headers: { 'content-type': 'application/json' },
  });
  const configure = (id, reveal) => {
    const row = FIX.shelf.find((s) => s.id === id) || FIX.shelf[0] || {};
    return {
      id: row.id, name: row.name, host: row.host, enabled: row.enabled !== false, native: !!row.native,
      configurable: true,
      configPage: `http://127.0.0.1:8407/${reveal ? 'debrid=real-debrid:' + FIX.token : 'debrid=***'}/manifest.json/configure`,
      options: [reveal ? 'debrid=real-debrid:' + FIX.token : 'debrid=***'],
      secretsHidden: !reveal, idPrefixes: ['imdb:', 'tmdb:'], resources: ['catalog', 'meta'], lastError: null,
    };
  };
  const real = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    let path = '';
    let search = '';
    try {
      const u = new URL(url, window.location.href);
      path = u.pathname; search = u.search || '';
    } catch { path = String(url); }
    const method = String((init && init.method) || (typeof input === 'object' && input && input.method) || 'GET').toUpperCase();
    /* Same wrappers hub/index.js answers with, so a fixture run and a live-hub run exercise the same client. */
    if (/\/addons\/shelf$/.test(path)) return Promise.resolve(json({ shelf: FIX.shelf }));
    if (/\/addons\/discover$/.test(path)) return Promise.resolve(json({ addons: FIX.discover, curated: false }));
    const conf = path.match(/\/addons\/([^/]+)\/configure$/);
    if (conf) {
      if (method === 'POST') {
        let config = '';
        try { config = String(JSON.parse((init && init.body) || '{}').config || ''); } catch { /* read as empty */ }
        const asked = decodeURIComponent(conf[1]);
        const row = (FIX.shelf || []).find((r) => String(r.id) === asked);
        if (row && row.native) {
          return Promise.resolve(json({
            ok: false, status: 400, error: 'this source is built in; it has options, not an address',
          }, 400));
        }
        if (!config || /broken/i.test(config)) {
          return Promise.resolve(json({
            ok: false, status: 422, error: 'those options do not answer as an add-on manifest',
          }, 422));
        }
        return Promise.resolve(json({
          ok: true, changed: true,
          capabilities: { before: ['catalog', 'meta'], after: ['catalog', 'meta', 'stream'] },
          addon: configure(decodeURIComponent(conf[1]), true),
        }));
      }
      return Promise.resolve(json({ addon: configure(decodeURIComponent(conf[1]), /[?&]reveal=1/.test(search)) }));
    }
    return real(input, init);
  };
}

/** True when the hub answers a path with anything other than "not found" - including a 401 that proves it exists. */
export async function routeLive(base, pathname) {
  try { return (await fetch(`${base}${pathname}`)).status !== 404; } catch { return false; }
}

/**
 * Install the fixtures in a CDP page: call after Page.enable and before the first navigation. Returns whether
 * stubbing is active, so a green run always says whether it measured live routes or these payloads.
 */
export async function installAddonFixtures(send, base) {
  /* A hub that mounts the routes is the product path, so it wins by default. SCENIX_ADDON_FIXTURES=force puts the
     fixtures over the top of it anyway, which is how a run can still assert what a masked key looks like on a hub
     whose installed sources happen to carry none. */
  const forced = /^(1|force|yes)$/i.test(String(process.env.SCENIX_ADDON_FIXTURES || ''));
  if (!forced && await routeLive(base, '/app/v1/addons/shelf') && await routeLive(base, '/app/v1/addons/discover')) return false;
  const sources = await listSources(base);
  const fix = { shelf: shelfRows(sources), discover: discoverRows(sources), token: FIX_TOKEN };
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + scenixAddonFixtures.toString() + ')(' + JSON.stringify(fix) + ');',
  });
  return true;
}

/**
 * A test hub left holding a Settings PIN changes what the hub grants before a browser has proved the number -
 * `capabilities.addonAdmin` comes back empty until it has - which is the household-lock half of the contract
 * rather than anything these probes measure. Prove the fixture PIN and switch the lock off, so a rerun starts
 * where a fresh data directory does. A hub whose PIN is something else is left exactly as found, and the
 * probes answer its number pad instead.
 */
export async function clearTestLock(base, pin = process.env.SCENIX_SETTINGS_PIN || '2468') {
  let session = '';
  const post = (path, body) => fetch(base + path, {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, session ? { 'x-scenix-admin-session': session } : {}),
    body: JSON.stringify(body),
  });
  try {
    const now = await (await fetch(`${base}/app/v1/settings`)).json().catch(() => null);
    const lock = (now && now.settings && now.settings.lock) || {};
    if (!lock.enabled && !lock.pinSet) return 'none';
    let r = await post('/app/v1/settings/lock', { enabled: false, pinCurrent: pin, pin: null });
    if (r.status === 403) {
      const up = await (await post('/app/v1/settings/unlock', { pin })).json().catch(() => null);
      if (up && up.adminSession) {
        session = up.adminSession;
        r = await post('/app/v1/settings/lock', { enabled: false, pin: null });
      }
    }
    return r.ok ? 'cleared' : `refused (${r.status})`;
  } catch { return 'unreachable'; }
}
