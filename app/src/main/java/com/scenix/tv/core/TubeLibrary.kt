package com.scenix.tv.core

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

/**
 * One card ScenixTube saved for itself: Watch later or History.
 *
 * The shape mirrors [YtCard] on purpose, because a saved entry is painted by exactly the same tile
 * code as a card that came off the network, and a tap on either opens the same player.
 */
data class TubeEntry(
    val videoId: String,
    val title: String,
    val thumb: String,
    /** "channel · views · duration" — whatever the card carried when it was saved. */
    val meta: String,
    /** Epoch millis of the save (Watch later) or of the last watch (History). */
    val at: Long,
    /** Where the viewer stopped, so a History card resumes instead of starting over. */
    val positionMs: Long = 0L,
    /** How long this copy was when it was measured; 0 until a player ever learned. */
    val durationMs: Long = 0L,
) {
    /** 0..1 for the progress line on a card, or 0 when nothing is known yet. */
    fun fraction(): Float =
        if (durationMs > 0L && positionMs > 0L) (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
        else 0f

    fun asCard(): YtCard = YtCard(videoId, title, thumb, meta, clockFrom(durationMs))

    /**
     * A saved copy's measured millisecond length back into the stamp shape a streamed card carries in
     * [YtCard.duration] — "4:12", or "1:02:15" past an hour; "" when nothing was ever measured, which is
     * exactly what a live answer without a stamp says too.
     */
    private fun clockFrom(ms: Long): String {
        if (ms <= 0L) return ""
        val s = ms / 1000
        return if (s >= 3600) "%d:%02d:%02d".format(s / 3600, (s / 60) % 60, s % 60)
        else "%d:%02d".format(s / 60, s % 60)
    }
}

/**
 * ScenixTube's OWN Watch later and History, kept on this television.
 *
 * This is not YouTube's library, and the difference is measured rather than assumed. Probed from this
 * network on 2026-11-19, cookieless, with the public Innertube key, POST to `youtubei/v1/browse`:
 *
 *   - `FEhistory` → HTTP 401 on ANDROID/20.10.38 and TVHTML5/7.20250901.00.00. History is behind an
 *     account; a keyless client is not allowed to read it at all. WEB/2.20261116.00.00 answers 200 but
 *     the payload is the signed-out page, so nothing here depends on it.
 *   - `FElibrary` → HTTP 200, and that is the whole trap: ANDROID answers 5,995 bytes and TVHTML5 1,504
 *     bytes, both with zero video ids in them — an empty shell asking for sign-in. A shelf built on it
 *     would look like a bug on a Tuesday and a broken promise every other day.
 *   - The Watch later playlist id `SPAAKwuqylEeBGGx2xOrwLU` → HTTP 400 on all three clients.
 *
 * ScenixTube plays without a Google account ([YouTubeTubePlugin] never sends a session cookie), so
 * there is no account whose Watch later or History could be shown. The honest answer is ScenixTube's
 * own list, per profile on this panel, which is what this object stores. The copy on screen says the
 * same thing rather than pretending to be YouTube's library.
 *
 * Storage is the app's single preference file `scenix` (the same one `core/Prefs.kt` opens), as a JSON
 * array of entries, newest first, capped at [CAP]. Keys are profile-scoped so two household profiles
 * on one television keep separate lists: `tube_watchlater_<profile>` and `tube_history_<profile>`, with
 * the bare `tube_watchlater` / `tube_history` used when a caller has no profile id (a shared link).
 */
object TubeLibrary {

    /**
     * The one YouTube id extractor in this app. Strict on purpose: only a bare 11-character video id, or an
     * id lifted out of a shape this app actually recognizes (youtu.be, ?v=, embed, shorts, /v/), comes back;
     * anything else yields "" so a fragment of a URL can never be handed to a player as an id. Two screens
     * and the hub used to carry their own copies of this rule with the same shape — this is now the one.
     */
    fun youtubeId(input: String): String {
        val trimmed = input.trim()
        if (trimmed.length == 11 && trimmed.matches(Regex("[A-Za-z0-9_-]+"))) return trimmed
        Regex("youtu\\.be/([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        Regex("[?&]v=([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        Regex("(?:embed|shorts|v)/([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        return ""
    }

    private const val TAG = "ScenixTube"

    /** One door into YouTube-shaped content, one preference file for its saved lists. */
    private const val PREFS_FILE = "scenix"

    private const val KEY_WATCH_LATER = "tube_watchlater"
    private const val KEY_HISTORY = "tube_history"

    /** Newest first; the oldest entry falls off past this. A 100-entry list is ~14 KB of JSON. */
    private const val CAP = 100

    /** Past this much of a clip the viewer really watched it, so History writes an entry. */
    const val HISTORY_MIN_WATCH_MS = 30_000L

    fun watchLaterKey(profile: String): String = scoped(KEY_WATCH_LATER, profile)
    fun historyKey(profile: String): String = scoped(KEY_HISTORY, profile)

    private fun scoped(base: String, profile: String): String =
        if (profile.isBlank()) base else base + "_" + profile.trim()

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)

    /** The list for one key, newest first. Never null, never throws. */
    fun entries(ctx: Context, key: String): List<TubeEntry> {
        val raw = prefs(ctx).getString(key, "") ?: ""
        if (raw.isBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            val out = ArrayList<TubeEntry>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id").trim()
                if (id.isEmpty()) continue
                out.add(
                    TubeEntry(
                        videoId = id,
                        title = o.optString("t"),
                        thumb = o.optString("th"),
                        meta = o.optString("m"),
                        at = o.optLong("a"),
                        positionMs = o.optLong("p"),
                        durationMs = o.optLong("du"),
                    )
                )
            }
            out
        } catch (t: Throwable) {
            Log.w(TAG, "tube-library: $key is unreadable, starting the list clean", t)
            emptyList()
        }
    }

    private fun put(ctx: Context, key: String, list: List<TubeEntry>) {
        val arr = JSONArray()
        for (e in list.take(CAP)) {
            arr.put(JSONObject().put("id", e.videoId).put("t", e.title)
                .put("th", e.thumb).put("m", e.meta).put("a", e.at)
                .put("p", e.positionMs).put("du", e.durationMs))
        }
        prefs(ctx).edit().putString(key, arr.toString()).apply()
    }

    fun isSaved(ctx: Context, profile: String, videoId: String): Boolean =
        entries(ctx, watchLaterKey(profile)).any { it.videoId == videoId.trim() }

    /**
     * Save or un-save one card. Returns true when the card is now in Watch later, false when the press
     * took it out — so the caller can repaint the control and say which happened.
     */
    fun toggleWatchLater(ctx: Context, profile: String, card: YtCard): Boolean {
        val id = card.videoId.trim()
        if (id.isEmpty()) return false
        val key = watchLaterKey(profile)
        val current = entries(ctx, key)
        val saved = current.any { it.videoId == id }
        val next = if (saved) current.filter { it.videoId != id }
        else listOf(entryFor(card)) + current
        put(ctx, key, next)
        return !saved
    }

    fun removeWatchLater(ctx: Context, profile: String, videoId: String) {
        val key = watchLaterKey(profile)
        put(ctx, key, entries(ctx, key).filter { it.videoId != videoId.trim() })
    }

    /**
     * Write History for a clip that was actually watched. Re-watching the same video moves its entry to
     * the front instead of stacking duplicates, so the row shows what this person keeps coming back to.
     */
    fun recordWatched(ctx: Context, profile: String, card: YtCard) {
        val id = card.videoId.trim()
        if (id.isEmpty()) return
        val key = historyKey(profile)
        val next = listOf(entryFor(card)) + entries(ctx, key).filter { it.videoId != id }
        put(ctx, key, next)
    }

    /**
     * Remember where a clip was stopped, so the same card picks up where it left off. Only touches an
     * existing History entry; pausing something never watched is not a reason to invent one.
     */
    fun updatePosition(ctx: Context, profile: String, videoId: String, positionMs: Long, durationMs: Long) {
        val id = videoId.trim()
        if (id.isEmpty() || positionMs <= 0L) return
        val key = historyKey(profile)
        var touched = false
        val next = entries(ctx, key).map { e ->
            if (e.videoId != id) e else {
                touched = true
                e.copy(positionMs = positionMs, durationMs = if (durationMs > 0L) durationMs else e.durationMs,
                    at = System.currentTimeMillis())
            }
        }
        if (touched) put(ctx, key, next)
    }

    /** Where this clip was left, or 0 when it has no History entry. */
    fun positionFor(ctx: Context, profile: String, videoId: String): TubeEntry? =
        entries(ctx, historyKey(profile)).firstOrNull { it.videoId == videoId.trim() }

    /** The cards worth offering before everything else: half-watched, most recent first. */
    fun continueWatching(ctx: Context, profile: String, cap: Int = CAP): List<TubeEntry> =
        entries(ctx, historyKey(profile)).filter { it.positionMs > 0L && it.fraction() < 0.97f }.take(cap)

    private fun entryFor(card: YtCard): TubeEntry =
        TubeEntry(card.videoId.trim(), card.title, card.thumb, card.meta, System.currentTimeMillis())
}

/** One subtitle track ScenixTube can offer for a clip: what YouTube named it, and where to fetch it. */
data class TubeCaptionTrack(
    val videoId: String,
    /** BCP-47 tag as YouTube labelled it, e.g. "en" or "pt-BR". */
    val code: String,
    /** Human label YouTube carried, falling back to the language tag. */
    val label: String,
    /** True for YouTube's machine transcript ("asr"), which is worth saying out loud on screen. */
    val autoGenerated: Boolean,
    /** The signed timedtext URL this answer handed over. */
    val url: String,
)

/**
 * Subtitles for a keyless clip, plus the honest limits of what a keyless clip can offer at all.
 *
 * Measured on 2026-11-19 from this network, cookieless, public Innertube key, POST `youtubei/v1/player`
 * for a clip that carries six tracks (`dQw4w9WgXcQ`):
 *
 *   - ANDROID/20.10.38 → HTTP 200, playability OK, and `captions.playerCaptionsTracklistRenderer` with
 *     six tracks (en, en-asr, de-DE, ja, pt-BR, es-419). This is the client this file asks.
 *   - TVHTML5/7.20250901.00.00 and WEB/2.20261116.00.00 → HTTP 200 but playability UNPLAYABLE ("The
 *     page needs to be reloaded"), no formats, no captions. They are useless here, so they are not asked.
 *   - The payload has NO `audioTracks` key at all on any of the three clients, which is why ScenixTube's
 *     audio-language option is shown greyed out instead of promising a list it cannot fill.
 *   - Every caption `baseUrl` answers HTTP 200 `text/xml` with `<timedtext format="3">` regardless of the
 *     `fmt=` parameter appended: srv3, json3, webvtt and vtt all returned the identical XML body. So the
 *     payload is fetched as-is and converted to WebVTT here, which is the one format media3's text
 *     decoder reads cleanly.
 */
object TubeCaptions {

    private const val TAG = "ScenixTube"
    private const val KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCil7_Y9_11ZcW8"
    private const val CLIENT_NAME = "ANDROID"
    private const val CLIENT_VERSION = "20.10.38"

    /** YouTube rotates these URLs with the player payload, so an answer is only trusted briefly. */
    private const val TTL_MS = 90_000L

    private data class Cached(val tracks: List<TubeCaptionTrack>, val at: Long)

    private val cache = ConcurrentHashMap<String, Cached>()

    /**
     * The subtitle tracks this clip offers keyless. Empty means YouTube handed this client no track at
     * all, and the player shows the subtitle option as unavailable rather than hiding it. Network work,
     * so callers run it off the UI thread like every other Innertube ask.
     */
    fun tracksFor(videoId: String): List<TubeCaptionTrack> {
        val id = videoId.trim()
        if (id.isEmpty()) return emptyList()
        cache[id]?.let { if (System.currentTimeMillis() - it.at < TTL_MS) return it.tracks }

        var tracks: List<TubeCaptionTrack> = emptyList()
        try {
            val body = JSONObject()
                .put("context", JSONObject().put("client", JSONObject()
                    .put("clientName", CLIENT_NAME)
                    .put("clientVersion", CLIENT_VERSION)
                    .put("androidSdkVersion", 30)
                    .put("hl", "en")
                    .put("gl", "US")))
                .put("videoId", id)
            val payload = post("https://www.youtube.com/youtubei/v1/player?key=" + KEY,
                body.toString(), androidSdkVersionHeaders()) ?: emptyJSONObject()
            val list = payload.optJSONObject("captions")
                ?.optJSONObject("playerCaptionsTracklistRenderer")
                ?.optJSONArray("captionTracks")
            if (list != null) {
                val out = ArrayList<TubeCaptionTrack>(list.length())
                for (i in 0 until list.length()) {
                    val o = list.optJSONObject(i) ?: continue
                    val url = o.optString("baseUrl")
                    val code = o.optString("languageCode")
                    if (url.isBlank() || code.isBlank()) continue
                    out.add(
                        TubeCaptionTrack(
                            videoId = id,
                            code = code,
                            label = captionLabel(o, code),
                            autoGenerated = o.optString("kind").equals("asr", true),
                            url = url,
                        )
                    )
                }
                tracks = out
            }
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: track list failed for $CLIENT_NAME: ${t.message}")
        }
        cache[idKey(videoId)] = Cached(tracks, System.currentTimeMillis())
        return tracks
    }

    private fun idKey(videoId: String): String = videoId.trim()

    /**
     * The caption payload as a local WebVTT file media3 can open, or null when this track cannot be
     * fetched. Written once per (video, language, signed URL); the file name carries a hash of the URL
     * so a rotated signature simply writes a new file instead of serving stale cues.
     */
    fun vttFileFor(ctx: Context, track: TubeCaptionTrack): File? {
        try {
            val dir = File(ctx.cacheDir, "tube_cc").apply { if (!exists()) mkdirs() }
            val file = File(dir, "cc_${track.videoId}_${track.code}_" +
                Integer.toHexString(track.url.hashCode()) + ".vtt")
            if (file.isFile && file.length() > 8L) return file
            val xml = fetch(track.url) ?: return null
            val vtt = timedtextToVtt(xml)
            if (vtt.isBlank()) return null
            val tmp = File(dir, file.name + ".tmp")
            tmp.writeText(vtt)
            if (!tmp.renameTo(file)) tmp.delete()
            return if (file.isFile) file else null
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: could not prepare ${track.code}: ${t.message}")
            return null
        }
    }

    private fun androidSdkVersionHeaders(): Map<String, String> = mapOf(
        "Content-Type" to "application/json",
        "User-Agent" to "com.google.android.youtube/$CLIENT_VERSION (Linux; U; Android 11) gzip",
        "Accept-Encoding" to "identity",
    )

    private fun emptyJSONObject(): JSONObject = JSONObject()

    private fun post(url: String, body: String, headers: Map<String, String>): JSONObject? {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 15_000
                doOutput = true
                instanceFollowRedirects = true
                headers.forEach { (k, v) -> setRequestProperty(k, v) }
            }
            conn.outputStream.use { it.write(body.toByteArray()) }
            if (conn.responseCode !in 200..299) return null
            return JSONObject(readBody(conn))
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: player ask failed: ${t.message}")
            return null
        } finally {
            conn?.disconnect()
        }
    }

    private fun fetch(url: String): String? {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 10_000
                readTimeout = 15_000
                setRequestProperty("User-Agent", androidSdkVersionHeaders()["User-Agent"] ?: "")
                setRequestProperty("Accept-Encoding", "identity")
            }
            if (conn.responseCode !in 200..299) return null
            return readBody(conn)
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: caption fetch failed: ${t.message}")
            return null
        } finally {
            conn?.disconnect()
        }
    }

    private fun readBody(conn: HttpURLConnection): String =
        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }

    /** YouTube's own name for a track when it carried one, otherwise the language tag. */
    private fun captionLabel(track: JSONObject, code: String): String {
        val name = track.optJSONObject("name") ?: return code
        val simple = name.optString("simpleText").trim()
        if (simple.isNotBlank()) return simple
        val runs = name.optJSONArray("runs") ?: return code
        val sb = StringBuilder()
        for (i in 0 until runs.length()) sb.append(runs.optJSONObject(i)?.optString("text") ?: "")
        return sb.toString().ifBlank { code }
    }

    /**
     * srv3 timedtext → WebVTT. YouTube hands this shape out whatever `fmt` is asked for, so the parser
     * accepts both attribute spellings it has been seen using (`t`/`d` and `start`/`dur`) and keeps the
     * line breaks and character references that a naive strip would turn into garbage.
     */
    private fun timedtextToVtt(xml: String): String {
        val cues = ArrayList<Pair<Long, Long>>()
        val texts = ArrayList<String>()
        val open = Regex("""<p\s+([^>]*)>""", RegexOption.IGNORE_CASE)
        for (m in open.findAll(xml)) {
            val attrs = m.groupValues[1]
            val start = attrMs(attrs, "t") ?: attrMs(attrs, "start") ?: continue
            val dur = attrMs(attrs, "d") ?: attrMs(attrs, "dur") ?: 0L
            val end = m.range.last + 1
            val close = xml.indexOf("</p>", end, ignoreCase = true)
            if (close < 0) continue
            val text = cleanCue(xml.substring(m.range.last + 1, close))
            if (text.isBlank()) continue
            cues.add(start to (start + dur.coerceAtLeast(0L)))
            texts.add(text)
        }
        if (cues.isEmpty()) return ""
        val sb = StringBuilder("WEBVTT\n\n")
        for (i in cues.indices) {
            // A cue with no stated length must not swallow the next one.
            val start = cues[i].first
            var end = cues[i].second
            if (end <= start) end = if (i + 1 < cues.size) cues[i + 1].first else start + 2_500L
            if (end <= start) end = start + 2_500L
            sb.append(cueTime(start)).append(" --> ").append(cueTime(end)).append('\n')
            sb.append(texts[i]).append("\n\n")
        }
        return sb.toString()
    }

    private fun attrMs(attrs: String, name: String): Long? {
        val m = Regex("""\b$name="(\d+)"""").find(attrs) ?: return null
        return m.groupValues[1].toLongOrNull()
    }

    /** Cue text arrives as a fragment of XML with timing tags inside it; keep only what is spoken. */
    private fun cleanCue(raw: String): String = raw
        .replace(Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE), "\n")
        .replace(Regex("""</?[0-9a-zA-Z]+[^>]*>"""), "")
        .replace("&nbsp;", " ")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .split('\n')
        .joinToString("\n") { it.trim() }
        .trim()

    private fun cueTime(ms: Long): String {
        val total = ms.coerceAtLeast(0L)
        val h = total / 3_600_000L
        val m = (total / 60_000L) % 60L
        val s = (total / 1_000L) % 60L
        val t = total % 1_000L
        return "%02d:%02d:%02d.%03d".format(h, m, s, t)
    }
}
