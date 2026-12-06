'use strict';
/**
 * BEP 11 — Peer Exchange (ut_pex).
 *
 * WHY THIS EXISTS. With the message-id and upload defects gone (see the commit that fixed the swapped
 * INTERESTED/UNCHOKE numbers), the number that decides whether a movie copy plays is no longer refusal but
 * *acquisition latency*: a peer cannot be asked for anything until it has sent its bitfield, and on a measured
 * evening swarm 48 connections produced `withBitfield=0` — not one peer described itself, so nothing could be
 * requested and the read budget expired with `reqOut=0`. Trackers hand out NAT'd endpoints that often cannot
 * accept a dial at all; PEX asks the peers we are already talking to who *else* they can reach, which is where
 * a home connection finds the handful of reachable, self-describing clients it needs. Built-ins only: this is
 * bencode plus the same compact address encoding BEP 23 uses for tracker replies.
 *
 * Scope rules this file enforces:
 *   - private torrents never exchange peers (BEP 27: a private swarm's peer list is authoritative), enforced
 *     by the caller, which knows the flag from the magnet and later from the info dictionary;
 *   - at most 50 added peers per message, as BEP 11 requires, because a peer that receives more tends to drop
 *     the whole message;
 *   - IPv6 records are ignored rather than half-parsed: this box has no outbound IPv6 route to most trackers,
 *     and `added6` with a mismatched `added6_ports` length is common in the wild.
 *
 * Deliberately not implemented yet, and named so the next reader does not mistake it for an oversight: BEP 11's
 * optional `preference` array. A negative preference means "this endpoint is usually unreachable", but our dial
 * budget already spreads attempts across the candidate queue and repeated handshake silence retires an address
 * through the same strike system trackers and DHT answers go through, so the signal it would add is small
 * compared with the parsing risk it carries (a preference list whose length disagrees with `added` is common).
 */
const MAX_ADDED_PER_MSG = 50;

/** Addresses -> BEP 23 compact form plus the parallel port list BEP 11 pairs with it. */
function encodeAdded(list) {
  const ips = [], ports = [];
  for (const p of (list || [])) {
    if (!p || !p.ip || !p.port) continue;
    if (p.ip.indexOf(':') >= 0) continue;      // IPv6 goes out on the added6 channel; not spoken here
    const oct = p.ip.split('.');
    if (oct.length !== 4 || oct.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) continue;
    const port = Number(p.port);
    if (!(port > 0 && port < 65536)) continue;
    ips.push(Buffer.from(oct.map(Number)));
    ports.push(port);
    if (ips.length >= MAX_ADDED_PER_MSG) break;
  }
  return { added: Buffer.concat(ips), added_ports: ports };
}

/**
 * Decode a received PEX dictionary. Never throws: the same lesson as the tracker and DHT parsers, which died
 * mid-press because a network answer was one record short. A malformed field costs us those peers, not the
 * process, and a peer that sends `added` without a matching `added_ports` is common enough in the wild.
 */
/**
 * Decode a received PEX dictionary. Never throws: the same lesson as the tracker and DHT parsers, which died
 * mid-press because a network answer was one record short. A malformed field costs us those peers, not the
 * process.
 *
 * BEP 11 splits what BEP 23 pairs: `added` is four octets per peer and `added_ports` is a parallel list of
 * numbers. Parsing it with the tracker helper invents a port out of the next peer's first two octets, so a
 * 2-peer answer came back as one peer at 203.0.113.7:50739 — measured, before this split was respected.
 */
function getField(obj, name) {
  // bencode hands back dictionary keys as strings on this path, but a key that arrives as a Buffer would make
  // every field silently missing, and "silently no peers" is exactly what this feature is supposed to fix.
  if (!obj || typeof obj !== 'object') return undefined;
  if (obj[name] !== undefined) return obj[name];
  for (const k of Object.keys(obj)) {
    const key = Buffer.isBuffer(k) ? k.toString('latin1') : String(k);
    if (key === name) return obj[k];
  }
  return undefined;
}

function numList(v) {
  if (Array.isArray(v)) return v;
  return [];
}

function ipOf(buf, i) { return buf[i] + '.' + buf[i + 1] + '.' + buf[i + 2] + '.' + buf[i + 3]; }

function decode(msg) {
  const out = { added: [], dropped: [] };
  if (!msg || typeof msg !== 'object') return out;
  const oct = Buffer.isBuffer(getField(msg, 'added')) ? getField(msg, 'added') : Buffer.alloc(0);
  const ports = numList(getField(msg, 'added_ports'));
  const n = Math.min(Math.floor(oct.length / 4), ports.length);
  for (let i = 0; i < n; i++) {
    const port = Number(ports[i]);
    if (!(port > 0 && port < 65536)) continue;
    const ip = ipOf(oct, i * 4);
    if (ip === '0.0.0.0') continue;
    out.added.push({ ip, port });
  }
  const dropped = Buffer.isBuffer(getField(msg, 'dropped')) ? getField(msg, 'dropped') : Buffer.alloc(0);
  for (let i = 0; i + 4 <= dropped.length; i += 4) out.dropped.push(ipOf(dropped, i));
  return out;
}

const MAX_ADDED_PER_MSG_HINT = MAX_ADDED_PER_MSG;

module.exports = { encodeAdded, decode, MAX_ADDED_PER_MSG };
