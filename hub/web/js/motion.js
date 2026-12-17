/* hub/web/js/motion.js - the one Motion module. Contract: docs/MOTION-SPEC.md.
 *
 * Owns the reduced-motion flag and every GSAP timeline in the app, so one gate
 * governs all of it. No other file touches gsap directly. The vendored scripts
 * (vendor/gsap.min.js, vendor/Flip.min.js) load as classic scripts before this
 * module; nothing here ever reaches for a CDN.
 *
 * Choreography lives in three places on purpose:
 *   - css/motion.css owns state motion (hover, focus ring, screens, modals, toasts)
 *   - this file owns timelines (billboard entrance, the focal card-to-detail morph)
 *   - app.css owns the tokens both read from
 */

/* ---- the reduced-motion gate: one flag, every timeline obeys it ---- */
const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
export let reduced = mq.matches;
const onMq = (e) => { reduced = e.matches; };
if (mq.addEventListener) mq.addEventListener('change', onMq);
else if (mq.addListener) mq.addListener(onMq); /* older Safari */

const gsap = window.gsap || null;
const Flip = window.Flip || null;
if (gsap) gsap.defaults({ overwrite: 'auto' });

/* Durations come from the CSS tokens so a pack can retune without touching JS. */
function dur(token, fallbackSec) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    const n = parseFloat(v);
    if (Number.isFinite(n) && n > 0) return v.endsWith('ms') ? n / 1000 : n;
  } catch (e) { /* token missing: the fallback carries the beat */ }
  return fallbackSec;
}
/* GSAP has no cubic-bezier parser without CustomEase; these are the nearest
   standard eases for the spec curves: --ease-arrive ~ expo.out,
   --ease-exit ~ power2.in, --ease-spring ~ a mild back.out. */
const EASE_ARRIVE = 'expo.out';

/* ---- timeline registry: a route change kills everything in flight ---- */
const live = new Set();
function keep(tl, els) {
  live.add(tl);
  (els || []).forEach((n) => { n.style.willChange = 'transform'; });
  const done = () => {
    live.delete(tl);
    (els || []).forEach((n) => { n.style.willChange = ''; });
  };
  tl.eventCallback('onComplete', done);
  tl.eventCallback('onInterrupt', done);
  return tl;
}
function killAll() {
  live.forEach((tl) => { try { tl.kill(); } catch (e) { /* already settled */ } });
  live.clear();
}
window.addEventListener('hashchange', killAll);
window.addEventListener('popstate', killAll);

/* ---- TV first paint keeps its first frame fast ----
   The shell is the same bundle on a D-pad box with no fine pointer and no touch
   surface. A phone has touch, a desktop has a fine pointer, so what is left is
   the living-room box - and it skips the billboard entrance. */
function isTvLike() {
  const ua = navigator.userAgent || '';
  if (/BRAVIA|AppleTV|GoogleTV|Android[^)]*\bTV\b|AFT[TBMS]|Roku|PhilipsTV|Hisense/i.test(ua)) return true;
  try {
    return window.matchMedia('(hover: none) and (pointer: coarse)').matches
      && !('ontouchstart' in window)
      && (navigator.maxTouchPoints || 0) === 0;
  } catch (e) { return false; }
}

/* ---- billboard entrance: art settles, title line reveals through a mask ----
   Once per mount. The rotation inside a mount (setItem) is a content swap, not
   a new entrance. */
function billboardEntrance(bb) {
  if (bb.dataset.motionEntered) return;
  bb.dataset.motionEntered = '1';
  if (reduced || !gsap || isTvLike()) return;
  const art = bb.querySelector('.bb-art.on') || bb.querySelector('.bb-art');
  const title = bb.querySelector('.bb h1') || bb.querySelector('.bb .logo');
  const els = [art, title].filter(Boolean);
  if (!els.length) return;
  const tl = gsap.timeline();
  if (art) {
    tl.fromTo(art,
      { scale: 1.04 },
      { scale: 1, duration: dur('--motion-focal', 0.64), ease: 'power2.out' }, 0);
  }
  if (title) {
    /* A line-mask reveal: the title line wipes in from below through an inset
       mask. clip-path on one hero element is the cheapest honest mask here -
       wrapping the title in a DOM mask would restructure the billboard. */
    tl.fromTo(title,
      { clipPath: 'inset(0% 0% 100% 0%)', y: 14 },
      { clipPath: 'inset(0% 0% -2% 0%)', y: 0, duration: dur('--motion-focal', 0.64), ease: EASE_ARRIVE },
      0.12);
  }
  keep(tl, els);
}

/* ---- the focal morph: card art travels its rail slot to the hero plane ----
   Flip matches recorded elements to live ones by data-flip-id, so the id the
   source card wore at record time is worn by the hero target before play. The
   record happens on click (capture phase, before the router swaps screens);
   the play happens when the detail hero actually mounts, which is async behind
   the record fetch. A click that does not navigate simply lets the pending
   morph expire. */
let pendingMorph = null;

function beginMorph(card) {
  if (reduced || !Flip || !gsap) return;
  const identity = card.dataset.identity;
  const art = card.querySelector('.art');
  if (!identity || !art) return;
  /* Overlay packs carry the caption inside the art; below-caption packs hang it
     beside. Morph the caption only when it is a separate surface. */
  const title = card.querySelector('.ctitle');
  const separateTitle = title && title.parentNode !== art;
  const sources = separateTitle ? [art, title] : [art];
  let state;
  try { state = Flip.getState(sources); } catch (e) { return; }
  pendingMorph = {
    artId: art.dataset.flipId,
    titleId: separateTitle ? title.dataset.flipId : null,
    state,
    expires: setTimeout(() => { pendingMorph = null; }, 1500),
  };
}

function playMorph() {
  const p = pendingMorph;
  if (!p) return;
  const stage = document.getElementById('stage');
  const hero = stage && stage.querySelector('.detail-hero');
  if (!hero) return;
  const art = hero.querySelector('.dh-poster') || hero.querySelector('img.bg');
  if (!art) return; /* record still loading; the next mutation calls us again */
  pendingMorph = null;
  clearTimeout(p.expires);
  if (reduced || !gsap) {
    /* The focal morph swaps to a 120ms opacity cross-fade under reduced motion. */
    if (gsap) gsap.fromTo(art, { opacity: 0 }, { opacity: 1, duration: 0.12, ease: 'none' });
    return;
  }
  art.dataset.flipId = p.artId;
  const targets = [art];
  const title = hero.querySelector('.dh h1') || hero.querySelector('.dh .logo');
  if (p.titleId && title) { title.dataset.flipId = p.titleId; targets.push(title); }
  try {
    const tl = Flip.from(p.state, {
      targets,
      duration: 0.48, /* inside the spec's 420-520ms window */
      ease: EASE_ARRIVE,
      scale: true,
    });
    keep(tl, targets);
  } catch (e) { /* the screen transition still carries the hand-over */ }
}

/* ---- stage watcher: billboard mounts and morph targets both arrive here ---- */
const stage = document.getElementById('stage');
if (stage) {
  const scan = () => {
    const bb = stage.querySelector('.billboard:not([data-motion-entered])');
    if (bb) billboardEntrance(bb);
    if (pendingMorph) playMorph();
  };
  new MutationObserver(scan).observe(stage, { childList: true, subtree: true });
  scan(); /* the module can load after the first paint */
}

/* ---- one delegated listener; no screen file knows this exists ---- */
document.addEventListener('click', (e) => {
  if (reduced || !Flip) return;
  const card = e.target && e.target.closest ? e.target.closest('.card[data-identity]') : null;
  if (!card || !stage || !stage.contains(card)) return;
  beginMorph(card);
}, true);