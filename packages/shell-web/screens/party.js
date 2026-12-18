/* ==========================================================================
   packages/shell-web/screens/party.js - the party lobby, hub-gated.

   Wave 11: the lobby exists only while the hub probe answers healthy on
   this network, because a room list with no hub behind it would be a fake
   promise. Standalone says so in one line and shows no lobby. With the hub
   on, three mock rooms list with member counts, and joining toasts the
   honest fact that the lobby is fixture-only.
   ========================================================================== */

export async function renderParty(ctx) {
  const st = await ctx.hub.probe();

  const root = document.createElement('div');
  root.className = 'sc-party';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-party__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-party__title';
  title.textContent = 'Party';
  titleRow.append(brand, title);

  if (!st.present) {
    /* The standalone line is the whole answer; nothing below fakes a room. */
    const off = document.createElement('div');
    off.className = 'sc-empty';
    const line = document.createElement('p');
    line.className = 'sc-party__off-line';
    line.textContent = 'Party mode needs the hub on this network - standalone keeps the shelf, not the party.';
    const why = document.createElement('p');
    why.className = 'sc-party__off-why';
    why.textContent = `Probe result: ${st.note}. The lobby list stays empty rather than show rooms no hub is holding.`;
    off.append(line, why);
    root.append(titleRow, off);
    return root;
  }

  const rooms = await ctx.source.getPartyRooms();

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
      ctx.toast('Party join is fixture-only', `The ${r.name} room is a mock row - no one is waiting and nothing is live.`, 'neutral');
    });

    row.append(body, join);
    list.append(row);
  }

  root.append(titleRow, note, list);
  return root;
}