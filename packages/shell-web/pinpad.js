/* ==========================================================================
   packages/shell-web/pinpad.js - the household PIN pad modal.

   r226: the Settings PIN needs a door to walk through. This ports the v1 web
   pad (hub/web/js/app.js askPin, L574-770 plus its .mbox.pin chrome): a dot
   field over a 3x4 keypad, Cancel beside Confirm, and the shake-on-wrong
   reflex carried into shell.css. Two moods like v1 - verify checks an entry
   against a stored answer, set collects one from scratch.

   Ownership: household-lock.js owns the digits and the storage; this file owns
   only the dialog. Motion decisions stay in motion.js (popIn for the entrance,
   CSS keyframes for the shake); no timeline is born here.

   Resolves true/false for verify, the digit string or false for set; a cancel
   always resolves false so callers can branch on one value.
   ========================================================================== */

import { icon } from './icons.js';
import { popIn } from './motion.js';
import lock from './household-lock.js';
/* r298: boundaries come from core/pin-rule.js so this pad, the household lock
   and the profile store never disagree on where the range stops. */
import { MIN_PIN_LEN as MIN_LEN, MAX_PIN_LEN as MAX_LEN } from '../core/pin-rule.js';

/**
 * Open the pad. opts: { mode: 'verify'|'set', title, sub, check(entry),
 * wrongMsg, okLabel, hint }. check may return true, false, or an error string.
 * r328: hint is optional caller context (e.g. a first-meet number disclosure);
 * it joins the sub sentence instead of birthing a second paragraph style, so
 * this file stays the one owner of what the pad states above the dots.
 * @returns {Promise<boolean|string>} resolved above; false on cancel/Esc.
 */
export function openPinpad(opts = {}) {
  const mode = opts.mode === 'set' ? 'set' : 'verify';
  /* r232: the hub session PIN cannot be checked locally - only the server knows
     it - so verify checks may now be async. The pad stays open while the POST
     flies, the OK button reports the flight, and a refusal shakes the panel in
     place instead of closing the dialog and toasting after the fact. Sync
     checks keep behaving exactly as before; this only widens the contract. */
  const doneLabel = opts.okLabel || (mode === 'set' ? 'Save PIN' : 'Unlock');
  return new Promise((resolve) => {
    let entry = '';
    let settled = false;

    const wrap = document.createElement('div');
    wrap.className = 'sc-pinwrap';
    const panel = document.createElement('div');
    panel.className = 'sc-pin__panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.tabIndex = -1;

    const head = document.createElement('div');
    head.className = 'sc-pin__head';
    const glyph = document.createElement('span');
    glyph.className = 'sc-pin__glyph';
    glyph.append(icon('lock', 22));
    const titles = document.createElement('div');
    const h2 = document.createElement('h2');
    h2.textContent = opts.title || (mode === 'set' ? 'Choose a Settings PIN' : 'Settings PIN');
    const sub = document.createElement('p');
    sub.className = 'sc-pin__sub';
    const baseSub =
      opts.sub ||
      (mode === 'set'
        ? `Use ${MIN_LEN} to ${MAX_LEN} digits for the Settings PIN.`
        : 'One PIN for the household.');
    sub.textContent = opts.hint ? `${baseSub} ${opts.hint}` : baseSub;
    titles.append(h2, sub);
    head.append(glyph, titles);

    /* Dot field: every slot visible, filled slots lit. The count is honest -
       it shows how much room the rule leaves, not just what was typed. */
    const dots = document.createElement('div');
    dots.className = 'sc-pin__dots';
    const dotEls = [];
    for (let i = 0; i < MAX_LEN; i++) {
      const d = document.createElement('span');
      d.className = 'sc-pin__dot';
      dots.append(d);
      dotEls.push(d);
    }

    const err = document.createElement('p');
    err.className = 'sc-pin__err';
    err.hidden = true;
    err.setAttribute('role', 'status');

    /* Keypad: nine digits, then clear / zero / backspace. Plain buttons with
       the house key styling (shell.css) - the pad is its own idiom, not a row
       of sc-buttons fighting for focus order. */
    const keys = document.createElement('div');
    keys.className = 'sc-pin__keys';
    const keyOrder = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'back'];
    const keyEls = [];
    for (const k of keyOrder) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sc-pin__key';
      if (k === 'clear') {
        b.textContent = 'C';
        b.setAttribute('aria-label', 'Clear all digits');
      } else if (k === 'back') {
        b.append(icon('back', 20));
        b.setAttribute('aria-label', 'Delete last digit');
      } else {
        b.textContent = k;
      }
      b.addEventListener('click', () => press(k));
      keys.append(b);
      keyEls.push(b);
    }

    const foot = document.createElement('div');
    foot.className = 'sc-pin__foot';
    const cancelBtn = document.createElement('sc-button');
    cancelBtn.setAttribute('label', 'Cancel');
    cancelBtn.setAttribute('variant', 'ghost');
    cancelBtn.addEventListener('sc-press', () => settle(false));
    const okBtn = document.createElement('sc-button');
    okBtn.setAttribute('label', opts.okLabel || (mode === 'set' ? 'Save PIN' : 'Unlock'));
    okBtn.setAttribute('disabled', '');
    okBtn.addEventListener('sc-press', () => confirmEntry());
    foot.append(cancelBtn, okBtn);

    panel.append(head, dots, err, keys, foot);
    wrap.append(panel);

    function paint() {
      dotEls.forEach((d, i) => d.classList.toggle('is-filled', i < entry.length));
      okBtn.toggleAttribute('disabled', entry.length < MIN_LEN);
    }
    function showErr(msg) {
      err.textContent = msg;
      err.hidden = false;
      /* Re-arm the shake even on a second wrong answer mid-flight. */
      panel.classList.remove('is-wrong');
      void panel.offsetWidth;
      panel.classList.add('is-wrong');
    }
    function clearErr() {
      err.hidden = true;
      panel.classList.remove('is-wrong');
    }
    function press(k) {
      clearErr();
      if (k === 'clear') {
        entry = '';
      } else if (k === 'back') {
        entry = entry.slice(0, -1);
      } else {
        if (entry.length >= MAX_LEN) {
          showErr(`That is already ${MAX_LEN} digits - the rule stops here.`);
          return;
        }
        entry += k;
      }
      paint();
    }
    function confirmEntry() {
      if (entry.length < MIN_LEN) return;
      if (mode === 'set') {
        if (!lock.validPin(entry)) {
          showErr(`Use ${MIN_LEN} to ${MAX_LEN} digits for the Settings PIN.`);
          return;
        }
        settle(entry);
        return;
      }
      const res = typeof opts.check === 'function' ? opts.check(entry) : true;
      if (res && typeof res.then === 'function') {
        /* Async verify in flight: hold the pad, then land inside it. */
        okBtn.toggleAttribute('disabled', true);
        okBtn.setAttribute('label', 'Checking...');
        res.then(
          (out) => applyCheck(out),
          () => applyCheck(opts.wrongMsg || 'The hub would not answer.'),
        );
        return;
      }
      applyCheck(res);
    }
    function applyCheck(res) {
      okBtn.toggleAttribute('disabled', entry.length < MIN_LEN);
      okBtn.setAttribute('label', doneLabel);
      if (settled) return;
      if (res === true) settle(true);
      else showErr(typeof res === 'string' && res ? res : opts.wrongMsg || 'That Settings PIN is not right.');
    }
    function settle(val) {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      resolve(val);
    }
    function onKey(e) {
      if (e.key >= '0' && e.key <= '9') {
        press(e.key);
        e.preventDefault();
      } else if (e.key === 'Backspace') {
        press('back');
        e.preventDefault();
      } else if (e.key === 'Escape') {
        settle(false);
      } else if (e.key === 'Enter') {
        confirmEntry();
        e.preventDefault();
      }
    }

    wrap.addEventListener('mousedown', (e) => {
      if (e.target === wrap) settle(false);
    });
    document.addEventListener('keydown', onKey, true);

    document.body.append(wrap);
    paint();
    popIn(panel);
    panel.focus({ preventScroll: true });
  });
}

/** Verify against the stored household PIN; true when this boot may pass. */
export async function askHouseholdPin(ctx, reasonText) {
  const stored = lock.snapshot().pin;
  const ok = await openPinpad({
    mode: 'verify',
    title: 'Settings PIN',
    sub: reasonText || 'One PIN for the household.',
    check: (d) => d === stored,
  });
  if (ok) lock.markSessionUnlocked();
  return Boolean(ok);
}

export default { openPinpad, askHouseholdPin };
