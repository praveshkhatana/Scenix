package com.scenix.tv.core

import android.content.Context
import com.scenix.tv.BrowseRow
import com.scenix.tv.ScenixApp

/**
 * ScenixTube's shelves in the household's own row shape, so a console-pack zone can be filled from here
 * without one line of tube layout. This is the seam the shelf layer's cache-first pass expects: two
 * answers, not one. [remembered] is what this television kept — no network, paintable before anything has
 * replied — and [fetch] replaces it when YouTube answers, under the same page key and the same band order.
 *
 * Nothing here draws: no geometry, no pack reading, no focus. It is deliberately small enough that the
 * console page can own the composition end to end while Google's answers stay behind this file.
 */
object TubeRows {

    /** The page key these rows answer under: the shared route id every navigation surface already uses. */
    const val TAB = "youtube"

    /**
     * The sign-in door, carried as one item so a surface that only knows how to draw tiles can still offer
     * it. Its type is what a page routes on: it opens ScenixTube's code-entry flow, never a clip.
     */
    const val SIGNIN_ID = "scenix-tube-signin"
    const val SIGNIN_TYPE = "signin"

    /** One band as the shelf layer wants it, with the note that explains what the band really is. */
    data class Band(val row: BrowseRow, val note: String)

    /**
     * The band order, in one place for both the tube page and any zone that later hosts it: local memory
     * first because it works signed out, then the sign-in plate, then the account's own rows, then the
     * categories Google feeds. Trending is left out on purpose — its answer is the same six posters the
     * category rows already carry, one request away.
     */
    fun order(kids: Boolean, signedIn: Boolean, categories: List<String>): List<String> {
        val account = if (!kids && signedIn) listOf("subscriptions") else emptyList()
        val signIn = if (kids) emptyList() else listOf("signin")
        return listOf("continue", "upnext", "watchlater", "history") + signIn + account +
            categories.filter { it != "trending" }
    }

    /** The card → item mapping every tube row shares, so a tile here and a tile there are the same object. */
    fun itemOf(card: YtCard): Item = Item(
        identity = card.videoId,
        type = "video",
        title = card.title,
        poster = card.thumb.ifBlank { null },
        backdrop = card.thumb.ifBlank { null },
    )

    /** Whether this television is presenting the Kids home, which has no Google account door at all. */
    fun kidsSurface(ctx: Context): Boolean = try {
        (ctx.applicationContext as? ScenixApp)?.ctx?.theme?.homeLayout?.family ==
            HomeLayoutSpec.Family.KIDS
    } catch (t: Throwable) {
        false
    }

    /** The categories YouTube will actually answer for, so a zone asks for the same list the tube page does. */
    fun categories(ctx: Context): List<String> = try {
        YouTubeTubePlugin(ctx).feedCategories()
    } catch (t: Throwable) {
        emptyList()
    }

    /**
     * What this television remembers, in band order, without asking Google anything. An empty band is left
     * out rather than carried as a heading over nothing, which is how the tube page closes them too.
     */
    fun remembered(ctx: Context, profileId: String): List<Band> {
        val out = ArrayList<Band>()
        val cont = TubeLibrary.continueWatching(ctx, profileId).map { it.asCard() }
        if (cont.isNotEmpty()) {
            out += Band(
                BrowseRow("continue", "Keep watching", "poster", cont.map { itemOf(it) }),
                "Picks up where this television left off",
            )
        }
        // The account door sits with the local bands rather than after Google's, because signing in is the
        // one thing that changes what Google will answer at all — and a shelf that only appears once the
        // network agrees would be a door that locks itself. A Kids profile gets no door, exactly as the
        // tube page withholds its plate: the household's adult-content rule already governs those shelves.
        if (!TubeAuth.isSignedIn(ctx) && !kidsSurface(ctx)) {
            out += Band(
                BrowseRow(
                    "signin", "ScenixTube account", "poster",
                    listOf(Item(
                        identity = SIGNIN_ID, type = SIGNIN_TYPE,
                        title = "Sign in with your Google account",
                    )),
                    1,
                ),
                "Google's code-entry sign-in, run on this television",
            )
        }
        for ((key, label, prefKey) in listOf(
            Triple("watchlater", "Watch later", TubeLibrary.watchLaterKey(profileId)),
            Triple("history", "History", TubeLibrary.historyKey(profileId)),
        )) {
            val cards = TubeLibrary.entries(ctx, prefKey).map { it.asCard() }
            if (cards.isEmpty()) continue
            out += Band(
                BrowseRow(key, label, "poster", cards.map { itemOf(it) }),
                if (key == "history") "ScenixTube's own list, kept on this television"
                else "Saved from playback on this television",
            )
        }
        return out
    }

    /**
     * What YouTube answers for the category bands. Called back on the worker's thread with whatever came
     * back; a band Google refused is simply absent, and [refusals] says how many were refused so the page
     * can say so instead of showing fewer shelves without explanation.
     */
    fun fetch(ctx: Context, categories: List<String>, done: (bands: List<Band>, refusals: Int) -> Unit) {
        Thread({
            val bands = ArrayList<Band>()
            var refused = 0
            for (cat in categories) {
                val answer = try {
                    YouTubeTubePlugin(ctx).feed(cat)
                } catch (t: Throwable) {
                    null
                }
                val cards = answer?.cards.orEmpty()
                if (cards.isEmpty()) {
                    refused += 1
                    continue
                }
                bands += Band(
                    BrowseRow(cat, cat.replaceFirstChar { it.uppercase() }, "poster",
                        cards.map { itemOf(it) }, cards.size),
                    "YouTube's ${cat.replaceFirstChar { it.lowercase() }} list, read just now",
                )
            }
            done(bands, refused)
        }, "scenix-tube-rows").apply { isDaemon = true }.start()
    }
}
