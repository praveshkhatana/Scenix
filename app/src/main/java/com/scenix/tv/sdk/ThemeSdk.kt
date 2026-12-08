package com.scenix.tv.sdk

import org.json.JSONObject

/**
 * Public SDK surface for theme developers.
 *
 * A theme is a visual skin for the Scenix TV player and home screens. A curated theme is declared in
 * a registry row ([ThemeSpec]) inside `app/src/main/assets/themes.json` that points at a theme asset
 * file (`app/src/main/assets/theme-*.json`). The rendering engine (`com.scenix.tv.core.Theme`) parses
 * that asset and reads its token groups.
 *
 * The engine reads FLAT token groups, not a nested dialect:
 *
 * - `colors`   — flat colour keys: `bg`, `surface`, `surface2`, `line`, `ink`, `ink2`, `ink3`, `brand`.
 *   `onBrand` is derived from `brand` luminance, so it is never set directly.
 * - `spacing`  — lengths in mockup px: `gutter`, `tubeCardGap`, `listPaddingStart`, ...
 * - `radii`    — corner radii in mockup px: `card`, `chip`, `button`, `listItem`, `panel`, ...
 * - `type`     — NUMERIC sizes in mockup px: `li`, `liMeta`, `meta`, `chip`, `rowTitle`, ...
 * - `focus`    — focus behaviour: `ringWidth`, `scale`, `durationMs`, `glowInset`, ...
 * - `cards`    — tile geometry: `poster.{width,aspect}`, `tube.{across,aspect}`, ...
 * - `pack`     — structural choices: `hero`, `rows`, `card`, `focus`, `motion`, `detail`, ...
 *
 * Every length and type size is authored at 1920x1080; the engine scales by
 * `min(screenW/1920, screenH/1080)`. Transparency is `rgba(r,g,b,a)`, never eight-digit hex.
 *
 * The historical SDK vocabulary (`colors.background`, `colors.primary`, `typography.li.size`,
 * `layout.gutter`, `layout.radius`, `components.chip.height`) was never implemented by the engine;
 * see the mapping table in `app/src/main/assets/sdk/README.md`. `colors.background` -> `colors.bg`,
 * `colors.primary` -> `colors.brand`, `layout.gutter` -> `spacing.gutter`, `layout.radius` ->
 * `radii.*`, `components.*.radius` -> `radii.*`.
 *
 * Registration: [SdkRegistry] is the single public entry point; [ThemeRegistry]/[Themes] is the
 * backing theme collection it forwards to.
 */

/**
 * One theme entry in the themes registry (`app/src/main/assets/themes.json`).
 *
 * The row identifies a theme and points at its asset. The structural contract the engine honours
 * lives in the asset's `pack` block, not in this row.
 *
 * @property id — stable theme id (e.g. "scenix-ps5", "com.example.mytheme")
 * @property name — human-readable name shown in Settings -> Themes
 * @property version — semver string
 * @property asset — asset filename within the app (or URL for web-hosted themes)
 * @property pack — visual family ("Console Scene", "Classic", "Game", ...)
 * @property layout — layout family label for the registry/renderer ("console-scene", "classic", ...)
 * @property targets — platforms this theme runs on: ["android-tv"], ["web"], or both
 * @property primary — optional SDK-model flag; NOT read by the rendering engine
 * @property kidsOnly — optional SDK-model flag; NOT read by the rendering engine
 * @property sha256 — asset integrity hash (hex)
 */
public data class ThemeSpec(
    public val id: String,
    public val name: String,
    public val version: String,
    public val asset: String,
    public val pack: String,
    public val layout: String,
    public val targets: List<String> = listOf("android-tv", "web"),
    public val primary: Boolean = false,
    public val kidsOnly: Boolean = false,
    public val sha256: String? = null,
)

/**
 * One theme asset definition: the flat token groups the engine (`com.scenix.tv.core.Theme`) reads
 * from the asset file referenced by [ThemeSpec.asset]. Groups mirror the engine exactly — there is
 * no `typography`, `layout`, or `components` block. Colours are flat strings; spacing/radii/type/
 * focus are numeric values in mockup px (scaled per device by the engine).
 */
public data class ThemeAsset(
    public val id: String,
    public val version: String,
    /** Flat colour keys: bg, surface, surface2, line, ink, ink2, ink3, brand, focusRing, panelScrim, ... */
    public val colors: Map<String, String> = emptyMap(),
    /** Lengths in mockup px: gutter, tubeCardGap, listPaddingStart, ... */
    public val spacing: Map<String, Double> = emptyMap(),
    /** Corner radii in mockup px: card, chip, button, listItem, panel, ... */
    public val radii: Map<String, Double> = emptyMap(),
    /** Numeric type sizes in mockup px: li, liMeta, meta, chip, rowTitle, ... */
    public val type: Map<String, Double> = emptyMap(),
    /** Focus behaviour: ringWidth, scale, durationMs, glowInset, ... */
    public val focus: Map<String, Double> = emptyMap(),
)

/**
 * Theme registry: the collection of themes the SDK knows about at runtime.
 *
 * [Themes] is the global instance. [SdkRegistry.registerTheme] forwards here; prefer [SdkRegistry]
 * as the documented entry point. Curated themes that ship with the app are declared in
 * `app/src/main/assets/themes.json` and loaded by the engine at startup — this registry is for
 * runtime/dynamic registration, not for shipping a curated pack.
 */
public class ThemeRegistry {
    private val themes = mutableListOf<ThemeSpec>()

    public fun register(spec: ThemeSpec) {
        themes.removeAll { it.id == spec.id }
        themes.add(spec)
    }

    public fun unregister(id: String) {
        themes.removeAll { it.id == id }
    }

    public fun all(): List<ThemeSpec> = themes.toList()

    public fun forTarget(target: String): List<ThemeSpec> =
        themes.filter { it.targets.contains(target) }

    public fun find(id: String): ThemeSpec? = themes.firstOrNull { it.id == id }

    public fun primary(): ThemeSpec? = themes.firstOrNull { it.primary }
        ?: themes.firstOrNull()
}

/**
 * Global theme registry instance backing [SdkRegistry].
 */
public val Themes = ThemeRegistry()

/**
 * Example theme spec for developers to copy and adapt.
 */
public val EXAMPLE_THEME_SPEC: ThemeSpec = ThemeSpec(
    id = "com.example.mytheme",
    name = "My Theme",
    version = "1.0.0",
    asset = "theme-mytheme.json",
    pack = "Custom",
    layout = "classic",
    targets = listOf("android-tv", "web"),
    primary = false,
    kidsOnly = false,
)

/**
 * Example theme asset JSON skeleton using the engine's real flat vocabulary. Mirrors
 * `app/src/main/assets/sdk/example-theme-asset.json`.
 */
public val EXAMPLE_THEME_ASSET: JSONObject = JSONObject().apply {
    put("id", "com.example.mytheme")
    put("version", "1.0.0")
    put("brandMark", "M")
    put("canvas", JSONObject().put("width", 1920).put("height", 1080))
    val colors = JSONObject()
    colors.put("bg", "#0A0A0A")
    colors.put("surface", "#1A1A1A")
    colors.put("surface2", "#232323")
    colors.put("line", "#262626")
    colors.put("ink", "#FFFFFF")
    colors.put("ink2", "#B3B3B3")
    colors.put("ink3", "#7D7D7D")
    colors.put("brand", "#E50914")
    colors.put("focusRing", "#FFFFFF")
    colors.put("panelScrim", "rgba(0,0,0,0.9)")
    put("colors", colors)
    put("spacing", JSONObject().put("gutter", 64).put("tubeCardGap", 24))
    put("radii", JSONObject().put("card", 8).put("chip", 8).put("button", 8).put("listItem", 8))
    put("type", JSONObject().put("li", 22).put("liMeta", 20).put("meta", 17).put("chip", 20).put("rowTitle", 28))
    put("focus", JSONObject().put("ringWidth", 4).put("scale", 1.06).put("durationMs", 160).put("glowInset", 24).put("glowInsetSm", 16))
    val cards = JSONObject()
    cards.put("poster", JSONObject().put("width", 280).put("aspect", 1.5).put("caption", false).put("fullBleed", false))
    cards.put("tube", JSONObject().put("across", 5).put("aspect", 0.5625).put("caption", "below").put("fullBleed", false))
    put("cards", cards)
    put("pack", JSONObject()
        .put("name", "Custom").put("hero", "full").put("heroAlign", "left").put("heroHeight", 540)
        .put("rows", "poster").put("card", "overlay").put("focus", "ring").put("focusColor", "#FFFFFF")
        .put("motion", "rise").put("detail", "backdrop"))
}