/* ==========================================================================
   packages/shell-web/boot-curtain.js - the r280 borrow of dx.bi's intro laws.

   dx.bi ships a four-second scored film over every start; Scenix carries the
   LAWS, not the film, so this module owns them in one place:
     1. the parse-time #sc-boot plate plays a choreographed brand beat at mount
        instead of sitting static (dx.bi: smooth while the app loads);
     2. it never retires before a minimum dwell, so a warm cache cannot swallow
        the beat, yet it never waits past the first painted route needlessly;
     3. Esc / Enter / pointerdown collapse both waits (dx.bi skips its film on
        those exact inputs);
     4. offers raised while the plate covers the stage queue behind it and drain
        once it retires (dx.bi: offer X after the intro, never on top of it);
      5. everything degrades: no WAAPI means the r179 static plate behaviour,
         reduced motion means straight to gone (motion.js owns that flag).
      6. a person can turn the whole intro off in Settings (r282); when off the
         plate leaves at arm with no beat and every offer rides the instant
         path, exactly like reduced motion but chosen rather than detected.

   Every environment fact arrives through deps so a plain node process can run
   the whole law set as a behaviour test (the dxbi tools/*.mjs habit): the page
   wires deps to document/window/performance/setTimeout, the test wires them to
   stubs and presses its own keys.
   ========================================================================== */

export function createBootCurtain(deps) {
  const D = deps;
  const state = { t0: 0, retired: false, skipped: false, queue: [], cleanups: [], dwellTimer: 0 };

  const note = (ev, extra) => { if (D.onEvent) D.onEvent(ev, extra); };

  /* Law 1 + 5: the beat is additive. Any frame that refuses to play leaves its
     node exactly where the static plate shipped it. */
  function playBeat(splash) {
    if (!splash || !D.canAnimate || D.reduced()) return;
    note('choreo-play');
    const move = (el, frames, opts) => {
      if (!el) return;
      try { D.animate(el, frames, Object.assign({ fill: 'backwards', easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }, opts)); }
      catch { /* a frame that will not play simply stays put */ }
    };
    move(splash.querySelector('.sc-boot__mark'),
      [{ transform: 'scale(0.5)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }],
      { duration: 320 });
    move(splash.querySelector('.sc-boot__word'),
      [{ opacity: 0, letterSpacing: '0.5em' }, { opacity: 1, letterSpacing: '0.32em' }],
      { duration: 420, delay: 80 });
    move(splash.querySelector('.sc-boot__hint'),
      [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 300, delay: 260 });
    /* Ambient hold: on a cold boot the plate covers a multi-second module load
       after the beat lands; a slow breath keeps that hold alive instead of
       dead air (dx.bi keeps its film playing through exactly this stretch). */
    move(splash.querySelector('.sc-boot__mark'),
      [{ transform: 'scale(1)' }, { transform: 'scale(1.05)' }],
      { duration: 900, delay: 500, direction: 'alternate', iterations: Infinity });
  }

  /* Law 3: the three skip inputs dx.bi documents, wired to whichever hosts the
     caller names; every listener is recorded so retirement takes them back. */
  function watchSkip(splash, keyHost) {
    if (!splash || !keyHost) return;
    const skip = () => { state.skipped = true; note('skip-input'); retire(); };
    const onKey = (e) => { if (e.key === 'Escape' || e.key === 'Enter') skip(); };
    keyHost.addEventListener('keydown', onKey);
    splash.addEventListener('pointerdown', skip);
    state.cleanups.push(
      () => keyHost.removeEventListener('keydown', onKey),
      () => splash.removeEventListener('pointerdown', skip));
    note('skip-armed');
  }

  /* Law 4: one choke point for every offer raised during the open. */
  function toast(item) {
    if (state.retired) { D.pushToast(item); note('toast-instant', { title: item.title }); }
    else { state.queue.push(item); note('toast-queued', { title: item.title }); }
  }

  function retire() {
    if (state.retired) return;
    const finish = () => {
      if (state.retired) return;
      state.retired = true;
      note('retire-finish', { skipped: state.skipped });
      D.cancel(state.dwellTimer);
      state.dwellTimer = 0;
      for (const off of state.cleanups.splice(0)) off();
      const splash = D.getSplash();
      if (!splash) { state.queue.length = 0; return; }
      if (D.reduced()) {
        splash.remove();
      } else {
        const fade = splash.animate(
          [{ opacity: 1 }, { opacity: 0 }],
          { duration: state.skipped ? 160 : 240, fill: 'forwards' });
        if (fade && typeof fade.then === 'function') fade.then(() => splash.remove());
        else if (fade) fade.onfinish = () => splash.remove();
      }
      for (const item of state.queue.splice(0)) { D.pushToast(item); note('toast-drained', { title: item.title }); }
    };
    const waited = D.now() - state.t0;
    const remaining = Math.max(0, D.minDwellMs - waited);
    if (state.skipped || remaining <= 0 || D.reduced()) {
      note('retire-now', { remaining: Math.round(remaining) });
      finish();
    } else {
      note('retire-scheduled', { remaining: Math.round(remaining) });
      state.dwellTimer = D.schedule(finish, remaining);
    }
  }

  function arm(splash, keyHost) {
    state.t0 = D.now();
    note('curtain-arm');
    /* r282: the pref arrives as an environment fact beside reduced(). Off means
       the plate must not play at all - it leaves at once and retire() later is
       a no-op, so offers raised during boot never queue behind a dead plate. */
    if (D.enabled && !D.enabled()) {
      const gone = splash || D.getSplash();
      if (gone) gone.remove();
      state.retired = true;
      note('curtain-off');
      return;
    }
    playBeat(splash);
    watchSkip(splash, keyHost);
  }

  return { arm, toast, retire, state };
}
