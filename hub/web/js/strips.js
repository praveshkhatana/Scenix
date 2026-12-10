/**
 * js/strips.js — a horizontal run of controls that does not fit the screen it is on.
 *
 * A phone bar fits five destinations and a hub offers eight; a Settings rail fits three pills and the
 * control centre carries seven. The answer is not smaller type — the strip scrolls — but a strip that
 * scrolls has to advertise it, or the viewer reads the cut-off label as a broken page. Three things do
 * that, and all three are CSS: the next control peeking past the edge, the cut fading instead of ending
 * flat, and the strip settling on whole controls when the finger lifts.
 *
 * What CSS cannot see is the state this file owns:
 *
 *   · whether this strip overflows at all, so an edge fade is never painted over a strip that has
 *     nothing beyond its edge (`data-strip="only"`, which drops the fade);
 *   · where the strip is along its scroll (`start` / `mid` / `end`), so the fade lifts at the end and
 *     the last destination stops looking half-cut once it is fully reachable;
 *   · and which control the page is standing on, so the lit one is never parked flush against the edge —
 *     the active tab being unreadable is a worse bug than an unfamiliar scroll gesture.
 *
 * Nothing here moves the strip for the viewer; it only keeps the CSS honest about what is off-screen.
 */

/* Sub-pixel scroll positions round past zero, so "at the start" needs a pixel of slop. */
const EDGE = 2;

const reducedMotion = () => typeof matchMedia === 'function'
  && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Reveal the control the strip should be showing. It centres the item when it is clipped at either
 * edge and does not touch the strip when the item is already whole, so a bar that fits its screen —
 * every television width, and any phone with two tabs pulled — never moves under the viewer.
 */
export function reveal(scroller, item) {
  if (!scroller || !item || !item.isConnected) return false;
  const max = scroller.scrollWidth - scroller.clientWidth;
  if (max <= EDGE) return false;
  const box = scroller.getBoundingClientRect();
  const r = item.getBoundingClientRect();
  if (r.left >= box.left - EDGE && r.right <= box.right + EDGE) return false;
  const left = scroller.scrollLeft + (r.left + r.width / 2) - (box.left + box.width / 2);
  scroller.scrollTo({
    left: Math.max(0, Math.min(max, left)),
    behavior: reducedMotion() ? 'auto' : 'smooth',
  });
  return true;
}

/**
 * Track one strip. Returns `reveal` bound to it plus `refresh`, and watches the things that change an
 * overflow — the strip scrolling, the strip resizing (rotation, the browser's own chrome appearing),
 * and its contents changing (a tab the hub cannot fill is pulled, a rail repaints its sections).
 */
export function wireStrip(scroller) {
  const noop = { reveal: () => false, refresh: () => {}, dispose: () => {} };
  if (!scroller) return noop;

  const refresh = () => {
    const max = scroller.scrollWidth - scroller.clientWidth;
    const at = scroller.scrollLeft || 0;
    scroller.dataset.strip = max <= EDGE ? 'only'
      : at <= EDGE ? 'start'
        : at >= max - EDGE ? 'end' : 'mid';
  };

  const onScroll = () => refresh();
  scroller.addEventListener('scroll', onScroll, { passive: true });

  // A mouse wheel held over a horizontal strip belongs to the strip. A trackpad already sends
  // deltaX and is left alone; a wheel sends deltaY, and letting it scroll the page underneath
  // strands the controls this strip exists to show. At either end of the strip the page keeps
  // scrolling, so the wheel never traps the viewer inside one rail.
  const onWheel = (e) => {
    const max = scroller.scrollWidth - scroller.clientWidth;
    if (max <= EDGE) return;
    if (e.shiftKey) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (!e.deltaY) return;
    const next = scroller.scrollLeft + e.deltaY;
    if ((next < 0 && scroller.scrollLeft <= EDGE) || (next > max && scroller.scrollLeft >= max - EDGE)) return;
    e.preventDefault();
    scroller.scrollLeft = Math.max(0, Math.min(max, next));
  };
  scroller.addEventListener('wheel', onWheel, { passive: false });

  let ro = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(refresh);
    ro.observe(scroller);
  } else {
    addEventListener('resize', onScroll);
  }

  let mo = null;
  if (typeof MutationObserver === 'function') {
    // A tab the hub cannot fill is pulled (`childList`) or parked hidden (`hidden`), and either one changes
    // what is left off-screen.
    mo = new MutationObserver(refresh);
    mo.observe(scroller, { childList: true, attributes: true, attributeFilter: ['hidden'] });
  }

  refresh();
  return {
    reveal: (item) => reveal(scroller, item),
    refresh,
    dispose() {
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      if (ro) ro.disconnect(); else removeEventListener('resize', onScroll);
      if (mo) mo.disconnect();
    },
  };
}
