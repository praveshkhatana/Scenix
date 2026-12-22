/* ==========================================================================
   packages/shell-web/household-lock.js - the ONE owner of the Settings PIN.

   r226 user ruling: users never reach Add-ons directly - the directory lives
   behind Settings, and the household gets one proper PIN to guard it. The v1
   app is the precedent this module ports: hub/web/js/adminlock.js plus the
   Android SettingsActivity gate kept a 4-to-8 digit household PIN ("Use 4 to
   8 digits for the Settings PIN"), asked again at the gate on every visit,
   with a per-session unlock flag so one proof opens many doors.

   Split of ownership, written down once: localStorage holds the durable half
   ({ pin, enabled }) under key scenix.settings.lock; THIS module holds the
   session half (sessionUnlocked) in memory, which resets on every boot like
   v1's adminUnlocked. Screens and app.js defer to these exports; nobody else
   reads or writes the storage key, and nobody keeps a second copy of the
   digit rule.
   ========================================================================== */

const KEY = 'scenix.settings.lock';
const DIGITS = /^\d{4,8}$/;

/** The v1 digit rule verbatim: 4 to 8 digits, nothing else. */
export function validPin(pin) {
  return typeof pin === 'string' && DIGITS.test(pin);
}

/** Read the durable half. A corrupt entry degrades to "no lock", never throws. */
function readState() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { pin: null, enabled: false };
    const parsed = JSON.parse(raw);
    const pin = typeof parsed.pin === 'string' && DIGITS.test(parsed.pin) ? parsed.pin : null;
    return { pin, enabled: pin != null && !!parsed.enabled };
  } catch {
    return { pin: null, enabled: false };
  }
}

function writeState(next) {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* private mode: the lock lives for this page only, honestly degraded */
  }
}

let sessionUnlocked = false;
const listeners = new Set();

function notify() {
  for (const cb of [...listeners]) {
    try {
      cb(api.snapshot());
    } catch {
      /* a broken listener must not strand the others */
    }
  }
}

/** { pin, enabled, sessionUnlocked }: the whole truth in one object. */
function snapshot() {
  return { ...readState(), sessionUnlocked };
}

/** True when a guard is armed AND this boot has not proved it yet. */
function isLockedNow() {
  const s = readState();
  return s.enabled && s.pin != null && !sessionUnlocked;
}

/** One successful proof opens every guarded door until the next boot. */
function markSessionUnlocked() {
  sessionUnlocked = true;
  notify();
}

/** Store (or replace) the PIN. Rejects anything outside the v1 digit rule. */
function setPin(pin) {
  if (!validPin(pin)) throw new Error('Use 4 to 8 digits for the Settings PIN');
  const next = { ...readState(), pin, enabled: true };
  writeState(next);
  notify();
  return next;
}

/** Remove the PIN entirely: the guard goes dark and the session flag resets. */
function clearPin() {
  writeState({ pin: null, enabled: false });
  sessionUnlocked = false;
  notify();
}

/** Flip the enable half. Enabling without a stored PIN stays inert - callers
 *  create the PIN first (the Settings row does exactly that). */
function setEnabled(on) {
  const next = { ...readState(), enabled: !!on };
  writeState(next);
  notify();
  return next;
}

/** Subscribe to any lock change. Returns the unsubscribe function. */
function onChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export const api = {
  validPin,
  snapshot,
  isLockedNow,
  markSessionUnlocked,
  setPin,
  clearPin,
  setEnabled,
  onChange,
};

export default api;
