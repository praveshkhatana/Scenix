package com.scenix.tv.core

import android.media.MediaCodecList
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

/**
 * The agent a Fire-TV YouTube app presents, copied verbatim from what SmartTube sends. One authority on
 * purpose: the plugin signs every Innertube answer with this agent and [com.scenix.tv.YouTubeActivity] fetches
 * the media legs of that answer with the same one, because googlevideo answers the very same signed address
 * differently depending on who asks. Measured on the set: an itag 251 sound leg pulled under the old Tizen
 * player agent was refused 403 at every window size tried, while that identical leg answered
 * `206 bytes 0-1048575/22980238` under this agent and under the Android-app agent.
 */
internal const val FIRE_TV_USER_AGENT =
    "Mozilla/5.0 (Linux armeabi-v7a; Android 7.1.2; Fire OS 6.0) Cobalt/22.lts.3.306369-gold " +
        "(unlike Gecko) v8/8.8.278.8-jit gles Starboard/13, Amazon_ATV_mediatek8695_2019/NS6294 " +
        "(Amazon, AFTMM, Wireless) com.amazon.firetv.youtube/22.3.r2.v66.0"

/**
 * The byte-fence one signed leg actually honors, measured on this network 2026-11-21 (desktop curl
 * probes plus logcat from the set): a signed googlevideo address serves roughly **12–16 MiB of one
 * contiguous window anchored at byte 0**. Any range starting mid-file answers 403 — logcat caught a
 * sound leg resumed at `bytes=1048576-2097151` refused exactly that way — and re-signing a URL just
 * re-buys the SAME first N bytes, so chunked HD is impossible keyless. Muxed progressive itag 18 has
 * no such ceiling (unlimited allowance). Adaptive video-only legs for 1080p measured 29.4 MiB
 * (itag 248) / 77.2 MiB (itag 137) on a 3½-minute clip via ANDROID/20.10.38 — they die mid-play
 * inside the fence; 480p pairs measured 8.9–9.4 MiB vp9/av01 (+ 3.3 MiB opus = 12.2 MiB combined)
 * and fit; 720p (16.9 + 3.3 = 20.2) usually does not. 14 MiB sits mid-band of the measured 12–16 and
 * is what a pair's declared legs must stay under for this build to call it watchable to the end.
 */
internal const val FENCE_BYTES = 14L * 1024 * 1024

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
/**
 * [profileId] is the person watching, and it is the one thing this class needs to know about them: the
 * hub's own age flag decides what a feed, a search or an up-next ask may contain (see TubeProfile). Left
 * blank — a caller with no profile in hand — the active pack's Kids stage stands in, and nothing else about
 * the answer changes.
 */
class YouTubeTubePlugin(
    private val appContext: android.content.Context,
    private val profileId: String = "",
) {

    private val TAG = "ScenixTube"

    /**
     * Who is watching, as one decision rather than several checks: age band, kids flag and language prefs all
     * come from the hub's own profile record (see TubeProfile), which is what the hub's rows are already gated
     * by. Every browse, search, up-next and player ask below reads this one value, so the tube cannot drift
     * away from the household rule the rest of the app obeys.
     */
    private val gate: TubeProfile.Viewer get() = TubeProfile.context(appContext, profileId)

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
        // The kids client, named and versioned as SmartTube declares it (Constants.kt:212). Measured from this
        // machine at 11:4x: `FEkids_home` answers 200 / 130 KB here and 400 from the ordinary television
        // client, so the Kids shelf set needs its own client after all — the "merged with TV" note in their
        // sources describes the browse id, not the client.
        "TVHTML5_KIDS" to "3.20231113.03.00",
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
    private val feedCache = ConcurrentHashMap<Pair<TubeProfile.Viewer, String>, CachedFeed>()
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
     * A rung the viewer picked by hand out of the quality menu: `"480p"`, `"720p"`, `"1080p"` — or null /
     * `"auto"` for the safe Auto ladder. Consulted by every later [candidatesFor] ask, so choosing one in
     * the menu influences the next stream pick without any player surgery. The labels and their honesty
     * come from [qualityChoices], computed against the same pool and the measured [FENCE_BYTES].
     */
    var preferredQuality: String?
        get() = preferredHeight?.let { "${it}p" }
        set(value) {
            preferredHeight = value?.trim()?.lowercase()?.removeSuffix("p")?.toIntOrNull()
            Log.i(TAG, "tube-quality: manual choice now " +
                (preferredHeight?.let { "${it}p" } ?: "Auto (safe)"))
        }

    @Volatile private var preferredHeight: Int? = null

    /**
     * The honest quality menu for one video, computed from the very pool [candidatesFor] orders: Auto, plus
     * every adaptive rung taller than the self-contained copy, each labeled with what the fence says about
     * it — "fits free allowance" only when BOTH legs are whole under [FENCE_BYTES]. A viewer picks a rung by
     * assigning its id to [preferredQuality]; the next open leads with it, ladder intact behind as rescue.
     */
    fun qualityChoices(videoId: String, cachedOnly: Boolean = false): List<QualityChoice> {
        val res = if (cachedOnly) {
            cache[videoId]?.let { PlayerResult(parseFormats(it.payload, YouTubeSig.watchPlayerJs(videoId)), it.client, "") }
        } else resolvePlayer(videoId)
        val parsed = res?.answer ?: return listOf(QualityChoice("auto", "Auto (safe)", true))
        val muxedH = parsed.video.filter { it.muxedItag }.maxOfOrNull { it.height } ?: 0
        // One rung per height, the best-ranked copy at that height being the one actually played.
        val rungs = LinkedHashMap<Int, LadderRung>()
        for (s in parsed.video) {
            if (s.muxedItag || s.manifest || s.ciphered || s.drm || s.url.isBlank() || s.height <= 0) continue
            rungs.putIfAbsent(s.height, LadderRung(s.height, s.contentBytes, parsed.audioBytes))
        }
        val choices = qualityLadder(muxedH, rungs.values.toList())
        Log.i(TAG, "tube-quality: $videoId via ${res.client} fence=${FENCE_BYTES / (1024 * 1024)}MiB audio=" +
            "${parsed.audioBytes / (1024 * 1024)}MiB legs — " +
            choices.joinToString("; ") { "${it.id} ${if (it.fits) "fits" else "over"}" })
        return choices
    }

    /**
     * The copies worth trying, best first. A video-only DASH copy is paired with the best audio track
     * YouTube offered beside it so playback is not silent; a self-contained muxed copy is always kept
     * as the last entry, because one URL that carries both tracks rescues a failed adaptive pair.
     */
    fun candidatesFor(videoId: String, max: Int = 3, budgetMs: Long? = null): List<YtStream> {
        val res = resolvePlayer(videoId, budgetMs)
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
            drm = s.drm,
            via = res.client
        )

        val picked = ArrayList<YtStream>()
        // Honest ordering, learned refusal inside it, viewer's manual rung above both — see [ladderOrder].
        val ordered = ladderOrder(pool, parsed)
        for (s in ordered) {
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
        // A guard, not a mechanism: the television envelope above is why these answers carry no ad structure,
        // so anything naming a break here means Google slipped one back in and the household rule needs to be
        // re-checked. Nothing is fetched for a break either way, and nothing about it reaches the viewer.
        if (res.answer.adBreaks > 0) {
            Log.w(TAG, "tube-ads: unexpected ad payload in ${res.client} answer for $videoId " +
                "(${res.answer.adBreaks} ad field name(s) present); none of it is fetched or shown")
        } else {
            Log.i(TAG, "tube-ads: $videoId via ${res.client}: answer carried no ad structure to remove")
        }

        // Which client is on the hook for what plays, so a report can say where the copies came from.
        Log.i(TAG, "tube: $videoId — ${picked.size} copies offered via ${res.client}: " +
            picked.joinToString(", ") { "itag=${it.itag} ${it.label.ifBlank { it.kind }}" +
                if (it.drm) " licence-guarded" else "" } +
            if (picked.any { it.ciphered }) " (${picked.count { it.ciphered }} needing a signature unlock)" else "")
        return picked
    }

    /**
     * The pool in the order this build should actually try copies, honest about the measured fence:
     *
     *  - A hand-picked rung ([preferredQuality]) leads whatever the fit says — the viewer chose it after
     *    being told "may stop early", and the safe ladder stays right behind as rescue.
     *  - Auto/default keeps the **safe self-contained pick** (muxed / manifest first): an adaptive pair
     *    whose legs together weigh more than [FENCE_BYTES] dies mid-play on this network — 1080p legs are
     *    29–77 MB and no re-sign extends past the first contiguous window anchored at byte 0 — so leading
     *    one just spends the retry budget on failures before the copy that finishes ever plays.
     *  - When a taller video+audio pair does prove it fits (both legs declared, each under the fence AND
     *    their sum under it), that pair leads instead. This is the answer to "why 360p forever": 480p
     *    plays when its bytes fit; bigger rungs wait for the menu and its warning.
     *  - Once this network has refused a sound leg outright ([pairedAudioRefused]), no pair is trusted at
     *    any size, which reproduces the learned ordering the ladder had before.
     */
    private fun ladderOrder(pool: List<Stream>, parsed: Parsed): List<Stream> {
        val manual = preferredHeight
        if (manual != null) {
            val rung = pool.filter { !it.muxedItag && !it.manifest && it.height == manual && it.url.isNotBlank() }
            if (rung.isNotEmpty()) {
                Log.i(TAG, "tube-quality: viewer asked ${manual}p — leading that pair even over the free fence")
                return rung + pool.filterNot { it in rung }
            }
            Log.i(TAG, "tube-quality: viewer asked ${manual}p but this answer offers none — Auto order stands")
        }
        val safe = pool.filter { it.muxedItag || it.manifest }
        val pairs = pool.filter { !(it.muxedItag || it.manifest) }
        val muxedH = pool.filter { it.muxedItag }.maxOfOrNull { it.height } ?: 0
        // Measured 2026-11-22 (docs/design/TUBE-HD-PATH.md): the free allowance is a TIME window, not a
        // byte budget — an adaptive rung is granted roughly the first 60-76 seconds of playback and then
        // refuses every further range (403; 2 MB refused on one rung while 21.9 MB was granted on another).
        // A byte-fit test therefore proves nothing about whether a pair can be played to the end, and the
        // television showed exactly that: Auto led a 480p pair, the picture appeared, and the clip died
        // about a minute in. Auto leads with the self-contained copy until a token exists; a taller rung
        // stays one hand press away in the Quality menu, labelled with what it really does.
        val fitLimitSeconds = 70
        val measuredSeconds = parsed.durationSeconds
        val fit = if (pairedAudioRefused) null else pairs.firstOrNull {
            it.url.isNotBlank() && !it.ciphered && !it.drm && it.height > muxedH &&
                pairFitsKeylessFence(it.contentBytes, parsed.audioBytes) &&
                measuredSeconds in 1..fitLimitSeconds
        }
        return if (fit != null) {
            Log.i(TAG, "tube-quality: ${fit.height}p pair fits the ${FENCE_BYTES / (1024 * 1024)} MiB free fence " +
                "(${fit.contentBytes / (1024 * 1024)}+${parsed.audioBytes / (1024 * 1024)} MiB) — it leads; " +
                "self-contained copy kept behind as rescue")
            listOf(fit) + safe + pairs.filterNot { it === fit }
        } else {
            if (!pairedAudioRefused && pairs.any { it.contentBytes > FENCE_BYTES })
                Log.i(TAG, "tube-quality: no adaptive pair fits the ${FENCE_BYTES / (1024 * 1024)} MiB free " +
                    "fence — self-contained copy leads; bigger rungs kept behind it (the menu can force them)")
            safe + pairs
        }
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

    /**
     * Whether this session has watched Google refuse the separate sound leg of a paired copy. Learned
     * from one refused request rather than assumed: measured on this network with no account attached,
     * the picture leg of an adaptive pair is served as 206 partial content and its audio companion is
     * answered 403 every time — so the pair dies, the player rotates, and the screen spends about eight
     * seconds rediscovering a fact the first refusal already proved. Once seen, self-contained copies
     * lead the list for the rest of the session; the pair is never dropped, because a signed-in answer
     * can bring it back and the next ask says which client it came from.
     */
    @Volatile
    private var pairedAudioRefused = false

    /** Called by the player when a copy's own sound leg was refused at the HTTP layer. */
    fun notePairedAudioRefused() {
        if (pairedAudioRefused) return
        pairedAudioRefused = true
        Log.i(TAG, "tube: the separate sound leg was refused on this network; self-contained copies lead now")
    }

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

    private fun resolvePlayer(videoId: String, budgetMs: Long? = null): PlayerResult {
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
        val deadline = budgetMs?.let { android.os.SystemClock.elapsedRealtime() + it }
        for (round in 0 until 2) {
        for (attempt in 0 until CLIENTS.size) {
            val client = CLIENTS[(clientIndex + attempt) % CLIENTS.size]
            if ((round == 0) == shunned.contains(client)) continue
            val remaining = deadline?.minus(android.os.SystemClock.elapsedRealtime())
            if (remaining != null && remaining <= 0) return PlayerResult(null, "", honest)
            val timeoutMs = remaining?.div(2)?.coerceIn(1, 1500)?.toInt() ?: 15_000
            val payload = fetchPlayerResponse(id, client, timeoutMs) ?: continue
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
        if (deadline == null) YouTubeSig.fetchWatchPage(id)?.let { page ->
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

    private fun fetchPlayerResponse(videoId: String, client: String, timeoutMs: Int): String? {
        val body = JSONObject()
            .put("videoId", videoId)
            .put("context", contentContext(client, "WATCH"))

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

        val payload = postJson("player", body, client, timeoutMs) ?: return null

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
    /**
     * The whole `context` an Innertube ask carries: the client description, plus the household-level flags
     * Google reads beside it. SmartTube states that safety filtering is off at this level and lets the browse
     * id, the search filter and the age gate decide what a child is shown — the same division ScenixTube uses,
     * which is why the age gate sits in this file rather than scattered across the callers.
     */
    private fun contentContext(client: String, screen: String): JSONObject = JSONObject()
        .put("client", clientContext(client, screen))
        .put("user", JSONObject().put("enableSafetyMode", false).put("lockedSafetyMode", false))

    private fun catalogContext(client: String, viewer: TubeProfile.Viewer): JSONObject {
        val locale = TubeProfile.catalogLocale(viewer, java.util.Locale.getDefault())
        val context = contentContext(client, "")
        context.getJSONObject("client").put("hl", locale.language).put("gl", locale.country)
        return context
    }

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
        if (isTv(client)) {
            // The television envelope, copied from what a Fire-TV YouTube app actually sends. Measured here:
            // without it Google answers FE… category browses HTTP 400 and hands the app-client player its
            // ad-tagged manifest; with it the same asks answer 200 with real category shelves and a player
            // payload that carries no ad structure at all. So the envelope is not decoration — it is why an
            // advertisement never reaches this screen, and why the quality ladder opens past 360p.
            c.put("tvAppInfo", JSONObject()
                    .put("appQuality", "TV_APP_QUALITY_FULL_ANIMATION")
                    .put("zylonLeftNav", true))
                .put("webpSupport", false)
                .put("animatedWebpSupport", true)
        }
        // Google's own seed for a signed-out viewer: personalises rows without an account. Captured once from
        // the television home page and reused here, in the field Google's own TV client uses.
        val visitor = TubeVisitor.data(appContext)
        if (visitor.isNotBlank()) c.put("visitorData", visitor)
        return c
    }

    /** One anonymous JSON POST to Innertube for player, search and browse. */
    private fun postJson(endpoint: String, body: JSONObject, client: String, timeoutMs: Int = 15_000): String? = try {
        val url = URL("https://www.youtube.com/youtubei/v1/$endpoint?key=$INNERTUBE_KEY")
        val conn = url.openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.setRequestProperty("Accept-Language", "en-US,en;q=0.9")
        conn.setRequestProperty("User-Agent", userAgentFor(client))
        if (isTv(client)) {
            conn.setRequestProperty("Referer",
                if (client == "TVHTML5_KIDS") TV_REFERER_KIDS else TV_REFERER)
        }
        val visitor = TubeVisitor.data(appContext)
        if (visitor.isNotBlank()) conn.setRequestProperty("X-Goog-Visitor-Id", visitor)
        conn.connectTimeout = timeoutMs
        conn.readTimeout = timeoutMs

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
    /** True for the television families, which all share one envelope. */
    private fun isTv(client: String): Boolean =
        client == "TVHTML5" || client == "TV_EMBEDDED" || client == "TVHTML5_KIDS"

    /** The page a television client says it is coming from. */
    private val TV_REFERER = "https://www.youtube.com/tv"

    /**
     * The largest separate soundtrack a signed-out client can actually fetch on this network, in bytes. Not a
     * guess and not a tuning knob: Google's CDN serves a picture leg at any offset in any window, but serves a
     * sound leg only inside its first megabyte — `bytes=0-524287`, `bytes=0-1048575` and `bytes=524288-1048575`
     * all answer 206, while every window starting at or past 1 MiB answers 403, on two different clips and under
     * three different user agents. Everything a signed-out client is served of a soundtrack is therefore its
     * first megabyte, so a track declared larger than this cannot be played to the end as a pair — it stalls
     * about fifty seconds in, which on the sofa looks like the player having chosen the wrong copy.
     */
    private val KEYLESS_AUDIO_BYTES = 1_048_576L

    /** …and the kids page for the kids client, which is where SmartTube says that client lives (Constants.kt:212). */
    private val TV_REFERER_KIDS = "https://www.youtube.com/tv/kids"

    private fun userAgentFor(client: String): String = when (client) {
        "ANDROID", "ANDROID_TESTSUITE" -> "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip"
        "ANDROID_VR" -> "com.google.android.youtube/1.56.04 (Linux; U; Android 14) gzip"
        "IOS" -> "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 17_4 like Mac OS X) gzip"
        "TVHTML5", "TV_EMBEDDED", "TVHTML5_KIDS" -> FIRE_TV_USER_AGENT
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
        /** What the answer says the chosen soundtrack weighs, so the ranking can tell a pair it can feed from
         *  a pair it merely was offered. */
        var audioBytes = 0L
        var status = ""
        var reason = ""
        // Counted from the payload below and reported at the end of this parse, so the scope that prints it is
        // the same one that found it — ad structure is a fact about the answer, not about one branch of it.
        var adBreaks = 0
        // The clip's own length, straight from the answer. Auto needs it: the free allowance is a window of
        // PLAYBACK time, so a two-minute clip can be played through by an adaptive pair while a
        // nineteen-minute one cannot, and only the length can tell the two apart before the press.
        val lengthSeconds = try {
            JSONObject(payload).optJSONObject("videoDetails")?.optInt("lengthSeconds", 0) ?: 0
        } catch (t: Throwable) { 0 }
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
            // Counted before anything else, because the honest claim about ads is a count of what Google
            // asked for and what this client therefore declined to fetch.
            adBreaks = TubeAds.markers(payload)
            val streaming = root.optJSONObject("streamingData")
                ?: return Parsed(emptyList(), "", status, reason, adBreaks)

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
                        audioBytes = f.optLong("contentLength", 0L)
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
                        contentBytes = f.optLong("contentLength", 0L),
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
                        contentBytes = f.optLong("contentLength", 0L),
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
        /* Whether that soundtrack can be carried for the whole clip by a client with no account attached.
         * Measured from this house against Google's CDN on both legs of one signed answer: a picture leg is
         * served at any offset in any window (1 MiB at the start, 1 MiB at offset 1 MiB, and 8 MiB / 32 MiB
         * windows all answer 206), while a separate sound leg is served only inside its first megabyte —
         * 0-524287, 0-1048575 and 524288-1048575 answer 206, every window starting at or past 1 MiB answers
         * 403. So a declared soundtrack bigger than that ceiling is not a choice the viewer can make: the
         * picture runs about fifty seconds before the sound runs out, and the player then rotates to the
         * self-contained copy anyway. An answer that declares no size is given the benefit of the doubt. */
        val sustained = !companion || audioBytes == 0L || audioBytes <= KEYLESS_AUDIO_BYTES
        if (companion && !sustained) {
            Log.i(TAG, "tube: this answer offers a separate soundtrack of $audioBytes B, but a signed-out " +
                "client is only served the first ${KEYLESS_AUDIO_BYTES / 1024} KiB of one — the copies that " +
                "carry their own sound lead instead of stalling halfway through")
        }
        video.sortByDescending { rank(it, companion, sustained) }
        if (companion && video.any { it.hasAudio } && video.firstOrNull()?.hasAudio != true) {
            Log.i(TAG, "tube: a copy that carries its own sound is available; the silent-adaptive tier " +
                "stays ahead of it only because a matching audio track came with the answer")
        }
        if (!companion && video.any { it.muxedItag }) {
            Log.i(TAG, "tube: no separate audio track in this answer, so the copies that carry their own " +
                "sound lead the queue")
        }
        return Parsed(video, audioUrl, status, reason, adBreaks, audioBytes, lengthSeconds)
    }

    private data class Stream(
        val url: String,
        val codec: String,
        val height: Int,
        val fps: Int,
        val bitrate: Long,
        /** Whole-file bytes this leg declares (`contentLength`), 0 when the answer says nothing — the
         *  measured fence fit test ([pairFitsKeylessFence]) reads this for the video leg. */
        val contentBytes: Long = 0,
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
        /** How many ad-structure field names this answer carries; zero is the expected, envelope-grown value. */
        val adBreaks: Int = 0,
        /** Bytes the answer declares for its separate soundtrack, so ranking can tell a pair it can feed from
         *  a pair it was only offered. Zero means the answer said nothing about size. */
        val audioBytes: Long = 0,
        /** The clip's length in seconds when this answer stated it; 0 when it did not. */
        val durationSeconds: Int = 0,
    )

    /**
     * Reliability decides the tier, then codec family, then picture size. An unciphered HLS master
     * is one URL that carries audio and adapts by itself, so it leads; a ciphered copy sits below
     * every clean one because it needs player JavaScript to become playable at all; muxed itag 18/22
     * is penultimate, above only a ciphered muxed copy. The quality bonus stays small (height/10) so
     * a bigger number can never outvote a tier.
     */
    /** [audioCompanion] = this answer also carries a separate audio track to merge with a silent picture.
     *  [audioSustained] = that track is small enough for a signed-out client to fetch in full. */
    private fun rank(s: Stream, audioCompanion: Boolean = true, audioSustained: Boolean = true): Double =
        TubeCopyRank.score(
            hasAudio = s.hasAudio,
            ciphered = s.ciphered,
            muxedItag = s.muxedItag,
            manifest = s.manifest,
            licenceGuarded = s.drm,
            codecScore = codecRank(s.codec),
            height = s.height,
            fps = s.fps,
            bitrate = s.bitrate,
            ceiling = capHeight(),
            audioCompanion = audioCompanion,
            audioSustained = audioSustained,
        )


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

    /** True for the two bands that are children: preschool and 7-12. */
    private val childBand: Boolean
        get() = gate.band == TubeProfile.Band.PRESCHOOL || gate.band == TubeProfile.Band.CHILD

    private fun clientName(): String = CLIENTS[clientIndex % CLIENTS.size]

    // ---- content: search + feed (keyless) ------------------------------------------------------

    /** A category row: browseIds worth trying first, and the query that always answers. */
    /**
     * A category row: browse ids worth trying first, an optional `params` token per index (the section id
     * alone is not always the section — see the kids census on [FEEDS]), and the query that always answers.
     */
    private data class FeedSpec(
        val browseIds: List<String>,
        val query: String,
        val params: List<String> = emptyList(),
    )

    /*
     * Measured from this network, keyless, with the client versions above: every "FE…" explorer feed id —
     * FEtrending, FEmusic, FEgaming, FEnotifications, FElive, FEsports, FEmovies — is answered
     * HTTP 400 "Request contains an invalid argument" by TVHTML5, WEB and MWEB alike, so they are not
     * asked for at all any more. Channel browse ids do answer: the Music channel gives 7 cards on TVHTML5
     * and 48 on WEB, Gaming 70 on either. A category with no browse id worth a call goes straight to
     * search, which measured 27-120 distinct video ids per query across these six categories.
     */
    private val FEEDS = mapOf(
        // Which of these ids actually answer was measured on the set (lead, 11:17, p19 build), and the answer
        // is per-id and per-client rather than a matter of the envelope: every `FEtopics_*` id answers 200 with
        // real shelves on TVHTML5 and 400 on WEB/MWEB, while `FEtrending` and `FEkids_home` are refused by every
        // client. So each section leads with the one browse id known to answer, keeps a curated channel id as
        // the floor where one exists, and falls back to a search for the sections with no live browse id left.
        "trending" to FeedSpec(emptyList(), "trending this week"),
        "music" to FeedSpec(listOf("FEtopics_music", "UC-9-kyTW8ZkZNDHQJ6FgpwQ"), "music videos"),
        "gaming" to FeedSpec(listOf("FEtopics_gaming", "UCOpNcN46UbXVtpKMrmU4Abg"), "gaming"),
        "news" to FeedSpec(listOf("FEtopics_news"), "news today"),
        "live" to FeedSpec(listOf("FEtopics_live"), "live"),
        "movies" to FeedSpec(listOf("FEtopics_movies"), "movie trailer"),
        "sports" to FeedSpec(listOf("FEtopics_sports"), "sports highlights"),
        "podcasts" to FeedSpec(listOf("FEtopics_podcasts"), "podcast episodes"),
        // A child's shelf set is a browse id rather than a curated channel — but it belongs to its own client:
        // `FEkids_home` answers 200 with 14 compact-video cards on TVHTML5_KIDS and 400 on the ordinary
        // television client (measured twice, on the set and from this machine). feed() picks the client per id.
        //
        // KIDS SECTION CENSUS, measured 2026-11-21 by keyless desktop curl probes replaying exactly the
        // envelope feed() sends (TVHTML5_KIDS/3.20231113.03.00 + Fire-TV UA + /tv/kids referer + public
        // Innertube key, fresh sessions) and counting distinct gated videoIds through TubeParse.cardKeys +
        // this band's gate. Params are the category chips the home payload itself carries as
        // `anchoredSectionRenderer`s (SHOWS/MUSIC/LEARNING/EXPLORE):
        //   section          params        parsed → kept CHILD(30m) → kept PRESCHOOL(12m)
        //   Kids home        (none)            15  →  9  ✓            →  6
        //   Shows            kgQCCAI%3D        15  → 10  ✓            →  6
        //   Music            kgQCCAM%3D        17  → 16  ✓ (rerun 16) → 14
        //   Learning         kgQCCAQ%3D        16  → 14  ✓            →  8
        //   Explore          kgQCCAU%3D        11  →  6  ✓ (rerun 7)  →  5  ✗ under the line
        // Music, Learning and Shows clear six kept cards with room on BOTH child bands; Explore sits at the
        // line for CHILD and under it for PRESCHOOL, so it joins only the CHILD rail list. These are the
        // four extra section fetches added for the kids home screen; every one answers only on
        // TVHTML5_KIDS, which feed()'s per-id client pick already routes.
        "kids" to FeedSpec(listOf("FEkids_home"), "for kids"),
        "kids_shows" to FeedSpec(listOf("FEkids_home"), "kids shows", listOf("kgQCCAI%3D")),
        "kids_music" to FeedSpec(listOf("FEkids_home"), "kids songs", listOf("kgQCCAM%3D")),
        "kids_learning" to FeedSpec(listOf("FEkids_home"), "kids learning", listOf("kgQCCAQ%3D")),
        "kids_explore" to FeedSpec(listOf("FEkids_home"), "kids explore", listOf("kgQCCAU%3D"))
    )

    /** The category names the browse screen may ask for, in the order its chips show them. */
    /**
     * The content-type half of the age gate. Google gives a browse card no rating field at all — SmartTube
     * parses none either — so what can honestly be judged from a card is how long it is and whether it is
     * live. A preschool band therefore loses the two-hour streams and the live marathons, a child band loses
     * the feature-length ones, and everything else stays, because pretending to know more than the payload
     * says would be a lie told in a user's face.
     */
    /** A card's live badge, read as a whole word out of its meta line rather than as a substring of a title. */
    private val LIVE_BADGE = Regex("\\bLIVE\\b", RegexOption.IGNORE_CASE)

    /** Parse any Innertube content payload into cards, then apply this viewer's gate to what was found. */
    private fun parseCards(
        payload: String,
        limit: Int,
        what: String = "feed",
        gated: Boolean = true,
    ): List<YtCard> {
        var dropped = 0
        val band = gate.band
        val cards = TubeParse.cards(payload, limit) { card ->
            val allowed = !gated || allowedCard(card, band)
            if (!allowed) dropped++
            allowed
        }
        if (dropped > 0) Log.i(TAG, "tube-gate: $what filtered $dropped upload(s) for ${gate.describe()}")
        return cards
    }

    private fun allowedCard(card: YtCard, band: TubeProfile.Band): Boolean {
        val capMinutes = when (band) {
            TubeProfile.Band.PRESCHOOL -> 12
            TubeProfile.Band.CHILD -> 30
            else -> return true
        }
        if (LIVE_BADGE.containsMatchIn(card.meta)) return false
        val seconds = durationSecondsOf(card.duration.ifBlank { card.meta })
        return seconds == null || seconds <= capMinutes * 60
    }

    /** The `1:02:15` / `4:12` stamp a card's meta line carries, in seconds; null when the payload says none. */
    private fun durationSecondsOf(meta: String): Int? {
        val match = Regex("""\b(\d{1,2}:)?\d{1,2}:\d{2}\b""").find(meta) ?: return null
        var total = 0
        for (part in match.value.split(":")) total = total * 60 + (part.toIntOrNull() ?: return null)
        return total
    }

    fun feedCategories(): List<String> = TubeTopics.discovery(gate.band).map { it.key }

    // ---- content: YouTube's own rows (the catalogue) ------------------------------------------
    //
    // The owner's complaint, 2026-11-22: "content bhi bahut limited aur fixed hai... location based rows
    // nahi banti jaise youtube/smarttube/netflix". The page drew `feedCategories()` — a hardcoded list of
    // five names we chose — so no matter what YouTube knew about this household, the page could only ever
    // show our five words. This catalogue asks YouTube for its own home/browse answers and hands back the
    // ROWS THEY CONTAIN, each with the title YouTube itself put on it.
    //
    // What answers keyless was measured from this machine on 2026-11-22 (all keyless, no account, public
    // Innertube key, the same per-client envelope this file already sends):
    //
    //   surface                                   rows  cards/row   what the titles look like
    //   ANDROID_VR  /browse FEwhat_to_watch          5   11–24      "Recommended", "Recently uploaded",
    //                                                                "<topic> and more" — changes with gl
    //   ANDROID_VR  /browse FEstorefront             2    7–16      "Top selling", "Primetime channels"
    //   TVHTML5     /browse FEtopics_music           4    5–7       "Top 20 music videos in your region",
    //                                                                "Top charts", "New releases"
    //   TVHTML5     /browse FEtopics_gaming          4    12–24     "Trending videos", "Top live games"
    //   TVHTML5     /browse FEtopics_news            4    5         "Live now: News", "Top news",
    //                                                                "National news", "World news"
    //   TVHTML5     /browse FEtopics_sports          4    4–5       "Highlights", "Trending", "Top Stories"
    //   TVHTML5     /browse FEtopics_live            4    5         "Live Now", "Recent Live Streams", …
    //   TVHTML5     /browse FEtopics_movies          2    5         "Top selling", "Primetime channels"
    //   TVHTML5     /browse FEtopics_podcasts        4    4–5       "Popular episodes", "Public speaking", …
    //
    // The signed-out TV/Android/WEB HOME answers tell the truth about the other half: they carry a
    // `feedNudgeRenderer` — "Sign in to see the latest videos tailored to your interests" — and zero video
    // ids, so YouTube's personalised home feed does not exist without an account and this build must not
    // pretend it does. The rows above are what YouTube itself publishes signed-out, and they are
    // location/personalisation aware in content: the same ask answered "From the Athletes" for gl=GB,
    // "National news" vs "Top news" order flipped by gl, and the VR feed answered "Action-adventure games"
    // for gl=IN, "Cooking shows and more" for gl=GB, "Indian cuisine and more" for gl=JP.
    //
    // KIDS FENCE, ABSOLUTE. A child or preschool profile asks exactly one client — TVHTML5_KIDS on the kids
    // browse id — and nothing else in this catalogue may run for that band: the general YouTube surfaces
    // above are how "Grand Theft Auto trailers in a child's up-next" happened, and the fence is a branch,
    // not a filter over a grown answer. The kids rows are the answer's own anchors: "Shows", "Music",
    // "Learning", "Explore" (home carries every anchor but only fills Shows; each category's own `params`
    // token carries its fuller list, so a title's row is the union of the two).

    /** One browse answer worth asking. [kidsOnly] is what keeps the general surfaces out of a child's hands. */
    private data class CatalogSurface(
        val client: String,
        val browseId: String,
        val params: String = "",
        val kidsOnly: Boolean = false,
        val topic: String = TubeTopics.HOME,
    )

    /**
     * The general surfaces, in the order their rows are worth showing. VR first because its first row is the
     * deepest one that answers keyless ("Recommended", 24 cards measured) and it is the closest thing to a
     * home feed YouTube still publishes signed out; the topic pages follow with the region-aware named rows.
     */
    private val GROWN_SURFACES = listOf(
        CatalogSurface("ANDROID_VR", "FEwhat_to_watch"),
        CatalogSurface("TVHTML5", "FEtopics_music", topic = "music"),
        CatalogSurface("TVHTML5", "FEtopics_gaming", topic = "gaming"),
        CatalogSurface("TVHTML5", "FEtopics_news", topic = "news"),
        CatalogSurface("TVHTML5", "FEtopics_sports", topic = "sports"),
        CatalogSurface("TVHTML5", "FEtopics_live", topic = "live"),
        CatalogSurface("TVHTML5", "FEtopics_movies", topic = "movies"),
        CatalogSurface("TVHTML5", "FEtopics_podcasts", topic = "podcasts"),
        CatalogSurface("ANDROID_VR", "FEstorefront", topic = "movies"),
    )

    /**
     * A child's entire catalogue: the kids client, the kids browse id, and the four category tokens that
     * answer the anchors' fuller lists. Every one of these carries a title of its own ("Shows", "Music",
     * "Learning", "Explore"), so a child's rows are YouTube's own names too — never the old "Kids_music"
     * debug key.
     */
    private val KIDS_SURFACES = listOf(
        CatalogSurface("TVHTML5_KIDS", "FEkids_home", "", true),
        CatalogSurface("TVHTML5_KIDS", "FEkids_home", "kgQCCAI%3D", true, "kids_shows"),
        CatalogSurface("TVHTML5_KIDS", "FEkids_home", "kgQCCAM%3D", true, "kids_music"),
        CatalogSurface("TVHTML5_KIDS", "FEkids_home", "kgQCCAQ%3D", true, "kids_learning"),
        CatalogSurface("TVHTML5_KIDS", "FEkids_home", "kgQCCAU%3D", true, "kids_explore"),
    )

    /** Cards one row of a browse answer may yield; the deepest measured row carries 24. */
    private val CATALOG_ROW_LIMIT = 24

    /**
     * Rows below this many cards are not drawn: a shelf holding one tile reads as a broken row, and the
     * census above shows YouTube's own rows bottom out at four.
     */
    private val catalogRowFloor = 2

    private data class CachedCatalog(val rows: List<YtFeedSpec>, val fetchedAt: Long)

    /** The viewer includes both the profile and backend, plus its current audience and language. */
    private val catalogCache = ConcurrentHashMap<TubeProfile.Viewer, CachedCatalog>()

    /**
     * YouTube's own rows for whoever is watching, in YouTube's order, with YouTube's titles.
     *
     * This is the call a page should make instead of `feedCategories()` when it wants the real catalogue:
     *
     *     val rows = tube.feedCatalog()          // worker thread: it is network-backed, then cached
     *     rows.forEach { spec ->                 // spec.key = stable rail key, spec.title = YouTube's title
     *         rail(spec.key, spec.title).cards(spec.cards)
     *     }
     *
     * Every row is already gated for this profile and de-duplicated by video id and normalised title; a
     * child profile's answer contains only kids-client rows. Cached for [feedTtlMs] per band, so a page
     * rebuild is free. The row list is returned whole (not per-row) because the titles only exist after the
     * answer has been read — an incremental API would have to invent them first.
     */
    fun feedCatalog(): List<YtFeedSpec> {
        val cacheKey = gate
        catalogCache[cacheKey]?.let { cached ->
            if (System.currentTimeMillis() - cached.fetchedAt < feedTtlMs) return cached.rows
        }
        val topics = TubeTopics.discovery(cacheKey.band).map { it.key }.toSet()
        val rows = if (TubeLibrary.needsKidsCatalog(cacheKey.band)) {
            kidsCatalog(topics, cacheKey)
        } else {
            grownCatalog(topics, cacheKey)
        }
        if (cacheKey != gate) return emptyList()
        if (rows.isNotEmpty()) catalogCache[cacheKey] = CachedCatalog(rows, System.currentTimeMillis())
        Log.i(TAG, "tube-catalog: profile ${gate.describe()} — ${rows.size} row(s), " +
            "${rows.sumOf { it.cards.size }} card(s); " +
            rows.joinToString(" | ") { "\"${it.title}\"=${it.cards.size}" })
        return rows
    }

    /** The rows YouTube's own answers carry for a grown-up viewer, in the order the surfaces are asked. */
    private fun grownCatalog(topics: Set<String>, viewer: TubeProfile.Viewer): List<YtFeedSpec> {
        val rows = ArrayList<YtFeedSpec>()
        for (surface in GROWN_SURFACES) {
            if (surface.topic != TubeTopics.HOME && surface.topic !in topics) continue
            val payload = fetchBrowse(surface, viewer) ?: continue
            val sections = TubeParse.sections(payload, CATALOG_ROW_LIMIT)
            for ((index, section) in sections.withIndex()) {
                val title = section.title.trim()
                if (title.isBlank()) continue
                // De-duplication is per ROW (TubeParse.sections does it): a row is exactly what YouTube put
                // in it, and YouTube itself repeats a clip across two rows. Collapsing repeats across rows
                // instead made later rows slivers ("Live Now" went 5 → 2), which is the "content limited"
                // reading this change exists to remove.
                val cards = section.cards
                if (cards.isEmpty()) continue
                // The same row can be published by more than one surface ("Top selling" answers both from
                // the TV movies page and the storefront, "Recommended" from the live page too). One page,
                // one row of that name: the later cards join the row already standing rather than heading
                // a duplicate shelf.
                val existing = rows.indexOfFirst {
                    it.topic == surface.topic && TubeParse.normalisedTitle(it.title) == TubeParse.normalisedTitle(title)
                }
                if (existing >= 0) {
                    val standing = rows[existing]
                    rows[existing] = standing.copy(
                        cards = TubeParse.mergeCards(standing.cards + cards, CATALOG_ROW_LIMIT),
                    )
                } else {
                    rows += YtFeedSpec(
                        key = catalogKey(title, rows),
                        title = title,
                        cards = cards,
                        via = "browse · ${surface.client} ${surface.browseId} · row ${index + 1}",
                        style = "poster",
                        topic = surface.topic,
                    )
                }
            }
            Log.i(TAG, "tube-catalog: ${surface.client} ${surface.browseId} answered " +
                "${sections.size} titled row(s)")
        }
        return rows.filter { it.cards.size >= catalogRowFloor }
    }

    /**
     * A child's rows, and the fence that makes them safe: only [KIDS_SURFACES] run here, so no branch of
     * this method can ask a general YouTube surface. The home answer carries every anchor but fills only
     * some of them; each anchor's own `params` token carries that category's fuller list, so a title's row
     * is the union of what the kids client said under that title — same title, same YouTube row, deeper.
     */
    private fun kidsCatalog(topics: Set<String>, viewer: TubeProfile.Viewer): List<YtFeedSpec> {
        val byTitle = LinkedHashMap<Pair<String, String>, MutableList<YtCard>>()
        val viaByTitle = HashMap<Pair<String, String>, String>()
        var answered = 0
        for (surface in KIDS_SURFACES) {
            if (surface.topic != TubeTopics.HOME && surface.topic !in topics) continue
            // Belt and braces on the absolute rule: this list may only ever name the kids client.
            if (surface.client != "TVHTML5_KIDS" || !surface.kidsOnly) {
                Log.w(TAG, "tube-gate: refusing a non-kids catalogue surface ${surface.client} " +
                    "for profile ${gate.describe()}")
                continue
            }
            val payload = fetchBrowse(surface, viewer) ?: continue
            answered++
            for (section in TubeParse.sections(payload, CATALOG_ROW_LIMIT) { allowedCard(it, viewer.band) }) {
                val title = section.title.trim()
                if (title.isBlank()) continue
                val key = surface.topic to title
                val bucket = byTitle.getOrPut(key) { ArrayList() }
                bucket.addAll(section.cards)
                if (section.cards.isNotEmpty()) {
                    viaByTitle[key] = "browse · TVHTML5_KIDS ${surface.browseId}" +
                        if (surface.params.isBlank()) "" else " · section ${surface.params}"
                }
            }
        }
        Log.i(TAG, "tube-gate: profile ${gate.describe()} — catalogue asked ${KIDS_SURFACES.size} " +
            "kids-client surface(s), $answered answered; only kids-safe rows exist on this page")
        val rows = mutableListOf<YtFeedSpec>()
        for ((key, uploads) in byTitle) {
            val (topic, title) = key
            val cards = TubeParse.mergeCards(uploads, CATALOG_ROW_LIMIT)
            if (cards.size < catalogRowFloor) continue
            rows += YtFeedSpec(
                key = catalogKey("$topic-$title", rows),
                title = title,
                cards = cards,
                via = viaByTitle[key] ?: "browse · TVHTML5_KIDS FEkids_home",
                // Every row is a poster row in this app's grammar; the pack's tokens decide the pixels.
                style = "poster",
                topic = topic,
            )
        }
        return rows
    }

    /** One browse ask for a catalogue surface; null when that client refused it this session. */
    private fun fetchBrowse(surface: CatalogSurface, viewer: TubeProfile.Viewer): String? {
        val body = JSONObject()
            .put("context", catalogContext(surface.client, viewer))
            .put("browseId", surface.browseId)
        if (surface.params.isNotBlank()) body.put("params", surface.params)
        val deadKey = "${surface.client}|${surface.browseId}|${surface.params}"
        if (browseDeadIds.contains(deadKey)) return null
        val payload = postJson("browse", body, surface.client)
        if (payload == null) {
            browseDeadIds.add(deadKey)
            Log.i(TAG, "tube: catalogue surface $deadKey answered nothing — not asked again this session")
        }
        return payload
    }

    /**
     * A rail key for one row, derived from YouTube's own title so it is stable across refreshes (the page's
     * cache and focus order survive a catalogue re-fetch) and readable in a log line.
     */
    private fun catalogKey(title: String, existing: List<YtFeedSpec>): String {
        val base = "yt_" + title.lowercase()
            .replace(Regex("[^\\p{L}\\p{M}\\p{N}]+"), "_")
            .trim('_')
            .take(48)
            .ifBlank { "row" }
        if (existing.none { it.key == base }) return base
        var n = 2
        while (existing.any { it.key == "$base-$n" }) n++
        return "$base-$n"
    }

    /**
     * Keyless Innertube search. Returns up to [limit] cards; empty only when every client failed or
     * answered without a single playable-looking renderer.
     */
    fun search(query: String, limit: Int = 24): List<YtCard> {
        val q = query.trim()
        if (q.isEmpty()) return emptyList()
        val viewer = gate
        val params = TubeProfile.searchParams(viewer.band)
        // One line per search: the band decided the filter and the request carried it (or the band
        // decided there is none). This is the on-device proof of the kids gate — a child's search
        // shows the video-type token here and an adult's shows none, whatever the results grid
        // later looks like on screen.
        val child = TubeLibrary.needsKidsCatalog(viewer.band)
        Log.i(TAG, "tube-search: profile ${viewer.describe()} params=${params ?: "none"}")
        for (client in if (child) listOf("TVHTML5_KIDS") else CONTENT_CLIENTS) {
            val body = JSONObject()
                .put("context", catalogContext(client, viewer))
                .put("query", q)
            // Video-type search for a child's band, sent as Innertube's `params`. The token and the bands it
            // applies to are [TubeProfile.searchParams]'s decision, not a network detail: a client that ignores
            // the field answers unfiltered rather than failing, so this can only ever narrow what comes back.
            params?.let { body.put("params", it) }
            val payload = postJson("search", body, client) ?: continue
            val cards = parseCards(payload, limit, "search")
            if (viewer != gate) return emptyList()
            if (cards.isNotEmpty()) return cards
        }
        if (child && viewer == gate) {
            val terms = q.lowercase().split(Regex("\\s+")).filter(String::isNotBlank)
            val known = feedCatalog().flatMap { it.cards }.filter { card ->
                val text = "${card.title} ${card.meta}".lowercase()
                terms.all(text::contains)
            }
            return if (viewer == gate) TubeParse.mergeCards(known, limit) else emptyList()
        }
        return emptyList()
    }

    /** A row the catalogue has already read, by rail key; null when this band's catalogue does not hold it. */
    private fun catalogRowsMatching(key: String): YtFeedSpec? {
        val k = key.trim()
        if (k.isEmpty()) return null
        return catalogCache[gate]?.rows?.firstOrNull { it.key == k || it.key == k.lowercase() }
    }

    /**
     * Keyless home feed for a category. `/browse` is tried first and remembered dead after one full
     * round of failures; the search fallback is what guarantees the screen never opens empty just
     * because YouTube's browse endpoint rejected a keyless client.
     */
    fun feed(category: String, retryRejectedBrowse: Boolean = false): YtFeed {
        val cat = category.trim().lowercase()
        val viewer = gate
        // A catalogue row: the page may paint from a row it asked for and re-ask for it by key later (a
        // rebuild, a refocus). The row is already in this band's cache, so this costs no network.
        catalogRowsMatching(category)?.let { return YtFeed(it.cards, it.via.ifBlank { "browse · ${it.title}" }, "") }
        val spec = FEEDS[cat]?.takeIf { cat in feedCategories() || !childBand && cat == "trending" }
            ?: return YtFeed(error = "This section is unavailable for this profile.")
        val key = cat

        feedCache[viewer to key]?.let { if (System.currentTimeMillis() - it.fetchedAt < feedTtlMs) return it.answer }

        var note = ""
        // Browse first where a browse id is known to answer, because a curated channel shelf is what a
        // section of a home page should be; search is the floor under it, not the default.
        var richest: YtFeed? = null
        val triedKeys = ArrayList<String>()
        for ((i, id) in spec.browseIds.withIndex()) {
            // The kids home carries four distinct sections under one browse id; only the `params` token
            // separates them (census in the FEEDS doc), so "dead" is a fact about the id+params pair,
            // never about the id alone.
            val prm = spec.params.getOrNull(i)?.takeIf { it.isNotBlank() }
            val deadKey = if (prm == null) id else "$id|$prm"
            triedKeys.add(deadKey)
            if (!retryRejectedBrowse && browseDeadIds.contains(deadKey)) continue
            /* Cheap-first, but with a quality floor — both halves measured on this TV. TVHTML5
             * answers a channel browse in 0.4 s / 140 KB yet thin (Music: 7 cards), while WEB costs
             * 3.9 MB for 24 and Gaming fills the cap from TVHTML5 alone. A seven-card shelf
             * reads as broken on a big screen, so a thin first answer is worth exactly one more
             * fetch; after that the richer of the two wins and no further clients are paid for. */
            var best: YtFeed? = null
            var thinRetries = 1
            // A category shelf is a television-client object: measured on the set, `FEtopics_*` answers 200 on
            // TVHTML5 and 400 on WEB and MWEB, so rotating those clients after a thin answer buys nothing but a
            // slower chip. Channel ids keep the rotation, because those do answer on more than one client.
            // Which client answers an id is measured, not guessed. On the set and again from this machine at
            // 11:4x: every `FEtopics_*` shelf answers 200 on TVHTML5 and 400 on WEB/MWEB, while `FEkids_home`
            // answers 200 / 130 KB only on the kids client (14 compactVideoRenderer cards) and 400 on TVHTML5.
            val clients = when {
                id == "FEkids_home" -> listOf("TVHTML5_KIDS")
                id.startsWith("FE") -> listOf("TVHTML5")
                else -> CONTENT_CLIENTS
            }
            for (client in clients) {
                val body = JSONObject()
                    .put("context", catalogContext(client, viewer))
                    .put("browseId", id)
                // The section selector, when the id alone names several sections (kids home). Sent as
                // Innertube's `params`, same percent-encoded spelling the kids search filter already
                // uses on-device; a client that ignores it answers the whole home rather than failing.
                prm?.let { body.put("params", it) }
                val payload = postJson("browse", body, client) ?: continue
                val cards = parseCards(payload, 24, "section $deadKey")
                if (cards.isEmpty()) continue
                val answer = YtFeed(cards, "browse · $deadKey", "")
                val previous = best
                if (previous == null || answer.cards.size > previous.cards.size) best = answer
                val fuller = best
                if (fuller != null && fuller.cards.size >= feedFloor) break
                // Below the floor: buy exactly one more client, then stop and keep the richest.
                if (thinRetries-- <= 0) break
            }
            val filled = best
            if (filled == null) {
                // Nothing from any client for this id+params pair: stop paying for it here, and say so once.
                browseDeadIds.add(deadKey)
                Log.i(TAG, "tube: browse $deadKey answered no cards keyless — not asked again this session")
                continue
            }
            browseDeadIds.remove(deadKey)
            val before = richest
            if (before == null || filled.cards.size > before.cards.size) richest = filled
            if (filled.cards.size >= feedFloor) {
                if (viewer != gate) return YtFeed()
                feedCache[viewer to cat] = CachedFeed(filled, System.currentTimeMillis())
                return filled
            }
        }
        richest?.let {
            if (viewer != gate) return YtFeed()
            feedCache[viewer to cat] = CachedFeed(it, System.currentTimeMillis())
            return it
        }
        if (triedKeys.isNotEmpty() && browseDeadIds.containsAll(triedKeys)) note = "browse rejected"

        val cards = if (childBand) emptyList() else search(spec.query, 24)
        val answer = when {
            cards.isNotEmpty() -> YtFeed(cards, "search · ${spec.query}", note)
            else -> YtFeed(
                emptyList(), "search · ${spec.query}",
                "YouTube is not answering this TV right now. Check the network and press OK to retry."
            )
        }
        if (viewer != gate) return YtFeed()
        if (answer.cards.isNotEmpty()) {
            feedCache[viewer to cat] = CachedFeed(answer, System.currentTimeMillis())
        }
        return answer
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
    /**
     * The runtime exactly as this answer spelled it ("12:34" / "1:02:15"), or "" when it stated none.
     * Fed from [TubeParse.cardDuration] at parse time and from a saved entry's measured length in
     * [TubeEntry.asCard]; kept apart from [meta] so a tile never has to regex its own byline back open.
     * Defaulted so every pre-existing four-argument call site keeps compiling untouched.
     */
    val duration: String = "",
    val alternateVideoIds: List<String> = emptyList(),
) {
    /**
     * The address this card should actually paint.
     *
     * Six Continue tiles came up as empty dark plates on p27, and the app named the cause itself: six lines
     * reading `poster: ? — this card carried no picture address at all`. Those entries are rebuilt from ids
     * this television kept, and a saved id carries no poster URL — but every valid video id does have artwork
     * on YouTube's public thumbnail host, which is the very host the rails already load from. Deriving it costs
     * no extra request beyond the download the tile was going to make anyway, so an empty plate becomes a real
     * poster instead of a hole in the shelf.
     */
    fun artwork(): String = thumb.ifBlank {
        if (videoId.matches(Regex("^[A-Za-z0-9_-]{11}$"))) "https://i.ytimg.com/vi/$videoId/hqdefault.jpg" else ""
    }
}

/** A feed answer: the cards, where they came from, and an honest reason when there are none. */
data class YtFeed(
    val cards: List<YtCard> = emptyList(),
    val via: String = "",
    val error: String = "",
)

/**
 * One of YouTube's own rows, as the page should draw it — a rail key, YouTube's title, and the cards it
 * put in that row.
 *
 * This is the answer to "location based rows nahi banti jaise youtube/smarttube/netflix": the title is the
 * answer's own string ("Top news", "Top 20 music videos in your region", "Recommended", a child's "Shows"),
 * never a name this build invented, and the cards are exactly the ones under it. Get the list from
 * [YouTubeTubePlugin.feedCatalog]; pass [cards] through [TubeRows.itemOf] and the household's tile draws the
 * same byline and runtime it draws for hub rows. [style] is a hint only — a pack's theme tokens decide the
 * geometry, so no tile size belongs here.
 */
data class YtFeedSpec(
    /** Stable rail key derived from YouTube's own title, safe as a cache/focus key. */
    val key: String,
    /** YouTube's own row title, verbatim — the heading a viewer reads. */
    val title: String,
    /** The row's cards, already gated for this profile and de-duplicated by video id and normalised title. */
    val cards: List<YtCard> = emptyList(),
    /** Where this row came from, for log lines ("browse · TVHTML5 FEtopics_news · row 2"). */
    val via: String = "",
    /** Row-style hint for the pack ("poster" / "kids"); the theme's tokens decide every pixel. */
    val style: String = "poster",
    val topic: String = TubeTopics.HOME,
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
    /** Which Innertube client answered with this copy, so an ad or wire log can name its source. */
    val via: String = "",
)

/**
 * One rung the quality menu may show for one video — honest about the free byte-fence before anyone
 * presses it. Computed by [qualityChoices] from the same pool the player walks; feed [id] back to
 * [YouTubeTubePlugin.preferredQuality] to make the next open lead with it.
 */
data class QualityChoice(
    /** "auto", or the picture height as the plugin's [preferredQuality] expects it ("480p"). */
    val id: String,
    /** Menu text carrying the honesty already: "480p (fits free allowance)" / "1080p (likely stops early)". */
    val label: String,
    /** True only when both legs of this rung are declared whole under the measured [FENCE_BYTES]. */
    val fits: Boolean,
)

/** One offered adaptive rung's declared bytes, as [qualityLadder] needs it. */
internal data class LadderRung(val height: Int, val videoBytes: Long, val audioBytes: Long)

/**
 * Whether one video+audio pair is fetchable **whole** by a signed-out client on this network: both legs
 * must declare a size, each sit under [FENCE_BYTES], and their sum too. A partial fit is death, not a
 * discount — legs honor only contiguous windows anchored at 0 and any resume past that point answers 403
 * (measured 2026-11-21; see the fence doc above), so a pair that only partly fits is a mid-play death,
 * not a discount.
 */
internal fun pairFitsKeylessFence(videoBytes: Long, audioBytes: Long): Boolean =
    videoBytes > 0 && audioBytes > 0 &&
        videoBytes <= FENCE_BYTES && audioBytes <= FENCE_BYTES &&
        videoBytes + audioBytes <= FENCE_BYTES

/**
 * The honest menu ladder: Auto always first (it is the safe default), then every offered rung taller
 * than the self-contained copy, sized by the measured numbers — "fits free allowance" inside the fence,
 "may stop early" up to twice it, "likely stops early" beyond. Pure, so a unit test can hold the rule
 * against the measurements without a network, a Context or a television.
 */
internal fun qualityLadder(muxedHeight: Int, rungs: List<LadderRung>): List<QualityChoice> {
    val out = ArrayList<QualityChoice>()
    out.add(QualityChoice("auto", "Auto (safe)", true))
    for (r in rungs.filter { it.height > muxedHeight }.distinctBy { it.height }
            .sortedByDescending { it.height }) {
        val fits = pairFitsKeylessFence(r.videoBytes, r.audioBytes)
        val total = if (r.videoBytes > 0 && r.audioBytes > 0) r.videoBytes + r.audioBytes else Long.MAX_VALUE
        val hint = when {
            fits -> "fits free allowance"
            total <= 2 * FENCE_BYTES -> "may stop early"
            else -> "likely stops early"
        }
        out.add(QualityChoice("${r.height}p", "${r.height}p ($hint)", fits))
    }
    return out
}
