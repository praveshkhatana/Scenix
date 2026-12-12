#!/usr/bin/env node
/*
 * tools/webshot.mjs — drive the web UI in a real browser and look at it.
 *
 * A plain `--screenshot` run cannot seed state or press a key, so it only ever shows the entry
 * screen. This speaks CDP over the WebSocket Node already provides: no dependency, no build.
 * It sets localStorage, navigates, presses D-pad keys like a viewer with a remote, and shoots
 * what answers — the only way to tell a screen that renders from a screen that exists.
 *
 *   node tools/webshot.mjs <url> <out.png> [--seed k=v]... [--js expr]... [--key Name]...
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.CDP_PORT || 9333);
const argv = process.argv.slice(2);
const url = argv.shift();
const out = argv.shift();
if (!url || !out) {
  console.log('usage: webshot <url> <out.png> [--seed k=v] [--js expr] [--key Name]');
  process.exit(2);
}
const opts = { seed: [], js: [], key: [], tap: [], size: '1920,1080' };
while (argv.length) {
  const f = argv.shift();
  if (f === '--seed') opts.seed.push(argv.shift());
  else if (f === '--js') opts.js.push(argv.shift());
  else if (f === '--key') opts.key.push(argv.shift());
  else if (f === '--tap') opts.tap.push(argv.shift());
  // Window size is a real lever now: a phone viewport and a laptop viewport disagree about the top
  // band, and a probe that always measures 1920 hides the narrow-screen damage it is meant to find.
  else if (f === '--size') opts.size = argv.shift();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = { Up: ['ArrowUp', 38], Down: ['ArrowDown', 40], Left: ['ArrowLeft', 37],
  Right: ['ArrowRight', 39], Enter: ['Enter', 13], Escape: ['Escape', 27],
  Backspace: ['Backspace', 8], Menu: ['ContextMenu', 93], Tab: ['Tab', 9] };

// /tmp is not an absolute path on Windows, so Edge rejects the profile directory and never opens
// the debugging port. The mac/linux default stays; win32 falls back to the per-user temp directory.
const PROFILE_DIR = process.platform === 'win32'
  ? (process.env.TEMP || process.cwd()) + '\\scenix-cdp'
  : '/tmp/scenix-cdp';
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars',
  '--no-first-run', `--window-size=${opts.size}`, `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE_DIR}`, 'about:blank'], { stdio: 'ignore' });

let ws, nextId = 1;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evl = async (expression) => {
  // Async probes are the norm now (waiting for a screen to settle before measuring). Without
  // awaitPromise the CDP call hands back the Promise handle itself and the caller sees an empty
  // object instead of the measurement, so the honest value is awaited here.
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    return 'UNCAUGHT ' + JSON.stringify({ text: d.text, desc: d.exception && d.exception.description, val: d.exception && d.exception.value }).slice(0, 400);
  }
  return r.result?.value ?? null;
};

async function main() {
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    if (!target) await sleep(250);
  }
  if (!target) throw new Error('no debugging port');
  ws = new WebSocket(target);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      console.log('  JS ERROR:', m.params.exceptionDetails?.exception?.description
        || m.params.exceptionDetails?.text);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      console.log('  console.error:', (m.params.args || []).map((a) => a.value ?? a.description).join(' ').slice(0, 200));
    }
  };
  await send('Page.enable');
  await send('Runtime.enable');

  await send('Page.navigate', { url });
  await sleep(2500);
  for (const s of opts.seed) {
    const i = s.indexOf('=');
    await evl(`localStorage.setItem(${JSON.stringify(s.slice(0, i))},${JSON.stringify(s.slice(i + 1))})`);
  }
  if (opts.seed.length) { await send('Page.navigate', { url }); await sleep(3000); }
  // Taps run before measurements: a screen that answers slowly (rows fetching, focus settling)
  // must still receive the press, so each tap retries until it finds its target, eight times.
  for (const t of opts.tap) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const point = t.startsWith('text:')
        ? await evl(`(n=>{const l=${JSON.stringify(t.slice(5))};`
          + `const els=Array.from(document.querySelectorAll('button,a,[role=button]'));`
          + `const e=els.find(x=>x.textContent.trim()===l||x.textContent.trim().startsWith(l+' '));`
          + `if(!e)return null;const r=e.getBoundingClientRect();`
          + `return e.offsetParent!==null?[r.x+r.width/2,r.y+r.height/2]:null})(0)`)
        : await evl(`(e=>{if(!e)return null;const r=e.getBoundingClientRect();`
          + `return e.offsetParent!==null?[r.x+r.width/2,r.y+r.height/2]:null})(document.querySelector(${JSON.stringify(t)}))`);
      if (point && Array.isArray(point) && point.length === 2) {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point[0], y: point[1],
          button: 'left', clickCount: 1 }).catch(() => {});
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point[0], y: point[1],
          button: 'left', clickCount: 1 }).catch(() => {});
        console.log('  tapped', t);
        break;
      }
      await sleep(1000);
    }
    await sleep(1200);
  }
  for (const j of opts.js) { console.log('  js:', JSON.stringify(await evl(j)).slice(0, 300)); await sleep(1500); }
  for (const k of opts.key) {
    const [name, code] = KEY[k] || [];
    if (!name) { console.log('  unknown key', k); continue; }
    await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code, key: name }).catch(() => {});
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code, key: name }).catch(() => {});
    await sleep(1000);
  }
  // A row still fetching needs longer than a fixed guess: wait for tiles to actually land.
  for (let i = 0; i < 20; i++) {
    if ((await evl(`document.querySelectorAll('.tile,.card,.poster,.shot').length`)) > 0) break;
    await sleep(700);
  }
  await sleep(1500);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('wrote', out);
  console.log('state', await evl(`JSON.stringify({hash:location.hash,focus:document.activeElement?.className||null,`
    + `tiles:document.querySelectorAll('.tile,.card,.poster,.shot').length,`
    + `rows:document.querySelectorAll('.row,.shelf').length,`
    + `text:document.body.innerText.slice(0,200).replace(/\\n+/g,' | ')})`));
  chrome.kill('SIGKILL');
  process.exit(0);
}
main().catch((e) => { console.error('FAILED', e.message); chrome.kill('SIGKILL'); process.exit(1); });
