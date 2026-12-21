/**
 * js/screens/home.js — the billboard and the shelves.
 *
 * The whole page is a loop over `/app/v1/home`: rows come in the order the hub chose, each one names its
 * own presentation, and js/plugins.js decides what that means. Nothing here mentions a shelf by name, so
 * a new addon that registers a new row changes this page without changing it.
 */

import { api, getTrailer } from '/ui/js/api.js';
import { el, clear, imageUrl, plural, posterImg, toast } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { icon } from '/ui/js/icons.js';
import { token, tokens } from '/ui/js/theme.js';
import { billboard, rowFor, cardFor, lazyMount, dropMountedRows, reactionControl, castNames, wireCardOptions,
  ratingOf, openTrailer } from '/ui/js/plugins.js';
import { feature } from '/ui/js/features.js';
import { attachPreview, startPreview, stopPreview } from '/ui/js/video.js';
import { session, rememberFocus, focusMemoryFor } from '/ui/js/state.js';
import { paintAvatar } from '/ui/js/avatars.js';
import { initials } from '/ui/js/format.js';
import { wireStrip } from '/ui/js/strips.js';
import { snoozableNotice } from '/ui/js/ui-microinteractions.js';
import { homeLayout, themeScreen, themeSlot } from '/ui/js/components/screen.js';
import { themeTemplates } from '/ui/js/components/screen-contract.js';

/* Same evidence rule as the player, the card badges and the title page: the hero facts line carries a
   maturity only when the hub vouches for it (`ratingEvidence` plus advisories). A guessed tier is not a
   fact; copied locally, there is no shared util on purpose. */
function evidenced(item) {
  return !!item && !!item.ratingEvidence
    && Array.isArray(item.advisories) && item.advisories.length > 0;
}

export function screen(ctx) {
  // On the television this page is the profile gate and the rest of the flow; Home itself is native.
  // A browser has no Scenix bridge and keeps the web shelves. The profile is what the native reader
  // needs, and it is the only thing that crosses the boundary.
  try {
    if (session.profile && window.Scenix && typeof window.Scenix.openNativeBrowse === 'function') {
      window.Scenix.openNativeBrowse(session.profile.id);
    }
  } catch (e) { /* an older shell keeps the web home */ }

  const homeContract = homeLayout(tokens().pack);
  const root = themeScreen('home', 'screen home', {
    homeLayout: homeContract.layout, homeHero: homeContract.hero,
    homeRails: homeContract.rails, homeNavigation: homeContract.navigation,
  });
  const shelves = el('div', {
    class: `rows pulled home-rails home-rails--${homeContract.rails}`,
    dataset: { homeRails: homeContract.rails },
  });
  root.appendChild(themeSlot(root, 'rails', shelves));

  /* ---- the Apple stage -------------------------------------------------- */
  // One backdrop behind the shelves, crossfading to the tile under the ring and blurring while the
  // viewer walks. Only the Apple pack opts in; every other pack keeps the opaque page.
  const stagePack = token('pack', 'stage', 'off') === 'focus';
  let homeStage = null;
  let stageFront = null;
  let stageBack = null;
  let stageUrl = '';
  if (stagePack) {
    const host = document.getElementById('stage');
    if (host) {
      homeStage = el('div', { class: 'apple-stage', 'aria-hidden': 'true' });
      stageFront = el('div', { class: 'sg a' });
      stageBack = el('div', { class: 'sg b' });
      homeStage.appendChild(stageFront);
      homeStage.appendChild(stageBack);
      homeStage.appendChild(el('div', { class: 'veil' }));
      host.insertBefore(themeSlot(root, 'wall', homeStage), host.firstChild);
    }
  }

  function stageShow(url) {
    if (!homeStage || !url || url === stageUrl) return;
    stageUrl = url;
    const incoming = stageFront && stageFront.classList.contains('on') ? stageBack : stageFront;
    if (!incoming) return;
    const paint = () => {
      if (stageUrl !== url) return;
      incoming.style.backgroundImage = `url("${url}")`;
      incoming.classList.add('on');
      if (incoming === stageFront) stageBack && stageBack.classList.remove('on');
      else { stageFront && stageFront.classList.remove('on'); stageFront = incoming; }
    };
    const img = new Image();
    img.onload = paint;
    img.onerror = () => { if (stageUrl === url) stageUrl = ''; };
    img.src = url;
  }

  function stageRoam(on) {
    if (!homeStage) return;
    document.body.classList.toggle('roaming', !!on);
  }

  function stageHero() {
    const item = bb && bb.__items && bb.__index ? bb.__items[bb.__index()] : null;
    return item ? (item.backdrop || item.poster) : '';
  }

  let rotate = null;
  let bb = null;
  let dwell = null;
  let expand = null;
  let previewFor = null;
  let dead = false;
  let ownedNavigation = null;
  let ownedSections = null;

  // Theme packs explicitly choose whether moving-preview decode is part of their experience.  The
  // default stays on for legacy packs, but a zero is a hard budget boundary rather than a hint: the
  // native surface treats it the same way, and the browser must not spend decoder/audio resources on
  // a theme that is intentionally artwork-led.
  function previewsAreEnabled() {
    return Number(token('preview', 'enabled', 1)) > 0;
  }

  /* ---- billboard -------------------------------------------------------- */

  /**
   * A billboard is the one tile a viewer presses Play on without opening its page first. The hub can only
   * start a cold copy while it is being looked at, so opening the title in the background is what makes
   * that first press fast: the metadata call resolves the file and fills the first slice of the buffer.
   * Failures are silent — a title with no ready copy is the player's problem to explain, not the shelf's.
   */
  function prewarm(item) {
    if (!item || !item.identity) return;
    api.meta(item.identity, session.profile && session.profile.id).catch(() => {});
  }

  /* ---- Home-owned navigation ------------------------------------------ */

  /**
   * A theme can explicitly own Home navigation.  In that case hiding the host bar is only correct
   * when its replacement carries every real way out: profile, search, settings, list and the
   * sections the current Hub can actually fill.  These are contracts, not theme names — a future
   * pack can select the same grammar without a new branch here.
   */
  function homeSections(home) {
    const manifest = ctx.manifest() || {};
    const manifestRows = Array.isArray(manifest.rows) ? manifest.rows : [];
    const rows = Array.isArray(home && home.rows) ? home.rows : [];
    const hasRow = (id) => rows.some((row) => row && row.id === id)
      || manifestRows.some((row) => row && row.id === id);
    const caps = session.caps;
    // A just-loaded live shelf is stronger evidence than a stale capability cache. This mirrors
    // the host bar's OR rule so owned navigation cannot hide a route the current Home already fills.
    const liveOnHome = rows.some(row => row?.id === 'live' && row.items?.length);
    const hasLive = liveOnHome || (session.profile?.kind !== 'kids' && Boolean(caps?.live));
    const hasGames = caps ? caps.games !== false : true;
    const hasGallery = (caps?.immichGallery ?? manifest.capabilities?.immichGallery) === true
      && session.profile?.kind === 'adult';
    const isUtility = homeContract.navigation === 'utility';
    const entries = isUtility ? [] : [{
      id: 'home', label: 'Home', route: 'home', active: true,
    }];
    if (hasRow('movies')) entries.push({ id: 'movies', label: 'Movies', route: 'browse', arg: 'movies' });
    if (hasRow('series')) entries.push({ id: 'series', label: 'Series', route: 'browse', arg: 'series' });
    if (hasRow('scenix-tube-home')) entries.push({ id: 'tube', label: 'ScenixTube', route: 'tube' });
    if (hasGames) entries.push({ id: 'games', label: 'Games', route: 'games' });
    if (hasLive) entries.push({ id: 'live', label: 'Live', route: 'channels' });
    if (hasGallery) entries.push({ id: 'gallery', label: 'Gallery', route: 'gallery' });
    return entries;
  }

  function navButton(entry) {
    const b = el('button', {
      class: `nav-item home-owned-section${entry.active ? ' on' : ''}`,
      type: 'button', text: entry.label,
      dataset: { tab: entry.id, homeControl: entry.id },
      'aria-current': entry.active ? 'page' : null,
      onclick: () => ctx.navigate(entry.route, entry.arg),
    });
    focus.focusable(b);
    return b;
  }

  function homeUtility(label, iconName, route, extraClass = '') {
    const b = el('button', {
      class: `nav-icon home-owned-action ${extraClass}`.trim(),
      type: 'button', 'aria-label': label, title: label,
      dataset: { homeControl: route },
      onclick: () => ctx.navigate(route),
    }, icon(iconName));
    focus.focusable(b);
    return b;
  }

  function homeProfile() {
    const profile = session.profile || {};
    const b = el('button', {
      class: 'avatar-chip home-owned-profile', type: 'button',
      'aria-label': 'Switch profile', title: 'Switch profile',
      dataset: { homeControl: 'profiles' },
      onclick: () => ctx.navigate('profiles'),
    });
    const face = el('span', { class: 'a' }, el('span', { class: 'ini', text: initials(profile.name) }));
    const index = (session.profiles || []).findIndex((person) => String(person.id) === String(profile.id));
    paintAvatar(face, profile, index >= 0 ? index : 0);
    b.append(face, el('span', { class: 'home-owned-profile-name', text: profile.name || 'Profiles' }));
    focus.focusable(b);
    return b;
  }

  function makeOwnedNavigation(home) {
    const mode = homeContract.navigation;
    if (mode !== 'utility' && mode !== 'none') return null;

    const nav = el('nav', {
      class: `nav home-owned-nav home-owned-nav--${mode}`,
      dataset: { homeNavigation: mode },
      // A single-row owned header is a horizontal band. The two-row utility grammar deliberately
      // stays geometric so Right follows its visible top system strip before the lower categories.
      'data-nav': mode === 'none' ? 'h' : null,
      'aria-label': 'Home navigation',
    });
    const brand = el('button', {
      class: 'brand home-owned-brand', type: 'button', 'aria-label': 'Scenix home',
      dataset: { homeControl: 'home' },
      onclick: () => ctx.navigate('home'),
    }, el('span', { class: 'brand-mark' }));
    focus.focusable(brand);

    // The header is one horizontal focus band. Giving its visual subgroups their own bands makes
    // Down walk sideways from sections into utilities instead of leaving the chrome for Home.
    const sections = el('div', { class: 'nav-items home-owned-sections', 'aria-label': 'Browse sections' });
    for (const entry of homeSections(home)) sections.appendChild(navButton(entry));
    // The owned glass/kids grammar keeps search at the end of its central capsule.  The console
    // grammar keeps it beside the profile and settings actions, as one compact system strip.
    if (mode === 'none') {
      const search = homeUtility('Search', 'search', 'search', 'home-owned-search');
      sections.insertBefore(search, sections.children[1] || null);
    }

    const utilities = el('div', { class: 'home-owned-utilities', 'aria-label': 'Household controls' });
    utilities.appendChild(homeProfile());
    utilities.appendChild(homeUtility('My list', 'star', 'list', 'home-owned-list'));
    utilities.appendChild(homeUtility('Watch together', 'people', 'party', 'home-owned-party'));
    if (mode === 'utility') utilities.appendChild(homeUtility('Search', 'search', 'search', 'home-owned-search'));
    utilities.appendChild(homeUtility('Settings', 'gear', 'settings', 'home-owned-settings'));

    nav.append(brand, sections, utilities);
    return nav;
  }

  function mountOwnedNavigation(home) {
    const current = focus.getFocus();
    const restore = ownedNavigation && current && ownedNavigation.contains(current)
      ? current.dataset.homeControl : '';
    ownedSections?.dispose();
    if (ownedNavigation) { ownedNavigation.remove(); ownedNavigation = null; }
    ownedNavigation = makeOwnedNavigation(home);
    if (!ownedNavigation) return;
    root.insertBefore(themeSlot(root, 'nav', ownedNavigation), shelves);
    const strip = ownedNavigation.querySelector('.home-owned-sections');
    ownedSections = wireStrip(strip);
    strip.addEventListener('focusin', (event) => ownedSections?.reveal(event.target));
    // A late capability answer may add/remove one optional door. Preserve a viewer's place in
    // the header if it remains, otherwise land them on Home rather than leaving focus detached.
    if (restore) {
      const target = ownedNavigation.querySelector(`[data-home-control="${restore}"]`)
        || ownedNavigation.querySelector('[data-home-control="home"]');
      // A connected control can still be hidden by a narrow responsive header. Candidates are the
      // focus engine's visibility-tested snapshot, so never restore a ring to a hidden brand.
      if (target && focus.candidates().includes(target)) {
        focus.setFocus(target, { scroll: false, source: 'key' });
        return;
      }
    }
    if (root.isConnected && (!current || current === document.body || !root.contains(current))) {
      // No preferred target: focusDefault filters responsive-hidden controls before choosing the
      // first real stop, which matters when a compact header omits the wordmark.
      focus.focusDefault();
    }
    // build 96 loop: whichever branch ran above, the ring may now sit on chrome while the shelf mounts
    // its first tile seconds later (the hub answers rows asynchronously). Walk the check forward until a
    // real tile exists or the viewer moves the ring themselves; six tries covers a cold hub without
    // parking a timer forever on a warm one.
    let reLandTries = 0;
    const reLand = () => {
      const f = focus.getFocus();
      if (dead || !root.isConnected || reLandTries++ > 6) return;
      if (f && f !== document.body && !f.classList.contains('home-owned-brand')
          && !(f.closest && f.closest('.nav-rail'))) return;
      const c = shelves.querySelector('.cards .card');
      if (c) { focus.focusDefault(c); return; }
      setTimeout(reLand, 600);
    };
    setTimeout(reLand, 400);
  }

  /**
   * Glass and Kids do not reinterpret the ordinary billboard as a different paint job.  Their contracts
   * call for two simultaneously visible featured titles, so this keeps the shared hero data and play
   * action but gives those packs the composition they actually declare.  Each plate is a single native
   * button: mouse, keyboard and remote all activate the same clear promise — play this title — without
   * putting a smaller button inside a larger one.
   */
  function featureHero(row, kind) {
    const max = Math.min(2, Math.max(1, Number(token('hero', 'maxItems', 2)) || 2));
    const items = (row.items || []).slice(0, max);
    const host = el('section', {
      class: `billboard feature-hero ${kind}-feature-hero`,
      dataset: { row: row.id },
      'data-nav': 'h',
    });
    items.forEach((item, index) => {
      const title = String(item.title || 'Selected title');
      /* The plate used to be one <button>, which left no legal place for anything else a featured title can
         do — so Glass and Kids pages showed a title, a year and Play, and every other pack's hero carried
         the trailer, the score and the names. It is a role="button" surface now: the plate still plays on a
         click or an OK (the focus engine activates whatever the ring stands on with .click()), and the
         trailer and reaction controls are real buttons inside it that stop the press from reaching the play. */
      const plate = el('div', {
        class: 'feature-card', role: 'button',
        dataset: { identity: item.identity || '', i: String(index) },
        'aria-label': `Play ${title}`,
        onclick: () => ctx.play(item),
      });
      const art = el('div', { class: 'feature-art' });
      // The feature plate fills the hero band, so it earns the wide variant — and only that one.
      art.appendChild(posterImg(item.backdrop || item.poster, '', '', 1280));
      const facts = [];
      if (item.match) facts.push(`${item.match}% match`);
      if (item.year) facts.push(String(item.year));
      if (item.maturity && evidenced(item)) facts.push(String(item.maturity));
      /* The same registry the billboard consults: a pack that never mentions these gets them anyway, and a
         pack that says off is the only thing that removes one (js/features.js). */
      const rating = feature('heroRating') ? ratingOf(item) : null;
      const cast = feature('heroCast') ? castNames(item, 3) : [];
      const acts = [];
      if (!item.live && feature('heroTrailer')) {
        acts.push(el('button', {
          class: 'r trailer', type: 'button', dataset: { act: 'trailer' },
          title: 'Play trailer', 'aria-label': `Play the trailer for ${title}`,
          onclick: (e) => { e.stopPropagation(); openTrailer(item, ctx); },
        }, icon('film')));
      }
      if (feature('heroRate')) acts.push(reactionControl(item, { label: title }));
      plate.append(
        art,
        el('span', { class: 'feature-wash', 'aria-hidden': 'true' }),
        el('span', { class: 'feature-copy' },
          el('span', { class: 'feature-title', text: title }),
          facts.length ? el('span', { class: 'feature-meta', text: facts.join(' · ') }) : null,
          rating ? el('span', { class: 'feature-rating rate-readout' },
            el('b', { text: `★ ${rating.value.toFixed(1)}` }), el('small', { text: rating.source })) : null,
          cast.length ? el('span', { class: 'feature-cast bb-cast' },
            el('span', { class: 'lbl', text: 'With' }), el('b', { text: cast.join(', ') })) : null,
          acts.length ? el('span', { class: 'feature-acts exp-acts' }, ...acts) : null),
        el('span', { class: 'feature-play', 'aria-hidden': 'true' },
          el('span', { class: 'feature-play-disc' }, icon('play', { solid: true })),
          el('span', { text: 'Play' })));
      plate.addEventListener('focus', () => prewarm(item));
      wireCardOptions(plate, art, item, ctx);
      focus.focusable(plate);
      // The verbs are stops in the same band the plate belongs to, so a remote reaches them without
      // leaving the hero; a pointer reaches them without any walk at all.
      for (const b of plate.querySelectorAll('.feature-acts button')) focus.focusable(b);
      host.appendChild(plate);
    });
    host.__items = items;
    host.__index = () => 0;
    return host;
  }

  /** Actual shelves become the compact glass/children's-stage shortcuts; no invented categories. */
  function featureChips(rows) {
    const limit = Math.max(0, Number(token('chips', 'max', 6)) || 6);
    const usable = (rows || []).filter((row) => row && row.id && row.title).slice(0, limit);
    if (!usable.length) return null;
    const chips = el('div', { class: 'home-chips', 'data-nav': 'h', 'aria-label': 'Browse shelves' });
    for (const row of usable) {
      const chip = el('button', {
        class: 'home-chip', type: 'button', text: row.title,
        'aria-label': `Open ${row.title}`,
        onclick: () => {
          const target = Array.from(shelves.querySelectorAll('.row'))
            .find((node) => node.dataset.row === String(row.id));
          if (!target) return;
          target.scrollIntoView({ block: 'start', behavior: 'auto' });
          requestAnimationFrame(() => {
            const first = target.querySelector('[data-f]');
            if (first) focus.setFocus(first, { scroll: false, source: 'key' });
          });
        },
      });
      focus.focusable(chip);
      chips.appendChild(chip);
    }
    return chips;
  }

  /**
   * The web counterpart of the native HomeSurface factory.  The data set and actions stay shared;
   * only the composition changes.  In particular, a focused hub never rotates out from under a
   * viewer who is moving between its explicit hero tiles, while a cinema or shared-slider surface
   * keeps the existing bounded cross-fade cadence.
   */
  // The console composition uses one shelf at a time. Changing shelf or tile changes the stage.
  function mountFocusedHub(ordered) {
    const { itemsPerShelf, itemsFromEachInAll } = themeTemplates.home.presentation.focusedHub;
    const available = ordered.filter(row => row.card !== 'genre');
    if (!available.length) return false;
    const all = new Map();
    for (const row of available) {
      for (const item of row.items.slice(0, itemsFromEachInAll)) {
        if (item.identity && !all.has(item.identity)) all.set(item.identity, item);
      }
    }
    const rows = [{ id: 'all', title: 'All', card: 'poster', items: [...all.values()] }, ...available];
    const route = ctx.route();
    const tileWidth = Number(token('pack', 'tileWidth', 192));
    const tileHeight = Number(token('pack', 'tileHeight', 256));
    root.style.setProperty('--focused-home-card-ratio', String(tileWidth / tileHeight || 0.75));
    const tabs = el('div', { class: 'focused-home-tabs', role: 'tablist',
      'aria-label': 'Home shelves', 'aria-orientation': 'horizontal', 'data-nav': 'h' });
    const backdrop = el('img', { class: 'focused-home-art', alt: '', decoding: 'async' });
    const title = el('h1');
    const stage = themeSlot(root, 'hero', el('div', { class: 'focused-home-stage' },
      backdrop, el('div', { class: 'focused-home-shade' }), title));
    // Native-console parity: the owned bar leads, the shelf switcher gets its own slim row beneath it,
    // and the artwork follows. Stacking the switcher above the hero also stops the hero's own inset
    // shadow from reading as part of the chip band.
    // Slots are unattached wrappers, so each insertBefore must reference a node already in the tree.
    // Land the hero first, then slip the switcher ahead of it for the native-console order.
    root.insertBefore(stage, shelves);
    root.insertBefore(themeSlot(root, 'chips', tabs), stage);
    const tabStrip = wireStrip(tabs);
    let railStrip = null;
    let items = [];
    let activeArt = '';
    let current = -1;
    let selected = -1;
    let list;
    let raf = 0;

    function show(index) {
      if (index === selected || !items[index]) return;
      selected = index;
      const item = items[index];
      title.textContent = item.title || '';
      const url = imageUrl(item.backdrop || item.poster || '', 1280);
      if (url !== activeArt) {
        activeArt = url;
        if (url) backdrop.src = url;
        else backdrop.removeAttribute('src');
      }
      if (list) for (const tile of list.children) {
        tile.classList.toggle('is-selected', Number(tile.dataset.i) === index);
      }
    }

    function choose(next, wanted = '') {
      if (current === next) return;
      const row = rows[next];
      current = next;
      if (route) route.homeShelf = row.id;
      selected = -1;
      if (raf) cancelAnimationFrame(raf);
      railStrip?.dispose();
      items = row.id === 'all' ? row.items : row.items.slice(0, itemsPerShelf);
      const render = cardFor(row);
      list = el('div', { class: 'cards focused-home-cards poster', role: 'tabpanel',
        id: 'focused-home-rail', 'aria-labelledby': tabs.children[next].id, 'data-nav': 'h' });
      // Parity with the native console rail: these tiles ARE the pack's tiles. The stylesheet used
      // to take the width from cards.poster and divide it by the tile ratio, which drew every
      // focused card at 3.2x the native face at any zoom — enormous at 150%, tiny next to the
      // television's own rail at 100%. Both dimensions now come straight from the pack vocabulary,
      // scaled by --s like every other length in the shell.
      list.style.setProperty('--card-w', `calc(${tileWidth}px * var(--s))`);
      list.style.setProperty('--card-h', `calc(${tileHeight}px * var(--s))`);
      for (const [index, item] of items.entries()) list.appendChild(render(item, {
        index, row, usePosterArt: true, cardActions: ctx.cardActions,
        open: (card) => {
          rememberFocus('home', card.identity);
          if (card.live || card.type === 'channel') ctx.play(card);
          else ctx.open(card);
        },
        play: (card) => ctx.play(card), list: ctx.list,
        explore: (group) => ctx.navigate('search', `row:${group.id}`),
        search: (query) => ctx.navigate('search', query),
      }));
      // Every focused rail announces itself, the way the native console prints a shelf title above
      // its row. The header travels with the shelf so the switcher band and the rail never disagree.
      const head = el('div', { class: 'rail-head' },
        el('span', { class: 'rail-head-t', text: row.title }),
        el('span', { class: 'rail-head-n', text: `${items.length} ${plural(items.length, 'title', 'titles')}` }));
      shelves.replaceChildren(head, list);
      for (const [index, tab] of [...tabs.children].entries()) {
        const active = index === next;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
      }
      tabStrip.reveal(tabs.children[next]);
      railStrip = wireStrip(list);
      const initial = Math.max(0, items.findIndex(item => item.identity === wanted));
      show(initial);
      const first = list.children[initial];
      if (initial && first) railStrip.reveal(first);
      const thisRail = list;
      thisRail.addEventListener('scroll', () => {
        if (raf || matchMedia('(hover: hover)').matches) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (thisRail !== list || focus.getFocus()?.closest('.focused-home-cards') === list) return;
          const left = list.getBoundingClientRect().left;
          const tile = [...list.children].find(el => el.getBoundingClientRect().left >= left - 3);
          if (tile) show(Number(tile.dataset.i));
        });
      }, { passive: true });
    }

    for (const [index, row] of rows.entries()) {
      tabs.appendChild(focus.focusable(el('button', {
        type: 'button', class: 'chip focused-home-tab', role: 'tab',
        id: `focused-home-tab-${index}`, 'aria-controls': 'focused-home-rail',
        text: row.title, onclick: () => choose(index),
      })));
    }
    tabs.addEventListener('focusin', ({ target }) => {
      if (target.parentElement === tabs && target !== focus.getFocus()) focus.setFocus(target, { scroll: false });
    });
    disposers.push(focus.onFocus((node, source) => {
      const card = node?.closest('.focused-home-cards .card');
      if (card) show(Number(card.dataset.i));
      if (source === 'key' && tabs.contains(node)) choose([...tabs.children].indexOf(node));
    }));
    disposers.push(() => {
      if (raf) cancelAnimationFrame(raf);
      tabStrip.dispose();
      railStrip?.dispose();
    });
    const remembered = focusMemoryFor('home');
    const lastRow = rows.findIndex(row => row.id === route?.homeShelf);
    choose(Math.max(0, lastRow), remembered);
    requestAnimationFrame(() => { if (root.isConnected && !dead) ctx.restoreRing(); });
    return true;
  }

  function mountHomeSurface(hero, rest) {
    if (homeContract.hero === 'none' || !hero || !(hero.items || []).length) {
      // No billboard was mounted this visit, so the hero-pull has nothing to overlap: left on, it lifts
      // the first shelf - and any notice riding above it - over the top edge of the viewport under the
      // packs that pull hard. With no hero the rails start where the page starts.
      shelves.classList.remove('pulled');
      return;
    }
    const dualFeature = ['glass-cards', 'kids-stage', 'dual-cards'].includes(homeContract.hero);
    if (dualFeature) {
      bb = featureHero(hero, homeContract.hero);
      bb.classList.add('home-surface', `home-surface--${homeContract.hero}`);
      bb.dataset.homeHero = homeContract.hero;
      root.insertBefore(themeSlot(root, 'hero', bb), shelves);
      const shortcuts = featureChips(rest);
      if (shortcuts) {
        shortcuts.classList.add('home-surface-shortcuts');
        root.insertBefore(themeSlot(root, 'chips', shortcuts), shelves);
      }
      for (const item of hero.items.slice(0, 2)) prewarm(item);
      return;
    }

    bb = billboard(hero, {
      play: (item) => ctx.play(item),
      open: (item) => ctx.open(item),
      list: ctx.list,
      cardActions: ctx.cardActions,
      fixedFeaturedOrder: homeContract.hero === 'focused-hub',
    });
    bb.classList.add('home-surface', 'home-billboard', `home-billboard--${homeContract.hero}`);
    bb.dataset.homeHero = homeContract.hero;
    bb.dataset.homeRails = homeContract.rails;
    root.insertBefore(themeSlot(root, 'hero', bb), shelves);
    prewarm(hero.items[0]);

    // The focused-hub queue is an explicit selection strip, not a rotating billboard.  Let a
    // viewer's selected tile stay selected; the other known single-hero packs retain the existing
    // timed cross-fade (which already pauses while a viewer is elsewhere on the page).
    if (homeContract.hero !== 'focused-hub') startRotation(bb);
  }

  function startRotation(row) {
    if (rotate) clearInterval(rotate);
    const ms = token('hero', 'rotateMs', 6000);
    if (!row || row.__items.length < 2) return;
    rotate = setInterval(() => {
      if (dead || document.hidden) return;
      // A preview that is running is the viewer paying attention: rotation waits for it.
      if (previewFor) return;
      /* Visibility, not focus. An out-of-band focus move — a hover, a modal opening and closing — used
         to park this guard for good, because nothing ever carried the ring back into the billboard and
         the hero stopped turning for the rest of the visit. What matters is whether the picture is on
         the screen: a hero scrolled or covered out of view skips its rebuild, and one back in view
         rotates again on its own. */
      const r = row.getBoundingClientRect();
      const watching = r.bottom > 0 && r.top < window.innerHeight;
      if (!watching) return;
      const next = (row.__index() + 1) % row.__items.length;
      // The timed turn fades (art cross-fade + copy column leave/arrive); a press-driven turn does not.
      row.__setItem(next, true);
      if (focus.getFocus() && focus.getFocus().closest && focus.getFocus().closest('.billboard')) {
        stageShow(row.__items[next] && (row.__items[next].backdrop || row.__items[next].poster));
      }
      prewarm(row.__items[next]);
      // Every button in the band rejoins the ring, reactions included: paintItem rebuilt the copy
      // column, and a control left unregistered is a control the remote cannot reach.
      for (const b of row.querySelectorAll('.bb-btns .btn, .bb-btns .round, .bb-btns .rate .r')) focus.focusable(b);
    }, ms);
  }

  async function previewBillboard(slot, { force = false } = {}) {
    // `preview.enabled` decides whether a clip starts on its own while the ring walks past. Pressing
    // Trailer is a request, not an autoplay, so it is not governed by that flag.
    if (!force && !previewsAreEnabled()) return;
    const item = slot.__items[slot.__index()];
    if (!item || dead) return;
    const trailer = await getTrailer(item.identity, session.profile && session.profile.id);
    if (dead || slot.__items[slot.__index()] !== item) return;
    if (trailer) {
      // `startPreview` is async: a bare truthiness check on its Promise marked the card as playing even
      // when the target had no URL or the decoder refused it.
      const ok = await startPreview(slot.__previewSlot, trailer, item.poster || item.backdrop);
      if (!dead && ok) previewFor = slot;
    }
  }

  /* ---- shelves ---------------------------------------------------------- */

  /**
   * One shelf, on its own terms. A row that fails is replaced by its own retry line; the fourteen rows
   * next to it keep working, which is the difference between a hub that is mid-restart and a broken TV.
   */
  /* Several shelves failing at once usually means the hub is still settling in, not that the shelves are
     broken. The screen then offers one dismissable line; per-profile memory keeps it away for a month, or
     forever when the viewer says never. One notice at a time — the retry lines below still speak per row. */
  // build 96 loop: when sources go silent, say so on the shelves themselves instead of letting the
  // family read empty rows as "nothing tonight". One snoozable line with the names in it, because the
  // difference between "thin" and "broken" changes within a minute and only the hub knows which one
  // this evening is.
  function offerSourceNotice() {
    if (dead) return;
    if (shelves.querySelector('[data-notice-key="home-sources-down"]')) return;
    api.health().then((h) => {
      if (dead) return;
      if (shelves.querySelector('[data-notice-key="home-sources-down"]')) return;
      const failing = ((h && h.addonUpstream && h.addonUpstream.failing) || [])
        .filter((f) => f && f.addon);
      if (!failing.length) return;
      const names = failing.slice(0, 3).map((f) => f.addon).join(', ');
      const more = failing.length > 3 ? ` and ${failing.length - 3} more` : '';
      const node = snoozableNotice({
        key: 'home-sources-down',
        text: `${failing.length} source${failing.length > 1 ? 's are' : ' is'} not answering tonight (${names}${more}) — some shelves and search may be thinner than usual. Titles already on screen keep working.`,
      });
      if (node) shelves.prepend(node);
    }).catch(() => { /* a hub that will not answer keeps its old, quieter shelves */ });
  }
  offerSourceNotice();
  // Shelves get rebuilt once the catalogue lands; a banner offered into the first layout can be swept
  // away with it. One late re-offer catches whichever evening order happened.
  setTimeout(offerSourceNotice, 4000);

  let slowFails = 0;
  let slowOffered = false;
  function offerSlowNotice() {
    if (slowOffered || dead) return;
    slowOffered = true;
    const node = snoozableNotice({
      key: 'home-slow-shelves',
      text: 'Several shelves are answering slowly — the hub may still be settling in. Titles already on screen keep working.',
    });
    if (node) shelves.prepend(node);
  }

  async function buildRow(row, index) {
    const ctxFor = () => ({
      index,
      play: (item) => ctx.play(item),
      open: (item) => { rememberFocus('home', item.identity); ctx.open(item); },
      list: ctx.list,
      cardActions: ctx.cardActions,
      explore: (r) => ctx.navigate('search', `row:${r.id}`),
      search: (q) => ctx.navigate('search', q),
    });
    const node = rowFor(row)(row, ctxFor());
    node.style.setProperty('--i', String(index));
    /* Land at the row's sorted position, not at the end of the shell: a rebuilt row — the retry line
       below removes the failed node and calls this again — used to append behind every shelf and
       scramble the order the hub chose. Insert ahead of the first standing shelf with a higher index;
       append only when this is the last of them. */
    const ahead = Array.from(shelves.children)
      .find((n) => Number(n.style.getPropertyValue('--i')) > index);
    if (ahead) shelves.insertBefore(node, ahead); else shelves.appendChild(node);

    if ((node.__items || []).length) { lazyMount(node, { root, preload: '700px' }); return node; }

    // The hub answers `/home` fast with some shelves still empty; those fill themselves in when reached.
    const size = row.card === 'poster' ? 'poster' : 'landscape';
    const sk = el('div', { class: `cards skeleton ${size}` });
    for (let i = 0; i < 6; i++) sk.appendChild(el('i'));
    node.querySelector('.cards').replaceWith(sk);
    let filled = false;
    const fill = async () => {
      if (filled || dead) return;
      filled = true;
      try {
        const fresh = await api.row(row.id, session.profile.id);
        const items = (fresh && fresh.items) || [];
        if (!items.length) { node.remove(); return; }
        row.items = items;
        node.__items = items;
        node.__mount = (its) => {
          const list = el('div', { class: `cards ${size}`, 'data-nav': 'h' });
          const render = cardFor(row);
          its.slice(0, 30).forEach((item, i) => list.appendChild(render(item, Object.assign({}, ctxFor(), { index: i, row }))));
          // Replace whichever rail is standing in the shell: the skeleton on the first fill, or the empty
          // `.cards` box the recycler left behind when the row was last unmounted.
          const old = node.querySelector('.cards');
          if (old) old.replaceWith(list); else node.appendChild(list);
          node.__list = list;
          node.__mounted = true;
          return list;
        };
        // From here the row is an ordinary card-bearing row: the recycler mounts it from __items and must
        // not call the (already spent) filler again.
        node.__ensure = null;
        lazyMount(node, { root, preload: '700px' });
      } catch (e) {
        filled = false;
        node.__ensure = null;
        sk.classList.remove('skeleton');
        for (const kid of Array.from(sk.children)) sk.removeChild(kid);
        sk.appendChild(el('div', { class: 'row-err' },
          el('span', { text: `${row.title || 'This shelf'} is not answering right now.` }),
          el('button', {
            class: 'btn ghost', type: 'button',
            onclick: () => { node.remove(); buildRow(row, index); },
          }, 'Try again')));
        focus.focusable(sk.querySelector('.btn'));
        slowFails += 1;
        if (slowFails >= 2) offerSlowNotice();
      }
    };
    // A shelf the hub left empty still has to be reachable: it joins the same mount queue and fills
    // itself when the viewer walks near it.
    node.__ensure = fill;
    lazyMount(node, { root, preload: '700px' });
    return node;
  }

  /* ---- first run ---------------------------------------------------------
     A hub with nothing installed answers `/home` with no rows at all. On a TV that reads as a broken app, so
     the page says what is missing and puts the remote on the fix. Everything here comes from `capabilities`:
     a hub that manages its own add-ons sends the viewer to Settings, one that does not is told who to ask. */

  function firstRun() {
    const m = ctx.manifest() || {};
    const caps = m.capabilities || {};
    const canFix = !!caps.addonAdmin || !!caps.settingsAdmin;
    const steps = [];
    if (canFix) steps.push(['Add an add-on', 'Add-ons are what bring titles onto the hub. Scenix shows whatever they hand over, in the order the hub chooses.']);
    steps.push(['Choose the languages you watch', 'Audio and subtitles are ranked by what you ask for, so this decides what you are offered.']);
    const box = el('div', { class: 'firstrun' },
      el('h1', { text: 'Nothing on the shelves yet' }),
      el('p', {
        text: canFix
          ? 'The hub is answering and your profile is set. What is missing is a source that is on: a fresh Scenix ships with a legal public-domain film shelf and Local Files, and you can install an add-on for more.'
          : 'The hub is answering and your profile is set, but it has nothing to show yet. Whoever runs this hub adds the content.',
      }),
      /* Actions ride above the numbered steps, not under them: on a 1080p viewport with the degradation
         banner showing, the headline plus two step cards already reach the fold, and a first-run visitor
         must not have to discover that the way out of this screen lives below it. */
      el('div', { class: 'bb-btns' },
        canFix ? el('button', { class: 'btn white big', type: 'button', onclick: () => ctx.navigate('settings') }, 'Set up the hub') : null,
        caps.search ? el('button', { class: 'btn ghost big', type: 'button', onclick: () => ctx.navigate('search') }, 'Search anyway') : null),
      el('div', { class: 'fr-steps' },
        ...steps.map((s, i) => el('div', { class: 'fr-step' },
          el('i', { text: String(i + 1) }),
          el('div', {}, el('b', { text: s[0] }), el('span', { text: s[1] })))))
    );
    for (const b of box.querySelectorAll('.btn')) focus.focusable(b);
    return box;
  }

  const disposers = [];

  // `/caps` resolves independently of the Home payload. A late answer may make Live or Games
  // available after this composition mounted, so an owned header refreshes its real doors while
  // keeping focus on the same control where possible.
  const onCapabilitiesChanged = () => {
    if (dead || !root.isConnected || (homeContract.navigation !== 'utility' && homeContract.navigation !== 'none')) return;
    mountOwnedNavigation(session.home || {});
  };
  window.addEventListener('scenix:caps', onCapabilitiesChanged);
  disposers.push(() => window.removeEventListener('scenix:caps', onCapabilitiesChanged));

  if (stagePack) {
    const offStageFocus = focus.onFocus((node) => {
      if (!node || !homeStage) return;
      const card = node.closest && node.closest('.card');
      if (card) {
        stageShow(card.dataset.bd || card.dataset.p || '');
        stageRoam(true);
        return;
      }
      if (node.closest && (node.closest('.billboard') || node.closest('.nav'))) {
        stageShow(stageHero());
        stageRoam(false);
      }
    });
    disposers.push(offStageFocus);
  }

  /** Stop whatever is moving and give the card back the size it had before. */
  function endPreview() {
    const n = previewFor;
    previewFor = null;
    stopPreview();
    if (n && n.closest) {
      const c = n.closest('.card');
      if (c) c.classList.remove('playing');
    }
  }

  /* ---- load ------------------------------------------------------------- */

  async function load() {
    const profile = session.profile && session.profile.id;
    if (!profile) return;
    // ?empty=1 shows this state against a hub that already has content, so it can be checked on a browser.
    if (new URLSearchParams(location.search).has('empty')) {
      mountOwnedNavigation(session.home || {});
      // No billboard gets mounted on this path either, so release the hero-pull before painting the
      // panel: left on under a pulling pack it lifts the first thing in the rails - the notice, or
      // now the panel itself - over the top edge of the viewport where nobody can read it.
      shelves.classList.remove('pulled');
      shelves.appendChild(firstRun());
      return;
    }
    let home = session.home;
    /* Skeleton rails while the hub composes its answer: a cold /home can take seconds, and a dark void
       where the shelves belong reads as a broken screen rather than a waiting one. The same markup
       buildRow uses for a shelf that arrives empty. They come down before any real row mounts. */
    const ghosts = [];
    if (!home || home.__profile !== profile) {
      for (const size of ['landscape', 'poster', 'landscape']) {
        const sk = el('div', { class: `cards skeleton ${size}` });
        for (let i = 0; i < 6; i++) sk.appendChild(el('i'));
        const g = el('div', { class: 'row', 'aria-hidden': 'true' }, sk);
        ghosts.push(g);
        shelves.appendChild(g);
      }
      home = await api.home(profile);
      home.__profile = profile;
      session.home = home;
      // The bar's section tabs follow the shelves: the Live TV tab waits until this hub answers with a
      // live wall that has channels in it.
      ctx.syncNav();
    }
    if (dead) return;
    // The placeholders have done their job: real rows, the first-run panel or the failure line take
    // the shell from here, and a skeleton left standing behind them would read as a second, emptier
    // set of shelves.
    for (const g of ghosts) if (g.isConnected) g.remove();

    // The replacement chrome is mounted only after the Hub has told us which optional doors are
    // real. That keeps an owned Home from offering an empty Live or Games screen while preserving
    // an immediate, fully reachable setup state for an empty household above.
    mountOwnedNavigation(home);

    const rows = (home.rows || []).filter((r) => r && (r.items || []).length);
    // The hub orders the rows; `order` is authoritative when present, array order otherwise.
    const ordered = rows
      .map((r, i) => ({ r, i, o: r.order == null ? i : Number(r.order) }))
      .sort((a, b) => (a.o - b.o) || (a.i - b.i))
      .map((x) => x.r);

    // No rows at all means a hub with nothing installed, not a screen that failed to paint.
    // Same release as the debug path above: this screen owns the top of the page now, so the
    // rails must not start forty pixels above it under a pack that pulls for a hero.
    if (!ordered.length) { shelves.classList.remove('pulled'); shelves.appendChild(firstRun()); return; }

    if (homeContract.hero === 'focused-hub' && homeContract.rails === 'hub' && mountFocusedHub(ordered)) return;

    const hero = ordered.find((r) => r.card === 'hero');
    const rest = ordered.filter((r) => r !== hero);
    const firstStage = (hero && (hero.items || [])[0])
      || (rest[0] && (rest[0].items || [])[0]);
    if (firstStage) stageShow(firstStage.backdrop || firstStage.poster);
    stageRoam(false);

    mountHomeSurface(hero, rest);
    for (let i = 0; i < rest.length; i++) buildRow(rest[i], i);
    // A re-render swaps every card node under a resting pointer without generating the pointerover that
    // would re-arm the preview, so the quiet half of the dwell used to die silently on any home refresh.
    // Re-arm it against the fresh node carrying the same identity.
    if (lastHoverIdentity && !dead) {
      const again = shelves.querySelector('.card[data-identity="' + lastHoverIdentity + '"]');
      if (again) hoverEnter(again);
    }
  }

  /* ---- dwell: 250 ms expands the card, 1000 ms starts its trailer ------- */

  // The expansion is the Netflix signature moment and it belongs to attention, not to the trailer: a
  // tile that has been looked at for `preview.expandMs` widens, its Play / My-List actions become real
  // stops inside it, OK on the expanded tile plays directly, and the shelf dims everything else. The
  // trailer then arrives at `preview.delayMs` if there is one. Both timers are per-focus; leaving the
  // tile collapses it and strips its extra focus stops again.
  let expandedCard = null;
  function collapseExpanded() {
    if (!expandedCard) return;
    const c = expandedCard;
    expandedCard = null;
    c.classList.remove('dwell');
    for (const b of c.querySelectorAll('.exp button')) { b.removeAttribute('data-f'); b.removeAttribute('tabindex'); }
  }

  const onDwell = focus.onFocus((node, source) => {
    if (node?.closest('.focused-home-cards')) return;
    if (dwell) { clearTimeout(dwell); dwell = null; }
    if (expand) { clearTimeout(expand); expand = null; }
    const hostCard = node && node.closest ? node.closest('.card') : null;
    if (expandedCard && expandedCard !== hostCard) collapseExpanded();
    if (previewFor && previewFor !== node) endPreview();
    // A feature hero is a navigation destination rather than a shelf tile. It must still clear a
    // previously focused tile first: returning above would leave that tile's preview decoder (and,
    // where permitted, audio) running behind the new hero.
    if (node && node.closest && node.closest('.feature-hero')) return;
    if (!node || node === document.body) return;
    // The expansion is the remote's signature moment: walking the ring and dwelling on a tile. A mouse
    // does not dwell — it sweeps. Growing one card to 460 px while thirty neighbours reflow around it is
    // exactly what reads as "the items are different widths" and "hovering scrolled the row". Pointer
    // focus keeps the light state: scale-up and ring only.
    if (source === 'pointer' || (source === 'screen' && matchMedia('(pointer: coarse) and (hover: none)').matches)) return;
    const card = hostCard;
    const inBillboard = node.closest && node.closest('.billboard');
    const delay = token('preview', 'delayMs', 1000);
    const expandMs = token('preview', 'expandMs', 250);
    if (card) {
      expand = setTimeout(() => {
        if (dead || focus.getFocus() !== node) return;
        expandedCard = card;
        card.classList.add('dwell');
        for (const b of card.querySelectorAll('.exp button')) focus.focusable(b);
        // The tile grew to the right: make sure the shelf moved far enough that all of it is seen.
        const row = card.closest('.cards');
        if (row && row.scrollWidth > row.clientWidth + 1) {
          const v = row.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          if (c.right > v.right - 8) {
            const max = row.scrollWidth - row.clientWidth;
            row.scrollLeft = Math.min(max, row.scrollLeft + (c.right - v.right + 8));
          }
        }
      }, expandMs);
      if (previewsAreEnabled()) dwell = setTimeout(async () => {
        if (dead) return;
        const identity = card.dataset.identity;
        const art = card.querySelector('.art');
        // The still lands at once and the motion swaps in whenever it does: a cold trailer lookup is a
        // yt-dlp round trip measured in seconds, and an expanded tile holding only its own stretched
        // poster for that whole time reads as a shelf that froze mid-breath.
        if (art) {
          const img0 = card.querySelector('img');
          const still = attachPreview(art);
          if (img0 && still) {
            still.poster = String(img0.getAttribute('src') || '');
            if (still.parentNode) still.parentNode.classList.add('ready');
          }
          previewFor = node;
        }
        const trailer = await getTrailer(identity, session.profile && session.profile.id);
        if (dead || focus.getFocus() !== node) return;
        // A card that is actually moving picture is given room to be one: wider, and at the trailer's ratio.
        if (trailer && art) {
          // The card's own still is the poster to fade out of: this handler was referencing an `item`
          // from an enclosing scope that never existed, so the fallback path threw instead of previewing.
          const img = card.querySelector('img');
          const ok = await startPreview(art, trailer, img ? img.src : null);
          if (!dead && focus.getFocus() === node && ok) card.classList.add('playing');
        }
      }, delay);
    // Focused-hub uses its direct tile strip as the hero interaction, matching the native console
    // surface. Starting a trailer while that strip is being walked makes the selected tile compete
    // with a second moving surface and needlessly spends decode budget.
    } else if (inBillboard && bb && homeContract.hero !== 'focused-hub' && previewsAreEnabled()) {
      dwell = setTimeout(() => { if (!dead) previewBillboard(bb); }, delay);
    }
    void inBillboard;
  });
  disposers.push(() => { if (typeof onDwell === 'function') onDwell(); });

  /* ---- the resting mouse gets its own, quieter dwell ---------------------------------- */

  // Netflix answers a pointer that settles on a tile with a trailer; our focus machinery deliberately
  // ignores the pointer because it sweeps, and a sweep must not grow one tile while thirty neighbours
  // reflow around it. Hovering takes the quiet half of that idea: no expansion, no scroll nudge — only
  // the single preview element lent to the card under the pointer after `preview.hoverDelayMs`, handed
  // back the moment the pointer leaves or a real focus takes the ring elsewhere. Coarse pointers never
  // see this at all: a finger is already a tap, and taps are what the focus ring is for.
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  let hoverCard = null;
  let hoverDwell = null;
  // The identity under a resting pointer, kept across re-renders so the fresh node can be re-armed.
  let lastHoverIdentity = null;
  function hoverStop() {
    if (hoverDwell) { clearTimeout(hoverDwell); hoverDwell = null; }
    const c = hoverCard;
    hoverCard = null;
    if (c) lastHoverIdentity = null;
    if (c && previewFor === c) endPreview();
  }
  function hoverEnter(card) {
    // Hover answers a resting pointer only, so it carries its own switch: a pack may keep the auto
    // previews (billboard, focus dwell) dark for render budget without silencing the one surface that
    // costs a decoder only while a mouse literally stops moving over a tile.
    const hoverOn = Number(token('preview', 'hoverEnabled', 1)) > 0;
    if (!finePointer.matches || !hoverOn) return;
    if (hoverCard === card) return;
    hoverStop();
    hoverCard = card;
    lastHoverIdentity = card.dataset.identity || null;
    const delay = Number(token('preview', 'hoverDelayMs', 600)) || 600;
    hoverDwell = setTimeout(async () => {
      hoverDwell = null;
      if (dead || hoverCard !== card) return;
      const focused = focus.getFocus();
      // Yield to the focus dwell only when that machinery will actually answer for this tile: on a pack
      // with auto previews dark there is nothing else to play the clip, so a resting pointer still wins.
      if (previewsAreEnabled() && focused && card.contains(focused)) return;
      const art = card.querySelector('.art');
      const identity = card.dataset.identity;
      if (!identity || !art) return;
      if (previewFor && previewFor !== card) endPreview();
      // A stale glow on a card the element has already left reads as two tiles playing at once.
      for (const p of shelves.querySelectorAll('.card.playing')) {
        if (p !== card) p.classList.remove('playing');
      }
      previewFor = card;
      // The still lands at once; the motion arrives whenever it does. A cold trailer lookup is a yt-dlp
      // round trip measured in seconds, and holding the whole preview until it landed showed the viewer a
      // ring and silence for eight seconds — a shelf that reads as broken. The tile's own picture goes in
      // first as the stopped element's poster, then the clip swaps into the same slot when it arrives.
      const img = card.querySelector('img');
      const still = attachPreview(art);
      if (img && still) {
        still.poster = String(img.getAttribute('src') || '');
        if (still.parentNode) still.parentNode.classList.add('ready');
      }
      const trailer = await getTrailer(identity, session.profile && session.profile.id);
      if (dead || hoverCard !== card) return;
      if (!trailer) return;
      const ok = await startPreview(art, trailer, img ? img.src : null);
      if (!dead && hoverCard === card && ok) card.classList.add('playing');
    }, delay);
  }
  const onHoverOver = (e) => {
    const c = e.target && e.target.closest ? e.target.closest('.cards .card') : null;
    if (c) hoverEnter(c);
  };
  const onHoverOut = (e) => {
    const c = e.target && e.target.closest ? e.target.closest('.cards .card') : null;
    if (!c) return;
    const to = e.relatedTarget;
    if (to && to.nodeType === 1 && c.contains(to)) return; // still inside the same tile
    if (hoverCard === c) hoverStop();
  };
  shelves.addEventListener('pointerover', onHoverOver);
  shelves.addEventListener('pointerout', onHoverOut);
  disposers.push(() => {
    shelves.removeEventListener('pointerover', onHoverOver);
    shelves.removeEventListener('pointerout', onHoverOut);
    hoverStop();
  });

  root.__dispose = () => {
    dead = true;
    ownedSections?.dispose();
    if (rotate) clearInterval(rotate);
    if (dwell) clearTimeout(dwell);
    if (expand) clearTimeout(expand);
    collapseExpanded();
    stopPreview();
    dropMountedRows(root);
    stageRoam(false);
    if (homeStage) { homeStage.remove(); homeStage = null; }
    for (const d of disposers) { try { d(); } catch (e) { /* ignore */ } }
  };

  // Render the owned chrome before the asynchronous Home request. It starts conservative (only
  // proven manifest/capability doors), then `load` and the capability event fill it in without
  // ever leaving the route's focus scope empty.
  mountOwnedNavigation(session.home || {});

  load().catch((e) => {
    if (dead) return;
    console.error('[scenix] home failed', e);
    clear(shelves);
    shelves.appendChild(el('div', { class: 'row-err' },
      el('span', { text: 'The hub did not answer. Scenix will try again.' }),
      el('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.reload() }, 'Try again')));
    toast('Check the hub address in Settings');
  });

  return root;
}
