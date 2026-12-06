# Scenix TV Public SDK

The Scenix TV Public SDK lets third-party developers build add-ons (content sources) and themes
(visual skins) for Scenix TV. The TV validates manifests, plans requests, and fetches data through
its own network stack — third-party code never runs inside the TV process.

## Overview

| Component | Purpose |
|-----------|---------|
| [Add-on SDK](#add-on-sdk) | Declare content catalogs, metadata, streams, and subtitles |
| [Theme SDK](#theme-sdk) | Declare visual skins with colors, typography, and layout |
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

### Example add-on manifest

See `app/src/main/assets/sdk/example-addon-manifest.json` for a complete, copy-pasteable
skeleton.

## Theme SDK

A theme is a visual skin declared in the themes registry with an asset pointer to a theme JSON
file containing color tokens, typography, layout metrics, and component overrides.

### Theme spec

```json
{
  "id": "com.example.mytheme",
  "name": "My Theme",
  "version": "1.0.0",
  "asset": "theme-mytheme.json",
  "pack": "Custom",
  "layout": "classic",
  "targets": ["android-tv", "web"],
  "primary": false,
  "kidsOnly": false
}
```

### Theme asset

The asset JSON file contains design tokens:

```json
{
  "id": "com.example.mytheme",
  "version": "1.0.0",
  "colors": {
    "background": "#0a0a0a",
    "surface": "#1a1a1a",
    "primary": "#ffffff",
    "ink": "#ffffff",
    "ink2": "#b3b3b3",
    "line": "#262626",
    "panelScrim": "#E6000000"
  },
  "typography": {
    "li": { "family": "sans-serif", "size": 20, "weight": 400 },
    "meta": { "family": "sans-serif", "size": 17, "weight": 400 }
  },
  "layout": { "gutter": 40, "radius": 10 },
  "components": {
    "chip": { "height": 44, "radius": 22 }
  }
}
```

### Settings tokens

The Settings renderer uses the pack's list surface, focus state, typography, and chip radius.
Use `colors.listFill`, `colors.listStroke`, `colors.listFillFocused`, `radii.listItem`,
and `type.li`, `type.liMeta`, and `type.meta` to style rows.

| Spacing token | Scope |
| --- | --- |
| `listPaddingStart`, `listPaddingEnd`, `listPaddingVertical`, `listValueWidth` | Shared row padding and value width |
| `settingsColumnGap` | Space between Settings columns |
| `settingsTabPadding`, `settingsTabInset`, `settingsBottomInset` | TV category strip and list |
| `settingsPairingWidth`, `settingsPairingInset`, `settingsQrSize` | TV phone pairing panel |
| `settingsRailWidth` | Web section navigation at desktop widths |

Register the same asset for Android TV and web to make it available as a shared theme.
Installed TV reskins inherit a registered layout and can override its visual tokens on that TV.

ScenixTube cards use `cards.tube.width` or `cards.tube.across` for their base width and
`cards.tube.aspect` for their image height-to-width ratio. `spacing.tubeCardGap` and
`spacing.tubeCaptionBlock` control the gap and minimum caption height. The profile's 100–150%
card scale multiplies the base dimensions. Titles and bylines appear below the thumbnail,
including for older packs that declare `cards.tube.caption` as `overlay`.

### Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | Yes | Stable theme id |
| `name` | string | Yes | Human-readable name |
| `version` | string | Yes | Semver version |
| `asset` | string | Yes | Theme asset filename or URL |
| `pack` | string | Yes | Visual family name |
| `layout` | string | Yes | Layout engine id |
| `targets` | string[] | No | Platforms: `["android-tv"]`, `["web"]`, or both |
| `primary` | boolean | No | Default theme for TV |
| `kidsOnly` | boolean | No | Restricted to kids profiles |

## Registry

The `SdkRegistry` object is the central registration point:

```kotlin
// Register an add-on
SdkRegistry.registerAddon(AddonSpec("com.example.anime", "Example Anime", "https://example.com/manifest.json"))

// Register a theme
SdkRegistry.registerTheme(ThemeSpec("com.example.mytheme", "My Theme", "1.0.0", "theme-mytheme.json", "Custom", "classic"))

// Discover capabilities
val animeAddon = SdkRegistry.addon("com.example.anime")
val tvThemes = SdkRegistry.themesForTarget("android-tv")
```

## Building and testing

1. Write your manifest JSON
2. Validate with `parseManifest(json)` in the Addon SDK
3. Host the manifest on HTTPS
4. Submit the manifest URL through Settings → Sources on Scenix TV
5. The TV fetches, validates, and plans requests automatically

## Security

- All add-on manifests must be served over HTTPS
- Manifests are validated before any request is made
- Route segments are escaped — add-on-supplied values can never inject paths
- Themes are pure data (JSON) — no executable code
