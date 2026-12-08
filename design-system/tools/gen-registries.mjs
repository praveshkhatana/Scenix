#!/usr/bin/env node
'use strict';
/*
 * design-system/tools/gen-registries.mjs — one curated registry, honest projections.
 *
 * design-system/themes.json decides WHAT ships: ids, names, versions, packs, layouts and targets are
 * curated by hand. Everything derived from those decisions is generated here, never hand-edited:
 *
 *   - every sha256 digest is recomputed from the asset bytes the TV actually ships, and written back
 *     into the curated registry so its digests cannot go stale;
 *   - app/src/main/assets/themes.json is the android-tv projection;
 *   - hub/web/assets/themes.json is the web projection.
 *
 * Both projections keep the same order, names and digests as the curated registry and carry the
 * `registry` pointer back to it, so a consumer can always trace a runtime manifest to its source.
 * An entry whose asset is missing, or whose asset declares a different id, stops generation: the
 * registry only advertises packs that really ship.
 *
 *   node design-system/tools/gen-registries.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESIGN_SYSTEM = path.join(HERE, '..');
const ROOT = path.join(DESIGN_SYSTEM, '..');
const REGISTRY_FILE = path.join(DESIGN_SYSTEM, 'themes.json');
const ANDROID_ASSETS = path.join(ROOT, 'app', 'src', 'main', 'assets');
const ANDROID_MANIFEST = path.join(ANDROID_ASSETS, 'themes.json');
const WEB_MANIFEST = path.join(ROOT, 'hub', 'web', 'assets', 'themes.json');
const TARGET_ANDROID = 'android-tv';
const TARGET_WEB = 'web';

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readRegistry() {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
  if (!Array.isArray(registry.themes) || !registry.themes.length) {
    throw new Error('design-system/themes.json must declare a non-empty themes array');
  }
  return registry;
}

function project(registry) {
  const seen = new Set();
  return registry.themes.map((entry) => {
    const id = String(entry?.id || '').trim();
    const asset = String(entry?.asset || '');
    if (!id) throw new Error('every theme entry needs an id');
    if (seen.has(id)) throw new Error(`duplicate theme id: ${id}`);
    seen.add(id);
    if (!asset.endsWith('.json') || asset !== path.basename(asset)) {
      throw new Error(`${id}: asset must be a bare .json file name, got "${asset}"`);
    }
    const file = path.join(ANDROID_ASSETS, asset);
    if (!fs.existsSync(file)) {
      throw new Error(`${id}: ships no asset ${asset} — drop it from the registry or materialise it`);
    }
    const bytes = fs.readFileSync(file);
    let declared;
    try {
      declared = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      throw new Error(`${id}: asset ${asset} is not valid JSON (${e.message})`);
    }
    if (String(declared.id || '') !== id) {
      throw new Error(`${id}: asset ${asset} declares id "${declared.id}" — canonicalise the id`);
    }
    // Spread keeps the curated key order; only the derived digest is replaced.
    return { ...entry, sha256: sha256(bytes) };
  });
}

function manifest(source, target) {
  return {
    version: source.version,
    registry: 'design-system/themes.json',
    themes: source.themes
      .filter((entry) => Array.isArray(entry.targets) && entry.targets.includes(target))
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        version: entry.version,
        asset: entry.asset,
        pack: entry.pack,
        layout: entry.layout,
        targets: entry.targets,
        sha256: entry.sha256,
      })),
  };
}

function write(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function main() {
  const registry = readRegistry();
  const projected = project(registry);
  // Rewrite the curated registry with fresh digests so the source never lies about what it ships.
  write(REGISTRY_FILE, { ...registry, themes: projected });
  const android = manifest({ ...registry, themes: projected }, TARGET_ANDROID);
  const web = manifest({ ...registry, themes: projected }, TARGET_WEB);
  write(ANDROID_MANIFEST, android);
  write(WEB_MANIFEST, web);
  console.log(`registries generated from design-system/themes.json`);
  console.log(`  curated: ${projected.length} themes`);
  console.log(`  android-tv projection: ${android.themes.length} themes -> ${path.relative(ROOT, ANDROID_MANIFEST)}`);
  console.log(`  web projection: ${web.themes.length} themes -> ${path.relative(ROOT, WEB_MANIFEST)}`);
}

try {
  main();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
