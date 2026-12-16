/* The watch-party room store, checked without a socket: every rule in hub/core/party.js gets a witness
   here, on a clock this file owns. Run: node scripts/check-party.mjs */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createParty, CODE_ALPHABET, MAX_MEMBERS, MAX_ROOMS, ROOM_TTL_MS, MEMBER_TTL_MS } = require('../hub/core/party.js');

let failures = 0;
function check(name, got, want) {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) failures++;
  console.log((pass ? 'ok    ' : 'FAIL  ') + name.padEnd(52) + JSON.stringify(got));
}
function assert(ok, msg) { if (!ok) throw new Error(msg || 'assertion failed'); }

/** A clock this file moves by hand, so six quiet hours take one line. */
function fakeClock(start = 1700000000000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, at: () => t };
}

// --- opening and joining ---------------------------------------------------
{
  const clock = fakeClock();
  const party = createParty({ now: clock.now });
  const made = party.create({ name: 'Raj' });
  assert(made.ok && made.code && made.memberId, 'create must hand back a code and a seat');
  check('codes stay clear of letters you misread over chat', [...made.code].every((c) => CODE_ALPHABET.includes(c)), true);
  check('code length is five', made.code.length, 5);
  check('the opener leads their own room', made.state.hostId, made.memberId);
  check('the opener sits first', made.state.members.length, 1);

  const joined = party.join({ code: made.code.toLowerCase(), name: 'Nagraj' });
  assert(joined.ok, 'join with a lowercase code still finds the room');
  check('a guest takes a second seat', joined.state.members.length, 2);
  check('the lead does not move for a guest', joined.state.hostId, made.memberId);
}

// --- capacity is honest ----------------------------------------------------
{
  const clock = fakeClock();
  const party = createParty({ now: clock.now });
  const made = party.create({});
  let last = made;
  for (let i = 1; i < MAX_MEMBERS; i++) last = party.join({ code: made.code, name: 'g' + i });
  check('a room fills to its built size', last.state.members.length, MAX_MEMBERS);
  const extra = party.join({ code: made.code, name: 'one-too-many' });
  check('the thirteenth visitor is told, not seated', extra.error, 'full');
  const missing = party.join({ code: 'ZZZZZ', name: 'lost' });
  check('an unknown code answers plainly', missing.error, 'no-room');
}

// --- the playhead obeys the server clock ------------------------------------
{
  const clock = fakeClock();
  const party = createParty({ now: clock.now });
  const made = party.create({});
  const guest = party.join({ code: made.code, name: 'guest' });
  clock.advance(5000);
  const sync = party.sync({ code: made.code, memberId: made.memberId, positionMs: 61000, playing: true });
  check('a sync lands where it was pushed', sync.state.pos.positionMs, 61000);
  check('and carries the server clock as its proof', sync.state.pos.at, clock.at());
  check('the pusher is named on it', sync.state.pos.by, made.memberId);
  clock.advance(1000);
  const late = party.sync({ code: made.code, memberId: guest.memberId, positionMs: 40000 });
  check('last touch wins even when it rewinds', late.state.pos.positionMs, 40000);
  const swapped = party.sync({ code: made.code, memberId: made.memberId, identity: 'imdb:tt1375666', label: 'Inception' });
  check('a new title puts the head back to zero', swapped.state.pos.positionMs, 0);
  check('and names what is on screen', swapped.state.content.identity, 'imdb:tt1375666');
  const ghost = party.sync({ code: made.code, memberId: 'nobody', positionMs: 5 });
  check('a departed seat cannot push', ghost.error, 'unknown-member');
}

// --- the lead walking out hands the room on ---------------------------------
{
  const clock = fakeClock();
  const party = createParty({ now: clock.now });
  const made = party.create({});
  clock.advance(1000);
  const elder = party.join({ code: made.code, name: 'elder' });
  clock.advance(1000);
  const younger = party.join({ code: made.code, name: 'younger' });
  const left = party.leave({ code: made.code, memberId: made.memberId });
  check('the soonest-seated guest inherits the lead', left.state.hostId, elder.memberId);
  const gone = party.leave({ code: made.code, memberId: elder.memberId });
  party.leave({ code: made.code, memberId: younger.memberId });
  check('an emptied room leaves no ghost behind', party.state({ code: made.code }), null);
  check('and the door answers nothing after', gone.ok, true);
}

// --- silence expires seats, then rooms ---------------------------------------
{
  const clock = fakeClock();
  const party = createParty({ now: clock.now });
  const made = party.create({});
  const guest = party.join({ code: made.code, name: 'guest' });
  clock.advance(MEMBER_TTL_MS + 1000);
  const after = party.state({ code: made.code });
  check('a silent guest loses the seat', after.members.map((m) => m.id).includes(guest.memberId), false);
  check('the lead keeps the room through any silence', after.hostId, made.memberId);
  clock.advance(ROOM_TTL_MS + 1000);
  const swept = party.sweep();
  check('the sweeper clears the quiet room', swept, 1);
  check('room count follows the sweeper', party.roomCount, 0);
}

// --- too many evenings, the oldest makes way ---------------------------------
{
  const clock = fakeClock();
  const party = createParty({ now: clock.now });
  const codes = [];
  for (let i = 0; i < MAX_ROOMS; i++) { clock.advance(10); codes.push(party.create({}).code); }
  check('MAX_ROOMS rooms open side by side', party.roomCount, MAX_ROOMS);
  clock.advance(10);
  const oneMore = party.create({});
  check('one more still opens', !!oneMore.ok, true);
  check('at the price of the oldest evening', party.state({ code: codes[0] }), null);
  check('the newest survives', !!party.state({ code: oneMore.code }), true);
}

if (failures) { console.log('\n' + failures + ' check(s) failed'); process.exit(1); }
console.log('\nall party checks passed');