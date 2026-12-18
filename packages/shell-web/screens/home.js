/* ==========================================================================
   packages/shell-web/screens/home.js - composition only.

   Billboard + rails composed from the source port's facts. When no profile
   is picked, the gate renders instead (W4: the gate never shows the previous
   profile's history - not even a skeleton of it).
   ========================================================================== */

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

function makeCard(item, opts = {}) {
  const card = document.createElement('sc-card');
  card.dataset.id = item.id;
  card.posterSpec = item.posterSpec;
  /* Brief section 7: the fixture carries real poster art; the card paints it
     over the gradient stage-light and falls back when the fetch fails. */
  if (item.poster) card.art = item.poster;
  if (typeof item.progress === 'number' && item.progress > 0) card.progress = item.progress;
  if (opts.rank) card.rank = opts.rank;
  return card;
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
     a failed fetch removes the img and the gradient stands. */
  if (item.backdrop) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.addEventListener('error', () => img.remove(), { once: true });
    img.src = item.backdrop;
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
  meta.append(
    metaSpan('sc-billboard__match', `${item.match}% match`),
    metaSpan('', String(item.year)),
    metaSpan('', fmtDuration(item.durationMin)),
  );
  if (item.rating) meta.append(metaSpan('sc-billboard__rating', item.rating));

  const actions = document.createElement('div');
  actions.className = 'sc-billboard__actions';
  const play = document.createElement('sc-button');
  play.setAttribute('label', 'Play');
  play.addEventListener('sc-press', () => ctx.navigate(`#/player/${encodeURIComponent(item.id)}`));
  const more = document.createElement('sc-button');
  more.setAttribute('label', 'More info');
  more.setAttribute('variant', 'ghost');
  more.addEventListener('sc-press', () => ctx.navigate(`#/detail/${encodeURIComponent(item.id)}`));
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

  const catalog = await ctx.source.getCatalog({ profileId: ctx.profile.id });
  const root = document.createElement('div');

  const trending = catalog.rails.find((r) => r.key === 'trending');
  const heroItem = trending && trending.items[0];
  if (heroItem) root.append(billboard(ctx, heroItem));

  const rails = document.createElement('div');
  rails.className = 'sc-rails';
  for (const rail of catalog.rails) {
    const railEl = document.createElement('sc-rail');
    railEl.heading = rail.title;
    railEl.note = rail.note;
    rail.items.forEach((item, i) => {
      railEl.track.append(makeCard(item, { rank: rail.key === 'top10' ? i + 1 : null }));
    });
    rails.append(railEl);
  }
  root.append(rails);
  return root;
}

export default renderHome;