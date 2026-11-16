/**
 * scripts/tv-device.mjs — the preflight every tv* script owes its reader.
 *
 * A bench script that measures a television owes the person reading its output the difference between
 * "the screen did this" and "nothing happened, here is a report saying so". Before this existed, the
 * `tvsweep` family defaulted to a serial that was not attached (`emulator-5558`), swallowed adb's
 * stdout, and printed a complete table of `"unknown"` rows before exiting 0. That table read like a
 * measurement. It was a report about a television nobody had switched on — and the exit code said the
 * run had succeeded.
 *
 * So the rule is now the boring one: **if the device you are about to measure is not attached, there is
 * no measurement to report, and the run fails loudly while naming the serial it wanted.** A bench run
 * that reports success against no screen is worse than no bench run, because it is trusted.
 *
 * Two details worth keeping:
 *
 *  - The serial is checked by LISTING the devices, not by asking the device whether it is there. An
 *    `adb -s <serial> get-state` against a missing serial prints "unknown" to stderr and exits 0 on
 *    some adb versions, which is the same class of quiet failure this module exists to remove.
 *  - A serial that is attached but UNAUTHORISED (the common case: a TV that has never accepted this
 *    computer's key) is named as such, because "unauthorised" and "absent" need different fixes --
 *    one is a keypress on the television, the other is a cable.
 */
'use strict';
import { spawnSync } from 'node:child_process';

/**
 * Read the adb device list and report what is actually there.
 * @returns {{ attached: string[], states: Map<string,string> }}
 */
export function listDevices(adbBin = 'adb') {
  const r = spawnSync(adbBin, ['devices'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  const out = (r.stdout || '') + (r.stderr || '');
  const states = new Map();
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+(device|offline|unauthorized|bootloader|recovery|sideload|host|no permissions[^\s]*)\b/i.exec(line);
    if (m) states.set(m[1], m[2].toLowerCase());
  }
  return { attached: [...states.keys()], states };
}

/**
 * Fail the run when the serial it is about to measure is not a usable device.
 *
 * @param {string} serial the serial the script is pointed at
 * @param {object} opts
 * @param {string} [opts.adb] path to the adb binary
 * @param {string} [opts.who] the script's name, for the message
 * @param {boolean} [opts.allowUnauthorised] true when an unauthorised device may still be usable
 * @returns {boolean} true when the device is attached and usable
 */
export function requireDevice(serial, opts = {}) {
  const adbBin = opts.adb || process.env.ADB || 'adb';
  const who = opts.who || 'this script';
  const { attached, states } = listDevices(adbBin);
  const state = states.get(serial);
  if (state === 'device') return true;
  if (state === 'unauthorized' && opts.allowUnauthorised) return true;

  const known = attached.length
    ? attached.map((s) => `${s} (${states.get(s)})`).join(', ')
    : 'none';
  const why = state
    ? `attached but ${state}`
    : 'not attached';
  const fix = state === 'unauthorized'
    ? `accept this computer's debugging key on the television`
    : `Set DEV=<serial> to a device that is attached, or plug one in`;
  process.stderr.write(
    `\n${who}: the device this run would measure is ${why}.\n`
    + `  serial wanted: ${serial}\n`
    + `  adb sees:     ${known}\n`
    + `  Nothing was measured, so there is no report. ${fix}.\n\n`,
  );
  process.exit(2);
  return false; // unreachable; process.exit does not return
}
