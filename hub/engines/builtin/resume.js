'use strict';
/*
 * engines/builtin/resume.js — "what pieces do we already have", written next to the data.
 *
 * Why this exists: a torrent whose bytes are cached but whose availability has to be re-derived by
 * sha1-ing all 20k pieces on the next play costs minutes of disk and sha1 work before the viewer sees a
 * frame — and that is precisely the "second play or a seek back is instant" promise. So availability is
 * written beside the data as one bit per piece, which is what stremio-server's engine does with its
 * per-torrent `bitfield` file too.
 *
 * The file is checked, not trusted: the header carries the info hash, the piece length and the piece
 * count. If any of them disagree with the metadata we just parsed, the resume is discarded outright.
 * A stale resume applied to a re-parsed torrent would mark pieces verified that were never fetched at
 * that offset, and the corruption would surface as a broken MKV header at an arbitrary seek position —
 * the class of bug that takes a week to find and always looks like the player's fault.
 *
 * Cost is one small write every few seconds (enginefs throttles it) plus one on teardown. Data pages are
 * left to the OS: fsyncing every piece would serialise playback behind the disk, and losing the last few
 * pieces after a crash means refetching a megabyte, not restarting the film.
 */

const fs = require('fs');
const path = require('path');

const cachedir = require('./cachedir');

const MAGIC = Buffer.from('SXRS', 'ascii'); // Scenix Resume
// Version 1 can mark appended pieces as present at their unwritten positions on Linux.
const VERSION = 2;
const HEADER = MAGIC.length + 4 + 4 + 4 + 40; // magic, version, pieceLen, pieceCount, hex hash

/** Write the availability bitfield for one torrent. Returns false when the volume will not take it. */
function save(dir, hash, map, bits) {
  if (!dir || !hash || !map || !bits) return false; // nothing to checkpoint, and no reason to throw
  const file = cachedir.resumeFile(dir, String(hash));
  const dataFile = cachedir.dataFile(dir, String(hash));
  let st;
  try { st = fs.statSync(dataFile); } catch (e) { return false; } // no data file: nothing to resume
  if (st.size !== map.totalLength) return false;
  try {
    const head = Buffer.alloc(HEADER);
    MAGIC.copy(head, 0);
    let o = MAGIC.length;
    head.writeUInt32BE(VERSION, o); o += 4;
    head.writeUInt32BE(map.pieceLen, o); o += 4;
    head.writeUInt32BE(map.pieceCount, o); o += 4;
    head.write(String(hash).toLowerCase().padEnd(40, '0'), o, 'ascii');
    fs.writeFileSync(file, Buffer.concat([head, bits]));
    return true;
  } catch (e) {
    return false; // a read-only or full volume costs resume accuracy, nothing more
  }
}

/**
 * Read a resume file and hand back its bitfield, or null when it is missing, truncated, or describes a
 * different torrent than the map we were given (see header for why that check exists).
 */
function load(dir, hash, map) {
  const file = cachedir.resumeFile(dir, String(hash));
  let st;
  try { st = fs.statSync(file); } catch (e) { return null; }
  if (st.size < HEADER) return null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(HEADER);
      if (fs.readSync(fd, head, 0, HEADER, 0) !== HEADER) return null;
      if (head.slice(0, MAGIC.length).compare(MAGIC) !== 0) return null;
      let o = MAGIC.length;
      const version = head.readUInt32BE(o); o += 4;
      const pieceLen = head.readUInt32BE(o); o += 4;
      const pieceCount = head.readUInt32BE(o); o += 4;
      const storedHash = head.slice(o, o + 40).toString('ascii').trim();
      if (version !== VERSION || pieceLen !== map.pieceLen || pieceCount !== map.pieceCount
        || (storedHash && storedHash !== String(hash).toLowerCase())) {
        return null;
      }
      const need = Math.ceil(map.pieceCount / 8);
      if (st.size < HEADER + need) return null;
      const bits = Buffer.alloc(need);
      if (fs.readSync(fd, bits, 0, need, HEADER) !== need) return null;
      return bits;
    } finally { fs.closeSync(fd); }
  } catch (e) {
    return null;
  }
}

module.exports = { save, load, HEADER };
