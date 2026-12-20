/**
 * js/play-wait.js — the play-route wait cover, owned whole so the router only schedules it.
 *
 * A player navigation that outlives PLAY_WAIT_MS has earned the viewer's patience account: the module
 * graph, a hub mid-storm, or both can keep the real screen off the stage for tens of seconds while the
 * outgoing screen sits frozen behind it — or, on a deep link, an empty stage shows nothing at all. The
 * router owns what is on stage during a render, so the cover is installed by mount() and by nobody
 * else: one owner, keyed by render token, retired by every exit path of every later mount. Healthy
 * renders finish inside the threshold and never see it, so the smooth old-screen-to-player hand-over
 * stays untouched.
 *
 * Everything the cover touches arrives as an injected dependency (element factory, stage, chrome flags,
 * clock, timers) exactly like the stall watchdog does, which is why hub/test/play-wait.mjs can drive
 * install/retire against a fake stage and a moved clock instead of a live page.
 */

export const PLAY_WAIT_MS = 400;

/* deps: { el, stage(), markWatching(), getNav(), setRailVisible(v), now?, schedule?(fn,ms), later?(fn,ms) } */
export function createPlayWaitCover(deps) {
  const el = deps.el;
  const now = deps.now || (() => Date.now());
  const schedule = deps.schedule || ((fn, ms) => setInterval(fn, ms));
  const later = deps.later || ((fn, ms) => setTimeout(fn, ms));
  const waits = new Map();

  function install(token) {
    const secs = el('span', {});
    const line = el('div', { class: 'ply-wait-line' },
      el('span', { text: 'Opening the player' }), secs);
    line.setAttribute('role', 'status');
    const node = el('div', { class: 'ply-wait' },
      el('div', { class: 'ply-wait-row' }, el('i', { class: 'ply-wait-spin' }), line));
    const started = now();
    const tick = () => {
      const past = Math.floor((now() - started) / 1000);
      secs.textContent = past >= 1 ? ' ' + past + 's' : '';
    };
    tick();
    const timer = schedule(tick, 1000);
    deps.stage().appendChild(node);
    deps.markWatching();
    const nav = deps.getNav();
    if (nav) nav.style.display = 'none';
    deps.setRailVisible(false);
    waits.set(token, { node, timer });
    return node;
  }

  /* Retire covers older than the winning render. A successful mount takes uptoToken inclusive (its own
     cover dies under the real screen); an aborted mount takes it exclusive (the newer attempt still owns
     its own cover until it finishes or aborts in turn). */
  function retire(uptoToken, inclusive) {
    for (const [tok, w] of Array.from(waits.entries())) {
      const stale = inclusive ? tok <= uptoToken : tok < uptoToken;
      if (!stale) continue;
      waits.delete(tok);
      clearInterval(w.timer);
      w.node.classList.add('ply-wait-out');
      later(() => { if (w.node.parentNode) w.node.parentNode.removeChild(w.node); }, 170);
    }
  }

  return { install, retire };
}
