/* ==========================================================================
   packages/shell-web/screens/detail.js - composition only.

   r161 scratch rebuild on dxbi.theme.css section 8 (detail): the stage is a
   full-bleed backdrop band - art layer (the morph slot), the three-layer
   shade, a glass back button over the art, preview copy pinned bottom-left,
   and the streams panel to the right. The related shelf and the honest slots
   (cast, trailer) sit BELOW the stage; the source facts retired from the page
   into the About modal body. Audio facts stay honest: lang, channels and
   label come from each stream's audio[], and a stream with no facts gets the
   plain note instead of an invented track (W6).
   ========================================================================== */

import { attachArt } from '../art.js';
import { feature } from '../../sdk/features.js';
import { DETAIL_FALLBACK_LINE, DETAIL_MISS_LINE } from '../hub-source.js';
import { icon } from '../icons.js';

function fmtDuration(min) {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h ${m}m` : `${m}m`;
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
   plain note when a stream declares none. pre-wrap in CSS keeps the lines. */
function audioLines(stream) {
  if (!stream.audio || !stream.audio.length) {
    return 'No audio facts declared for this stream.';
  }
  return stream.audio
    .map((a) => `${a.lang} - ${a.channels}${a.label ? ` - ${a.label}` : ''}`)
    .join('\n');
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
  root.className = 'sc-detail';

  /* The morph slot keeps its contract: app.js finds .sc-detail__hero and hides
     a .sc-detail__hero-title fallback if one exists (there is none now), and
     motion.js migrates the captured card art over this layer. The migrated
     title node retires invisible - section 8 keeps exactly one headline, the
     h1 in the preview column. */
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

  /* Section 8 back control: a glass round button over the art, not a ghost
     text button in a row. A deep link has no history to pop, so it goes home. */
  const top = document.createElement('div');
  top.className = 'sc-detail__top';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'sc-detail__back';
  backBtn.setAttribute('aria-label', 'Go back');
  backBtn.append(icon('back', 20));
  backBtn.addEventListener('click', () => {
    if (window.history.length > 1) window.history.back();
    else ctx.navigate('#/home');
  });
  top.append(backBtn);

  const content = document.createElement('div');
  content.className = 'sc-detail__content';

  const preview = document.createElement('div');
  preview.className = 'sc-detail__preview';

  const title = document.createElement('h1');
  title.className = 'sc-detail__title';
  title.textContent = item.posterSpec.title;

  /* Section 8 info row: duration and release as plain labels, the score we do
     carry as the IMDb pill, the rating as a link-style pill behind its gate. */
  const inforow = document.createElement('div');
  inforow.className = 'sc-detail__inforow';
  if (item.durationMin) {
    const d = document.createElement('span');
    d.className = 'sc-detail__label';
    d.textContent = fmtDuration(item.durationMin);
    inforow.append(d);
  }
  if (item.year) {
    const y = document.createElement('span');
    y.className = 'sc-detail__label';
    y.textContent = String(item.year);
    inforow.append(y);
  }
  if (typeof item.match === 'number') {
    const imdb = document.createElement('span');
    imdb.className = 'sc-detail__imdb';
    const b = document.createElement('b');
    b.textContent = 'IMDb';
    const v = document.createElement('span');
    v.textContent = `${item.match}%`;
    imdb.append(b, v);
    inforow.append(imdb);
  }
  if (feature('detailRating')) {
    const pill = document.createElement('span');
    pill.className = 'sc-detail__pill';
    pill.textContent = item.rating || 'Not rated';
    inforow.append(pill);
  }

  const genres = document.createElement('p');
  genres.className = 'sc-detail__genres';
  genres.textContent = (item.genres || []).join(' · ');
  genres.hidden = !(item.genres || []).length;

  const desc = document.createElement('p');
  desc.className = 'sc-detail__desc';
  desc.textContent =
    item.synopsis || 'The hub meta answer carried no synopsis for this title.';

  const actions = document.createElement('div');
  actions.className = 'sc-detail__actions';
  const play = document.createElement('sc-button');
  play.setAttribute('label', 'Play');
  play.addEventListener('sc-press', () =>
    ctx.navigate(`#/player/${encodeURIComponent(item.id)}`),
  );
  const aboutBtn = document.createElement('button');
  aboutBtn.type = 'button';
  aboutBtn.className = 'sc-detail__round';
  aboutBtn.setAttribute('aria-label', 'About this source');
  aboutBtn.append(icon('info', 20));
  actions.append(play, aboutBtn);

  preview.append(title, inforow, genres, desc, actions);

  /* Section 8 right panel: the streams list in the ref skin. Hub mode carries
     no stream list, so its note stands alone - honesty, not an empty frame. */
  const panel = document.createElement('aside');
  panel.className = 'sc-detail__panel';
  const head = document.createElement('div');
  head.className = 'sc-detail__panelhead';
  const headTitle = document.createElement('b');
  headTitle.textContent = hubMode ? 'Streams' : 'Streams (mock)';
  head.append(headTitle);
  if (!hubMode && streams.length) {
    const count = document.createElement('span');
    count.className = 'sc-detail__panelcount';
    count.textContent = String(streams.length);
    head.append(count);
  }
  const list = document.createElement('div');
  list.className = 'sc-detail__panellist';
  if (hubMode) {
    const n = document.createElement('p');
    n.className = 'sc-detail__nonote';
    n.textContent =
      'The hub meta answer carries no stream list; playback stays on the mock player.';
    list.append(n);
  } else if (!streams.length) {
    const n = document.createElement('p');
    n.className = 'sc-detail__nonote';
    n.textContent = 'This title declares no streams. That is a fact, not a crash.';
    list.append(n);
  } else {
    for (const stream of streams) {
      const row = document.createElement('div');
      row.className = 'sc-streamref';
      const info = document.createElement('div');
      info.className = 'sc-streamref__info';
      const name = document.createElement('span');
      name.className = 'sc-streamref__name';
      name.textContent = stream.label;
      const quality = document.createElement('span');
      quality.className = 'sc-streamref__quality';
      quality.textContent = stream.quality;
      info.append(name, quality);
      const d = document.createElement('div');
      d.className = 'sc-streamref__desc';
      d.textContent = audioLines(stream);
      row.append(info, d);
      list.append(row);
    }
  }
  panel.append(head, list);

  content.append(preview, panel);

  const stage = document.createElement('section');
  stage.className = 'sc-detail__stage';
  stage.append(hero, top, content);
  root.append(stage);

  /* Below the stage: related first - the old order painted the shelf above
     the art, which is how the screen stopped reading like Netflix. Then the
     honest slots, then the fallback line last. */
  const below = document.createElement('div');
  below.className = 'sc-detail__below';

  /* Wave 17 (Netflix layout): "More like this" follows the stage. The row is
     the shelf's own library minus this title, led by shared genres; an empty
     shelf hides the row instead of painting an empty frame. */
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
      const card = document.createElement('sc-card');
      card.dataset.id = it.id;
      card.posterSpec = it.posterSpec;
      if (it.backdrop) card.art = it.backdrop;
      else if (it.poster) card.art = it.poster;
      card.artFallback = it.backdropFallback || it.posterFallback || null;
      if (typeof it.match === 'number') card.match = it.match;
      like.track.append(card);
    }
    below.append(like);
  }

  /* Wave 8 feature slots, each gated by the parity block (sdk/features.js):
     a slot paints only while the applied pack leaves its fact on. Relocated
     below the fold in the r161 rebuild - section 8 carries neither, and an
     invented cast block over the art would crowd the stage copy. */
  const extra = document.createElement('div');
  extra.className = 'sc-detail__extra';

  const castLine = document.createElement('p');
  castLine.className = 'sc-detail__cast';
  castLine.textContent = `Cast: ${(item.cast || []).join(', ')}`;
  castLine.hidden = !feature('detailCast') || !(item.cast || []).length;

  const trailer = document.createElement('div');
  trailer.className = 'sc-detail__trailer';
  trailer.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  trailer.style.setProperty('--hue-b', String(item.posterSpec.hueB));
  const trTitle = document.createElement('p');
  trTitle.className = 'sc-detail__trailer-title';
  trTitle.textContent = 'Trailer preview (mock)';
  const trNote = document.createElement('p');
  trNote.className = 'sc-detail__trailer-note';
  trNote.textContent =
    'The slot is real; the clip is not. The mock source carries no trailer.';
  const trBtn = document.createElement('sc-button');
  trBtn.setAttribute('label', 'Preview trailer');
  trBtn.setAttribute('variant', 'line');
  trBtn.addEventListener('sc-press', () => {
    ctx.toast('Trailer preview', 'No trailer rides the mock shell - the slot stays honest.', 'neutral');
  });
  trailer.append(trTitle, trNote, trBtn);
  trailer.hidden = !feature('detailTrailer');

  extra.append(castLine, trailer);
  below.append(extra);

  if (extraLine) {
    const line = document.createElement('p');
    line.className = 'sc-source-line';
    line.textContent = extraLine;
    below.append(line);
  }
  root.append(below);

  /* The modal surface doubles as the T2 focus-trap proof: open it, Tab must
     cycle inside the panel, Esc must close and restore focus to the opener.
     r161: the retired Source facts panel lives here now - same rows, one
     tap deeper, nothing invented added. */
  const modal = document.createElement('sc-modal');
  root.append(modal);
  aboutBtn.addEventListener('click', () => {
    const body = document.createElement('div');
    const p1 = document.createElement('p');
    p1.className = 'sc-settings__note';
    p1.textContent = facts.note;
    const p2 = document.createElement('p');
    p2.className = 'sc-settings__note';
    p2.textContent = hubMode
      ? 'This answer came from the hub on this network. Config lives in Settings; the hub badge in the nav says whether hub benefits are on.'
      : `Add-on manifest: ${ctx.source.getAddonManifest().id} v${ctx.source.getAddonManifest().version}. Config lives in Settings; the hub badge in the nav says whether hub benefits are on.`;
    const ft = document.createElement('p');
    ft.className = 'sc-facts__title';
    ft.textContent = 'Source facts';
    const fetchedAt = new Date(facts.fetchedAt).toLocaleTimeString();
    body.append(
      p1,
      p2,
      ft,
      factRow('Source', facts.sourceId),
      factRow('Region', facts.region),
      factRow('Fetched', fetchedAt),
      factRow('Note', facts.note),
    );
    modal.open({ title: 'About this source', body });
  });

  return root;
}

export default renderDetail;