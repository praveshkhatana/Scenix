/* ==========================================================================
   packages/shell-web/hub-port.js - the HubPort implementation. The Scenix
   hub is optional: this module probes for it, and when it is absent the
   shell says so in exactly one place - the badge string below. Nothing else
   degrades: the source, themes and player keep working exactly as before.

   Probe: GET /healthz on the page's OWN origin with a 3000ms timeout. The hub
   serves /healthz at the root (port 8788) and the box watchdog curls that same
   path, so a shell served by the hub probes the hub that served it - no
   hardcoded localhost that lies on every other machine. On a plain dev server
   the path 404s and the badge stays honestly standalone.
   Override: ?hub=<url> probes that url instead; ?hub=off skips the probe.
   ========================================================================== */

/* Same-origin by construction: the probe answers for whoever served the shell. */
const HUB_URL_DEFAULT = '/healthz';
/* 3000ms, not 1200ms: under a hub load spike (addon fetch bursts) a tight
   timeout aborted a healthy probe and painted a false "off" badge - an
   honest-diagnostics violation. If the hub is truly down the off badge
   arriving 3s late is acceptable; a false "on" never happens either way. */
const PROBE_TIMEOUT_MS = 3000;
/* A cold hub can spend tens of seconds on its first /healthz build (cache-warm
    upstream answers), far past the probe budget above. One bounded re-probe on a
    miss turns that cold window into a late flip instead of a permanent lie: the
    shell still says standalone for the first paint, then corrects itself through
    the sc-hub-status channel the badge and shelf already listen to.
    r324 root-fix: the ONE-SHOT retry left a second class of lie unfixed - a hub
    that sleeps longer than the single retry (restart windows, churn-loop stalls,
    measured past 60s on the box) stayed "off - standalone mode" on screen and on
    the badge forever, because the only other probe is the next screen render and
    an idle viewer triggers none. The one-shot becomes a bounded ladder: spaced
    asks while the answer stays absent, stopped the instant present flips true,
    exhausted for good after the last rung (~70s of seeking). A genuinely dead hub
    still costs a handful of requests and then silence - the bound is preserved,
    only its shape grew to cover the window a restart actually takes. Every rung
    announces through the same one truth channel; screens keep owning their own
    render-time probes, so navigation remains the fast path and this ladder is
    the safety net for hands that never move. */
const REPROBE_LADDER_MS = [6000, 18000, 45000];

/** The exact badge texts. One string per state, one owner, rendered verbatim. */
export const HUB_BADGE = 'hub benefits off - standalone mode';
export const HUB_BADGE_ON = 'hub benefits on';

export function createHubPort() {
  const params = new URLSearchParams(location.search);
  const override = params.get('hub');

  let present = false;
  let note = 'not probed yet';
  /* r324: rung index into REPROBE_LADDER_MS; -1 means the ladder is spent or
     was never armed. One owner, one counter - screens never see any of this. */
  let reprobeRung = -1;
  let reprobeTimer = 0;

  async function probeOnce() {
    if (override === 'off') {
      present = false;
      note = 'hub probe skipped (?hub=off)';
      return status();
    }
    const url = override || HUB_URL_DEFAULT;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(timer);
      present = res.ok;
      note = res.ok ? 'hub responded healthy' : `hub responded ${res.status}`;
    } catch {
      present = false;
      note = 'no hub reachable - standalone mode';
    }
    return status();
  }

  async function probe() {
    const st = await probeOnce();
    /* Every probe announces: screens probe on their own render, so without this
       the nav badge could sit at "off" while a live shelf was already painted -
       one truth channel, every state change on it, badge and shelf follow. */
    document.dispatchEvent(new CustomEvent('sc-hub-status', { detail: st }));
    clearTimeout(reprobeTimer);
    if (st.present || override === 'off') {
      /* Truth found (or asked not to look): the ladder has nothing left to seek. */
      reprobeRung = -1;
    } else if (reprobeRung < 0) {
      reprobeRung = 0;
    }
    if (reprobeRung >= 0) {
      const delay = REPROBE_LADDER_MS[reprobeRung];
      reprobeRung += 1;
      reprobeTimer = setTimeout(() => {
        probeOnce().then((late) => {
          if (late.present) {
            /* The flip is the announcement worth making: app.js re-renders home
               on it and the badge follows, no reload owed. Misses stay quiet on
               the channel - the next rung simply walks; a spent ladder is silent
               forever, which is what the dead-hub case always deserved. */
            reprobeRung = -1;
            document.dispatchEvent(new CustomEvent('sc-hub-status', { detail: late }));
          } else if (reprobeRung < REPROBE_LADDER_MS.length) {
            /* Still asleep: walk the next rung. */
            const nextDelay = REPROBE_LADDER_MS[reprobeRung];
            reprobeRung += 1;
            reprobeTimer = setTimeout(() => {
              /* Chained through probe() so any newer real probe (a navigation)
                 cancels this stale rung via its clearTimeout. */
              probe().catch(() => { /* probe() itself resolves; belt for schedulers */ });
            }, nextDelay);
          } else {
            reprobeRung = -1;
          }
        });
      }, delay);
    }
    return st;
  }

  function status() {
    return {
      present,
      badge: present ? HUB_BADGE_ON : HUB_BADGE,
      note,
    };
  }

  /* Wave 12: endpoint GETs for the hub-backed mode. Same origin, or the
     ?hub= override origin; each call carries its own timeout. Any refusal -
     401, 403, 404, timeout, bad JSON - resolves null: the screen falls back
     to the mock shelf and says so on one honest line. Admin-locked paths
     are never called from here. */
  /* The probe base: '' means same-origin, the ?hub= override otherwise.
     streamUrl() needs the same base to turn a relative hub path absolute.
     The override is a PROBE url (it may carry a path, e.g. /healthz); the
     request base is its ORIGIN only, or endpoint paths would stack onto the
     probe path (…/healthz/app/v1/play -> 404). Unparseable override falls
     back to same-origin rather than sending requests to a broken base. */
  function base() {
    if (!override) return '';
    try {
      return new URL(override).origin;
    } catch {
      return '';
    }
  }

  /* init carries method/headers/body for the few POST endpoints (wave 13
     playback); GET callers pass nothing and keep the old shape. */
  async function request(path, timeoutMs = 3000, init = null) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(base() + path, {
        signal: ctrl.signal,
        cache: 'no-store',
        ...(init || {}),
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  /* Wave 13: the copy POST needs the status code, not just null. The hub
     answers a cross-origin copy request with 403 (correct CSRF hygiene: the
     Origin header is not the hub's own), and the player must say WHICH door
     closed instead of painting a mock-miss lie. requestFull returns
     {status, data}; status 0 means the fetch never answered. */
  async function requestFull(path, timeoutMs = 3000, init = null) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(base() + path, {
        signal: ctrl.signal,
        cache: 'no-store',
        ...(init || {}),
      });
      clearTimeout(timer);
      if (!res.ok) return { status: res.status, data: null };
      return { status: res.status, data: await res.json().catch(() => null) };
    } catch {
      return { status: 0, data: null };
    }
  }

  /* r232 OWNER RULING: the hub's admin session lives HERE, in the transport.
     One module holds the capability token, its expiry and the origin it was
     minted for; every request and every mutation defers to it instead of
     carrying a parallel copy of the credential. v1 precedent (hub/web/js/api.js
     L34-111): an in-memory token, an expiry stamp, and the header attached only
     while the target origin matches the one the token was minted against - a
     capability for one hub must never leak to another by accident. The session
     is deliberately NOT persisted: reload means prove again, exactly like v1. */
  const ADMIN_HEADER = 'x-scenix-admin-session';
  let adminToken = null;
  let adminExpires = 0;
  let adminOrigin = '';

  function adminActive() {
    if (!adminToken) return false;
    if (adminExpires && adminExpires <= Date.now()) return false;
    return true;
  }

  /* Merge the capability into whatever headers the caller brought. Absent or
     expired sessions add nothing, so unlocked shells stay byte-identical. */
  function withAdminHeaders(init) {
    if (!adminActive() || adminOrigin !== base()) return init;
    const merged = { ...(init || {}) };
    merged.headers = { ...((init && init.headers) || {}), [ADMIN_HEADER]: adminToken };
    return merged;
  }

  /* Mint the capability: POST the PIN, keep the token the hub hands back. The
     response fields mirror the v1 contract (adminSession, adminSessionExpiresAt);
     a 200 without a token is reported, not swallowed, because a silently
     dead session would look identical to a locked hub everywhere downstream. */
  async function unlock(pin) {
    const res = await requestFull('/app/v1/settings/unlock', 6000, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const data = res.data;
    if (res.status !== 200 || !data || data.ok === false) {
      let message = 'The hub would not check the Settings PIN.';
      if (res.status === 401 || res.status === 403) message = 'That Settings PIN is not right.';
      else if (res.status === 429) message = 'Too many attempts - wait a moment and try again.';
      return { ok: false, code: res.status, message };
    }
    const token = typeof data.adminSession === 'string' ? data.adminSession.trim() : '';
    if (!token) {
      return { ok: false, code: res.status, message: 'The hub opened but sent no session token.' };
    }
    const raw = Number(data.adminSessionExpiresAt);
    let expires = 0;
    if (Number.isFinite(raw) && raw > 0) expires = raw > 1e12 ? raw : raw * 1000;
    adminToken = token;
    adminExpires = expires;
    adminOrigin = base();
    return { ok: true, code: res.status, message: '', expiresAt: expires || null };
  }

  function adminSnapshot() {
    return { active: adminActive(), expiresAt: adminExpires || null };
  }

  function clearAdminSession() {
    adminToken = null;
    adminExpires = 0;
    adminOrigin = '';
  }

  /* request()/requestFull() gain the header through withAdminHeaders so every
     future protected endpoint inherits the session without knowing it exists. */
  const origRequest = request;
  const origRequestFull = requestFull;
  request = async function (path, timeoutMs, init) {
    return origRequest.call(null, path, timeoutMs, withAdminHeaders(init));
  };
  requestFull = async function (path, timeoutMs, init) {
    return origRequestFull.call(null, path, timeoutMs, withAdminHeaders(init));
  };

  return {
    probe,
    status,
    request,
    requestFull,
    base,
    unlock,
    adminSnapshot,
    clearAdminSession,
  };
}

export default createHubPort;
