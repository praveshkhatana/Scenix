'use strict';
/*
 * engines/builtin/diskcache.js — one flat sparse file per torrent, and the piece-granular reads on it.
 *
 * Why this exists: without pieces on disk, every viewer re-downloads the swarm's bytes and "seek back"
 * costs a second trip around the world. The layout is deliberately the boring one: the cache file holds
 * the torrent's *flat* byte stream, so torrent offset == file offset == `i * pieceLen` for piece i.
 * Two consequences worth having: a verified piece is one contiguous write (no scatter across per-file
 * copies), and a reader asking for bytes N..M of file 3 needs no file-boundary logic at all — the
 * piecemap already told us where file 3 sits inside the torrent. Per-file copies look tidier in a file
 * manager and cost a seek plus boundary arithmetic on every read.
 *
 * The file is sparse and sized up front (`ftruncate` to the torrent length): with pieces arriving out of
 * order, an append-only log would need its own index, and a pre-sized file lets each piece land exactly
 * where it belongs. The cost is that a 30 GiB torrent shows as 30 GiB in `du --apparent-size` while only
 * the pieces actually fetched occupy blocks; cachedir.js counts the logical size, which is the
 * conservative number for the cap.
 *
 * Availability is tracked bit-per-piece, in memory (resumed from <hash>.resume) and mirrored to disk by
 * resume.js. A read is answerable only when every piece it touches is verified — pieces are the unit of
 * both integrity and availability, so a half-fetched piece is never served, however tempting the bytes
 * in it look.
 */

const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

const bitfield = require('./bitfield');
const cachedir = require('./cachedir');

const log = require('./util').log;

class DiskCache {
  /**
   * @param hash  lowercase info hash
   * @param map   piecemap.build() result
   * @param dir   cache directory (cachedir.CACHE_DIR by default)
   */
  constructor(hash, map, dir) {
    this.hash = String(hash);
    this.map = map;
    this.dir = dir || cachedir.CACHE_DIR;
    this.file = cachedir.dataFile(this.dir, this.hash);
    this.have = bitfield.create(map.pieceCount);
    this.unchecked = bitfield.create(map.pieceCount);
    this.invalidated = 0;
    this.fd = -1;
    this.bytesOnDisk = 0; // pieces we wrote this session, for the log
  }

  /**
   * Open (creating) the backing file. Returns false with a reason on a filesystem problem — a read-only
   * volume or a full disk must fail this torrent, not this process.
   */
  open(resumeBits) {
    try {
      cachedir.ensureDir(this.dir);
      // Linux ignores explicit write offsets under O_APPEND. Piece writes must target their own
      // offsets in the sparse file, or they append past EOF and readers get zeros at those offsets.
      this.fd = fs.openSync(this.file, fs.constants.O_CREAT | fs.constants.O_RDWR);
      const st = fs.fstatSync(this.fd);
      // Actual allocated bytes (sparse holes don't count): a fresh file has 0 blocks, so resume bits
      // claiming pieces cannot be credible and are rejected — the cache is treated as empty and the
      // torrent is re-fetched instead of serving zeros for pieces that were never on disk.
      const heldBytes = st.blocks * 512;
      this.have.fill(0);
      this.unchecked.fill(0);
      if (st.size !== this.map.totalLength) {
        // A file left short by an interrupted run (or created before we knew the length) must be grown
        // before any piece can land at its true offset, or writes past EOF come back as holes.
        fs.ftruncateSync(this.fd, this.map.totalLength);
      }
      if (resumeBits && st.size === this.map.totalLength && credible(this.map, resumeBits, heldBytes)) {
        for (let i = 0; i < this.map.pieceCount; i++) {
          if (bitfield.get(resumeBits, i)) {
            bitfield.set(this.have, i, true);
            bitfield.set(this.unchecked, i, true);
          }
        }
      }
      return { ok: true };
    } catch (e) {
      log('CACHE OPEN FAIL', 'hash=' + this.hash.slice(0, 12), e.message);
      return { ok: false, error: e.message };
    }
  }

  has(i) { return bitfield.get(this.have, i); }

  /** How many pieces are on disk and verified. */
  haveCount() { return bitfield.count(this.have); }

  /**
   * Land one verified piece. The flat layout means one write per piece, at `i * pieceLen`; a short last
   * piece simply writes fewer bytes and leaves the tail of the file untouched.
   */
  writePiece(i, buf) {
    if (this.fd < 0) throw new Error('cache not open');
    const off = i * this.map.pieceLen;
    let written = 0;
    while (written < buf.length) {
      const n = fs.writeSync(this.fd, buf, written, buf.length - written, off + written);
      if (!n) throw new Error('cache piece write made no progress');
      written += n;
    }
    bitfield.set(this.have, i, true);
    bitfield.set(this.unchecked, i, false);
    this.bytesOnDisk += buf.length;
    cachedir.touch(this.dir, this.hash); // keeps this torrent at the warm end of the LRU
  }

  /** A resume bit proves what we wrote, while the piece hash proves what is currently on disk. */
  verifiedForRead(i) {
    if (!this.has(i)) return false;
    if (!bitfield.get(this.unchecked, i)) return true;
    bitfield.set(this.unchecked, i, false);
    const len = this.map.lenOfPiece(i);
    const data = Buffer.allocUnsafe(len);
    const got = fs.readSync(this.fd, data, 0, len, this.map.offsetOfPiece(i));
    if (got === len && createHash('sha1').update(data).digest().equals(this.map.sha1s[i])) return true;
    bitfield.set(this.have, i, false);
    this.invalidated++;
    log('CACHE PIECE INVALID', 'hash=' + this.hash.slice(0, 12), 'piece=' + i);
    return false;
  }

  /** True when every piece touching torrent offsets [start, end) is present and verified. */
  covers(start, end) {
    if (this.fd < 0) return false;
    if (end > this.map.totalLength) end = this.map.totalLength;
    if (end <= start) return false;
    // The piece map also takes the exclusive end.
    for (let i = this.map.firstPieceOf(start); i <= this.map.lastPieceOf(end); i++) {
      if (!this.verifiedForRead(i)) return false;
    }
    return true;
  }

  /**
   * Read torrent offsets [start, endExclusive) into a buffer, or null when any touched piece is missing.
   * Verified pieces are whole and immutable once written, so one pread at the right offset is all it
   * takes; hot bytes are already in the OS page cache, which is why a second play of the same file
   * answers without touching the swarm at all.
   */
  read(start, end) {
    if (this.fd < 0 || !this.covers(start, end)) return null;
    const len = end - start;
    const buf = Buffer.allocUnsafe(len);
    const got = fs.readSync(this.fd, buf, 0, len_(start, end), start);
    if (got !== len_(start, end)) return null; // short read: treat as unavailable, the caller re-tries
    return buf;
  }

  /**
   * Longest contiguous covered run starting at `start`, capped at `end`; null when even the first piece is
   * missing. Readers use this instead of `read` because a hole three windows ahead must not stop the bytes
   * the player needs now — the caller serves what arrived and asks again from there.
   */
  readRun(start, end) {
    if (this.fd < 0 || end <= start) return null;
    let runEnd = start;
    for (let i = this.map.firstPieceOf(start); i <= this.map.lastPieceOf(end); i++) {
      if (!this.verifiedForRead(i)) break;
      // The last piece of a torrent is short: its end is the torrent length, not the next boundary.
      runEnd = Math.min(end, this.map.offsetOfPiece(i) + this.map.lenOfPiece(i));
    }
    if (runEnd <= start) return null;
    const len = runEnd - start;
    const buf = Buffer.allocUnsafe(len);
    const got = fs.readSync(this.fd, buf, 0, len, start);
    if (got !== len) return null;
    return buf;
  }

  close() {
    if (this.fd < 0) return;
    try { fs.fsyncSync(this.fd); } catch (e) { /* a failed fsync only costs resume accuracy */ }
    try { fs.closeSync(this.fd); } catch (e) { /* already closed */ }
    this.fd = -1;
  }
}

function len_(a, b) { return b - a; }

/** True only when the pieces claimed by `bits` fit inside the bytes actually held on disk. Sums the
 * claimed piece byte lengths and refuses when they exceed `heldBytes` — an orphan resume whose data
 * file was deleted (or never allocated) is not credible and is treated as an empty cache. */
function credible(map, bits, heldBytes) {
  let claimed = 0;
  for (let i = 0; i < map.pieceCount; i++) {
    if (bitfield.get(bits, i)) claimed += map.lenOfPiece(i);
  }
  return claimed <= heldBytes;
}

module.exports = { DiskCache };
