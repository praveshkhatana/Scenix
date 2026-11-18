package com.scenix.tv.sdk

import org.json.JSONObject

/**
 * Public SDK surface for theme developers.
 *
 * A theme is a visual skin for the Scenix TV player and home screens. Themes are declared in a
 * manifest (themes.json) with an asset pointer to a theme JSON file. Each theme can target
 * android-tv, web, or both.
 *
 * See [ThemeSpec] for the manifest entry and [ThemeAsset] for the theme asset structure.
 */

/**
 * One theme entry in the themes registry.
 *
 * @property id — stable theme id (e.g. "scenix-ps5", "com.example.mytheme")
 * @property name — human-readable name shown in Settings → Themes
 * @property version — semver string
 * @property asset — asset filename within the app (or URL for web-hosted themes)
 * @property pack — visual family ("Console Scene", "Classic", "Game", ...)
 * @property layout — layout engine id ("console-scene", "classic", "cinema", ...)
 * @property targets — platforms this theme runs on: ["android-tv"], ["web"], or both
 * @property primary — whether this is the default theme for TV
 * @property kidsOnly — whether this theme is restricted to kids profiles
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
 * One theme asset definition. The asset JSON file referenced by [ThemeSpec.asset] contains
 * color tokens, typography, layout metrics, and component overrides.
 */
public data class ThemeAsset(
    public val id: String,
    public val version: String,
    public val colors: Map<String, String> = emptyMap(),
    public val typography: Map<String, ThemeTypography> = emptyMap(),
    public val layout: Map<String, Any> = emptyMap(),
    public val components: Map<String, ThemeComponent> = emptyMap(),
)

/**
 * Typography token.
 */
public data class ThemeTypography(
    public val family: String,
    public val size: Float,
    public val weight: Int = 400,
    public val letterSpacing: Float = 0f,
)

/**
 * Component override.
 */
public data class ThemeComponent(
    public val name: String,
    public val props: Map<String, Any> = emptyMap(),
)

/**
 * Theme registry: the list of themes the TV knows about. Developers add entries here to
 * register their theme. The registry is loaded from app/src/main/assets/themes.json
 * and can be extended at runtime by the hub or by the TV's own settings.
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
 * Global theme registry instance.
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
 * Example theme asset JSON skeleton.
 */
public val EXAMPLE_THEME_ASSET: JSONObject = JSONObject().apply {
    put("id", "com.example.mytheme")
    put("version", "1.0.0")
    val colors = JSONObject()
    colors.put("background", "#0a0a0a")
    colors.put("surface", "#1a1a1a")
    colors.put("primary", "#ffffff")
    colors.put("ink", "#ffffff")
    colors.put("ink2", "#b3b3b3")
    colors.put("line", "#262626")
    colors.put("panelScrim", "#E6000000")
    put("colors", colors)
    val typography = JSONObject()
    typography.put("li", JSONObject().put("family", "sans-serif").put("size", 20f).put("weight", 400))
    typography.put("meta", JSONObject().put("family", "sans-serif").put("size", 17f).put("weight", 400))
    put("typography", typography)
    put("layout", JSONObject().put("gutter", 40f).put("radius", 10f))
    val components = JSONObject()
    components.put("chip", JSONObject().put("height", 44f).put("radius", 22f))
    put("components", components)
}
