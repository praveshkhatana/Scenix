/**
 * js/screens/party.js — watch parties: the client half of core/party.js.
 *
 * The hub keeps rooms in memory and answers with last-touch-wins; this screen is deliberately thin on
 * top of that. One place opens a room and gets its five-letter code, one place sits in someone else's
 * room with that code, and once seated the room repaints itself on a four-second poll: who is here, who
 * leads it, what is on screen and where their playhead stands. Polling rather than pushing because the
 * hub owns no socket channel today, and a household watching together tolerates a four-second stale
 * roster far better than it tolerates a join that hangs waiting for a channel that does not exist.
 *
 * Every failure stays visible: a refused join names why (no room, full room), a hub that stops answering
 * says so in the header line instead of freezing the last roster into looking live, and leaving hands the
 * room back with the hub's own heir rule rather than an apology.
 */

import { el, clear } from '/ui/js/dom.js';
import { pageBack } from '/ui/js/components/page-back.js';
import * as focus from '/ui/js/focus.js';
import { api } from '/ui/js/api.js';
import { hubFailureSentence } from '/ui/js/hub-failure.js';
import { clock } from '/ui/js/format.js';

const POLL_MS = 4000;
const SEAT_KEY = 'scenix.party.seat';

/* The seat outlives this screen: a viewer who opens a room and then walks into the player keeps their
   membership, because the film is the whole reason for the room. Stored plainly so any screen can read
   it; a stale seat (room gone) simply answers unknown-member and is dropped by whoever asks next. */
export function readPartySeat() {
  try {
    const raw = localStorage.getItem(SEAT_KEY);
    if (!raw) return null;
    const seat = JSON.parse(raw);
    return seat && seat.code && seat.memberId ? seat : null;
  } catch (e) {
    return null;
  }
}
export function writePartySeat(seat) {
  try { localStorage.setItem(SEAT_KEY, JSON.stringify(seat)); } catch (e) { /* private mode keeps no seat */ }
}
export function clearPartySeat() {
  try { localStorage.removeItem(SEAT_KEY); } catch (e) { /* nothing to clear */ }
}

/* A member's last touch, read by a human: seconds old is "just now", minutes are minutes, hours are
   hours. Anything past a silent half hour has already been given away by the hub's own stray rule. */
function seenAgo(at) {
  const s = Math.max(0, Math.round((Date.now() - Number(at || 0)) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  return Math.floor(m / 60) + 'h ago';
}

export function screen(ctx, arg) {
  const root = el('div', { class: 'screen party' });
  let dead = false;
  let timer = null;
  let seat = null;      // { code, memberId } once opened or joined
  let lastState = null;
  let failingPolls = 0;

  const status = el('p', { class: 'sub', text: 'Two homes, one film. The room lives on the hub.' });
  const head = el('div', { class: 'page-head' }, pageBack(ctx), el('h1', { text: 'Watch together' }), status);
  root.appendChild(head);

  /* ---- the two doors -------------------------------------------------- */
  const doors = el('div', { class: 'party-doors' });

  const openPanel = el('div', { class: 'party-panel' },
    el('h2', { text: 'Open a room' }),
    el('p', { text: 'Starts a room under this profile and hands out its code. Read the code over chat or shout it across the actual room.' }));
  const createBtn = el('button', { class: 'btn white big', type: 'button', text: 'Create room' });
  openPanel.appendChild(createBtn);

  const joinPanel = el('div', { class: 'party-panel' },
    el('h2', { text: 'Sit in someone\'s room' }),
    el('p', { text: 'Paste the five letters the host gave you. Your name joins the roster exactly as you type it.' }));
  const codeInput = el('input', {
    class: 'party-code-input', type: 'text', maxlength: '8', spellcheck: 'false',
    placeholder: 'ABCDE', autocomplete: 'off', 'aria-label': 'Room code',
  });
  const joinBtn = el('button', { class: 'btn white big', type: 'button', text: 'Join room' });
  const joinErr = el('p', { class: 'party-err' });
  joinErr.hidden = true;
  // Input and submit ride in one flex row: stacked inline blocks let the wide submit eat the field's
  // border on a phone, and a field whose edge disappears reads as a broken control.
  const joinRow = el('div', { class: 'party-joinrow' }, codeInput, joinBtn);
  joinPanel.appendChild(joinRow);
  joinPanel.appendChild(joinErr);
  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });
  doors.appendChild(openPanel);
  doors.appendChild(joinPanel);
  root.appendChild(doors);
  focus.focusable(createBtn);
  focus.focusable(joinBtn);

  /* ---- the seated room ------------------------------------------------- */
  const room = el('div', { class: 'party-room', hidden: '' });
  const codeLine = el('div', { class: 'party-codeline' });
  const codeText = el('span', { class: 'party-code' });
  const copyBtn = el('button', { class: 'btn', type: 'button', text: 'Copy code' });
  const roster = el('div', { class: 'party-roster' });
  const onScreen = el('p', { class: 'party-onscreen' });
  const playhead = el('p', { class: 'party-playhead' });
  const leaveBtn = el('button', { class: 'btn', type: 'button', text: 'Leave room' });
  room.appendChild(codeLine);
  room.appendChild(onScreen);
  room.appendChild(playhead);
  room.appendChild(roster);
  room.appendChild(leaveBtn);
  root.appendChild(room);

  function say(text) { status.textContent = text; }

  function paintRoom(st) {
    if (!st) return;
    lastState = st;
    clear(codeLine);
    codeLine.appendChild(el('span', { class: 'party-kicker', text: 'Room' }));
    codeLine.appendChild(codeText);
    codeLine.appendChild(copyBtn);
    codeText.textContent = st.code;
    clear(onScreen);
    if (st.content && st.content.label) onScreen.textContent = 'On screen: ' + st.content.label;
    else if (st.content && st.content.identity) onScreen.textContent = 'On screen: ' + st.content.identity;
    else onScreen.textContent = 'Nothing chosen yet — whoever plays next names the film here.';
    const mover = (st.members || []).find((m) => m.id === (st.pos && st.pos.by));
    const movedAt = st.pos ? seenAgo(st.pos.at) : '-';
    playhead.textContent = st.pos
      ? `Playhead ${clock(st.pos.positionMs || 0)} · ${st.pos.playing ? 'playing' : 'paused'}`
        + (mover ? ` · moved by ${mover.name} ${movedAt}` : '')
      : 'No playhead pushed yet.';
    clear(roster);
    for (const m of st.members || []) {
      const mine = seat && m.id === seat.memberId;
      roster.appendChild(el('div', { class: 'party-member' },
        el('span', { class: 'party-mname', text: m.name + (mine ? ' (you)' : '') }),
        st.hostId === m.id ? el('span', { class: 'party-host', text: 'leads' }) : null,
        el('span', { class: 'party-seen', text: 'seen ' + seenAgo(m.lastSeenAt) })));
    }
    say(`${(st.members || []).length} in the room · code ${st.code}`);
  }

  async function poll() {
    if (dead || !seat) return;
    try {
      const st = await api.partyState(seat.code);
      if (dead || !seat) return;
      failingPolls = 0;
      if (!st) {           // the hub emptied the room under us: stand down honestly
        seat = null;
        clearPartySeat();
        room.hidden = '';
        doors.hidden = '';
        stopPolling();
        say('The room ended — everyone left or the evening went quiet.');
        return;
      }
      paintRoom(st);
    } catch (e) {
      if (dead || !seat) return;
      failingPolls += 1;
      // The failure sentence belongs to hub-failure.js: it knows whether our own timer fired mid-flight
      // (a slow link, not a silent hub) or the hub never answered at all. This screen only adds what a
      // party room does next, so the two clauses stay separate sentences instead of one blamed run-on.
      say(`${hubFailureSentence(e)} Retrying, showing the last roster.`);
    }
  }

  function startPolling() {
    stopPolling();
    timer = setInterval(poll, POLL_MS);
    poll();
  }
  function stopPolling() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  async function openRoom() {
    createBtn.disabled = true;
    createBtn.textContent = 'Opening…';
    try {
      const made = await api.partyCreate({ name: ctx.profile && ctx.profile.name, profile: ctx.profile && ctx.profile.id });
      if (dead) return;
      seat = { code: made.code, memberId: made.memberId };
      writePartySeat(seat);
      doors.hidden = true;
      room.hidden = '';
      paintRoom(made.state);
      startPolling();
    } catch (e) {
      say('Could not open a room: ' + e.message);
    } finally {
      createBtn.disabled = false;
      createBtn.textContent = 'Create room';
    }
  }

  async function joinRoom() {
    const code = codeInput.value.trim().toUpperCase();
    if (!code) { joinErr.hidden = false; joinErr.textContent = 'Type the five letters first.'; return; }
    joinBtn.disabled = true;
    joinErr.hidden = true;
    try {
      const joined = await api.partyJoin({ code, name: ctx.profile && ctx.profile.name, profile: ctx.profile && ctx.profile.id });
      if (dead) return;
      seat = { code: joined.code, memberId: joined.memberId };
      writePartySeat(seat);
      doors.hidden = true;
      room.hidden = '';
      paintRoom(joined.state);
      startPolling();
    } catch (e) {
      joinErr.hidden = false;
      joinErr.textContent = e.status === 409
        ? 'This room already holds everyone it was built for.'
        : (e.body && e.body.message) || e.message;
    } finally {
      joinBtn.disabled = false;
    }
  }

  createBtn.onclick = () => void openRoom();
  joinBtn.onclick = () => void joinRoom();
  codeInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') void joinRoom(); });
  copyBtn.onclick = () => {
    const code = lastState ? lastState.code : '';
    const done = () => { copyBtn.textContent = 'Copied'; setTimeout(() => { copyBtn.textContent = 'Copy code'; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done, done);
    else done();
  };
  leaveBtn.onclick = async () => {
    if (!seat) return;
    stopPolling();
    try { await api.partyLeave(seat.code, seat.memberId); } catch (e) { /* the room forgets either way */ }
    if (dead) return;
    seat = null;
    clearPartySeat();
    room.hidden = '';
    doors.hidden = '';
    say('You left the room. It waits for whoever sits next.');
  };

  root.__dispose = () => { dead = true; stopPolling(); };

  /* A seat this device already holds re-seats without typing five letters twice: walking to the player
     and back must not lose the room. If the hub dropped the seat as a stray in the meantime, the first
     poll answers with an empty room and the stand-down line below tells it like it is. */
  const carried = readPartySeat();
  if (carried && !arg) {
    seat = carried;
    codeInput.value = carried.code;
    say(`Sitting back in ${carried.code}…`);
    doors.hidden = true;
    room.hidden = '';
    startPolling();
  } else if (arg) {
    codeInput.value = String(arg).trim().toUpperCase();
    void joinRoom();
  }
  return root;
}
