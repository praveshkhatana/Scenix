# Hygiene inventory — what must be gone before this is sold

Companion to [2026-11-15-launch-readiness.md](2026-11-15-launch-readiness.md). Produced by the hygiene scan on
2026-11-15 at HEAD `760c03e`, with the lead's decisions recorded against each row. Nothing here was applied by
the scan; the edits belong to whoever owns the file, and the repack happens last.

**Why this is a launch item and not housekeeping:** 97.6 MB of the tracked tree is screenshots of *this*
household (real profile names on screen), the face that shipped in the APK until this week was licensed
only for personal, non-commercial use (closed: the three files are now Inter under OFL-1.1, `3d3539d`),
and a factory-fresh TV phones home to the author's GitHub Pages before the buyer has
chosen anything. A buyer sees all three on day one.

## Decided and already applied (this session)

| Site | Change | Verified by |
|---|---|---|
| `hub/addons.example.json:42-47` | `scenix-games` default add-on removed from the fresh-install seed | `scripts/check-no-personal-identity.mjs` |
| `hub/core/addons.js:103` (`FALLBACK_DEFAULT_ADDONS`) | same entry removed so the fallback matches the seed | same gate |
| `hub/core/avatars.js:41` | UA is now `ScenixHub/1.0 (self-hosted media hub)`, contact URL appended only if `AVATAR_CONTACT_URL` is set | same gate |
| `hub/tools/build-game-posters.js:22` | same rule with `GAMES_CONTACT_URL` | same gate |
| `app/.../BrowseImages.kt:282-285` | UA is `Scenix/<BuildConfig.VERSION_NAME> (self-hosted media hub)` — Wikimedia wants a declared client, not the author's repository | `compileDebugKotlin` green |
| `app/.../core/Updates.kt` | personal slug already gone: source precedence is hub-published APK → releases feed at the hub's reported remote → build property → nothing stated explicitly | `scripts/check-update-path.mjs` |

Existing installs are unaffected: `hub/data/addons.json` is untracked household state, so the games add-on
survives on this machine and disappears only from fresh state. The catalogue itself stays installable by URL,
and `hub/tools/build-game-addon.js` regenerates it self-hosted.

## Decided, waiting on its owner

| Site | Decision | Owner |
|---|---|---|
| `app/.../core/LocalHub.kt:108-110` | **CLOSED in `0451c5d`** — the `scenix-games` default is out of `DEFAULT_STANDALONE_ADDONS`, with the reason in the commit message. The hunk had been sitting uncommitted in the shared tree, which meant the identity gate was green only on this machine: a clean checkout of HEAD failed it on that exact line (`personal identity in shipped code` + `a default add-on points at a personal GitHub Pages site`). Nothing else in shipped code names the add-on; `hub/tools/build-game-addon.js` still generates it for an owner who installs by URL | hygiene (at lead's request) |
| `app/.../core/Updates.kt:34` | the personal slug is gone **in the working tree only** — the 226-line update-source-precedence change that removes it is still unstaged, so `git archive HEAD \| …` still fails the identity gate on that one line. Whoever owns the update path must commit it before any repack or the branch is red on a clean checkout | task-1 / stream-handoff |
| `app/src/qa/AndroidManifest.xml` | **new find.** The `qa` build type declares its own manifest source set (`app/build.gradle:198-206`) and `scripts/check-studio-capture-safety.mjs:35-46` asserts what it must export, but no such file has ever been committed and none is on disk: the old unanchored `qa/` rule in `.gitignore` matched `app/src/qa/`, so `git add .` skipped it silently. That gate is red today for exactly this missing file, not for slow behaviour. The rule is anchored now (`afd7979`); the manifest still has to be written | stream-handoff (QA lane) |
| `hub/web/font/ScenixSans-*.woff2` + `hub/web/app.css:144-156` | keep the CSS family name `ScenixSans`, replace the files with an OFL family (Inter chosen over Manrope/Outfit as the closest metric match, to avoid moving rail geometry), subset to Regular/Medium/Bold, and put the real OFL text in `LICENSE.txt`; no OFL face exists in the repo today, so this is an added dependency | web-parity  — DONE in `3d3539d`: Inter static subsets (23,664 / 24,296 / 24,372 B, APK ~114 KB smaller), OFL-1.1 text in `LICENSE.txt` with why Netflix Sans was dropped, family name and `@font-face` blocks byte-identical, matrix asserts all three weights load |

## Left for the publish package (last, after the tree settles)

1. **Repo weight.** `git count-objects -vH` → pack **549.55 MiB** for a 107.5 MB tree; 174 tracked PNGs are
   101.9 MB of it. Remove from the index *before* any repack: `qa/glass/` (61 files, 49.3 MB), `qa/kids/`
   (48, 48.3 MB), `refs/{glass,kids}/reference.png` (3.2 MB — third-party UI with someone else's branding and
   a named user chip), `design/ux-audit-2026-11-01.md`, `design-contracts/{PLAYBOOK,THEME-PLATFORM,glass,kids}.md`
   (household profile names, `192.168.0.45:5555`, "the owner's m3u8/Sony"). Result ≈ 6.6 MB / 525 files. Keep
   `design-system/goldens/**` (1.33 MB of real regression fixtures), `app/src/main/assets/fixtures/**`
   (hand-written `.vtt` lines), and `app/gradle/wrapper/gradle-wrapper.jar`.
   **Squashing is not enough**: those PNGs recur across dozens of commits, so publish from an orphan commit or
   a fresh `git init`. That also erases the 506 commits authored by `Pravesh Khatana <…@gmail.com>`.
   Measured correction to an earlier note: `hub/media/` here is 592 KB and untracked, not 24 MB; `hub/data/` is
   86 MB untracked household state and must never be committed.
2. **Ignore gaps — closed in `afd7979`.** Added `hub/bin/` (README tells owners to drop ffmpeg/ffprobe there,
   tens of MB), `__pycache__/` (`scripts/*.py` import PIL beside tracked sources) and a root-level `.gradle/`.
   The five working-material rules are anchored to the repository root, because unanchored `qa/` also matched the
   QA build lane's source set (see the `app/src/qa` row above). Anchoring changes what future files can hide; it
   does not change the 116 paths that are tracked despite these rules — untracking those is still step 1.
3. **Licences and attribution — there is no `NOTICE` of any kind in the repo**, while `README.md:246` claims the
   APK links none. Add `THIRD-PARTY-LICENSES.md` naming, with upstream-verified terms: libtorrent4j **MIT**
   (not Apache as assumed) plus bundled libtorrent-rasterbar **BSD-3-Clause**; GeckoView **MPL-2.0**; AndroidX
   and Media3 **Apache-2.0**; TorrServer **GPL-3.0** as a *downloaded external engine, not shipped* - that
   question is closed as of today: hub/engines/builtin ships in this repository under MIT and GATEWAY defaults
   to auto, so an external engine is a choice the owner makes, never something we ship or link. README's licence
   paragraph now says the same thing next to the OFL face, and THIRD-PARTY-LICENSES.md has to agree with it.
   ffmpeg is LGPL/GPL as an owner-installed optional binary. Flag `com.github.QWEA0:liquidglass:v2.0.11` (JitPack personal repo, MIT claimed only in a
   code comment, upstream 301-redirects): verify or vendor its licence before sale, and note that a personal
   JitPack coordinate is a supply-chain point the buyer inherits. `hub/characters.json` (154 entries tagged
   `superherodb`/`wikipedia`, images fetched at runtime) belongs in that file as data attribution, and is mode
   600 while tracked.
4. **Remaining personal handle in repo-visible files:** `.github/CODEOWNERS` ×15 (`@praveshkhatana` as mandatory
   reviewer of CI, `hub/core`, signing material — silently useless on a new org) and `README.md:147`
   (`git clone https://github.com/praveshkhatana/Scenix.git`, plus `[Releases](../../releases)` at :168 which
   resolves outside the repository). Both are allowlisted in the identity gate with a stated reason; delete the
   allowlist entries when the publishing account exists.
5. **Copy that reads as the author's living room:** `hub/core/games.js:91,96` shelf named "Verified on our TV",
   `hub/tools/build-game-addon.js:43` "spot-checked on the owner's Sony" → rename to a hardware claim
   ("Verified on 2 GB hardware"). `macos/ScenixMac/{README.md:48, Sources/…/Views.swift:93, HubSession.swift:190}`
   use the owner's real hub IP as placeholder text → `http://<hub-host>:8788`. Lab addresses in
   `scripts/{title-sweep.sh:3,check-origin.mjs:27-28,check-studio-capture-safety.mjs:27}` → RFC 5737
   `192.0.2.x`; `scripts/sync-verified.py:11-13` carries `HUB = "nagraj@192.168.0.24"` and a private-key
   filename → read from env like `scripts/deploy-hub.sh:8-10` already does.
5. **New first-party files that are still untracked** and would be lost by publishing from a clean checkout:
   `hub/engines/builtin/` (196 KB, 17 JS files), `hub/test/`, `VERSION`, `.github/workflows/test.yml`,
   `.github/pull_request_template.md`, `scripts/{test-all.mjs,publish-apk.mjs,check-*.mjs}`. Each package
   commits its own; nobody should be surprised by a clean-checkout build failing to find the engine.

## The gate that keeps this closed

`node scripts/check-no-personal-identity.mjs` — tracked *and* new untracked text files under `hub/` and
`app/src/`, flagging a personal handle in use, a default add-on on a personal `*.github.io` site, and a private
LAN address outside test sources. It is deliberately narrow: it checks handles *in use*, not prose about them,
and exempts test sources only for the LAN rule, because a test that asserts "192.168.0.24 is rejected" is doing
its job.

State as measured, twice, on 2026-11-15: in the shared working tree it passes ("328 shipped files carry no
personal handle in use, no personal-pages add-on default and no private LAN address in code"). Against **a clean
checkout of HEAD** (`git archive HEAD` into a throwaway repo) it still fails one line —
`app/src/main/java/com/scenix/tv/core/Updates.kt:34` — because the change that removes that slug is part of the
update-path work and has never been committed. Treat that as the last open item this gate is watching: until it
lands, every claim that the shipped code is identity-clean is true of somebody's disk, not of the branch. The
two allowlisted exceptions (`.github/CODEOWNERS`, `README.md`) stay permitted with a stated reason until the
publishing account exists; step 4 removes them.
