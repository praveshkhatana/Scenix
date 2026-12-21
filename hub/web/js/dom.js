/**
 * js/dom.js — the only DOM helper in the product.
 *
 * `el()` builds an element from a tag, a props object and children. No virtual DOM, no diffing: a screen
 * that changes rebuilds the piece that changed. Text set with `text` is never parsed as HTML, which is
 * what keeps a title containing `<script>` from becoming code — the hub's data is remote and this UI must
 * treat it as data.
 */

export function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'style') node.setAttribute('style', v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'data') { for (const [dk, dv] of Object.entries(v)) node.setAttribute(dk, String(dv)); }
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  append(node, kids);
  return node;
}

export function append(parent, kids) {
  for (const k of kids.flat(3)) {
    if (k === null || k === undefined || k === false) continue;
    parent.appendChild(typeof k === 'string' || typeof k === 'number' ? document.createTextNode(String(k)) : k);
  }
  return parent;
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function byId(id) { return document.getElementById(id); }
export function layer() { return byId('layer'); }

/** A short status line at the bottom of the screen — used for saves, errors and honest notices. */
let toastTimer = null;
export function toast(msg, ms = 2600) {
  const l = layer();
  if (!l) return;
  const old = l.querySelector('.toast');
  if (old) old.remove();
  /* A toast is a status announcement, not decoration: a save confirmed or an error refused only in
     pixels is silence for a screen reader. role=status with a polite live line speaks the words when
     they land, without cutting off whatever is being read. */
  const t = el('div', { class: 'toast', role: 'status', 'aria-live': 'polite', text: String(msg) });
  l.appendChild(t);
  clearTimeout(toastTimer);
  // It leaves the way it came — a short fade-down rather than a yank. The extra window is animation
  // only; a newer toast still replaces it instantly.
  toastTimer = setTimeout(() => {
    t.classList.add('out');
    setTimeout(() => t.remove(), 260);
  }, ms);
}

export function prefersReducedMotion() {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
}

export function scrollBehavior() { return prefersReducedMotion() ? 'auto' : 'smooth'; }

/**
 * Count-noun agreement, owned in one place: a shelf holding a single film must not say "1 titles".
 * Every surface that prints a count of films or shows takes its noun through this so the grammar never
 * depends on which screen built the line; screens keep their own number formatting around it.
 */
export function plural(n, one, many) { return n === 1 ? one : many; }

/**
 * A remote image that never breaks a row: lazy, neutral placeholder behind it, and the placeholder stays
 * if the image 404s or the CDN is unreachable. Rows must survive a missing picture.
 */
/**
 * Ask for a screen-sized picture, not the master, and — when the host is a publisher this hub knows —
 * fetch it through the hub's cached thumb endpoint instead of straight from the CDN.
 *
 * Two reasons. A 4K original is not more detail on a TV, and a raw CDN URL makes every browser open
 * its own connection to a distant origin for every picture. Routing known artwork hosts through
 * `/app/v1/thumb?u=...&w=maxW` gives the hub one copy per image (served at LAN speed to everyone in
 * the household) and lets the hub pick the smallest variant that covers `maxW`. Unknown hosts are
 * returned untouched, so an unusual provider still renders; the local shrink below is the fallback.
 * `maxW` is the widest pixel dimension the picture will be displayed at — pass the layout's real size.
 */
const THUMB_HOSTS = /^(images\.metahub\.space|live\.metahub\.space|image\.tmdb\.org|upload\.wikimedia\.org|archive\.org)$/i;

export function imageUrl(src, maxW = 500) {
  const u = String(src || '');
  if (!u) return '';
  let out = u;
  if (/image\.tmdb\.org\/t\/p\/original\//i.test(u)) out = out.replace(/\/t\/p\/original\//i, '/t/p/w500/');
  if (/images\.metahub\.space\/backdrop\/large\//i.test(u)) out = out.replace('/backdrop/large/', '/backdrop/medium/');
  let host = '';
  try { host = new URL(out, window.location.href).hostname; } catch (e) { return out; }
  if (!THUMB_HOSTS.test(host)) return out;
  const w = Math.min(Math.max(Math.round(Number(maxW) || 500), 64), 1600);
  return '/app/v1/thumb?u=' + encodeURIComponent(out) + '&w=' + w;
}

export function posterImg(src, alt, cls, maxW = 500) {
  const img = el('img', { alt: alt || '', loading: 'lazy', decoding: 'async', class: cls || '' });
  src = imageUrl(src, maxW);
  if (src) {
    // The tile asks for one quiet moment of "still arriving" and owns that flag itself: a picture that
    // decoded leaves it behind, and the skeleton over the placeholder knows when to stop waiting.
    img.addEventListener('load', () => { img.dataset.loaded = '1'; }, { once: true });
    // One quiet retry before giving the tile up: a thumb route that met a stalled CDN or a restarted hub
    // answers on the second ask, and dropping the picture forever taught viewers that the grid was empty.
    img.addEventListener('error', () => {
      if (!img.__retried) {
        img.__retried = true;
        setTimeout(() => {
          img.src = src + (src.includes('?') ? '&' : '?') + 'retry=' + Date.now();
        }, 1200);
        return;
      }
      img.remove();   // the gradient placeholder underneath stays
    });
    img.src = src;
  } else {
    img.style.display = 'none';
  }
  return img;
}
