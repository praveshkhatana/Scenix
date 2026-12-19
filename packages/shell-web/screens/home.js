/* ==========================================================================
   packages/shell-web/screens/home.js - composition only.

   Billboard + chip rail + rails composed from the source port's facts. When
   no profile is picked, the gate renders instead (W4: the gate never shows
   the previous profile's history - not even a skeleton of it).
   ========================================================================== */

import { attachArt } from '../art.js';
import { HOME_SOURCE_HUB, HOME_SOURCE_MOCK } from '../hub-source.js';

function metaSpan(cls, text) {
  const s = document.createElement('span');
  if (cls) s.className = cls;
  s.textContent = text;
  return s;
}

function fmtDuration(min) {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h ${m}m` : `${m}m`;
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

function makeCard(item, opts = {}) {
  const card = document.createElement('sc-card');
  card.dataset.id = item.id;
  card.posterSpec = item.posterSpec;
  /* Brief section 7: the fixture carries real art; the card paints it over
     the gradient stage-light and walks real -> seed -> gradient on failure.
     Wave 17 (Netflix layout): every row is a 16:9 landscape box now. The
     Top-10 row keeps the portrait poster (rank numerals read on a portrait);
     the continue row keeps the wide still. Everything else rides backdrop
     stills in 16:9 - a title with no backdrop degrades to the stage-light. */
  if (opts.land) {
    card.dataset.shape = 'land';
    if (item.backdrop) card.art = item.backdrop;
    else if (item.poster) card.art = item.poster;
    card.artFallback = item.backdropFallback || item.posterFallback || null;
  } else if (opts.poster) {
    card.dataset.shape = 'poster';
    if (item.poster) card.art = item.poster;
    if (item.posterFallback) card.artFallback = item.posterFallback;
  } else {
    if (item.backdrop) card.art = item.backdrop;
    else if (item.poster) card.art = item.poster;
    card.artFallback = item.backdropFallback || item.posterFallback || null;
  }
  /* Wave 12: hub items may carry no year or runtime; the meta line shows
     only the facts that arrived instead of printing nulls. */
  const mparts = [];
  if (item.year) mparts.push(String(item.year));
  if (item.durationMin) mparts.push(fmtDuration(item.durationMin));
  card.meta = mparts.join(' · ');
  /* Wave 17 (Netflix layout): the hover overlay shows the match percent the
     fixture carries; a hub item with no match fact shows no match span. */
  if (typeof item.match === 'number') card.match = item.match;
  if (typeof item.progress === 'number' && item.progress > 0) card.progress = item.progress;
  if (opts.rank) card.rank = opts.rank;
  return card;
}

/* Hand-authored stroke icons, one per rail (craft floor: no glyph fonts). */
const RAIL_ICONS = {
  continue: '<path d="M8 5.5l10.5 6.5L8 18.5z"/><path d="M3.5 12h3"/>',
  trending: '<path d="M3.5 16.5l5.5-5.5 4 4 7.5-8.5"/><path d="M14.5 6.5h6v6"/>',
  top10: '<path d="M12 3.5l2.6 5.4 6 .8-4.4 4.2 1.1 5.9-5.3-2.9-5.3 2.9 1.1-5.9L3.4 9.7l6-.8z"/>',
};

/* Brief section 4: the chip rail under the billboard. One glass pill per
   real rail - the chips jump to the rail, they never invent rails. */
function chipRail(catalog) {
  const nav = document.createElement('nav');
  nav.className = 'sc-chiprail';
  nav.setAttribute('aria-label', 'Jump to a rail');
  for (const rail of catalog.rails) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-chiprail__item';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = RAIL_ICONS[rail.key] || RAIL_ICONS.trending;
    const label = document.createElement('span');
    label.textContent = rail.title;
    b.append(svg, label);
    b.addEventListener('click', () => {
      for (const sib of nav.querySelectorAll('.sc-chiprail__item')) sib.removeAttribute('data-active');
      b.dataset.active = '1';
      const target = document.getElementById(`sc-rail-${rail.key}`);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    nav.append(b);
  }
  return nav;
}

/* The hero takes the stage (MOTION-SPEC thesis). The title reveal is a
   line-mask owned by components/motion CSS; this screen only composes. */
function billboard(ctx, item) {
  const hero = document.createElement('section');
  hero.className = 'sc-billboard';
  hero.setAttribute('aria-label', `Featured: ${item.title}`);

  const art = document.createElement('div');
  art.className = 'sc-billboard__art';
  art.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  art.style.setProperty('--hue-b', String(item.posterSpec.hueB));

  /* Real backdrop art over the gradient stage-light (brief section 7): first
     child, so the veil and copy siblings paint above it and stay readable;
     the fetch chain (real -> seed -> gradient) lives in art.js. */
  if (item.backdrop) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    attachArt(img, item.backdrop, item.backdropFallback);
    art.append(img);
  }

  const veil = document.createElement('div');
  veil.className = 'sc-billboard__veil';

  const copy = document.createElement('div');
  copy.className = 'sc-billboard__copy';

  const mask = document.createElement('div');
  mask.className = 'sc-billboard__mask';
  const title = document.createElement('h1');
  title.className = 'sc-billboard__title';
  title.textContent = item.title;
  mask.append(title);

  const meta = document.createElement('div');
  meta.className = 'sc-billboard__meta';
  const bparts = [];
  if (typeof item.match === 'number') bparts.push(metaSpan('sc-billboard__match', `${item.match}% match`));
  if (item.year) bparts.push(metaSpan('', String(item.year)));
  if (item.durationMin) bparts.push(metaSpan('', fmtDuration(item.durationMin)));
  meta.append(...bparts);
  if (item.rating) meta.append(metaSpan('sc-billboard__rating', item.rating));

  const actions = document.createElement('div');
  actions.className = 'sc-billboard__actions';
  /* Wave 17 (Netflix layout): the hero carries two buttons - a big white
     Play with a drawn triangle, and a circular grey More Info with a drawn
     "i". Both are icon buttons with text labels (the label rides, the
     glyph never stands in for it). */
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
  playLabel.textContent = 'Play';
  play.append(playSvg, playLabel);
  play.addEventListener('click', () => ctx.navigate(`#/player/${encodeURIComponent(item.id)}`));

  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'sc-billinfo';
  more.setAttribute('aria-label', `More info about ${item.title}`);
  const infoSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  infoSvg.setAttribute('viewBox', '0 0 24 24');
  infoSvg.setAttribute('fill', 'none');
  infoSvg.setAttribute('stroke', 'currentColor');
  infoSvg.setAttribute('stroke-width', '2');
  infoSvg.setAttribute('stroke-linecap', 'round');
  infoSvg.setAttribute('aria-hidden', 'true');
  const infoCircle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  infoCircle.setAttribute('cx', '12');
  infoCircle.setAttribute('cy', '12');
  infoCircle.setAttribute('r', '9');
  const infoStem = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  infoStem.setAttribute('d', 'M12 11v5');
  const infoDot = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  infoDot.setAttribute('d', 'M12 8h.01');
  infoSvg.append(infoCircle, infoStem, infoDot);
  const infoLabel = document.createElement('span');
  infoLabel.textContent = 'More Info';
  more.append(infoSvg, infoLabel);
  more.addEventListener('click', () => ctx.navigate(`#/detail/${encodeURIComponent(item.id)}`));

  actions.append(play, more);

  copy.append(mask, meta, actions);
  hero.append(art, veil, copy);
  return hero;
}

/* The profile gate. Every profile is one tap away; the shelf behind it is
   that profile's only. */
async function gate(ctx) {
  const profiles = await ctx.source.getProfiles();
  const el = document.createElement('section');
  el.className = 'sc-gate';

  const t = document.createElement('h1');
  t.className = 'sc-gate__title';
  t.textContent = 'Who is watching?';

  const note = document.createElement('p');
  note.className = 'sc-gate__note';
  note.textContent =
    'Each profile keeps its own history. Scenix shows the profile you pick - nothing from another profile, not even a hint of it.';

  const row = document.createElement('div');
  row.className = 'sc-gate__row';
  for (const p of profiles) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-profile';
    b.dataset.profile = p.id;

    const av = document.createElement('span');
    av.className = 'sc-profile__avatar';
    av.style.background = p.swatch;
    av.textContent = p.name.slice(0, 1);

    const nm = document.createElement('span');
    nm.className = 'sc-profile__name';
    nm.textContent = p.name;

    b.append(av, nm);
    if (p.kids) {
      const k = document.createElement('span');
      k.className = 'sc-profile__kids';
      k.textContent = 'Kids';
      b.append(k);
    }

    b.addEventListener('click', () => {
      ctx.profile = p;
      try { localStorage.setItem('scenix.profile', p.id); } catch { /* private mode: session-only */ }
      ctx.toast('Profile loaded', `Showing only ${p.name}'s shelf.`, 'match');
      ctx.navigate('#/home');
    });
    row.append(b);
  }

  /* Brief section 4: the gate is a centered stage - the mark over the
     question, not bare faces on black. */
  const mark = document.createElement('sc-brand');
  el.append(mark, t, note, row);
  return el;
}

export async function renderHome(ctx) {
  if (!ctx.profile) return gate(ctx);

  /* Wave 12 dual mode: one source per render, never a mix. The probe gates
     the hub endpoints; a hub home that answers builds every rail, the chips
     and the billboard from hub rows, and the state line says so. Anything
     short of a full hub answer falls back to the mock rails with its own
     line - the two never share a screen. */
  const st = await ctx.hub.probe();
  let catalog = null;
  let heroItem = null;
  let sourceLine = HOME_SOURCE_MOCK;
  let hubRails = false;
  if (st.present) {
    const home = await ctx.hubSource.getHome();
    const rails = home ? ctx.hubSource.toRails(home.rows) : [];
    if (rails.length) {
      catalog = { rails };
      hubRails = true;
      sourceLine = HOME_SOURCE_HUB;
      const heroRow = home.rows.find((r) => r.id === 'hero' && Array.isArray(r.items) && r.items.length);
      heroItem = ctx.hubSource.toItem(heroRow ? heroRow.items[0] : rails[0].items[0]);
    }
  }
  if (!catalog) catalog = await ctx.source.getCatalog({ profileId: ctx.profile.id });

  const root = document.createElement('div');

  if (!hubRails) {
    const trending = catalog.rails.find((r) => r.key === 'trending');
    heroItem = trending && trending.items[0];
  }
  if (heroItem) root.append(billboard(ctx, heroItem));
  const srcLine = document.createElement('p');
  srcLine.className = 'sc-source-line';
  srcLine.textContent = sourceLine;
  root.append(chipRail(catalog), srcLine);

  const rails = document.createElement('div');
  rails.className = 'sc-rails';
  for (const rail of catalog.rails) {
    const railEl = document.createElement('sc-rail');
    railEl.id = `sc-rail-${rail.key}`;
    railEl.heading = rail.title;
    railEl.note = rail.note;
    rail.items.forEach((item, i) => {
      railEl.track.append(
        makeCard(item, {
          land: rail.key === 'continue',
          poster: rail.key === 'top10',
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
    rails.append(railEl);
  }
  root.append(rails);

  /* Wave 10: categories and channels ride home as two honest columns. The
     category links preset browse with the shelf's genre; the channels column
     opens the channel list and never invents a now-playing line here. */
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
  const colBNote = document.createElement('p');
  colBNote.className = 'sc-home__more-note';
  colBNote.textContent = `${chans.length} mock channels, each with a fixture clock. The now-playing line lives on the channel list, not here.`;
  const openCh = document.createElement('sc-button');
  openCh.setAttribute('label', 'Open channels');
  openCh.setAttribute('variant', 'line');
  openCh.addEventListener('sc-press', () => ctx.navigate('#/channels'));
  colB.append(colBT, colBNote, openCh);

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
    { href: '#/gallery', name: 'Gallery', count: `${gal.length} fixture photos` },
    { href: '#/party', name: 'Party', count: 'hub-gated lobby' },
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