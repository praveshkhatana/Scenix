/* ==========================================================================
   packages/shell-web/screens/settings.js - composition only.

   Profile gate, theme packs (tokens only, geometry never changes - U3), hub
   honesty, the addon config form rendered from the manifest (normalizeConfig
   owns the checkbox on/absent semantics), and the diagnostics line.
   ========================================================================== */
import { normalizeConfig } from '../../sdk/addon-sdk.js';
import { MODE_LINE_HUB, MODE_LINE_MOCK } from '../hub-source.js';

function section(headText, noteText) {
  const el = document.createElement('section');
  el.className = 'sc-settings__section';
  const h2 = document.createElement('h2');
  h2.className = 'sc-settings__head';
  h2.textContent = headText;
  el.append(h2);
  let note = null;
  if (noteText) {
    note = document.createElement('p');
    note.className = 'sc-settings__note';
    note.textContent = noteText;
    el.append(note);
  }
  return { el, note };
}

export async function renderSettings(ctx) {
  const root = document.createElement('div');
  root.className = 'sc-settings';
  /* Wave 12: the diagnostics mode line; the hub re-probe below updates it. */
  let modeLineEl = null;

  /* One lockup per screen (W7): the mark beside the title, never a second
     wordmark. */
  const titleRow = document.createElement('div');
  titleRow.className = 'sc-settings__title-row';
  const mark = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-settings__title';
  title.textContent = 'Settings';
  titleRow.append(mark, title);
  root.append(titleRow);

  /* Two deliberate columns so the wide layout never strands a dead half. */
  const colA = document.createElement('div');
  colA.className = 'sc-settings__col';
  const colB = document.createElement('div');
  colB.className = 'sc-settings__col';

  /* ---- profile ---- */
  const profile = section(
    'Profile',
    "History belongs to a profile. Switching clears the shelf - Scenix never carries one profile's titles into another view.",
  );
  const who = document.createElement('p');
  who.className = 'sc-settings__note';
  who.textContent = ctx.profile
    ? `Current profile: ${ctx.profile.name}${ctx.profile.kids ? ' (kids)' : ''}.`
    : 'No profile selected - the gate will ask on Home.';
  const switchBtn = document.createElement('sc-button');
  switchBtn.setAttribute('label', 'Switch profile');
  switchBtn.setAttribute('variant', 'line');
  switchBtn.addEventListener('sc-press', () => {
    ctx.profile = null;
    try { localStorage.removeItem('scenix.profile'); } catch { /* private mode */ }
    ctx.navigate('#/home');
  });
  /* Wave 9: the manage and add screens live behind these two links - the
     profile card is where a household goes to edit a person, not to switch. */
  const manageBtn = document.createElement('sc-button');
  manageBtn.setAttribute('label', 'Manage profiles');
  manageBtn.setAttribute('variant', 'line');
  manageBtn.addEventListener('sc-press', () => ctx.navigate('#/manage'));
  const addBtn = document.createElement('sc-button');
  addBtn.setAttribute('label', 'Add profile');
  addBtn.setAttribute('variant', 'line');
  addBtn.addEventListener('sc-press', () => ctx.navigate('#/add'));
  const profileRow = document.createElement('div');
  profileRow.className = 'sc-settings__row';
  profileRow.append(who, switchBtn, manageBtn, addBtn);
  profile.el.append(profileRow);
  colA.append(profile.el);

  /* ---- theme packs ---- */
  const themeSec = section(
    'Theme pack',
    'Packs repaint tokens only. Geometry is identical across all five - U3 holds by construction.',
  );
  const packs = await ctx.theme.list();
  for (const p of packs) {
    let dotBg = 'var(--surface3)';
    let dotRing = 'var(--line)';
    try {
      const pack = await ctx.theme.get(p.id);
      const c = (pack.tokens && pack.tokens.color) || {};
      if (c.bg) dotBg = c.bg;
      if (c.brand) dotRing = c.brand;
    } catch {
      /* a pack that cannot load simply shows a neutral dot */
    }
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'sc-theme-row';
    row.dataset.pack = p.id;
    row.dataset.active = ctx.currentPack === p.id ? '1' : '0';
    const dot = document.createElement('span');
    dot.className = 'sc-theme-row__dot';
    dot.style.background = dotBg;
    dot.style.border = `1px solid ${dotRing}`;
    const name = document.createElement('span');
    name.className = 'sc-theme-row__name';
    name.textContent = p.name;
    const packLabel = document.createElement('span');
    packLabel.className = 'sc-theme-row__pack';
    packLabel.textContent = p.id;
    row.append(dot, name, packLabel);
    row.addEventListener('click', async () => {
      const res = await ctx.theme.apply(p.id);
      if (res.ok) {
        ctx.currentPack = p.id;
        for (const r of themeSec.el.querySelectorAll('.sc-theme-row')) {
          r.dataset.active = r.dataset.pack === p.id ? '1' : '0';
        }
        ctx.toast('Theme applied', `${p.name} - tokens repainted, geometry unchanged.`, 'match');
      } else {
        ctx.toast('Pack refused', res.errors.join('; '), 'warn');
      }
    });
    themeSec.el.append(row);
  }
  colA.append(themeSec.el);

  /* ---- playback defaults (wave 8): the selects seed the player ---- */
  const playSec = section(
    'Playback',
    "These defaults seed the player's selects every time a title re-seats. They live in this browser only.",
  );
  const LANGS = [
    { value: 'en', label: 'English' },
    { value: 'hi', label: 'Hindi' },
  ];
  function prefRow(labelText, current, options, onPick) {
    const row = document.createElement('div');
    row.className = 'sc-settings__row';
    const label = document.createElement('span');
    label.className = 'sc-field__label';
    label.textContent = labelText;
    const sel = document.createElement('select');
    sel.className = 'sc-field__select';
    for (const o of options) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      if (current === o.value) opt.selected = true;
      sel.append(opt);
    }
    sel.addEventListener('change', () => onPick(sel.value));
    row.append(label, sel);
    return row;
  }
  playSec.el.append(prefRow('Default audio lang', ctx.prefs.audioLang, LANGS, (v) => {
    ctx.savePrefs({ audioLang: v });
    ctx.toast('Preference saved', `Default audio: ${LANGS.find((l) => l.value === v).label}.`, 'match');
  }));
  playSec.el.append(prefRow('Default subtitle lang', ctx.prefs.subLang, [{ value: 'off', label: 'Off' }, ...LANGS], (v) => {
    ctx.savePrefs({ subLang: v });
    ctx.toast('Preference saved', `Default subtitles: ${v === 'off' ? 'Off' : LANGS.find((l) => l.value === v).label}.`, 'match');
  }));
  /* autoplay-next rides the chip: the design kit's own note says chips carry
     settings toggles where a checkbox would be too heavy. */
  const autoRow = document.createElement('div');
  autoRow.className = 'sc-settings__row';
  const autoChip = document.createElement('sc-chip');
  autoChip.setAttribute('label', 'Autoplay next episode');
  autoChip.setAttribute('value', 'autoplay-next');
  if (ctx.prefs.autoplayNext) autoChip.setAttribute('pressed', '');
  autoChip.addEventListener('sc-toggle', (e) => {
    ctx.savePrefs({ autoplayNext: e.detail.pressed });
    ctx.toast(
      'Preference saved',
      e.detail.pressed
        ? 'Autoplay-next on - the player re-seats the next episode at the end.'
        : 'Autoplay-next off - the player holds at the end.',
      'match',
    );
  });
  autoRow.append(autoChip);
  playSec.el.append(autoRow);
  colA.append(playSec.el);

  /* ---- hub ---- */
  const status = ctx.hub.status();
  const hubSec = section(
    'Hub',
    status.present ? 'Hub reachable - benefits are on.' : `${status.badge} ${status.note || ''}`.trim(),
  );
  const hubRow = document.createElement('div');
  hubRow.className = 'sc-settings__row';
  const reprobe = document.createElement('sc-button');
  reprobe.setAttribute('label', 'Probe again');
  reprobe.setAttribute('variant', 'line');
  reprobe.addEventListener('sc-press', async () => {
    const st = await ctx.hub.probe();
    hubSec.note.textContent = st.present
      ? 'Hub reachable - benefits are on.'
      : `${st.badge} ${st.note || ''}`.trim();
    if (modeLineEl) modeLineEl.textContent = st.present ? MODE_LINE_HUB : MODE_LINE_MOCK;
    /* probe() announces on sc-hub-status itself - the badge and shelf follow
       without this screen repeating the broadcast. */
    ctx.toast('Hub probe done', st.present ? 'The hub answered.' : st.badge, st.present ? 'match' : 'neutral');
  });
  hubRow.append(reprobe);
  hubSec.el.append(hubRow);
  colB.append(hubSec.el);

  /* ---- addon config (rendered from the manifest, never hardcoded) ---- */
  const manifest = ctx.source.getAddonManifest();
  const addonSec = section(manifest.name, manifest.description);
  const current = ctx.addon.config;
  const fields = {};
  for (const c of manifest.config) {
    const field = document.createElement('div');
    field.className = 'sc-field';
    if (c.type === 'checkbox') {
      const wrap = document.createElement('label');
      wrap.className = 'sc-field__check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!current[c.key];
      const span = document.createElement('span');
      span.className = 'sc-field__label';
      span.textContent = c.label;
      wrap.append(input, span);
      field.append(wrap);
      fields[c.key] = () => input.checked;
    } else {
      const label = document.createElement('label');
      label.className = 'sc-field__label';
      label.textContent = c.label;
      let input;
      if (c.type === 'select') {
        input = document.createElement('select');
        input.className = 'sc-field__select';
        for (const o of c.options) {
          const opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.label;
          if (current[c.key] === o.value) opt.selected = true;
          input.append(opt);
        }
      } else {
        input = document.createElement('input');
        input.className = 'sc-field__input';
        input.type = c.type === 'number' ? 'number' : 'text';
        if (c.type === 'number') {
          input.min = String(c.min);
          input.max = String(c.max);
        }
        input.value = String(current[c.key] != null ? current[c.key] : c.default);
      }
      field.append(label, input);
      fields[c.key] = () => (c.type === 'number' ? Number(input.value) : input.value);
    }
    if (c.hint) {
      const hint = document.createElement('p');
      hint.className = 'sc-field__hint';
      hint.textContent = c.hint;
      field.append(hint);
    }
    addonSec.el.append(field);
  }
  const saveRow = document.createElement('div');
  saveRow.className = 'sc-settings__row';
  const save = document.createElement('sc-button');
  save.setAttribute('label', 'Save config');
  save.addEventListener('sc-press', () => {
    const values = {};
    for (const [key, get] of Object.entries(fields)) values[key] = get();
    const next = normalizeConfig(manifest, values);
    ctx.addon.setConfig(next);
    const keys = Object.keys(next);
    ctx.toast(
      'Config saved',
      `Keys present: ${keys.length ? keys.join(', ') : 'none'} - an unchecked checkbox is omitted, never stored as false.`,
      'match',
    );
  });
  saveRow.append(save);
  /* Wave 9: the shelf itself - installed list, directory, discover and the
     URL add - lives on its own screen; this card links into it. */
  const sourcesBtn = document.createElement('sc-button');
  sourcesBtn.setAttribute('label', 'Manage sources');
  sourcesBtn.setAttribute('variant', 'line');
  sourcesBtn.addEventListener('sc-press', () => ctx.navigate('#/sources'));
  const sourcesRow = document.createElement('div');
  sourcesRow.className = 'sc-settings__row';
  sourcesRow.append(sourcesBtn);
  addonSec.el.append(saveRow, sourcesRow);
  colB.append(addonSec.el);

  /* ---- storage (wave 8): the mock cache clear ---- */
  const storageSec = section(
    'Storage',
    'The mock cache holds no files - clearing it resets the mock progress facts, so the continue shelf and resume points come back empty.',
  );
  const clearBtn = document.createElement('sc-button');
  clearBtn.setAttribute('label', 'Clear cache');
  clearBtn.setAttribute('variant', 'line');
  clearBtn.addEventListener('sc-press', () => {
    ctx.source.clearCache();
    ctx.toast('Cache cleared', 'Mock progress reset - continue shelf and resume points are empty.', 'match');
  });
  storageSec.el.append(clearBtn);
  colB.append(storageSec.el);

  /* ---- about: one honest version line ---- */
  const aboutSec = section('About', null);
  const verLine = document.createElement('p');
  verLine.className = 'sc-settings__note';
  verLine.textContent =
    'Scenix shell v2 - wave 13 build (0.13.0). Dual-mode source: hub-backed when the hub answers on this network, mock fixture otherwise. Hub-backed mode plays real copies in the player.';
  aboutSec.el.append(verLine);
  colB.append(aboutSec.el);

  /* ---- diagnostics ---- */
  const names = ctx.registry.list().map((e) => `${e.name} (${e.slot.join('+')})`).join(', ');
  const diagSec = section(
    'Diagnostics',
    'Facts come from the mock fixture, or from the hub on this network when it answers - the mode line below says which is live right now.',
  );
  const diagRow = document.createElement('p');
  diagRow.className = 'sc-settings__note';
  diagRow.textContent = `Registered: ${names}.`;
  const modeLine = document.createElement('p');
  modeLine.className = 'sc-settings__note';
  modeLine.textContent = 'Probing the hub for the live mode...';
  modeLineEl = modeLine;
  diagSec.el.append(diagRow, modeLine);
  ctx.hub.probe().then((st) => {
    modeLine.textContent = st.present ? MODE_LINE_HUB : MODE_LINE_MOCK;
  });
  colB.append(diagSec.el);

  root.append(colA, colB);
  return root;
}

export default renderSettings;