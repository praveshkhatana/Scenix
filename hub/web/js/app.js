/**
 * js/app.js — boot, the profile gate, and the screen router.
 *
 * Three rules hold this file together:
 *   · The hub decides what exists. Nothing here names a row, a title, or a piece of content.
 *   · One screen is mounted into #stage at a time. Modals, keypads and menus go into #layer, so they are
 *     always above the screen and always torn down with it.
 *   · Every screen module is loaded lazily. A TV with a real low-memory killer should not parse the
 *     settings page to draw the home page, and a route whose module fails must not take the page down.
 */

import { api, setApiBase } from '/ui/js/api.js';
import { hubBuild, buildLabel } from '/ui/js/build.js';
import { el, byId, clear, layer, toast, prefersReducedMotion } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { initInput, pushHandler, popHandler, setDigitSink,
  setTypingTarget, currentTypingTarget } from '/ui/js/input.js';
import { load as loadTheme, refreshSharedTheme, selectAppearanceProfile, tokens, token, px } from '/ui/js/theme.js';
import { initVideo, stopPreview } from '/ui/js/video.js';
import * as state from '/ui/js/state.js';
import { icon } from '/ui/js/icons.js';
import { entryField } from '/ui/js/keyboard.js';
import { initials } from '/ui/js/format.js';
import { paintAvatar } from '/ui/js/avatars.js';
import { wireStrip } from '/ui/js/strips.js';
import { forgetGallerySession, initImmichIdle } from '/ui/js/immich.js';
import { DESTINATIONS, initRail, railHideDestination, railSetActive,
  railSetSections, railSetVisible } from '/ui/js/nav-rail.js';
import { PLAY_WAIT_MS, createPlayWaitCover } from '/ui/js/play-wait.js';
import { hubFailureSentence } from '/ui/js/hub-failure.js';

/* Screens are plugins too: the route table is the only place that knows a screen exists. */
const SCREENS = {
  home:     () => import('/ui/js/screens/home.js'),
  detail:   () => import('/ui/js/screens/detail.js'),
  play:     () => import('/ui/js/screens/player.js'),
  search:   () => import('/ui/js/screens/search.js'),
  browse:   () => import('/ui/js/screens/browse.js'),
  games:    () => import('/ui/js/screens/games.js'),
  list:     () => import('/ui/js/screens/list.js'),
  party:    () => import('/ui/js/screens/party.js'),
  settings: () => import('/ui/js/screens/settings.js'),
  profiles: () => import('/ui/js/screens/profiles.js'),
  channels: () => import('/ui/js/screens/channels.js'),
  gallery:  () => import('/ui/js/screens/gallery.js'),
  tube:     () => import('/ui/js/screens/tube.js'),
  categories: () => import('/ui/js/screens/categories.js'),
  add:      () => import('/ui/js/screens/add.js'),
  manage:   () => import('/ui/js/screens/manage.js'),
};

/*
 * Choosing who is watching is one family: the row of faces, making a person, looking after the people there
 * already are. All three sit *before* the catalogue, so none of them carries the menu bar — a tab to a home
 * page nobody has entered yet is a promise the screen cannot keep — and none of them needs a viewer picked in
 * advance, which is the whole point of the row. BACK unwinds the route stack, so leaving Add goes back to
 * whichever screen asked for it: the picker, or Settings.
 */
const GATE_SCREENS = ['profiles', 'add', 'manage'];

const stage = () => byId('stage');
const bootEl = () => byId('boot');

/**
 * A TV has no devtools. Anything that escapes the try/catch of a screen lands in the page title (and in a
 * toast when the page is up), so a field problem is readable from the launcher or a screenshot.
 */
function surfaceError(where, err) {
  const msg = String((err && err.message) || err || 'unknown error');
  console.error(`[scenix] ${where}`, err);
  document.title = `Scenix — ${where}: ${msg}`;
  try { toast(`${where}: ${msg}`); } catch (e) { /* the layer may not exist yet */ }
}
window.addEventListener('unhandledrejection', (e) => surfaceError('unexpected', e.reason));

let nav = null;
let navStrip = null;   // the phone bar's scroll state, so CSS knows what is clipped (js/strips.js)
let navProfileObserver = null;
let mounted = null;          // the screen node currently in #stage
let routeStack = [];         // the routes we have pushed, so BACK can unwind them
let renderToken = 0;         // a slow screen module must not overwrite a newer route
let pendingBack = null;      // an in-app BACK walking the browser's history; hashchange lands it
let modals = [];             // { node, onClose } stacked in #layer
let pendingZapRoute = null;

/* ------------------------------------------------------------------ context */

/** Everything a screen is allowed to ask the shell for. Screens never touch #layer themselves. */
const ctx = {
  get profile() { return state.session.profile; },
  manifest() { return state.session.manifest; },
  /** Tell the bar that what the hub can fill has changed (Home just loaded its shelves). */
  syncNav() { syncSectionTabs(); },
  navigate,
  back,
  route: () => routeStack[routeStack.length - 1] || { name: 'home' },
  /** Put the ring back where it stood the last time this screen was left. Screens whose content
   *  arrives after mount call this once the rows exist; returns whether anything was restored. */
  restoreRing() {
    const t = findReturn(mounted, ctx.route());
    if (!t) return false;
    focus.focusDefault(t);
    return true;
  },
  toast,
  px,
  token,
  open(item, opts) {
    if (!item || !item.identity) return;
    // A surface that asks for the trailer is not asking for a different page, it is asking this one to
    // arrive already playing the clip, which the title page can do and a tile cannot.
    const q = opts && opts.trailer ? new URLSearchParams({ trailer: '1' }) : null;
    navigate('detail', item.identity, q);
  },
  play(item, opts) {
    if (!item || !item.identity) return;
    if (item.type === 'channel' || item.live) state.session.zapping = item.identity;
    // Carry the name with the identity: the player can draw its top line before the hub has answered,
    // and a live channel that fails still says which channel it was.
    state.session.pendingPlay = Object.assign({
      identity: item.identity, type: item.type, title: item.title,
      subtitle: (item.live && item.live.now) || item.tagline || '',
      logo: item.logo || '', poster: item.poster || '', backdrop: item.backdrop || '',
      maturity: item.maturity || '', minAge: item.minAge || 0,
      advisories: Array.isArray(item.advisories) ? item.advisories : [],
      // The maturity badge and its chips render only on evidence; carry the flag so the hand-off keeps it.
      ratingEvidence: !!item.ratingEvidence,
    }, opts || {});
    navigate('play', item.identity);
  },
  /** Use the viewer's full zap order, including when a direct link has no Home shelf. */
  async zap(delta) {
    const route = ctx.route();
    const profileId = state.session.profile?.id;
    if (!profileId || route.name !== 'play' || pendingZapRoute === route) return;
    pendingZapRoute = route;
    let wall;
    try {
      wall = await api.liveChannels(profileId);
    } catch (e) {
      if (ctx.route() === route) toast('Could not load your Live TV lineup');
      return;
    } finally {
      if (pendingZapRoute === route) pendingZapRoute = null;
    }
    if (ctx.route() !== route || state.session.profile?.id !== profileId) return;
    const items = wall.channels || [];
    if (!items.length) { toast('No other channels in your lineup'); return; }
    const at = items.findIndex((channel) => channel.identity === route.arg);
    const step = delta < 0 ? -1 : 1;
    const index = at < 0 ? (step < 0 ? items.length - 1 : 0) : (at + step + items.length) % items.length;
    const next = items[index];
    if (next.identity === route.arg) { toast('No other channels in your lineup'); return; }
    ctx.play({ identity: next.identity, type: 'channel', live: true,
      title: next.name, logo: next.logo }, { number: next.number });
  },
  list(item, requested) {
    if (!item) return;
    const profile = state.session.profile?.id;
    const name = state.listName(item.identity);
    const paint = () => {
      const on = state.inMyList(item.identity);
      const label = state.listActionLabel(item.identity, on);
      document.querySelectorAll(`.card[data-identity="${cssEscape(item.identity)}"] .exp [data-act="list"]`).forEach((button) => {
        button.setAttribute('aria-label', label);
        button.title = label;
        button.replaceChildren(icon(on ? 'check' : 'plus'));
      });
    };
    const saved = state.toggleMyList(item.identity, requested);
    paint();
    return saved.then((on) => {
      if (state.session.profile?.id === profile) toast(on ? `Added to ${name}` : `Removed from ${name}`);
      return on;
    }, () => {
      if (state.session.profile?.id === profile) {
        paint();
        toast(`${name} could not be updated. Try again.`);
      }
      return null;
    });
  },
  cardActions,
  mountModal,
  closeModals,
  askPin,
  /** Ask for a new PIN rather than checking one: resolves the digits, or null when the viewer backs out. */
  enterPin: (profile, reason = 'Choose a PIN', length = {}) => askPin(profile, {
    reason, mode: 'set', ...length,
  }),
  /** The household Settings PIN is deliberately independent of profile-theme PIN length: the hub accepts 4–8 digits. */
  enterSettingsPin: (reason = 'Enter the household Settings PIN') => askPin(
    { name: 'Settings PIN' }, { reason, mode: 'set', minLength: 4, maxLength: 8 },
  ),
  enterText: (opts) => askText(opts),
  setProfile,
  switchProfile,
  reload() { const r = routeStack[routeStack.length - 1]; if (r) mount(r, false); },
};

function cssEscape(s) {
  return (window.CSS && CSS.escape) ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&');
}

/* ------------------------------------------------------------------ routing */

function parseHash() {
  const raw = String(location.hash || '').replace(/^#\/?/, '');
  // A native Detail page hands Play an episode window as `#/play/<id>?season=1&episode=4`.
  // The query belongs to the route, not to the identity, so it is split before the path.
  const q = raw.indexOf('?');
  const path = q >= 0 ? raw.slice(0, q) : raw;
  const query = new URLSearchParams(q >= 0 ? raw.slice(q + 1) : '');
  const bits = path.split('/');
  const name = bits[0] || 'home';
  const arg = bits.length > 1 ? decodeURIComponent(bits.slice(1).join('/')) : null;
  return SCREENS[name] ? { name, arg, query } : { name: 'home', arg: null, query };
}

function hashFor(route) {
  /* The episode window a native Detail page hands over lives in the route's query, so the hash has to carry
     it or a reload puts the viewer back at the start of the series. */
  const q = route.query ? (route.query.toString ? route.query.toString() : String(route.query)) : '';
  return `#/${route.name}${route.arg != null ? `/${encodeURIComponent(route.arg)}` : ''}${q ? `?${q}` : ''}`;
}

function navigate(name, arg, query) {
  const route = { name, arg: arg == null ? null : arg, query: query || null };
  const top = routeStack[routeStack.length - 1];
  /* Compare the whole hash, not just name+arg: reaching the same screen with a different query — a new
     episode window, a filtered list — is a different place. Calling it "the same" skipped the push, so
     the hash kept the stale address and a reload or BACK landed somewhere the viewer never went. */
  if (top && hashFor(route) === hashFor(top)) return mount(route, false);
  routeStack.push(route);
  const want = hashFor(route);
  // The hash is a record of where we are, not the thing that moves us: hashchange ignores a route that
  // is already on top of the stack, so the mount has to be called here. It is returned so a caller can
  // wait for the new screen to exist — the profile switch measures the nav chip it is flying towards.
  if (location.hash !== want) location.hash = want;
  return mount(route, false);
}

function back() {
  // A modal or keypad owns BACK before the router does.
  if (modals.length) { closeTopModal(); return; }
  if (routeStack.length > 1) {
    routeStack.pop();
    const prev = routeStack[routeStack.length - 1];
    const want = hashFor(prev);
    if (location.hash === want) { mount(prev, false); return; }
    /* Step out through the browser's own history instead of writing a new address over the top of the
       old one. Writing pushed a second entry for the same place, so the browser's BACK landed on a screen
       the app had already left and the two ways out fought each other; walking history makes an in-app
       BACK and the browser's BACK travel the same road. The hashchange listener below lands the swap when
       the address arrives, and the guard beneath covers an entry that turns out not to be this route, so
       BACK can never do nothing. */
    const ticket = { route: prev, want };
    pendingBack = ticket;
    history.go(-1);
    setTimeout(() => {
      if (pendingBack !== ticket) return;
      pendingBack = null;
      if (location.hash !== want) location.hash = want;
      mount(prev, false);
    }, 300);
    return;
  }
  if (['play', 'detail', 'settings', 'gallery'].includes(routeStack[0]?.name)) {
    routeStack.pop();
    navigate('home');
    return;
  }
  // At the root: in a native shell BACK is the remote's way out of the app, and the shell has already
  // exhausted web.canGoBack() before it hands us the key.
  const s = state.shell();
  if (s && typeof s.exit === 'function') { try { s.exit(); return; } catch (e) { /* ignore */ } }
  toast('Press BACK again to leave Scenix');
}

window.addEventListener('hashchange', () => {
  const r = parseHash();
  /* The address an in-app BACK is walking towards. The stack already stepped down when BACK was pressed,
     so the rules below would read this arrival as a route already on top and ignore it; the swap is
     landed here instead. An arrival that is not that address clears the pending step and lets the rules
     below steer from wherever the browser actually landed. */
  if (pendingBack) {
    const ticket = pendingBack;
    pendingBack = null;
    if (r.name === ticket.route.name && r.arg === ticket.route.arg && hashFor(r) === ticket.want) {
      mount(r, false);
      return;
    }
  }
  const top = routeStack[routeStack.length - 1];
  if (top && top.name === r.name && top.arg === r.arg) return;
  const under = routeStack[routeStack.length - 2];
  if (under && under.name === r.name && under.arg === r.arg) routeStack.pop();
  else routeStack.push(r);
  mount(r, false);
});

/* ------------------------------------------------------------------ play-route wait cover */
/* The cover's whole logic lives in js/play-wait.js (and its behaviour is pinned by
 * hub/test/play-wait.mjs); the router only owns WHEN it appears: mount() arms a timer per play render
 * and every exit path retires what the winning render no longer needs. */
const playCover = createPlayWaitCover({
  el,
  stage: () => stage(),
  markWatching: () => document.body.classList.add('watching'),
  getNav: () => nav,
  setRailVisible: railSetVisible,
});

async function mount(route, _pushed) {
  if (route.name === 'play' && route.query) {
    const season = Number(route.query.get('season')) || 0;
    const episode = Number(route.query.get('episode')) || 0;
    if (season > 0 && episode > 0) {
      const pending = state.session.pendingPlay;
      state.session.pendingPlay = Object.assign({}, pending?.identity === route.arg ? pending : {}, {
        identity: route.arg, type: 'series', season, episode,
      });
    }
  }
  const token = ++renderToken;
  // The cover waits for the threshold before touching the stage: a render that wins the race inside
  // PLAY_WAIT_MS is the healthy hand-over and must not flash a spinner it did not need.
  let settled = false;
  const waitTimer = route.name === 'play'
    ? setTimeout(() => { if (!settled && token === renderToken) playCover.install(token); }, PLAY_WAIT_MS)
    : null;
  if (mounted && mounted.__beforeLeave) {
    await mounted.__beforeLeave();
    if (token !== renderToken) { settled = true; clearTimeout(waitTimer); playCover.retire(renderToken, false); return; }
  }
  closeModals();
  focus.resetScopes();
  if (route.name !== 'home') stopPreview();

  const loader = SCREENS[route.name] || SCREENS.home;
  let node = null;
  try {
    const mod = await loader();
    const built = await mod.screen(ctx, route.arg, route);
    if (built && built.then) node = await built;      // tolerate an async screen
    node = built;
  } catch (e) {
    console.error('[scenix] screen failed', route, e);
    brokenScreens.add(route.name);
    hideNavItem(route.name);
    node = el('div', { class: 'screen' },
      el('div', { class: 'page-head' },
        el('h1', { text: 'This screen did not load' }),
        el('div', { class: 'sub', text: String(e && e.message || e) })),
      el('div', { class: 'bb-btns', style: 'padding: 0 var(--gutter)' },
        el('button', { class: 'btn white big', type: 'button', onclick: () => navigate('home') }, 'Home')));
  }
  settled = true;
  clearTimeout(waitTimer);
  if (token !== renderToken || !node) {               // a newer route already won
    playCover.retire(renderToken, false);
    return;
  }
  playCover.retire(token, true);

  // Write down where the viewer stood on the outgoing screen before it goes away under us.
  captureReturn();

  const s = stage();
  if (mounted && mounted.__dispose) { try { mounted.__dispose(); } catch (e) { /* teardown is best-effort */ } }
  const prev = mounted;
  // A screen that was told to leave mid-transition stays on stage until its exit finishes, un-focusable and
  // out of the pointer path, so the profile grid can fall away while Home arrives behind it.
  const lingering = prev && prev.classList.contains('leaving');
  if (prev && !lingering && prev.parentNode === s) {
    // The route hand-over is one motion, not a cut: the outgoing screen fades over the incoming one
    // instead of being yanked away. It keeps no focus stops (the data-f marks come off immediately), so
    // the ring never lands on a page that is already gone.
    prev.classList.add('exiting');
    prev.querySelectorAll('[data-f]').forEach((n) => { n.removeAttribute('data-f'); n.removeAttribute('tabindex'); });
    setTimeout(() => { if (prev.parentNode === s) s.removeChild(prev); }, 220);
  }
  // The rail's decision is taken before the screen touches the stage, not after it: mounting first
  // and deciding afterwards paints one frame of a full-width page that then jumps sideways when the
  // reserved column arrives. Deciding here means the screen's very first frame already carries its
  // own inset, so rail and page land in a single paint and nothing shifts on load.
  const chromeless = ['play', 'detail', 'settings', 'gallery'].includes(route.name) || GATE_SCREENS.includes(route.name);
  // `utility` and `none` are explicit Home contracts: their composition supplies its own real
  // navigation stops, so leaving the host bar in place would create the duplicate Apple-like
  // header those packs deliberately reject. The contract applies to Home only; every other route
  // retains the durable app bar and its normal browser/remote scope.
  const homeOwnsNavigation = route.name === 'home'
    && (node.dataset.homeNavigation === 'utility' || node.dataset.homeNavigation === 'none');
  const barShows = !(chromeless || homeOwnsNavigation);
  nav.style.display = barShows ? 'flex' : 'none';
  // The rail obeys the bar's own rule: a chromeless screen, or a Home that owns its navigation,
  // stands down both at once, and the reserved column goes back to the page.
  railSetVisible(barShows);
  if (nav.parentNode !== s) s.appendChild(nav);
  s.appendChild(node);
  if (lingering) {
    prev.querySelectorAll('[data-f]').forEach((n) => { n.removeAttribute('data-f'); n.removeAttribute('tabindex'); });
    prev.style.pointerEvents = 'none';
    setTimeout(() => { if (prev.parentNode === s) s.removeChild(prev); }, 700);
  }
  mounted = node;
  wireNavScroll(node);

  setNavActive(route);
  syncSectionTabs();
  // The build mark goes at the foot of Home, where the household actually looks at the interface. Each
  // screen is its own scroll container, so it is appended inside the screen rather than to the stage —
  // a line under the last shelf belongs to whichever pack drew that shelf.
  if (route.name === 'home') {
    const stamp = buildStamp();
    if (stamp && stamp.parentNode !== node) node.appendChild(stamp);
  } else if (stampEl && stampEl.parentNode) {
    stampEl.parentNode.removeChild(stampEl);
  }
  document.body.classList.toggle('watching', route.name === 'play');

  // The menu bar lives beside the screen in #stage. Scoping the ring to the screen alone made the
  // tabs unreachable on a remote, so a chromeless or Home-owned menu keeps its own scope and
  // everything else can walk up into the shared bar. This excludes hidden host controls from the
  // focus graph rather than merely painting them invisible.
  focus.pushScope(chromeless || homeOwnsNavigation ? node : stage());
  let target = focusTargetFor(route);
  // A screen may choose where the ring lands: the profile grid puts it on the last person who watched.
  if (!target && node.__defaultFocus) {
    try { target = node.__defaultFocus(); } catch (e) { /* a screen can be wrong about its own focus */ }
  }
  focus.focusDefault(target);
  mountedRoute = route;
}

/* The ring goes back where the viewer left it, not at the top of the page every time. */
function focusTargetFor(route) {
  if (route.name === 'detail' && route.arg) return stage().querySelector(`.card[data-identity="${cssEscape(route.arg)}"]`);
  if (route.name === 'home') {
    const id = state.focusMemoryFor('home');
    if (id) return stage().querySelector(`.card[data-identity="${cssEscape(id)}"]`);
  }
  // Every other screen gets the same courtesy through return memory: the row or card that held the
  // ring when we left it. The scroll comes free — the focus engine brings the ring's row into view.
  return findReturn(mounted, route);
}

let mountedRoute = null;
const returnKey = (route) => route.name + (route.arg ? ':' + route.arg : '');

/**
 * Record where the viewer was standing on the screen they are leaving. A card is remembered by its
 * identity, a settings-style row by its `ctl` tag, anything else by its place among that screen's
 * focus stops. A screen may add what only it knows — search remembers the word that was typed — and
 * a screen whose content arrives late (the channel list) calls ctx.restoreRing() once it exists.
 */
function captureReturn() {
  if (!mounted || !mountedRoute) return;
  const f = document.activeElement;
  const rec = {};
  if (f && f !== document.body && mounted.contains(f)) {
    const card = f.closest ? f.closest('[data-identity]') : null;
    if (card) rec.identity = card.getAttribute('data-identity');
    else if (f.dataset && f.dataset.ctl) rec.ctl = f.dataset.ctl;
    else {
      const all = [...mounted.querySelectorAll('[data-f]')];
      const i = all.indexOf(f);
      if (i >= 0) rec.nth = i;
    }
  }
  if (typeof mounted.__captureReturn === 'function') {
    try { Object.assign(rec, mounted.__captureReturn() || {}); } catch (e) { /* a screen can be wrong about itself */ }
  }
  if (Object.keys(rec).length) state.rememberReturn(returnKey(mountedRoute), rec);
}

function findReturn(root, route) {
  const mem = state.returnMemoryFor(returnKey(route));
  if (!mem || !root) return null;
  let t = null;
  if (mem.identity != null) t = root.querySelector(`[data-identity="${cssEscape(mem.identity)}"]`);
  if (!t && mem.ctl != null) t = root.querySelector(`[data-ctl="${cssEscape(mem.ctl)}"]`);
  if (!t && Number.isInteger(mem.nth)) t = root.querySelectorAll('[data-f]')[mem.nth] || null;
  return t;
}

/* ----------------------------------------------------------------- chrome */

function buildNav() {
  // `tab` is what lights up when a route is on screen: three of these items all route to `search`, and
  // the bar has to know which of them the viewer is standing on.
  const item = (tab, label, target, arg) => el('button', {
    class: 'nav-item', type: 'button', dataset: { tab, route: target, arg: arg == null ? '' : arg },
    onclick: () => navigate(target, arg),
  }, label);
  // The profile sits immediately after the wordmark, the way a household expects to reach it: one
  // Right from the brand, not a walk past every menu item and a geometry jump into the hero. The whole
  // bar is one horizontal group, so Left/Right never leave it for a card below.
  // One door list, one order: the strip renders js/nav-rail.js's DESTINATIONS, the same list the left
  // rail draws, so the two surfaces cannot disagree about what exists or where it stands. The profile
  // door is the chip and is skipped here; Movies and Series open the browse page, which turns the
  // hub's section row into shelves, and Live TV opens the channel wall itself. syncSectionTabs pulls
  // any door the hub cannot fill from both surfaces.
  const strip = el('div', { class: 'nav-items' },
    el('button', {
      class: 'avatar-chip', type: 'button', 'aria-label': 'Switch profile', title: 'Switch profile',
      onclick: () => navigate('profiles'),
    }, el('span', { class: 'ini' })));
  for (const d of DESTINATIONS) {
    if (d.key === 'profiles') continue;   // the chip is the profile door on every surface
    strip.appendChild(item(d.key, d.label, d.route, d.arg));
  }
  nav = el('nav', { class: 'nav', 'data-nav': 'h', 'aria-label': 'Main navigation' },
    el('button', { class: 'brand', type: 'button', 'aria-label': 'Scenix home', onclick: () => navigate('home') },
      el('span', { class: 'brand-mark' })),
    strip);
  for (const n of nav.querySelectorAll('.nav-item, .brand, .avatar-chip')) focus.focusable(n);
  // On a phone this bar is wider than the screen — ten destinations, five of them visible. js/strips.js
  // reports whether the strip overflows and where its end is: that is what lets the edge fade show up only
  // when something is actually behind it, and what keeps the lit tab from sitting flush against the edge.
  const tabs = nav.querySelector('.nav-items');
  const profile = tabs.querySelector('.avatar-chip');
  navStrip = wireStrip(tabs);
  const dockProfile = () => {
    // Kids gives the avatar a dedicated slot outside its masked horizontal tabs. A phone does the
    // same for a different reason: the bar is a dock under the thumb there, and the profile riding
    // outside the scrolling strip keeps every destination reachable without a hunt and the person
    // one press from the right end of the bar.
    const narrow = window.matchMedia('(max-width: 900px)').matches;
    const docked = document.documentElement.dataset.nav === 'kids' || narrow;
    if (docked && profile.parentNode !== nav) nav.appendChild(profile);
    else if (!docked && profile.parentNode !== tabs) tabs.prepend(profile);
  };
  dockProfile();
  const narrowBar = window.matchMedia('(max-width: 900px)');
  if (narrowBar.addEventListener) narrowBar.addEventListener('change', dockProfile);
  else if (narrowBar.addListener) narrowBar.addListener(dockProfile);
  navProfileObserver?.disconnect();
  navProfileObserver = new MutationObserver(dockProfile);
  navProfileObserver.observe(document.documentElement, {
    attributes: true, attributeFilter: ['data-nav'],
  });
  nav.addEventListener('focusin', (e) => {
    const item = e.target && e.target.closest ? e.target.closest('.nav-item') : null;
    if (item && navStrip) navStrip.reveal(item);
  });
  nav.addEventListener('scroll', () => { /* the screen scrolls, not the bar */ }, { passive: true });
  stage().addEventListener('scroll', (e) => {
    const top = e.target === stage() ? e.target.scrollTop : 0;
    nav.classList.toggle('solid', top > token('anim', 'navFadeAt', 50));
  }, { passive: true });
  return nav;
}

/*
  The build mark at the foot of the page: which hub commit this interface is standing on.
  The household's first question when a screen looks wrong is "am I looking at the newest one", and until
  now that could only be answered from a terminal on the hub box. The page and the hub are two different
  things — a phone can hold an old page while the hub is current — so the mark says which one is stale
  instead of leaving it as a guess. It is one read of a fact the hub already reports.
*/
let stampEl = null;
function buildStamp() {
  if (stampEl) return stampEl;
  stampEl = el('div', { class: 'hub-stamp', 'aria-hidden': 'true' });
  hubBuild().then((s) => {
    const label = buildLabel(s);
    if (!label && stampEl.parentNode) stampEl.parentNode.removeChild(stampEl);
    else if (label) {
      stampEl.textContent = label;
      if (s && s.measuredAt) {
        stampEl.title = `The hub's own build, read ${new Date(s.measuredAt).toLocaleString()}`;
      }
    }
  });
  return stampEl;
}

/* A screen whose module is missing from the bundle has to leave the nav bar: on a remote, a focused item that
   does nothing is a dead key, and a dead key costs the viewer the page they were trying to reach. */
const brokenScreens = new Set();

function hideNavItem(name) {
  if (!nav || name === 'home' || name === 'profiles') return;
  const b = nav.querySelector(`.nav-item[data-tab="${name}"]`);
  if (b) b.remove();
  // A door the bundle cannot draw leaves the rail with the strip; one list, one answer.
  railHideDestination(name);
}

/**
 * The section tabs follow what the hub can actually fill. Movies and Series exist because their row
 * plugins are registered (the manifest is the truth about that); Live TV waits until the hub answers
 * Home with a live wall that has channels in it — until Home has been loaded we cannot know, so the
 * tab stays out of the way rather than opening an empty shelf. A tab the hub cannot fill is a dead key
 * with a label on it, and the remote would spend a press on it every session.
 */
function syncSectionTabs() {
  if (!nav) return;
  const rows = (state.session.manifest && state.session.manifest.rows) || [];
  const hasRow = (id) => rows.some((r) => r.id === id);
  const home = state.session.home;
  const liveFilled = home && Array.isArray(home.rows)
    && home.rows.some((r) => r.id === 'live' && (r.items || []).length);
  // Live TV and Games open onto optional add-ons, so the hub's own answer about what is installed decides
  // them. Until that answer exists, Live TV waits for the proof of a filled live wall on Home, and Games
  // keeps its door open — the same pair of fallbacks the television's bar uses.
  const caps = state.session.caps;
  const on = {
    movies: hasRow('movies'),
    series: hasRow('series'),
    tube: hasRow('scenix-tube-home'),
    live: (caps ? !!caps.live : false) || !!liveFilled,
    games: caps ? caps.games !== false : true,
    gallery: (caps?.immichGallery ?? state.session.manifest?.capabilities?.immichGallery) === true
      && state.session.profile?.kind === 'adult',
  };
  for (const [tab, show] of Object.entries(on)) {
    const b = nav.querySelector(`.nav-item[data-tab="${tab}"]`);
    if (b) b.hidden = !show;
  }
  // Pulling a destination changes what the strip has off its edge, and what the rail may offer.
  if (navStrip) navStrip.refresh();
  railSetSections(on);
}

/* The lit tab is the one the viewer came from, not merely a bar item that shares a route: three of
   them open `search`, and the one under the ring has to stay lit while its shelf is on screen. */
function navTabFor(route) {
  const arg = typeof route.arg === 'string' ? route.arg : '';
  if (route.name === 'search' && arg.startsWith('row:')) {
    const id = arg.slice(4);
    if (['movies', 'series', 'live'].includes(id)) return id;
  }
  if (route.name === 'browse') return arg || 'browse';
  if (route.name === 'channels') return 'live';
  return route.name;
}

function setNavActive(route) {
  if (!nav) return;
  const tab = navTabFor(route);
  for (const n of nav.querySelectorAll('.nav-item')) {
    const active = n.dataset.tab === tab;
    n.classList.toggle('on', active);
    if (active) n.setAttribute('aria-current', 'page');
    else n.removeAttribute('aria-current');
  }
  // The rail lights its row from the same tab key, through the same choke point. The profile door
  // lights here too — the strip never could, because the chip is not a strip item.
  railSetActive(tab);
  // The lit tab is the one fact in the bar the viewer is using to know where they are. If it is off the
  // edge on a phone — which it was, with Settings as the active route at 390 px — bring it into view.
  if (navStrip) { navStrip.refresh(); navStrip.reveal(nav.querySelector('.nav-item.on')); }
  const p = state.session.profile;
  const chip = nav.querySelector('.avatar-chip');
  if (chip && p) {
    // The bar carries the actual face, not initials standing in for it: the switch animation lands a
    // person's tile in this corner, and initials arriving where a face just flew in reads as the face
    // vanishing. Same container shape as the profile tiles (`div.a` + `.ini` fallback), same painter.
    if (chip.dataset.for !== String(p.id)) {
      chip.dataset.for = String(p.id);
      clear(chip);
      const idx = (state.session.profiles || []).findIndex((x) => String(x.id) === String(p.id));
      const face = el('div', { class: 'a' }, el('span', { class: 'ini', text: initials(p.name) }));
      chip.appendChild(face);
      paintAvatar(face, p, idx >= 0 ? idx : 0);
    }
    // Toggle only the kids flag. The owned bar's chip also carries home-owned-profile; replacing the
    // className wholesale dropped that layout class on the first sync and reverted the chip to the
    // floating base style - wrong slot in the bar and a plain disc where the pack wants its own shape.
    chip.classList.toggle('kids', state.isKids(p));
  }
}

/* Scroll state lives on the screen, so the nav listens to whatever is mounted. */
function wireNavScroll(node) {
  node.addEventListener('scroll', () => {
    if (!nav) return;
    nav.classList.toggle('solid', node.scrollTop > token('anim', 'navFadeAt', 50));
  }, { passive: true });
}
export { wireNavScroll };

/* --------------------------------------------------------------- modals */

function mountModal(node, onClose) {
  const wrap = el('div', { class: 'modal' }, node);
  // The remote closes with Back; the mouse and the finger get the same answer where their hands
  // already are — a click on the scrim behind the card, and an X pinned to the corner of the
  // screen. Neither steals focus from the card, and both travel through the same closeTopModal,
  // so every modal in the app answers all three devices identically.
  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeTopModal(); });
  // A card that brings its own cross speaks for itself: adding a second one puts two ways out on one
  // screen and splits the viewer's trust between them. The screen-corner cross is the fallback for
  // cards that bring none.
  if (!node.querySelector('.mclose')) {
    const close = el('button', { class: 'mclose', type: 'button', 'aria-label': 'Close', text: '\u00d7',
      onclick: (e) => { e.stopPropagation(); closeTopModal(); } });
    focus.focusable(close);
    wrap.appendChild(close);
  }
  focus.focusable(wrap);
  layer().appendChild(wrap);
  // input.js keeps a stack of handlers, topmost first, each a plain (event, key) => consumed function.
  const handler = (e, key) => {
    if (key === 'Escape' || key === 'Backspace' || key === 'GoBack' || key === 'BrowserBack' || key === 'Back') {
      closeTopModal();
      return true;
    }
    return false;
  };
  /* Remember who held the ring before the scrim went up: closing has to hand it back, or the ring is
     stranded on a node that is about to leave the DOM and the next arrow press starts over from
     whatever stop happens to be first on the page. */
  const entry = { node: wrap, onClose, handler, opener: focus.getFocus() };
  modals.push(entry);
  /* One ring buffer for the whole session: whether a scrim is up decides which gestures reach the page
     underneath, and headless captures kept landing on states nobody could reconstruct afterwards. Cheap
     enough to keep permanently; each line names the card class and what happened to it. */
  const dbgM = () => ((window.__modals || (window.__modals = [])));
  dbgM().push({ a: 'open', t: Date.now(), c: (node.className || '').toString().split(' ')[0], kids: node.children.length });
  if (dbgM().length > 24) dbgM().shift();
  pushHandler(handler);
  /* Tab walks the dialog's own buttons and never escapes behind the scrim into the page underneath —
     and the wrap-level cross counts as a stop, because it lives outside the card. Every modal gets
     this trap, not only the ones that used to build their own. */
  wrap.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const stops = [...wrap.querySelectorAll('button')];
    if (!stops.length) return;
    const at = stops.indexOf(document.activeElement);
    const next = at < 0 ? (event.shiftKey ? stops.length - 1 : 0)
      : (at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
    event.preventDefault();
    focus.setFocus(stops[next], { scroll: false });
  });
  focus.pushScope(wrap);
  return wrap;
}

function closeTopModal() {
  const entry = modals.pop();
  if (!entry) return;
  popHandler(entry.handler);
  setDigitSink(null);
  focus.popScope();
  // The panel leaves the way it came: the scrim and the sheet fall away over --motion-fast. The stack
  // entry is popped immediately so focus and key handling never wait on the animation; only the node's
  // removal is deferred, and it can no longer take a pointer or a ring while it fades.
  if (entry.node.parentNode) {
    const node = entry.node;
    if (prefersReducedMotion()) {
      node.parentNode.removeChild(node);
    } else {
      node.classList.add('out');
      setTimeout(() => { if (node.parentNode) node.parentNode.removeChild(node); }, 180);
    }
  }
  ((window.__modals || (window.__modals = []))).push({ a: 'close', t: Date.now(), n: modals.length });
  /* Give the ring back to whoever opened the dialog while they can still take it: popScope drops a
     ring that no longer sits under the new scope, and without this the viewer loses their place
     on the screen the dialog was opened over. */
  if (entry.opener && entry.opener.isConnected && focus.isFocusable(entry.opener)) {
    focus.setFocus(entry.opener, { scroll: false });
  }
  if (entry.onClose) entry.onClose();
}

function closeModals() {
  while (modals.length) closeTopModal();
}

function cardActions(item, card, row, toggleList, opener) {
  if (!card.isConnected || modals.length) return;
  const profile = state.session.profile;
  const actions = el('div', { class: 'alist', 'data-nav': 'v' });
  const dialog = el('div', {
    class: 'mbox actions card-action-dialog', role: 'dialog', 'aria-modal': 'true',
    'aria-label': `Options for ${item.title || 'this title'}`,
  }, el('h2', { text: item.title || 'Title options' }), actions);
  function action(label, run) {
    const button = el('button', {
      class: 'li act', type: 'button', tabindex: '0', text: label,
      onclick: () => { closeTopModal(); run(); },
    });
    focus.focusable(button);
    actions.appendChild(button);
  }
  const saved = row?.watchLater?.has(item.identity) ?? state.inMyList(item.identity);
  action(state.listActionLabel(item.identity, saved), () => toggleList(item, !saved));
  if (row?.id === 'continue') {
    action('Remove from Continue Watching', async () => {
      try {
        await api.dismiss({ profile: profile?.id, identity: item.identity });
      } catch (e) {
        toast('Continue Watching could not be updated. Try again.');
        return;
      }
      if (state.session.profile !== profile) return;
      const from = (items) => (items || []).filter((entry) => entry.identity !== item.identity);
      for (const entry of state.session.home?.rows || []) {
        if (entry.id === 'continue') entry.items = from(entry.items);
      }
      row.items = from(row.items);
      if (card.isConnected) {
        const shelf = card.closest('.row');
        const next = card.nextElementSibling || card.previousElementSibling
          || shelf?.nextElementSibling?.querySelector('.card')
          || shelf?.previousElementSibling?.querySelector('.card');
        const ring = focus.getFocus();
        const removedFocus = ring === card || card.contains(ring);
        if (shelf) shelf.__items = from(shelf.__items);
        card.remove();
        if (shelf && !shelf.__items.length) shelf.remove();
        if (removedFocus) focus.focusDefault(next);
      }
      toast('Removed from Continue Watching');
    });
  }
  const cancel = el('button', {
    class: 'btn line cancel', type: 'button', tabindex: '0', text: 'Cancel', onclick: closeTopModal,
  });
  focus.focusable(cancel);
  dialog.appendChild(el('div', { class: 'mfoot' }, cancel));
  opener?.setAttribute('aria-expanded', 'true');
  const wrap = mountModal(dialog, () => {
    opener?.setAttribute('aria-expanded', 'false');
    focus.focusDefault(opener?.isConnected ? opener : card.isConnected ? card : null);
  });
  let pressedInDialog = false;
  let backdropPressed = false;
  wrap.addEventListener('pointerdown', (event) => {
    pressedInDialog = true;
    backdropPressed = event.target === wrap;
  });
  wrap.addEventListener('click', (event) => {
    // Releasing a hold can produce a native click on the sheet that just appeared under the finger.
    if (event.detail && !pressedInDialog) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    pressedInDialog = false;
    if (event.target === wrap && backdropPressed) closeTopModal();
  }, true);
  // The Tab trap this dialog used to carry lives in mountModal now, so every modal — and the wrap-level
  // cross — gets it.
  focus.focusDefault(actions.firstElementChild);
}

/**
 * The PIN pad has two moods. To open a profile it checks the number against the hub, and `state.isLocked`
 * decides whether the pad is worth showing at all — a pad demanding digits nothing can check is a door with no
 * handle. With `mode: 'set'` it instead collects a new number and hands it back to the caller. The length comes
 * from the theme, so a household that wants six digits changes one token. Digits arrive from the on-screen pad,
 * a keyboard, and the remote's number row alike, through input.js's digit sink.
 *
 * The hub checks the number — a PIN is never sent down to the TV, so nothing on this screen could guess it —
 * and an older hub with no unlock endpoint falls back to whatever the record in hand happens to carry. A wrong
 * PIN shakes the pad instead of closing it. Cancel is a real button rather than only the remote's Back key,
 * because this dialog is also reached with a mouse and with a finger.
 */
/**
 * A modal that asks for one line of text - an add-on address, a playlist URL, anything too long to be a
 * number. It draws the same keyboard the search screen uses, so the remote's number row, a real keyboard and
 * the D-pad all feed one buffer, and it takes the typing target from whatever screen opened it and hands it
 * back on close. Cancel answers `null`, which is a different thing from an empty value: the owner either did
 * not want to type anything, or typed nothing yet.
 */
function askText({ title = '', reason = '', placeholder = '', initial = '', action = 'Save', validate = null } = {}) {
  return new Promise((resolve) => {
    const err = el('div', { class: 'err' });
    let answered = false;
    let box;
    const answer = (value) => {
      if (answered) return;
      answered = true;
      closeTopModal();          // this dialog only: the screen it was opened over stays where it was
      resolve(value);
    };

    const submit = () => {
      const v = String(entry.value || '').trim();
      const problem = typeof validate === 'function' ? validate(v) : null;
      if (problem) {
        // Refusing in place keeps the half-typed address on screen: making someone re-enter 40 characters of
        // URL because one character was wrong is how a TV form gets abandoned.
        err.textContent = problem;
        box.classList.remove('shake');
        void box.offsetWidth;
        box.classList.add('shake');
        return;
      }
      answer(v);
    };

    // A URL is the one thing nobody can type on a remote. On a pointer device this is a real input,
    // so paste, selection and Ctrl/Cmd+V work; on the TV it stays the D-pad pad.
    // `onCommit` wires Enter to submit: a real <input> owns its own keys (js/input.js yields real
    // fields to themselves), so without a commit the field swallows Enter and saving means walking
    // the ring down onto the button first.
    const entry = entryField({ glyph: 'globe', placeholder, initial, native: !window.Scenix, onCommit: submit });
    /* The field's Escape used to do nothing but blur it — the router never sees a real input's keys,
       so closing took a second press. Answer from the field itself: one press backs out, like every
       other way out of here. */
    if (entry.input) entry.input.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      answer(null);
    });

    box = el('div', { class: 'mbox text' },
      el('button', {
        class: 'mclose', type: 'button', text: '✕', 'aria-label': 'Cancel', title: 'Cancel',
        onclick: () => answer(null),
      }),
      el('h2', { text: title }),
      reason ? el('p', { text: reason }) : null,
      entry.field,
      // Field, keys, then the actions along the bottom — the same order the PIN pad uses, so a remote that
      // already knows one of these dialogs knows both, and focus walks downward into the keys rather than
      // back up over them.
      entry.kbd, err,
      el('div', { class: 'mfoot' },
        el('button', { class: 'btn line', type: 'button', text: 'Cancel', onclick: () => answer(null) }),
        el('button', { class: 'btn white', type: 'button', text: action, onclick: submit })));
    focus.focusable(box.querySelector('.mclose'));
    for (const b of box.querySelectorAll('.mfoot .btn')) focus.focusable(b);

    const previous = currentTypingTarget();
    setTypingTarget({
      insert: (ch) => entry.insert(ch),
      backspace: () => entry.back(false),
      clear: () => entry.back(true),
      commit: submit,
    });
    mountModal(box, () => {
      setTypingTarget(previous);
      if (!answered) resolve(null);
    });
    focus.setFocus(entry.firstKey(), { scroll: false });
  });
}

function askPin(profile, { reason = 'Enter your PIN', mode = 'verify', minLength = null, maxLength = null } = {}) {
  return new Promise((resolve) => {
    /* Setting pads keep the themed, exact length they have always had: a new number should be the
       household's number, not a guess. Verify pads deliberately do not — hubs store numbers of 1 to
       8 digits and a number written by an older client may be shorter than today's rule — so with no
       explicit bound they open at the full range and wait for OK; a fixed four-dot pad could never
       accept the three-digit PIN it is asked about. The household Settings PIN is the one deliberate
       exception on the setting side: the API contract allows 4–8 digits, so its shared pad shows the
       full range and waits for OK rather than guessing which length an owner meant. */
    const themedLength = Math.max(1, Math.round(Number(token('pin', 'length', 4)) || 4));
    /* null means "use the default". Number(null) is 0, which is finite, so a bare Number.isFinite test
       turned every default askPin into a one-digit pad — the mobile "PIN accepts a single digit" bug. Null and
       non-numbers must fall through to the default; only an explicit bound may narrow the range. */
    const bounded = (value) => value != null && Number.isFinite(Number(value));
    const verifying = mode === 'verify';
    const lower = bounded(minLength) ? Math.max(1, Math.round(Number(minLength))) : (verifying ? 1 : themedLength);
    const upper = bounded(maxLength) ? Math.max(lower, Math.round(Number(maxLength))) : (verifying ? 8 : lower);
    const min = Math.min(lower, 12);
    const max = Math.min(Math.max(min, upper), 12);
    const variableLength = min !== max;
    const expected = String(profile.pin || '');
    let got = '';
    let busy = false;
    const dots = el('div', { class: 'dots' });
    for (let i = 0; i < max; i++) dots.appendChild(el('i'));
    const err = el('div', { class: 'err', role: 'alert', 'aria-live': 'assertive' });
    const pad = el('div', { class: 'p9' });
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'ok'];
    for (const k of keys) {
      const btn = el('button', {
        class: `key${k.length > 1 ? ' sm' : ''}`, type: 'button', text: k === 'clear' ? 'Clear' : k === 'ok' ? 'OK' : k,
        onclick: () => press(k),
      });
      focus.focusable(btn);
      pad.appendChild(btn);
    }
    const cancel = el('button', { class: 'btn line', type: 'button', text: 'Cancel', onclick: () => closeTopModal() });
    focus.focusable(cancel);
    const x = el('button', {
      class: 'mclose', type: 'button', text: '✕', 'aria-label': 'Cancel', title: 'Cancel',
      onclick: () => closeModals(),
    });
    focus.focusable(x);
    const box = el('div', { class: 'mbox pin' }, x,
      el('div', { class: 'pmark' }, el('span', { text: 'Scenix' })),
      el('h2', { text: profile.name || 'PIN' }),
      el('p', { text: reason }),
      dots, pad, err,
      el('div', { class: 'mfoot' }, cancel));
    const draw = () => { for (let i = 0; i < max; i++) dots.children[i].classList.toggle('on', i < got.length); };
    /* The pad answers once, and it has to claim the answer before it closes: `closeModals()` runs this modal's
       own close callback, whose job is to answer "no" when the viewer walked out of the pad without finishing.
       Answered afterwards, that callback fires first and every PIN a viewer types is thrown away on the way
       out — the pad looks like it accepted the number, and nothing is stored. js/app.js `askText` guards the
       same way with `answered`; this pad had the same shape and not the same guard. */
    let answered = false;
    const finish = (ok) => {
      if (answered) return;
      answered = true;
      // Only this pad, not everything under it: a pad opened over a profile's own sheet answers to that sheet,
      // and dismissing the sheet as well would throw away the row the viewer was standing on.
      closeTopModal();
      resolve(mode === 'set' ? (ok ? got : null) : ok);
    };
    function showError(message, clearValue = true) {
      if (clearValue) got = '';
      draw();
      err.textContent = message;
      box.classList.remove('shake');
      void box.offsetWidth;            // the shake is a one-shot animation, so it has to be restarted
      box.classList.add('shake');
      focus.setFocus(pad.querySelector('.key'), { scroll: false });
    }
    function refuse(message) { showError(message, true); }
    function press(k) {
      if (busy) return;
      if (k === 'clear') { got = ''; draw(); err.textContent = ''; return; }
      if (k === 'ok') return check();
      if (got.length >= max) return;
      got += k;
      draw();
      if (!variableLength && got.length === max) check();
    }
    async function check() {
      // Setting a PIN there is nothing to compare against yet: the number only has to be complete.
      if (mode === 'set') {
        if (got.length < min) return showError(variableLength
          ? `Enter ${min} to ${max} digits`
          : `Enter ${min} digits`, false);
        return finish(true);
      }
      if (expected && got === expected) return finish(true);
      if (profile.id) {
        busy = true;
        try {
          const r = await api.unlockProfile(profile.id, got);
          busy = false;
          if (r && (r.unlocked || r.noPin || r.ok)) return finish(true);
          return refuse('That PIN does not match');
        } catch (e) {
          busy = false;
          if (e && (e.status === 401 || e.status === 403)) return refuse('That PIN does not match');
          // No unlock endpoint on this hub: fall back to the record already in front of us.
          if (!expected) return finish(true);
        }
      }
      return refuse('That PIN does not match');
    }
    // input.js routes every digit — keyboard, remote number row, or on-screen pad — to one function.
    setDigitSink(press);
    mountModal(box, () => {
      setDigitSink(null);
      if (answered) return;            // the number was already given; closing the pad must not answer "no" too
      answered = true;
      resolve(false);
    });
    focus.focusDefault(pad.querySelector('.key'));
  });
}

/* ---------------------------------------------------------------- profile */

let pendingAppearance = null;

async function setProfile(p) {
  const selection = {};
  pendingAppearance = selection;
  try {
    await selectAppearanceProfile(p?.id);
    if (pendingAppearance !== selection) return false;
    if (state.session.profile?.id !== p?.id) forgetGallerySession();
    state.setProfile(p);
    // Native Detail opens the shared player in a new WebShell. This local trust mark lets that page
    // skip the same PIN prompt within the session; a browser has no bridge and always asks.
    try {
      if (p && window.Scenix && typeof window.Scenix.markProfileUnlocked === 'function') {
        window.Scenix.markProfileUnlocked(String(p.id));
      }
    } catch (e) { /* older shell */ }
    document.body.classList.toggle('kids', state.isKids(p));
    state.loadMyList();
    setNavActive(ctx.route());
    return true;
  } finally {
    if (pendingAppearance === selection) pendingAppearance = null;
  }
}

/**
 * The profile switch, singled out in our design notes as the one transition in the product that has to be
 * choreographed rather than faded: a route change plus a fade would leave the viewer wondering whether the
 * face they picked actually took.
 *
 * The chosen face is lifted out of the grid as a clone pinned to its exact on-screen box, the grid behind it
 * falls back to 0.9 and fades, Home mounts underneath, and the clone flies to the account chip in the nav
 * bar — the place the same face lives for the rest of the session. Transform and opacity only: moving it
 * with left/top would relayout a 1 GB panel in the middle of a transition, and a relayout there is where a
 * TV drops frames.
 */
/**
 * Lift a node out of the page as a clone pinned to its exact box, so it survives whatever happens to the
 * screen underneath it. Paired with `land`, which flies that clone to another node's box. Two elements
 * crossfading is a page transition; one element travelling between two places is a continuity, and the eye
 * reads the difference immediately.
 */
function lift(node, cls) {
  if (!node || !node.getBoundingClientRect) return null;
  const a = node.getBoundingClientRect();
  if (!a.width || !a.height) return null;
  const ghost = el('div', {
    class: cls,
    style: `left:${a.left}px; top:${a.top}px; width:${a.width}px; height:${a.height}px;`,
  }, node.cloneNode(true));
  layer().appendChild(ghost);
  return { ghost, from: a };
}

function land(pack, target, ms = 800) {
  if (!pack || !pack.ghost) return;
  const b = target && target.getBoundingClientRect ? target.getBoundingClientRect() : null;
  const sc = b && b.width ? b.width / pack.from.width : 0.3;
  const dx = b && b.width ? b.left - pack.from.left : (window.innerWidth * 0.5 - pack.from.left);
  const dy = b && b.width ? b.top - pack.from.top : (60 - pack.from.top);
  requestAnimationFrame(() => {
    pack.ghost.style.transform = `translate(${dx}px, ${dy}px) scale(${sc})`;
    requestAnimationFrame(() => pack.ghost.classList.add('fly'));
  });
  setTimeout(() => { if (pack.ghost.parentNode) pack.ghost.parentNode.removeChild(pack.ghost); }, ms + 140);
}

async function switchProfile(profile, node) {
  if (!profile) return;
  const face = node && node.querySelector ? node.querySelector('.a') : null;
  const wrap = node && node.closest ? node.closest('.pwrap') : null;
  const from = face ? face.getBoundingClientRect() : null;
  let ghost = null;
  if (face && from && from.width > 0) {
    ghost = el('div', {
      class: 'avatar-ghost',
      style: `left:${from.left}px; top:${from.top}px; width:${from.width}px; height:${from.height}px;`,
    }, face.cloneNode(true));
    layer().appendChild(ghost);
  }
  // The wordmark goes the other way from the face: it has been holding the top of the profile screen, and on
  // this beat it steps into the corner of the nav bar, where it lives for the rest of the session. Lifted
  // before Home mounts, because the screen it stands on is about to be torn down.
  const mark = lift(wrap && wrap.querySelector('.pbrand .brand-mark'), 'logo-ghost');
  if (wrap) wrap.classList.add('leaving');
  if (!await setProfile(profile)) {
    mark?.ghost.remove();
    ghost?.remove();
    return;
  }
  // Whatever door led here — a pad answered above, or a face that never needed one — the person is now
  // seated: stamp the grace so an eviction and restore resume them instead of asking again.
  state.markUnlock(profile.id);
  await navigate('home');
  if (mark) land(mark, document.querySelector('.nav .brand .brand-mark'));
  if (!ghost) return;
  const chip = document.querySelector('.avatar-chip');
  const to = chip ? chip.getBoundingClientRect() : null;
  const sc = to && to.width > 0 ? to.width / from.width : 0.18;
  const dx = to && to.width > 0 ? to.left - from.left : (window.innerWidth - from.width * 0.18 - 96);
  const dy = to && to.width > 0 ? to.top - from.top : (48 - from.height * 0.18);
  requestAnimationFrame(() => {
    ghost.style.transform = `translate(${dx}px, ${dy}px) scale(${sc})`;
    requestAnimationFrame(() => ghost.classList.add('fly'));
  });
  setTimeout(() => { if (ghost.parentNode) ghost.parentNode.removeChild(ghost); }, 900);
}

async function unlock(p) {
  if (!p) return false;
  if (state.isLocked(p) && !await askPin(p)) return false;
  const ok = await setProfile(p);
  /* The stamp records that the PIN behind this door was answered, so a tab the phone's OS evicted and
     brought back — landing on whichever address history last held, often the row — resumes the person
     instead of asking again. See the grace note in js/state.js. */
  if (ok) state.markUnlock(p.id);
  return ok;
}
export { unlock };

/* ------------------------------------------------------------- shell keys */

/**
 * The TV shell delivers remote keys two ways: real keydowns from the WebView, and `scenix:key`
 * CustomEvents for the media keys and for BACK after web.canGoBack() is exhausted. Both end up on the
 * same path — a synthesised keydown — so input.js stays the only key router in the product.
 */
function bridgeShellKeys() {
  document.addEventListener('scenix:key', (e) => {
    const detail = (e && e.detail) || {};
    const key = detail.key || detail.code;
    if (!key) return;
    document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

/* ---------------------------------------------------------- hands and rings */

/*
  The drawn ring answers every hand. The remote moves it with the D-pad and a mouse moves it by
  hovering, but a finger does neither: the tap travels on and the ring stays where it was, so the
  press reads as unanswered. Pressing down places the ring on whatever the finger is about to
  activate, and a keyboard tab is copied onto the drawn ring so Tab and the D-pad agree on where
  "here" is. Neither listener steals the event: the click proceeds untouched and the ring only
  follows a hand that is already committed to the press.
*/
let pointerParityWired = false;
function wirePointerParity() {
  if (pointerParityWired) return;
  pointerParityWired = true;
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.button > 0) return;
    const node = e.target && e.target.closest ? e.target.closest('[data-f]') : null;
    // The scrim of a dialog is itself a focus stop; ringing the whole screen for a tap that is
    // about to dismiss the dialog would be noise, so the ring stays on whatever opened it.
    if (!node || (node.classList && node.classList.contains('modal'))) return;
    if (focus.getFocus() !== node) focus.setFocus(node, { scroll: false, source: 'pointer' });
  }, { passive: true });
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    const node = t.closest('[data-f]');
    if (node && focus.getFocus() !== node) focus.setFocus(node, { scroll: false, source: 'key' });
  });
}

/* ------------------------------------------------------------------- boot */

function bootNote(text, retry) {
  const b = bootEl();
  if (!b) return;
  b.classList.remove('gone');
  const note = b.querySelector('.boot-note');
  if (note) note.textContent = text;
  let btn = b.querySelector('.btn');
  if (retry && !btn) {
    btn = el('button', { class: 'btn white big', type: 'button' }, 'Try again');
    focus.focusable(btn);
    b.appendChild(btn);
  }
  if (btn) {
    btn.textContent = 'Try again';
    btn.onclick = () => boot();
    if (!focus.getFocus()) focus.focusDefault(btn);
  }
}

let splashAt = Date.now();

/**
 * The intro is a beat, not a spinner. It holds for `boot.minMs` (theme.json) and the landing screen mounts
 * *underneath* it, so the two crossfade instead of queueing — a hub that answers in 40 ms would otherwise
 * paint the profile grid in a fallback font and re-lay it out when the real face arrives.
 */
async function hideBoot() {
  /* The intro is a beat, not a lock on the page. The landing screen is already mounted underneath, so from
     this moment the splash stops being an input surface: a full-screen layer that swallows the first
     tap/OK for `boot.minMs` reads as a hub that does not answer. */
  const early = bootEl();
  if (early) early.classList.add('clickthrough');
  const min = Number(token('boot', 'minMs', 1500));
  const left = min - (Date.now() - splashAt);
  if (left > 0) await new Promise((r) => setTimeout(r, left));
  const b = bootEl();
  if (!b) return;
  b.classList.add('gone');
  // The wordmark does not disappear and reappear one screen later — it moves. It flies from the centre of the
  // splash to the head of the profile screen while the cards slide in behind it, so the opening is one
  // continuous gesture rather than three separate ones. `booted` is what starts that card entrance: the
  // entrance is timed off the splash, not off the data, because a fast hub must not spoil the beat.
  const mark = lift(b.querySelector('.boot-logo'), 'logo-ghost');
  const seat = document.querySelector('.pwrap .pbrand .brand-mark') || document.querySelector('.nav .brand .brand-mark');
  land(mark, seat);
  document.body.classList.add('booted');
  setTimeout(() => { if (b.parentNode) b.parentNode.removeChild(b); }, 700);
}

let booted = false;

async function syncSharedTheme() {
  if (!booted || pendingAppearance || document.hidden || modals.length || ctx.route().name === 'play') return;
  const active = mounted;
  const canApply = () => !pendingAppearance && active === mounted && !document.hidden
    && !modals.length && ctx.route().name !== 'play';
  if (!await refreshSharedTheme(canApply) || !canApply()) return;
  if (typeof active?.__themeChanged === 'function') active.__themeChanged(tokens().id);
  else ctx.reload();
}

async function boot() {
  // ?api= lets the page be opened from a file, a laptop, or a different box on the network.
  const q = new URLSearchParams(location.search);
  const apiParam = q.get('api');
  if (apiParam) setApiBase(apiParam);

  await loadTheme();
  initVideo();
  buildNav();
  // The rail is built before the first route mounts, so the layout mode and the hidden state are
  // settled while the splash still covers the page and nothing on screen ever shifts.
  initRail({ navigate, nav });
  // Ask now which screens actually exist, rather than finding out when someone presses OK on a dead key.
  // Loading them costs nothing: visiting one screen loads its module anyway.
  for (const name of Object.keys(SCREENS)) {
    if (brokenScreens.has(name)) continue;
    const probe = SCREENS[name]();
    if (probe && probe.catch) probe.catch(() => { brokenScreens.add(name); hideNavItem(name); });
  }
  initInput({
    onBack: () => { back(); return true; },
    onLetterSearch: (ch) => {
      if (ctx.route().name === 'search') return;
      navigate('search', ch);
    },
  });
  bridgeShellKeys();
  wirePointerParity();
  initImmichIdle(ctx, () => !state.shell() && !modals.length && state.session.profile?.kind === 'adult'
    && !['play', 'games', 'detail', ...GATE_SCREENS].includes(ctx.route().name));

  // A renderer restart on the panel re-runs boot() on the same page: make it idempotent.
  if (booted) { ctx.reload(); return; }
  booted = true;
  document.addEventListener('visibilitychange', syncSharedTheme);
  window.setInterval(syncSharedTheme, 30_000);

  try {
    const m = await api.manifest();
    state.session.manifest = m;
    syncSectionTabs();
    // Movies and Series are gated by the manifest just above; Live TV and Games are doors into optional
    // add-ons, so the hub is asked which of them this household has installed. The answer is small and it
    // runs beside the profile fetch rather than in front of it. Until it arrives the Games door stays open —
    // the same rule the television's bar follows — because a tab that leaves is easier to understand than
    // one that never appeared for a household that does have games.
    api.caps().then((c) => {
      state.session.caps = c || null;
      syncSectionTabs();
      // A Home-owned navigation contract does not keep the hidden host bar as a source of truth.
      // Let its mounted semantic controls add/remove the same optional doors after this parallel
      // capability request resolves.
      window.dispatchEvent(new Event('scenix:caps'));
    }).catch(() => { /* no answer: the doors stay as they were painted */ });
    const p = await api.profiles();
    state.setProfiles(p.profiles);
    state.loadMyList();
  } catch (e) {
    console.error('[scenix] hub unreachable', e);
    // One owner for the sentence: a timeout means our timer fired mid-flight (the link may be the slow
    // part), a refused socket means the base address is wrong or down. Composing "is not answering" on top
    // of either blamed a silent hub twice; hubFailureSentence says which fact actually happened.
    bootNote(hubFailureSentence(e), true);
    return;
  }

  const route = parseHash();
  // ?profile=<id> opens a page as a specific person. The launcher and the native shell hand a deep link
  // over with it, and a PIN-gated profile still has to be unlocked. The parameter can ride either place a
  // shared URL keeps one: the page search the launcher writes, or the route's own hash query, which is
  // where every in-app link carries it — honour only one and half of those doors open onto the picker.
  const wanted = q.get('profile') || (route.query && route.query.get('profile'));
  /* A phone browser reloads this page on its own — pull-to-refresh, a tab the OS evicted and brought
     back, the swipe-back gesture landing on the picker entry the gate pushed into history. `setProfile`
     already remembers who chose (localStorage `scenix.profile`); this is where that memory is honoured,
     so a reload resumes the person instead of pushing them back through the row of faces. A profile that
     asks for a PIN is deliberately not restored: the gate stays in front of a locked person — but the
     walk back to the row of faces is not repeated for them either: the pad opens for that person below,
     and one entry finishes the reload. */
  let autoUnlock = null;
  if (!wanted && !state.session.profile) {
    const remembered = state.profileById(state.lastProfileId());
    if (remembered && !state.isLocked(remembered)) await setProfile(remembered);
    /* The PIN behind a pinned person was answered moments ago and the OS evicted the tab since: the
       reload resumes that person without the pad. The row is a staging ground, not a wall to climb
       again — this is the path an evicted tab comes back through. */
    else if (remembered && state.recentlyUnlocked(remembered.id)) await setProfile(remembered);
    else if (remembered) autoUnlock = remembered;
  }
  const gated = route.name === 'home' || GATE_SCREENS.indexOf(route.name) >= 0;
  const needsProfilePicker = gated && !state.session.profile && !wanted;

  // The landing screen mounts *under* the intro rather than after it, so the two crossfade.  This
  // path must finish here after the splash: `route` still names the deep link (usually Home), and
  // falling through to the later no-profile fallback would mount Profiles a second time.
  if (needsProfilePicker) await navigate('profiles');

  await hideBoot();
  if (needsProfilePicker) {
    /* The reload landed on the gate with the person already remembered. Their PIN pad opens over the
       row instead of the viewer having to find the face and type the digits again; a refusal or a
       dismissal leaves the row as it was, and the viewer chooses from it. Once the gate is passed the
       row was only the staging ground for it — step off onto Home, not onto the address the reload
       happened to land on: when that address is the row itself (the gate's own history entry, which an
       evicted tab comes back wearing), falling through re-mounts the row and the answer just given buys
       nothing visible. A throw here must not take the shell down with it either: the row stays, and the
       viewer is told why the pad did not finish. */
    let passed = false;
    try { passed = !!autoUnlock && !!(await unlock(autoUnlock)); }
    catch (e) {
      console.error('[scenix] the pad could not finish', e);
      toast('Could not unlock automatically. Choose the profile to try again.');
    }
    if (!passed) return;
    /* Step off the staging row only when it is in fact what is on top of the stack. */
    const top = routeStack[routeStack.length - 1];
    if (top && top.name === 'profiles') routeStack.pop();
    document.body.classList.toggle('kids', state.isKids(state.session.profile));
    await navigate('home');
    return;
  }

  if (wanted && !state.session.profile) {
    const p = state.profileById(wanted);
    let trusted = false;
    try {
      trusted = !!(p && window.Scenix && typeof window.Scenix.profileUnlocked === 'function'
        && window.Scenix.profileUnlocked(String(p.id)));
    } catch (e) { /* an older shell asks for the PIN */ }
    if (trusted) await setProfile(p);
    else await unlock(p);
  }
  if (!gated && !state.session.profile) {
    // A deep link (a shared detail page, a resume) picks the last profile the household used.
    await unlock(state.profileById(state.lastProfileId()) || state.session.profiles[0]);
  }
  if (!state.session.profile) {
    if (route.name !== 'profiles') navigate('profiles');
    return;
  }
  document.body.classList.toggle('kids', state.isKids(state.session.profile));
  navigate(route.name, route.arg, route.query);
}

boot().catch((e) => {
  console.error('[scenix] boot failed', e);
  bootNote(`Scenix could not start. ${String(e && e.message || e)}`, true);
});
