#!/usr/bin/env node
/*
 * scripts/audit-all.mjs — walk every route on every tier and collect the overflow audits.
 *
 * webshot.mjs owns the measurement (the `audit:` step: horizontal stick-out, scrollable ancestors
 * exempt, dirty run exits non-zero). This script owns only orchestration: one browser session per
 * tier walks the whole hash router in order, drops an `audit:` step after each settle window, and
 * aggregates the per-route JSON reports into one readable table. A tier run that dies in the harness
 * (no debuggable page, thrown step) is retried once; a DIRTY audit is a result, never a failure to
 * retry, because finding offenders is exactly what the run is for.
 *
 * Usage: node scripts/audit-all.mjs [--out <dir>]
 *   --out   where per-route overflow json lands and the aggregate report is written
 *           (default: ./overflow-audit). Exit code: 0 clean on both tiers with every settle gate
 *           green, 1 any offender or any until-TIMEOUT (a route audited before its DOM went quiet).
 *
 * Routes come from app.js parseHash(): every name the router answers, including the fixture planes.
 * The player rides last on each tier: it is the only route that streams, and its honest stall card
 * is part of the layout being audited, not a reason to skip the route. Each route is gated by
 * webshot's until: poll on three identical node-count samples, so a slow boot delays an audit
 * instead of silently measuring whatever was painted at a fixed wait mark.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT_DIR = opt('out', 'overflow-audit');
const WEBSHOT = fileURLToPath(new URL('./webshot.mjs', import.meta.url));
const BASE = process.env.SCENIX_AUDIT_BASE || 'http://192.168.0.24:8788/ui/v2/packages/shell-web/index.html';
const DETAIL_ID = process.env.SCENIX_AUDIT_ID || 'imdb:tt34385689';

/* Every route the router answers, in walking order: cheap static planes first so a late stream
   problem cannot mask earlier findings, player last. Bare #/browse is valid (router treats a
   missing genre as the unfiltered grid), so no catalog key is hardcoded here. */
const ROUTES = [
  'home', 'search', 'categories', 'channels', 'mylist', 'games', 'gallery', 'party',
  'addons', 'sources', 'settings', 'manage', 'add', 'browse',
  'detail/' + DETAIL_ID,
];

const TIERS = [
  { name: 'desktop', w: 1920, h: 1080, touch: false },
  { name: 'phone', w: 390, h: 844, touch: true },
];

mkdirSync(OUT_DIR, { recursive: true });

function runWebshot(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('exit', (code) => resolve({ code, out }));
  });
}

/* The gate is the door to every post-profile screen: without the tile click the shell shows the
   gate art only and ten routes would audit nothing. Same selector the player proofs use. */
const GATE_UNLOCK = "(() => { const all = Array.from(document.querySelectorAll('.sc-gate__btn:not(.sc-gate__btn--add)')); const t = all.find((b) => !b.querySelector('.sc-gate__lock')); if (!t) return 'NO-UNLOCKED-TILE'; t.click(); return 'gate:' + t.textContent.trim().slice(0, 12); })()";

/* Three consecutive identical (hash, node-count) samples via webshot's until: poll: the route has
   stopped mutating. Keyed on the hash so a nav can never inherit the previous route's stable count. */
const SETTLE_UNTIL = "until:(() => { const k = location.hash + '|' + document.getElementsByTagName('*').length; if (window.__stK === k) { window.__stC = (window.__stC || 0) + 1; if (window.__stC >= 2) return true; } else { window.__stK = k; window.__stC = 0; } return false; })()::9000";

async function auditTier(tier) {
  const steps = ['wait:9500', 'eval:' + GATE_UNLOCK, "until:!document.querySelector('.sc-gate')::15000"];
  for (const r of ROUTES) {
    steps.push("eval:(() => { location.hash = '#/" + r + "'; return 'nav-" + r + "'; })()");
    // Settle on quiet DOM, not on a clock alone: three identical node-count samples 350ms apart mean
    // the route stopped mutating. The base wait carries the data-load floor (measured r326: dropping it
    // made settle fire inside a hub-fetch gap and audit the addons skeleton at 269 nodes instead of
    // the loaded 1853); the until poll then catches late mutations no fixed wait would have survived
    // (the half-booted phone-home plate: gate still fading over rails-not-yet-in-DOM at 1105 nodes).
    steps.push('wait:2600');
    steps.push(SETTLE_UNTIL);
    steps.push('audit:' + tier.name + '-' + r.replace(/[^a-z0-9]+/gi, '-'));
    // Content-rich screens also earn a pixel plate: the end-of-run shot only ever catches the
    // idle player, and "clean" needs eyes on the screens that carry the most DOM.
    if (r === 'home' || r.indexOf('detail') === 0) {
      steps.push('shot:' + join(OUT_DIR, 'mid-' + r.replace(/[^a-z0-9]+/gi, '-') + '-' + tier.name + '.png').replace(/\\/g, '/'));
    }
  }
  // Player last: streaming route, longest settle, then the audit while whatever painted stays painted.
  steps.push("eval:(() => { location.hash = '#/player/" + encodeURIComponent(DETAIL_ID) + "'; return 'nav-player'; })()");
  steps.push('wait:12000');
  steps.push(SETTLE_UNTIL);
  steps.push('audit:' + tier.name + '-player');

  const stepfile = join(OUT_DIR, 'steps-' + tier.name + '.txt');
  writeFileSync(stepfile, steps.join('\n') + '\n');

  const args = [WEBSHOT, BASE, '--out', join(OUT_DIR, 'final-' + tier.name + '.png'),
    '--w', String(tier.w), '--h', String(tier.h), '--stepfile', stepfile];
  if (tier.touch) args.push('--touch');

  let res = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    console.log('=== tier ' + tier.name + ' attempt ' + attempt);
    res = await runWebshot(args);
    // Harness death (attach timeout, thrown step) never prints an audit line; a dirty audit does.
    if (/^audit:/m.test(res.out) || res.out.includes('audit:')) break;
    console.log('harness failure, retrying:', res.out.split('\n').slice(-4).join(' | '));
  }
  const tail = res.out.split('\n').filter((l) => l.startsWith('audit:') || l.startsWith('until-') || l.startsWith('  ') || l.startsWith('page[exception]'));
  for (const l of tail) console.log(l);
  const timeouts = (res.out.match(/until-TIMEOUT/g) || []).length;
  if (timeouts) console.log('tier ' + tier.name + ': ' + timeouts + ' settle timeout(s) - audits above ran against an unsettled page');
  return { res, timeouts };
}

const report = [];
let settleTimeouts = 0;
for (const tier of TIERS) {
  const { res, timeouts } = await auditTier(tier);
  settleTimeouts += timeouts;
  // webshot wrote overflow-<label>.json into the repo root; harvest ours, leave strangers alone.
  for (const f of readdirSync('.')) {
    if (!f.startsWith('overflow-') || !f.endsWith('.json')) continue;
    const src = join(process.cwd(), f);
    try {
      const j = JSON.parse(readFileSync(src, 'utf8'));
      if (!j.label || !j.label.startsWith(tier.name + '-')) continue;
      report.push(j);
      rmSync(src);
    } catch { /* half-written or foreign: leave it */ }
  }
  console.log('tier ' + tier.name + ' collected ' + report.filter((r) => r.label.startsWith(tier.name + '-')).length + ' route audits');
}

rmSync(join(OUT_DIR, 'steps-desktop.txt'), { force: true });
rmSync(join(OUT_DIR, 'steps-phone.txt'), { force: true });
writeFileSync(join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));

let dirty = 0;
console.log('================ AGGREGATE ================');
for (const r of report) {
  const mark = r.offenderCount ? 'FAIL' : 'clean';
  if (r.offenderCount) dirty++;
  console.log(mark.padEnd(5), r.label.padEnd(28), 'offenders=' + r.offenderCount, 'nodes=' + (r.nodes === undefined ? '?' : r.nodes), 'pageScrollW=' + r.pageScrollWidth, 'vp=' + r.viewport);
  for (const o of r.offenders) console.log('       ', o.kind, o.el, '+' + o.overBy + 'px', '(box: ' + o.box + ')');
}
console.log('routes audited: ' + report.length + ', dirty routes: ' + dirty + ', settle timeouts: ' + settleTimeouts);
process.exit(dirty || settleTimeouts ? 1 : 0);