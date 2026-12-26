/* ==========================================================================
   packages/shell-web/screens/detail.js - composition only.

   r166 rebased this route on ecosystem-sheet screen 03, which drew a left
   side rail instead of the top bar. Owner ruling r297 retires that split:
   ONE chrome everywhere - the shell's top bar survives here like on every
   other screen, and buildRail/.sc-drail die with it. Consistency outranks
   sheet furniture when the two disagree about who owns navigation.
   The hero is one 450-unit art band with
   a single to-top veil and a bottom row - title plus fact line left, action
   pills right. Below it a three-column-body grid: synopsis, cast faces and
   the similar shelf down the wide column; a glass info panel and the streams
   panel down the narrow one. Audio facts stay honest: lang, channels and
   label come from each stream's audio[], and a stream with no facts gets the
   plain note instead of an invented track (W6).
   ========================================================================== */

import { attachArt } from '../art.js';
import { screenEnter } from '../motion.js';
import { feature } from '../../sdk/features.js';
import {
  DETAIL_FALLBACK_LINE,
  DETAIL_MISS_LINE,
  wireEpisodes,
  epToken,
  epLine,
  epUrl,
} from '../hub-source.js';
import { icon } from '../icons.js';
import { isMyList, toggleMyList } from '../mylist.js';
import { humanizeWhy, qualityWord, audioLine } from '../stream-voice.js';
import { makeCard, fmtDuration } from '../card-factory.js';
import { detailArrival, whenDetailArrivalSettled } from '../motion.js';

/* r327: the shell's rescue grammar for an episode still that arrives and then
   dies: mock-source owns the real art URLs, this owns the stand-in seed, kept
   distinct (-alt) so a swap-once never re-requests the dead primary. */
function epFallbackSeed(showId, ep) {
  const s = ep && ep.season != null ? ep.season : 0;
  const n = ep ? (ep.number != null ? ep.number : ep.num || 1) : 1;
  return `https://picsum.photos/seed/scenix-${showId}-s${s}e${n}-alt/320/180`;
}

function factRow(key, val) {
  const row = document.createElement('div');
  row.className = 'sc-facts__row';
  const k = document.createElement('span');
  k.className = 'sc-facts__key';
  k.textContent = key;
  const v = document.createElement('span');
  v.className = 'sc-facts__val';
  v.textContent = val;
  row.append(k, v);
  return row;
}

/* W6 honesty rides the panel description now: one line per audio fact, or the
   plain note when a stream declares none. pre-wrap in CSS keeps the lines.
   r326 copy pass: the voice owner (stream-voice.js) picks label-first words,
   so raw wire codes never reach the screen. */
function audioLines(stream) {
  if (!stream.audio || !stream.audio.length) {
    // r229: hub-sourced streams carry no track array but do carry a tagline
    // naming audio and size; showing that fact beats an empty-handed note.
    if (stream.note) return stream.note;
    return 'Audio facts not declared for this stream.';
  }
  return stream.audio.map(audioLine).filter(Boolean).join('\n');
}

function notFound(ctx, id) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  t.textContent = 'No title with that id';
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  n.textContent = `The demo library holds t01 through t24; "${id}" is not one of them. That is a fact, not a crash.`;
  const back = document.createElement('sc-button');
  back.setAttribute('label', 'Back home');
  back.setAttribute('variant', 'line');
  back.addEventListener('sc-press', () => ctx.navigate('#/home'));
  el.append(t, n, back);
  return el;
}

/* Wave 12: hub mode reached an id the hub refused and the mock shelf does
   not carry. One honest line, no invented shelf. */
function notFoundHub(ctx, id) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  t.textContent = `No answer for "${id}"`;
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  n.textContent = `${DETAIL_MISS_LINE}. That is a fact, not a crash.`;
  const back = document.createElement('sc-button');
  back.setAttribute('label', 'Back home');
  back.setAttribute('variant', 'line');
  back.addEventListener('sc-press', () => ctx.navigate('#/home'));
  el.append(t, n, back);
  return el;
}


export async function renderDetail(ctx, params) {
  const id = params && params.id;
  /* r287 fast first frame: the fixture library answers from a sync map, so
     the sheet paints on microtask time. The hub tier - probe plus meta over
     the wire - upgrades the painted sheet underneath instead of gating it;
     home already teaches this rhythm with its progressive rows. A hub-only
     id the shelf does not carry still walks the old sequential door, because
     only the hub can confirm that miss. */
  const local = await ctx.source.getDetail(id);
  if (!local) {
    const st = await ctx.hub.probe();
    let item = null;
    let shelfEps = [];
    let hubMode = false;
    if (st.present) {
      const hubItem = await ctx.hubSource.meta(id);
      if (hubItem) {
        item = ctx.hubSource.toItem(hubItem);
        hubMode = true;
        shelfEps = wireEpisodes(hubItem.episodes);
      }
    }
    if (!item) return st.present ? notFoundHub(ctx, id) : notFound(ctx, id);
    const streams = item.streams || [];
    return buildSheet(ctx, id, {
      item,
      streams,
      shelfEps,
      extraLine: st.present ? DETAIL_FALLBACK_LINE : null,
      facts: makeFacts(ctx, hubMode, streams),
      hubMode,
    });
  }
  /* r246: the episode shelf needs the raw episodes[] before toItem drops it.
     One normalizer owns the shape (hub-source.js), both tiers feed it. */
  const shelfEps0 = wireEpisodes(local.episodes);
  // r229: hub mode used to hard-empty the stream list because the rigs tested
  // until then answered meta without providers; the real household hub does
  // carry one on the wire, so hub items now speak through their mapped lists.
  const streams0 = await ctx.source.getStreams(id);
  const root0 = await buildSheet(ctx, id, {
    item: local,
    streams: streams0,
    shelfEps: shelfEps0,
    extraLine: null,
    facts: makeFacts(ctx, false, streams0),
    hubMode: false,
  });
  upgradeSheet(ctx, id, root0, { item: local, streams: streams0, shelfEps: shelfEps0 });
  return root0;
}

/* The About dialog and the footer speak one facts sentence; both tiers feed
   the same builder so the voice never forks by call site. */
function makeFacts(ctx, hubMode, streams) {
  return hubMode
    ? {
        sourceId: 'hub /app/v1/meta',
        region: 'this network',
        fetchedAt: Date.now(),
        note: streams.length
          ? 'Meta and the stream list answered by the hub on this network.'
          : 'Meta answered by the hub on this network. Copies keep playing from the built-in library.',
      }
    : ctx.source.getFacts();
}

/* The background upgrade: when the hub answers, rebuild through the same
   builder and swap in place with the scroll held. A detached root means the
   viewer left the route - nobody patches a screen off the glass. */
function upgradeSheet(ctx, id, root, base) {
  (async () => {
    const st = await ctx.hub.probe();
    let payload = null;
    if (st.present) {
      const hubItem = await ctx.hubSource.meta(id);
      if (hubItem) {
        const item = ctx.hubSource.toItem(hubItem);
        const streams = item.streams || [];
        payload = {
          item,
          streams,
          shelfEps: wireEpisodes(hubItem.episodes),
          extraLine: null,
          facts: makeFacts(ctx, true, streams),
          hubMode: true,
        };
      } else {
        payload = {
          item: base.item,
          streams: base.streams,
          shelfEps: base.shelfEps,
          extraLine: DETAIL_FALLBACK_LINE,
          facts: makeFacts(ctx, false, base.streams),
          hubMode: false,
        };
      }
    }
    if (!payload || !root.isConnected) return;
    // r304: the upgrade rebuild paints silently - a scroll-held swap must not replay
    // the arrival kit mid-read; only the first sheet walks through detailArrival.
    const next = await buildSheet(ctx, id, payload, { arrival: false });
    /* r304: hold the swap until the painted sheet finishes its entrance. On a
       fast tier the hub answers before the first frame, and swapping then used
       to erase the whole arrival choreography unseen. Reduced door and missing
       vendor resolve this at once; killRoute flushes waiters on route leave. */
    await whenDetailArrivalSettled();
    if (!root.isConnected) return;
    const holder = root.parentElement;
    const top = holder ? holder.scrollTop : 0;
    /* r330: the rebuilt sheet is a brand-new node - the router's runtime grant
       (sc-screen layout contract) died with the old one. Re-take it through
       the same owner, fresh:false so the entrance fade does not replay over
       an open reading position. */
    screenEnter(next, { fresh: false });
    root.replaceWith(next);
    if (holder) holder.scrollTop = top;
  })().catch(() => {
    /* A refused upgrade keeps the painted shelf; the next entry retries. */
  });
}

async function buildSheet(ctx, id, a, opts) {
  const { item, streams, shelfEps, extraLine, facts, hubMode } = a;

  const root = document.createElement('div');
  root.className = 'sc-detail';

  const page = document.createElement('div');
  page.className = 'sc-detail__page';
  root.append(page);

  /* The morph slot keeps its contract: app.js finds .sc-detail__hero and hides
     a .sc-detail__hero-title fallback if one exists (there is none now), and
     motion.js migrates the captured card art over this layer. */
  const hero = document.createElement('div');
  hero.className = 'sc-detail__hero';
  hero.dataset.morphSlot = '1';
  hero.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  hero.style.setProperty('--hue-b', String(item.posterSpec.hueB));
  /* Real backdrop art over the gradient stage-light (brief section 7): first
     child, so the shade pseudo-element paints above it; the fetch chain
     (real -> seed -> gradient) lives in art.js. */
  if (item.backdrop) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    attachArt(img, item.backdrop, item.backdropFallback);
    hero.append(img);
  }

  /* Sheet 03 lines 285-330: one bottom row over the art. Title and the fact
     line sit left on the baseline; the action pills sit right, also on the
     baseline (items-end). */
  const herorow = document.createElement('div');
  herorow.className = 'sc-detail__herorow';

  const heroinfo = document.createElement('div');
  heroinfo.className = 'sc-detail__heroinfo';

  const title = document.createElement('h1');
  title.className = 'sc-detail__title';
  title.textContent = item.posterSpec.title;

  /* Sheet 03 lines 296-310: star-plus-score, year, runtime, then the bordered
     quality chip. Every span is painted only when the fact exists - a hub
     answer without streams carries no quality chip and says nothing fake. */
  const metarow = document.createElement('div');
  metarow.className = 'sc-detail__metarow';
  if (typeof item.match === 'number') {
    const score = document.createElement('span');
    score.className = 'sc-detail__score';
    const star = icon('star', 15);
    star.classList.add('sc-detail__star');
    const num = document.createElement('b');
    num.textContent = `${item.match}%`;
    score.append(star, num);
    metarow.append(score);
  }
  if (item.year) {
    const y = document.createElement('span');
    y.textContent = String(item.year);
    metarow.append(y);
  }
  if (item.durationMin) {
    const d = document.createElement('span');
    d.textContent = fmtDuration(item.durationMin);
    metarow.append(d);
  }
  if (feature('detailRating') && item.rating) {
    const r = document.createElement('span');
    r.textContent = item.rating;
    metarow.append(r);
  }
  const BAND_ORDER = ['sd', 'hd', 'fhd', 'uhd', '2160p'];
  const BAND_LABEL = { sd: 'SD', hd: 'HD', fhd: 'FHD', uhd: '4K', '2160p': '4K' };
  let bestBand = null;
  for (const band of BAND_ORDER) {
    // Hub streams normalize onto band tokens at the wire boundary; mock
    // streams carry the token in quality. One check serves both shapes.
    if (streams.some((s) => (s.band || s.quality) === band)) bestBand = band;
  }
  if (bestBand) {
    const chip = document.createElement('span');
    chip.className = 'sc-detail__techchip';
    chip.textContent = BAND_LABEL[bestBand];
    metarow.append(chip);
  }

  heroinfo.append(title, metarow);

  /* Sheet 03 lines 313-328: gradient Play pill, glass Add-to-Library pill,
     then the round info control that opens the About modal - the sheet draws
     two buttons; the info round stays because the source facts live there. */
  const actions = document.createElement('div');
  actions.className = 'sc-detail__actions';
  const play = document.createElement('button');
  play.type = 'button';
  play.className = 'sc-detplay';
  play.append(icon('play', 16));
  const playLabel = document.createElement('span');
  playLabel.textContent = 'Play Movie';
  play.append(playLabel);
  /* r246: a series with a shelf opens its first catalogued episode through
     the same door every tile uses - the assumption the hub player makes for
     a bare show URL, made visible in the button instead of hidden inside
     the hub's seat order. A film keeps its plain player link. */
  const playHref = shelfEps.length > 1
    ? epUrl(id, shelfEps[0])
    : `#/player/${encodeURIComponent(item.id)}`;
  play.addEventListener('click', () => ctx.navigate(playHref));

  const lib = document.createElement('button');
  lib.type = 'button';
  lib.className = 'sc-detlib';
  const libSync = () => {
    const saved = isMyList(item.id);
    lib.setAttribute('aria-pressed', saved ? 'true' : 'false');
    // r276: the phone tier hides the label span, and display:none text leaves
    // the accessible name - the title alone is not enough there. The state
    // word stays honest because it tracks the same save as the toast.
    lib.setAttribute(
      'aria-label',
      saved
        ? `Remove ${item.posterSpec.title} from My list`
        : `Add ${item.posterSpec.title} to My list`,
    );
    lib.title = saved
      ? `Remove ${item.posterSpec.title} from My list`
      : `Save ${item.posterSpec.title} to My list`;
  };
  libSync();
  lib.append(icon('plus', 16));
  const libLabel = document.createElement('span');
  libLabel.textContent = 'Add to Library';
  lib.append(libLabel);
  lib.addEventListener('click', () => {
    const saved = toggleMyList(item.id);
    libSync();
    ctx.toast('My list', `${item.posterSpec.title} ${saved ? 'saved' : 'removed'}.`, 'neutral');
  });

  const aboutBtn = document.createElement('button');
  aboutBtn.type = 'button';
  aboutBtn.className = 'sc-detail__round';
  aboutBtn.setAttribute('aria-label', 'About this source');
  aboutBtn.append(icon('info', 18));

  actions.append(play, lib, aboutBtn);
  herorow.append(heroinfo, actions);
  hero.append(herorow);

  const stage = document.createElement('section');
  stage.className = 'sc-detail__stage';
  stage.append(hero);
  page.append(stage);

  /* Sheet 03 lines 332-384: the body is a three-column grid on paper - the
     copy spans two, the glass panel takes the third. Sections stack with a
     wide rhythm down the copy column; the panel column keeps its own tighter
     rhythm between glass blocks. */
  const body = document.createElement('div');
  body.className = 'sc-detail__body';

  const main = document.createElement('div');
  main.className = 'sc-detail__main';

  const synHead = document.createElement('h3');
  synHead.className = 'sc-detail__sechead';
  synHead.textContent = 'Synopsis';
  const desc = document.createElement('p');
  desc.className = 'sc-detail__synopsis';
  desc.textContent =
    item.synopsis || 'The hub meta answer carried no synopsis for this title.';
  const synSec = document.createElement('section');
  synSec.className = 'sc-detail__sect';
  synSec.append(synHead, desc);
  main.append(synSec);

  /* r246: the series shelf - the shell's first surface that spends the
     episodes[] the hub meta already carried. Flat in wire order (season-major
     on the wire evidence), each tile a link through the one episode door
     (?ep=S-N) so back, share and resume agree on what is live. Two or more
     entries only: a one-entry list is a film wearing a costume. */
  if (feature('detailEpisodes') && shelfEps.length > 1) {
    const epSec = document.createElement('section');
    epSec.className = 'sc-detail__sect';
    /* The show's own hue pair beds every tile slot - same source the trailer
       slot reads, so a missing thumb lands on the show's colours, not a
       generic grey. */
    epSec.style.setProperty('--hue-a', String(item.posterSpec.hueA));
    epSec.style.setProperty('--hue-b', String(item.posterSpec.hueB));
    /* r327: season grouping when the wire (or the demo generator) carries
       season truth; a flat list keeps the counted head. One structure per
       screen: grouped shelves say Episodes and let subheads carry seasons. */
    const seasonsSeen = [...new Set(shelfEps.map((e) => e.season))];
    const grouped = seasonsSeen.length > 1 || seasonsSeen[0] != null;
    const epHead = document.createElement('h3');
    epHead.className = 'sc-detail__sechead';
    epHead.textContent = grouped ? 'Episodes' : `Episodes (${shelfEps.length})`;
    epSec.append(epHead);
    const makeTile = (ep) => {
      const tile = document.createElement('a');
      tile.className = 'sc-detail__eptile';
      tile.href = epUrl(id, ep);
      tile.title = ep.synopsis || epLine(ep);
      const art = document.createElement('span');
      art.className = 'sc-detail__epart';
      if (ep.thumb) {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        img.alt = '';
        /* r327: one chain for every still - the wire thumb first, then a
           deterministic demo stand-in when the CDN stalls or refuses, then
           the gradient bed under the badge stands alone (attachArt removes
           the img on the final error). The stand-in seed never equals the
           wire URL, so the swap-once step always means something. */
        attachArt(img, ep.thumb, epFallbackSeed(id, ep));
        art.append(img);
      }
      const token = document.createElement('span');
      token.className = 'sc-detail__eptoken';
      token.textContent = epToken(ep);
      art.append(token);
      const label = document.createElement('span');
      label.className = 'sc-detail__eplabel';
      /* r266: label priority - a real wire title first; with none, the
         secondary facts that help pick a copy (runtime, then year); with
         nothing left the label node is omitted because the chip on the art
         already names the episode. The old fallback repeated the chip and
         clipped the series name on every tier. */
      const subLine = ep.durationMin
        ? fmtDuration(ep.durationMin)
        : ep.year
          ? String(ep.year)
          : '';
      const labelText = ep.title || subLine;
      if (labelText) {
        const tTitle = document.createElement('span');
        tTitle.className = 'sc-detail__eptitle';
        tTitle.textContent = labelText;
        label.append(tTitle);
      }
      if (!ep.title && ep.year) {
        const tYear = document.createElement('span');
        tYear.className = 'sc-detail__epyear';
        tYear.textContent = String(ep.year);
        label.append(tYear);
      }
      tile.append(art, label);
      return tile;
    };
    const groups = [];
    const seenSeason = new Map();
    for (const ep of shelfEps) {
      if (!seenSeason.has(ep.season)) {
        const g = { season: ep.season, eps: [] };
        seenSeason.set(ep.season, g);
        groups.push(g);
      }
      seenSeason.get(ep.season).eps.push(ep);
    }
    groups.sort(
      (a, b) =>
        (a.season == null ? 1 : 0) - (b.season == null ? 1 : 0) ||
        (a.season ?? 0) - (b.season ?? 0),
    );
    for (const g of groups) {
      if (grouped) {
        const sh = document.createElement('h4');
        sh.className = 'sc-detail__epseason';
        sh.textContent = g.season != null ? `Season ${g.season}` : 'Unseasoned episodes';
        epSec.append(sh);
      }
      const grid = document.createElement('div');
      grid.className = 'sc-detail__epgrid';
      for (const ep of g.eps) grid.append(makeTile(ep));
      epSec.append(grid);
    }
    main.append(epSec);
  }

  /* Sheet 03 lines 349-366: Top Cast as a row of round avatars over names.
     r229: hub-source now hands every entry {name, character, profile}; entries
     with a profile URL get their real face (photo underlay that falls back to
     the initials disc on load error), name-only entries keep the disc, and the
     character sits under the name when the addon named one. */
  if (feature('detailCast') && (item.cast || []).length) {
    const castHead = document.createElement('h3');
    castHead.className = 'sc-detail__sechead';
    castHead.textContent = 'Top Cast';
    const castrow = document.createElement('div');
    castrow.className = 'sc-detail__castrow';
    for (const entry of item.cast.slice(0, 6)) {
      const person = document.createElement('div');
      person.className = 'sc-detail__person';
      const face = document.createElement('span');
      face.className = 'sc-detail__face';
      face.setAttribute('aria-hidden', 'true');
      const initials = entry.name
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w.charAt(0).toUpperCase())
        .join('');
      face.textContent = initials;
      if (entry.profile) {
        // Photo underlays the initials: if the CDN stalls or refuses, the disc
        // stays visible underneath instead of leaving an empty circle.
        const img = document.createElement('img');
        img.className = 'sc-detail__face-img';
        img.src = entry.profile;
        img.alt = '';
        img.loading = 'lazy';
        img.addEventListener('error', () => img.remove(), { once: true });
        face.append(img);
      }
      const pname = document.createElement('span');
      pname.className = 'sc-detail__pname';
      pname.textContent = entry.name;
      person.append(face, pname);
      if (entry.character) {
        const pchar = document.createElement('span');
        pchar.className = 'sc-detail__pchar';
        pchar.textContent = entry.character;
        person.append(pchar);
      }
      castrow.append(person);
    }
    const castSec = document.createElement('section');
    castSec.className = 'sc-detail__sect';
    castSec.append(castHead, castrow);
    main.append(castSec);
  }

  /* The similar shelf keeps its rail component and heading voice; the sheet's
     flat card row would drop the scroll affordance the rails already teach. */
  let likeItems = [];
  try {
    const lib = await ctx.source.getCatalog({
      profileId: ctx.profile ? ctx.profile.id : null,
    });
    const pool = [];
    for (const r of lib.rails) {
      for (const it of r.items) {
        if (it.id !== item.id && !pool.some((x) => x.id === it.id)) pool.push(it);
      }
    }
    const mine = new Set(item.genres || []);
    likeItems = pool
      .map((it) => ({ it, shared: (it.genres || []).filter((g) => mine.has(g)).length }))
      .sort((a, b) => b.shared - a.shared)
      .slice(0, 12)
      .map((x) => x.it);
  } catch {
    likeItems = [];
  }
  if (likeItems.length) {
    const like = document.createElement('sc-rail');
    like.className = 'sc-detail__like';
    like.heading = 'More like this';
    for (const it of likeItems) {
      /* Sheet 03 line 352: w-32 aspect-2/3 - the portrait poster slot. One
         owner since r200: card-factory.js builds the whole wiring. */
      like.track.append(makeCard(it, { shape: 'poster' }));
    }
    main.append(like);
  }

  /* Wave 8 slot, gated by the parity block: an honest empty box, not a fake
     clip. It ends the copy column now that cast moved up into a real section. */
  const trailer = document.createElement('div');
  trailer.className = 'sc-detail__trailer';
  trailer.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  trailer.style.setProperty('--hue-b', String(item.posterSpec.hueB));
  const trTitle = document.createElement('p');
  trTitle.className = 'sc-detail__trailer-title';
  trTitle.textContent = 'Trailer preview';
  const trNote = document.createElement('p');
  trNote.className = 'sc-detail__trailer-note';
  trNote.textContent =
    'The slot is real; the clip is not - this build ships no trailer yet.';
  const trBtn = document.createElement('sc-button');
  trBtn.setAttribute('label', 'Preview trailer');
  trBtn.setAttribute('variant', 'line');
  trBtn.addEventListener('sc-press', () => {
    ctx.toast('Trailer preview', 'No trailer ships with this build - the slot stays honest.', 'neutral');
  });
  trailer.append(trTitle, trNote, trBtn);
  trailer.hidden = !feature('detailTrailer');
  main.append(trailer);

  const side = document.createElement('div');
  side.className = 'sc-detail__side';

  /* Sheet 03 lines 368-384: one glass panel of labelled blocks. Director has
     no field in any source yet, so the block simply does not paint; Available
     On paints only the facts the copies really carry (picture band today). */
  const info = document.createElement('div');
  info.className = 'sc-detail__infopanel';
  let infoBlocks = 0;
  if ((item.genres || []).length) {
    const block = document.createElement('div');
    const lab = document.createElement('p');
    lab.className = 'sc-detail__infolab';
    lab.textContent = 'Genres';
    const chips = document.createElement('div');
    chips.className = 'sc-detail__gchips';
    for (const g of item.genres) {
      const c = document.createElement('span');
      c.className = 'sc-detail__gchip';
      c.textContent = g;
      chips.append(c);
    }
    block.append(lab, chips);
    info.append(block);
    infoBlocks += 1;
  }
  if (bestBand) {
    const block = document.createElement('div');
    const lab = document.createElement('p');
    lab.className = 'sc-detail__infolab';
    lab.textContent = 'Available On';
    const row = document.createElement('div');
    row.className = 'sc-detail__tiles';
    const tile = document.createElement('span');
    tile.className = 'sc-detail__tile sc-detail__tile--pic';
    tile.textContent = BAND_LABEL[bestBand];
    row.append(tile);
    block.append(lab, row);
    info.append(block);
    infoBlocks += 1;
  }
  if (infoBlocks) side.append(info);

  /* Section 8 right panel: the streams list in the ref skin. r229: hub mode
     renders the same rows when the hub meta carried providers; its honest
     note stands alone only when the list really is empty.
     r166: the panel sits in the side column now, a static glass card instead
     of a floating sidebar over the stage. */
  const panel = document.createElement('aside');
  panel.className = 'sc-detail__panel';
  const head = document.createElement('div');
  head.className = 'sc-detail__panelhead';
  const headTitle = document.createElement('b');
  /* r326: the product name for this rail is "Ways to watch" in both modes;
     which source fed it is already stated by the badge and the mode line. */
  headTitle.textContent = 'Ways to watch';
  head.append(headTitle);
  if (streams.length) {
    const count = document.createElement('span');
    count.className = 'sc-detail__panelcount';
    count.textContent = String(streams.length);
    head.append(count);
  }
  const list = document.createElement('div');
  list.className = 'sc-detail__panellist';
  if (!streams.length) {
    const n = document.createElement('p');
    n.className = 'sc-detail__nonote';
    n.textContent =
      hubMode
        ? 'The hub meta answer carries no stream list; playback stays on the built-in player.'
        : 'This title declares no copies. That is a fact, not a crash.';
    list.append(n);
  } else {
    for (const stream of streams) {
      const row = document.createElement('div');
      row.className = 'sc-streamref';
      const sinfo = document.createElement('div');
      sinfo.className = 'sc-streamref__info';
      const name = document.createElement('span');
      name.className = 'sc-streamref__name';
      name.textContent = stream.label;
      const quality = document.createElement('span');
      quality.className = 'sc-streamref__quality';
      quality.textContent = qualityWord(stream.quality);
      sinfo.append(name, quality);
      const d = document.createElement('div');
      d.className = 'sc-streamref__desc';
      d.textContent = audioLines(stream);
      row.append(sinfo, d);
      /* r301: the ranking rule's reasons, when there are any. A probe-written tagline wins;
         otherwise the why[] sentences carry the verdict. Lists the rule never touched
         (hub-delivered, pre-r301 caches) render exactly as before. */
      const whyText = stream.tagline
        || (Array.isArray(stream.why) && stream.why.length
          ? stream.why.map(humanizeWhy).join(' · ')
          : '');
      if (whyText) {
        const w = document.createElement('div');
        w.className = 'sc-streamref__why';
        w.textContent = whyText;
        row.append(w);
      }
      list.append(row);
    }
  }
  panel.append(head, list);
  side.append(panel);

  body.append(main, side);
  page.append(body);

  /* The fallback line is the only thing left below the body; an empty
     container would paint dead space, so it appears only when spoken for. */
  if (extraLine) {
    const below = document.createElement('div');
    below.className = 'sc-detail__below';
    const line = document.createElement('p');
    line.className = 'sc-source-line';
    line.textContent = extraLine;
    below.append(line);
    page.append(below);
  }

  /* The modal surface doubles as the T2 focus-trap proof: open it, Tab must
     cycle inside the panel, Esc must close and restore focus to the opener.
     r161: the retired Source facts panel lives here now - same rows, one
     tap deeper, nothing invented added. */
  const modal = document.createElement('sc-modal');
  root.append(modal);
  aboutBtn.addEventListener('click', () => {
    const bodyEl = document.createElement('div');
    const p1 = document.createElement('p');
    p1.className = 'sc-settings__note';
    p1.textContent = facts.note;
    const p2 = document.createElement('p');
    p2.className = 'sc-settings__note';
    p2.textContent = hubMode
      ? 'This answer came from the hub on this network. Config lives in Settings.'
      : `Add-on manifest: ${ctx.source.getAddonManifest().id} v${ctx.source.getAddonManifest().version}. Config lives in Settings.`;
    const ft = document.createElement('p');
    ft.className = 'sc-facts__title';
    ft.textContent = 'Source facts';
    const fetchedAt = new Date(facts.fetchedAt).toLocaleTimeString();
    bodyEl.append(
      p1,
      p2,
      ft,
      factRow('Source', facts.sourceId),
      factRow('Region', facts.region),
      factRow('Fetched', fetchedAt),
      factRow('Note', facts.note),
    );
    modal.open({ title: 'About this source', body: bodyEl });
  });

  /* r304 arrival kit (owner: motion.js detailArrival): hero copy fades under the
     focal-morph window, then the body regions rise in reading order. The hub
     upgrade passes {arrival:false} so its replaceWith stays silent. */
  if (!opts || opts.arrival !== false) detailArrival(root);

  return root;
}

export default renderDetail;
