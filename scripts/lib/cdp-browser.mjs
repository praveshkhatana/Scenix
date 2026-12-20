/*
 * scripts/lib/cdp-browser.mjs - the ONE place that drives a zero-dependency headless DevTools session.
 *
 * Why this exists: webshot.mjs and ui-smoke.mjs each carried their own copy of the same ~120 lines - browser
 * discovery, a throwaway profile dir, the spawn flags, the /json/list poll, the WebSocket id/pending plumbing,
 * Page/Runtime enable, and the touch + reduced-motion emulation. Two copies meant a fix landed in one and the
 * other kept its bug: webshot launched on a FIXED debug port, so running two invocations back-to-back let the
 * first browser's still-releaseing socket (or Chrome's automatic port bump) leave the second launch unable to
 * become debuggable ("no debuggable page appeared"). This module owns the launch once, gives every session its
 * OWN profile dir AND its OWN random ephemeral port, and removes that race for both tools at the root.
 *
 * Zero dependencies: the machine ships Edge/Chrome and Node ships a WebSocket client, so a real DevTools
 * session needs no packages. Deliberately minimal - it hands back the raw CDP `send` plus a throwing
 * `evaluate`, and leaves every domain-specific behaviour (steps, throttling, assertions) to the callers.
 *
 * Navigation is ordered, not raced: the browser spawns on about:blank, the caller gets one optional
 * `preNavigate` hook between socket connect and the first request, and only then does this module navigate
 * to `url`. A URL handed to the spawn args would win that race by design - the initial document graph is
 * requested before any CDP command can land - and every network condition set afterwards would arrive too
 * late to starve it. Callers that need a cold graph under emulated conditions now set them in the hook.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Forward slashes throughout: Windows resolves them everywhere, and a string literal cannot lose a separator
// to an invalid escape sequence on the way here. No existence gate: a wrong guess surfaces as a spawn error
// with the path in it, which is louder and truer than a boolean we have already been fooled by once.
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  process.env.BROWSER_BIN || '',
].filter(Boolean);
const BROWSER = process.env.BROWSER_BIN || EDGE_CANDIDATES[0];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fresh debug port per session. Reusing one port across two launches seconds apart lets a half-dead
// predecessor hold the socket (or makes Chrome silently bump to the next free port our poll never watches),
// and the next launch then never becomes debuggable. A random high port removes that race outright; callers
// may still pin a port explicitly for reproducibility.
const newPort = () => 9000 + Math.floor(Math.random() * 1500);
const newProfileDir = (tag) => mkdtempSync(join(tmpdir(), tag + '-profile-'));

/**
 * Launch a headless browser pointed at `url` and return a small control handle.
 * @param {object} o
 * @param {string} o.url            page to open
 * @param {number} o.width          spawn window width (always applied via --window-size)
 * @param {number} o.height         spawn window height
 * @param {boolean} [o.touch]       emulate a phone: mobile metrics, touch events, coarse/no-hover media
 * @param {boolean} [o.reduced]     emulate prefers-reduced-motion: reduce
 * @param {number|null} [o.port]    pin a debug port; omit for a random ephemeral one
 * @param {string|null} [o.profileDir] reuse a profile dir; omit for a fresh throwaway one
 * @param {string} [o.tag]          prefix for the throwaway profile dir name (keeps temp dirs self-describing)
 * @param {function(send:(m:string,p?:object)=>Promise<object>):Promise<void>} [o.preNavigate]
 *   invoked with the raw send once the socket is up and emulation is on, strictly before the first request
 * @returns {Promise<{port:number,profileDir:string,child:object,ws:WebSocket,
 *   send:(m:string,p?:object)=>Promise<object>,
 *   evaluate:(expr:string)=>Promise<any>,
 *   close:()=>void}>}
 */
export async function launchBrowser(o) {
  const port = o.port || newPort();
  const profileDir = o.profileDir || newProfileDir(o.tag || 'cdp');
  const child = spawn(BROWSER, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars',
    `--remote-debugging-port=${port}`, `--window-size=${o.width},${o.height}`,
    '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profileDir,
  ], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 40 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch (e) { /* not up yet */ }
    if (!page) await sleep(500);
  }
  if (!page) { child.kill(); throw new Error('no debuggable page appeared on port ' + port); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

  await send('Page.enable');
  await send('Runtime.enable');

  if (o.touch) {
    // A phone run has to look like one at every layer the page reads: mobile layout metrics so vw units and
    // the viewport meta behave, touch events so ontouchstart and tap handlers exist, and emulated media
    // features because CSS gates whole passes on (pointer: coarse) and (hover: none) - JS alone cannot lie
    // to a media query. No setEmitTouchEventsForMouse: under headless --disable-gpu the mouse-to-touch
    // conversion waits on a frame that never arrives and deadlocks the run.
    // Measured on this box: headless Chrome also refuses a window narrower than roughly 518 inner px from
    // --window-size alone (a 390 request arrived as innerWidth 518), so this override is the only path to a
    // true phone viewport; without it every "phone" verification would silently run at desktop width.
    await send('Emulation.setDeviceMetricsOverride', { width: o.width, height: o.height, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'pointer', value: 'coarse' },
        { name: 'any-pointer', value: 'coarse' },
        { name: 'hover', value: 'none' },
        { name: 'any-hover', value: 'none' },
      ],
    });
  }
  if (o.reduced) {
    // prefers-reduced-motion is a media feature both the CSS gate and the motion module read; page JS cannot
    // lie to a media query, so it travels through CDP the same way the touch block sends pointer/hover.
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  }

  // The whole point of the ordering: anything the caller wants true for the FIRST request (network lies,
  // extra emulation) is applied here, while the target still sits on about:blank and nothing has been sent.
  if (o.preNavigate) await o.preNavigate(send);
  await send('Page.navigate', { url: o.url });

  // Evaluate an expression in the page and unwrap the result. Throws on a page-side exception so a broken
  // probe is loud rather than a quiet null (callers that want the error as data use `send` directly).
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const exc = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text;
      throw new Error('page threw: ' + exc);
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  const close = () => { try { ws.close(); } catch (e) { /* already gone */ } child.kill(); };
  return { port, profileDir, child, ws, send, evaluate, close };
}
