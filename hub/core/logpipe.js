/*
 * hub/core/logpipe.js — the hub owns its log file and rotates it before it owns the viewer.
 *
 * Why this exists: hub.log reached 1.7 GB and 13.3 million lines on an evening of normal use, because
 * every diagnostic on this project starts with grepping that file and every "which absolute line was
 * that" computation had to subtract against a number that changed while we read it. A log nobody trims
 * eventually makes its own evidence unreadable, which is how the last TV-resume question took three
 * passes over the same window to answer.
 *
 * The shell redirect this replaces (`node index.js >> hub.log`) cannot rotate: the file descriptor
 * belongs to the shell, so renaming underneath it sends new lines into the renamed inode instead of a
 * fresh file. So the hub takes ownership: one append stream opened here, console.* patched to serialize
 * through util.format exactly the way it already printed, and a periodic size check that moves the full
 * file aside as hub.log.1 (one generation only) and opens a clean successor. Rotation events are logged
 * into the new file so the seam is always visible from inside the log itself.
 *
 * stdout stays attached for foreground runs; run-hub.sh now points its redirect at /dev/null so the
 * file is written exactly once. Fatal paths (uncaughtException, unhandledRejection) print through the
 * same console surface, so they land in the file too.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const util = require('util');

const DEFAULT_MAX_MB = 256;
const CHECK_MS = 60 * 1000;

/**
 * Install rotating file logging for this process.
 * @param {{file?: string, maxBytes?: number}} [opts] test seams; defaults come from the environment.
 * @returns {{rotateNow: () => boolean, close: () => void, bytes: () => number}}
 */
function installLogRotation(opts) {
  const o = opts || {};
  const file = String(o.file || process.env.HUB_LOG_FILE
    || path.resolve(__dirname, '..', '..', 'hub.log'));
  const maxBytes = Number(o.maxBytes || process.env.SCENIX_LOG_MAX_MB || DEFAULT_MAX_MB) * 1024 * 1024;
  if (!(maxBytes > 0)) return { rotateNow: () => false, close: () => {}, bytes: () => 0 };

  let fd = null;
  let bytes = 0;
  let rotating = false;
  try {
    fd = fs.openSync(file, 'a');
    bytes = fs.fstatSync(fd).size;
  } catch (e) {
    // Without a writable destination there is nothing to own: leave console alone entirely.
    console.error('LOGPIPE disabled, cannot open ' + file + ':', e.message);
    return { rotateNow: () => false, close: () => {}, bytes: () => 0 };
  }

  const writeLine = (...args) => {
    const buf = Buffer.from(util.format(...args) + '\n', 'utf8');
    try {
      fs.writeSync(fd, buf);
      bytes += buf.length;
    } catch (e) { /* a dead disk must not take the request loop with it */ }
    // A busy evening must not wait for the next minute boundary to hand the file over: cross the
    // cap mid-burst and the very next turn of the loop performs the move, guarded so one overshoot
    // cannot queue a pile of rotations.
    if (!rotating && bytes >= maxBytes) {
      rotating = true;
      setTimeout(() => { rotating = false; rotateNow(); }, 0);
    }
  };

  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const key of Object.keys(original)) {
    console[key] = (...args) => {
      original[key](...args);            // foreground terminals keep seeing everything live
      writeLine(util.format(...args));  // the file gets the identical rendering, serialized
    };
  }

  const rotateNow = () => {
    if (!fd) return false;
    try {
      fs.closeSync(fd);
    } catch (e) { /* already gone */ }
    try {
      fs.rmSync(file + '.1', { force: true });   // exactly one kept generation, never two
      fs.renameSync(file, file + '.1');
    } catch (e) {
      console.error('LOGPIPE rotation failed, continuing in place:', e.message);
      try { fd = fs.openSync(file, 'a'); bytes = fs.fstatSync(fd).size; } catch (e2) { fd = null; }
      return false;
    }
    try {
      fd = fs.openSync(file, 'a');
    } catch (e) {
      console.error('LOGPIPE cannot reopen after rotation:', e.message);
      return false;
    }
    bytes = 0;
    writeLine(new Date().toISOString(), 'LOG ROTATED previousMB=' + (bytesOf(file + '.1') / 1048576).toFixed(1));
    return true;
  };

  const bytesOf = (p) => { try { return fs.statSync(p).size; } catch (e) { return 0; } };

  writeLine(new Date().toISOString(), 'LOGPIPE installed file=' + file + ' startMB=' + (bytes / 1048576).toFixed(1));
  if (bytes >= maxBytes) rotateNow();   // an oversized legacy file rotates at boot, not halfway in

  const timer = setInterval(() => { if (bytes >= maxBytes) rotateNow(); }, CHECK_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();

  return {
    rotateNow,
    close: () => { clearInterval(timer); for (const k of Object.keys(original)) console[k] = original[k]; if (fd) { try { fs.closeSync(fd); } catch (e) {} fd = null; } },
    bytes: () => bytes,
  };
}

module.exports = { installLogRotation };