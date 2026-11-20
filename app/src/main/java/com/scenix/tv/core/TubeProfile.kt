package com.scenix.tv.core

import android.content.Context
import com.scenix.tv.ScenixApp

/**
 * Who is watching, as one decision the tube can ask about.
 *
 * The household's rule, as the owner put it: content is gated **by the profile's age and by content type**,
 * not by what the wallpaper looks like. Age arrives as the hub's own number (the profile editor offers 3, 5,
 * 7 … 17) and is read into four coarse bands — preschool, child, teen, adult — because a six-year-old and a
 * ten-year-old are both children but are not shown the same page. Content type is handled on the ask (a
 * child's home is Google's own `FEkids_home` shelf set, a child's search is video-type filtered) and, where
 * the payload carries no rating at all, by what can honestly be judged from a card: its length and whether it
 * is live.
 *
 * The older, narrower version of this rule: what ScenixTube shows is governed by the **profile's own age flag**, not by what the
 * wallpaper happens to look like. A Kids profile on an adult pack must still see kid-safe rows — measured on
 * p17, the tube read only the active pack's family, so a household that logged a child in on the Game or
 * classic pack got adult categories straight back. The authority is therefore the hub's own per-profile flag
 * (`ProfileInfo.kids`, set by the hub from `kids=true`/`scope=="kids"`), and the pack family survives only as
 * a stand-in for the two things it genuinely describes: which surface grammar a page uses (console zone vs
 * its own page) and what to show before the profile list has answered for the first time on a cold start.
 *
 * The flag is remembered in preferences the moment the hub's profile list is read, because every place that
 * needs it — band order, category rails, a search, the autoplay hand-off — asks synchronously during a paint,
 * and a network round trip there would delay the page for a fact the app already knew a second ago.
 */
object TubeProfile {

    private const val FILE = "scenix"
    private const val PREFIX = "tube_profile_kids_"
    private const val AGE_PREFIX = "tube_profile_age_"
    private const val LANG_PREFIX = "tube_profile_langs_"

    /**
     * The coarse bands the hub already gates its own rows by — the same four the profile editor offers ages
     * into. They are deliberately blunt: nobody can promise a rating-accurate verdict about a YouTube video
     * from a title, and an honest band beats a precise lie.
     */
    enum class Band { PRESCHOOL, CHILD, TEEN, ADULT }

    /**
     * Innertube's video-type `params` token — the same one SmartTube's filter table uses — that narrows a
     * search answer to videos. Lives here, beside the band it belongs to, because "which content type may
     * this person search for" is the profile's decision and not a network detail: putting it in the plugin
     * buried it in a class that cannot be tested without the internet.
     *
     * `null` means send nothing, which is what a Teen and an Adult get. A client that ignores the field
     * simply answers unfiltered rather than failing, so this can only ever narrow what comes back.
     */
    fun searchParams(band: Band): String? =
        if (band == Band.PRESCHOOL || band == Band.CHILD) VIDEO_TYPE_PARAMS else null

    private const val VIDEO_TYPE_PARAMS = "EgIQAQ%3D%3D"

    /**
     * One answer to "who is watching", read by every tube decision. [ageYears] is the hub's own number for
     * this person when it has one; [kids] is the hub's kids flag, which decides the surface rules when no age
     * was ever set; [languages] are the profile's preferences, carried so a later ask can honour them the way
     * the hub's rows already do.
     */
    data class Viewer(
        val profileId: String,
        val kids: Boolean,
        val ageYears: Int?,
        val languages: List<String>,
    ) {
        val band: Band
            get() = when {
                ageYears != null -> when {
                    ageYears < 7 -> Band.PRESCHOOL
                    ageYears < 13 -> Band.CHILD
                    ageYears < 18 -> Band.TEEN
                    else -> Band.ADULT
                }
                // No age on record: the kids flag alone decides, and a kid without an age is treated as a
                // child rather than a preschooler or an adult, which is the narrower of the two mistakes.
                kids -> Band.CHILD
                else -> Band.ADULT
            }

        /** What a log line may print about this person: band and flag, never a name. */
        fun describe(): String = "band=${name(band)}" +
            (ageYears?.let { ", age=$it" } ?: "") + (if (kids) ", kids=true" else "")

        private fun name(band: Band): String = when (band) {
            Band.PRESCHOOL -> "preschool"
            Band.CHILD -> "child"
            Band.TEEN -> "teen"
            Band.ADULT -> "adult"
        }
    }

    /** What the hub said about one person — flag, age band and languages — remembered for the next paint. */
    fun remember(ctx: Context, profileId: String, kids: Boolean, age: String = "", languages: List<String> = emptyList()) {
        if (profileId.isBlank()) return
        val prefs = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        // Only digits are kept: the hub's editor offers whole years, and anything else it might hand back
        // ("", a band label) is not a number to place into a band.
        val digits = age.trim().filter { it.isDigit() }.take(3)
        if (prefs.getBoolean(key(profileId), false) == kids &&
            prefs.getString(ageKey(profileId), "") == digits &&
            prefs.contains(marker(profileId))
        ) return
        prefs.edit()
            .putBoolean(key(profileId), kids)
            .putString(ageKey(profileId), digits)
            .putString(langKey(profileId), languages.joinToString(","))
            .putBoolean(marker(profileId), true)
            .apply()
    }

    /** The whole picture for one person: remembered facts when they exist, the pack's stage as a last stand. */
    fun context(ctx: Context, profileId: String): Viewer {
        val kids = kidsOf(ctx, profileId) ?: surfaceKids(ctx)
        val age = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
            .getString(ageKey(profileId), "").orEmpty().toIntOrNull()
        val langs = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
            .getString(langKey(profileId), "").orEmpty()
            .split(',').map { it.trim() }.filter { it.isNotEmpty() }
        return Viewer(profileId, kids, age, langs)
    }

    /** The hub's answer for this person, or null when this install has never been told. */
    fun kidsOf(ctx: Context, profileId: String): Boolean? {
        if (profileId.isBlank()) return null
        val prefs = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        if (!prefs.contains(marker(profileId))) return null
        return prefs.getBoolean(key(profileId), false)
    }

    /**
     * The gate every content decision reads: the profile flag when it is known, and only as a fallback the
     * active pack's Kids stage — which is what an unauthenticated cold start has to fall back on rather than a
     * guess about the viewer.
     */
    fun kidsForContent(ctx: Context, profileId: String): Boolean = context(ctx, profileId).kids

    /** Whether the active pack is a Kids stage. Composition only: zone vs page, wall, tile scale. */
    fun surfaceKids(ctx: Context): Boolean = try {
        (ctx.applicationContext as? ScenixApp)?.ctx?.theme?.homeLayout?.family ==
            HomeLayoutSpec.Family.KIDS
    } catch (_: Exception) {
        false
    }

    private fun key(profileId: String) = PREFIX + profileId

    private fun ageKey(profileId: String) = AGE_PREFIX + profileId

    private fun langKey(profileId: String) = LANG_PREFIX + profileId

    /** Separates "the hub said adult" from "nobody has ever answered for this profile". */
    private fun marker(profileId: String) = PREFIX + profileId + "_asked"
}
