/* Watch parties, on the hub: one shared room per code so two homes can sit in front of the same film.

   The model is deliberately small and last-touch-wins. A room holds who is in it, who leads it, what is
   on screen, and where the playhead stands; every member may push a position or a play state, and the
   server - whose clock every sync is measured by - decides the order. No locks, no vector clocks, no
   queue: the household watching together tolerates a jittered second far better than it tolerates a
   join that hangs waiting for consensus, and the host convention lives in the client, not here.

   Everything is in memory and everything expires. A room nobody touches for ROOM_TTL_MS is gone on its
   next visit or at the sweeper, because a code left open forever would outlive the evening that made it
   and collect strangers' ghosts. */

'use strict';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no O/0/I/1: codes get read over chat and shouted across a room
const CODE_LEN = 5;
const MAX_MEMBERS = 12;      // one living room, not an auditorium
const MAX_ROOMS = 64;        // the whole hub's worth of evenings, then the oldest makes way
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // six quiet hours and the room is history
const MEMBER_TTL_MS = 45 * 60 * 1000;   // forty-five silent minutes and the seat is given away

/** createParty({ now }) returns the room store. `now` is injected so tests own time. */
function createParty(opts = {}) {
  const now = opts.now || (() => Date.now());
  const rooms = new Map();

  function newCode() {
    for (let attempt = 0; attempt < 64; attempt++) {
      let code = '';
      for (let i = 0; i < CODE_LEN; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
    return null; // sixty-four collisions in a row means the map is too full to care about codes
  }

  function touch(room) { room.lastActiveAt = now(); }

  function dropStrays(room) {
    const cut = now() - MEMBER_TTL_MS;
    for (const [id, m] of room.members) {
      if ((m.lastSeenAt || room.createdAt) < cut && id !== room.hostId) room.members.delete(id);
    }
    if (!room.members.size) rooms.delete(room.code);
  }

  function sweep() {
    const cut = now() - ROOM_TTL_MS;
    let dropped = 0;
    for (const [code, room] of rooms) {
      if (room.lastActiveAt < cut) { rooms.delete(code); dropped++; continue; }
      const before = room.members.size;
      dropStrays(room);
      if (before && !room.members.size) dropped++;
    }
    return dropped;
  }

  function ensureRoomCap() {
    while (rooms.size >= MAX_ROOMS) {
      let oldestCode = null;
      for (const [code, room] of rooms) if (!oldestCode || room.lastActiveAt < rooms.get(oldestCode).lastActiveAt) oldestCode = code;
      if (!oldestCode) return;
      rooms.delete(oldestCode);
    }
  }

  function snapshot(room) {
    return {
      code: room.code,
      hostId: room.hostId,
      createdAt: room.createdAt,
      content: room.content ? { ...room.content } : null,
      pos: { ...room.pos },
      members: [...room.members.values()]
        .sort((a, b) => a.joinedAt - b.joinedAt)
        .map((m) => ({ id: m.id, name: m.name, profileId: m.profileId || null, joinedAt: m.joinedAt, lastSeenAt: m.lastSeenAt }))
    };
  }

  function findMember(room, memberId) {
    const m = room.members.get(memberId);
    if (m) { m.lastSeenAt = now(); touch(room); }
    return m;
  }

  return {
    /** Open a room. The opener sits in it as the first member and the natural host. */
    create({ name, profileId } = {}) {
      const code = newCode();
      if (!code) return { error: 'no-codes', message: 'The hub already holds too many rooms.' };
      ensureRoomCap();
      const t = now();
      const memberId = 'm' + t.toString(36) + Math.floor(Math.random() * 1e6).toString(36);
      const room = {
        code,
        createdAt: t,
        lastActiveAt: t,
        hostId: memberId,
        content: null,
        pos: { positionMs: 0, playing: false, at: t, by: memberId },
        members: new Map([[memberId, { id: memberId, name: name || 'Host', profileId: profileId || null, joinedAt: t, lastSeenAt: t }]])
      };
      rooms.set(code, room);
      return { ok: true, code, memberId, state: snapshot(room) };
    },

    /** Sit down in someone else's room. Capacity is honest: a full room says so instead of pretending. */
    join({ code, name, profileId } = {}) {
      const key = String(code || '').trim().toUpperCase();
      const room = rooms.get(key);
      if (!room) return { error: 'no-room', message: 'No room answers to that code.' };
      dropStrays(room);
      if (room.members.size >= MAX_MEMBERS) return { error: 'full', message: 'This room already holds everyone it was built for.', state: snapshot(room) };
      touch(room);
      const t = now();
      const memberId = 'm' + t.toString(36) + Math.floor(Math.random() * 1e6).toString(36);
      room.members.set(memberId, { id: memberId, name: name || 'Guest', profileId: profileId || null, joinedAt: t, lastSeenAt: t });
      return { ok: true, code: room.code, memberId, state: snapshot(room) };
    },

    leave({ code, memberId } = {}) {
      const room = rooms.get(String(code || '').trim().toUpperCase());
      if (!room) return { error: 'no-room', message: 'No room answers to that code.' };
      room.members.delete(memberId);
      if (room.hostId === memberId) {
        // The lead walking out hands the room to whoever arrived soonest still seated, so a room never
        // waits for a host who is already gone.
        const heir = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
        room.hostId = heir ? heir.id : null;
      }
      touch(room);
      if (!room.members.size) rooms.delete(room.code);
      return { ok: true, state: room.members.size ? snapshot(room) : null };
    },

    /** Push the playhead or the play state, or both, or what is on screen with them. Last touch wins. */
    sync({ code, memberId, positionMs, playing, identity, label } = {}) {
      const room = rooms.get(String(code || '').trim().toUpperCase());
      if (!room) return { error: 'no-room', message: 'No room answers to that code.' };
      const me = findMember(room, memberId);
      if (!me) return { error: 'unknown-member', message: 'That seat is no longer in the room.' };
      const t = now();
      if (identity !== undefined) {
        room.content = identity === null ? null : { identity, label: label || '' };
        room.pos = { positionMs: 0, playing: room.pos.playing, at: t, by: memberId };
      }
      if (positionMs !== undefined || playing !== undefined) {
        const p = Number(positionMs);
        room.pos = {
          positionMs: Number.isFinite(p) && p >= 0 ? Math.round(p) : room.pos.positionMs,
          playing: playing === undefined ? room.pos.playing : Boolean(playing),
          at: t,
          by: memberId
        };
      }
      return { ok: true, rev: t, state: snapshot(room) };
    },

    state({ code } = {}) {
      const room = rooms.get(String(code || '').trim().toUpperCase());
      if (!room) return null;
      dropStrays(room);
      if (!room.members.size) return null;
      touch(room);
      return snapshot(room);
    },

    sweep,
    get roomCount() { return rooms.size; }
  };
}

module.exports = { createParty, CODE_ALPHABET, CODE_LEN, MAX_MEMBERS, MAX_ROOMS, ROOM_TTL_MS, MEMBER_TTL_MS };