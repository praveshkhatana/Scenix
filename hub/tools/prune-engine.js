#!/usr/bin/env node
'use strict';
/*
 * hub/tools/prune-engine.js — delete torrents the engine has held longer than the prune window.
 *
 * Why this exists: every add the hub fires carries save_to_db, so the engine keeps every torrent it has
 * ever been asked for. Measured on the household hub: 942 entries, a 2.1 MB list answer, and past 8 s
 * under load — which is what the watchdog read as death and restarted on, over and over. The list grows
 * with the count and never shrinks on its own, so a timer that deletes by age is the only thing keeping
 * the question the engine answers quickly.
 *
 * Age comes from the engine's own `timestamp` on each entry. This fleet stamps in epoch seconds (values
 * near 1.8e9); anything above 1e12 is read as epoch milliseconds instead, so a build that changes the
 * unit ages the entry the same way. An entry with no readable timestamp is never deleted: the prune
 * answers "older than N hours", and a guess is not an answer. Age is the only criterion applied — a copy
 * the engine happens to still be feeding is reclaimed too, and the hub re-adds it on the next press,
 * which is the behaviour the engine was measured to survive.
 *
 * Env:
 *   TORR_URL     engine address (default http://127.0.0.1:8090)
 *   PRUNE_HOURS  age window in hours (default 24)
 *   PRUNE_DRY=1  report what would be deleted without deleting anything
 */
// Wired from cron every 30 minutes behind flock, appending to prune.log. The schedule, verbatim:
//
//   */30 * * * * flock -n /tmp/scenix-prune.lock ~/scenix/hub/tools/prune-engine.js >> ~/scenix/prune.log 2>&1

const http = require('http');
const https = require('https');
const { URL } = require('url');

const ENGINE = String(process.env.TORR_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const HOURS = Math.max(0, Number(process.env.PRUNE_HOURS || 24));
const DRY = process.env.PRUNE_DRY === '1';
// The list of 900-plus entries is the slowest question this engine has under load; the delete of one
// hash is a database row. Generous on the question, patient on the answer.
const LIST_TIMEOUT_MS = Number(process.env.PRUNE_LIST_TIMEOUT_MS || 20000);
const DELETE_TIMEOUT_MS = Number(process.env.PRUNE_DELETE_TIMEOUT_MS || 10000);

/** One request against the engine. Never throws: a dead engine is a fact, not an exception. */
function request(method, pathAndQuery, body, timeoutMs) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(ENGINE + pathAndQuery); } catch (e) { return resolve({ ok: false, error: 'bad TORR_URL: ' + e.message }); }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method, timeout: timeoutMs,
      headers: body ? { 'content-type': 'application/json' } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* the engine answers bodies that are not JSON */ }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, body: text.slice(0, 200) });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    if (body) req.write(body);
    req.end();
  });
}

/**
 * The entry's age in epoch milliseconds, or null when the entry does not say. Seconds and milliseconds
 * are told apart by magnitude, not by trusting a field name: a stamp past 1e12 cannot be seconds.
 */
function ageMs(entry) {
  const ts = Number(entry && entry.timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return ts > 1e12 ? ts : ts * 1000;
}

async function main() {
  // The dialect is discovered, not assumed: MatriX answers the list on POST /torrents and the current
  // release moved it to GET /api/torrents, answering 404 to the old route. The old route is asked first
  // because that is what this fleet runs; the fallback costs one 404 on any other fleet.
  const matrix = await request('POST', '/torrents', JSON.stringify({ action: 'list' }), LIST_TIMEOUT_MS);
  let dialect = 'matrix';
  let r = matrix;
  if (!matrix.ok || !matrix.json) {
    dialect = 'modern';
    r = await request('GET', '/api/torrents', null, LIST_TIMEOUT_MS);
  }
  if (!r.ok || !r.json) {
    console.error(new Date().toISOString(), 'PRUNE FAILED', 'engine=' + ENGINE,
      'matrix=' + (matrix.status || matrix.error || 'no-json'),
      'modern=' + (r.status || r.error || 'no-json'));
    process.exit(1);
  }
  const arr = (r.json && Array.isArray(r.json.torrents)) ? r.json.torrents
    : (Array.isArray(r.json) ? r.json : []);
  const cutoff = Date.now() - HOURS * 3600e3;

  // One delete at a time: the engine is shared with the hub's playback path, and a storm of deletes is
  // the same socket contention this file exists to end.
  let deleted = 0;
  let kept = 0;
  let unaged = 0;
  let failed = 0;
  for (const t of arr) {
    const hash = String((t && (t.hash || t.infoHash)) || '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash)) { unaged++; continue; }
    const at = ageMs(t);
    if (at === null) { unaged++; continue; }
    if (at >= cutoff) { kept++; continue; }
    if (DRY) { deleted++; continue; }
    // MatriX exposes no DELETE route at all — measured: DELETE /torrents/{hash} answers 404, and so does
    // DELETE /api/torrents/{hash}. Its own UI removes a torrent with POST {action:"rem"}; "drop" answers
    // 200 but leaves the entry in the list (it only frees what the engine holds in memory), so rem is the
    // verb that shrinks the list — measured taking one entry off 942. The current release is REST and
    // does answer DELETE /api/torrents/{hash}.
    const d = dialect === 'modern'
      ? await request('DELETE', '/api/torrents/' + hash, null, DELETE_TIMEOUT_MS)
      : await request('POST', '/torrents', JSON.stringify({ action: 'rem', hash }), DELETE_TIMEOUT_MS);
    if (d.ok) deleted++; else failed++;
  }
  console.log(new Date().toISOString(), 'PRUNE DONE', 'engine=' + ENGINE, 'api=' + dialect,
    'entries=' + arr.length, 'deleted=' + deleted + (DRY ? '(dry-run)' : ''),
    'kept=' + kept, 'unaged=' + unaged, 'failed=' + failed, 'olderThan=' + HOURS + 'h');
  process.exit(0);
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'PRUNE FAILED', e.message);
  process.exit(1);
});