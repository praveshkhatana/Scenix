/* ==========================================================================
   packages/shell-web/app.js - the thin bootstrap.

   Owns exactly three things: the hash router, the DI container, and the
   scale computation (ported from p81 hub/web/theme.js computeScale). Screens
   compose facts from ports; this file never computes a fact of its own.
   ========================================================================== */
import { createRegistry } from '../core/registry.js';
import { createMockSource, createAddonAdmin } from '../core/mock-source.js';
import { createThemeSdk } from '../sdk/theme-sdk.js';
import { createAddonTransport, defaultConfig } from '../sdk/addon-sdk.js';
import { createHubPort } from './hub-port.js';
import { createHubSource } from './hub-source.js';
import * as motion from './motion.js';
import { installFocus, pushToast, focused, ringTo } from '../design-kit/index.js';
import { renderHome } from './screens/home.js';
import { renderSearch } from './screens/search.js';
import { renderDetail } from './screens/detail.js';
import { renderPlayer } from './screens/player.js';
import { renderSettings } from './screens/settings.js';
import { renderSources } from './screens/sources.js';
import { renderProfileManage } from './screens/profile-manage.js';
import { renderProfileAdd } from './screens/profile-add.js';
import { renderBrowse } from './screens/browse.js';
import { renderCategories } from './screens/categories.js';
import { renderChannels } from './screens/channels.js';
import { renderMyList } from './screens/mylist.js';
import { renderGames } from './screens/games.js';
import { renderGallery } from './screens/gallery.js';
import { renderParty } from './screens/party.js';
import { STAR_PATH } from './mylist.js';

/* The five theme packs, in settings order. scenix-console is the default per
   DESIGN.md. Packs repaint tokens; they never change geometry (U3). */
const PACKS = [
  { id: 'scenix-scene', url: '../sdk/themes/scenix-scene.json' },
  { id: 'scenix-dark', url: '../sdk/themes/scenix-dark.json' },
  { id: 'scenix-ember', url: '../sdk/themes/scenix-ember.json' },
  { id: 'scenix-kids', url: '../sdk/themes/scenix-kids.json' },
  { id: 'scenix-console', url: '../sdk/themes/scenix-console.json' },
];
const DEFAULT_PACK = 'scenix-console';

/* ---- wave 8 playback prefs: one small persisted object ----
   Default audio lang, default subtitle lang, autoplay-next. The player
   seeds its selects from here; settings writes through ctx.savePrefs().
   Missing or corrupt storage falls back to the defaults, never throws. */
const PREFS_KEY = 'scenix.prefs';
const DEFAULT_PREFS = { audioLang: 'en', subLang: 'off', autoplayNext: false };

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    return { ...DEFAULT_PREFS, ...(JSON.parse(raw) || {}) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* private mode or quota: the session keeps the value in memory */
  }
}

/* ---- scale: the one place that turns the viewport into --s ----
   Ported from p81 hub/web/theme.js computeScale. Phone tier (<=760px)
   clamps 0.72..1 against a 700px reference; desktop fits 1920x1080 and
   clamps 0.5..1.2. Packs never touch this. */
function computeScale() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w <= 760) return Math.min(1, Math.max(0.72, w / 700));
  const fit = Math.min(w / 1920, h / 1080);
  return Math.min(1.2, Math.max(0.5, fit));
}

function applyScale() {
  document.documentElement.style.setProperty('--s', String(computeScale()));
}

/* Debounced promise factory: every call resolves with the last result after
   `ms` of quiet. The search screen races tokens on top of it. */
function debounce(fn, ms) {
  let timer = 0;
  return (...args) =>
    new Promise((resolve) => {
      clearTimeout(timer);
      timer = setTimeout(() => resolve(fn(...args)), ms);
    });
}

/* ---- hash router ---- */
function parseHash() {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const [name, ...rest] = raw.split('/');
  if (!name || name === 'home') return { name: 'home', params: {} };
  if (name === 'search') return { name: 'search', params: {} };
  if (name === 'detail' && rest[0]) return { name: 'detail', params: { id: decodeURIComponent(rest[0]) } };
  /* Wave 10: the player accepts a second segment carrying the channel it is
     tuned to; browse accepts a genre preset from a home row or category. */
  if (name === 'player' && rest[0]) {
    return {
      name: 'player',
      params: rest[1]
        ? { id: decodeURIComponent(rest[0]), channel: decodeURIComponent(rest[1]) }
        : { id: decodeURIComponent(rest[0]) },
    };
  }
  if (name === 'settings') return { name: 'settings', params: {} };
  if (name === 'sources') return { name: 'sources', params: {} };
  if (name === 'manage') return { name: 'manage', params: {} };
  if (name === 'add') return { name: 'add', params: {} };
  if (name === 'browse') return { name: 'browse', params: rest[0] ? { genre: decodeURIComponent(rest[0]) } : {} };
  if (name === 'categories') return { name: 'categories', params: {} };
  if (name === 'channels') return { name: 'channels', params: {} };
  if (name === 'mylist') return { name: 'mylist', params: {} };
  /* Wave 11: the three fixture planes. None of them is the player route -
     the games play slot is an in-shell panel, not a session. */
  if (name === 'games') return { name: 'games', params: {} };
  if (name === 'gallery') return { name: 'gallery', params: {} };
  if (name === 'party') return { name: 'party', params: {} };
  return { name: 'home', params: {} };
}

/* ---- chrome ---- */

/* Stroke icons, drawn inline in one weight (24 face, stroke 2, round caps):
   a glyph font would be a second type family borrowing shapes it does not
   own. Home and search ride the pill; the gear is the settings control and
   the caret rides inside the profile chip. */
const ICON_PATHS = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  play: 'M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z',
  search: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0zM16.2 16.2 21 21',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z',
  caret: 'M6 9l6 6 6-6',
  /* Wave 10: browse rides a drawn four-pane grid; my list reuses the star
     path from the save toggle so the nav and the card speak one shape. */
  browse: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  star: STAR_PATH,
};

function navIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

function buildNav(ctx) {
  const nav = document.createElement('header');
  nav.className = 'sc-nav';

  /* Brief section 2: the mark + word lockup lives here, exactly once. The
     mark is the owner's vector through sc-brand; the word is the letterspaced
     SCENIX from the QA shot. Below the tablet step the CSS retires the word
     and the mark alone carries the nav - never two wordmarks on one screen. */
  const brand = document.createElement('button');
  brand.type = 'button';
  brand.className = 'sc-nav__brand';
  brand.setAttribute('aria-label', 'Scenix home');
  const mark = document.createElement('sc-brand');
  const word = document.createElement('span');
  word.className = 'sc-nav__word';
  word.textContent = 'SCENIX';
  brand.append(mark, word);
  brand.addEventListener('click', () => ctx.navigate('#/home'));

  /* Wave 17 (Netflix layout): the links are plain text buttons in a row,
     left of centre - no pill container, no icons on the links. The active
     link is the brightest ink; the rest stay dimmed. The row is post-profile
     only: before the gate there is no shelf to search and nothing to
     highlight, so the chrome is the brand alone in the bar. */
  const pill = document.createElement('nav');
  pill.className = 'sc-nav__links';
  pill.setAttribute('aria-label', 'Primary');
  pill.hidden = true;

  const home = document.createElement('a');
  /* r159 (dxbi port wave 1): Home joins the icon row like Browse/My list -
     on the phone tier the label retires to a glyph instead of leaving dead
     space where the text row used to be. */
  home.className = 'sc-nav__link sc-nav__link--auto';
  home.href = '#/home';
  home.setAttribute('aria-label', 'Home');
  home.title = 'Home';
  const homeLabel = document.createElement('span');
  homeLabel.className = 'sc-nav__link-label';
  homeLabel.textContent = 'Home';
  const homeIcon = navIcon('home');
  // SVG elements expose className as a read-only SVGAnimatedString; the class
  // list is the one writable surface.
  homeIcon.setAttribute('class', 'sc-nav__link-icon');
  home.append(homeIcon, homeLabel);

  /* Wave 10: browse and my list join the row with labels. On the phone tier
     the two labels retire to icon-only, like search already does; the links
     themselves stay on both tiers. */
  const browse = document.createElement('a');
  browse.className = 'sc-nav__link sc-nav__link--auto';
  browse.href = '#/browse';
  browse.setAttribute('aria-label', 'Browse');
  browse.title = 'Browse';
  const browseLabel = document.createElement('span');
  browseLabel.className = 'sc-nav__link-label';
  browseLabel.textContent = 'Browse';
  const browseIcon = navIcon('browse');
  // SVG elements expose className as a read-only SVGAnimatedString; the class
  // list is the one writable surface.
  browseIcon.setAttribute('class', 'sc-nav__link-icon');
  browse.append(browseIcon, browseLabel);

  const mylist = document.createElement('a');
  mylist.className = 'sc-nav__link sc-nav__link--auto';
  mylist.href = '#/mylist';
  mylist.setAttribute('aria-label', 'My list');
  mylist.title = 'My list';
  const mylistLabel = document.createElement('span');
  mylistLabel.className = 'sc-nav__link-label';
  mylistLabel.textContent = 'My list';
  const mylistIcon = navIcon('star');
  mylistIcon.setAttribute('class', 'sc-nav__link-icon');
  mylist.append(mylistIcon, mylistLabel);

  const search = document.createElement('a');
  search.className = 'sc-nav__link sc-nav__link--icon sc-nav__link--searchrow';
  search.href = '#/search';
  search.setAttribute('aria-label', 'Search');
  search.title = 'Search';
  search.append(navIcon('search'));

  pill.append(home, browse, mylist, search);

  /* U2: the hub badge. Hidden until the probe answers; then it says plainly
     whether hub benefits are on or the shell is standalone. */
  const badge = document.createElement('span');
  badge.className = 'sc-hub-badge';
  badge.hidden = true;

  /* Wave 17 (Netflix layout): the right cluster is the search icon, the
     notifications bell, and the profile avatar with a caret. The gear rides
     beside the avatar (settings stays one tap away). All post-profile. */
  const searchIcon = document.createElement('button');
  searchIcon.type = 'button';
  searchIcon.className = 'sc-nav__icon sc-nav__icon--search';
  searchIcon.hidden = true;
  searchIcon.setAttribute('aria-label', 'Search');
  searchIcon.title = 'Search';
  searchIcon.append(navIcon('search'));
  searchIcon.addEventListener('click', () => ctx.navigate('#/search'));

  const bell = document.createElement('button');
  bell.type = 'button';
  bell.className = 'sc-nav__icon sc-nav__icon--bell';
  bell.hidden = true;
  bell.setAttribute('aria-label', 'Notifications');
  bell.title = 'Notifications';
  bell.append(navIcon('bell'));
  bell.addEventListener('click', () => {
    ctx.toast('Notifications', 'No new notifications on this profile.', 'neutral');
  });

  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'sc-nav__chip';
  chip.hidden = true;
  chip.setAttribute('aria-label', 'Switch profile');
  chip.title = 'Switch profile';
  const chipAvatar = document.createElement('span');
  chipAvatar.className = 'sc-nav__chip-avatar';
  const chipName = document.createElement('span');
  chipName.className = 'sc-nav__chip-name';
  chip.append(chipAvatar, chipName, navIcon('caret'));
  chip.addEventListener('click', () => {
    ctx.profile = null;
    ctx.toast('Switch profile', 'Pick a profile for this screen.', 'neutral');
    ctx.navigate('#/home');
  });

  const gear = document.createElement('button');
  gear.type = 'button';
  gear.className = 'sc-nav__icon';
  gear.setAttribute('aria-label', 'Settings');
  gear.title = 'Settings';
  gear.append(navIcon('gear'));
  gear.addEventListener('click', () => ctx.navigate('#/settings'));

  const right = document.createElement('div');
  right.className = 'sc-nav__right';
  right.append(badge, searchIcon, bell, chip, gear);

  nav.append(brand, pill, right);
  return nav;
}

/* The chrome follows the privacy seam: pill and chip exist only once a
   profile is chosen; the gate leaves the brand alone in the bar. */
function syncNav(ctx, nav) {
  const has = !!ctx.profile;
  const links = nav.querySelector('.sc-nav__links');
  const chip = nav.querySelector('.sc-nav__chip');
  const gear = nav.querySelector('.sc-nav__icon:not(.sc-nav__icon--search):not(.sc-nav__icon--bell)');
  const searchIcon = nav.querySelector('.sc-nav__icon--search');
  const bell = nav.querySelector('.sc-nav__icon--bell');
  if (links) links.hidden = !has;
  if (gear) gear.hidden = !has;
  if (searchIcon) searchIcon.hidden = !has;
  if (bell) bell.hidden = !has;
  if (!chip) return;
  chip.hidden = !has;
  if (!has) return;
  const avatar = chip.querySelector('.sc-nav__chip-avatar');
  avatar.style.background = ctx.profile.swatch;
  avatar.textContent = ctx.profile.name.slice(0, 1);
  chip.querySelector('.sc-nav__chip-name').textContent = ctx.profile.name;
}

function errorScreen(err) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  t.textContent = 'This screen could not be composed';
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  n.textContent = String((err && err.message) || err);
  el.append(t, n);
  return el;
}

/* ---- boot ---- */
async function boot() {
  motion.initMotion();
  installFocus();

  const registry = createRegistry();
  const source = createMockSource();
  const theme = createThemeSdk(PACKS);
  const hub = createHubPort();
  /* Wave 12: the hub-backed adapter sits beside the hub port. Screens ask
     it for home/search/meta; it answers null on any refusal and the screen
     says so on one honest line. The mock source is never touched beyond it. */
  const hubSource = createHubSource(hub);
  const addon = createAddonTransport({ source, config: defaultConfig(source.getAddonManifest()) });

  registry.register('mock-source', ['source', 'catalog', 'progress', 'themes'], () => source);
  /* Wave 9: the addon admin rides the registry beside the source, same
     multi-slot registration pattern - two slots, one factory. */
  const addonAdmin = createAddonAdmin();
  registry.register('mock-addon-admin', ['addons', 'addon-admin'], () => addonAdmin);

  const ctx = {
    registry,
    source,
    theme,
    hub,
    hubSource,
    addon,
    addonAdmin,
    motion,
    profile: null,
    currentPack: DEFAULT_PACK,
    prefs: loadPrefs(),
    savePrefs(next) {
      ctx.prefs = { ...ctx.prefs, ...next };
      savePrefs(ctx.prefs);
    },
    screens: {
      home: renderHome,
      search: renderSearch,
      detail: renderDetail,
      player: renderPlayer,
      settings: renderSettings,
      sources: renderSources,
      manage: renderProfileManage,
      add: renderProfileAdd,
      browse: renderBrowse,
      categories: renderCategories,
      channels: renderChannels,
      mylist: renderMyList,
      games: renderGames,
      gallery: renderGallery,
      party: renderParty,
    },
    navigate(hash) {
      if (window.location.hash === hash) renderRoute();
      else window.location.hash = hash;
    },
    toast(title, body, tone) {
      pushToast({ title, body: body || '', tone: tone || 'neutral', ms: 3200 });
    },
  };
  ctx.search = debounce((q) => source.search(q), 240);

  /* ==========================================================================
   Wave 17 (Netflix layout): the page footer. Netflix closes the shelf with a
   quiet link grid and a small brand line; this shell carries the same shape -
   no filler links that go nowhere, every entry routes to a real screen. The
   footer sits under the scroll well, so it only shows on screens that end the
   page (home, detail); a route flags el.__scFootHidden to keep it away.
   ========================================================================== */
function buildFooter(ctx) {
  const foot = document.createElement('footer');
  foot.className = 'sc-footer';

  const brand = document.createElement('button');
  brand.type = 'button';
  brand.className = 'sc-footer__brand';
  brand.setAttribute('aria-label', 'Scenix home');
  brand.append(document.createElement('sc-brand'));
  const word = document.createElement('span');
  word.className = 'sc-footer__word';
  word.textContent = 'SCENIX';
  brand.append(word);
  brand.addEventListener('click', () => ctx.navigate('#/home'));

  const links = document.createElement('nav');
  links.className = 'sc-footer__links';
  links.setAttribute('aria-label', 'Footer');
  const go = (label, hash) => {
    const a = document.createElement('button');
    a.type = 'button';
    a.className = 'sc-footer__link';
    a.textContent = label;
    a.addEventListener('click', () => ctx.navigate(hash));
    return a;
  };
  links.append(
    go('Home', '#/home'),
    go('Browse', '#/browse'),
    go('My list', '#/mylist'),
    go('Settings', '#/settings'),
  );

  const line = document.createElement('p');
  line.className = 'sc-footer__line';
  line.textContent = '\u00a9 2026 Scenix. One household, one shelf.';

  foot.append(brand, links, line);
  return foot;
}

const root = document.getElementById('sc-root');
  const nav = buildNav(ctx);
  /* The footer node is owned by its builder. Querying it out of the DOM before
     the append below handed renderRoute a null, and the throw at the footer
     toggle killed every route render one line past the screen swap - active
     link marking, scroll reset and enter motion all died with it. */
  const footer = buildFooter(ctx);
  const main = document.createElement('main');
  main.className = 'sc-main';
  root.append(nav, main, footer);

  /* One delegated activation path: any sc-card anywhere routes to detail and
     arms the focal morph before the route change kills in-flight timelines. */
  root.addEventListener('sc-activate', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('sc-card') : null;
    if (!card || !card.dataset.id) return;
    motion.captureMorph(card);
    ctx.navigate(`#/detail/${encodeURIComponent(card.dataset.id)}`);
  });

  /* Wave 17 (Netflix layout): the card's hover-overlay Play button dispatches
     "sc-play" instead - it routes straight to the player and never arms the
     morph (the frame, not the card, is what the viewer asked for). The button
     stops propagation, so the card's own sc-activate never fires beside it. */
  root.addEventListener('sc-play', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('sc-card') : null;
    if (!card || !card.dataset.id) return;
    ctx.navigate(`#/player/${encodeURIComponent(card.dataset.id)}`);
  });

  let renderSeq = 0;
  async function renderRoute() {
    const seq = ++renderSeq;
    motion.killRoute();
    const route = parseHash();
    syncNav(ctx, nav);
    /* Brief section 3: search is a privacy lie before a profile - no shelf,
       no history, nothing honest to search. The route refuses and says why
       instead of rendering a field that can answer nothing. */
    if (route.name === 'search' && !ctx.profile) {
      ctx.toast('Choose a profile first', 'Search needs a profile - pick one to open a shelf.', 'warn');
      ctx.navigate('#/home');
      return;
    }
    const render = ctx.screens[route.name] || ctx.screens.home;
    let el = null;
    try {
      el = await render(ctx, route.params);
    } catch (err) {
      console.error('[shell] screen render failed:', err);
      el = errorScreen(err);
    }
    if (seq !== renderSeq) return; /* a newer route won the race */
    /* The profile gate owns the whole page: no footer under a sign-in wall. */
    if (route.name === 'home' && !ctx.profile) el.__scFootHidden = true;

    const prev = main.firstElementChild;
    if (prev && typeof prev.__scCleanup === 'function') prev.__scCleanup();
    main.replaceChildren(el);
    /* The footer lives under the well, not inside it: a shelf owns the scroll
       well alone, so a screen render can never clobber the page furniture. */
    if (el.__scFootHidden) footer.hidden = true;
    else footer.hidden = false;
    /* A new screen starts at its top: carrying the previous scroll depth into
       new content opens mid-page, mid-sentence. */
    main.scrollTop = 0;
    /* The ring follows the last focused node; a route swap unmounts it, and a
       ring left pointing at a disconnected element hovers over the chrome. */
    const focusedEl = focused();
    if (focusedEl && !focusedEl.isConnected) ringTo(null);
    motion.screenEnter(el);

    if (route.name === 'detail' && motion.hasPendingMorph()) {
      const slot = el.querySelector('.sc-detail__hero');
      if (slot) {
        /* the migrated card title lands in the same place; the fallback
           headline steps aside so the stage copy never doubles */
        const fallback = slot.querySelector('.sc-detail__hero-title');
        if (fallback) fallback.hidden = true;
        motion.playMorph(slot);
      } else {
        motion.cancelMorph();
      }
    } else {
      motion.cancelMorph();
    }

    for (const a of nav.querySelectorAll('.sc-nav__link')) {
      a.dataset.active = a.getAttribute('href') === `#/${route.name}` ? '1' : '0';
    }
  }

  window.addEventListener('hashchange', renderRoute);

  /* The settings screen and the hub-port cold-hub re-probe both announce through
     sc-hub-status. The badge follows, and a late OFF->ON flip re-renders the home
     shelf: the first paint honestly said standalone while the hub was still cold,
     so without this the mock rows would stick until the next navigation. */
  let hubWasPresent = false;
  document.addEventListener('sc-hub-status', (e) => {
    hubSource.invalidate();
    const badge = nav.querySelector('.sc-hub-badge');
    if (!badge || !e.detail) return;
    badge.textContent = e.detail.badge;
    badge.hidden = !e.detail.badge;
    badge.title = e.detail.note || '';
    const nowPresent = !!e.detail.present;
    const flippedOn = nowPresent && !hubWasPresent;
    hubWasPresent = nowPresent;
    if (flippedOn && location.hash.startsWith('#/home')) renderRoute();
  });
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(applyScale, 80);
  });
  applyScale();

  /* Wave 17 (Netflix layout): the bar starts transparent over the hero art
     and fades to solid once the page scrolls - the one scroll behaviour the
     Netflix bar owns. The well is .sc-main (the one vertical scroller). */
  const syncNavSolid = () => {
    const solid = main.scrollTop > 24;
    nav.classList.toggle('sc-nav--solid', solid);
  };
  main.addEventListener('scroll', syncNavSolid, { passive: true });
  syncNavSolid();

  await theme.apply(DEFAULT_PACK).catch((err) => console.warn('[shell] default pack failed:', err));

  hub.probe().then((status) => {
    const badge = nav.querySelector('.sc-hub-badge');
    if (!badge) return;
    badge.textContent = status.badge;
    badge.hidden = !status.badge;
    badge.title = status.note || '';
    hubWasPresent = !!status.present;
  });

  /* Profile persistence: the shelf survives a reload only for the profile the
     user picked. The stored id is re-resolved against the source, so a removed
     or renamed profile falls back to the gate instead of a ghost shelf. */
  const storedProfileId = (() => {
    try { return localStorage.getItem('scenix.profile'); } catch { return null; }
  })();
  if (storedProfileId) {
    try {
      const profiles = await source.getProfiles();
      const match = profiles.find((p) => p.id === storedProfileId);
      if (match) ctx.profile = match;
      else localStorage.removeItem('scenix.profile');
    } catch {
      localStorage.removeItem('scenix.profile');
    }
  }

  await renderRoute();

  /* Proof-eval handle: webshot eval steps reach the container and the motion
     module through this one object. It is the only window surface we expose. */
  window.__scenix = { ctx, motion, registry, theme, hub, addon };
}

boot();
