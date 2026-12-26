/* ==========================================================================
   packages/design-kit/components/sc-card.js - one card on a rail or grid.
   Light DOM on purpose: components.css styles the card's internals directly,
   and a screen may need to reach into the card (the focal morph grabs the
   .sc-card__art node and migrates it). The element composes data
   (posterSpec, progress, rank, now badge) into the measured card shape; it
   never decides what activation means - it dispatches an "sc-activate"
   event and the screen routes.

   posterSpec: { hueA, hueB, title } - deterministic gradient stage-lighting
   art, no external images. The lift lives on the child .sc-card__art (see
   components.css); this element stays put under the pointer.
    ========================================================================== */

import { buildRatingChip } from './rating-chip.js';

/* r286: pending press origins keyed by pointerId, plus the single document-
   level release judge they feed. Module scope because every card instance
   shares ONE gesture truth: a tap is judged by where the press landed and
   where the release lands against the card's CURRENT rect - never by which
   node the DOM decided to deliver the event to.
   r322 Netflix activation: the WHOLE card is the play target and Enter plays;
   the corner info tab is the detail door. The old split made the viewer aim
   at a small overlay circle for one-click play - the complaint was exactly
   that two-step. An info-tab release dispatches nothing here: the button's
   native click owns it, so one tap never fires two events. */
const SC_CARD_TAP_SLOP_PX = 12;
const SC_CARD_TAPS = new Map();
let scCardReleaseWired = false;
function scCardJudgeRelease(e) {
  const t = SC_CARD_TAPS.get(e.pointerId);
  SC_CARD_TAPS.delete(e.pointerId);
  if (!t || !e.isPrimary) return;
  const card = t.card;
  if (!card.isConnected) return;
  if (Math.hypot(e.clientX - t.x, e.clientY - t.y) > SC_CARD_TAP_SLOP_PX) return; /* dragged, not tapped */
  const r = card.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
  const infoHit = e.target && e.target.closest ? e.target.closest('.sc-card__info') : null;
  if (infoHit && card.contains(infoHit)) return; /* native click on the info tab decides */
  card.dispatchEvent(new CustomEvent('sc-play', { bubbles: true, composed: true }));
}

export class ScCard extends HTMLElement {
  static get observedAttributes() {
    return ['now', 'rank'];
  }

  constructor() {
    super();
    this._spec = null;
    this._progress = null;
    this._artUrl = null;
    this._built = false;
  }

  connectedCallback() {
    if (!this.hasAttribute('tabindex')) this.setAttribute('tabindex', '0');
    if (!this.hasAttribute('role')) this.setAttribute('role', 'button');
    if (!this._built) this._build();
    this._render();
  }

  disconnectedCallback() {
    /* listeners live on the host and die with it */
  }

  /** posterSpec: { hueA, hueB, title }. Hues are degrees on the HSL wheel. */
  set posterSpec(spec) {
    this._spec = spec;
    this._render();
  }
  get posterSpec() {
    return this._spec;
  }

  /** Poster art URL (brief section 7). Painted over the gradient
      stage-light; a failed fetch swaps once to artFallback (the picsum
      seed) and only then removes the image so the gradient stands. */
  set art(url) {
    this._artUrl = url || null;
    this._render();
  }
  get art() {
    return this._artUrl;
  }

  /** The seed URL the card swaps to once the primary art fails. */
  set artFallback(url) {
    this._artFallback = url || null;
  }
  get artFallback() {
    return this._artFallback;
  }

  /** One muted line under the caption title, e.g. "2024 · 52m". */
  set meta(text) {
    this._metaText = text || '';
    this._render();
  }
  get meta() {
    return this._metaText;
  }

  /** Watch progress 0..1; null or 0 hides the bar. */
  set progress(v) {
    this._progress = typeof v === 'number' && v > 0 ? Math.min(1, v) : null;
    this._render();
  }
  get progress() {
    return this._progress;
  }

  /** Rank numeral 1..10 for a top-10 rail; null hides it. */
  set rank(v) {
    if (v == null) this.removeAttribute('rank');
    else this.setAttribute('rank', String(v));
  }
  get rank() {
    const v = this.getAttribute('rank');
    return v == null ? null : Number(v);
  }

  /** "now" badge text, e.g. "NEW"; value "live" paints the live red. */
  set now(v) {
    if (v == null || v === '') this.removeAttribute('now');
    else this.setAttribute('now', String(v));
  }
  get now() {
    return this.getAttribute('now');
  }

  /** Rating chip text (dxbi .dx-badge): a numeric score or a cert class;
      rating-chip.js decides which face it wears. Null hides the badge. */
  set rating(v) {
    this._ratingText = v == null || v === '' ? null : String(v);
    this._render();
  }
  get rating() {
    return this._ratingText;
  }

  /** Wave 17: the match percent (0..100) the hover overlay shows next to the
      meta line. Null hides the match span - no invented percentage. */
  set match(v) {
    this._matchPct = typeof v === 'number' ? v : null;
    this._render();
  }
  get match() {
    return this._matchPct;
  }

  /** r198: one honest sentence of synopsis carried on the node as DATA. The
      fixture and hub both provide it (ports.js synopsis); detail.js is the
      sole owner that paints it (r286: the hover flyout that once echoed it
      is gone, so the wave-17 instant hint no longer duplicates prose). */
  set synopsis(text) {
    this._synopsisText = text == null || text === '' ? null : String(text);
  }
  get synopsis() {
    return this._synopsisText;
  }

  _build() {
    this._built = true;
    /* The card is a column: art on top, caption below (the QA idiom -
       captions never ride on the photo). Badges and the progress underline
       stay anchored to the art node, so the morph capture that migrates the
       art carries its own overlays with it. */
    const art = document.createElement('div');
    art.className = 'sc-card__art';
    art.setAttribute('part', 'art');
    const now = document.createElement('div');
    now.className = 'sc-card__now';
    now.hidden = true;
    const rankEl = document.createElement('div');
    rankEl.className = 'sc-card__rank';
    rankEl.hidden = true;
    const badge = document.createElement('span');
    badge.className = 'sc-card__badge';
    badge.hidden = true;
    /* r179: chip content arrives from rating-chip.js inside _render; the
       plate starts empty and hidden until a rating fact exists. */
    const bar = document.createElement('div');
    bar.className = 'sc-card__progress';
    bar.hidden = true;
    const fill = document.createElement('i');
    bar.append(fill);
    art.append(now, badge, rankEl, bar);
    const caption = document.createElement('div');
    caption.className = 'sc-card__caption';
    const title = document.createElement('p');
    title.className = 'sc-card__title';
    const meta = document.createElement('p');
    meta.className = 'sc-card__meta';
    meta.hidden = true;
    caption.append(title, meta);
    /* Wave 17 (Netflix layout): the hover overlay rides INSIDE the art - a
       bottom scrim with the match line, the meta line, and one play button.
       A release over the play mark dispatches "sc-play" (bubbles) so the
       shell routes it; a release anywhere else on the card dispatches
       "sc-activate" for detail. The overlay never paints on touch tiers
       (CSS gates it on hover:hover). r198 ruling kept: the scrim is the
       INSTANT hint (match, meta, play); detail owns the synopsis prose. */
    const overlay = document.createElement('div');
    overlay.className = 'sc-card__overlay';
    const ovMatch = document.createElement('span');
    ovMatch.className = 'sc-card__overlay-match';
    const ovMeta = document.createElement('span');
    ovMeta.className = 'sc-card__overlay-meta';
    ovMeta.hidden = true;
    const ovPlay = document.createElement('button');
    ovPlay.type = 'button';
    ovPlay.className = 'sc-card__overlay-play';
    ovPlay.setAttribute('aria-label', 'Play');
    ovPlay.tabIndex = -1; /* the card host carries the focus ring */
    const playSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    playSvg.setAttribute('viewBox', '0 0 24 24');
    playSvg.setAttribute('aria-hidden', 'true');
    const playPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    playPath.setAttribute('d', 'M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z');
    playPath.setAttribute('fill', 'currentColor');
    playSvg.append(playPath);
    ovPlay.append(playSvg);
    overlay.append(ovMatch, ovMeta, ovPlay);
    /* r226 sheet af19874e L47-49 + L137: the reference hover paints a full-art
       black/60 veil with ONE centred play mark, revealed only on hover/focus.
       It rides under the bottom scrim (which keeps match/meta/quick play), is
       pointer-transparent so card activation stays the single click path, and
       never shows on touch tiers (CSS gates it beside the overlay). */
    const veil = document.createElement('div');
    veil.className = 'sc-card__veil';
    veil.setAttribute('aria-hidden', 'true');
    const veilPlay = document.createElement('span');
    veilPlay.className = 'sc-card__veil-play';
    const veilSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    veilSvg.setAttribute('viewBox', '0 0 24 24');
    const veilPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    veilPath.setAttribute('d', 'M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z');
    veilPath.setAttribute('fill', 'currentColor');
    veilSvg.append(veilPath);
    veilPlay.append(veilSvg);
    veil.append(veilPlay);
    art.append(veil, overlay);
    /* r322: the detail door on every tier - a real button, so touch and
       keyboard reach detail without aiming tricks. It rides inside the art
       node like the overlay, so the focal morph carries it along. */
    const info = document.createElement('button');
    info.type = 'button';
    info.className = 'sc-card__info';
    this._info = info; /* _render owns the label once the title exists */
    info.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 11v5.6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><circle cx="12" cy="7.7" r="1.15" fill="currentColor"/></svg>';
    info.addEventListener('click', (e) => {
      e.stopPropagation();
      this.dispatchEvent(new CustomEvent('sc-activate', { bubbles: true, composed: true }));
    });
    art.append(info);
    this.append(art, caption);
    this._art = art;
    this._title = title;
    this._meta = meta;
    this._now = now;
    this._badge = badge;
    this._rank = rankEl;
    this._bar = bar;
    this._fill = fill;
    this._ovMatch = ovMatch;
    this._ovMeta = ovMeta;
    this._ovPlay = ovPlay;
    this._renderArt();
    /* r286 root fix: activation no longer rides on "click", nor even on the
       host seeing its own pointerup. Measured failure: hover lift, press
       shrink and focus-scale churn mutate style state between pointerdown and
       pointerup, and the release hit-test resolves ABOVE the card (measured
       trace: down on .sc-card__veil-play, up delivered to .sc-rail__track
       while the card rect stayed put under the cursor), so click retargets to
       the common ancestor and the shell never hears the tap. The press origin
       therefore registers here and the DOCUMENT judges the release by pure
       geometry: primary pointer, slop radius, current host rect; over the
       release anywhere on the card emits sc-play (one click to play); the info tab rides its own native click (r322 flipped the old split). Retarget
       staleness cannot steal the gesture on any tier. */
    if (!scCardReleaseWired) {
      scCardReleaseWired = true;
      document.addEventListener('pointerup', scCardJudgeRelease);
      document.addEventListener('pointercancel', (e) => { SC_CARD_TAPS.delete(e.pointerId); });
    }
    this.addEventListener('pointerdown', (e) => {
      if (e.isPrimary && e.button === 0) SC_CARD_TAPS.set(e.pointerId, { card: this, x: e.clientX, y: e.clientY });
    });
    this.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target !== this) return; /* the info tab answers for itself */
      e.preventDefault();
      this.dispatchEvent(new CustomEvent('sc-play', { bubbles: true, composed: true }));
    });
  }

  _render() {
    if (!this._built) return;
    const spec = this._spec || { hueA: 220, hueB: 250, title: this.textContent || '' };
    this._art.style.setProperty('--hue-a', String(spec.hueA));
    this._art.style.setProperty('--hue-b', String(spec.hueB));
    this._title.textContent = spec.title;

    const metaText = this._metaText || '';
    this._meta.hidden = !metaText;
    if (metaText) this._meta.textContent = metaText;

    const nowText = this.now;
    this._now.hidden = !nowText;
    if (nowText) this._now.textContent = nowText;

    const ratingText = this._ratingText;
    this._badge.hidden = ratingText == null;
    if (ratingText != null) {
      const { kind, nodes } = buildRatingChip(ratingText);
      this._badge.className = 'sc-card__badge' + (kind === 'cert' ? ' sc-rating-cert' : '');
      this._badge.replaceChildren(...nodes);
    }

    const rank = this.rank;
    this._rank.hidden = rank == null;
    if (rank != null) this._rank.textContent = String(rank);

    const p = this._progress;
    this._bar.hidden = p == null;
    if (p != null) this._fill.style.width = `${Math.round(p * 100)}%`;

    /* Wave 17: the overlay mirrors the caption facts - match, meta - and says
       nothing the card does not know. No match fact, no match span. */
    const pct = this._matchPct;
    this._ovMatch.textContent = pct == null ? '' : `${pct}% match`;
    this._ovMatch.hidden = pct == null;
    this._ovMeta.hidden = !metaText;
    if (metaText) this._ovMeta.textContent = metaText;

    this._renderArt();
    /* r322: the card host is the PLAY target now (Enter plays); the detail
       door moved to the corner info tab, which carries its own label. */
    this.setAttribute('aria-label', `${spec.title} - play`);
    if (this._info) this._info.setAttribute('aria-label', `${spec.title || 'This title'} - more info`);
  }

  _renderArt() {
    if (!this._built) return;
    let img = this._art.querySelector('.sc-card__img');
    if (!this._artUrl) {
      if (img) img.remove();
      return;
    }
    if (!img) {
      img = document.createElement('img');
      img.className = 'sc-card__img';
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      /* The v1 idiom, upgraded (brief section 7): a dead primary URL swaps
         once to the seed, and only a dead seed removes the img - the
         gradient stage-light underneath is the final, honest floor. */
      img.addEventListener('error', () => {
        if (this._artFallback && img.dataset.artStep !== 'seed') {
          img.dataset.artStep = 'seed';
          img.src = this._artFallback;
          return;
        }
        img.remove();
      });
      this._art.prepend(img);
    }
    if (img.getAttribute('src') !== this._artUrl) img.src = this._artUrl;
  }
}

if (!customElements.get('sc-card')) customElements.define('sc-card', ScCard);
export default ScCard;
