package com.scenix.tv.core

import com.scenix.tv.sdk.ThemeScreenContract
import org.json.JSONObject
import java.util.Locale

/**
 * Structural Home contract for a theme pack.
 *
 * A palette is deliberately not a Home layout.  This small, validated contract lets a pack choose
 * the composition that Browse hosts: an Apple scene with preview selectors, a Netflix cinema
 * billboard, a PS5-style focused hub, or a future Roku/Clean/Magnifier surface.  Views consume
 * these enums rather than asking for a theme id, so a new pack cannot accidentally inherit an
 * unrelated family's navigation just because it shares a blue colour token.
 *
 * JSON lives in the theme's `pack` block:
 *
 * ```json
 * {
 *   "homeLayout": "ps5",
 *   "homeNavigation": "utility",
 *   "homeHero": "focused-hub",
 *   "homeRails": "hub"
 * }
 * ```
 *
 * Unknown values intentionally fall back to `LEGACY`/`PACK`/`SHARED_SLIDER`/`STACKED`, preserving
 * a usable Home screen for third-party packs while making the unsupported value harmless.
 */
data class HomeLayoutSpec(
    val family: Family,
    val navigation: Navigation,
    val hero: Hero,
    val rails: Rails,
) {
    /** Families are composition families, not brand names or palettes. */
    enum class Family {
        LEGACY,
        APPLE_SCENE,
        NETFLIX_CINEMA,
        PS5_HUB,
        ROKU_GRID,
        CLEAN,
        KIDS,
        MAGNIFIER,
        GLASS,
    }

    /** The global Home route is intentionally separate from the visible control treatment. */
    enum class Navigation {
        /** Use the existing pack's nav grammar for backward-compatible/legacy packs. */
        PACK,
        /** Top textual navigation, as used by a cinema browsing surface. */
        TOP_BAR,
        /** Small PS5-inspired utility controls; never an Apple pill. */
        UTILITY,
        /** The Home composition owns all navigation/focus stops itself. */
        NONE,
    }

    /** The visual and interaction relationship between the active title and its recommendations. */
    enum class Hero {
        /** Existing HeroComponent with an embedded preview selector. */
        SHARED_SLIDER,
        /** Wide billboard directly advanced from its CTA edges; no duplicate preview rail. */
        CINEMA_BILLBOARD,
        /** Focused content hub: the selected large tile is the stage and the rail is the navigator. */
        FOCUSED_HUB,
        /** Two glass feature cards side by side above a chip row; a light, calm composition. */
        DUAL_CARDS,
        /** The measured liquid-glass replica: tinted specular plates on a photo wash, chip rail, captioned posters. */
        GLASS_CARDS,
        /** A bright stage with black pill navigation and two feature cards for young households. */
        KIDS_STAGE,
        /** No billboard: content begins with the primary browse surface. */
        NONE,
    }

    /** How the rest of Home occupies the screen after the lead composition. */
    enum class Rails {
        /** Conventional vertically stacked shelves. */
        STACKED,
        /** Rails are an integral part of the focused hub rather than a detached page below it. */
        HUB,
        /** Grid-first browsing (Roku-like). */
        GRID,
        /** Large, low-density rails for accessibility/Magnifier packs. */
        LARGE,
    }

    /** A separate host/component is required; using the Apple holder would be a visual bug. */
    val ownsComposition: Boolean
        get() = family != Family.LEGACY && family != Family.APPLE_SCENE

    companion object {
        private val presentation get() = ThemeScreenContract.home.presentation
        private val families = mapOf(
            "legacy" to Family.LEGACY, "apple" to Family.APPLE_SCENE,
            "netflix" to Family.NETFLIX_CINEMA, "ps5" to Family.PS5_HUB, "roku" to Family.ROKU_GRID,
            "clean" to Family.CLEAN, "kids" to Family.KIDS, "magnifier" to Family.MAGNIFIER,
            "glass" to Family.GLASS,
        )

        fun from(pack: JSONObject): HomeLayoutSpec {
            val familyOptions = presentation.getJSONObject("families")
            val value = normalized(pack.optString("homeLayout"))
            val key = familyOptions.keys().asSequence().firstOrNull {
                familyOptions.getJSONObject(it).getJSONArray("aliases").includes(value)
            } ?: "legacy"
            val defaults = familyOptions.getJSONObject(key)
            fun resolve(name: String, field: String, fallback: String): String {
                val options = presentation.getJSONObject(name)
                val input = normalized(pack.optString(field, defaults.getString(name)))
                return options.keys().asSequence().firstOrNull {
                    options.getJSONArray(it).includes(input)
                } ?: fallback
            }
            return HomeLayoutSpec(
                family = families.getValue(key),
                navigation = Navigation.valueOf(enumName(resolve("navigation", "homeNavigation", "pack"))),
                hero = Hero.valueOf(enumName(resolve("hero", "homeHero", "shared-slider"))),
                rails = Rails.valueOf(enumName(resolve("rails", "homeRails", "stacked"))),
            )
        }

        private fun normalized(value: String) = value.trim().lowercase(Locale.US)
        private fun enumName(value: String) = value.replace('-', '_').uppercase(Locale.US)
        private fun org.json.JSONArray.includes(value: String) =
            (0 until length()).any { optString(it) == value }
    }
}
