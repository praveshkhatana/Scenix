/* ==========================================================================
   packages/shell-web/screens/detail.js - composition only.

   The focal morph lands here: .sc-detail__hero starts empty and motion.js
   migrates the captured .sc-card__art into it. The facts panel and the audio
   chips are honest - lang, channels and label come from each stream's audio[]
   facts, and a stream with no facts gets no chip (W6).
   ========================================================================== */

import { attachArt } from '../art.js';
import { feature } from '../../sdk/features.js';
import { DETAIL_FALLBACK_LINE, DETAIL_MISS_LINE } from '../hub-source.js';

function fmtDuration(min) {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

function metaSpan(text) {
  const s = document.createElement('span');
  s.textContent = text;
  return s;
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

/* W6: one chip per audio fact; default is marked, not guessed. No facts, no
   chip - the note says so plainly instead of inventing a track. */
function audioChips(stream) {
  const wrap = document.createElement('div');
  wrap.className = 'sc-audio';
  if (!stream.audio || !stream.audio.length) {
    const n = document.createElement('span');
    n.className = 'sc-audio__note';
    n.textContent = 'No audio facts declared for this stream.';
    wrap.append(n);
    return wrap;
  }
  for (const a of stream.audio) {
    const chip = document.createElement('span');
    chip.className = 'sc-audio__fact';
    if (a.isDefault) chip.dataset.default = '1';
    chip.textContent = `${a.lang} - ${a.channels}${a.label ? ` - ${a.label}` : ''}`;
    wrap.append(chip);
  }
  return wrap;
}

function notFound(ctx, id) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  t.textContent = 'No title with that id';
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  n.textContent = `The mock library holds t01 through t24; "${id}" is not one of them. That is a fact, not a crash.`;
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
  /* Wave 12 dual mode: the hub meta answers when the hub is up; a refusal
     falls back to the mock shelf with one honest line, and a hub id the
     mock shelf does not carry gets the honest miss instead. */
  const st = await ctx.hub.probe();
  let item = null;
  let extraLine = null;
  let hubMode = false;
  if (st.present) {
    const hubItem = await ctx.hubSource.meta(id);
    if (hubItem) {
      item = ctx.hubSource.toItem(hubItem);
      hubMode = true;
    }
  }
  if (!item) {
    item = await ctx.source.getDetail(id);
    if (!item) return st.present ? notFoundHub(ctx, id) : notFound(ctx, id);
    if (st.present) extraLine = DETAIL_FALLBACK_LINE;
  }

  const streams = hubMode ? [] : await ctx.source.getStreams(id);
  const facts = hubMode
    ? {
        sourceId: 'hub /app/v1/meta',
        region: 'this network',
        fetchedAt: Date.now(),
        note: 'Meta answered by the hub on this network. Streams stay on the mock player.',
      }
    : ctx.source.getFacts();

  const root = document.createElement('div');

  /* The morph slot. The hero paints its own poster stage from the item's hue
     facts so a deep link never lands on an empty band; when a morph is
     pending, motion.js migrates the captured card nodes over this fallback
     and app.js steps the fallback headline aside. */
  const hero = document.createElement('div');
  hero.className = 'sc-detail__hero';
  hero.dataset.morphSlot = '1';
  hero.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  hero.style.setProperty('--hue-b', String(item.posterSpec.hueB));
  /* Real backdrop art over the gradient stage-light (brief section 7): first
     child, so the scrim and headline siblings paint above it; the fetch chain
     (real -> seed -> gradient) lives in art.js. */
  if (item.backdrop) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    attachArt(img, item.backdrop, item.backdropFallback);
    hero.append(img);
  }
  const heroTitle = document.createElement('h1');
  heroTitle.className = 'sc-detail__hero-title';
  heroTitle.textContent = item.posterSpec.title;
  hero.append(heroTitle);

  const cols = document.createElement('div');
  cols.className = 'sc-detail__cols';

  const main = document.createElement('div');
  main.className = 'sc-detail__main';

  const synopsis = document.createElement('p');
  synopsis.className = 'sc-detail__synopsis';
  synopsis.textContent = item.synopsis || 'The hub meta answer carried no synopsis for this title.';

  const meta = document.createElement('div');
  meta.className = 'sc-detail__meta';
  const mparts = [];
  if (typeof item.match === 'number') mparts.push(metaSpan(`${item.match}% match`));
  if (item.year) mparts.push(metaSpan(String(item.year)));
  if (item.durationMin) mparts.push(metaSpan(fmtDuration(item.durationMin)));
  meta.append(...mparts);

  /* Wave 8 feature slots, each gated by the parity block (sdk/features.js):
     a slot paints only while the applied pack leaves its fact on. The rating
     left the meta row and became its own chip - a slot, not a stray span. */
  const castLine = document.createElement('p');
  castLine.className = 'sc-detail__cast';
  castLine.textContent = `Cast: ${(item.cast || []).join(', ')}`;
  castLine.hidden = !feature('detailCast') || !(item.cast || []).length;

  const chipRow = document.createElement('div');
  chipRow.className = 'sc-detail__chips';
  const ratingChip = document.createElement('span');
  ratingChip.className = 'sc-detail__chip';
  ratingChip.textContent = item.rating || 'Not rated';
  chipRow.append(ratingChip);
  chipRow.hidden = !feature('detailRating');

  const trailer = document.createElement('div');
  trailer.className = 'sc-detail__trailer';
  trailer.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  trailer.style.setProperty('--hue-b', String(item.posterSpec.hueB));
  const trTitle = document.createElement('p');
  trTitle.className = 'sc-detail__trailer-title';
  trTitle.textContent = 'Trailer preview (mock)';
  const trNote = document.createElement('p');
  trNote.className = 'sc-detail__trailer-note';
  trNote.textContent = 'The slot is real; the clip is not. The mock source carries no trailer.';
  const trBtn = document.createElement('sc-button');
  trBtn.setAttribute('label', 'Preview trailer');
  trBtn.setAttribute('variant', 'line');
  trBtn.addEventListener('sc-press', () => {
    ctx.toast('Trailer preview', 'No trailer rides the mock shell - the slot stays honest.', 'neutral');
  });
  trailer.append(trTitle, trNote, trBtn);
  trailer.hidden = !feature('detailTrailer');

  const actions = document.createElement('div');
  actions.className = 'sc-detail__actions';
  const play = document.createElement('sc-button');
  play.setAttribute('label', 'Play');
  play.addEventListener('sc-press', () => ctx.navigate(`#/player/${encodeURIComponent(item.id)}`));
  const about = document.createElement('sc-button');
  about.className = 'sc-detail__about';
  about.setAttribute('label', 'About this source');
  about.setAttribute('variant', 'line');
  const back = document.createElement('sc-button');
  back.setAttribute('label', 'Back');
  back.setAttribute('variant', 'ghost');
  back.addEventListener('sc-press', () => ctx.navigate('#/home'));
  actions.append(play, about, back);

  main.append(synopsis, meta, castLine, chipRow, trailer, actions);

  const side = document.createElement('aside');
  side.className = 'sc-detail__side';

  const factsPanel = document.createElement('div');
  factsPanel.className = 'sc-facts';
  const factsTitle = document.createElement('p');
  factsTitle.className = 'sc-facts__title';
  factsTitle.textContent = 'Source facts';
  const fetchedAt = new Date(facts.fetchedAt).toLocaleTimeString();
  factsPanel.append(
    factsTitle,
    factRow('Source', facts.sourceId),
    factRow('Region', facts.region),
    factRow('Fetched', fetchedAt),
    factRow('Note', facts.note),
  );

  const streamsPanel = document.createElement('div');
  streamsPanel.className = 'sc-streams';
  const streamsTitle = document.createElement('p');
  streamsTitle.className = 'sc-streams__title';
  streamsTitle.textContent = hubMode ? 'Streams' : 'Streams (mock)';
  streamsPanel.append(streamsTitle);
  if (hubMode) {
    const sNote = document.createElement('p');
    sNote.className = 'sc-settings__note';
    sNote.textContent = 'The hub meta answer carries no stream list; playback stays on the mock player.';
    streamsPanel.append(sNote);
  }
  for (const stream of streams) {
    const row = document.createElement('div');
    row.className = 'sc-stream';
    const head = document.createElement('div');
    head.className = 'sc-stream__head';
    const label = document.createElement('span');
    label.className = 'sc-stream__label';
    label.textContent = stream.label;
    const quality = document.createElement('span');
    quality.className = 'sc-stream__quality';
    quality.textContent = stream.quality;
    head.append(label, quality);
    row.append(head, audioChips(stream));
    streamsPanel.append(row);
  }

  side.append(factsPanel, streamsPanel);
  cols.append(main, side);

  /* Wave 17 (Netflix layout): "More like this" closes the page. The row is
     the shelf's own library minus this title, led by shared genres; an empty
     shelf hides the row instead of painting an empty frame. */
  let likeItems = [];
  try {
    const lib = await ctx.source.getCatalog({ profileId: ctx.profile ? ctx.profile.id : null });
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
      const card = document.createElement('sc-card');
      card.dataset.id = it.id;
      card.posterSpec = it.posterSpec;
      if (it.backdrop) card.art = it.backdrop;
      else if (it.poster) card.art = it.poster;
      card.artFallback = it.backdropFallback || it.posterFallback || null;
      if (typeof it.match === 'number') card.match = it.match;
      like.track.append(card);
    }
    root.append(like);
  }

  if (extraLine) {
    const line = document.createElement('p');
    line.className = 'sc-source-line';
    line.textContent = extraLine;
    root.append(line, hero, cols);
  } else {
    root.append(hero, cols);
  }

  /* The modal surface doubles as the T2 focus-trap proof: open it, Tab must
     cycle inside the panel, Esc must close and restore focus to the opener. */
  const modal = document.createElement('sc-modal');
  root.append(modal);
  about.addEventListener('sc-press', () => {
    const body = document.createElement('div');
    const p1 = document.createElement('p');
    p1.className = 'sc-settings__note';
    p1.textContent = facts.note;
    const p2 = document.createElement('p');
    p2.className = 'sc-settings__note';
    p2.textContent = hubMode
      ? 'This answer came from the hub on this network. Config lives in Settings; the hub badge in the nav says whether hub benefits are on.'
      : `Add-on manifest: ${ctx.source.getAddonManifest().id} v${ctx.source.getAddonManifest().version}. Config lives in Settings; the hub badge in the nav says whether hub benefits are on.`;
    body.append(p1, p2);
    modal.open({ title: 'About this source', body });
  });

  return root;
}

export default renderDetail;