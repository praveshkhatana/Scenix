/* ==========================================================================
   packages/design-kit/index.js - the design-kit barrel. Screens import every
   custom element and the focus manager from here; the vendor GSAP stays
   loaded by classic <script> tags in shell-web (UMD, no bundler in v2).
   ========================================================================== */

export { installFocus, ringTo, focused } from './focus.js';
export { ScBrand, brandSvgMarkup } from './brand-mark.js';
export { ScCard } from './components/sc-card.js';
export { ScRail } from './components/sc-rail.js';
export { ScModal } from './components/sc-modal.js';
export { ScToast, pushToast } from './components/sc-toast.js';
export { ScButton } from './components/sc-button.js';
export { ScChip } from './components/sc-chip.js';
export { ScSkeleton } from './components/sc-skeleton.js';
