/* ==========================================================================
   packages/shell-web/icons.js - every drawn shape in the shell, one weight.

   Inline SVG, 24 face, stroke 2, round caps and joins, currentColor for the
   stroked family. A glyph font would be a second type family borrowing shapes
   it does not own (design brief section 2), so r166 moved the chrome table out
   of app.js into here: nav links, the detail rail and the player controls all
   draw from this one owner. Filled shapes (play, pause, the skip bars) carry
   fill="currentColor" on the path itself; stroked shapes stay fill="none".
   One builder, two families.
   ========================================================================== */

import { STAR_PATH } from './mylist.js';

const NS = 'http://www.w3.org/2000/svg';

/* Stroked paths: the utility corner (mute, volume, fullscreen, gear, back-
   arrow, info ring) plus the chrome glyphs that rode app.js until r166 -
   home, search, the browse grid, the library plus, and the save-toggle star
   imported from mylist.js so nav, card and rail speak one star shape. */
const STROKE_PATHS = {
  mute: 'M11 5 6 9H3v6h3l5 4zM16 9l5 6M21 9l-5 6',
  volume: 'M11 5 6 9H3v6h3l5 4zM15.5 8.8a4.6 4.6 0 0 1 0 6.4M18.4 6a8.6 8.6 0 0 1 0 12',
  fullscreen: 'M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3',
  exitFullscreen: 'M8 3v3a2 2 0 0 1-2 2H3M16 3v3a2 2 0 0 0 2 2h3M8 21v-3a2 2 0 0 0-2-2H3M16 21h3a2 2 0 0 0 2-2v-3',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z',
  back: 'M19 12H5M11 18l-6-6 6-6',
  info: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18zM12 16v-4M12 8h.01',
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  search: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0zM16.2 16.2 21 21',
  browse: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  plus: 'M12 5v14M5 12h14',
  star: STAR_PATH,
  /* r167: the settings sidebar stops, sheet 04 L397-420 verbatim order -
     desktop tower, play circle, puzzle, user, text-aa, info ring. Play circle
     and text-aa stay in the stroked family (one weight, house law) even where
     the sheet's icon font fills them; the silhouettes match. */
  tower: 'M7 2h10v20H7zM10 6h4M10 10h4M12 18h.01',
  playCircle: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18zM10 8.5v7l6-3.5z',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2zM16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  puzzle:
    'M10 4a2 2 0 0 1 4 0v1.5h4A1.5 1.5 0 0 1 19.5 7v4H18a2 2 0 0 0 0 4h1.5v4A1.5 1.5 0 0 1 18 20.5h-4V19a2 2 0 0 0-4 0v1.5H6A1.5 1.5 0 0 1 4.5 19v-4H6a2 2 0 0 0 0-4H4.5V7A1.5 1.5 0 0 1 6 5.5h4z',
  textAa: 'M3 20l5.5-16L14 20M5 15h7M15.5 20l4-11 4 11M17 16.5h5',
  /* r169: gate kids tile, sheet 01 L145 - smiley face. Stroked like the rest
     of the house family; the two eye ticks become dots under the round cap. */
  smiley: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18zM9 10h.01M15 10h.01M8.5 14.5s1.2 2 3.5 2 3.5-2 3.5-2',
  /* r170: mobile showcase chrome. Cast screen reads as the sheet's L512 glyph:
     a slab with two waves leaving its corner; library is the bookmarks rail
     of L579. Stroked like the family, even where the icon font fills them. */
  cast: 'M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6M9 22H5a2 2 0 0 1-2-2v-2M2 12a8 8 0 0 1 8 8M2 16a4 4 0 0 1 4 4',
  bookmark: 'M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z',
  /* Sheet mobile showcase line 604: the player's more-stop reads as three
     stacked dots. Round caps turn the zero-length strokes into the dots. */
  dots: 'M12 5h.01M12 12h.01M12 19h.01',
  /* r172 desktop rebase (sheet 2cd0c962 L338): the utility row's subtitle
     door - a slab with two baseline dashes, stroked like the family. */
  subtitles: 'M3 6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3zM8 16h3M14 16h2',
  /* r193 sheet S06: the recent-search token wears a clock mark. Stroked like
      the family: one ring, two hands, round caps do the dots-free face. */
  clock: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18zM12 7.5V12l3 2',
  /* r224: the addon community screen (design export 51b20d21) draws per-addon
     marks the chrome table did not carry - film reel, monitor slab, check mark
     and the featured sparkle. Stroked like the family; the reel holes and the
     sparkle point ride the round cap the way the smiley eyes do. */
  film: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18zM8 10h.01M12 8h.01M16 10h.01M10 15h.01M14 15h.01',
  tv: 'M3 5h18v12H3zM12 17v4M8 21h8',
  check: 'M4.5 12.5l5 5L19.5 7',
  sparkle: 'M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.9z',
  /* r225: the library sheet's sort pill draws two marks the chrome table
     did not carry - the ascending-sort arrows and the menu caret. Stroked
     like the family; the caret is the sheet's caret-down shape verbatim. */
  sortAsc: 'M11 5h9M11 12h6M11 19h3M5 17V7M2.5 9.5 5 7l2.5 2.5',
  chevronDown: 'M6 9l6 6 6-6',
  /* r226: the household Settings PIN guard draws its own mark - a shackle over
     a body slab. Stroked like the family; the shackle arch is one open curve
     the way the v1 admin-lock dialog drew it. */
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
};

/* Filled paths: the transport cluster. */
const FILL_PATHS = {
  play: 'M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z',
  pause: 'M7 4h3.6v16H7zM13.4 4H17v16h-3.6z',
  /* Skip ten: two bars plus the arrow arc, drawn as one filled shape pair. */
  skipBack: 'M12 5a7 7 0 1 1-6.32 4H3.5A8.5 8.5 0 1 0 12 3.5V1L7.5 4.25 12 7.5z',
  skipFwd: 'M12 5a7 7 0 1 0 6.32 4h2.18A8.5 8.5 0 1 1 12 3.5V1l4.5 3.25L12 7.5z',
  /* Sheet 05 frame B draws the handheld skip pair as solid triangles; the
     arc arrows above stay the desktop voice. One owner, two tiers. */
  rewTri: 'M14 6v12L4.5 12z',
  ffTri: 'M10 6v12l9.5-6z',
  /* r172: the sheet's next-episode pill carries a bar-plus-triangle skip mark
     (phosphor skip-forward); the arc pair above keeps the transport voice. */
  skipFwdBar: 'M5 5h2.4v14H5zM9.4 5.6v12.8L19 12z',
};

/**
 * Build one icon. `name` picks the path; filled shapes fill with currentColor,
 * stroked shapes stroke it. The svg is aria-hidden - every consumer sets its
 * own aria-label on the button that carries it.
 */
export function icon(name, size) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (size) {
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);
  }
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', FILL_PATHS[name] || STROKE_PATHS[name] || '');
  if (FILL_PATHS[name]) {
    svg.setAttribute('fill', 'currentColor');
    path.setAttribute('fill', 'currentColor');
  } else {
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  svg.append(path);
  return svg;
}

export default { icon };
