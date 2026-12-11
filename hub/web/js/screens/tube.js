import { api } from '/ui/js/api.js';
import { pageBack } from '/ui/js/components/page-back.js';
import { clear, el } from '/ui/js/dom.js';
import * as focus from '/ui/js/focus.js';
import { cardFor } from '/ui/js/plugins.js';

const VIEWS = [
  ['videos', 'Videos'], ['channels', 'Channels'], ['watchLater', 'Watch Later'], ['history', 'History'],
];

export function screen(ctx, channelId) {
  const profile = ctx.profile?.id;
  const route = ctx.route();
  let view = VIEWS.some(([id]) => id === route?.tubeView) ? route.tubeView : 'videos';
  let dead = false;
  let revision = 0;
  let data;
  let followed = new Set();
  const root = el('div', { class: 'screen tube' });
  const title = el('h1', { text: 'ScenixTube' });
  const status = el('p', { class: 'sub', role: 'status', text: 'Loading videos…' });
  const controls = el('div', { class: 'chips', 'data-nav': 'h', 'aria-label': 'ScenixTube sections' });
  const content = el('div');
  root.append(el('div', { class: 'page-head' }, pageBack(ctx), title, controls, status), content);
  const viewingLibrary = () => view === 'watchLater' || view === 'history';
  const refreshLibrary = () => {
    if (viewingLibrary() && !document.hidden) void load(true);
  };
  const refreshTimer = setInterval(refreshLibrary, 30_000);
  document.addEventListener('visibilitychange', refreshLibrary);
  root.__dispose = () => {
    dead = true;
    clearInterval(refreshTimer);
    document.removeEventListener('visibilitychange', refreshLibrary);
  };
  root.__defaultFocus = () => controls.querySelector('[aria-pressed="true"]')
    || content.querySelector('[data-focus]') || controls.querySelector('button');

  function button(label, onclick, className = 'btn ghost') {
    const node = el('button', { class: className, type: 'button', text: label, onclick });
    focus.focusable(node);
    return node;
  }

  function choose(next) {
    view = next;
    if (route) route.tubeView = next;
    for (const tab of controls.children) {
      const on = tab.dataset.view === view;
      tab.setAttribute('aria-pressed', String(on));
      tab.classList.toggle('on', on);
    }
    if (data) {
      paint();
      refreshLibrary();
    }
  }

  if (!channelId) {
    for (const [id, label] of VIEWS) {
      const tab = button(label, () => choose(id), 'chip');
      tab.dataset.view = id;
      controls.appendChild(tab);
    }
    choose(view);
  }

  function paint() {
    clear(content);
    status.textContent = '';
    const items = data.items || [];
    const byId = new Map(items.map((item) => [item.identity, item]));
    const channels = new Map(items.filter((item) => item.tubeChannel?.id)
      .map((item) => [item.tubeChannel.id, item.tubeChannel.name]));
    if (channelId) {
      const name = channels.get(channelId);
      clear(controls);
      if (!name) {
        status.textContent = 'This channel is unavailable for this profile.';
        content.appendChild(button('Back to ScenixTube', () => ctx.navigate('tube')));
        return;
      }
      title.textContent = name;
      const follow = button(followed.has(channelId) ? 'Following' : 'Follow', async () => {
        follow.disabled = true;
        try {
          const answer = await api.followTube(profile, channelId, !followed.has(channelId));
          followed = new Set(answer.followed);
          follow.textContent = followed.has(channelId) ? 'Following' : 'Follow';
          follow.setAttribute('aria-pressed', String(followed.has(channelId)));
          if (!dead) ctx.toast(followed.has(channelId) ? 'Channel followed' : 'Channel unfollowed');
        } catch (_) {
          if (!dead) ctx.toast('Could not save this channel. Try again.');
        } finally {
          follow.disabled = false;
        }
      });
      follow.setAttribute('aria-pressed', String(followed.has(channelId)));
      controls.appendChild(follow);
      return drawVideos(items.filter((item) => item.tubeChannel?.id === channelId));
    }

    if (view === 'channels') {
      const compare = (a, b) => Number(followed.has(b[0])) - Number(followed.has(a[0]))
        || a[1].localeCompare(b[1]);
      if (!channels.size) status.textContent = 'No channels are available yet.';
      const list = el('ul', { class: 'lists' });
      for (const [id, name] of [...channels].sort(compare)) {
        const label = followed.has(id) ? `${name} · Following` : name;
        list.appendChild(el('li', { class: 'tube-channel' },
          button(label, () => ctx.navigate('tube', id), 'li act')));
      }
      content.appendChild(list);
      return;
    }

    const selected = view === 'videos' ? items : (data[view] || []).map((id) => byId.get(id)).filter(Boolean);
    if (!selected.length) {
      status.textContent = view === 'watchLater' ? 'Save a video to find it here.'
        : view === 'history' ? 'Videos appear here after 30 seconds of playback.'
          : 'No videos are available yet.';
      if (view === 'videos') content.appendChild(button('Try again', () => load()));
    }
    drawVideos(selected);
  }

  function drawVideos(items) {
    const grid = el('div', { class: 'grid tube-grid' });
    const watchLater = new Set(data.watchLater);
    const row = { id: 'scenix-tube-home', card: 'poster', items, watchLater };
    const render = cardFor(row);
    for (const [index, item] of items.entries()) {
      grid.appendChild(render(item, {
        index, row, cardActions: ctx.cardActions,
        open: (clip) => ctx.open(clip),
        play: (clip) => ctx.play(clip),
        list: async (clip, requested) => {
          const add = typeof requested === 'boolean' ? requested : !watchLater.has(clip.identity);
          const saved = await ctx.list(clip, add);
          if (dead || saved === null) return;
          revision++;
          if (saved) watchLater.add(clip.identity); else watchLater.delete(clip.identity);
          const remaining = (data.watchLater || []).filter((id) => id !== clip.identity);
          data.watchLater = saved ? [clip.identity, ...remaining] : remaining;
          if (view === 'watchLater' && !saved) {
            paint();
            const cards = content.querySelectorAll('.card');
            focus.focusDefault(cards[Math.min(index, cards.length - 1)] || root.__defaultFocus());
          }
        },
      }));
    }
    content.appendChild(grid);
  }

  async function load(background = false) {
    const request = ++revision;
    try {
      const result = await api.tube(profile);
      if (dead || request !== revision) return;
      const sameLibrary = background && data
        && ['watchLater', 'history'].every((key) => data[key]?.join(',') === result[key]?.join(','));
      data = result;
      followed = new Set(result.followed);
      if (sameLibrary) return;
      paint();
      ctx.restoreRing();
    } catch (_) {
      if (dead || request !== revision || (background && data)) return;
      status.textContent = 'ScenixTube could not load.';
      clear(content);
      content.appendChild(button('Try again', () => load()));
    }
  }

  load();
  return root;
}
