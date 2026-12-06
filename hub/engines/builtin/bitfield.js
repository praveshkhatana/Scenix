'use strict';
/*
 * engines/builtin/bitfield.js — the "have" set for one torrent, as a Buffer of bits.
 *
 * Why this exists: three things in this engine are the same shape — what a peer has, what we have, and
 * what the resume file recorded — and every fast decision ("can this peer serve the piece I want",
 * "how much of the torrent is complete") is a bit test over that shape. Writing it once keeps the bit
 * order honest: BitTorrent numbers bits MSB-first inside each byte, so piece 0 lives in bit 0x80 of
 * byte 0. Get that backwards and you agree to send a peer a piece you have not verified yet.
 */

/** A zeroed bitfield wide enough for `n` pieces. */
function create(n) { return Buffer.alloc(Math.ceil(n / 8)); }

function get(bf, i) {
  if (!bf || i < 0 || (i >> 3) >= bf.length) return false;
  return (bf[i >> 3] & (0x80 >> (i & 7))) !== 0;
}

function set(bf, i, v) {
  if (!bf || i < 0) return;
  const b = i >> 3;
  if (b >= bf.length) return;
  if (v) bf[b] |= (0x80 >> (i & 7));
  else bf[b] &= ~(0x80 >> (i & 7)) & 0xff;
}

function count(bf) {
  let n = 0;
  for (const byte of bf) n += POP8[byte];
  return n;
}

/** Popcount table: count() runs on every bitfield message from every peer, so it is not a hot loop. */
const POP8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[i] = (i & 1) + ((i >> 1) & 1) + ((i >> 2) & 1) + ((i >> 3) & 1)
    + ((i >> 4) & 1) + ((i >> 5) & 1) + ((i >> 6) & 1) + ((i >> 7) & 1);
  return t;
})();

/** The pieces set in `bf`, as an array of indexes (used by resume and by the rarest-first picker). */
function indexes(bf) {
  const out = [];
  for (let i = 0, n = bf.length * 8; i < n; i++) if (get(bf, i)) out.push(i);
  return out;
}

module.exports = { create, get, set, count, indexes };
