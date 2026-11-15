#!/usr/bin/env node
/*
 * Freshness of what the add-on layer replays from memory.
 *
 * A catalog entry for a film is true for months. A list of available copies is a photograph of a swarm:
 * the same title answered 218 copies one minute and had lost the peers of every copy the hub chose by the
 * next, so "nothing plays" with nothing broken in the pipe. That is why stream answers age out on their own
 * clock here, and why this is checked rather than assumed — a rule that quietly reverts to one TTL for
 * everything would put the household back into trusting hours-old swarms.
 */
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const addons = require(path.join(ROOT, 'hub/core/addons.js'));
const { ttlFor } = addons.util;
const L = addons.limits;

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// The two key shapes the cache actually holds (a redirect-review prefix plus the addon's own URL).
const STREAM_KEY = 'public https://torrentio.strem.fun/sizefilter=200MB-1.5GB/stream/movie/imdb:tt0000001.json';
const META_KEY = 'public https://v3-cinemeta.strem.io/meta/movie/imdb:tt0000001.json';
const SUB_KEY = 'public https://opensubtitles-v3.strem.io/subtitles/movie/imdb:tt0000001/eng.json';

const streamTtl = ttlFor({ streams: [{ title: 'Copy A', externalUrl: 'magnet:?x' }] }, STREAM_KEY);
const metaTtl = ttlFor({ meta: { name: 'A Film' } }, META_KEY);
const emptyStream = ttlFor({ streams: [] }, STREAM_KEY);
const subTtl = ttlFor({ subtitles: [] }, SUB_KEY);

record('an available-copy list is replayed for less time than a catalog entry',
  streamTtl < metaTtl, `stream=${Math.round(streamTtl / 60000)}min meta=${Math.round(metaTtl / 60000)}min`);
record('the shorter rule never outlives the catalog rule it sits under',
  streamTtl <= L.TTL_MS && L.STREAM_TTL_MS > 0 && L.STREAM_TTL_MS <= L.TTL_MS,
  `STREAM_TTL_MS=${L.STREAM_TTL_MS} TTL_MS=${L.TTL_MS}`);
record('an empty answer is re-asked within minutes, not hours',
  emptyStream <= Math.min(L.TTL_MS, L.EMPTY_TTL_MS),
  `empty stream answer replays for ${Math.round(emptyStream / 1000)}s`);
record('subtitles and metadata keep the old rule — only copy lists changed',
  metaTtl === L.TTL_MS && subTtl === L.TTL_MS, `meta=${metaTtl} subs=${subTtl}`);
record('an operator can set the copy-list window without touching code',
  L.STREAM_TTL_MS === Number(process.env.ADDON_STREAM_TTL_MS || 45 * 60 * 1000),
  `ADDON_STREAM_TTL_MS=${process.env.ADDON_STREAM_TTL_MS || '(default)'} -> ${L.STREAM_TTL_MS}ms`);

// The per-source health view a Settings screen would show: it must not throw on an uninitialised hub, and
// every row it does produce has to say which of the three states that source is in.
const rows = addons.shelfReport();
const STATES = ['answering', 'refusing', 'unreachable'];
record('shelfReport returns rows and survives an empty install',
  Array.isArray(rows) && rows.every((r) => STATES.includes(r.state) && typeof r.host === 'string'),
  `${rows.length} sources`);

const bad = results.filter((r) => !r.ok);
if (bad.length) console.log('failed: ' + bad.map((b) => b.name).join(' | '));
process.exit(bad.length ? 1 : 0);
