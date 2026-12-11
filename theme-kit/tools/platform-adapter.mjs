#!/usr/bin/env node
/*
 * theme-kit/tools/platform-adapter.mjs — the Phase-1 platform adapter (zero dependencies).
 *
 * One theme pack feeds every surface. This module
 *   1. expands each pack's `basedOn` chain into a full token set,
 *   2. resolves the optional `platforms` dimension against the documented platform defaults
 *      in schema/platform-adapter.schema.json (an absent block inherits the default untouched),
 *   3. emits per-platform effective token maps and layout descriptors (`emit`), and
 *   4. runs the parity gate (`gate`): coverage, vocabularies, contradiction rules,
 *      shipped-asset token parity, and the web runtime's mirrored defaults.
 *
 * Usage:
 *   node theme-kit/tools/platform-adapter.mjs emit --platform tv [--out DIR]
 *   node theme-kit/tools/platform-adapter.mjs emit --platform web-desktop [--out DIR]
 *   node theme-kit/tools/platform-adapter.mjs emit --platform web-mobile [--out DIR]
 *   node theme-kit/tools/platform-adapter.mjs gate
 *
 * Exit codes: 0 ok, 1 violations found, 2 usage or IO error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.resolve(HERE, '..');
const ROOT = path.resolve(KIT, '..');

const CONTRACT_FILE = path.join(KIT, 'schema', 'platform-adapter.schema.json');
const INDEX_FILE = path.join(KIT, 'themes', 'index.json');
const PACKS_DIR = path.join(KIT, 'themes');
const COMPONENTS_INDEX = path.join(KIT, 'components', 'index.json');
const REGISTRY_FILE = path.join(ROOT, 'design-system', 'themes.json');
const ASSETS_DIR = path.join(ROOT, 'app', 'src', 'main', 'assets');
const WEB_THEME_JS = path.join(ROOT, 'hub', 'web', 'js', 'theme.js');

/* Group names differ between the portable pack and the shipped asset; one map keeps both honest. */
const GROUP_TO_ASSET = {
  color: 'colors', space: 'spacing', radius: 'radii', type: 'type',
  focus: 'focus', anim: 'anim', player: 'player', pack: 'pack', features: 'features',
};
/* The seven groups the portable pack and the shipped asset must agree on. `pack` is structural
 * (home-layout knobs) and is already guarded by the registry and renderer gates, so it stays
 * advisory here rather than failing the build on a documented divergence. */
const PARITY_GROUPS = ['color', 'space', 'radius', 'type', 'focus', 'anim', 'player'];

const BEHAVIOUR_KEYS = ['interaction', 'nav', 'density'];
const OVERRIDE_FIELDS = ['interaction', 'nav', 'density', 'layout', 'tokens'];
const LAYOUT_OVERRIDE_FIELDS = ['nav', 'structure'];

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = clone(value[key]);
    return out;
  }
  return value;
}

/* Deep-merge `over` onto `base`: objects merge per key, arrays and scalars replace outright.
 * This mirrors how a portable pack overrides its parent (the same shape Theme.kt resolves for
 * an installed reskin) and keeps inheritance deterministic for the parity diff. */
function deepMerge(base, over) {
  if (!isPlainObject(base)) return clone(over);
  if (!isPlainObject(over)) return clone(base);
  const out = clone(base);
  for (const [key, value] of Object.entries(over)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : clone(value);
  }
  return out;
}

/* Deterministic serialization: every key sorted, so before/after diffs mean something. */
export function stableStringify(value) {
  return JSON.stringify(sortDeep(value), null, 2) + '\n';
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}

export function loadContract() {
  const contract = readJson(CONTRACT_FILE);
  for (const field of ['platforms', 'vocabularies', 'targetPlatforms', 'defaults', 'contradictions']) {
    if (!contract[field]) throw new Error(`platform-adapter contract is missing "${field}"`);
  }
  return contract;
}

/* Every pack file under theme-kit/themes, indexed or not. An unindexed pack is still compiled and
 * reported as an advisory, so a forgotten index entry surfaces without blocking the wave. */
export function loadPackFiles() {
  const index = fs.existsSync(INDEX_FILE) ? readJson(INDEX_FILE) : { themes: [] };
  const listed = Array.isArray(index.themes) ? index.themes.slice() : [];
  const onDisk = fs.readdirSync(PACKS_DIR)
    .filter((name) => name.endsWith('.json') && name !== 'index.json')
    .sort();
  const unlisted = onDisk.filter((name) => !listed.includes(name));
  return { listed, unlisted, all: [...new Set([...listed, ...unlisted])] };
}

export function loadPacks() {
  const { all } = loadPackFiles();
  return all.map((file) => ({ file, pack: readJson(path.join(PACKS_DIR, file)) }));
}

/* Expand the basedOn chain: ancestors first, the pack last; later groups win per key. */
export function expandPack(pack, byId) {
  const chain = [];
  const seen = new Set();
  let node = pack;
  for (;;) {
    if (seen.has(node.id)) throw new Error(`${node.id}: basedOn cycle at "${node.id}"`);
    seen.add(node.id);
    chain.push(node);
    if (!node.basedOn) break;
    const parent = byId.get(node.basedOn);
    if (!parent) throw new Error(`${node.id}: basedOn "${node.basedOn}" not found in theme-kit`);
    node = parent;
  }
  let tokens = {};
  for (const ancestor of chain.slice().reverse()) {
    tokens = deepMerge(tokens, isPlainObject(ancestor.tokens) ? ancestor.tokens : {});
  }
  return { id: pack.id, tokens, chain: chain.map((item) => item.id).reverse() };
}

/*
 * Effective per-platform configuration: the documented default for that platform, refined by the
 * pack's optional `platforms` block. An absent block inherits the default untouched; a partial
 * block fills only the fields it names. `source` is provenance for reports, never emitted into
 * the effective map, so the parity diff stays about values.
 */
export function resolvePlatformConfigs(pack, contract) {
  const declared = isPlainObject(pack.platforms) ? pack.platforms : {};
  const configs = {};
  for (const platform of contract.platforms) {
    const base = isPlainObject(contract.defaults[platform]) ? contract.defaults[platform] : {};
    const over = isPlainObject(declared[platform]) ? declared[platform] : null;
    const config = {
      platform,
      interaction: base.interaction,
      nav: base.nav,
      density: base.density,
      layout: over && isPlainObject(over.layout) ? clone(over.layout) : null,
      tokens: over && isPlainObject(over.tokens) ? clone(over.tokens) : null,
      source: over ? 'declared' : 'default',
    };
    if (over) {
      for (const key of BEHAVIOUR_KEYS) {
        if (typeof over[key] === 'string' && over[key]) config[key] = over[key];
      }
    }
    configs[platform] = config;
  }
  return configs;
}

function knownComponentIds(contract) {
  const ids = new Set(Array.isArray(contract.exampleComponentIds) ? contract.exampleComponentIds : []);
  if (fs.existsSync(COMPONENTS_INDEX)) {
    const index = readJson(COMPONENTS_INDEX);
    for (const name of Array.isArray(index.components) ? index.components : []) {
      ids.add(String(name).replace(/\.json$/, ''));
    }
  }
  return ids;
}

function checkStructure(node, contract, knownIds, prefix, issues) {
  if (!isPlainObject(node)) {
    issues.push(`${prefix}: composition node must be an object`);
    return;
  }
  if (node.type !== undefined && !contract.vocabularies.nodeTypes.includes(node.type)) {
    issues.push(`${prefix}: unknown node type "${node.type}"`);
  }
  if (node.component !== undefined) {
    if (typeof node.component !== 'string' || !node.component) {
      issues.push(`${prefix}: component must be a non-empty string`);
    } else if (!knownIds.has(node.component)) {
      issues.push(`${prefix}: unknown component "${node.component}"`);
    }
  }
  if (node.safe !== undefined && !contract.vocabularies.safeZones.includes(node.safe)) {
    issues.push(`${prefix}: unknown safe zone "${node.safe}"`);
  }
  if (Array.isArray(node.children)) {
    node.children.forEach((child, i) => {
      checkStructure(child, contract, knownIds, `${prefix}/children[${i}]`, issues);
    });
  }
}

/* Validate one pack against the adapter contract; returns a list of failure strings. */
export function validatePack(pack, expanded, contract, knownIds) {
  const issues = [];
  const at = (message) => issues.push(`${pack.id || '?'}: ${message}`);
  if (typeof pack.id !== 'string' || !pack.id) at('missing id');
  if (typeof pack.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pack.version)) at('version must be semver');
  if (!Array.isArray(pack.targets) || !pack.targets.length) at('targets must be a non-empty array');
  for (const target of Array.isArray(pack.targets) ? pack.targets : []) {
    if (!(target in contract.targetPlatforms)) at(`unknown target "${target}"`);
  }
  if (!isPlainObject(pack.tokens)) {
    at('tokens must be an object');
    return issues;
  }
  for (const group of ['color', 'space', 'radius', 'type']) {
    if (!isPlainObject(pack.tokens[group])) at(`tokens.${group} is required`);
  }

  const implied = new Set();
  for (const target of Array.isArray(pack.targets) ? pack.targets : []) {
    for (const platform of contract.targetPlatforms[target] || []) implied.add(platform);
  }

  if (pack.platforms !== undefined) {
    if (!isPlainObject(pack.platforms)) {
      at('platforms must be an object keyed by platform id');
    } else {
      for (const [platform, block] of Object.entries(pack.platforms)) {
        if (!contract.platforms.includes(platform)) {
          at(`platforms.${platform}: unknown platform (known: ${contract.platforms.join(', ')})`);
          continue;
        }
        if (!implied.has(platform)) {
          at(`platforms.${platform}: declared but no target implies it (targets: ${(pack.targets || []).join(', ')})`);
          continue;
        }
        if (!isPlainObject(block)) {
          at(`platforms.${platform}: must be an object`);
          continue;
        }
        for (const key of Object.keys(block)) {
          if (!OVERRIDE_FIELDS.includes(key)) {
            at(`platforms.${platform}.${key}: unknown field (allowed: ${OVERRIDE_FIELDS.join(', ')})`);
          }
        }
        for (const key of BEHAVIOUR_KEYS) {
          const value = block[key];
          if (value !== undefined && !contract.vocabularies[key].includes(value)) {
            at(`platforms.${platform}.${key}: "${value}" is not one of ${contract.vocabularies[key].join(', ')}`);
          }
        }
        if (block.layout !== undefined) {
          if (!isPlainObject(block.layout)) {
            at(`platforms.${platform}.layout: must be an object keyed by template`);
          } else {
            for (const [template, override] of Object.entries(block.layout)) {
              if (!contract.layoutTemplates.includes(template)) {
                at(`platforms.${platform}.layout.${template}: unknown template (known: ${contract.layoutTemplates.join(', ')})`);
                continue;
              }
              if (!isPlainObject(override)) {
                at(`platforms.${platform}.layout.${template}: must be an object`);
                continue;
              }
              for (const key of Object.keys(override)) {
                if (!LAYOUT_OVERRIDE_FIELDS.includes(key)) {
                  at(`platforms.${platform}.layout.${template}.${key}: unknown field (allowed: ${LAYOUT_OVERRIDE_FIELDS.join(', ')})`);
                }
              }
              if (override.nav !== undefined && !contract.vocabularies.nav.includes(override.nav)) {
                at(`platforms.${platform}.layout.${template}.nav: "${override.nav}" is not one of ${contract.vocabularies.nav.join(', ')}`);
              }
              if (override.structure !== undefined) {
                checkStructure(override.structure, contract, knownIds,
                  `${pack.id}: platforms.${platform}.layout.${template}.structure`, issues);
              }
            }
          }
        }
        if (block.tokens !== undefined) {
          if (!isPlainObject(block.tokens)) {
            at(`platforms.${platform}.tokens: must be an object of token groups`);
          } else {
            for (const group of Object.keys(block.tokens)) {
              if (!(group in GROUP_TO_ASSET)) at(`platforms.${platform}.tokens.${group}: unknown token group`);
              else if (!isPlainObject(block.tokens[group])) at(`platforms.${platform}.tokens.${group}: must be an object`);
            }
          }
        }
      }
    }
  }

  /* Contradiction rules run on the resolved configuration, so defaults and declared overrides
   * are judged by the same yardstick. */
  const configs = resolvePlatformConfigs(pack, contract);
  for (const platform of [...implied].sort()) {
    const config = configs[platform];
    for (const rule of contract.contradictions || []) {
      if (!isPlainObject(rule) || !isPlainObject(rule.match)) continue;
      const hit = Object.entries(rule.match).every(([key, value]) => config[key] === value);
      if (hit) at(`${platform}: contradictory combination "${rule.id}"${rule.why ? ` — ${rule.why}` : ''}`);
    }
    if (config.layout) {
      for (const [template, override] of Object.entries(config.layout)) {
        if (isPlainObject(override) && typeof override.nav === 'string' && config.nav && override.nav !== config.nav) {
          at(`${platform}: layout.${template}.nav "${override.nav}" disagrees with behaviour nav "${config.nav}"`);
        }
      }
    }
  }
  return issues;
}

/* Write one effective map per pack for one platform; deterministic filenames and content. */
export function emitPlatform(platform, outDir) {
  const contract = loadContract();
  if (!contract.platforms.includes(platform)) {
    throw new Error(`unknown platform "${platform}" (known: ${contract.platforms.join(', ')})`);
  }
  const entries = loadPacks();
  const byId = new Map(entries.map(({ pack }) => [pack.id, pack]));
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const { pack } of entries) {
    const expanded = expandPack(pack, byId);
    const config = resolvePlatformConfigs(pack, contract)[platform];
    const effective = {
      id: pack.id,
      platform,
      interaction: config.interaction,
      nav: config.nav,
      density: config.density,
      layout: config.layout,
      tokens: deepMerge(expanded.tokens, config.tokens || {}),
    };
    const name = `${String(pack.id).replace(/[^a-zA-Z0-9._-]/g, '_')}.${platform}.json`;
    fs.writeFileSync(path.join(outDir, name), stableStringify(effective));
    written.push(name);
  }
  return written;
}

export function runGate() {
  const failures = [];
  const advisories = [];
  const lines = [];
  const contract = loadContract();
  const knownIds = knownComponentIds(contract);
  const { unlisted } = loadPackFiles();
  const entries = loadPacks();
  const byId = new Map(entries.map(({ pack }) => [pack.id, pack]));

  for (const name of unlisted) {
    advisories.push(`${name} exists under theme-kit/themes but is not listed in themes/index.json`);
  }

  /* Coverage and contradiction gate over every pack. */
  for (const { file, pack } of entries) {
    let expanded;
    try {
      expanded = expandPack(pack, byId);
    } catch (error) {
      failures.push(`${pack.id || file}: ${error.message}`);
      continue;
    }
    const issues = validatePack(pack, expanded, contract, knownIds);
    for (const issue of issues) failures.push(issue);
    const configs = resolvePlatformConfigs(pack, contract);
    const implied = new Set();
    for (const target of Array.isArray(pack.targets) ? pack.targets : []) {
      for (const platform of contract.targetPlatforms[target] || []) implied.add(platform);
    }
    const summary = [...implied].sort().map((platform) => {
      const config = configs[platform];
      return `${platform}=${config.interaction}/${config.nav}/${config.density}`
        + (config.source === 'declared' ? ' (declared)' : ' (default)');
    }).join(' ');
    lines.push(`${issues.length ? 'FAIL' : 'ok  '} ${pack.id}: ${summary || 'no implied platforms'}`);
  }

  /* Shipped-asset token parity: the portable pack and the asset the television draws must agree. */
  if (!fs.existsSync(REGISTRY_FILE)) {
    failures.push('design-system/themes.json is missing');
  } else {
    const registry = readJson(REGISTRY_FILE);
    const rows = Array.isArray(registry.themes) ? registry.themes : [];
    const byKitId = new Map(entries.map(({ pack }) => [pack.id, pack]));
    let compared = 0;
    for (const row of rows) {
      const pack = byKitId.get(row.id);
      if (!pack) continue;
      const assetFile = path.join(ASSETS_DIR, String(row.asset || ''));
      if (!fs.existsSync(assetFile)) {
        failures.push(`${row.id}: registry asset "${row.asset}" is missing`);
        continue;
      }
      const asset = readJson(assetFile);
      for (const group of PARITY_GROUPS) {
        const kit = isPlainObject(pack.tokens) ? pack.tokens[group] : undefined;
        const shipped = asset[GROUP_TO_ASSET[group]];
        if (kit === undefined && shipped === undefined) continue;
        if (stableStringify(kit === undefined ? null : kit) !== stableStringify(shipped === undefined ? null : shipped)) {
          failures.push(`${row.id}: tokens.${group} drifted from shipped asset ${row.asset}`);
        } else {
          compared += 1;
        }
      }
    }
    lines.push(`ok   asset parity: ${compared} group comparisons across the registry`);
    const shippedIds = new Set(rows.map((row) => row.id));
    const kitIdsNotShipped = entries.map(({ pack }) => pack.id).filter((id) => !shippedIds.has(id));
    if (kitIdsNotShipped.length) {
      advisories.push(`portable kits without a shipped asset: ${kitIdsNotShipped.join(', ')}`);
    }
  }

  /* Single-source bridge: the web runtime must mirror the documented platform defaults. */
  if (!fs.existsSync(WEB_THEME_JS)) {
    failures.push('hub/web/js/theme.js is missing');
  } else {
    const source = fs.readFileSync(WEB_THEME_JS, 'utf8');
    const startMarker = '/* platform-defaults:start */';
    const endMarker = '/* platform-defaults:end */';
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker);
    if (start < 0 || end < 0 || end < start) {
      failures.push('hub/web/js/theme.js: platform-defaults marker block is missing');
    } else {
      const literal = source.slice(start + startMarker.length, end).trim();
      let mirrored = null;
      try {
        mirrored = JSON.parse(literal.replace(/^export\s+const\s+\w+\s*=\s*/, '').replace(/;\s*$/, ''));
      } catch (e) {
        failures.push('hub/web/js/theme.js: platform-defaults block is not parseable JSON');
      }
      if (mirrored) {
        for (const platform of ['web-desktop', 'web-mobile']) {
          const expected = contract.defaults[platform];
          const actual = mirrored[platform];
          if (!actual || stableStringify(actual) !== stableStringify(expected)) {
            failures.push(`hub/web/js/theme.js: defaults for ${platform} disagree with the adapter contract`);
          }
        }
        lines.push('ok   web runtime mirrors the adapter contract defaults');
      }
    }
  }

  return { failures, advisories, lines };
}

function main(argv) {
  const command = argv[0];
  if (command === 'emit') {
    let platform = '';
    let out = '';
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--platform') platform = argv[i + 1] || '';
      else if (argv[i] === '--out') out = argv[i + 1] || '';
    }
    if (!platform) throw new Error('emit needs --platform tv|web-desktop|web-mobile');
    const dir = out || path.join(KIT, 'build', `platforms-${platform}`);
    const written = emitPlatform(platform, dir);
    console.log(`emitted ${written.length} effective ${platform} maps into ${dir}`);
    return 0;
  }
  if (command === 'gate') {
    const { failures, advisories, lines } = runGate();
    for (const line of lines) console.log(line);
    if (advisories.length) {
      console.log(`\n${advisories.length} advisory note(s):`);
      for (const advisory of advisories) console.log(`NOTE  ${advisory}`);
    }
    if (failures.length) {
      console.error(`\n${failures.length} violation(s):`);
      for (const failure of failures) console.error(`FAIL  ${failure}`);
      return 1;
    }
    console.log('\nplatform adapter gate ok');
    return 0;
  }
  console.log('usage:\n'
    + '  node theme-kit/tools/platform-adapter.mjs emit --platform tv|web-desktop|web-mobile [--out DIR]\n'
    + '  node theme-kit/tools/platform-adapter.mjs gate');
  return command ? 2 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}