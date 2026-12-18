/* ==========================================================================
   scripts/hubproxy.mjs - wave 13 proof relay (test scaffolding, not app code).

   The hub's CSRF hygiene is correct: POST /app/v1/play answers 403 to any
   Origin header that is not its own, and a browser always sends Origin on a
   cross-origin POST. A dev-server shell therefore cannot prove playback
   against a remote hub directly. This relay exists for proofs only: it
   forwards every request to the box, strips the Origin header on the way
   out, and adds wildcard CORS headers on the way back. The shell never
   ships or imports it; the ?hub= target in a proof run points at it.
   ========================================================================== */
import http from 'node:http';

const HUB = { host: '192.168.0.24', port: 8788 };
const LISTEN_PORT = 8898;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,range,accept-encoding,origin',
  'access-control-expose-headers': 'content-range,accept-ranges,content-length',
};

/* The upstream Host header must name the hub; the browser's Origin must die. */
function upstreamHeaders(src) {
  const out = { ...src };
  delete out.origin;
  delete out.host;
  out.host = `${HUB.host}:${HUB.port}`;
  return out;
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  const upstream = http.request(
    {
      host: HUB.host,
      port: HUB.port,
      path: req.url,
      method: req.method,
      headers: upstreamHeaders(req.headers),
    },
    (ures) => {
      const headers = { ...CORS };
      for (const [k, v] of Object.entries(ures.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'access-control-allow-origin') continue;
        headers[k] = v;
      }
      res.writeHead(ures.statusCode || 502, headers);
      ures.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { ...CORS, 'content-type': 'text/plain' });
    }
    res.end(`relay error: ${err.message}`);
  });
  req.pipe(upstream);
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  console.log(`hub relay listening on 127.0.0.1:${LISTEN_PORT} -> ${HUB.host}:${HUB.port}`);
});