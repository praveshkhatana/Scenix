/* ==========================================================================
   packages/shell-web/hub-port.js - the HubPort implementation. The Scenix
   hub is optional: this module probes for it, and when it is absent the
   shell says so in exactly one place - the badge string below. Nothing else
   degrades: the source, themes and player keep working exactly as before.

   Probe: GET http://127.0.0.1:8901/health with a 1200ms timeout.
   Override: ?hub=<url> probes that url instead; ?hub=off skips the probe.
   ========================================================================== */

const HUB_URL_DEFAULT = 'http://127.0.0.1:8901/health';
const PROBE_TIMEOUT_MS = 1200;

/** The exact badge text. One string, one owner, rendered verbatim. */
export const HUB_BADGE = 'hub benefits off - standalone mode';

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
      badge: present ? '' : HUB_BADGE,
      note,
    };
  }

  return { probe, status };
}

export default createHubPort;