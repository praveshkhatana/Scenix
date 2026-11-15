'use strict';
/*
 * engines/builtin/magnet.js — parse what an addon actually hands us.
 *
 * Why this exists: the hub's torrent sources come from addons (torrentio and friends) as magnet URIs,
 * and a magnet is the only thing that tells us how to find the swarm before any metadata exists. It is
 * also the most malformed string in the whole product: percent-encoded trackers, `&tr=` repeated with a
 * mix of udp:// http:// https:// and (on some indexers) IPv6 literals in brackets, base32 hashes as
 * well as hex, display names containing spaces and ampersands, and trackers pointing at dead hosts.
 * A magnet that cannot be read must fail *that copy* with a legible reason and leave the process alone,
 * so parsing is strict about the hash and forgiving about everything else.
 *
 * The bare-hash case matters as much as the magnet case: core/gateway.js passes `link = hash` when an
 * addon carries only `infoHash`, and TorrServer resolves those over the DHT. That is exactly what this
 * engine does with `out.bare`, and it is why ENGINE_DHT defaults to on.
 */

/** Decode one percent-encoded component. Some addons double-encode (%253A); decode once, don't loop. */
function pdec(s) {
  try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); }
}

/** RFC 4648 base32 without padding, for `xt=urn:btih32:` magnets from some indexers. */
function base32Decode(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, acc = 0; const bytes = [];
  for (const ch of String(s).toUpperCase()) {
    if (ch === '=') break;
    const v = alpha.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 0xff); }
  }
  return bytes.length ? Buffer.from(bytes) : null;
}

function dedupe(list) {
  const seen = new Set(); const out = [];
  for (const s of list) { const k = String(s).trim(); if (k && !seen.has(k)) { seen.add(k); out.push(k); } }
  return out;
}

/** Split a magnet into [key, rawValue] pairs without losing repeated keys (`&tr=` appears many times). */
function params(magnet) {
  const q = String(magnet).split('?').slice(1).join('?');
  const list = [];
  for (const part of q.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    if (i < 0) list.push([pdec(part), '']);
    else list.push([pdec(part.slice(0, i)), part.slice(i + 1)]);
  }
  return list;
}

function pdec(s) {
  try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); }
}

/**
 * Parse a magnet URI — or a bare 40-hex info hash, which is what core/gateway.js hands over when an
 * addon carries only `infoHash`.
 *
 * Returns { hash, dn, trackers, webseeds, peerHints, bare, exact, error }. On failure `hash` is null
 * and `error` says why in words the UI can show; nothing here throws, because one malformed magnet from
 * one addon must not take the process down.
 */
function parseMagnet(link) {
  const raw = String(link || '').trim();
  const out = { hash: null, dn: '', trackers: [], webseeds: [], peerHints: [], bare: false, exact: false, error: null };
  if (!raw) { out.error = 'empty link'; return out; }
  if (/^[0-9a-fA-F]{40}$/.test(raw)) {
    // A bare info hash carries no way to find peers, so it is a DHT lookup by definition.
    out.hash = raw.toLowerCase(); out.bare = true; return out;
  }
  if (!/^magnet:/i.test(raw)) {
    // Torrentio-style "file://…/x.torrent" or a .torrent URL: no swarm hints, but there may still be a
    // hash inside the string (core/gateway.js's own hashOf does the same extraction).
    const m = /btih:([0-9a-fA-F]{40})/.exec(raw) || /\b([0-9a-fA-F]{40})\b/.exec(raw);
    if (m) { out.hash = m[1].toLowerCase(); out.bare = true; out.url = raw; return out; }
    out.error = 'not a magnet URI and not a 40-character info hash';
    return out;
  }
  for (const [k, v] of params(raw)) {
    const val = pdec(v);
    if (k === 'xt') {
      // Only `urn:btih:` names a BitTorrent info hash. Inside it the value is either 40 hex characters
      // or 32 base32 ones, and indexers mix the two without saying which they used, so both are tried by
      // shape rather than by any declared marker.
      const m = /^urn:btih:(.+)$/i.exec(val);
      if (!m) continue;
      const h = m[1].split('/')[0].split('#')[0];
      if (/^[0-9a-fA-F]{40}$/.test(h)) out.hash = h.toLowerCase();
      else if (/^[0-9a-zA-Z]{32}$/.test(h)) {
        const b = base32Decode(h);
        if (b && b.length === 20) out.hash = b.toString('hex');
      }
    } else if (k === 'tr' && val) out.trackers.push(val);
    else if (k === 'ws' && val) out.webseeds.push(val);
    // `x.pe` is the de-facto peer-hint parameter (Transmission, qBittorrent); `xs` is the older spelling
    // some indexers still emit. Both name a host to try before the swarm answers.
    else if ((k === 'x.pe' || k === 'xs') && val) out.peerHints.push(val);
    else if (k === 'dn' && !out.dn) out.dn = val;
    else if (k === 'exact') out.exact = /^(1|true)$/i.test(val);
  }
  out.trackers = dedupe(out.trackers);
  out.webseeds = dedupe(out.webseeds);
  out.peerHints = dedupe(out.peerHints);
  if (!out.hash) out.error = 'magnet carries no btih hash (or an encoding this engine does not read)';
  return out;
}

module.exports = { parseMagnet, base32Decode, pdec };
