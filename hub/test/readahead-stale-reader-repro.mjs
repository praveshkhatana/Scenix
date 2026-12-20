import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenix-stale-reader-'));
process.env.DATA_DIR = dataDir;
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const settings = require(path.join(root, 'hub', 'core', 'settings.js'));
const readahead = require(path.join(root, 'hub', 'core', 'readahead.js'));
settings.set({ playback: { readAhead: true, readAheadMB: 8, readAheadSec: 30, readAheadCopies: 2 } });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await delay(10);
  }
  throw new Error('timed out waiting for reader state');
}

const requests = [];
const server = http.createServer((req, res) => {
  const match = /bytes=(\d+)-/.exec(String(req.headers.range || ''));
  const start = match ? Number(match[1]) : 0;
  requests.push({ start, req, res });
  res.writeHead(206, {
    'Content-Type': 'application/octet-stream',
    'Content-Range': `bytes ${start}-999999/1000000`,
    'Content-Length': '900000',
    'Accept-Ranges': 'bytes',
  });
  res.write(Buffer.alloc(16, start === 0 ? 65 : 66));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/media.mkv`;
let copy;
try {
  copy = readahead.acquire({ hash: 'stale-reader-repro', fileId: 1, engineUrl: url });
  assert.ok(copy, 'engine copy should be acquired');
  copy.openReader(0);
  await waitFor(() => requests.length === 1 && copy.up);
  const oldUp = copy.up;
  const oldReq = copy.req;
  const oldEvents = [];
  for (const event of ['end', 'error', 'close', 'aborted']) oldUp.on(event, () => oldEvents.push(event));

  copy.seekTo(100);
  await waitFor(() => requests.length === 2 && copy.up);
  const newUp = copy.up;
  const newReq = copy.req;
  assert.notEqual(newUp, oldUp, 'seek must open a new response');
  assert.notEqual(newReq, oldReq, 'seek must open a new request');

  // A response destroyed by seek can still deliver its terminal event after the replacement exists.
  // The old handler must not tear down the replacement reader.
  oldUp.emit('end');
  await delay(30);
  console.log(JSON.stringify({
    oldEvents,
    requests: requests.map((entry) => entry.start),
    sameRequest: copy.req === newReq,
    sameResponse: copy.up === newUp,
    active: copy.isActive(),
    error: copy.error,
  }));
  assert.ok(copy.req === newReq, 'late end from old response closed the new request');
  assert.ok(copy.up === newUp, 'late end from old response closed the new response');
  assert.equal(copy.isActive(), true, 'new reader should remain active');
  console.log('STALE READER REPRO OK');
} finally {
  if (copy) readahead.drop(copy, 'test cleanup');
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
}
