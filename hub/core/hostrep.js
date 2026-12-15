'use strict';
/*
 * core/hostrep.js — which hosts on this household's network actually deliver bytes.
 *
 * Tonight's pattern, measured: an addon's manifest answers in half a second while the file host behind
 * its stream links serves a byte-range request at tens of bytes per second. The addon looks healthy in
 * every dashboard; the film still stalls, because the seat was ranked on catalogue promises rather than
 * on what the wire proved last time. This module keeps, per ORIGIN, the only numbers that matter — how
 * many range reads came back real, at what rate — and lets the ranking weigh a crawling host down for
 * the length of an evening instead of rediscovering it from scratch on every press.
 *
 * Deliberately small: no persistence, no configuration surface, one window of memory. A reputation earned
 * tonight must not sentence a healthy host tomorrow morning, so everything ages out of a ten-minute window.
 */

const WINDOW_MS = Number(process.env.HOSTREP_WINDOW_MS || 10 * 60 * 1000);
// Under ~200 KB/s on settled range reads is a host making the viewer wait, not serving them. Both
// thresholds read from the environment so an operator can tune an evening instead of editing code.
const CRAWL_BPS = Number(process.env.HOSTREP_CRAWL_BPS || 200 * 1024);
const MIN_READS = Math.max(1, Number(process.env.HOSTREP_MIN_READS || 4));
const CRAWL_FAIL_SHARE = 2;

const stats = new Map();

/** Record one settled range read from one candidate. ok = real picture bytes came back. */
function record(origin, ev) {
  if (!origin || !ev) return;
  let row = stats.get(origin);
  if (!row) {
    row = { ok: 0, fail: 0, bytes: 0, ms: 0, lastAt: 0 };
    stats.set(origin, row);
  }
  if (ev.ok && Number(ev.bytes) > 0) {
    row.ok++;
    row.bytes += Number(ev.bytes);
    row.ms += Math.max(1, Number(ev.ms) || 1);
  } else {
    row.fail++;
  }
  row.lastAt = Date.now();
}

/**
 * The verdict the ranking may act on: null when the host has earned trust (or nothing is known yet),
 * otherwise the numbers that earned the downgrade. Unknown means trusted — absence of evidence is not
 * a sentence, or every cold evening would start by condemning every new source twice over.
 */
function coldFor(origin) {
  const row = origin && stats.get(origin);
  if (!row) return null;
  if (Date.now() - row.lastAt > WINDOW_MS) return null;
  const reads = row.ok + row.fail;
  if (reads < MIN_READS) return null;
  const bps = row.ms > 0 ? row.bytes / (row.ms / 1000) : 0;
  const failHeavy = row.fail >= 3 && row.fail >= row.ok * CRAWL_FAIL_SHARE;
  const crawlHeavy = reads >= MIN_READS && bps < CRAWL_BPS;
  if (!failHeavy && !crawlHeavy) return null;
  return { bps: Math.round(bps), fail: row.fail, ok: row.ok };
}

/** The whole ledger, for a diagnostic surface: what the hub currently believes about each host. */
function snapshot() {
  const now = Date.now();
  const out = [];
  for (const [origin, row] of stats) {
    const reads = row.ok + row.fail;
    const bps = row.ms > 0 ? row.bytes / (row.ms / 1000) : 0;
    out.push({
      origin,
      reads,
      ok: row.ok,
      fail: row.fail,
      kbps: Math.round(bps / 1024),
      ageSec: Math.round((now - row.lastAt) / 1000),
      cold: !!coldFor(origin),
    });
  }
  out.sort((a, b) => b.reads - a.reads);
  return out.slice(0, 24);
}

module.exports = { record, coldFor, snapshot };
