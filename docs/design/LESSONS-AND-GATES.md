# LESSONS AND GATES

Findings that change how the next screen gets built or reviewed. Each entry states what was measured, the
gate it creates, and where the proof lives. Written from `senior-product-designer` / `theme-extrapolation`
review passes on Scenix TV; every claim below has a log line, a byte count, or a test behind it.

---

## Gate 1 — one component, mounted by every screen that needs it (no per-route lookalikes)

**Measured cost of violating it.** ScenixTube offered a QWERTY sheet (`TvKeypad`) for catalogue search while
the pack's own search offered big A–Z plates. Same app, two gestures, and the owner read the difference as
"this is not one product". Fix: the pad moved to `core/LetterPad.kt` and both screens mount it
(`docs/TUBE-SMARTTUBE-PARITY.md` §6.5).

**Gate.** Before a screen ships with a control that another screen already owns, the control must be lifted
into `core/` and both routes must call it. A copy of a control inside a route is a finding, not a shortcut.
The grammar of a shared control is tested as pure data (`LetterPadTest`, `HubMovePolicyTest`) so it cannot
drift silently.

## Gate 2 — an empty screen is a *state*, and it must name what it waited for

**Measured failure.** When the hub address went stale, every hub-backed surface went blank simultaneously
with no on-screen reason; the owner's conclusion was "sab break ho gaya" — a code regression that had not
happened. Device logs carried the truth (`ScenixBrowse: native request /app/v1/profiles failed:
ConnectException`) but nothing on the television said so.

**Gate.** Any surface whose content comes from the network renders an explicit state that says **what it is
waiting for and where** (which hub, which section), and the app attempts self-repair before settling for the
error (`HubWatch` → `HubMovePolicy`). "Blank" is never an accepted end state for a connected TV.

## Gate 3 — a probe window is a design decision, and it must be sized against the *real* service

**Measured.** Sweeping 505 addresses found **zero** hubs while `http://192.168.0.24:8788` answered a manual
request. The canonical hub's `/healthz` carries ~794 live-channel entries, so a 350 ms read window finished
the connect and never finished the body — and cancelled probes log nothing, so the absence looked like a dead
hub rather than a short read. `SWEEP_PROBE_MS` 350 → **900**; discovery then listed the hub immediately.

**Gate.** A timeout in this codebase is a measured number with the measurement recorded next to it. A silent
cancel path (this one logged nothing) is treated as a bug on its own, because it turns a wrong constant into
an invisible one.

## Gate 4b — adoption of a moved service needs a policy, not optimism

`HubMovePolicy.adoption(selected, found)` adopts exactly one new origin and refuses when the network returns
two hubs, when the address is unchanged, or when the effective port differs (scheme-implied ports included).
Six unit cases pin it. A TV that "helpfully" follows whatever answers first is a TV that will one day send
the family's catalogue to a stranger's device.

## Gate 5 — evidence on this set: screenshots lie, logs do not

**Measured hazards on `192.168.0.45` (Sony BRAVIA VU1):**

* The HOME launcher `com.gathin.tvhome` re-takes focus every ~60–90 s and immediately resumes **SmartTube**'s
  `PlaybackActivity`, whose SurfaceView panel is pure black. Effect: `screencap` returns an all-black
  ~10,608-byte PNG and `uiautomator` reports SmartTube's window even while `mCurrentFocus` says Scenix. A
  black capture here is an **artifact**, not a finding — check the byte size and the foreground window before
  believing it (`/tmp/p34_kid2_home.png` 10,608 B = artifact; `/tmp/p34_tube_browse3.png` 1,211,374 B = real).
* While measuring, `pm disable-user --user 0 com.gathin.tvhome` held Scenix foreground stably for minutes;
  with it enabled, focus was stolen within ~15 s. Any future measurement session must state which state the
  launcher was in.
* `am start -n …/.MainActivity --es hub_url …` does nothing on the release build (`applyLaunchSwitches()`
  returns early when `!BuildConfig.DEBUG`), and `YouTubeActivity` is not exported (`am start` →
  `SecurityException`). Recovery has to go through the app UI. `adb root` is unavailable and
  `/data/data/com.scenix.tv/shared_prefs/` is unreadable as shell uid 2000, so preferences cannot be poked
  directly — recovery goes through the app UI.
* The logcat ring buffer rolls within minutes under tube verbosity: capture live
  (`adb logcat -v time > file`) instead of `logcat -d`.

**Gate.** A change ships with **named device evidence**: specific log lines plus captures whose byte size is
quoted. Where the visual channel is unreliable, the code must assert the fact in a log line designed for it —
this is why `askSearch()` posts `tube-pad: 28 plates mounted, column=WxH rows=4 visible=true`.

## Gate 6 — parity with the reference app is measured against the reference, not remembered

The owner's standard is the real `com.google.android.youtube.tv` on this television ("mujhe exact youtube
jaisa he chaiye sab usme"). Screen-by-screen comparisons (home rails and row headings, card anatomy, watch
page, up-next, search surface, transport chrome) are done from captures of that app, and gaps are written as
numbered work items in `docs/TUBE-SMARTTUBE-PARITY.md`. "Looks similar" is not a verdict; a geometry or a
missing element is.

## Gate 7 — a rebuilding surface must not orphan or double-parent its components

**Measured.** The tube's browse surface is rebuilt every time a band lands — one Kid-profile open produced
seven `tube-gate: … sections offered` lines inside a second, plus duplicate `tube-nav: opened as a room of
the console`. Two bugs came from that single fact:

* p34 mounted the letter pad once into a column that a later rebuild threw away. The view tree still
  reported `column=1050x960 rows=4 visible=true` while **nothing painted**, because the mounted subtree
  belonged to a discarded parent. Reading only the log line said "fine"; reading pixels said "absent".
* p35's first fix re-added the pad to the new column without detaching it from the old one, and the second
  search open killed the process:

      FATAL EXCEPTION: main  Process: com.scenix.tv
      java.lang.IllegalStateException: The specified child already has a parent.
          at android.view.ViewGroup.addViewInner(ViewGroup.java:5235)
          at com.scenix.tv.YouTubeActivity.R(Unknown Source:92)   # remountPad
          at com.scenix.tv.YouTubeActivity.a0(Unknown Source:1411) # showBrowse rebuild

  On this television an uncaught throw in the tube looks exactly like a broken picture — the window dies and
  the set's fallback home is pure black, so every capture becomes a 10,608-byte all-black PNG. What read as
  "the TV is stealing focus" was Scenix crashing itself: `Force finishing activity com.scenix.tv/.YouTubeActivity`
  then `Process com.scenix.tv (pid …) has died: prcp TOP`.

**Gate.**
1. Any component that must survive a rebuild is **re-mounted by an idempotent call that reparents safely**
   (`attachInto`: remove from the previous parent, then add), never by a one-time mount into a container
   someone else owns.
2. A component whose host surface churns gets its mount asserted with *both* facts: that it is attached to
   the currently live container (`attached=true`) and that pixels exist (`read_image` / byte-size check).
   One of the two passing is not evidence.
3. Tube search is opened **twice** in a test pass, because the crash needed the second open.
4. Rebuild frequency is a work item, but **count the payloads before calling a repeated line churn.** The
   p35 note claimed "the gate recomputes seven times a second". Reading `/tmp/homehunt.log` (109
   `tube-gate` lines) says otherwise: each burst is several *different* facts — one page-open line
   (`sections offered: kids, …`), then per-section audits (`section FEkids_home lost 5 too-long…`,
   `section FEtopics_gaming lost 11 …`), then an autoplay line. Those audits are the kids fence proving
   itself and must not be silenced in the name of quiet logs. One genuine duplicate survived: two identical
   `sections offered` lines 7 ms apart (17:56:27.430 / .437), i.e. the section list is built twice per open.
   That single duplication — not a runaway loop — is what to fold away; meanwhile every tube component must
   still assume its host surface may be replaced (item 1).



## Gate 8 — content policy is part of the design contract

Kids gating is driven by `TubeProfile` bands (PRESCHOOL / CHILD / TEEN / ADULT, `<7 / <13 / <18`), and the
search request carries the matching InnerTube video-type parameter (`EgIQAQ%3D%3D` for PRESCHOOL and CHILD) —
provable in one line: `tube-search: profile band=child, age=11, kids=true params=EgIQAQ%3D%3D`. On-device
testing uses **Kid profiles only**; Adult content is never launched on the television. Ads are never shown
and no Skip affordance exists, so no tube screen may reserve space for one.
