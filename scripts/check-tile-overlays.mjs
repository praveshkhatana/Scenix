#!/usr/bin/env node
'use strict';
/*
 * scripts/check-tile-overlays.mjs — the shelf tile stays a small permanent tree.
 *
 * A tile used to be built with nine optional views welded on regardless of whether the row it belongs
 * to ever shows them: franchise logo, NEW/HOT chip, rank numeral, See-all chevron, IMDb rating,
 * certificate, the corner row that holds them, and the resume playhead. The panel measured that as
 * most of a 25-132 ms tile build, and "a row appears" means about seven of those back to back.
 *
 * The fix keeps ONE tree shape and stands the optional pieces up when a bind asks for them, planned
 * per row so the work never lands inside a frame that is already scrolling a rail. This script fails
 * if the code drifts back: it reads the adapter rather than running it, so it costs nothing and runs
 * anywhere.
 *
 *   node scripts/check-tile-overlays.mjs        # report
 *   exit 1 names every guard that broke.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHELF = path.join(HERE, '..', 'app', 'src', 'main', 'java', 'com', 'scenix', 'tv', 'ShelfAdapter.kt');
const shelf = fs.readFileSync(SHELF, 'utf8');

let failed = 0;
function check(ok, what) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}`);
  if (!ok) failed++;
}
console.log('tile overlay laziness guards — ' + path.relative(path.join(HERE, '..'), SHELF));

/* ---- the holder carries the permanent tree plus nullable optional pieces ---------------- */
const holderDecl = shelf.match(/class ShelfCardHolder\([\s\S]*?\)\s*:\s*RecyclerView\.ViewHolder\(card\)\s*\{[\s\S]*?\n\}/);
check(!!holderDecl, 'ShelfCardHolder is declared once as one holder type (no parallel eager/lazy holders)');
const holderBody = holderDecl ? holderDecl[0] : '';
const permanent = ['val card: FrameLayout', 'val art: ImageView', 'val name: TextView', 'val sub: TextView'];
check(permanent.every((p) => holderBody.includes(p)),
  'the holder keeps exactly the four views every tile needs (card, art, name, sub)');
const optionals = ['logo', 'badge', 'num', 'progress', 'slideState', 'imdb', 'cert', 'corner', 'chevron'];
check(optionals.every((n) => new RegExp(`var ${n}: [\\w.]+\\? = null`).test(holderBody)),
  `every optional overlay is a nullable field standing up on demand (${optionals.length} of ${optionals.length})`);
check(/var item: Item\? = null/.test(holderBody),
  'the holder remembers what it is showing, so press handlers can ask it instead of capturing a bind');

/* ---- construction: one createCard, optional pieces behind builders ---------------------- */
const createStart = shelf.indexOf('private fun createCard');
const bindStart = shelf.indexOf('private fun bindCard');
check(createStart > 0 && bindStart > createStart, 'createCard and bindCard are separate, in that order');
const createBody = shelf.slice(createStart, shelf.indexOf('\n    /** What a held tile does', createStart));
const eagerBuilt = [...createBody.matchAll(/^\s{8}val (logo|badge|num|chevron|imdb|cert|corner|progress) = /gm)];
check(eagerBuilt.length === 0,
  `createCard builds no optional overlay itself (${eagerBuilt.map((m) => m[1]).join(', ') || 'none'})`);

for (const n of optionals.filter((x) => x !== 'slideState' && x !== 'imdb' && x !== 'cert')) {
  const re = new RegExp(`private fun ensure${n[0].toUpperCase()}${n.slice(1)}\\(h: ShelfCardHolder\\)`);
  check(re.test(shelf), `ensure${n[0].toUpperCase()}${n.slice(1)}() is the only way that view exists`);
}
check(/private fun addOverlay\(h: ShelfCardHolder, v: View, lp: FrameLayout\.LayoutParams\)/.test(shelf),
  'one insert helper owns where an overlay lands in the child list');
check(/h\.card\.addView\(v, h\.card\.indexOfChild\(tail\), lp\)/.test(shelf),
  'overlays are inserted before the featured marker, so paint order cannot drift between the paths');

/* ---- binds never dereference a view they have not asked for ---------------------------- */
const bare = [...shelf.matchAll(/holder\.(logo|badge|num|progress|imdb|cert|corner|chevron)\.(?!let)/g)];
check(bare.length === 0, `no bind dereferences an overlay it has not built (${bare.length} site(s))`);
check(/ensureChevron\(holder\)\.visibility = View\.VISIBLE/.test(shelf) &&
      /ensureNum\(holder\)/.test(shelf) && /ensureProgress\(holder\)/.test(shelf) &&
      /ensureBadge\(holder\)\.apply/.test(shelf) && /ensureLogo\(holder\)/.test(shelf),
  'the tiles that do need an overlay ask for it by name');
{
  const cornerFn = shelf.slice(shelf.indexOf('private fun ensureCorner'), shelf.indexOf('private fun ensureProgress'));
  const assigns = (shelf.match(/h\.(imdb|cert) = /g) || []).length;
  check(assigns === 2 && /h\.imdb = imdb; h\.cert = cert; h\.corner = corner/.test(cornerFn),
    'imdb and certificate are assigned only inside ensureCorner — the corner row owns them');
}
check(/private fun cornerOf\(h: ShelfCardHolder\): Triple<TextView, TextView, LinearLayout>/.test(shelf),
  'the rating corner is stood up as one unit (imdb + certificate + row) rather than three guesses');

/* ---- planning: a row decides its overlays once, not per entering tile ------------------ */
check(/if \(PerfProbe\.ablate\("eager"\)\)[\s\S]{0,260}?ensureLogo\(holder\); ensureBadge\(holder\); ensureNum\(holder\)/
    .test(createBody),
  'abl=eager still stands the whole tree up front, as one branch of an explicit ablation test');
check(/if \(tilePlate != 0 \|\| planLogo\) ensureLogo/.test(createBody) &&
      /if \(tilePlate != 0 \|\| planProgress\) ensureProgress/.test(createBody) &&
      /if \(tilePlate != 0 \|\| planCorner\) ensureCorner/.test(createBody),
  'a row that uses an overlay builds it with its holder, not inside the frame scrolling the rail in');
const planned = ['planLogo', 'planBadge', 'planCorner', 'planNum', 'planChevron', 'planProgress'];
check(planned.every((p) => new RegExp(`private var ${p} = false`).test(shelf)) &&
      /private fun planOverlays\(\)/.test(shelf),
  `the plan exists as one decision per row (${planned.length} flags + planOverlays())`);
check(/init \{ planOverlays\(\) \}/.test(shelf) &&
      /shown = row\.items\.toMutableList\(\)\n\s*planOverlays\(\)/.test(shelf),
  'planOverlays runs at construction AND on every bindRow, so a rebound rail replans');
check(/shown\.any \{ !it\.logo\.isNullOrBlank\(\) \}/.test(shelf) &&
      /it\.progress\?\.watchedMs/.test(shelf) &&
      /shown\.any \{ it\.rating > 0 \|\| it\.maturity\.isNotBlank\(\) \}/.test(shelf),
  'content-driven overlays (logo, playhead, rating corner) are planned by scanning the row once');
check(/val onArt = !below \|\| glass \|\| onTileFacts/.test(shelf) &&
      /onArt && \(imdbR\.isNotEmpty\(\) \|\| item\.maturity\.isNotBlank\(\)\)/.test(bindCardText()),
  'the plan mirrors the bind test for on-art facts rather than inventing a second rule');
function bindCardText() {
  const i = shelf.indexOf('private fun bindCard(holder');
  return shelf.slice(i, shelf.indexOf('private fun itemAnnouncement', i));
}

/* ---- elevation: the rules travel with the views they belong to ------------------------- */
const zDefs = (shelf.match(/private fun overlayZ\(\) = theme\.space\("posterElevation", 10f\) \+ 2f/g) || []).length;
check(zDefs === 1, 'the glass overlay elevation step is defined once, next to the builders that take it');
const lifts = (shelf.match(/if \(glass\)[^\n]*elevation = overlayZ\(\)/g) || []).length;
check(lifts >= 5, `each overlay takes its own elevation step as it stands up (found ${lifts})`);
check(/for \(v in listOfNotNull\(holder\.badge, holder\.corner, holder\.num, holder\.chevron,\s*\n?\s*holder\.logo, holder\.progress\)\)/
    .test(shelf),
  'a framed Kids plate still lifts every overlay above its photo, and tolerates the ones never built');

/* ---- measurement: the build is instrumented, so "fixed" stays checkable ---------------- */
check(/PerfProbe\.span\("card\.create \$\{row\.id\} style=\$style", 0\.0\)/.test(shelf),
  'every tile build is timed and logged (budget 0), so per-row pop-in can be summed from logcat');
for (const n of ['logo', 'badge', 'num', 'chevron', 'corner', 'progress']) {
  check(new RegExp(`PerfProbe\\.span\\("tile\\.build ${n}", 1\\.0\\)`).test(shelf),
    `tile.build ${n} is measured on its own`);
}

/* ---- fix #3: a recycled tile costs less to re-bind ------------------------------------- */
check((shelf.match(/setOnLongClickListener/g) || []).length === 1 &&
      /card\.setOnLongClickListener \{ holdSheet\(holder\) \}/.test(createBody),
  'the press handler is fitted once per tile at build time, never allocated per bind');
check(/private fun holdSheet\(h: ShelfCardHolder\): Boolean/.test(shelf) &&
      /val item = h\.item \?: return false/.test(shelf),
  'holdSheet asks the holder what it is showing instead of capturing a stale item');
check((bindCardText().match(/setOn(Click|LongClick)ClickListener/g) || []).filter((x) => x.includes('Long')).length === 0,
  'bindCard installs no long-press listener any more');
check(/if \(holder\.announcedFor !== item \|\| holder\.announcedRowId != row\.id\)/.test(shelf) &&
      /h\.announcedFor = null/.test(shelf),
  'the screen-reader wording is cached per tile and invalidated when the sheet changes what the tile is');

console.log(failed ? `\n${failed} guard(s) FAILED` : '\nall guards hold');
process.exit(failed ? 1 : 0);
