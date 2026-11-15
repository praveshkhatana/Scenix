#!/usr/bin/env node
/*
 * A feature may go out of fashion with a pack. It may not go out of existence by a typo.
 *
 * The web client resolves every deciding fact on a title - the clip, the reaction, the cast line, the
 * score, the preview - through hub/web/js/features.js, where an absent key means "show it" and a value
 * that is neither on nor off warns and shows it anyway. That rule only holds if a pack cannot (a) name a
 * feature the client does not implement, or (b) write a value that means nothing. This check closes both
 * against theme-kit/schema/theme.schema.json and against every projection of every shipped pack, so CI
 * rejects an unknown or malformed opt-out while an absent one stays perfectly legal.
 *
 * The list itself is read out of the runtime module, not restated here: when a screen starts asking about
 * a new fact, the schema and the packs have to catch up, not the other way round.
 *
 *   node scripts/check-theme-features.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = path.join(ROOT, 'hub', 'web', 'js', 'features.js');
const SCHEMA = path.join(ROOT, 'theme-kit', 'schema', 'theme.schema.json');
const REGISTRY = path.join(ROOT, 'design-system', 'themes.json');
const TOKEN_DIR = path.join(ROOT, 'design-system', 'tokens', 'themes');
const ANDROID_ASSETS = path.join(ROOT, 'app', 'src', 'main', 'assets');
const WEB_ASSETS = path.join(ROOT, 'hub', 'web', 'assets');
const KIT_DIR = path.join(ROOT, 'theme-kit', 'themes');
const JS_DIR = path.join(ROOT, 'hub', 'web', 'js');

/* Values the runtime accepts as an explicit choice. Anything else is a typo, and a typo that silently
   hides a feature is exactly the bug this contract exists to stop. */
const ON_OFF = new Set([true, false, 'on', 'off']);
/* The two older switches features.js still honours so existing packs keep working. Their legal vocabulary
   lives here as well: an unknown `cards.railBadge` used to blank a badge with no explanation. */
const LEGACY = new Map([
  ['preview.enabled', new Set([true, false, 0, 1, 'on', 'off', 'none', 'trailer', 'preview'])],
  ['cards.railBadge', new Set(['both', 'rating', 'match', 'none'])],
]);

const failures = [];
function fail(message) {
  failures.push(message);
  console.error(`FAIL  ${message}`);
}

function rel(file) {
  return path.relative(ROOT, file);
}

/** The feature names the client itself asks about - the single source of truth. */
function runtimeFeatures() {
  const src = readFileSync(RUNTIME, 'utf8');
  const m = src.match(/export const FEATURES = \[([\s\S]*?)\]/);
  if (!m) fail(`${rel(RUNTIME)} must declare "export const FEATURES = [...]" for CI to verify`);
  const body = (m ? m[1] : '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const list = body
    .split(',')
    .map((t) => t.trim().replace(/^['"`]|['"`]$/g, ''))
    .filter((t) => /^[a-zA-Z][a-zA-Z0-9]*$/.test(t));
  if (!list.length) fail('no features found in the runtime registry');
  return list;
}

/** Every `feature('x')` call in the web client has to be a declared feature. */
function callSites(features) {
  const known = new Set(features);
  let files = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (!full.endsWith('.js')) continue;
      else {
        files++;
        const src = readFileSync(full, 'utf8');
        for (const m of src.matchAll(/\bfeature\(\s*['"]([a-zA-Z][a-zA-Z0-9]*)['"]/g)) {
          if (!known.has(m[1])) {
            fail(`${rel(full)} asks for feature "${m[1]}", which ${rel(RUNTIME)} does not declare`);
          }
        }
      }
    }
  };
  walk(JS_DIR);
  return files;
}

/** The schema must describe the same list, or an invalid pack passes CI and surprises a browser. */
function checkSchema(features) {
  const schema = JSON.parse(readFileSync(SCHEMA, 'utf8'));
  const tokens = ((schema.properties || {}).tokens || {}).properties || {};
  const ref = (tokens.features || {}).$ref;
  if (!ref) {
    fail(`${rel(SCHEMA)} declares no "tokens.features" group, so a pack cannot opt out in a checked way`);
    return;
  }
  const def = (schema.$defs || {})[ref.replace('#/$defs/', '')];
  if (!def) {
    fail(`${rel(SCHEMA)} points tokens.features at ${ref}, which is not defined`);
    return;
  }
  const allowed = new Set(((def.propertyNames || {}).enum || []));
  const want = new Set(features);
  for (const f of want) if (!allowed.has(f)) fail(`${rel(SCHEMA)} does not allow the feature "${f}" the client implements`);
  for (const f of allowed) if (!want.has(f)) fail(`${rel(SCHEMA)} allows "${f}", which no screen asks about`);
  const values = JSON.stringify(def.additionalProperties || {});
  for (const legal of ['true', 'false', '"on"', '"off"']) {
    if (!values.includes(legal)) fail(`${rel(SCHEMA)} does not accept ${legal} as a feature value`);
  }
  if ((tokens.features || {}).$ref && def.additionalProperties === undefined) {
    fail(`${rel(SCHEMA)} leaves the feature value type unchecked`);
  }
}

/** Validate one pack document. */
/* A pack document is either the design-system source (`tokens: { ... }`) or one of its compiled
   projections, where the same groups sit at the top level. Both are held to the same contract. */
function tokenView(doc) {
  if (!doc || typeof doc !== 'object') return {};
  if (doc.tokens && typeof doc.tokens === 'object') return doc.tokens;
  return doc;
}

function checkPackDoc(file, doc, features) {
  const tokens = tokenView(doc);
  const known = new Set(features);
  const feats = tokens.features;
  if (feats !== undefined) {
    if (typeof feats !== 'object' || feats === null || Array.isArray(feats)) {
      fail(`${rel(file)}: tokens.features must be an object of on/off switches`);
    } else {
      for (const [key, value] of Object.entries(feats)) {
        if (!known.has(key)) {
          fail(`${rel(file)}: tokens.features.${key} is not a feature any screen implements - `
            + 'a pack cannot hide something the client never drew');
        }
        if (!ON_OFF.has(typeof value === 'string' ? String(value).toLowerCase() : value)) {
          fail(`${rel(file)}: tokens.features.${key} = ${JSON.stringify(value)} is neither on nor off; `
            + 'the client would draw it anyway and log a warning');
        }
      }
    }
  }
  /* The older vocabulary, where it appears, is held to the same standard. */
  const legacyPaths = [];
  const previewOwner = (tokens.pack && tokens.pack.preview) ? tokens.pack.preview : (tokens.preview || null);
  if (previewOwner && previewOwner.enabled !== undefined) {
    legacyPaths.push(['preview.enabled', 'preview.enabled', previewOwner.enabled]);
  }
  const cardsOwner = tokens.cards || null;
  if (cardsOwner && cardsOwner.railBadge !== undefined) {
    legacyPaths.push(['cards.railBadge', 'cards.railBadge', cardsOwner.railBadge]);
  }
  for (const [contractKey, where, value] of legacyPaths) {
    const set = LEGACY.get(contractKey);
    if (!set) continue;
    const norm = typeof value === 'string' ? value.toLowerCase() : value;
    if (!set.has(norm) && !(typeof norm === 'string' && ON_OFF.has(norm))) {
      fail(`${rel(file)}: tokens.${where} = ${JSON.stringify(value)} is not a value this hub documents; `
        + 'it must be one the client can act on');
    }
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    fail(`${rel(file)}: ${e.message}`);
    return null;
  }
}

/** The three projections of one pack must carry the same opt-outs, or the browser and the TV disagree. */
function checkProjectionsAgree(entries) {
  for (const entry of entries) {
    const seen = new Map();
    for (const file of entry.files) {
      if (!existsSync(file)) continue;
      const doc = readJson(file);
      if (!doc) continue;
      checkPackDoc(file, doc, entry.features);
      const key = JSON.stringify(tokenView(doc).features || null);
      const first = seen.get('first');
      if (!first) seen.set('first', { file, key });
      else if (first.key !== key) {
        fail(`${rel(file)} and ${rel(first.file)} declare different features for pack ${entry.id}; `
          + 'the TV asset and the web copy are the same decision or a household sees two apps');
      }
    }
  }
}

function main() {
  const features = runtimeFeatures();
  const jsFiles = callSites(features);
  checkSchema(features);

  const registry = readJson(REGISTRY) || { themes: [] };
  const entries = (registry.themes || []).map((t) => ({
    id: t.id,
    features,
    files: [
      path.join(TOKEN_DIR, `${t.id}.json`),
      t.asset ? path.join(ANDROID_ASSETS, t.asset) : '',
      t.asset ? path.join(WEB_ASSETS, t.asset) : '',
    ].filter(Boolean),
  })).filter((e) => e.files.length);

  checkProjectionsAgree(entries);

  /* theme-kit packs are what a third-party author ships; they answer to the same contract. */
  let kitCount = 0;
  if (existsSync(KIT_DIR)) {
    for (const entry of readdirSync(KIT_DIR)) {
      if (!entry.endsWith('.json') || entry === 'index.json') continue;
      const full = path.join(KIT_DIR, entry);
      if (!statSync(full).isFile()) continue;
      kitCount++;
      const doc = readJson(full);
      if (doc) checkPackDoc(full, doc, features);
    }
  }

  if (failures.length) {
    console.log(`\n${failures.length} feature-contract problem${failures.length > 1 ? 's' : ''}. `
      + ' An absent opt-out means "show it" and is fine; an unknown name or value is not.');
    process.exit(1);
  }
  console.log(`feature contract holds: ${features.length} features across ${entries.length} curated `
    + `pack${entries.length > 1 ? 's' : ''} and ${kitCount} theme-kit pack(s); schema and runtime agree; `
    + `${jsFiles} web modules clean`);
}

main();
