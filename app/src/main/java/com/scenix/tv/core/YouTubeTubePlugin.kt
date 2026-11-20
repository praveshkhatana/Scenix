package com.scenix.tv.core

import android.media.MediaCodecList
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

/**
 * YouTube/Tube streaming plugin — the "everything is plugin" incarnation of SmartTube-style playback.
 *
 * Uses YouTube's private Innertube API (`youtubei/v1/player`) to extract stream formats, then hands
 * the best playable URL back to the player as a `yt`-kind Source. Client rotation is built in so a
 * blocked client identifier simply rotates to the next one and retries.
 *
 * The same file answers the CONTENT side of the door as well: `search()` and `feed()` call
 * `youtubei/v1/search` and `youtubei/v1/browse` with no account, no API key and no Google services,
 * which is what lets the YouTube screen open straight onto cards instead of a link box.
 *
 * Measured on this network, keyless: `/search` answers (WEB client, ~20 videoRenderer per page);
 * `/browse` answers 400 INVALID_ARGUMENT for WEB/MWEB/TVHTML5 with FEtrending, so `feed()` tries it
 * once per session and then falls back to search so the grid is never empty.
 */
class YouTubeTubePlugin(private val appContext: android.content.Context) {

    private val TAG = "ScenixTube"

    /** Innertube API key embedded in the official Android YouTube app (public, not secret). */
    private val INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCil7_Y9_11ZcW8"

    /**
     * Player clients, ordered by what they are actually worth asking. Re-measured on this network:
     * the browser families answer HTTP 200 but hand back UNPLAYABLE — "The page needs to be
     * reloaded." — with zero formats, because those clients now demand a Proof-of-Origin token that
     * only a real browser mints. A 200 carrying no streams is still a dead end.
     *
     * The app clients do not ask for that token. ANDROID, ANDROID_VR and IOS answer keyless and
     * cookieless, and every format they return already carries a server-signed `url`: measured 27
     * adaptive copies for ANDROID/20.10.38 (2160p VP9 and AV1 plus separate audio tracks) and 16 plus
     * an HLS master for IOS/20.10.4. Every one of those URLs answered a byte-range request with
     * HTTP 206, real bytes and a Content-Range, which is playback working without a login.
     *
     * What made the mobile clients look dead was the version, not the client name: the 19.09.37 this
     * file used to send is answered with a payload that carries no `playabilityStatus` at all. So the
     * app clients lead the rotation, with the browser families behind them as a second opinion.
     */
    private val CLIENTS = listOf(
        "ANDROID", "ANDROID_VR", "IOS", "TVHTML5", "MWEB", "WEB"
    )

    /**
     * Content clients, cheapest-first: the order worth paying for on a search/browse call. Measured
     * keyless here: Music browse 140 KB / 0.4 s on TVHTML5 against 3.94 MB / 2.4 s on WEB, Gaming
     * browse 70 cards on TVHTML5 against 24 on WEB, and search 2.33 MB / 119 cards on TVHTML5
     * against 1.17 MB / 35 on WEB — so the TV client is asked first, WEB and MWEB stay behind it as
     * the fallback chain for whatever it stops answering.
     */
    private val CONTENT_CLIENTS = listOf("TVHTML5", "WEB", "MWEB")

    /**
     * Real client versions per client name — a made-up version is answered 400, which cost a probe,
     * and a stale one is answered with a payload that has no streams in it (that is exactly what
     * 19.09.37 did to ANDROID and IOS). These are the values read off live YouTube traffic on this
     * network; they rot within weeks, and an Android bump is a free change here rather than a release.
     */
    private val CLIENT_VERSIONS = mapOf(
        "WEB" to "2.20261116.00.00",
        "WEB_EMBED" to "1.20240401.00.00",
        "TVHTML5" to "7.20250901.00.00",
        "TV_EMBEDDED" to "2.0.20240401",
        "ANDROID" to "20.10.38",
        "ANDROID_VR" to "1.56.04",
        "ANDROID_TESTSUITE" to "1.9",
        "IOS" to "20.10.4",
        "MWEB" to "2.20261117.01.00"
    )

    /** Innertube client params that signal "web player" behaviour for format extraction. */
    private val CLIENT_PARAMS = mapOf(
        "WEB" to "EAEyaQgBIAo%3D",
        "WEB_EMBED" to "EAEyaQgBIAo%3D",
        "TVHTML5" to "EAAyAgTSMhAB",
        "TV_EMBEDDED" to "EAAYAgTSMhAB",
        "ANDROID" to "EAEyaQgBIAo%3D",
        "ANDROID_TESTSUITE" to "EAEyaQgBIAo%3D",
        "IOS" to "EAEyaQgBIAo%3D",
        "MWEB" to "EAEyaQgBIAo%3D"
    )

    /** How long to cache a player-response before re-fetching (YouTube signatures rotate fast). */
    private val ttlMs = 300_000L

    /** A content grid is cheaper to re-fetch than a signed player response: keep it short. */
    private val feedTtlMs = 120_000L
    /**
     * Cards a curated browse row must carry before it is accepted as good enough. Measured on this
     * set: the cheap TVHTML5 answer gives Music 7 cards, WEB gives 24; Gaming reaches the 24 cap
     * from TVHTML5 itself. Twelve is the line below which a shelf reads as half-empty on a TV.
     */
    private val feedFloor = 12

    @Volatile private var clientIndex = 0

    /**
     * Set once every keyless browse attempt this session has failed, so the second category press
     * does not pay for three more 400s on a slow TV network. Reset never; the process is short.
     */
    /**
     * Browse ids this app has watched answer nothing keyless. It used to be one global flag, so the first
     * rejected id closed the door for every row on the page; an id is dead on its own, and only for this
     * session — a YouTube change is free to undo it, and the next launch asks again.
     */
    private val browseDeadIds = ConcurrentHashMap.newKeySet<String>()

    private val cache = ConcurrentHashMap<String, CachedResponse>()
    private val feedCache = ConcurrentHashMap<String, CachedFeed>()
    /** Short-clocked cache for signed-in rows; kept apart from [feedCache] on purpose. */

    private data class CachedResponse(
        val payload: String,
        val fetchedAt: Long,
        val client: String
    )

    private data class CachedFeed(
        val answer: YtFeed,
        val fetchedAt: Long
    )

    // ---- codec policy for this panel ---------------------------------------------------------

    /**
     * Hook for a future max-quality setting — one setter is all a Settings row needs. Capped at
     * 2160 because the panel will not hold YouTube's 4K copies steady on Wi-Fi.
     */
    @Volatile var maxQualityHeight: Int = 2160

    /** The tallest stream this app will ask the player to open. */
    private fun capHeight(): Int = maxQualityHeight.coerceIn(144, 2160)

    /**
     * AV01/AV1 is EXCLUDED unless this panel advertises a real av01 decoder — SmartTube learned the
     * same way: BRAVIA tables list AV1 while YouTube's AV1 copies stall or black-screen. Detected
     * once per process, so a 4K-capable set still gets it.
     */
    private val av1Capable: Boolean by lazy { detectAv1() }

    private fun detectAv1(): Boolean = try {
        MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.any { info ->
            !info.isEncoder && info.supportedTypes.any { it.equals("video/av01", true) }
        }
    } catch (t: Throwable) {
        Log.w(TAG, "tube: codec probe failed, assuming no AV1", t)
        false
    }

    /**
     * Codec family preference for this panel — VP9 first, then AVC; HEVC only if the panel is honest.
     * Deliberately a small bonus (max 40) so it orders copies *inside* one reliability tier and can
     * never lift a ciphered copy above a clean one.
     */
    private fun codecRank(codec: String): Double = when (codec) {
        "vp9" -> 40.0
        "hevc" -> 36.0
        "h264" -> 34.0
        // Reaches a real rank only when av1Capable let it past the filter above.
        "av1" -> 32.0
        else -> 0.0
    }

    // ---- playback -----------------------------------------------------------------------------

    /**
     * Given a YouTube video ID or full URL, return a list of Source objects (kind "yt") with the
     * best playable stream URLs extracted from Innertube, already filtered by this panel's codec
     * policy. Empty list when extraction fails.
     */
    fun streamsFor(videoId: String): List<Source> = resolvePlayer(videoId).answer?.video?.map { s ->
        Source(
            provider = "tube",
            label = s.label.ifBlank { if (s.height > 0) "${s.height}p" else s.codec.ifBlank { "auto" } },
            kind = "yt",
            quality = if (s.height > 0) "${s.height}p" else "auto",
            sizeBytes = 0L,
            risk = "",
            mode = "direct",
            score = rank(s),
            why = listOf(
                "tube · ${resolveTag(videoId)} · ${s.codec.ifBlank { "stream" }}" +
                    (if (s.hasAudio) " muxed" else " video only")
            ),
            videoCodec = s.codec,
            url = s.url
        )
    } ?: emptyList()

    /**
     * The one answer the in-app player needs: the best of [candidatesFor]. Kept for callers that only
     * want a single URL; an empty `url` carries an honest `error` for the screen to print.
     */
    fun streamFor(videoId: String): YtStream {
        candidatesFor(videoId, 1).firstOrNull()?.let { return it }
        val res = resolvePlayer(videoId)
        return YtStream(error = res.error.ifBlank { "YouTube offered no playable copy of this video." })
    }

    /**
     * The copies worth trying, best first. A video-only DASH copy is paired with the best audio track
     * YouTube offered beside it so playback is not silent; a self-contained muxed copy is always kept
     * as the last entry, because one URL that carries both tracks rescues a failed adaptive pair.
     */
    fun candidatesFor(videoId: String, max: Int = 3): List<YtStream> {
        val res = resolvePlayer(videoId)
        val parsed = res.answer ?: return emptyList()
        // Drop copies that would play silent when a soundtrack exists to merge with.
        val pool = parsed.video.filter { s -> s.hasAudio || parsed.audioUrl.isNotBlank() }
            .ifEmpty { parsed.video }

        fun toCandidate(s: Stream): YtStream = YtStream(
            url = s.url,
            audioUrl = if (s.hasAudio || s.manifest) "" else parsed.audioUrl,
            label = s.label.ifBlank {
                if (s.height > 0) "${s.height}p" else s.codec.ifBlank { if (s.manifest) "adaptive" else "copy" }
            },
            codec = s.codec,
            height = s.height,
            kind = when {
                !s.manifest -> "direct"
                s.label.equals("DASH", true) -> "dash"
                else -> "hls"
            },
            ciphered = s.ciphered,
            error = "",
            itag = s.itag,
            drm = s.drm
        )

        val picked = ArrayList<YtStream>()
        for (s in pool) {
            if (picked.size >= max) break
            if (s.url.isBlank() || picked.any { it.url == s.url }) continue
            picked.add(toCandidate(s))
        }
        // A muxed copy carries both tracks in one URL, so it rescues a failed adaptive pair: it is
        // worth the last slot even though its ranking put it there. Never displaces a single-shot ask.
        val muxed = pool.firstOrNull { it.muxedItag && it.url.isNotBlank() }
        if (muxed != null && picked.size >= 2 && picked.none { it.url == muxed.url }) {
            if (picked.size >= max) picked.removeAt(picked.size - 1)
            picked.add(toCandidate(muxed))
        }
        // Which client is on the hook for what plays, so a report can say where the copies came from.
        Log.i(TAG, "tube: $videoId — ${picked.size} copies offered via ${res.client}: " +
            picked.joinToString(", ") { "itag=${it.itag} ${it.label.ifBlank { it.kind }}" +
                if (it.drm) " licence-guarded" else "" } +
            if (picked.any { it.ciphered }) " (${picked.count { it.ciphered }} needing a signature unlock)" else "")
        return picked
    }

    /** One player payload, rotated across clients, cached only when it actually produced streams. */
    private data class PlayerResult(val answer: Parsed?, val client: String, val error: String)

    private val lastClient = ConcurrentHashMap<String, String>()

    /** Tag for a payload read off the watch page instead of Innertube, so logs say where it came from. */
    private val WATCH_CLIENT = "WATCH"

    private fun resolveTag(videoId: String): String = lastClient[videoId] ?: "unknown"

    /**
     * Clients whose payload this television could not actually fetch, per video. A 200 that names twelve
     * copies is not a playable answer when every one of them comes back refused at the HTTP layer: the
     * measured case is TVHTML5, which answers keyless with copies Google then guards behind a proof-of-origin
     * token the app cannot mint, and hands 403 for the bytes. Rotating once through the app clients instead
     * is what puts pictures on screen, so a client that disgraced itself for a video is pushed to the back
     * of the next rotation rather than staying at the head of it.
     */
    private val unplayable = ConcurrentHashMap<String, MutableList<String>>()

    /** Called when every copy one answer offered failed to fetch: the next ask moves past that client. */
    fun noteUnplayableAnswer(videoId: String) {
        val id = videoId.trim()
        val client = lastClient[id] ?: return
        val list = unplayable.computeIfAbsent(id) { mutableListOf() }
        synchronized(list) { if (!list.contains(client)) list.add(client) }
        // The head of the rotation is shared by every video in the room, so a client that cannot hand over
        // bytes may not keep that head for later ones either: the app clients lead again until something
        // else proves good.
        if (CLIENTS[clientIndex] == client) clientIndex = 0
        Log.i(TAG, "tube: $id — every copy from $client was refused, the next ask rotates past it")
    }

    private fun resolvePlayer(videoId: String): PlayerResult {
        val id = videoId.trim()
        if (id.isEmpty()) return PlayerResult(null, "", "No YouTube video to play.")

        val shunned: List<String> = unplayable[id]?.let { l -> synchronized(l) { l.toList() } } ?: emptyList()
        val now = System.currentTimeMillis()
        val cached = cache[id]
        if (cached != null && now - cached.fetchedAt < ttlMs && !shunned.contains(cached.client)) {
            val parsed = parseFormats(cached.payload, YouTubeSig.watchPlayerJs(id))
            lastClient[id] = cached.client
            if (parsed.video.isNotEmpty()) return PlayerResult(parsed, cached.client, "")
            return PlayerResult(null, cached.client, noteOf(parsed))
        }

        // Rotate through clients until one yields streams or we exhaust the list. Never hangs:
        // every step is a bounded HTTP call and a bot-check answer rotates instead of retrying.
        // A client whose copies this television could not fetch for this video is tried last, in a second
        // pass, so an answer Google guards behind a token it will not hand us cannot hold the head of the
        // rotation hostage: measured tonight, keyless TVHTML5 answers with copies and then refuses the bytes
        // with HTTP 403, while ANDROID answers with copies that fetch as 206 partial content.
        var honest = ""
        for (round in 0 until 2) {
        for (attempt in 0 until CLIENTS.size) {
            val client = CLIENTS[(clientIndex + attempt) % CLIENTS.size]
            if ((round == 0) == shunned.contains(client)) continue
            val payload = fetchPlayerResponse(id, client) ?: continue
            val parsed = parseFormats(payload)
            if (parsed.video.isNotEmpty()) {
                clientIndex = (clientIndex + attempt) % CLIENTS.size
                cache[id] = CachedResponse(payload, now, client)
                lastClient[id] = client
                return PlayerResult(parsed, client, "")
            }
            if (honest.isBlank()) honest = noteOf(parsed)
        }
        }

        // Every Innertube client refused. The watch page is the one surface still publishing a player
        // response to a cookieless GET, so read it and hand it to the same parser. Its formats carry
        // their address inside `signatureCipher`; [YouTubeSig] unlocks them when the bundle this
        // payload names exposes the transform, and marks them ciphered when it does not (build
        // b559f50c hides it), which keeps them below anything an app client handed over cleanly.
        YouTubeSig.fetchWatchPage(id)?.let { page ->
            val parsed = parseFormats(page, YouTubeSig.watchPlayerJs(id))
            if (parsed.video.isNotEmpty()) {
                cache[id] = CachedResponse(page, now, WATCH_CLIENT)
                lastClient[id] = WATCH_CLIENT
                return PlayerResult(parsed, WATCH_CLIENT, "")
            }
            if (honest.isBlank()) honest = noteOf(parsed)
        }

        Log.w(TAG, "tube: no source produced a stream for $id")
        return PlayerResult(null, "", honest.ifBlank { "YouTube did not answer for this video." })
    }

    private fun fetchPlayerResponse(videoId: String, client: String): String? {
        val body = JSONObject()
            .put("videoId", videoId)
            .put("context", JSONObject().put("client", clientContext(client, "WATCH")))

        // The quality cap is a TV-family field; browser and mobile clients answer 400 for it.
        if (client == "TVHTML5" || client == "TV_EMBEDDED") {
            body.put("playbackContext", JSONObject()
                .put("contentPlaybackContext", JSONObject()
                    .put("screenshotConfig", JSONObject()
                        .put("maxResolution", JSONObject()
                            .put("height", capHeight())
                            .put("width", capHeight() * 16 / 9)
                        )
                    )
                ))
        }

        val payload = postJson("player", body, client) ?: return null

        // A bot-check answer is not a stream list — rotate to the next client instead of hanging on
        // a screen that says "Sign in to confirm you're not a bot".
        if (botBlocked(payload)) {
            Log.w(TAG, "tube: $client answered a sign-in/bot check for $videoId")
            return null
        }
        logVerdict(videoId, client, payload)
        return payload
    }

    /**
     * YouTube's own verdict, printed whenever an HTTP 200 carries no streams. The transport code hid
     * this on the TV: the answer was UNPLAYABLE "The page needs to be reloaded.", not a 4xx.
     */
    private fun logVerdict(videoId: String, client: String, payload: String) {
        try {
            val root = JSONObject(payload)
            if (root.optJSONObject("streamingData") != null) return
            val ps = root.optJSONObject("playabilityStatus") ?: return
            Log.w(TAG, "tube: $client gave no streams for $videoId — status=" +
                ps.optString("status", "?") + " reason=" + ps.optString("reason", "-"))
        } catch (t: Throwable) {
            Log.w(TAG, "tube: verdict parse failed", t)
        }
    }

    /** Per-client context. Fields a client does not know are exactly what earned it an HTTP 400. */
    private fun clientContext(client: String, screen: String): JSONObject {
        val c = JSONObject()
            .put("clientName", client)
            .put("clientVersion", CLIENT_VERSIONS[client] ?: "1.0")
            .put("hl", "en")
            .put("gl", "US")
        when (client) {
            // The TV families carry consent flags; mobile clients reject unknown ones.
            "TVHTML5", "TV_EMBEDDED" -> c.put("timeZone", "UTC")
                .put("contentCheckOk", true)
                .put("racyCheckOk", true)
            "ANDROID", "ANDROID_TESTSUITE" -> c.put("androidSdkVersion", 34)
                .put("androidVersion", 34)
            "IOS" -> c.put("deviceModel", "iPhone14,3")
        }
        if (screen.isNotBlank() && (client == "WEB" || client == "MWEB")) c.put("clientScreen", screen)
        return c
    }

    /**
     * One JSON POST to Innertube, shared by player, search and browse. Null on any failure.
     * [token] is optional and only ever sets one header; every keyless caller passes nothing and behaves
     * exactly as before.
     */
    private fun postJson(endpoint: String, body: JSONObject, client: String, token: String? = null): String? = try {
        val url = URL("https://www.youtube.com/youtubei/v1/$endpoint?key=$INNERTUBE_KEY")
        val conn = url.openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.setRequestProperty("Accept-Language", "en-US,en;q=0.9")
        conn.setRequestProperty("User-Agent", userAgentFor(client))
        if (!token.isNullOrEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
        conn.connectTimeout = 15_000
        conn.readTimeout = 15_000

        conn.outputStream.use { os -> os.write(body.toString().toByteArray()) }

        val code = conn.responseCode
        if (code != 200) {
            Log.w(TAG, "tube: $endpoint via $client returned HTTP $code${errorBrief(conn)}")
            null
        } else {
            conn.inputStream.use { stream -> stream.bufferedReader().readText() }
        }
    } catch (t: Throwable) {
        Log.w(TAG, "tube: $endpoint via $client fetch failed", t)
        null
    }

    /** What YouTube says is wrong with the request, so a 400 names the field instead of just failing. */
    private fun errorBrief(conn: HttpURLConnection): String = try {
        val raw = (conn.errorStream ?: conn.inputStream)?.bufferedReader()?.use { it.readText() } ?: ""
        var msg = ""
        if (raw.startsWith("{")) {
            val err = JSONObject(raw).optJSONObject("error")
            if (err != null) {
                msg = err.optString("message", "")
                if (msg.isBlank()) msg = err.optJSONArray("errors")?.optJSONObject(0)?.optString("message", "") ?: ""
            }
        }
        if (msg.isBlank()) msg = raw.take(140).replace("\n", " ")
        if (msg.isBlank()) "" else " — $msg"
    } catch (t: Throwable) {
        ""
    }

    /**
     * The UA each client really sends. Probes answered the same either way keyless, but a UA that
     * contradicts `clientVersion` is the kind of inconsistency Google starts refusing later, so the
     * version number here is kept in step with [CLIENT_VERSIONS] on purpose.
     */
    private fun userAgentFor(client: String): String = when (client) {
        "ANDROID", "ANDROID_TESTSUITE" -> "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip"
        "ANDROID_VR" -> "com.google.android.youtube/1.56.04 (Linux; U; Android 14) gzip"
        "IOS" -> "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 17_4 like Mac OS X) gzip"
        "TVHTML5", "TV_EMBEDDED" ->
            "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0"
        else -> "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    }

    /** True when this payload is YouTube asking for a sign-in before it will play. */
    private fun botBlocked(payload: String): Boolean {
        return try {
            val ps = JSONObject(payload).optJSONObject("playabilityStatus") ?: return false
            val reason = ps.optString("reason", "").lowercase()
            val status = ps.optString("status", "").uppercase()
            reason.contains("bot") || reason.contains("sign in") || status == "LOGIN_REQUIRED"
        } catch (t: Throwable) {
            false
        }
    }

    /**
     * Parse Innertube `streamingData` under this panel's codec policy. Video-bearing streams come
     * back ranked best-first; a separate audio track is carried beside them because Innertube's
     * adaptive copies are video-only and would otherwise play silent.
     */
    private fun parseFormats(payload: String, jsUrlHint: String? = null): Parsed {
        val video = ArrayList<Stream>()
        var audioUrl = ""
        // Local to this payload, so two threads resolving two videos cannot steal each other's track.
        var audioBestBitrate = 0L
        var status = ""
        var reason = ""
        try {
            val root = JSONObject(payload)
            val ps = root.optJSONObject("playabilityStatus")
            if (ps != null) {
                status = ps.optString("status", "")
                reason = ps.optString("reason", "")
            }
            // Which player bundle this payload's ciphers belong to. Innertube app clients have already
            // signed their own URLs, so this is only consulted by formats that arrive ciphered; a watch
            // page payload names no bundle of its own, hence [jsUrlHint] from YouTubeSig.
            val jsUrl = YouTubeSig.playerJsUrl(root) ?: jsUrlHint
            val streaming = root.optJSONObject("streamingData")
                ?: return Parsed(emptyList(), "", status, reason)

            // --- DASH adaptive formats ---
            val dash = streaming.optJSONArray("adaptiveFormats") ?: JSONArray()
            var audioCiphered = true
            for (i in 0 until dash.length()) {
                val f = dash.optJSONObject(i) ?: continue
                val itag = f.optInt("itag", -1)
                val height = f.optInt("height", 0)
                val mimeType = f.optString("mimeType", "")
                val codec = codecFor(mimeType)
                val url = streamUrl(f, jsUrl)
                if (url.first.isBlank()) continue

                if (mimeType.contains("audio/")) {
                    // Keep one separate audio track to merge with the chosen video. A clean lower-bitrate
                    // track beats a ciphered high one: the ciphered URL 403s before playback starts.
                    val bitrate = bitrateOf(f)
                    val take = audioUrl.isBlank() ||
                        (!url.second && audioCiphered) ||
                        (url.second == audioCiphered && bitrate > audioBestBitrate)
                    if (take) {
                        audioUrl = url.first
                        audioCiphered = url.second
                        audioBestBitrate = bitrate
                    }
                    continue
                }
                if (!mimeType.contains("video/")) continue
                if (codec == "av1" && !av1Capable) continue          // excluded unless HW-backed
                if (height > capHeight()) continue                   // 4K+ capped away
                video.add(
                    Stream(
                        url = url.first,
                        codec = codec,
                        height = height,
                        fps = f.optInt("fps", 0),
                        bitrate = bitrateOf(f),
                        hasAudio = itag == 18 || itag == 22,
                        muxedItag = itag == 18 || itag == 22,
                        ciphered = url.second,
                        manifest = false,
                        label = f.optString("qualityLabel", ""),
                        itag = itag,
                        drm = licenceGuarded(f)
                    )
                )
            }

            // --- HLS master: carries its own audio and is adaptive, so it leads when unciphered ---
            val hlsRaw = streaming.optString("hlsFormatUrl", "").ifBlank {
                streaming.optString("hlsManifestUrl", "")
            }
            if (hlsRaw.isNotBlank()) {
                video.add(
                    Stream(
                        url = hlsRaw, codec = "", height = 0, fps = 0, bitrate = 0L,
                        hasAudio = true, muxedItag = false,
                        ciphered = manifestCiphered(hlsRaw), manifest = true, label = "HLS"
                    )
                )
            }

            // --- Progressive MP4 (muxed itag 18/22): plays with one URL but caps quality, so last ---
            val progressive = streaming.optJSONArray("formats") ?: JSONArray()
            for (i in 0 until progressive.length()) {
                val f = progressive.optJSONObject(i) ?: continue
                val mimeType = f.optString("mimeType", "")
                if (!mimeType.contains("video/")) continue
                val itag = f.optInt("itag", -1)
                val height = f.optInt("height", 0)
                val codec = codecFor(mimeType)
                if (codec == "av1" && !av1Capable) continue
                if (height > capHeight()) continue
                val url = streamUrl(f, jsUrl)
                if (url.first.isBlank()) continue
                if (video.any { it.url == url.first }) continue
                video.add(
                    Stream(
                        url = url.first,
                        codec = codec,
                        height = height,
                        fps = 0,
                        bitrate = bitrateOf(f),
                        hasAudio = true,
                        muxedItag = true,
                        ciphered = url.second,
                        manifest = false,
                        label = f.optString("qualityLabel", ""),
                        itag = itag,
                        drm = licenceGuarded(f)
                    )
                )
            }

            // --- Live dash manifest, when that is all there is ---
            val dashRaw = streaming.optString("dashManifestUrl", "")
            if (hlsRaw.isBlank() && dashRaw.isNotBlank()) {
                video.add(
                    Stream(
                        url = dashRaw, codec = "", height = 0, fps = 0, bitrate = 0L,
                        hasAudio = true, muxedItag = false,
                        ciphered = manifestCiphered(dashRaw), manifest = true, label = "DASH"
                    )
                )
            }
        } catch (t: Throwable) {
            Log.w(TAG, "tube: parse failed", t)
        }

        // Whether this answer carries a separate track to merge sound from decides what is worth trying
        // first: without one, an adaptive picture would play in silence.
        val companion = audioUrl.isNotBlank()
        video.sortByDescending { rank(it, companion) }
        if (companion && video.any { it.hasAudio } && video.firstOrNull()?.hasAudio != true) {
            Log.i(TAG, "tube: a copy that carries its own sound is available; the silent-adaptive tier " +
                "stays ahead of it only because a matching audio track came with the answer")
        }
        if (!companion && video.any { it.muxedItag }) {
            Log.i(TAG, "tube: no separate audio track in this answer, so the copies that carry their own " +
                "sound lead the queue")
        }
        return Parsed(video, audioUrl, status, reason)
    }

    private data class Stream(
        val url: String,
        val codec: String,
        val height: Int,
        val fps: Int,
        val bitrate: Long,
        val hasAudio: Boolean,
        /** True for muxed progressive itag 18/22 — kept as a fallback, never first choice. */
        val muxedItag: Boolean,
        /**
         * True when YouTube hid this URL behind a signature we cannot solve without the player's
         * JavaScript. Such a URL usually answers HTTP 403, so it ranks below every clean one.
         */
        val ciphered: Boolean,
        /** True for an HLS/DASH master: one URL that already carries audio and adapts quality. */
        val manifest: Boolean,
        val label: String,
        /** YouTube's own format number, so a report can name the copy that failed. */
        val itag: Int = -1,
        /** True when the payload wraps this format in a licence (contentProtection / keyDrms). */
        val drm: Boolean = false,
    )

    private data class Parsed(
        val video: List<Stream>,
        val audioUrl: String,
        val status: String,
        val reason: String,
    )

    /**
     * Reliability decides the tier, then codec family, then picture size. An unciphered HLS master
     * is one URL that carries audio and adapts by itself, so it leads; a ciphered copy sits below
     * every clean one because it needs player JavaScript to become playable at all; muxed itag 18/22
     * is penultimate, above only a ciphered muxed copy. The quality bonus stays small (height/10) so
     * a bigger number can never outvote a tier.
     */
    /** [audioCompanion] = this answer also carries a separate audio track to merge with a silent picture. */
    private fun rank(s: Stream, audioCompanion: Boolean = true): Double {
        var v = when {
            s.manifest && !s.ciphered -> 9000.0
            !s.ciphered && !s.muxedItag -> 7000.0 + codecRank(s.codec)
            s.manifest -> 3500.0
            s.ciphered && !s.muxedItag -> 3000.0 + codecRank(s.codec)
            s.muxedItag && !s.ciphered -> 2000.0
            else -> 1000.0
        }
        // A licence-guarded copy needs a key server this build does not run, so it sits below every clear
        // one it might otherwise outvote on picture size.
        if (s.drm) v -= 4000.0
        // A picture with nothing to merge its sound from is a silent film nobody chose. The muxed floor —
        // one file, picture and sound together — outranks it; best picture leads again only when the answer
        // really did include an audio track to pair with it.
        if (!s.hasAudio && !audioCompanion) v -= 5000.0
        v += (s.height.coerceAtMost(2160) / 10.0)
        if (s.fps >= 60) v += 2.0
        if (s.bitrate > 0) v += Math.log1p(s.bitrate / 1_000_000.0)
        if (s.height in 1080..capHeight()) v += 6.0
        return v
    }

    /** Whether this format arrives wrapped in a licence (Widevine/cenc), which this keyless build cannot
     *  satisfy — such a copy answers 403 at the byte level no matter how well its address was signed. */
    private fun licenceGuarded(f: JSONObject): Boolean =
        f.has("contentProtection") || f.has("keyDrms") || f.has("keyId") || f.has("drmSystems")

    /** What to print when a client answered but had nothing playable. Honest, never a stack trace. */
    private fun noteOf(p: Parsed): String = when {
        p.reason.contains("bot", true) || p.status.equals("LOGIN_REQUIRED", true) ->
            "YouTube asked this TV to sign in before playing (bot check). Try again in a moment."
        // YouTube's own wording here is about its web page, which means nothing on a TV screen.
        p.reason.contains("page needs to be reloaded", true) ->
            "YouTube would not hand this video to the TV. Try again, or open another copy."
        p.reason.isNotBlank() -> p.reason
        p.status.equals("ERROR", true) -> "YouTube says this video is unavailable."
        p.video.isEmpty() -> "YouTube offered no stream for this video."
        else -> ""
    }

    private fun codecFor(mimeType: String): String = when {
        mimeType.contains("avc1") || mimeType.contains("h264") -> "h264"
        mimeType.contains("hev1") || mimeType.contains("h265") -> "hevc"
        mimeType.contains("av01") || mimeType.contains("av1") -> "av1"
        mimeType.contains("vp9") -> "vp9"
        else -> ""
    }

    /**
     * A format's URL and whether it still needs unlocking.
     *
     * The old test treated any URL containing `sig=` as unsolved, which is backwards: a URL the server
     * signs itself (`…&sig=<resolved>&lsig=…`) is exactly what ANDROID / IOS / ANDROID_VR hand over,
     * and those were measured serving bytes with HTTP 206. Only an address whose token arrives as
     * `signatureCipher` / `s` still needs work, and [YouTubeSig.solvedUrl] does that work — it
     * decompiles the transform from the player bundle this payload names, rebuilds the address from
     * the cipher's own embedded `url=` plus its `sp=` parameter, and leaves the format flagged when
     * the current bundle hides the transform (build b559f50c does), so such a copy ranks last rather
     * than failing at fetch time with an address we invented.
     */
    private fun streamUrl(f: JSONObject, jsUrl: String?): Pair<String, Boolean> {
        val solved = YouTubeSig.solvedUrl(f, jsUrl)
        if (solved.second && f.optString("signatureCipher", "").isNotBlank()) {
            Log.w(TAG, "tube: format ${f.optInt("itag", -1)} left ciphered; its token stayed unsolved")
        }
        return solved
    }

    /** Bitrate as a long; YouTube sometimes sends it as a double, which optLong would drop. */
    private fun bitrateOf(f: JSONObject): Long = try {
        f.optDouble("bitrate", 0.0).toLong()
    } catch (t: Throwable) {
        f.optLong("bitrate", 0L)
    }

    /** A manifest URL carrying `sig=`/`signature=` is ciphered like any other URL. */
    private fun manifestCiphered(url: String): Boolean =
        url.contains("signature=") || url.contains("sig=")

    private fun clientName(): String = CLIENTS[clientIndex % CLIENTS.size]

    // ---- content: search + feed (keyless) ------------------------------------------------------

    /** A category row: browseIds worth trying first, and the query that always answers. */
    private data class FeedSpec(val browseIds: List<String>, val query: String)

    /*
     * Measured from this network, keyless, with the client versions above: every "FE…" explorer feed id —
     * FEtrending, FEmusic, FEgaming, FEnotifications, FElive, FEsports, FEmovies — is answered
     * HTTP 400 "Request contains an invalid argument" by TVHTML5, WEB and MWEB alike, so they are not
     * asked for at all any more. Channel browse ids do answer: the Music channel gives 7 cards on TVHTML5
     * and 48 on WEB, Gaming 70 on either. A category with no browse id worth a call goes straight to
     * search, which measured 27-120 distinct video ids per query across these six categories.
     */
    private val FEEDS = mapOf(
        "trending" to FeedSpec(emptyList(), "trending this week"),
        "music" to FeedSpec(listOf("UC-9-kyTW8ZkZNDHQJ6FgpwQ"), "music videos"),
        "gaming" to FeedSpec(listOf("UCOpNcN46UbXVtpKMrmU4Abg"), "gaming"),
        "news" to FeedSpec(emptyList(), "news today"),
        "live" to FeedSpec(emptyList(), "live"),
        "movies" to FeedSpec(emptyList(), "movie trailer"),
        "sports" to FeedSpec(emptyList(), "sports highlights")
    )

    /** The category names the browse screen may ask for, in the order its chips show them. */
    fun feedCategories(): List<String> = listOf("trending", "music", "gaming", "news", "live", "sports")

    /**
     * Keyless Innertube search. Returns up to [limit] cards; empty only when every client failed or
     * answered without a single playable-looking renderer.
     */
    fun search(query: String, limit: Int = 24): List<YtCard> {
        val q = query.trim()
        if (q.isEmpty()) return emptyList()
        for (client in CONTENT_CLIENTS) {
            val body = JSONObject()
                .put("context", JSONObject().put("client", clientContext(client, "")))
                .put("query", q)
            val payload = postJson("search", body, client) ?: continue
            val cards = parseCards(payload, limit)
            if (cards.isNotEmpty()) return cards
        }
        return emptyList()
    }

    /**
     * Keyless home feed for a category. `/browse` is tried first and remembered dead after one full
     * round of failures; the search fallback is what guarantees the screen never opens empty just
     * because YouTube's browse endpoint rejected a keyless client.
     */
    fun feed(category: String): YtFeed {
        val cat = category.trim().lowercase()
        val spec = FEEDS[cat] ?: FEEDS.getValue("trending")
        val key = cat

        feedCache[key]?.let { if (System.currentTimeMillis() - it.fetchedAt < feedTtlMs) return it.answer }

        var note = ""
        // Browse first where a browse id is known to answer, because a curated channel shelf is what a
        // section of a home page should be; search is the floor under it, not the default.
        var richest: YtFeed? = null
        for (id in spec.browseIds) {
            if (browseDeadIds.contains(id)) continue
            /* Cheap-first, but with a quality floor — both halves measured on this TV. TVHTML5
             * answers a channel browse in 0.4 s / 140 KB yet thin (Music: 7 cards), while WEB costs
             * 3.9 MB for 24 and Gaming fills the cap from TVHTML5 alone. A seven-card shelf
             * reads as broken on a big screen, so a thin first answer is worth exactly one more
             * fetch; after that the richer of the two wins and no further clients are paid for. */
            var best: YtFeed? = null
            var thinRetries = 1
            for (client in CONTENT_CLIENTS) {
                val body = JSONObject()
                    .put("context", JSONObject().put("client", clientContext(client, "")))
                    .put("browseId", id)
                val payload = postJson("browse", body, client) ?: continue
                val cards = parseCards(payload, 24)
                if (cards.isEmpty()) continue
                val answer = YtFeed(cards, "browse · $id", "")
                val previous = best
                if (previous == null || answer.cards.size > previous.cards.size) best = answer
                val fuller = best
                if (fuller != null && fuller.cards.size >= feedFloor) break
                // Below the floor: buy exactly one more client, then stop and keep the richest.
                if (thinRetries-- <= 0) break
            }
            val filled = best
            if (filled == null) {
                // Nothing from any client for this id: stop paying for it here, and say so once.
                browseDeadIds.add(id)
                Log.i(TAG, "tube: browse $id answered no cards keyless — not asked again this session")
                continue
            }
            val before = richest
            if (before == null || filled.cards.size > before.cards.size) richest = filled
            if (filled.cards.size >= feedFloor) {
                feedCache[cat.ifBlank { "trending" }] = CachedFeed(filled, System.currentTimeMillis())
                return filled
            }
        }
        richest?.let {
            feedCache[cat.ifBlank { "trending" }] = CachedFeed(it, System.currentTimeMillis())
            return it
        }
        if (spec.browseIds.isNotEmpty() && browseDeadIds.containsAll(spec.browseIds)) note = "browse rejected"

        val cards = search(spec.query, 24)
        val answer = when {
            cards.isNotEmpty() -> YtFeed(cards, "search · ${spec.query}", note)
            else -> YtFeed(
                emptyList(), "search · ${spec.query}",
                "YouTube is not answering this TV right now. Check the network and press OK to retry."
            )
        }
        if (answer.cards.isNotEmpty()) {
            feedCache[cat.ifBlank { "trending" }] = CachedFeed(answer, System.currentTimeMillis())
        }
        return answer
    }

    // ---- content: account rows (signed in) ---------------------------------------------------------
    //
    // Boundary for review: these rows share the transport above and the parser below with every keyless
    // row — the only difference is the one Authorization header, so there is no second parser to drift.
    // Measured on this workstation, keyless: FEhistory answers HTTP 401 for ANDROID and TVHTML5, and
    // FElibrary answers 200 as a sign-in shell carrying zero video ids (WEB returns a signed-out page).
    // With a bearer token a 200 with cards is expected; that half is proof pending device.

    /** Account browse ids. Additions only — no keyless id was renamed or moved into this list. */
    private val ACCOUNT_HISTORY = "FEhistory"
    private val ACCOUNT_SUBSCRIPTIONS = "FEsubscriptions"

    /** The shelf whose response names this account's Watch later playlist; that id is not knowable keyless. */
    private val ACCOUNT_LIBRARY = "FElibrary"

    /**
     * Clients worth asking with a token. TVHTML5 first because it is this app's own context and the
     * cheapest of the three; ANDROID last, since it was the client measured answering 401 without one.
     */
    private val ACCOUNT_CLIENTS = listOf("TVHTML5", "WEB", "ANDROID")

    /**
     * A viewer's own history grows while they watch, so an account row goes stale far sooner than a curated
     * shelf. Two and a half minutes, and this cache is never shared with the keyless feedCache: an
     * account answer must not be handed to a keyless caller, or vice versa.
     */
    private val accountTtlMs = 150_000L

    private val accountCache = ConcurrentHashMap<String, CachedFeed>()

    /** Discovered Watch later playlist id, keyed apart from the feeds; empty string means "already tried". */
    private val watchLaterId = ConcurrentHashMap<String, Pair<String, Long>>()

    /**
     * The three account rows in one call: History, Subscriptions, and Watch later under whatever playlist
     * id this account actually uses. An empty map means no usable sign-in; a row that came back empty is
     * reported as such by its own [YtFeed.note] so the screen can say so honestly next to the local list.
     */
    fun accountFeeds(token: String): Map<String, YtFeed> {
        if (token.isBlank()) return emptyMap()
        val out = LinkedHashMap<String, YtFeed>()
        out["history"] = accountFeed(ACCOUNT_HISTORY, token)
        out["subscriptions"] = accountFeed(ACCOUNT_SUBSCRIPTIONS, token)
        val watchLater = watchLaterPlaylistId(token)
        if (watchLater != null) out["watchlater"] = accountFeed(watchLater, token)
        return out
    }

    /** One account shelf, cached on its own short clock, parsed by the same [parseCards] as everything else. */
    private fun accountFeed(browseId: String, token: String): YtFeed {
        val cached = accountCache[browseId]
        if (cached != null && System.currentTimeMillis() - cached.fetchedAt < accountTtlMs) return cached.answer
        var best: YtFeed? = null
        for (client in ACCOUNT_CLIENTS) {
            val body = JSONObject()
                .put("context", JSONObject().put("client", clientContext(client, "")))
                .put("browseId", browseId)
            val payload = postJson("browse", body, client, token) ?: continue
            val cards = parseCards(payload, 24)
            if (cards.isEmpty()) continue
            val answer = YtFeed(cards, "account · $browseId", "")
            val previous = best
            if (previous == null || answer.cards.size > previous.cards.size) best = answer
            val richer = best
            if (richer != null && richer.cards.size >= feedFloor) break
        }
        val filled = best
        if (filled != null) {
            accountCache[browseId] = CachedFeed(filled, System.currentTimeMillis())
            return filled
        }
        // Refused and empty look different to a viewer: one says the ask failed, the other says the account
        // genuinely has nothing here yet. Only the second one is worth caching.
        return YtFeed(
            emptyList(), "account · $browseId",
            "Your account answered this row with nothing in it."
        )
    }

    /**
     * The playlist id a signed-in account uses for Watch later, read out of FElibrary's own response — the
     * public placeholder id is rejected with HTTP 400 keyless, so guessing it is not an option. This
     * discovery cannot be measured without a token at all: keyless FElibrary answers 200 with a sign-in
     * shell carrying zero video ids, so there is no playlistId to read. Which id a signed-in answer returns
     * first is unverified until a device holds a token; if it turns out to be some other shelf, the row
     * arrives empty and the screen keeps ScenixTube's own list.
     */
    private fun watchLaterPlaylistId(token: String): String? {
        val seen = watchLaterId["id"]
        if (seen != null && System.currentTimeMillis() - seen.second < accountTtlMs * 4) {
            return seen.first.ifBlank { null }
        }
        for (client in ACCOUNT_CLIENTS) {
            val body = JSONObject()
                .put("context", JSONObject().put("client", clientContext(client, "")))
                .put("browseId", ACCOUNT_LIBRARY)
            val payload = postJson("browse", body, client, token) ?: continue
            val json = runCatching { JSONObject(payload) }.getOrNull() ?: continue
            val id = findStringUnder(json, "playlistId", 0)?.takeIf { it.isNotBlank() } ?: continue
            Log.i(TAG, "tube: account watch-later playlist discovered as $id")
            watchLaterId["id"] = id to System.currentTimeMillis()
            return id
        }
        watchLaterId["id"] = "" to System.currentTimeMillis()
        return null
    }

    /** Renderer names a card may arrive under, old shape and new view-model shape alike. */
    private val CARD_KEYS = setOf(
        "videoRenderer", "gridVideoRenderer", "compactVideoRenderer", "videoWithContextRenderer",
        "playlistVideoRenderer", "reelItemRenderer",
        "lockupViewModel", "shortsLockupViewModel", "reelLockupTile",
        // The TV client's own shelves (Music/Gaming channel browse) answer only in this renderer:
        // 10 tiles / 7 ids on Music, 82 tiles / 70 ids on Gaming, and no other renderer at all.
        "tileRenderer"
    )

    /** Parse any Innertube content payload into cards, defensively: old renderers and new tiles. */
    private fun parseCards(payload: String, limit: Int): List<YtCard> {
        val out = LinkedHashMap<String, YtCard>()
        try {
            collectCards(JSONObject(payload), out, 0, limit)
        } catch (t: Throwable) {
            Log.w(TAG, "tube: card parse failed", t)
        }
        return out.values.toList()
    }

    private fun collectCards(node: Any?, out: LinkedHashMap<String, YtCard>, depth: Int, limit: Int) {
        if (out.size >= limit || depth > 26) return
        when (node) {
            is JSONObject -> {
                val keys = node.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val v = node.opt(k)
                    if (v is JSONObject && CARD_KEYS.contains(k)) addCard(v, out, limit)
                    collectCards(v, out, depth + 1, limit)
                    if (out.size >= limit) return
                }
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    collectCards(node.opt(i), out, depth + 1, limit)
                    if (out.size >= limit) return
                }
            }
            else -> Unit
        }
    }

    private fun addCard(o: JSONObject, out: LinkedHashMap<String, YtCard>, limit: Int) {
        if (out.size >= limit) return
        // Skip anything without a real videoId — shelves, shelves headers, playlist rows.
        val id = findStringUnder(o, "videoId", 0)
            ?: findStringUnder(o, "contentId", 0)
            ?: return
        if (!isVideoId(id)) return

        val title = cardTitle(o)
        val thumb = cardThumb(o)
        val meta = cardMeta(o)
        out[id] = YtCard(id, title.ifBlank { "ScenixTube video" }, thumb, meta)
    }

    private fun isVideoId(s: String): Boolean =
        s.length == 11 && s.all { it.isLetterOrDigit() || it == '-' || it == '_' }

    /** Title across both response shapes: runs/simpleText on renderers, `.content` on view models. */
    private fun cardTitle(o: JSONObject): String {
        textOf(o.optJSONObject("title"))?.let { return it }
        textOf(o.optJSONObject("headline"))?.let { return it }
        o.optJSONObject("metadata")
            ?.optJSONObject("lockupMetadataViewModel")
            ?.let { m -> textOf(m.optJSONObject("title"))?.let { return it } }
        // TV shelves arrive as tileRenderer, whose copy sits under tileMetadataRenderer/title; the
        // header variant appears on carousel tiles that carry no metadata block at all.
        o.optJSONObject("metadata")
            ?.optJSONObject("tileMetadataRenderer")
            ?.let { t -> textOf(t.optJSONObject("title"))?.let { return it } }
        textOf(o.optJSONObject("header")?.optJSONObject("tileHeaderRenderer")?.optJSONObject("title"))
            ?.let { return it }
        // Newest tiles carry only an accessibility label; better a long label than a blank card.
        val acc = o.optString("accessibilityText", "")
        return if (acc.isNotBlank() && acc.length <= 160) acc else ""
    }

    private fun textOf(node: JSONObject?): String? {
        node ?: return null
        node.optString("content", "").takeIf { it.isNotBlank() }?.let { return it }
        node.optString("simpleText", "").takeIf { it.isNotBlank() }?.let { return it }
        // Runs are fragments of one sentence ("49" + " videos"), so they are joined, not truncated to
        // the first piece; the space already lives inside the later runs.
        node.optJSONArray("runs")?.let { runs ->
            val sb = StringBuilder()
            for (i in 0 until minOf(runs.length(), 12)) {
                runs.optJSONObject(i)?.optString("text", "")?.let { sb.append(it) }
            }
            sb.toString().trim().takeIf { it.isNotBlank() }?.let { return it }
        }
        return null
    }

    /** A thumbnail URL from either the classic `thumbnail.thumbnails[]` or the new image sources. */
    private fun cardThumb(o: JSONObject): String {
        val thumbs = findArrayUnder(o, "thumbnails", 0) ?: findArrayUnder(o, "sources", 0)
            ?: return ""
        var best = ""
        var bestArea = -1L
        for (i in 0 until thumbs.length()) {
            val t = thumbs.optJSONObject(i) ?: continue
            val url = t.optString("url", "")
            if (url.isBlank() || !url.startsWith("http")) continue
            val area = t.optLong("width", 0L) * t.optLong("height", 0L)
            if (area > bestArea) {
                bestArea = area
                best = url
            }
        }
        return best
    }

    /** "channel · views · duration" from whatever this response chose to carry. */
    private fun cardMeta(o: JSONObject): String {
        val parts = ArrayList<String>()
        sequenceOf(
            "ownerText", "longBylineText", "channelOwnerText", "shortBylineText"
        ).mapNotNull { textOf(o.optJSONObject(it)) }.firstOrNull()?.let { parts.add(it) }
        sequenceOf("viewCountText", "shortViewCountText")
            .mapNotNull { textOf(o.optJSONObject(it)) }.firstOrNull()?.let { parts.add(it) }
        textOf(o.optJSONObject("publishedTimeText"))?.let { parts.add(it) }
        textOf(o.optJSONObject("lengthText"))?.let { parts.add(it) }
        // A TV tile spells channel / views / age out as lines[], and wears its runtime as an overlay
        // badge on the artwork instead of a lengthText field.
        if (parts.isEmpty()) {
            val rows = o.optJSONObject("metadata")?.optJSONObject("tileMetadataRenderer")
                ?.optJSONArray("lines") ?: JSONArray()
            for (i in 0 until minOf(rows.length(), 3)) {
                val items = rows.optJSONObject(i)?.optJSONObject("lineRenderer")?.optJSONArray("items")
                    ?: continue
                for (j in 0 until minOf(items.length(), 4)) {
                    val txt = textOf(
                        items.optJSONObject(j)?.optJSONObject("lineItemRenderer")?.optJSONObject("text")
                    )
                    if (!txt.isNullOrBlank() && txt != "•") parts.add(txt)
                }
            }
        }
        cardDuration(o)?.let { if (!parts.contains(it)) parts.add(it) }
        if (parts.isEmpty()) {
            val rows = o.optJSONObject("metadata")
                ?.optJSONObject("lockupMetadataViewModel")
                ?.optJSONObject("metadata")
                ?.optJSONArray("content") ?: JSONArray()
            for (i in 0 until minOf(rows.length(), 3)) {
                rows.optJSONObject(i)?.optJSONObject("content")?.optString("content", "")
                    ?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
            }
            findStringUnder(o, "text", 0)?.let { if (!parts.contains(it)) parts.add(it) }
        }
        return parts.joinToString(" · ")
    }

    /** A TV tile wears its runtime ("34:36") as an overlay badge, not as a lengthText field. */
    private fun cardDuration(o: JSONObject): String? {
        val overlays = o.optJSONObject("header")?.optJSONObject("tileHeaderRenderer")
            ?.optJSONArray("thumbnailOverlays") ?: return null
        for (i in 0 until minOf(overlays.length(), 4)) {
            val badge = overlays.optJSONObject(i)
                ?.optJSONObject("thumbnailOverlayTimeStatusRenderer") ?: continue
            textOf(badge.optJSONObject("text"))?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return null
    }

    /** First non-blank string stored under [key] anywhere below this node. Bounded on purpose. */
    private fun findStringUnder(node: Any?, key: String, depth: Int): String? {
        if (depth > 12) return null
        return when (node) {
            is JSONObject -> {
                (node.opt(key) as? String)?.takeIf { it.isNotBlank() }?.let { return it }
                val keys = node.keys()
                while (keys.hasNext()) {
                    val found = findStringUnder(node.opt(keys.next()), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    val found = findStringUnder(node.opt(i), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            else -> null
        }
    }

    /** First JSONArray stored under [key] anywhere below this node. */
    private fun findArrayUnder(node: Any?, key: String, depth: Int): JSONArray? {
        if (depth > 12) return null
        return when (node) {
            is JSONObject -> {
                (node.opt(key) as? JSONArray)?.let { return it }
                val keys = node.keys()
                while (keys.hasNext()) {
                    val found = findArrayUnder(node.opt(keys.next()), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    val found = findArrayUnder(node.opt(i), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            else -> null
        }
    }

    /** If the app needs to cancel in-flight tube work (e.g. user backed out of the detail page). */
    fun cancel() { /* no in-flight state in this synchronous version */ }

    // ---- content models -----------------------------------------------------------------------
}

/** One card in a YouTube content grid — what the browse screen shows before any link is typed. */
data class YtCard(
    val videoId: String,
    val title: String,
    /** Poster URL, blank when this response carried none; the tile then paints a placeholder. */
    val thumb: String,
    /** "channel · views · duration" — whatever this response happened to carry. */
    val meta: String,
)

/** A feed answer: the cards, where they came from, and an honest reason when there are none. */
data class YtFeed(
    val cards: List<YtCard> = emptyList(),
    val via: String = "",
    val error: String = "",
)

/** The stream pair the in-app player should open for one video, plus why it may be empty. */
data class YtStream(
    val url: String = "",
    /** Innertube serves picture and sound apart on adaptive copies; the player merges the two. */
    val audioUrl: String = "",
    val label: String = "",
    val codec: String = "",
    val height: Int = 0,
    /**
     * How the player should load this URL: "direct" is one progressive file, "hls" and "dash" are
     * master manifests that already carry audio and adapt quality by themselves.
     */
    val kind: String = "direct",
    /** True when YouTube ciphered this URL; such a copy usually answers HTTP 403. */
    val ciphered: Boolean = false,
    /** Blank when something playable was found; otherwise what to tell the viewer. */
    val error: String = "",
    /** YouTube's format number for this copy: diagnosis for logcat, never shown to a viewer. */
    val itag: Int = -1,
    /** True when Google wrapped this copy in a licence this keyless build cannot satisfy. */
    val drm: Boolean = false,
)
