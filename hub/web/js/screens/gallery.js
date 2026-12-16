import { api, apiBase, apiUrl } from '/ui/js/api.js';
import { el, posterImg } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { icon } from '/ui/js/icons.js';
import { scenixButton } from '/ui/js/components/button.js';
import { withSettingsAdmin } from '/ui/js/adminlock.js';
import { forgetGallerySession, gallerySession, rememberGallerySession, showImmichViewer, updateGalleryPrefs } from '/ui/js/immich.js';

function button(label, press, kind = 'secondary', leading = 'none') {
  return focus.focusable(scenixButton({ label, kind, leading, press }));
}

let fieldSeq = 0;
function field(title, control) {
  /* An explicit pairing outlives any later reshuffle of the row: the question and the control stay tied to
     each other even if the wrapper is moved, cloned or rebuilt. */
  const id = `immich-field-${++fieldSeq}`;
  control.id = id;
  const label = el('label', { class: 'immich-field', for: id }, el('span', { text: title }), control);
  /* Putting the question beside the control squeezes both on a phone: the question keeps the full width and
     the control drops beneath it, at the width the screen can actually show. */
  if (window.matchMedia('(max-width: 760px)').matches) {
    label.style.flexDirection = 'column';
    label.style.alignItems = 'stretch';
  }
  return label;
}

function choice(options, value, label) {
  const control = focus.focusable(el('select', { 'aria-label': label }, options.map(([id, text]) =>
    el('option', { value: id, text }))));
  control.value = value;
  return control;
}

function albumOptions(albums, selected, emptyLabel) {
  const options = [['', emptyLabel], ...albums];
  if (selected && !albums.some(([id]) => id === selected)) options.push([selected, 'Selected album is unavailable']);
  return options;
}

export function screen(ctx) {
  const root = el('div', { class: 'screen immich-gallery' });
  const profile = ctx.profile;
  const caps = ctx.manifest()?.capabilities;
  const title = el('h1', { text: 'Immich Gallery' });
  const bar = el('div', { class: 'immich-toolbar' });
  const body = el('div', { class: 'immich-body' });
  root.append(el('header', { class: 'page-head immich-head' },
    button('Back', () => ctx.back()), title, bar), body);
  let disposed = false;
  let open = gallerySession(profile);
  let generation = 0;
  let items = [];
  let next = null;
  let showLibrary = false;

  function message(content, action) {
    const head = typeof content === 'string' ? el('p', { text: content }) : content;
    body.replaceChildren(el('div', { class: 'immich-message', role: 'status' }, head, action));
  }

  function lock() {
    forgetGallerySession();
    open = null;
    showLibrary = false;
    draw();
  }

  function failure(error, retry) {
    if (disposed) return;
    if (error?.status === 401) {
      lock();
      return;
    }
    message(error?.message || 'Immich did not answer. Try again.', retry ? button('Try again', retry) : null);
  }

  async function unlock() {
    message('Opening Gallery…');
    try {
      const answer = await withSettingsAdmin(ctx, () => api.immichOpen(profile.id), null, 'Enter the household Settings PIN for private photos');
      if (disposed || ctx.profile?.id !== profile.id) return;
      if (!answer) { draw(); return; }
      rememberGallerySession(profile, answer);
      open = gallerySession(profile);
      draw();
    } catch (error) { failure(error, unlock); }
  }

  async function refreshMore(cursor = '') {
    const current = generation;
    const library = showLibrary || !open.prefs.galleryAlbum;
    try {
      const response = await api.immichAssets('gallery', cursor, library ? 'library' : '');
      if (disposed || generation !== current) return;
      const seen = new Set(items.map(({ id }) => id));
      items.push(...response.items.filter(({ id }) => !seen.has(id)));
      next = response.next;
      if (items.length) movies();
      else message(library ? 'There are no photos or videos in your Immich library.' : 'This Immich album is empty.');
    } catch (error) {
      if (disposed || generation !== current) return;
      if (!items.length || error?.status === 401) { failure(error, () => refreshMore(cursor)); return; }
      const status = el('p', { role: 'status', text: error?.message || 'Immich did not answer. Try again.' });
      body.lastElementChild?.replaceWith(el('div', { class: 'immich-more' }, status,
        button('Try again', (event) => {
          event.currentTarget.disabled = true;
          refreshMore(cursor);
        })));
    }
  }

  function tile(entry, at) {
    const thumb = el('div', { class: 'immich-art' }, posterImg(apiUrl(entry.thumb), ''),
      entry.type === 'video' && el('span', { class: 'immich-video-mark' }, icon('play')));
    return focus.focusable(scenixButton({
      label: entry.caption, kind: 'ghost', className: 'immich-tile', dataset: { focusKey: entry.id },
      press: () => showImmichViewer(ctx, items, at),
      content: [thumb, el('span', { class: 'immich-tile-caption', text: entry.caption })],
    }));
  }

  function movies() {
    /* Repainting the grid destroys the tile the ring stood on, so a viewer who asked for more photos would
       lose their place and be dropped at the top. The tile that held the ring is found again by its own key
       once the new grid is on the floor. */
    const held = body.querySelector('.immich-tile.foc')?.dataset?.focusKey
      || (document.activeElement?.dataset?.focusKey ?? null);
    const grid = el('div', { class: 'immich-grid', 'aria-label': 'Gallery media' }, items.map(tile));
    const more = next ? button('Load more', (event) => {
      event.currentTarget.disabled = true;
      refreshMore(next);
    }) : null;
    body.replaceChildren(grid);
    if (more) body.appendChild(more);
    if (held) {
      const again = [...grid.querySelectorAll('.immich-tile')].find((node) => node.dataset.focusKey === held);
      if (again) focus.focusDefault(again);
    }
  }

  function draw() {
    const version = ++generation;
    items = [];
    next = null;
    bar.replaceChildren();
    title.textContent = 'Immich Gallery';
    if (profile?.kind !== 'adult') { message('Choose an adult profile to open Gallery.'); return; }
    if (new URL(apiBase(), location.href).origin !== location.origin) { message('Open Gallery from the Hub page.'); return; }
    if (caps?.immichConnected === false) {
      /* Two environment variables on the hub host are the whole contract with this screen, and a sentence
         that names them as prose ("using IMMICH_URL and IMMICH_API_KEY") reads like a stack trace to a
         family member. The variables get their own chips, and the second line says what happens after they
         are set, because the question on a silent page is always "so now what?". */
      message(el('div', { class: 'immich-copy' },
        el('p', {},
          el('span', { text: 'Connect Immich on the hub host with ' }),
          el('code', { text: 'IMMICH_URL' }),
          el('span', { text: ' and ' }),
          el('code', { text: 'IMMICH_API_KEY' }),
          el('span', { text: '.' })),
        el('p', {
          class: 'small',
          text: 'Set both in the hub environment and restart the hub; this page checks again each time you open it.',
        })));
      return;
    }
    if (!open) { message('Unlock to view your photos and videos.', button('Unlock Gallery', unlock, 'primary')); return; }
    const preview = async () => {
      try {
        const result = await api.immichAssets('screensaver');
        if (disposed || generation !== version) return;
        if (!result.items.length) ctx.toast('This screensaver album has no matching media');
        else showImmichViewer(ctx, result.items, 0, { preview: true });
      } catch (error) { if (!disposed && generation === version) failure(error, preview); }
    };
    const canPreview = open.prefs.screensaverMode !== 'off';
    const library = showLibrary || !open.prefs.galleryAlbum;
    if (open.prefs.galleryAlbum) bar.append(button(library ? 'Gallery album' : 'All photos & videos', () => {
      showLibrary = !library;
      draw();
    }));
    bar.append(button('Gallery settings', settings),
      ...(canPreview ? [button('Preview screensaver', preview)] : []),
      button('Lock', lock));
    if (library) {
      title.textContent = 'All photos & videos';
      message('Loading library…');
    } else {
      message('Loading album…');
      api.immichAlbums().then(({ albums }) => {
        if (disposed || generation !== version) return;
        const albumTitle = albums.find((album) => album.id === open.prefs.galleryAlbum)?.name;
        if (albumTitle) title.textContent = albumTitle;
      }).catch(() => {});
    }
    refreshMore();
  }

  async function settings() {
    try {
      const result = await api.immichAlbums();
      if (disposed || !open) return;
      const albums = result.albums.map(({ id, name }) => [id, name]);
      const saved = open.prefs;
      const gallery = choice(albumOptions(albums, saved.galleryAlbum, 'All photos & videos'), saved.galleryAlbum, 'Gallery source');
      const mode = choice([['off', 'Off'], ['gallery', 'Gallery album'], ['album', 'Different album']],
        saved.screensaverMode, 'Screensaver source');
      const source = choice(albumOptions(albums, saved.screensaverAlbum, 'Choose album'), saved.screensaverAlbum, 'Screensaver album');
      const sourceField = field('Screensaver album', source);
      const idle = choice([2, 5, 10, 30].map((n) => [String(n), n + ' minutes']), String(saved.idleMinutes), 'Start after');
      const video = focus.focusable(el('input', { type: 'checkbox', checked: saved.screensaverVideo, 'aria-label': 'Include video clips' }));
      /* A stock box is a small target for a finger. Growing it here means the row can be tapped without
         aiming, and the words around it do not change. */
      video.style.width = '22px';
      video.style.height = '22px';
      video.style.flex = '0 0 auto';
      const output = el('p', { class: 'immich-form-status', role: 'status' });
      const apply = button('Save', async () => {
        apply.disabled = true;
        output.textContent = '';
        try {
          const answer = await withSettingsAdmin(ctx, () => api.immichSave({
            galleryAlbum: gallery.value, screensaverMode: mode.value, screensaverAlbum: source.value,
            idleMinutes: Number(idle.value), screensaverVideo: video.checked,
          }), null, 'Enter the household Settings PIN to save the Immich albums');
          if (!answer || disposed) return;
          updateGalleryPrefs(profile, answer.prefs);
          showLibrary = false;
          ctx.back();
          draw();
          ctx.toast('Gallery settings saved');
        } catch (error) { output.textContent = error.message; }
        finally { apply.disabled = false; }
      }, 'primary');
      sourceField.hidden = mode.value !== 'album';
      mode.addEventListener('change', () => { sourceField.hidden = mode.value !== 'album'; });
      const box = el('section', { class: 'mbox immich-config', role: 'dialog',
        'aria-modal': 'true', 'aria-label': 'Immich settings' },
      el('h2', { text: 'Gallery & screensaver' }),
      field('Gallery source', gallery), field('Screensaver source', mode), sourceField,
      field('Start after', idle), field('Include video clips', video), output,
      el('div', { class: 'immich-toolbar' }, button('Cancel', () => ctx.back()), apply));
      ctx.mountModal(box);
      focus.focusDefault(gallery);
    } catch (error) { failure(error, settings); }
  }

  root.__dispose = () => {
    disposed = true;
    title.textContent = 'Immich Gallery';
    body.replaceChildren();
  };
  draw();
  return root;
}
