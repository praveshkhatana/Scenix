/* ==========================================================================
   packages/core/pin-rule.js - the one owner of the PIN digit rule.

   r298: every PIN surface in Scenix agreed on 4-to-8 digits but wrote its own
   copy of the check. This module names the concept once: MIN_PIN_LEN,
   MAX_PIN_LEN, validPin(). Pinpads, profile stores and future settings locks
   all defer here instead of re-declaring constants locally.
   ========================================================================== */

export const MIN_PIN_LEN = 4;
export const MAX_PIN_LEN = 8;

const PIN_RE = new RegExp(`^[0-9]{${MIN_PIN_LEN},${MAX_PIN_LEN}}$`);

/** A valid PIN is a string of MIN..MAX digits (no symbols, no spaces). */
export function validPin(pin) {
  return typeof pin === 'string' && PIN_RE.test(pin);
}