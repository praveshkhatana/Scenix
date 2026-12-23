/* ==========================================================================
   packages/design-kit/brand-mark.js - the Scenix mark, one component.

   Ported path-for-path from the owner's vector (p81 brand_mark.xml): two
   shapes on a 100x100 face under the vector's own 8.5 group translate.
   Inline SVG, filled with currentColor, so the mark repaints with whatever
   surface paints it - nav lockup, gate stage, settings head, player chrome.
   Size comes from the surface (tokens * var(--s)); this element draws nothing
   of its own. There is exactly one mark in the product; every surface that
   needs the brand uses <sc-brand>.
   ========================================================================== */

const NS = 'http://www.w3.org/2000/svg';

/* The two path payloads of brand_mark.xml, unchanged. */
const MARK_PATHS = [
  'M14.5742 27.4122C14.5746 15.7239 26.5362 8.32027 36.7422 12.6866C31.5299 24.4111 26.1029 46.1537 44.4805 65.6104L39.1787 69.0196C28.5511 75.8516 14.5747 68.222 14.5742 55.588V27.4122Z',
  'M61.0918 28.0675C70.8702 34.3536 70.8702 48.6466 61.0918 54.9327L50.7393 61.587C50.5046 61.3236 50.2864 61.0496 50.0869 60.7638C42.8981 50.4618 47.521 35.1315 53.3721 23.1046L61.0918 28.0675Z',
];

export class ScBrand extends HTMLElement {
  connectedCallback() {
    if (this._built) return;
    this._built = true;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('transform', 'translate(8.5 8.5)');
    for (const d of MARK_PATHS) {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'currentColor');
      g.append(path);
    }
    svg.append(g);
    this.append(svg);
  }
}

if (!customElements.get('sc-brand')) customElements.define('sc-brand', ScBrand);

export default ScBrand;

/* r264: the same geometry as a standalone SVG string - the favicon link and
   the boot splash mark are serialized from here at runtime, so no asset file
   ever carries a second copy of these paths. Fill is caller-chosen; the
   component itself stays currentColor-driven. */
export function brandSvgMarkup(fill = 'currentColor') {
  const paths = MARK_PATHS.map((d) => `<path d="${d}" fill="${fill}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<g transform="translate(8.5 8.5)">${paths}</g></svg>`;
}
