/* ==========================================================================
   packages/shell-web/screens/home.js - composition only.

   Billboard + chip rail + rails composed from the source port's facts. When
   no profile is picked, the gate renders instead (W4: the gate never shows
   the previous profile's history - not even a skeleton of it).
   ========================================================================== */

import { attachArt } from '../art.js';
import { icon } from '../icons.js';
/* r303: the entrance kit rides the one motion owner - gate tiles pop, the
   billboard copy announces each activating slide, shelf rows rise as units. */
import { gateIn, heroCopyIn, railRowsIn, reducedMotion } from '../motion.js';
import { HOME_SOURCE_HUB, HOME_SOURCE_MOCK, HOME_SOURCE_PROBING, HOME_SOURCE_SLOW } from '../hub-source.js';
import { isMyList, toggleMyList } from '../mylist.js';
import { makeCard, fmtDuration } from '../card-factory.js';
/* r298: the gate asks for a PIN before loading any profile that has one set. */
import { openPinpad } from '../pinpad.js';
/* r328: the first-meet hint quotes digits only when they satisfy the one digit
   rule, so core/pin-rule.js stays the single definition of a valid number. */
import { validPin } from '../../core/pin-rule.js';

/* r328: the ONE owner of "which profile numbers this browser has already met".
   Device knowledge, not row knowledge: profile-store.js owns the rows and their
   digits, household-lock.js owns the Settings PIN session half; neither may grow
   a parallel met-list. Persistent on purpose - "first visit here" means per
   browser lifetime, not per boot - and silent-degrade like every other key. */
const MET_KEY = 'scenix.pin.met';
function readMet() {
  try {
    const raw = localStorage.getItem(MET_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function markMet(id) {
  const met = readMet();
  if (met.includes(id)) return;
  met.push(id);
  try {
    localStorage.setItem(MET_KEY, JSON.stringify(met));
  } catch {
    /* private mode: the hint shows again next visit, honestly degraded */
  }
}

function metaSpan(cls, text) {
  const s = document.createElement('span');
  if (cls) s.className = cls;
  s.textContent = text;
  return s;
}

/* The genre a row leads with: the most common genre among its titles, ties
   broken by fixture order. Browse presets with it; the chip stays pressable,
   so a preset is always clearable. */
function dominantGenre(items) {
  const counts = new Map();
  for (const it of items) {
    for (const g of it.genres || []) counts.set(g, (counts.get(g) || 0) + 1);
  }
  let best = null;
  let bestN = 0;
  for (const [g, n] of counts) {
    if (n > bestN) {
      best = g;
      bestN = n;
    }
  }
  return best;
}

/* r200: the private makeCard lived here until the consolidation wave gave the
   wiring one owner (card-factory.js). Rail shapes stay visible at the call
   site: continue rail wide, shelves portrait, reco grid portrait. */

/* r160 scratch rebuild: the chip rail is retired here. The reference home has
   no chip strip between hero and shelves, so rendering one was extra chrome
   the owner called out. The rules in shell.css carry a tombstone comment. */

/* ==========================================================================
   r160 scratch rebuild: the billboard is ported off dxbi.plugin.js:1233-1323
   and dxbi.theme.css section 6 (893-1264), not tweaked off the old stage
   copy. One slide per candidate (art + copy), the three-layer shade and the
   progress ticks are siblings above them, rotation crossfades under a slow
   ken-burns zoom, and every number in shell.css cites the reference.
   ========================================================================== */
const HERO_INTERVAL_MS = 9000; /* dxbi.plugin.js:1242 default when unset */
let heroTimer = null;
/* r160 paint budget for the hub rows GET. The endpoint timeout in hub-port is
   35s by design (cold upstream builds), and a first paint that waits on it
   leaves the gate - or a blank well - up for half a minute on every cold hub.
   This budget owns only "how long this render waits"; the truth owner stays
   hub-port, whose late flip still re-renders through sc-hub-status. */
const SLOW_ROWS_MS = 2500;
const SLOW_ROWS = Symbol('slow-rows');
/* r167 paint budget for the presence probe itself (see renderHome): a healthy
   hub answers inside it, so warm visits keep painting straight through with no
   extra frame; only cold or dead hubs ship the in-flight shelf early. */
const PROBE_PAINT_MS = 1500;
/* r167: the in-flight shelf may self-correct at most once per cold episode.
   The first pass paints the probing line and hands the verdict to one bounded
   re-render; a second pass in the same episode stops racing and simply waits
   the probe out, so a permanently dead hub terminates on the mock line
   instead of cycling probing -> re-render -> probing forever. Reset whenever a
   real hub verdict paints, keeping each cold episode to one extra cycle. */
let probingRepainted = false;
/* r167: same bounded shape for the rows budget. SLOW_ROWS_MS loses the race
   before the endpoint timeout can answer, so a refusal landing in that gap
   used to leave the "still arriving" line standing on a shelf the hub had
   already given up on. One correction re-render per cold episode turns that
   silence into either the late rows or the honest mock line - never a third
   loop, because the second pass simply awaits the settlement it already owns. */
let rowsSlowRepainted = false;

function billboard(ctx, items) {
  const el = document.createElement('section');
  el.className = 'sc-billboard';
  el.setAttribute('aria-label', `Featured: ${items[0].title}`);
  el.style.setProperty('--hero-interval', `${HERO_INTERVAL_MS / 1000}s`);
  /* Theme section 6 lite-mode analogue: reduced motion kills the zoom and the
     tick fill, and with them the auto-rotation clock. r284: the flag is asked
     of its owner (motion.js, same tree) instead of a second inline matchMedia
     read - addons.js and mylist.js already import this module the same way. */
  if (reducedMotion()) el.classList.add('is-static');

  const slides = items.map((item, i) => {
    const slide = document.createElement('div');
    slide.className = 'sc-bill__slide';
    slide.dataset.i = String(i);

    const backdrop = document.createElement('div');
    backdrop.className = 'sc-bill__backdrop';
    backdrop.style.setProperty('--hue-a', String(item.posterSpec.hueA));
    backdrop.style.setProperty('--hue-b', String(item.posterSpec.hueB));
    /* The gradient stage-light stays under the image as the honest floor:
       art.js removes a failing img and this layer stands alone. */
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.fetchPriority = i === 0 ? 'high' : 'low';
    attachArt(img, item.backdrop || item.poster, item.backdropFallback || item.posterFallback);
    backdrop.append(img);

    /* Sheet screen 02 lines 196-204: one lime status badge, then a single dim
       fact line where the sheet writes "Original Series". There is no meta
       strip under the title there - rating and genres ride the cards, not the
       hero - so the IMDb chip and genre trio retire from this surface. */
    const kind = item.kind === 'series' ? 'Series' : item.kind === 'movie' ? 'Film' : null;
    const facts = [];
    if (kind) facts.push(kind);
    if (item.year) facts.push(String(item.year));
    if (item.durationMin) facts.push(fmtDuration(item.durationMin));

    const content = document.createElement('div');
    content.className = 'sc-bill__content';
    /* Sheet screen 02 badge row: lime status chip + glass format chip. The
       kind lives here now, not twice in the meta strip below the title. */
    const chips = document.createElement('div');
    chips.className = 'sc-bill__chips';
    const status = document.createElement('span');
    status.className = 'sc-bill__chip sc-bill__chip--lime';
    /* The two reference sheets disagree on this badge: desktop sheet 02 prints
       "Now Streaming", handheld sheet 05 prints "TRENDING". home.js owns the
       chip, so it answers per viewport at build time instead of forking a
       second copy of the string elsewhere. */
    status.textContent = window.matchMedia('(max-width: 760px)').matches
      ? 'Trending'
      : 'Now streaming';
    chips.append(status);
    if (facts.length) {
      /* The sheet's second slot is plain dim text, not a glass pill. */
      const kindLine = document.createElement('span');
      kindLine.className = 'sc-bill__kind';
      kindLine.textContent = facts.join(' · ');
      chips.append(kindLine);
    }
    const title = document.createElement('h1');
    title.className = 'sc-bill__title';
    title.textContent = item.title;
    content.append(chips, title);
    if (item.synopsis) {
      const desc = document.createElement('p');
      desc.className = 'sc-bill__desc';
      desc.textContent = item.synopsis;
      content.append(desc);
    }

    const actions = document.createElement('div');
    actions.className = 'sc-bill__actions';
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'sc-billplay';
    play.setAttribute('aria-label', `Play ${item.title}`);
    const playSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    playSvg.setAttribute('viewBox', '0 0 24 24');
    playSvg.setAttribute('aria-hidden', 'true');
    const playPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    playPath.setAttribute('d', 'M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z');
    playPath.setAttribute('fill', 'currentColor');
    playSvg.append(playPath);
    const playLabel = document.createElement('span');
    /* Sheet screen 02 line 208 names the primary pill "Watch Now". */
    playLabel.textContent = 'Watch Now';
    play.append(playSvg, playLabel);
    play.addEventListener('click', () => ctx.navigate(`#/player/${encodeURIComponent(item.id)}`));

    /* Sheet screen 02 lines 214-223: the second pill is "My Library" with a
       plus glyph, and it really saves - this pill and the card star write the
       same list through mylist.js, so both stay honest about state. */
    const lib = document.createElement('button');
    lib.type = 'button';
    lib.className = 'sc-billinfo';
    const libSync = () => {
      const saved = isMyList(item.id);
      lib.setAttribute('aria-pressed', saved ? 'true' : 'false');
      lib.title = saved
        ? `Remove ${item.title} from My list`
        : `Save ${item.title} to My list`;
    };
    libSync();
    const libSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    libSvg.setAttribute('viewBox', '0 0 24 24');
    libSvg.setAttribute('fill', 'none');
    libSvg.setAttribute('stroke', 'currentColor');
    libSvg.setAttribute('stroke-width', '2');
    libSvg.setAttribute('stroke-linecap', 'round');
    libSvg.setAttribute('aria-hidden', 'true');
    const libV = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    libV.setAttribute('d', 'M12 5v14');
    const libH = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    libH.setAttribute('d', 'M5 12h14');
    libSvg.append(libV, libH);
    const libLabel = document.createElement('span');
    libLabel.textContent = 'My Library';
    lib.append(libSvg, libLabel);
    lib.addEventListener('click', () => {
      const saved = toggleMyList(item.id);
      libSync();
      ctx.toast('My list', `${item.title} ${saved ? 'saved' : 'removed'}.`, 'neutral');
    });

    actions.append(play, lib);
    content.append(actions);
    slide.append(backdrop, content);
    return slide;
  });

  /* Sheet screen 02 lines 195-196 stack two veils over the art: a side scrim
     fading to transparent mid-frame, and a bottom melt into the page bg. Two
     nodes, two gradients, stop-for-stop off the sheet. */
  const veilR = document.createElement('div');
  veilR.className = 'sc-bill__veil-r';
  const veilT = document.createElement('div');
  veilT.className = 'sc-bill__veil-t';
  const dotsBox = document.createElement('div');
  dotsBox.className = 'sc-bill__dots';
  dotsBox.hidden = items.length < 2;
  items.forEach((item, i) => {
    const d = document.createElement('button');
    d.type = 'button';
    d.className = 'sc-bill__dot';
    d.dataset.i = String(i);
    d.setAttribute('aria-label', `Show ${item.title}`);
    dotsBox.append(d);
  });
  el.append(...slides, veilR, veilT, dotsBox);

  let index = 0;
  const dots = [...dotsBox.children];
  const schedule = () => {
    clearTimeout(heroTimer);
    if (items.length < 2 || el.classList.contains('is-static')) return;
    heroTimer = setTimeout(() => {
      if (!el.isConnected) return; /* route changed under us: drop the clock */
      show(index + 1, false);
    }, HERO_INTERVAL_MS);
  };
  const show = (next, instant) => {
    index = (next + items.length) % items.length;
    el.classList.toggle('is-first', !!instant);
    slides.forEach((slide, n) => {
      const bd = slide.firstElementChild; /* .sc-bill__backdrop */
      if (n === index) {
        if (!slide.classList.contains('is-active')) {
          bd.classList.remove('kb');
          void bd.offsetWidth; /* restart the slow zoom from the beginning */
          bd.classList.add('kb');
        }
        slide.classList.add('is-active');
      } else if (slide.classList.contains('is-active')) {
        slide.classList.remove('is-active');
        setTimeout(() => bd.classList.remove('kb'), 1400); /* keep zooming while it fades */
      }
    });
    dots.forEach((d, n) => {
      d.classList.remove('is-active');
      if (n === index) {
        void d.offsetWidth; /* restart the progress fill */
        d.classList.add('is-active');
      }
    });
    /* r303: the slide that just took the stage announces its copy - first
       paint and every rotation. Only the ACTIVE slide animates; hidden
       slides stay untouched. Reduced motion and a missing vendor are the
       effect's own guards, so the call is unconditional here. */
    heroCopyIn(slides[index].querySelector('.sc-bill__content'));
    if (!instant) {
      const nxt = items[(index + 1) % items.length];
      const url = nxt.backdrop || nxt.poster;
      if (url) { const pre = new Image(); pre.src = url; }
    }
    schedule();
  };
  el.addEventListener('click', (e) => {
    const dot = e.target.closest('.sc-bill__dot');
    if (dot) show(Number(dot.dataset.i), false);
  });
  show(0, true);
  return el;
}

/* The profile gate. Every profile is one tap away; the shelf behind it is
   that profile's only. Layout follows ecosystem-sheet screen 01: brand lockup
   pinned top-left, the question over the shelf, and one big rounded-square
   colour tile per profile - the remembered profile carries the white border
   and the violet glow, the rest sit dim until the hand reaches for them. */
/* Presentation only. Whether this screen exists at all is renderHome's call
   (single-profile law below), so gate receives the rows instead of refetching
   them - one source per render, same rule the rails follow. Layout stays
   ecosystem-sheet screen 01: lockup top-left, question over the shelf, one
   rounded-square colour tile per profile. */
function gate(ctx, profiles) {
  const el = document.createElement('section');
  el.className = 'sc-gate';

  /* The lockup reuses the nav's classes so the wordmark lives in exactly one
     stylesheet voice; positioning is the gate's own business. */
  const brand = document.createElement('div');
  brand.className = 'sc-nav__brand sc-gate__brand';
  brand.append(document.createElement('sc-brand'));
  const word = document.createElement('span');
  word.className = 'sc-nav__word';
  word.textContent = 'SCENIX';
  brand.append(word);

  const head = document.createElement('div');
  head.className = 'sc-gate__head';
  const t = document.createElement('h1');
  t.className = 'sc-gate__title';
  t.textContent = "Who's watching?";

  const note = document.createElement('p');
  note.className = 'sc-gate__note';
  note.textContent =
    'Each profile keeps its own history. Scenix shows the profile you pick - nothing from another profile, not even a hint of it.';
  /* r328: dx.bi never walls a first-run user behind knowledge they cannot have
     (CHANGELOG L329: the parental PIN is opt-in). A fixture-locked household
     does wall them, so the lock model is taught BEFORE the pad opens - but only
     while a locked face actually exists, so an unlocked household never reads
     about a lock nobody wears. */
  if (profiles.some((p) => p.pinSet)) {
    note.textContent +=
      ' A face wearing the lock badge asks for its number first; Manage Profiles lists and sets every number.';
  }
  head.append(t, note);

  const row = document.createElement('div');
  row.className = 'sc-gate__row';
  let saved = '';
  try { saved = localStorage.getItem('scenix.profile') || ''; } catch { /* private mode: session-only */ }
  for (const p of profiles) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-gate__btn';
    b.dataset.profile = p.id;
    if (p.id === saved) b.dataset.active = '1';

    /* r298: locked-profile tiles carry a corner badge so users see at a glance which ones ask for a number. */
    const tile = document.createElement('span');
    tile.className = 'sc-gate__tile';
    tile.style.background = p.swatch;
    /* r264: focus.js resolves [data-ring-anchor] when present, so the ring
       hugs this swatch instead of caging the whole tile-plus-label button. */
    tile.dataset.ringAnchor = '1';
    /* Sheet L144-148: the kids tile carries a smiley glyph, not a letter. */
    if (p.kids) {
      tile.append(icon('smiley', 96));
    } else {
      tile.textContent = p.name.slice(0, 1);
    }

    /* r298: locked-profile tiles carry a corner badge so users see at a glance which ones ask for a number. */
    if (p.pinSet) {
      const lockBadge = document.createElement('span');
      lockBadge.className = 'sc-gate__lock';
      lockBadge.title = 'PIN required';
      lockBadge.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zM9 8V6c0-1.66 1.34-3 3-3s3 1.34 3 3v2H9z"/></svg>`;
      tile.append(lockBadge);
    }

    const nm = document.createElement('span');
    nm.className = 'sc-gate__name';
    nm.textContent = p.name;

    b.append(tile, nm);
    /* r298: locked profiles ask for their number first; unlock or cancel decides if we load. */
    b.addEventListener('click', async () => {
      const alreadyIn = p.id === saved && p.pinSet;
      
      if (p.pinSet && !alreadyIn) {
        /* r328: first meet on this browser discloses the stored number in the
           pad's own sub sentence (pinpad opts.hint); later meets stay quiet so
           the pad keeps working as a real secret for anyone who already knows.
           Rows without plain digits (hub-shipped profiles that keep secrets
           server-side, user-added faces) simply get no hint - condition, not flag. */
        const known = typeof p.pin === 'string' && validPin(p.pin);
        const hint =
          known && !readMet().includes(p.id)
            ? `First visit here: ${p.name}'s number is ${p.pin}.`
            : '';
        markMet(p.id);
        const ok = await openPinpad({
          mode: 'verify',
          title: `${p.name}'s PIN`,
          sub: 'Enter the digits for this profile.',
          wrongMsg: `That number is not on ${p.name}.`,
          okLabel: 'Unlock',
          hint,
          check: (pin) => ctx.source.verifyProfilePin(p.id, pin),
        });
        
        if (!ok) return; /* user cancelled or wrong number - do nothing */
      }
      
      ctx.profile = p;
      try { localStorage.setItem('scenix.profile', p.id); } catch { /* private mode: session-only */ }
      ctx.toast('Profile loaded', `Showing only ${p.name}'s shelf.`, 'match');
      ctx.navigate('#/home');
    });
    row.append(b);
  }

  /* Sheet L150-155: the Add Profile tile closes the row - dashed surface tile,
     plus glyph, dim like every unselected column until the hand reaches. */
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'sc-gate__btn sc-gate__btn--add';
  const addTile = document.createElement('span');
  addTile.className = 'sc-gate__tile sc-gate__tile--add';
  addTile.dataset.ringAnchor = '1';
  addTile.append(icon('plus', 48));
  const addName = document.createElement('span');
  addName.className = 'sc-gate__name';
  addName.textContent = 'Add Profile';
  add.append(addTile, addName);
  add.addEventListener('click', () => ctx.navigate('#/add'));
  row.append(add);

  /* Sheet L158: Manage Profiles ghost pill, mt-20, inverts on hover. */
  const manage = document.createElement('button');
  manage.type = 'button';
  manage.className = 'sc-gate__manage';
  manage.textContent = 'Manage Profiles';
  manage.addEventListener('click', () => ctx.navigate('#/manage'));

  el.append(brand, head, row, manage);
  /* dx.bi starter-picker law (Who's watching entry, CHANGELOG v2.38 era): the
     selection lands on the remembered viewer, else the first face, so keyboard
     and remote users never tab-hunt past the question they already see.
     r310: this used to focus inside a requestAnimationFrame, which raced the
     screen MOUNT - renderRoute attaches under document.startViewTransition, and
     that update callback runs a frame late, so focus() landed on a detached
     tile and was a silent no-op (measured cold: activeElement stayed BODY, no
     ring on any tile). Mount order belongs to app.js, so the gate only declares
     its target here; swapScreens focuses __scMountFocus right after
     replaceChildren - one owner for WHEN focus may land, whatever the door. */
  el.__scMountFocus = el.querySelector('.sc-gate__btn[data-active="1"]') ||
    el.querySelector('.sc-gate__btn:not(.sc-gate__btn--add)');
  /* r303: tiles pop in on sc-spring the moment the question screen paints.
     Focus above rides preventScroll, so the entrance and the initial focus
     never fight over the viewport. */
  gateIn(el);
  return el;
}

export async function renderHome(ctx) {
  /* The single-profile law lives in app.js boot ("who do we boot as" is one
     decision with one owner, and it must land before the first syncNav - a
     lone-profile enter never navigates, so chrome synced inside this render
     would stay pre-profile). What belongs here is only the presentation half:
     no profile means the question screen, and its rows are fetched once for
     this question only (gate() is synchronous on purpose). */
  if (!ctx.profile) return gate(ctx, await ctx.source.getProfiles());

  /* Wave 12 dual mode: one source per render, never a mix. The probe gates
     the hub endpoints; a hub home that answers builds every rail, the chips
     and the billboard from hub rows, and the state line says so. Anything
     short of a full hub answer falls back to the mock rails with its own
     line - the two never share a screen. */
  /* r167 first-frame honesty: the probe gates everything below, so awaiting it
     bare lets a cold or dead hub hold the whole screen for its full timeout
     (measured cold /healthz windows past 3s, three consecutive aborts in the
     r167 telemetry run). Race the probe against a small paint budget instead:
     a healthy hub answers inside the budget and paints straight through with
     no extra frame, a slow one ships the standalone shelf labelled in-flight
     at the budget mark and corrects itself through sc-hub-status when the
     answer lands. Same race shape as the rows budget below; this is the
     presence gate joining it. */
  let probeTimer = 0;
  const probeP = ctx.hub.probe();
  const probeBudget = new Promise((res) => {
    probeTimer = setTimeout(() => res(null), PROBE_PAINT_MS);
  });
  let st = await Promise.race([probeP, probeBudget]);
  clearTimeout(probeTimer);
  if (st === null) {
    if (probingRepainted) {
      /* Second pass of this episode: no more racing, take the verdict as it
         lands - at most one timeout of waiting, then a terminal honest line. */
      st = await probeP;
    } else {
      probingRepainted = true;
      probeP
        .then(() => {
          if (location.hash.startsWith('#/home')) ctx.navigate('#/home');
        })
        .catch(() => { /* a refusal is a verdict too, handled by the rerender */ });
    }
  }
  if (st && st.present) probingRepainted = false;
  /* Race the rows GET against the paint budget: on a miss this render ships
     the mock shelf labelled SLOW, never a half-waited blank well. The promise
     keeps running underneath; whoever loses the race is simply not this
     screen's business anymore. */
  let homeP = Promise.resolve(null);
  let rowsP = null;
  if (st && st.present) {
    let budgetTimer = 0;
    const budget = new Promise((res) => { budgetTimer = setTimeout(() => res(SLOW_ROWS), SLOW_ROWS_MS); });
    rowsP = ctx.hubSource.getHome();
    homeP = Promise.race([rowsP, budget]).finally(() => clearTimeout(budgetTimer));
  }
  let home = await homeP;
  if (home === SLOW_ROWS) {
    if (rowsSlowRepainted) {
      /* Second pass of this episode: stop racing, take whatever the settlement
         says - late rows swap the shelf, a refusal swaps it to the mock line. */
      home = await rowsP;
      rowsSlowRepainted = false;
    } else {
      rowsSlowRepainted = true;
      rowsP
        .then(() => {
          if (location.hash.startsWith('#/home')) ctx.navigate('#/home');
        })
        .catch(() => { /* a refusal settles null too; the rerender above reads it */ });
    }
  }
  /* Any terminal verdict repaints the debt slate: hub data, a dead-hub mock, or
     a rows refusal landing as null all end the episode, and the next cold
     window must earn its own single correction instead of inheriting this one. */
  if (home !== SLOW_ROWS) rowsSlowRepainted = false;
  let catalog = null;
  let hubRails = false;
  let sourceLine =
    st === null ? HOME_SOURCE_PROBING : home === SLOW_ROWS ? HOME_SOURCE_SLOW : HOME_SOURCE_MOCK;
  if (home && home !== SLOW_ROWS) {
    const rails = ctx.hubSource.toRails(home.rows);
    if (rails.length) {
      catalog = { rails };
      hubRails = true;
      sourceLine = HOME_SOURCE_HUB;
    }
  }
  if (!catalog) catalog = await ctx.source.getCatalog({ profileId: ctx.profile.id });

  /* r160 scratch rebuild: the billboard takes up to six slides (the reference
     caps at plugin 1187). The hub hero row leads when it answers; otherwise
     every rail item in shelf order, deduped. A slide needs art and a synopsis
     or it would stage an empty backdrop with no copy (plugin 1185 keeps the
     same bar). */
  const seen = new Set();
  const candidates = [];
  const consider = (it) => {
    if (!it || seen.has(it.id)) return;
    seen.add(it.id);
    if (it.synopsis && (it.backdrop || it.poster)) candidates.push(it);
  };
  if (home && home !== SLOW_ROWS) {
    const heroRow = home.rows.find((r) => r.id === 'hero' && Array.isArray(r.items) && r.items.length);
    for (const raw of heroRow ? heroRow.items : []) consider(ctx.hubSource.toItem(raw));
  }
  for (const rail of catalog.rails) for (const it of rail.items) consider(it);
  const heroItems = candidates.slice(0, 6);

  const root = document.createElement('div');
  if (heroItems.length) root.append(billboard(ctx, heroItems));
  const srcLine = document.createElement('p');
  srcLine.className = 'sc-source-line';
  srcLine.textContent = sourceLine;
  const rails = document.createElement('div');
  rails.className = 'sc-rails';
  /* r285 customise home: a shelf the household curates. The hidden set is a
     pref written through ctx.savePrefs (the one writer path app.js owns), so
     Settings > Interface sees the same truth and a settings Save cannot drop
     it. Entries carry their label so a restore chip keeps speaking even if a
     hub renames or retires the rail underneath. */
  const hiddenEntries = Array.isArray(ctx.prefs.hiddenRails) ? ctx.prefs.hiddenRails : [];
  const hiddenKeys = new Set(hiddenEntries.map((e) => e && e.key));
  let drawnRails = 0;
  const hideEyeSvg = (d) => {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    return svg;
  };
  /* Eye-with-slash, drawn stroke like every other icon in the shell. One
     control per rail head, right of See all; the row-hot law governs its
     paint on desktop and the phone tier pins it visible (no hover exists). */
  const makeHide = (railEl, key, label) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-rail__hide';
    btn.setAttribute('aria-label', `Hide ${label} from Home`);
    btn.append(hideEyeSvg('M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 4.6A9.6 9.6 0 0 1 12 4.5c7 0 10 7.5 10 7.5a17.6 17.6 0 0 1-3.2 4.3M6.6 6.6C3.9 8.4 2 12 2 12s3 7.5 10 7.5c1.9 0 3.5-.5 4.9-1.2'));
    btn.addEventListener('click', () => {
      const list = (Array.isArray(ctx.prefs.hiddenRails) ? [...ctx.prefs.hiddenRails] : [])
        .filter((e) => e && e.key !== key);
      list.push({ key, label });
      ctx.savePrefs({ hiddenRails: list });
      ctx.toast('Rail hidden', `${label} is off your shelf - bring it back from Settings > Interface.`, 'neutral');
      ctx.navigate('#/home');
    });
    const headEl = railEl.querySelector('.sc-rail__head');
    if (headEl) headEl.append(btn);
  };
  /* The source line rides inside the rails column: the sheet pulls the shelf
     up over the hero fade (-mt-8), and a sibling stranded between the two
     layers would sit under the pull with no gutter of its own. */
  rails.append(srcLine);
  /* r166: a thin profile starves the ranked shelf - on day one the hub
     truthfully sends one watched title. Netflix prominence wants ten
     numerals, so the shelf pads itself with the newest adds it already
     carries and the note says exactly that, instead of pretending the
     chart filled up. A full chart row passes through untouched. */
  for (const rail of catalog.rails) {
    if (rail.key !== 'top10' || !Array.isArray(rail.items)) continue;
    const watched = rail.items.length;
    if (watched >= 10) continue;
    const have = new Set(rail.items.map((it) => it.id || it.title));
    const pad = [];
    for (const src of catalog.rails) {
      if (src === rail || (src.key !== 'discover' && src.key !== 'justadded')) continue;
      for (const it of src.items) {
        if (pad.length >= 10 - watched) break;
        const k = it.id || it.title;
        if (have.has(k)) continue;
        have.add(k);
        pad.push(it);
      }
      if (pad.length >= 10 - watched) break;
    }
    if (!pad.length) continue;
    rail.items = rail.items.concat(pad);
    rail.note =
      `${watched} of your watched plus ${pad.length} recent adds stand in - ` +
      'the chart fills as you watch.';
  }
  /* r250: the reco grid below already states the law - empty data means no
     section at all rather than an empty frame - but the rail loop ignored it,
     so a fresh profile (no history anywhere) got a Continue watching head
     promising rows over bare space. The shelf list obeys the same law now:
     a rail with nothing on it is not drawn, on any tier or source. */
  for (const rail of catalog.rails) {
    if (!Array.isArray(rail.items) || !rail.items.length) continue;
    if (hiddenKeys.has(rail.key)) continue;
    const railEl = document.createElement('sc-rail');
    railEl.id = `sc-rail-${rail.key}`;
    railEl.heading = rail.title;
    railEl.note = rail.note;
    rail.items.forEach((item, i) => {
      railEl.track.append(
        makeCard(item, {
          shape: rail.key === 'continue' ? 'land' : 'poster',
          rank: rail.key === 'top10' ? i + 1 : null,
        }),
      );
    });
    /* Wave 10: See all opens browse with the genre the row leads with. The
       link rides the rail head, right-aligned; the head is flex, so the
       button needs no absolute positioning. Wave 12: hub rails skip it -
       browse is a mock shelf, and a hub rail must not mix into it. */
    if (!hubRails) {
      const seeAll = document.createElement('button');
      seeAll.type = 'button';
      seeAll.className = 'sc-rail__seeall';
      seeAll.textContent = 'See all';
      const lead = dominantGenre(rail.items);
      seeAll.setAttribute('aria-label', lead ? `See all, preset to ${lead}` : 'See all');
      seeAll.addEventListener('click', () => {
        ctx.navigate(lead ? `#/browse/${encodeURIComponent(lead)}` : '#/browse');
      });
      const headEl = railEl.querySelector('.sc-rail__head');
      if (headEl) headEl.append(seeAll);
    }
    makeHide(railEl, rail.key, rail.title || rail.key);
    drawnRails += 1;
      rails.append(railEl);
    }
    /* Sheet screen 05 adds a "Recommended for You" two-column grid under the
       Continue Watching rail on handheld only (desktop hides the section via
       CSS because its sheets order shelves as rails). The hub ships no
       recommended row, so the shelf borrows the moodboard row when live and
       falls back to the first non-continue rail otherwise; empty data means
       no section at all rather than an empty frame. */
    const toItem = (raw) => (ctx.hubSource && ctx.hubSource.toItem ? ctx.hubSource.toItem(raw) : raw);
    const recoRow = home && home !== SLOW_ROWS
      ? home.rows.find((r) => r.id === 'moodboard' && Array.isArray(r.items) && r.items.length)
      : null;
    const recoFallback = catalog.rails.find((r) => r.key !== 'continue' && Array.isArray(r.items) && r.items.length);
    const recoItems = (recoRow ? recoRow.items.map(toItem) : recoFallback ? recoFallback.items : []).slice(0, 8);
    /* r277 ownership note for the 0x0 rail probe: on desktop this grid rail is
       display:none by tier law - shell.css hides sc-rail[data-layout='grid']
       and re-enables it under the handheld block - so its track measures 0x0
       here while eight cards sit built inside. The builder still constructs on
       every tier on purpose: a resize across the breakpoint then needs no
       re-render, and the cost stays bounded because card art is a CSS
       gradient with optional per-URL-cached imagery, never fresh fetches. */
    const recoHad = recoItems.length > 0;
    if (recoItems.length) {
      if (hiddenKeys.has('reco')) {
        recoItems.length = 0;
      } else {
      const recoEl = document.createElement('sc-rail');
      recoEl.id = 'sc-rail-reco';
      recoEl.setAttribute('data-layout', 'grid');
      /* Shelf headings speak one voice: sentence case, the voice every hub-side
         rail label already carries ('Continue watching', 'Trending now'). The
         sheet's Title Case phrase is copy, not a casing law - one capitalised
         heading among sentence-case siblings reads as an accident. */
      recoEl.heading = 'Recommended for you';
      recoItems.forEach((item) => recoEl.track.append(makeCard(item, { shape: 'poster' })));
      makeHide(recoEl, 'reco', 'Recommended for you');
      drawnRails += 1;
      rails.append(recoEl);
      }
    }
    /* Honesty for the fully-curated-away shelf: if content existed and the
       hidden set ate all of it, say so and offer the one-tap way back. A
       catalog that was already empty stays silent - the source line owns that
       story, and blaming the household for it would lie. */
    const offeredKeys = new Set(catalog.rails.filter((r) => Array.isArray(r.items) && r.items.length).map((r) => r.key));
    if (recoHad) offeredKeys.add('reco');
    const matchedHidden = hiddenEntries.filter((e) => e && offeredKeys.has(e.key));
    if (drawnRails === 0 && matchedHidden.length) {
      const empty = document.createElement('div');
      empty.className = 'sc-home__empty';
      const t = document.createElement('p');
      t.className = 'sc-home__empty-title';
      t.textContent = 'Your shelf is quiet';
      const s = document.createElement('p');
      s.className = 'sc-home__empty-sub';
      s.textContent = `${matchedHidden.length} hidden rail${matchedHidden.length === 1 ? '' : 's'} would sit here.`;
      const btn = document.createElement('sc-button');
      btn.setAttribute('variant', 'line');
      /* attribute label, not textContent: the host node would double-render the
         copy next to the inner .sc-btn (same lesson as settings Restore chip). */
      btn.setAttribute('label', 'Restore all rails');
      btn.addEventListener('sc-press', () => {
        ctx.savePrefs({ hiddenRails: [] });
        ctx.toast('Rails restored', 'Every rail is back on your shelf.', 'match');
        ctx.navigate('#/home');
      });
      empty.append(t, s, btn);
      rails.append(empty);
    }
    root.append(rails);

  /* r303: shelves arrive as rows, not as a wall - each rail rises a beat
     after its predecessor. Runs on the detached root on purpose; display:none
     rows (the desktop reco grid) paint neither the from- nor the to-state, so
     animating them costs nothing and clearProps hands styles back. */
  railRowsIn(rails);

  /* Wave 10, reshaped r220: three plain columns, no panel boxes. The
     category links preset browse with the shelf's genre; the channels column
     previews its first three now-playing lines (name plus programme) and the
     button carries anyone who wants the full list. Nothing invents a clock. */
  const [cats, chans, games, gal] = await Promise.all([
    ctx.source.getCategories(),
    ctx.source.getChannels(),
    ctx.source.getGames(),
    ctx.source.getGallery(),
  ]);
  const more = document.createElement('section');
  more.className = 'sc-home__more';

  const colA = document.createElement('div');
  colA.className = 'sc-home__more-col';
  const colAT = document.createElement('h2');
  colAT.className = 'sc-home__more-title';
  colAT.textContent = 'Browse by category';
  colA.append(colAT);
  for (const c of cats) {
    const a = document.createElement('a');
    a.className = 'sc-home__more-link';
    a.href = `#/browse/${encodeURIComponent(c.key)}`;
    a.append(
      metaSpan('', c.name),
      metaSpan('sc-home__more-count', `${c.count} title${c.count === 1 ? '' : 's'}`),
    );
    colA.append(a);
  }

  const colB = document.createElement('div');
  colB.className = 'sc-home__more-col';
  const colBT = document.createElement('h2');
  colBT.className = 'sc-home__more-title';
  colBT.textContent = 'Live channels';
  colB.append(colBT);
  for (const c of chans.slice(0, 3)) {
    const a = document.createElement('a');
    a.className = 'sc-home__more-link';
    a.href = '#/channels';
    a.append(
      metaSpan('', c.name),
      metaSpan('sc-home__more-count', c.now ? c.now.title : 'Off air'),
    );
    colB.append(a);
  }
  const openCh = document.createElement('sc-button');
  openCh.setAttribute('label', `All ${chans.length} channels`);
  openCh.setAttribute('variant', 'line');
  openCh.addEventListener('sc-press', () => ctx.navigate('#/channels'));
  colB.append(openCh);

  /* Wave 11: the third column carries the fixture planes. Counts are read
     from the fixtures at render time; the party count stays a gate label,
     because a lobby that does not exist yet must not claim one. */
  const colC = document.createElement('div');
  colC.className = 'sc-home__more-col';
  const colCT = document.createElement('h2');
  colCT.className = 'sc-home__more-title';
  colCT.textContent = 'Games, photos and party';
  colC.append(colCT);
  const planes = [
    { href: '#/games', name: 'Games', count: `${games.length} games, local bundle` },
    { href: '#/gallery', name: 'Gallery', count: `${gal.length} demo photos` },
    { href: '#/party', name: 'Party', count: 'join demo rooms' },
  ];
  for (const p of planes) {
    const a = document.createElement('a');
    a.className = 'sc-home__more-link';
    a.href = p.href;
    a.append(metaSpan('', p.name), metaSpan('sc-home__more-count', p.count));
    colC.append(a);
  }

  more.append(colA, colB, colC);
  root.append(more);
  return root;
}

export default renderHome;
