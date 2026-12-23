/* ==========================================================================
   packages/shell-web/screens/profile-manage.js - wave 9, p81 manage.js parity.

   One row per profile: name, kind badge, language chips, the kids lock and
   the PIN. PIN changes go through a mock keypad modal - the current number
   is asked at the moment the protected control is touched, and the sheet
   repaints from the fixture answer, so it can never show a change that did
   not happen. The rows are the fixture rows; nothing here persists past the
   page load beyond what the shell already keeps in this browser.
   ========================================================================== */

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
  root.append(el('p', 'sc-pmanage__note', 'Kind, languages and the PIN live on these rows. A locked profile asks for its number before anything changes.'));

  const list = el('div', 'sc-pmanage__list');
  root.append(list);

  const modal = document.createElement('sc-modal');
  root.append(modal);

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
    for (let i = 0; i < 4; i++) {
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
        : step === 'new' ? 'Enter a new four-digit PIN.'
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
        if (entry.length >= 4) return;
        entry += label;
        render();
        if (entry.length !== 4) return;
        const done = entry;
        entry = '';
        if (step === 'current') {
          if (!ctx.source.verifyProfilePin(p.id, done)) {
            fail('That number is not on this profile.');
            return;
          }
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
            return;
          }
          ctx.toast('PIN changed', `${p.name} now answers to the new number.`, 'match');
          paint();
        }
      });
      return b;
    }

    const grid = el('div', 'sc-keypad__grid');
    for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) grid.append(key(d));
    grid.append(key('Clear'));
    grid.append(key('0'));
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
      actions.append(kidsChip, pinBtn);
      row.append(actions);

      list.append(row);
    }
  }

  await paint();

  const footRow = el('div', 'sc-pmanage__foot');
  const addBtn = button('Add profile', 'add', 'line');
  addBtn.addEventListener('sc-press', () => ctx.navigate('#/add'));
  footRow.append(addBtn);
  root.append(footRow);

  return root;
}

export default renderProfileManage;
