/* ==========================================================================
   packages/shell-web/screens/profile-manage.js - wave 9, p81 manage.js parity.

   One row per profile: name, kind badge, language chips, the kids lock and
   the PIN. Changes go through a mock keypad modal - the current number is
   asked at the moment the protected control is touched, then saved to storage
   so edits survive reloads (r298). The rows are fixture-seeded on first run;
   after that this store owns all mutations.
   ========================================================================== */

import { MIN_PIN_LEN, MAX_PIN_LEN, validPin } from '../../core/pin-rule.js';

const LANG_NAMES = { en: 'English', hi: 'Hindi' };

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '??';
  return (words[0][0] + (words[1] ? words[1][0] : '')).toUpperCase();
}

function button(label, act, variant) {
  const b = document.createElement('sc-button');
  b.setAttribute('label', label);
  if (variant) b.setAttribute('variant', variant);
  b.dataset.act = act;
  return b;
}

export async function renderProfileManage(ctx) {
  const root = document.createElement('div');
  root.className = 'sc-pmanage';

  const titleRow = el('div', 'sc-pmanage__title-row');
  titleRow.append(document.createElement('sc-brand'));
  titleRow.append(el('h1', 'sc-pmanage__title', 'Manage profiles'));
  root.append(titleRow);
  /* r298: note text updated to reflect persistence - rows now survive reloads. */
  root.append(el('p', 'sc-pmanage__note', 'Kind, languages and the PIN live on these rows. A locked profile asks for its number before anything changes. Changes stay saved in this browser.'));

  const list = el('div', 'sc-pmanage__list');
  root.append(list);

  const modal = document.createElement('sc-modal');
  root.append(modal);

  /* r298: one reusable confirm modal for destructive actions (remove profile).
     Same sc-modal system as the keypad - focus trap and Escape come free. */
  const confirmModal = document.createElement('sc-modal');
  root.append(confirmModal);

  /** Ask before a destructive action. Resolves true only on explicit confirm. */
  function askConfirm(title, text, okLabel) {
    return new Promise((resolve) => {
      const body = el('div', 'sc-pmanage__confirm-body');
      body.append(el('p', '', text));
      const footer = el('div', 'sc-pmanage__actions');
      const cancelBtn = button('Cancel', 'cancel', 'ghost');
      const okBtn = button(okLabel, 'ok', 'danger');
      cancelBtn.addEventListener('sc-press', () => { confirmModal.close(); resolve(false); });
      okBtn.addEventListener('sc-press', () => { confirmModal.close(); resolve(true); });
      footer.append(cancelBtn, okBtn);
      confirmModal.open({ title, body, footer, onClose: () => resolve(false) });
    });
  }

  /* The keypad: current number first when a PIN is on, then new, then repeat.
     Backing out at any step writes nothing - no half-made change. */
  function openKeypad(p) {
    let step = p.pinSet ? 'current' : 'new';
    let firstNew = '';
    let entry = '';

    const wrap = el('div', 'sc-keypad');
    const prompt = el('p', 'sc-keypad__prompt', '');
    const display = el('div', 'sc-keypad__display');
    const dots = [];
    for (let i = 0; i < MAX_PIN_LEN; i++) {
      const d = el('span', 'sc-keypad__dot');
      d.dataset.on = '0';
      dots.push(d);
      display.append(d);
    }
    const err = el('p', 'sc-keypad__err', '');
    err.hidden = true;

    function render() {
      prompt.textContent =
        step === 'current' ? `Enter the PIN on ${p.name}.`
        : step === 'new' ? `Enter a new PIN (${MIN_PIN_LEN} to ${MAX_PIN_LEN} digits).`
        : 'Repeat the number.';
      dots.forEach((d, i) => {
        d.dataset.on = i < entry.length ? '1' : '0';
      });
    }
    function fail(text) {
      err.textContent = text;
      err.hidden = false;
      entry = '';
      render();
    }

    function key(label) {
      const b = el('button', 'sc-keypad__key', label);
      b.type = 'button';
      b.dataset.act = `key:${label}`;
      b.addEventListener('click', () => {
        err.hidden = true;
        if (label === 'Clear') {
          entry = '';
          render();
          return;
        }
        if (entry.length >= MAX_PIN_LEN) return;
        entry += label;
        render();
      });
      return b;
    }

    /* r298: Submit button added for flexible-length validation - users press this when done typing. */
    const goBtn = el('button', 'sc-keypad__key sc-keypad__go', 'Go');
    goBtn.type = 'button';
    goBtn.dataset.act = 'go';
    goBtn.addEventListener('click', () => {
      err.hidden = true;
      
      if (!validPin(entry)) {
        fail(`Enter ${MIN_PIN_LEN} to ${MAX_PIN_LEN} digits.`);
        return;
      }
      
      const done = entry;
      entry = '';
      
      if (step === 'current') {
        if (!ctx.source.verifyProfilePin(p.id, done)) {
          fail('That number is not on this profile.');
          return;
        }
        firstNew = null;
        step = 'new';
        render();
      } else if (step === 'new') {
        firstNew = done;
        step = 'confirm';
        render();
      } else {
        if (done !== firstNew) {
          step = 'new';
          fail('The two numbers did not match.');
          return;
        }
        
        const res = ctx.source.setProfilePin(p.id, done);
        modal.close();
        if (!res.ok) {
          ctx.toast('PIN not changed', res.error, 'warn');
          return paint();
        }
        
        ctx.toast('PIN changed', `${p.name} now answers to the new number.`, 'match');
        return paint();
      }
    });

    const grid = el('div', 'sc-keypad__grid');
    for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) grid.append(key(d));
    grid.append(key('Clear'));
    grid.append(key('0'));
    grid.append(goBtn); /* r298: Go button added for explicit submission. */
    wrap.append(prompt, display, err, grid);
    /* r267: render once at open so the instruction line and dot state exist
       before the first keypress. render() used to run only inside the key
       handlers, so a freshly opened keypad sat silent above an empty prompt. */
    render();
    modal.open({ title: p.pinSet ? 'Change PIN' : 'Set a PIN', body: wrap });
  }

  async function paint() {
    const profiles = await ctx.source.getProfiles();
    list.replaceChildren();
    for (const p of profiles) {
      const row = el('div', 'sc-pmanage__row');
      row.dataset.profile = p.id;

      const avatar = el('div', 'sc-pmanage__avatar', initials(p.name));
      avatar.style.background = p.swatch;
      row.append(avatar);

      const main = el('div', 'sc-pmanage__main');
      const nameRow = el('div', 'sc-pmanage__namerow');
      nameRow.append(el('span', 'sc-pmanage__name', p.name));
      nameRow.append(el('span', `sc-pmanage__badge sc-pmanage__badge--kind${p.kids ? ' sc-pmanage__badge--kids' : ''}`, p.kids ? 'Kids' : 'Adult'));
      if (ctx.profile && ctx.profile.id === p.id) {
        nameRow.append(el('span', 'sc-pmanage__badge sc-pmanage__badge--inuse', 'In use now'));
      }
      main.append(nameRow);
      const langs = el('div', 'sc-pmanage__langs');
      for (const l of p.languages) langs.append(el('span', 'sc-pmanage__lang', LANG_NAMES[l] || l));
      main.append(langs);
      main.append(el('span', 'sc-pmanage__pin', p.pinSet ? 'PIN on' : 'no PIN'));
      row.append(main);

      const actions = el('div', 'sc-pmanage__actions');
      const kidsChip = document.createElement('sc-chip');
      kidsChip.setAttribute('label', 'Kids mode');
      kidsChip.setAttribute('value', `kids:${p.id}`);
      if (p.kids) kidsChip.setAttribute('pressed', '');
      kidsChip.addEventListener('sc-toggle', (e) => {
        const res = ctx.source.updateProfile(p.id, { kids: e.detail.pressed });
        if (!res.ok) {
          ctx.toast('Change refused', res.error, 'warn');
          paint();
          return;
        }
        ctx.toast(
          res.profile.kids ? 'Kids mode on' : 'Kids mode off',
          res.profile.kids
            ? `${res.profile.name} wears the kids face now - the shelf stays kid-safe.`
            : `${res.profile.name} is an adult profile now.`,
          'neutral',
        );
        paint();
      });
      const pinBtn = button('Change PIN', 'pin', 'line');
      pinBtn.addEventListener('sc-press', () => openKeypad(p));
      
      /* r298: Remove profile added to actions row; confirmation via the shared
         sc-modal so focus handling matches the rest of the app. */
      const removeBtn = button('Remove', 'remove', 'ghost');
      removeBtn.dataset.act = `remove:${p.id}`;
      removeBtn.addEventListener('sc-press', async () => {
        const confirmed = await askConfirm(
          `Remove ${p.name}?`,
          `${p.name} leaves the gate and every shelf filter with it. This cannot be undone.`,
          'Remove',
        );
        if (!confirmed) return;

        const res = ctx.source.removeProfile(p.id);
        if (!res.ok) {
          ctx.toast('Cannot remove', res.error, 'warn');
          paint();
          return;
        }

        /* r298: removing the active profile must not leave a ghost shelf -
           drop back to the gate so the next tap picks a real row. */
        if (ctx.profile && ctx.profile.id === p.id) {
          ctx.profile = null;
          try { localStorage.removeItem('scenix.profile'); } catch { /* private mode */ }
        }

        ctx.toast(`${p.name} removed`, '', 'match');
        paint();
      });
      
      actions.append(kidsChip, pinBtn, removeBtn);
      row.append(actions);

      list.append(row);
    }
  }

  await paint();

  const footRow = el('div', 'sc-pmanage__foot');
  const addBtn = button('Add profile', 'add', 'line');
  addBtn.addEventListener('sc-press', () => ctx.navigate('#/add'));
  
  /* r298: Done button added to close the manage screen. The gate lives at #/home
     (renderHome shows it when ctx.profile is null), so Done always returns there. */
  const doneBtn = button('Done', 'done', 'ghost');
  doneBtn.addEventListener('sc-press', () => {
    ctx.navigate('#/home');
  });
  
  footRow.append(addBtn, doneBtn);
  root.append(footRow);

  return root;
}

export default renderProfileManage;
