'use strict';
/*
 * engines/builtin/bencode.js — the one serialisation format BitTorrent is built out of.
 *
 * Why this exists: a .torrent file, a tracker's error dictionary, a BEP 9 metadata piece and DHT's
 * node ids are all bencode. There is no bencoder in node's standard library and this engine takes no
 * npm dependencies (MIT in-process, see docs/plans/builtin-engine.md), so we carry ~80 lines of it.
 *
 * Two details that matter more than the format itself:
 *  - Dictionary keys are compared as raw bytes, not decoded strings, and must be written in ascending
 *    byte order. Real clients rely on that ordering to hash the `info` sub-dictionary, and the info
 *    hash *is* the torrent id: a decoder that re-orders keys produces a different hash and every peer
 *    in the swarm hangs up on us.
 *  - Integers are arbitrary precision here (BigInt) because a 64-bit tracker field would otherwise
 *    silently truncate. Decoding keeps them as BigInt when they do not fit a JS number, which the
 *    encoder writes back unchanged so a round trip is byte-identical.
 */

/**
 * Decode one bencoded value at `pos`. Returns { value, pos } where pos is the first byte after the
 * value. Throws on malformed input — callers wrap torrents and network buffers, both hostile.
 */
function decode(buf, pos) {
  pos = pos || 0;
  if (pos >= buf.length) throw new Error('bencode: truncated');
  const c = buf[pos];
  if (c === 0x64 /* d */) {
    const obj = {};
    let p = pos + 1;
    while (buf[p] !== 0x65 /* e */) {
      if (p >= buf.length) throw new Error('bencode: unterminated dict');
      const k = decode(buf, p);
      if (!Buffer.isBuffer(k.value)) throw new Error('bencode: non-buffer key');
      const v = decode(buf, k.pos);
      obj[k.value.toString('latin1')] = v.value;
      p = v.pos;
    }
    return { value: obj, pos: p + 1 };
  }
  if (c === 0x6c /* l */) {
    const arr = [];
    let p = pos + 1;
    while (buf[p] !== 0x65) {
      if (p >= buf.length) throw new Error('bencode: unterminated list');
      const v = decode(buf, p);
      arr.push(v.value);
      p = v.pos;
    }
    return { value: arr, pos: p + 1 };
  }
  if (c === 0x69 /* i */) {
    let p = buf.indexOf(0x65, pos);
    if (p < 0) throw new Error('bencode: unterminated int');
    const text = buf.slice(pos + 1, p).toString('ascii');
    // Small values stay plain numbers (that is what the rest of this engine expects to compare with);
    // only a value too big for a double is kept as BigInt.
    let n;
    try { n = BigInt(text); } catch (e) { throw new Error('bencode: bad int "' + text + '"'); }
    if (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER)) n = Number(n);
    return { value: n, pos: p + 1 };
  }
  if (c >= 0x30 && c <= 0x39) {
    let p = pos;
    while (p < buf.length && buf[p] >= 0x30 && buf[p] <= 0x39) p++;
    if (buf[p] !== 0x3a /* : */) throw new Error('bencode: bad string length');
    const len = Number(buf.slice(pos, p).toString('ascii'));
    const start = p + 1;
    if (start + len > buf.length) throw new Error('bencode: truncated string');
    return { value: buf.slice(start, start + len), pos: start + len };
  }
  throw new Error('bencode: unexpected byte 0x' + c.toString(16) + ' at ' + pos);
}

/** Decode a whole buffer, rejecting trailing junk — most of what we parse is exactly one value. */
function decodeAll(buf) {
  const r = decode(buf, 0);
  if (r.pos !== buf.length) throw new Error('bencode: ' + (buf.length - r.pos) + ' bytes after the value');
  return r.value;
}

/**
 * Encode a JS value. Strings are treated as text (utf8), Buffers as raw bytes, and BigInt survives so
 * the decode/encode round trip of an info dictionary is byte-identical, which is how `btih` in a
 * magnet is checked against the metadata we fetched from peers.
 */
function encode(v, out) {
  out = out || [];
  if (v === null || v === undefined) { out.push(Buffer.from('0:')); return Buffer.concat(out); }
  if (typeof v === 'boolean') { pushInt(out, v ? 1 : 0); return Buffer.concat(out); }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('bencode: cannot encode ' + v);
    pushInt(out, Math.trunc(v)); return Buffer.concat(out);
  }
  if (typeof v === 'bigint') { out.push(Buffer.from('i' + v.toString() + 'e', 'ascii')); return Buffer.concat(out); }
  if (Buffer.isBuffer(v)) { pushBytes(out, v); return Buffer.concat(out); }
  if (typeof v === 'string') { pushBytes(out, Buffer.from(v, 'utf8')); return Buffer.concat(out); }
  if (Array.isArray(v)) {
    out.push(Buffer.from('l', 'ascii'));
    for (const item of v) encode(item, out);
    out.push(Buffer.from('e', 'ascii'));
    return Buffer.concat(out);
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined);
    // Byte order of the keys, not locale order: 'Z' (0x5a) sorts before 'a' (0x61), and a JS default
    // sort would do the opposite. Getting this wrong changes the info hash.
    keys.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    out.push(Buffer.from('d', 'ascii'));
    for (const k of keys) {
      pushBytes(out, Buffer.from(k, 'utf8'));
      encode(v[k], out);
    }
    out.push(Buffer.from('e', 'ascii'));
    return Buffer.concat(out);
  }
  throw new Error('bencode: cannot encode ' + typeof v);
}

function pushInt(out, n) { out.push(Buffer.from('i' + n + 'e', 'ascii')); }
function pushBytes(out, b) { out.push(Buffer.from(b.length + ':', 'ascii'), b); }

module.exports = { decode, decodeAll, encode };
