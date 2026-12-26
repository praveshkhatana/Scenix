/* ==========================================================================
   packages/shell-web/app.js - the thin bootstrap.

   Owns exactly three things: the hash router, the DI container, and the
   scale computation (ported from p81 hub/web/theme.js computeScale). Screens
   compose facts from ports; this file never computes a fact of its own.
   ========================================================================== */
import { createRegistry } from '../core/registry.js';
/* r298: PROFILES rides the same module as the source factory - the seed for
   the profile store is the fixture itself, so no second copy of the rows. */
import { createMockSource, createAddonAdmin, PROFILES } from '../core/mock-source.js';
import { createProfileStore } from './profile-store.js';
import { createStreamRanker } from './stream-ranking.js';
import { createThemeSdk } from '../sdk/theme-sdk.js';
import { createAddonTransport, defaultConfig } from '../sdk/addon-sdk.js';
import { createHubPort } from './hub-port.js';
import { createHubSource } from './hub-source.js';
import * as motion from './motion.js';
import { createBootCurtain } from './boot-curtain.js';
import { createStarterArranger } from './starter-addons.js';
import { readDirect, saveDirect, probeManifest } from './addon-direct.js';
import lock from './household-lock.js';
import ts from './text-scale.js';
import { installFocus, pushToast, focused, ringTo, brandSvgMarkup } from '../design-kit/index.js';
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
import { renderAddons } from './screens/addons.js';
import { icon } from './icons.js';

/* The five theme packs, in settings order. scenix-scene is the default per the
   owner ruling of 22 Dec 2026: its colours carry the downloaded reference sheet
   (violet-black stage, brand gradient, lime facts). Packs repaint tokens; they
   never change geometry (U3). */
const PACKS = [
  { id: 'scenix-scene', url: '../sdk/themes/scenix-scene.json' },
  { id: 'scenix-dark', url: '../sdk/themes/scenix-dark.json' },
  { id: 'scenix-ember', url: '../sdk/themes/scenix-ember.json' },
  { id: 'scenix-kids', url: '../sdk/themes/scenix-kids.json' },
  { id: 'scenix-console', url: '../sdk/themes/scenix-console.json' },
];
const DEFAULT_PACK = 'scenix-scene';

/* r305: one owner for the arrangement voice. The report from starter-addons.js
   carries every refusal with its probe reason, but the boot toast used to speak
   only the wins - first run could watch a door stay shut in silence while
   bootLog counted it. The host name keeps the sentence short; the reason rides
   verbatim so a refused fetch reads exactly as loud as an installed one.
   Rides on __scenix so a proof can replay any report shape against the live
   toast stack instead of waiting on network luck. */
function speakStarterOutcome(ctx, res) {
  const hostOf = (base) => base.replace(/^https?:\/\//, '').split('/')[0];
  const refusedLine = (list) => list.map((f) => `${hostOf(f.base)} (${f.reason})`).join('; ');
  if (res.changed && res.added.length) {
    const names = res.added.map((a) => a.name).join(', ');
    let body = `${names} wired on this device - the Add-ons shelf lists them.`;
    if (res.failed.length) body += ` Still out: ${refusedLine(res.failed)}.`;
    ctx.toast(
      res.failed.length ? 'Starter doors partly wired' : 'Starter add-ons arranged',
      body,
      res.failed.length ? 'warn' : 'match',
    );
  } else if (res.failed.length) {
    ctx.toast('No starter door answered', `${refusedLine(res.failed)}. The shelf retries at next start.`, 'warn');
  }
}

/* ---- wave 8 playback prefs: one small persisted object ----
   Default audio lang, default subtitle lang, autoplay-next. The player
   seeds its selects from here; settings writes through ctx.savePrefs().
   Missing or corrupt storage falls back to the defaults, never throws. */
const PREFS_KEY = 'scenix.prefs';
/* r300: themePack joins the persisted prefs so the chosen pack survives a
   reload - boot below reads it back instead of always repainting DEFAULT_PACK.
   loadPrefs spreads DEFAULT_PREFS first, so old stored prefs migrate for free
   and a corrupt blob still lands on the default. */
const DEFAULT_PREFS = { audioLang: 'en', subLang: 'off', autoplayNext: false, themePack: DEFAULT_PACK };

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
   clamps 0.72..1.2. Both tiers share one readability floor: the smallest
   component type in the sheets is 11px * --s, so 0.72 keeps labels above
   8px; the old 0.5 floor let windowed desktops (a 866px-wide window measured
   --s 0.5) render 5px chips on 93px episode tiles - miniature, not designed.
   r251 raised the desktop floor to the phone tier's own number. Packs never
   touch this. */
function computeScale() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w <= 760) return Math.min(1, Math.max(0.72, w / 700));
  const fit = Math.min(w / 1920, h / 1080);
  return Math.min(1.2, Math.max(0.72, fit));
}

/* r304: the viewport fit stays computeScale()'s alone; the user's stored
   readability multiplier rides on top as a second factor. One writer site,
   two factors - resize still re-runs this whole function, so both layers are
   always recomputed together and can never drift apart. */
function applyScale() {
  document.documentElement.style.setProperty('--s', String(computeScale() * ts.read()));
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
  /* r246: an episode rides the player URL as ?ep=<season>-<number>. The query
     splits off before segments so no id ever contains a '?', and only the
     player route reads it - every other screen ignores what it does not use. */
  const qAt = raw.indexOf('?');
  const query = qAt >= 0 ? new URLSearchParams(raw.slice(qAt + 1)) : null;
  const [name, ...rest] = (qAt >= 0 ? raw.slice(0, qAt) : raw).split('/');
  if (!name || name === 'home') return { name: 'home', params: {} };
  if (name === 'search') return { name: 'search', params: {} };
  if (name === 'detail' && rest[0]) return { name: 'detail', params: { id: decodeURIComponent(rest[0]) } };
  /* Wave 10: the player accepts a second segment carrying the channel it is
     tuned to; browse accepts a genre preset from a home row or category. */
  if (name === 'player' && rest[0]) {
    const params = rest[1]
      ? { id: decodeURIComponent(rest[0]), channel: decodeURIComponent(rest[1]) }
      : { id: decodeURIComponent(rest[0]) };
    const ep = query && query.get('ep');
    if (ep) params.ep = ep;
    return { name: 'player', params };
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
  /* r224: the addon community screen recovered from design export 51b20d21;
     its fixtures live in core/mock-source.js and the card grid in screens/. */
  if (name === 'addons') return { name: 'addons', params: {} };
  return { name: 'home', params: {} };
}

/* ---- chrome ---- */

/* r166: the chrome glyph table moved into icons.js - one owner for every
   drawn shape in the shell, player controls included. Home and search ride
   the pill; the gear is the settings control; the caret rides inside the
   profile chip. The retired bell and the duplicate play/gear strings died
   with the old local table. */

function buildNav(ctx) {
  const nav = document.createElement('header');
  nav.className = 'sc-nav';

  /* r264: the bar brand is the product mark itself - <sc-brand>, the same
     element every screen header carries. The old gradient tile with a play
     glyph was a second logo competing with the real one. Wordmark ruling
     unchanged: the gate owns the letterspaced word, the bar never carries one. */
  const brand = document.createElement('button');
  brand.type = 'button';
  brand.className = 'sc-nav__brand';
  brand.setAttribute('aria-label', 'Scenix home');
  brand.append(document.createElement('sc-brand'));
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
  const homeIcon = icon('home');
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
  const browseIcon = icon('browse');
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
  const mylistIcon = icon('star');
  mylistIcon.setAttribute('class', 'sc-nav__link-icon');
  mylist.append(mylistIcon, mylistLabel);

  /* Sheet screen 02 line 175: the left cluster is brand plus the link row and
     nothing else - search lives once, as the bare glyph in the right cluster.
     The old duplicate search-row anchor retired in r165. */
  /* r226 user ruling retires the r224 placement: users never reach Add-ons
     directly. The community directory has ONE front door - Settings -> Addons
     -> Open add-ons - and the household PIN guards that door. The route itself
     (#/addons) stays alive for deep links; the gate screen meets them there. */
  pill.append(home, browse, mylist);

  /* Sheet screen 02 line 186: the right cluster is exactly three things -
     search, gear, avatar - and the hub badge retired with the bell in r165
     (the source line under the rails carries hub truth instead). */
  const searchIcon = document.createElement('button');
  searchIcon.type = 'button';
  searchIcon.className = 'sc-nav__icon sc-nav__icon--search';
  searchIcon.hidden = true;
  searchIcon.setAttribute('aria-label', 'Search');
  searchIcon.title = 'Search';
  searchIcon.append(icon('search'));
  searchIcon.addEventListener('click', () => ctx.navigate('#/search'));

  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'sc-nav__chip';
  chip.hidden = true;
  chip.setAttribute('aria-label', 'Switch profile');
  chip.title = 'Switch profile';
  /* Sheet screen 02 line 189: the avatar is a plain circle with the profile
     initial - no caret, no name beside it. */
  const chipAvatar = document.createElement('span');
  chipAvatar.className = 'sc-nav__chip-avatar';
  chip.append(chipAvatar);
  chip.addEventListener('click', () => {
    ctx.profile = null;
    ctx.toast('Switch profile', 'Pick a profile for this screen.', 'neutral');
    ctx.navigate('#/home');
  });

  const gear = document.createElement('button');
  gear.type = 'button';
  gear.className = 'sc-nav__icon sc-nav__icon--gear';
  gear.setAttribute('aria-label', 'Settings');
  gear.title = 'Settings';
  gear.append(icon('gear'));
  gear.addEventListener('click', () => ctx.navigate('#/settings'));

  /* Sheet mobile showcase line 512: the phone bar's right cluster casts before
     it profiles itself - one cast glyph beside the avatar, search and gear gone
     from the top (the tab bar below owns them). Desktop keeps sheet 02's three
     and never sees this button; the media query hides it above the seam. */
  const cast = document.createElement('button');
  cast.type = 'button';
  cast.className = 'sc-nav__icon sc-nav__icon--cast';
  cast.hidden = true;
  cast.setAttribute('aria-label', 'Cast');
  cast.title = 'Cast';
  cast.append(icon('cast'));
  cast.addEventListener('click', () => {
    ctx.toast('No cast device', 'Nothing on this network answers a cast request yet.', 'neutral');
  });

  const right = document.createElement('div');
  right.className = 'sc-nav__right';
  /* Sheet order (lines 183-190): search, gear, avatar. */
  right.append(searchIcon, gear, cast, chip);

  nav.append(brand, pill, right);
  return nav;
}

/* Sheet mobile showcase lines 569-586: the handheld tier closes its page with
   a bottom bar - stops carry an icon over a 10px label, Home lit while home
   owns the screen. r226 removes the r224 Addons stop with the same ruling that
   pulled it from the desktop pills: the directory lives behind Settings now.
   The desktop shelf never shows the bar; it is phone furniture. */
function buildTabbar(ctx) {
  const bar = document.createElement('nav');
  bar.className = 'sc-tabbar';
  bar.setAttribute('aria-label', 'Primary mobile');
  const stops = [
    { route: 'home', href: '#/home', label: 'Home', glyph: 'home' },
    { route: 'search', href: '#/search', label: 'Search', glyph: 'search' },
    { route: 'mylist', href: '#/mylist', label: 'Library', glyph: 'bookmark' },
    { route: 'settings', href: '#/settings', label: 'Settings', glyph: 'gear' },
  ];
  for (const s of stops) {
    const a = document.createElement('a');
    a.className = 'sc-tabbar__item';
    a.href = s.href;
    a.dataset.route = s.route;
    const g = icon(s.glyph);
    g.setAttribute('class', 'sc-tabbar__icon');
    const t = document.createElement('span');
    t.className = 'sc-tabbar__label';
    t.textContent = s.label;
    a.append(g, t);
    bar.append(a);
  }
  return bar;
}

/* The chrome follows the privacy seam: pill and chip exist only once a
   profile is chosen; the gate leaves the brand alone in the bar. */
function syncNav(ctx, nav) {
  const has = !!ctx.profile;
  const links = nav.querySelector('.sc-nav__links');
  const chip = nav.querySelector('.sc-nav__chip');
  const gear = nav.querySelector('.sc-nav__icon--gear');
  const searchIcon = nav.querySelector('.sc-nav__icon--search');
  const cast = nav.querySelector('.sc-nav__icon--cast');
  if (links) links.hidden = !has;
  if (gear) gear.hidden = !has;
  if (searchIcon) searchIcon.hidden = !has;
  if (cast) cast.hidden = !has;
  if (!chip) return;
  chip.hidden = !has;
  if (!has) return;
  /* Sheet screen 02 line 189 fixes the avatar fill (indigo-600 in css); the
     per-profile swatch survives on the gate tiles, not here. */
  const avatar = chip.querySelector('.sc-nav__chip-avatar');
  avatar.textContent = ctx.profile.name.slice(0, 1);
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

/* r264: tab icon and splash mark are painted from the one mark geometry in
   brand-mark.js at boot - no asset file ever carries a second copy of the
   paths. The favicon fill reads --brand off the live root so the icon tracks
   whichever theme pack is active. */
function emitBrandChrome() {
  const brandHex = (getComputedStyle(document.documentElement)
    .getPropertyValue('--brand') || '').trim() || '#7b5bf5';
  const link = document.createElement('link');
  link.rel = 'icon';
  link.type = 'image/svg+xml';
  link.href = 'data:image/svg+xml;utf8,' + encodeURIComponent(brandSvgMarkup(brandHex));
  document.head.append(link);
  const splash = document.getElementById('sc-boot');
  if (splash && !splash.querySelector('.sc-boot__mark')) {
    const holder = document.createElement('span');
    holder.className = 'sc-boot__mark';
    holder.setAttribute('aria-hidden', 'true');
    holder.innerHTML = brandSvgMarkup('currentColor');
    splash.prepend(holder);
  }
}

/* r280 borrow of dx.bi's intro laws (its CHANGELOG: the film plays each start,
   skips on Esc/Enter/click, never sits on top of other offers, and degrades to
   a plain mark when the decoder fails). The laws themselves live in
   boot-curtain.js so a plain node process can run them as a behaviour test;
   this file only wires environment facts into deps and keeps the monotonic
   bootLog that rides inside window.__scenix for in-page proof. */
const bootLog = [];
function noteBoot(ev, extra) {
  bootLog.push(Object.assign({ ev, t: Math.round(performance.now()) }, extra || {}));
}
const bootCurtain = createBootCurtain({
  /* Proof hook, same spirit as dx.bi rendering its intro film off-band in
     tools/: ?bootdwell=<ms> raises the minimum dwell so a capture harness whose
     steps start seconds after boot can still observe the plate, its skip and
     its toast queue. Production URLs carry no parameter and get 900. */
  minDwellMs: Number((/[?&]bootdwell=(\d+)/.exec(window.location.search) || [])[1]) || 900,
  now: () => performance.now(),
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (id) => clearTimeout(id),
  getSplash: () => document.getElementById('sc-boot'),
  pushToast,
  reduced: () => motion.reducedMotion(),
  /* r282: the intro pref rides the same persisted object as every other pref;
     read through loadPrefs() because arm() runs before ctx exists. Opt-out
     semantics like communityAddons: only an explicit false turns it off.
     r283 added intro-pref.js, a parse-time READ-ONLY mirror of the same field
     that hides the plate before first paint; this dep remains the post-load
     authority so the two readers can never disagree about the outcome. */
  enabled: () => loadPrefs().introAnimation !== false,
  canAnimate: typeof HTMLElement !== 'undefined' && 'animate' in HTMLElement.prototype,
  animate: (el, frames, opts) => el.animate(frames, opts),
  onEvent: noteBoot,
});

/* ---- boot ---- */
async function boot() {
  motion.initMotion();
  installFocus();
  emitBrandChrome();
  /* r280: the curtain clock starts here, at boot's first statement after the
     chrome paint, so the dwell measures what users perceive as the open. */
  bootCurtain.arm(document.getElementById('sc-boot'), window);

  const registry = createRegistry();
  const profileStore = createProfileStore(() => PROFILES);
  /* r301: the p81 ranking rule now runs in the browser over the mock library's streams. The hook
     keeps core/mock-source.js import-free of this folder; the holder closes the circular wait -
     the source is built before ctx exists, so the ranker arrives through a late-bound variable. */
  let streamRanker = null;
  const source = createMockSource({
    persist: profileStore,
    rank: (streams, item) => (streamRanker ? streamRanker.rank(streams, item) : streams),
  });
  const theme = createThemeSdk(PACKS);
  const hub = createHubPort();
  /* Wave 12: the hub-backed adapter sits beside the hub port. Screens ask
     it for home/search/meta; it answers null on any refusal and the screen
     says so on one honest line. The mock source is never touched beyond it. */
  const hubSource = createHubSource(hub);
  const addon = createAddonTransport({ source, config: defaultConfig(source.getAddonManifest()) });

  registry.register('mock-source', ['source', 'catalog', 'progress', 'themes'], () => source);
  /* Wave 9: the addon admin rides the registry beside the source, same
     multi-slot registration pattern - two slots, one factory. r217: the prefs
     accessor hands the community gate to the port; the Settings toggle then
     has exactly one consumer path instead of a saved-but-unread preference. */
  const addonAdmin = createAddonAdmin(() => ctx.prefs.communityAddons !== false);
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
      addons: renderAddons,
    },
    navigate(hash) {
      if (window.location.hash === hash) renderRoute();
      else window.location.hash = hash;
    },
    toast(title, body, tone) {
      bootCurtain.toast({ title, body: body || '', tone: tone || 'neutral', ms: 3200 });
    },
  };
  ctx.search = debounce((q) => source.search(q), 240);

  /* r301: bind the ranker now that ctx is whole. Its deps read ctx.profile at CALL time, so
     profile switches and per-profile caps take effect on the next request with no rebinding. */
  streamRanker = createStreamRanker(ctx);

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
  /* r226: the Addons footer link retires with the nav ruling - the directory's
     front door is Settings, and a footer shortcut would be a second one. */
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
  const tabbar = buildTabbar(ctx);
  /* r203: the footer joins the well instead of stacking under it. As a sibling
     after a height:100% main, it added its own ~106px to the document every
     route, and body's overflow:hidden propagates to the viewport, so the user
     wheel could never reach it - the page furniture existed only for forced
     scrolls (scripts/r203-sources-desk-foot.png pre-fix). Inside main the
     footer closes the shelf at the end of the one scroller, as wave 17 always
     meant, and the document stops overflowing. */
  root.append(nav, main, tabbar);

  /* One delegated activation path: any sc-card anywhere routes to detail and
     arms the focal morph before the route change kills in-flight timelines. */
  root.addEventListener('sc-activate', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('sc-card') : null;
    if (!card || !card.dataset.id) return;
    motion.captureMorph(card);
    ctx.navigate(`#/detail/${encodeURIComponent(card.dataset.id)}`);
  });

  /* r322 (Netflix activation): a release ANYWHERE on a card dispatches
     "sc-play" - one click to play, no aiming at the overlay circle; the
     corner info tab is the detail door and keeps emitting sc-activate. It
     routes straight to the player and never arms the morph (the frame, not
     the card, is what the viewer asked for). sc-card owns which of the two a
     gesture emits, so the two listeners below stay the only activation paths. */
  root.addEventListener('sc-play', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('sc-card') : null;
    if (!card || !card.dataset.id) return;
    ctx.navigate(`#/player/${encodeURIComponent(card.dataset.id)}`);
  });

  /* r322 place-holding: Netflix brings you back to the depth you left a screen
     at. One owner: the router. Depth is remembered per screen AND profile; a
     first visit or a switched profile opens at top - new content, fresh eyes. */
  const SC_PLACE_MEMORY = new Map();
  let mountedPlaceKey = '';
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
    /* r236 stall cue: while a slow screen waits on hub or addon answers the old
       screen stays put with no signal and the URL has already moved on, which
       reads as a dead tap. Route rendering owns this one wait, so the busy flag
       lives here: past a short grace period the well shows an indeterminate
       brand bar (shell.css .sc-main--busy), and fast local renders never flash
       it. The flag clears on success and on failure alike. */
    let stallTimer = 0;
    main.classList.remove('sc-main--busy');
    stallTimer = window.setTimeout(() => {
      main.classList.add('sc-main--busy');
      main.setAttribute('aria-busy', 'true');
    }, 180);
    let el = null;
    try {
      el = await render(ctx, route.params);
    } catch (err) {
      console.error('[shell] screen render failed:', err);
      el = errorScreen(err);
    } finally {
      window.clearTimeout(stallTimer);
      main.classList.remove('sc-main--busy');
      main.setAttribute('aria-busy', 'false');
    }
    if (seq !== renderSeq) return; /* a newer route won the race */
    /* The profile gate owns the whole page: no footer under a sign-in wall. */
    if (route.name === 'home' && !ctx.profile) el.__scFootHidden = true;

    /* r286 route-transition upgrade: the DOM swap runs inside a View
       Transition whenever the browser offers one and motion is not reduced.
       The snapshot pair cross-fades the OLD screen's real pixels across the
       swap, so a route change reads as one surface gliding into the next
       instead of an empty-well flash followed by an entrance animation.
       Browsers without startViewTransition, and reduced-motion sessions,
       keep the legacy .sc-screen fade+slide untouched - one owner either way. */
    const swapScreens = () => {
      /* r322: bank the depth we are LEAVING before the swap erases it. */
      if (mountedPlaceKey) SC_PLACE_MEMORY.set(mountedPlaceKey, main.scrollTop);
      const prev = main.firstElementChild;
      if (prev && typeof prev.__scCleanup === 'function') prev.__scCleanup();
      /* r203: the footer rides inside the well as the second child, so every
         screen closes with the page furniture at the end of its own scroll
         content. The old split (footer below a height:100% main) left ~106px of
         unreachable document on every route and let a forced window scroll
         survive navigation - the manage plate caught its title clipped under the
         nav by exactly that leftover depth. Player and gate keep hiding the node. */
      main.replaceChildren(el, footer);
      footer.hidden = route.name === 'player' || Boolean(el && el.__scFootHidden);
      /* Sheet mobile showcase lines 569-586: the tab bar lights the stop that
         owns the screen and steps aside where immersion rules - the player and
         the sign-in wall carry no bottom furniture. */
      const activeStop = { home: 'home', search: 'search', mylist: 'mylist', settings: 'settings' }[route.name] || '';
      for (const item of tabbar.querySelectorAll('.sc-tabbar__item')) {
        if (item.dataset.route === activeStop) item.setAttribute('aria-current', 'page');
        else item.removeAttribute('aria-current');
      }
      tabbar.hidden = route.name === 'player' || (route.name === 'home' && !ctx.profile);
      /* r322: a RETURN to a screen you left restores your depth (Netflix
         place-holding); a first visit or a different profile starts at its top. */
      const placeKey = `${route.name}|${ctx.profile ? ctx.profile.id : 'anon'}`;
      const wantDepth = SC_PLACE_MEMORY.has(placeKey) ? SC_PLACE_MEMORY.get(placeKey) : 0;
      main.scrollTop = wantDepth;
      mountedPlaceKey = placeKey;
      /* Honest gap: rails arrive a beat after the swap, so the well can be too
         short to hold the remembered depth and the assignment clamps to 0. The
         router owns the depth, so it re-applies once - only while the well still
         sits at its top, which means "clamped, not scrolled". */
      if (wantDepth > 0 && main.scrollTop < wantDepth) {
        setTimeout(() => {
          if (main.scrollTop === 0) main.scrollTop = wantDepth;
        }, 420);
      }
      /* The ring follows the last focused node; a route swap unmounts it, and a
       ring left pointing at a disconnected element hovers over the chrome. */
      const focusedEl = focused();
      if (focusedEl && !focusedEl.isConnected) ringTo(null);
      /* r310 mount-focus owner: screens declare el.__scMountFocus on the node
         built before mount (the gate uses it for its starter-picker law). A bare
         requestAnimationFrame focus in the screen races startViewTransition -
         the update callback mounts a frame late and focus() hit a detached node.
         Focusing here lands after replaceChildren under every door: plain,
         reduced-motion and view-transition alike. One owner for when focus may
         land; the screen keeps saying WHAT to focus. */
      if (el && el.__scMountFocus && el.__scMountFocus.isConnected) {
        el.__scMountFocus.focus({ preventScroll: true });
      }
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
    };
    if (typeof document.startViewTransition === 'function' && !motion.reducedMotion()) {
      window.__scVtCount = (window.__scVtCount || 0) + 1;
      document.documentElement.classList.add('sc-vt');
      const vt = document.startViewTransition(swapScreens);
      const clearVt = () => document.documentElement.classList.remove('sc-vt');
      if (vt.finished && typeof vt.finished.then === 'function') vt.finished.then(clearVt, clearVt);
      else clearVt();
    } else {
      swapScreens();
    }
  }

  window.addEventListener('hashchange', renderRoute);

  /* The settings screen and the hub-port cold-hub re-probe both announce through
     sc-hub-status. The badge follows, and any present-flip re-renders the home
     shelf in place: a late OFF->ON correction replaces the fixture rows the cold
     window forced on screen, and an ON->OFF switch says so the same way instead
     of letting hub rails outlive their source until the next navigation. */
  let hubWasPresent = false;
  document.addEventListener('sc-hub-status', (e) => {
    hubSource.invalidate();
    if (!e.detail) return;
    const nowPresent = !!e.detail.present;
    const flipped = nowPresent !== hubWasPresent;
    hubWasPresent = nowPresent;
    if (flipped && location.hash.startsWith('#/home')) renderRoute();
  });
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(applyScale, 80);
  });
  applyScale();
  /* Settings flips text size mid-session; repaint --s the moment it lands
     instead of waiting for a reload or a resize event. */
  ts.onChange(applyScale);

  /* Wave 17 (Netflix layout): the bar starts transparent over the hero art
     and fades to solid once the page scrolls - the one scroll behaviour the
     Netflix bar owns. The well is .sc-main (the one vertical scroller). */
  const syncNavSolid = () => {
    const solid = main.scrollTop > 24;
    nav.classList.toggle('sc-nav--solid', solid);
  };
  main.addEventListener('scroll', syncNavSolid, { passive: true });
  syncNavSolid();

  /* r300: theme persistence at boot. prefs.themePack is the single owner of
     "which pack was chosen"; this is the one place that turns it into paint.
     A saved pack that now throws (removed from PACKS) or fails validation falls
     back to DEFAULT_PACK rather than leaving the shell unstyled - the old
     line repainted DEFAULT_PACK every boot and silently discarded the choice. */
  const savedPack = ctx.prefs.themePack || DEFAULT_PACK;
  let packApplied = null;
  for (const candidateId of savedPack === DEFAULT_PACK ? [DEFAULT_PACK] : [savedPack, DEFAULT_PACK]) {
    try {
      const res = await theme.apply(candidateId);
      if (res && res.ok) {
        packApplied = candidateId;
        break;
      }
    } catch (err) {
      console.warn('[shell] pack failed to load:', candidateId, err);
    }
  }
  ctx.currentPack = packApplied || DEFAULT_PACK;

  /* r165: the hub badge retired with the bell (sheet screen 02 right cluster
     is search/gear/avatar only); the probe still seeds the presence flag so a
     cold-start OFF->ON flip re-renders the shelf once the hub answers. */
  hub.probe().then((status) => {
    hubWasPresent = !!status.present;
  });

  /* Profile persistence: the shelf survives a reload only for the profile the
     user picked. The stored id is re-resolved against the source, so a removed
     or renamed profile falls back to the gate instead of a ghost shelf.
     r263: this block also owns the single-profile law - "who do we boot as" is
     one decision with one owner, and it must land BEFORE the first renderRoute,
     because syncNav reads ctx.profile at the top of every render (the gate-click
     flow re-renders through a hashchange, but an auto-enter never navigates).
     The law itself borrows dx.bi's starter picker (CHANGELOG: "with one viewer
     the picker never shows at start"): a household of one meets the shelf, not
     a wall holding a single tile. Zero profiles still means the gate - its Add
     tile is the way out of an empty house. */
  const storedProfileId = (() => {
    try { return localStorage.getItem('scenix.profile'); } catch { return null; }
  })();
  try {
    const profiles = await source.getProfiles();
    const match = storedProfileId ? profiles.find((p) => p.id === storedProfileId) : null;
    if (match) {
      ctx.profile = match;
    } else {
      if (storedProfileId) localStorage.removeItem('scenix.profile');
      if (profiles.length === 1) {
        const sole = profiles[0];
        ctx.profile = sole;
        try { localStorage.setItem('scenix.profile', sole.id); } catch { /* private mode: session-only */ }
        ctx.toast('Profile loaded', `Showing only ${sole.name}'s shelf.`, 'match');
      }
    }
  } catch {
    localStorage.removeItem('scenix.profile');
  }

  /* r281: the starter doors arrange themselves once, in parallel with the
     first paint. dx.bi's laws live in starter-addons.js (pure plan/arrange,
     handled memory, SETUP marker, busy guard); this block only supplies the
     environment facts and says the result out loud when something changed.
     A toast raised before the curtain retires queues behind the plate like
     every other offer; probes that refuse stay unhandled and retry next
     start, so offline today never means dropped forever. */
  const starterArranger = createStarterArranger({
    enabled: () => ctx.prefs.communityAddons !== false,
    readDoors: readDirect,
    saveDoors: saveDirect,
    probe: probeManifest,
    storage: {
      get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
      set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode: session-only */ } },
    },
    now: () => Date.now(),
    /* r281 measured: paintDirect reads storage only at render time, so a save
       landing behind an open addons screen painted zero rows until the next
       visit. Repaint the shelf once the arrangement leaves storage settled -
       only when that shelf is the one on screen. */
    onChange: () => { if (location.hash.indexOf('#/addons') === 0) renderRoute(); },
  });
  starterArranger.arrangeOnce().then((res) => {
    noteBoot(`starter:${res.outcome}`, { added: res.added.length, failed: res.failed.length });
    speakStarterOutcome(ctx, res);
  }).catch((err) => {
    noteBoot('starter:error', { msg: String((err && err.message) || err) });
  });

  await renderRoute();

  /* r179 law kept, r280 extended: the parse-time splash closes once the first
     themed route sits in the DOM AND the minimum dwell has passed; a skip press
     collapses both waits (motion.js still owns the reduced-motion flag). */
  bootCurtain.retire();

  /* Proof-eval handle: webshot eval steps reach the container and the motion
     module through this one object; the r280 bootLog rides inside it so the
     window still carries exactly one surface we expose. */
  window.__scenix = { ctx, motion, registry, theme, hub, addon, lock, bootLog, starterArranger, speakStarter: (res) => speakStarterOutcome(ctx, res) };
}

boot();
