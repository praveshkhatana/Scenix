/* ---- r304: text scale - one owner for the user's readability multiplier ----
   v1 kept this under Appearance > Readability ("The size of every word and
   control on this browser."). It is DEVICE-LOCAL: unlike profile prefs it
   never travels with a profile, so it gets its own storage key exactly like
   household-lock.js does. This module owns parsing, clamping-to-choices,
   persistence failure and the notify fan-out; screens import it instead of
   touching localStorage directly.
   Stored as a plain JSON number so an old value survives schema drift; any
   stray blob snaps to the nearest offered choice rather than rendering a
   percentage the row could not name back. */
const KEY = 'scenix.textScale';
const CHOICES = [1, 1.15, 1.3, 1.5];
const subs = new Set();

function coerce(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  let best = CHOICES[0];
  let bd = Infinity;
  for (const c of CHOICES) {
    const d = Math.abs(c - n);
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return 1;
    const hit = coerce(JSON.parse(raw));
    return hit === null ? 1 : hit;
  } catch {
    /* private mode or a corrupt blob: default tier, never throws */
    return 1;
  }
}

function write(v) {
  const val = coerce(v);
  const prev = read();
  try {
    localStorage.setItem(KEY, JSON.stringify(val));
  } catch {
    /* session-only: the in-memory listeners still see the new value */
  }
  if (val !== prev) {
    for (const fn of [...subs]) {
      try { fn(val); } catch { /* one bad listener must not mute the rest */ }
    }
  }
  return val;
}

function onChange(fn) {
  if (typeof fn === 'function') subs.add(fn);
  return () => subs.delete(fn);
}

function labelOf(v) {
  return `${Math.round(Number(v) * 100)}%`;
}

export const api = { CHOICES, read, write, onChange, labelOf };
export default api;
