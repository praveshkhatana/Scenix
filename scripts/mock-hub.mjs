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
      const seat = {
        identity: ask.identity || 'proof:seat',
        durationMs: 98 * 60 * 1000,
        fileName: 'proof-copy-1080p.mp4',
        audioTracks: [
          { id: 'a:0', label: 'Hindi - Stereo', language: 'hin', languageName: 'Hindi', channels: 2, default: true },
          { id: 'a:1', label: 'English - 5.1', language: 'eng', languageName: 'English', channels: 6 },
        ],
        selectedAudio: 'a:0',
        audioMix: { language: 'hin', languageName: 'Hindi' },
        subtitleTracks: [{ id: 's:0', label: 'English', language: 'eng' }],
        /* The url points at a path this server does not serve: the element
           exercises its honest error line, which is itself a proof state. */
        url: `/proof-media/absent.mp4?start=${startMs}`,
        probe: { fileName: 'proof-copy-1080p.mp4' },
      };
      res.writeHead(200, { 'content-type': 'application/json', ...CORS });
      res.end(JSON.stringify(seat));
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json', ...CORS });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock-hub listening on http://127.0.0.1:${PORT} (healthz + /app/v1/play)`);
});
