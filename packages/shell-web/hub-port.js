/* ==========================================================================
   packages/shell-web/hub-port.js - the HubPort implementation. The Scenix
   hub is optional: this module probes for it, and when it is absent the
   shell says so in exactly one place - the badge string below. Nothing else
   degrades: the source, themes and player keep working exactly as before.

   Probe: GET /healthz on the page's OWN origin with a 1200ms timeout. The hub
   serves /healthz at the root (port 8788) and the box watchdog curls that same
   path, so a shell served by the hub probes the hub that served it - no
   hardcoded localhost that lies on every other machine. On a plain dev server
   the path 404s and the badge stays honestly standalone.
   Override: ?hub=<url> probes that url instead; ?hub=off skips the probe.
   ========================================================================== */

/* Same-origin by construction: the probe answers for whoever served the shell. */
const HUB_URL_DEFAULT = '/healthz';
const PROBE_TIMEOUT_MS = 1200;

/** The exact badge texts. One string per state, one owner, rendered verbatim. */
export const HUB_BADGE = 'hub benefits off - standalone mode';
export const HUB_BADGE_ON = 'hub benefits on';

export function createHubPort() {
  const params = new URLSearchParams(location.search);
  const override = params.get('hub');

  let present = false;
  let note = 'not probed yet';

  async function probe() {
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

  function status() {
    return {
      present,
      badge: present ? HUB_BADGE_ON : HUB_BADGE,
      note,
    };
  }

  return { probe, status };
}

export default createHubPort;