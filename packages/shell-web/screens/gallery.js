/* ==========================================================================
   packages/shell-web/screens/gallery.js - the photo grid and lightbox.

   Wave 11: twelve fixture photos, picsum seeds under the same honesty rule
   as the mock library's art: deterministic frames, stated on screen. A tap
   opens the lightbox on the design kit's sc-modal, so the focus trap and
   Esc already exist; previous and next walk the twelve inside the modal,
   and closing returns to the grid with the opener focused.
   ========================================================================== */

export async function renderGallery(ctx) {
  const photos = await ctx.source.getGallery();

  const root = document.createElement('div');
  root.className = 'sc-gallery';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-gallery__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-gallery__title';
  title.textContent = 'Gallery';
  titleRow.append(brand, title);

  const note = document.createElement('p');
  note.className = 'sc-gallery__note';
  note.textContent = `Twelve fixture photos from picsum seeds. The shell ships no photo library - every frame is deterministic fixture art, said here and again in the lightbox.`;

  const status = document.createElement('p');
  status.className = 'sc-gallery__status';
  status.textContent = `${photos.length} photos. Tap one to open the lightbox; arrow keys walk it.`;

  const grid = document.createElement('div');
  grid.className = 'sc-gallery__grid';
  root.append(titleRow, note, status, grid);

  const modal = document.createElement('sc-modal');
  root.append(modal);

  let index = 0;
  let imgEl = null;
  let capEl = null;
  let prevBtn = null;
  let nextBtn = null;

  function url(i) {
    return `https://picsum.photos/seed/${photos[i].seed}/1280/800`;
  }

  function captionFor(i) {
    return `${photos[i].title} - photo ${i + 1} of ${photos.length}. Fixture art from the picsum seed "${photos[i].seed}", no camera behind it.`;
  }

  /* Walk wraps at both ends: a lightbox with dead ends would park focus on
     a disabled button, and the trap deserves a live control at every stop. */
  function goTo(i) {
    index = (i + photos.length) % photos.length;
    imgEl.src = url(index);
    capEl.textContent = captionFor(index);
  }

  function openLightbox(i) {
    const wrap = document.createElement('div');
    wrap.className = 'sc-lightbox';

    /* The frame keeps its gradient under a dead image: a failed picsum
       fetch hides the img, never the box, so the lightbox never collapses. */
    const frame = document.createElement('div');
    frame.className = 'sc-lightbox__frame';
    imgEl = document.createElement('img');
    imgEl.className = 'sc-lightbox__img';
    imgEl.alt = '';
    imgEl.addEventListener('error', () => {
      imgEl.classList.add('sc-lightbox__img--dead');
    });
    imgEl.addEventListener('load', () => {
      imgEl.classList.remove('sc-lightbox__img--dead');
    });
    frame.append(imgEl);

    capEl = document.createElement('p');
    capEl.className = 'sc-lightbox__cap';

    const nav = document.createElement('div');
    nav.className = 'sc-lightbox__nav';
    prevBtn = document.createElement('sc-button');
    prevBtn.setAttribute('label', 'Previous');
    prevBtn.setAttribute('variant', 'line');
    nextBtn = document.createElement('sc-button');
    nextBtn.setAttribute('label', 'Next');
    nextBtn.setAttribute('variant', 'line');
    prevBtn.addEventListener('sc-press', () => goTo(index - 1));
    nextBtn.addEventListener('sc-press', () => goTo(index + 1));
    nav.append(prevBtn, nextBtn);

    wrap.append(frame, capEl, nav);
    goTo(i);
    modal.open({ title: photos[i].title, body: wrap });
  }

  /* Arrow keys walk the lightbox while it is open; the modal owns Esc and
     the Tab trap, so nothing here re-implements them. */
  modal.addEventListener('keydown', (e) => {
    if (modal.dataset.open !== '1') return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goTo(index - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goTo(index + 1);
    }
  });

  for (let i = 0; i < photos.length; i += 1) {
    const p = photos[i];
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'sc-photo';
    tile.dataset.id = p.id;
    tile.setAttribute('aria-label', `Open ${p.title} in the lightbox`);

    const art = document.createElement('span');
    art.className = 'sc-photo__art';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = `https://picsum.photos/seed/${p.seed}/640/400`;
    img.alt = '';
    img.addEventListener('error', () => img.remove());
    art.append(img);

    const cap = document.createElement('span');
    cap.className = 'sc-photo__cap';
    const t = document.createElement('span');
    t.textContent = p.title;
    const n = document.createElement('span');
    n.className = 'sc-photo__num';
    n.textContent = `${i + 1}/${photos.length}`;
    cap.append(t, n);

    tile.append(art, cap);
    tile.addEventListener('click', () => openLightbox(i));
    grid.append(tile);
  }

  return root;
}