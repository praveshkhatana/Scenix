/* ==========================================================================
   packages/shell-web/screens/profile-add.js - wave 9, p81 add.js parity.

   The draft object is the single source for the tile, the pills and the
   create request, so the preview cannot disagree with what is sent. The
   avatar picker is a local deterministic set - no network, no face fetch.
   Backing out before Create writes nothing: no half-made person.
   ========================================================================== */

/* Local deterministic avatar set: the same swatches the gate tiles use,
   plus one neutral grey. No image is fetched anywhere on this screen. */
const AVATARS = ['#8de2a0', '#7aa7ff', '#ffd60a', '#9aa0a6'];
const LANGS = [
  ['en', 'English'],
  ['hi', 'Hindi'],
];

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

export async function renderProfileAdd(ctx) {
  const draft = { name: '', swatch: AVATARS[1], kids: false, languages: ['en'] };

  const root = document.createElement('div');
  root.className = 'sc-padd';

  const titleRow = el('div', 'sc-padd__title-row');
  titleRow.append(document.createElement('sc-brand'));
  titleRow.append(el('h1', 'sc-padd__title', 'Add a profile'));
  root.append(titleRow);
  root.append(el('p', 'sc-padd__note', 'The tile is the person being made - name, face and kind change on it as you choose. Nothing here touches a network.'));

  const cols = el('div', 'sc-padd__cols');

  /* ---- live preview ---- */
  const previewCol = el('div', 'sc-padd__preview');
  const tile = el('div', 'sc-padd__tile');
  const initialsEl = el('span', 'sc-padd__initials', '??');
  const kindBadge = el('span', 'sc-padd__kindbadge', 'Adult');
  tile.append(initialsEl, kindBadge);
  const previewName = el('p', 'sc-padd__preview-name', 'No name yet');
  previewCol.append(tile, previewName);
  cols.append(previewCol);

  function paintPreview() {
    tile.style.background = draft.swatch;
    initialsEl.textContent = initials(draft.name);
    kindBadge.textContent = draft.kids ? 'Kids' : 'Adult';
    kindBadge.className = `sc-padd__kindbadge${draft.kids ? ' sc-padd__kindbadge--kids' : ''}`;
    previewName.textContent = draft.name.trim() || 'No name yet';
  }

  /* ---- form ---- */
  const form = el('div', 'sc-padd__form');

  const nameField = el('div', 'sc-field');
  const nameLabel = el('label', 'sc-field__label', 'Name');
  const nameInput = document.createElement('input');
  nameInput.className = 'sc-field__input';
  nameInput.type = 'text';
  nameInput.placeholder = 'Who is this?';
  nameInput.spellcheck = false;
  nameInput.addEventListener('input', () => {
    draft.name = nameInput.value;
    paintPreview();
  });
  nameField.append(nameLabel, nameInput);
  form.append(nameField);

  const swatchField = el('div', 'sc-field');
  swatchField.append(el('span', 'sc-field__label', 'Face'));
  const swatchRow = el('div', 'sc-padd__swatches');
  const swatchBtns = AVATARS.map((color) => {
    const b = el('button', 'sc-padd__swatch');
    b.type = 'button';
    b.style.background = color;
    b.setAttribute('aria-label', `Face colour ${color}`);
    b.setAttribute('aria-pressed', color === draft.swatch ? 'true' : 'false');
    b.addEventListener('click', () => {
      draft.swatch = color;
      for (const other of swatchBtns) {
        other.setAttribute('aria-pressed', other === b ? 'true' : 'false');
      }
      paintPreview();
    });
    swatchRow.append(b);
    return b;
  });
  swatchField.append(swatchRow);
  form.append(swatchField);

  const kindField = el('div', 'sc-field');
  kindField.append(el('span', 'sc-field__label', 'Kind'));
  const kindRow = el('div', 'sc-padd__kinds');
  const kindBtns = [
    ['adult', 'Adult'],
    ['kids', 'Kids'],
  ].map(([kind, label]) => {
    const b = el('button', 'sc-padd__kind', label);
    b.type = 'button';
    b.dataset.kind = kind;
    b.setAttribute('aria-pressed', (kind === 'kids') === draft.kids ? 'true' : 'false');
    b.addEventListener('click', () => {
      draft.kids = kind === 'kids';
      for (const other of kindBtns) {
        other.setAttribute('aria-pressed', other === b ? 'true' : 'false');
      }
      paintPreview();
    });
    kindRow.append(b);
    return b;
  });
  kindField.append(kindRow);
  form.append(kindField);

  const langField = el('div', 'sc-field');
  langField.append(el('span', 'sc-field__label', 'Languages'));
  const langRow = el('div', 'sc-padd__langs');
  for (const [code, label] of LANGS) {
    const chip = document.createElement('sc-chip');
    chip.setAttribute('label', label);
    chip.setAttribute('value', code);
    if (draft.languages.includes(code)) chip.setAttribute('pressed', '');
    chip.addEventListener('sc-toggle', (e) => {
      const code2 = e.detail.value;
      if (e.detail.pressed) {
        if (!draft.languages.includes(code2)) draft.languages.push(code2);
      } else {
        draft.languages = draft.languages.filter((l) => l !== code2);
      }
    });
    langRow.append(chip);
  }
  langField.append(langRow);
  form.append(langField);

  const err = el('p', 'sc-padd__err', '');
  err.hidden = true;
  form.append(err);

  const createRow = el('div', 'sc-padd__actions');
  const create = document.createElement('sc-button');
  create.setAttribute('label', 'Create profile');
  create.dataset.act = 'create';
  create.addEventListener('sc-press', () => {
    const res = ctx.source.addProfile(draft);
    if (!res.ok) {
      err.textContent = res.error;
      err.hidden = false;
      return;
    }
    err.hidden = true;
    ctx.toast('Profile created', `${res.profile.name} is on the shelf - the gate shows the new face.`, 'match');
    ctx.navigate('#/manage');
  });
  createRow.append(create);
  form.append(createRow);

  cols.append(form);
  root.append(cols);

  paintPreview();
  return root;
}

export default renderProfileAdd;