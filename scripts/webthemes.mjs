#!/usr/bin/env node
/*
 * scripts/webthemes.mjs — one owner for the theme packs: the television's, copied to the web client.
 *
 * The web client must draw exactly what the television runs. The two clients used to carry their own copy
 * of every theme, and the copies drifted until the same pack name meant two different interfaces. One owner
 * fixes that: this script reads the television's theme catalog (`app/src/main/assets/themes.json`), copies
 * every pack it lists byte-for-byte into `hub/web/assets/`, and copies the catalog itself alongside them.
 * Each pack is parsed once before it is written, so a malformed television asset cannot slip into the web
 * bundle. Theme packs carry layout and performance policy as well as colors, so a browser-side overlay
 * would let the same named pack mean a different experience; copying the bytes keeps one definition.
 *
 *   node scripts/webthemes.mjs            copy every pack + the catalog into hub/web/assets
 *   node scripts/webthemes.mjs --check    exit 1 if the web assets have drifted from the television's
 *
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'app', 'src', 'main', 'assets');
const DEST = path.join(ROOT, 'hub', 'web', 'assets');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function build() {
  const catalog = readJson(path.join(SRC, 'themes.json'));
  const jobs = (catalog.themes || []).map((entry) => {
    const asset = path.basename(String(entry.asset));
    if (!asset.endsWith('.json') || asset !== String(entry.asset)) {
      throw new Error(`invalid theme asset: ${entry.asset}`);
    }
    const bytes = fs.readFileSync(path.join(SRC, asset));
    // Parse once so an accidentally malformed TV asset cannot be copied into the web bundle.
    JSON.parse(bytes.toString('utf8'));
    return { asset, bytes };
  });
  return { catalogBytes: fs.readFileSync(path.join(SRC, 'themes.json')), jobs };
}

function main() {
  const check = process.argv.includes('--check');
  const { catalogBytes, jobs } = build();
  const drift = [];
  fs.mkdirSync(DEST, { recursive: true });

  for (const { asset, bytes } of jobs) {
    const file = path.join(DEST, asset);
    const have = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (!have || !have.equals(bytes)) {
      drift.push(asset);
      if (!check) fs.writeFileSync(file, bytes);
    }
    // `theme.json` is the pack the web shell loads before the hub answers (TOKEN_PATH in
    // hub/web/js/theme.js), so copying it byte-for-byte is what keeps that first-paint fallback in sync.
  }
  const catalogFile = path.join(DEST, 'themes.json');
  const haveCatalog = fs.existsSync(catalogFile) ? fs.readFileSync(catalogFile) : null;
  if (!haveCatalog || !haveCatalog.equals(catalogBytes)) {
    drift.push('themes.json');
    if (!check) fs.writeFileSync(catalogFile, catalogBytes);
  }

  const names = jobs.map((j) => j.asset);
  if (check) {
    if (drift.length) {
      console.error(`web themes drifted from the TV's: ${drift.join(', ')}`);
      console.error('run: node scripts/webthemes.mjs');
      process.exit(1);
    }
    console.log(`web themes match the TV's: ${names.length} packs`);
    return;
  }
  console.log(`wrote ${names.length} packs to hub/web/assets: ${names.join(', ')}`);
  if (drift.length) console.log(`changed: ${drift.join(', ')}`);
}

main();
