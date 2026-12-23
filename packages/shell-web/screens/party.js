/* ==========================================================================
   packages/shell-web/screens/party.js - the party lobby, hub-gated.

   Wave 11: the lobby exists only while the hub probe answers healthy on
   this network, because a room list with no hub behind it would be a fake
   promise. Standalone says so in one line and shows no lobby. With the hub
   on, three mock rooms list with member counts, and joining toasts the
   honest fact that the lobby is fixture-only.

   r289 fast first frame: the probe no longer gates the paint. The title
   lands at once under a standing line that promises neither rooms nor a
   refusal; the settle swaps that line for the lobby or the standalone
   truth once the probe answers. A wedged hub then costs waiting copy
   instead of a missing screen - the same inversion search and detail took.
   ========================================================================== */

export async function renderParty(ctx) {
  const root = document.createElement('div');
  root.className = 'sc-party';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-party__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-party__title';
  title.textContent = 'Party';
  titleRow.append(brand, title);

  /* The standing copy rides the same composed empty-state shell the
     standalone answer uses, so a stall reads as a held state instead of
     orphan text adrift in blank page; no new CSS, one reused owner. */
  const hold = document.createElement('div');
  hold.className = 'sc-empty';
  const pending = document.createElement('p');
  pending.className = 'sc-party__note';
  pending.textContent =
    'Asking this network whether it holds a party - the room list stays hidden until the probe answers.';
  hold.append(pending);
  root.append(titleRow, hold);

  /* The standalone answer is the whole screen when the probe refuses: one
     line plus the probe fact, and nothing below that fakes a room. */
  function offBlock(st) {
    const off = document.createElement('div');
    off.className = 'sc-empty';
    const line = document.createElement('p');
    line.className = 'sc-party__off-line';
    line.textContent =
      'Party mode needs the hub on this network - standalone keeps the shelf, not the party.';
    const why = document.createElement('p');
    why.className = 'sc-party__off-why';
    why.textContent = `Probe result: ${st.note}. The lobby list stays empty rather than show rooms no hub is holding.`;
    off.append(line, why);
    return off;
  }

  function lobbyBlock(st, rooms) {
    const note = document.createElement('p');
    note.className = 'sc-party__note';
    note.textContent = `Hub probe on - ${st.note}. The rooms below are mock lobby rows; joining toasts the truth.`;

    const list = document.createElement('div');
    list.className = 'sc-party__list';

    for (const r of rooms) {
      const row = document.createElement('div');
      row.className = 'sc-party__row';

      const body = document.createElement('div');
      body.className = 'sc-party__body';
      const name = document.createElement('h2');
      name.className = 'sc-party__name';
      name.textContent = r.name;
      const members = document.createElement('p');
      members.className = 'sc-party__members';
      members.textContent = `${r.members} mock members in the fixture lobby.`;
      body.append(name, members);

      const join = document.createElement('sc-button');
      join.setAttribute('label', 'Join');
      join.setAttribute('variant', 'line');
      join.setAttribute('aria-label', `Join ${r.name}, fixture-only`);
      join.addEventListener('sc-press', () => {
        ctx.toast(
          'Party join is fixture-only',
          `The ${r.name} room is a mock row - no one is waiting and nothing is live.`,
          'neutral',
        );
      });

      row.append(body, join);
      list.append(row);
    }

    const frag = document.createDocumentFragment();
    frag.append(note, list);
    return frag;
  }

  /* The settle runs unguarded on purpose: a healthy hub can answer faster
     than the router attaches this root, and an isConnected bail-out there
     would drop the swap and leave standing copy on a live screen. Writing
     into a root the router never attached is inert and free, so the probe
     speed class decides nothing here - the settlement always lands. */
  (async () => {
    let st;
    try {
      st = await ctx.hub.probe();
    } catch {
      pending.textContent =
        'The probe call itself failed on this network - without an answer the lobby stays out rather than fake rooms.';
      return;
    }
    if (!st.present) {
      hold.replaceWith(offBlock(st));
      return;
    }
    let rooms;
    try {
      rooms = await ctx.source.getPartyRooms();
    } catch {
      pending.textContent =
        'The hub held the door but no room list came with it - the lobby stays out rather than fake rooms.';
      return;
    }
    hold.replaceWith(lobbyBlock(st, rooms));
  })();

  return root;
}