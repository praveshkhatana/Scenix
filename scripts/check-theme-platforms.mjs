#!/usr/bin/env node
/*
 * scripts/check-theme-platforms.mjs — CI entry for the platform adapter gate.
 *
 * Thin wrapper so the workflow mirrors the other theme gates; the logic lives in
 * theme-kit/tools/platform-adapter.mjs, the zero-dependency compiler and validator
 * that owns the platform dimension of every theme pack.
 */
import { runGate } from '../theme-kit/tools/platform-adapter.mjs';

const { failures, advisories, lines } = runGate();
for (const line of lines) console.log(line);
for (const advisory of advisories) console.log(`NOTE  ${advisory}`);
if (failures.length) {
  for (const failure of failures) console.error(`FAIL  ${failure}`);
  console.error(`platform adapter gate failed: ${failures.length} violation(s)`);
  process.exitCode = 1;
} else {
  console.log('platform adapter gate ok');
}