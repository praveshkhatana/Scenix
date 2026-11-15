'use strict';
/*
 * engines/builtin/util.js — environment knobs, ids and log lines shared by the whole engine.
 *
 * Why this exists: every number that decides how this engine behaves on a real swarm (connection caps,
 * speed caps, timeouts, cache size) has to be settable from the environment exactly the way the rest of
 * the hub is configured, and each one should appear as a named constant in the file that uses it rather
 * than as a fresh process.env read with its own default. This file reads those knobs safely: an empty or
 * mistyped value falls back to the default instead of poisoning the process with NaN, which for a
 * streaming engine means an unbounded buffer or a zero-length read window.
 *
 * Licensing note: nothing here, and nothing in this directory, imports a package. Node built-ins only,
 * so the MIT licence of the hub still covers all of it. See docs/plans/builtin-engine.md.
 */

const crypto = require('crypto');
const os = require('os');

/** Read one numeric knob. Empty, NaN and out-of-range values are treated as "not set". */
function num(name, def, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  if (!Number.isFinite(v)) return def;
  if (min !== undefined && v < min) return min;
  if (max !== undefined && v > max) return max;
  return v;
}

/** Read one on/off knob: "", "1", "true", "yes", "on" are true; "0", "false", "no", "off" are false. */
function flag(name, def) {
  const raw = String(process.env[name] === undefined ? '' : process.env[name]).trim().toLowerCase();
  if (!raw) return def;
  if (/^(0|false|no|off|none|disable[d]?|0*)$/.test(raw)) return false;
  if (/^(1|true|yes|on|enable[d]?)$/.test(raw)) return true;
  return def;
}

/**
 * The prefix every engine line carries. Same shape as core/gateway.js ("ISO time then space-separated
 * fields") so that `grep 'PROXY TTFB' hub.log` still reads across both processes when the built-in
 * engine is running in its own terminal.
 */
function log(...a) { console.log(new Date().toISOString(), ...a); }

/**
 * Our peer id: `-SE0001-` plus twelve random bytes.
 *
 * The leading dash form (BEP 23 style) is what modern trackers and clients accept; a client id the
 * swarm does not recognise gets throttled by some servers, and an empty one is rejected outright.
 * "SE" is Scenix Engine. It is generated once per process because a peer id that changes between two
 * announces to the same tracker looks like two different clients, and the tracker's peer list is how
 * we meet our neighbours at all.
 */
const PEER_ID = Buffer.from('-SE0001-' + crypto.randomBytes(12).toString('hex').slice(0, 12), 'ascii');

/** Random token for DHT write queries / tracker `key`, stable per process. */
function randomToken(n) { return crypto.randomBytes(n || 8); }

/** Lower-case 40-hex from a 20-byte buffer, or null when the input is not a hash. */
function hex20(buf) { return buf && buf.length === 20 ? buf.toString('hex') : null; }

/** Parse a 40-hex string into its 20 bytes, or null. */
function unhex(s) {
  const t = String(s || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(t)) return null;
  return Buffer.from(t, 'hex');
}

/** A compact IPv4+port string for logs. */
function addr(ip, port) { return ip + ':' + port; }

/**
 * Non-blocking IPv4 address of this host, used as the `ip` we announce to trackers and DHT nodes.
 * Announcing 127.0.0.1 tells the swarm "I am unreachable", which is worse than saying nothing: the
 * peer never connects back and PEX keeps re-offering us. We pick the first non-internal IPv4 interface.
 */
function localAddress() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const it of (nets[n] || [])) {
      if (it && it.family === 'IPv4' && !it.internal) return it.address;
    }
  }
  return null;
}

module.exports = { num, flag, log, PEER_ID, randomToken, hex20, unhex, addr, localAddress };
