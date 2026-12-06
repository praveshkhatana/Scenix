package com.scenix.tv.core

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

/**
 * What plays after a YouTube video — Innertube `/youtubei/v1/next`, asked keyless.
 *
 * [YouTubeTubePlugin] answers "can this video be played"; this file answers "what comes next", which
 * is the half that makes the YouTube section feel like the YouTube app instead of a grid of links.
 * Different clients are worth asking for the two jobs, and the measurements below are the reason this
 * file asks the ones it asks (probed from this network, cookieless and keyless, 2026-11-19):
 *
 *  - `ANDROID/20.10.38` and `IOS/20.10.4` answer HTTP 200 with ~15 MB of watch-page chrome and NOT
 *    ONE related-video renderer inside it (15,316,059 bytes → 0 tiles; the mobile watch page loads
 *    its suggestions through a continuation this file does not chase). Paying 15 MB per video on a
 *    2 GB television for nothing is why the mobile families never appear here.
 *  - `TVHTML5/7.20250901.00.00` answers in ~0.9 s with ~364 KB: thirty `tileRenderer` items spread
 *    over ten shelves of three — each carrying `onSelectCommand.watchEndpoint.videoId`, an
 *    `i.ytimg.com` poster, a duration overlay, a channel line and a views/age line — plus an
 *    `autoplay` block that names the exact next `videoId` and says `countDownSecs=5`. That is
 *    YouTube's own TV layout, so it is the first thing asked.
 *  - `WEB/2.20261116.00.00` answers in ~1.3 s with ~1.2 MB and twenty-one `lockupViewModel` items
 *    under `contents.twoColumnWatchNextResults.secondaryResults`. Thicker and less shaped, so it is
 *    the backup when the TV client happens to answer thin.
 *  - `/youtubei/v1/browse` is deliberately absent: keyless it returns HTTP 400 "Request contains an
 *    invalid argument" for FEtrending, FEmusic, FElive, FEgaming, FEsports and FEnotifications on
 *    ANDROID, IOS, TVHTML5 and WEB alike (only a real channel id is served). So this section gets its
 *    related run from `/next`, and the category rows keep using the plugin's search fallback rather
 *    than promising a Home feed YouTube will not hand over without an account.
 */
object YtNext {

    private const val TAG = "ScenixTube"

    /** The same public Innertube key the player path uses; it is embedded in every YouTube client. */
    private const val KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCil7_Y9_11ZcW8"

    /**
     * Kept in step with `YouTubeTubePlugin.CLIENT_VERSIONS` on purpose: an invented version number is
     * answered HTTP 400, and a stale one is answered with a payload that has nothing in it.
     */
    private const val TVHTML5_VERSION = "7.20250901.00.00"
    /** The kids television client, same pin [YouTubeTubePlugin] uses for every banded ask. */
    private const val KIDS_VERSION = "3.20231113.03.00"
    private const val WEB_VERSION = "2.20261116.00.00"

    /** A related-video run changes slower than a signed URL, so it can be kept a little longer. */
    private const val TTL_MS = 90_000L

    /** One `/next` answer: the up-next cards, what YouTube would autoplay, and how long it waits. */
    data class Answer(
        val cards: List<YtCard> = emptyList(),
        /** The video YouTube itself names as next. Blank when its payload carried no autoplay block. */
        val autoplayId: String = "",
        /** Seconds the official app counts down before rolling over; 0 when it said nothing. */
        val countdownSecs: Int = 0,
        val via: String = "",
        val error: String = "",
    )

    private val cache = ConcurrentHashMap<String, Cached>()

    private data class Cached(val answer: Answer, val at: Long)

    /**
     * The up-next run for one video, best client first. Never throws and never blocks the caller's
     * thread for longer than two requests: an empty answer with an honest `error` is a valid result,
     * because this network has refused YouTube before and the screen must say so rather than hang.
     *
     * [profileId] decides the kids gate: child bands get playlist-only up-next (autoplay held off) and
     * the same television envelope every other ask uses — so what comes next is gated at the source,
     * not filtered after the fact.
     */
    fun related(ctx: Context, videoId: String, profileId: String = "", limit: Int = 12): Answer {
        val id = videoId.trim()
        if (!isVideoId(id)) return Answer(error = "That is not a YouTube video id.")


        // Who is watching decides what may roll over automatically. The rule is written once, here, and the
        // player at YouTubeActivity honours the same line: a preschool or child up-next stays a hand press —
        // no autoplay block, no countdown — while a teenager's next video rolls on like an adult's. Withholding
        // it from TEEN as well made the data layer refuse to name a continuation the player then played anyway.
        val viewer = TubeProfile.context(ctx, profileId)
        val autoplayOff = viewer.band == TubeProfile.Band.PRESCHOOL || viewer.band == TubeProfile.Band.CHILD
        val count = limit.coerceIn(1, 30)
        val cacheKey = "${viewer.band}:$id:$count"
        cache[cacheKey]?.let { if (System.currentTimeMillis() - it.at < TTL_MS) return it.answer }

        var answer = Answer(error = "YouTube did not answer what comes next.")
        var lastClient = ""
        // The fence is applied at the SOURCE, not after the fact: measured 2026-11-21 on this set, a Kids
        // profile's up-next for a children's clip carried Grand Theft Auto VI trailers and reaction videos,
        // because the ordinary TVHTML5 next answer is not banded at all. A child therefore asks the kids
        // client and nothing else — no fallback to a grown-up rail, and an empty answer stays empty.
        val childBandUpNext = autoplayOff
        for (client in if (childBandUpNext) listOf("TVHTML5_KIDS") else listOf("TVHTML5", "WEB")) {
            lastClient = client
            val payload = postNext(ctx, id, client) ?: continue
            val parsed = parse(payload, count, id, client, autoplayOff)
            if (parsed.cards.isNotEmpty()) {
                answer = parsed
                break
            }
            // A 200 that carries no tiles is still a dead end; ask the other family about it.
            Log.w(TAG, "tube: next via $client answered but carried no tiles")
        }
        if (answer.cards.isNotEmpty()) cache[cacheKey] = Cached(answer, System.currentTimeMillis())
        Log.i(TAG, "tube: next $id via ${lastClient.ifBlank { "no client" }} → ${answer.cards.size} cards, " +
            "autoplay=${answer.autoplayId.ifBlank { "none" }} (${answer.countdownSecs}s)")
        return answer
    }

    /** One POST to `/youtubei/v1/next`. Null on any HTTP or network failure, with the reason logged. */
    private fun postNext(ctx: Context, videoId: String, client: String): String? = try {
        val c = JSONObject()
            .put("clientName", client)
            .put("clientVersion", when (client) {
                "TVHTML5" -> TVHTML5_VERSION
                "TVHTML5_KIDS" -> KIDS_VERSION
                else -> WEB_VERSION
            })
            .put("hl", "en")
            .put("gl", "US")
        // The TV families carry consent flags; the mobile clients reject unknown ones.
        if (client == "TVHTML5" || client == "TVHTML5_KIDS")
            c.put("timeZone", "UTC").put("contentCheckOk", true).put("racyCheckOk", true)
        // The television envelope, same as YouTubeTubePlugin.clientContext: tvAppInfo puts the Fire-TV
        // client in Google's own television family, which is why category asks answer 200 and player
        // payloads carry no ad structure. VisitorData personalises a signed-out row without an account.
        if (client == "TVHTML5") {
            c.put("tvAppInfo", JSONObject()
                .put("appQuality", "TV_APP_QUALITY_FULL_ANIMATION")
                .put("zylonLeftNav", true))
                .put("webpSupport", false)
                .put("animatedWebpSupport", true)
        }
        val visitor = TubeVisitor.data(ctx)
        if (visitor.isNotBlank()) c.put("visitorData", visitor)
        val body = JSONObject()
            .put("videoId", videoId)
            .put("context", JSONObject()
                .put("client", c)
                .put("user", JSONObject()
                    .put("enableSafetyMode", false)
                    .put("lockedSafetyMode", false)))

        val conn = URL("https://www.youtube.com/youtubei/v1/next?key=$KEY")
            .openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.setRequestProperty("Accept-Language", "en-US,en;q=0.9")
        conn.setRequestProperty(
            "User-Agent",
            // The same television agent every other ask carries, read from one place: a second copy of this
            // string in each caller is how the up-next ask and the media legs disagreed about who was asking.
            if (client == "TVHTML5" || client == "TVHTML5_KIDS")
                FIRE_TV_USER_AGENT
            else "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        )
        // A kids ask is a different family on Google's side: it wants the kids referer, exactly as the
        // banded browse asks in [YouTubeTubePlugin] send it. Without it the kids client answers a shell.
        if (client == "TVHTML5_KIDS") conn.setRequestProperty("Referer", "https://www.youtube.com/tv/kids")
        else if (client == "TVHTML5") conn.setRequestProperty("Referer", "https://www.youtube.com/tv")
        val visitorHeader = TubeVisitor.data(ctx)
        if (visitorHeader.isNotBlank()) conn.setRequestProperty("X-Goog-Visitor-Id", visitorHeader)
        // A watch-next answer is never worth holding a TV screen for longer than this; the player path
        // already owns the long timeout.
        conn.connectTimeout = 12_000
        conn.readTimeout = 12_000
        conn.outputStream.use { it.write(body.toString().toByteArray()) }
        val code = conn.responseCode
        if (code != 200) {
            Log.w(TAG, "tube: next via $client returned HTTP $code")
            null
        } else {
            conn.inputStream.use { it.bufferedReader().readText() }
        }
    } catch (t: Throwable) {
        Log.w(TAG, "tube: next via $client fetch failed", t)
        null
    }

    /** Cards are collected from any of the shapes YouTube ships today or shipped last year. */
    private fun parse(payload: String, limit: Int, selfId: String, client: String, autoplayOff: Boolean): Answer {
        val out = LinkedHashMap<String, YtCard>()
        try {
            val root = JSONObject(payload)
            collectCards(root, out, 0, 120)
            val autoplay = if (autoplayOff) "" to 0 else readAutoplay(root, selfId)
            return Answer(
                cards = TubeParse.mergeCards(out.values.filterNot { it.videoId == selfId }, limit),
                autoplayId = autoplay.first,
                countdownSecs = autoplay.second,
                via = "next · $client",
            )
        } catch (t: Throwable) {
            Log.w(TAG, "tube: next parse failed ($client)", t)
            return Answer(error = "YouTube's answer for what comes next could not be read.")
        }
    }

    /** Walk the payload looking for card renderers, old shape and new view-model shape alike. */
    private fun collectCards(node: Any?, out: LinkedHashMap<String, YtCard>, depth: Int, limit: Int) {
        if (depth > 34 || out.size >= limit) return
        when (node) {
            is JSONObject -> {
                for (key in node.keys()) {
                    val child = node.opt(key)
                    if (child is JSONObject) {
                        cardOf(key, child)?.let { if (!out.containsKey(it.videoId)) out[it.videoId] = it }
                        collectCards(child, out, depth + 1, limit)
                    } else if (child is JSONArray) {
                        collectCards(child, out, depth + 1, limit)
                    }
                }
            }
            is JSONArray -> for (i in 0 until node.length()) collectCards(node.opt(i), out, depth + 1, limit)
        }
    }

    /** Build one card from a renderer object, or null when this key is not a video tile. */
    private fun cardOf(key: String, o: JSONObject): YtCard? {
            return when (key) {
            // YouTube's current TV tile: id on the tap command, art and copy split across header/metadata.
            "tileRenderer" -> {
                // Music/guide tiles carry no watchEndpoint on the tap command; their id sits under the
                // long-press menu or as contentId, so fall back to the bounded search for one.
                val id = o.optJSONObject("onSelectCommand")
                    ?.optJSONObject("watchEndpoint")?.optString("videoId").orEmpty()
                    .ifBlank { firstVideoId(o, 0) }
                if (!isVideoId(id)) return null
                val header = o.optJSONObject("header")?.optJSONObject("tileHeaderRenderer")
                val meta = o.optJSONObject("metadata")?.optJSONObject("tileMetadataRenderer")
                val duration = durationOf(header?.optJSONArray("thumbnailOverlays"))
                val lines = meta?.optJSONArray("lines")
                // Measured on the set 2026-11-21: a TV tile states its title inside the metadata LINES,
                // not in a `title` object, so reading only `title` left the card nameless (the parser's
                // placeholder "ScenixTube video" painted as the name) while the real title was demoted into
                // the byline. Title first, and the byline starts after whichever line carried it.
                val line0 = lineText(lines, 0)
                val titleFromLines = textOf(meta?.optJSONObject("title")).ifBlank { line0 }
                val bylineFrom = if (titleFromLines == line0 && line0.isNotBlank()) 1 else 0
                YtCard(
                    videoId = id,
                    title = titleFromLines,
                    thumb = bestThumb(header?.optJSONArray("thumbnails")).ifBlank { thumbUnder(o, 0) },
                    meta = listOf(lineText(lines, bylineFrom), lineText(lines, bylineFrom + 1), duration)
                        .filter { it.isNotBlank() }.joinToString(" · "),
                    // A TV tile states its runtime as an overlay badge; keep it as the card's own field,
                    // not only baked into the byline string.
                    duration = duration,
                )
            }
            // The web watch page moved its up-next rail to this view model; the id rides as contentId.
            "lockupViewModel", "playerLockupViewModel" -> {
                val id = firstVideoId(o, 0)
                if (id.isBlank()) return null
                val md = o.optJSONObject("metadata")?.optJSONObject("lockupMetadataViewModel")
                YtCard(
                    videoId = id,
                    title = textOf(md?.optJSONObject("title")),
                    thumb = thumbUnder(o, 0),
                    meta = metadataRows(md),
                )
            }
            // Last year's shapes still come back on older caches and on the mweb client.
            "videoRenderer", "gridVideoRenderer", "compactVideoRenderer", "videoWithContextRenderer",
            "playlistVideoRenderer" -> {
                val id = o.optString("videoId")
                if (!isVideoId(id)) return null
                val dur = textOf(o.optJSONObject("lengthText"))
                val parts = listOf(
                    textOf(o.optJSONObject("ownerText")).ifBlank { textOf(o.optJSONObject("longBylineText")) },
                    textOf(o.optJSONObject("viewCountText")),
                    textOf(o.optJSONObject("publishedTimeText")),
                    dur,
                ).filter { it.isNotBlank() }
                YtCard(
                    videoId = id,
                    title = textOf(o.optJSONObject("title")),
                    thumb = bestThumb(o.optJSONArray("thumbnails")).ifBlank { thumbUnder(o, 0) },
                    meta = parts.joinToString(" · "),
                    // The classic renderer states the runtime directly; hand it to the card as its own
                    // field instead of leaving it buried in the joined byline.
                    duration = dur,
                )
            }
            else -> null
        }
    }

    /**
     * The autoplay block the TV client carries: `autoplay.sets[]` each name a previous/next pair plus
     * a countdown. The set that replays this same video is skipped — autonav means "the next one", and
     * restarting the film the viewer just finished is not that.
     */
    private fun readAutoplay(root: JSONObject, selfId: String): Pair<String, Int> {
        val block = objectCarrying(root, "sets", 0) ?: return "" to 0
        val secs = block.optInt("countDownSecs", 0)
        val sets = block.optJSONArray("sets") ?: return "" to secs
        for (i in 0 until sets.length()) {
            val set = sets.optJSONObject(i) ?: continue
            val id = firstVideoId(set.optJSONObject("nextVideoRenderer"), 0)
                .ifBlank { firstVideoId(set.optJSONObject("autoplayVideoRenderer"), 0) }
            if (isVideoId(id) && id != selfId) return id to secs
        }
        return "" to secs
    }

    /** The autoplay block proper: the object carrying BOTH its sets and its countdown seconds. */
    private fun objectCarrying(node: Any?, wanted: String, depth: Int): JSONObject? {
        if (depth > 34) return null
        when (node) {
            is JSONObject -> {
                if (node.has(wanted) && node.has("countDownSecs")) return node
                for (key in node.keys()) {
                    val found = objectCarrying(node.opt(key), wanted, depth + 1)
                    if (found != null) return found
                }
            }
            is JSONArray -> for (i in 0 until node.length()) {
                val found = objectCarrying(node.opt(i), wanted, depth + 1)
                if (found != null) return found
            }
        }
        return null
    }

    /** A nested `text`/`simpleText`/`runs` object flattened to one line. */
    private fun textOf(o: JSONObject?): String {
        if (o == null) return ""
        o.optString("simpleText").let { if (it.isNotBlank()) return it }
        o.optString("content").let { if (it.isNotBlank()) return it }
        val runs = o.optJSONArray("runs") ?: return ""
        val sb = StringBuilder()
        for (i in 0 until runs.length()) sb.append(runs.optJSONObject(i)?.optString("text") ?: "")
        return sb.toString()
    }

    /** One metadata line of a TV tile: channel on the first row, views and age on the second. */
    private fun lineText(lines: JSONArray?, index: Int): String {
        val items = lines?.optJSONObject(index)?.optJSONObject("lineRenderer")?.optJSONArray("items")
            ?: return ""
        val parts = ArrayList<String>()
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i)?.optJSONObject("lineItemRenderer") ?: continue
            val text = textOf(item.optJSONObject("text"))
                .ifBlank { item.optJSONObject("badge")?.optJSONObject("metadataBadgeRenderer")
                    ?.optString("label").orEmpty() }
            if (text.isNotBlank() && text != "•") parts += text
        }
        return parts.joinToString(" · ")
    }

    /** The rows of a web lockup card (channel, views, age), joined into one meta line. */
    private fun metadataRows(md: JSONObject?): String {
        val content = md?.optJSONObject("metadata")?.optJSONArray("content") ?: return ""
        val parts = ArrayList<String>()
        for (i in 0 until content.length()) {
            val row = content.optJSONObject(i) ?: continue
            val text = textOf(row)
                .ifBlank { row.optJSONObject("lockupMetadataViewModelRow")?.let { inner -> textOf(inner) } ?: "" }
            if (text.isNotBlank()) parts += text
        }
        return parts.joinToString(" · ")
    }

    /** The duration badge YouTube paints over a tile, when it is there. */
    private fun durationOf(overlays: JSONArray?): String {
        if (overlays == null) return ""
        for (i in 0 until overlays.length()) {
            val o = overlays.optJSONObject(i)?.optJSONObject("thumbnailOverlayTimeStatusRenderer") ?: continue
            val text = textOf(o.optJSONObject("text"))
            if (text.isNotBlank()) return text
        }
        return ""
    }

    /** The largest poster in a `thumbnails`/`sources` array; small ones blur up to a TV tile. */
    private fun bestThumb(array: JSONArray?): String {
        if (array == null) return ""
        var best = ""
        var bestScore = -1
        for (i in 0 until array.length()) {
            val t = array.optJSONObject(i) ?: continue
            val url = t.optString("url")
            if (!url.startsWith("https://")) continue
            val w = t.optInt("width", 0); val h = t.optInt("height", 0)
            val score = if (w > 0 && h > 0) w * h else urlKeywordRank(url)
            if (score > bestScore) { bestScore = score; best = url }
        }
        return best
    }

    /** Thumbnails moved between `thumbnails`, `sources` and `image` over the years; search for one. */
    private fun thumbUnder(node: Any?, depth: Int): String {
        if (depth > 16) return ""
        when (node) {
            is JSONObject -> {
                for (key in node.keys()) {
                    val child = node.opt(key)
                    if (child is JSONArray && (key == "thumbnails" || key == "sources" || key == "items")) {
                        val found = bestThumb(child)
                        if (found.isNotBlank()) return found
                    }
                    val deeper = thumbUnder(child, depth + 1)
                    if (deeper.isNotBlank()) return deeper
                }
            }
            is JSONArray -> for (i in 0 until node.length()) {
                val deeper = thumbUnder(node.opt(i), depth + 1)
                if (deeper.isNotBlank()) return deeper
            }
        }
        return ""
    }

    /** Rank a poster URL by name when it carries no dimensions, so the biggest still wins. */
    private fun urlKeywordRank(url: String): Int = when {
        url.contains("maxresdefault") -> 5_000_000
        url.contains("sddefault") -> 3_000_000
        url.contains("hqdefault") -> 2_000_000
        url.contains("mqdefault") -> 900_000
        url.contains("default") -> 400_000
        else -> 100_000
    }

    /** The first real video id anywhere below this node (`videoId`, or `contentId` in view models). */
    private fun firstVideoId(node: Any?, depth: Int): String {
        if (depth > 18) return ""
        when (node) {
            is JSONObject -> {
                for (key in listOf("videoId", "contentId")) {
                    val v = node.optString(key)
                    if (isVideoId(v)) return v
                }
                for (key in node.keys()) {
                    val found = firstVideoId(node.opt(key), depth + 1)
                    if (found.isNotBlank()) return found
                }
            }
            is JSONArray -> for (i in 0 until node.length()) {
                val found = firstVideoId(node.opt(i), depth + 1)
                if (found.isNotBlank()) return found
            }
        }
        return ""
    }

    private fun isVideoId(s: String): Boolean =
        s.length == 11 && s.all { it.isLetterOrDigit() || it == '-' || it == '_' }
}
