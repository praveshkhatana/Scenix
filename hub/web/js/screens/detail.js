/**
 * js/screens/detail.js — everything this hub knows about one title, and the choice of which copy to play.
 *
 * The hub answers `/app/v1/meta` with the record it has, no more: sometimes a synopsis, sometimes only a
 * poster, a year and a list of copies. This screen therefore renders what arrived and quietly omits what
 * did not, rather than inventing filler or showing an empty box. Three rules follow from that:
 *
 *   · The copy list lives in the player's Source sheet. The detail page is about the title; one Play button
 *     asks the hub for the best copy and the player can change it without coming back here.
 *   · Related titles come from this hub's own shelves. The record has no `similar` field on every build, so
 *     the row is assembled from the home rows already loaded, matched on type and genre. Nothing here
 *     hardcodes a title, a row, or a language.
 *   · The season bar, the episode strip and the cast are drawn from the record's own `episodes` and `cast`.
 *     An episode with no still keeps its slot and shows its number instead of a picture; a person with no
 *     photograph in the payload is a name standing on their initials. The hub sends no roles and no
 *     per-episode length, so the strip does not claim either.
 */

import { el, clear, toast, imageUrl } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { icon } from '/ui/js/icons.js';
import { api, getTrailer } from '/ui/js/api.js';
import { session, rememberMeta, metaCache, inMyList, listActionLabel, listName } from '/ui/js/state.js';
import { clock, runtime, langList, since, episodeLabel, seasonLabel, maturityLabel, timeLeft, initials } from '/ui/js/format.js';
import { rowFor, lazyMount, dropMountedRows, reactionControl } from '/ui/js/plugins.js';
import { startPreview, stopPreview } from '/ui/js/video.js';
import { pushHandler, popHandler } from '/ui/js/input.js';
import { token, tokens } from '/ui/js/theme.js';
import { feature } from '/ui/js/features.js';
import { scenixButton } from '/ui/js/components/button.js';
import { detailLayout, themeScreen, themeSlot } from '/ui/js/components/screen.js';
import { themeTemplates } from '/ui/js/components/screen-contract.js';

/* Same evidence rule as the player and the card badges: a maturity tier the hub only guessed is not a
   fact, so the certificate, the content notes and the Age line render only when the hub vouches for
   them (`ratingEvidence`) and carries advisories. Copied locally; there is no shared util on purpose. */
function evidenced(item) {
  return !!item && !!item.ratingEvidence
    && Array.isArray(item.advisories) && item.advisories.length > 0;
}

export function screen(ctx, identity, route) {
  const layout = detailLayout(tokens().pack);
  const consoleLayout = layout.variant === 'console';
  const splitLayout = layout.variant === 'split';
  const root = themeScreen('detail', 'screen detail', {
    detailLayout: layout.variant, detailMaterial: layout.glass ? 'glass' : 'solid',
  });
  const cached = metaCache.get(identity);
  let item = cached || null;

  const hero = el('div', { class: 'detail-hero' });
  const backButton = scenixButton({
    label: 'Back', leading: 'back', kind: 'secondary', dataset: { act: 'back' }, press: () => ctx.back(),
  });
  backButton.classList.add('detail-back');
  focus.focusable(backButton);
  const body = el('div', { class: 'detail-body' });
  // The record modal hands focus back to this button, so it has to outlive the paint that made it.
  let playBtn = null;
  // A detail page that opens from a card already has the tile in `metaCache`; one opened by a deep link
  // does not. Both must show something branded while the hub answers, not a bare "Loading…".
  const loading = el('div', { class: 'detail-loading', role: 'status', 'aria-live': 'polite' },
    el('div', { class: 'dl-mark', text: 'Scenix' }),
    el('div', { class: 'dl-bar' }, el('i')),
    el('div', { class: 'dl-text', text: 'Reading this title…' }));
  root.appendChild(backButton);
  root.appendChild(themeSlot(root, 'backdrop', hero));
  root.appendChild(body);
  if (!item) { root.appendChild(loading); ctx.__detailLoading = loading; }

  /* ------------------------------------------------------------------ skeleton */

  function paintLoading() {
    if (!loading.isConnected) root.appendChild(loading);
  }

  // A rejected /meta must land somewhere honest: keep the branded furniture, drop the spinning bar, and
  // offer the one control that matters — try again.
  let failed = false;
  // build 95: the hero's focus listener unsubscribe, held so disposal can take it down with the screen.
  let offHeroFocus = null;
  // The hero dwell arm's cancel, held beside it so disposal takes the pending timer down with the screen.
  let cancelDwell = null;
  let autoRetried = false;
  function paintError() {
    failed = true;
    loading.remove();
    hero.textContent = '';
    body.textContent = '';
    const retry = el('button', { class: 'btn white big', type: 'button' }, 'Try again');
    retry.onclick = () => {
      const stale = root.querySelector('.detail-load-error');
      if (stale) stale.remove();
      failed = false;
      paintLoading();
      load();
    };
    focus.focusable(retry);
    root.appendChild(el('div', { class: 'detail-load-error', role: 'alert' },
      el('div', { class: 'dl-mark', text: 'Scenix' }),
      el('p', { class: 'dl-text', text: 'This title did not load. The hub may be restarting — trying again is usually enough.' }),
      retry));
    // The copy promises "trying again is usually enough", so make the app do what the copy says: one
    // silent retry a few seconds after the failure. A hub restarting, or a socket reset mid-boot, heals
    // by itself and nobody should have to read a card for a blip that already answered. A second failure
    // leaves the manual button as the only way out - past that point, repeating silently hides bad news.
    if (!autoRetried) {
      autoRetried = true;
      const note = root.querySelector('.detail-load-error .dl-text');
      if (note) note.textContent = 'The hub did not answer. Trying once more on its own…';
      setTimeout(() => {
        if (!root.isConnected || !failed) return;
        const stale = root.querySelector('.detail-load-error');
        if (stale) stale.remove();
        failed = false;
        paintLoading();
        load();
      }, 4000);
    }
  }

  /* -------------------------------------------------------------------- paint */

  function paint() {
    loading.remove();
    hero.textContent = '';
    body.textContent = '';
    const artwork = item.backdrop || item.poster;
    const sideArt = layout.kids ? artwork : item.poster;
    hero.classList.toggle('has-art', !!artwork);
    hero.classList.toggle('has-poster', splitLayout && !!sideArt);
    if (artwork && !layout.kids) hero.appendChild(el('img', { class: 'bg', src: imageUrl(artwork, 1280), alt: '', decoding: 'async' }));
    // Editorial packs put the poster beside the words; the backdrop still fills the frame behind both.
    if (splitLayout && sideArt) {
      hero.appendChild(el('img', { class: 'dh-poster', src: imageUrl(sideArt), alt: '', decoding: 'async' }));
    }
    // The trailer plays inside the hero frame, behind the words, exactly as it does on the home billboard.
    const preview = el('div', { class: 'preview' });
    hero.appendChild(preview);
    hero.appendChild(el('div', { class: 'scrim' }));
    hero.__previewSlot = preview;

    /* The words sit on the backdrop, the way the sheets draw them: the shelf line, the title's own
       lettering, the hub's facts about it, and the row that starts playing it. */
    const dh = themeSlot(root, 'header', el('div', { class: 'dh' }));
    hero.appendChild(dh);

    const kind = item.type === 'live' || item.live ? 'Live TV' : item.type === 'series' ? 'Series' : 'Movie';
    root.setAttribute('aria-label', item.title || 'Title details');
    if (consoleLayout) dh.appendChild(el('div', { class: 'kicker', text: kind }));
    // A logotype is artwork; plain text is the fallback rather than the design.
    if (item.logo && !consoleLayout) {
      const logo = el('img', { class: 'logo', src: imageUrl(item.logo, 560), alt: item.title || '' });
      logo.addEventListener('error', () => logo.replaceWith(el('h1', { text: item.title || '' })));
      dh.appendChild(logo);
    } else dh.appendChild(el('h1', { text: item.title || '' }));

    /* The metadata line: only the parts the hub actually answered for. */
    const mat = el('div', { class: 'mat' });
    const certificate = evidenced(item) ? maturityLabel(item) : '';
    const length = Number(item.durationMs) > 0 ? runtime(item.durationMs) : '';
    if (consoleLayout) {
      const facts = el('dl', { class: 'detail-facts' });
      const factsForTitle = [
        ['Released', item.year], ['Rated', certificate], ['Length', length],
      ];
      const episodes = Array.isArray(item.episodes) ? item.episodes : [];
      if (item.type === 'series' && episodes.length) {
        factsForTitle.push(['Seasons', new Set(episodes.map((episode) => episode.season ?? 1)).size]);
      }
      for (const [label, value] of factsForTitle) {
        if (!value) continue;
        facts.appendChild(el('div', {}, el('dt', { text: label }), el('dd', { text: String(value) })));
      }
      if (facts.childElementCount) dh.appendChild(facts);
    } else {
      if (item.year) mat.appendChild(el('span', { text: String(item.year) }));
      if (length) mat.appendChild(el('span', { text: length }));
      if (certificate) mat.appendChild(el('span', { class: 'matbox', text: certificate }));
    }
    if (item.live) mat.appendChild(el('span', { class: 'badge live' }, el('i'), el('span', { text: 'Live' })));
    if (Array.isArray(item.languages) && item.languages.length) mat.appendChild(el('span', { text: langList(item.languages) }));
    // A tier that is a word is worth showing; a bare number is the hub's internal ranking band, not a viewer's word.
    if (item.tier && isNaN(Number(item.tier))) mat.appendChild(el('span', { class: 'tagq', text: String(item.tier) }));
    if (Array.isArray(item.sources) && item.sources.some((s) => /1080|2160|4k|uhd/i.test(String(s.quality || '')))) {
      mat.appendChild(el('span', { class: 'hdbadge', text: 'HD' }));
    }
    /* The hub's own score, whenever the hub has one. It used to be listed in "What this hub knows" and
       nowhere a viewer looks, which is where eight of the "this theme hides the rating" reports came from. */
    const rraw = item.rating;
    const rval = rraw && typeof rraw === 'object' ? Number(rraw.value) : Number(rraw);
    if (feature('detailRating') && Number.isFinite(rval) && rval > 0) {
      mat.appendChild(el('span', { class: 'dh-rating' },
        el('b', { text: `★ ${rval.toFixed(1)}` }),
        el('small', { text: (rraw && rraw.source) ? String(rraw.source) : 'on this hub' })));
    }
    if (Number(item.match) > 0) mat.appendChild(el('span', { class: 'tagq g', text: `${item.match}% match` }));
    if (mat.childNodes.length) dh.appendChild(mat);

    /* "#3 …" is this hub's own shelf in its own order: the position comes from the board the hub ranked
       the tile onto, or failing that from the row this title actually arrived on. Either way the line
       claims nothing the hub did not already say. */
    const board = item.board && Number.isFinite(Number(item.board.rank)) ? item.board : null;
    const spot = board ? null : shelfSpot();
    if (board || spot) {
      dh.appendChild(el('div', { class: 'trend' },
        el('b', { text: `#${board ? board.rank : spot.index + 1}` }),
        el('span', { text: (board && board.list) || spot.title || 'on this hub' })));
    }

    /* Actions: Play, or Resume with the time actually left; the list; and what the hub really has. */
    const prog = item.progress || null;
    const progressDuration = Number(prog?.durationMs) || Number(item.durationMs);
    const resuming = Number(prog?.positionMs) > 0;
    playBtn = scenixButton({ label: resuming ? 'Resume' : (item.live ? 'Watch live' : 'Play'),
      leading: 'play', sizeClass: 'big', dataset: { act: 'play' }, press: () => play() });
    if (!consoleLayout && prog && prog.positionMs > 5000 && progressDuration > 0) {
      playBtn.appendChild(el('span', { class: 'tagq', style: 'margin-left:12px', text: timeLeft(prog.positionMs, progressDuration) }));
    }
    focus.focusable(playBtn);

    const on = inMyList(item.identity);
    const savedListName = listName(item.identity);
    const listBtn = scenixButton({
      kind: 'secondary', sizeClass: 'big', dataset: { act: 'list' },
      label: on ? `In ${savedListName}` : savedListName, leading: on ? 'check' : 'plus',
      press: async () => {
        await ctx.list(item);
        const now = inMyList(item.identity);
        listBtn.setAttribute('aria-pressed', String(now));
        listBtn.setAttribute('aria-label', listActionLabel(item.identity, now));
        listBtn.replaceChildren(icon(now ? 'check' : 'plus'), el('span', { text: now ? `In ${savedListName}` : savedListName }));
      },
    });
    listBtn.setAttribute('aria-pressed', String(on));
    listBtn.setAttribute('aria-label', listActionLabel(item.identity, on));
    focus.focusable(listBtn);

    let restartBtn = null;
    if (resuming && !layout.kids) {
      restartBtn = scenixButton({
        kind: 'secondary', sizeClass: 'big', label: 'Start over', leading: 'refresh',
        dataset: { act: 'restart' },
        press: async () => {
          restartBtn.disabled = true;
          try {
            await api.resetProgress({ profile: session.profile?.id, identity: item.identity });
            play(null, true);
          } catch {
            toast('Couldn’t start over. Try again.');
            restartBtn.disabled = false;
          }
        },
      });
      focus.focusable(restartBtn);
    }

    const trailerBtn = !item.live && feature('detailTrailer') ? scenixButton({
      kind: 'secondary', label: 'Trailer', leading: 'film',
      sizeClass: 'detail-utility', dataset: { act: 'trailer' }, press: () => playTrailer(),
    }) : null;
    const reactions = feature('detailRate') ? reactionControl(item, { label: item.title || 'this title' }) : null;
    const infoBtn = el('button', { class: 'round detail-utility', type: 'button', dataset: { act: 'info' },
      'aria-label': 'About this title', onclick: () => showRecord(infoBtn) }, icon('info'));
    for (const button of [trailerBtn, infoBtn, ...(reactions?.querySelectorAll('.r') || [])]) {
      if (button) focus.focusable(button);
    }

    const { primaryActions, secondaryActions } = themeTemplates.detail.presentation;
    const primary = { play: playBtn, restart: restartBtn, list: listBtn };
    const secondary = { trailer: trailerBtn, reaction: reactions, info: infoBtn };
    const actions = themeSlot(root, 'actions', el('div', { class: 'detail-actions' },
      primaryActions.map(key => primary[key])));
    const utilities = themeSlot(root, 'reactions', el('div', { class: 'detail-reactions' },
      secondaryActions.map(key => secondary[key])));
    const commands = consoleLayout ? el('div', { class: 'detail-command' }) : dh;
    if (consoleLayout) hero.appendChild(commands);
    if (consoleLayout) {
      commands.appendChild(el('div', { class: 'detail-status' },
        el('span', { text: 'Play status' }),
        el('span', { text: resuming ? clock(prog.positionMs) : 'Ready' })));
    }
    commands.appendChild(actions);

    // Progress stays with the primary playback controls.
    if (resuming && progressDuration > 0) {
      const pct = Math.max(0, Math.min(100, (prog.positionMs / progressDuration) * 100));
      const progress = el('div', { class: 'resume-line', role: 'progressbar',
        'aria-label': 'Watched', 'aria-valuenow': Math.round(pct) },
        el('i', { style: `width:${pct}%` }));
      if (consoleLayout) commands.insertBefore(progress, actions);
      else commands.appendChild(progress);
    }

    /* ------------------------------------------------------------------ seasons */
    /* Whoever is still watching lands on the season they left; everyone else on the newest. */
    commands.appendChild(utilities);

    const eps = Array.isArray(item.episodes) ? item.episodes : [];
    if (eps.length) {
      const seasons = [...new Set(eps.map((e) => (e.season === undefined ? 1 : e.season)))].sort((a, b) => a - b);
      const count = (s) => eps.filter((e) => (e.season === undefined ? 1 : e.season) === s).length;
      let season = seasons[seasons.length - 1];
      if (prog && prog.episode && seasons.indexOf(prog.episode.season) >= 0) season = prog.episode.season;
      const head = el('h2', { class: 'sect-title' });
      const wrap = themeSlot(root, 'episodes', el('div', { class: 'episodes v' }));
      // On the first paint the screen's own default focus (the Play button, up in the hero) decides where
      // the ring lands; claiming it for the strip as well would scroll the page under the title.
      // Switching a season is a deliberate move, so then the ring does follow the new strip.
      const paintEpisodes = (follow) => {
        const shown = season === null ? eps : eps.filter((e) => (e.season === undefined ? 1 : e.season) === season);
        head.textContent = '';
        head.appendChild(el('span', { text: season === null ? 'All seasons' : seasonLabel(season) }));
        head.appendChild(el('span', { class: 'note', text: `${shown.length} episode${shown.length === 1 ? '' : 's'}` }));
        wrap.textContent = '';
        if (!item.live) wrap.appendChild(trailerTile());
        shown.forEach((e, i) => wrap.appendChild(epRow(e, i)));
        if (follow) focus.focusDefault(wrap.querySelector('.epv'));
      };
      body.appendChild(head);
      if (seasons.length > 1) body.appendChild(seasonPick());
      body.appendChild(wrap);
      paintEpisodes();

      /* A row, not a chip bar — the same shape every other choice on this app has. The row names the
         season and how many episodes it holds; OK opens the dial the remote actually turns, exactly like
         a settings value: the season huge in the middle, Up/Down moving through them, OK refilling the
         list, Back leaving it untouched. Walking past the wrong season costs nothing. */
      function seasonPick() {
        // "All seasons" rides at the top of the dial, past the newest — one value out of a fixed list.
        const values = [...seasons, null];
        const show = (v) => (v === null
          ? `All seasons · ${eps.length} episodes`
          : `${seasonLabel(v)} · ${count(v)} episode${count(v) === 1 ? '' : 's'}`);
        const lv = el('span', { class: 'lv', text: show(season) });
        const b = el('button', { class: 'li act seasonpick', type: 'button', 'data-nav': 'h',
          'aria-label': `Season: ${show(season)}`, onclick: open },
        el('div', { class: 'ltext' },
          el('span', { class: 'lname', text: 'Season' }),
          el('span', { class: 'note', text: `${seasons.length} seasons on this hub` })),
        lv, el('span', { class: 'chev' }, icon('chevRight')));
        focus.focusable(b);
        let i = values.indexOf(season);
        if (i < 0) i = values.length - 2; // default to the newest real season
        function open() {
          const box = el('div', { class: 'mbox wheel' },
            el('h2', { text: 'Season' }),
            el('div', { class: 'wdial' },
              (() => { const u = el('button', { class: 'warrow', type: 'button', 'aria-label': 'Newer' }, icon('chevUp')); focus.focusable(u); u.onclick = () => move(1); return u; })(),
              (() => { const v = el('button', { class: 'wval', type: 'button' }); focus.focusable(v); v.onclick = () => commit(); return v; })(),
              (() => { const d = el('button', { class: 'warrow', type: 'button', 'aria-label': 'Older' }, icon('chevDown')); focus.focusable(d); d.onclick = () => move(-1); return d; })()),
            el('p', { class: 'whint', text: 'Up and Down change it · OK chooses · Back cancels' }));
          const wval = box.querySelector('.wval');
          const paintVal = () => {
            wval.textContent = show(values[i]);
            wval.setAttribute('aria-label', `Season: ${show(values[i])}`);
            // The number re-pops on every step, so turning the dial has a tick you can see.
            wval.classList.remove('pop');
            void wval.offsetWidth;
            wval.classList.add('pop');
          };
          const move = (d) => {
            const j = Math.min(values.length - 1, Math.max(0, i + d));
            if (j === i) return;
            i = j;
            paintVal();
          };
          const commit = () => {
            ctx.closeModals();
            season = values[i];
            lv.textContent = show(season);
            b.setAttribute('aria-label', `Season: ${show(season)}`);
            lv.classList.remove('bump');
            void lv.offsetWidth;
            lv.classList.add('bump');
            paintEpisodes(true);
          };
          // The dial claims the D-pad while it is up: Up/Down move wherever the ring happens to be in
          // the box, OK means "choose", and Escape falls through to the modal's own cancel.
          const lane = (e, key) => {
            if (key === 'ArrowUp') { move(1); return true; }
            if (key === 'ArrowDown') { move(-1); return true; }
            if (key === 'Enter' || key === 'NumpadEnter' || key === ' ') { commit(); return true; }
            return false;
          };
          paintVal();
          ctx.mountModal(box, () => popHandler(lane));
          pushHandler(lane);
          focus.focusDefault(wval);
        }
        return b;
      }
    }

    /* --------------------------------------------------------------- the columns */
    const sources = Array.isArray(item.sources) ? item.sources : [];
    const cols = el('div', { class: 'detail-cols' });
    const main = el('div');
    const side = el('div');
    cols.appendChild(main);
    cols.appendChild(side);
    body.appendChild(cols);

    const blurb = item.overview || item.synopsis || item.tagline || '';
    if (blurb) {
      main.appendChild(el('h2', { class: 'sect-title' }, el('span', { text: 'Overview' })));
      main.appendChild(el('p', { class: 'blurb', text: blurb }));
    }
    if (item.tubeChannel?.id && item.tubeChannel.name) {
      const creator = el('button', { class: 'btn ghost', type: 'button', text: item.tubeChannel.name,
        'aria-label': `Browse ${item.tubeChannel.name}`,
        onclick: () => ctx.navigate('tube', item.tubeChannel.id) });
      focus.focusable(creator);
      main.appendChild(creator);
    }
    if (Array.isArray(item.genres) && item.genres.length) {
      const chips = el('div', { class: 'chips' });
      for (const g of item.genres) chips.appendChild(el('span', { class: 'chip', text: g }));
      main.appendChild(chips);
    }

    /* --------------------------------------------------------------------- cast */
    /* Names and, when the hub's optional TMDB enrichment found them, faces and roles. A missing portrait
       stays a person's initials rather than a generic silhouette. */
    const cast = Array.isArray(item.cast) ? item.cast : [];
    const grid = el('div', { class: 'cast' });
    for (const c of cast.slice(0, 18)) {
      const name = typeof c === 'string' ? c : ((c && (c.name || c.person)) || '');
      if (!name) continue;
      const face = el('div', { class: 'face' });
      if (c && c.profile) face.appendChild(el('img', { src: c.profile, alt: name, loading: 'lazy', decoding: 'async' }));
      else face.textContent = initials(name);
      grid.appendChild(el('div', { class: 'who' }, face,
        el('div', { class: 'nm', text: name }),
        (c && c.character) ? el('div', { class: 'role', text: c.character }) : null));
    }
    if (grid.childNodes.length) {
      main.appendChild(el('h2', { class: 'sect-title' }, el('span', { text: 'Cast' })));
      main.appendChild(grid);
    }
    // What the certificate suggests, in the same words the player shows. It is not a scene guide and the
    // line says where it came from.
    if (evidenced(item)) {
      main.appendChild(el('div', { class: 'advisory-line' },
        el('b', { text: 'Content notes' }),
        el('span', { text: 'Based on the certificate: ' + item.advisories.join(' · ') })));
    }

    /* ------------------------------------------------------------------ details */
    /* The copy list lives in the player now: one Play button, and the Source sheet lists every ranked
       copy with its reason. A second picker on the detail page was duplication, and the "why" column
       was hub reasoning the viewer does not need before pressing Play. */
    const facts = el('div', { class: 'detail-facts' });
    const fact = (label, value, cls) => {
      if (value === undefined || value === null || value === '') return;
      facts.appendChild(el('div', { class: 'df' },
        el('span', { class: 'dk', text: label }),
        el('span', { class: 'dv' + (cls ? ' ' + cls : ''), text: String(value) })));
    };
    if (evidenced(item)) fact('Rating', maturityLabel(item) || 'Not rated', maturityLabel(item) ? '' : 'muted');
    if (evidenced(item) && Number(item.minAge)) fact('Age', `${item.minAge}+`);
    if (evidenced(item)) fact('Content', item.advisories.join(' · '));
    if (Array.isArray(item.genres) && item.genres.length) fact('Genres', item.genres.join(', '));
    if (item.releasedAt) fact('Released', new Date(item.releasedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }));
    if (item.addedAt) fact('On this hub', since(item.addedAt));
    if (Array.isArray(item.languages) && item.languages.length) fact('Audio', langList(item.languages));
    if (Array.isArray(item.subtitleLanguages) && item.subtitleLanguages.length) fact('Subtitles', langList(item.subtitleLanguages));
    if (prog && prog.positionMs > 5000) fact('Left off', clock(prog.positionMs));
    if (facts.childNodes.length) {
      side.appendChild(el('h2', { class: 'sect-title' }, el('span', { text: 'Details' })));
      side.appendChild(facts);
    }

    related();

    /* The trailer, if the hub can find one, plays in the hero frame after a moment — the same rule the
       home billboard uses, so a title is never a wall of stills. */
    let dwell = null;
    const TRAILER_DWELL = Number(token('preview', 'delayMs', 1500));
    // A touchscreen parks its ring wherever the app puts it and never walks it into the hero on its own,
    // so a focus-gated arm would make the phone the one surface where a title is always a wall of stills.
    // The tap that opened this screen was the intent; the hero gets the moment the television's ring earns.
    const coarseTouch = matchMedia('(hover: none) and (pointer: coarse)').matches;
    const armTrailer = () => {
      // One owner for the feature: the same flag that hides the Trailer button also gates this arm, so a
      // hub that turned the feature off cannot leak motion from the hero alone.
      if (dwell || item.live || !feature('detailTrailer')) return;
      dwell = setTimeout(() => playTrailer(true), TRAILER_DWELL);
    };
    const cancelTrailer = () => { if (dwell) { clearTimeout(dwell); dwell = null; } };
    cancelDwell = cancelTrailer;
    // build 95: keep the unsubscribe so __dispose can take it down — a listener left behind follows the
    // ring onto the NEXT screen and stops or re-arms the shared preview video from there.
    offHeroFocus = focus.onFocus((n) => {
      const inHero = n && n.closest && n.closest('.detail-hero');
      const onTrailer = n && n.classList && n.classList.contains('trailer');
      if (inHero || onTrailer) { armTrailer(); return; }
      // Where the ring lands on a touchscreen carries no viewing intent (the ruling web-shell.css makes for
      // card panels): parking it on Play must not cancel the promise this screen already made to its hero.
      if (coarseTouch) return;
      cancelTrailer(); stopPreview();
    });
    if (coarseTouch) armTrailer();
  }

  /**
   * One episode in the list — vertical, like Netflix's, because the thing that decides whether you press
   * play on an episode is its name and its synopsis, and a horizontal still-strip has no room for either.
   * The hub's own keys: `thumb` for the still, `title` for the name (the raw addon field is `name`, and a
   * hub that has not been mapped yet still sends it), `synopsis` for the summary. It sends no length per
   * episode, so the line under the title is the length only when a hub does have one.
   */
  function epRow(e, i) {
    const seasonNo = e.season !== undefined ? e.season : 1;
    const epNo = e.episode !== undefined ? e.episode : i + 1;
    const label = episodeLabel(seasonNo, epNo);
    const title = e.title || e.name || '';
    const still = e.thumb || e.still || '';
    const syn = e.synopsis || e.overview || '';
    const no = String(epNo).padStart(2, '0');
    const nxt = nextEpisode(e);
    const row = el('button', { class: 'epv', type: 'button',
      onclick: () => ctx.play(item, {
        title: title || item.title, season: seasonNo, episode: epNo,
        next: nxt ? Object.assign({}, nxt, { identity: item.identity }) : null,
      }) },
    // The number stands at the left like Netflix's; the still keeps its slot with the number as the
    // picture when the metadata source has no artwork for this episode.
    el('span', { class: 'epnum', text: no }),
    el('div', { class: `epart${still ? '' : ' nostill'}` },
      still ? el('img', { src: still, alt: '', loading: 'lazy' }) : el('span', { text: no })),
    el('div', { class: 'eptxt' },
      el('div', { class: 'en' },
        el('span', { text: title || label }),
        Number(e.durationMs) > 0 ? el('span', { class: 'eq', text: runtime(e.durationMs) }) : null),
      syn ? el('div', { class: 'esy', text: syn }) : null));
    focus.focusable(row);
    return row;
  }

  /** The trailer is an episode of one, filed at the front of the list. */
  function trailerTile() {
    const still = item.backdrop || item.poster;
    const b = el('button', { class: 'epv trailer', type: 'button', 'aria-label': 'Play trailer',
      onclick: () => playTrailer() },
    el('span', { class: 'epnum', text: '' }),
    el('div', { class: 'epart' },
      still ? el('img', { src: imageUrl(still), alt: '', loading: 'lazy' }) : null,
      el('span', { class: 'trailer-play' }, icon('play', { solid: true }))),
    el('div', { class: 'eptxt' }, el('div', { class: 'en', text: 'Trailer' })));
    focus.focusable(b);
    return b;
  }

  function nextEpisode(e) {
    const eps = Array.isArray(item.episodes) ? item.episodes : [];
    const i = eps.indexOf(e);
    return i >= 0 && i + 1 < eps.length ? eps[i + 1] : null;
  }

  /* ------------------------------------------------------------------ actions */

  function play(source, fromStart = false) {
    const episodes = Array.isArray(item.episodes) ? item.episodes : [];
    const resume = item.progress?.episode || item;
    const selected = episodes.find(e => e.season === resume.season && e.episode === resume.episode) || episodes[0];
    const next = selected ? nextEpisode(selected) : null;
    ctx.play(item, {
      title: item.title,
      type: item.type,
      season: selected?.season ?? resume.season,
      episode: selected?.episode ?? resume.episode,
      positionMs: fromStart ? 0 : progPosition(),
      next: next ? Object.assign({}, next, { identity: item.identity }) : null,
      source: source ? { id: source.id, label: source.label, provider: source.provider } : undefined,
    });
  }
  function progPosition() {
    const p = item.progress;
    return p && Number(p.positionMs) > 5000 ? Math.round(p.positionMs) : undefined;
  }

  // build 95: the old one-shot boolean turned every later press into "No trailer" even when the hub had
  // already answered and focus had merely detached the playing element. Remember the promise per identity
  // instead: a second press replays what was found, once, honestly.
  const trailerSeen = new Map();
  function getTrailerSafe() {
    const key = String(item.identity);
    if (trailerSeen.has(key)) return trailerSeen.get(key);
    const p = (async () => {
      try {
        // One owner for the ask: js/api.js getTrailer() owns the 404-means-no-trailer contract and carries the
        // profile. The old ternary kept a fallback to api.trailer(identity) for api objects lacking getTrailer,
        // but this bundle's api object never had one, so every press took the fallback, dropped the profile, and
        // left the hub searching for a profile literally named "undefined".
        const t = await getTrailer(item.identity, session.profile && session.profile.id);
        return t && (t.url || t.proxiedUrl) ? t : null;
      } catch (e) {
        return null;
      }
    })();
    trailerSeen.set(key, p);
    return p;
  }
  function playTrailer(silent = false) {
    const p = getTrailerSafe();
    // The resolve window is the one stretch where this screen shows nothing but a still for seconds at a
    // time - the hub's youtube lookup can take several seconds under an addon cooldown. A named wait turns
    // dead air into explained air. It lives only while the ask is in flight: shown after 450ms so a cached
    // hit never flashes a line nobody had time to read, removed the moment the clip or the silence answers.
    if (!statNode && !statTimer) statTimer = setTimeout(trailerStatusShow, 450);
    p.then((t) => {
      trailerStatusHide();
      if (!t) { if (!silent) toast('No trailer for this title on this hub.'); return; }
      startPreview(hero.__previewSlot || hero, t, item.backdrop || item.poster);
    });
  }

  let statTimer = null;
  let statNode = null;
  function trailerStatusShow() {
    statTimer = null;
    if (!root.isConnected) return;
    if (!statNode || !statNode.isConnected) {
      statNode = el('div', { class: 'trailer-status', role: 'status' },
        el('i'), el('span', { text: 'Finding trailer…' }));
      hero.appendChild(statNode);
    }
  }
  function trailerStatusHide() {
    if (statTimer) { clearTimeout(statTimer); statTimer = null; }
    if (statNode) { statNode.remove(); statNode = null; }
  }

  /**
   * What the hub really returned, on request. When a poster is missing or a copy is listed as unavailable,
   * this is the difference between a bug report and a guess.
   */
  function showRecord(trigger) {
    const rows = [];
    const add = (k, v) => { if (v !== undefined && v !== null && v !== '') rows.push(el('div', { class: 'li' }, el('span', { text: k }), el('span', { class: 'lv', text: String(v) }))); };
    add('Title', item.title);
    add('Identity', item.identity);
    add('Type', item.type);
    add('Provider', item.provider);
    add('Match', item.match);
    add('Tier', item.tier);
    add('Year', item.year);
    add('Runtime', Number(item.durationMs) > 0 ? runtime(item.durationMs) : '');
    add('Maturity', item.maturity);
    add('Minimum age', item.minAge);
    add('Languages', Array.isArray(item.languages) ? langList(item.languages) : '');
    add('Genres', Array.isArray(item.genres) ? item.genres.join(', ') : '');
    add('Episodes', Array.isArray(item.episodes) ? item.episodes.length : 0);
    add('Cast', Array.isArray(item.cast) ? item.cast.length : 0);
    add('Copies', Array.isArray(item.sources) ? item.sources.length : 0);
    add('Kinds', Array.isArray(item.sources) ? [...new Set(item.sources.map((s) => s.kind).filter(Boolean))].join(', ') : '');
    add('Position', item.progress ? clock(item.progress.positionMs) : '');
    add('Stream id', item.streamId);
    const box = el('div', { class: 'mbox' }, el('h2', { text: 'What this hub knows' }),
      el('p', { text: 'Straight from /app/v1/meta — the record your addons contributed.' }), ...rows);
    // Hand the ring back to whoever opened this record: the About button on touch devices, the Play
    // button as the historical fallback.
    ctx.mountModal(box, () => focus.setFocus(trigger && trigger.isConnected ? trigger : playBtn, { scroll: false }));
    focus.focusDefault(box.querySelector('.li'));
  }

  /** Where this title actually sits on this hub's own shelves, for the "#n in <row>" line. */
  function shelfSpot() {
    for (const r of ((session.home && session.home.rows) || [])) {
      if (!r || r.id === 'continue' || r.card === 'hero') continue;
      const i = (r.items || []).findIndex((it) => it && it.identity === item.identity);
      if (i >= 0) return { index: i, title: r.title || null };
    }
    return null;
  }

  /* ------------------------------------------------------------------ related */

  /* Two places quote this hub's own shelves — the shelf line in the hero and the related row below the
     record — and both read the payload the home screen loads. A title opened straight from a URL has never
     asked for it, so ask once here and cache it exactly the way home does. A hub that will not answer about
     shelves simply gets fewer shelves on screen; nothing here invents a "more like this". */
  async function ensureShelves() {
    const pid = session.profile && session.profile.id;
    if (!pid || (session.home && session.home.__profile === pid)) return;
    try {
      const home = await api.home(pid);
      home.__profile = pid;
      session.home = home;
    } catch (e) { /* as just said */ }
  }

  function related() {
    const pool = [];
    const seen = new Set([item.identity]);
    const genres = new Set(Array.isArray(item.genres) ? item.genres : []);
    for (const r of ((session.home && session.home.rows) || [])) {
      if (r.id === 'continue') continue;
      for (const it of (r.items || [])) {
        if (!it || !it.identity || seen.has(it.identity)) continue;
        const sameType = it.type && item.type && it.type === item.type;
        const sharesGenre = Array.isArray(it.genres) && it.genres.some((g) => genres.has(g));
        if (sameType || sharesGenre) { seen.add(it.identity); pool.push(it); }
      }
    }
    if (!pool.length) {
      // An honest empty state instead of silence: this row speaks about this hub's own shelves, so when
      // they hold nothing alike it says so rather than pretending the section never existed. A thin pool
      // still gets the row — one lookalike is still an answer, and hiding it is the lie.
      root.appendChild(el('div', { class: 'sect-empty' },
        el('h2', { class: 'sect-title' }, el('span', { text: 'More like this' })),
        el('p', { text: 'This hub has not found anything similar yet.' })));
      return;
    }
    const synth = { id: `related-${item.identity}`, card: 'poster', title: 'More like this', items: pool.slice(0, 24) };
    const builder = rowFor(synth);
    const node = builder(synth, {
      index: 99,
      play: (it) => ctx.play(it, { title: it.title, type: it.type }),
      open: (it) => ctx.open(it),
      list: ctx.list,
      cardActions: ctx.cardActions,
      explore: () => {},
    });
    // The row is a shell until something tells the shared lazy mounter which scroller it lives in — the same
    // contract the home screen uses, so a synthesised row fills itself as it is scrolled into view.
    if (node) { root.appendChild(node); lazyMount(node, { root }); }
  }

  /* -------------------------------------------------------------------- load */

  const offs = [];
  let handler = null;
  let dead = false;

  /* A tile's Trailer button does not send the viewer to a different page, it sends them here already asked
     for the clip (`#/detail/<id>?trailer=1`). Quiet when there is none: the page they wanted is up. */
  function maybeTrailer() {
    const q = route && route.query;
    const wants = q && typeof q.get === 'function' ? q.get('trailer') === '1' : /trailer=1/.test(String(q || ''));
    if (!wants || !item || item.live || !feature('detailTrailer')) return;
    playTrailer(true);
  }

  async function load() {
    const pid = session.profile && session.profile.id;
    // Asked for beside the record so the first paint can already quote the hub's shelves. Arriving from
    // home, where that payload is cached, this costs nothing extra.
    let r = null;
    try {
      [, r] = await Promise.all([ensureShelves(), api.meta(identity, pid)]);
    } catch (e) {
      // Without a catch here the branded loader stood forever: nothing downstream ever ran, so the bar
      // kept animating against a request that had already failed.
      if (dead || !root.isConnected) return;
      paintError();
      return;
    }
    if (dead || !root.isConnected) return;
    item = (r && r.item) || r || {};
    if (!item.identity) item.identity = identity;
    rememberMeta(item);
    paint();
    handler = (e, key) => {
      if (key === 'MediaPlayPause' || key === 'PlayPause') { play(); return true; }
      return false;
    };
    pushHandler(handler);
    focus.focusDefault(root.querySelector('.detail-actions .btn'));
    maybeTrailer();
  }

  if (item) {
    paint();
    handler = (e, key) => ((key === 'MediaPlayPause' || key === 'PlayPause') ? (play(), true) : false);
    pushHandler(handler);
    focus.focusDefault(root.querySelector('.detail-actions .btn'));
    maybeTrailer();
  } else {
    load();
  }

  root.__defaultFocus = () => (failed
    ? root.querySelector('.detail-load-error .btn')
    : root.querySelector('.detail-actions .btn'));
  root.__dispose = () => {
    dead = true;
    // A dwell armed at mount is only cleared here: an unsubscribed timer would resolve a trailer nobody
    // is looking at anymore and spend the round trip on a detached hero.
    if (cancelDwell) { cancelDwell(); cancelDwell = null; }
    stopPreview();
    if (handler) popHandler(handler);
    if (offHeroFocus) offHeroFocus();
    dropMountedRows(root);
  };
  return root;
}
