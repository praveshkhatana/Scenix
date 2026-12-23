/* ==========================================================================
   packages/shell-web/screens/addons.js - the addon community screen.

   Recovered 22 Dec 2026 from design export 51b20d21 ("Addon Community"):
   header with an Official & Verified badge, a featured hero banner, a
   Recommended-for-you grid of install/remove cards, plus a working search
   field and filter chips the export only drew static. Deviations from the
   export, each on purpose:

   - The export parked filters in a fixed sidebar. This shell has no sidebar
     room, so All Addons / Movies / Series / Channels / Utility live as chips
     above the grid, and an Installed chip swaps the grid to the installed
     shelf instead. Counts are real fixture counts, never the export's
     painted numbers.
   - The hero photo is an unsplash URL. Offline culture wins: the banner
     paints the brand gradient under a surface scrim with the addon glyph as
     a watermark.
   - Card copy says Scenix where the export said Stremio; this shell IS the
     product. The export's "worlds largest" typo ships corrected.
   - The carousel caret pair beside the section title is omitted: every card
     is already on the page, so arrows would promise a scroll that cannot
     happen.

   Data owner: createAddonAdmin in core/mock-source.js owns every fact - the
   rows, the directory projection, the install/remove semantics. This screen
   renders those facts and mutates through the admin port only. It derives
   nothing of its own beyond formatting (the install tally) and presentation
   (art keys that map to CSS gradients, glyphs that map to icons.js).

   r231 upgrade - three owners share this screen and each answer is labelled:
   when the household hub answers, hub-source.directory() owns catalog membership
   and descriptor facts (the grid shows the REAL index, not fiction); the mock
   admin keeps the offline shelf; addon-direct.js keeps the browser-direct door
   below. The merge rule lives in refreshSnapshot() and is written down there.
   ========================================================================== */
import { icon } from '../icons.js';
import lock from '../household-lock.js';
import { askHouseholdPin } from '../pinpad.js';
import { popIn, staggerRise } from '../motion.js';
import {
  readDirect,
  saveDirect,
  normalizeAddonUrl,
  baseUrlOf,
  probeManifest,
} from '../addon-direct.js';

/** Install tally, formatted the way the export prints it: millions carry a
    lime "+" suffix, thousands round to K, uncounted rows hide the stat. */
function fmtInstalls(n) {
  if (typeof n !== 'number') return null;
  if (n >= 1e6) {
    const m = Math.round((n / 1e6) * 10) / 10;
    return { text: `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M+`, hot: true };
  }
  if (n >= 1e3) return { text: `${Math.round(n / 1e3)}K`, hot: false };
  return { text: String(n), hot: false };
}

/* r226 gate: the community shelf now has one front door (Settings -> Addons),
   but the route itself still answers - a deep link, a bookmark, or a stale
   footer memory all land here. When the household PIN is armed and this boot
   has not proved it, the screen becomes the gate instead: one card, one button,
   honest copy. The guard lives HERE, in the screen that owns the route, so no
   router hook can drift out of sync with it (SSOT ruling of r226). */
function lockGate(ctx) {
  const root = document.createElement('div');
  root.className = 'sc-addons sc-lockgate';
  const card = document.createElement('div');
  card.className = 'sc-lockgate__card';
  const tile = document.createElement('span');
  tile.className = 'sc-lockgate__tile';
  tile.append(icon('lock', 28));
  const h1 = document.createElement('h1');
  h1.textContent = 'Add-ons sit behind the Settings PIN';
  const p = document.createElement('p');
  p.className = 'sc-lockgate__note';
  p.textContent =
    'One PIN for the household guards this shelf. Prove it once per session - every guarded door opens until the next boot.';
  const btn = document.createElement('sc-button');
  btn.setAttribute('label', 'Unlock add-ons');
  btn.addEventListener('sc-press', async () => {
    const ok = await askHouseholdPin(ctx, 'Enter the household PIN to open Add-ons.');
    if (ok) ctx.navigate('#/addons');
  });
  card.append(tile, h1, p, btn);
  root.append(card);
  popIn(card);
  return root;
}

export async function renderAddons(ctx) {
  if (lock.isLockedNow()) return lockGate(ctx);
  const root = document.createElement('div');
  root.className = 'sc-addons';

  const KINDS = ['Movies', 'Series', 'Channels', 'Utility'];
  const state = { q: '', chip: 'all' }; // chip: all | kind:<K> | installed
  let firstPaint = true; // r226: the GSAP rise plays once on the first fill
  const actionButtons = new Set(); // live card/hero buttons mirroring one row's state
  let modalAction = null; // the detail modal's own button, synced alongside
  let snap = { entries: [], installed: [], featured: null, gateOff: false };
  /* r231 live-index state: one fetch per visit, merged over the mock shelf.
     liveFlip holds install/remove decisions made on THIS visit so the grid never
     waits for the hub's next directory answer to show the truth the user just made. */
  let liveDir = null; // normalized live directory once it lands, null while refused
  let liveBusy = false; // a fetch is in flight
  const liveFlip = new Map(); // community id -> installed boolean decided locally
  const liveAddonIds = new Map(); // community id -> hub addon id learned from an install reply
  const mutating = new Set(); // community ids with an install/remove request in flight

  /* ---- header: mark, title, verified badge, honest note ---- */
  const head = document.createElement('header');
  head.className = 'sc-addons__head';
  const titleRow = document.createElement('div');
  titleRow.className = 'sc-addons__title-row';
  const brand = document.createElement('sc-brand'); // one owner of the mark, like every sibling screen
  const h1 = document.createElement('h1');
  h1.textContent = 'Addon Community';
  const badge = document.createElement('span');
  badge.className = 'sc-addons__badge';
  badge.textContent = 'Official & Verified';
  titleRow.append(brand, h1, badge);
  const note = document.createElement('p');
  note.className = 'sc-addons__note';
  head.append(titleRow, note);

  /* ---- tools: filter chips left, search right ---- */
  const tools = document.createElement('div');
  tools.className = 'sc-addons__tools';
  const chips = document.createElement('div');
  chips.className = 'sc-addons__chips';
  chips.setAttribute('role', 'group');
  chips.setAttribute('aria-label', 'Filter addons');
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'sc-addons__search';
  searchInput.placeholder = 'Search addons...';
  searchInput.setAttribute('aria-label', 'Search addons by name or description');
  tools.append(chips, searchInput);

  /* ---- r230: the direct add-on door. The shelf above answers to the directory
     owner and, with a hub reachable, to the household wire; this band answers to
     the person using the device. Paste any community add-on URL and its manifest
     is fetched straight from this browser - the standalone promise that keeps the
     hub optional instead of mandatory. Owner split (ruling of r230): mock admin
     owns curated directory facts, hub-source owns the hub wire, addon-direct.js
     owns this browser-direct protocol. ---- */
  const directBand = document.createElement('section');
  directBand.className = 'sc-addons__direct';
  const directHead = document.createElement('div');
  directHead.className = 'sc-addons__direct-head';
  const directTitle = document.createElement('h2');
  directTitle.className = 'sc-addons__direct-title';
  directTitle.textContent = 'Direct add-ons';
  const directNote = document.createElement('p');
  directNote.className = 'sc-addons__direct-note';
  directNote.textContent =
    'Your own door - paste any community add-on URL and this shell fetches its manifest straight from the browser. No hub needed.';
  directHead.append(directTitle, directNote);
  const directForm = document.createElement('div');
  directForm.className = 'sc-addons__direct-form';
  const directInput = document.createElement('input');
  directInput.type = 'url';
  directInput.className = 'sc-addons__direct-input';
  directInput.placeholder = 'https://torrentio.strem.fun';
  directInput.setAttribute('aria-label', 'Community add-on URL');
  const directAdd = document.createElement('sc-button');
  directAdd.setAttribute('label', 'Add add-on');
  directForm.append(directInput, directAdd);
  const directRows = document.createElement('ul');
  directRows.className = 'sc-addons__direct-list';
  directBand.append(directHead, directForm, directRows);

  /* ---- hero banner: the featured community row, export sheet 51b20d21 ---- */
  const hero = document.createElement('section');
  hero.className = 'sc-addons__hero';
  hero.hidden = true;
  const heroWatermark = document.createElement('div');
  heroWatermark.className = 'sc-addons__hero-art';
  heroWatermark.setAttribute('aria-hidden', 'true');
  const heroBody = document.createElement('div');
  heroBody.className = 'sc-addons__hero-body';
  const eyebrow = document.createElement('p');
  eyebrow.className = 'sc-addons__eyebrow';
  eyebrow.append(icon('sparkle', 14), document.createTextNode(' Featured Community Addon'));
  const heroName = document.createElement('h2');
  heroName.className = 'sc-addons__hero-name';
  const heroDesc = document.createElement('p');
  heroDesc.className = 'sc-addons__hero-desc';
  const heroActions = document.createElement('div');
  heroActions.className = 'sc-addons__hero-actions';
  heroBody.append(eyebrow, heroName, heroDesc, heroActions);
  hero.append(heroWatermark, heroBody);

  /* ---- recommended section + grid ---- */
  const sectionTitle = document.createElement('h2');
  sectionTitle.className = 'sc-addons__section';
  sectionTitle.textContent = 'Recommended for you';
  const grid = document.createElement('div');
  grid.className = 'sc-addons__grid';

  const empty = document.createElement('div');
  empty.className = 'sc-empty sc-addons__empty';
  empty.hidden = true;
  const emptyTitle = document.createElement('p');
  emptyTitle.className = 'sc-empty__title';
  const emptyNote = document.createElement('p');
  emptyNote.className = 'sc-empty__note';
  const emptyClear = document.createElement('button');
  emptyClear.type = 'button';
  emptyClear.className = 'sc-button sc-button--line sc-addons__empty-clear';
  emptyClear.textContent = 'Clear search';
  empty.append(emptyTitle, emptyNote, emptyClear);
  emptyClear.addEventListener('click', () => {
    state.q = '';
    searchInput.value = '';
    paint();
    searchInput.focus();
  });

  const modal = document.createElement('sc-modal'); // focus trap and Esc already exist in the kit
  root.append(head, tools, directBand, hero, sectionTitle, grid, empty, modal);

  /* ---- direct door state: saved list plus a session-wide probe cache ---- */
  let stored = readDirect();
  const probed = new Map(); // base url -> finished probe result
  const inflight = new Set(); // base urls currently being fetched

  function paintDirect() {
    directRows.replaceChildren();
    for (const entry of stored) {
      const base = baseUrlOf(entry.url);
      const res = probed.get(base);
      const li = document.createElement('li');
      li.className = 'sc-addons__direct-row';
      const info = document.createElement('div');
      info.className = 'sc-addons__direct-info';
      const nameB = document.createElement('b');
      nameB.className = 'sc-addons__direct-name';
      nameB.textContent = res && res.status === 'ok' ? res.manifest.name : base;
      const meta = document.createElement('span');
      meta.className = 'sc-addons__direct-meta';
      if (res && res.status === 'ok') {
        const bits = [];
        if (res.manifest.version) bits.push(`v${res.manifest.version}`);
        if (res.manifest.types.length) bits.push(res.manifest.types.join(', '));
        if (res.manifest.resources.length) bits.push(res.manifest.resources.join(', '));
        meta.textContent = bits.join(' - ') || entry.url;
      } else {
        meta.textContent = entry.url;
      }
      info.append(nameB, meta);
      const chip = document.createElement('span');
      chip.className = 'sc-addons__direct-state';
      if (!res) {
        chip.textContent = 'probing...';
        chip.classList.add('sc-addons__direct-state--wait');
      } else if (res.status === 'ok') {
        chip.textContent = 'connected';
        chip.classList.add('sc-addons__direct-state--ok');
        chip.title = res.manifest.description || res.manifest.id;
      } else {
        chip.textContent = `refused: ${res.reason}`;
        chip.classList.add('sc-addons__direct-state--bad');
      }
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'sc-addons__direct-remove';
      rm.textContent = 'Remove';
      rm.addEventListener('click', () => {
        stored = stored.filter((e) => baseUrlOf(e.url) !== base);
        saveDirect(stored);
        paintDirect();
        ctx.toast('Add-on removed', `${base} will not be asked again on this device.`, 'neutral');
      });
      li.append(info, chip, rm);
      directRows.append(li);
    }
  }

  function kickProbe(entry) {
    const base = baseUrlOf(entry.url);
    if (probed.has(base) || inflight.has(base)) return;
    inflight.add(base);
    probeManifest(entry.url).then((res) => {
      inflight.delete(base);
      probed.set(base, res);
      paintDirect();
    });
  }

  function doAddDirect() {
    const raw = directInput.value.trim();
    if (!raw) {
      ctx.toast('Nothing to add', 'Paste an add-on URL first - the field is empty.', 'warn');
      return;
    }
    const url = normalizeAddonUrl(raw);
    if (!url) {
      ctx.toast(
        'Not an add-on URL',
        'A direct add-on needs an http(s) address; the shell appends /manifest.json when you leave it off.',
        'warn',
      );
      return;
    }
    const base = baseUrlOf(url);
    if (stored.some((e) => baseUrlOf(e.url) === base)) {
      ctx.toast('Already on your list', `${base} is already wired as a direct add-on.`, 'warn');
      return;
    }
    const entry = { url, addedAt: Date.now() };
    stored = [...stored, entry];
    saveDirect(stored);
    directInput.value = '';
    paintDirect();
    kickProbe(entry);
  }

  directAdd.addEventListener('sc-press', doAddDirect);
  directInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doAddDirect();
  });

  /* Persisted doors re-probe silently on every visit; results land as chips. */
  paintDirect();
  for (const entry of stored) kickProbe(entry);

  /* ---- data snapshot: mock shelf first, live index merged over it -------------
     Owner ruling (r231): when the hub answered, IT owns membership and descriptors;
     local mutations (liveFlip) ride on top until the next silent resync replaces
     them with server truth. Mock rows survive only as installed ones - they are
     this device's own history, not fiction the live index needs to vouch for.
     The featured hero is a mock-mode marketing slab: the live index publishes no
     featured flag, so live mode hides the hero instead of inventing a favourite.
     Search stays local over whichever list is on the shelf - the hub also exposes
     ?q= for clients that prefer server-side filtering; this screen keeps ONE code
     path for both sources rather than growing a second filter branch. */
  function refreshSnapshot() {
    const dir = ctx.addonAdmin.communityDirectory();
    const gateOff = dir.entries.length === 0 && /off/i.test(dir.note);
    let entries = dir.entries;
    let featured = entries.find((r) => r.featured) || null;
    let installed = ctx.addonAdmin.listAddons();
    let noteText = dir.note;
    if (!gateOff && liveDir) {
      const live = liveDir.entries.map((r) => {
        const on = liveFlip.has(r.id) ? liveFlip.get(r.id) : r.installed;
        return { ...r, installed: on, state: on ? 'ready' : null };
      });
      entries = [...live, ...dir.entries.filter((r) => r.installed)];
      installed = [...ctx.addonAdmin.listAddons(), ...live.filter((r) => r.installed)];
      featured = null;
      noteText = `Live community index from your household hub - ${live.length} entries. ${liveDir.notice}`;
    }
    note.textContent = noteText;
    snap = { entries, installed, featured, gateOff };
  }

  function findRow(id) {
    return [...snap.entries, ...snap.installed].find((r) => r.id === id) || null;
  }

  /* ---- action buttons: one fact, three looks (card, hero, modal) ---- */
  function setCardAction(btn, row) {
    btn.replaceChildren();
    btn.classList.remove('sc-addon-card__btn--solid', 'sc-addon-card__btn--ghost');
    if (row.installed) {
      btn.classList.add('sc-addon-card__btn--ghost');
      btn.append(icon('check', 14), document.createTextNode(' Installed'));
      btn.setAttribute('aria-label', `Remove ${row.name}`);
      btn.title = `Remove ${row.name}`;
    } else {
      btn.classList.add('sc-addon-card__btn--solid');
      btn.append(icon('plus', 14), document.createTextNode(' Install'));
      btn.setAttribute('aria-label', `Install ${row.name}`);
      btn.title = `Install ${row.name}`;
    }
  }

  function setHeroAction(btn, row) {
    btn.replaceChildren();
    btn.classList.toggle('sc-addon-hero-btn--grad', !row.installed);
    btn.classList.toggle('sc-addon-hero-btn--glass', row.installed);
    if (row.installed) {
      btn.append(icon('check', 15), document.createTextNode(' Remove'));
      btn.setAttribute('aria-label', `Remove ${row.name}`);
    } else {
      btn.append(icon('plus', 15), document.createTextNode(' Install Addon'));
      btn.setAttribute('aria-label', `Install ${row.name}`);
    }
  }

  function syncActions() {
    for (const btn of actionButtons) {
      const row = findRow(btn.dataset.addonId);
      if (!row) continue;
      if (btn.classList.contains('sc-addon-hero-btn')) setHeroAction(btn, row);
      else setCardAction(btn, row);
    }
    if (modalAction) {
      const row = findRow(modalAction.dataset.addonId);
      if (row) setCardAction(modalAction, row);
    }
  }

  async function toggleAddon(row) {
    if (mutating.has(row.id)) return;
    if (row.live) return toggleLive(row);
    const res = row.installed
      ? ctx.addonAdmin.removeAddon(row.id)
      : ctx.addonAdmin.installCommunity(row.id);
    if (!res.ok) {
      const gated = res.error === 'community-disabled';
      ctx.toast(
        gated ? 'Gate is closed' : 'Change refused',
        gated
          ? 'Community Addons are off - turn them back on in Settings, General.'
          : `${row.name} could not be changed just now (${res.error}).`,
        'warn',
      );
      return;
    }
    refreshSnapshot();
    paint();
    syncActions();
    ctx.toast(
      row.installed ? `${row.name} removed` : `${row.name} installed`,
      row.installed
        ? 'The shelf keeps its last answer until the next refresh.'
        : 'Its listings join the home shelf on the next refresh.',
      'neutral',
    );
  }

  /* Live rows mutate on the hub, not here. The acknowledgement rule, the opaque
     ids and the addon-id bookkeeping all belong to hub-source; this layer only
     reads the refusal codes and says them honestly - no invented success. */
  async function toggleLive(row) {
    mutating.add(row.id);
    try {
      if (row.installed) {
        const hubId = liveAddonIds.get(row.id) || row.id;
        const res = await ctx.hubSource.removeAddon(hubId);
        if (res.ok) {
          liveFlip.set(row.id, false);
          liveAddonIds.delete(row.id);
          refreshSnapshot();
          paint();
          syncActions();
          ctx.toast(
            `${row.name} removed`,
            'The hub dropped it; its listings leave the home shelf on the next refresh.',
            'neutral',
          );
          resyncLive();
          return;
        }
        if (res.status === 404) {
          ctx.toast(
            'Hub does not know that id',
            `${row.name} is installed on the hub under another id. A resync will align the shelf.`,
            'warn',
          );
          return;
        }
        ctx.toast('Removal refused', `${row.name} could not be removed (hub status ${res.status}).`, 'warn');
        return;
      }
      const res = await ctx.hubSource.installCommunityAddon(row.id);
      if (res.ok) {
        liveFlip.set(row.id, true);
        const hubId = res.data && res.data.addon && res.data.addon.id;
        if (hubId) liveAddonIds.set(row.id, hubId);
        refreshSnapshot();
        paint();
        syncActions();
        ctx.toast(
          `${row.name} installed`,
          'Its listings join the home shelf on the next refresh.',
          'neutral',
        );
        resyncLive();
        return;
      }
      if (res.code === 'configuration-required') {
        ctx.toast(
          'Setup step missing',
          `${row.name} needs a browser-side setup step first - that flow belongs to the Sources parity work.`,
          'warn',
        );
      } else if (res.status === 403) {
        ctx.toast(
          'Household PIN needed',
          'The hub guards installs and removals with a Settings PIN of its own. Open Settings, then About > Hub session, and unlock once - this device carries the capability after that.',
          'warn',
        );
      } else if (res.code === 'unknown-addon') {
        ctx.toast('Stale listing', `${row.name} is no longer on the hub index. A resync will align the shelf.`, 'warn');
      } else {
        ctx.toast('Install refused', `${row.name} could not be installed (hub status ${res.status}).`, 'warn');
      }
    } finally {
      mutating.delete(row.id);
    }
  }

  /* Silent resync: re-read the directory so server truth replaces this visit's
     local flips. A refusal here changes nothing - the shelf keeps what it showed. */
  function resyncLive() {
    ctx.hubSource
      .directory()
      .then((j) => {
        if (!root.isConnected || !j) return;
        liveDir = j;
        liveFlip.clear();
        refreshSnapshot();
        paint();
        syncActions();
      })
      .catch(() => {});
  }

  /* One live fetch per visit, started AFTER the mock shelf is already painted:
     the fast first frame wins, the truth lands a moment later and swaps in place.
     A refusal leaves the mock shelf standing and claims nothing - but a flaky
     probe must not freeze the shelf in fiction for the whole visit, so a miss
     retries on the hub's own re-probe rhythm (bounded, never forever). */
  let liveAttempts = 0;
  function kickLive() {
    if (liveBusy || liveDir || liveAttempts >= 3) return;
    liveBusy = true;
    liveAttempts += 1;
    ctx.hubSource
      .directory()
      .then((j) => {
        liveBusy = false;
        if (!root.isConnected) return;
        if (!j) {
          if (liveAttempts < 3) setTimeout(kickLive, 6000);
          return;
        }
        liveDir = j;
        refreshSnapshot();
        paint();
        syncActions();
      })
      .catch(() => {
        liveBusy = false;
        if (root.isConnected && liveAttempts < 3) setTimeout(kickLive, 6000);
      });
  }

  function makeActionButton(row) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-addon-card__btn';
    btn.dataset.addonId = row.id;
    actionButtons.add(btn);
    setCardAction(btn, row);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleAddon(findRow(row.id) || row);
    });
    return btn;
  }

  /* ---- one card, export sheet 51b20d21 anatomy ---- */
  function makeCard(row) {
    const card = document.createElement('article');
    card.className = 'sc-addon-card';
    card.dataset.id = row.id;

    const top = document.createElement('div');
    top.className = 'sc-addon-card__top';
    const art = document.createElement('div');
    art.className = `sc-addon-card__art sc-addon-card__art--${row.art || 'slate'}`;
    art.setAttribute('aria-hidden', 'true');
    art.append(icon(row.glyph || 'dots'));
    top.append(art);

    const stat = fmtInstalls(row.installs);
    if (stat) {
      const stats = document.createElement('div');
      stats.className = 'sc-addon-card__stats';
      const label = document.createElement('span');
      label.className = 'sc-addon-card__stats-label';
      label.textContent = 'Installs';
      const value = document.createElement('b');
      value.className = stat.hot ? 'sc-addon-card__installs sc-addon-card__installs--hot' : 'sc-addon-card__installs';
      value.textContent = stat.text;
      stats.append(label, value);
      top.append(stats);
    }

    const body = document.createElement('div');
    body.className = 'sc-addon-card__body';
    const name = document.createElement('h3');
    name.className = 'sc-addon-card__name';
    name.textContent = row.name;
    const desc = document.createElement('p');
    desc.className = 'sc-addon-card__desc';
    desc.textContent = row.description;
    body.append(name, desc);

    const foot = document.createElement('div');
    foot.className = 'sc-addon-card__foot';
    const version = document.createElement('span');
    version.className = 'sc-addon-card__version';
    version.textContent = row.version ? `Version ${row.version}` : 'Version unlisted';
    foot.append(version);
    if (row.state === 'dead') {
      const quiet = document.createElement('span');
      quiet.className = 'sc-addon-card__state';
      quiet.textContent = 'Quiet';
      quiet.title = 'Installed, but it has not answered recently.';
      foot.append(quiet);
    }
    foot.append(makeActionButton(row));

    card.append(top, body, foot);
    card.addEventListener('click', () => openDetail(row.id));
    return card;
  }

  /* ---- details modal ---- */
  function openDetail(id) {
    const row = findRow(id);
    if (!row) return;
    const wrap = document.createElement('div');
    wrap.className = 'sc-addon-detail';
    const desc = document.createElement('p');
    desc.className = 'sc-addon-detail__desc';
    desc.textContent = row.description;
    wrap.append(desc);

    const stat = fmtInstalls(row.installs);
    const facts = [
      ['Version', row.version || 'unlisted'],
      ['Installs', stat ? stat.text : 'not counted'],
      ['Kind', row.kind || 'Other'],
      ['State', row.state || (row.live ? 'not installed' : 'unknown')],
    ];
    for (const [k, v] of facts) {
      const line = document.createElement('div');
      line.className = 'sc-addon-detail__row';
      const key = document.createElement('span');
      key.textContent = k;
      const val = document.createElement('b');
      val.textContent = v;
      line.append(key, val);
      wrap.append(line);
    }

    const hint = document.createElement('p');
    hint.className = 'sc-addon-detail__hint';
    hint.textContent = row.live
      ? 'Descriptor from the hub live index - install and remove run on the hub itself.'
      : 'Directory descriptor only - no live index is claimed behind this card.';
    const action = makeActionButton(row);
    modalAction = action;
    wrap.append(hint);
    // r271: the action leaves the scroller - the kit pins it as the footer so
    // Install/Remove stays reachable without scrolling on short viewports.
    modal.open({ title: row.name, body: wrap, footer: action });
  }

  /* ---- chips: real counts, one active at a time ---- */
  function buildChips() {
    chips.replaceChildren();
    const defs = [{ key: 'all', label: 'All addons', count: snap.entries.length }];
    for (const k of KINDS) {
      defs.push({ key: `kind:${k}`, label: k, count: snap.entries.filter((r) => r.kind === k).length });
    }
    defs.push({ key: 'installed', label: 'Installed', count: snap.installed.length });
    for (const def of defs) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sc-addon-chip';
      chip.setAttribute('aria-pressed', String(state.chip === def.key));
      if (state.chip === def.key) chip.classList.add('sc-addon-chip--on');
      const count = document.createElement('span');
      count.className = 'sc-addon-chip__count';
      count.textContent = String(def.count);
      chip.append(document.createTextNode(`${def.label} `), count);
      chip.addEventListener('click', () => {
        state.chip = def.key;
        paint();
      });
      chips.append(chip);
    }
  }

  /* ---- the one paint pass: everything derived lives here ---- */
  function visibleRows() {
    let rows;
    if (state.chip === 'installed') rows = snap.installed;
    else if (state.chip.startsWith('kind:')) {
      const k = state.chip.slice(5);
      rows = snap.entries.filter((r) => r.kind === k);
    } else {
      rows = snap.entries;
    }
    const q = state.q.trim().toLowerCase();
    if (q) rows = rows.filter((r) => `${r.name} ${r.description}`.toLowerCase().includes(q));
    return rows;
  }

  function paint() {
    refreshSnapshot();
    /* The export badge says Official & Verified; a live hub index reviews nothing,
       so live mode swaps the claim instead of shipping a contradiction. */
    badge.textContent = liveDir ? 'Community index' : 'Official & Verified';
    buildChips();
    actionButtons.clear(); // card and hero buttons are rebuilt below; the modal keeps its own

    /* Hero belongs to unfiltered browsing only; a search or a chip swap hides it. */
    const filtered = state.q.trim() !== '' || state.chip !== 'all';
    const feat = snap.featured;
    if (feat && !filtered && !snap.gateOff) {
      hero.hidden = false;
      heroWatermark.replaceChildren(icon(feat.glyph || 'film'));
      const shortVer = (feat.version || '').split('.').slice(0, 2).join('.');
      heroName.textContent = shortVer ? `${feat.name} v${shortVer}` : feat.name;
      heroDesc.textContent = feat.description;
      heroActions.replaceChildren();
      const primary = document.createElement('button');
      primary.type = 'button';
      primary.className = 'sc-addon-hero-btn sc-addon-hero-btn--grad';
      primary.dataset.addonId = feat.id;
      actionButtons.add(primary);
      setHeroAction(primary, feat);
      primary.addEventListener('click', () => toggleAddon(findRow(feat.id) || feat));
      const details = document.createElement('button');
      details.type = 'button';
      details.className = 'sc-addon-hero-btn sc-addon-hero-btn--glass';
      details.textContent = 'View Details';
      details.addEventListener('click', () => openDetail(feat.id));
      heroActions.append(primary, details);
    } else {
      hero.hidden = true;
    }

    let rows = visibleRows();
    /* The hero already carries the featured row; repeating it in the grid
       directly below would sell one addon twice on one screen. Filtered views
       keep it, because filtering hides the hero. */
    if (!hero.hidden && feat) rows = rows.filter((r) => r.id !== feat.id);
    grid.replaceChildren(...rows.map(makeCard));
    /* r226: the grid rises in on GSAP sc-arrive, once per visit - filter chips
       and search repaint instantly without replaying the entrance. clearProps
       inside staggerRise hands transforms back to the CSS hover lift. */
    if (firstPaint && !grid.hidden && rows.length) {
      firstPaint = false;
      staggerRise(grid, 'sc-card');
    }

    if (snap.gateOff) {
      sectionTitle.hidden = true;
      grid.hidden = true;
      empty.hidden = false;
      emptyTitle.textContent = 'The directory stayed quiet';
      emptyNote.textContent = note.textContent;
      emptyClear.hidden = true;
    } else if (rows.length === 0 && hero.hidden) {
      sectionTitle.hidden = false;
      grid.hidden = true;
      empty.hidden = false;
      const q = state.q.trim();
      emptyTitle.textContent = q ? 'Nothing matches that search' : 'No addons in this view';
      emptyNote.textContent = q
        ? `No addon in the directory answers "${q}". Try another word, or clear the search.`
        : 'This filter holds no addons right now.';
      emptyClear.hidden = q === '';
    } else {
      sectionTitle.hidden = false;
      grid.hidden = false;
      empty.hidden = true;
    }
  }

  searchInput.addEventListener('input', () => {
    state.q = searchInput.value;
    paint();
  });

  refreshSnapshot();
  paint();
  kickLive();
  return root;
}
