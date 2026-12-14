/**
 * js/ui-microinteractions.js — small shared UI micro-interactions.
 *
 * Three jobs, all deliberately thin:
 *  1. Read the progress entry the hub already attaches to every item and say whether this profile has
 *     watched the title, so a card can carry a watched badge without any screen fetching anything new.
 *  2. Build the rating tooltip that rides on a card's rating badge. The markup lives here; the reveal is
 *     pure CSS in app.css, gated to `(hover: hover) and (pointer: fine)` so a finger never leaves it stuck.
 *  3. Build a dismissable notice for slow warnings, and remember the answer per profile: "Not now" hides
 *     it for a month, "Do not show again" hides it forever.
 *
 * Persistence: the hub's `/app/v1/prefs` endpoint keeps a whitelist of preference keys (see the prefs
 * handlers in the hub), so an unlisted key would be dropped on the way in. Rather than widen the hub for
 * a cosmetic preference, dismissals live in localStorage under a namespaced key — the same convention as
 * `scenix.api`, `scenix.profile` and friends in state.js. Entries are `{ forever: true }` or
 * `{ until: <epoch ms> }`; an expired `until` simply lets the notice resurface.
 */

import { el } from '/ui/js/dom.js';
import { session } from '/ui/js/state.js';
import * as focus from '/ui/js/focus.js';

/* The store treats a title as finished at 97 % of its duration; the badge agrees with that threshold so
   a card never claims "finished" while the shelf still offers it as "Continue". */
const FINISHED_AT = 0.97;
const SNOOZE_MS = 30 * 86400000; // "Not now" means one month.
const NS = 'scenix.ui-notices';

/**
 * Normalised watched state for one item, or null when this profile has not watched it.
 * The hub attaches `progress` to every item (`{ positionMs, watchedMs, durationMs, episode }`);
 * zeros mean untouched. The thresholds mirror the store's Continue-Watching rules.
 */
export function watchedState(item) {
  const p = item && item.progress;
  if (!p || typeof p !== 'object') return null;
  const total = Number(p.durationMs) || 0;
  const pos = Number(p.positionMs) || 0;
  const seen = Number(p.watchedMs) || 0;
  if (!(pos > 0 || seen > 0)) return null;
  const percent = total > 0 ? Math.min(1, pos / total) : 0;
  return { percent, finished: total > 0 && pos >= total * FINISHED_AT };
}

/**
 * The watched badge for one card, or null when there is nothing to say. Colour rides on tokens only,
 * so every pack — dark or ember — keeps it legible on artwork.
 */
export function watchedBadge(item) {
  const s = watchedState(item);
  if (!s) return null;
  const pct = Math.round(s.percent * 100);
  const label = s.finished ? 'Watched to the end'
    : pct > 0 ? `Partially watched — ${pct} percent through` : 'Started watching';
  return el('span', { class: 'badge watched', title: label, 'aria-label': label }, 'Watched');
}

/**
 * The hover tooltip for a rating badge: which board rated the title, and what it scored.
 * Revealed only for pointers that can hover without pressing (CSS gate in app.css).
 */
export function ratingTip(score) {
  if (!score) return null;
  const board = score.source && score.source !== 'Rating' ? ` — ${score.source}` : '';
  return el('span', { class: 'tip', role: 'tooltip', text: `${score.value.toFixed(1)} / 10${board}` });
}

/* ---- dismissable notices --------------------------------------------------- */

function readMap() {
  try { return JSON.parse(localStorage.getItem(NS) || '{}') || {}; } catch (e) { return {}; }
}

function writeMap(map) {
  try { localStorage.setItem(NS, JSON.stringify(map)); } catch (e) { /* storage off: the dismissal dies with the page */ }
}

const slotKey = (profileId, key) => `${String(profileId || '_anon')}|${key}`;

/** True when this profile has silenced `key` — forever, or until a snooze window expired. */
export function noticeDismissed(key, profileId) {
  const entry = readMap()[slotKey(profileId, key)];
  if (!entry) return false;
  if (entry.forever) return true;
  return Number(entry.until) > Date.now();
}

/** Record the answer for `key`: one month (`forever` falsy) or permanently. */
export function snoozeNotice(key, profileId, forever) {
  const map = readMap();
  map[slotKey(profileId, key)] = forever ? { forever: true } : { until: Date.now() + SNOOZE_MS };
  writeMap(map);
}

/**
 * A dismissable warning banner. Returns the node, or null when this profile already dismissed it —
 * callers simply append whatever comes back. Styled like the player's warning line (`.ui-notice` in
 * app.css): tokens only, so every pack stays legible.
 */
export function snoozableNotice({ key, text, profileId }) {
  const who = profileId !== undefined ? profileId : (session.profile && session.profile.id);
  if (noticeDismissed(key, who)) return null;
  const dismiss = (forever) => { snoozeNotice(key, who, forever); node.remove(); };
  // Both answers join the ring: a D-pad-only session has no cursor, and a notice it cannot dismiss is
  // a banner hanging over the screen forever.
  const later = el('button', { class: 'btn ghost', type: 'button', title: 'Hide this notice for a month', onclick: () => dismiss(false) }, 'Not now');
  const never = el('button', { class: 'btn ghost', type: 'button', title: 'Never show this notice again', onclick: () => dismiss(true) }, "Don't show again");
  focus.focusable(later);
  focus.focusable(never);
  const node = el('div', { class: 'ui-notice', role: 'status' },
    el('span', { class: 'msg', text }), later, never);
  // Which notice this is, on the node itself: a screen that rebuilds its shelves can ask "is mine still
  // standing?" without guessing by text, and a test can find it without reading prose.
  node.dataset.noticeKey = String(key || '');
  return node;
}