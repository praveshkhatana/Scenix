# Platform roadmap: one UI, one core, optional hub

Decision date: 2026-12-18. Approved by the product owner in conversation:
web-tech single UI with an optional core, and standalone mode = client-side JS
core everywhere plus an embedded Node sidecar only where the device fits it.

This document is the durable record of that decision. It supersedes any plan
that kept two separate UI implementations (vanilla JS web plus a Kotlin TV
UI) drifting apart. It does NOT supersede the streaming house rules in
docs/STREAMING-RUNBOOK.md; those stay in force for every phase below.

## The shape of the app

Three layers, each with exactly one implementation:

1. UI layer - one web-tech codebase. Every screen, every control, every theme
   pack lives here and nowhere else. Rendered on every target surface:
   browser, WebOS web app, Android and Fire TV inside a WebView shell, iOS
   inside a WKWebView shell, desktop inside a Tauri window. Same pixels, same
   focus behavior, same honest diagnostics, everywhere.
2. Core layer - one library: addon protocol client, catalog walk, source
   ranking, fetch policy (user agents, Range handling, redirect rules),
   progress model. The library has two hosts: the client runtime (standalone
   mode) and the hub (full mode). One implementation, two hosts, so a fix in
   the fetch policy lands on every platform at once.
3. Hub layer - an accelerator, not a crutch. Remux and TS repair, cushion
   pre-warm, cross-device progress, sick-host intelligence, shared profiles.
   The UI feature-detects the hub and shows honest badges for what it adds.
   Without the hub the app is still complete and fast; with it, extras light
   up. The UI never enters a broken state because a hub is absent.

## Why not a full rewrite in Flutter

Flutter is strong on phone, tablet and desktop, but this product's target list
includes web, WebOS and Fire TV as first-class surfaces. Flutter has no
official WebOS or Tizen support, and its TV and console story is weak. A
rewrite would also discard the hardest-won asset in this repo: the streaming
intelligence (remux, cushion pre-warm, sick-host demotion, honest stall and
error diagnostics) recorded in docs/STREAMING-RUNBOOK.md. The reference media
app this product benchmarks against is itself web-tech core plus platform
shells, which is the route this roadmap takes.

## Standalone contract

- Standalone mode must feel fast: playback goes through the browser-native
  pipeline with no hub hop, so first frame beats the hub path.
- The hub adds benefits, never requirements. Every hub-dependent enhancement
  carries an honest badge when the hub is absent, and the absence is explained
  in plain words, never a dead end.
- The embedded Node sidecar appears only where a device can host it
  (desktop, TV boxes). Phones and tablets run the client JS core alone.

## Design Kit and SDK

- The component library is internal: the existing tokens, five theme packs and
  focus module become a formal Scenix Design Kit shipped as web components,
  because web components are the native currency inside every shell, including
  WebOS and WebView-based TV.
- The addon SDK keeps Stremio addon protocol compatibility and adds Scenix
  extensions; the theme SDK is the packs JSON plus CSS contract already in use;
  a small UI plugin API lets users add screens and cards of their own.

## Phases

- P0 (in flight now): reliability work on the current codebase - streaming
  root-cause analysis, web playback oscillation fix, web and phone UI-UX
  audit, TV native audit. Every output feeds a later phase; none is wasted.
- P1: extract the core library. Move addon protocol client, catalog walk,
  source ranking and fetch policy out of hub-only code into a module that
  both the hub and a client bundle consume. Acceptance: one fetch-policy fix
  demonstrably changes client-side behavior in a probe.
- P2: single UI source plus TV focus layer. The web UI gains a D-pad and
  remote-key focus layer; the TV shell proof gate must pass before the native
  Kotlin UI is retired. The native UI stays as fallback until that proof.
- P3: shells. Tauri desktop, Android and Fire TV WebView shell, iOS WKWebView
  shell, WebOS web app package. Each shell ships the same UI bundle.
- P4: Design Kit freeze and SDK docs. Addon SDK, theme SDK and UI plugin API
  published with examples.

## Invariants that survive every phase

- Layout is identical across all five themes; themes change skin only.
- No zoom is applied on web or mobile.
- The profile gate never leaks the previous profile's last-watched state.
- Honest diagnostics first: every stall, failure and hub benefit states what
  happened in plain words.
- Bounded cushion pre-warm depth stays 5.

## Known risks with proof gates

- WebView D-pad focus on TV: gated by the P2 proof; native fallback until then.
- iOS App Store review of WebView shells: minimum-functionality review risk;
  the shell must expose real device features (playback, subtitles, resume).
- WebOS SDK tooling on CI: needs a packaging proof before P3 commits to it.
- Sidecar packaging size on desktop: measured, not guessed, before P3 ships.
