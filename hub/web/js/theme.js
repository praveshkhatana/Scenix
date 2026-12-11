/**
 * js/theme.js — the brand file drives the interface.
 *
 * app.css carries the tokens as its defaults so the page is styled before any script runs; this module
 * then re-applies them from `/ui/assets/theme.json`, the same file the Android shell reads. A colour, a
 * radius or a poster size is therefore one JSON edit for both clients.
 *
 * Every length is a pixel measured on a 1920x1080 TV. `--s` is the scale factor for the screen we are
 * actually on, so the design does not change between a 720p TV and a 1080p one — only its size does.
 */

import { homeLayout } from '/ui/js/components/screen.js';

const TOKEN_PATH = '/ui/assets/theme.json';

import { applyFlags } from '/ui/js/features.js';
import { apiBase, apiUrl } from '/ui/js/api.js';

let T = {};
let revision = '';
const appliedProperties = new Set();
const themeRequests = new Map();
const savedThemes = new Map();
let appearanceProfile = '';
let householdTheme = null;

/*
 * The browser renderer is deliberately explicit about the curated packs it knows how to draw.  This is
 * not a theme allow-list — a future authored pack can still take the safe generic path — it is a small
 * handshake between the registry gate and the selectors in packs.css.  If a curated asset changes its
 * structural pack without its renderer changing too, `data-web-pack` becomes `generic` rather than
 * quietly claiming the old composition is still present.
 */
export const CURATED_WEB_PACKS = Object.freeze({
  'scenix-dark':    { hero: 'full', rows: 'poster', card: 'overlay', focus: 'ring' },
  'scenix-ember':   { hero: 'split', rows: 'poster', card: 'frame', focus: 'lift' },
  'scenix-apple':   { homeLayout: 'apple', hero: 'full', rows: 'landscape', card: 'below', focus: 'glow', nav: 'pill' },
  'scenix-ps5':     { homeLayout: 'ps5', hero: 'rail', rows: 'landscape', card: 'glass', focus: 'glow', nav: 'ps5' },
  'scenix-kids':    { homeLayout: 'kids', hero: 'full', rows: 'poster', card: 'below', focus: 'glow', nav: 'kids' },
});

/*
 * Platform adapter (Phase 1 of design-contracts/THEME-PLATFORM.md): one theme pack feeds every
 * surface. The television keeps its authored behaviour; the browser derives its interaction profile
 * from the platform it is actually running on. A pack MAY carry a `platforms` block (theme-kit is
 * the SSOT; theme-kit/tools/platform-adapter.mjs validates and compiles it); an absent block
 * inherits the documented defaults below untouched. The platform gate checks that this mirrored
 * table equals the contract, so the runtime can never drift from the SSOT silently.
 *
 * Detection is coarse on purpose: a coarse pointer, or touch with a phone-sized viewport, is a
 * handheld; everything else here is a pointer surface. The 760px breakpoint matches computeScale's.
 */
/* platform-defaults:start */
export const PLATFORM_ADAPTER_DEFAULTS = {
  "web-desktop": { "interaction": "pointer", "nav": "rail", "density": "comfortable" },
  "web-mobile": { "interaction": "touch", "nav": "bottom-bar", "density": "compact" }
};
/* platform-defaults:end */

const MOBILE_VIEWPORT_PX = 760;

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function detectWebPlatform() {
  if (typeof window === 'undefined') return 'web-desktop';
  const coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const touchAtSmallSize = (navigator.maxTouchPoints || 0) > 0 && window.innerWidth <= MOBILE_VIEWPORT_PX;
  return coarse || touchAtSmallSize ? 'web-mobile' : 'web-desktop';
}

/**
 * Resolve the platform this document runs on and its effective configuration: the mirrored default
 * for that platform, refined by the pack's optional `platforms` block. The facts travel as data
 * attributes on <html> — data-platform, data-interaction, data-nav-form, data-density — so styles
 * and screens adapt through one channel. data-nav stays the pack's navigation STYLE, so the
 * platform's navigation FORM gets its own data-nav-form attribute.
 */
export function platformConfig(tokens) {
  const platform = detectWebPlatform();
  const base = PLATFORM_ADAPTER_DEFAULTS[platform] || {};
  const declared = isPlainRecord(tokens && tokens.platforms) ? tokens.platforms[platform] : null;
  const config = { platform, ...base };
  if (isPlainRecord(declared)) {
    for (const key of ['interaction', 'nav', 'density']) {
      if (typeof declared[key] === 'string' && declared[key]) config[key] = declared[key];
    }
  }
  return config;
}

let platformHints = null;

function applyPlatformHints(tokens) {
  const config = platformConfig(tokens);
  platformHints = config;
  root.dataset.platform = config.platform;
  root.dataset.interaction = config.interaction;
  root.dataset.navForm = config.nav;
  root.dataset.density = config.density;
}

export function currentPlatformHints() {
  return platformHints;
}

/* group + key -> the CSS custom property it drives. Lengths are multiplied by --s. */
const COLOR_VARS = {
  bg: '--bg', surface: '--surface', surface2: '--surface2', surface3: '--surface3', line: '--line',
  border: '--border', ink: '--ink', ink1: '--ink1', ink2: '--ink2', ink3: '--ink3',
  brand: '--brand', brandDeep: '--brand-deep', match: '--match', kids: '--kids', kidsDeep: '--kids-deep',
  live: '--live', warn: '--warn', focusRing: '--focus-ring', track: '--track', chipBg: '--chip-bg',
  key: '--key', modalScrim: '--modal-scrim', panelScrim: '--panel-scrim', matBorder: '--mat-border',
  hdInk: '--hd-ink', numeralStroke: '--numeral-stroke',
};
const SPACE_VARS = {
  gutter: '--gutter', gap: '--gap', rowGap: '--row-gap', captionGap: '--caption-gap',
  metaGap: '--meta-gap', navHeight: '--nav-h', billboardHeight: '--billboard-h', navGap: '--nav-gap',
  chipGap: '--chip-gap', buttonGap: '--button-gap', heroBottom: '--hero-bottom', panelPad: '--panel-pad',
};
const TYPE_VARS = {
  brand: '--t-brand', nav: '--t-nav', nmark: '--t-mark', h1: '--t-h1', h2: '--t-h2', h3: '--t-h3',
  sub: '--t-sub', matLine: '--t-mat', button: '--t-button', chip: '--t-chip', rowTitle: '--t-row-title',
  explore: '--t-explore', caption: '--t-caption', meta: '--t-meta', badge: '--t-badge', li: '--t-li',
  liMeta: '--t-li-meta', readout: '--t-readout', searchField: '--t-field', profileName: '--t-profile',
  avatarText: '--t-avatar', key: '--t-key', panelTitle: '--t-panel-title', panelRow: '--t-panel-row',
  panelNote: '--t-panel-note',
};
const RADIUS_VARS = {
  card: '--r-card', badge: '--r-badge', chip: '--r-chip', button: '--r-button', field: '--r-field',
  key: '--r-key', modal: '--r-modal', avatar: '--r-avatar', panel: '--r-panel', heroButton: '--r-hero-button',
};

const root = document.documentElement;
let scale = 1;

/* The television's Settings has a Text size row (100 / 115 / 130 / 150%) that grows type, tiles, gaps
 * and hero together, because a person who needs bigger words also needs bigger targets. The browser
 * shell carries the same choice: it multiplies `--s`, the one scale factor every length is derived
 * from, so a laptop and a TV use the same control. The browser cache follows the selected profile. */
const TEXT_SCALE_KEY = 'scenix.textScale';
const TEXT_SCALE_STEPS = [1, 1.15, 1.3, 1.5];
let selectedTextScale = null;

function appearanceKey(profileId = appearanceProfile) {
  return `${apiBase()}|${profileId}`;
}

export function textScale() {
  if (selectedTextScale !== null) return selectedTextScale;
  let raw = 1;
  try {
    const own = appearanceProfile && localStorage.getItem(`${TEXT_SCALE_KEY}.${appearanceKey()}`);
    raw = Number(own || localStorage.getItem(TEXT_SCALE_KEY)) || 1;
  } catch (e) { /* private mode */ }
  const hit = TEXT_SCALE_STEPS.reduce((best, v) => (Math.abs(v - raw) < Math.abs(best - raw) ? v : best), 1);
  return hit;
}

/** Cache the active profile's acknowledged text scale and re-apply it. */
export function setTextScale(value) {
  const want = Number(value) || 1;
  const hit = TEXT_SCALE_STEPS.reduce((best, v) => (Math.abs(v - want) < Math.abs(best - want) ? v : best), 1);
  selectedTextScale = hit;
  if (appearanceProfile) {
    try { localStorage.setItem(`${TEXT_SCALE_KEY}.${appearanceKey()}`, String(hit)); } catch (e) { /* private mode */ }
  }
  computeScale();
  return hit;
}

function setVar(name, value) {
  root.style.setProperty(name, value);
  appliedProperties.add(name);
}

function cssName(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

/**
 * Eight hex digits mean two different colours depending on which side of the house they were written on:
 * `#AARRGGBB` is ten-percent white to a TV, and opaque cyan to a browser — which is how every border, chip and
 * nav label tinted at once. Both theme files now spell transparency `rgba()`, which each client parses
 * identically, and eight-digit hex is banned from token files by `scripts/check-theme-colours.mjs`.
 *
 * This stays on as a tolerance, not a convention: a value pasted out of an Android studio or a design tool is
 * read the way its author meant it rather than silently repainting the interface. Enforcing the ban with a
 * check that fails costs nothing; enforcing it by letting the page go visibly wrong would re-expose every
 * screen to the original failure. Six digits, three digits and `rgba()` pass straight through.
 */
function cssColor(v) {
  const s = String(v || '').trim();
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{6})$/.exec(s);
  if (!m) return s;
  const a = parseInt(m[1], 16) / 255;
  const r = parseInt(m[2].slice(0, 2), 16);
  const g = parseInt(m[2].slice(2, 4), 16);
  const b = parseInt(m[2].slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
}

function setLen(name, px) { if (px !== undefined && px !== null) setVar(name, `calc(${px}px * var(--s))`); }
function setNum(name, n) { if (n !== undefined && n !== null) setVar(name, String(n)); }

/**
 * The pack is the part of a theme that is not a token: which hero shape, rail shape, card treatment,
 * focus language, motion and detail layout this theme uses. The DOM carries it as data attributes so
 * packs.css can write real layout rules instead of pretending every theme is the same grid repainted.
 */
/**
 * `wallBlobs` is the television's wall: `x,y,r:#RRGGBB:alpha` for each blob of light, every number a
 * percentage of the stage. CSS draws the same field as stacked radial gradients, so the page the browser
 * shows and the page the television shows are lit by the same list of numbers.
 */
function wallImage(raw) {
  const specs = String(raw || '').split(';').map((s) => s.trim()).filter(Boolean);
  const layers = [];
  for (const spec of specs) {
    const bits = spec.split(':');
    const at = (bits[0] || '').split(',').map((n) => Number(n));
    const hex = String(bits[1] || '').trim();
    const alpha = Math.max(0, Math.min(1, Number(bits[2])));
    const m = /^#?([0-9a-fA-F]{6})$/.exec(hex);
    if (at.length < 3 || !at.every(Number.isFinite) || !m || !alpha) continue;
    const rgb = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)).join(', ');
    const r = Math.max(2, Math.min(100, at[2]));
    layers.push(`radial-gradient(${r}% ${r}% at ${at[0]}% ${at[1]}%, rgba(${rgb}, ${alpha}) 0%, rgba(${rgb}, 0) 100%)`);
  }
  return layers.join(', ');
}

function applyPack(layout) {
  const p = T.pack || {};
  const attr = (key, fallback, dataKey = key) => {
    const v = String(p[key] === undefined || p[key] === null ? fallback : p[key]).trim();
    root.setAttribute('data-' + dataKey, v || fallback);
  };
  attr('pack', layout || p.homeLayout || 'classic');
  attr('hero', 'split');
  attr('heroAlign', 'left');
  attr('rows', 'poster');
  attr('card', 'overlay');
  attr('focus', 'ring');
  attr('motion', 'rise');
  attr('detail', 'backdrop');
  attr('nav', 'classic');
  attr('stage', 'off');
  const home = homeLayout(p);
  root.dataset.homeLayout = home.layout;
  root.dataset.homeHero = home.hero;
  root.dataset.homeRails = home.rails;
  root.dataset.homeNavigation = home.navigation;
  /*
   * The wall packs — Liquid Glass, Kids — are not a colour with cards on top of it. The television paints a
   * slow field of soft light behind the whole page, and the token file carries that field as a list of
   * blobs: `x,y:hex:alpha`. Without it the browser shows a flat rectangle where the television shows a room,
   * which is most of why one pack looked like two different products.
   */
  const wall = wallImage(p.wallBlobs);
  if (wall) {
    root.setAttribute('data-wall', 'pack');
    setVar('--wall', wall);
    setNum('--wall-grain', Math.max(0, Math.min(6, Number(p.wallGrain) || 0)) / 100);
  } else {
    root.removeAttribute('data-wall');
    root.style.removeProperty('--wall');
    root.style.removeProperty('--wall-grain');
  }
  const id = String(T.id || 'scenix-dark');
  const signature = CURATED_WEB_PACKS[id];
  const verified = !!signature && Object.entries(signature).every(([key, value]) => p[key] === value);
  root.setAttribute('data-theme', id);
  root.setAttribute('data-web-pack', verified ? 'curated' : 'generic');
  setVar('--focus-color',
    p.focusColor ? cssColor(p.focusColor) : 'var(--focus-ring)');

  // Theme contracts expose more than the shared base set (Glass' wall, Kids' focus band, the console
  // rail).  Publish every portable token under a namespace so a renderer can use it without adding a
  // hard-coded parallel palette.  The named variables above remain the backwards-compatible base API.
  const lengthKey = /(?:height|width|bottom|top|pad|gap|inset|size|radius)$/i;
  for (const [key, value] of Object.entries(p)) {
    const name = `--pack-${cssName(key)}`;
    if (typeof value === 'number' && lengthKey.test(key)) setLen(name, value);
    else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') setVar(name, String(value));
  }
  /* Which facts a surface must carry is resolved here, once per pack, and mirrored onto the document:
     a pack that says nothing about a feature keeps it, and the harness can read `data-fx-*` to prove that
     anything missing was switched off on purpose. See js/features.js. */
  applyFlags(root);
}

/**
 * Ink on a filled brand surface, the way the television computes it (Theme.kt: onBrand =
 * black when luminance(brand) > 0.55, white otherwise). The web used to carry a static
 * --on-brand, which was only right for the Apple pack: under a red brand the white
 * knob/check would have been painted in the page's own dark. Mirroring the one formula
 * keeps filled brand surfaces readable in every curated pack without a second value.
 */
function colorLuminance(value) {
  let rgb = null;
  const hex = /^#([0-9a-f]{6,8})$/i.exec(String(value || '').trim());
  if (hex) {
    const rgbHex = hex[1].slice(-6);
    const n = parseInt(rgbHex, 16);
    rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  } else {
    const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(String(value || '').trim());
    if (rgba) rgb = [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])];
  }
  if (!rgb) return 0;
  const linear = (channel) => {
    const v = Math.max(0, Math.min(1, channel / 255));
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

function applyTokens() {
  const c = T.colors || {};
  for (const [k, v] of Object.entries(COLOR_VARS)) if (c[k]) setVar(v, cssColor(c[k]));
  if (c.brand) setVar('--on-brand', colorLuminance(c.brand) > 0.55 ? '#000000' : '#ffffff');
  for (const [key, value] of Object.entries(c)) {
    if (typeof value === 'string') setVar(`--theme-color-${cssName(key)}`, cssColor(value));
  }

  /* The browser's own chrome has to take this pack's canvas. A phone shades its status bar over the top of
     the page and tints its URL bar with whatever `theme-color` says; a value baked into index.html is one
     colour for five packs, so scenix-kids painted a yellow page under a black bar and the console rail
     painted #020814 under one. The static value in the document is only the starting point now, before the
     tokens have been fetched. */
  const setMeta = (name, value) => {
    let meta = document.querySelector(`meta[name="${name}"]`);
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', name);
      (document.head || document.documentElement).appendChild(meta);
    }
    meta.setAttribute('content', value);
  };
  if (typeof c.bg === 'string') {
    setMeta('theme-color', cssColor(c.bg));
    // And the scheme the document announces: scenix-kids is a light pack — #FBD364 under near-black ink —
    // and a page that declares itself `dark` gets dark form controls and white status-bar text over it.
    setMeta('color-scheme', colorLuminance(c.bg) > 0.5 ? 'light' : 'dark');
  }

  const sp = T.spacing || {};
  for (const [k, v] of Object.entries(SPACE_VARS)) setLen(v, sp[k]);
  for (const [key, value] of Object.entries(sp)) setLen(`--theme-space-${cssName(key)}`, value);

  const ty = T.type || {};
  for (const [k, v] of Object.entries(TYPE_VARS)) setLen(v, ty[k]);
  for (const [key, value] of Object.entries(ty)) setLen(`--theme-type-${cssName(key)}`, value);
  setLen('--modal-w', ty.modalWidth);
  setLen('--key-w', ty.keyWidth);
  setLen('--key-h', ty.keyHeight);
  setLen('--avatar', ty.avatar);

  const r = T.radii || {};
  for (const [k, v] of Object.entries(RADIUS_VARS)) setLen(v, r[k]);
  for (const [key, value] of Object.entries(r)) setLen(`--theme-radius-${cssName(key)}`, value);

  const f = T.focus || {};
  setLen('--ring-w', f.ringWidth);
  setNum('--focus-scale', f.scale);
  setNum('--focus-ms', f.durationMs !== undefined ? `${f.durationMs}ms` : undefined);
  for (const [key, value] of Object.entries(f)) {
    if (typeof value === 'string') setVar(`--theme-focus-${cssName(key)}`, cssColor(value));
    else if (typeof value === 'number') setVar(`--theme-focus-${cssName(key)}`, String(value));
  }

  const a = T.anim || {};
  if (a.cardFadeInMs !== undefined) setNum('--card-in-ms', `${a.cardFadeInMs}ms`);
  if (a.rowScrollMs !== undefined) setNum('--row-scroll-ms', `${a.rowScrollMs}ms`);
  if (a.screenFadeMs !== undefined) setNum('--screen-ms', `${a.screenFadeMs}ms`);
  if (a.fadeUpStagger !== undefined) setNum('--stagger', `${a.fadeUpStagger}ms`);

  // The billboard's rotation window is a token like every other motion: one number in theme.json drives
  // both the art crossfade and the copy column's fade.
  const hero = T.hero || {};
  if (hero.rotateFadeMs !== undefined) setNum('--rotate-fade-ms', `${hero.rotateFadeMs}ms`);

  const cards = T.cards || {};
  const poster = cards.poster || {};
  if (poster.width) {
    setLen('--card-poster-w', poster.width);
    setLen('--card-poster-h', Math.round(poster.width * (poster.aspect || 420 / 280)));
    setNum('--card-poster-aspect', poster.aspect || 420 / 280);
    setLen('--card-w', poster.width);
    if (poster.aspect) setLen('--card-h', Math.round(poster.width * poster.aspect));
  }
  /*
   * A rail's tile is a token, not a CSS constant. The web used to draw 320x180 wide rails and 280x420
   * poster rails whatever the pack said, while the television drew the 480x270 tiles the Scene pack ships —
   * the same pack, two different pages. So the two other rail shapes read their own card block, exactly as
   * the poster shape already did: `cards.continue` for a wide shelf, `cards.channel` for the live wall.
   * The fallback is the shape this client had before, so a hub that ships no such block is drawn as before.
   */
  const ratioOf = (c) => (c && c.aspect) || (poster.aspect || 420 / 280);
  if (cards.continue && cards.continue.width) {
    setLen('--card-cont-w', cards.continue.width);
    setLen('--card-cont-h', Math.round(cards.continue.width * ratioOf(cards.continue)));
    setNum('--card-cont-aspect', ratioOf(cards.continue));
  }
  if (cards.channel && cards.channel.width) {
    setLen('--card-chan-w', cards.channel.width);
    setLen('--card-chan-h', Math.round(cards.channel.width * ratioOf(cards.channel)));
    setNum('--card-chan-aspect', ratioOf(cards.channel));
  }
  // The rank numerals are ratios of the art height, so they scale with whatever card size is configured.
  // The television spells the same three numbers `numeral*` (its Top 10 numeral is a view, not a card
  // treatment); both spellings are read so one token file drives both clients.
  const rankW = cards.rankWidthRatio !== undefined ? cards.rankWidthRatio : cards.numeralWidthRatio;
  const rankOv = cards.rankOverlapRatio !== undefined ? cards.rankOverlapRatio : cards.numeralOverlapRatio;
  const rankStroke = cards.rankStrokePx !== undefined ? cards.rankStrokePx : cards.numeralStrokePx;
  if (rankW) setVar('--rank-w', `calc(var(--card-h) * ${rankW})`);
  if (rankOv) setVar('--rank-overlap', `calc(var(--card-h) * ${rankOv})`);
  if (rankW && rankOv) {
    setVar('--rank-extra', `calc(var(--card-h) * ${rankW - rankOv})`);
  }
  setLen('--cards-rank-stroke', rankStroke);

  const p = T.panel || {};
  setLen('--panel-w', p.width);
  setLen('--panel-row-h', p.rowHeight);
}

/** min(w/1920, h/1080), floored so a phone browser is still readable and capped for very large panels.
 *  The person's Interface size multiplies that fit, so a bigger choice grows the whole rhythm the same way
 *  the television's zoom does; the outer floor/ceiling keeps a 150% choice on a phone from overflowing.
 *
 *  A phone is not a small television: every length here is authored against a 1920×1080 canvas, and
 *  `w/1920` on a 390 px screen is 0.2 — the old 0.5 floor drew 26 px rows at 13 px, which is why the
 *  QR settings page was unreadable. Narrow screens get their own fit (≈1 at 700 px) with a floor high
 *  enough to read, and the mobile stylesheet re-cuts the two-pane shapes that remain. */
export function computeScale() {
  const w = window.innerWidth || 1920;
  const h = window.innerHeight || 1080;
  const canvas = T.canvas || { width: 1920, height: 1080 };
  const zoom = textScale();
  if (w <= 760) {
    const phone = Math.min(1, Math.max(0.72, w / 700));
    scale = Math.max(0.5, Math.min(1.8, phone * zoom));
  } else {
    const fit = Math.min(w / canvas.width, h / canvas.height);
    scale = Math.max(0.5, Math.min(1.2, fit)) * zoom;
    scale = Math.max(0.5, Math.min(1.8, scale));
  }
  root.style.setProperty('--s', Number(scale.toFixed(4)));
  root.style.setProperty('--ui-zoom', zoom);
  return scale;
}

export function currentScale() { return scale; }

/** Pixels on this screen for a token measured on the 1920x1080 TV. */
export function px(tvPixels) { return Math.round(tvPixels * scale); }

/** Read one token the way the shell does: theme.token('preview', 'delayMs', 1500). */
export function token(group, key, fallback) {
  const g = T[group];
  if (!g || g[key] === undefined || g[key] === null) return fallback;
  return g[key];
}

export function tokens() { return T; }

async function readTheme(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, { cache: 'no-cache', signal: controller.signal });
    if (res.ok) return await res.json();
  } catch (e) { /* keep the running theme if the host is unreachable */ }
  finally { clearTimeout(timeout); }
  return null;
}

function readSharedTheme(profileId = '') {
  const key = appearanceKey(profileId);
  if (!themeRequests.has(key)) {
    const query = profileId ? `?profile=${encodeURIComponent(profileId)}` : '';
    const pending = readTheme(apiUrl('/app/v1/theme' + query)).then((payload) => {
      const next = payload && payload.tokens;
      if (!next || typeof next.id !== 'string') return null;
      const effective = payload.effectiveId || payload.id || next.id;
      if (effective !== next.id) return null;
      const entry = Array.isArray(payload.themes) ? payload.themes.find((item) => item.id === effective) : null;
      return {
        next,
        layout: entry?.layout,
        revision: entry?.sha256 || JSON.stringify(next),
        requested: payload.requestedId || effective,
        textScale: payload.appearance?.textScale,
      };
    }).finally(() => themeRequests.delete(key));
    themeRequests.set(key, pending);
  }
  return themeRequests.get(key);
}

function applyTheme({ next, layout, revision: fingerprint = '', requested }) {
  for (const property of appliedProperties) root.style.removeProperty(property);
  appliedProperties.clear();
  T = next;
  revision = fingerprint;
  root.dataset.requestedTheme = requested || T.id || 'scenix-dark';
  applyTokens();
  applyPack(layout);
  applyPlatformHints(T);
  computeScale();
}

export async function refreshSharedTheme(canApply = () => true) {
  const profile = appearanceProfile;
  const next = await readSharedTheme(profile);
  if (!next || profile !== appearanceProfile || !canApply()) return false;
  if (!profile) householdTheme = next;
  else savedThemes.set(appearanceKey(profile), next);
  const oldScale = textScale();
  if (next.textScale !== undefined) setTextScale(next.textScale);
  if (next.next.id === T.id && next.revision === revision) {
    root.dataset.requestedTheme = next.requested;
    return oldScale !== textScale();
  }
  applyTheme(next);
  return true;
}

/** Never render the previous viewer's theme while the new profile request is in flight. */
export async function selectAppearanceProfile(profileId) {
  appearanceProfile = String(profileId || '');
  selectedTextScale = null;
  const cached = savedThemes.get(appearanceKey());
  if (cached?.textScale !== undefined) setTextScale(cached.textScale);
  if (cached || householdTheme) applyTheme(cached || householdTheme);
  return refreshSharedTheme();
}

export async function load() {
  const shared = await readSharedTheme();
  householdTheme = shared || { next: await readTheme(TOKEN_PATH) || T, layout: 'classic' };
  applyTheme(householdTheme);
  /* Crossing the phone breakpoint flips the interaction profile, so the resize listener keeps the
   * platform hints as fresh as the scale factor. */
  window.addEventListener('resize', () => {
    computeScale();
    applyPlatformHints(T);
  });
  return T;
}
