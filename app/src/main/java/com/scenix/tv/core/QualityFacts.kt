package com.scenix.tv.core

/**
 * The standalone half of `hub/core/quality.js`, in the shape a TV can run: pure functions over strings and
 * numbers, no Android, no disk, no network — so the answer a BRAVIA gives itself can be tested in the same
 * JVM as the hub's, and a parity difference fails as a line number rather than as a screen that looks odd.
 *
 * Why this exists at all: the owner's complaint was never that the pick is bad. It was that they could not
 * see what they were being offered — rows that all say `1080p · 3.9 GB` where one is a camcorder print and
 * another a Blu-ray remux — and that they could not say "720p for THIS title" when a night needs less
 * buffering. The hub answers both with a `quality{}` object and with band/grade facts on every row. A
 * standalone TV answered neither: it had no `quality{}` block at all, and its `alternatives[]` rows carried
 * a field called `quality` holding a scraped playlist label. One token, two meanings, and the player reads
 * the first one ([PlayerActivity.kt]'s `reply.optJSONObject("quality")`) into an empty object on a TV that
 * plays by itself.
 *
 * The rule carried over from the hub, because it is the one that has cost real copies everywhere else in
 * this system: **an unknown stays unknown.** No grade for a name that states none, no `0` for a swarm nobody
 * counted, no band invented from "HD". A made-up number here is a menu entry a viewer can press for a
 * picture level this title never had.
 */
object QualityFacts {

    // ---- picture size ----------------------------------------------------------------------------
    //
    // Same table, same ordinals as the hub's, including 1440p at 4.5 between 1080p and 4K rather than
    // renumbering the ladder: `wirePrefs` sizes its per-level caps around 480p=2 / 720p=3 / 1080p=4 / 4K=5,
    // and the owner wants 1440p to be choosable on a panel that reports it. Keep the two tables in step;
    // `QualityParityTest` compares them token by token so a silent fork becomes a red test, not a screen
    // where the TV offers something the hub refuses.
    data class Band(val band: String, val rank: Double, val name: String)

    private val BANDS = listOf(
        Band("360p", 1.0, "360p"),
        Band("480p", 2.0, "480p"),
        Band("576p", 2.0, "576p"),
        Band("720p", 3.0, "720p"),
        Band("1080p", 4.0, "1080p"),
        Band("1440p", 4.5, "1440p"),
        Band("2160p", 5.0, "4K"),
    )

    /** The ordinal for a band name; 0.0 for anything unnamed, so an unstated size never outranks a stated one. */
    fun rankOf(band: String?): Double =
        BANDS.firstOrNull { it.band == band?.lowercase() }?.rank ?: 0.0

    /** What to print beside a band: `4K` rather than `2160p`, which is the word a viewer reads on the shelf. */
    fun bandName(band: String?): String? =
        BANDS.firstOrNull { it.band == band?.lowercase() }?.name ?: band?.takeIf { it.isNotBlank() }

    /** The band spelled the way source rows always spelled it for clients (`1080P`). Unknown stays null. */
    fun initials(band: String?): String? =
        if (BANDS.any { it.band == band?.lowercase() }) band?.uppercase() else null

    private val BAND_TOKEN = Regex("\\b(\\d{3,4})[pi]\\b", RegexOption.IGNORE_CASE)

    /**
     * Which band a release name states — `Movie.2024.2160p.WEB-DL`, `… HD 4K …`, `…1080i…`.
     *
     * An explicit `\d{3,4}[pi]` wins over the word "4K", because add-ons that spell their own quality field
     * `2160p` and labels that say both are the common case. "HD" on its own is marketing, not a size, so it
     * answers null rather than guessing 720p; an oddball like `540p` still gets its nearest band, since a
     * row that says 540 lines is smaller than a 720p one whichever word we print.
     */
    fun bandOf(text: String?): String? {
        val t = text ?: return null
        BAND_TOKEN.find(t)?.let { m ->
            val n = m.groupValues[1].toIntOrNull() ?: return null
            if (n >= 2160) return "2160p"
            BANDS.firstOrNull { it.band.removeSuffix("p").toIntOrNull() == n }?.let { return it.band }
            return BANDS.filter { it.band.removeSuffix("p").toIntOrNull().let { l -> l != null && l <= n } }
                .lastOrNull()?.band
        }
        if (Regex("\\b(4k|uhd|2160)\\b", RegexOption.IGNORE_CASE).containsMatchIn(t)) return "2160p"
        return null
    }

    // ---- how the picture was made ------------------------------------------------------------------
    //
    // Independent of size on purpose: a 1080p CAM is a sharpened camcorder print and a 720p Blu-ray remux
    // beats it, which is the whole reason the owner asked for the grade to be visible. Ranked so low grades
    // sort last; listed either way, because hiding a copy is not the same as ranking it honestly.
    data class Grade(val grade: String, val name: String, val rank: Int, val words: List<String>)

    internal val GRADES = listOf(
        Grade("cam", "CAM", 1, listOf("cam", "camrip", "cam-rip", "cinema")),
        Grade("ts", "TS", 2, listOf("ts", "telesync", "telecine")),
        Grade("screener", "SCREENER", 3, listOf("screener", "scr", "dvdscr", "bdscr", "preair")),
        Grade("dvd", "DVD", 4, listOf("dvd", "dvdr", "dvdiso", "dvdrip", "sdrip", "hdtv", "sdtv",
            "tvrip", "dvb", "vhs", "laserdisc", "pdtv")),
        Grade("web", "WEB", 5, listOf("web-dl", "webdl", "web-rip", "webrip", "web", "amzn", "hulu",
            "atvp", "dsny", "hmax", "netflix", "prime", "crunchyroll")),
        Grade("bluray", "BLURAY", 6, listOf("bluray", "blu-ray", "bdrip", "brrip", "bdmv", "remux",
            "bd50", "bd25", "uhd-remux")),
    )

    /** A word that stands as its own token. Hyphen, underscore, dot and space all separate release names. */
    private fun namesToken(t: String, word: String): Boolean {
        val esc = Regex.escape(word)
        return Regex("(?:^|[^a-z0-9])($esc)(?:[^a-z0-9]|\$)", RegexOption.IGNORE_CASE).containsMatchIn(t)
    }

    private val CONTAINER_SUFFIX = Regex("\\.(mkv|mp4|avi|mov|webm|m4v|m2ts|flv|wmv|ts)$", RegexOption.IGNORE_CASE)

    /**
     * The grade this name claims, best claim winning, null when the name says nothing.
     *
     * Two edge cases handled because they were live bugs in the hub's copies of this code: a trailing `.ts`
     * names a container, not a TeleSync, so it is cut off before matching; and `WEB-DL` contains `web` while
     * `BluRay REMUX` matches twice, so the better rank wins rather than whichever token comes first.
     */
    fun gradeOf(text: String?): Grade? {
        val raw = text ?: return null
        if (raw.isEmpty()) return null
        // Cut the container extension off the end before looking for TS.
        // Same rule as the hub's: keep everything of the extension except its last three characters, so a
        // trailing `.ts` loses itself entirely while `.mkv` leaves the dot behind. `take` rather than
        // `substring`, because `.ts` is only three characters long and the arithmetic goes negative there —
        // which is exactly the crash this mirror had on its first run.
        val t = CONTAINER_SUFFIX.find(raw)?.let { m -> raw.removeSuffix(m.value) + m.value.take(m.value.length - 3) }
            ?: raw
        var best: Grade? = null
        for (g in GRADES) {
            if (g.words.any { namesToken(t, it) }) if (best == null || g.rank > best!!.rank) best = g
        }
        return best
    }

    // ---- one row's facts ---------------------------------------------------------------------------

    /**
     * What can be said about one copy, and where each fact came from.
     *
     * Trust order for size: what this device's own engine knows (a prepared torrent's real filename, then a
     * probed frame size when something measured one) → the add-on's quality field → the release name. The
     * hub reads the same ladder from `describe()`; here there is no ffprobe on a television, so `probe` only
     * appears when a height is handed in explicitly, and `bandFrom` records which of the two real sources
     * answered. A viewer chooses on these words, so promising what the file says beats promising the label.
     */
    data class Facts(
        val band: String?,
        val bandRank: Double,
        val bandFrom: String?,        // probe | addon | name | null
        val grade: String?,
        val gradeName: String?,
        val gradeRank: Int,           // 0 = unstated
        val gradeFrom: String?,       // addon | name | null
        val resolution: String?,      // `1080P`, as rows always spelled it
        val peers: Int?,              // null when nobody counted — never 0 for unknown
    )

    /** The name fields a release name can hide in, most trustworthy first, joined for one parse. */
    private fun nameFields(vararg parts: String?): String =
        parts.filter { !it.isNullOrBlank() }.distinct().joinToString(" \u00B7 ")

    fun describe(
        label: String?,
        quality: String? = null,
        filename: String? = null,
        heightPx: Int? = null,
        peersRaw: Int? = null,
    ): Facts {
        val name = nameFields(filename, label, quality)
        var band: String? = null
        var bandFrom: String? = null
        heightPx?.takeIf { it > 0 }?.let { h ->
            val lines = h
            BANDS.filter { lines >= (it.band.removeSuffix("p").toIntOrNull() ?: return@filter false) }
                .lastOrNull()?.let { band = it.band; bandFrom = "probe" }
        }
        if (band == null) bandOf(quality)?.let { band = it; bandFrom = "addon" }
        if (band == null) bandOf(name)?.let { band = it; bandFrom = "name" }
        val grade = gradeOf(name)
        return Facts(
            band = band,
            bandRank = rankOf(band),
            bandFrom = bandFrom,
            grade = grade?.grade,
            gradeName = grade?.name,
            gradeRank = grade?.rank ?: 0,
            gradeFrom = if (grade == null) null else if (!quality.isNullOrBlank() && gradeOf(quality) == grade) "addon" else "name",
            resolution = initials(band),
            peers = if (peersRaw == null || peersRaw < 0) null else peersRaw,
        )
    }

    /** The tiers a manual switch can honestly offer for this title: only levels that exist in the answer. */
    data class Tier(val band: String, val name: String, val rank: Double, val count: Int)

    fun tiersOffered(rows: List<Facts>): List<Tier> {
        val seen = LinkedHashMap<String, Tier>()
        for (r in rows) {
            val b = r.band ?: continue          // an unstated size is not a menu entry
            val e = seen[b]
            seen[b] = if (e == null) Tier(b, bandName(b) ?: b, r.bandRank, 1)
            else e.copy(count = e.count + 1)
        }
        return seen.values.sortedWith(compareByDescending<Tier> { it.rank }.thenBy { it.band })
    }

    // ---- the picture level this title was pinned to -------------------------------------------------
    //
    // Same contract as the hub: `auto` adapts, an explicit tier is honoured absolutely and is never silently
    // crossed. Standalone has no bandwidth measurement behind the pick, so honouring means "only seats from
    // that tier" and refusing means naming the tier it could not deliver while leaving the alternatives up.

    /** Normalise a pressed `quality` value the way the hub's prefs do: `4k|uhd|2160p` → `2160p`, `auto` → null. */
    fun parseTier(raw: String?): String? {
        val t = raw?.trim()?.lowercase() ?: return null
        if (t.isEmpty()) return null
        return when (t) {
            "auto", "any", "highest", "off" -> null
            "4k", "uhd", "2160", "2160p" -> "2160p"
            "1080", "1080p", "fullhd", "fhd" -> "1080p"
            "1440", "1440p", "qhd" -> "1440p"
            "720", "720p", "hd" -> "720p"
            "480", "480p", "sd" -> "480p"
            "576", "576p" -> "576p"
            "360", "360p" -> "360p"
            else -> bandOf(t)
        }
    }

    /** A pin belongs to the show, not one file inside it — identical rule to the hub's `titleKey`. */
    fun titleKey(identity: String?): String {
        val id = identity ?: return ""
        val m = Regex("^(.*):(\\d{1,2}):(\\d{1,4})\$").find(id) ?: return id
        return m.groupValues[1]
    }

    data class Pinning(val kept: List<Int>, val unavailable: String?)

    /**
     * The seats a pinned tier allows, by index into the caller's own list.
     *
     * Empty with `unavailable` naming the tier is an honest refusal, not a fallback: the caller must then say
     * so (`quality.current: null`, `quality.unavailable: '<band>'`) and leave `alternatives[]` intact. Taking
     * the nearest smaller band instead is the silent downgrade the owner objected to in one breath with the
     * buffering complaint, and it is what makes a pinned choice untrustworthy the next night.
     */
    fun seatForTier(rows: List<Facts>, pinned: String?): Pinning {
        if (pinned == null) return Pinning(rows.indices.toList(), null)
        val kept = rows.withIndex().filter { it.value.band == pinned }.map { it.index }
        return Pinning(kept, if (kept.isEmpty()) pinned else null)
    }

    // ---- sound from another copy ----------------------------------------------------------------------

    /**
     * The ids `mixBlocked` can carry. The four first belong to the hub and each blames a party that has no
     * standalone equivalent; the fifth is what a TV says when it simply has no muxer at all — media3 1.4.1
     * only, no ffmpeg, no muxer dependency in the app — so it names the backend rather than inventing a
     * reason that would imply machinery we do not have.
     */
    const val MIX_NO_BINARY = "no-mix-binary"
    const val MIX_HANDED_TO_ENGINE = "handed-to-device-engine"
    const val MIX_CLAIMED_NOT_PROVEN = "claimed-not-proven"
    const val MIX_NO_DONOR = "no-donor-for-that-language"
    const val MIX_STANDALONE = "standalone-no-mix"

    val MIX_BLOCKED_IDS = listOf(
        MIX_NO_BINARY, MIX_HANDED_TO_ENGINE, MIX_CLAIMED_NOT_PROVEN, MIX_NO_DONOR, MIX_STANDALONE,
    )

    // ---- the answer's quality block ---------------------------------------------------------------------

    /**
     * `quality{}` with the hub's key names and meanings, assembled here so both backends answer one
     * contract and [PlayerActivity.kt] drives its sheet from a single renderer.
     *
     * Deliberately a plain map, not a JSONObject: it stays testable on a JVM without Android's JSON stubs,
     * and the caller wraps it. `mixedFrom` is absent unless something actually paired a sound — which in
     * standalone mode is never this round — because an invented pairing is a promise the serve path cannot
     * keep (the hub learned that exact lesson at `52c875a`, where a `no-mix-binary` answer promised a mix
     * it could not build).
     */
    fun qualityBody(
        current: Facts?,
        askedTier: String?,
        auto: Boolean,
        unavailable: String?,
        offered: List<Tier>,
        copies: Int,
        mixBlocked: String?,
    ): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        out["current"] = current?.band
        out["currentName"] = current?.let { bandName(it.band) }
        out["auto"] = auto
        out["asked"] = askedTier
        if (unavailable != null) out["unavailable"] = unavailable
        out["offered"] = offered.map { o ->
            linkedMapOf<String, Any?>("band" to o.band, "name" to o.name, "rank" to o.rank, "count" to o.count)
        }
        out["copies"] = copies
        if (mixBlocked != null) {
            require(mixBlocked in MIX_BLOCKED_IDS) { "unknown mixBlocked id: $mixBlocked" }
            out["mixBlocked"] = mixBlocked
        }
        return out
    }

    /** A row's facts in the key names every client already reads beside a copy. */
    /**
     * The facts record exactly as it goes on the wire beside one copy.
     *
     * Same nine keys as the hub's `describe()` — qa-runner's shape gate compares the two records key by key, and
     * found that `bandRank` was being dropped here even though `Facts` carried it. `peers` is the one key the
     * hub's own record does not hold, because the hub sources a swarm per row (`peersOf`) rather than per name.
     *
     * `bandRank` serialises as an Int whenever it is a whole number: ranks are Doubles in Kotlin because 1440p
     * sits at 4.5 between 1080p and 4K, while JavaScript has one number type and the hub writes 1080p's rank as
     * `4`. A television answering `4.0` would be byte-incomparable with the hub for no reason any reader can
     * see, so only a half-step level ever carries a decimal point.
     *
     * Deliberately comment-free below: this body is a record, and both this file's own readers and the gates
     * that scrape it treat it as one table.
     */
    fun rowFacts(f: Facts): Map<String, Any?> = linkedMapOf<String, Any?>(
        "band" to f.band,
        "bandRank" to f.bandRank?.let { if (it % 1.0 == 0.0) it.toInt() else it },
        "bandFrom" to f.bandFrom,
        "grade" to f.grade,
        "gradeName" to f.gradeName,
        "gradeRank" to f.gradeRank,
        "gradeFrom" to f.gradeFrom,
        "resolution" to f.resolution,
        "peers" to f.peers,
    )
}
