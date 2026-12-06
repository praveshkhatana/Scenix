'use strict';
/*
 * engines/builtin/metainfo.js — read a .torrent file and derive the id everything else keys on.
 *
 * Why this exists: the info hash is the torrent's identity everywhere in this product — the hub caches
 * prepared copies by it, `/play/<hash>/<id>` carries it, and the cache file is named after it. It is
 * defined as SHA-1 of the *bencoded bytes of the `info` dictionary*, not of the parsed object, so a
 * decoder that re-orders dictionary keys or normalises strings produces a different hash and every peer
 * in the swarm hangs up on us mid-handshake. Same bytes, same hash: that is what bencode.js's key-order
 * rule protects, and what the offline round-trip test in scripts/check-builtin-engine-offline.mjs holds
 * this file to.
 */

const crypto = require('crypto');

const bencode = require('./bencode');

/**
 * Parse a .torrent file buffer. Returns { infoHash, info, announce, announces, comment, created, private }.
 * Throws on anything unreadable; callers convert the throw into a per-torrent error.
 */
function parseTorrent(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) throw new Error('not a .torrent file');
  const top = bencode.decodeAll(buf);
  if (!top || typeof top !== 'object') throw new Error('.torrent root is not a dictionary');
  const info = top.info;
  if (!info || typeof info !== 'object') throw new Error('.torrent has no info dictionary');
  const infoHash = hashOfInfo(info);
  const announces = [];
  if (Array.isArray(top['announce-list'])) {
    for (const tier of top['announce-list']) {
      if (Array.isArray(tier)) for (const t of tier) announces.push(Buffer.isBuffer(t) ? t.toString('utf8') : String(t));
    }
  }
  if (Buffer.isBuffer(top.announce)) announces.unshift(top.announce.toString('utf8'));
  else if (typeof top.announce === 'string') announces.unshift(top.announce);
  return {
    infoHash,
    info,
    announce: announces[0] || '',
    announces: dedupeStrings(announces),
    comment: Buffer.isBuffer(top.comment) ? top.comment.toString('utf8') : (top.comment || ''),
    created: Number(top['creation date']) || 0,
    // BEP 27 private flag: with it set we must not trade peers over DHT or PEX, so it decides whether
    // the extra discovery work is even legal for this torrent.
    private: Number(info.private) === 1,
    name: Buffer.isBuffer(info.name) ? info.name.toString('utf8') : String(info.name || ''),
    bytes: buf.length,
  };
}

/** SHA-1 of the re-encoded info dictionary — the info hash, lowercase hex. */
function hashOfInfo(info) {
  return crypto.createHash('sha1').update(bencode.encode(info)).digest('hex');
}

/** Verify that a fetched metadata blob really is this torrent (BEP 9 metadata arrives unlabelled). */
function matchesHash(infoBuf, hashHex) {
  try {
    const info = bencode.decodeAll(infoBuf);
    return hashOfInfo(info) === String(hashHex).toLowerCase();
  } catch (e) {
    return false;
  }
}

function dedupeStrings(list) {
  const seen = new Set(); const out = [];
  for (const s of list) { const k = String(s).trim(); if (k && !seen.has(k)) { seen.add(k); out.push(k); } }
  return out;
}

module.exports = { parseTorrent, hashOfInfo, matchesHash };
