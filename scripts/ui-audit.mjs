#!/usr/bin/env node
/*
 * scripts/ui-audit.mjs — sweep every screen at every viewport shape and report what overflows, what sits
 * off-screen, and what text gets cut without saying so.
 *
 * The shell ships on phones, tablets and windowed desktops, and each width hides different damage: a column
 * grid that fits 1280 wraps ugly at 900, a rail that scrolls fine on touch pushes its last card past the
 * viewport on narrow windows. Eyes catch some of that per plate; this sweeps all of it in one run and turns
 * "looks deliberate everywhere" into numbers a regression can be held to.
 *
 * It owns NO browser logic of its own: every viewport is one webshot.mjs run (the single owner of the CDP
 * plumbing, device metrics and the --touch media gates), driven by a generated stepfile. webshot prints each
 * eval result as a JSON string literal, which is exactly what this parser wants back, so the audit travels
 * through the proven pipe instead of inventing a second one.
 *
 * Wire discipline: this headless CDP pair answers only the FIRST large Runtime.evaluate of a session and
 * every later large one with a bare undefined (measured r306, scratch r306-plumb/r306-curse stepfiles show
 * the flip mid-run while small evals stay immortal). The probe therefore installs once per run and every
 * route call plus every fetch of its report rides small expressions.
 *
 * Usage:
 *   node scripts/ui-audit.mjs [--url <entry>] [--only home,settings] [--viewports phone,tablet,mid,wide]
 * Reports, per viewport and route: page-level horizontal overflow in px, interactive elements whose box lands
 * outside the viewport while no ancestor scrolls horizontally (reachable-by-scroll ones are honest, these are
 * not), and leaf text clipped by an overflow:hidden ancestor without an ellipsis (cut without saying so).
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = join(fileURLToPath(new URL('.', import.meta.url)));
const REPO = join(HERE, '..');
const ENTRY_DEFAULT = process.env.SCENIX_AUDIT_URL || 'http://127.0.0.1:8902/packages/shell-web/index.html';

const VIEWPORTS = {
  // Phone touch: coarse pointers, narrowest honest width the shell claims.
  phone: { w: 390, h: 844, touch: true },
  // Tablet portrait: the mid-width columns the manage/add sweep never visited.
  tablet: { w: 834, h: 1112, touch: true },
  // Windowed desktop small: a desktop browser dragged narrow, no touch gestures to hide behind.
  mid: { w: 1024, h: 768, touch: false },
  // Proof width: what the plates have always used.
  wide: { w: 1280, h: 800, touch: false },
};

// Routes that answer without needing an id typed in first. detail/player need a picked title and ride their
// own arcs; adding them here would audit empty shells instead of screens.
const ROUTES = [
  'home', 'search', 'browse', 'categories', 'channels', 'mylist',
  'games', 'gallery', 'party', 'addons', 'sources', 'manage', 'add', 'settings',
];

// Names the class that owns a clipped leaf, so a finding points at a stylesheet rule instead of a screenshot.
// Interpolated into the probe below; block-comment discipline applies once flat() collapses the line.
const OWNER_HELPER = "const ownerOf = (el) => String(el.className || '').trim().split(/\\s+/)[0] || el.tagName.toLowerCase();";

/* The in-page probe, installed ONCE per run as window.__scAuditRun(tag). The call itself and the four
   fetches below stay small on purpose: see the wire-discipline note in the header. The trailing string
   literal is the install eval's answer, kept tiny for the same reason. */
const PROBE_FN = OWNER_HELPER + `
window.__scAuditRun = (tag) => {
  const de = document.scrollingElement || document.documentElement;
  /* Layout viewport, not window.innerWidth: under emulated touch metrics an overflowing child widens
     innerWidth too (the engine shrinks to fit like a phone Safari), which would hide exactly the damage
     being looked for. clientWidth stays pinned to the emulated device width. Block comment on purpose:
     flat() collapses this probe to one line, where a // comment would eat the rest of the program. */
  const vw = de.clientWidth || window.innerWidth;
  /* Two containers can hide horizontal damage and BOTH count here (r306 control runs proved each alone lies):
     de catches a page that truly scrolls sideways; .sc-main catches the real product, because the shell keeps
     the document fixed and lets the well clip sideways (shell.css:185-188 overflow-x:hidden), so de never sees
     that damage at all. Max of the two deltas is the honest headline number. */
  const well = document.querySelector('.sc-main');
  const hOver = Math.max(de.scrollWidth - de.clientWidth, well ? well.scrollWidth - well.clientWidth : 0, 0);
  const scrollableAncestor = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const ox = getComputedStyle(p).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
    return false;
  };
  const off = [];
  for (const el of document.querySelectorAll('a,button,[role="button"],input,select,textarea,[tabindex]')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.right <= vw + 2 && r.left >= -2) continue;
    if (scrollableAncestor(el)) continue;
    off.push((el.tagName.toLowerCase() + '.' + String(el.className).trim().split(/\\s+/)[0]).slice(0, 40)
      + ' [' + Math.round(r.left) + '..' + Math.round(r.right) + ']');
    if (off.length >= 8) break;
  }
  const clip = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.children.length) continue;
    const cs = getComputedStyle(el);
    const t = (el.textContent || '').trim().slice(0, 28);
    if (!t) continue;
    /* Silent dots are design: an ellipsis or an active line clamp says the cut happened on purpose. */
    if (cs.textOverflow === 'ellipsis') continue;
    if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none') continue;
    /* option/optgroup live in the popup layer, not in flow: their rects describe the closed select or the
       open menu, so rect-cut math against layout ancestors is meaningless (r306 sweep proved it by flagging
       every speed preset on four viewports). The select itself stays auditable. */
    if (el.tagName === 'OPTION' || el.tagName === 'OPTGROUP') continue;
    /* Nothing painted, nothing cut: a zero rect means display-none or unmounted, and every wrapper edge
       then "cuts" it at 0..0 (r306 phone sweep flagged six invisible billboard buttons and six badge
       chips exactly this way). The off lane has carried this skip since day one; the cut lanes borrowed it late. */
    const rz = el.getBoundingClientRect();
    if (rz.width === 0 && rz.height === 0) continue;
    let hit = false;
    /* Topology 1, the leaf hides its OWN overflow (chips, captions): its scroll metrics carry the proof. */
    if ((cs.overflowX === 'hidden' || cs.overflowX === 'clip') && el.scrollWidth > el.clientWidth + 1) hit = true;
    /* Topology 2, a CLIPPING ANCESTOR cuts the leaf across the wire: measure painted rects, because the leaf
       itself reports no overflow when the wrapper is what does the cutting (r306 control proved this lane was
       blind to the whole topology while the header promised it). The walk STOPS at the first auto/scroll x
       ancestor: past that point leaf and wrapper sit in different scroll frames, so comparing their rects
       compares epochs - a footer link scrolled below the well reads as "cut by body" although the well's own
       gesture brings it back (measured r306: body overflow hidden flagged six footer links per route). A
       hidden/clip cutter NEARER than that scroller is permanent loss and still reports; rail tracks keep
       their silence because the walk hands off to them before any wrapper can misreport. */
    if (!hit) {
      const er = rz;
      for (let a = el.parentElement; a && a !== de; a = a.parentElement) {
        const ax = getComputedStyle(a).overflowX;
        if (ax === 'auto' || ax === 'scroll') break;
        if (ax !== 'hidden' && ax !== 'clip') continue;
        const ar = a.getBoundingClientRect();
        if (er.right > ar.right + 2 || er.left < ar.left - 2) { hit = true; break; }
      }
    }
    if (hit) {
      clip.push(ownerOf(el) + ' :: ' + t);
      if (clip.length >= 6) break;
    }
  }
  /* Vertical cut: text an overflow-hidden ancestor truncates top or bottom without an ellipsis. An
     intentional -webkit-box line clamp is design, not damage, so it is exempt; everything else that
     loses lines silently gets reported. Block comment for the same one-line reason as above. */
  const vclip = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.children.length) continue;
    const cs = getComputedStyle(el);
    /* An active -webkit-line-clamp is design that says so: Chromium paints the cut with its own dots,
       while scrollHeight keeps reporting the unclamped height, so measuring overflow alone would flag
       every honest clamp. Only cuts without dots or an ellipsis are silent damage. */
    if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none') continue;
    const t = (el.textContent || '').trim().slice(0, 28);
    if (!t) continue;
    if (cs.textOverflow === 'ellipsis') continue;
    /* Same popup-layer exemption as the horizontal lane. */
    if (el.tagName === 'OPTION' || el.tagName === 'OPTGROUP') continue;
    /* Same zero-rect skip as the horizontal lane: invisible leaves are not cut, they are absent. */
    const rz = el.getBoundingClientRect();
    if (rz.width === 0 && rz.height === 0) continue;
    let hit = false;
    /* Same two topologies as the horizontal lane, rotated ninety degrees - including the scroll-frame
       handoff: an oy auto/scroll ancestor ends the walk, because past it the rect comparison crosses
       scroll epochs and reads every below-the-fold leaf as lost. A hidden-y wrapper NEARER than the well
       still reports, which is the permanent-loss case this lane exists for. */
    if ((cs.overflowY === 'hidden' || cs.overflowY === 'clip') && el.scrollHeight > el.clientHeight + 1) hit = true;
    if (!hit) {
      const er = rz;
      for (let a = el.parentElement; a && a !== de; a = a.parentElement) {
        const ay = getComputedStyle(a).overflowY;
        if (ay === 'auto' || ay === 'scroll') break;
        if (ay !== 'hidden' && ay !== 'clip') continue;
        const ar = a.getBoundingClientRect();
        if (er.bottom > ar.bottom + 2 || er.top < ar.top - 2) { hit = true; break; }
      }
    }
    if (hit) {
      vclip.push(ownerOf(el) + ' :: ' + t);
      if (vclip.length >= 6) break;
    }
  }
  window.__scAuditRep = { vw, hOver, off, clip, vclip };
  return 'stored';
};
'installed'`;

// Post-profile gate: a fresh webshot profile lands on the picker first, and every route below renders its
// real content only once a profile is chosen. Click the leaf node whose text is the first household name.
const GATE = `(() => {
  const n = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && e.textContent.trim() === 'Isha');
  if (!n) return 'no-gate';
  n.click();
  return 'gate';
})()`;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const url = arg('--url', ENTRY_DEFAULT);
const only = arg('--only', '').split(',').map((s) => s.trim()).filter(Boolean);
const wanted = arg('--viewports', 'phone,tablet,mid,wide').split(',').map((s) => s.trim());
const routes = only.length ? ROUTES.filter((r) => only.includes(r)) : ROUTES;

const dir = mkdtempSync(join(tmpdir(), 'ui-audit-'));
let failures = 0;
for (const vpName of wanted) {
  const vp = VIEWPORTS[vpName];
  if (!vp) { console.log('unknown viewport ' + vpName); continue; }
  // webshot reads a stepfile one LINE per step, so a multi-line probe would shatter into dead fragments.
  // The sources above stay readable; the newline collapse happens only on the way to disk.
  const flat = (s) => s.replace(/\s*\n\s*/g, ' ');
  const lines = ['wait:1200', 'eval:' + flat(GATE), 'wait:2200', 'eval:' + flat(PROBE_FN)];
  for (const route of routes) {
    lines.push(`eval:(() => { location.hash = '#/${route}'; return 'nav-${route}'; })()`);
    // Render storms (search fans out catalog fetches and builds many cards) keep the main thread busy
    // past 1.4s; an eval answered late can read as null and silently drop the route from the report.
    lines.push('wait:3200');
    // One small call per route, then the report walks home in four small fetches (PROBE_FN header owns why).
    lines.push(`eval:(window.__scAuditRun('${route}'), 'ran-${route}')`);
    lines.push(`eval:"HVER|" + window.__scAuditRep.vw + "/" + window.__scAuditRep.hOver`);
    lines.push(`eval:"OFF|" + (window.__scAuditRep.off || []).join(" ; ")`);
    lines.push(`eval:"CLIP|" + (window.__scAuditRep.clip || []).join(" ; ")`);
    lines.push(`eval:"VCLIP|" + (window.__scAuditRep.vclip || []).join(" ; ")`);
  }
  const stepfile = process.env.SCENIX_AUDIT_KEEP
    ? process.env.SCENIX_AUDIT_KEEP
    : join(dir, 'steps-' + vpName + '.txt');
  writeFileSync(stepfile, lines.join('\n') + '\n');
  const args = [join(REPO, 'scripts', 'webshot.mjs'), url, '--stepfile', stepfile, '--w', String(vp.w), '--h', String(vp.h)];
  if (vp.touch) args.push('--touch');
  console.log('== ' + vpName + ' ' + vp.w + 'x' + vp.h + (vp.touch ? ' touch' : '') + ' ==');
  const run = spawnSync(process.execPath, args, { cwd: REPO, encoding: 'utf8', timeout: 240000 });
  const out = (run.stdout || '') + (run.stderr || '');
  // webshot echoes each eval as a JSON string literal; collect the tagged voices in order and pair them.
  const vals = [];
  for (const m of out.matchAll(/^eval: (.*)$/gm)) {
    let val;
    try { val = JSON.parse(m[1]); } catch { continue; }
    if (typeof val === 'string') vals.push(val);
  }
  if (!vals.some((v) => v.startsWith('ran-'))) console.log('NO-RAN-DUMP\n' + out.split('\n').slice(-18).join('\n'));
  if (!vals.includes('gate')) console.log('GATE-FAIL the profile wall never opened; numbers below describe the gate state.');
  let idx = 0;
  for (let i = 0; i < vals.length; i += 1) {
    if (!vals[i].startsWith('ran-')) continue;
    const got = vals[i].slice(4);
    const hv = vals[i + 1] && vals[i + 1].startsWith('HVER|') ? vals[i + 1] : '';
    const of = vals[i + 2] && vals[i + 2].startsWith('OFF|') ? vals[i + 2] : '';
    const cl = vals[i + 3] && vals[i + 3].startsWith('CLIP|') ? vals[i + 3] : '';
    const vc = vals[i + 4] && vals[i + 4].startsWith('VCLIP|') ? vals[i + 4] : '';
    if (!hv || !of || !cl || !vc) { console.log('PARTIAL ' + got + ': fetch group incomplete'); break; }
    const [vwS, hOverS] = hv.slice(5).split('/');
    const rep = {
      vw: Number(vwS), hOver: Number(hOverS),
      off: of.slice(4) ? of.slice(4).split(' ; ') : [],
      clip: cl.slice(5) ? cl.slice(5).split(' ; ') : [],
      vclip: vc.slice(6) ? vc.slice(6).split(' ; ') : [],
    };
    const route = routes[idx] || '?';
    if (got !== route) console.log('ORDER-SKIP expected ' + route + ' heard ' + got);
    idx += 1;
    const bad = rep.hOver > 0 || rep.off.length || rep.clip.length || rep.vclip.length;
    console.log((bad ? 'FAIL ' : 'ok   ') + route.padEnd(11) + ' hOver=' + rep.hOver
      + (rep.off.length ? ' off=' + rep.off.join(' ; ') : '')
      + (rep.clip.length ? ' clip=' + rep.clip.map((c) => '"' + c + '"').join(' ; ') : '')
      + (rep.vclip.length ? ' vclip=' + rep.vclip.map((c) => '"' + c + '"').join(' ; ') : ''));
    if (bad) failures += 1;
  }
  if (idx < routes.length) console.log('SHORT-RUN ' + vpName + ' parsed=' + idx + '/' + routes.length + ' exit=' + run.status + '\n' + out.split('\n').slice(-12).join('\n'));
  if (run.status !== 0) console.log('webshot exit ' + run.status);
}
if (!process.env.SCENIX_AUDIT_KEEP) rmSync(dir, { recursive: true, force: true });
console.log(failures ? 'audit findings: ' + failures : 'audit clean');
