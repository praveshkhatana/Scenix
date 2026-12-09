'use strict';

const http = require('http');
const https = require('https');
const gateway = require('./gateway');
const readahead = require('./readahead');

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const SEEK = 0x4dbb;
const SEEK_ID = 0x53ab;
const SEEK_POSITION = 0x53ac;
const CLUSTER = 0x1f43b675;
const CUES = 0x1c53bb6b;
const HEAD_LIMIT = 128 * 1024;
const CUES_LIMIT = 2 * 1024 * 1024;
const CACHE_MS = 20000;
const headers = new WeakMap();
const verified = new Map();

function vint(bytes, at, limit, id) {
  const first = bytes[at];
  if (!first) return null;
  let width = 1;
  let marker = 0x80;
  while (!(first & marker)) { marker >>= 1; width++; }
  if (width > (id ? 4 : 8) || at + width > limit) return null;
  let value = id ? first : first & (marker - 1);
  let unknown = !id && value === marker - 1;
  for (let i = 1; i < width; i++) {
    value = value * 256 + bytes[at + i];
    unknown &&= bytes[at + i] === 0xff;
  }
  if (!unknown && !Number.isSafeInteger(value)) return null;
  return { value, width, unknown };
}

function element(bytes, at, limit = bytes.length) {
  const id = vint(bytes, at, limit, true);
  if (!id) return null;
  const size = vint(bytes, at + id.width, limit, false);
  if (!size) return null;
  const data = at + id.width + size.width;
  const end = size.unknown ? null : data + size.value;
  if (end !== null && !Number.isSafeInteger(end)) return null;
  return { id: id.value, data, end };
}

function integer(bytes, field) {
  if (field.end - field.data > 8) return null;
  let result = 0;
  for (let i = field.data; i < field.end; i++) result = result * 256 + bytes[i];
  return Number.isSafeInteger(result) ? result : null;
}

function children(bytes, parent) {
  const out = [];
  if (parent.end === null || parent.end > bytes.length) return out;
  for (let i = parent.data; i < parent.end;) {
    const child = element(bytes, i, parent.end);
    if (!child || child.end === null || child.end > parent.end) break;
    out.push(child);
    i = child.end;
  }
  return out;
}

// The SeekPosition is relative to the Segment payload (RFC 9559 §16). Media3 reads
// advertised Cues before its first cluster, including when they sit at the end of the file.
function advertisedCues(bytes) {
  const header = element(bytes, 0);
  if (!header || header.id !== EBML || header.end === null) return null;
  let segment;
  for (let i = header.end; i < bytes.length;) {
    const next = element(bytes, i);
    if (!next) return null;
    if (next.id === SEGMENT) { segment = next; break; }
    if (next.end === null) return null;
    i = next.end;
  }
  if (!segment) return null;
  const limit = Math.min(bytes.length, segment.end ?? bytes.length);
  for (let i = segment.data; i < limit;) {
    const field = element(bytes, i, limit);
    if (!field || field.id === CLUSTER || field.end === null || field.end > limit) return null;
    if (field.id === SEEK_HEAD) {
      for (const entry of children(bytes, field)) {
        if (entry.id !== SEEK) continue;
        const fields = children(bytes, entry);
        const type = fields.find(value => value.id === SEEK_ID);
        const position = fields.find(value => value.id === SEEK_POSITION);
        if (!type || !position || integer(bytes, type) !== CUES) continue;
        const relative = integer(bytes, position);
        const offset = relative === null ? null : segment.data + relative;
        if (offset !== null && Number.isSafeInteger(offset)) return offset;
      }
    }
    i = field.end;
  }
  return null;
}

function window(copy, from, max) {
  const parts = [];
  let at = from;
  for (let ch = copy.find(at); ch && at < from + max; ch = copy.find(at)) {
    const bytes = ch.buf.subarray(at - ch.start, from + max - ch.start);
    parts.push(bytes);
    at += bytes.length;
  }
  return parts.length <= 1 ? (parts[0] || Buffer.alloc(0)) : Buffer.concat(parts);
}

function pending(file) {
  if (!/\.(mkv|webm)$/i.test(String(file?.fileName || ''))) return null;
  const copy = readahead.get(file);
  if (!copy) return null;
  let header = headers.get(copy);
  if (copy.find(0)) {
    const available = Math.min(HEAD_LIMIT, copy.pos);
    if (!header || (header.offset === null && available > header.available)) {
      header = { available, offset: advertisedCues(window(copy, 0, HEAD_LIMIT)) };
      headers.set(copy, header);
    }
  }
  const offset = header?.offset ?? null;
  const size = Number(file.fileSize || copy.fileSize);
  if (offset === null || !Number.isSafeInteger(size) || offset >= size) return null;
  const indexed = element(window(copy, offset, 12), 0);
  // The cushion only appends contiguous bytes. Its base and position bound the available span.
  if (indexed?.id === CUES && indexed.end !== null && copy.base <= offset
    && copy.pos >= offset + indexed.end) return null;
  const key = gateway.engineGeneration() + ':' + file.hash + ':' + file.fileId;
  if ((verified.get(key) || 0) > Date.now()) return null;
  return { key, offset, size };
}

/** Prove the entire Cues element can be read from the engine without moving the Hub's buffer. */
function verify(file, cue, deadline) {
  const timeout = deadline - Date.now();
  if (timeout <= 0) return Promise.resolve(false);
  let url;
  try { url = new URL(gateway.enginePlayUrl(file.hash, file.fileId)); }
  catch { return Promise.resolve(false); }
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let done = false, count = 0, header = Buffer.alloc(0), required = null;
    const last = Math.min(cue.size - 1, cue.offset + CUES_LIMIT - 1);
    const finish = (ready) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ready) {
        verified.set(cue.key, Date.now() + CACHE_MS);
        if (verified.size > 256) verified.delete(verified.keys().next().value);
      }
      request.destroy();
      resolve(ready);
    };
    const timer = setTimeout(() => finish(false), timeout);
    const range = 'bytes=' + cue.offset + '-' + (last === cue.size - 1 ? '' : last);
    const request = transport.get(url, { agent: false, headers: { Range: range } }, (response) => {
      if (response.statusCode !== 206
        || !String(response.headers['content-range'] || '').startsWith('bytes ' + cue.offset + '-')) {
        finish(false);
        return;
      }
      response.on('data', (chunk) => {
        count += chunk.length;
        if (required === null) {
          header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)]);
          const index = element(header, 0);
          if (!index) { if (header.length >= 12) finish(false); return; }
          if (index.id !== CUES || index.end === null || index.end > last - cue.offset + 1) {
            finish(false);
            return;
          }
          required = index.end;
        }
        if (count >= required) finish(true);
      });
      response.on('end', () => finish(false));
      response.on('error', () => finish(false));
      response.on('close', () => finish(false));
    });
    request.on('error', () => finish(false));
  });
}

module.exports = { advertisedCues, pending, verify };
