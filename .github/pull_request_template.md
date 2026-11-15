<!--
Two questions this template asks: what changed, and what will fail if a reviewer merges it.
If the answer to the second one is "nothing", say so and fix that before asking for review.
Keep it short enough that someone actually reads it.
-->

## What changed

- 
- 

## How it's covered

**Every PR names the check that would have caught its bug, or adds one.** If nothing would have gone red
without this change, that is the finding — write it in the last section and fix it next.

A new check needs no registration: anything named `scripts/check-*.{js,mjs,cjs}` or `hub/test/*.{js,mjs,cjs}`
is discovered by the runner and run by CI on the next commit. The pattern to copy is
`scripts/check-gateway-seam.mjs`: it drives `scripts/fake-torrent-engine.mjs`, a dependency-free P2P test
double (`--engine-port --addon-port --mbps --size-mb`), so the play path can be asserted with no torrent
software installed. For hub behaviour, `hub/test/_hub.mjs` boots a real hub under a throwaway `DATA_DIR` on a
port in 8800–8819 and always kills it. Write failures as `FAIL <the contract>` so the annotation says what
broke rather than showing a stack.

| change | check that covers it |
| --- | --- |
|  |  |

Local run before requesting review — paste the last line, not a screenshot of a terminal:

```
node scripts/test-all.mjs --quick    # ~42 gates, ≈30 s wall; no device, no browser
node scripts/test-all.mjs --full     # adds the gates that boot a hub or wait out clocks (~5 min at 6 jobs)
WEB_PARITY=1 node scripts/test-all.mjs --quick      # + the headless-Chrome parity subset (~30 s)
LIVE_SWARM=1 node scripts/test-all.mjs --only check-builtin-engine   # real peers, ~4 min — release checklist, not CI
```

- [ ] `test-all: N/N passed in …` above, with no failures listed (a `quarantined XFAIL` line is expected red, owned by someone named in `scripts/test-all.mjs`)
- [ ] touched `app/src/**` → `cd app && ./gradlew assembleDebug` compiles (JDK 17) — `lintDebug` does **not** type-check Kotlin against the Android APIs, and this repo has shipped three compile breaks that only `assembleDebug` could see
- [ ] touched `app/src/**` → `cd app && ./gradlew test lintDebug` passes
- [ ] touched `hub/web/**` → the page was actually opened: `WEB_PARITY=1 node scripts/test-all.mjs --quick`
  runs the headless-Chrome parity subset (10 probes, ~30 s) alongside the walk gate; paste its last line
  as well. Without `WEB_PARITY` those gates are skipped out loud, not silently.

## Device evidence

Anything that changes what appears on a television needs eyes on a television. Attach one:

- screenshot: `adb -s emulator-5554 exec-out screencap -p > pr-before-after.png`
- or the log line that proves it: `adb -s emulator-5554 logcat -d | grep -E "PLAY STARTUP|READAHEAD" | tail -20`

For playback work include the number that matters (first frame, buffer state), e.g.
`PLAY STARTUP press=…ms firstFrame=…ms`. "It builds" is not evidence.

## Skipped / still needs a look

- What this PR does **not** cover, and what would catch it later.

