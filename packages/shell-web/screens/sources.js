/* ==========================================================================
   packages/shell-web/screens/sources.js - the addon shelf, wave 9.

   p81 settings.js addon-admin parity for v2: the installed list with enable
   and disable, the community directory with install, discover listings, the
   paste-URL add with https-only origin validation, remove with an inline
   confirm, and the configure modal rendered from each source's manifest
   config. Standalone honesty: when the hub probe fails the page says in one
   line that the lists are the built-in mock sources - it never claims a
   live directory that did not answer.
   ========================================================================== */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function ageText(sec) {
  if (sec == null) return 'never answered';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  return `${(sec / 3600).toFixed(1)} hours ago`;
}

/* The shelf line per source: one honest sentence, never a green lie. */
function stateLine(row) {
  if (!row.enabled) return 'disabled - the shelf keeps the source but asks it nothing.';
  if (row.state === 'dead') return `dead - last answer ${ageText(row.lastAnswerSecAgo)}.`;
  if (row.state === 'warming') return 'warming - the first answer has not arrived yet.';
  return `ready - last answer ${ageText(row.lastAnswerSecAgo)}.`;
}

function button(label, act, variant) {
  const b = document.createElement('sc-button');
  b.setAttribute('label', label);
  if (variant) b.setAttribute('variant', variant);
  b.dataset.act = act;
  return b;
}

export async function renderSources(ctx) {
  const root = document.createElement('div');
  root.className = 'sc-sources';

  const titleRow = el('div', 'sc-sources__title-row');
  titleRow.append(document.createElement('sc-brand'));
  titleRow.append(el('h1', 'sc-sources__title', 'Sources'));
  root.append(titleRow);

  /* Standalone honesty line: the probe answer decides what the page may
     claim about the lists below. One line, never a fake directory. */
  const st = ctx.hub.status();
  root.append(el('p', 'sc-sources__note', st.present
    ? 'The hub answered on this network - the directories below answer from its own index.'
    : 'No hub answered on this network - the lists below are the built-in demo sources plus whatever this shell installed locally. No live directory is claimed.'));

  const body = el('div', 'sc-sources__body');
  root.append(body);

  const modal = document.createElement('sc-modal');
  root.append(modal);

  /* Configure: the fields come from the row's manifest config, the save runs
     normalizeConfig through the admin port, so the checkbox on/absent rule
     holds here exactly as it does in the settings form. */
  function openConfigure(row) {
    const form = el('div', 'sc-sources__cfgform');
    const fields = {};
    if (!row.config.length) {
      form.append(el('p', 'sc-sources__note', 'This source carries no config fields.'));
    }
    for (const c of row.config) {
      const field = el('div', 'sc-field');
      const current = row.savedConfig || {};
      if (c.type === 'checkbox') {
        const wrap = el('label', 'sc-field__check');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = !!current[c.key];
        wrap.append(input, el('span', 'sc-field__label', c.label));
        field.append(wrap);
        fields[c.key] = () => input.checked;
      } else {
        const label = el('label', 'sc-field__label', c.label);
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
      form.append(field);
    }
    const actions = el('div', 'sc-sources__cfgactions');
    const cancel = button('Cancel', 'cancel', 'line');
    cancel.addEventListener('sc-press', () => modal.close());
    const save = button('Save config', 'save');
    save.addEventListener('sc-press', () => {
      const values = {};
      for (const [key, get] of Object.entries(fields)) values[key] = get();
      const res = ctx.addonAdmin.saveAddonConfig(row.id, values);
      modal.close();
      if (!res.ok) {
        ctx.toast('Config not saved', res.error, 'warn');
        return;
      }
      const keys = Object.keys(res.config);
      ctx.toast(
        'Config saved',
        `Keys present: ${keys.length ? keys.join(', ') : 'none'} - an unchecked checkbox is omitted, never stored as false.`,
        'match',
      );
      paint();
    });
    actions.append(cancel, save);
    // r272: Cancel and Save leave the scroller - the kit pins them as the
    // footer under the same ruling as the addon-detail action (probed: Save
    // sat at top 446 against a 292 body bottom on phone-landscape before this).
    modal.open({ title: `Configure - ${row.name}`, body: form, footer: actions });
  }

  function paint() {
    body.replaceChildren();

    /* ---- installed sources ---- */
    const installed = el('section', 'sc-sources__section');
    installed.append(el('h2', 'sc-sources__head', 'Installed sources'));
    installed.append(el('p', 'sc-sources__note', 'Toggle a source to stop asking it - the shelf keeps the source and says so.'));
    const rows = ctx.addonAdmin.listAddons();
    if (!rows.length) {
      installed.append(el('p', 'sc-sources__note', 'Nothing installed yet - add a source below or install one from the directory.'));
    }
    for (const row of rows) {
      const r = el('div', 'sc-sources__row');
      r.dataset.addon = row.id;
      const head = el('div', 'sc-sources__rowhead');
      head.append(el('span', 'sc-sources__name', row.name));
      if (row.vetted) head.append(el('span', 'sc-sources__badge sc-sources__badge--vetted', 'vetted'));
      if (row.promoted) head.append(el('span', 'sc-sources__badge sc-sources__badge--source', 'source'));
      if (row.state === 'dead') head.append(el('span', 'sc-sources__badge sc-sources__badge--dead', 'dead'));
      r.append(head);
      r.append(el('p', 'sc-sources__meta', `${stateLine(row)} ${row.description}`));
      const actions = el('div', 'sc-sources__actions');
      const toggle = document.createElement('sc-chip');
      toggle.setAttribute('label', 'Enabled');
      toggle.setAttribute('value', `toggle:${row.id}`);
      if (row.enabled) toggle.setAttribute('pressed', '');
      toggle.addEventListener('sc-toggle', (e) => {
        const res = ctx.addonAdmin.setEnabled(row.id, e.detail.pressed);
        if (!res.ok) {
          ctx.toast('Toggle refused', res.error, 'warn');
          paint();
          return;
        }
        ctx.toast(
          res.row.enabled ? 'Source enabled' : 'Source disabled',
          `${res.row.name} - ${stateLine(res.row)}`,
          res.row.enabled ? 'match' : 'neutral',
        );
        paint();
      });
      actions.append(toggle);
      if (row.config.length) {
        const cfg = button('Configure', 'configure', 'line');
        cfg.addEventListener('sc-press', () => openConfigure(row));
        actions.append(cfg);
      }
      if (!row.promoted) {
        const promote = button('Promote to source', 'promote', 'line');
        promote.addEventListener('sc-press', () => {
          const res = ctx.addonAdmin.promoteAddon(row.id);
          if (!res.ok) {
            ctx.toast('Promote refused', res.error, 'warn');
            return;
          }
          ctx.toast('Promoted', `${res.row.name} now feeds the home rails like a source.`, 'match');
          paint();
        });
        actions.append(promote);
      }
      const remove = button('Remove', 'remove', 'line');
      remove.addEventListener('sc-press', () => {
        /* Inline confirm: removal is destructive, the row asks twice. */
        actions.replaceChildren();
        const confirm = el('div', 'sc-sources__confirm');
        confirm.append(el('span', null, `Remove ${row.name}? Its shelf state and config go with it.`));
        const yes = button('Yes, remove', 'remove-yes', 'line');
        yes.addEventListener('sc-press', () => {
          const res = ctx.addonAdmin.removeAddon(row.id);
          if (!res.ok) {
            ctx.toast('Remove refused', res.error, 'warn');
            paint();
            return;
          }
          ctx.toast('Source removed', `${row.name} left the shelf.`, 'neutral');
          paint();
        });
        const keep = button('Keep', 'remove-no', 'line');
        keep.addEventListener('sc-press', () => paint());
        confirm.append(yes, keep);
        actions.append(confirm);
      });
      actions.append(remove);
      r.append(actions);
      installed.append(r);
    }
    body.append(installed);

    /* ---- community directory ---- */
    const dir = ctx.addonAdmin.communityDirectory();
    const dirSec = el('section', 'sc-sources__section');
    dirSec.append(el('h2', 'sc-sources__head', 'Community directory'));
    dirSec.append(el('p', 'sc-sources__note', dir.note));
    for (const entry of dir.entries) {
      const r = el('div', 'sc-sources__row');
      r.dataset.addon = entry.id;
      const head = el('div', 'sc-sources__rowhead');
      head.append(el('span', 'sc-sources__name', entry.name));
      if (entry.installed) head.append(el('span', 'sc-sources__badge', 'installed here'));
      r.append(head);
      r.append(el('p', 'sc-sources__meta', entry.description));
      if (!entry.installed) {
        const actions = el('div', 'sc-sources__actions');
        const install = button('Install', 'install');
        install.addEventListener('sc-press', () => {
          const res = ctx.addonAdmin.installCommunity(entry.id);
          if (!res.ok) {
            ctx.toast('Install refused', res.error, 'warn');
            return;
          }
          ctx.toast('Installed', `${res.row.name} joined the shelf - ${stateLine(res.row)}`, 'match');
          paint();
        });
        actions.append(install);
        r.append(actions);
      }
      dirSec.append(r);
    }
    body.append(dirSec);

    /* ---- discover listings ---- */
    const discSec = el('section', 'sc-sources__section');
    discSec.append(el('h2', 'sc-sources__head', 'Discover listings'));
    discSec.append(el('p', 'sc-sources__note', 'What the installed sources publish for the home shelf.'));
    const listings = ctx.addonAdmin.discoverListings();
    if (!listings.length) {
      discSec.append(el('p', 'sc-sources__note', 'No enabled source publishes a listing right now.'));
    }
    for (const l of listings) {
      const r = el('div', 'sc-sources__row');
      const head = el('div', 'sc-sources__rowhead');
      head.append(el('span', 'sc-sources__name', l.label));
      head.append(el('span', 'sc-sources__badge', l.sourceName));
      r.append(head);
      r.append(el('p', 'sc-sources__meta', l.note));
      discSec.append(r);
    }
    body.append(discSec);

    /* ---- add by URL ---- */
    const addSec = el('section', 'sc-sources__section');
    addSec.append(el('h2', 'sc-sources__head', 'Add by URL'));
    addSec.append(el('p', 'sc-sources__note', 'Paste a full https address. The shell validates the origin before it adds anything.'));
    const form = el('div', 'sc-sources__form');
    const field = el('div', 'sc-field');
    const label = el('label', 'sc-field__label', 'Source URL');
    const input = document.createElement('input');
    input.className = 'sc-field__input';
    input.type = 'text';
    input.placeholder = 'https://source.example.com';
    input.spellcheck = false;
    field.append(label, input);
    const add = button('Add source', 'add-url');
    const err = el('p', 'sc-sources__err', '');
    err.hidden = true;
    function submit() {
      const res = ctx.addonAdmin.addSourceByUrl(input.value);
      if (!res.ok) {
        err.textContent = res.error;
        err.hidden = false;
        return;
      }
      err.hidden = true;
      input.value = '';
      ctx.toast('Source added', `${res.row.name} - ${stateLine(res.row)}`, 'match');
      paint();
    }
    add.addEventListener('sc-press', submit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
    });
    form.append(field, add);
    addSec.append(form, err);
    body.append(addSec);
  }

  paint();
  return root;
}

export default renderSources;
