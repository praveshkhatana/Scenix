/* ==========================================================================
   packages/shell-web/intro-pref.js - the r283 parse-time intro gate.

   The r280 plate is static markup painted at parse time; the r282 pref could
   only act once app.js modules finished loading, so an off profile still
   flashed the plate for the whole module graph on a cold cache. This classic
   script runs inside <head>, reads the stored prefs ONCE before first paint,
   and flips data-intro-off on <html>; shell.css turns that attribute into
   display:none for #sc-boot, so the off door never shows the plate at all.

   Deliberately a classic IIFE, not a module: type="module" defers until after
   parsing, which is exactly the window this file exists to close. It also has
   no imports - every environment fact it needs (localStorage, documentElement)
   is global from the first parser tick.

   Ownership note (one source of truth law): app.js PREFS_KEY owns the persisted
   object and its writer path; this file is a READ-ONLY mirror of one field with
   the same opt-out semantics (only an explicit false silences the intro). The
   key literal is mirrored on purpose because a classic script cannot import
   the ESM owner before load; both sides carry this comment so drift is loud.
   Post-load decisions keep consulting loadPrefs() through the curtain dep, so
   this mirror can only ever make the FIRST FRAME honest, never change logic.
   ========================================================================== */
(function () {
  var KEY = 'scenix.prefs'; /* mirror of app.js PREFS_KEY - readers never write */
  var off = false;
  try {
    var raw = window.localStorage.getItem(KEY);
    if (raw) {
      var prefs = JSON.parse(raw);
      if (prefs && prefs.introAnimation === false) off = true;
    }
  } catch (e) {
    /* private mode, quota or corrupt JSON: fall through to the default-on door */
  }
  if (off) document.documentElement.setAttribute('data-intro-off', '');
})();
