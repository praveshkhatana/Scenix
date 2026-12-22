/* ==========================================================================
   packages/shell-web/seek-thumbs.js - scrub-bar frame previews.

   Netflix case study, player beat: while the hand rests on or drags the
   scrub bar, a small floating panel shows the frame at that instant instead
   of asking the viewer to guess from time alone. The player screen stages
   the doors (wrap, range input, honest clocks); this module owns every rule
   of the preview itself:

   - Frame truth: a hidden sibling video samples the SAME url the stage
     plays, seeks to the hovered instant and draws a cover-cropped frame
     onto a 160x90 canvas. Nothing is invented: no sample, no pixel.
   - Honest absence: a tainted canvas (remote origin without CORS headers),
     a dead duration, or a stream that refuses seeks simply keeps the panel
     hidden forever - the bar behaves exactly as before the layer existed.
   - Layered honesty (r207): the time label is instant truth and appears the
     moment the hand lands; the frame canvas reveals only after the CURRENT
     copy has drawn one pixel of itself. An unseekable or audio-only seat
     therefore gets a compact time bubble, never an empty grey plate
     pretending to be picture.
   - Offset truth: displayed time equals sampler currentTime plus the hub
     re-open offset the player already computes, so the label always matches
     the two clocks flanking the bar.
   - Throttle: at most one seek per 120ms and one draw per 0.2s of content;
     a generation counter drops stale answers when the hand moves fast.
   - Parity: mouse hover, touch drag (pointermove during the gesture) and
     keyboard arrows (range input events) all ride one show path.
   ========================================================================== */

import { clock } from '../core/mock-source.js';

const FRAME_W = 160;
const FRAME_H = 90;
const MIN_SEEK_MS = 120;
const MIN_CONTENT_S = 0.2;
const SEEK_TIMEOUT_MS = 450;
const EDGE_PX = 6;

export function attachSeekThumbs(opts) {
  const { wrap, seek, getVideo, getOffset, getDuration } = opts;

  let box = null;
  let lab = null;
  let cvs = null;
  let ctx = null;
  let sampler = null;
  let dead = false;      /* tainted canvas: the layer never paints again */
  let trialDone = false; /* readback probe ran for the current src */
  let gen = 0;
  let lastDrawnS = -1;
  let lastSeekAt = 0;
  let pressed = false;
  let lastErr = '';
  /* Canvas taint rule, learned the hard way: a media element WITHOUT the
     crossorigin attribute taints the canvas even when the hub sends
     access-control-allow-origin - the fetch itself must run in CORS mode.
     So the sampler asks for CORS first; a host that refuses the CORS-mode
     load errors out, and we retry once bare (no-cors loads always play, the
     readback probe then retires the layer honestly). */
  let corsMode = true;
  let bareRetryUsed = false;

  const build = () => {
    box = document.createElement('div');
    box.className = 'sc-player__thumb';
    box.hidden = true;
    box.setAttribute('aria-hidden', 'true');
    const canvas = document.createElement('canvas');
    canvas.className = 'sc-player__thumb-frame';
    /* Hidden until this copy draws its first pixel: see the layered-honesty
       rule at the top of the file. A fresh src re-hides it below. */
    canvas.hidden = true;
    canvas.width = String(FRAME_W);
    canvas.height = String(FRAME_H);
    cvs = canvas;
    lab = document.createElement('span');
    lab.className = 'sc-player__thumb-time';
    lab.textContent = '--:--';
    box.append(canvas, lab);
    wrap.append(box);
    ctx = canvas.getContext('2d');
  };

  const ensureSampler = () => {
    const v = getVideo();
    if (!v || !v.currentSrc) return null;
    if (!sampler) {
      sampler = document.createElement('video');
      sampler.muted = true;
      sampler.playsInline = true;
      sampler.preload = 'auto';
      if (corsMode) sampler.crossOrigin = 'anonymous';
      sampler.addEventListener('error', () => {
        if (corsMode && !bareRetryUsed && sampler) {
          bareRetryUsed = true;
          corsMode = false;
          sampler.removeAttribute('crossorigin');
          sampler.src = getVideo().currentSrc;
        }
      });
      sampler.src = v.currentSrc;
    } else if (sampler.src !== v.currentSrc) {
      /* A hub re-open seated a fresh copy: reset verdicts alongside it. */
      sampler.src = v.currentSrc;
      trialDone = false;
      lastDrawnS = -1;
      if (cvs) cvs.hidden = true; /* a new copy owes its first pixel again */
    }
    return sampler;
  };

  /* Resolves true on a landed seek, false on timeout; either way the caller
     re-checks what actually matters (frame size) before drawing. */
  const waitSeeked = (el) => new Promise((resolve) => {
    let settled = false;
    const fin = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      el.removeEventListener('seeked', onS);
      resolve(ok);
    };
    const onS = () => fin(true);
    const timer = setTimeout(() => fin(false), SEEK_TIMEOUT_MS);
    el.addEventListener('seeked', onS);
  });

  const request = async (tShow) => {
    if (dead) return;
    const d = getDuration();
    if (!(d > 0)) return;
    const local = tShow - getOffset();
    if (!isFinite(local) || local < 0 || local > d) return;
    const s = ensureSampler();
    if (!s) return;
    const now = performance.now();
    if (now - lastSeekAt < MIN_SEEK_MS && Math.abs(local - lastDrawnS) < MIN_CONTENT_S) return;
    lastSeekAt = now;
    const myGen = ++gen;
    try {
      s.currentTime = local;
    } catch (e) {
      lastErr = String(e);
      return; /* an unseekable copy lands here: silent, honest */
    }
    const ok = await waitSeeked(s);
    if (myGen !== gen || dead) return;
    const vw = s.videoWidth;
    const vh = s.videoHeight;
    if (!ok || !vw || !vh) return;
    const scale = Math.max(FRAME_W / vw, FRAME_H / vh);
    const sw = FRAME_W / scale;
    const sh = FRAME_H / scale;
    ctx.drawImage(s, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, FRAME_W, FRAME_H);
    if (cvs && cvs.hidden) cvs.hidden = false; /* sampled truth earned its plate */
    if (!trialDone) {
      trialDone = true;
      try {
        ctx.getImageData(0, 0, 1, 1);
      } catch (e) {
        lastErr = String(e);
        /* Cross-origin pixels we may not read: retire the whole layer. */
        dead = true;
        box.remove();
        box = null;
        sampler.remove();
        sampler = null;
        return;
      }
    }
    lastDrawnS = local;
  };

  const place = (xFracPx) => {
    const rect = wrap.getBoundingClientRect();
    const half = (box && box.offsetWidth ? box.offsetWidth : FRAME_W) / 2;
    const max = Math.max(half + EDGE_PX, rect.width - half - EDGE_PX);
    const x = Math.min(Math.max(xFracPx, half + EDGE_PX), max);
    box.style.left = `${Math.round(x)}px`;
  };

  const knobX = () => {
    const max = Math.max(1, Number(seek.max));
    const rect = wrap.getBoundingClientRect();
    return (Number(seek.value) / max) * rect.width;
  };

  const open = () => {
    if (!box) build();
    box.hidden = false;
  };
  const close = () => {
    gen++;
    if (box) box.hidden = true;
  };

  /* The clocks flanking the bar own nothing here: this label mirrors the
     hovered instant from the first pointer move, frame or no frame. */
  const setTime = (tShow) => {
    lab.textContent = clock(Math.floor(tShow));
  };

  const hoverAt = (clientX) => {
    const rect = wrap.getBoundingClientRect();
    const frac = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    place(frac * rect.width);
    const d = getDuration();
    if (!(d > 0)) return;
    setTime(frac * d);
    request(frac * d);
  };

  wrap.addEventListener('pointerenter', (e) => {
    open();
    hoverAt(e.clientX);
  });
  wrap.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' && !pressed) return;
    open();
    hoverAt(e.clientX);
  });
  wrap.addEventListener('pointerdown', (e) => {
    pressed = true;
    open();
    hoverAt(e.clientX);
  });
  wrap.addEventListener('pointerup', (e) => {
    pressed = false;
    if (e.pointerType !== 'mouse') close();
  });
  wrap.addEventListener('pointercancel', () => {
    pressed = false;
    close();
  });
  wrap.addEventListener('pointerleave', () => {
    if (!pressed) close();
  });

  /* Drag and keyboard both fire input on the range; the frame follows the
     committed value, not the pointer, so arrow keys get parity for free. */
  seek.addEventListener('input', () => {
    const d = getDuration();
    const max = Math.max(1, Number(seek.max));
    open();
    place(knobX());
    if (d > 0) setTime((Number(seek.value) / max) * d);
    request((Number(seek.value) / max) * d);
  });

  if (opts.debug) {
    window.__thumbDbg = () => ({ dead, trialDone, box: Boolean(box), drawn: lastDrawnS, err: lastErr });
  }
}