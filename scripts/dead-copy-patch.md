# The served-anyway defect: exact patch for `hub/index.js`

Not applied. `hub/index.js` is owned by the lead. Two hunks, in file order. Line numbers are from the
tree at the time of writing (`HEAD 5b824ae`) and are the anchor, not the authority — match on content.

## What the defect is, in one sentence

The walk measures every copy honestly and correctly; when no copy clears its bitrate bar, the fallback
at line 4842 hands the **best of the failures** to the viewer, and "best of the failures" includes copies
this very press measured at **0.0 Mbps over 4080 ms**. `slow=true` is computed correctly and then ignored
by the decision that follows it.

The live evidence for `imdb:tt34890576` is this exact path:

```
PLAY RATE MEASURED … 4.59 GB  mbps=0.4 need=5.6 windows=[{0.4,valid},{0.5,valid}] bufferedMB=0.3
PLAY PREBUFFER    … 4.59 GB  MB=0.4 sec=1 ms=1 complete=false targetMB=10
PLAY PICK         … slow=true warming=false tried=7
```

Four copies measured at ~0 against needs of 0.5–5.6 Mbps. `tried=7` proves the walk **did** walk. The
0.4 Mbps copy never filled even a 10 MB cushion. Line 4842 offered it as the least-bad failure and line
4934 served it.

## Why the walk itself is not the bug (answering "should it keep walking?")

It already keeps walking, and it is already bounded. Three separate stops exist, all correct:

- `PLAY_MAX_TRIES = 6` (line 196) only decides how many seats go in the **hot queue**; the rest become
  `spare` (line 3984) and are woken by later presses. It is not a cap on `tried`.
- `PLAY_MEASURE_BUDGET_MS = 4000` (line 247) stops opening **new timed windows** once one window is paid
  (line 4575). This is where the live log's `"not timed in this press — 1 other copy was measured"` comes
  from, and it is why `tried` reaches 7 while only 1–2 copies were actually timed. **The walk was told to
  stop measuring, so it cannot know the untried copies are any better.**
- `PLAY_TOTAL_BUDGET_MS = 8000` (line 200) bounds the press; the live press reported `total=23163ms`
  because the 8 s budget governs the walk (`walk=8650ms`) and the pre-roll and rules add on top.

So "keep walking" is not the fix: the walk has already spent its measuring budget and the untried seats
are unmeasured, not known-good. **Making the walk walk further would convert a 23 s stall into a 40 s
stall.** The honest repair is at the moment of decision.

## Hunk 1 — `hub/index.js` around line 4835–4842

Do not let a fallback that was measured at zero be chosen as though it were merely unlucky.

### Old content (lines 4835–4842, exact)

```js
  const scored = [tooSlow, slowGateway].filter(Boolean).map((f) => ({
    f,
    bytes: (f.o && f.o.measuredBytes) || 0,
    seeders: Number(f.cand && f.cand.seeders) || 0,
    size: Number(f.cand && f.cand.sizeBytes) || Infinity,
  }));
  scored.sort((x, y) => (y.bytes - x.bytes) || (y.seeders - x.seeders) || (x.size - y.size));
  const fallback = (scored[0] && scored[0].f) || lastResort;
```

### New content

```js
  const scored = [tooSlow, slowGateway].filter(Boolean).map((f) => ({
    f,
    bytes: (f.o && f.o.measuredBytes) || 0,
    seeders: Number(f.cand && f.cand.seeders) || 0,
    size: Number(f.cand && f.cand.sizeBytes) || Infinity,
  }));
  scored.sort((x, y) => (y.bytes - x.bytes) || (y.seeders - x.seeders) || (x.size - y.size));
  // The sort above prefers the copy that moved the most bytes, and a copy that moved ZERO bytes is still
  // eligible. That is the whole bug: a copy this press watched deliver nothing, over a window it paid for,
  // is not "the best of a bad lot" — it is a copy the hub has already proven cannot carry the picture, and
  // handing it over spends the viewer's patience twice (once measuring it, once discovering it on the TV).
  // It stays a legal answer only when nothing at all is known against it: `measuredBytes` missing means no
  // timed window ever ran on this seat, which is an absence of evidence and not evidence of absence.
  const priced = scored.find((x) => (x.f.o && x.f.o.measuredBytes) > 0) || null;
  const unpriced = scored.find((x) => !(x.f.o && x.f.o.measuredBytes > 0)) || null;
  const fallback = (priced && priced.f) || (unpriced && unpriced.f) || lastResort;
```

This alone does **not** fix the live case — in the live log *every* copy measured ~0, so `priced` is null
and `unpriced` still yields a dead copy. That is deliberately hunk 2's job, because "all copies are dead"
and "one copy is dead" need different sentences.

## Hunk 2 — `hub/index.js` around line 4934–4938

When the fallback is a copy this press measured at (or near) zero, refuse with the cause instead of
serving it. This is the refusal the codebase principle demands: name the copy, the rate, the window, and
what the file needs.

### Old content (lines 4934–4938, exact)

```js
  if (!out && fallback) {
    out = fallback.o;
    source = fallback.cand;
    tried.push('nothing better than ' + labelOf(source));
  }
```

### New content

```js
  if (!out && fallback) {
    // Every copy on this title was priced and none of them can carry it. Serving the least-bad one is how
    // a measured 0.0 Mbps copy reached a television and froze 73 minutes into a film. A 0 Mbps measurement
    // is not a slow copy, it is a copy that is not there; the difference between this and the warming
    // answer is that warming is a promise time can keep and this is not.
    const fb = fallback.o || {};
    const fbMbps = Number(fb.measuredMbps);
    const fbNeed = Number(fb.neededMbps);
    const neverMoved = !(Number(fb.measuredBytes) > 0);
    if (Number.isFinite(fbMbps) && fbMbps < 0.35 && Number.isFinite(fbNeed)) {
      const label = labelOf(fallback.cand);
      tried.push(label + ': measured ' + fbMbps.toFixed(1) + ' Mbps against the ~' + fbNeed.toFixed(1)
        + ' Mbps this file needs — the best of ' + tried.length + ' copies this press priced');
      log('PLAY ALL COPIES DEAD', identity, labelOf(fallback.cand),
        'mbps=' + fbMbps.toFixed(1), 'need=' + fbNeed.toFixed(1),
        'tried=' + tried.length, 'neverMoved=' + neverMoved);
      return { status: 404, body: {
        error: 'every copy of this title was measured and none of them is delivering it',
        code: neverMoved ? 'copies-silent' : 'copies-too-slow',
        identity, title: kept.title || null, tried,
        detail: 'The hub opened ' + tried.length + ' copies of this title and timed them. The best one, '
          + label + ', delivered ' + fbMbps.toFixed(1) + ' Mbps over ' + Math.round(PLAY_MEASURE_BUDGET_MS / 1000)
          + 's of measuring while this file needs about ' + fbNeed.toFixed(1) + ' Mbps to play without'
          + ' stopping. ' + (neverMoved
            ? 'None of them sent the hub a single byte.'
            : 'They are sending bytes, just not enough of them.'),
        nextAction: tierAdvice(clock.quality)
          || 'Try another copy in Quality, or add a source that will serve this hub.',
        quality: qualityBody(clock.quality),
        alternatives: listAlternatives(candidates, fallback.cand, kept.title, ep),
      } };
    }
    out = fallback.o;
    source = fallback.cand;
    tried.push('nothing better than ' + labelOf(source));
  }
```

### Notes for applying hunk 2

- `0.35` is `MIN_TRUSTED_MBPS`, already defined and justified in `hub/core/readahead.js` (its comment cites
  the exact failure of trusting sub-0.35 estimates). Using the same constant keeps the two modules honest
  together. If the lead prefers no new import, inline `0.35` with a comment pointing at that constant.
- The threshold is **deliberately not** `fbMbps < fbNeed`: a copy at 0.9 Mbps against a 0.8 Mbps need is
  genuinely watchable and must still be served. Only the "effectively nothing" band is refused.
- `tierAdvice`, `qualityBody`, `listAlternatives`, `log`, `candidates`, `ep`, `kept`, `identity` are all
  already in scope at this site — `tierAdvice` and `qualityBody` are used a few lines above at 4960+, and
  `listAlternatives(candidates, source, kept.title, ep)` is used verbatim in the warming block.
- Returning 404 rather than 503 is the point: 503 invites the app's retry loop, and the app retrying will
  re-measure the same dead copies. A 404 ends the press in an error card that names the cause, which is
  what the client's `deadCopyCheck` path already renders.
- If `measuredBytes` is `0` **and** `measuredMbps` is `0`, `neverMoved` is true and the code is
  `copies-silent` — the same fact `PLAY COPY SILENT` reports after two presses, but available on the
  **first** press, seventeen seconds earlier.

## Interaction with `PLAY_MAX_TRIES` (the lead's question 2)

`tried=7` is not a `PLAY_MAX_TRIES` overflow. `PLAY_MAX_TRIES=6` slices the **hot queue** at line 3984;
`tried` counts *entries pushed into the explanation array* — one per seat the walk priced, plus the
budget-stop notice, plus the `nothing better than` line. So `tried=7` = 5 priced seats + 1 "not timed in
this press" + 1 fallback line. That is consistent and correct; **no change to `PLAY_MAX_TRIES` is
warranted, and raising it would lengthen the stall.**

## What this patch does NOT fix, and should be tracked separately

1. **`worstWindow()` takes the minimum** (`hub/core/readahead.js:772`). One 0 Mbps window marks a copy slow
   even when the sample averaged 17.59 Mbps (the lead's own live line). This is a real second defect and it
   is in a file I own — see the companion note below. It makes copies look dead more often than they are,
   which feeds this bug. Fixing hunk 2 without this makes refusals *more* frequent on copies that are
   actually merely bursty.
2. **`StallBudget.kt` still gets a 15 s budget on a copy already proven dead.** The client cannot see
   `slow=true`. Even with hunk 2, a copy that dies mid-film is the client's problem and it already has
   `deadCopyCheck` for that.
