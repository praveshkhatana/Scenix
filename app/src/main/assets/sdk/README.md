# Scenix TV Public SDK

The Scenix TV Public SDK lets third-party developers build add-ons (content sources) and themes
(visual skins) for Scenix TV. The TV validates manifests, plans requests, and fetches data through
its own network stack — third-party code never runs inside the TV process.

> **Contract honesty.** Every key documented below is a key the engine actually reads. The theme
> engine (`app/src/main/java/com/scenix/tv/core/Theme.kt`) parses a theme asset and reads **flat**
> token groups: `colors.bg`, `colors.brand`, `colors.ink`, numeric `type.<name>`, `spacing.gutter`,
> `radii.*`, and `focus.*`. Older drafts of this document described a nested dialect
> (`colors.background`, `colors.primary`, `typography.li.size`, `layout.gutter`, `layout.radius`,
> `components.chip.height`) that the engine never implemented; a theme written to that dialect
> rendered as silent fallbacks. The mapping is in [Theme asset vocabulary](#theme-asset-vocabulary).

## Overview

| Component | Purpose |
|-----------|---------|
| [Add-on SDK](#add-on-sdk) | Declare content catalogs, metadata, streams, and subtitles |
| [Theme SDK](#theme-sdk) | Declare visual skins with colour, type, spacing, radii, focus, and pack tokens |
| [Registry](#registry) | Central registration and capability discovery |

## Add-on SDK

An add-on is a JSON manifest served over HTTPS. The manifest declares what the add-on can provide
and the TV plans safe, escaped requests to it.

### Manifest structure

```json
{
  "id": "com.example.anime",
  "name": "Example Anime",
  "version": "1.0.0",
  "description": "Example add-on SDK skeleton",
  "types": ["series"],
  "idPrefixes": ["anime-"],
  "resources": [
    { "name": "catalog", "types": ["series"] },
    { "name": "meta", "types": ["series"] },
    { "name": "stream", "types": ["series"] },
    { "name": "subtitles", "types": ["series"] }
  ],
  "catalogs": [
    { "type": "series", "id": "top", "name": "Top Series" },
    { "type": "series", "id": "search", "name": "Search", "extraSupported": ["search"] }
  ],
  "behaviorHints": {
    "configurable": false,
    "adult": false,
    "peerToPeer": false
  }
}
```

### Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | Yes | Stable add-on id (reverse-domain style) |
| `name` | string | Yes | Human-readable name |
| `version` | string | Yes | Semver version |
| `types` | string[] | No | Global media types |
| `idPrefixes` | string[] | No | Allowed remote ID prefixes |
| `resources` | object[] | Yes | Declared resources (catalog, meta, stream, subtitles) |
| `catalogs` | object[] | Yes | Declared catalogs |
| `behaviorHints` | object | No | Capability hints (configurable, adult, p2p, epgProvider) |

### Request planning

The TV plans requests from the manifest. Developers never construct URLs — the TV does:

| Resource | Request pattern | Example |
|----------|----------------|---------|
| catalog | `/catalog/{type}/{id}[/extras].json` | `/catalog/series/top/default.json` |
| meta | `/meta/{type}/{id}.json` | `/meta/series/anime-123.json` |
| stream | `/stream/{type}/{id}.json` | `/stream/series/anime-123.json` |
| subtitles | `/subtitles/{type}/{id}/{lang}.json` | `/subtitles/series/anime-123/en.json` |

### Internal representation (live vs. mirror)

The **live** add-on model is `com.scenix.tv.core.AddonSpec` (configured entry: id, name, manifestUrl,
enabled) and `com.scenix.tv.core.AddonManifestDomain` (parsed manifest + request planner). These are
what the TV actually uses. `com.scenix.tv.sdk.AddonSpec` in `sdk/AddonSdk.kt` is a **duplicate mirror**
kept only to back the `SdkRegistry` facade and is **deprecated**; new code should rely on the JSON
manifest above and the core types. The manifest schema is the contract; the Kotlin classes are plumbing.

### Example add-on manifest

See `app/src/main/assets/sdk/example-addon-manifest.json` for a complete, copy-pasteable skeleton.

## Theme SDK

A theme is a visual skin. A curated theme is declared in `app/src/main/assets/themes.json` (one
registry row) that points at a theme asset file `app/src/main/assets/theme-*.json`. The engine
(`core/Theme.kt`) parses that asset and reads its token groups. Every length and type size is authored
at 1920x1080 in pixels; the engine scales them by `min(screenW/1920, screenH/1080)` so the design is
identical on a 1080p set and correct on a 720p set.

### Theme asset vocabulary

The engine reads these **top-level groups** in the asset JSON. Colours, spacing, radii, type and focus
are **flat** namespaces — there is no `typography`, `layout`, or `components` block.

| Group | Holds | Example keys |
|-------|-------|--------------|
| `colors` | flat colour keys | `bg`, `surface`, `surface2`, `line`, `ink`, `ink2`, `ink3`, `brand` |
| `spacing` | lengths in mockup px | `gutter`, `tubeCardGap`, `listPaddingStart` |
| `radii` | corner radii in mockup px | `card`, `chip`, `button`, `listItem`, `panel` |
| `type` | **numeric** sizes in mockup px | `li`, `liMeta`, `meta`, `chip`, `rowTitle` |
| `focus` | focus behaviour | `ringWidth`, `scale`, `durationMs`, `glowInset` |
| `cards` | tile geometry | `poster.{width,aspect}`, `tube.{across,aspect}` |
| `pack` | structural choices | `hero`, `rows`, `card`, `focus`, `motion`, `detail` |
| `canvas` | design canvas | `width`, `height` (default 1920x1080) |
| `brandMark` | one letter on the brand disc | `"S"` by default |

Additional supported groups: `anim`, `rows`, `chips`, `kids`, `pin`, `player`, `panel`, `detail`,
`preview`, `hero`, `menu`. An installed reskin adds `basedOn: "<curated-id>"` and may override only
the visual groups (colours, radii, spacing, type, focus); structural choices stay in the curated base.

#### Theme asset example

```json
{
  "id": "com.example.mytheme",
  "name": "My Theme",
  "version": "1.0.0",
  "brandMark": "M",
  "canvas": { "width": 1920, "height": 1080 },
  "colors": {
    "bg": "#0A0A0A",
    "surface": "#1A1A1A",
    "surface2": "#232323",
    "line": "#262626",
    "ink": "#FFFFFF",
    "ink2": "#B3B3B3",
    "ink3": "#7D7D7D",
    "brand": "#E50914",
    "focusRing": "#FFFFFF",
    "panelScrim": "rgba(0,0,0,0.9)"
  },
  "spacing": { "gutter": 64, "tubeCardGap": 24 },
  "radii": { "card": 8, "chip": 8, "button": 8, "listItem": 8 },
  "type": { "li": 22, "liMeta": 20, "meta": 17, "chip": 20, "rowTitle": 28 },
  "focus": { "ringWidth": 4, "scale": 1.06, "durationMs": 160, "glowInset": 24, "glowInsetSm": 16 },
  "cards": {
    "poster": { "width": 280, "aspect": 1.5, "caption": false, "fullBleed": false },
    "tube": { "across": 5, "aspect": 0.5625, "caption": "below", "fullBleed": false }
  },
  "pack": {
    "name": "Custom",
    "hero": "full",
    "heroAlign": "left",
    "heroHeight": 540,
    "rows": "poster",
    "card": "overlay",
    "focus": "ring",
    "focusColor": "#FFFFFF",
    "motion": "rise",
    "detail": "backdrop"
  }
}
```

Transparency is spelled `rgba(r,g,b,a)`, never eight-digit hex: `#1AFFFFFF` is ten-percent white the
Android way but opaque cyan read as CSS, so a token file must not mix the two. `scripts/check-theme-colours.mjs`
enforces this in CI.

#### Colour rules

- `colors.brand` is the accent. `onBrand` (text/icon on the accent) is derived from `brand` luminance,
  so you do not set it.
- `colors.bg` is the wall; `surface`/`surface2`/`surface3` are stacked surfaces; `line`/`lineStrong`
  are hairlines; `ink`/`ink1`/`ink2`/`ink3` are the text ramp from brightest to dimmest.
- `focusRing` is the D-pad ring colour.
- `panelScrim`, `scrim`, `scrimInk`, `scrimMid`, `modalScrim` are translucent overlays.

### Theme asset vocabulary (mapping from the old nested dialect)

The engine reads the **right** column. The **left** column is the historical SDK vocabulary that the
engine never implemented — migrate any theme written to it.

| Historical (SDK docs) | Engine key (what `Theme.kt` reads) | Note |
|-----------------------|-------------------------------------|------|
| `colors.background` | `colors.bg` | the engine key is `bg` |
| `colors.primary` | `colors.brand` | accent colour; `onBrand` derives from `brand` |
| `colors.surface` | `colors.surface` | unchanged |
| `colors.ink` | `colors.ink` | unchanged |
| `colors.ink2` | `colors.ink2` | unchanged |
| `colors.line` | `colors.line` | unchanged |
| `colors.panelScrim` | `colors.panelScrim` | unchanged (flat colour key) |
| `typography.li.size` | `type.li` | number, px on the 1920x1080 canvas |
| `typography.meta.size` | `type.meta` | number |
| `typography.<n>.family` | *(no engine token)* | fonts are not a theme token |
| `typography.<n>.weight` | *(no engine token)* | weights are not a theme token |
| `layout.gutter` | `spacing.gutter` | number |
| `layout.radius` | `radii.button` / `radii.listItem` / `radii.chip` / `radii.card` | per-component; there is no single `layout.radius` |
| `components.chip.radius` | `radii.chip` | |
| `components.card.radius` | `radii.card` | |
| `components.chip.height` | *(no engine token)* | chip height is layout geometry, not a token |

`primary` and `ink2`/`line` are kept here as recognised historical names: `primary` maps to `brand`,
while `ink2` and `line` are real engine keys that simply carried over unchanged.

### Recognised token keys

These are the keys the curated packs use; a screen reads any key in its group via
`theme.color(name)`, `theme.space(name)`, `theme.radius(name)`, or `theme.type(name)`, falling back
when absent. Authoritative examples: `app/src/main/assets/theme.json` (default) and
`theme-apple.json` (a complete pack).

- **colors**: `bg`, `surface`, `surface2`, `surface3`, `line`, `lineStrong`, `ink`, `ink1`, `ink2`,
  `ink3`, `brand`, `brandDeep`, `match`, `kids`, `kidsDeep`, `live`, `warn`, `focusRing`, `scrim`,
  `scrimInk`, `scrimMid`, `modalScrim`, `btnGrey`, `track`, `chipBg`, `surfHover`, `keyBg`, `key`,
  `navIdle`, `panelScrim`, `panelRow`, `panelValue`, `border`, `matBorder`, `hdInk`, `playerAccent`,
  `listFill`, `listStroke`, `listFillFocused`.
- **spacing**: `gutter`, `gap`, `rowGap`, `captionGap`, `metaGap`, `navHeight`, `billboardHeight`,
  `chipTop`, `navGap`, `chipGap`, `buttonGap`, `heroBottom`, `panelPad`, `panelPadV`, `panelRowGap`,
  `listItem`, `listGap`, `tubeCardGap`, `tubeCaptionBlock`, `listPaddingStart`, `listPaddingEnd`,
  `listPaddingVertical`, `listValueWidth`.
- **radii**: `card`, `badge`, `chip`, `button`, `listItem`, `field`, `key`, `modal`, `avatar`,
  `panel`, `heroButton`.
- **type** (numbers): `brand`, `nav`, `nmark`, `h1`, `h2`, `h3`, `sub`, `matLine`, `button`, `chip`,
  `rowTitle`, `explore`, `caption`, `meta`, `badge`, `li`, `liMeta`, `readout`, `searchField`,
  `profileName`, `avatarText`, `key`, `pinDot`, `modalWidth`, `keyWidth`, `keyHeight`, `avatar`,
  `lockGlyph`, `playerKey`, `panelTitle`, `panelRow`, `panelNote`.
- **focus**: `ringWidth`, `scale`, `rowScale`, `durationMs`, `shadowElevation`, `glass`, `glassPad`,
  `glowInset`, `glowInsetSm`, `glowAlphas` (array), `glowAlpha`, `keylineColor`, `keylineWidth`.
- **pack**: `name`, `homeLayout`, `homeNavigation`, `homeHero`, `homeRails`, `hero`, `heroAlign`,
  `heroHeight`, `rows`, `card`, `focus`, `focusColor`, `motion`, `detail`, `nav`, `cardNewLabel`,
  `searchBadges`, `rank`, `stage`, `featuredMarker`.

### Settings tokens

The Settings renderer uses the pack's list surface, focus state, typography, and chip radius.
Use `colors.listFill`, `colors.listStroke`, `colors.listFillFocused`, `radii.listItem`,
`spacing.listItem`/`listGap`, and `type.li`, `type.liMeta`, and `type.meta` to style rows.

| Spacing token | Scope |
| --- | --- |
| `listPaddingStart`, `listPaddingEnd`, `listPaddingVertical`, `listValueWidth` | Shared row padding and value width |
| `settingsColumnGap` | Space between Settings columns |
| `settingsTabPadding`, `settingsTabInset`, `settingsBottomInset` | TV category strip and list |
| `settingsPairingWidth`, `settingsPairingInset`, `settingsQrSize` | TV phone pairing panel |
| `settingsRailWidth` | Web section navigation at desktop widths |

Register the same asset for Android TV and web to make it available as a shared theme.
Installed TV reskins inherit a registered layout and can override its visual tokens on that TV.

### Cards

ScenixTube cards use `cards.tube.width` or `cards.tube.across` for their base width and
`cards.tube.aspect` for their image height-to-width ratio. `spacing.tubeCardGap` and
`spacing.tubeCaptionBlock` control the gap and minimum caption height. Shelf posters use
`cards.poster.width` and `cards.poster.aspect`. The profile's 100-150% card scale multiplies the
base dimensions. Titles and bylines appear below the thumbnail, including for older packs that
declare `cards.tube.caption` as `overlay`.

### Theme spec (registry row)

Each row in `app/src/main/assets/themes.json` identifies a theme and points at its asset.

```json
{
  "id": "com.example.mytheme",
  "name": "My Theme",
  "version": "1.0.0",
  "asset": "theme-mytheme.json",
  "pack": "Custom",
  "layout": "classic",
  "targets": ["android-tv", "web"],
  "sha256": "<hex digest of the asset file>"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | Yes | Stable theme id |
| `name` | string | Yes | Human-readable name |
| `version` | string | Yes | Semver version |
| `asset` | string | Yes | Theme asset filename within the app (or URL for web-hosted themes) |
| `pack` | string | Yes | Visual family name |
| `layout` | string | Yes | Layout family label for the registry/renderer |
| `targets` | string[] | No | Platforms: `["android-tv"]`, `["web"]`, or both |
| `sha256` | string | No | Asset integrity hash (hex) |
| `primary` | boolean | No | Optional SDK-model flag; not read by the rendering engine |
| `kidsOnly` | boolean | No | Optional SDK-model flag; not read by the rendering engine |

The structural contract the engine honours lives in the asset's `pack` block, not in the registry row.

## Registry

`SdkRegistry` is the single public registration surface. It registers add-ons and themes and forwards
theme registrations to the `Themes` collection (a `ThemeRegistry`). Prefer `SdkRegistry` as the
documented entry point; `Themes`/`ThemeRegistry` is the backing theme store it manages.

```kotlin
import com.scenix.tv.sdk.SdkRegistry
import com.scenix.tv.sdk.ThemeSpec

// Register a theme (forwards to Themes / ThemeRegistry)
SdkRegistry.registerTheme(
    ThemeSpec(
        id = "com.example.mytheme",
        name = "My Theme",
        version = "1.0.0",
        asset = "theme-mytheme.json",
        pack = "Custom",
        layout = "classic",
    )
)

// Discover
val spec = SdkRegistry.theme("com.example.mytheme")
val tvThemes = SdkRegistry.themesForTarget("android-tv")
```

Notes:

- Curated themes that **ship** with the app are declared in `app/src/main/assets/themes.json` (the
  registry of record) and loaded by the engine at startup. `SdkRegistry` is for runtime/dynamic
  registration, not for shipping a curated pack.
- `SdkRegistry.registerAddon(...)` accepts the deprecated `sdk.AddonSpec` mirror; the live add-on
  model is `core.AddonSpec` / `core.AddonManifestDomain`, and the real contract is the JSON manifest.

## Building and testing

1. Write your manifest JSON (add-on) or asset JSON (theme) using the keys above
2. Validate with `parseManifest(json)` in the Addon SDK, or render the asset on a device/emulator
3. Host the manifest on HTTPS
4. Submit the manifest URL through Settings -> Sources on Scenix TV, or add a row to
   `app/src/main/assets/themes.json` for a curated theme
5. The TV fetches, validates, and plans requests automatically

Theme gates run in CI (`.github/workflows/theme.yml`): token drift, registry parity, generated
platform tokens, golden coverage, and the colour-rule check all fail the build on a violation.

## Security

- All add-on manifests must be served over HTTPS
- Manifests are validated before any request is made
- Route segments are escaped — add-on-supplied values can never inject paths
- Themes are pure data (JSON) — no executable code
- Transparency is `rgba(r,g,b,a)`; eight-digit hex is rejected in token files