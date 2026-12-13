/** Settings navigation and rows share the native Theme SDK presentation. */

import { el } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { icon } from '/ui/js/icons.js';
import { api, apiBase, adminSessionActive } from '/ui/js/api.js';
import { hubBuild, buildLabel } from '/ui/js/build.js';
import { backendName } from '/ui/js/player.js';
import { refreshSharedTheme, tokens, setTextScale, textScale } from '/ui/js/theme.js';
import { clearRecentSearches } from './search.js';
import { session, openExternal } from '/ui/js/state.js';
import { langList } from '/ui/js/format.js';
import { withAdultProof } from '/ui/js/profileedit.js';
import { ensureSettingsAdmin, withSettingsAdmin } from '/ui/js/adminlock.js';
import { pushHandler, popHandler } from '/ui/js/input.js';
import { wireStrip } from '/ui/js/strips.js';
import { themeScreen, themeSlot } from '/ui/js/components/screen.js';
import { themeTemplates } from '/ui/js/components/screen-contract.js';
import { scenixButton } from '/ui/js/components/button.js';
import { settingsRow, settingsValue as value } from '/ui/js/components/settings-row.js';


export function screen(ctx) {
  const root = themeScreen('settings', 'screen settings');
  const profile = ctx.profile || {};
  const manifest = ctx.manifest() || {};
  const caps = manifest.capabilities || {};

  let setting = null;      // /app/v1/settings → settings
  let themeChoices = [];  // /app/v1/settings → themes
  let names = {};          // /app/v1/settings → languageNames, supplied by the hub
  let prefs = null;        // /app/v1/prefs → prefs
  let installed = [];      // /app/v1/addons → addons
  let reviewed = [];       // /app/v1/addon-registry → vetted source metadata only
  let reviewedDirectory = null; // optional richer projection; legacy hubs only return `reviewed`
  let reviewedDirectoryState = 'loading'; // ready | refreshing | unavailable
  let reviewedInstalledHere = new Set(); // a short-lived acknowledgement while a legacy hub lacks entry.installed
  // Discovery has two explicit trust lanes.  Community data never falls through to the reviewed
  // registry (or vice versa), even when both happen to describe a source with a similar name.
  let sourceDirectoryLane = 'curated'; // curated | community
  let communityDirectory = null; // /app/v1/community-addon-directory → redacted descriptors only
  let communityDirectoryState = 'loading'; // ready | refreshing | unavailable
  let communityInstalledHere = new Set(); // bridge an install until the next Hub directory response
  let sourceDirectoryQuery = '';
  let sourceDirectoryCategory = '';
  let sourceDirectoryType = '';
  let communityDirectoryQuery = '';
  let communityDirectoryType = '';
  // What the sources themselves report. The hub already counts whether each source is answering, refusing
  // or unreachable and how old the answers it serves are, so a household can read that instead of watching
  // an empty shelf; `configureInfo` is the same source's own option path, masked until asked to reveal it.
  // A hub that has not grown these routes yet answers 404, and every affordance below hides itself.
  let shelfRows = [];            // /app/v1/addons/shelf → per-source state and answer ages
  let discovered = null;         // /app/v1/addons/discover → listings installed sources publish
  let discoverState = 'idle';    // idle | loading | ready | unavailable
  // Source directories can be much larger than the household's installed list.  Keep the first
  // interaction bounded: a remote never needs ninety focus stops created before it can choose one,
  // and a browser never needs to lay out every unfiltered card before the first frame paints.
  const SOURCE_DIRECTORY_PAGE_SIZE = 12;
  let reviewedDirectoryVisible = SOURCE_DIRECTORY_PAGE_SIZE;
  let communityDirectoryVisible = SOURCE_DIRECTORY_PAGE_SIZE;
  let rowList = null;      // /app/v1/settings → rows, when this backend has any to offer
  let profileLiveAllowed = false; // The active profile may open its channel manager.
  let catalogOptions = null; // /app/v1/settings → catalogOptions, the material for owner-made categories
  let debridInfo = null;   // /app/v1/settings → debrid status: provider list, tokenSet, never the token
  let busy = false;

  let sections = [];       // the rail: one entry per section this hub can answer for, built on every paint
  let current = 0;         // which section the pane is showing
  const route = ctx.route();
  let currentSectionId = route?.settingsSection || 'personal'; // preserve the owner’s place if an async write triggers a repaint
  let householdOpen = route?.settingsHouseholdOpen === true;
  let diagOpen = false;    // the This Hub pane's advanced step; the readout costs a walk to reach otherwise
  let handler = null;      // the Back key, while this screen holds the stage

  const backButton = focus.focusable(scenixButton({
    label: 'Back', kind: 'ghost', className: 'settings-back',
    content: icon('back'), press: () => ctx.back(),
  }));
  root.appendChild(themeSlot(root, 'header', el('header', { class: 'page-head settings-head' },
    backButton, el('h1', { text: 'Settings' }))));

  const compact = window.matchMedia('(max-width: 760px)');
  const rail = el('div', {
    class: 'settings-rail', role: 'tablist', 'aria-label': 'Settings sections',
    'aria-orientation': 'horizontal', 'data-nav': 'h',
  });
  const pane = themeSlot(root, 'rows', el('section', {
    class: 'settings-pane', id: 'settings-panel', role: 'tabpanel',
  }));
  root.appendChild(el('div', { class: 'settings-shell' }, rail, pane));
  const railStrip = wireStrip(rail);

  function syncSettingsLayout() {
    root.dataset.settingsLayout = 'tabs';
    root.dataset.settingsFamily = tokens().pack?.homeLayout || 'classic';
    railStrip.refresh();
    if (rail.children[current]) railStrip.reveal(rail.children[current]);
    resyncRows();
  }

  /* A settings plate keeps the name on one side and the hub's answer on the other. On a phone that split is
     a squeeze: a long name shoves the value off the plate and the note is cut down to a stub. Below the
     compact threshold the same plate stacks instead - the name and its note keep the full width and the value
     drops underneath them, inside the same tile. The control itself does not change, so the ring walks the
     same rows and OK still answers the same thing. */
  function stackRow(row) {
    const narrow = compact.matches;
    const text = row.querySelector('.ltext');
    const lv = row.querySelector('.lv');
    const note = row.querySelector('.note');
    row.style.flexWrap = narrow ? 'wrap' : '';
    if (text) { text.style.flex = narrow ? '1 1 100%' : ''; text.style.minWidth = '0'; }
    if (lv) { lv.style.marginInlineStart = narrow ? '0' : ''; lv.style.alignSelf = narrow ? 'flex-start' : ''; }
    if (note) note.style.whiteSpace = narrow ? 'normal' : '';
  }
  function resyncRows() {
    for (const row of root.querySelectorAll('.li')) stackRow(row);
  }
  // Sections are repainted whenever the hub answers, and some panes finish loading well after the first
  // frame. Stacking therefore follows rows as they appear instead of happening once, so a late row never
  // lands on the squeezed layout.
  const rowWatcher = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!node || node.nodeType !== 1) continue;
        if (node.classList && node.classList.contains('li')) stackRow(node);
        if (node.querySelectorAll) for (const inner of node.querySelectorAll('.li')) stackRow(inner);
      }
    }
  });
  rowWatcher.observe(pane, { childList: true, subtree: true });

  syncSettingsLayout();
  compact.addEventListener('change', syncSettingsLayout);
  const syncDOMFocus = (event) => {
    const control = event.target.closest('[data-f]');
    const active = focus.getFocus();
    if (focus.scopeDepth() > 1) {
      const next = focus.candidates()[0];
      if (next === active) active?.focus({ preventScroll: true });
      else if (next) focus.focusDefault(next);
      return;
    }
    if (control && control !== active) focus.setFocus(control, { source: 'keyboard', scroll: false });
  };
  root.addEventListener('focusin', syncDOMFocus);
  pane.appendChild(el('div', { class: 'row-err', role: 'status' }, el('span', { text: 'Reading this hub’s configuration…' })));

  // The rail is a selector, not a queue: the pane must always answer to the name the ring is on, or
  // walking across tabs while another panel remains visible reads as a broken page. So the section
  // switches the moment the ring lands on a rail item — the same rule every TV settings menu follows,
  // and why the ring never waits for an Enter the viewer has no reason to press.
  // The engine's own focus listener is the hook, not the DOM `focusin` event: the engine moves the ring
  // through setFocus, and a document that has lost browser focus (a backgrounded webview) moves
  // activeElement without ever firing focusin — the pane would then stop answering the rail.
  const onSettingsFocus = focus.onFocus((node, source) => {
    if (node && source !== 'pointer' && pane.contains(node)) {
      const scroller = compact.matches ? root : pane;
      const view = scroller.getBoundingClientRect();
      const row = node.getBoundingClientRect();
      const top = (compact.matches ? Math.max(view.top, rail.getBoundingClientRect().bottom) : view.top) + 6;
      if (row.top < top) scroller.scrollTop -= top - row.top;
      else if (row.bottom > view.bottom - 6) scroller.scrollTop += row.bottom - view.bottom + 6;
    }
    const b = node && node.closest ? node.closest('.sitem') : null;
    if (!b || !rail.contains(b)) return;
    const i = Array.prototype.indexOf.call(rail.children, b);
    if (i >= 0 && i !== current) selectSection(i);
  });

  /* ------------------------------------------------------------------- parts */

  function group(title, note) {
    const g = el('div', { class: 'sgroup' }, el('h3', { text: title }));
    if (note) g.appendChild(el('p', { class: 'note', text: note }));
    return g;
  }
  function line(label, note) {
    return settingsRow({ label, note, interactive: false });
  }
  /** Write a row's value and let it mark the change: a short pop, so a saved number is visibly the
   *  same number the dial just held rather than new text that appeared somewhere. */
  function setLv(b, text) {
    if (!b.__lv) return;
    b.__lv.textContent = text;
    b.__lv.classList.remove('bump');
    void b.__lv.offsetWidth;
    b.__lv.classList.add('bump');
  }

  function rowShell(label, note, { valueText = null, chev = true, role, checked } = {}) {
    return settingsRow({ label, note, valueText, chevron: chev, role, checked });
  }

  /** A row whose OK runs something directly — opens a dialog, navigates, or performs one verb. */
  function openRow(parent, label, note, fn, { valueText = null } = {}) {
    const b = rowShell(label, note, { valueText });
    b.onclick = () => fn();
    parent.appendChild(b);
    return b;
  }

  /** Choose a value from the same one-column picker the TV opens. */
  function pickRow(parent, label, note, options, currentVal, labelFor, write, fmt) {
    const show = (v) => fmt ? fmt(v) : String(labelFor ? labelFor(v) : v);
    if (!write || !options.length) {
      const li = line(label, note);
      li.appendChild(value(show(currentVal)));
      parent.appendChild(li);
      return li;
    }
    const b = rowShell(label, note, { valueText: show(currentVal) });
    b.onclick = () => {
      if (busy) return;
      const box = themeSlot(root, 'picker', el('div', { class: 'mbox actions settings-picker' },
        el('h2', { text: label })));
      const list = el('div', { class: 'alist', 'data-nav': 'v' });
      let selected = null;
      for (const option of options) {
        const active = Object.is(option, currentVal);
        const row = settingsRow({
          label: show(option), valueText: active ? 'Current' : null, chevron: false,
        });
        if (active) {
          row.classList.add('on');
          row.setAttribute('aria-current', 'true');
          selected = row;
        }
        row.onclick = () => {
          if (busy) return;
          ctx.closeModals();
          if (active) return;
          setLv(b, show(option));
          write(option);
        };
        list.appendChild(row);
      }
      const cancel = focus.focusable(scenixButton({
        label: 'Cancel', kind: 'ghost', press: () => ctx.closeModals(),
      }));
      box.append(list, el('div', { class: 'mfoot' }, cancel));
      ctx.mountModal(box, () => focus.focusDefault(b));
      focus.focusDefault(selected || list.firstElementChild);
    };
    parent.appendChild(b);
    return b;
  }

  /**
   * Several choices at once — the languages this profile expects. The row says how many are on;
   * OK opens a checklist of full-width rows whose switches flip under the ring, and one Save button
   * at the bottom commits them together. Back leaves the row untouched, so a mistap mid-list is free.
   */
  function multiRow(parent, label, note, options, selected, labelFor, write) {
    const summary = () => {
      if (!selected.length) return 'none';
      if (selected.length <= 2) return selected.map((k) => labelFor(k)).join(', ');
      return `${selected.length} chosen`;
    };
    if (!write) {
      const li = line(label, note);
      li.appendChild(value(summary()));
      parent.appendChild(li);
      return li;
    }
    const b = rowShell(label, note, { valueText: summary() });
    b.onclick = () => {
      const chosen = selected.slice();
      const box = el('div', { class: 'mbox check', 'data-slot': 'picker' },
        el('h2', { text: label }),
        note ? el('p', { class: 'wnote', text: note }) : null,
        el('div', { class: 'wlist', 'data-nav': 'v' }));
      const list = box.querySelector('.wlist');
      for (const o of options) {
        const on = () => chosen.some((s) => String(s) === String(o));
        const sw = el('span', { class: `sw${on() ? ' on' : ''}` }, el('i'));
        const r = el('button', {
          class: 'li act', type: 'button', role: 'switch', 'aria-checked': on() ? 'true' : 'false',
          'aria-label': labelFor(o),
        }, el('div', { class: 'ltext' }, el('span', { class: 'lname', text: labelFor(o) })), sw);
        r.onclick = () => {
          const next = !on();
          if (next) chosen.push(o);
          else {
            const k = chosen.findIndex((s) => String(s) === String(o));
            if (k >= 0) chosen.splice(k, 1);
          }
          sw.classList.toggle('on', next);
          r.setAttribute('aria-checked', next ? 'true' : 'false');
        };
        focus.focusable(r);
        list.appendChild(r);
      }
      box.appendChild(el('div', { class: 'mfoot' },
        (() => { const c = el('button', { class: 'btn line', type: 'button', text: 'Cancel', onclick: () => ctx.closeModals() }); focus.focusable(c); return c; })(),
        (() => { const s = el('button', { class: 'btn white', type: 'button', text: 'Save' }); s.onclick = () => {
          // As with the dial, reject a second commit before it changes the row's selected array
          // or displayed summary. The authoritative response will repaint the completed write.
          if (busy) { ctx.closeModals(); return; }
          ctx.closeModals();
          selected.length = 0;
          Array.prototype.push.apply(selected, chosen);
          setLv(b, summary());
          write(chosen.slice());
        }; focus.focusable(s); return s; })()));
      ctx.mountModal(box, null);
      focus.focusDefault(list.querySelector('[data-f]'));
    };
    parent.appendChild(b);
    return b;
  }

  /**
   * A row more than one thing could be done to — an add-on (on/off, remove), a profile (kids, PIN,
   * remove), a home shelf (show/hide, move). Pressing OK on the row asks which, with the destructive
   * action in red and Cancel last. Back closes it having changed nothing.
   */
  function actionRow(parent, label, note, { valueText = null, actions }) {
    const b = rowShell(label, note, { valueText });
    b.onclick = () => {
      const box = el('div', { class: 'mbox actions', 'data-slot': 'picker' },
        el('h2', { text: label }),
        note ? el('p', { class: 'wnote', text: note }) : null,
        el('div', { class: 'alist', 'data-nav': 'v' }));
      const list = box.querySelector('.alist');
      for (const a of actions()) {
        const r = el('button', {
          class: `li act${a.danger ? ' danger' : ''}`, type: 'button',
          text: a.label,
        });
        r.onclick = async () => {
          ctx.closeModals();
          await a.run();
        };
        focus.focusable(r);
        list.appendChild(r);
      }
      const cancel = el('button', { class: 'btn line cancel', type: 'button', text: 'Cancel', onclick: () => ctx.closeModals() });
      focus.focusable(cancel);
      box.appendChild(el('div', { class: 'mfoot' }, cancel));
      ctx.mountModal(box, null);
      focus.focusDefault(list.querySelector('[data-f]'));
    };
    parent.appendChild(b);
    return b;
  }

  /** One switch: the whole row is the control. OK flips it and writes; there is no modal to unwind. */
  function toggle(parent, label, note, on, write) {
    const sw = el('span', { class: `sw${on ? ' on' : ''}` }, el('i'));
    const b = rowShell(label, note, { valueText: null, chev: false, role: 'switch', checked: on });
    b.appendChild(sw);
    b.onclick = async () => {
      if (!write) return ctx.toast('This hub is read-only from a browser');
      if (busy) return;
      const next = !sw.classList.contains('on');
      sw.classList.toggle('on', next);
      b.setAttribute('aria-checked', next ? 'true' : 'false');
      await write(next);
    };
    parent.appendChild(b);
  }

  /* ------------------------------------------------------------------ writes */

  async function writePrefs(patch) {
    if (busy) return false;
    busy = true;
    let ok = true;
    try {
      // Turning the dark-red zone on is an adult act on this hub, not a checkbox a child can flip.
      // The hub is asked first; only its refusal makes us ask for an adult PIN, and the same call is
      // repeated with the proof. Every other preference is a normal write.
      const saved = patch.xxxEnabled === true
        ? await withAdultProof(ctx, 'turn adult titles on',
          (extra) => api.savePrefs(profile.id, { ...patch, ...extra }))
        : await api.savePrefs(profile.id, patch);
      ok = saved !== null;
      if (patch.appearance) {
        ok = ok && Object.entries(patch.appearance).every(([key, value]) => saved?.prefs?.appearance?.[key] === value);
      }
      if (ok) {
        Object.assign(prefs, saved?.prefs || patch);
        if ('xxxEnabled' in patch) {
          session.home = null;
          if (!prefs.xxxEnabled) clearRecentSearches(profile.id);
        }
        ctx.toast('Saved for this profile');
      }
      else if (patch.appearance) ctx.toast('The Hub did not confirm this profile’s appearance');
    } catch (e) {
      ok = false;
      ctx.toast(e && e.status === 403 ? 'An adult PIN is needed for that' : 'The hub would not take that change');
    }
    busy = false;
    if (!ok) ctx.reload();
    return ok;
  }
  async function writeSettings(patch) {
    if (busy) return false;
    busy = true;
    const next = Object.assign({}, setting, patch);
    let ok = true;
    let cancelled = false;
    let saved = null;
    try {
      saved = await withSettingsAdmin(ctx,
        () => api.saveSettings({ settings: patch }), setting && setting.lock);
      if (saved === null) { ok = false; cancelled = true; }
    }
    catch (e) {
      // Older builds accept the object flat rather than wrapped in `settings`.
      try {
        saved = await withSettingsAdmin(ctx, () => api.saveSettings(patch), setting && setting.lock);
        if (saved === null) { ok = false; cancelled = true; }
      } catch (e2) { ok = false; }
    }
    if (ok) {
      setting = saved && saved.settings ? saved.settings : next;
      // The PUT reply carries the resolver's fresh status (provider, tokenSet, note). Using it keeps the
      // explanation under the switch from saying "no token stored" after a token was just saved.
      if (saved && saved.debrid) debridInfo = saved.debrid;
      // A token is write-only. Once it has been stored, do not keep the secret in this page's cached
      // settings object: the next toggle would otherwise resend it, and the hub would answer with it in
      // every PUT if the page treated the reply as truth. Keep only "set" or "not set".
      const d = setting.debrid;
      if (d && typeof d === 'object' && Object.prototype.hasOwnProperty.call(d, 'token')) {
        const sent = d.token;
        const tokenSet = sent === null ? false
          : (typeof sent === 'string' && sent.trim() ? true : !!d.tokenSet);
        setting.debrid = Object.assign({}, d, { tokenSet, token: '' });
        if (debridInfo) debridInfo.tokenSet = tokenSet;
      }
      ctx.toast('Saved on the hub');
      busy = false;
      return true;
    }
    // Pick, checklist and switch rows intentionally update their local affordance before their
    // asynchronous writer returns. A cancelled Settings-PIN pad or a refused/expired capability must
    // therefore rebuild from the Hub rather than leave a value that only looked saved. Clear `busy`
    // first: the replacement screen can immediately accept the next deliberate action.
    ctx.toast(cancelled ? 'That change was not saved' : 'The hub would not take that change');
    busy = false;
    ctx.reload();
    return false;
  }

  /* --------------------------------------------------------------- the pane */

  /**
   * The pane holds one section, and a switch to another replaces its whole subtree. Replacing rather
   * than hiding keeps the focus engine's candidate list honest — rows from the other four sections are
   * not sitting off-screen for the ring to fall into — and the entrance animation is transform and
   * opacity only, the same language the rest of the product moves in.
   */
  function selectSection(i, { refocus = false } = {}) {
    const section = sections[i];
    if (!section) return;
    const changedSection = currentSectionId !== section.id;
    current = i;
    currentSectionId = section.id;
    if (route) route.settingsSection = section.id;
    for (let k = 0; k < rail.children.length; k++) {
      const selected = k === i;
      rail.children[k].classList.toggle('on', selected);
      rail.children[k].setAttribute('aria-selected', selected ? 'true' : 'false');
      rail.children[k].tabIndex = selected ? 0 : -1;
    }
    // On a phone the strip is narrower than the section list; the pill the pane is answering for has to be
    // the one the viewer can see, not one clipped at the edge.
    railStrip.refresh();
    if (rail.dataset.nav === 'h') railStrip.reveal(rail.children[i]);
    // The section itself is not a nav band: a band that spans the whole pane walks members in document
    // order, which reads as Down moving sideways along a chip line. Each row carries its own small band
    // (`data-nav="h"` on the row button), and bandStep between those bands is the row-by-row walk the
    // remote needs.
    pane.textContent = '';
    pane.setAttribute('aria-labelledby', rail.children[i].id);
    const node = el('div', { class: 'settings-section' });
    // The pane introduces itself: one quiet line from the theme pack's own blurb saying what this
    // section holds and who may change it. Orientation only — never a focus stop; the walk is rows.
    if (section.blurb) {
      node.appendChild(el('p', { class: 'note sintro', text: section.blurb }));
    }
    section.build(node);
    for (const control of node.querySelectorAll('[data-f]:not(:disabled)')) control.tabIndex = 0;
    pane.appendChild(node);
    pane.scrollTop = 0;
    if (compact.matches && changedSection) root.scrollTop = 0;
    if (refocus) focus.focusDefault(rail.children[i]);
  }

  function paint() {
    const previousSectionId = currentSectionId;
    sections = availableSections();
    const kept = sections.findIndex((section) => section.id === previousSectionId);
    current = kept >= 0 ? kept : 0;

    rail.textContent = '';
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      const b = el('button', {
        class: `sitem${i === current ? ' on' : ''}`, type: 'button',
        id: 'settings-section-' + s.id, role: 'tab', 'aria-controls': pane.id,
        'aria-selected': i === current ? 'true' : 'false',
        title: s.blurb || '',
        onclick: () => { if (current !== i) selectSection(i); },
      }, s.title);
      focus.focusable(b);
      rail.appendChild(b);
    }
    selectSection(current);

    // A repaint throws away whatever control in the pane held the ring (a token button, a removed
    // add-on). Land it back on the rail item for the section that is showing, so the next key moves
    // somewhere visible instead of nowhere.
    const had = focus.getFocus();
    if (!had || !had.isConnected || !root.contains(had)) focus.focusDefault(rail.children[current]);
  }

  function availableSections() {
    const build = {
      personal: buildPersonal,
      household: buildHousehold,
      sources: buildSources,
      hub: (parent) => { if (guardHousehold(parent)) buildHub(parent); },
      advanced: (parent) => {
        if (!guardHousehold(parent)) return;
        buildAccess(parent);
        if (prefs?.xxxEnabled !== undefined) {
          const content = group('Content access');
          toggle(content, 'Include adult titles', 'Show adult titles in this profile’s shelves and search.',
            !!prefs.xxxEnabled, caps.prefsEdit ? (value) => writePrefs({ xxxEnabled: value }) : null);
          parent.appendChild(content);
        }
        buildPlaybackDisclosure(parent);
      },
    };
    return themeTemplates.settings.presentation.sections.map(({ id, label, blurb }) => ({
      id, title: label, blurb, build: build[id],
    }));
  }

  function guardHousehold(parent) {
    if (profile.kind !== 'adult') {
      parent.appendChild(el('p', { class: 'note', text: 'Switch to an adult profile to manage household settings.' }));
      return false;
    }
    if (!caps.settingsAdmin) {
      // Not a wrong-person problem this time: the hub simply grants no settings writes to a browser,
      // which is the same answer the Diagnostics pane gives under "Editable from here". Telling a kid
      // to switch profile would send them round a loop with nobody to switch to.
      parent.appendChild(el('p', { class: 'note', text: 'This hub is read-only from a browser.' }));
      return false;
    }
    if (!setting) {
      parent.appendChild(el('p', { class: 'note', text: 'Household settings are unavailable.' }));
      return false;
    }
    const lock = setting.lock || {};
    /* The lock gates the sections only while it is actually on. With the Settings lock disabled the
       household panels belong to everyone who reached them — demanding an admin session first locked
       people out of their own settings on every hub that never turned the lock on. */
    if (householdOpen && (lock.enabled !== true || adminSessionActive())) return true;
    const needsSetup = lock.pinSet !== true && lock.enabled !== true;
    // The same words the Security group's row uses: a lock that is off but has a number stored still
    // says so, instead of reading as fully unprotected.
    const lockText = needsSetup ? 'Set a PIN'
      : (lock.enabled === true ? 'PIN protected' : 'Off · PIN stored');
    const panel = group('Household settings');
    openRow(panel, 'Open household settings', 'Sources, Home shelves, network and advanced controls.', async () => {
      if (needsSetup) {
        const fresh = await ctx.enterSettingsPin('Choose a 4 to 8 digit Settings PIN');
        if (!fresh || !root.isConnected) return;
        try { await saveSettingsLock({ enabled: true, pin: fresh }, 'Settings PIN saved'); }
        catch (error) { ctx.toast(lockError(error, 'The hub would not store that Settings PIN')); return; }
      }
      const currentLock = setting.lock || lock;
      if (currentLock.enabled === true
        && !await ensureSettingsAdmin(ctx, currentLock, 'Enter the household Settings PIN')) return;
      if (currentLock.enabled !== true && currentLock.pinSet === true) {
        const pin = await ctx.enterSettingsPin('Enter the household Settings PIN');
        if (!pin) return;
        try {
          const answer = await api.unlockSettings(pin);
          if (!answer || answer.ok === false) { ctx.toast('That Settings PIN is not right'); return; }
        } catch { ctx.toast('That Settings PIN could not be verified'); return; }
      }
      if (!root.isConnected) return;
      householdOpen = true;
      if (route) route.settingsHouseholdOpen = true;
      paint();
      if (caps.addonAdmin) refreshCommunityDirectory({ quiet: true });
    }, { valueText: lockText });
    parent.appendChild(panel);
    return false;
  }

  function buildPersonal(parent) {
    buildAppearance(parent);
    buildPlayback(parent);
    const people = group('Profiles & kids');
    if (caps.profileEdit && profile.kind === 'adult') {
      openRow(people, 'People', 'Add, rename or change who is watching.', () => ctx.navigate('manage'));
    }
    openRow(people, 'Switch person', 'Change the active profile.', () => ctx.navigate('profiles'),
      { valueText: profile.name || null });
    parent.appendChild(people);
  }

  function buildAppearance(parent) {
    const g = group('Appearance');
    if (themeChoices.length && prefs && caps.prefsEdit) {
      const labelFor = (id) => themeChoices.find((choice) => choice.id === id)?.name || id;
      const currentTheme = tokens().id || (setting && setting.theme);
      const trigger = openRow(g, 'Theme', 'Sets the look for this profile on compatible screens.', () => {
        if (busy) return;
        const box = themeSlot(root, 'picker', el('div', { class: 'mbox actions theme-picker' },
          el('h2', { text: 'Choose a theme' })));
        const list = el('div', { class: 'alist', 'data-nav': 'v' });
        let selected = null;
        for (const theme of themeChoices) {
          const active = theme.id === currentTheme;
          const row = openRow(list, theme.name, '', async () => {
            ctx.closeModals();
            if (active || !await writePrefs({ appearance: { theme: theme.id } })) return;
            await refreshSharedTheme(() => root.isConnected && session.profile?.id === profile.id);
            if (!root.isConnected) return;
            if (tokens().id !== theme.id) ctx.toast('Saved. Reopen Scenix to load the theme.');
            root.__themeChanged(tokens().id);
          }, { valueText: active ? 'Current' : null });
          if (active) selected = row;
        }
        box.appendChild(list);
        ctx.mountModal(box, () => focus.focusDefault(trigger));
        focus.focusDefault(selected || list.querySelector('button'));
      }, { valueText: labelFor(currentTheme || 'Default') });
    }

    // The one scale factor the shell uses. The web carries the same
    // control because it drives the same thing — `--s`, the one scale factor every length in the shell
    // is derived from — so type, tiles and gaps grow together.
    pickRow(g, 'Interface size', 'Scales text, tiles and controls for this profile.',
      [1, 1.15, 1.3, 1.5], textScale(),
      (v) => `${Math.round(Number(v) * 100)}%`,
      prefs && caps.prefsEdit ? async (v) => {
        if (!await writePrefs({ appearance: { textScale: v } }) || !root.isConnected) return;
        setTextScale(v);
        paint();
      } : null,
      (v) => `${Math.round(Number(v) * 100)}%`);
    parent.appendChild(g);
  }

  /* -------------------------------------------------------------- access */

  function lockError(error, fallback) {
    return (error && error.body && error.body.error) || fallback;
  }

  /** Persist the lock state and immediately redraw its single source of truth in the rail. */
  async function saveSettingsLock(body, note) {
    const out = await api.saveSettingsLock(body);
    if (!out || !out.lock) throw new Error('The hub did not return the Settings-lock state');
    setting = Object.assign({}, setting, { lock: out.lock });
    if (note) ctx.toast(note);
    paint();
    return out;
  }

  /** The household lock is an Advanced control on both targets. */
  function buildAccess(parent) {
    if (!setting || !canHubSetting()) return;
    const lock = setting.lock || { enabled: false, pinSet: false };
    const g = group('Security',
      'The household Settings lock protects settings and profile changes on this hub. It stays in this browser only for the current visit.');

    if (lock.enabled === true) {
      actionRow(g, 'Settings lock', 'On. Changes to household settings and profiles need the household Settings PIN.', {
        valueText: 'On',
        actions: () => [{
          label: 'Change Settings PIN',
          run: async () => {
            const fresh = await ctx.enterSettingsPin('Choose a new 4 to 8 digit Settings PIN');
            if (!fresh) return;
            try {
              await withSettingsAdmin(ctx,
                () => saveSettingsLock({ enabled: true, pin: fresh }, 'Settings PIN changed'), lock);
            } catch (error) { ctx.toast(lockError(error, 'The hub would not change the Settings PIN')); }
          },
        }, {
          label: 'Turn Settings lock off', danger: true,
          run: async () => {
            try {
              await withSettingsAdmin(ctx,
                () => saveSettingsLock({ enabled: false }, 'Settings lock turned off'), lock);
            } catch (error) { ctx.toast(lockError(error, 'The hub would not turn the Settings lock off')); }
          },
        }],
      });
    } else if (lock.pinSet === true) {
      actionRow(g, 'Settings lock', 'Off. A Settings PIN is stored and can turn the lock back on.', {
        valueText: 'Off',
        actions: () => [{
          label: 'Turn Settings lock on',
          run: async () => {
            const current = await ctx.enterSettingsPin('Enter the existing 4 to 8 digit Settings PIN');
            if (!current) return;
            try { await saveSettingsLock({ enabled: true, pinCurrent: current }, 'Settings lock turned on'); }
            catch (error) { ctx.toast(lockError(error, 'The hub would not turn the Settings lock on')); }
          },
        }, {
          label: 'Change stored Settings PIN',
          run: async () => {
            const current = await ctx.enterSettingsPin('Enter the current 4 to 8 digit Settings PIN');
            if (!current) return;
            const fresh = await ctx.enterSettingsPin('Choose a new 4 to 8 digit Settings PIN');
            if (!fresh) return;
            try {
              await saveSettingsLock(
                { enabled: false, pin: fresh, pinCurrent: current }, 'Stored Settings PIN changed',
              );
            } catch (error) { ctx.toast(lockError(error, 'The hub would not change the Settings PIN')); }
          },
        }],
      });
    } else {
      openRow(g, 'Settings lock', 'Off. Add a 4 to 8 digit Settings PIN to protect household changes.', async () => {
        const fresh = await ctx.enterSettingsPin('Choose a new 4 to 8 digit Settings PIN');
        if (!fresh) return;
        try { await saveSettingsLock({ enabled: true, pin: fresh }, 'Settings lock turned on'); }
        catch (error) { ctx.toast(lockError(error, 'The hub would not turn the Settings lock on')); }
      }, { valueText: 'Off' });
    }
    parent.appendChild(g);

  }

  /* ------------------------------------------------------------------ paint */

  function buildPlayback(parent) {
    const g = group('Playback');
    const canPrefs = !!caps.prefsEdit;
    if (prefs) {
      const chosen = [...(prefs.audioLanguages || []), ...(prefs.subtitleLanguages || [])];
      const byLabel = new Map();
      for (const k of Object.keys(names)) {
        const label = names[k] || k;
        const held = byLabel.get(label);
        if (!held || (!chosen.includes(held) && chosen.includes(k))) byLabel.set(label, k);
      }
      const langKeys = [...byLabel.values()];
      if (langKeys.length) {
        multiRow(g, 'Audio language', 'Which audio languages to look for first.',
          langKeys, prefs.audioLanguages || [], (k) => names[k] || k,
          canPrefs ? (list) => writePrefs({ audioLanguages: list }) : null);
        multiRow(g, 'Subtitles', 'Preferred subtitle languages.',
          langKeys, prefs.subtitleLanguages || [], (k) => names[k] || k,
          canPrefs ? (list) => writePrefs({ subtitleLanguages: list }) : null);
      }
      if (Array.isArray(prefs.qualityLevels) && prefs.qualityLevels.length) {
        const words = { auto: 'Auto', '4k': 'Up to 4K' };
        pickRow(g, 'Video quality', 'Highest allowed resolution.',
          prefs.qualityLevels, prefs.qualityCap ?? 'auto',
          (v) => words[v] || `Up to ${v}`, canPrefs ? (v) => writePrefs({ qualityCap: v }) : null);
      }
    }
    buildLive(g, false, true);
    if (g.querySelector('.li')) parent.appendChild(g);
  }

  function buildPlaybackDisclosure(parent) {
    if (!prefs && !setting?.playback) return;
    const g = group('Playback');
    const panel = el('div', { id: 'advanced-playback-options', hidden: true });
    const toggleOptions = () => {
      panel.hidden = !panel.hidden;
      button.setAttribute('aria-expanded', String(!panel.hidden));
      if (!panel.hidden && !panel.hasChildNodes()) {
        buildProfilePlaybackLimits(panel);
        buildPlaybackTuning(panel);
        for (const control of panel.querySelectorAll('[data-f]:not(:disabled)')) control.tabIndex = 0;
      }
    };
    const button = openRow(g, 'Playback controls', 'Source limits and buffering for troubleshooting.', toggleOptions);
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', panel.id);
    parent.append(g, panel);
  }

  function buildProfilePlaybackLimits(parent) {
    if (!prefs) return;
    const canPrefs = !!caps.prefsEdit;
    const g = group('Source limits');
    const update = (key) => canPrefs ? async (value) => {
      if (!await writePrefs({ [key]: value }) || !root.isConnected || sections[current]?.id !== 'advanced') return;
      selectSection(current);
      const disclosure = pane.querySelector('[aria-controls="advanced-playback-options"]');
      disclosure?.click();
      if (disclosure) focus.focusDefault(disclosure);
    } : null;
    if (Number.isFinite(Number(prefs.maxSizeGB))) {
      pickRow(g, 'Largest file', 'Skip copies larger than this limit.',
        [0, 2, 4, 6, 8, 12, 16, 24, 40], Number(prefs.maxSizeGB),
        (v) => v === 0 ? 'Use quality default' : `${v} GB`, update('maxSizeGB'));
    }
    if (prefs.maxBitrateMbps !== undefined) {
      pickRow(g, 'Bitrate ceiling', 'Prefer copies within this streaming rate.',
        [0, 3, 5, 8, 12, 20, 40], Number(prefs.maxBitrateMbps || 0),
        (v) => v === 0 ? 'Use quality default' : `${v} Mbps`, update('maxBitrateMbps'));
    }
    if (prefs.preferAdaptive !== undefined) {
      toggle(g, 'Prefer adaptive streaming', 'Let playback adjust quality as the connection changes.',
        !!prefs.preferAdaptive, canPrefs ? (v) => writePrefs({ preferAdaptive: v }) : null);
    }
    if (g.querySelector('.li')) parent.appendChild(g);
  }

  function buildPlaybackTuning(parent) {
    // The two things a hub can do about a picture that stops, in the household's own words: hold a
    // window of the film in memory so a bursty torrent still plays, and refuse a copy the people
    // sharing it cannot carry. Everything here is the owner's call, and the hub takes a change without
    // a restart.
    if (setting && setting.playback) {
      const pb = setting.playback;
      const g3 = group('Playback smoothness',
        'What the hub does with the bytes of a film so it does not stop halfway. Saved the moment it is changed.');
      const ad = setting.adaptive || {};
      toggle(g3, 'Build an adaptive quality ladder',
        'On: this hub transcodes an adaptive stream, so quality can change mid-film. Off keeps playback copy-only.',
        !!ad.enabled,
        canHubSetting() ? async (v) => {
          if (await writeSettings({ adaptive: Object.assign({}, ad, { enabled: v }) })) paint();
        } : null);
      pickRow(g3, 'Ladder top quality',
        'The highest rung the ladder may offer. The client may lower it further and never upscales past the source.',
        [720, 1080, 1440, 2160], Number(ad.maxHeight || 1080),
        (v) => (Number(v) >= 2160 ? '2160p / 4K' : v + 'p'),
        canHubSetting() ? (v) => writeSettings({ adaptive: Object.assign({}, ad, { maxHeight: Number(v) }) }) : null);
      toggle(g3, 'Hold a window of the film in memory',
        pb.readAhead
          ? 'The hub reads ahead of the player into its own memory, so a P2P copy that bursts and pauses still plays like a file on a server.'
          : 'Off: bytes go straight from the P2P copy to the player, which is what it did before — a quiet swarm shows up as a frozen picture.',
        pb.readAhead !== false,
        (v) => writeSettings({ playback: Object.assign({}, pb, { readAhead: v }) }));
      pickRow(g3, 'How much of the film to hold',
        'The cushion in the hub. Bigger survives a longer pause in the swarm, and costs this box that much memory.',
        [32, 64, 96, 128, 256], Number(pb.readAheadMB), null,
        (v) => writeSettings({ playback: Object.assign({}, pb, { readAheadMB: v }) }),
        (v) => `${v} MB`);
      pickRow(g3, '…or how many seconds of picture',
        'The same cushion in seconds of this film, whichever is smaller. A big 4K copy gets a shorter window than a small one.',
        [30, 60, 90, 120, 180], Number(pb.readAheadSec), null,
        (v) => writeSettings({ playback: Object.assign({}, pb, { readAheadSec: v }) }),
        (v) => `${v} s`);
      pickRow(g3, 'Buffer before the first frame',
        'How much picture the hub reads before it starts the film. More means a slower start and a smoother ride.',
        [0, 5, 10, 15, 25, 40], Number(pb.preBufferSec), null,
        (v) => writeSettings({ playback: Object.assign({}, pb, { preBufferSec: v }) }),
        (v) => (v === 0 ? 'Start at once' : `${v} s`));
      pickRow(g3, 'How long to test a copy’s speed',
        'When Play is pressed the hub reads the copy for this long and takes its worst moment, so a copy that cannot carry its own picture is not chosen.',
        [2000, 4000, 6000, 10000], Number(pb.sustainBudgetMs), null,
        (v) => writeSettings({ playback: Object.assign({}, pb, { sustainBudgetMs: v }) }),
        (v) => `${(v / 1000).toFixed(1)} s`);
      pickRow(g3, 'Move to a smaller copy after',
        'How many slow stretches in a row before the hub switches the viewer to another copy without asking.',
        [1, 2, 3, 4], Number(pb.starvedWindows), null,
        (v) => writeSettings({ playback: Object.assign({}, pb, { starvedWindows: v }) }),
        (v) => (v === 1 ? 'One slow stretch' : `${v} slow stretches`));
      parent.appendChild(g3);
    }
  }

  function buildLive(parent, shared, inline = false) {
    if (!setting?.live) return;
    const g = inline ? parent : group('Live TV');
    if (shared) openRow(g, 'Live TV playlist',
      'The M3U address this hub reads. Type it in; the channel manager chooses which of its channels this house keeps.',
      async () => {
        const url = await ctx.enterText({
          title: 'Live TV playlist',
          reason: 'An M3U address. The hub reads it, then the channel manager lets you choose what to keep.',
          placeholder: 'https://example.org/playlist.m3u',
          initial: setting.live.playlist || '',
          action: 'Save',
          validate: (v) => (!v ? 'Type an address first.'
            : !/^https?:\/\//i.test(v) ? 'That has to start with http:// or https://.' : null),
        });
        if (url === null) return;
        if (await writeSettings({ live: Object.assign({}, setting.live, { playlist: url }) })) paint();
      },
      { valueText: setting.live.playlist || 'Not set' });

    // A channel line-up is hundreds of rows. It gets its own screen rather than a wall of switches here:
    // the thing an owner needs to see is the list, its order and what is on, not a summary of counts.
    if (!shared && profileLiveAllowed) {
      openRow(g, 'Live TV channels', 'Show, hide and reorder channels for this profile.',
        () => ctx.navigate('channels'), { valueText: 'Channels and order' });
    }
    if (!inline && g.querySelector('.li')) parent.appendChild(g);
  }

  function buildHome(parent) {
    const canHub = !!caps.settingsAdmin;

    // Which shelves a home screen shows is the owner's call, not the hub's: one household wants a live
    // TV row, another never watches television and would rather it were not there at all. A backend that
    // hosts no rows (a standalone app with nothing installed yet) reports none, and this whole section
    // stays off the page rather than showing an empty list of choices.
    if (rowList && rowList.length && caps.settingsAdmin) {
      const g = group('Home rows', 'Turning a shelf off removes it from the home screen for everyone. The order here is the order the home draws.');
      const hidden = new Set(((setting.rows || {}).hidden) || []);
      const named = ((setting.rows || {}).order) || [];
      const orderOf = () => {
        const listed = named.filter((id) => rowList.some((r) => r.id === id));
        return [...listed, ...rowList.map((r) => r.id).filter((id) => !listed.includes(id))];
      };
      const writeRows = (patch) => writeSettings({ rows: Object.assign({}, setting.rows, patch) });

      for (const id of orderOf()) {
        const row = rowList.find((r) => r.id === id);
        if (!row) continue;
        const title = row.title || row.id;
        actionRow(g, title,
          row.scope === 'all' ? 'Shown to every profile'
            : row.scope === 'kids' ? 'Kids profiles only' : 'Adult profiles only',
          {
            valueText: hidden.has(row.id) ? 'Hidden' : 'On Home',
            actions: () => {
              const seq = orderOf();
              const at = seq.indexOf(row.id);
              const acts = [{
                label: hidden.has(row.id) ? `Show ${title} on Home` : `Hide ${title} from Home`,
                run: async () => {
                  if (hidden.has(row.id)) hidden.delete(row.id); else hidden.add(row.id);
                  if (await writeRows({ hidden: [...hidden] })) paint();
                },
              }];
              if (at > 0) acts.push({
                label: `Move ${title} earlier`,
                run: async () => {
                  const to = seq.slice();
                  to.splice(at, 1); to.splice(at - 1, 0, row.id);
                  if (await writeRows({ order: to })) paint();
                },
              });
              if (at >= 0 && at < seq.length - 1) acts.push({
                label: `Move ${title} later`,
                run: async () => {
                  const to = seq.slice();
                  to.splice(at, 1); to.splice(at + 1, 0, row.id);
                  if (await writeRows({ order: to })) paint();
                },
              });
              return acts;
            },
          });
      }
      parent.appendChild(g);
    }

    // A category is a shelf the owner makes out of a catalogue the hub already carries. It sits beside
    // Home rows because it is the same decision — what appears on the home screen — but a hundred genres
    // do not belong in a wall of switches here: the screen that can reorder and rename them is its own.
    if (setting && canHub && (Array.isArray(catalogOptions) || Array.isArray(setting.categories))) {
      const cats = Array.isArray(setting.categories) ? setting.categories : [];
      const opts = Array.isArray(catalogOptions) ? catalogOptions : [];
      const on = cats.filter((c) => c.enabled !== false).length;
      const g = group('Categories', 'Shelves built from a catalogue or genre, added by you and drawn under the home rows in your order.');
      openRow(g, 'Your categories',
        !cats.length ? 'None yet — add one from any catalogue this hub carries.'
          : `${on} shown of ${cats.length} · ${opts.length} catalogue${opts.length === 1 ? '' : 's'} to choose from`,
        () => ctx.navigate('categories'),
        { valueText: cats.length ? `${cats.length} made` : 'none yet' });
      if (!opts.length) {
        g.appendChild(el('p', { class: 'note', text: 'No add-on is publishing a catalogue right now. Categories you already made stay in the list; install or enable a source to add more.' }));
      }
      parent.appendChild(g);
    }
  }

  function buildHousehold(parent) {
    if (!guardHousehold(parent)) return;
    buildHome(parent);
    buildLive(parent, true);
  }

  function buildDebrid(parent) {
    if (setting && setting.debrid) {
      const d = setting.debrid;
      const info = debridInfo || {};
      const list = Array.isArray(info.providers) && info.providers.length
        ? info.providers
        : [{ id: 'real-debrid', label: 'Real-Debrid' }];
      const only = list.length === 1 ? list[0] : null;
      const tokenSet = d.tokenSet === true || info.tokenSet === true;
      const gD = group('Debrid / direct',
        'Optional. With your own debrid account, the hub asks the service to turn a P2P link or a file-host link into an ordinary HTTP stream, so it starts without a P2P engine on the hub. Off by default; with no token nothing changes.');
      toggle(gD, 'Use a debrid account',
        d.enabled
          ? 'On: the hub tries your provider before the P2P gateway and falls through if it cannot answer.'
          : 'Off: P2P copies use the gateway and host links play as they are.',
        !!d.enabled,
        canHubSetting() ? async (v) => {
          // Enabling an account with no provider chosen cannot work. With one adapter available, choose
          // it here so the switch is not a control that silently does nothing.
          const provider = d.provider || (only ? only.id : '');
          if (await writeSettings({ debrid: Object.assign({}, d, { enabled: v, provider }) })) paint();
        } : null);
      pickRow(gD, 'Provider', only
        ? 'This build has one debrid adapter installed.'
        : 'Which service this hub asks first for magnets and host links.',
        list.map((x) => x.id), d.provider || (only ? only.id : ''),
        (id) => (list.find((x) => x.id === id) || {}).label || id,
        canHubSetting() ? (id) => writeSettings({ debrid: Object.assign({}, d, { provider: id }) }) : null);
      actionRow(gD, 'Account token',
        tokenSet
          ? 'A token is stored on this hub. It is never shown again or sent to a browser.'
          : 'No token stored. Paste the private API token from your provider account.',
        {
          valueText: tokenSet ? 'stored' : 'not set',
          actions: () => {
            const acts = [{
              label: tokenSet ? 'Change the token' : 'Set the token',
              run: async () => {
                const provider = list.find((p) => p.id === d.provider) || only;
                const token = await ctx.enterText({
                  title: 'Debrid token',
                  reason: 'The private API token from your ' + ((provider && provider.label) || 'debrid')
                    + ' account. It is kept in this hub’s settings file and only sent to that provider.',
                  placeholder: 'Paste the token',
                  initial: '',
                  action: 'Save',
                  validate: (v) => (!v ? 'Paste the token first.'
                    : v.length < 8 ? 'That looks too short to be an API token.' : null),
                });
                if (token === null) return;
                if (await writeSettings({ debrid: Object.assign({}, d, { token }) })) paint();
              },
            }];
            if (tokenSet) acts.push({
              label: 'Remove the token', danger: true,
              run: async () => {
                // null is the explicit erase; an empty token from this screen would mean "keep it".
                if (await writeSettings({ debrid: Object.assign({}, d, { token: null }) })) paint();
              },
            });
            return acts;
          },
        });
      if (d.enabled && info.note) gD.appendChild(el('p', { class: 'note', text: info.note }));
      if (info.last && info.last.ok === false && info.last.reason) {
        gD.appendChild(el('p', { class: 'note', text: 'Last attempt: ' + info.last.reason }));
      }
      parent.appendChild(gD);
    }
  }

  function canHubSetting() { return !!caps.settingsAdmin; }

  /* ----------------------------------------------------------------- add-ons */

  /* The source registry is Hub-owned. Reviewed entries are repository-owned declarations rather than a
     remote marketplace; manual URLs are deliberately separate, advanced, and visibly unreviewed. */
  function sourceDirectoryString(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function uniqueSourceDirectoryValues(values) {
    const seen = new Set();
    for (const value of values || []) {
      const clean = sourceDirectoryString(value);
      if (clean) seen.add(clean);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }

  function sourceDirectoryEntries() {
    const entries = reviewedDirectory && Array.isArray(reviewedDirectory.entries)
      ? reviewedDirectory.entries : reviewed;
    return Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry === 'object') : [];
  }

  function sourceDirectoryResources(source) {
    const names = [];
    for (const resource of (source && Array.isArray(source.resources) ? source.resources : [])) {
      names.push(typeof resource === 'string' ? resource : resource && resource.name);
    }
    return uniqueSourceDirectoryValues(names);
  }

  function sourceDirectoryTypes(source) {
    const types = Array.isArray(source && source.types) ? source.types.slice() : [];
    for (const resource of (source && Array.isArray(source.resources) ? source.resources : [])) {
      if (resource && typeof resource === 'object' && Array.isArray(resource.types)) types.push(...resource.types);
    }
    return uniqueSourceDirectoryValues(types);
  }

  function sourceDirectoryCategories(source) {
    return uniqueSourceDirectoryValues(source && Array.isArray(source.categories) ? source.categories : []);
  }

  function sourceDirectoryLabel(value) {
    const clean = sourceDirectoryString(value);
    if (!clean) return 'Source';
    return clean.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  function sourceDirectoryValues(kind) {
    const key = kind === 'category' ? 'categories' : 'types';
    const supplied = reviewedDirectory && reviewedDirectory.filters && Array.isArray(reviewedDirectory.filters[key])
      ? reviewedDirectory.filters[key] : [];
    const derived = [];
    for (const source of sourceDirectoryEntries()) {
      derived.push(...(kind === 'category' ? sourceDirectoryCategories(source) : sourceDirectoryTypes(source)));
    }
    return uniqueSourceDirectoryValues([...supplied, ...derived]);
  }

  function sourceDirectoryIsInstalled(source) {
    if (!source) return false;
    if (source.installed === true || (source.install && source.install.installed === true)) return true;
    return reviewedInstalledHere.has(String(source.id || ''));
  }

  function sourceDirectoryInstallUnavailable(source) {
    return !!(source && source.install && source.install.available === false);
  }

  /** Config-required sources never turn into a manual-URL path: the only alternative is a short-lived code. */
  function sourceSetupAvailable(source) {
    const setup = source && source.install && source.install.setup;
    return !!(source && source.install && source.install.reason === 'configuration-required'
      && setup && setup.available === true && setup.method === 'web-code');
  }

  function sourceDirectoryInstallUnavailableMessage(source) {
    if (source && source.install && source.install.reason === 'configuration-required') {
      return sourceSetupAvailable(source)
        ? 'This source needs browser setup. Start a short-lived setup code; configuration details never appear on the TV.'
        : 'This source needs setup that this Hub cannot complete yet. Installation is not available from this screen.';
    }
    return 'This reviewed source is not available to install from this Hub right now.';
  }

  function sourceDirectoryDescription(source) {
    const description = sourceDirectoryString(source && source.description);
    if (description) return description.slice(0, 320);
    const types = sourceDirectoryTypes(source);
    const resources = sourceDirectoryResources(source);
    if (types.length && resources.length) {
      return `${types.map(sourceDirectoryLabel).join(' and ')} through ${resources.map(sourceDirectoryLabel).join(' and ')}.`;
    }
    return 'The Hub checks this source’s reviewed identity and capability contract during installation.';
  }

  function sourceDirectoryMatches(source) {
    if (sourceDirectoryCategory && !sourceDirectoryCategories(source).includes(sourceDirectoryCategory)) return false;
    if (sourceDirectoryType && !sourceDirectoryTypes(source).includes(sourceDirectoryType)) return false;
    const query = sourceDirectoryQuery.trim().toLocaleLowerCase();
    if (!query) return true;
    const searchable = [
      source && source.id,
      source && source.name,
      source && source.description,
      ...sourceDirectoryCategories(source),
      ...sourceDirectoryTypes(source),
      ...sourceDirectoryResources(source),
    ].map(sourceDirectoryString).join(' ').toLocaleLowerCase();
    return searchable.includes(query);
  }

  function reviewedDirectoryResults() {
    return sourceDirectoryEntries().filter(sourceDirectoryMatches)
      .sort((a, b) => String(a.name || a.id || '').localeCompare(String(b.name || b.id || '')));
  }

  function applyReviewedDirectory(reply) {
    reviewed = Array.isArray(reply && reply.reviewed) ? reply.reviewed : [];
    reviewedDirectory = reply && reply.directory && typeof reply.directory === 'object' ? reply.directory : null;
    // A fresh directory response is authoritative when it supplies install state. The local marker only
    // bridges legacy Hub responses between a successful install and the next directory read.
    if (reviewedDirectory && Array.isArray(reviewedDirectory.entries)
      && reviewedDirectory.entries.some((entry) => entry && Object.prototype.hasOwnProperty.call(entry, 'installed'))) {
      reviewedInstalledHere.clear();
    }
    reviewedDirectoryState = reply ? 'ready' : 'unavailable';
    resetSourceDirectoryPaging('curated');
  }

  async function refreshReviewedDirectory() {
    if (reviewedDirectoryState === 'refreshing') return;
    reviewedDirectoryState = 'refreshing';
    try {
      applyReviewedDirectory(await api.reviewedAddons());
      ctx.toast('Reviewed source directory refreshed');
    } catch (e) {
      reviewedDirectoryState = 'unavailable';
      ctx.toast('The Hub could not refresh its reviewed source directory');
    }
    if (root.isConnected && (!ctx.route || !ctx.route() || ctx.route().name === 'settings')) paint();
  }

  /* Community entries are intentionally handled as a second, non-endorsed data model.  Do not reuse
     the reviewed install marker or trust copy here: a similar card shape must never erase the source's
     provenance from either a mouse or remote viewer. */
  function communityDirectoryEntries() {
    return communityDirectory && Array.isArray(communityDirectory.entries)
      ? communityDirectory.entries.filter((entry) => entry && typeof entry === 'object') : [];
  }

  function applyCommunityDirectory(reply) {
    communityDirectory = reply && typeof reply === 'object' ? reply : null;
    const entries = communityDirectoryEntries();
    if (communityDirectory && Array.isArray(communityDirectory.entries)) {
      // The Hub's installed flag wins over the short visit-local acknowledgement after a refresh.
      if (entries.some((entry) => Object.prototype.hasOwnProperty.call(entry, 'installed'))) {
        communityInstalledHere.clear();
      }
      communityDirectoryState = 'ready';
    } else {
      communityDirectoryState = 'unavailable';
    }
    resetSourceDirectoryPaging('community');
  }

  async function refreshCommunityDirectory({ quiet = false } = {}) {
    if (communityDirectoryState === 'refreshing') return;
    communityDirectoryState = 'refreshing';
    try {
      applyCommunityDirectory(await api.communityAddonDirectory());
      if (!quiet) ctx.toast('Community source directory refreshed');
    } catch (e) {
      communityDirectoryState = 'unavailable';
      if (!quiet) ctx.toast('The Hub could not refresh its community source directory');
    }
    const at = focus.getFocus();
    if (root.isConnected && sourceDirectoryLane === 'community'
      && (!ctx.route || !ctx.route() || ctx.route().name === 'settings')
      && (!at || root.contains(at))) paint();
  }

  function communityDirectoryTypes() {
    const supplied = communityDirectory && communityDirectory.filters
      && Array.isArray(communityDirectory.filters.types) ? communityDirectory.filters.types : [];
    const derived = [];
    for (const source of communityDirectoryEntries()) derived.push(...sourceDirectoryTypes(source));
    return uniqueSourceDirectoryValues([...supplied, ...derived]);
  }

  function communityDirectoryIsInstalled(source) {
    if (!source) return false;
    return source.installed === true || communityInstalledHere.has(String(source.id || ''));
  }

  function communityDirectoryInstallUnavailable(source) {
    return !!(source && (source.configurationRequired === true
      || (source.install && source.install.available === false)));
  }

  function communityDirectoryInstallUnavailableMessage(source) {
    if (source && (source.configurationRequired === true
      || (source.install && source.install.reason === 'configuration-required'))) {
      return sourceSetupAvailable(source)
        ? 'This Community source needs browser setup. It remains unreviewed and still requires acknowledgement.'
        : 'This community source requires configuration that this Hub cannot safely complete. Installation is unavailable here.';
    }
    return 'This community source is not currently available to install from this Hub.';
  }

  function communityDirectoryDescription(source) {
    const description = sourceDirectoryString(source && source.description);
    return description.slice(0, 320)
      || 'A community-published source. It is not reviewed or endorsed by this Hub.';
  }

  function communityDirectoryMatches(source) {
    if (communityDirectoryType && !sourceDirectoryTypes(source).includes(communityDirectoryType)) return false;
    const query = communityDirectoryQuery.trim().toLocaleLowerCase();
    if (!query) return true;
    const searchable = [
      source && source.id,
      source && source.name,
      source && source.description,
      ...sourceDirectoryTypes(source),
      ...sourceDirectoryResources(source),
    ].map(sourceDirectoryString).join(' ').toLocaleLowerCase();
    return searchable.includes(query);
  }

  function communityDirectoryResults() {
    return communityDirectoryEntries().filter(communityDirectoryMatches)
      .sort((a, b) => String(a.name || a.id || '').localeCompare(String(b.name || b.id || '')));
  }

  function communityDirectorySafetyTags(source) {
    const tags = [{ label: 'Community · unreviewed', tone: 'community' }];
    if (source && source.adult === true) tags.push({ label: 'Adult material', tone: 'attention' });
    if (source && source.p2p === true) tags.push({ label: 'P2P', tone: 'attention' });
    if (source && source.configurationRequired === true) tags.push({ label: 'Setup required', tone: 'unavailable' });
    else if (source && source.configurable === true) tags.push({ label: 'May need setup', tone: 'muted' });
    return tags;
  }

  function selectSourceDirectoryLane(lane) {
    if (lane !== 'curated' && lane !== 'community') return;
    resetSourceDirectoryPaging();
    sourceDirectoryLane = lane;
    // Lane contents are mutually exclusive. Repainting removes the other directory from the focus
    // engine instead of visually hiding hundreds of stale remote stops behind this list.
    paint();
    const currentLane = pane.querySelector(`[data-source-directory-lane="${lane}"]`);
    if (currentLane) focus.focusDefault(currentLane);
  }

  function sourceDirectoryLanePicker() {
    const lanes = el('div', { class: 'source-directory-lanes', role: 'tablist', 'data-nav': 'h',
      'aria-label': 'Source directory trust lane' });
    const lane = (id, label, note) => {
      const selected = sourceDirectoryLane === id;
      const button = el('button', {
        class: `source-directory-lane${selected ? ' on' : ''}`,
        type: 'button', role: 'tab', 'aria-selected': selected ? 'true' : 'false',
        'data-source-directory-lane': id,
        'aria-label': `${label}. ${note}`,
        onclick: () => selectSourceDirectoryLane(id),
      }, el('span', { class: 'source-directory-lane-label', text: label }),
      el('span', { class: 'source-directory-lane-note', text: note }));
      focus.focusable(button);
      return button;
    };
    lanes.appendChild(lane('curated', 'Curated', 'Reviewed by this Hub'));
    lanes.appendChild(lane('community', 'Community', 'Unreviewed listings'));
    return lanes;
  }

  /**
   * A directory is a catalogue, not a one-screen list.  Keeping a bounded page means filters answer
   * immediately on lower-memory TVs and browser scroll stays responsive when a Hub exposes hundreds of
   * descriptors.  Pages are deliberately explicit instead of auto-loading on scroll: the next work is
   * always a named, keyboard-reachable choice and never surprises a remote user by moving the target.
   */
  function resetSourceDirectoryPaging(lane = 'all') {
    if (lane === 'all' || lane === 'curated') reviewedDirectoryVisible = SOURCE_DIRECTORY_PAGE_SIZE;
    if (lane === 'all' || lane === 'community') communityDirectoryVisible = SOURCE_DIRECTORY_PAGE_SIZE;
  }

  function sourceDirectoryPageLimit(lane) {
    return lane === 'community' ? communityDirectoryVisible : reviewedDirectoryVisible;
  }

  function showMoreSourceDirectoryEntries(lane) {
    if (lane === 'community') communityDirectoryVisible += SOURCE_DIRECTORY_PAGE_SIZE;
    else reviewedDirectoryVisible += SOURCE_DIRECTORY_PAGE_SIZE;
  }

  function sourceDirectoryResultCount(label, shown, total) {
    const noun = total === 1 ? 'source' : 'sources';
    if (!total) return `No ${label} ${noun}`;
    return shown < total
      ? `Showing ${shown} of ${total} ${label} ${noun}`
      : `${total} ${label} ${noun}`;
  }

  /**
   * Draw only the directory page the viewer asked to see.  The card maker owns provenance and install
   * copy, while this shared pager owns nothing but bounded DOM work and an honest count.  That separation
   * keeps Curated and Community trust rules distinct even though both benefit from the same performance
   * behaviour.
   */
  function renderSourceDirectoryPage({ lane, label, results, list, count, emptyText, makeCard }) {
    const render = (focusIndex = -1) => {
      const shown = Math.min(results.length, sourceDirectoryPageLimit(lane));
      const visible = results.slice(0, shown);
      count.textContent = sourceDirectoryResultCount(label, visible.length, results.length);
      list.textContent = '';

      if (!visible.length) {
        list.appendChild(el('div', { class: 'source-directory-empty', role: 'status', text: emptyText }));
        return;
      }

      visible.forEach((source, index) => {
        const card = makeCard(source);
        card.dataset.sourceDirectoryCardIndex = String(index);
        list.appendChild(card);
      });

      if (shown < results.length) {
        const remaining = results.length - shown;
        const next = Math.min(SOURCE_DIRECTORY_PAGE_SIZE, remaining);
        const more = el('button', {
          class: 'btn line source-directory-more', type: 'button', 'data-nav': 'h',
          text: `Show ${next} more`,
          'aria-label': `Show ${next} more ${label} sources. ${remaining} remain.`,
          onclick: () => {
            const firstNewIndex = shown;
            showMoreSourceDirectoryEntries(lane);
            render(firstNewIndex);
          },
        });
        focus.focusable(more);
        list.appendChild(more);
      }

      if (focusIndex >= 0) {
        const nextCard = list.querySelector(`[data-source-directory-card-index="${focusIndex}"]`);
        if (nextCard) focus.setFocus(nextCard);
      }
    };
    render();
  }

  function sourceDirectoryFact(label, content) {
    return el('div', { class: 'source-detail-fact' },
      el('span', { class: 'source-detail-fact-label', text: label }),
      el('span', { class: 'source-detail-fact-value', text: content }));
  }

  /**
   * Complete an opaque code on the web. The configured address is typed into the browser only after
   * the owner has independently completed the publisher's flow; the TV and directory never receive
   * it, and the Hub validates it against the original source origin before it reaches addons.add.
   */
  async function finishSourceSetupCode(initialCode = '') {
    const code = await ctx.enterText({
      title: 'Finish source setup',
      reason: 'Enter the short setup code shown on the TV. It expires after ten minutes and can be used only once.',
      placeholder: 'SCX-XXXX-XXXX-XXXX',
      initial: initialCode,
      action: 'Find setup',
    }, { valueText: initialCode || 'Enter code' });
    if (code === null) return false;
    let setupReply;
    try {
      setupReply = await withSettingsAdmin(ctx, () => api.sourceSetup(code), setting && setting.lock);
      if (setupReply === null) return false;
    } catch (e) {
      ctx.toast((e && e.body && e.body.error) || 'That setup code is unavailable or expired');
      return false;
    }
    const setup = setupReply && setupReply.setup;
    if (!setup || !setup.code || !setup.source) {
      ctx.toast('That setup code did not return a safe source handoff');
      return false;
    }
    if (setup.state === 'completed') {
      ctx.toast(`${setup.source.name || 'Source'} setup is already complete`);
      return true;
    }
    const configuredManifest = await ctx.enterText({
      title: `Finish ${setup.source.name || 'source'} setup`,
      reason: `Complete the publisher's configuration in a trusted browser window, then paste its configured public manifest address here. This address is kept server-side and is never sent to the TV. Code: ${setup.code}`,
      placeholder: 'https://…/manifest.json',
      initial: '',
      action: 'Verify and install',
    }, { valueText: 'Paste manifest' });
    if (configuredManifest === null) return false;
    try {
      const result = await withSettingsAdmin(ctx,
        () => api.completeSourceSetup(setup.code, configuredManifest), setting && setting.lock);
      if (result === null) return false;
      installed = (result && result.addons) || installed;
      reviewedInstalledHere.clear();
      communityInstalledHere.clear();
      ctx.toast(`${setup.source.name || 'Source'} configured and installed`);
      paint();
      return true;
    } catch (e) {
      ctx.toast((e && e.body && e.body.error) || 'The configured source could not be installed');
      return false;
    }
  }

  async function startReviewedSourceSetup(source) {
    try {
      const reply = await withSettingsAdmin(ctx,
        () => api.startReviewedSourceSetup(source.id), setting && setting.lock);
      if (reply === null || !reply.setup || !reply.setup.code) return;
      await finishSourceSetupCode(reply.setup.code);
    } catch (e) {
      ctx.toast((e && e.body && e.body.error) || 'The secure setup could not be started');
    }
  }

  async function startCommunitySourceSetup(source) {
    try {
      const reply = await withSettingsAdmin(ctx,
        () => api.startCommunitySourceSetup(source.id, true), setting && setting.lock);
      if (reply === null || !reply.setup || !reply.setup.code) return;
      await finishSourceSetupCode(reply.setup.code);
    } catch (e) {
      ctx.toast((e && e.body && e.body.error) || 'The secure Community setup could not be started');
    }
  }

  /** Details remain a review step. The install request is only reachable after a second, named consent. */
  function openReviewedSourceDetail(source, returnFocus) {
    const box = el('div', { class: 'mbox source-detail', role: 'dialog', 'aria-modal': 'true' });
    let phase = 'details';
    let installing = false;
    let failure = '';

    const close = () => ctx.closeModals();
    const render = () => {
      box.textContent = '';
      const closeButton = el('button', {
        class: 'mclose', type: 'button', text: '✕', 'aria-label': 'Close source details', title: 'Close', onclick: close,
      });
      focus.focusable(closeButton);
      box.appendChild(closeButton);

      const installedHere = sourceDirectoryIsInstalled(source);
      const installUnavailable = sourceDirectoryInstallUnavailable(source);
      const types = sourceDirectoryTypes(source);
      const categories = sourceDirectoryCategories(source);
      const resources = sourceDirectoryResources(source);
      box.appendChild(el('div', { class: 'source-detail-kicker', text: installedHere
        ? 'Installed reviewed source' : installUnavailable ? 'Setup required' : 'Reviewed source' }));
      box.appendChild(el('h2', { text: source.name || source.id || 'Reviewed source' }));
      box.appendChild(el('p', { class: 'source-detail-description', text: sourceDirectoryDescription(source) }));
      box.appendChild(el('div', { class: 'source-detail-facts' },
        sourceDirectoryFact('Review', 'Listed and capability-checked by this Hub'),
        sourceDirectoryFact('Version', source.version ? `v${source.version}` : 'Version not supplied'),
        types.length ? sourceDirectoryFact('Supports', types.map(sourceDirectoryLabel).join(' · ')) : null,
        resources.length ? sourceDirectoryFact('Provides', resources.map(sourceDirectoryLabel).join(' · ')) : null,
        categories.length ? sourceDirectoryFact('Categories', categories.map(sourceDirectoryLabel).join(' · ')) : null,
      ));
      if (installUnavailable) {
        box.appendChild(el('p', { class: 'source-detail-unavailable', role: 'status',
          text: sourceDirectoryInstallUnavailableMessage(source) }));
      } else if (source.configurationRequired === true) {
        box.appendChild(el('p', { class: 'source-detail-notice', text: 'This source declares that it may need additional setup after installation.' }));
      }
      if (failure) box.appendChild(el('p', { class: 'source-detail-error', role: 'alert', text: failure }));

      const foot = el('div', { class: 'mfoot source-detail-actions' });
      const cancel = el('button', {
        class: 'btn line', type: 'button', text: phase === 'confirm' ? 'Back' : 'Close', onclick: () => {
          if (phase === 'confirm') { phase = 'details'; failure = ''; render(); }
          else close();
        },
      });
      focus.focusable(cancel);
      foot.appendChild(cancel);

      if (installedHere) {
        box.appendChild(el('p', { class: 'source-detail-installed', text: 'Installed on this Hub. Manage it in Installed sources below.' }));
      } else if (installUnavailable) {
        if (sourceSetupAvailable(source)) {
          const startSetup = el('button', {
            class: 'btn white', type: 'button', text: 'Start secure browser setup', onclick: () => {
              close();
              startReviewedSourceSetup(source);
            },
          });
          startSetup.dataset.directoryPrimary = 'true';
          focus.focusable(startSetup);
          foot.appendChild(startSetup);
        }
      } else if (phase === 'details') {
        const reviewInstall = el('button', {
          class: 'btn white', type: 'button', text: 'Review install', onclick: () => { phase = 'confirm'; failure = ''; render(); },
        });
        reviewInstall.dataset.directoryPrimary = 'true';
        focus.focusable(reviewInstall);
        foot.appendChild(reviewInstall);
      } else {
        box.appendChild(el('p', {
          class: 'source-detail-consent',
          text: `Install ${source.name || source.id || 'this source'} on this Hub? The Hub will retrieve and verify the approved manifest. No address is entered or copied from this screen.`,
        }));
        const install = el('button', {
          class: 'btn white', type: 'button', text: installing ? 'Installing…' : 'Install source',
          disabled: installing, onclick: async () => {
            if (installing) return;
            installing = true;
            failure = '';
            render();
            try {
              const result = await withSettingsAdmin(ctx,
                () => api.installReviewedAddon(source.id), setting && setting.lock);
              if (result === null) {
                phase = 'details';
                failure = 'Installation was not completed.';
                return;
              }
              installed = (result && result.addons) || installed;
              reviewedInstalledHere.add(String(source.id || ''));
              ctx.closeModals();
              ctx.toast(`${source.name || 'Source'} installed`);
              paint();
              return;
            } catch (e) {
              failure = (e && e.body && e.body.error) || 'The reviewed source could not be installed';
            } finally {
              installing = false;
              if (box.isConnected) render();
            }
          },
        });
        if (!installing) {
          install.dataset.directoryPrimary = 'true';
          focus.focusable(install);
        }
        foot.appendChild(install);
      }
      box.appendChild(foot);
      const primary = box.querySelector('[data-directory-primary]') || cancel || closeButton;
      if (primary) focus.focusDefault(primary);
    };

    ctx.mountModal(box, () => {
      if (returnFocus && returnFocus.isConnected) focus.setFocus(returnFocus, { scroll: false });
    });
    render();
  }

  function buildReviewedSourceDirectory(parent, { embedded = false } = {}) {
    const g = embedded ? el('div', { class: 'source-directory-lane-body' }) : group('Reviewed source directory',
      'Browse sources this Hub has reviewed. Opening a source shows its capabilities first; installation always asks for an explicit confirmation.');
    const all = sourceDirectoryEntries();

    if (reviewedDirectoryState === 'unavailable' && !all.length) {
      g.appendChild(el('div', { class: 'source-directory-empty source-directory-error', role: 'status',
        text: 'The Hub did not return a reviewed source directory. Advanced manual addresses remain separate and are not a substitute for reviewed entries.' }));
      openRow(g, 'Retry reviewed directory', 'Ask this Hub for its reviewed source list again.', refreshReviewedDirectory, { valueText: 'Retry' });
      parent.appendChild(g);
      return;
    }

    if (!all.length) {
      // The empty directory is intentional. Leaving the lane out makes discovery look broken and can
      // encourage an owner to mistake an arbitrary URL for a recommendation.
      g.appendChild(el('div', { class: 'source-directory-empty', role: 'status',
        text: 'This Hub has not listed any curated sources yet. Community listings and advanced manual addresses remain separate.' }));
      parent.appendChild(g);
      return;
    }

    openRow(g, 'Search reviewed sources',
      'Find a source by name, category, capability, or description.',
      async () => {
        const next = await ctx.enterText({
          title: 'Search reviewed sources',
          reason: 'Search the Hub’s reviewed directory. A keyboard can type or paste; a TV remote uses the on-screen keys.',
          placeholder: 'Name, category, or capability',
          initial: sourceDirectoryQuery,
          action: 'Show results',
        });
        if (next === null) return;
        sourceDirectoryQuery = next.trim().slice(0, 120);
        resetSourceDirectoryPaging('curated');
        paint();
      }, { valueText: sourceDirectoryQuery || 'All' });

    const categories = sourceDirectoryValues('category');
    if (categories.length) {
      pickRow(g, 'Category', 'Narrow the reviewed directory by its Hub-supplied category.',
        ['', ...categories], sourceDirectoryCategory,
        (value) => value ? sourceDirectoryLabel(value) : 'Any category',
        (value) => { sourceDirectoryCategory = value; resetSourceDirectoryPaging('curated'); paint(); });
    }
    const types = sourceDirectoryValues('type');
    if (types.length) {
      pickRow(g, 'Content type', 'Show sources that support a particular kind of content.',
        ['', ...types], sourceDirectoryType,
        (value) => value ? sourceDirectoryLabel(value) : 'Any content type',
        (value) => { sourceDirectoryType = value; resetSourceDirectoryPaging('curated'); paint(); });
    }
    if (sourceDirectoryQuery || sourceDirectoryCategory || sourceDirectoryType) {
      openRow(g, 'Clear directory filters', 'Return to every reviewed source in this Hub.', () => {
        sourceDirectoryQuery = '';
        sourceDirectoryCategory = '';
        sourceDirectoryType = '';
        resetSourceDirectoryPaging('curated');
        paint();
      }, { valueText: 'Clear' });
    }

    const results = reviewedDirectoryResults();
    const resultCount = el('span', {
      class: 'source-directory-result-count', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true',
    });
    g.appendChild(el('div', { class: 'source-directory-result-head' },
      resultCount,
      reviewedDirectoryState === 'refreshing'
        ? el('span', { class: 'source-directory-refreshing', text: 'Refreshing…' })
        : reviewedDirectoryState === 'unavailable'
          ? el('span', { class: 'source-directory-unavailable', text: 'Refresh unavailable · showing the last list' })
          : null));
    const list = el('div', { class: 'source-directory-results' });
    renderSourceDirectoryPage({
      lane: 'curated', label: 'reviewed', results, list, count: resultCount,
      emptyText: 'No reviewed sources match these filters. Clear them to browse the complete directory.',
      makeCard: (source) => {
        const installedHere = sourceDirectoryIsInstalled(source);
        const installUnavailable = sourceDirectoryInstallUnavailable(source);
        const tags = [
          ...sourceDirectoryCategories(source),
          ...sourceDirectoryTypes(source),
        ].slice(0, 5);
        const card = el('button', {
          class: 'source-directory-card li act', type: 'button', 'data-nav': 'h',
          'aria-label': `${source.name || source.id || 'Reviewed source'}. ${installedHere
            ? 'Installed.' : installUnavailable ? 'Setup required. Open details.' : 'Reviewed source. Open details.'}`,
        },
        el('div', { class: 'source-directory-card-main' },
          el('div', { class: 'source-directory-card-head' },
            el('span', { class: 'source-directory-card-name', text: source.name || source.id || 'Reviewed source' }),
            el('span', { class: `source-directory-state${installedHere ? ' installed' : installUnavailable ? ' unavailable' : ''}`,
              text: installedHere ? 'Installed' : installUnavailable ? 'Setup required' : 'Reviewed' })),
          el('span', { class: 'source-directory-card-description', text: sourceDirectoryDescription(source) })),
        el('div', { class: 'source-directory-tags' },
          ...tags.map((tag) => el('span', { class: 'source-directory-tag', text: sourceDirectoryLabel(tag) })),
          source.version ? el('span', { class: 'source-directory-version', text: `v${source.version}` }) : null));
        card.onclick = () => openReviewedSourceDetail(source, card);
        focus.focusable(card);
        return card;
      },
    });
    g.appendChild(list);
    parent.appendChild(g);
  }

  /** Community source detail keeps the non-endorsement acknowledgement separate from reviewed installs. */
  function openCommunitySourceDetail(source, returnFocus) {
    const box = el('div', { class: 'mbox source-detail community-source-detail', role: 'dialog', 'aria-modal': 'true' });
    let phase = 'details';
    let acknowledged = false;
    let installing = false;
    let failure = '';

    const close = () => ctx.closeModals();
    const render = (restore = '') => {
      box.textContent = '';
      const closeButton = el('button', {
        class: 'mclose', type: 'button', text: '✕', 'aria-label': 'Close community source details', title: 'Close', onclick: close,
      });
      focus.focusable(closeButton);
      box.appendChild(closeButton);

      const installedHere = communityDirectoryIsInstalled(source);
      const installUnavailable = communityDirectoryInstallUnavailable(source);
      const setupAvailable = sourceSetupAvailable(source);
      const types = sourceDirectoryTypes(source);
      const resources = sourceDirectoryResources(source);
      const safety = [];
      if (source && source.adult === true) safety.push('May include adult material');
      if (source && source.p2p === true) safety.push('Uses peer-to-peer delivery');
      if (!safety.length) safety.push('No adult or peer-to-peer indicator was supplied');

      box.appendChild(el('div', { class: 'source-detail-kicker community', text: installedHere
        ? 'Installed community source' : installUnavailable ? 'Community source · setup required' : 'Community source · unreviewed' }));
      box.appendChild(el('h2', { text: source.name || source.id || 'Community source' }));
      box.appendChild(el('p', { class: 'source-detail-description', text: communityDirectoryDescription(source) }));
      box.appendChild(el('div', { class: 'source-detail-facts' },
        sourceDirectoryFact('Trust', 'Community-published · not reviewed or endorsed by this Hub'),
        sourceDirectoryFact('Version', source.version ? `v${source.version}` : 'Version not supplied'),
        sourceDirectoryFact('Safety signals', safety.join(' · ')),
        sourceDirectoryFact('Setup', source && source.configurationRequired === true
          ? setupAvailable ? 'Configuration required — secure web setup' : 'Configuration required — unavailable here'
          : source && source.configurable === true ? 'May need setup after installation' : 'No setup declared'),
        types.length ? sourceDirectoryFact('Supports', types.map(sourceDirectoryLabel).join(' · ')) : null,
        resources.length ? sourceDirectoryFact('Provides', resources.map(sourceDirectoryLabel).join(' · ')) : null,
      ));
      box.appendChild(el('p', { class: 'source-detail-notice source-detail-community-notice',
        text: 'Community publication is not an endorsement. Review privacy, legality, availability, and the safety signals above before installing. This screen never exposes a manifest address.' }));
      if (installUnavailable) {
        box.appendChild(el('p', { class: 'source-detail-unavailable', role: 'status',
          text: communityDirectoryInstallUnavailableMessage(source) }));
      }
      if (failure) box.appendChild(el('p', { class: 'source-detail-error', role: 'alert', text: failure }));

      const foot = el('div', { class: 'mfoot source-detail-actions' });
      const cancel = el('button', {
        class: 'btn line', type: 'button', text: phase === 'confirm' ? 'Back' : 'Close', onclick: () => {
          if (phase === 'confirm') { phase = 'details'; acknowledged = false; failure = ''; render(); }
          else close();
        },
      });
      focus.focusable(cancel);
      foot.appendChild(cancel);

      let acknowledgementControl = null;
      let installControl = null;
      if (installedHere) {
        box.appendChild(el('p', { class: 'source-detail-installed', text: 'Installed on this Hub. Manage it in Installed sources below.' }));
      } else if (installUnavailable && !setupAvailable) {
        // A Community entry never falls back to manual URL entry when a safe handoff is unavailable.
      } else if (phase === 'details') {
        const reviewRisks = el('button', {
          class: 'btn white', type: 'button', text: 'Review community risks', onclick: () => { phase = 'confirm'; failure = ''; render('ack'); },
        });
        reviewRisks.dataset.directoryPrimary = 'true';
        focus.focusable(reviewRisks);
        foot.appendChild(reviewRisks);
      } else {
        box.appendChild(el('p', { class: 'source-detail-consent',
          text: setupAvailable
            ? `Start secure browser setup for ${source.name || source.id || 'this community source'}? The Hub will preserve its Community trust boundary and re-check the cached descriptor before it installs it.`
            : `Install ${source.name || source.id || 'this community source'} on this Hub? The Hub will re-check the cached descriptor before it installs it.`,
        }));
        acknowledgementControl = el('button', {
          class: `source-detail-ack${acknowledged ? ' on' : ''}`,
          type: 'button', role: 'checkbox', 'aria-checked': acknowledged ? 'true' : 'false',
          'aria-label': 'Acknowledge that this community source is not reviewed or endorsed',
          text: acknowledged
            ? 'Acknowledged: this is a community listing, not a reviewed recommendation'
            : 'Acknowledge: this is a community listing, not a reviewed recommendation',
          onclick: () => { acknowledged = !acknowledged; render('ack'); },
        });
        focus.focusable(acknowledgementControl);
        box.appendChild(acknowledgementControl);
        installControl = el('button', {
          class: 'btn white source-detail-community-install', type: 'button',
          text: installing ? (setupAvailable ? 'Starting setup…' : 'Installing…')
            : (setupAvailable ? 'Start secure browser setup' : 'Install community source'),
          disabled: !acknowledged || installing,
          'aria-disabled': !acknowledged || installing ? 'true' : 'false',
          onclick: async () => {
            if (!acknowledged || installing) return;
            installing = true;
            failure = '';
            render('ack');
            try {
              if (setupAvailable) {
                close();
                await startCommunitySourceSetup(source);
                return;
              }
              const result = await withSettingsAdmin(ctx,
                () => api.installCommunityAddon(source.id, true), setting && setting.lock);
              if (result === null) {
                failure = 'Installation was not completed.';
                return;
              }
              installed = (result && result.addons) || installed;
              communityInstalledHere.add(String(source.id || ''));
              ctx.closeModals();
              ctx.toast(`${source.name || 'Community source'} installed`);
              paint();
              return;
            } catch (e) {
              failure = (e && e.body && e.body.error) || 'The community source could not be installed';
            } finally {
              installing = false;
              if (box.isConnected) render('ack');
            }
          },
        });
        if (acknowledged && !installing) {
          installControl.dataset.directoryPrimary = 'true';
          focus.focusable(installControl);
        }
        foot.appendChild(installControl);
      }
      box.appendChild(foot);
      const primary = restore === 'ack' ? acknowledgementControl
        : box.querySelector('[data-directory-primary]') || acknowledgementControl || cancel || closeButton;
      if (primary) focus.focusDefault(primary);
    };

    ctx.mountModal(box, () => {
      if (returnFocus && returnFocus.isConnected) focus.setFocus(returnFocus, { scroll: false });
    });
    render();
  }

  function buildCommunitySourceDirectory(parent, { embedded = false } = {}) {
    const g = embedded ? el('div', { class: 'source-directory-lane-body' }) : group('Community source directory',
      'Community listings are not reviewed or endorsed. Read the safety signals and acknowledge that boundary before installing.');
    const all = communityDirectoryEntries();

    if (communityDirectoryState === 'loading' && !all.length) {
      g.appendChild(el('div', { class: 'source-directory-empty', role: 'status',
        text: 'Checking this Hub’s community source directory…' }));
      parent.appendChild(g);
      return;
    }
    if (communityDirectoryState === 'unavailable' && !all.length) {
      g.appendChild(el('div', { class: 'source-directory-empty source-directory-error', role: 'status',
        text: 'The Hub could not provide community sources. Curated sources and advanced manual addresses remain separate.' }));
      openRow(g, 'Retry community directory', 'Ask this Hub for its non-endorsed community list again.', refreshCommunityDirectory, { valueText: 'Retry' });
      parent.appendChild(g);
      return;
    }
    if (!all.length) {
      g.appendChild(el('div', { class: 'source-directory-empty', role: 'status',
        text: 'This Hub’s community directory is empty right now. A missing listing is not a recommendation to use an advanced manual address.' }));
      parent.appendChild(g);
      return;
    }

    const notice = sourceDirectoryString(communityDirectory && communityDirectory.notice)
      || 'Community sources are not reviewed or endorsed. Review privacy, legality, and availability before installation.';
    g.appendChild(el('p', { class: 'source-directory-community-notice', role: 'status', text: notice }));
    openRow(g, 'Search community sources',
      'Find a community listing by name, content type, capability, or description.',
      async () => {
        const next = await ctx.enterText({
          title: 'Search community sources',
          reason: 'Search only the Hub’s redacted community descriptors. A keyboard can type or paste; a TV remote uses on-screen keys.',
          placeholder: 'Name, type, or capability',
          initial: communityDirectoryQuery,
          action: 'Show results',
        });
        if (next === null) return;
        communityDirectoryQuery = next.trim().slice(0, 80);
        resetSourceDirectoryPaging('community');
        paint();
      }, { valueText: communityDirectoryQuery || 'All' });
    const types = communityDirectoryTypes();
    if (types.length) {
      pickRow(g, 'Content type', 'Show community sources that declare a particular content type.',
        ['', ...types], communityDirectoryType,
        (value) => value ? sourceDirectoryLabel(value) : 'Any content type',
        (value) => { communityDirectoryType = value; resetSourceDirectoryPaging('community'); paint(); });
    }
    if (communityDirectoryQuery || communityDirectoryType) {
      openRow(g, 'Clear community filters', 'Return to every community listing this Hub supplied.', () => {
        communityDirectoryQuery = '';
        communityDirectoryType = '';
        resetSourceDirectoryPaging('community');
        paint();
      }, { valueText: 'Clear' });
    }

    const results = communityDirectoryResults();
    const resultCount = el('span', {
      class: 'source-directory-result-count', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true',
    });
    g.appendChild(el('div', { class: 'source-directory-result-head' },
      resultCount,
      communityDirectoryState === 'refreshing'
        ? el('span', { class: 'source-directory-refreshing', text: 'Refreshing…' })
        : communityDirectoryState === 'unavailable'
          ? el('span', { class: 'source-directory-unavailable', text: 'Refresh unavailable · showing the last list' })
          : null));
    const list = el('div', { class: 'source-directory-results' });
    renderSourceDirectoryPage({
      lane: 'community', label: 'community', results, list, count: resultCount,
      emptyText: 'No community sources match these filters. Clear them to browse this Hub’s complete community list.',
      makeCard: (source) => {
        const installedHere = communityDirectoryIsInstalled(source);
        const installUnavailable = communityDirectoryInstallUnavailable(source);
        const tags = [
          ...communityDirectorySafetyTags(source),
          ...sourceDirectoryTypes(source).map((label) => ({ label: sourceDirectoryLabel(label), tone: 'neutral' })),
        ].slice(0, 5);
        const safetyDescription = [
          'Community listing, not reviewed or endorsed.',
          source.adult === true ? 'May include adult material.' : '',
          source.p2p === true ? 'Uses peer-to-peer delivery.' : '',
          installUnavailable ? 'Setup required.' : '',
        ].filter(Boolean).join(' ');
        const card = el('button', {
          class: 'source-directory-card source-directory-community-card li act', type: 'button', 'data-nav': 'h',
          'aria-label': `${source.name || source.id || 'Community source'}. ${installedHere
            ? 'Installed.' : installUnavailable ? 'Setup required. Open details.' : safetyDescription + ' Open details.'}`,
        },
        el('div', { class: 'source-directory-card-main' },
          el('div', { class: 'source-directory-card-head' },
            el('span', { class: 'source-directory-card-name', text: source.name || source.id || 'Community source' }),
            el('span', { class: `source-directory-state community${installedHere ? ' installed' : installUnavailable ? ' unavailable' : ''}`,
              text: installedHere ? 'Installed' : installUnavailable ? 'Setup required' : 'Unreviewed' })),
          el('span', { class: 'source-directory-card-description', text: communityDirectoryDescription(source) })),
        el('div', { class: 'source-directory-tags' },
          ...tags.map((tag) => el('span', { class: `source-directory-tag ${tag.tone}`, text: tag.label })),
          source.version ? el('span', { class: 'source-directory-version', text: `v${source.version}` }) : null));
        card.onclick = () => openCommunitySourceDetail(source, card);
        focus.focusable(card);
        return card;
      },
    });
    g.appendChild(list);
    parent.appendChild(g);
  }

  /** The shelf row this hub already keeps for a source, when it reports one at all. */
  function shelfFor(id) {
    return (shelfRows || []).find((r) => String(r.id) === String(id)) || null;
  }

  /** The hub's own ledger of what each source last did, asked again after anything that could have changed it. */
  async function refreshShelf() {
    if (!caps.addonAdmin) return;
    try {
      const sh = await api.addonShelf();
      if (sh) shelfRows = Array.isArray(sh.addons) ? sh.addons : (Array.isArray(sh) ? sh : shelfRows);
    } catch { /* a hub that does not report ages leaves the rows on their quieter wording */ }
  }

  const SHELF_WORDS = { answering: 'Answering', refusing: 'Refusing for now', unreachable: 'Not answering' };

  /**
   * Ages in the words a viewer reads them in. `quietMs` is the hub's own bookkeeping about a host it has
   * decided to leave alone; what matters on this screen is that a source is being ignored for a while and
   * how old the copies of an answer are that the shelf is serving from.
   */
  function shelfAges(row) {
    if (!row) return '';
    const bits = [];
    const quiet = Math.ceil(Math.max(0, Number(row.quietMs) || 0) / 60000);
    if (quiet > 0) bits.push(`quiet for ${quiet} min`);
    const fresh = row.freshestAnswerMin;
    const oldest = row.oldestAnswerMin;
    if (fresh != null) bits.push(`serving answers ${fresh} min old`);
    if (oldest != null && oldest !== fresh) bits.push(`oldest held answer ${oldest} min old`);
    const held = Number(row.cachedAnswers) || 0;
    const streams = Number(row.cachedStreamAnswers) || 0;
    bits.push(`${held} answer${held === 1 ? '' : 's'} held${streams ? `, ${streams} about copies` : ''}`);
    return bits.join(' · ');
  }

  /**
   * One source's own account of itself: how this hub finds it right now, which options the author baked
   * into its address, and the setup page that author ships. Nothing here probes anything new — the hub made
   * these observations while serving the shelf, so opening this page cannot wake every third-party host or
   * turn a quiet upstream into a timing oracle. Secrets stay masked until someone asks to see them, because
   * a screenshot of a configured source carries a paid debrid account as easily as a title name.
   */
  function openSourceStatus(source, returnFocus) {
    const box = el('div', { class: 'mbox source-detail source-status-detail', role: 'dialog', 'aria-modal': 'true' });
    const name = source.name || source.id || 'This source';
    let info = null;
    let reveal = false;
    let busy = true;
    let loadError = '';
    let outcome = null; // last change attempt: { ok, changed, capabilities } or { ok:false, reason }
    let dirty = false;

    const close = () => ctx.closeModals();
    const reload = async () => {
      busy = true;
      render();
      try {
        info = await api.addonConfigure(source.id, { reveal });
        loadError = '';
      } catch (e) {
        info = null;
        loadError = (e && e.status === 404)
          ? 'This hub does not report what a source can change yet. What it answers, and how recently, is shown above.'
          : (e && e.body && e.body.error) || 'This hub would not describe that source.';
      }
      busy = false;
      if (box.isConnected) render();
    };

    function render() {
      box.textContent = '';
      const closeButton = el('button', {
        class: 'mclose', type: 'button', text: '✕', 'aria-label': `Close details for ${name}`, title: 'Close', onclick: close,
      });
      focus.focusable(closeButton);
      box.appendChild(closeButton);

      box.appendChild(el('div', {
        class: 'source-detail-kicker community',
        text: source.native ? 'Built-in source'
          : source.provenance === 'reviewed' ? 'Reviewed source'
            : source.provenance === 'community' ? 'Community source · unreviewed' : 'Advanced manual source',
      }));
      box.appendChild(el('h2', { text: name }));

      const shelf = shelfFor(source.id);
      const shelfLine = shelf
        ? `${SHELF_WORDS[shelf.state] || shelf.state}${shelfAges(shelf) ? ` — ${shelfAges(shelf)}` : ''}`
        : (source.enabled === false ? 'Switched off; this hub is not asking it for anything.' : '');
      if (shelfLine) box.appendChild(el('p', { class: 'source-detail-description', text: shelfLine }));

      const facts = [];
      if (info) {
        facts.push(sourceDirectoryFact('Answers with', (info.resources || []).length
          ? (info.resources || []).map(sourceDirectoryLabel).join(' · ')
          : 'nothing this hub can use yet'));
        facts.push(sourceDirectoryFact('Address', info.host || 'no address to report'));
        if ((info.idPrefixes || []).length) {
          facts.push(sourceDirectoryFact('Accepts ids starting with', info.idPrefixes.join(' · ')));
        }
      }
      if (info && info.lastError) facts.push(sourceDirectoryFact('Last trouble', String(info.lastError).slice(0, 180)));
      if (facts.length) box.appendChild(el('div', { class: 'source-detail-facts' }, ...facts));

      if (info) {
        const opts = info.options || [];
        box.appendChild(el('h3', { text: 'Its options' }));
        if (!opts.length) {
          box.appendChild(el('p', { class: 'note', text: 'Nothing is baked into this source’s address.' }));
        } else {
          for (const o of opts) box.appendChild(line(o, ''));
        }
        if (info.secretsHidden) {
          box.appendChild(el('p', { class: 'note',
            text: 'Anything that looks like a sign-in or key is hidden. Reveal it only where the screen can be read over your shoulder.' }));
        }
      } else if (busy) {
        box.appendChild(el('p', { class: 'note', text: 'Asking this hub what the source reports…' }));
      } else if (loadError) {
        box.appendChild(el('p', { class: 'source-detail-unavailable', role: 'status', text: loadError }));
      }

      if (outcome && outcome.ok) {
        const before = (outcome.capabilities && outcome.capabilities.before) || [];
        const after = (outcome.capabilities && outcome.capabilities.after) || [];
        const added = after.filter((c) => !before.includes(c));
        const gone = before.filter((c) => !after.includes(c));
        box.appendChild(el('p', { class: 'source-detail-installed', role: 'status', text: outcome.changed === false
          ? 'Saved — and it is the same address it already had, so nothing changed.'
          : `Saved. ${added.length ? `Now also answers: ${added.map(sourceDirectoryLabel).join(', ')}. ` : ''}${gone.length ? `No longer answers: ${gone.map(sourceDirectoryLabel).join(', ')}. ` : ''}${!added.length && !gone.length ? 'It answers to the same things as before, with the new settings.' : ''}` }));
      } else if (outcome) {
        box.appendChild(el('p', { class: 'source-detail-error', role: 'alert',
          text: `${outcome.reason} Nothing was changed — this source keeps answering as it was.` }));
      }

      const foot = el('div', { class: 'mfoot source-detail-actions' });
      const cancel = el('button', { class: 'btn line', type: 'button', text: 'Close', onclick: close });
      focus.focusable(cancel);
      foot.appendChild(cancel);
      if (info) {
        const eye = el('button', {
          class: 'btn line', type: 'button',
          text: reveal ? 'Hide the full address' : 'Reveal the full address',
          'aria-pressed': reveal ? 'true' : 'false',
          onclick: () => { reveal = !reveal; reload(); },
        });
        focus.focusable(eye);
        foot.appendChild(eye);
        if (info.configPage) {
          const page = el('button', {
            class: 'btn line', type: 'button', text: 'Open its own setup page',
            onclick: () => { if (!openExternal(info.configPage)) ctx.toast('This browser would not open that page'); },
          });
          focus.focusable(page);
          foot.appendChild(page);
        }
        if (info.configurable) {
          const edit = el('button', {
            class: 'btn white', type: 'button', text: 'Change its options',
            onclick: async () => {
              const typed = await ctx.enterText({
                title: `Options for ${name}`,
                reason: 'Type the option path exactly as this source’s own setup page hands it back. The hub asks the new address first and only keeps it when the source answers there, so a typo cannot leave this shelf quietly empty.',
                initial: (info.options || []).join('/'),
                placeholder: 'for example sizefilter=200MB-1.5GB',
                action: 'Save options',
              });
              if (typed === null || typed === undefined) return;
              outcome = null;
              busy = true;
              render();
              try {
                const out = await withSettingsAdmin(ctx,
                  () => api.setAddonConfig(source.id, typed), setting && setting.lock);
                if (out === null) { busy = false; if (box.isConnected) render(); return; }
                outcome = {
                  ok: out.ok === true, changed: out.changed, capabilities: out.capabilities || {},
                  reason: out.error || 'The hub would not accept those options.',
                };
                if (out.ok && out.addon) info = out.addon;
                if (out.ok) dirty = true;
              } catch (e) {
                outcome = {
                  ok: false,
                  reason: (e && e.body && e.body.error)
                    || (e && e.status === 422 ? 'Those options do not answer as a source here.' : '')
                    || 'This hub would not change that source.',
                };
              } finally {
                busy = false;
                if (box.isConnected) render();
              }
            },
          });
          edit.dataset.directoryPrimary = 'true';
          focus.focusable(edit);
          foot.appendChild(edit);
        }
      }
      box.appendChild(foot);
      const primary = box.querySelector('[data-directory-primary]') || cancel;
      focus.focusDefault(primary);
    }

    ctx.mountModal(box, () => {
      if (!dirty) {
        if (returnFocus && returnFocus.isConnected) focus.setFocus(returnFocus, { scroll: false });
        return;
      }
      /* Changing a source's options changes what it answers and when the hub last heard from it, and the line
         under the row says both out loud. Ask the hub again rather than repaint numbers from before the change,
         then put the ring back on that same row so a remote never loses its place. */
      refreshShelf().then(() => {
        if (!root.isConnected || (ctx.route() && ctx.route().name !== 'settings')) return;
        paint();
        const again = [].slice.call(root.querySelectorAll('.li.act'))
          .find((n) => (n.textContent || '').indexOf(name) >= 0);
        if (again) focus.setFocus(again, { scroll: false });
      });
    });
    render();
    reload();
  }

  /** Ask the installed sources what else they list. These are their lists, not this repository's. */
  async function refreshDiscovered() {
    discoverState = 'loading';
    try {
      const reply = await api.discoverAddons(communityDirectoryQuery || sourceDirectoryQuery || '');
      discovered = Array.isArray(reply && reply.addons) ? reply.addons : (Array.isArray(reply) ? reply : []);
      discoverState = 'ready';
    } catch (e) {
      discovered = [];
      discoverState = 'unavailable';
    }
  }

  /**
   * A discovered listing installs through the same acknowledgement as any other unreviewed source: the
   * hub validates the address by reading it, but nobody here has vouched for what answers on the other end.
   */
  function openDiscoveredSource(row, returnFocus) {
    const box = el('div', { class: 'mbox source-detail community-source-detail', role: 'dialog', 'aria-modal': 'true' });
    let acknowledged = false;
    let installing = false;
    let failure = '';
    const name = row.name || row.id || 'Community source';

    const render = () => {
      box.textContent = '';
      const closeButton = el('button', {
        class: 'mclose', type: 'button', text: '✕', 'aria-label': `Close details for ${name}`, title: 'Close',
        onclick: () => ctx.closeModals(),
      });
      focus.focusable(closeButton);
      box.appendChild(closeButton);
      box.appendChild(el('div', { class: 'source-detail-kicker community', text: 'Community · found by a source you already trust to answer' }));
      box.appendChild(el('h2', { text: name }));
      box.appendChild(el('p', { class: 'source-detail-description', text: row.description || 'This listing carries no description.' }));
      box.appendChild(el('div', { class: 'source-detail-facts' },
        sourceDirectoryFact('Trust', `Listed by ${row.discoveredFrom || 'an installed source'} · not reviewed or endorsed by this hub`),
        sourceDirectoryFact('Version', row.version ? `v${row.version}` : 'Version not supplied'),
        (row.types || []).length ? sourceDirectoryFact('Says it covers', row.types.map(sourceDirectoryLabel).join(' · ')) : null,
        sourceDirectoryFact('Safety signals', 'No adult or peer-to-peer indicator was supplied')));
      if (failure) box.appendChild(el('p', { class: 'source-detail-error', role: 'alert', text: failure }));

      const foot = el('div', { class: 'mfoot source-detail-actions' });
      const cancel = el('button', { class: 'btn line', type: 'button', text: 'Close', onclick: () => ctx.closeModals() });
      focus.focusable(cancel);
      foot.appendChild(cancel);
      const ack = el('button', {
        class: `source-detail-ack${acknowledged ? ' on' : ''}`, type: 'button', role: 'checkbox',
        'aria-checked': acknowledged ? 'true' : 'false',
        'aria-label': 'Acknowledge that this listing is community-published and not reviewed',
        text: acknowledged
          ? 'Acknowledged: this is a community listing, not a reviewed recommendation'
          : 'Acknowledge: this is a community listing, not a reviewed recommendation',
        onclick: () => { acknowledged = !acknowledged; render(); },
      });
      focus.focusable(ack);
      box.appendChild(ack);
      const install = el('button', {
        class: 'btn white source-detail-community-install', type: 'button',
        text: installing ? 'Installing…' : 'Install this source',
        disabled: !acknowledged || installing,
        'aria-disabled': !acknowledged || installing ? 'true' : 'false',
        onclick: async () => {
          if (!acknowledged || installing) return;
          installing = true;
          failure = '';
          render();
          try {
            const r = await withSettingsAdmin(ctx, () => api.addAddon(row.manifestUrl), setting && setting.lock);
            if (r === null) { failure = 'Installation was not completed.'; return; }
            installed = (r && r.addons) || installed;
            ctx.closeModals();
            ctx.toast(`${name} is now a source here`);
            paint();
            return;
          } catch (e) {
            failure = (e && e.body && e.body.error) || 'The hub would not take that source.';
          } finally {
            installing = false;
            if (box.isConnected) render();
          }
        },
      });
      if (acknowledged && !installing) {
        install.dataset.directoryPrimary = 'true';
        focus.focusable(install);
      }
      foot.appendChild(install);
      box.appendChild(foot);
      const primary = box.querySelector('[data-directory-primary]') || ack;
      focus.focusDefault(primary);
    };

    ctx.mountModal(box, () => {
      if (returnFocus && returnFocus.isConnected) focus.setFocus(returnFocus, { scroll: false });
    });
    render();
  }

  /**
   * Community listings the installed sources publish themselves. They sit in the community lane and nowhere
   * else, because a curated entry answers to this repository and these answer to whoever runs their host.
   */
  function buildDiscoveredSources(parent) {
    if (discoverState === 'idle' || discoverState === 'unavailable') {
      openRow(parent, 'Ask your sources what else they list',
        discoverState === 'unavailable'
          ? 'This hub does not offer community listings yet. Installed curated sources stay unaffected.'
          : 'A source can publish its own list of other sources. Those listings are community-published: this hub reads them, checks an address answers, and never vouches for it.',
        async () => { await refreshDiscovered(); paint(); },
        { valueText: discoverState === 'unavailable' ? 'Unavailable' : 'Ask' });
      return;
    }
    if (discoverState === 'loading') {
      parent.appendChild(el('p', { class: 'note', text: 'Asking your sources what else they list…' }));
      return;
    }
    const found = discovered || [];
    openRow(parent, 'Ask your sources what else they list',
      'Asks again. Nothing is installed by asking.',
      async () => { await refreshDiscovered(); paint(); }, { valueText: `${found.length} listed` });
    if (!found.length) {
      parent.appendChild(el('p', { class: 'note',
        text: 'None of your installed sources publishes a list of other sources, so there is nothing community-published to show.' }));
      return;
    }
    for (const row of found.slice(0, SOURCE_DIRECTORY_PAGE_SIZE)) {
      const card = rowShell(row.name || row.id || 'Community source',
        `${row.description ? String(row.description).slice(0, 90) : 'No description supplied'} · listed by ${row.discoveredFrom || 'an installed source'}`,
        { valueText: 'Community' });
      card.onclick = () => openDiscoveredSource(row, card);
      parent.appendChild(card);
    }
    if (found.length > SOURCE_DIRECTORY_PAGE_SIZE) {
      parent.appendChild(el('p', { class: 'note', text: `Showing the first ${SOURCE_DIRECTORY_PAGE_SIZE} of ${found.length}.` }));
    }
  }

  function buildSourceDirectory(parent) {
    const g = group('Discover sources',
      'Curated sources are reviewed by this Hub. Community listings are unreviewed and require an explicit acknowledgement before installation.');
    g.appendChild(sourceDirectoryLanePicker());
    openRow(g, 'Finish a source setup code',
      'Complete a setup that was started on this TV. The short code expires after ten minutes; configuration details stay off the TV.',
      () => finishSourceSetupCode(), { valueText: 'Enter code' });
    if (sourceDirectoryLane === 'community') {
      buildCommunitySourceDirectory(g, { embedded: true });
      buildDiscoveredSources(g);
    } else buildReviewedSourceDirectory(g, { embedded: true });
    parent.appendChild(g);
  }

  function sourceState(ad, detail) {
    // This is a rendering of observations the Hub already has, not a fresh probe. Opening Settings
    // must stay cheap and private: a source page cannot wake every third-party provider just to paint
    // a badge, and a quiet upstream must not turn into a timing oracle for this browser.
    if (ad.enabled === false) return { value: 'Off', note: `${detail} · kept here but not used` };
    if (ad.error) return { value: 'Attention', note: `Needs attention · ${String(ad.error).slice(0, 60)}` };
    if (ad.native) return { value: 'On', note: detail };
    const lastFetch = Number(ad.counts && ad.counts.lastFetch) || 0;
    return lastFetch > 0
      ? { value: 'Ready', note: `${detail} · last refresh is available` }
      : { value: 'Starting', note: `${detail} · waiting for its first refresh` };
  }

  function buildAddons(parent) {
    buildSourceDirectory(parent);

    const g = group('Installed sources', 'Sources this hub reads. A fresh Scenix includes Public Domain Movies, a built-in shelf of films in the U.S. public domain; switching a source off keeps its address and settings, and the hub simply stops asking it.');
    for (const ad of installed || []) {
      const cats = (ad.catalogs || []).length;
      const detail = ad.native
        ? `Built in${cats ? ` · ${cats} catalogue${cats > 1 ? 's' : ''}` : ''}`
        : `${ad.provenance === 'reviewed' ? 'Reviewed source'
          : ad.provenance === 'community' ? 'Community source · unreviewed'
            : 'Advanced manual source'}${cats ? ` · ${cats} catalogue${cats > 1 ? 's' : ''}` : ''}`;
      const state = sourceState(ad, detail);
      const shelf = shelfFor(ad.id);
      // The hub has already watched this source answer or fail; say what it saw rather than a badge word
      // that leaves the owner guessing whether an empty shelf means "nothing tonight" or "not reachable".
      const shelfLine = shelf
        ? `${SHELF_WORDS[shelf.state] || shelf.state}${shelfAges(shelf) ? ` — ${shelfAges(shelf)}` : ''}`
        : '';
      const name = ad.name || ad.id;
      const rowNote = [state.note, shelfLine].filter(Boolean).join(' · ');
      const srcRow = actionRow(g, name, rowNote, {
        valueText: state.value,
        actions: () => {
          const on = ad.enabled !== false;
          const acts = [{
            label: `Status and options of ${name}`,
            run: () => openSourceStatus(ad, srcRow),
          }, {
            label: on ? `Turn ${name} off` : `Turn ${name} on`,
            run: async () => {
              try {
                const out = await withSettingsAdmin(ctx,
                  () => api.setAddon(ad.id, !on), setting && setting.lock);
                if (out === null) return;
                if (out && out.addon) {
                  installed = (installed || []).map((item) => item.id === ad.id
                    ? Object.assign({}, item, out.addon) : item);
                }
                ctx.toast(`${name} ${on ? 'off' : 'on'}`);
              }
              catch (e) { ctx.toast('The hub would not change that add-on'); }
              paint();
            },
          }];
          if (!ad.native) acts.push({
            label: `Remove ${name}`, danger: true,
            run: async () => {
              try {
                const r = await withSettingsAdmin(ctx,
                  () => api.removeAddon(ad.id), setting && setting.lock);
                if (r === null) return;
                installed = (r && r.addons) || (installed || []).filter((o) => o.id !== ad.id);
                // Older Hub responses do not expose a reviewed registry id on an installed row. Clearing
                // the short-lived acknowledgement avoids leaving a removed source marked installed.
                reviewedInstalledHere.clear();
                communityInstalledHere.clear();
                ctx.toast(`${name} removed`);
              } catch (e) { ctx.toast('The hub would not remove that add-on'); }
              paint();
            },
          });
          return acts;
        },
      });
    }
    parent.appendChild(g);

    const manual = group('Advanced manual source',
      'Use this only when you already trust a public HTTP(S) manifest address. Manual sources are unreviewed and never appear in the reviewed directory.');
    openRow(manual, 'Add an advanced manual source',
      'Type an unreviewed public HTTP(S) manifest address. The Hub validates it before keeping it, but its upstream behavior has not been curated by this build.',
      async () => {
        const url = await ctx.enterText({
          title: 'Add an advanced manual source',
          reason: 'The public HTTP(S) manifest address of a source, for example https://example.org/manifest.json. A folder address works too: the Hub appends the manifest name.',
          placeholder: 'https://…/manifest.json',
          action: 'Add',
          validate: (v) => (!v ? 'Type an address first.'
            : !/^https?:\/\//i.test(v) ? 'That has to start with http:// or https://.' : null),
        });
        if (!url) return;
        try {
          const r = await withSettingsAdmin(ctx, () => api.addAddon(url), setting && setting.lock);
          if (r === null) return;
          installed = (r && r.addons) || installed;
          ctx.toast(`${(r && r.addon && r.addon.name) || 'Add-on'} is now a source here`);
          paint();
        } catch (e) {
          ctx.toast((e && e.body && e.body.error) || 'The hub would not take that add-on');
        }
      }, { valueText: null });
    parent.appendChild(manual);
  }

  /** Sources are kept together: discovery, installed add-ons, manual addresses, and owner-managed packs. */
  function buildSources(parent) {
    if (!guardHousehold(parent)) return;
    if (caps.immichGallery) {
      const photos = group('Photos');
      openRow(photos, 'Immich Gallery & Screensaver', 'Choose albums for each, and preview the screensaver.',
        () => ctx.navigate('gallery'));
      parent.appendChild(photos);
    }
    buildAddons(parent);
    buildDebrid(parent);
    buildHub(parent, { includeHub: false, includeSourcePacks: true, includeDiagnostics: false });
  }

  function buildHub(parent, {
    includeHub = true,
    includeSourcePacks = false,
    includeDiagnostics = true,
  } = {}) {
    const canHub = !!caps.settingsAdmin;

    if (includeHub && setting) {
      // Facts nobody edits: the name, the address and the build this hub serves. They answer "what am I
      // talking to" without sitting among the controls that change the house.
      const facts = group('About this hub', 'Read-only facts about the hub serving this page.');
      const name = line('Name', 'The word that appears on the splash screen and in the launcher.');
      name.appendChild(value(setting.hubName));
      facts.appendChild(name);
      // The television's This TV pane has a Hub connection row; on the web the equivalent fact is the
      // address that reaches this hub. It is the same string the TV's Connect from phone QR encodes, so
      // a person can type it into a second device without hunting for it in a terminal.
      const address = line('Address', 'Open this on a phone or another device; the television shows the same address as a QR.');
      address.appendChild(value(apiBase()));
      facts.appendChild(address);
      // The build the household is looking at, stated on the page instead of only in a terminal.
      // It also answers the question a stale phone tab raises: a page that looks old with a current
      // commit behind it is the page, not the hub.
      const build = line('Build', 'The commit this hub runs. Compare it with the mark at the foot of Home when a page looks older than the hub.');
      const buildValue = value('checking…');
      build.appendChild(buildValue);
      facts.appendChild(build);
      hubBuild().then((s) => {
        if (!buildValue.isConnected) return;
        const label = buildLabel(s);
        buildValue.textContent = label || 'not reported by this hub';
      });
      parent.appendChild(facts);
      // Everything below changes what the hub does for the whole house; each change saves at once.
      const g = group('Hub settings', 'Set once for the whole house. Every change here saves immediately.');
      /* The options come from the hub's language label map, and an empty map leaves nothing to pick:
         rendering the row anyway lets Save write back an empty selection and wipe the languages the
         addons were searching. Same guard the Playback language rows use. */
      const addonLangKeys = Object.keys(names);
      if (Array.isArray(setting.languages) && addonLangKeys.length) {
        multiRow(g, 'Languages the addons search', 'Which audio and subtitle languages this hub asks its addons for.',
          addonLangKeys, setting.languages, (k) => names[k] || k,
          canHub ? (list) => writeSettings({ languages: list }) : null);
      }
      if (caps.addonAdmin && setting.addons) {
        pickRow(g, 'Copies per title', 'How many sources the hub is allowed to rank before it stops looking.',
          [1, 2, 4, 6, 8, 12, 16, 24], Number(setting.addons.maxSources), null,
          (v) => writeSettings({ addons: Object.assign({}, setting.addons, { maxSources: v }) }));
        pickRow(g, 'Smallest file worth offering', 'Below this the copy is usually unwatchable, so it is dropped.',
          [0, 50, 100, 200, 300, 500], Number(setting.addons.minSizeMB), null,
          (v) => writeSettings({ addons: Object.assign({}, setting.addons, { minSizeMB: v }) }),
          (v) => (v === 0 ? 'No floor' : `${v} MB`));
        if (setting.addons.sizeFilter) {
          const l = line('Size bands considered', 'Which ranges of file size the addons are asked for.');
          l.appendChild(value(setting.addons.sizeFilter));
          g.appendChild(l);
        }
      }
      if (caps.avatarFaces) {
        const base = (setting.avatar && setting.avatar.baseUrl) || '';
        const l = line('Generated faces', base
          ? 'The hub proxies the generator, so no browser on this network talks to a third party directly.'
          : 'Not configured — profiles fall back to the faces this hub already caches, and to Scenix’s own drawn faces.',
        );
        l.appendChild(value(base || 'not set'));
        g.appendChild(l);
      }
      if (caps.cacheAdmin) {
        openRow(g, 'Search and metadata cache',
          'Clearing it makes the hub ask its addons again on the next request. Nothing you have watched is touched.',
          async () => {
            ctx.toast('Clearing the cache…');
            try {
              const out = await withSettingsAdmin(ctx, () => api.clearCache(), setting && setting.lock);
              if (out === null) return;
              ctx.toast('Cache cleared');
            }
            catch (e) { ctx.toast('The hub would not clear the cache'); }
          }, { valueText: null });
      }
      if (caps.hubUpdate) {
        openRow(g, 'Update the hub',
          'The hub pulls the newest Scenix code for itself and restarts for a moment — updating the app updates the hub too.',
          async () => {
            ctx.toast('Checking the hub’s build…');
            try {
              const s = await api.hubUpdate();
              if (!s.git) { ctx.toast(s.blocked || 'This hub is not a git checkout'); return; }
              if (!s.behind) { ctx.toast(`The hub is already on the newest build (${s.commit})`); return; }
              if (!s.canUpdate) { ctx.toast(`${s.behind} commits behind, but: ${s.blocked}`); return; }
              ctx.toast('Pulling — the hub restarts in a moment…');
              const r = await api.hubUpdateNow();
              ctx.toast(r.updated ? `The hub moved ${r.from} → ${r.to}; reload this page in a few seconds`
                : `The hub declined: ${r.reason}`);
            } catch (e) {
              ctx.toast('The hub would not update: ' + e.message);
            }
          }, { valueText: null });
      }
      parent.appendChild(g);
    }

    /* Source packs: the owner's own rows, kept as descriptors in settings rather than as add-ons.
       A picture pack contributes copies from a URL template; an audio pack contributes audio-only rows
       the hub mixes into a picture that does not carry the household's language. The hub's code never
       learns the name of either host — it only reads what the owner typed here. */
    if (includeSourcePacks && setting && caps.addonAdmin) {
      const packs = [
        {
          key: 'igc', title: 'Picture sources you added',
          note: 'Your own picture sources. The address may contain {title}, {year}, {type}, {season}, {episode}, {identity} and {lang} — a template with {lang} becomes one row per language.',
          addLabel: 'Add a picture source',
          addNote: 'Type a name, an address, and the languages it carries. The hub lists it beside the copies from every other source; nothing about it is written into the app.',
          urlNote: 'The direct address of a copy, or a template like https://example.org/play?name={title}&year={year}&lang={lang}.',
        },
        {
          key: 'audio', title: 'Audio-only sources you added',
          note: 'Rows that carry only audio: a dub in another language, a separate commentary track. The hub mixes one of these into a picture that lacks your language; they are never offered as the picture themselves.',
          addLabel: 'Add an audio source',
          addNote: 'One language per row is the useful shape: the hub picks the row that matches the language you asked for.',
          urlNote: 'The address of the audio file or stream, or a template with {title}, {year} and {lang}.',
        },
      ];
      for (const pack of packs) {
        const g = group(pack.title, pack.note);
        const list = (((setting[pack.key] || {}).sources) || []).slice();
        const writePack = (next) => writeSettings({ [pack.key]: { sources: next } });
        const ask = (title, reason, initial, validate) => ctx.enterText({
          title, reason, placeholder: '', initial: initial || '', action: 'Save', validate,
        });
        for (const d of list) {
          const shown = d.name || d.id;
          const langs = (d.languages || []).map((k) => names[k] || k).join(', ');
          actionRow(g, shown, `${(d.url || '').slice(0, 46)}${langs ? ` · ${langs}` : ''}${d.type ? ` · ${d.type}` : ''}`, {
            valueText: d.enabled === false ? 'Off' : 'On',
            actions: () => {
              const on = d.enabled !== false;
              const acts = [{
                label: on ? `Turn ${shown} off` : `Turn ${shown} on`,
                run: async () => {
                  const next = list.map((x) => (x.id === d.id ? { ...x, enabled: !on } : x));
                  if (await writePack(next)) paint();
                },
              }, {
                label: 'Change the address',
                run: async () => {
                  const url = await ask('Source address',
                    'The address of this source. It may contain {title}, {year}, {type}, {season}, {episode}, {identity} and {lang}.',
                    d.url, (v) => (!v ? 'Type an address first.'
                      : !/^https?:\/\//i.test(v) ? 'That has to start with http:// or https://.' : null));
                  if (url === null) return;
                  if (await writePack(list.map((x) => (x.id === d.id ? { ...x, url } : x)))) paint();
                },
              }, {
                label: 'Change the languages',
                run: async () => {
                  const raw = await ask('Languages',
                    'Comma-separated codes, in the order you want them offered: hin, eng, pan…',
                    (d.languages || []).join(', '));
                  if (raw === null) return;
                  const languages = raw.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
                  if (await writePack(list.map((x) => (x.id === d.id ? { ...x, languages } : x)))) paint();
                },
              }, {
                label: `Remove ${shown}`, danger: true,
                run: async () => {
                  if (await writePack(list.filter((x) => x.id !== d.id))) paint();
                },
              }];
              return acts;
            },
          });
        }
        openRow(g, pack.addLabel, pack.addNote, async () => {
          const name = await ask('What to call it',
            'The words a viewer sees in the source list, for example a studio name or a quality band.',
            '', (v) => (v && v.trim() ? null : 'Type a name first.'));
          if (name === null) return;
          const url = await ask('Source address',
            pack.urlNote, '', (v) => (!v ? 'Type an address first.'
              : !/^https?:\/\//i.test(v) ? 'That has to start with http:// or https://.' : null));
          if (url === null) return;
          const langsRaw = await ask('Languages',
            'Comma-separated codes, in the order you want them offered: hin, eng, pan…',
            '', (v) => (v && v.trim() ? null : 'Leave empty if you do not know — the hub then treats it as unlabelled.'));
          const languages = (langsRaw || '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
          const slug = String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
            || 'source';
          const id = `${slug}-${Date.now().toString(36)}`;
          if (await writePack([...list, { id, name: name.trim(), url: url.trim(), languages, enabled: true }])) {
            ctx.toast(`${name.trim()} added`);
            paint();
          }
        }, { valueText: null });
        parent.appendChild(g);
      }
    }

    // The readout is for whoever fixes the box, not for whoever watches: it stays one deliberate step
    // behind a switch, so a viewer walking the pane never reads a wall of capability jargon.
    if (includeDiagnostics) toggle(parent, 'Hub details', 'The technical readout: the address, what the hub can do, and whether it answers. Nothing here needs changing to watch.',
      diagOpen, async (v) => {
        diagOpen = v;
        if (v) {
          const d = buildDiag();
          // Re-insert after the row this toggle lives in: the row is the whole list item now.
          const at = focus.getFocus();
          const holder = at && at.closest ? at.closest('.li') : null;
          if (holder) holder.insertAdjacentElement('afterend', d);
          else parent.appendChild(d);
          // The pane's only scroll is the one the ring makes, and the readout has no controls to walk
          // onto — so the act of opening it is what pulls its bottom edge into view. Instant, like every
          // other scroll the remote causes.
          d.scrollIntoView({ block: 'end', behavior: 'auto' });
        } else {
          const d = parent.querySelector('.diag');
          if (d) d.remove();
        }
      });
  }

  function buildDiag() {
    const canPrefs = !!caps.prefsEdit;
    const canHub = !!caps.settingsAdmin;
    const d = el('div', { class: 'diag' }, el('h4', { text: 'What this hub reports' }));
    const row = (k, v, cls) => d.appendChild(el('div', { class: 'dr' }, el('b', { text: k }), el('span', { class: cls || '', text: String(v) })));
    row('Address used', apiBase());
    row('Player in use', backendName() === 'native' ? 'TV shell player' : 'Browser video');
    row('Search', caps.search ? 'the hub answers it' : 'not offered by this hub', caps.search ? 'ok' : 'no');
    row('Subtitles', caps.subtitles ? 'the hub finds them' : 'not offered by this hub', caps.subtitles ? 'ok' : 'no');
    row('Track switching', caps.tracks ? 'audio and subtitle tracks can change mid-playback' : 'one track per copy', caps.tracks ? 'ok' : 'mid');
    row('Live TV', caps.live ? 'channels are available' : 'no channel list loaded', caps.live ? 'ok' : 'no');
    if (debridInfo) {
      row('Debrid', debridInfo.ready
        ? `${debridInfo.providerLabel || debridInfo.provider} ready`
        : debridInfo.enabled ? 'enabled, not ready' : 'off',
      debridInfo.ready ? 'ok' : debridInfo.enabled ? 'mid' : 'no');
    }
    row('Editable from here', [canHub && 'hub', canPrefs && 'this profile', !!caps.profileEdit && 'profiles', !!caps.cacheAdmin && 'cache'].filter(Boolean).join(', ') || 'nothing — this hub is read-only from a browser', 'mid');
    api.health().then((health) => {
      if (health && health.version) row('Hub build', `v${health.version}`, 'mid');
      row('Hub reachable', 'yes', 'ok');
    }).catch(() => row('Hub reachable', 'no answer', 'no'));
    return d;
  }

  /* --------------------------------------------------------------------- keys */

  handler = (e, key) => {
    if (key === 'Tab' && focus.scopeDepth() > 1) {
      const controls = focus.candidates().filter((control) => !control.disabled);
      if (!controls.length) return false;
      const index = controls.indexOf(focus.getFocus());
      const next = index < 0 ? (e.shiftKey ? controls.length - 1 : 0)
        : (index + (e.shiftKey ? controls.length - 1 : 1)) % controls.length;
      e.preventDefault();
      focus.focusDefault(controls[next]);
      return true;
    }
    if (key === 'Backspace' || key === 'Escape' || key === 'GoBack' || key === 'BrowserBack' || key === 'Back') {
      return false;
    }
    const at = focus.getFocus();
    if (!at || !root.contains(at)) return false;
    const onTab = rail.contains(at);
    if (at === backButton && key === 'ArrowDown') {
      if (rail.children[current]) focus.focusDefault(rail.children[current]);
      return true;
    }
    if (onTab && key === 'ArrowUp') {
      focus.focusDefault(backButton);
      return true;
    }
    if (key === 'ArrowDown' && onTab) {
      const first = pane.querySelector('[data-f]');
      if (first) { focus.focusDefault(first); return true; }
      return false;
    }
    if (key === 'ArrowUp' && at === pane.querySelector('[data-f]')) {
      focus.focusDefault(rail.children[current]);
      return true;
    }
    return false;
  };
  pushHandler(handler);

  /* ------------------------------------------------------------------- load */

  (async () => {
    const [s, p, a3, r4, sh, profileCaps] = await Promise.all([
      api.settings().catch(() => null),
      profile.id ? api.prefs(profile.id).catch(() => null) : Promise.resolve(null),
      caps.addonAdmin ? api.addons().catch(() => null) : Promise.resolve(null),
      caps.addonAdmin ? api.reviewedAddons().catch(() => null) : Promise.resolve(null),
      // The shelf report is the hub's own accounting of what its sources last did, so reading it costs no
      // outbound request; an older hub simply 404s and the rows fall back to their quieter wording.
      caps.addonAdmin ? api.addonShelf().catch(() => null) : Promise.resolve(null),
      profile.id ? api.caps(profile.id).catch(() => null) : Promise.resolve(null),
    ]);
    rowList = Array.isArray(s && s.rows) ? s.rows : null;
    catalogOptions = Array.isArray(s && s.catalogOptions) ? s.catalogOptions : null;
    // The Hub already projects this list to browser-capable shared themes. Leaving it unassigned
    // hid the Appearance → Theme row completely even though the browser had matching token assets.
    themeChoices = Array.isArray(s && s.themes) ? s.themes : [];
    const ad = a3 ? (a3.addons || []) : [];
    installed = Array.isArray(ad) ? ad : [];
    shelfRows = Array.isArray(sh && sh.addons) ? sh.addons : (Array.isArray(sh) ? sh : []);
    applyReviewedDirectory(r4);
    setting = s ? (s.settings || s) : null;
    profileLiveAllowed = profileCaps?.live === true;
    debridInfo = (s && s.debrid) || null;
    names = (s && s.languageNames) || {};
    prefs = p ? (p.prefs || p) : null;
    // A slow hub answer must not paint, or raise a PIN dialog, over the screen the viewer already left.
    if (!root.isConnected || (ctx.route() && ctx.route().name !== 'settings')) return;
    paint();
  })();

  // The ring enters on the rail: the first thing a viewer does in Settings is choose a section, not
  // hunt for a control. The rail is empty until the hub answers, so `__defaultFocus` may return null
  // on the very first frame — `paint` puts the ring on the first rail item when the sections arrive.
  root.__defaultFocus = () => rail.querySelector('.sitem');
  root.__themeChanged = () => {
    syncSettingsLayout();
    const focused = focus.getFocus();
    const wasInPane = focused && pane.contains(focused);
    const label = wasInPane ? focused.querySelector('.lname')?.textContent : null;
    const scroll = compact.matches ? root : pane;
    const top = scroll.scrollTop;
    selectSection(current);
    const match = label && [...pane.querySelectorAll('[data-f]')]
      .find((row) => row.querySelector('.lname')?.textContent === label);
    if (match) focus.focusDefault(match);
    scroll.scrollTop = top;
  };
  root.__dispose = () => {
    compact.removeEventListener('change', syncSettingsLayout);
    root.removeEventListener('focusin', syncDOMFocus);
    rowWatcher.disconnect();
    // The focus engine keeps global listeners. Both its rail subscription and the screen's Back-key
    // handler must leave together; replacing one disposer with the other leaks Settings into later routes.
    railStrip.dispose();
    onSettingsFocus();
    if (handler) popHandler(handler);
  };
  return root;
}
