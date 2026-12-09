'use strict';
/*
 * Browser Settings is a control centre, not a grab-bag of API buckets. Its rail is shaped by the
 * active theme pack, the household panels stay behind one Settings PIN, and every write goes through
 * the shared preference path. Keep that explicit without needing a browser fixture or a running Hub.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'hub', 'web', 'js', 'screens', 'settings.js'), 'utf8');

const between = (start, end, from = 0) => {
  const first = source.indexOf(start, from);
  assert.ok(first >= 0, `missing ${start}`);
  const last = source.indexOf(end, first);
  assert.ok(last >= 0, `missing ${end} after ${start}`);
  return source.slice(first, last);
};

// The rail is not a frozen list of buckets: the active theme pack names the sections, and the screen
// maps them onto one fixed set of builders. A pack can reorder or rename sections without forking it.
const rail = between('function availableSections()', 'function guardHousehold(');
assert.match(rail, /themeTemplates\.settings\.presentation\.sections\.map/,
  'the rail must come from the active theme pack, not a frozen list of buckets');
for (const id of ['personal', 'household', 'sources', 'hub', 'advanced']) {
  assert.ok(rail.includes(`${id}:`), `settings must keep the ${id} builder wired into the rail`);
}
assert.match(rail, /hub: \(parent\) => \{ if \(guardHousehold\(parent\)\) buildHub\(parent\); \}/,
  'Hub maintenance must stay behind the household gate');
assert.match(rail, /advanced: \(parent\) => \{\s*if \(!guardHousehold\(parent\)\) return;/,
  'Advanced must stay behind the household gate');

// The household gate is one row that creates or proves the Settings PIN before anything guarded opens.
const gate = between('function guardHousehold(parent)', 'function buildPersonal(parent)');
assert.match(gate, /profile\.kind !== 'adult' \|\| !caps\.settingsAdmin/,
  'household settings belong to an adult profile with settings rights');
assert.match(gate, /openRow\(panel, 'Open household settings'/,
  'the guarded panels must open behind a single Settings-PIN row');
assert.match(gate, /ensureSettingsAdmin\(ctx, currentLock, 'Enter the household Settings PIN'\)/,
  'opening the household must prove the Settings PIN before it reveals the panels');
assert.match(gate, /householdOpen = true;/,
  'proving the PIN unlocks the household for the rest of the visit');

// Personal is the safe, per-profile half: appearance, playback, and the people shortcuts the TV has.
const personal = between('function buildPersonal(parent)', 'function buildAppearance(parent)');
assert.match(personal, /buildAppearance\(parent\)/, 'Personal must carry Appearance');
assert.match(personal, /buildPlayback\(parent\)/, 'Personal must carry playback controls');
assert.match(personal, /group\('Profiles & kids'\)/, 'Personal must carry the people shortcuts');
assert.match(personal, /'People'/, 'Personal must offer the people shortcut the television carries');
assert.match(personal, /'Switch person'/, 'Personal must offer the switch-person shortcut');

// Appearance owns the theme picker and the interface-scale control, both through the shared write path.
const appearance = between('function buildAppearance(parent)', 'function buildAccess(');
assert.match(appearance, /group\('Appearance'/, 'theme selection belongs in Appearance');
assert.match(appearance, /openRow\(g, 'Theme'/, 'Appearance must carry the theme picker');
assert.match(appearance, /writePrefs\(\{ appearance: \{ theme: theme\.id \} \}\)/,
  'a theme change must write through the shared preference path');
assert.match(appearance, /refreshSharedTheme\(/,
  'a theme change must refresh the shared theme rather than reloading blind');
assert.match(appearance, /pickRow\(g, 'Interface size'[\s\S]*?\[1, 1\.15, 1\.3, 1\.5\]/,
  'Appearance must carry the same four interface-size steps the television offers');
assert.match(appearance, /writePrefs\(\{ appearance: \{ textScale: v \} \}\)/,
  'the interface-size control must write through the shared preference path');

// Household is the guarded home and live-television half, behind the same PIN gate.
const household = between('function buildHousehold(parent)', 'function buildDebrid(');
assert.match(household, /if \(!guardHousehold\(parent\)\) return;/,
  'Household must stay behind the household gate');
assert.match(household, /buildHome\(parent\)/,
  'Household must carry the shared home shelves the television exposes');
assert.match(household, /buildLive\(parent, true\)/,
  'Household must carry the live-television controls');

// Access is the household Settings lock itself, named as a security group, not a generic bucket.
const access = between('function buildAccess(parent)', 'function buildPlayback(');
assert.match(access, /group\('Security'/,
  'Access must name a security group holding the household Settings lock, not hide it in a generic bucket');
assert.match(access, /withSettingsAdmin\(ctx,[\s\S]*?saveSettingsLock\(/,
  'changing the lock must prove the Settings PIN through the shared admin path');

// Sources keeps every source flow and the owner packs, reaching Hub maintenance without diagnostics.
const sources = between('function buildSources(parent)', 'function buildHub(');
assert.match(sources, /buildAddons\(parent\)/,
  'curated, community, installed and manual source flows must stay in Sources');
assert.match(sources, /includeHub: false, includeSourcePacks: true, includeDiagnostics: false/,
  'owner-managed picture/audio packs must remain with sources, not Hub maintenance');

// Hub maintenance names the address that reaches it and never reintroduces the theme picker.
const hub = between('function buildHub(', 'function buildDiag(');
assert.doesNotMatch(hub, /group\('Theme'|themeChoices/,
  'This Hub must not reintroduce the theme picker');
assert.match(hub, /line\('Address'/,
  'This Hub must name the address that reaches it, as the television Hub connection row does');

// Every section carries the theme pack's blurb through the rail map, and the pane renders it as its
// one quiet introduction line; the sections stay oriented without turning the page into a document.
assert.match(source, /presentation\.sections\.map\(\(\{ id, label, blurb \}\) => \(\{\s*id, title: label, blurb, build: build\[id\],/,
  'the rail must carry each section blurb so the pane can introduce the section it shows');
assert.match(source, /if \(section\.blurb\) \{\s*node\.appendChild\(el\('p', \{ class: 'note sintro', text: section\.blurb \}\)\);\s*\}/,
  'the pane must render the section blurb as its one quiet introduction line, never a focus stop');

// The scale control drives the one factor every shell length derives from, or it is a second zoom.
const theme = fs.readFileSync(path.join(root, 'hub', 'web', 'js', 'theme.js'), 'utf8');
assert.match(theme, /TEXT_SCALE_STEPS = \[1, 1\.15, 1\.3, 1\.5\]/,
  'the browser must offer the four interface-size steps');
assert.match(theme, /const zoom = textScale\(\)[\s\S]*?Math\.min\(1\.2, fit\)\) \* zoom/,
  'the chosen interface size must multiply the one scale factor every shell length derives from');

// An async repaint keeps the chosen section by identity, and the accessible state follows the rail.
assert.match(source, /const previousSectionId = currentSectionId;[\s\S]*?findIndex\(\(section\) => section\.id === previousSectionId\)/,
  'an async repaint must retain the chosen section by identity, not a stale index');
assert.match(source, /setAttribute\('aria-selected', selected \? 'true' : 'false'\)/,
  'the accessible selected state must follow rail focus');

// Leaving Settings unregisters both the rail subscription and the Back-key handler together.
const dispose = between('root.__dispose = () => {', 'return root;');
assert.match(dispose, /railStrip\.dispose\(\)[\s\S]*?popHandler\(handler\);/,
  'leaving Settings must unregister both the rail listener and the Back-key handler');

console.log('WEB SETTINGS CONTROL-CENTRE STATIC CHECK OK');
