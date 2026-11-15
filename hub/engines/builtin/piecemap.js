'use strict';
/*
 * engines/builtin/piecemap.js — the arithmetic that turns "give me bytes N..M of file 3" into pieces.
 *
 * Why this exists: a torrent is one flat byte range chopped into equal-length pieces, but the thing a
 * viewer plays is one file inside it, and half the torrents worth watching are season packs where the
 * episode you asked for starts gigabytes into the torrent. Every decision downstream — which pieces to
 * request, where on disk a verified piece belongs, which part of the file a cached piece covers — is a
 * conversion between three coordinate systems (torrent offset, file offset, piece index). Being wrong by
 * one byte shows up as a corrupt MKV at an arbitrary seek position, the hardest class of bug to spot in
 * a video player, so the conversions live here, once, and are covered by
 * scripts/check-builtin-engine-offline.mjs.
 *
 * File ids follow TorrServer's convention because the hub takes them from the engine's own file list: a
 * single-file torrent has exactly file id 0; a multi-file torrent numbers its entries from 1 and keeps
 * id 0 for the top-level folder. core/gateway.js says so ("asking /play/<hash>/0 on such a torrent is a
 * 404"), so this engine must number them identically or every prepared copy breaks.
 */

/**
 * Build the map from a decoded `info` dictionary. Throws when the dictionary does not describe a sane
 * torrent; the caller turns that into a per-torrent error, never a process crash.
 */
function build(info) {
  const pieceLen = Number(info['piece length']);
  const piecesBuf = Buffer.isBuffer(info.pieces) ? info.pieces : null;
  // 16 KiB pieces would mean 128k requests for a Blu-ray image; 16 MiB pieces blow up memory for a
  // swarm that only has one of them. Real torrents sit in 256 KiB..4 MiB, so this rejects fakes.
  if (!pieceLen || pieceLen < 16384 || pieceLen > 16 * 1048576) {
    throw new Error('implausible piece length ' + pieceLen);
  }
  if (!piecesBuf || piecesBuf.length % 20 !== 0) {
    throw new Error('pieces field is ' + (piecesBuf ? piecesBuf.length + ' bytes' : 'missing') + ', not a multiple of 20');
  }
  const pieceCount = piecesBuf.length / 20;

  const files = [];
  if (Array.isArray(info.files)) {
    let off = 0;
    let n = 1; // id 0 is the folder in a multi-file torrent, exactly as TorrServer numbers them
    for (const f of info.files) {
      const size = Number(f.length);
      if (!Number.isFinite(size) || size < 0) throw new Error('a file entry has no usable length');
      const parts = (Array.isArray(f.path) ? f.path : [f['path.utf-8']])
        .filter((p) => p !== undefined && p !== null)
        .map((p) => (Buffer.isBuffer(p) ? p.toString('utf8') : String(p)));
      if (!parts.length) throw new Error('a file entry has no path');
      files.push({ id: n++, path: parts.join('/'), offset: off, size });
      off += size;
    }
    if (!files.length) throw new Error('multi-file torrent with no files inside');
  } else {
    const size = Number(info.length);
    if (!Number.isFinite(size) || size <= 0) throw new Error('single-file torrent has no usable length');
    const name = Buffer.isBuffer(info.name) ? info.name.toString('utf8') : String(info.name || 'file');
    files.push({ id: 0, path: name, offset: 0, size });
  }

  const totalLength = files.reduce((s, f) => s + f.size, 0);
  // The last piece is short unless the torrent is an exact multiple of the piece length. Every length
  // computation must use it or the tail of the file answers a few bytes short and the player sees a
  // truncated container.
  const lastLen = totalLength - (pieceCount - 1) * pieceLen;
  if (lastLen <= 0 || lastLen > pieceLen) throw new Error('piece count does not match total length');

  const sha1s = [];
  for (let i = 0; i < pieceCount; i++) sha1s.push(piecesBuf.slice(i * 20, i * 20 + 20));

  const firstPieceOf = (torrentOffset) => Math.floor(torrentOffset / pieceLen);
  const lastPieceOf = (torrentEndExclusive) => Math.min(pieceCount - 1, Math.ceil(torrentEndExclusive / pieceLen) - 1);
  const lenOfPiece = (i) => (i === pieceCount - 1 ? lastLen : pieceLen);
  const offsetOfPiece = (i) => i * pieceLen;

  /** Pieces touching torrent offsets [tStart, tEnd), ascending, each with its own absolute range. */
  function piecesForRange(tStart, tEnd) {
    const out = [];
    if (tEnd <= tStart) return out;
    const from = Math.max(0, firstPieceOf(tStart));
    const to = Math.min(pieceCount - 1, lastPieceOf(tEnd));
    for (let i = from; i <= to; i++) {
      const s = i * pieceLen;
      out.push({ index: i, start: s, end: s + lenOfPiece(i) });
    }
    return out;
  }

  /** Where a verified piece's bytes belong: per-file ranges with offsets into the piece buffer. */
  function spansOfPiece(index) {
    const s = index * pieceLen;
    const e = Math.min(totalLength, s + lenOfPiece(index));
    const out = [];
    for (const f of files) {
      const a = Math.max(s, f.offset);
      const b = Math.min(e, f.offset + f.size);
      if (b > a) out.push({ fileId: f.id, path: f.path, fileOffset: a - f.offset, bufOffset: a - s, length: b - a });
    }
    return out;
  }

  /** The file a torrent offset falls in (the piece that straddles two files yields two spans). */
  function fileAt(torrentOffset) {
    for (const f of files) if (torrentOffset >= f.offset && torrentOffset < f.offset + f.size) return f;
    return null;
  }

  return {
    pieceLen, pieceCount, totalLength, lastLen, files, sha1s,
    fileById: new Map(files.map((f) => [f.id, f])),
    firstPieceOf, lastPieceOf, piecesForRange, spansOfPiece, fileAt,
    lenOfPiece: (i) => (i === pieceCount - 1 ? lastLen : pieceLen),
    offsetOfPiece: (i) => i * pieceLen,
  };
}

module.exports = { build };
