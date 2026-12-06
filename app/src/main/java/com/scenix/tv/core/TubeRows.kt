package com.scenix.tv.core

import android.content.Context
import android.os.SystemClock
import android.util.LruCache
import com.scenix.tv.BrowseRow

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
    const val HOME_ROW = "scenix-tube-home"

    fun isLibraryBand(key: String): Boolean = key == "continue" || key == "watchlater" || key == "history"

    /**
     * The sign-in door, carried as one item so a surface that only knows how to draw tiles can still offer
     * it. Its type is what a page routes on: it opens ScenixTube's code-entry flow, never a clip.
     */
    const val SIGNIN_ID = "scenix-tube-signin"
    const val SIGNIN_TYPE = "signin"

    /** One band as the shelf layer wants it, with the note that explains what the band really is. */
    data class Band(val row: BrowseRow, val note: String)

    /**
     * The band order shared by ScenixTube pages and zones: the profile library, subscription uploads
     * if requested, and the discovery categories. Trending is left out on purpose — its answer is the same six posters the
     * category rows already carry, one request away.
     */
    fun order(kids: Boolean, signedIn: Boolean, categories: List<String>, player: Boolean = false): List<String> {
        // While a film is playing the screen has one job, and the only next step worth putting under it is
        // the next clip. Measured on the set with p25: six category bands were mounted under the film at once,
        // which is what the household reported as "all tile cards are overlapping on the player screen".
        // Categories, history and watch-later stay on the browse page, where there is room to choose among them.
        if (player) return listOf("upnext")
        val account = if (!kids && signedIn) listOf("subscriptions") else emptyList()
        return listOf("continue", "upnext", "watchlater", "history") + account +
            categories.filter { it != "trending" }
    }

    /** The card → item mapping every tube row shares, so a tile here and a tile there are the same object. */
    fun itemOf(card: YtCard): Item {
        val meta = card.meta.split(" · ").map { it.trim() }
        val duration = card.duration.ifBlank { meta.lastOrNull(runtime::matches).orEmpty() }
        val artwork = card.artwork().ifBlank { null }
        return Item(
            identity = card.videoId,
            type = "video",
            title = card.title,
            poster = artwork,
            backdrop = artwork,
            cardMeta = meta.filter { it.isNotBlank() && it != duration && !runtime.matches(it) }.joinToString(" · "),
            cardDuration = duration,
            isTubeVideo = true,
            tubeAlternateVideoIds = card.alternateVideoIds,
        )
    }

    fun videoIdOf(item: Item): String? {
        if (item.type != "video" || (!item.isTubeVideo && !item.identity.startsWith("yt:"))) return null
        val id = item.identity.removePrefix("yt:")
        return id.takeIf { it.isNotEmpty() && TubeLibrary.youtubeId(it) == it }
    }

    private val runtime = Regex("[0-9]{1,2}:(?:[0-9]{2}:)?[0-9]{2}")

    private data class CachedCatalog(val specs: List<YtFeedSpec>, val loadedAt: Long)
    private val catalogCache = LruCache<TubeProfile.Viewer, CachedCatalog>(8)
    private const val CATALOG_TTL_MS = 120_000L

    fun rememberedCatalog(ctx: Context, profileId: String): List<Band> =
        toBands(rememberedSpecs(ctx, profileId).filter { it.cards.isNotEmpty() }.take(MAX_BANDS))

    /** The last discovery page for this exact viewer, including rows due for a background refresh. */
    fun rememberedSpecs(ctx: Context, profileId: String): List<YtFeedSpec> =
        catalogCache.get(TubeProfile.context(ctx, profileId))?.specs.orEmpty()

    /** A Kids entry can be retained from an upload this viewer's Kids catalogue actually returned. */
    fun kidsCatalogIds(viewer: TubeProfile.Viewer): Set<String> {
        if (!TubeLibrary.needsKidsCatalog(viewer.band)) return emptySet()
        val specs = catalogCache.get(viewer)?.specs.orEmpty()
        return buildSet {
            for (spec in specs) {
                for (card in spec.cards) addAll(TubePlayback.uploadIds(card.videoId, card.alternateVideoIds))
            }
        }
    }

    fun catalogSpecs(ctx: Context, profileId: String, plugin: YouTubeTubePlugin): List<YtFeedSpec> {
        val viewer = TubeProfile.context(ctx, profileId)
        cachedSpecs(viewer).takeIf { it.isNotEmpty() }?.let { return it }
        val specs = plugin.feedCatalog()
        if (TubeProfile.context(ctx, profileId) != viewer) return emptyList()
        if (specs.isNotEmpty()) catalogCache.put(viewer, CachedCatalog(specs, SystemClock.elapsedRealtime()))
        return specs
    }

    private fun cachedSpecs(viewer: TubeProfile.Viewer): List<YtFeedSpec> =
        catalogCache.get(viewer)
            ?.takeIf { SystemClock.elapsedRealtime() - it.loadedAt < CATALOG_TTL_MS }
            ?.specs.orEmpty()

    /** Home previews one discovery row after the active viewer's policy is known. */
    fun fetchHome(ctx: Context, profileId: String, done: (BrowseRow?) -> Unit) {
        if (TubeProfile.kidsOf(ctx, profileId) == null) {
            done(null)
            return
        }
        val viewer = TubeProfile.context(ctx, profileId)
        Thread({
            val plugin = YouTubeTubePlugin(ctx.applicationContext, profileId)
            val cards = runCatching {
                catalogSpecs(ctx, profileId, plugin).firstOrNull { it.cards.isNotEmpty() }?.cards
                    ?: plugin.feedCategories().firstOrNull()?.let { plugin.feed(it).cards }.orEmpty()
            }.getOrDefault(emptyList())
            done(cards.take(12).map(::itemOf).takeIf {
                it.isNotEmpty() && TubeProfile.context(ctx, profileId) == viewer
            }?.let { BrowseRow(HOME_ROW, "ScenixTube", "poster", it) })
        }, "scenix-tube-home").apply { isDaemon = true }.start()
    }

    /**
     * YouTube's own rows for this viewer — YouTube's titles, YouTube's cards — or the legacy category list
     * when the catalogue answer is not in hand yet.
     *
     * [Band.row]'s title is the answer's own ("Top news", "Recommended", a child's "Shows"), so a surface that
     * hosts these bands stops drawing the five names this app chose. Called on a worker thread: the catalogue
     * is network-backed on first use and cached per band afterwards.
     */
    fun catalog(ctx: Context, profileId: String = ""): List<Band> {
        val rows = try {
            catalogSpecs(ctx, profileId, YouTubeTubePlugin(ctx, profileId))
        } catch (t: Throwable) {
            emptyList()
        }
        return toBands(rows)
    }

    private fun toBands(rows: List<YtFeedSpec>): List<Band> =
        rows.map { spec ->
            Band(
                BrowseRow(spec.key, spec.title, spec.style, spec.cards.map { itemOf(it) }, spec.cards.size),
                spec.via.ifBlank { "YouTube's own row for this household" },
            )
        }

    /**
     * Whether this television is presenting the Kids home. Composition only — which surface a door opens
     * into, how tall a tile is — because the content a Kid may see is answered by the profile's own flag
     * (TubeProfile), not by the wallpaper: an adult pack with a Kid profile logged in is still a kid's
     * tube, and a Kids pack driven by an adult profile is not.
     */
    fun kidsSurface(ctx: Context): Boolean = TubeProfile.surfaceKids(ctx)

    /** Who is watching, as the one gate every tube content decision reads. */
    fun kidsForContent(ctx: Context, profileId: String): Boolean =
        TubeProfile.kidsForContent(ctx, profileId)

    /** The categories YouTube will actually answer for, so a zone asks for the same list the tube page does. */
    fun categories(ctx: Context, profileId: String = ""): List<String> = try {
        YouTubeTubePlugin(ctx, profileId).feedCategories()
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
                "Pick up where you left off",
            )
        }
        // No account door. The household's ruling on 2026-11-20 was that ScenixTube runs the way a television
        // does — no account, no pairing dance — and this tile offered exactly that, twice over: it painted as a
        // blank plate ("poster: ? — this card carried no picture address at all"), and one stray OK press on p26
        // issued a device code for youtube.com/activate. The pairing machinery stays in the tree, dormant; no
        // surface hands it to a viewer, so an accidental press cannot start it.
        for ((key, label, entries) in listOf(
            Triple("watchlater", "Watch later", TubeLibrary.watchLater(ctx, profileId)),
            Triple("history", "History", TubeLibrary.history(ctx, profileId)),
        )) {
            val cards = entries.map { it.asCard() }
            if (cards.isEmpty()) continue
            out += Band(
                BrowseRow(key, label, "poster", cards.map { itemOf(it) }),
                if (key == "history") "Your watched videos" else "Videos you saved",
            )
        }
        return out
    }

    /**
     * Rows one surface is handed at once. The catalogue is the first list in this app that can be longer
     * than a screenful (YouTube answers ~30 titled rows for a household), and a console zone mounts one rail
     * per row — so the zone takes the catalogue's own order but only as many rails as the hub home itself
     * draws. A full catalogue stays available through [catalog] for a page that can page through it.
     */
    private const val MAX_BANDS = 14

    /**
     * What YouTube answers for the category bands. Called back on the worker's thread with whatever came
     * back; a band Google refused is simply absent, and [refusals] says how many were refused so the page
     * can say so instead of showing fewer shelves without explanation.
     */
    fun fetch(
        ctx: Context,
        categories: List<String>,
        profileId: String = "",
        done: (bands: List<Band>, refusals: Int) -> Unit,
    ) {
        Thread({
            val bands = ArrayList<Band>()
            var refused = 0
            // The catalogue first: YouTube's own titled rows, which is the whole point of the change the
            // owner asked for ("location based rows nahi banti jaise youtube/smarttube/netflix"). The old
            // category list stays behind it as a floor for the case where no browse answer arrives at all,
            // so a console zone is never emptier than it was before.
            val rows = try {
                catalogSpecs(ctx, profileId, YouTubeTubePlugin(ctx, profileId))
            } catch (t: Throwable) {
                emptyList()
            }
            for (spec in rows) {
                if (spec.cards.isEmpty()) continue
                if (bands.size >= MAX_BANDS) break
                bands += Band(
                    BrowseRow(spec.key, spec.title, spec.style, spec.cards.map { itemOf(it) },
                        spec.cards.size),
                    spec.via.ifBlank { "YouTube's own row, read just now" },
                )
            }
            if (bands.isEmpty()) {
                for (cat in categories) {
                    val answer = try {
                        YouTubeTubePlugin(ctx, profileId).feed(cat)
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
            }
            done(bands, refused)
        }, "scenix-tube-rows").apply { isDaemon = true }.start()
    }
}
