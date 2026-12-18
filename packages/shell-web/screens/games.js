/* ==========================================================================
   packages/shell-web/screens/games.js - the games shelf.

   Wave 11: eight fixture games over a grid shaped like browse. The play
   state is a fixture fact: six games sit in the shell's local bundle and
   two do not, and the shelf says which is which instead of hiding the
   missing pair. A tap on an installed game opens the play slot, a
   full-screen panel that shows the fixture art and one honest line about
   where the game runs. Nothing here claims online play, a store, or a
   hub; the local bundle is the only source named.
   ========================================================================== */

const PLAY_LINE = 'This game runs from the shell\'s local bundle - no hub involved.';

export async function renderGames(ctx) {
  const games = await ctx.source.getGames();

  const root = document.createElement('div');
  root.className = 'sc-games';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-games__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-games__title';
  title.textContent = 'Games';
  titleRow.append(brand, title);

  const ready = games.filter((g) => g.state === 'ready').length;
  const note = document.createElement('p');
  note.className = 'sc-games__note';
  note.textContent = `${games.length} games over a mock shelf - ${ready} in the local bundle, ${games.length - ready} not installed. The shelf names both, it does not hide the missing pair.`;

  const status = document.createElement('p');
  status.className = 'sc-games__status';
  status.textContent = 'Tap a game for the play slot. Tap an uninstalled one for the honest line.';

  const grid = document.createElement('div');
  grid.className = 'sc-games__grid';

  root.append(titleRow, note, status, grid);

  let openPanel = null;
  let opener = null;

  function closeSlot() {
    if (!openPanel) return;
    const panel = openPanel;
    openPanel = null;
    document.removeEventListener('keydown', onPanelKey, true);
    panel.remove();
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
  }

  function onPanelKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSlot();
    }
  }

  function openSlot(game, tile) {
    closeSlot();
    opener = tile;
    const panel = document.createElement('div');
    panel.className = 'sc-gameplay';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', `${game.name} play slot`);

    const frame = document.createElement('div');
    frame.className = 'sc-gameplay__frame';
    /* The fixture ratio lives on the play frame; the grid keeps one calm
       landscape tile so the shelf reads as a row of boxes, not a muddle. */
    frame.style.aspectRatio = game.ratio.replace(':', ' / ');
    const img = document.createElement('img');
    img.src = `https://picsum.photos/seed/${game.seed}/1280/720`;
    img.alt = `${game.name} fixture art`;
    img.addEventListener('error', () => img.remove());
    frame.append(img);

    const line = document.createElement('p');
    line.className = 'sc-gameplay__line';
    line.textContent = PLAY_LINE;

    const nameEl = document.createElement('p');
    nameEl.className = 'sc-gameplay__name';
    nameEl.textContent = `${game.name} - ${game.desc}`;

    const close = document.createElement('sc-button');
    close.setAttribute('label', 'Close');
    close.setAttribute('variant', 'line');
    close.addEventListener('sc-press', closeSlot);

    panel.append(frame, line, nameEl, close);
    root.append(panel);
    openPanel = panel;
    document.addEventListener('keydown', onPanelKey, true);
    requestAnimationFrame(() => {
      const btn = panel.querySelector('.sc-btn');
      if (btn) btn.focus({ preventScroll: true });
    });
  }

  function makeTile(g) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'sc-game';
    tile.dataset.id = g.id;

    const art = document.createElement('span');
    art.className = 'sc-game__art';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = `https://picsum.photos/seed/${g.seed}/640/400`;
    img.alt = '';
    img.addEventListener('error', () => img.remove());
    art.append(img);

    const name = document.createElement('span');
    name.className = 'sc-game__name';
    name.textContent = g.name;

    const desc = document.createElement('span');
    desc.className = 'sc-game__desc';
    desc.textContent = g.desc;

    const state = document.createElement('span');
    const installed = g.state === 'ready';
    state.className = installed ? 'sc-game__state' : 'sc-game__state sc-game__state--missing';
    state.textContent = installed ? 'In local bundle' : 'Not installed';

    tile.append(art, name, desc, state);
    tile.addEventListener('click', () => {
      if (installed) {
        openSlot(g, tile);
      } else {
        ctx.toast('Not in the local bundle', `${g.name} is not installed - the shelf says so, and nothing pretends otherwise.`, 'neutral');
      }
    });
    return tile;
  }

  grid.append(...games.map(makeTile));
  return root;
}