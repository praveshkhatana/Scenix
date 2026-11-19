#!/usr/bin/env node
/*
 * The TV's own HTTP server answers on every interface on purpose (the phone-pairing QR hands a
 * phone `http://<this TV>:8787`), so the routes that RUN playback — start/switch, the local-file
 * and torrent servers, and the transcoder, which re-encodes whatever URL it is handed — must
 * answer this TV only, decided from the socket's real peer address and never from a header.
 *
 * This gate pins the wiring of core/LocalServerAccess: the gate object lists exactly the media
 * machinery, the socket handler feeds it the truth about the caller, LocalServer evaluates it
 * before anything else (including the paired-hub redirect, so a LAN caller cannot walk a
 * device-internal route out through the hub), and a JVM unit test holds the boundary contract.
 * A silent unwiring — the gate existing but no one calling it, or the socket address defaulting
 * to loopback for everyone — would put this TV's player, files and an arbitrary-URL ffmpeg proxy
 * back on the household's Wi-Fi with no pairing token required, which is exactly the failure the
 * audit's default-auth line was about.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(resolve(root, relative), 'utf8');
const requireMatch = (source, pattern, note) => {
  if (!pattern.test(source)) throw new Error(`local server default-auth: ${note}`);
};
const requireAbsent = (source, pattern, note) => {
  if (pattern.test(source)) throw new Error(`local server default-auth: ${note}`);
};

const access = read('app/src/main/java/com/scenix/tv/core/LocalServerAccess.kt');
const server = read('app/src/main/java/com/scenix/tv/core/LocalServer.kt');
const loopback = read('app/src/main/java/com/scenix/tv/core/LoopbackServer.kt');
const test = 'app/src/test/java/com/scenix/tv/core/LocalServerAccessTest.kt';

// The boundary itself: playback machinery, decided on the path alone.
requireMatch(access, /path == "\/app\/v1\/play" \|\| path == "\/app\/v1\/switch" -> true/,
  'play/switch must be device-internal');
requireMatch(access, /path\.startsWith\("\/app\/v1\/transcode\/"\) -> true/,
  'the transcoder (an arbitrary-URL proxy) must be device-internal');
requireMatch(access, /path\.startsWith\("\/app\/v1\/local\/"\) \|\| path\.startsWith\("\/app\/v1\/torrent\/"\) -> true/,
  'the local-file and torrent servers must be device-internal');
requireMatch(access, /fun gate\(fromLoopback: Boolean, method: String, path: String\)/,
  'the gate must decide from the caller class, the method and the path');
requireAbsent(access, /"x-scenix-|headers\[|authorization/i,
  'the verdict must never depend on a header a caller can forge');

// The wiring: the socket's real peer address feeds the gate before anything else runs.
requireMatch(loopback, /val fromLoopback = s\.inetAddress\?\.isLoopbackAddress \?: false/,
  'LoopbackServer must read the socket peer address per request');
requireMatch(loopback, /Res\(\s*s\.getOutputStream\(\),\s*headers,\s*fromLoopback/,
  'the peer address must reach the route through Res');
requireMatch(server, /if \(LocalServerAccess\.gate\(res\.fromLoopback, method, path\) == LocalServerAccess\.Verdict\.DEVICE_ONLY\)/,
  'LocalServer must evaluate the gate on every request');
// Before the paired-hub redirect, so a LAN caller cannot walk a device-internal route out
// through the hub by having this server forward it.
const gateAt = server.indexOf('LocalServerAccess.gate(res.fromLoopback');
const redirectAt = server.indexOf('val upstream = pairedHub');
if (gateAt < 0 || redirectAt < 0 || gateAt > redirectAt) {
  throw new Error('local server default-auth: the device-internal gate must run before the paired-hub redirect');
}
requireMatch(server, /\.put\("deviceOnly", true\)/,
  'the refusal must be explicit and machine-readable');

// The contract test exists and holds the boundary (the file is Kotlin, JVM-runnable in CI).
if (!existsSync(resolve(root, test))) {
  throw new Error('local server default-auth: LocalServerAccessTest.kt must pin the boundary');
}
const testSource = read(test);
requireMatch(testSource, /playback machinery is refused from the LAN/,
  'the unit test must refuse the media machinery from the LAN');
requireMatch(testSource, /the pairing surface stays open from the LAN/,
  'the unit test must keep the pairing surface open from the LAN');
requireMatch(testSource, /loopback caller is always allowed/,
  'the unit test must keep this TV itself unaffected');
requireMatch(testSource, /query strings do not smuggle an internal path/,
  'the unit test must refuse a smuggled internal path');

process.stdout.write('LOCAL SERVER DEFAULT-AUTH GATE OK\n');
