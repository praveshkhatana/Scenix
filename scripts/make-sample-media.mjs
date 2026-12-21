// Writes a small, structurally valid ISO base-media file-format container whose first bytes form an ftyp
// box, so every content sniffer recognises it as mp4. No third-party dependencies: the box tree is
// assembled from Buffers here. The video payload is deterministic filler — nothing in this repository draws a
// picture from it (the fixture torrent engine only tiles its bytes), so the codec records carry a syntactically
// framed NAL unit rather than a decodable frame, while the box tree itself parses cleanly: every size, fourcc and
// sample-table field states the truth, which is what lets a browser open the fixture as real media. Usage:
//   node scripts/make-sample-media.mjs [--out path] [--kb size] [--from source.mp4]
//
// Two payload modes, one owner. Without --from the deterministic filler above is written. With --from the real
// codec payload of an existing container is transplanted instead: the video track's sample entry, timing and
// sample tables are read verbatim and the samples are repacked into a single chunk, so the result decodes real
// pictures everywhere the source did. The in-repo source of such a clip is hub/media/tmp-r141-seed.mp4, a cached
// ten-second stream the trailer resolver already serves; regenerate with:
//   node scripts/make-sample-media.mjs --from hub/media/tmp-r141-seed.mp4
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function u32(value) {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(value >>> 0, 0);
  return buffer;
}

function u16(value) {
  const buffer = Buffer.allocUnsafe(2);
  buffer.writeUInt16BE(value & 0xffff, 0);
  return buffer;
}

/** A complete box: 4-byte size, 4-byte type, then the payload chunks. */
function box(type, ...chunks) {
  const body = Buffer.concat(chunks);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'ascii'), body]);
}

/** Full-box flavour: size, type, then a 4-byte version/flags word. */
function fullBox(type, version, flags, ...chunks) {
  return box(type, Buffer.from([(version & 0xff), (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]), ...chunks);
}

/** xorshift32 filler: identical bytes on every run, which the fixture engine relies on when it hashes peers. */
function deterministicFiller(length) {
  const buffer = Buffer.allocUnsafe(length);
  let state = 0x9e3779b9 >>> 0;
  for (let index = 0; index < length; index++) {
    state ^= (state << 13) >>> 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    buffer[index] = state & 0xff;
  }
  return buffer;
}

// Filler bytes shaped as one parseable sequence-parameter-set and picture-parameter-set NAL unit each.
const SPS_PAYLOAD = Buffer.from([0x67, 0x42, 0x00, 0x0a, 0xfc, 0xe3, 0x3c, 0x80, 0xda, 0x04, 0x3c, 0x70]);
const PPS_PAYLOAD = Buffer.from([0x68, 0xeb, 0x3c, 0x80]);

function avcDecoderRecord() {
  const configuration = Buffer.concat([
    Buffer.from([0x01, 0x42, 0xf0, 0x0a, 0xff,
      0xe1, SPS_PAYLOAD.length, ...SPS_PAYLOAD,
      0x01, PPS_PAYLOAD.length, ...PPS_PAYLOAD]),
  ]);
  return box('avcC', configuration);
}

function compressorName() {
  const name = Buffer.alloc(32);
  name.write('Scenix filler', 0, 'ascii');
  return name;
}

function matrixIdentity() {
  const matrix = Buffer.alloc(36);
  const values = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
  values.forEach((value, index) => matrix.writeUInt32BE(value >>> 0, index * 4));
  return matrix;
}

function movieHeader(durationTicks, timescale) {
  return fullBox('mvhd', 0, 0,
    u32(0), u32(0), u32(timescale), u32(durationTicks),
    u32(0x00010000), u16(0x0100), u16(0), Buffer.alloc(10), matrixIdentity(),
    Buffer.alloc(24), u32(2));
}

function trackHeader(trackId, durationTicks, width, height) {
  return fullBox('tkhd', 0, 0x000003,
    u32(0), u32(0), u32(trackId), u32(0), u32(durationTicks),
    Buffer.alloc(8), u16(0), u16(0), u16(0), u16(0),
    matrixIdentity(), u32(width << 16), u32(height << 16));
}

function mediaHeader(timescale, durationTicks) {
  return fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(durationTicks), u16(0x55c4), u16(0));
}

function handlerBox() {
  return fullBox('hdlr', 0, 0, u32(0), Buffer.from('vide', 'ascii'), Buffer.alloc(12),
    Buffer.from('VideoHandler\0', 'ascii'));
}

function sampleTable(chunkOffset, payloadLength) {
  // One avc1 sample entry describing a 320x240 stream; the decoder record carries the filler NAL units.
  // The entry is framed by box() itself: an ISO sample entry carries its own size and fourcc in its first
  // eight bytes, and the stsd table counts those eight bytes into each entry's size field. A hand-concatenated
  // entry without that header leaves every parser reading reserved zeros where the codec fourcc belongs.
  const avc1 = box('avc1',
    Buffer.alloc(6), u16(1), Buffer.alloc(16),
    u16(320), u16(240), u32(0x00480000), u32(0x00480000), u32(0),
    u16(1), compressorName(), u16(0x0018), u16(0xffff),
    avcDecoderRecord(),
  );
  const sampleDescription = fullBox('stsd', 0, 0, u32(1), avc1);
  // Uniform sizes, stated once: one sample covering the whole media payload, so no parser has to infer it.
  const sampleSizes = fullBox('stsz', 0, 0, u32(payloadLength), u32(1));
  const sampleTimes = fullBox('stts', 0, 0, u32(1), u32(1), u32(1000));
  const chunkOffsets = fullBox('stco', 0, 0, u32(1), u32(chunkOffset));
  return box('stbl', sampleDescription, sampleSizes, sampleTimes, chunkOffsets);
}

function vmhd() {
  return fullBox('vmhd', 0, 0x0001, u16(0), u16(0), u16(0), u16(0));
}

/**
 * Builds the container. The chunk-offset table needs the byte offset of the media payload, which depends on
 * the length of everything before it — but every box here has a fixed size regardless of the offset value,
 * so one dry run measures the prefix and the real table is rebuilt at the same length.
 */
function buildContainer(payloadLength) {
  const timescale = 1000;
  const durationTicks = timescale; // one second of nominal timeline
  const filler = deterministicFiller(payloadLength);
  const ftyp = box('ftyp', Buffer.from('isom', 'ascii'), u32(0x200),
    Buffer.from('isomiso2avc1mp41', 'ascii'));
  const trakShape = (chunkOffset, length) => box('trak', trackHeader(1, durationTicks, 320, 240),
    box('mdia', mediaHeader(timescale, durationTicks), handlerBox(),
      box('minf', vmhd(), sampleTable(chunkOffset, length))));
  const moovShape = (chunkOffset, length) => box('moov', movieHeader(durationTicks, timescale), trakShape(chunkOffset, length));
  const dryMoov = moovShape(0, payloadLength);
  const payloadOffset = ftyp.length + dryMoov.length + 8; // +8 for the mdat header that precedes the payload
  return Buffer.concat([ftyp, moovShape(payloadOffset, payloadLength), box('mdat', filler)]);
}

/** Builds the whole container and writes it to `filePath`. Returns the number of bytes written. */
export function writeSampleMp4(filePath, { kb = 64 } = {}) {
  const container = buildContainer(Math.max(1, kb) * 1024);
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, container);
  return container.length;
}

/** Direct children of a box payload, as [type, offset, size] triples. */
function children(buf, start, end) {
  const list = [];
  let off = start;
  while (off + 8 <= end) {
    const size = buf.readUInt32BE(off);
    if (size < 8 || off + size > end) break;
    list.push([buf.toString('ascii', off + 4, off + 8), off, size]);
    off += size;
  }
  return list;
}

/** Payload slice of one box, past its eight-byte header. */
function payload(buf, off, size) {
  return buf.subarray(off + 8, off + size);
}

/** The first child of `type` inside [start, end), or null when absent. */
function child(buf, start, end, type) {
  return children(buf, start, end).find((entry) => entry[0] === type) || null;
}

/** Reads one sample table pair run and returns [count, delta] pairs. */
function timingPairs(p) {
  const count = p.readUInt32BE(4);
  const pairs = [];
  for (let index = 0; index < count; index++) {
    pairs.push([p.readUInt32BE(8 + index * 8), p.readUInt32BE(12 + index * 8)]);
  }
  return pairs;
}

/** Maps every sample index to the chunk that holds it, following the stsc run walk. */
function chunkMap(pStsc, chunkTotal) {
  const entryCount = pStsc.readUInt32BE(4);
  const chunks = [];
  for (let index = 0; index < entryCount; index++) {
    const base = 8 + index * 12;
    chunks.push({ first: pStsc.readUInt32BE(base), per: pStsc.readUInt32BE(base + 4) });
  }
  const map = [];
  for (let index = 0; index < chunks.length; index++) {
    const stop = index + 1 < chunks.length ? chunks[index + 1].first - 1 : chunkTotal - 1;
    for (let chunk = chunks[index].first - 1; chunk <= stop; chunk++) {
      for (let taken = 0; taken < chunks[index].per; taken++) {
        map.push(chunk);
      }
    }
  }
  return map;
}

/**
 * Transplants the real video payload of `sourcePath` into the canonical container shape. Only version-0 headers
 * and a single-video-track file are accepted; anything else throws so the caller falls back visibly instead of
 * writing a half-understood fixture. Returns the container bytes.
 */
export function graftContainer(sourcePath) {
  const buf = fs.readFileSync(sourcePath);
  // Children live in the payload, eight bytes past a box header; one wrapper keeps every lookup honest.
  const findIn = (holder, type) => children(buf, holder[1] + 8, holder[1] + holder[2]).find((entry) => entry[0] === type) || null;
  const moov = child(buf, 0, buf.length, 'moov');
  if (!moov) throw new Error('no moov box in ' + sourcePath);
  const trak = findIn(moov, 'trak');
  if (!trak) throw new Error('no trak box in ' + sourcePath);
  const tkhd = findIn(trak, 'tkhd');
  const mdia = findIn(trak, 'mdia');
  if (!tkhd || !mdia) throw new Error('trak lacks tkhd or mdia in ' + sourcePath);
  const tk = payload(buf, tkhd[1], tkhd[2]);
  if (tk[0] !== 0) throw new Error('tkhd version not supported');
  const width = tk.readUInt32BE(76) >>> 16;
  const height = tk.readUInt32BE(80) >>> 16;
  const mdhd = findIn(mdia, 'mdhd');
  const hdlr = findIn(mdia, 'hdlr');
  if (!mdhd || !hdlr) throw new Error('mdia lacks mdhd or hdlr in ' + sourcePath);
  const hd = payload(buf, hdlr[1], hdlr[2]);
  if (hd.toString('ascii', 8, 12) !== 'vide') throw new Error('first trak is not video in ' + sourcePath);
  const minf = findIn(mdia, 'minf');
  const stbl = findIn(minf, 'stbl');
  if (!minf || !stbl) throw new Error('minf lacks stbl in ' + sourcePath);
  const stsd = findIn(stbl, 'stsd');
  const stts = findIn(stbl, 'stts');
  const stsz = findIn(stbl, 'stsz');
  const stco = findIn(stbl, 'stco');
  const stsc = findIn(stbl, 'stsc');
  if (!stsd || !stts || !stsz || !stco || !stsc) throw new Error('stbl lacks a required table in ' + sourcePath);
  const sd = payload(buf, stsd[1], stsd[2]);
  const entrySize = sd.readUInt32BE(8);
  const entry = buf.subarray(stsd[1] + 8 + 8, stsd[1] + 8 + 8 + entrySize);
  if (entry.toString('ascii', 4, 8) !== 'avc1') throw new Error('sample entry is not avc1 in ' + sourcePath);
  const sp = payload(buf, stsz[1], stsz[2]);
  const uniform = sp.readUInt32BE(4);
  const sampleCount = sp.readUInt32BE(8);
  const sizes = [];
  for (let index = 0; index < sampleCount; index++) {
    sizes.push(uniform || sp.readUInt32BE(12 + index * 4));
  }
  const co = payload(buf, stco[1], stco[2]);
  const offsets = [];
  for (let index = 0; index < co.readUInt32BE(4); index++) offsets.push(co.readUInt32BE(8 + index * 4));
  const map = chunkMap(payload(buf, stsc[1], stsc[2]), offsets.length);
  if (map.length !== sampleCount) throw new Error('stsc does not cover every sample in ' + sourcePath);
  const chunkStart = offsets.slice();
  const pieces = [];
  for (let index = 0; index < sampleCount; index++) {
    const at = chunkStart[map[index]] ?? 0;
    pieces.push(buf.subarray(at, at + sizes[index]));
    chunkStart[map[index]] = at + sizes[index];
  }
  const pairs = timingPairs(payload(buf, stts[1], stts[2]));
  const timescale = payload(buf, mdhd[1], mdhd[2]).readUInt32BE(12);
  const ticks = pairs.reduce((sum, pair) => sum + pair[0] * pair[1], 0);
  const optional = ['stss', 'ctts']
    .map((type) => findIn(stbl, type))
    .filter(Boolean)
    .map(([type, off, size]) => box(type, payload(buf, off, size)));
  const filler = Buffer.concat(pieces);
  const ftyp = box('ftyp', Buffer.from('isom', 'ascii'), u32(0x200), Buffer.from('isomiso2avc1mp41', 'ascii'));
  const trakShape = (chunkOffset) => box('trak', trackHeader(1, ticks, width, height),
    box('mdia', mediaHeader(timescale, ticks), handlerBox(),
      box('minf', vmhd(), box('stbl',
        fullBox('stsd', 0, 0, u32(1), entry),
        fullBox('stsz', 0, 0, u32(0), u32(sampleCount), ...sizes.map(u32)),
        fullBox('stts', 0, 0, u32(pairs.length), ...pairs.flat().map(u32)),
        ...optional,
        fullBox('stsc', 0, 0, u32(1), u32(1), u32(sampleCount), u32(1)),
        fullBox('stco', 0, 0, u32(1), u32(chunkOffset))))));
  const moovShape = (chunkOffset) => box('moov', movieHeader(ticks, timescale), trakShape(chunkOffset));
  const dryMoov = moovShape(0);
  const payloadOffset = ftyp.length + dryMoov.length + 8;
  return Buffer.concat([ftyp, moovShape(payloadOffset), box('mdat', filler)]);
}

/** Grafts the real payload of `sourcePath` and writes it to `filePath`. Returns the number of bytes written. */
export function writeGraftedSampleMp4(sourcePath, filePath) {
  const container = graftContainer(sourcePath);
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, container);
  return container.length;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const readFlag = (name) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const out = readFlag('--out') || path.join('hub', 'media', 'sample.mp4');
  const from = readFlag('--from');
  if (from) {
    const written = writeGraftedSampleMp4(from, out);
    console.log('sample media grafted from ' + path.resolve(from) + ': ' + path.resolve(out) + ' (' + written + ' bytes)');
  } else {
    const kb = Number(readFlag('--kb') || 64);
    const written = writeSampleMp4(out, { kb });
    console.log('sample media written: ' + path.resolve(out) + ' (' + written + ' bytes)');
  }
}
