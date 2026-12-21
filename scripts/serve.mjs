#!/usr/bin/env node
/*
 * scripts/serve.mjs - the tiny static server for walking the v2 shell locally.
 *
 * Serves the worktree root (run it from there) so every package resolves by relative path the way
 * index.html writes it. Default port 8899; pass --port <n> or PORT=<n> to change it. Responses carry
 * Cache-Control: no-store so a webshot run always sees the code on disk, never a cached copy.
 *
 * Usage: node scripts/serve.mjs [--port 8899]
 * Then walk: http://127.0.0.1:8899/packages/shell-web/index.html
 */
import { createServer } from 'node:http';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

const argv = process.argv.slice(2);
const portArg = argv.indexOf('--port');
const PORT = Number(portArg >= 0 && argv[portArg + 1] ? argv[portArg + 1] : process.env.PORT || 8899);
const ROOT = normalize(process.cwd());

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    let rel = decodeURIComponent(url.pathname);
    /* The shell asks same-origin for /app/v1/*; a static-only walk would answer 404 and the shell
       would fall back to its mock fixtures, hiding every real-data parity question. Relay those calls
       to a live hub so the pixels being compared are the product's, not a fixture's. */
    /* The shell decides live-vs-mock by probing /healthz before it trusts /app/v1/*, so the relay
       has to carry that path too or a perfectly reachable hub still reads as offline. */
    if (rel.startsWith('/app/') || rel === '/healthz') {
      const hubBase = process.env.HUB_ORIGIN || 'http://127.0.0.1:8788';
      /* Same hygiene scripts/hubproxy.mjs owns for proofs: the browser's
         Origin header describes the RELAY, not the shell-to-hub contract, so
         it must die on the way out or the hub's CSRF guard answers every POST
         copy request 403 even though the shell walks same-origin here. */
      const fwd = { ...req.headers };
      delete fwd.origin;
      fwd.host = new URL(hubBase).host;
      const upstream = http.request(`${hubBase}${url.pathname}${url.search}`, {
        method: req.method,
        headers: fwd,
      }, (up) => {
        res.writeHead(up.statusCode || 200, up.headers);
        up.pipe(res);
      });
      upstream.on('error', () => {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('hub unreachable');
      });
      req.pipe(upstream);
      return;
    }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = normalize(join(ROOT, rel));
    // Traversal guard: the resolved path must stay inside the worktree root.
    if (file !== ROOT && !file.startsWith(ROOT + sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 outside root');
      return;
    }
    const data = await readFile(file);
    const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('404 not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`scenix v2 shell serving ${ROOT} at http://127.0.0.1:${PORT}/packages/shell-web/index.html`);
});
