# V2 architecture: one truth per fact, plugins at every seam

Branch v2, worktree D:\projects\Scenix-v2. This branch carries the fresh
folder structure and code. The legacy tree (old hub, old Android app, old hub
web UI) was removed here on purpose; it lives on the p81 line and its logic
lands back in this tree module by module after the shell is accepted. Reads of
the old tree stay useful as reference: D:\projects\Scenix-p81.

Naming rule: the string "codex" appears nowhere in v2 artifacts - not in
branch names, commit authors, docs or code. Commit author is "scenix".

## Why this shape

The product owner's rules for v2: one SSOT module per fact, plugin-based
everywhere so any piece can be enhanced or replaced without touching the rest,
no logic duplicated in two or three places, and the UI-UX shell ready first so
the whole flow is walkable before any logic arrives.
docs/PLATFORM-ROADMAP.md already chose the vehicle: web-tech single UI with an
optional core, standalone fast without the hub, hub as a benefits layer.

## Folder structure

    packages/
      design-kit/        SSOT design system. tokens.css (color, type, space,
                         radius), motion.css (motion tokens, keyframes,
                         reduced-motion gate), focus.js (one focus manager for
                         pointer, keyboard and D-pad), components/ (web
                         components: sc-card, sc-rail, sc-modal, sc-toast,
                         sc-button, sc-chip, sc-skeleton), vendor/ (gsap.min.js,
                         Flip.min.js - local copies, never a CDN).
      core/              SSOT logic. ports.js (the only interfaces: SourcePort,
                         CatalogPort, ProgressPort, ThemePort, HubPort),
                         registry.js (plugin registry: sources, themes, screens,
                         motion presets), mock-source.js (fixture source that
                         implements SourcePort so the shell walks today).
                         Addon client, catalog walk, source ranking and fetch
                         policy port here later from the p81 line.
      shell-web/         The app shell: index.html thin bootstrap, app.js
                         (router plus dependency container wiring ports to
                         screens), screens/ (home, search, detail, player,
                         settings - composition only, zero business logic),
                         hub-port.js (HubPort adapter: talks to a hub when one
                         answers, honest badge when none does).
      sdk/               addon-sdk.js (the add-on contract below), theme-sdk.js
                         (packs JSON contract), themes/ (the five packs as data).
    scripts/             Dev tooling (webshot.mjs for pixel proof, serve.mjs
                         static server for local walks).
    docs/                PRODUCT.md, DESIGN.md, MOTION-SPEC.md,
                         PLATFORM-ROADMAP.md, STREAMING-RUNBOOK.md and this
                         file.
    .ui-shots/           Pixel proof, unique filenames per run.

## SSOT rules (enforced, not aspirational)

1. One fact, one module. A token exists only in tokens.css; a motion token
   only in motion.css; focus logic only in focus.js; catalog walking only in
   core; ranking only in core; fetch policy only in core. Screens compose, they
   never compute.
2. Ports are the only seam. A screen talks to core through ports; core talks to
   the world through SourcePort and friends. Swapping mock source for hub
   source or addon source is a registry line, not a rewrite.
3. Plugins register, never patch. Themes, sources, screens and motion presets
   enter through registry.js. No screen may special-case one plugin by name.
4. CSS consumes tokens only. Any stylesheet outside design-kit references
   var(--token) and never a literal color, size or duration.
5. The hub is a benefits layer. HubPort is optional at every seam; its absence
   degrades nothing except the extras it vouches for, and says so in plain
   words.

## Add-on SDK contract (studied from the official Stremio SDK docs)

Compatibility first: a v2 add-on is a Stremio add-on. The official protocol is
REST-shaped over HTTP (or IPFS): an add-on serves /manifest.json and answers
/{resource}/{type}/{id}.json plus /{resource}/{type}/{id}/{extraArgs}.json,
with CORS open to all origins. Resources: catalog, meta, stream, subtitles,
plus two event resources - player (start/pause/stop with currentTime and
duration) and library (libraryAdd, libraryRemove, watched, unwatched).
Existing community add-ons must install in Scenix unmodified.

Manifest fields we honor: id, name, description, version; resources as strings
or as {name, types, idPrefixes}; types; catalogs with extra properties
{name, isRequired, options, optionsLimit}; idPrefixes; behaviorHints (adult,
p2p, epgProvider).

The user-changes-values pattern, kept whole: behaviorHints.configurable plus a
config array of {key, type: text|number|password|checkbox|select, default,
title, options, required}. The add-on serves /configure; our settings screen
renders that form natively, stores the values, and passes them to handlers as
strings (a checked checkbox arrives as "on", unchecked is absent).
configurationRequired means configure-before-install. This is exactly how the
Stremio community lets users retune catalog feeds, API keys and ranking knobs
per add-on; v2 hosts it in first-party UI instead of an iframe.

Meta override semantics, kept whole: an add-on meta response overrides the
base catalog meta for the same id. Merge order is one rule, owned by core:
base catalog meta, then add-on meta overrides, then user configuration. This
is how posters, titles and ratings get community-corrected, and it stays a
single documented order instead of per-screen logic.

Scenix extension fields (optional, ignored by pure Stremio clients):
stream.audio[] with {lang, channels, label, isDefault} so an add-on can
declare multi-audio facts; stream.hint for hub-boost hints; manifest-level
hint for hub benefit disclosure. Extensions live in sdk/addon-sdk.js next to
the protocol core, never scattered.

Event trust is honest: player and library events carry watch activity; the
settings screen lists which installed add-ons receive them, in plain words.

## Where audio-mix lives (decision)

Three seams, one fact each:
- Add-ons declare audio facts. The stream object may carry audio[] (language,
  channels, label). Discovery is protocol data, so any add-on can supply it.
- Core owns the logic. Track selection, mixing, normalization and the
  per-profile default are one core module; hub and client consume the same
  module, never a copy.
- Plugins own the UI. The audio chip, the track selector and mix controls are
  a player plugin registered in the registry, so the control set can be
  replaced or extended without touching core or add-ons.
Neither "only a plugin" nor "only an add-on": data, logic and UI each get
their own home.

## The flow the shell must walk today (mock source)

Home rails over fixture catalog, card focus ring and hover lift, the focal
card-to-detail morph per docs/MOTION-SPEC.md, detail plane with honest source
facts, player placeholder that narrates states the way the real player will,
search with debounce and empty-state honesty, settings with live theme pack
switching through the theme SDK, an add-on config form fed by mock manifest
config, and the profile gate that never leaks the previous profile's history.
Desktop 1440x900 and phone tier both deliberate.

## Port plan after shell acceptance

Phase A: audit the p81 line hub logic (addon protocol client, catalog walk,
source ranking, readahead and remux) and port it into packages/core as pure
modules, each with a golden fixture recorded from the old behavior.
Phase B: the hub becomes a thin shell over core; every deleted module in the
old tree has a named ported module here. Phase C: shell-web switches HubPort
from mock to the live hub and the benefits badges light up. Phase D: TV and
desktop shells consume the same bundle per PLATFORM-ROADMAP P3.

Old stale code gets refined by replacement: nothing is copied twice, and any
module that cannot be ported cleanly is recorded in the port ledger with a
reason instead of being smuggled in as a duplicate.

## Quality gates per slice

- Pixel proof: webshot shots with unique filenames, desktop and phone tier.
- docs/MOTION-SPEC.md conformance: focal moment, interruptibility,
  reduced-motion gate.
- Impeccable mechanical detector once per slice over changed files.
- Invariants: layout identical across all five packs, no zoom on web or
  mobile, profile gate privacy, honest diagnostics, Flat-At-Rest.
- Zero CJK glyphs in any file, comment, commit or filename.
