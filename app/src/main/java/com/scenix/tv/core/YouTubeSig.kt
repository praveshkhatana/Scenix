package com.scenix.tv.core

import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap

/**
 * Two things the Innertube client rotation cannot do on its own, kept in one place:
 *
 *  1. [fetchWatchPage] — read the `ytInitialPlayerResponse` object straight off the watch page. That
 *     is the one YouTube surface which still answers a cookieless GET with a full `streamingData`
 *     block when every keyless `youtubei/v1/player` client refuses. The object is lifted with a
 *     balanced-brace scan, never with an end-of-object regex: the page repeats the marker several
 *     times and the payload itself contains braces inside string literals.
 *  2. [solvedUrl] — turn a format whose address is hidden behind `signatureCipher` into a fetchable
 *     URL. That needs the transform the player bundle applies to the `s=` token, so the bundle is
 *     fetched once per player build ([opsFor] caches by build id) and decompiled into an ordered list
 *     of array operations.
 *
 * Measured on this network with player build `b559f50c`: the browser bundles carry no plain signature
 * function at all. The primitives exist only as a lookup table whose members are called through keys
 * computed at run time —
 * `N_={TP:function(a,b){a[aa[16]](0,b)},DH:function(a){a[aa[22]]()},AD:function(a,b){var c=a[0];`
 * `a[0]=a[b%a[aa[15]]];a[b%a[aa[15]]]=c}}`, called as `N_[aa[r^5064]](u,1)` — so no static read can
 * order them. [extractOps] then returns an empty list and [solvedUrl] marks the format as still
 * ciphered instead of inventing an address: every candidate sent to googlevideo (raw token, reversed
 * token, each one- and two-op splice/reverse/swap variant, with and without leading characters
 * removed) answered HTTP 403, while the same range request against a URL from the ANDROID client
 * answered 206 with real bytes.
 *
 * Nothing here throws and no read is unbounded, so a slow TV network cannot hang a resolve.
 */
object YouTubeSig {

    private const val TAG = "ScenixTube"

    /** Player bundles are 2-3 MB; past this the body is treated as garbage rather than JS. */
    private const val MAX_JS_BYTES = 8_000_000

    /** The watch page is ~1.5 MB of markup plus payload; stop reading past a sane ceiling. */
    private const val MAX_HTML_BYTES = 6_000_000

    /** Consent cookies, so the page answers with a player response and not a consent wall. */
    private const val CONSENT_COOKIES = "CONSENT=YES+cb.20210328-17-p0.en+FX+419; SOCS=CAI"

    /**
     * A phone browser UA. Measured against the same video: the desktop page hands back 26
     * adaptiveFormats that carry no address at all plus one ciphered muxed copy, while the mobile page
     * returns 29 adaptive + 1 muxed formats whose `signatureCipher` hides a real googlevideo address
     * inside it (`s=…&sp=sig&url=…`). Only the mobile shape can ever be turned into a playable URL, so
     * this page is fetched as a phone.
     */
    private const val WATCH_UA =
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Chrome/124.0.0.0 Mobile Safari/537.36"

    private const val MARKER = "ytInitialPlayerResponse"
    private val VIDEO_ID = Regex("""^[A-Za-z0-9_-]{11}$""")

    // ---- the watch page -----------------------------------------------------------------------

    /**
     * GET the watch page and return its `ytInitialPlayerResponse` as a JSON string, or null on any
     * failure. Redirects are followed by [HttpURLConnection] itself. Never throws.
     */
    fun fetchWatchPage(videoId: String): String? {
        val id = videoId.trim()
        if (!VIDEO_ID.matches(id)) return null
        var page: String? = null
        var target = "https://www.youtube.com/watch?v=$id&hl=en&gl=US"
        // Measured: a phone UA is answered `302` with `location: https://m.youtube.com/watch?…`. That
        // hop is followed deliberately here — bounded, so a redirect loop can never spin — because an
        // empty body would otherwise be read as "the page stopped carrying the payload".
        for (hop in 0 until 4) {
            val got = getPage(target) ?: return null
            val next = got.second
            if (next == null) {
                page = got.first
                break
            }
            target = next
        }
        val html = page
        if (html.isNullOrBlank()) {
            Log.w(TAG, "sig: watch page for $id handed back no body")
            return null
        }
        val payload = payloadFromHtml(html)
        if (payload == null) {
            Log.w(TAG, "sig: watch page for $id carried no player response")
            return null
        }
        // Neither the desktop nor the mobile payload carries an `assets` block, so the bundle its
        // ciphers belong to is lifted from the page around it and remembered beside the payload;
        // [watchPlayerJs] hands it to the parser afterwards.
        val js = playerJsFromHtml(html)
        if (js != null) {
            jsByVideo[id] = js
        } else {
            jsByVideo.remove(id)
        }
        return payload
    }

    /** One GET of a watch-page URL: its body, or the absolute redirect target when it answered 3xx. */
    private fun getPage(url: String): Pair<String, String?>? {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(url).openConnection() as HttpURLConnection
            conn.requestMethod = "GET"
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.useCaches = false
            conn.setRequestProperty("User-Agent", WATCH_UA)
            conn.setRequestProperty("Accept-Language", "en-US,en;q=0.9")
            conn.setRequestProperty("Cookie", CONSENT_COOKIES)
            val code = conn.responseCode
            when {
                code in 300..399 -> {
                    val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                    when {
                        loc.isEmpty() -> null
                        loc.startsWith("http") -> Pair("", loc)
                        loc.startsWith("/") -> Pair("", "https://www.youtube.com$loc")
                        else -> Pair("", "https://www.youtube.com/$loc")
                    }
                }
                code != 200 -> {
                    Log.w(TAG, "sig: watch page answered HTTP $code")
                    null
                }
                else -> Pair(readCapped(conn, MAX_HTML_BYTES), null)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "sig: watch page fetch failed", t)
            null
        } finally {
            try {
                conn?.disconnect()
            } catch (t: Throwable) {
                // a socket already closed is not worth logging
            }
        }
    }

    /**
     * Lift the object that follows `ytInitialPlayerResponse` by counting braces, honouring string
     * literals and escapes. Every occurrence is tried and the largest one wins, which is what
     * survives the secondary `window["ytInitialPlayerResponse"]=…` echo some pages write after the
     * real assignment.
     */
    fun payloadFromHtml(html: String): String? {
        if (html.isBlank()) return null
        var best: String? = null
        var i = html.indexOf(MARKER)
        while (i >= 0) {
            val open = html.indexOf('{', i)
            if (open < 0) break
            val obj = scanBraces(html, open, MAX_HTML_BYTES)
            val have = best
            if (obj != null && (have == null || obj.length > have.length)) best = obj
            i = html.indexOf(MARKER, open + 1)
        }
        val found = best ?: return null
        return if (found.contains("streamingData") || found.contains("playabilityStatus")) found else null
    }

    /** Balanced-brace slice starting at [start], ignoring braces inside string literals. */
    private fun scanBraces(h: String, start: Int, cap: Int): String? {
        var depth = 0
        var inString = false
        var escaped = false
        var i = start
        while (i < h.length && i - start < cap) {
            val c = h[i]
            if (inString) {
                when {
                    escaped -> escaped = false
                    c == '\\' -> escaped = true
                    c == '"' -> inString = false
                }
            } else {
                when (c) {
                    '"' -> inString = true
                    '{' -> depth++
                    '}' -> {
                        depth--
                        if (depth == 0) return h.substring(start, i + 1)
                    }
                }
            }
            i++
        }
        return null
    }

    // ---- one format's address -----------------------------------------------------------------

    /**
     * The address of one format plus whether it still needs unlocking — the same convention
     * `YouTubeTubePlugin.streamUrl` uses, where the flag means "ciphered" and ranks the copy last.
     *
     * A plain `url`/`baseUrl` with no cipher beside it was signed by the server itself: that is what
     * ANDROID / IOS / ANDROID_VR send (`…&sig=<resolved>&lsig=…`), and those addresses were measured
     * answering HTTP 206 with real bytes at up to 2160p. An address whose token this build hides stays
     * flagged, so the player tries it last instead of the screen promising a copy that answers 403.
     */
    fun solvedUrl(f: JSONObject, jsUrl: String?): Pair<String, Boolean> {
        val itag = f.optInt("itag", -1)
        val cipherText = f.optString("signatureCipher", "")
            .ifBlank { f.optString("cipherUrl", "") }
        val plain = f.optString("url", "").ifBlank { f.optString("baseUrl", "") }

        if (plain.isNotBlank() && cipherText.isBlank() && f.optString("s", "").isBlank()) {
            return Pair(plain, false)                       // server-signed: fetchable as it stands
        }
        if (plain.isBlank() && cipherText.isBlank()) return Pair("", true)

        val cipher = parseCipher(cipherText, plain) ?: return Pair(plain, true)

        val ops = opsFor(jsUrl) { url -> fetchPlayerJs(url) }
        if (ops.isEmpty()) {
            Log.w(TAG, "sig: itag $itag is ciphered; this player build exposes no readable transform")
            return Pair(cipher.baseUrl, true)
        }
        val sig = applyOps(cipher.sig, ops)
        if (sig.isBlank()) return Pair(cipher.baseUrl, true)
        val sep = if (cipher.baseUrl.contains("?")) "&" else "?"
        // `n=` is deliberately left untouched: unlocking it only changes how fast the first segments
        // download (YouTube throttles the response instead of refusing it), never whether the copy is
        // served at all. Solving it needs a second transform from the same bundle, which b559f50c
        // hides exactly like the signature one — so this stays optional by design.
        return Pair(cipher.baseUrl + sep + cipher.sp + "=" + enc(sig), false)
    }

    data class Cipher(val sp: String, val sig: String, val baseUrl: String)

    /**
     * `signatureCipher` arrives in two shapes. Today it is a whole query string —
     * `s=<token>&sp=sig&url=<percent-encoded address>` — where the address hides *inside* the cipher,
     * so a reader that only looks at a sibling `baseUrl` finds nothing at all. Older payloads sent the
     * bare token beside a plain `baseUrl`. Both forms are handled here.
     */
    fun parseCipher(text: String, baseUrlHint: String): Cipher? {
        val raw = text.trim()
        var sp = "sig"
        var token = ""
        var base = baseUrlHint.trim()
        if (raw.contains("=")) {
            for (pair in raw.split("&")) {
                if (pair.isEmpty()) continue
                val k = pair.substringBefore('=', "")
                val v = pair.substringAfter('=', "")
                when (k) {
                    "sp" -> if (v.isNotBlank()) sp = v
                    "s" -> token = v
                    "url", "baseUrl", "base_url" -> if (v.isNotBlank()) base = dec(v)
                }
            }
        } else if (raw.isNotEmpty()) {
            token = raw
        }
        if (token.isBlank() || base.isBlank()) return null
        return Cipher(sp, token, base)
    }

    private fun dec(v: String): String = try {
        URLDecoder.decode(v, "UTF-8")
    } catch (t: Throwable) {
        v
    }

    private fun enc(v: String): String = try {
        java.net.URLEncoder.encode(v, "UTF-8").replace("+", "%20")
    } catch (t: Throwable) {
        v
    }

    /** Apply the decoded operations to a signature token, in order. Never throws. */
    fun applyOps(sig: String, ops: List<Op>): String {
        if (ops.isEmpty() || sig.isEmpty()) return sig
        val a = StringBuilder(sig)
        for (op in ops) {
            when (op.kind) {
                OpKind.REVERSE -> a.reverse()
                OpKind.SPLICE -> if (op.a in 1 until a.length) a.delete(0, op.a)
                OpKind.SWAP -> {
                    val len = a.length
                    if (len >= 2) {
                        // YouTube guards its own swaps with `% length`; mirror that so an index from a
                        // rotated bundle cannot run off the end of the token.
                        val x = op.a % len
                        val y = if (op.b < 0) x else op.b % len
                        if (x != y) {
                            val t = a[x]
                            a[x] = a[y]
                            a[y] = t
                        }
                    }
                }
            }
        }
        return a.toString()
    }

    // ---- player JS + transform ----------------------------------------------------------------

    enum class OpKind { REVERSE, SPLICE, SWAP }

    /** One array operation: `reverse()`, `splice(0, a)`, or a swap of index [a] with index [b]. */
    data class Op(val kind: OpKind, val a: Int = 0, val b: Int = 0)

    /** Ops per player build id. EMPTY means "this bundle hides its transform", not "there are none". */
    private val opsByBuild = ConcurrentHashMap<String, List<Op>>()

    /**
     * Build ids whose bundle could not be read, and the moment that ban expires. A watch-page payload
     * hands over thirty ciphered formats at once; without this window each of them would fetch the same
     * 1.5 MB bundle again after one CDN blip.
     */
    private val unreadableUntil = ConcurrentHashMap<String, Long>()

    private const val UNREADABLE_RETRY_MS = 60_000L

    /**
     * The transform for a player bundle, fetched and decompiled at most once per build id.
     * [fetcher] is injected so HTTP policy stays in one place and a body can be fed in directly.
     */
    fun opsFor(jsUrl: String?, fetcher: (String) -> String?): List<Op> {
        val url = jsUrl?.trim().orEmpty()
        if (url.isBlank()) return emptyList()
        val build = buildId(url)
        opsByBuild[build]?.let { return it }
        val deadline = unreadableUntil[build] ?: 0L
        if (deadline > System.currentTimeMillis()) {
            Log.w(TAG, "sig: build $build bundle unreadable this round; retry after $deadline")
            return emptyList()
        }
        val js = try {
            fetcher(url)
        } catch (t: Throwable) {
            Log.w(TAG, "sig: player JS fetch failed for $build", t)
            null
        }
        if (js.isNullOrBlank()) {
            // A failed read is held briefly instead of either retried per format or remembered forever:
            // the next resolve after the window may reach the CDN fine.
            unreadableUntil[build] = System.currentTimeMillis() + UNREADABLE_RETRY_MS
            return emptyList()
        }
        unreadableUntil.remove(build)
        val ops = extractOps(js)
        opsByBuild[build] = ops
        Log.i(TAG, "sig: build $build exposes ${ops.size} signature op(s)")
        return ops
    }

    /** `/s/player/<build>/…` is the only stable build identifier a bundle URL carries. */
    fun buildId(jsUrl: String): String =
        PLAYER_BUILD.find(jsUrl)?.groupValues?.get(1) ?: jsUrl.hashCode().toString()

    /** Where this payload's own player lives: `assets.js`, then `PLAYER_JS_URL`, then a script tag. */
    fun playerJsUrl(root: JSONObject, html: String? = null): String? {
        pick(root.optJSONObject("assets")?.optString("js", ""))?.let { return it }
        return html?.let { playerJsFromHtml(it) }
    }

    /**
     * The bundle a page loads, from `PLAYER_JS_URL` or the `/s/player/<build>/…base.js` script tag.
     * Measured on both the desktop and the mobile watch page of build b559f50c: neither payload carries
     * an `assets` block, so this is the only way to know which bundle its ciphers belong to.
     */
    fun playerJsFromHtml(html: String): String? {
        PLAYER_JS_URL_JSON.find(html)?.groupValues?.getOrNull(1)?.let { pick(it) }?.let { return it }
        return PLAYER_SCRIPT.find(html)?.groupValues?.getOrNull(1)?.let { "https://www.youtube.com$it" }
    }

    /**
     * The bundle belonging to the payload [fetchWatchPage] returned for this video, or null if that
     * read never happened. Innertube payloads name their own player; the watch page does not, so the
     * answer is remembered next to it instead of re-fetching a 1.5 MB page.
     */
    fun watchPlayerJs(videoId: String): String? = jsByVideo[videoId.trim()]

    private val jsByVideo = ConcurrentHashMap<String, String>()

    private val PLAYER_BUILD = Regex("""/s/player/([A-Za-z0-9_.-]+)/""")
    private val PLAYER_JS_URL_JSON = Regex("\"PLAYER_JS_URL\":\"([^\"]+)\"")
    private val PLAYER_SCRIPT = Regex("src=\"(/s/player/[A-Za-z0-9_.-]+/[^\"]+\\.js)\"")

    private fun pick(u: String?): String? {
        val s = u?.trim()?.replace("\\u0026", "&") ?: return null
        if (s.isEmpty()) return null
        return when {
            s.startsWith("//") -> "https:$s"
            s.startsWith("/") -> "https://www.youtube.com$s"
            s.startsWith("http") -> s
            else -> null
        }
    }

    private fun fetchPlayerJs(url: String): String? {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(url).openConnection() as HttpURLConnection
            conn.requestMethod = "GET"
            conn.connectTimeout = 15_000
            conn.readTimeout = 25_000
            conn.useCaches = false
            conn.setRequestProperty("User-Agent", WATCH_UA)
            conn.setRequestProperty("Accept-Encoding", "identity")
            if (conn.responseCode != 200) {
                Log.w(TAG, "sig: player JS answered HTTP ${conn.responseCode}")
                null
            } else {
                readCapped(conn, MAX_JS_BYTES)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "sig: player JS fetch failed", t)
            null
        } finally {
            try {
                conn?.disconnect()
            } catch (t: Throwable) {
                // already closed
            }
        }
    }

    /** Read a body but never past [cap] characters, so a stalled connection cannot grow the heap. */
    private fun readCapped(conn: HttpURLConnection, cap: Int): String {
        conn.inputStream.use { raw ->
            val r = raw.bufferedReader()
            val sb = StringBuilder(1 shl 16)
            val buf = CharArray(8192)
            var n = r.read(buf)
            while (n > 0 && sb.length < cap) {
                sb.append(buf, 0, n)
                n = r.read(buf)
            }
            return sb.toString()
        }
    }

    // ---- transform decompile ------------------------------------------------------------------

    /**
     * Ordered operations the bundle applies to a signature token. Two families are recognised:
     *
     *  - the classic one, where a named function is applied to the `sig` parameter and its body is
     *    plain array code — `function(a){a.reverse();a.splice(0,2);var b=a[0];a[0]=a[5];a[5]=b;
     *    return a.join("")}` — which is what yt-dlp and Invidious have extracted for years;
     *  - the modern one, where those three primitives sit in a lookup table (`{TP:…, DH:…, AD:…}`) and
     *    a driver calls them through it with literal arguments inside a `u = s.split("") … u.join("")`
     *    sandwich.
     *
     * A driver whose member names or arguments are computed at run time — `N_[aa[r^5064]](u,1)`, which
     * is exactly what build b559f50c ships — matches neither form, so the answer is an empty list
     * rather than a guessed order. Callers must treat empty as "not solvable on this build".
     */
    fun extractOps(js: String): List<Op> {
        if (js.isBlank()) return emptyList()

        // --- classic: the function named beside the `sig` parameter ------------------------------
        val names = LinkedHashSet<String>()
        for (pat in SIG_MARKERS) {
            pat.find(js)?.groupValues?.getOrNull(1)?.let { name ->
                if (name.isNotBlank()) names.add(name)
            }
        }
        for (name in names) {
            val found = bodyOf(js, name) ?: continue
            val ops = opsFromBody(found.second, found.first)
            if (ops.isNotEmpty()) return ops
        }

        // --- modern: primitives table + a driver calling it with literal arguments ---------------
        val prim = primitiveTable(js)
        if (prim.isEmpty()) return emptyList()
        var best: List<Op> = emptyList()
        for (m in SPLIT_JOIN.findAll(js)) {
            val arr = m.groupValues[1]
            val ops = orderedCalls(m.groupValues[2], arr, prim)
            if (ops.size > best.size) best = ops
        }
        if (best.size >= 2) return best

        // --- last resort: any single-parameter function that reverses and rejoins an array --------
        // The markers around a transform move more often than its body does, so the shape is matched
        // directly. `.join(` keeps unrelated `list.reverse()` calls out of the answer.
        for (m in FN_WITH_PARAM.findAll(js)) {
            val param = m.groupValues[1]
            val body = braceBodyAt(js, js.indexOf('{', m.range.last)) ?: continue
            if (body.length > 3000) continue
            val ops = opsFromBody(body, param)
            if (ops.size > best.size) best = ops
        }
        return best
    }

    private val SIG_MARKERS = listOf(
        Regex("\"sig\"\\s*&&\\s*(?:[\\w$.]+\\s*\\(\\s*)?(\\w+)\\s*\\("),
        Regex("\\.get\\(\\s*\"sig\"\\s*\\)[^;{}]{0,80}?(\\w+)\\s*\\("),
        Regex("\"signature\"\\s*[,:]\\s*(\\w+)\\s*\\("),
        Regex("[ ,{]signature\\s*[=:]\\s*(\\w+)\\s*\\("),
    )
    private val SPLIT_JOIN = Regex("""(\w+)\s*=\s*\w+\.split\(""\)([\s\S]{0,900}?)\1\.join\(""\)""")
    private val FN_WITH_PARAM = Regex("""function\s*\w*\s*\(\s*(\w+)\s*\)\s*\{""")

    /** `NAME:function(a,b){a.splice(0,b)}`, `NAME:function(a){a.reverse()}` and the swap twin. */
    private fun primitiveTable(js: String): Map<String, OpKind> {
        val out = HashMap<String, OpKind>()
        SPLICE_PRIM.findAll(js).forEach { out[it.groupValues[1]] = OpKind.SPLICE }
        REVERSE_PRIM.findAll(js).forEach { out[it.groupValues[1]] = OpKind.REVERSE }
        SWAP_PRIM.findAll(js).forEach { out[it.groupValues[1]] = OpKind.SWAP }
        return out
    }

    private val SPLICE_PRIM = Regex(
        """([A-Za-z_$]{1,4})\s*:\s*function\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*\{\s*\2\s*\.\s*splice\s*\(\s*0\s*,\s*\3\s*\)\s*\}"""
    )
    private val REVERSE_PRIM = Regex(
        """([A-Za-z_$]{1,4})\s*:\s*function\s*\(\s*(\w+)\s*\)\s*\{\s*\2\s*\.\s*reverse\s*\(\s*\)\s*\}"""
    )
    private val SWAP_PRIM = Regex(
        """([A-Za-z_$]{1,4})\s*:\s*function\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*\{var (\w+)=(\w+)\[0\];\5\[0\]=\5\[\3%\5\.length\];\5\[\3%\5\.length\]=\4\}"""
    )

    /** The table calls inside one `split("")` … `join("")` sandwich, in written order. */
    private fun orderedCalls(window: String, arr: String, prim: Map<String, OpKind>): List<Op> {
        val call = Regex("""\.([A-Za-z_$]{1,4})\s*\(\s*${Regex.escape(arr)}\s*(?:,\s*(-?\d+))?\s*\)""")
        val out = ArrayList<Op>()
        for (m in call.findAll(window)) {
            val kind = prim[m.groupValues[1]] ?: continue
            val arg = m.groupValues.getOrNull(2)?.takeIf { it.isNotEmpty() }?.toIntOrNull()
            when (kind) {
                OpKind.REVERSE -> out.add(Op(OpKind.REVERSE))
                OpKind.SPLICE -> if (arg != null) out.add(Op(OpKind.SPLICE, a = arg))
                OpKind.SWAP -> if (arg != null) out.add(Op(OpKind.SWAP, a = 0, b = arg))
            }
        }
        return out
    }

    /** The definition body of [name] plus the parameter name it was declared with. */
    private fun bodyOf(js: String, name: String): Pair<String, String>? {
        val esc = Regex.escape(name)
        for (pat in listOf(
            Regex("function\\s+$esc\\s*\\(\\s*(\\w+)\\s*\\)\\s*\\{"),
            Regex("$esc\\s*=\\s*function\\s*\\(\\s*(\\w+)\\s*\\)\\s*\\{"),
            Regex("$esc\\s*:\\s*function\\s*\\(\\s*(\\w+)\\s*\\)\\s*\\{"),
        )) {
            val m = pat.find(js) ?: continue
            val body = braceBodyAt(js, js.indexOf('{', m.range.last)) ?: continue
            if (body.length < 4000) return Pair(m.groupValues[1], body)
        }
        return null
    }

    /** Body of the `{` at [open], or null when it is huge or unbalanced. */
    private fun braceBodyAt(js: String, open: Int): String? {
        if (open < 0) return null
        var depth = 0
        var i = open
        while (i < js.length && i - open < 6000) {
            when (js[i]) {
                '{' -> depth++
                '}' -> {
                    depth--
                    if (depth == 0) return js.substring(open + 1, i)
                }
            }
            i++
        }
        return null
    }

    /**
     * The operations inside one function body, in the order the bundle writes them. A body that never
     * rejoins its array into a string is rejected outright — that filter is what keeps unrelated
     * `this.j.reverse()` and `host.split(".").reverse()` helpers out of the answer.
     */
    private fun opsFromBody(body: String, varName: String): List<Op> {
        if (varName.isBlank() || !body.contains(".join(")) return emptyList()
        val v = Regex.escape(varName)
        val found = ArrayList<Pair<Int, Op>>()
        Regex("$v\\s*\\.\\s*reverse\\s*\\(\\s*\\)").findAll(body)
            .forEach { found.add(Pair(it.range.first, Op(OpKind.REVERSE))) }
        Regex("$v\\s*\\.\\s*splice\\s*\\(\\s*0\\s*,\\s*(\\d+)\\s*\\)").findAll(body)
            .forEach { found.add(Pair(it.range.first, Op(OpKind.SPLICE, it.groupValues[1].toIntOrNull() ?: 0))) }
        SWAP_TEMP.findAll(body).forEach { m ->
            if (m.groupValues[2] != varName) return@forEach
            val read = m.groupValues[3].toIntOrNull() ?: return@forEach
            val write = m.groupValues[4].toIntOrNull() ?: return@forEach
            val other = m.groupValues[5].toIntOrNull() ?: return@forEach
            val back = m.groupValues[6].toIntOrNull() ?: return@forEach
            if (read == write && other == back) found.add(Pair(m.range.first, Op(OpKind.SWAP, read, other)))
        }
        return found.sortedBy { it.first }.map { it.second }
    }

    /** `var b=a[i];a[i]=a[j];a[j]=b` — the only swap form whose arguments are static numbers. */
    private val SWAP_TEMP = Regex(
        """(?:var\s+)?([A-Za-z_$][\w$]*)\s*=\s*(\w+)\[(\d+)\]\s*[;,]\s*\2\[(\d+)\]\s*=\s*\2\[(\d+)\]""" +
            """\s*[;,]\s*\2\[(\d+)\]\s*=\s*\1"""
    )
}
