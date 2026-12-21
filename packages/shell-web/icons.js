/* ==========================================================================
   packages/shell-web/icons.js - the player's drawn stroke icons, one weight.

   Same contract as the nav icons in app.js: inline SVG, 24 face, stroke 2,
   round caps and joins, currentColor. A glyph font would be a second type
   family borrowing shapes it does not own (design brief section 2), so every
   transport and utility control draws its shape here and nowhere else.

   Filled shapes (play, pause, the skip bars) carry fill="currentColor" on the
   path itself; stroked shapes stay fill="none". One builder, two families.
   ========================================================================== */

const NS = 'http://www.w3.org/2000/svg';

/* Stroked paths: utility corner (mute, volume, fullscreen, gear, back-arrow,
   info ring). */
const STROKE_PATHS = {
  mute: 'M11 5 6 9H3v6h3l5 4zM16 9l5 6M21 9l-5 6',
  volume: 'M11 5 6 9H3v6h3l5 4zM15.5 8.8a4.6 4.6 0 0 1 0 6.4M18.4 6a8.6 8.6 0 0 1 0 12',
  fullscreen: 'M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3',
  exitFullscreen: 'M8 3v3a2 2 0 0 1-2 2H3M16 3v3a2 2 0 0 0 2 2h3M8 21v-3a2 2 0 0 0-2-2H3M16 21v-3a2 2 0 0 1 2-2h3',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z',
  back: 'M19 12H5M11 18l-6-6 6-6',
  info: 'M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18zM12 16v-4M12 8h.01',
};

/* Filled paths: the transport cluster. */
const FILL_PATHS = {
  play: 'M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5z',
  pause: 'M7 4h3.6v16H7zM13.4 4H17v16h-3.6z',
  /* Skip ten: two bars plus the arrow arc, drawn as one filled shape pair. */
  skipBack: 'M12 5a7 7 0 1 1-6.32 4H3.5A8.5 8.5 0 1 0 12 3.5V1L7.5 4.25 12 7.5z',
  skipFwd: 'M12 5a7 7 0 1 0 6.32 4h2.18A8.5 8.5 0 1 1 12 3.5V1l4.5 3.25L12 7.5z',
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
