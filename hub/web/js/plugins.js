/**
 * js/plugins.js — the presentation registry. One file, two maps.
 *
 * The hub sends a row that names a presentation (`card: "poster" | "continue" | "channel" | "hero"`)
 * and this file decides what that looks like. It is the presentation registry for every surface,
 * because every surface loads this page. A screen never asks "is this the Top 10 row?" — it asks the
 * registry for a renderer and calls it. A new shelf shape is one `registerRow` call, not an edit to a
 * screen, and the hub can start sending a card type we have never seen without breaking the page (the
 * fallback is the poster rail).
 *
 * Lookup order is deliberately row-id first, card-type second: a registered row plugin may restyle one
 * particular shelf (the rank numerals) while every other `poster` row keeps the default.
 */

import { el, clear, posterImg, imageUrl, plural, prefersReducedMotion } from '/ui/js/dom.js';
import { api } from '/ui/js/api.js';
import { icon } from '/ui/js/icons.js';
import { focusable, getFocus, onFocus } from '/ui/js/focus.js';
import { runtime, timeLeft, episodeLabel, langList, since } from '/ui/js/format.js';
import { inMyList, isKids, listActionLabel, listName, session } from '/ui/js/state.js';
import { token } from '/ui/js/theme.js';
import { feature } from '/ui/js/features.js';
import { watchedBadge, ratingTip } from '/ui/js/ui-microinteractions.js';
import { scenixButton } from '/ui/js/components/button.js';

export const CARDS = new Map();
export const ROWS = new Map();

export function registerCard(name, render) { CARDS.set(name, render); return render; }
export function registerRow(name, render) { ROWS.set(name, render); return render; }

export function cardFor(row) {
  return CARDS.get(row && row.card) || CARDS.get('poster');
}

export function rowFor(row) {
  return ROWS.get(row && row.id) || ROWS.get(row && row.card) || ROWS.get('poster');
}

/* ------------------------------------------------------------------ shared bits */

/** A picture that can be missing without taking a row down with it. */
function art(img, src, alt) {
  if (img && src) {
    const pi = posterImg(src, alt);
    img.appendChild(pi);
    // While those bytes cross the hub a tile is an empty gradient, indistinguishable from a title the
    // library simply has no art for. The pending mark says "arriving" until the picture lands or the
    // last retry fails and the placeholder is all there will ever be.
    if (!(pi.complete && pi.naturalWidth)) {
      img.classList.add('pending');
      pi.addEventListener('load', () => img.classList.remove('pending'), { once: true });
      pi.addEventListener('error', () => { if (!pi.isConnected) img.classList.remove('pending'); });
    } else {
      img.classList.remove('pending');
    }
  }
  return img;
}

function isNew(item) {
  // The hub decides this once for every surface: a recent release OR a recent library addition.
  // The local date check remains only for an older hub that does not send the field yet.
  if (item && typeof item.isNew === 'boolean') return item.isNew;
  const added = Number(item.addedAt) || 0;
  return added && (Date.now() - added) < 7 * 86400000;
}

/* A rating tier guessed from a title is not evidence about the title. The badge and its chips ride only
   on what the hub vouches for: a board certificate read from ratings, or an adult carrier/genre. The hub
   marks that with `ratingEvidence` and keeps `advisories` empty when it has none; same predicate as the
   player's identity line, copied here so no surface invents a warning. */
function evidenced(item) {
  return !!item && !!item.ratingEvidence
    && Array.isArray(item.advisories) && item.advisories.length > 0;
}

/* Everything a viewer uses to decide rides on the picture itself, in two corners: what is new and how
   much of it matches on the left, who it is for and how mature it is on the right. A cluster per side,
   so adding a fact never needs new geometry. The one fact only this profile cares about — whether it has
   already watched the title — rides in the left corner too; the hub ships progress on every item, so it
   costs no extra request. `hideWatched` lets a card that already draws a progress bar skip the badge:
   the bar says the same thing, and a shelf of Continue tiles does not need it shouted twice. */
function badges(item, art, hideWatched = false) {
  const left = [];
  const right = [];
  if (item.live) left.push(el('span', { class: 'badge live' }, 'Live'));
  else if (isNew(item)) left.push(el('span', { class: 'badge new' }, 'New'));
  /* Which deciding facts ride on the art is a token, not a code path — but the token may only narrow what
     the hub already knows, never decide by silence. The old default was `match`: every pack that never
     mentioned the key lost the critics' score outright, and asking for `rating` lost the match figure.
     Both facts help someone decide, so both are shown unless a pack switches one off on purpose. */
  const rail = String(token('cards', 'railBadge', 'both')).toLowerCase();
  const rating = ratingOf(item);
  const wantRating = feature('cardRating') && rail !== 'match';
  const wantMatch = feature('cardMatch') && rail !== 'rating';
  if (wantRating && rating) right.push(el('span', { class: 'badge rate has-tip' }, `★ ${rating.value.toFixed(1)}`, ratingTip(rating)));
  if (wantMatch && Number(item.match) > 0) left.push(el('span', { class: 'badge mt' }, `${item.match}%`));
  if (!hideWatched) {
    const watched = watchedBadge(item);
    if (watched) left.push(watched);
  }
  if (isKids(session.profile)) right.push(el('span', { class: 'badge kids' }, 'Kids'));
  if (item.maturity && evidenced(item)) right.push(el('span', { class: 'badge mat' }, item.maturity));
  const tier = token('cards', 'hdBadge', null);
  if (tier && Number(item.tier) === 1) right.push(el('span', { class: 'hdbadge' }, tier));
  /* One wrapping row holding both corners instead of two independently anchored clusters: a narrow tile
     carrying New + match on one side and rating + maturity on the other used to print them through each
     other mid-art. A flex row with space-between keeps the corners apart while it lasts, and the moment
     the facts outrun the artwork it stacks the second cluster under the first instead of over it. */
  const wrap = el('div', { class: 'bwrap' });
  if (left.length) wrap.appendChild(el('div', { class: 'bset l' }, left));
  if (right.length) wrap.appendChild(el('div', { class: 'bset r' }, right));
  if (wrap.childNodes.length) art.appendChild(wrap);
}

/** The small strip of facts under a title: match %, year, runtime, languages. */
function metaLine(item) {
  const bits = [];
  if (item.match) bits.push(el('span', { class: 'match', text: `${item.match}% match` }));
  if (item.year) bits.push(el('span', { text: String(item.year) }));
  const rt = runtime(item.durationMs);
  if (rt) bits.push(el('span', { text: rt }));
  if (item.maturity && evidenced(item)) bits.push(el('span', { class: 'matbox', text: item.maturity }));
  if (!bits.length) return null;
  return el('div', { class: 'meta' }, bits);
}

/** The people the hub names for a title, in the shape the hub sends them (a plain name, or a record). */
export function castNames(item, max = 3) {
  const cast = Array.isArray(item && item.cast) ? item.cast : [];
  const out = [];
  for (const c of cast) {
    const name = typeof c === 'string' ? c : ((c && (c.name || c.person)) || '');
    if (name) out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * One like/dislike pair, built here so the billboard, the tile and the title page cannot drift into three
 * different answers. The hub owns the record (`/app/v1/reaction`, per profile), so pressing it on the
 * television is standing there when the same title is opened in a browser. Pressing the one already
 * pressed clears it — a viewer can take a like back without hunting for a way to.
 */
export function reactionControl(item, { label = 'this title' } = {}) {
  const read = () => String((item && item.reaction) || 'none').toLowerCase();
  const wrap = el('div', { class: 'rate', role: 'group', 'aria-label': `Like or dislike ${label}` });
  const mk = (act, icon_, word) => el('button', {
    class: `r ${act}`, type: 'button', dataset: { act }, title: `${word} ${label}`, 'aria-label': `${word} ${label}`,
    'aria-pressed': 'false',
    onclick: (e) => {
      e.stopPropagation();
      const next = read() === act ? 'none' : act;
      item.reaction = next;                       // optimistic: the page agrees with the finger
      paint();
      api.setReaction(session.profile && session.profile.id, item.identity, next).catch(() => {});
    },
  }, icon(icon_));
  const up = mk('like', 'thumbUp', 'Like');
  const down = mk('dislike', 'thumbDown', 'Dislike');
  const paint = () => {
    const now = read();
    for (const b of [up, down]) b.setAttribute('aria-pressed', now === b.dataset.act ? 'true' : 'false');
    wrap.classList.toggle('on', now !== 'none');
    wrap.classList.toggle('down', now === 'dislike');
  };
  wrap.append(up, down);
  paint();
  return wrap;
}

/** The strip of deciding facts a tile carries when it is open: score, and who is in it. */
function cardFacts(item) {
  const bits = [];
  if (feature('cardRating')) {
    const r = ratingOf(item);
    if (r) bits.push(el('span', { class: 'star', title: `${r.source} score` }, `★ ${r.value.toFixed(1)}`));
  }
  if (feature('cardCast')) {
    const names = castNames(item, 2);
    if (names.length) bits.push(el('span', { class: 'with', text: `With ${names.join(', ')}` }));
  }
  if (!bits.length) return null;
  return el('div', { class: 'cmeta' }, bits);
}

/**
 * The quick-action strip that rides on a focused card. Not focusable on purpose: D-pad order stays
 * card-to-card, matching visual order with no traps (section F), and Enter opens the detail page where
 * every action lives. A mouse or a finger gets them directly — which is why the actions say what they are
 * with `data-act`, so CSS and a pointer can find them without depending on their position in the strip.
 */
function quickActions(item, ctx) {
  const listOn = ctx.row?.watchLater?.has(item.identity) ?? inMyList(item.identity);
  const btn = (name, cls, label, fn, act) => el('button', {
    class: `r ${cls || ''}`, type: 'button', title: label, 'aria-label': label,
    dataset: act ? { act } : null,
    onclick: (e) => { e.stopPropagation(); fn(item, e.currentTarget); },
  }, icon(name, { solid: name === 'play' }));
  const acts = [
    btn('play', 'w', 'Play', ctx.play, 'play'),
    btn(listOn ? 'check' : 'plus', '', listActionLabel(item.identity, listOn), ctx.list, 'list'),
    btn('info', '', 'More info', ctx.open, 'info'),
  ];
  const strip = el('div', { class: 'exp' }, el('div', { class: 'exp-acts' }, acts));

  /* What else a tile can do — the score, the names, Trailer, like and dislike — is attached the first time
     the tile is actually being looked at (hover, focus or touch), not built sixty-at-a-time on mount. A
     phone browser has the least memory and the slowest raster of anything that loads this page, and every
     node inside a tile is paid for by every tile on the shelf: the same information stays one interaction
     away without the whole shelf carrying it. A pack hides one of these by saying so (js/features.js). */
  let filled = false;
  strip.__fill = () => {
    if (filled) return;
    filled = true;
    const row = strip.querySelector('.exp-acts');
    // Round 135: what the title is ABOUT joins the deciding facts here, built once the first time the
    // tile is actually looked at. The hub already ships `overview` on every shelf tile (coverage
    // measured ~95%), so this costs no network: two clamped lines answer "should I care" without
    // opening the page, which is the whole job of a dwell preview on a pointer device.
    const overview = String((item && item.overview) || '').trim();
    if (overview && feature('cardOverview')) strip.insertBefore(el('div', { class: 'cosnip', text: overview }), row);
    const facts = cardFacts(item);
    if (facts) strip.insertBefore(facts, row);
    const anchor = acts[2] || null;
    if (feature('cardTrailer') && row) {
      row.insertBefore(btn('film', '', 'Play trailer', (it) => openTrailer(it, ctx), 'trailer'), anchor);
    }
    if (feature('cardRate') && row) {
      row.insertBefore(reactionControl(item, { label: item.title || 'this title' }), anchor);
    }
  };
  return strip;
}

/* One subscription for every shelf in the app: when the remote's ring or a mouse lands on a tile, that
   tile gets the rest of its verbs. This is the trigger for both input models — the focus engine never
   moves DOM focus (it tracks its own), so a per-element `focusin` would only ever fire for a pointer. */
onFocus((node) => {
  const tile = node && node.closest ? node.closest('.card') : null;
  const strip = tile && tile.querySelector ? tile.querySelector('.exp') : null;
  if (strip && typeof strip.__fill === 'function') strip.__fill();
});

/**
 * Play the trailer for a tile from wherever the tile is standing. A surface that can roll a clip inline
 * (the home billboard, the title page) hands one over as `ctx.trailer`; everything else takes the viewer
 * to the title page and asks it to roll the clip there, so the verb is never missing because a screen
 * happened not to implement it.
 */
export function openTrailer(item, ctx) {
  if (ctx && typeof ctx.trailer === 'function') return ctx.trailer(item);
  if (ctx && typeof ctx.open === 'function') return ctx.open(item, { trailer: true });
}

const CARD_HOLD_MS = 520;

export function wireCardOptions(card, art, item, ctx) {
  if (!ctx.cardActions || typeof ctx.list !== 'function' || !item.identity) return;
  const open = (opener) => ctx.cardActions(item, card, ctx.row, ctx.list, opener);
  card.__openCardOptions = () => open();
  if (art) {
    art.appendChild(el('button', {
      class: 'card-options', type: 'button', dataset: { act: 'card-options' },
      'aria-label': `Options for ${item.title || 'this title'}`, 'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      onclick: (event) => { event.stopPropagation(); open(event.currentTarget); },
    }, icon('more')));
  }

  let press = null;
  let suppressClick = false;
  let touchGesture = false;
  function cancel(event) {
    if (press && (!event || press.pointerId === event.pointerId)) {
      clearTimeout(press.timer);
      press = null;
    }
  }
  card.addEventListener('pointerdown', (event) => {
    cancel();
    if (!event.isPrimary) return;
    suppressClick = false;
    touchGesture = event.pointerType === 'touch' || event.pointerType === 'pen';
    const control = event.target.closest('button, a');
    if (event.button !== 0 || (control && control !== card)) return;
    const { pointerId, clientX, clientY } = event;
    press = { pointerId, clientX, clientY, timer: setTimeout(() => {
      if (!card.isConnected) return;
      cancel();
      // The browser can synthesize a click whenever this finger lifts, even seconds later.
      suppressClick = true;
      open();
    }, CARD_HOLD_MS) };
  });
  card.addEventListener('pointermove', (event) => {
    if (press?.pointerId === event.pointerId
        && Math.hypot(press.clientX - event.clientX, press.clientY - event.clientY) > 10) {
      suppressClick = true;
      cancel(event);
    }
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture']) {
    card.addEventListener(type, cancel);
  }
  card.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    // The hold timer owns touch; the native callout must not re-open a cancelled drag.
    if (touchGesture || event.pointerType === 'touch' || event.pointerType === 'pen' || suppressClick) return;
    cancel();
    open();
  });
  card.addEventListener('click', (event) => {
    if (!event.detail || !suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}

/**
 * The one card skeleton every renderer shares. `size` names the CSS sizing class the rail already set;
 * the card itself only ever says what is inside it.
 */
function card(item, ctx, { art: artSrc, ratio, rank, progress, extra } = {}) {
  const node = el('div', {
    class: 'card',
    // The stage reads the focused tile's own art. Keeping it on the element means the focus observer
    // does not need a second map from DOM node back to item.
    dataset: {
      identity: item.identity, i: ctx.index,
      bd: item.backdrop || item.poster || '', p: item.poster || '',
    },
    'aria-label': item.title,
  });
  node.style.setProperty('--i', String(ctx.index || 0));
  const a = el('div', { class: 'art' });
  art(a, artSrc, item.title);
  const barShown = !!(progress && progress.percent > 0);
  /* The shelf title already says these ten were watched by this person; a chip repeating it on every tile
     only feeds the wrapping badge cluster on narrow art. Where a resume bar speaks or the shelf speaks
     louder, the chip steps aside. */
  const shelfSaysWatched = ctx.row?.id === 'top10';
  if (ctx.row?.id !== 'search' || token('pack', 'searchBadges', 'show') !== 'hide') badges(item, a, barShown || shelfSaysWatched);
  else if (!barShown) {
    /* A pack that hides search badges is hiding marketing facts; the watched mark is personal state and
       still earns its place on a tile this profile has already seen. */
    const watched = watchedBadge(item);
    if (watched) a.appendChild(el('div', { class: 'bset l' }, watched));
  }
  if (barShown) {
    const bar = el('i');
    bar.style.transform = `scaleX(${Math.max(0, Math.min(1, progress.percent))})`;
    a.appendChild(el('div', { class: 'prog' }, bar));
  }
  if (rank) a.appendChild(el('div', { class: 'num' }, el('span', { text: String(rank.rank) })));
  // The poster is artwork, not a guarantee: many stills carry no lettering, and a Top 10 still is a
  // frame from the film. The name sits on the art itself, hidden until the tile is focused (always on
  // for a ranked tile), so a viewer can read what they are pointing at without a caption below the rail.
  // When the hub knows the title's own lettering, that logo is drawn instead of the typed name; a broken
  // image removes itself and the typed title comes back. The overlay never doubles the art: a portrait
  // tile that fell back to its logo already draws the lettering as the picture itself.
  if (item.logo && artSrc !== item.logo) {
    const logo = el('img', { class: 'clogo', src: imageUrl(item.logo, 560), alt: item.title || '', loading: 'lazy', decoding: 'async' });
    logo.addEventListener('error', () => { logo.remove(); a.classList.remove('has-logo'); });
    a.classList.add('has-logo');
    a.appendChild(logo);
  }
  const captionBelow = token('pack', 'card', 'overlay') === 'below';
  /* A tile the library has no picture for must not read as an empty gradient with a floating name: the
     bare flag keeps its nameplate standing without focus and carries a fact strip under the name, so year
     and runtime answer "which title is this" even when the poster never arrives. */
  const bare = !artSrc;
  if (bare) node.classList.add('bare');
  const title = el('div', { class: 'ctitle' });
  // The resume strip rides INSIDE the caption band above the name in overlay mode: one scrim carries both
  // facts and neither can hide under the other, however the name wraps. Outside this band an absolutely
  // placed strip at bottom zero sat beneath the caption's own gradient and simply vanished whenever its
  // text was short enough to fit inside that band - which is most titles.
  if (extra && !captionBelow) title.appendChild(extra);
  title.appendChild(el('span', { class: 'ctt', text: item.title || '' }));
  // The fact strip belongs to the bare tile only: over real artwork the badges already carry match and
  // maturity, and a second copy of year under every poster would double what one plate says.
  const ml = bare ? metaLine(item) : null;
  if (ml) { ml.classList.add('cmeta'); title.appendChild(ml); }
  if (!captionBelow) a.appendChild(title);
  node.appendChild(a);
  wireCardOptions(node, a, item, ctx);
  // build 96: pointer dwell. The ring-dwell above grows a tile's WIDTH and therefore reflows its shelf —
  // right for a remote walking the ring, wrong for a mouse that merely sweeps. A transform-only pop plus
  // the tile's own action strip rewards hovering on pointer devices without moving a single neighbour.
  if (matchMedia('(hover: hover) and (pointer: fine)').matches) {
    let pop = null;
    node.addEventListener('pointerenter', () => {
      if (pop) clearTimeout(pop);
      // The strip's payload rides along with the pop: a hovered tile must show the same synopsis and
      // facts a focused one does, because "being looked at" is the contract quickActions fills against.
      // A reveal alone would answer a mouse with three bare verbs and none of the reasons to care.
      pop = setTimeout(() => {
        const strip = node.querySelector('.exp');
        if (strip && typeof strip.__fill === 'function') strip.__fill();
        node.classList.add('hover-pop');
      }, 320);
    });
    const drop = () => {
      if (pop) { clearTimeout(pop); pop = null; }
      node.classList.remove('hover-pop');
    };
    node.addEventListener('pointerleave', drop);
    node.addEventListener('pointercancel', drop);
  }
  if (captionBelow) node.appendChild(title);
  node.setAttribute('aria-label', item.title || '');
  if (extra && captionBelow) node.appendChild(extra);
  node.appendChild(quickActions(item, ctx));
  // build 96 loop: the rank numeral belongs to the CARD kind, not to one renderer's mount path — the
  // home tab view mounts rows through a different door and silently dropped every number. Wherever a
  // tile is built for a ranked row, the digit goes in front of the art here, once.
  const rankIdx = ctx.row && ctx.row.id === 'top10' ? (Number(ctx.index) || 0) + 1 : 0;
  if (rankIdx > 0) {
    // The numeral's geometry lives under `.card.rank`, and not every mounting door adds that class;
    // the card owns it now so the digit always arrives dressed.
    node.classList.add('rank');
    const numEl = el('div', { class: 'num' }, el('span', { text: String(rankIdx) }));
    if (a.parentNode) a.parentNode.insertBefore(numEl, a);
  }
  // A tile that has dwelled — the Netflix-expanded state — answers OK with Play where it stands;
  // a tile that only carries the ring still opens its page.
  node.addEventListener('click', () => {
    if (node.classList.contains('dwell')) ctx.play(item); else ctx.open(item);
  });
  focusable(node);
  return node;
}

/* --------------------------------------------------------------- card plugins */

/* 16:9 landscape card — Continue Watching and channel-adjacent shelves. 320x180 at 1920 (spec B). */
registerCard('continue', (item, ctx) => {
  const p = item.progress || {};
  const total = Number(p.durationMs) || Number(item.durationMs) || 0;
  const pos = Number(p.positionMs) || 0;
  const ep = p.episode;
  const extra = el('div', { class: 'now' },
    ep ? el('span', { text: `${episodeLabel(ep.season, ep.episode)} · ${ep.title || ''}` }) : null,
    total ? el('span', { class: 'left', text: timeLeft(pos, total) }) : null);
  return card(item, ctx, {
    art: item.backdrop || item.poster,
    progress: total ? { percent: pos / total } : null,
    extra: (ep || total) ? extra : null,
  });
});

/* 2:3 poster — the default shelf shape, and the fallback for anything the hub invents later.
   The art priority matches the console's own ruling: a wide tile leads with the backdrop; a
   portrait tile leads with the poster, and a portrait tile with no poster puts the title's own
   lettering on the plate before a stretched backdrop does. */
registerCard('poster', (item, ctx) => {
  const landscape = !ctx.usePosterArt && ctx.row && ctx.row.id !== 'search' &&
    token('pack', 'rows', 'poster') === 'landscape';
  const art = landscape
    ? (item.backdrop || item.poster)
    : (item.poster || item.logo || item.backdrop);
  return card(item, ctx, { art });
});

/* The billboard's own row. If a hub ever renders `hero` as a shelf it reads as a wide still, not a
   broken 1920 px card. */
registerCard('hero', (item, ctx) => card(item, ctx, { art: item.backdrop || item.poster }));

/*
 * Game mode tile (`/app/v1/games` sends `card: "game"`). A game is not a title: it has no sources to match
 * against, no episodes and no progress, so the usual match figure and resume bar have nothing to say here.
 * The one fact that decides whether this plays from the couch is whether the port answers a game controller,
 * and that rides on the art, where every other deciding fact already rides.
 */
registerCard('game', (item, ctx) => {
  const node = card(item, ctx, {
    art: item.poster || item.backdrop,
    extra: item.pad
      ? el('span', { class: 'badge right gamepad', title: 'This port answers a game controller' }, 'GAMEPAD')
      : null,
  });
  // A game has no sources to match, no episode to resume, no My list entry and no detail record, so the
  // three verbs an ordinary tile carries are two dead keys and one real one. This tile says Play.
  const exp = node.querySelector('.exp');
  if (exp) {
    clear(exp);
    exp.appendChild(el('button', {
      class: 'r w', type: 'button', title: 'Play', 'aria-label': `Play ${item.title}`,
      onclick: (e) => { e.stopPropagation(); const go = ctx.play || ctx.open; if (go) go(item); },
    }, icon('play', { solid: true })));
  }
  return node;
});

/* A category the library actually has: the name is the tile, the count is the promise. */
registerCard('genre', (item, ctx) => {
  const node = el('div', {
    class: 'card genre-card', dataset: { identity: item.identity, i: ctx.index },
    'aria-label': `${item.title} — ${item.count || 0} ${plural(item.count || 0, 'title', 'titles')}`,
  });
  node.style.setProperty('--i', String(ctx.index || 0));
  const a = el('div', { class: 'art genre-art' },
    el('span', { class: 'gname', text: item.title || '' }),
    el('span', { class: 'gcount', text: `${item.count || item.match || 0} ${plural(item.count || 0, 'title', 'titles')}` }),
    el('span', { class: 'garrow' }, icon('chevRight')));
  node.appendChild(a);
  node.addEventListener('click', () => { if (ctx.search) ctx.search(item.title); });
  focusable(node);
  return node;
});

/* Live channels: numbered, logo-centred, with what is on right now. */
registerCard('channel', (item, ctx) => {
  const node = el('div', {
    class: 'card chan-card',
    dataset: { identity: item.identity, i: ctx.index, bd: item.backdrop || item.poster || '' },
    'aria-label': item.title,
  });
  node.style.setProperty('--i', String(ctx.index || 0));
  const a = el('div', { class: 'art' },
    el('div', { class: 'chan' },
      item.poster ? el('img', { src: item.poster, alt: '', loading: 'lazy', decoding: 'async' }) : null,
      el('div', { class: 'cname', text: item.title })),
    item.number ? el('div', { class: 'chnum', text: String(item.number) }) : null);
  art(a, item.backdrop, '');
  if (item.live && item.live.program) {
    a.appendChild(el('div', { class: 'now' }, el('span', { text: item.live.program })));
  }
  node.appendChild(a);
  node.appendChild(el('div', { class: 'cap' },
    el('div', { class: 't', text: item.title }),
    item.languages && item.languages.length ? el('div', { class: 'meta' }, el('span', { text: langList(item.languages) })) : null));
  node.addEventListener('click', () => ctx.play(item));
  focusable(node);
  return node;
});

/* --------------------------------------------------------------- row plugins */

const MAX_CARDS = 18;   // a 440-channel addon row must not become 440 DOM nodes on a 1 GB TV

/**
 * The last tile of every shelf. The row header's "Explore all" was a mouse target: on a remote the ring
 * never reached it, so a viewer had no way to see the rest of a category. A tile at the end of the rail is
 * the same gesture as every other card — walk to it, press OK.
 */
function seeAllTile(row, ctx, size) {
  const count = Number(row.total) || (row.items || []).length;
  const b = el('button', {
    class: `card seeall ${size}`, type: 'button',
    'aria-label': `See all ${row.title || 'titles'}`,
    onclick: (e) => { e.stopPropagation(); if (ctx.explore) ctx.explore(row); },
  },
  el('div', { class: 'art' },
    el('span', { class: 'seeall-ico' }, icon('chevRight')),
    el('div', { class: 'seeall-t', text: 'See all' }),
    el('div', { class: 'seeall-n', text: `${count}${count >= MAX_CARDS ? '+' : ''} ${plural(count, 'title', 'titles')}` })));
  focusable(b);
  return b;
}

/*
 * A shelf gets a See-all only when it actually hides titles off the rail. Walking right reaches every card
 * that made it into the DOM — Top 10's ten posters, Continue Watching's few — so a tile there is a stop
 * that leads to a page with the same titles in it, and viewers say so. The affordance exists for exactly
 * one failure: MAX_CARDS dropped items from the row entirely. Then, and only then, the tile (and the
 * header's Explore button) comes back as the way to see the rest.
 */
function fitRow(node, list, shownCount, totalCount, row, ctx, size) {
  const total = Math.max(totalCount, Number(row && row.total) || 0);
  const hidden = shownCount < total;
  if (hidden && shownCount) list.appendChild(seeAllTile(row, ctx, size));
  const btn = node.querySelector('h3 .explore');
  if (btn) btn.style.display = hidden ? '' : 'none';
}

/** Build the shelf frame; the cards mount when the row is actually reached (see mountCards). */
function rail(row, ctx, opts = {}) {
  const size = opts.size || 'poster';
  const head = el('h3', {},
    el('span', { class: 'rt', text: row.title || '' }),
    opts.explore === false ? null
      : el('button', {
        class: 'explore', type: 'button',
        onclick: (e) => { e.stopPropagation(); if (ctx.explore) ctx.explore(row); },
      }, 'Explore all', icon('chevRight')));
  const list = el('div', { class: `cards ${size}`, 'data-nav': 'h' });
  const node = el('div', { class: 'row', dataset: { row: row.id, i: ctx.index } }, head, list);
  node.__list = list;
  node.__mount = (items) => {
    const render = cardFor(row);
    const shown = (items || []).slice(0, MAX_CARDS);
    for (let i = 0; i < shown.length; i++) {
      list.appendChild(render(shown[i], Object.assign({}, ctx, { index: i, row })));
    }
    fitRow(node, list, shown.length, (items || []).length, row, ctx, size);
    node.__list = list;
    node.__mounted = true;
    return list;
  };
  node.__items = row.items || [];
  return node;
}

/** Poster rail — 280x420 with a 28 px gap (spec B). The fallback for every unknown card type. */
registerRow('poster', (row, ctx) => rail(row, ctx, { size: 'poster' }));

/* Landscape rail — 5 cards across plus a 120 px peek of the sixth at 1920. */
registerRow('continue', (row, ctx) => rail(row, ctx, { size: 'landscape' }));

/* Channel rail: same footprint as landscape, its own sizing hook. */
registerRow('channel', (row, ctx) => rail(row, ctx, { size: 'channel' }));

/* Game mode rail. Same wide shelf shape the console pack already draws, so the tiles come from the theme's
   own card block rather than a second set of numbers; "Explore all" is off because the hub has already put
   this section's whole catalogue on the page. */
registerRow('game', (row, ctx) => rail(row, ctx, { size: 'game', explore: false }));

/* Category rail: the library's own genres. */
registerRow('genre', (row, ctx) => rail(row, ctx, { size: 'poster' }));

/* A registered exception: this one shelf draws its rank numeral over the art (spec B: 208 px, weight
   900, black fill, 8 px grey stroke, 96 px overlap). Keyed by row id so no screen names it. */
registerRow('top10', (row, ctx) => {
  const node = rail(row, ctx, { size: 'rank', explore: false });
  const mount = node.__mount;
  node.__mount = (items) => {
    const render = cardFor(row);
    const list = node.querySelector('.cards');
    const all = items || [];
    const shown = all.slice(0, MAX_CARDS);
    shown.forEach((item, i) => {
      // card() now draws the numeral itself for ranked rows; this path only assembles and appends.
      const c = render(item, Object.assign({}, ctx, { index: i, row }));
      c.classList.add('rank');
      list.appendChild(c);
    });
    fitRow(node, list, shown.length, all.length, row, ctx, 'rank');
    node.__list = list;
    node.__mounted = true;
    return list;
  };
  void mount;
  return node;
});

/**
 * Mount a shelf's cards lazily, and recycle the ones that are far away.
 *
 * Every row on `/app/v1/home` is in the document at once for D-pad geometry, and the screen keeps the row
 * shell (heading, `.cards` box, its `data-nav` band and its height). Only the cards themselves are mounted
 * near the viewport: when a row leaves a generous window its card DOM is dropped, and when it comes back
 * `__mount` rebuilds it from `node.__items`. A recycled row is therefore still a place the page can lay out
 * and still a height the scroller can travel over, but it no longer holds eighteen images, badges and
 * quick-action buttons. On a panel that has really killed a WebView renderer, that is the difference
 * between a page that survives and one that reloads itself.
 */
/* Rows are mounted as the viewer gets near them. This deliberately does not use IntersectionObserver:
   shelves below the first screenful are clipped to zero area by the page's own scroll container, an
   observer rooted at the viewport never sees them, and the page is left holding rows with nothing in
   them — which on a remote is a dead end, because there is no card there to step onto and therefore no
   scroll to bring them to life. Measuring against the scroller instead always answers. */

/*
 * One lane per mounted screen, not one global lane.
 *
 * The rows on the old Home screen and the rows on the new one share nothing. When they shared a single
 * queue, the old screen's teardown ran *after* the new screen had already queued its rows — the route
 * change builds the new screen first, then disposes the old one — so every Home press emptied the new
 * queue and left fourteen shelves with no cards in them. A lane keyed by the screen element is the
 * smallest way to make teardown local.
 */
const lanes = new Map(); // root element -> { scroller, rows, frame, preloadPx, onScroll }

/* The window is measured in rows rather than pixels so it behaves the same on a poster shelf and on a
   shorter landscape one. Two rows above and two below the visible ones is enough for every D-pad move
   (the mount preload already covers the immediate neighbour) without keeping the whole fourteen-row
   page of cards alive. */
const RECYCLE_ROWS_ABOVE = 2;
const RECYCLE_ROWS_BELOW = 2;

function laneFor(root) {
  let lane = lanes.get(root);
  if (!lane) {
    lane = { scroller: root, rows: [], frame: 0, preloadPx: 1200, onScroll: null, lastScroll: 0 };
    lanes.set(root, lane);
  }
  return lane;
}

/* Scroll below this many pixels is ignored — a micro-adjustment does not change which rows are near
   the viewport, so there is no point forcing a full layout read for it. Keeps the main thread free
   during fast D-pad walks and touch scrolls. */
const SCROLL_DELTA_PX = 4;

function rowHoldsFocus(node) {
  const held = getFocus();
  if (held && node.contains(held)) return true;
  const active = document.activeElement;
  return !!(active && node.contains(active));
}

/** Ask a shell with no cards yet to fill itself. The promise owner schedules the next pump when it lands. */
function ensureRow(node, lane) {
  if (!node.__ensure || node.__ensuring) return;
  node.__ensuring = true;
  let pending = null;
  try { pending = node.__ensure(); }
  catch (e) { node.__ensuring = false; return; }
  const settled = () => {
    node.__ensuring = false;
    // Home's filler turns itself into a real __mount and calls lazyMount; a future filler may not. If it
    // left items behind, one more pump is enough to mount them, and an empty shelf never loops.
    if ((node.__items || []).length) schedule(lane);
  };
  if (pending && typeof pending.then === 'function') pending.then(settled, settled);
  else settled();
}

/** Build a row's card DOM from the items it already carries. Never fetches and never changes the shell. */
function mountRow(node) {
  if (!node || node.__mounted) return false;
  if (!(node.__items || []).length || typeof node.__mount !== 'function') return false;
  if (node.__list) clear(node.__list);
  const list = node.__mount(node.__items);
  const old = node.__list;
  if (list) {
    // A row plugin is free to build a fresh list (home's late-filled shelves do). Put it where the old
    // one stood instead of appending a second rail under the heading.
    if (old && old !== list && old.isConnected) old.replaceWith(list);
    node.__list = list;
  } else if (!node.__list) {
    node.__list = node.querySelector('.cards');
  }
  node.__mounted = true;
  return true;
}

/**
 * Drop a row's cards but leave the row and its `.cards` box in place. `.cards:empty` reserves the full
 * card height plus the rail's vertical padding, so the page height, the scroll position and every row
 * below stay put. A row holding the ring is never recycled: removing the element under the viewer's
 * finger is how a remote ends up with nowhere to go.
 */
function unmountRow(node) {
  if (!node || !node.__mounted || rowHoldsFocus(node)) return false;
  const list = (node.__list && node.__list.isConnected) ? node.__list : node.querySelector('.cards');
  if (list) clear(list);
  node.__mounted = false;
  return true;
}

function pump(lane) {
  lane.frame = 0;
  if (!lane.scroller || !lane.rows.length) return;

  // A shelf that answered empty removes itself from the page. Forget it rather than measuring it forever.
  if (lane.rows.some((node) => !node.isConnected)) {
    lane.rows = lane.rows.filter((node) => node.isConnected);
    if (!lane.rows.length) return;
  }

  const vb = lane.scroller.getBoundingClientRect();
  const mountTop = vb.top - lane.preloadPx;
  const mountBottom = vb.bottom + lane.preloadPx;
  const rects = new Array(lane.rows.length);
  let firstVisible = -1;
  let lastVisible = -1;
  let nearest = -1;
  let nearestDist = Infinity;

  for (let i = 0; i < lane.rows.length; i++) {
    const r = lane.rows[i].getBoundingClientRect();
    rects[i] = r;
    if (r.bottom > vb.top && r.top < vb.bottom) {
      if (firstVisible < 0) firstVisible = i;
      lastVisible = i;
    }
    // When nothing overlaps the viewport (the billboard can fill it), keep the nearest row as the anchor
    // so the window still has a centre instead of collapsing to the first shelf of the page.
    const dist = r.top > vb.bottom ? r.top - vb.bottom : (r.bottom < vb.top ? vb.top - r.bottom : 0);
    if (dist < nearestDist) { nearestDist = dist; nearest = i; }
  }
  if (nearest < 0) return;
  if (firstVisible < 0) { firstVisible = nearest; lastVisible = nearest; }

  const keepFrom = Math.max(0, firstVisible - RECYCLE_ROWS_ABOVE);
  const keepTo = Math.min(lane.rows.length - 1, lastVisible + RECYCLE_ROWS_BELOW);

  let changed = false;
  for (let i = 0; i < lane.rows.length; i++) {
    const node = lane.rows[i];
    const r = rects[i];
    const near = r.bottom >= mountTop && r.top <= mountBottom;
    // Mount everything in the keep window, not only what is already near: the row above the ring has to
    // exist before the viewer presses Up, and a row that is about to become visible should not be built
    // on the same frame it arrives. The pixel preload still catches a row whose geometry reaches the
    // viewport before its index enters the window.
    const wanted = near || (i >= keepFrom && i <= keepTo);
    if (wanted) {
      if (!node.__mounted) {
        if (mountRow(node)) changed = true;
        else ensureRow(node, lane);
      }
    } else if (node.__mounted) {
      if (unmountRow(node)) changed = true;
    }
  }
  // A mount or unmount can move everything below it. Look again next frame; with the shell's height kept
  // this usually settles in one pass, and an unmount never happens inside the mount window.
  if (changed) schedule(lane);
}

function schedule(lane) { if (!lane.frame) lane.frame = requestAnimationFrame(() => pump(lane)); }

function detach(lane) {
  if (lane.frame) { cancelAnimationFrame(lane.frame); lane.frame = 0; }
  if (lane.scroller && lane.onScroll) lane.scroller.removeEventListener('scroll', lane.onScroll);
  lane.onScroll = null;
  lane.rows.length = 0;
}

export function lazyMount(rowNode, { root = null, preload = '1200px' } = {}) {
  if (!rowNode || rowNode.__mounted) return;
  if (!rowNode.__ensure && !(rowNode.__items || []).length) return;
  if (!root) {
    if (!mountRow(rowNode) && rowNode.__ensure) rowNode.__ensure();
    return;
  }
  const lane = laneFor(root);
  if (!lane.onScroll) {
    lane.onScroll = () => {
      const now = lane.scroller.scrollTop;
      const delta = Math.abs(now - lane.lastScroll);
      if (delta < SCROLL_DELTA_PX) return;
      lane.lastScroll = now;
      schedule(lane);
    };
    lane.scroller.addEventListener('scroll', lane.onScroll, { passive: true });
  }
  lane.preloadPx = Math.max(0, parseFloat(preload) || 1200);
  if (lane.rows.indexOf(rowNode) < 0) lane.rows.push(rowNode);
  schedule(lane);
  // A row can enter the window because a sibling mounted or an image changed the page height, not only
  // because the viewer scrolled. One deferred look catches that without a permanent timer.
  setTimeout(() => { if (lane.scroller) schedule(lane); }, 180);
}

/** Drop one screen's lane, or every lane when no screen is named. */
export function dropMountedRows(root = null) {
  if (root) {
    const lane = lanes.get(root);
    if (lane) { detach(lane); lanes.delete(root); }
    return;
  }
  for (const lane of lanes.values()) detach(lane);
  lanes.clear();
}

/* ------------------------------------------------------------------ billboard */

/**
 * The billboard is the `hero` row drawn as one big still instead of as cards — the same registry, a
 * different renderer. Its shape lives here so the home screen only says "this row is a hero row" and then
 * rotates through what the hub put in it.
 *
 * Every line under the picture is a field the hub sent for this tile: the title's own lettering, the
 * number its addons rated it by, the place the hub gave it on its featured board, the story, and the
 * date, genre and length it carries. A tile without one of those has no line for it. A word invented on
 * the billboard is a claim about a title that nobody in the house can check.
 */

/**
 * The number the hub gave a tile, in the unit the hub said it in. `rating` is the field rows/hero.js puts
 * on a billboard tile; an object is read as { value, source }, a bare number as the value alone.
 */
export function ratingOf(item) {
  const r = item.rating;
  if (r === undefined || r === null) return null;
  const value = Number(typeof r === 'object' ? r.value : r);
  if (!Number.isFinite(value) || value <= 0) return null;
  const source = (typeof r === 'object' && r.source) ? String(r.source) : 'Rating';
  return { value, source };
}

/** "Jan 2026" — the month and year the hub dated this title with, never a day it cannot know. */
function monthYear(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  try { return new Date(n).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }); }
  catch (e) { return ''; }
}

/** How many seasons the hub's own episode list covers. */
function seasonCount(item) {
  // A shelf tile carries the count the hub computed before it dropped the episode array (the array
  // belongs to the detail record, not to a poster). Older payloads still send `episodes`.
  const precomputed = Number(item && item.seasonCount);
  if (Number.isFinite(precomputed) && precomputed > 0) return precomputed;
  if (!Array.isArray(item.episodes) || !item.episodes.length) return 0;
  const seen = new Set();
  for (const e of item.episodes) seen.add(e && e.season !== undefined ? e.season : 1);
  return seen.size;
}

export function billboard(row, ctx) {
  const max = token('hero', 'maxItems', 5);
  const items = (row.items || []).slice(0, max);
  const slot = el('div', { class: 'billboard', dataset: { row: row.id } });
  const arts = el('div', { class: 'bb-arts' });
  items.forEach((item, i) => {
    /* Only one backdrop is ever on screen; the other four wait their turn. On a phone that is four image
       fetches and four decodes held until the hero actually turns — the first slide stays eager because it
       is the largest thing on the page and the one a viewer sees before anything else. */
    arts.appendChild(el('div', { class: 'bb-art' },
      el('img', {
        src: imageUrl((ctx.fixedFeaturedOrder ? item.backdrop : item.poster) || item.poster || item.backdrop || ''),
        alt: '', decoding: 'async',
        loading: i === 0 ? 'eager' : 'lazy',
      }),
      el('div', { class: 'scrim' })));
  });
  const preview = el('div', { class: 'preview' }, el('div', { class: 'scrim' }));
  const text = el('div', { class: 'bb' });
  /* Rotation status, not a control: the dots say which of the hub's tiles is up and how many there are.
     They stay outside `.bb-btns` because home.js re-registers that band after every turn and treats one
     step down from it as the way onto the first shelf — a second line of small targets along the bottom
     edge would sit in that step. A mouse can still click one. */
  const dots = el('div', { class: 'bb-dots', 'aria-hidden': 'true' });
  for (let i = 0; i < items.length; i++) {
    dots.appendChild(el('button', { class: 'bb-dot', type: 'button', tabindex: '-1', onclick: () => setItem(i) }));
  }
  slot.appendChild(arts);
  slot.appendChild(preview);
  slot.appendChild(text);
  slot.appendChild(dots);

  let index = -1;
  const paintItem = (i) => {
    const item = items[i];
    if (!item) return false;
    index = i;
    for (let k = 0; k < arts.children.length; k++) arts.children[k].classList.toggle('on', k === i);
    for (let k = 0; k < dots.children.length; k++) dots.children[k].classList.toggle('on', k === i);

    const on = inMyList(item.identity);
    const prevQueue = text.querySelector('.bb-thumbs');
    const prevScroll = prevQueue?.scrollLeft || 0;
    const heldAt = prevQueue?.contains(document.activeElement) ? document.activeElement.dataset.at : null;
    clear(text);
    // The kicker is the sheet's first line: whose shelf this is, and what kind of thing it is holding.
    const kind = item.type === 'live' ? 'Live TV' : item.type === 'series' ? 'Series' : 'Movie';
    text.appendChild(el('div', { class: 'kicker' }, el('b', { text: 'Scenix' }), el('span', { text: kind })));
    // The title as artwork when the hub has lettering for it, and as heavy type when it does not.
    if (item.logo && !ctx.fixedFeaturedOrder) {
      const logo = el('img', { class: 'logo', src: imageUrl(item.logo, 560), alt: item.title || '' });
      // A logo is a remote picture. When it 404s or the CDN is down, the title has to fall back to type,
      // not disappear: a billboard with no name is a poster, not a product.
      logo.addEventListener('error', () => logo.replaceWith(el('h1', { text: item.title || '' })));
      text.appendChild(logo);
    } else text.appendChild(el('h1', { text: item.title || '' }));

    const rating = ratingOf(item);
    if (feature('heroRating') && (rating || Number(item.match) > 0)) {
      const line = el('div', { class: 'bb-rating' });
      line.appendChild(el('span', { class: 'rsrc', text: rating ? rating.source : 'Match' }));
      if (rating) {
        line.appendChild(el('span', { class: 'rnum', text: rating.value.toFixed(1) }));
        line.appendChild(icon('star', { solid: true }));
      } else {
        /* A hub that has not been rebuilt answers with `match` only — the same addon signal in per-cent —
           so it is printed as a percentage instead of being dressed up as a star score. */
        line.appendChild(el('span', { class: 'rnum', text: `${item.match}%` }));
      }
      if (evidenced(item) && item.maturity) line.appendChild(el('span', { class: 'matbox', text: item.maturity }));
      else if (evidenced(item) && Number(item.minAge) > 0) line.appendChild(el('span', { class: 'matbox', text: `${item.minAge}+` }));
      text.appendChild(line);
    }

    // Where the hub put this title on its own featured board, when the hub said so.
    const board = item.board;
    if (board && Number.isFinite(Number(board.rank))) {
      text.appendChild(el('div', { class: 'trend' },
        el('b', { text: `#${board.rank}` }), el('span', { text: board.list || '' })));
    }

    if (item.overview) text.appendChild(el('div', { class: 'sub', text: item.overview }));
    /* Who is in it, out of the same record the title page reads. A billboard that says "2026 · Drama" is a
       poster; the names are what make it a recommendation, and they were missing because nothing asked. */
    if (feature('heroCast')) {
      const names = castNames(item, 3);
      if (names.length) {
        text.appendChild(el('div', { class: 'bb-cast' },
          el('span', { class: 'lbl', text: 'With' }), el('b', { text: names.join(', ') })));
      }
    }

    /* The buttons, the hub's own date line and the queue of the hub's other tiles are one block:
       `.bb-btns` is the band the remote walks inside the billboard, and a focusable control left outside it
       opens a band of its own whose box covers the whole picture. The date and the queue are told to take
       the full width, which puts them on lines under the buttons instead of beside them. */
    const btns = el('div', { class: 'bb-btns' },
      scenixButton({ sizeClass: 'big', label: 'Play', leading: 'play',
        dataset: { act: 'play' }, press: () => ctx.play(item) }),
      feature('heroTrailer') ? scenixButton({ sizeClass: 'big', kind: 'ghost',
        label: 'Trailer', leading: 'film', dataset: { act: 'trailer' },
        press: () => openTrailer(item, ctx) }) : null,
      scenixButton({ sizeClass: 'big', kind: 'ghost', label: on ? `In ${listName(item.identity)}` : listName(item.identity),
        leading: on ? 'check' : 'plus', dataset: { act: 'list' },
        press: async () => { await ctx.list(item); setItem(index); } }),
      el('button', {
        class: 'round', type: 'button', dataset: { act: 'info' }, 'aria-label': 'More info', onclick: () => ctx.open(item),
      }, icon('info')));
    /* Like and dislike sit in the same band as the other verbs on purpose: a control left outside
       `.bb-btns` becomes a focus band of its own whose box covers the whole picture (see above), and a
       mouse or a finger needs them as reachable as Play. */
    if (feature('heroRate')) btns.appendChild(reactionControl(item, { label: item.title || 'this title' }));

    const meta = [];
    meta.push(monthYear(item.releasedAt) || (item.year ? String(item.year) : ''));
    if (Array.isArray(item.genres) && item.genres[0]) meta.push(item.genres[0]);
    const seasons = seasonCount(item);
    if (seasons) meta.push(`${seasons} Season${seasons === 1 ? '' : 's'}`);
    else if (Number(item.durationMs) > 0) meta.push(runtime(item.durationMs));
    const shown = meta.filter(Boolean);
    if (shown.length) btns.appendChild(el('div', { class: 'bb-meta', text: shown.join('  ·  ') }));

    /* The tiles the hub queued behind the one that is up, in the hub's order wrapped around, each wearing
       the wide art the hub carries for it and nothing else: a name repeated under a picture of itself is a
       caption, and the line above already says it. The first is the tile on the screen — the largest, ringed
       in the brand colour — and the two behind it step down beside it, bottom aligned. `data-nav="h"` makes
       the row its own band, so one step down from the buttons is the next tile and one more step is the
       first shelf, instead of the queue being skipped over. */
    const queue = el('div', { class: 'bb-thumbs', 'data-nav': 'h', 'aria-label': 'Featured titles' });
    const count = ctx.fixedFeaturedOrder ? items.length : Math.min(3, items.length);
    for (let k = 0; k < count; k++) {
      const at = ctx.fixedFeaturedOrder ? k : (i + k) % items.length;
      const selected = at === i;
      const tile = el('button', {
        class: 'bb-thumb' + (selected ? ' on' : ''), type: 'button',
        dataset: { at: String(at) }, 'aria-label': items[at].title, 'aria-pressed': String(selected),
        onclick: () => setItem(at),
      });
      // The hub's shared art helper: a tile whose picture is missing stays an empty panel rather than
      // becoming a broken-image icon in the middle of the billboard.
      art(tile, items[at].poster || items[at].backdrop, items[at].title);
      wireCardOptions(tile, null, items[at], ctx);
      queue.appendChild(tile);
    }
    btns.appendChild(queue);
    text.appendChild(btns);
    queue.scrollLeft = prevScroll;

    /* The Like/Dislike pair rides inside `.bb-btns` on purpose (see above), but its buttons wear no
       `.btn` or `.round` class — without them named here the reactions were the one control in the band
       the ring could never reach, while a mouse could. */
    for (const b of text.querySelectorAll('.btn, .round, .bb-thumb, .bb-btns .rate .r')) focusable(b);
    // A turn of the billboard carries the ring to the same tile in its new position, so the remote is never
    // left holding a node that has just been thrown away.
    if (heldAt !== null) {
      const again = queue.querySelector(`.bb-thumb[data-at="${heldAt}"]`);
      if (again) again.focus();
    }
    return true;
  };
  // One turn of the billboard. Art has always cross-faded by class; what a timed rotation adds is the
  // copy column leaving and arriving with it, so the sheet turns as one picture instead of a new set of
  // words snapping in over the old art. A press-driven turn — a dot, a thumbnail, a My List toggle —
  // still paints instantly: an instant answer to the remote is not a trailer beat.
  const HALF_FADE_MS = Math.max(80, Math.round(token('hero', 'rotateFadeMs', 500) / 2));
  let swapTimer = null;
  const setItem = (i, fade = false) => {
    if (swapTimer) { clearTimeout(swapTimer); swapTimer = null; }
    if (!fade || prefersReducedMotion()) return paintItem(i);
    if (!items[i]) return false;
    text.classList.add('swapping');
    swapTimer = setTimeout(() => {
      swapTimer = null;
      paintItem(i);
      text.classList.remove('swapping');
    }, HALF_FADE_MS);
    return true;
  };
  setItem(0);
  slot.__items = items;
  slot.__setItem = setItem;
  slot.__previewSlot = preview;
  slot.__index = () => index;
  return slot;
}
