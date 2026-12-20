#!/usr/bin/env node
/*
 * scripts/webshot.mjs — drive a real headless browser against the hub and save pixels.
 *
 * The web client had never been verified with eyes because no browser tool was believed to exist; the
 * machine ships Edge/Chrome, and Node ships a WebSocket client, so a DevTools session needs no packages.
 * Usage:
 *   node scripts/webshot.mjs <url> --out shot.png [--w 1920] [--h 1080]
 *        [--step "wait:1500"] [--step "eval:document.querySelector('.x').click()"]
 *        [--step "shot:other.png"] [--step "text:selector"] [--touch]
 * Every --step runs in order after load; `wait:` sleeps, `eval:` runs JS in the page, `shot:` saves a
 * PNG of the current frame, `text:` prints an element's textContent for assertions without screenshots,
 * and `size:` re-measures the viewport mid-run so one playback session can audit many widths.
  * `throttle:<kbps>,<latencyMs>` (or `throttle:off`) then lies about the network at the CDP layer -
  * throughput and latency reach every media fetch the way a weak real connection would, while the UI keeps
  * running so whatever stall card appears is the one a viewer actually gets.
 * Two starvation regimes exist and probes must name which one they are in, because the numbers differ by
 * an order of magnitude. Regime A, conditions on BEFORE the module graph lands (`--throttle` with
 * `--boot 0`, or a `throttle:` step before any nav): the deep import chain itself trickles, screens/player.js
 * can start its download only after the whole boot chain ahead of it (measured: start at t=43s under
 * 60kbps/300ms), and the play wait cover counts up for tens of seconds - honest, and that is its job.
 * Regime B, conditions applied AFTER warm modules are resident (default boot sleep, then a `throttle:` step,
 * then nav): the home-to-play mount takes ~200ms even at 200kbps/150ms (probe20 transition timeline), and
 * the trickle shows up later as video stalls the player owns. A "controls lag" seen only in regime A is the
 * waterfall plus the stepfile's own waits, not a mount defect; measure with a 200ms DOM-transition poll
 * before believing any gap.
  * `--stepfile <path>` reads the same steps from a file, one per line, blank and #-comment lines skipped:
 * quoting a long JS body through the shell loses quotes no escape survives, and this path never touches it.
  * `--touch` turns the run into a phone: mobile device metrics, touch events, and coarse/no-hover media
  * features, so the touch layout passes that gate on (pointer: coarse) actually execute.
  * The DevTools debug port defaults to a random ephemeral one per launch (pin with `--port`) so back-to-back
  * or concurrent runs never collide; `--reduced` emulates prefers-reduced-motion: reduce.
  */
import { writeFileSync, readFileSync } from 'node:fs';
import { launchBrowser, sleep } from './lib/cdp-browser.mjs';

// Browser discovery, the throwaway profile dir, the random debug port, the spawn flags and the DevTools
// WebSocket session all live in scripts/lib/cdp-browser.mjs now - the single source both this tool and
// ui-smoke.mjs share, so a launch fix lands once instead of being re-forgotten here.

const argv = process.argv.slice(2);
const url = argv[0];
const opt = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT = opt('out', 'webshot.png');
const W = Number(opt('w', 1920));
const H = Number(opt('h', 1080));
// One --step flag per action: JavaScript bodies contain semicolons, so splitting a flag on ';' would
// saw every expression into invalid fragments. Repeated flags are the atomic unit here.
const steps = argv.filter((_, i) => i > 0 && argv[i - 1] === '--step').filter(Boolean);
// A shell between here and the browser eats quotes in ways no escaping survives twice: a step FILE with
// one action per line bypasses that entirely, so scenario JS stays exactly as written in the repo.
{
  const fi = argv.indexOf('--stepfile');
  if (fi !== -1 && argv[fi + 1]) {
    for (const line of readFileSync(argv[fi + 1], 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (s && !s.startsWith('#')) steps.push(s);
    }
  }
}
// Debug port is random per launch unless pinned with --port, so two invocations back-to-back never fight
// over one socket (the old fixed default let a half-dead predecessor strand the next launch). Profile dir is
// a fresh throwaway per run unless WEBSHOT_PROFILE pins one. Everything below still speaks raw CDP `send`.
const TOUCH = argv.includes('--touch');
// A mouse or click step takes "x,y" pixels or js:<expr> returning [x, y]; a CSS selector handed to either in
// mistake parsed as NaN coordinates and dispatched real input events at NaN, which Chrome answered with
// silence and a log line reading "clicked at NaN NaN". Reject the wrong shape instead of spending the gesture.
const pointXY = (arg) => {
  const nums = arg.split(',').map(Number);
  return nums.length === 2 && nums.every((n) => Number.isFinite(n)) ? nums : null;
};
const portFlag = argv.indexOf('--port');
// One applier for every throttle path: the launch flag below and the per-run `throttle:` step both call it,
// so the two can never drift into different condition shapes. It takes the raw send because the launch-flag
// invocation happens inside launchBrowser's preNavigate hook, before this module has a handle of its own.
const applyThrottle = async (snd, kbps, lat) => {
  await snd('Network.enable');
  // kbps null means "undo": unlimited throughputs clear the lie entirely, one shape for every caller.
  const off = kbps === null;
  await snd('Network.emulateNetworkConditions', off ? {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  } : {
    offline: false,
    latency: lat || 0,
    downloadThroughput: Math.max(1, Math.round((kbps * 1024) / 8)),
    uploadThroughput: Math.max(1, Math.round((kbps * 1024) / 32)),
    connectionType: 'cellular4g',
  });
};
// A launch-time network lie must precede the FIRST request, not merely the boot sleep: cdp-browser spawns on
// about:blank and navigates only after this hook, so conditions applied here starve the initial document
// graph itself - the cold-profile-under-a-weak-connection probe this flag exists for finally sees real bytes
// trickling in instead of an already-warm cache. The old spawn-arg URL requested everything pre-CDP.
const launchThr = (() => {
  // Accept both spellings: `--throttle 60,300` and the colon form `--throttle:60,300`. opt() only sees the
  // spaced one, and every probe on this box was written in the colon form - silently reading null once turned
  // into a week of blaming CDP for resetting conditions across commits when the flag had simply never parsed.
  const colon = argv.filter((a) => a.startsWith('--throttle:')).pop() || '';
  const thr = colon ? colon.slice('--throttle:'.length) : opt('throttle', null);
  if (!thr || thr === 'off') return null;
  const [kbps, lat] = thr.split(',').map(Number);
  return { kbps, lat: lat || 0 };
})();
const br = await launchBrowser({
  url, width: W, height: H,
  touch: TOUCH,
  reduced: argv.includes('--reduced'),
  port: portFlag >= 0 && argv[portFlag + 1] ? Number(argv[portFlag + 1]) : null,
  profileDir: process.env.WEBSHOT_PROFILE || null,
  tag: 'webshot',
  preNavigate: launchThr
    ? async (snd) => {
        await applyThrottle(snd, launchThr.kbps, launchThr.lat);
        console.log('launch-throttled to', launchThr.kbps + 'kbps,', launchThr.lat + 'ms latency, before first request');
      }
    : undefined,
});
const send = br.send;
await sleep(Number(opt('boot', 4000))); // let the hub answer on its own schedule before any step reads state

for (const step of steps) {
  const kind = step.slice(0, step.indexOf(':'));
  const arg = step.slice(step.indexOf(':') + 1);
  if (kind === 'wait') await sleep(Number(arg));
  else if (kind === 'size') {
    // A layout audit needs one session across many viewports: restarting the browser per width loses the
    // playback state every measurement depends on, and relaunching re-buffers the whole film each time.
    const [w2, h2] = arg.split('x').map(Number);
    await send('Emulation.setDeviceMetricsOverride', { width: w2, height: h2, deviceScaleFactor: 1, mobile: TOUCH });
    await sleep(400);
    console.log('resized to', w2 + 'x' + h2);
  } else if (kind === 'throttle') {
    // A stall that never reproduces is a rumour: throughput and latency set here travel through the real
    // network stack, so segment fetches starve exactly as they would on a weak connection, while the page
    // itself keeps painting - the card a viewer gets is the card measured here.
    if (arg === 'off') {
      await applyThrottle(send, null, 0);
      console.log('throttle off');
    } else {
      const [kbps, lat] = arg.split(',').map(Number);
      await applyThrottle(send, kbps, lat || 0);
      console.log('throttled to', kbps + 'kbps,', (lat || 0) + 'ms latency');
    }
  } else if (kind === 'eval') {
    const r = await send('Runtime.evaluate', { expression: arg, returnByValue: true, awaitPromise: true });
    // A thrown page expression arrives as exceptionDetails, not error: without printing it here every
    // broken probe reads as a quiet null and burns a run guessing at selectors.
    const exc = r.exceptionDetails
      ? ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text)
      : null;
    const val = r.result && r.result.result ? r.result.result.value : undefined;
    console.log('eval:', String(JSON.stringify(val !== undefined ? val : (exc || r.error || null))).slice(0, 4000));
  } else if (kind === 'text') {
    const r = await send('Runtime.evaluate', {
      expression: `(() => { const n = document.querySelector(${JSON.stringify(arg)}); return n ? n.textContent.trim().slice(0, 400) : null; })()`,
      returnByValue: true,
    });
    console.log('text:', JSON.stringify(r.result && r.result.result && r.result.result.value));
  } else if (kind === 'mouse') {
    // Input.dispatchMouseEvent exists without enabling the domain; move+press types are enough for hover.
    // An argument starting with "$(" is a page-side expression returning [x, y], so scenarios can aim at
    // live elements instead of hardcoded pixels.
    let x; let y;
    // 'js:' marker instead of '$(': the shell that hands us arguments treats "$(" as its own subexpression.
    if (arg.startsWith('js:')) {
      const r = await send('Runtime.evaluate', { expression: arg.slice(3), returnByValue: true });
      const v = r.result && r.result.result ? r.result.result.value : undefined;
      if (!Array.isArray(v)) {
        const exc = r.exceptionDetails
          ? ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) : null;
        console.log('mouse target failed:', JSON.stringify(v !== undefined ? v : (exc || r.error || null)));
        continue;
      }
      [x, y] = v;
    } else {
      const pt = pointXY(arg);
      if (!pt) { console.log('mouse needs x,y pixels or js:<expr>, got:', JSON.stringify(arg)); continue; }
      [x, y] = pt;
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    console.log('moved to', Math.round(x), Math.round(y));
  } else if (kind === 'click') {
    // mouse: alone only hovers, which is not a gesture: PiP, autoplay-unlock and every click handler stay
    // asleep under a bare move. This step presses and releases at the same point so a scenario can hand a
    // real trusted click to the page, the way a viewer's finger would.
    let x; let y;
    if (arg.startsWith('js:')) {
      const r = await send('Runtime.evaluate', { expression: arg.slice(3), returnByValue: true });
      const v = r.result && r.result.result ? r.result.result.value : undefined;
      if (!Array.isArray(v)) {
        const exc = r.exceptionDetails
          ? ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) : null;
        console.log('click target failed:', JSON.stringify(v !== undefined ? v : (exc || r.error || null)));
        continue;
      }
      [x, y] = v;
    } else {
      const pt = pointXY(arg);
      if (!pt) { console.log('click needs x,y pixels or js:<expr>, got:', JSON.stringify(arg)); continue; }
      [x, y] = pt;
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    console.log('clicked at', Math.round(x), Math.round(y));
  } else if (kind === 'shot') {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    if (r.result && r.result.data) { writeFileSync(arg, Buffer.from(r.result.data, 'base64')); console.log('saved', arg); }
    else console.log('shot failed:', JSON.stringify(r.error || null));
  }
}
const fin = await send('Page.captureScreenshot', { format: 'png' });
if (fin.result && fin.result.data) { writeFileSync(OUT, Buffer.from(fin.result.data, 'base64')); console.log('saved', OUT); }
else console.log('final shot failed:', JSON.stringify(fin.error || null));
br.close();
process.exit(0);
