/* ==========================================================================
   scripts/mock-hub.mjs - wave 16 proof scaffolding (test only, never shipped).

   The box hub is offline in this environment, and the designed chrome must be
   proven against the HUB-BACKED player (the real <video> path), not the mock
   session. This tiny server answers exactly the two routes the shell probes:
   GET /healthz (the presence probe) and POST /app/v1/play (a seat answer with
   a stream url). It serves no media bytes - the video element exercises the
   chrome states (negotiating, seated, clocks, transport) and the honest
   error line is part of the proof too.

   Usage: node scripts/mock-hub.mjs [--port 8897] [--lag ms]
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
/* r185: --lag delays ONLY the seat answer, leaving media and healthz instant.
   It opens an observation window for dispatch-level proofs (coalesced re-open,
   re-open races) and doubles as the slow-negotiation case for first-frame
   honesty: the shell must look deliberate while the hub is still thinking. */
const lagArg = argv.indexOf('--lag');
const LAG = Number(lagArg >= 0 && argv[lagArg + 1] ? argv[lagArg + 1] : 0);

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type',
};

/* r181: one byte-range parser for the media route. Returns null when the
   header is absent, malformed, multi-range or unsatisfiable, so the caller
   falls back to a full 200 body instead of guessing. */
function parseByteRange(header, total) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!(suffix > 0)) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
  }
  if (start >= total || start > end) return null;
  return { start, end };
}

/* r186: the proof-media owner answers any container a player can be pointed
   at, not only wav. Extension picks content-type; a missing file stays an
   honest 404; everything below (Range, throttle script) is container-blind. */
const MEDIA_TYPES = { '.wav': 'audio/wav', '.webm': 'video/webm', '.mp4': 'video/mp4' };

/* r220: the quality ladder this mock serves. Bands are a delivery promise, not
   a codec fact: every band plays the same 30s proof tone, but each spends its
   byte budget at its own pace (the tier script below), so a lower band stalls
   visibly longer before the element unlocks. Wire truth over codec fiction. */
const TIERS = ['1080p', '720p', '480p'];
/* [burstBytes at 800ms, body-complete ms] - the same completing-body contract
   the slow seat lives by (r216): the element unlocks when the range finishes,
   so the finish time IS the pre-playback stall each band shows. */
const TIER_SCRIPT = { '1080p': [23999, 5000], '720p': [12000, 12000], '480p': [6000, 20000] };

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
      /* "marker" serves the synthetic canvas recording: real video bytes with
         a known second-by-second picture, so first-frame paint and mid-file
         seeks can be photographed instead of argued about. */
      const isMarker = /marker/.test(String(ask.identity || ''));
      /* r220 reshaped: the plain seat serves band-tiered copies and answers a
         'dead' identity with the old absent path, so the honest-failure door
         stays reachable on purpose. */
      const band = TIERS.includes(ask.quality) ? ask.quality : '1080p';
      const isDead = /(^|[^a-z0-9])dead([^a-z0-9]|$)/i.test(String(ask.identity || ''));
      const isPlainTier = !isMarker && !isSlow && !isSilent && !isDead;
      const name = isMarker
        ? 'marker.webm'
        : isSlow || isSilent
          ? 'tone-slow.wav'
          : isDead
            ? 'proof-copy-dead.mp4'
            : `tier-copy-${band}.wav`;
      const seat = {
        identity: ask.identity || 'proof:seat',
        /* The tone stream really is 30s at 8kHz mono; the seat must not claim
           98 minutes over bytes that say otherwise. */
        durationMs: isMarker ? 4 * 1000 : isSlow || isSilent || isPlainTier ? 30 * 1000 : 98 * 60 * 1000,
        fileName: name,
        audioTracks: [
          { id: 'a:0', label: 'Hindi - Stereo', language: 'hin', languageName: 'Hindi', channels: 2, default: true },
          { id: 'a:1', label: 'English - 5.1', language: 'eng', languageName: 'English', channels: 6 },
        ],
        selectedAudio: 'a:0',
        audioMix: { language: 'hin', languageName: 'Hindi' },
        subtitleTracks: [{ id: 's:0', label: 'English', language: 'eng' }],
        /* r220: the quality facts the player's sheet draws from - the ladder
           this mock serves and the band an auto or explicit ask landed on. */
        quality: isPlainTier
          ? { asked: ask.quality || 'auto', applied: band, offered: TIERS }
          : { asked: ask.quality || 'auto', applied: null, offered: [] },
        /* The url points at a path this server does not serve: the element
           exercises its honest error line, which is itself a proof state.
           r177: an identity carrying "slow" asks for the throttled tone
           stream instead - real bytes arriving slower than playback consumes
         them, so the stall chrome is proven on a living network, not only
         on the dead-end error path. r220: the plain seat now carries real
         band-tiered bytes; only a 'dead' identity keeps the absent path. */
        url: isSlow
          ? `/proof-media/tone-slow.wav?start=${startMs}`
          : isSilent
            ? `/proof-media/silent.wav?start=${startMs}`
            : isMarker
              ? `/proof-media/marker.webm?start=${startMs}`
              : isDead
                ? `/proof-media/absent.mp4?start=${startMs}`
                : `/proof-media/tier-${band}.wav?start=${startMs}`,
        probe: { fileName: name },
        /* r212 P6: episode-rail facts for the two real-byte seats. The marker
           copy carries a sub-two-second opening-title window and points at the
           slow seat as its next episode; the slow seat carries a four-second
           window and no next - the mock playlist honestly ends there. */
        ...(isMarker
          ? {
            intro: { start: 0, end: 1.5 },
            next: { identity: 'hub:slow-tone', title: 'Slow tone stream - Ep 2', durationMs: 30000 },
          }
          : isSlow
            ? { intro: { start: 1, end: 4 } }
            : {}),
      };
      const reply = () => {
        res.writeHead(200, { 'content-type': 'application/json', ...CORS });
        res.end(JSON.stringify(seat));
      };
      if (LAG > 0) setTimeout(reply, LAG);
      else reply();
    });
    return;
  }
  const mediaExt = path.extname(url.pathname);
  if (url.pathname.startsWith('/proof-media/') && MEDIA_TYPES[mediaExt]) {
    const tierHit = /tier-(1080p|720p|480p)\.wav/.exec(url.pathname);
    /* Tier copies ride the tone bytes under their own names - the wire stays
       honest about what the element actually decodes. */
    const srcName = /silent|tier-(1080p|720p|480p)\.wav/.test(url.pathname) ? 'tone-slow.wav' : path.basename(url.pathname);
    const file = path.join(MEDIA_DIR, srcName);
    if (!fs.existsSync(file)) {
      res.writeHead(404, { 'content-type': 'application/json', ...CORS });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const total = fs.statSync(file).size;
    /* r181: honour Range. A seek used to re-buffer the whole file from zero
       because this route always answered 200 with the full body and never
       advertised ranges; mid-playback seeks therefore read as a restart. One
       owning window [start,end] below serves plain, throttled and silent
       copies alike, and every response advertises accept-ranges. */
    const want = parseByteRange(req.headers.range, total);
    const start = want ? want.start : 0;
    const end = want ? want.end : total - 1;
    const head = {
      'content-type': MEDIA_TYPES[mediaExt],
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      ...CORS,
    };
    if (want) head['content-range'] = `bytes ${start}-${end}/${total}`;
    head['content-length'] = String(end - start + 1);
    res.writeHead(want ? 206 : 200, head);
    /* Node defers header transmission until the first body write; a streaming
       proof server must not hold the handshake hostage to the throttle script. */
    res.flushHeaders();
    console.log(`[media] ${want ? 206 : 200} ${path.basename(url.pathname)} bytes=${start}-${end}/${total} range=${req.headers.range || '-'}`);
    const fd = fs.openSync(file, 'r');
    const readAt = (offset, length) => {
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, offset);
      return buf;
    };
    const pump = (from, to) => {
      let off = from;
      while (off <= to) {
        const n = Math.min(65536, to - off + 1);
        res.write(readAt(off, n));
        off += n;
      }
      return off;
    };
    const closeUp = () => {
      res.end();
      fs.closeSync(fd);
    };
    if (/slow/.test(url.pathname)) {
      /* Throttle script, wall-clock ms from request: a 24000-byte burst (1.5s of
         playback at 16000 B/s) lands early, the wire then goes quiet for ~25s
         so the buffer drains mid-playback into waiting/stalled no matter when
         the viewer presses play inside the burst tail, and the remainder
         floods home to prove recovery. Ranged requests pace their own window
         the same way, so a seek resumes with burst-then-flood honesty. */
      let sentTo = start - 1;
      /* r216 shapes-matrix ruling: on this headless Edge build a media response
         that is still INCOMPLETE (socket open, bytes arriving in pieces) never
         feeds the demuxer - readyState stays 0 no matter how the bytes land
         (primer-at-commit stalls, chunked trickle stalls, nothing-at-commit
         stalls) - while a body that completes in one piece parses fine even
         after a silent gap. Completing the range is what unlocks the element,
         so the 26s flood is also the recovery beat; do not "prime" here again. */
      setTimeout(() => {
        sentTo = pump(start, Math.min(end, start + 23999));
      }, 800);
      setTimeout(() => {
        if (sentTo < end) pump(sentTo + 1, end);
        closeUp();
      }, 26000);
      return;
    }
    if (/silent/.test(url.pathname)) {
      /* Silence plateau: headers land now, every byte waits 600s so the element
         sits in waiting/stalled the whole window instead of draining a burst.
         The window outlives any commit lag seen in headless proof runs, so the
         stalled chrome can be photographed without racing the renderer. */
      setTimeout(() => {
        pump(start, end);
        closeUp();
      }, 600000);
      return;
    }
    if (tierHit) {
      /* Band script, same completing-body contract as the slow seat (r216):
         an early burst lands at 800ms, then the body completes at the band's
         finish time - that gap IS the pre-playback stall each band shows, so
         three bands unlock at three visibly different paces. The sheet's
         quality chips change what the wire does, not just what it says. */
      const [burstBytes, finishMs] = TIER_SCRIPT[tierHit[1]];
      let sentTo = start - 1;
      setTimeout(() => {
        sentTo = pump(start, Math.min(end, start + burstBytes));
      }, 800);
      setTimeout(() => {
        /* pump() returns the offset ONE PAST the last byte written, so the
           remainder resumes AT sentTo - a sentTo+1 here would drop a byte per
           window and leave the body one short of its content-length. */
        if (sentTo <= end) pump(sentTo, end);
        closeUp();
      }, finishMs);
      return;
    }
    pump(start, end);
    closeUp();
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json', ...CORS });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock-hub listening on http://127.0.0.1:${PORT} (healthz + /app/v1/play)`);
});
