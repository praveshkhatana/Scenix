package com.scenix.tv.core

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

/**
 * Immich, read from the television.
 *
 * Two features use this file and they must stay separate, because the household asked for two
 * separate decisions: the **Gallery** can browse the library or albums picked over the API, and
 * the **Screensaver** is an unattended slideshow that may draw from different albums,
 * from a random slice of the library, or be off entirely. Neither may widen the other's scope by
 * accident, so each carries its own album list in [ImmichSettings].
 *
 * Read-only is enforced rather than promised: [exchange] accepts only `GET`, plus `POST` on
 * routes under `/api/search/` (Immich v3 search takes a body, and those endpoints change nothing). No
 * path through this object that can issue PUT, PATCH or DELETE, so a future screen cannot delete,
 * trash, favourite or re-tag a family photo by wiring the wrong button. Measured against the
 * household server — the household box:2283, Immich 3.4.1 — album contents are not readable at
 * `GET /api/albums/{id}/assets`: that route exists only as PUT/DELETE, i.e. as a mutation, and answers
 * 404 to GET. An album's assets are therefore asked for through `POST /api/search/metadata`.
 *
 * The search body was re-measured against a running 3.4.1 (a throwaway LAN box (Immich demo)),
 * because the shape first guessed from the OpenAPI spec is refused by the live server. What 3.4.1
 * actually accepts: `filter.albumIds.any`, `filter.type.in` with the uppercase enum values
 * `IMAGE` / `VIDEO` / `AUDIO` / `OTHER`, and `orderBy.direction` in lowercase `asc` / `desc`. Every
 * flat deprecated field is a landmine rather than a harmless spare: `albumIds`, `isFavorite` and
 * `page` each answer 400 "cannot be combined with filter", `albumIds` beside `cursor` answers 400 too,
 * and `type: ALL` is not one of the four enum values. So the queries below send the filter DSL alone,
 * and a 400 is treated as a rejected question rather than a misread answer.
 *
 * The credential never rides in a URL. The server does accept `?apiKey=` on media URLs (measured: a
 * bogus value answers HTTP 401 `{"message":"Invalid API key"}`), and this deployment sits behind
 * nginx 1.24, which writes whole query strings into its access log. A screensaver renderer that put
 * the key in the image URL would leak the household's master credential into a log file it cannot
 * rotate. So [thumbUrl] and friends return a bare URL and [authHeaders] carries the key out-of-band.
 * Where a shared-link token is configured instead, it is read-only and scoped to the albums that link
 * shares, so it may safely ride in the URL — that difference is what [mediaNeedsHeader] reports.
 */
object ImmichClient {

    private const val TAG = "ScenixImmich"

    /** Immich's own API prefix. Every path below was measured against a running 3.4.1 server. */
    private const val API = "/api"

    /**
     * Page size for asset listings: the spec's default (250) and comfortably one small JSON body on a
     * 1 GB panel — measured, Goa's whole 43 assets came back in one such request at 36,430 bytes.
     * [MAX_PAGES] bounds how far the cursor loop walks for a single screen. The walk is the only stop
     * condition: measured on 3.4.1, `assets.total` repeats the page just returned (10 inside a 43-asset
     * album) instead of the album total, and `assets.nextPage` is always null, so arithmetic on either
     * number would end a 300-photo album at 250 and call that the whole shelf.
     */
    private const val PAGE_SIZE = 250
    private const val GALLERY_PAGE_SIZE = 72
    private const val MAX_PAGES = 8

    /** Cap on one response body, so a surprise 40 MB answer cannot starve the panel mid-scroll. */
    private const val MAX_BODY = 6 * 1024 * 1024

    /** How long a cached album list or asset window is believed before the server is asked again. */
    private const val ALBUM_TTL_MS = 5L * 60L * 1000L
    private const val ASSET_TTL_MS = 10L * 60L * 1000L

    /** Bounds on the metadata this TV keeps; a 30,000-photo library stays a list of small records. */
    private const val ALBUM_CACHE_MAX = 400
    private const val SNAPSHOT_FILE = "immich_albums.json"

    // ------------------------------------------------------------- what the screens draw ----

    /** One album — the unit the Gallery scope is chosen in. Read-only: name, count, cover. */
    data class Album(
        val id: String,
        val name: String,
        val assetCount: Int,
        val coverAssetId: String?,
        val updatedAt: String,
        val startDate: String,
        val endDate: String,
    )

    /** One photo or clip. Only the fields a tile and a slideshow need are kept. */
    data class Asset(
        val id: String,
        /** "IMAGE" | "VIDEO" | "AUDIO" | "OTHER", straight from the server's `type`. */
        val type: String,
        val fileName: String,
        val takenAt: String,
        val durationSec: Long,
        val width: Int,
        val height: Int,
        /** Read for filtering only; the TV never writes it back. See the class comment above. */
        val isFavorite: Boolean,
        val livePhotoVideoId: String?,
    ) {
        val isVideo: Boolean get() = type == "VIDEO"
    }

    /** One gallery page and its continuation, as returned by Immich. */
    data class AssetPage(val items: List<Asset>, val nextCursor: String?)

    /** Why a screen is empty, so the screen can print a sentence instead of an endless spinner. */
    enum class Failure {
        NOT_CONFIGURED, NO_ROUTE, TIMEOUT, UNAUTHORIZED, NOT_FOUND, SERVER, PARSE, READ_ONLY_REFUSED
    }

    /** Every Immich call answers with one of these. Nothing throws at a UI thread. */
    class Reply<T>(val value: T?, val failure: Failure? = null) {
        val ok: Boolean get() = failure == null
        /** The wording the Gallery grid, the slideshow card or the Settings status row shows. */
        fun message(): String = when (failure) {
            null -> ""
            Failure.NOT_CONFIGURED -> "Immich is not set up on this television"
            Failure.NO_ROUTE -> "Nothing is answering at that address. Check the Immich server URL."
            Failure.TIMEOUT -> "The Immich server took too long to answer"
            Failure.UNAUTHORIZED -> "Immich rejected the key. Re-enter it in Settings."
            Failure.NOT_FOUND -> "That album is no longer on the Immich server"
            Failure.SERVER -> "The Immich server reported an error"
            Failure.PARSE -> "The Immich answer could not be read"
            Failure.READ_ONLY_REFUSED -> "Scenix only reads from Immich"
        }
    }

    /** What a reachability check found: the server, its version and whether the key opens it. */
    data class ProbeResult(
        val reachable: Boolean,
        val version: String,
        val keyAccepted: Boolean,
        val failure: Failure?,
    )

    // --------------------------------------------------------------------------- transport --

    private const val JSON_MIME = "application/json"

    /** A raw HTTP answer kept as text: Immich returns bare arrays for some lists, objects for others. */
    private class Raw(val ok: Boolean, val status: Int, val text: String, val error: String?)

    /**
     * The single door every Immich request walks through.
     *
     * `POST` is admitted only under `/api/search/`, because in v3 those are the read endpoints that
     * need a body. Anything else — `PUT /albums/{id}/assets`, `DELETE /assets/{id}`, `POST /albums` —
     * is refused here rather than trusted to the caller, and that is what keeps both features read
     * only no matter what the UI grows next.
     */
    private fun exchange(cfg: ImmichConfig, path: String, method: String, body: String?): Raw {
        if (method != "GET" && method != "POST") {
            return Raw(false, 0, "", "read-only client refused $method $path")
        }
        if (method == "POST" && !path.startsWith("$API/search/")) {
            return Raw(false, 0, "", "read-only client refused $method $path")
        }
        // The Immich server carries the household's credential; plain HTTP to a host outside the
        // house is refused before a connection is opened, so the key never rides an impostor.
        if (!CleartextPolicy.allowsCleartext(base(cfg) + path)) {
            return Raw(false, 0, "", CleartextPolicy.refusal(base(cfg)))
        }
        var opened: HttpURLConnection? = null
        try {
            var url = URL(base(cfg) + path)
            var hops = 0
            while (true) {
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = method
                    connectTimeout = cfg.timeoutMs
                    readTimeout = cfg.timeoutMs
                    // Auto-follow stays off. HttpURLConnection re-sends every request header — the
                    // x-api-key included — on each hop it takes itself, so a redirect pointed at
                    // another host would hand the household credential to that host. Redirects are
                    // re-issued by hand instead: the measured Immich ladder answers 302 with a
                    // relative Location on the same server (relative for an image, absolute-path for
                    // a video, query echoed back so a shared-link token survives), and a hop is taken
                    // only when the target resolves to the same scheme+host+port as the request.
                    // Anything else fails here with the key never sent cross-host.
                    instanceFollowRedirects = false
                    useCaches = false
                    setRequestProperty("Accept", JSON_MIME)
                    setRequestProperty("User-Agent", "Scenix/0.2 (Android TV; Immich client)")
                    // Header, never query string: see the class comment about the nginx access log.
                    for ((k, v) in authHeaders(cfg)) setRequestProperty(k, v)
                    if (body != null) {
                        doOutput = true
                        setRequestProperty("Content-Type", JSON_MIME)
                    }
                }
                opened = conn
                if (body != null) conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                val status = conn.responseCode
                val location = conn.getHeaderField("Location")
                if (status in REDIRECT_STATUSES && !location.isNullOrBlank() && hops < MAX_REDIRECT_HOPS) {
                    val target = URL(url, location)
                    if (sameOrigin(url, target)) {
                        conn.disconnect()
                        url = target
                        hops++
                        continue
                    }
                    Log.w(TAG, "immich redirect to ${redact(target.toString())} refused: cross-origin, credential not re-sent")
                }
                val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                val text = readCapped(stream)
                val error = if (status in 200..299) null else describe(status, text)
                return Raw(status in 200..299, status, text, error)
            }
        } catch (t: SocketTimeoutException) {
            return Raw(false, 0, "", "timeout")
        } catch (t: Throwable) {
            // A NAS that is asleep and an address this TV cannot name look identical from here. The
            // caller tells them apart by the failure kind; this line carries no credential.
            Log.d(TAG, "immich $method ${redact(path)} failed: ${t.javaClass.simpleName}")
            return Raw(false, 0, "", "unreachable")
        } finally {
            opened?.disconnect()
        }
    }

    /** Redirect statuses this client re-issues by hand (auto-follow is off — see [exchange]). */
    private val REDIRECT_STATUSES = intArrayOf(301, 302, 307, 308)

    /** Bounded hops, so a same-origin redirect loop cannot spin a request forever. */
    private const val MAX_REDIRECT_HOPS = 5

    /** Same scheme+host+port: the only condition under which the credential is re-sent on a hop. */
    internal fun sameOrigin(a: URL, b: URL): Boolean {
        val portOf = { u: URL -> if (u.port != -1) u.port else u.defaultPort }
        return a.protocol.equals(b.protocol, ignoreCase = true) &&
            a.host.equals(b.host, ignoreCase = true) &&
            portOf(a) == portOf(b)
    }

    private fun readCapped(stream: java.io.InputStream?): String {
        val s = stream ?: return ""
        return s.bufferedReader().use { r ->
            val sb = StringBuilder()
            val buf = CharArray(8 * 1024)
            var n = r.read(buf)
            while (n > 0 && sb.length < MAX_BODY) {
                sb.append(buf, 0, n)
                n = r.read(buf)
            }
            sb.toString()
        }
    }

    /** Immich's own words are specific enough to show a person ("Invalid API key", 401). */
    private fun describe(status: Int, text: String): String {
        val msg = try { JSONObject(text).optString("message") } catch (t: Throwable) { "" }
        if (msg.isNotBlank()) return "$msg ($status)"
        return if (text.isBlank()) "HTTP $status" else "HTTP $status ${text.take(120)}"
    }

    /** Headers that authenticate one Immich request. The account key is header-only, never in a URL. */
    fun authHeaders(cfg: ImmichConfig): Map<String, String> {
        val h = LinkedHashMap<String, String>()
        if (cfg.apiKey.isNotBlank()) h["x-api-key"] = cfg.apiKey
        return h
    }

    // ----------------------------------------------------------------------- public reads --

    /**
     * Is an Immich server answering at this address, and does this key open it?
     * `GET /api/server/version` needs no credential at all (measured: HTTP 200 with no key, 66 bytes),
     * while `GET /api/albums/statistics` does — measured 200 with the key and 401 "Authentication
     * required" without it — so a dead NAS and a wrong key stay two separate sentences on the Settings
     * screen instead of collapsing into one spinner. Both routes are live on 3.4.1; nothing here asks
     * `/api/server/config`, which answers publicly but carries only 13 keys and says nothing about what
     * the media routes will accept.
     */
    fun probe(cfg: ImmichConfig): ProbeResult {
        if (cfg.baseUrl.isBlank()) return ProbeResult(false, "", false, Failure.NOT_CONFIGURED)
        val ver = exchange(cfg, "$API/server/version", "GET", null)
        if (!ver.ok) return ProbeResult(false, "", false, classify(ver.status, ver.error))
        val version = versionText(ver.text)
        val auth = exchange(cfg, "$API/albums/statistics", "GET", null)
        return if (auth.ok) ProbeResult(true, version, true, null)
        else ProbeResult(true, version, false, classify(auth.status, auth.error))
    }

    private fun versionText(text: String): String = try {
        val o = JSONObject(text)
        "${o.optInt("major")}.${o.optInt("minor")}.${o.optInt("patch")}"
    } catch (t: Throwable) {
        ""
    }

    /**
     * Every album this credential can see, newest-updated first.
     *
     * Measured, and confirmed by the published OpenAPI spec: `GET /api/albums` answers a bare JSON
     * array with no pagination envelope, so a household with 500 albums pays for them in one call and
     * [ALBUM_CACHE_MAX] is what keeps that bounded on a television. The album DTO carries `assetCount`
     * but not the assets themselves — v3 moved contents behind the search endpoint.
     */
    fun albums(cfg: ImmichConfig, force: Boolean = false): Reply<List<Album>> {
        if (cfg.baseUrl.isBlank()) return Reply(null, Failure.NOT_CONFIGURED)
        val cached = albumCache[cfg.baseUrl]
        if (!force && cached != null && now() - cached.at < ALBUM_TTL_MS) return Reply(cached.items)

        val r = exchange(cfg, "$API/albums", "GET", null)
        if (!r.ok) return Reply(null, classify(r.status, r.error))
        val arr = parseArray(r.text) ?: return Reply(emptyList(), Failure.PARSE)
        val list = ArrayList<Album>()
        for (i in 0 until minOf(arr.length(), ALBUM_CACHE_MAX)) {
            parseAlbum(arr.optJSONObject(i))?.let { list.add(it) }
        }
        list.sortByDescending { it.updatedAt }
        albumCache[cfg.baseUrl] = Entry(list, now())
        writeSnapshot(list)
        return Reply(list)
    }

    /**
     * The assets of one album, oldest-taken-first so a slideshow walks a story in order.
     *
     * The body is the structured filter exactly as 3.4.1 accepts it (measured): `filter.albumIds.any`
     * for the scope, `filter.type.in` for the uppercase enum values, and `orderBy` on `fileCreatedAt`
     * with a lowercase direction. The flat `albumIds` and `type` mirrors this file used to send beside
     * the filter are what made every album call fail — one of them 400s "cannot be combined with
     * filter", the other is not a legal enum value — so they are gone rather than doubled up.
     *
     * Paging walks `nextCursor`, which is base64 of a server-side offset, until the server hands back
     * null; measured over Goa's 43 assets at size 10 that is five pages and 43 unique ids, and at size
     * 250 it is one page whose cursor is already null. `total` and `nextPage` are read by nobody here.
     * [MAX_PAGES] is the runaway guard, ids are de-duplicated because an offset cursor repeats a row
     * when the album changes mid-walk, and each page asks only for what the caller still wants.
     */
    fun albumAssets(
        cfg: ImmichConfig,
        albumId: String,
        images: Boolean = true,
        videos: Boolean = true,
        limit: Int = PAGE_SIZE * MAX_PAGES,
    ): Reply<List<Asset>> {
        if (cfg.baseUrl.isBlank()) return Reply(null, Failure.NOT_CONFIGURED)
        if (albumId.isBlank()) return Reply(null, Failure.NOT_FOUND)
        val key = "${cfg.baseUrl}|$albumId|$images$videos|$limit"
        cachedAssets(key)?.let { return Reply(it) }

        val wanted = types(images, videos)
        if (wanted.isEmpty()) return Reply(emptyList())
        val filter = albumFilter(albumId, wanted)
        val reply = collectAssets(cfg, filter, limit, "asc")
        val items = reply.value?.sortedBy { it.takenAt } ?: return reply
        assetEntries[key] = AssetEntry(items, now())
        return Reply(items)
    }

    /** Browse the timeline or a named album without loading the entire library on the first screen. */
    fun galleryPage(cfg: ImmichConfig, albumId: String?, cursor: String? = null): Reply<AssetPage> {
        if (cfg.baseUrl.isBlank()) return Reply(null, Failure.NOT_CONFIGURED)
        val wanted = types(images = true, videos = true)
        val filter = if (albumId == null) {
            JSONObject().put("type", JSONObject().put("in", JSONArray(wanted)))
                .put("visibility", JSONObject().put("eq", "timeline"))
        } else albumFilter(albumId, wanted)
        return metadataPage(cfg, filter, cursor, GALLERY_PAGE_SIZE, "desc")
    }

    /**
     * The Screensaver's cheap answer when the owner did not name albums: let the server pick.
     * `POST /api/search/random` answers a bare array of assets and changes nothing, so it sits inside
     * the read-only rule like every other call here — measured: 43 ids back for this album at size 100,
     * plain array, no envelope. Its filter uses the same DSL as [albumAssets]; the flat `albumIds`
     * mirror used to make this call answer 400 "cannot be combined with filter".
     */
    fun randomAssets(
        cfg: ImmichConfig,
        albumIds: List<String>,
        images: Boolean = true,
        videos: Boolean = false,
        count: Int = 50,
    ): Reply<List<Asset>> {
        if (cfg.baseUrl.isBlank()) return Reply(null, Failure.NOT_CONFIGURED)
        val wanted = types(images, videos)
        if (wanted.isEmpty()) return Reply(emptyList())
        val filter = JSONObject()
        if (albumIds.isNotEmpty()) filter.put("albumIds", JSONObject().put("any", JSONArray(albumIds)))
        // Both kinds asked for is the server's own default, so only narrow when the caller narrowed.
        if (!images || !videos) filter.put("type", JSONObject().put("in", JSONArray(wanted)))
        val body = JSONObject()
            .put("size", count.coerceIn(1, 500))
            .put("filter", filter)
            .put("withExif", false)
            .put("withPeople", false)
        val r = exchange(cfg, "$API/search/random", "POST", body.toString())
        if (!r.ok) return Reply(null, classify(r.status, r.error))
        val out = ArrayList<Asset>()
        val seen = HashSet<String>()
        parseArray(r.text)?.let { collectPage(it, out, seen) }
        return Reply(out)
    }

    /**
     * The favourites the owner starred on their phone. Read here, never written from the TV.
     *
     * Same measured DSL as [albumAssets]: `filter.isFavorite.eq`, because the flat `isFavorite` this
     * call used to send beside the filter answers 400 "cannot be combined with filter". Like every
     * other asset list here it walks `nextCursor` rather than trusting one page — a single page is not
     * the whole answer and `total`, being just that page's count, cannot say whether more follow.
     */
    fun favoriteAssets(
        cfg: ImmichConfig,
        images: Boolean = true,
        videos: Boolean = false,
        limit: Int = PAGE_SIZE,
    ): Reply<List<Asset>> {
        if (cfg.baseUrl.isBlank()) return Reply(null, Failure.NOT_CONFIGURED)
        val wanted = types(images, videos)
        if (wanted.isEmpty()) return Reply(emptyList())
        val filter = JSONObject().put("isFavorite", JSONObject().put("eq", true))
            .put("type", JSONObject().put("in", JSONArray(wanted)))
        return collectAssets(cfg, filter, limit, "desc")
    }

    private fun albumFilter(albumId: String, wanted: List<String>): JSONObject =
        JSONObject().put("albumIds", JSONObject().put("any", JSONArray(listOf(albumId))))
            .put("type", JSONObject().put("in", JSONArray(wanted)))

    private fun collectAssets(cfg: ImmichConfig, filter: JSONObject, limit: Int, order: String): Reply<List<Asset>> {
        val items = LinkedHashMap<String, Asset>()
        var cursor: String? = null
        val visited = HashSet<String>()
        var pages = 0
        while (pages < MAX_PAGES && items.size < limit) {
            val answer = metadataPage(cfg, filter, cursor, minOf(PAGE_SIZE, limit - items.size), order)
            val page = answer.value ?: return Reply(null, answer.failure)
            page.items.forEach { items.putIfAbsent(it.id, it) }
            cursor = page.nextCursor?.takeIf(visited::add) ?: break
            pages++
        }
        return Reply(items.values.toList())
    }

    private fun metadataPage(
        cfg: ImmichConfig,
        filter: JSONObject,
        cursor: String?,
        size: Int,
        order: String,
    ): Reply<AssetPage> {
        val body = JSONObject().put("size", size).put("withExif", false).put("withPeople", false)
            .put("filter", filter)
            .put("orderBy", JSONObject().put("field", "fileCreatedAt").put("direction", order))
        if (cursor != null) body.put("cursor", cursor)
        val answer = exchange(cfg, "$API/search/metadata", "POST", body.toString())
        if (!answer.ok) return Reply(null, classify(answer.status, answer.error))
        return parseAssetPage(answer.text)?.let { Reply(it) } ?: Reply(null, Failure.PARSE)
    }

    // --------------------------------------------------------------------- media url shapes --

    /**
     * The picture a tile draws. `size` is Immich's own ladder, measured rung by rung on 3.4.1:
     * `thumbnail` answers 200 webp 2,538 bytes and `preview` 200 jpeg 16,744 bytes directly, while
     * `fullsize` and `original` answer 302 and only look empty to a loader that stops at the first
     * response. A card grid asks for `thumbnail`, the full-screen view asks for `preview`, and a
     * slideshow frame that must fill a 1080p wall without resampling asks for `fullsize`. But know what
     * the hop hands back: for an image `fullsize` lands on the master file — 13,692 bytes here, on a
     * real library several megabytes, possibly a HEIC this panel cannot decode — while for a video it
     * lands on `preview`. `preview` is the one rung that behaves the same on every asset. The older
     * `/api/thumbnails/{id}` route answers 404 on this server, so nothing here tries it first.
     */
    fun thumbUrl(cfg: ImmichConfig, assetId: String, size: String = cfg.thumbSize): String =
        base(cfg) + "$API/assets/$assetId/thumbnail?size=" + size + shareSuffix(cfg)

    /**
     * True when a ladder rung hands back a 302 instead of pixels, measured on 3.4.1. A loader with
     * redirects turned off gets a blank frame from exactly these two rungs; the redirect target also
     * demands the credential again, so [mediaNeedsHeader] still decides whether headers go along.
     */
    fun ladderRedirects(size: String): Boolean = size.lowercase() in setOf("fullsize", "original")

    /** The file itself: what "open the real photo" opens, and what a clip plays from. */
    fun originalUrl(cfg: ImmichConfig, assetId: String): String =
        base(cfg) + "$API/assets/$assetId/original" + shareSuffix(cfg, first = true)

    /**
     * The clip played with no transcoder in the way: `/api/assets/{id}/video/playback` streamed the
     * demo's mp4 at 200 with 828,687 bytes — byte for byte the same body as [originalUrl], and it kept
     * working after real-time transcoding was switched off. That makes it the rung to try first for the
     * Screensaver, since it needs nothing an owner might not have enabled; [hlsUrl] is for a clip whose
     * container this panel cannot decode straight from the file.
     */
    fun playbackUrl(cfg: ImmichConfig, assetId: String): String =
        base(cfg) + "$API/assets/$assetId/video/playback" + shareSuffix(cfg, first = true)

    /**
     * The server-rendered HLS playlist for a clip, at `/api/assets/{id}/video/stream/main.m3u8`. Worth
     * using when a phone-shot HEVC original is too heavy for this panel and the server's own H.264
     * variant is not; the playlist and its segments are served by Immich, so one set of [authHeaders]
     * covers the whole stream. Two measured conditions belong with it. On 3.4.1 this route answers 400
     * "Real-time transcoding is not enabled" until the owner enables that setting — confirmed on the
     * demo box, 400 while off, 200 with a 403-byte master playlist once on — so a household server may
     * simply not have it, and [hlsAvailable] is how a screen finds out without guessing. And every read
     * of the master lists its children under a fresh session uuid, four different uuids across four
     * reads, so the child playlist urls are good for one answer only: re-read this url, never cache
     * what it listed.
     */
    fun hlsUrl(cfg: ImmichConfig, assetId: String): String =
        base(cfg) + "$API/assets/$assetId/video/stream/main.m3u8" + shareSuffix(cfg, first = true)

    /**
     * Does this server actually serve HLS for this clip? One small GET of the master playlist — 403
     * bytes on a 200, 50 bytes of "Real-time transcoding is not enabled" when the owner never turned it
     * on — so a Screensaver can fall back to [playbackUrl] instead of painting a black card on a
     * household server nobody configured. False covers 400, 401 and 404 alike; which sentence to print
     * is the caller's call, and one GET per picked clip is the whole cost.
     */
    fun hlsAvailable(cfg: ImmichConfig, assetId: String): Boolean {
        if (cfg.baseUrl.isBlank() || assetId.isBlank()) return false
        return exchange(cfg, "$API/assets/$assetId/video/stream/main.m3u8", "GET", null).ok
    }

    /**
     * True when a media URL has to be opened with [authHeaders] attached. A shared-link token may ride
     * in the URL and is scoped to one album by construction; an account key must not, because it opens
     * the whole library and the front proxy logs query strings. Measured on the demo both ways open the
     * ladder: with `key=` in the URL every rung came back 200 and no header at all, and Immich echoes
     * the query into its own Location header, so the token survives the `fullsize` hop. With the account
     * key as a header that same hop returned the master file instead of the preview — the one visible
     * behavioural difference between the two credentials.
     */
    fun mediaNeedsHeader(cfg: ImmichConfig): Boolean = cfg.shareKey.isBlank()

    private fun base(cfg: ImmichConfig) = cfg.baseUrl.trim().trimEnd('/')

    private fun shareSuffix(cfg: ImmichConfig, first: Boolean = false): String = when {
        cfg.shareKey.isBlank() -> ""
        first -> "?key=" + urlEncode(cfg.shareKey)
        else -> "&key=" + urlEncode(cfg.shareKey)
    }

    // ---------------------------------------------------------------------------- parsing --

    /**
     * The type values the filter accepts. Measured on 3.4.1 they are the server's own uppercase enum,
     * `IMAGE` / `VIDEO` / `AUDIO` / `OTHER`; a lowercase `video` is rejected with "Invalid option", and
     * an empty list is rejected too ("Too small: expected array to have >=1 items"), which is why
     * every caller returns an empty shelf instead of sending one when neither kind is wanted.
     */
    private fun types(images: Boolean, videos: Boolean): List<String> {
        val t = ArrayList<String>()
        if (images) t.add("IMAGE")
        if (videos) t.add("VIDEO")
        return t
    }

    private fun parseAlbum(o: JSONObject?): Album? {
        if (o == null) return null
        val id = (o.opt("id") as? String)?.takeIf { it.isNotBlank() } ?: return null
        return Album(
            id = id,
            name = o.optString("albumName").ifBlank { "Untitled album" },
            assetCount = o.optInt("assetCount"),
            coverAssetId = (o.opt("albumThumbnailAssetId") as? String)?.takeIf { it.isNotBlank() },
            updatedAt = o.optString("updatedAt"),
            startDate = o.optString("startDate"),
            endDate = o.optString("endDate"),
        )
    }

    private fun parseAsset(o: JSONObject?): Asset? {
        if (o == null) return null
        val id = (o.opt("id") as? String)?.takeIf { it.isNotBlank() } ?: return null
        var width = o.optInt("width")
        var height = o.optInt("height")
        // v3 carries the real pixel size under exifInfo when EXIF was asked for; a grid does not ask,
        // so 0 stays 0 and the tile sizes itself from the container instead of guessing.
        o.optJSONObject("exifInfo")?.let { e ->
            if (width == 0) width = e.optInt("imageWidth")
            if (height == 0) height = e.optInt("imageHeight")
        }
        return Asset(
            id = id,
            type = o.optString("type", "IMAGE").uppercase(),
            fileName = o.optString("originalFileName"),
            takenAt = o.optString("fileCreatedAt").ifBlank { o.optString("localDateTime") },
            durationSec = o.optLong("duration", 0L),
            width = width,
            height = height,
            isFavorite = o.optBoolean("isFavorite", false),
            livePhotoVideoId = (o.opt("livePhotoVideoId") as? String)?.takeIf { it.isNotBlank() },
        )
    }

    /**
     * The bucket a metadata-search answer keeps its asset page in. Measured envelope on 3.4.1 is two
     * sibling buckets, `albums` and `assets`, each with count, total, nextPage, nextCursor and items;
     * `total` repeats the page's own count and `nextPage` is always null, so only `nextCursor` is read.
     * An unwrapped answer is treated as its own bucket so an older server still parses.
     */
    private fun assetsBucket(text: String): JSONObject? {
        val envelope = try { JSONObject(text) } catch (t: Throwable) { return null }
        return envelope.optJSONObject("assets") ?: envelope
    }

    internal fun parseAssetPage(text: String): AssetPage? {
        val bucket = assetsBucket(text) ?: return null
        val items = bucket.optJSONArray("items") ?: bucket.optJSONArray("assets") ?: return null
        val out = ArrayList<Asset>()
        collectPage(items, out, HashSet())
        // Android's optString turns JSONObject.NULL into "null", which is not an Immich cursor.
        val next = (bucket.opt("nextCursor") as? String)?.takeIf { it.isNotBlank() }
        return AssetPage(out, next)
    }

    /** Parse one page into [out], ignoring ids already collected; returns how many the page held. */
    private fun collectPage(items: JSONArray, out: MutableList<Asset>, seen: MutableSet<String>): Int {
        for (i in 0 until items.length()) {
            parseAsset(items.optJSONObject(i))?.let { a -> if (seen.add(a.id)) out.add(a) }
        }
        return items.length()
    }

    /** Accept the bare-array answers and the wrapped ones, because Immich uses both shapes. */
    private fun parseArray(text: String): JSONArray? {
        val t = text.trim()
        if (t.isEmpty()) return null
        return try {
            if (t.startsWith("[")) JSONArray(t)
            else JSONObject(t).optJSONArray("albums") ?: JSONObject(t).optJSONArray("items")
        } catch (bad: Throwable) {
            null
        }
    }

    private fun classify(status: Int, error: String?): Failure = when {
        status == 401 || status == 403 -> Failure.UNAUTHORIZED
        status == 404 -> Failure.NOT_FOUND
        // Measured on 3.4.1: an album this key can no longer read answers 400 with Immich's own words
        // "Not found or no album.read access", and a malformed id answers 400 as an invalid uuid — never
        // 404. Without this line a deleted Gallery shelf blames the reading of the answer instead.
        status == 400 && error?.contains("not found", ignoreCase = true) == true -> Failure.NOT_FOUND
        status >= 500 -> Failure.SERVER
        status == 0 && error == "timeout" -> Failure.TIMEOUT
        status == 0 -> Failure.NO_ROUTE
        error?.contains("read-only", ignoreCase = true) == true -> Failure.READ_ONLY_REFUSED
        // A plain 400 is the server refusing the question — the search DSL measured in this file — not a
        // body it failed to read, so it reports as the server's answer rather than a parse problem.
        status == 400 -> Failure.SERVER
        else -> Failure.PARSE
    }

    /** Strip anything credential-shaped before a URL reaches logcat or a toast. */
    private fun redact(url: String): String =
        url.replace(Regex("([?&])(apiKey|key|token)=[^&]*"), "$1$2=[set]")

    private fun urlEncode(v: String): String =
        java.net.URLEncoder.encode(v, "UTF-8").replace("+", "%20")

    private fun now(): Long = System.currentTimeMillis()

    // --------------------------------------------------------------------------- caches --

    private class Entry(val items: List<Album>, val at: Long)
    private class AssetEntry(val items: List<Asset>, val at: Long)

    private val albumCache = ConcurrentHashMap<String, Entry>()
    private val assetEntries = ConcurrentHashMap<String, AssetEntry>()

    private fun cachedAssets(key: String): List<Asset>? {
        val e = assetEntries[key] ?: return null
        if (now() - e.at > ASSET_TTL_MS) {
            assetEntries.remove(key)
            return null
        }
        return e.items
    }

    /** Drop both caches after the owner edits the URL, the key or an album pick. */
    fun forget() {
        albumCache.clear()
        assetEntries.clear()
    }

    /**
     * The album list mirrored to disk. A television boots into a cold network — DNS not warm, the NAS
     * still waking — and an empty Gallery reads as "Immich is broken" when it is only slow. A screen
     * paints [cachedAlbums] first and replaces it the moment the server answers.
     */
    private fun writeSnapshot(list: List<Album>) {
        val ctx = appContext ?: return
        try {
            val arr = JSONArray()
            for (a in list.take(200)) {
                arr.put(
                    JSONObject()
                        .put("id", a.id).put("albumName", a.name).put("assetCount", a.assetCount)
                        .put("albumThumbnailAssetId", a.coverAssetId ?: "")
                        .put("updatedAt", a.updatedAt).put("startDate", a.startDate)
                        .put("endDate", a.endDate)
                )
            }
            java.io.File(ctx.cacheDir, SNAPSHOT_FILE).writeText(arr.toString())
        } catch (t: Throwable) {
            Log.d(TAG, "album snapshot not written: ${t.javaClass.simpleName}")
        }
    }

    /** The stored album snapshot, for the first frame of a cold Gallery page. Empty if there is none. */
    fun cachedAlbums(context: Context): List<Album> {
        init(context)
        val ctx = appContext ?: return emptyList()
        return try {
            val file = java.io.File(ctx.cacheDir, SNAPSHOT_FILE)
            if (!file.exists()) return emptyList()
            val arr = JSONArray(file.readText())
            (0 until arr.length()).mapNotNull { i -> parseAlbum(arr.optJSONObject(i)) }
        } catch (t: Throwable) {
            emptyList()
        }
    }

    @Volatile private var appContext: Context? = null

    /** Bound once at startup so the snapshot can be kept without threading a Context through calls. */
    fun init(context: Context) {
        if (appContext == null) appContext = context.applicationContext
    }

    /**
     * Named so a mistake stays loud. Anything that tries to change the household's library through
     * this client lands here and gets a refusal the UI can show, instead of quietly deleting a photo.
     */
    fun refuseMutation(path: String): Reply<Nothing> {
        Log.w(TAG, "mutation refused on $path — Scenix reads from Immich")
        return Reply(null, Failure.READ_ONLY_REFUSED)
    }

    // ------------------------------------------------------------------- settings model -----

    /** The connection both features were configured with. Immutable, so an open page cannot drift it. */
    data class ImmichConfig(
        val enabled: Boolean,
        val baseUrl: String,
        /** Account key. Header-only. Blank means "not set", which the UI must say out loud. */
        val apiKey: String,
        /** Optional album-scoped shared-link token: read-only by design, safe inside a media URL. */
        val shareKey: String,
        /** The Gallery's album scope. Empty uses the timeline if an account key is configured. */
        val galleryAlbumIds: List<String>,
        /** `off` | `gallery` | `albums` | `random` | `favorites`; never implied by the Gallery choice. */
        val screensaverMode: String,
        val screensaverAlbumIds: List<String>,
        /** Whether the slideshow may play clips at all; off keeps it a photo slide. */
        val screensaverVideo: Boolean,
        val screensaverShuffle: Boolean,
        /** How long the room must be quiet before an unattended TV starts showing family photos. */
        val screensaverIdleMs: Long,
        /** How many items the slideshow keeps warm in memory. Bounded on purpose. */
        val screensaverCap: Int,
        /** Which rung of Immich's ladder a card grid asks for. */
        val thumbSize: String,
        /**
         * Which rung a full-screen frame asks for: `preview` or `fullsize`.
         *
         * Measured on 3.4.1: `preview` answers 200 directly (16,744 B jpeg here), while `fullsize`
         * answers 302 with a relative Location and lands on the master file - 13,692 B of jpg for a
         * seeded photo, but in a real library that means multi-megabyte originals and possibly HEIC a
         * television cannot decode. So the default is `preview`; an owner who wants the master file
         * opts in, on purpose, with a TV that can decode what their library actually holds.
         */
        val fullSize: String,
        val timeoutMs: Int,
    ) {
        val galleryOpen: Boolean
            get() = enabled && baseUrl.isNotBlank() && hasCredential

        val screensaverOpen: Boolean
            get() = galleryOpen && when (screensaverMode) {
                ImmichSettings.MODE_GALLERY -> galleryAlbumIds.isNotEmpty()
                ImmichSettings.MODE_ALBUMS -> screensaverAlbumIds.isNotEmpty()
                ImmichSettings.MODE_RANDOM, ImmichSettings.MODE_FAVORITES -> true
                else -> false
            }

        /** A credential worth typing at all: the account key, or a scoped shared-link token. */
        val hasCredential: Boolean get() = apiKey.isNotBlank() || shareKey.isNotBlank()
    }

    // ------------------------------------------------------------------- settings model -----

    /**
     * The keys both features are stored under, in the app's existing `scenix` preference file, with
     * readers and writers that never throw. They live here rather than in [Prefs] so the Settings owner
     * can bind rows without editing a shared file — and so the Gallery's scope and the Screensaver's
     * scope can never be merged into one key by whoever grows the next screen.
     */
    object ImmichSettings {

        // ---- connection, shared by both features --------------------------------------------
        const val KEY_ENABLED = "immich_enabled"
        const val KEY_BASE_URL = "immich_base_url"
        const val KEY_API_KEY = "immich_api_key"
        const val KEY_SHARE_KEY = "immich_share_key"
        const val KEY_TIMEOUT_MS = "immich_timeout_ms"

        // ---- Gallery: the scope chosen album-by-album over the API ---------------------------
        const val KEY_GALLERY_ALBUM_IDS = "immich_gallery_album_ids"
        const val KEY_GALLERY_ALBUM_NAMES = "immich_gallery_album_names"
        const val ALL_MEDIA_LABEL = "All photos & videos"

        // ---- Screensaver: its own source, which may be a different set of albums ------------
        const val KEY_SS_MODE = "immich_screensaver_mode"
        const val KEY_SS_ALBUM_IDS = "immich_screensaver_album_ids"
        const val KEY_SS_ALBUM_NAMES = "immich_screensaver_album_names"
        const val KEY_SS_VIDEO = "immich_screensaver_video"
        const val KEY_SS_SHUFFLE = "immich_screensaver_shuffle"
        const val KEY_SS_IDLE_MS = "immich_screensaver_idle_ms"
        const val KEY_SS_CAP = "immich_screensaver_cap"

        // ---- picture ladder -----------------------------------------------------------------
        const val KEY_THUMB_SIZE = "immich_thumb_size"
        const val KEY_FULL_SIZE = "immich_full_size"

        // ---- status the Settings row prints; written by rememberProbe() ----------------------
        const val KEY_LAST_SERVER_VERSION = "immich_server_version"
        const val KEY_LAST_PROBE_MS = "immich_probe_at"
        const val KEY_LAST_PROBE_STATE = "immich_probe_state"

        /** The Screensaver's honest states. Anything else behaves as "off". */
        const val MODE_OFF = "off"
        const val MODE_GALLERY = "gallery"   // reuse the Gallery's albums, photos only unless allowed
        const val MODE_ALBUMS = "albums"     // its own named albums, chosen separately
        const val MODE_RANDOM = "random"     // the server picks from the allowed scope
        const val MODE_FAVORITES = "favorites"

        private const val DEFAULT_IDLE_MS = 300_000L

        private fun prefs(context: Context) =
            context.getSharedPreferences("scenix", Context.MODE_PRIVATE)

        /**
         * The address a person typed on the remote, made safe before it is stored: a scheme is added
         * when they wrote only a host and port, the trailing slash is dropped, and Immich's own API
         * prefix is peeled off so a pasted "…/api" does not turn into "…/api/api" at request time.
         * Repairing the input beats rejecting it — the television keyboard makes this typing painful.
         */
        fun normaliseBaseUrl(raw: String): String {
            var v = raw.trim().trimEnd('/')
            if (v.isEmpty()) return ""
            if (!v.startsWith("http://") && !v.startsWith("https://")) v = "http://$v"
            while (v.endsWith("/api")) v = v.dropLast(4)
            return v
        }

        /** Read the whole config. A blank URL and a blank key are real states, not errors to hide. */
        fun load(context: Context): ImmichConfig {
            val sp = prefs(context)
            val base = normaliseBaseUrl(sp.getString(KEY_BASE_URL, "").orEmpty())
            val key = sp.getString(KEY_API_KEY, "").orEmpty().trim()
            val share = sp.getString(KEY_SHARE_KEY, "").orEmpty().trim()
            return ImmichConfig(
                enabled = sp.getBoolean(KEY_ENABLED, base.isNotBlank() && (key.isNotBlank() || share.isNotBlank())),
                baseUrl = base,
                apiKey = key,
                shareKey = share,
                galleryAlbumIds = csv(sp.getString(KEY_GALLERY_ALBUM_IDS, "").orEmpty()),
                screensaverMode = sp.getString(KEY_SS_MODE, MODE_OFF).orEmpty()
                    .ifBlank { MODE_OFF }.lowercase(),
                screensaverAlbumIds = csv(sp.getString(KEY_SS_ALBUM_IDS, "").orEmpty()),
                screensaverVideo = sp.getBoolean(KEY_SS_VIDEO, false),
                screensaverShuffle = sp.getBoolean(KEY_SS_SHUFFLE, true),
                screensaverIdleMs = sp.getLong(KEY_SS_IDLE_MS, DEFAULT_IDLE_MS),
                screensaverCap = sp.getInt(KEY_SS_CAP, 250).coerceIn(25, 1000),
                thumbSize = sp.getString(KEY_THUMB_SIZE, "thumbnail").orEmpty()
                    .ifBlank { "thumbnail" },
                fullSize = sp.getString(KEY_FULL_SIZE, "preview").orEmpty().ifBlank { "preview" },
                timeoutMs = sp.getInt(KEY_TIMEOUT_MS, 8_000).coerceIn(2_000, 30_000),
            )
        }

        // The setters the Settings rows and the hub's control centre write through. Kept granular so a
        // remote edit of one fact cannot blank out another.

        fun setEnabled(context: Context, on: Boolean) =
            prefs(context).edit().putBoolean(KEY_ENABLED, on).apply().also { forget() }

        fun setBaseUrl(context: Context, url: String) =
            prefs(context).edit().putString(KEY_BASE_URL, normaliseBaseUrl(url)).apply().also { forget() }

        /** Header-only credential. The value is never logged and never placed in a media URL. */
        fun setApiKey(context: Context, key: String) =
            prefs(context).edit().putString(KEY_API_KEY, key.trim()).apply().also { forget() }

        /** Optional album-scoped read-only token from an Immich shared link. */
        fun setShareKey(context: Context, key: String) =
            prefs(context).edit().putString(KEY_SHARE_KEY, key.trim()).apply().also { forget() }

        /** The Gallery's scope: albums picked from `GET /api/albums`, ids and names kept in step. */
        fun setGalleryScope(context: Context, albumIds: List<String>, names: List<String>) {
            prefs(context).edit()
                .putString(KEY_GALLERY_ALBUM_IDS, albumIds.joinToString(","))
                .putString(KEY_GALLERY_ALBUM_NAMES, names.joinToString(","))
                .apply()
            forget()
        }

        /** The Screensaver's own source. Passing MODE_GALLERY borrows the Gallery scope, nothing else. */
        fun setScreensaverSource(
            context: Context,
            mode: String,
            albumIds: List<String> = emptyList(),
            names: List<String> = emptyList(),
        ) {
            prefs(context).edit()
                .putString(KEY_SS_MODE, mode.lowercase())
                .putString(KEY_SS_ALBUM_IDS, albumIds.joinToString(","))
                .putString(KEY_SS_ALBUM_NAMES, names.joinToString(","))
                .apply()
            forget()
        }

        fun setScreensaverVideo(context: Context, allow: Boolean) =
            prefs(context).edit().putBoolean(KEY_SS_VIDEO, allow).apply().also { forget() }

        fun setScreensaverShuffle(context: Context, shuffle: Boolean) =
            prefs(context).edit().putBoolean(KEY_SS_SHUFFLE, shuffle).apply()

        /** Quiet time before an unattended television starts showing family photos. */
        fun setScreensaverIdleMs(context: Context, ms: Long) =
            prefs(context).edit().putLong(KEY_SS_IDLE_MS, ms.coerceIn(30_000L, 3_600_000L)).apply()

        fun setScreensaverCap(context: Context, cap: Int) =
            prefs(context).edit().putInt(KEY_SS_CAP, cap.coerceIn(25, 1000)).apply()

        /** The two rungs of Immich's ladder this TV asks for; anything outside the ladder is refused. */
        fun setSizes(context: Context, thumb: String, full: String) {
            val t = thumb.lowercase().takeIf { it in LADDER } ?: "thumbnail"
            val f = full.lowercase().takeIf { it in LADDER } ?: "preview"
            prefs(context).edit().putString(KEY_THUMB_SIZE, t).putString(KEY_FULL_SIZE, f).apply()
        }

        private val LADDER = setOf("thumbnail", "preview", "fullsize", "original")

        /** Remember what a probe proved, so the Settings row can state facts without a new call. */
        fun rememberProbe(context: Context, result: ProbeResult) {
            prefs(context).edit()
                .putString(KEY_LAST_SERVER_VERSION, result.version)
                .putLong(KEY_LAST_PROBE_MS, now())
                .putString(KEY_LAST_PROBE_STATE, when {
                    !result.reachable -> "unreachable"
                    !result.keyAccepted -> "key-rejected"
                    else -> "connected"
                })
                .apply()
        }

        fun lastProbeState(context: Context): String =
            prefs(context).getString(KEY_LAST_PROBE_STATE, "").orEmpty()

        fun lastServerVersion(context: Context): String =
            prefs(context).getString(KEY_LAST_SERVER_VERSION, "").orEmpty()

        /** The stored names that go with the stored ids, for printing a scope back to the owner. */
        fun galleryNames(context: Context): List<String> =
            csv(prefs(context).getString(KEY_GALLERY_ALBUM_NAMES, "").orEmpty())

        fun screensaverNames(context: Context): List<String> =
            csv(prefs(context).getString(KEY_SS_ALBUM_NAMES, "").orEmpty())

        private fun csv(raw: String): List<String> =
            raw.split(',').map { it.trim() }.filter { it.isNotBlank() }
    }
}
