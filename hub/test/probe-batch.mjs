import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = await mkdtemp(join(tmpdir(), 'scenix-probe-batch-'));
try {
  process.env.PROBE_FILE = join(directory, 'probe-cache.json');
  process.env.PROBE_ENABLED = '1';
  const url = 'https://media.example.com/movie.mp4';
  const key = createHash('sha1').update(url + '\n').digest('hex').slice(0, 16);
  await writeFile(process.env.PROBE_FILE, JSON.stringify({
    entries: { [key]: { url, ok: true, status: 206, bytes: 256000, checkedAt: Date.now() } },
  }));
  const { default: probe } = await import('../core/probe.js');
  const [publicCopy, privateCopy] = await probe.probeAll([url, 'http://127.0.0.1/video']);
  assert.equal(publicCopy?.bytes, 256000, 'public search sources receive their cached probe results');
  assert.equal(privateCopy, null, 'batch probing refuses private sources');
} finally {
  await rm(directory, { recursive: true, force: true });
}
