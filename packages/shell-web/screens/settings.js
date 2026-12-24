/* ==========================================================================
   packages/shell-web/screens/settings.js - composition only.

   r167 second pass, owner ruling "exactly like the HTML": sheet 04
   (design html L386-500) is cloned literally - the w-72 sidebar with its six
   stops (Streaming / Player / Addons / Account / Subtitles / About), the
   Streaming pane's four rows word-for-word (Hardware Acceleration, Torrent
   Profile, Cache Size, Community Addons), and the mt-20 pt-10 footer carrying
   Save Changes + Discard.

   The sheet mocks those controls statically; here they are REAL through a
   draft: every control writes the draft, the footer commits or discards it as
   one unit (savePrefs for prefs, normalizeConfig for the addon form), which
   is exactly what the sheet's two buttons imply. Groups the sheet does not
   name still need homes, so they land inside the six stops: autoplay + audio
   lang under Player, subtitle lang under Subtitles, the addon manifest form
   under Addons, profile switching under Account, and theme packs + hub
   diagnostics + the version line under About. Mock-backed controls say so in
   their sub-line voice instead of pretending (cache cap stores, never evicts).
   ========================================================================== */
import { normalizeConfig } from '../../sdk/addon-sdk.js';
import { MODE_LINE_HUB, MODE_LINE_MOCK } from '../hub-source.js';
import { icon } from '../icons.js';
import lock from '../household-lock.js';
import ts from '../text-scale.js';
import { openPinpad } from '../pinpad.js';
import { resolve } from '../../core/prefs.js';
import * as localProgress from '../local-progress.js';

/* Sheet 04 nav order and labels verbatim (L397-420). Glyphs come from icons.js,
   the sole shape owner; the sidebar draws them at 20 like the sheet's text-xl. */
const STOPS = [
  { id: 'streaming', label: 'Streaming', glyph: 'tower' },
  { id: 'player', label: 'Player', glyph: 'playCircle' },
  { id: 'addons', label: 'Addons', glyph: 'puzzle' },
  { id: 'account', label: 'Account', glyph: 'user' },
  { id: 'subtitles', label: 'Subtitles', glyph: 'textAa' },
  { id: 'interface', label: 'Interface', glyph: 'sparkle' },
  { id: 'about', label: 'About', glyph: 'info' },
];

/* Language choices stay the two this build ships fixtures for. */
const LANGS = [
  { value: 'en', label: 'English' },
  { value: 'hi', label: 'Hindi' },
];

/* Sheet L465-470 scale labels carry spaces; the slider maps one index per
   stop and paints the track lead-in to that percentage. */
const CACHE_STEPS = [
  { gb: 0, label: 'No Cache' },
  { gb: 5, label: '5 GB' },
  { gb: 10, label: '10 GB' },
  { gb: -1, label: 'Infinite' },
];

/* Sheet L446-450 options verbatim; the selected one is the shipped default. */
const TORRENT_PROFILES = [
  { value: 'ultra', label: 'Ultra Fast' },
  { value: 'fast', label: 'Fast (Default)' },
  { value: 'soft', label: 'Soft' },
];

/* Sheet row dialect (L430-438): copy left, control right. One builder so the
   six panes cannot drift into different metrics. */
function sheetRow(titleText, subText, controlEl) {
  const row = document.createElement('div');
  row.className = 'sc-set-row';
  const copy = document.createElement('div');
  copy.className = 'sc-set-row__copy';
  const h3 = document.createElement('h3');
  h3.className = 'sc-set-row__title';
  h3.textContent = titleText;
  copy.append(h3);
  if (subText) {
    const p = document.createElement('p');
    p.className = 'sc-set-row__sub';
    p.textContent = subText;
    copy.append(p);
  }
  row.append(copy);
  if (controlEl) row.append(controlEl);
  return row;
}

/* Copy-only row: a section marker inside the flat stack (theme packs, hub). */
function sheetHead(titleText, subText) {
  return sheetRow(titleText, subText, null);
}

/* Sheet L435-437 toggle: pill track, knob parks left off / right on. The
   element owns its aria state; the draft owns truth and repaints via sync(). */
function sheetToggle(initial, onFlip) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'sc-toggle';
  btn.setAttribute('role', 'switch');
  btn.setAttribute('aria-checked', initial ? 'true' : 'false');
  const knob = document.createElement('span');
  knob.className = 'sc-toggle__knob';
  btn.append(knob);
  btn.addEventListener('click', () => {
    const next = btn.getAttribute('aria-checked') !== 'true';
    onFlip(next);
    btn.setAttribute('aria-checked', next ? 'true' : 'false');
  });
  return {
    el: btn,
    sync: (v) => btn.setAttribute('aria-checked', v ? 'true' : 'false'),
  };
}

/* Select in the sheet's w-48 dialect (L446). */
function sheetSelect(current, options, onPick) {
  const sel = document.createElement('select');
  sel.className = 'sc-set-select';
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    if (current === o.value) opt.selected = true;
    sel.append(opt);
  }
  sel.addEventListener('change', () => onPick(sel.value));
  return {
    el: sel,
    sync: (v) => {
      sel.value = v;
    },
  };
}

/**
 * Render the settings screen. Async only because theme packs load lazily;
 * everything else composes synchronously around a live draft.
 */
export async function renderSettings(ctx) {
  const root = document.createElement('div');
  root.className = 'sc-settings';

  /* ---- sidebar: sheet L394-421, sticky inside the .sc-main scroller ---- */
  const side = document.createElement('aside');
  side.className = 'sc-settings__side';
  const title = document.createElement('h1');
  title.className = 'sc-settings__title';
  title.textContent = 'Settings';
  const nav = document.createElement('nav');
  nav.className = 'sc-settings__nav';
  side.append(title, nav);

  const body = document.createElement('div');
  body.className = 'sc-settings__body';

  /* ---- the draft: what the controls touch before the footer commits ---- */
  const prefs = ctx.prefs || {};
  const draft = {
    hwAccel: prefs.hwAccel != null ? !!prefs.hwAccel : true,
    torrentProfile: prefs.torrentProfile || 'fast',
    cacheGb: prefs.cacheGb != null ? prefs.cacheGb : 10,
    /* Opt-out semantics (r217): a profile that never touched this pref keeps
       the community directory visible; only an explicit false turns it off. */
    communityAddons: prefs.communityAddons != null ? !!prefs.communityAddons : true,
    autoplayNext: !!prefs.autoplayNext,
    audioLang: prefs.audioLang || 'en',
    subLang: prefs.subLang || 'off',
    /* Same opt-out contract as communityAddons (r217): untouched profiles keep
       the intro; only an explicit false silences the boot plate (r282). */
    introAnimation: prefs.introAnimation != null ? !!prefs.introAnimation : true,
  };
  const snapPrefs = { ...draft };
  let snapAddon = { ...(ctx.addon.config || {}) };
  const syncers = [];
  const paintAll = () => syncers.forEach((fn) => fn());
  const resnap = () => {
    Object.assign(snapPrefs, draft);
    snapAddon = { ...(ctx.addon.config || {}) };
  };

  /* ---- streaming pane: sheet L426-483 word-for-word ---- */
  const panes = {};
  function pane(id) {
    if (panes[id]) return panes[id];
    const sec = document.createElement('section');
    sec.className = 'sc-settings__pane';
    sec.dataset.pane = id;
    panes[id] = sec;
    body.append(sec);
    return sec;
  }
  function paneHead(el, headText) {
    const h2 = document.createElement('h2');
    h2.className = 'sc-settings__head';
    h2.textContent = headText;
    el.append(h2);
    return el;
  }

  const streamSec = paneHead(pane('streaming'), 'Streaming Settings');

  const hwToggle = sheetToggle(draft.hwAccel, (v) => {
    draft.hwAccel = v;
  });
  syncers.push(() => hwToggle.sync(draft.hwAccel));
  streamSec.append(
    sheetRow('Hardware Acceleration', 'Uses your GPU for faster video decoding.', hwToggle.el),
  );

  const torrentSel = sheetSelect(draft.torrentProfile, TORRENT_PROFILES, (v) => {
    draft.torrentProfile = v;
  });
  syncers.push(() => torrentSel.sync(draft.torrentProfile));
  streamSec.append(
    sheetRow('Torrent Profile', 'Balanced is recommended for most connections.', torrentSel.el),
  );

  /* Cache block (sheet L454-471): head row with the violet value, the track,
     the scale. Live slider rather than the sheet's static w-1/3 div - same
     silhouette, but it moves. */
  const cacheBlock = document.createElement('div');
  cacheBlock.className = 'sc-set-cache';
  const cacheHead = document.createElement('div');
  cacheHead.className = 'sc-set-cache__head';
  const cacheCopy = document.createElement('div');
  const cacheTitle = document.createElement('h3');
  cacheTitle.className = 'sc-set-row__title';
  cacheTitle.textContent = 'Cache Size';
  const cacheSub = document.createElement('p');
  cacheSub.className = 'sc-set-row__sub';
  cacheSub.textContent = 'Space allocated for temporary video data. Stored, not yet enforced.';
  cacheCopy.append(cacheTitle, cacheSub);
  const cacheValue = document.createElement('span');
  cacheValue.className = 'sc-set-cache__value';
  cacheHead.append(cacheCopy, cacheValue);
  const cacheRange = document.createElement('input');
  cacheRange.className = 'sc-set-cache__range';
  cacheRange.type = 'range';
  cacheRange.min = '0';
  cacheRange.max = String(CACHE_STEPS.length - 1);
  cacheRange.step = '1';
  const cacheScale = document.createElement('div');
  cacheScale.className = 'sc-set-cache__scale';
  for (const s of CACHE_STEPS) {
    const span = document.createElement('span');
    span.textContent = s.label;
    cacheScale.append(span);
  }
  cacheBlock.append(cacheHead, cacheRange, cacheScale);
  const cacheIdx = () => {
    const i = CACHE_STEPS.findIndex((s) => s.gb === draft.cacheGb);
    return i < 0 ? 2 : i;
  };
  const paintCache = () => {
    const i = cacheIdx();
    cacheValue.textContent = CACHE_STEPS[i].label;
    cacheRange.value = String(i);
    cacheRange.style.setProperty('--fill', `${Math.round((i / (CACHE_STEPS.length - 1)) * 100)}%`);
  };
  cacheRange.addEventListener('input', () => {
    draft.cacheGb = CACHE_STEPS[Number(cacheRange.value)].gb;
    paintCache();
  });
  syncers.push(paintCache);
  streamSec.append(cacheBlock);

  const comToggle = sheetToggle(draft.communityAddons, (v) => {
    draft.communityAddons = v;
  });
  syncers.push(() => comToggle.sync(draft.communityAddons));
  streamSec.append(
    sheetRow('Community Addons', 'Enable loading of third-party streaming sources.', comToggle.el),
  );

  /* ---- r301: playback caps - the p81 SettingsActivity "Playback" group rows ----
     Per-profile lane (profile.prefs via the store's patch), NOT the global draft below:
     v1 saved these on the profile itself, so a child keeps their own ceiling and the
     footer's Save/Discard never touches them - each press writes and lands at once.
     Labels keep v1's honesty: 0 reads "Use quality default", because resolve() really
     does derive that number from the quality cap, and unset rows show the derived
     truth in parentheses instead of pretending an unset cap is a number. */
  const QUALITY_CYCLE = [
    { value: 'auto', label: 'Auto' },
    { value: '4k', label: 'Up to 4K' },
    { value: '1080p', label: 'Up to 1080p' },
    { value: '720p', label: 'Up to 720p' },
    { value: '480p', label: 'Up to 480p' },
  ];
  const GB_CYCLE = [0, 2, 4, 6, 8, 12, 16, 24, 40];
  const MBPS_CYCLE = [0, 3, 5, 8, 12, 20, 40];
  const sizeLabel = (n) => (n > 0 ? `${n} GB` : 'Use quality default');
  const bitrateLabel = (n) => (n > 0 ? `${n} Mbps` : 'Use quality default');
  /* The live profile's resolved prefs - core/prefs.js resolve() owns every derived display. */
  const effPrefs = () => resolve(ctx.profile || null);
  function writeProfilePrefs(patch) {
    if (!ctx.profile) return false;
    const res = ctx.source.updateProfile(ctx.profile.id, { prefs: patch });
    if (res && res.ok && res.profile) ctx.profile = { ...res.profile };
    return !!(res && res.ok);
  }
  function cycleRow(titleText, subText, readLabel, nextValue, writeFn, opts) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-set-cycle';
    const paint = () => { btn.textContent = readLabel(); };
    /* r304 opts escape: a device-local row (text size) has no profile to gate
       on; the cap-specific warn copy stays the default for streaming rows. */
    const needsProfile = !(opts && opts.needsProfile === false);
    btn.addEventListener('click', () => {
      if (needsProfile && !ctx.profile) {
        ctx.toast('No profile selected', 'Pick a profile first - these caps belong to one person.', 'warn');
        return;
      }
      writeFn(nextValue());
      paint();
    });
    paint();
    syncers.push(paint);
    return sheetRow(titleText, subText, btn);
  }
  streamSec.append(sheetHead('Source limits', 'What this profile allows. Saved to the profile, not the device.'));
  streamSec.append(
    cycleRow(
      'Video quality',
      'Highest allowed resolution for this profile.',
      () => {
        const hit = QUALITY_CYCLE.find((q) => q.value === effPrefs().qualityCap);
        return hit ? hit.label : effPrefs().qualityCap;
      },
      () => {
        const cur = effPrefs().qualityCap;
        const i = QUALITY_CYCLE.findIndex((q) => q.value === cur);
        return QUALITY_CYCLE[(i + 1) % QUALITY_CYCLE.length].value;
      },
      (v) => {
        if (writeProfilePrefs({ qualityCap: v })) {
          const hit = QUALITY_CYCLE.find((q) => q.value === v);
          ctx.toast('Quality cap set', `This profile now allows ${hit ? hit.label.toLowerCase() : v}.`, 'match');
        }
      },
    ),
  );
  streamSec.append(
    cycleRow(
      'Largest file',
      'Bigger copies sink for this profile.',
      () => {
        const stored = Number((ctx.profile && ctx.profile.prefs && ctx.profile.prefs.maxSizeGB) || 0);
        const base = sizeLabel(stored);
        return stored > 0 ? base : `${base} (${sizeLabel(effPrefs().maxSizeGB)})`;
      },
      () => {
        const cur = Number((ctx.profile && ctx.profile.prefs && ctx.profile.prefs.maxSizeGB) || 0);
        const i = GB_CYCLE.indexOf(cur);
        return GB_CYCLE[(i + 1) % GB_CYCLE.length];
      },
      (v) => {
        if (writeProfilePrefs({ maxSizeGB: v })) {
          ctx.toast(v > 0 ? 'File size cap set' : 'File size cap cleared',
            v > 0 ? `Copies over ${v} GB sink for this profile.` : 'Back to the quality-derived ceiling.', 'match');
        }
      },
    ),
  );
  streamSec.append(
    cycleRow(
      'Bitrate ceiling',
      'Streams over this bitrate sink for this profile.',
      () => {
        const stored = Number((ctx.profile && ctx.profile.prefs && ctx.profile.prefs.maxBitrateMbps) || 0);
        const base = bitrateLabel(stored);
        const eff = effPrefs().maxBitrateMbps;
        return stored > 0 ? base : (eff ? `${base} (${bitrateLabel(eff)})` : base);
      },
      () => {
        const cur = Number((ctx.profile && ctx.profile.prefs && ctx.profile.prefs.maxBitrateMbps) || 0);
        const i = MBPS_CYCLE.indexOf(cur);
        return MBPS_CYCLE[(i + 1) % MBPS_CYCLE.length];
      },
      (v) => {
        if (writeProfilePrefs({ maxBitrateMbps: v })) {
          ctx.toast(v > 0 ? 'Bitrate ceiling set' : 'Bitrate ceiling cleared',
            v > 0 ? `Streams over ${v} Mbps sink for this profile.` : 'Back to the quality-derived ceiling.', 'match');
        }
      },
    ),
  );

  /* Added beyond the sheet: the clear-cache action had no home once Storage
     stopped being a stop, and it belongs beside the cache it empties. */
  const clearBtn = document.createElement('sc-button');
  clearBtn.setAttribute('label', 'Clear cache');
  clearBtn.setAttribute('variant', 'line');
  clearBtn.addEventListener('sc-press', () => {
    ctx.source.clearCache();
    /* r307: the toast was half-liar before this line. source.clearCache() only flips the mock
       tier's in-memory flag; the browser-local resume map lived outside it, so "resume points are
       empty" was false while the player still resumed. The seam owns that map now, so clearing it
       here makes the sentence true again. */
    localProgress.clearAll();
    ctx.toast('Cache cleared', 'Mock progress reset - continue shelf and resume points are empty.', 'match');
  });
  streamSec.append(
    sheetRow('Mock cache', 'Clearing resets resume points and empties the continue shelf.', clearBtn),
  );

  /* ---- player pane: the real playback defaults ---- */
  const playSec = paneHead(pane('player'), 'Player Settings');
  const autoToggle = sheetToggle(draft.autoplayNext, (v) => {
    draft.autoplayNext = v;
  });
  syncers.push(() => autoToggle.sync(draft.autoplayNext));
  playSec.append(
    sheetRow('Autoplay next episode', 'The player re-seats the next episode at the end of playback.', autoToggle.el),
  );
  const audioSel = sheetSelect(draft.audioLang, LANGS, (v) => {
    draft.audioLang = v;
  });
  syncers.push(() => audioSel.sync(draft.audioLang));
  playSec.append(sheetRow('Default audio lang', 'Seeds the player track menu every time a title loads.', audioSel.el));

  /* ---- addons pane: the manifest form, never hardcoded ---- */
  const addonSec = paneHead(pane('addons'), 'Addons Settings');
  /* r226 user ruling: the community directory has one front door and this is
     it. The nav pills, tab bar and footer stopped pointing at #/addons; the
     route still answers deep links through its own gate screen. The manifest
     form below configures the transport - this row opens the shelf itself. */
  const openDirBtn = document.createElement('sc-button');
  openDirBtn.setAttribute('label', 'Open add-ons');
  openDirBtn.addEventListener('sc-press', () => ctx.navigate('#/addons'));
  addonSec.append(
    sheetRow(
      'Community directory',
      'Browse and install community addons - the door the household PIN guards.',
      openDirBtn,
    ),
  );
  const manifest = ctx.source.getAddonManifest();
  const current = ctx.addon.config || {};
  const fields = {};
  const fieldInputs = [];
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
      fieldInputs.push({ key: c.key, el: input, kind: 'check' });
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
      fieldInputs.push({ key: c.key, el: input, kind: c.type });
    }
    if (c.hint) {
      const hint = document.createElement('p');
      hint.className = 'sc-field__hint';
      hint.textContent = c.hint;
      field.append(hint);
    }
    addonSec.append(field);
  }
  const collectAddon = () => {
    const values = {};
    for (const [key, get] of Object.entries(fields)) values[key] = get();
    return values;
  };
  const syncAddon = (src) => {
    for (const f of fieldInputs) {
      const v = src[f.key];
      if (f.kind === 'check') f.el.checked = !!v;
      else f.el.value = String(v != null ? v : '');
    }
  };
  syncers.push(() => syncAddon(snapAddon));
  const addonSaveBtn = document.createElement('sc-button');
  addonSaveBtn.setAttribute('label', 'Save config');
  addonSaveBtn.addEventListener('sc-press', () => {
    const next = normalizeConfig(manifest, collectAddon());
    ctx.addon.setConfig(next);
    snapAddon = { ...next };
    const keys = Object.keys(next);
    ctx.toast(
      'Config saved',
      `Keys present: ${keys.length ? keys.join(', ') : 'none'} - an unchecked checkbox is omitted, never stored as false.`,
      'match',
    );
  });
  const sourcesBtn = document.createElement('sc-button');
  sourcesBtn.setAttribute('label', 'Manage sources');
  sourcesBtn.setAttribute('variant', 'line');
  sourcesBtn.addEventListener('sc-press', () => ctx.navigate('#/sources'));
  const addonRow = document.createElement('div');
  addonRow.className = 'sc-settings__row';
  addonRow.append(addonSaveBtn, sourcesBtn);
  addonSec.append(addonRow);

  /* ---- account pane: profile switching ---- */
  const acctSec = paneHead(pane('account'), 'Account');
  const who = document.createElement('p');
  who.className = 'sc-settings__note';
  who.textContent = ctx.profile
    ? `Current profile: ${ctx.profile.name}${ctx.profile.kids ? ' (kids)' : ''}. History belongs to a profile; switching clears the shelf.`
    : 'No profile selected - the gate will ask on Home.';
  acctSec.append(who);
  /* r226: the household Settings PIN lives here - owner module
     ../household-lock.js keeps digits, storage and the session flag; this row
     only paints state and drives the three flows (set/change, prove-and-remove,
     arm/disarm). v1 precedent: re-arming proves the stored PIN, disarming is
     free, and one proof opens every guarded door until the next boot. Lock
     edits commit immediately - they are device facts, not draft preferences,
     so Save/Discard deliberately does not touch them. */
  const pinRow = document.createElement('div');
  pinRow.className = 'sc-set-row';
  const pinCopy = document.createElement('div');
  pinCopy.className = 'sc-set-row__copy';
  const pinTitle = document.createElement('h3');
  pinTitle.className = 'sc-set-row__title';
  pinTitle.textContent = 'Household Settings PIN';
  const pinSubP = document.createElement('p');
  pinSubP.className = 'sc-set-row__sub';
  pinCopy.append(pinTitle, pinSubP);
  const pinCtrls = document.createElement('div');
  pinCtrls.className = 'sc-settings__row';
  const pinToggle = sheetToggle(lock.snapshot().enabled, async (v) => {
    const st0 = lock.snapshot();
    if (!v) {
      lock.setEnabled(false);
      ctx.toast('Settings PIN off', 'The household guard is disarmed - the PIN stays stored.', 'warn');
      return;
    }
    if (st0.pin == null) {
      const created = await openPinpad({
        mode: 'set',
        title: 'Choose a Settings PIN',
        sub: 'Use 4 to 8 digits for the Settings PIN.',
      });
      if (created === false) {
        pinToggle.sync(false);
        return;
      }
      lock.setPin(created);
      ctx.toast('Settings PIN on', 'Add-ons now open behind the household PIN.', 'match');
      return;
    }
    const ok = await openPinpad({
      mode: 'verify',
      title: 'Prove the current PIN',
      sub: 'Re-arming the lock asks the household PIN once more.',
      check: (d) => d === st0.pin,
    });
    if (!ok) {
      pinToggle.sync(false);
      return;
    }
    lock.setEnabled(true);
    ctx.toast('Settings PIN on', 'Add-ons are guarded again at the gate.', 'match');
  });
  const pinChange = document.createElement('sc-button');
  pinChange.setAttribute('variant', 'line');
  pinChange.addEventListener('sc-press', async () => {
    const st0 = lock.snapshot();
    if (st0.pin != null) {
      const ok = await openPinpad({
        mode: 'verify',
        title: 'Current Settings PIN',
        sub: 'Prove the household PIN before replacing it.',
        check: (d) => d === st0.pin,
      });
      if (!ok) return;
    }
    const created = await openPinpad({
      mode: 'set',
      title: st0.pin == null ? 'Choose a Settings PIN' : 'New Settings PIN',
      sub: 'Use 4 to 8 digits for the Settings PIN.',
    });
    if (created === false) return;
    lock.setPin(created);
    ctx.toast(
      'Settings PIN saved',
      st0.pin == null ? 'The household PIN now guards Add-ons behind Settings.' : 'The household PIN changed.',
      'match',
    );
  });
  const pinRemove = document.createElement('sc-button');
  pinRemove.setAttribute('label', 'Remove');
  pinRemove.setAttribute('variant', 'ghost');
  pinRemove.addEventListener('sc-press', async () => {
    const st0 = lock.snapshot();
    const ok = await openPinpad({
      mode: 'verify',
      title: 'Confirm removal',
      sub: 'Enter the household PIN to remove it entirely.',
      check: (d) => d === st0.pin,
    });
    if (!ok) return;
    lock.clearPin();
    ctx.toast('Settings PIN removed', 'Add-ons open without proving anything again.', 'warn');
  });
  pinCtrls.append(pinChange, pinRemove, pinToggle.el);
  pinRow.append(pinCopy, pinCtrls);
  function paintPin() {
    const st = lock.snapshot();
    pinToggle.sync(st.enabled);
    pinSubP.textContent =
      st.pin == null
        ? 'Off - Add-ons open without proving anything.'
        : st.enabled
          ? st.sessionUnlocked
            ? 'On - unlocked for this session.'
            : 'On - locked until proved at the gate.'
          : 'Stored but disarmed - the gate stays open.';
    pinChange.setAttribute('label', st.pin == null ? 'Set PIN' : 'Change PIN');
    pinRemove.hidden = st.pin == null;
  }
  paintPin();
  acctSec.append(pinRow);
  const unLockSub = lock.onChange(() => paintPin());
  root.__scCleanup = () => unLockSub();
  const switchBtn = document.createElement('sc-button');
  switchBtn.setAttribute('label', 'Switch profile');
  switchBtn.setAttribute('variant', 'line');
  switchBtn.addEventListener('sc-press', () => {
    ctx.profile = null;
    try { localStorage.removeItem('scenix.profile'); } catch { /* private mode */ }
    ctx.navigate('#/home');
  });
  const manageBtn = document.createElement('sc-button');
  manageBtn.setAttribute('label', 'Manage profiles');
  manageBtn.setAttribute('variant', 'line');
  manageBtn.addEventListener('sc-press', () => ctx.navigate('#/manage'));
  const addBtn = document.createElement('sc-button');
  addBtn.setAttribute('label', 'Add profile');
  addBtn.setAttribute('variant', 'line');
  addBtn.addEventListener('sc-press', () => ctx.navigate('#/add'));
  const acctRow = document.createElement('div');
  acctRow.className = 'sc-settings__row';
  acctRow.append(switchBtn, manageBtn, addBtn);
  acctSec.append(acctRow);

  /* ---- subtitles pane: one real preference ---- */
  const subSec = paneHead(pane('subtitles'), 'Subtitles');
  const subSel = sheetSelect(draft.subLang, [{ value: 'off', label: 'Off' }, ...LANGS], (v) => {
    draft.subLang = v;
  });
  syncers.push(() => subSel.sync(draft.subLang));
  subSec.append(sheetRow('Default subtitle lang', 'Seeds the player caption menu; Off waits for a manual pick.', subSel.el));

  /* ---- interface pane: r282 gave the boot intro a home of its own ---- */
  const ifaceSec = paneHead(pane('interface'), 'Interface');
  /* r304 borrows v1 SettingsActivity pickRow('Text size'): title, choices and
     sub-copy verbatim. Device-local means NO profile gate (hence opts), and
     writing rides the single --s writer in app.js, so every screen on THIS
     browser repaints at once while other devices stay untouched. */
  ifaceSec.append(
    cycleRow(
      'Text size',
      'The size of every word and control on this browser.',
      () => ts.labelOf(ts.read()),
      () => {
        const cur = ts.read();
        const i = ts.CHOICES.indexOf(cur);
        return ts.CHOICES[(i + 1) % ts.CHOICES.length];
      },
      (v) => {
        const written = ts.write(v);
        ctx.toast('Text size set', `${ts.labelOf(written)} - repaints now, stays on this browser.`, 'match');
      },
      { needsProfile: false },
    ),
  );
  const introToggle = sheetToggle(draft.introAnimation, (v) => {
    draft.introAnimation = v;
  });
  syncers.push(() => introToggle.sync(draft.introAnimation));
  ifaceSec.append(
    sheetRow('Intro animation', 'Plays the brand plate once per start; Esc or a tap skips it.', introToggle.el),
  );
  /* r285 customise home, other half: Home owns hiding (the rail-head control
     writes prefs at click time); this pane owns bringing them back. The same
     immediate-commit precedent as the Household PIN row - actions on device
     facts persist when clicked, Save/Discard deliberately leave them alone.
     Entries carry their label so a chip keeps speaking even if a hub renames
     or retires the rail underneath; restore filters by object identity, which
     survives the ctx.savePrefs merge because entries are copied by reference. */
  const hidList = document.createElement('div');
  hidList.className = 'sc-set-hidlist';
  function paintHidden() {
    hidList.replaceChildren();
    const entries = Array.isArray(ctx.prefs.hiddenRails) ? ctx.prefs.hiddenRails : [];
    if (!entries.length) {
      const p = document.createElement('p');
      p.className = 'sc-settings__note';
      p.textContent = 'Nothing hidden right now - Home draws every rail it knows.';
      hidList.append(p);
      return;
    }
    for (const e of entries) {
      const btn = document.createElement('sc-button');
      btn.setAttribute('variant', 'line');
      /* label via attribute, never textContent: sc-button copies textContent into
         its inner .sc-btn but the host keeps the light-DOM node visible too, so a
         text label renders twice (measured on the r285 plate). pinRemove L494 set
         the precedent this round follows. */
      btn.setAttribute('label', 'Restore');
      btn.addEventListener('sc-press', () => {
        const rest = (Array.isArray(ctx.prefs.hiddenRails) ? ctx.prefs.hiddenRails : [])
          .filter((x) => x !== e);
        ctx.savePrefs({ hiddenRails: rest });
        paintHidden();
        ctx.toast('Rail restored', `${e.label || e.key} is back on your shelf.`, 'match');
      });
      hidList.append(sheetRow(e.label || e.key, `key: ${e.key}`, btn));
    }
  }
  paintHidden();
  ifaceSec.append(
    sheetHead('Hidden rails', 'Rails you hid from Home stay off your shelf until restored here.'),
    hidList,
  );

  /* ---- about pane: version, theme packs, hub honesty ---- */
  const aboutSec = paneHead(pane('about'), 'About');
  const verLine = document.createElement('p');
  verLine.className = 'sc-settings__note';
  verLine.textContent =
    'Scenix shell v2 - wave 13 build (0.13.0). Dual-mode source: hub-backed when the hub answers on this network, mock fixture otherwise. Hub-backed mode plays real copies in the player.';
  aboutSec.append(verLine);

  aboutSec.append(sheetHead('Theme pack', 'Packs repaint tokens only. Geometry is identical across all five - U3 holds by construction.'));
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
        /* r300: write through the one prefs writer so the choice survives a
           reload; app.js boot owns reading it back. */
        ctx.savePrefs({ themePack: p.id });
        for (const r of aboutSec.querySelectorAll('.sc-theme-row')) {
          r.dataset.active = r.dataset.pack === p.id ? '1' : '0';
        }
        ctx.toast('Theme applied', `${p.name} - tokens repainted, geometry unchanged.`, 'match');
      } else {
        ctx.toast('Pack refused', res.errors.join('; '), 'warn');
      }
    });
    aboutSec.append(row);
  }

  aboutSec.append(
    sheetHead('Diagnostics', 'What this build wired up, and what the network answered during this visit.'),
  );
  const names = ctx.registry.list().map((e) => `${e.name} (${e.slot.join('+')})`).join(', ');
  /* r290: the mode answer leads now. The old order opened on "Registered:
     mock-source(...)", so a household read a hub-backed visit as still running
     on fixtures - wiring is not data. Services follow, named as what they are,
     with their role in a hub-backed visit stated in the same breath. */
  const modeLine = document.createElement('p');
  modeLine.className = 'sc-settings__note';
  modeLine.textContent = 'Probing the hub for the live mode...';
  const diagNames = document.createElement('p');
  diagNames.className = 'sc-settings__note';
  diagNames.textContent = `Services wired in this build: ${names}. Hub-backed visits read rows from the hub first; the local shelf only answers where the hub refuses.`;
  aboutSec.append(modeLine, diagNames);
  ctx.hub.probe().then((st) => {
    modeLine.textContent = st.present ? MODE_LINE_HUB : MODE_LINE_MOCK;
  });
  const probeBtn = document.createElement('sc-button');
  probeBtn.setAttribute('label', 'Probe again');
  probeBtn.setAttribute('variant', 'line');
  probeBtn.addEventListener('sc-press', async () => {
    const st = await ctx.hub.probe();
    modeLine.textContent = st.present ? MODE_LINE_HUB : MODE_LINE_MOCK;
    ctx.toast('Hub probe done', st.present ? 'The hub answered.' : st.badge, st.present ? 'match' : 'neutral');
  });
  const probeRow = document.createElement('div');
  probeRow.className = 'sc-settings__row';
  probeRow.append(probeBtn);
  aboutSec.append(probeRow);

  /* r233: the hub publishes a deep health document at /healthz - software
     identity, an addon census with last-fetch errors, gateway engine state,
     debrid readiness and cache water levels. Diagnostics until now showed
     presence only; this section spends that document on rows a household can
     act on. The hub owns every number and the shell never invents one: a
     missing hub, or a hub that answers the door without the document, paints
     an honest single row instead of stale zeroes. */
  const healthSec = document.createElement('div');
  healthSec.className = 'sc-hub-health';
  aboutSec.append(healthSec);
  let healthBusy = false;
  async function paintHealth() {
    if (healthBusy) return;
    healthBusy = true;
    try {
      healthSec.textContent = '';
      if (!ctx.hub.status().present) {
        healthSec.append(sheetRow('Hub health', 'No hub answered on this network - there is no health document to read.'));
        return;
      }
      const h = await ctx.hub.request('/healthz', 8000);
      if (!h || typeof h !== 'object') {
        healthSec.append(sheetRow('Hub health', 'The hub answered the door but no health document came with it.'));
        return;
      }
      healthSec.append(
        sheetHead(
          'Hub health',
          'Live facts from the hub health document. Repainted when the connection state flips or when you ask again.',
        ),
      );
      const ident = [h.hub, h.version].filter(Boolean).join(' ');
      const listen = h.port ? ` on port ${h.port}` : '';
      const tlsWord = h.tls ? 'with TLS' : 'without TLS';
      const schemeWord = h.scheme === 'https' ? 'https' : 'http';
      healthSec.append(sheetRow('Hub software', `${ident || 'unnamed hub'}${listen} over ${schemeWord} ${tlsWord}.`));
      const census = h.addons && typeof h.addons === 'object' ? Object.values(h.addons) : [];
      const enabled = census.filter((a) => a && a.enabled).length;
      const broken = census.filter((a) => a && a.error);
      let addonSub = `${census.length} registered, ${enabled} enabled.`;
      if (broken.length) {
        const shown = broken.slice(0, 4).map((a) => a.name || a.id).join(', ');
        addonSub += ` ${broken.length} reported an error at their last fetch (${shown}${broken.length > 4 ? ', others' : ''}).`;
      } else {
        addonSub += ' No addon reported an error at its last fetch.';
      }
      healthSec.append(sheetRow('Addons the hub serves', addonSub));
      const gw = h.gateway && typeof h.gateway === 'object' ? h.gateway : null;
      if (gw) {
        const kind = gw.engineKind === 'external' ? 'An external engine' : 'The builtin engine';
        const reach = gw.reachable ? 'is reachable' : 'is not reachable right now';
        const prep = Number.isFinite(gw.prepared) ? ` ${gw.prepared} prepared streams held warm.` : '';
        healthSec.append(sheetRow('Stream gateway', `${kind} in mode ${gw.mode || 'unknown'}, and it ${reach}.${prep}`));
      }
      const deb = h.debrid && typeof h.debrid === 'object' ? h.debrid : null;
      if (deb && typeof deb.note === 'string' && deb.note) {
        healthSec.append(sheetRow('Debrid accounts', deb.note));
      }
      const seg = h.caches && h.caches.segcache && typeof h.caches.segcache === 'object' ? h.caches.segcache : null;
      if (seg) {
        healthSec.append(
          sheetRow(
            'Cache water levels',
            `The segment cache holds ${seg.diskMB} MB of ${seg.capMB} MB; the item store sits at ${seg.storeMB} of ${seg.storeCapMB} MB with ${seg.storeEntries} entries.`,
          ),
        );
      }
      const note = document.createElement('p');
      note.className = 'sc-settings__note';
      note.textContent = `Health document fetched at ${new Date().toLocaleTimeString()}.`;
      healthSec.append(note);
      const ctrlRow = document.createElement('div');
      ctrlRow.className = 'sc-settings__row';
      const refreshBtn = document.createElement('sc-button');
      refreshBtn.setAttribute('label', 'Refresh health');
      refreshBtn.setAttribute('variant', 'line');
      refreshBtn.addEventListener('sc-press', () => {
        paintHealth();
      });
      ctrlRow.append(refreshBtn);
      healthSec.append(ctrlRow);
    } finally {
      healthBusy = false;
    }
  }

  /* r232: the hub guards its own mutations behind ITS Settings PIN - a server-
     side secret, separate from this device's household-lock gate. One honest
     row reports both facts (what the hub asks, what this device holds) and mints
     the capability through the transport owner; hub-port.js stores the token,
     every protected request inherits it automatically. The row repaints when it
     opens and after each attempt; a later full "This Hub" pane from the settings
     parity round may adopt this block whole, so it stays self-contained. */
  aboutSec.append(
    sheetHead(
      'Hub session',
      'The hub keeps installs and removals behind its own Settings PIN. Browsing never needs it; one unlock carries every protected write from this device.',
    ),
  );
  const hubSessRow = document.createElement('div');
  hubSessRow.className = 'sc-set-row';
  const hubSessCopy = document.createElement('div');
  hubSessCopy.className = 'sc-set-row__copy';
  const hubSessTitle = document.createElement('h3');
  hubSessTitle.className = 'sc-set-row__title';
  hubSessTitle.textContent = 'Hub household session';
  const hubSessSub = document.createElement('p');
  hubSessSub.className = 'sc-set-row__sub';
  hubSessCopy.append(hubSessTitle, hubSessSub);
  const hubSessCtrls = document.createElement('div');
  hubSessCtrls.className = 'sc-settings__row';
  const hubUnlockBtn = document.createElement('sc-button');
  hubUnlockBtn.setAttribute('label', 'Unlock');
  hubUnlockBtn.setAttribute('variant', 'line');
  hubSessCtrls.append(hubUnlockBtn);
  hubSessRow.append(hubSessCopy, hubSessCtrls);
  aboutSec.append(hubSessRow);
  let hubSessBusy = false;
  async function paintHubSession() {
    hubUnlockBtn.hidden = true;
    if (!ctx.hub.status().present) {
      hubSessSub.textContent = 'No hub answered on this network - nothing here to unlock.';
      return;
    }
    const snap = ctx.hub.adminSnapshot();
    const cfg = await ctx.hub.request('/app/v1/settings', 6000);
    const lockInfo = cfg && cfg.settings && typeof cfg.settings.lock === 'object' ? cfg.settings.lock : null;
    if (snap.active) {
      hubSessSub.textContent = 'Session open on this device - protected writes go through until it expires or the page reloads.';
      return;
    }
    if (!lockInfo || lockInfo.enabled !== true || lockInfo.pinSet !== true) {
      hubSessSub.textContent = 'The hub asks no PIN for protected writes - installs go straight through.';
      return;
    }
    hubSessSub.textContent = 'Locked - the hub keeps a Settings PIN of its own; installs and removals ask for it.';
    hubUnlockBtn.hidden = false;
  }
  hubUnlockBtn.addEventListener('sc-press', async () => {
    if (hubSessBusy) return;
    hubSessBusy = true;
    const wasActive = ctx.hub.adminSnapshot().active;
    const entered = await openPinpad({
      mode: 'verify',
      title: 'Hub household session',
      sub: 'Enter the Settings PIN the hub itself keeps. This device then carries the session for protected writes.',
      check: async (d) => {
        const res = await ctx.hub.unlock(d);
        if (res.ok) return true;
        return res.message;
      },
    });
    hubSessBusy = false;
    await paintHubSession();
    if (entered !== false && !wasActive && ctx.hub.adminSnapshot().active) {
      ctx.toast('Hub session open', 'Installs and removals now carry this device\'s capability.', 'match');
    }
  });
  /* The hub truth arrives late sometimes: a cold hub spends seconds on its
     first /healthz build, the boot probe times out, and the bounded re-probe
     flips presence ~6s in. A row painted once would keep the stale "no hub"
     copy forever, so the row rides the same sc-hub-status channel the badge
     uses. Cleanup merges with whatever the pane already owns - the household
     lock subscription above installed one through root.__scCleanup, and
     replacing it here would silently unhook that. */
  function onHubStatusFlip() {
    paintHubSession();
    paintHealth();
  }
  document.addEventListener('sc-hub-status', onHubStatusFlip);
  const prevScreenCleanup = root.__scCleanup;
  root.__scCleanup = () => {
    if (prevScreenCleanup) prevScreenCleanup();
    document.removeEventListener('sc-hub-status', onHubStatusFlip);
  };
  paintHubSession();
  paintHealth();

  /* ---- footer: sheet L485-488, the commit point for the whole draft ---- */
  const foot = document.createElement('div');
  foot.className = 'sc-settings__foot';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'sc-settings__save';
  saveBtn.textContent = 'Save Changes';
  const discardBtn = document.createElement('button');
  discardBtn.type = 'button';
  discardBtn.className = 'sc-settings__discard';
  discardBtn.textContent = 'Discard';
  foot.append(saveBtn, discardBtn);
  body.append(foot);

  saveBtn.addEventListener('click', () => {
    ctx.savePrefs({
      hwAccel: draft.hwAccel,
      torrentProfile: draft.torrentProfile,
      cacheGb: draft.cacheGb,
      communityAddons: draft.communityAddons,
      autoplayNext: draft.autoplayNext,
      audioLang: draft.audioLang,
      subLang: draft.subLang,
      introAnimation: draft.introAnimation,
    });
    const next = normalizeConfig(manifest, collectAddon());
    ctx.addon.setConfig(next);
    snapAddon = { ...next };
    /* Diff BEFORE resnap: the snapshot must still hold the pre-commit values,
       otherwise every save reports "Nothing moved" and the toast lies. */
    const changed = Object.keys(draft).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(snapPrefs[k]));
    resnap();
    ctx.toast(
      'Settings saved',
      changed.length ? `Changed: ${changed.join(', ')}.` : 'Nothing moved since the last save.',
      'match',
    );
  });
  discardBtn.addEventListener('click', () => {
    Object.assign(draft, snapPrefs);
    syncAddon(snapAddon);
    paintAll();
    ctx.toast('Changes discarded', 'Controls restored to the last saved state.', 'neutral');
  });

  /* ---- pane switching: sheet shows Streaming active on arrival ---- */
  const stopBtns = [];
  function show(id) {
    for (const b of stopBtns) {
      const on = b.dataset.stop === id;
      b.classList.toggle('is-active', on);
      if (on) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
    for (const [pid, sec] of Object.entries(panes)) sec.classList.toggle('is-on', pid === id);
  }
  for (const s of STOPS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-settings__stop';
    b.dataset.stop = s.id;
    b.append(icon(s.glyph, 20));
    const label = document.createElement('span');
    label.textContent = s.label;
    b.append(label);
    b.addEventListener('click', () => show(s.id));
    nav.append(b);
    stopBtns.push(b);
  }

  /* r273: on phone widths this nav becomes a horizontal row and tabs can sit
     off-screen with no cue at all. This screen owns the honest state - which
     edges still hold content - and shell.css paints the fade from it. The
     attributes stay false whenever the row fits, so desktop never sees them. */
  const syncNavFade = () => {
    const max = nav.scrollWidth - nav.clientWidth;
    nav.dataset.fadeStart = String(max > 4 && nav.scrollLeft > 4);
    nav.dataset.fadeEnd = String(max > 4 && nav.scrollLeft < max - 4);
  };
  nav.addEventListener('scroll', syncNavFade, { passive: true });
  new ResizeObserver(syncNavFade).observe(nav);
  syncNavFade();

  root.append(side, body);
  paintAll();
  show(STOPS[0].id);
  return root;
}

export default renderSettings;
