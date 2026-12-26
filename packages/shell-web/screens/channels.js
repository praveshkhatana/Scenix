/* ==========================================================================
   packages/shell-web/screens/channels.js - the mock live channel list.

   Wave 10: four channels, each with a now-playing meta line (title + fixture
   clock) and a live badge. Watch carries the channel identity into the player
   as a second hash segment, so the player can name the channel it is tuned
   to. The note says plainly that the clock is a fixture, not a feed.
   ========================================================================== */

export async function renderChannels(ctx) {
  const chans = await ctx.source.getChannels();

  const root = document.createElement('div');
  root.className = 'sc-channels';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-channels__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-channels__title';
  title.textContent = 'Channels';
  titleRow.append(brand, title);

  const note = document.createElement('p');
  note.className = 'sc-channels__note';
  note.textContent = 'Four channels in the demo guide. Now-playing times are scripted, not a live feed.';

  const list = document.createElement('div');
  list.className = 'sc-channels__list';

  for (const c of chans) {
    const row = document.createElement('div');
    row.className = 'sc-channels__row';

    const body = document.createElement('div');
    body.className = 'sc-channels__body';
    const name = document.createElement('h2');
    name.className = 'sc-channels__name';
    name.textContent = c.name;
    const now = document.createElement('p');
    now.className = 'sc-channels__now';
    now.textContent = c.now
      ? `Now: ${c.now.title} - on now until ${c.now.until}.`
      : 'This channel has no schedule in the demo guide.';
    body.append(name, now);

    const badge = document.createElement('span');
    badge.className = 'sc-live-badge';
    badge.textContent = 'LIVE';

    const watch = document.createElement('sc-button');
    watch.setAttribute('label', 'Watch');
    watch.setAttribute('variant', 'line');
    watch.setAttribute('aria-label', `Watch ${c.name}`);
    watch.addEventListener('sc-press', () => {
      if (!c.now) {
        ctx.toast('Nothing to watch', `${c.name} has no schedule in the demo guide.`, 'warn');
        return;
      }
      ctx.navigate(`#/player/${encodeURIComponent(c.now.itemId)}/${encodeURIComponent(c.id)}`);
    });

    row.append(body, badge, watch);
    list.append(row);
  }

  root.append(titleRow, note, list);
  return root;
}
