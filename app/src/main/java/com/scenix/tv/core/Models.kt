package com.scenix.tv.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * The hub sends an explicit `null` for every field it does not know (§1 says a missing field is a
 * neutral default, not an absent key). Android's `optString` answers that with the four-letter word
 * "null", which then reaches the screen as "Now: null". Every string read here goes through these
 * instead: a JSON null is an absent value.
 */
internal fun s(o: JSONObject, name: String, def: String = ""): String =
    if (o.isNull(name)) def else o.optString(name, def)

internal fun sa(a: JSONArray, i: Int, def: String = ""): String =
    if (a.isNull(i)) def else a.optString(i, def)

/** A JSON array of strings, as a list, with JSON nulls and blanks left out. */
internal fun stringList(a: JSONArray?): List<String> {
    if (a == null) return emptyList()
    val out = ArrayList<String>(a.length())
    for (i in 0 until a.length()) {
        val v = sa(a, i, "")
        if (v.isNotBlank()) out.add(v)
    }
    return out
}

/**
 * The only shared data shape — every surface and every addon answer maps into it, field for field.
 *
 * The app never invents content and never re-shapes this: the backend sends it, the standalone
 * host parses it, and the page reads the same JSON. Missing fields get neutral defaults so a
 * backend that adds or drops a field cannot crash the app (forward compatibility).
 */

/**
 * `{ "now": "Match", "quality": "720p", "number": 12, "health": "working" }`
 *
 * `health` is the same vocabulary a hub publishes: `working`, `dead`, or `unknown` when a feed has
 * never been checked or the evidence is more than a day old. The player and the live wall read it to
 * lead with a feed that answered, but an unknown feed is never hidden — it is the normal state of a
 * channel nobody has tuned yet.
 */
/** One programme from the hub's optional XMLTV guide (core/guide.js): what is on, or what comes next. */
data class Programme(
    val title: String = "",
    val startMs: Long = 0,
    val stopMs: Long = 0,
    val minsLeft: Int = 0,
    /** 0..1000, the hub's own read of how far into the programme the wall clock sits. */
    val progress: Int = 0,
    val category: String = "",
) {
    companion object {
        fun from(o: JSONObject?): Programme? {
            if (o == null) return null
            val t = s(o, "title", "")
            if (t.isEmpty()) return null
            return Programme(
                title = t,
                startMs = o.optLong("start", 0L),
                stopMs = o.optLong("stop", 0L),
                minsLeft = o.optInt("minsLeft", 0),
                progress = o.optInt("progress", 0),
                category = s(o, "category", ""),
            )
        }
    }
}

data class Live(
    val now: String = "",
    val quality: String = "",
    // The channel's place in the operator's numbering ("12 · &TV"). The hub assigns it; 0 means the
    // hub did not number this one and the app falls back to its position in the row.
    val number: Int = 0,
    val health: String = "",
    val checkedAt: Long = 0,
    val latencyMs: Long = 0,
    val error: String = "",
    // The optional XMLTV guide the owner pointed settings.live.xmltv at. Empty title = this hub
    // knows nothing about what is on; the player header then shows only the channel name, as before.
    val nowProgramme: Programme? = null,
    val nextProgramme: Programme? = null,
) {
    companion object {
        fun from(o: JSONObject?): Live? {
            if (o == null) return null
            val l = Live(
                now = s(o, "now", ""),
                quality = s(o, "quality", ""),
                number = o.optInt("number", 0),
                health = s(o, "health", ""),
                checkedAt = o.optLong("checkedAt", 0L),
                latencyMs = o.optLong("latencyMs", 0L),
                error = s(o, "error", ""),
                nowProgramme = Programme.from(o.optJSONObject("now")),
                nextProgramme = Programme.from(o.optJSONObject("next")),
            )
            return if (l.now.isEmpty() && l.quality.isEmpty() && l.number <= 0 &&
                l.health.isEmpty() && l.checkedAt <= 0L && l.nowProgramme == null && l.nextProgramme == null
            ) null else l
        }
    }
}

/** `{ "positionMs": 0, "watchedMs": 0 }` */
data class Progress(
    val positionMs: Long = 0,
    val watchedMs: Long = 0,
    /** Which episode of a series this stopped on, so Play resumes that episode instead of S01E01. */
    val episode: Episode? = null,
    val durationMs: Long = 0L,
) {
    val fraction: Float
        get() {
            val length = durationMs.takeIf { it > 0L } ?: watchedMs
            return if (length <= 0L) 0f else (positionMs.toFloat() / length).coerceIn(0f, 1f)
        }

    companion object {
        fun from(o: JSONObject?): Progress? = o?.let {
            val e = it.optJSONObject("episode")
            val se = if (e == null) null else Episode(
                e.optInt("season", 0), e.optInt("episode", 0), s(e, "title", ""),
            ).takeIf { q -> q.season > 0 && q.episode > 0 }
            Progress(it.optLong("positionMs", 0L), it.optLong("watchedMs", 0L), se, it.optLong("durationMs", 0L))
        }
    }
}

/**
 * One entry of `sources[]` — the dedupe result means everything lives behind ONE tile, so the
 * app shows this list under "Play from" instead of ever showing two tiles for one title.
 */
data class Source(
    val provider: String = "",
    val label: String = "",
    val kind: String = "http",       // http | hls | dash | yt | torrent
    val quality: String = "",
    val sizeBytes: Long = 0,
    val risk: String = "",           // e.g. "0.7x" — the hub's measured realtime, shown honestly
    val mode: String = "",           // direct | proxy | gateway — gateway is plain seekable HTTP
    val score: Double = 0.0,         // the hub's ranking; higher first
    val why: List<String> = emptyList(),   // why the hub ranked it this way, shown to the viewer
    /**
     * The source's video codec family, when this app can tell: h264, hevc, av1, vp9, mpeg4.
     * Empty when unknown — the client then tries direct and falls back to transcode on decode failure.
     */
    val videoCodec: String = "",
    /**
     * The resolved stream URL when this Source is a direct media address (e.g. a YouTube stream
     * extracted through Innertube). Empty when the URL lives elsewhere (hub answer, addon stream
     * resolved through urlFor, local file, torrent magnet).
     */
    val url: String = "",
    /**
     * Answering peers for a P2P copy, as far as anyone knows: what the add-on stated on its own row, or what
     * a hub's engine counted for it. [SeatLiveness.UNKNOWN] when nobody said. It changes which copy a Play
     * press asks for first — see [SeatLiveness] — and it used to be parsed by a hub and thrown away here.
     */
    val seeds: Int = SeatLiveness.UNKNOWN,
    val id: String = "",
    val magnet: String? = null,
) {
    /** Position in the hub's ranking, 1-based, for "Switched to Source 2". */
    companion object {
        fun from(o: JSONObject): Source = Source(
            id = s(o, "id", ""),
            provider = s(o, "provider", ""),
            label = s(o, "label", ""),
            kind = s(o, "kind", "http").lowercase(),
            quality = s(o, "quality", ""),
            sizeBytes = o.optLong("sizeBytes", 0L),
            risk = s(o, "risk", ""),
            mode = s(o, "mode", ""),
            score = o.optDouble("score", 0.0),
            why = strList(o.optJSONArray("why")),
            videoCodec = s(o, "videoCodec", ""),
            url = s(o, "url", ""),
            // A hub that counted peers on this press says so; a null means it never learned, which is not
            // the same claim as "zero peers".
            seeds = if (o.has("seeders") && !o.isNull("seeders")) o.optInt("seeders", SeatLiveness.UNKNOWN)
                    else SeatLiveness.UNKNOWN,
        )

        /** `rating` may be a number or the hub's { value, source } record; both read the same. */
        private fun ratingValue(v: Any?): Double = when (v) {
            is Number -> v.toDouble()
            is JSONObject -> v.optDouble("value", 0.0)
            is String -> v.toDoubleOrNull() ?: 0.0
            else -> 0.0
        }

        private fun ratingSource(v: Any?): String =
            if (v is JSONObject) s(v, "source", "") else ""

        private fun strList(a: JSONArray?): List<String> {
            if (a == null) return emptyList()
            val out = ArrayList<String>(a.length())
            for (i in 0 until a.length()) out.add(sa(a, i, ""))
            return out.filter { it.isNotBlank() }
        }
    }
}

/**
 * One episode of a series. The hub lists these from the addon's own episode map and addresses streams
 * as `<show>:<season>:<episode>`, so playing a particular episode is only a matter of naming it in the
 * play request — the tile itself stays the series, which is what keeps rows, dedupe and Continue sane.
 */
data class Episode(
    val season: Int,
    val episode: Int,
    val title: String = "",
    /**
     * The addon's own artwork for this hour. Empty means the detail page falls back to the series
     * poster, which is what every tile looked like before this field existed.
     */
    val thumb: String = "",
    /** What the addon says happens in this episode; the detail page prints it under the title. */
    val synopsis: String = "",
    /** When it aired, in epoch ms; 0 means the addon never said, which is not a claim of "never". */
    val releasedAt: Long = 0L,
) {
    /** What a person reads on a button: "S1 E4". */
    fun label(): String = "S${season} E${episode}"

    /** What a release is named on disk and in the player's title line: "S01E04". */
    fun code(): String = "S%02dE%02d".format(season, episode)

    /** The episode line for the player: "S01E04 · Cripples, Bastards and Broken Things". */
    fun named(): String = if (title.isBlank()) code() else "${code()} \u00B7 $title"

    companion object {
        /**
         * One episode record as both backends spell it — `{season, episode, title, thumb, synopsis,
         * releasedAt}` — so an episode list read from a hub answer and one built here from an addon's
         * `videos` arrive at the detail page with the same keys.
         */
        @JvmStatic
        fun from(o: JSONObject): Episode = Episode(
            season = o.optInt("season", 0),
            episode = o.optInt("episode", 0),
            title = s(o, "title", ""),
            thumb = s(o, "thumb", ""),
            synopsis = s(o, "synopsis", ""),
            releasedAt = o.optLong("releasedAt", 0L),
        )
    }
}

/**
 * The item. `identity` is the merge key (`imdb:tt…`, else `norm:<slug>-<year>`); the app must
 * treat it as the primary key for everything (detail, progress, dedupe guard).
 */
data class Item(
    val identity: String = "",
    val type: String = "movie",      // movie | series | channel | video
    val title: String = "",
    val year: Int = 0,
    val poster: String? = null,
    val backdrop: String? = null,
    val logo: String? = null,
    /** This viewer's own percentage, learned from watch history by the hub; 0 = not known yet. */
    val match: Int = 0,
    /** A recent release or a recent library addition, as the hub defines "New" for every surface. */
    val isNew: Boolean = false,
    /** The addon's editorial rating (IMDb when available); separate from `match`. */
    val rating: Double = 0.0,
    val ratingSource: String = "",
    val maturity: String = "",
    val durationMs: Long = 0,
    val languages: List<String> = emptyList(),
    val genres: List<String> = emptyList(),
    val addedAt: Long = 0,           // first sweep the hub saw it
    val releasedAt: Long = 0,        // from Cinemeta
    val inCinemas: Boolean = false,  // released within 8 weeks
    val live: Live? = null,
    val progress: Progress? = null,
    val kids: Boolean = false,       // optional hub annotation; kids-guard uses it if present
    val sources: List<Source> = emptyList(),
    /** Cast member names, when the addon knows them. */
    val cast: List<String> = emptyList(),
    /** Director name, when the addon knows it. */
    val director: String = "",
    /** Tagline shown under the title on the detail page. */
    val tagline: String = "",
    /**
     * The source app's own byline for a video — "channel · views · runtime". Hub records never set it.
     * ScenixTube does, because the reference prints exactly this line under every tile and the shared tile
     * already carries the slot; a second card component for the tube is how the two would drift apart
     * (docs/TUBE-SMARTTUBE-PARITY.md §7 gap 2).
     */
    val cardMeta: String = "",
    /**
     * The runtime the reference burns into the bottom-right corner of every card ("21:37"). Hub records carry
     * no such string; ScenixTube lifts it out of its byline. Kept separate from `cardMeta` because it is drawn
     * ON the art while the byline is drawn under it (docs/TUBE-SMARTTUBE-PARITY.md §7 gap 2).
     */
    val cardDuration: String = "",
    /**
     * What the title is about, in the addon's own words. The hub spells this key `overview` and takes it
     * from an addon's `description`; the detail page reads `overview`, so a standalone answer that leaves
     * the key out shows no synopsis at all under any theme.
     */
    val overview: String = "",
    /** Content advisories (violence, language, etc.) shown on the detail page. */
    val advisories: List<String> = emptyList(),
    /**
     * Episodes of a series, when the hub knows them. A series is ONE tile with many addresses: this is
     * what lets the Play button say "Play S1 E1" instead of guessing, and what lets the player queue the
     * next episode instead of replaying the same one.
     */
    val episodes: List<Episode> = emptyList(),
    /** Optional hub annotation: subtitle languages it can serve. Drives the CC chip; absent = no chip. */
    val subtitleLanguages: List<String> = emptyList(),
    /**
     * Is this title already in the profile's own list? The hub stamps the answer on every item it
     * delivers, so a card can show its state and a hold can take it out again without asking first.
     */
    val inList: Boolean = false,
    /** This viewer's reaction: like / love / dislike / none. */
    val reaction: String = "",
    /** Whether this viewer marked the title as seen. */
    val seen: Boolean = false,
    val isTubeVideo: Boolean = false,
    val tubeAlternateVideoIds: List<String> = emptyList(),
    val adultContent: Boolean = false,
) {
    /** Artwork to draw for a card of this item, given the card's aspect. */
    fun artFor(wide: Boolean): String? =
        (if (wide) backdrop ?: poster ?: logo else poster ?: logo ?: backdrop)?.takeIf { it.isNotBlank() }

    fun isLive(): Boolean = type == "channel" || live != null

    /** The episode a Play press means when nobody has named one: the earliest one the hub listed. */
    fun firstEpisode(): Episode? = episodes.minWithOrNull(compareBy({ it.season }, { it.episode }))

    /** "S1 E1" for a button; "" when this is not a series with a known episode list. */
    fun episodeLabel(): String = firstEpisode()?.label() ?: ""

    companion object {
        fun from(o: JSONObject): Item = Item(
            identity = s(o, "identity", ""),
            type = s(o, "type", "movie"),
            title = s(o, "title", ""),
            year = o.optInt("year", 0),
            poster = s(o, "poster", "").takeIf { it.isNotBlank() },
            backdrop = s(o, "backdrop", "").takeIf { it.isNotBlank() },
            logo = s(o, "logo", "").takeIf { it.isNotBlank() },
            match = o.optInt("match", 0),
            isNew = o.optBoolean("isNew", false),
            rating = ratingValue(o.opt("rating")),
            ratingSource = ratingSource(o.opt("rating")),
            maturity = s(o, "maturity", ""),
            adultContent = o.optBoolean("adultContent") || o.optInt("tier") == 3,
            durationMs = o.optLong("durationMs", 0L),
            languages = strList(o.optJSONArray("languages")),
            genres = strList(o.optJSONArray("genres")),
            addedAt = o.optLong("addedAt", 0L),
            releasedAt = o.optLong("releasedAt", 0L),
            inCinemas = o.optBoolean("inCinemas", false),
            live = Live.from(o.optJSONObject("live")),
            progress = Progress.from(o.optJSONObject("progress")),
            kids = o.optBoolean("kids", false) || s(o, "scope", "").equals("kids", true),
            sources = srcList(o.optJSONArray("sources")),
            episodes = epList(o.optJSONArray("episodes")),
            subtitleLanguages = strList(o.optJSONArray("subtitleLanguages") ?: o.optJSONArray("subs")),
            inList = o.optBoolean("inList", false),
            cast = strList(o.optJSONArray("cast")),
            director = s(o, "director", ""),
            tagline = s(o, "tagline", ""),
            // `overview` is the hub's key; an addon meta object names the same text `description`.
            overview = s(o, "overview", s(o, "description", "")),
            advisories = strList(o.optJSONArray("advisories")),
            reaction = s(o, "reaction", ""),
            seen = o.optBoolean("seen", false),
        )

        fun list(a: JSONArray?): List<Item> {
            if (a == null) return emptyList()
            val out = ArrayList<Item>(a.length())
            for (i in 0 until a.length()) {
                val o = a.optJSONObject(i) ?: continue
                out.add(from(o))
            }
            return out
        }

        /** `rating` may be a number or the hub's { value, source } record; both read the same. */
        private fun ratingValue(v: Any?): Double = when (v) {
            is Number -> v.toDouble()
            is JSONObject -> v.optDouble("value", 0.0)
            is String -> v.toDoubleOrNull() ?: 0.0
            else -> 0.0
        }

        private fun ratingSource(v: Any?): String =
            if (v is JSONObject) s(v, "source", "") else ""

        private fun strList(a: JSONArray?): List<String> {
            if (a == null) return emptyList()
            val out = ArrayList<String>(a.length())
            for (i in 0 until a.length()) out.add(sa(a, i, ""))
            return out.filter { it.isNotBlank() }
        }

        private fun epList(a: JSONArray?): List<Episode> {
            if (a == null) return emptyList()
            val out = ArrayList<Episode>(a.length())
            for (i in 0 until a.length()) {
                val o = a.optJSONObject(i) ?: continue
                // A season or episode nobody numbered cannot be addressed, so it cannot be played.
                val ep = Episode.from(o)
                if (ep.season > 0 && ep.episode > 0) out.add(ep)
            }
            return out
        }

        private fun srcList(a: JSONArray?): List<Source> {
            if (a == null) return emptyList()
            val out = ArrayList<Source>(a.length())
            for (i in 0 until a.length()) {
                val o = a.optJSONObject(i) ?: continue
                out.add(Source.from(o))
            }
            return out
        }
    }
}


/** Shared tolerant parse: a JSON array of strings, or an empty list. Never throws. */
internal fun jsonStrings(a: JSONArray?): List<String> {
    if (a == null) return emptyList()
    val out = ArrayList<String>(a.length())
    for (i in 0 until a.length()) {
        val v = sa(a, i, "")
        if (v.isNotBlank()) out.add(v)
    }
    return out
}
