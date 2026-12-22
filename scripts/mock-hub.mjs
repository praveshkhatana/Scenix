/* ==========================================================================
   scripts/mock-hub.mjs - wave 16 proof scaffolding (test only, never shipped).

   The box hub is offline in this environment, and the designed chrome must be
   proven against the HUB-BACKED player (the real <video> path), not the mock
   session. This tiny server answers exactly the two routes the shell probes:
   GET /healthz (the presence probe) and POST /app/v1/play (a seat answer with
   a stream url). It serves no media bytes - the video element exercises the
   chrome states (negotiating, seated, clocks, transport) and the honest
   error line is part of the proof too.

   Usage: node scripts/mock-hub.mjs [--port 8897]
   ========================================================================== */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.join(HERE, 'proof-media');

const argv = process.argv.slice(2);
const portArg = argv.indexOf('--port');
const PORT = Number(portArg >= 0 && argv[portArg + 1] ? argv[portArg + 1] : process.env.PORT || 8897);

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type',
};

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  const url = new URL(req.url, 'http://localhost');
  /* The ?hub= override is the probe URL AND the request base: the shell
     fetches the override for the probe and appends endpoint paths to it.
     Pointing ?hub= at this origin means the root must answer the probe too. */
  if (url.pathname === '/healthz' || url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'application/json', ...CORS });
    res.end(JSON.stringify({ ok: true, hubVersion: '0.0-proof', mode: 'mock-hub' }));
    return;
  }
  if (url.pathname === '/app/v1/play' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let ask = {};
      try { ask = JSON.parse(body || '{}'); } catch { /* empty body: seat from zero */ }
      const startMs = Number(ask.positionMs) || 0;
      const isSlow = /slow/.test(String(ask.identity || ''));
      /* "silent" keeps the socket open writing nothing for 600s: a stable
         starvation plateau the stall chrome can be photographed on without
         racing the renderer, then floods so recovery is a stable plateau too. */
      const isSilent = /silent/.test(String(ask.identity || ''));
      const name = isSlow || isSilent ? 'tone-slow.wav' : 'proof-copy-1080p.mp4';
      const seat = {
        identity: ask.identity || 'proof:seat',
        /* The tone stream really is 30s at 8kHz mono; the seat must not claim
           98 minutes over bytes that say otherwise. */
        durationMs: isSlow || isSilent ? 30 * 1000 : 98 * 60 * 1000,
        fileName: name,
        audioTracks: [
          { id: 'a:0', label: 'Hindi - Stereo', language: 'hin', languageName: 'Hindi', channels: 2, default: true },
          { id: 'a:1', label: 'English - 5.1', language: 'eng', languageName: 'English', channels: 6 },
        ],
        selectedAudio: 'a:0',
        audioMix: { language: 'hin', languageName: 'Hindi' },
        subtitleTracks: [{ id: 's:0', label: 'English', language: 'eng' }],
        /* The url points at a path this server does not serve: the element
           exercises its honest error line, which is itself a proof state.
           r177: an identity carrying "slow" asks for the throttled tone
           stream instead - real bytes arriving slower than playback consumes
           them, so the stall chrome is proven on a living network, not only
           on the dead-end error path. */
        url: isSlow
          ? `/proof-media/tone-slow.wav?start=${startMs}`
          : isSilent
            ? `/proof-media/silent.wav?start=${startMs}`
            : `/proof-media/absent.mp4?start=${startMs}`,
        probe: { fileName: name },
      };
      res.writeHead(200, { 'content-type': 'application/json', ...CORS });
      res.end(JSON.stringify(seat));
    });
    return;
  }
  if (url.pathname.startsWith('/proof-media/') && url.pathname.endsWith('.wav')) {
    const srcName = /silent/.test(url.pathname) ? 'tone-slow.wav' : path.basename(url.pathname);
    const file = path.join(MEDIA_DIR, srcName);
    if (!fs.existsSync(file)) {
      res.writeHead(404, { 'content-type': 'application/json', ...CORS });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const total = fs.statSync(file).size;
    res.writeHead(200, {
      'content-type': 'audio/wav',
      'content-length': String(total),
      'cache-control': 'no-store',
      ...CORS,
    });
    if (/slow/.test(url.pathname)) {
      /* Throttle script, wall-clock ms from request: a 24000-byte burst (1.5s of
         playback at 16000 B/s) lands early, the wire then goes quiet for ~25s
         so the buffer drains mid-playback into waiting/stalled no matter when
         the viewer presses play inside the burst tail, and the remainder
         floods home to prove recovery. */
      const fd = fs.openSync(file, 'r');
      const readAt = (offset, length) => {
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, offset);
        return buf;
      };
      setTimeout(() => {
        let off = 0;
        while (off < 24000 && off < total) {
          const n = Math.min(65536, 24000 - off, total - off);
          res.write(readAt(off, n));
          off += n;
        }
      }, 800);
      setTimeout(() => {
        let off = 24000;
        while (off < total) {
          const n = Math.min(65536, total - off);
          res.write(readAt(off, n));
          off += n;
        }
        res.end();
        fs.closeSync(fd);
      }, 26000);
      return;
    }
    if (/silent/.test(url.pathname)) {
      /* Silence plateau: headers land now, every byte waits 600s so the element
         sits in waiting/stalled the whole window instead of draining a burst.
         The window outlives any commit lag seen in headless proof runs, so the
         stalled chrome can be photographed without racing the renderer. */
      const fd = fs.openSync(file, 'r');
      setTimeout(() => {
        let off = 0;
        while (off < total) {
          const buf = Buffer.alloc(Math.min(65536, total - off));
          fs.readSync(fd, buf, 0, buf.length, off);
          res.write(buf);
          off += buf.length;
        }
        res.end();
        fs.closeSync(fd);
      }, 600000);
      return;
    }
    fs.createReadStream(file).pipe(res);
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json', ...CORS });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock-hub listening on http://127.0.0.1:${PORT} (healthz + /app/v1/play)`);
});
