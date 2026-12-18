/* ==========================================================================
   packages/shell-web/art.js - the one art-fetch chain.

   Brief section 7 wants real fixture art with an honest floor. The chain is:
   real URL -> deterministic picsum seed (swapped once, on first error) ->
   painted gradient stage-light (the img removes itself and the gradient that
   was always underneath stands). Screens compose the img and call this; the
   chain lives here once so no screen invents its own degradation.
   ========================================================================== */

export function attachArt(img, primary, fallback) {
  img.addEventListener('error', () => {
    if (fallback && img.dataset.artStep !== 'seed') {
      img.dataset.artStep = 'seed';
      img.src = fallback;
      return;
    }
    img.remove();
  });
  img.src = primary;
}

export default attachArt;
