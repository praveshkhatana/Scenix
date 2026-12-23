# Scenix releases

One file owns every shipped cut of Scenix, newest first. Each section states what an
outside developer may build against today: the wire shapes, the theme knobs and the
honest gaps. Tags follow the section names exactly, so a pin in another repository
resolves here.

## v2.0.0-alpha.1 - 2026-12-23

First tagged cut of the v2 line. The p81-era tags (`v0.2-p81-*`, `v0.3.0-82`) freeze
the porting history; this line starts the ecosystem-facing versioning. Alpha because
two doors are still unproven end to end: the hub settings-lock pin value (install and
uninstall flip on the production hub) and the native code index query lane (board row
5074). Everything below is proven on both tiers, phone and desktop, with the hub on
and the hub off.

### What runs without a hub

Standalone mode is a first-class door, not a degraded one. With no hub reachable the
shell serves the mock catalog at full fidelity: home rails, billboard, detail pages
with cast in the wire contract shape, search, my list, player with optimistic scrub
and reseat narration. The source line on each screen names which door painted it.

### Wire shapes an add-on may publish

- Meta identity: `{ identity, ... }`; the shell reads raw meta only when identity is
  present, otherwise it keeps its own record. Person lists normalize to
  `{ name, character, profile }` - bare strings are rejected at the owner boundary,
  see `packages/core/mock-source.js` castFor.
- Home rows arrive as `{ id, items }` rows; the hero row leads the billboard when it
  answers. Streams resolve through the seat negotiation, never invented client side.
- Addon admin and install state live behind the hub health object: gateway engine,
  prepared counts, debrid note, segment cache and ffprobe tracks all report honestly
  or say they are disabled.

### Theme knobs

Every surface paints from design-kit tokens: `--s` scale, `--lime` brand accent, type
ramps `--t-h1` .. `--t-panel-note`, radii and gaps. A theme swap replaces token values
only; component internals stay untouched. The themes stop in Settings is the reference
implementation of that rule.

### Known gaps at this cut

- Hub settings-lock pin unknown on the production box, so directory install/uninstall
  flips are proven against the local clone only.
- Native code index queries time out (board 5074); engineering falls back to targeted
  source reads until it closes.
- Fullscreen on synthetic gestures rejects by browser policy; the chrome geometry was
  verified across stacked rows instead.

### Verification posture

Every cut lands with plate evidence at both tiers and a parity-dxbi ledger entry. The
route matrix (fifteen routes) sweeps clean with no overflow and each route painting
its own screen class; slow navigations show the stall bar instead of a dead tap.
