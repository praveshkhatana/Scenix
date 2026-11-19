package com.scenix.tv.core

import android.content.Context
import android.util.Log
import com.scenix.tv.R
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.ThreadFactory
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * One addon this TV pulls content from, exactly as the owner configured it: a name to read in
 * Settings and the manifest URL they pasted. Nothing here is a constant — a build ships no addons,
 * so an empty list is a normal state and the UI says so instead of inventing shelves.
 *
 * The addon carries its own configuration in the URL path (that is how every community addon ships
 * it), so the base for every request is the manifest URL with `/manifest.json` removed, never the
 * origin.
 */
data class AddonSpec(
    val id: String,
    val name: String,
    val manifestUrl: String,
    val enabled: Boolean = true,
) {
    private companion object {
        const val TAG = "ScenixAddon"
    }

    /** Everything but `/manifest.json`: the base every catalog/meta/stream path hangs off. */
    fun base(): String {
        // Use the same normalized public address the client validates before every request. A
        // legacy malformed entry therefore cannot turn a later `/catalog` interpolation into a
        // request to a different authority.
        val manifest = AddonClient.canonicalManifestUrl(manifestUrl) ?: return ""
        val uri = try { URI(manifest) } catch (t: Throwable) { Log.w(TAG, "addon base: malformed manifest URL", t); return "" }
        val manifestPath = uri.rawPath.orEmpty().trimEnd('/')
        val basePath = if (manifestPath.endsWith("/manifest.json", true)) {
            manifestPath.dropLast("/manifest.json".length).trimEnd('/')
        } else manifestPath
        val host = uri.host?.let { if (it.contains(':')) "[$it]" else it } ?: return ""
        val port = if (uri.port >= 0) ":${uri.port}" else ""
        return "${uri.scheme}://$host$port$basePath"
    }

    /**
     * A protocol route under this configured manifest. Query configuration remains attached to every
     * community request instead of being accidentally embedded between `manifest.json` and the
     * route path; path-based configuration keeps its existing layout unchanged.
     */
    fun endpoint(route: String): String {
        val manifest = AddonClient.canonicalManifestUrl(manifestUrl) ?: return ""
        val uri = try { URI(manifest) } catch (t: Throwable) { Log.w(TAG, "addon endpoint: malformed manifest URL", t); return "" }
        val manifestPath = uri.rawPath.orEmpty().trimEnd('/')
        val basePath = if (manifestPath.endsWith("/manifest.json", true)) {
            manifestPath.dropLast("/manifest.json".length).trimEnd('/')
        } else manifestPath.trimEnd('/')
        val path = (basePath + "/" + route.trimStart('/')).ifBlank { "/" }
        val host = uri.host?.let { if (it.contains(':')) "[$it]" else it } ?: return ""
        val port = if (uri.port >= 0) ":${uri.port}" else ""
        val query = uri.rawQuery?.let { "?$it" } ?: ""
        return "${uri.scheme}://$host$port$path$query"
    }
}

/**
 * What one add-on said about itself, projected through [AddonManifestDomain].  The legacy JSON
 * accessors stay here for LocalHub callers, while new standalone routes can use the typed request
 * planner.  No caller needs to interpolate a manifest-supplied route segment directly.
 */
class AddonManifest(val spec: AddonSpec, val body: JSONObject) {
    val domain: AddonManifestDomain = AddonManifestDomain.parse(body)

    /** Backward-compatible projection for existing LocalHub code. */
    val resources: Map<String, JSONArray> = LinkedHashMap<String, JSONArray>().apply {
        domain.resources.forEach { resource ->
            put(resource.name, JSONArray().apply { resource.types.forEach { put(it) } })
        }
        // The protocol treats catalog declarations as the capability for catalog/addon_catalog
        // routes. Older standalone code consults this map, so expose those derived capabilities
        // without requiring a redundant resources[] declaration in otherwise valid manifests.
        if (domain.catalogs.isNotEmpty()) putIfAbsent("catalog", JSONArray())
        if (domain.addonCatalogs.isNotEmpty()) putIfAbsent("addon_catalog", JSONArray())
    }

    /** Backward-compatible raw catalogue rows; route planning uses [catalogRequest] instead. */
    val catalogs: List<JSONObject> = domain.catalogs.mapNotNull { it.raw }

    /** Source-directory descriptors remain distinct from content catalogues. */
    val addonCatalogs: List<AddonCatalogSpec> get() = domain.addonCatalogs
    val configuration: AddonConfigurationHints get() = domain.configuration

    fun has(resource: String): Boolean = resources.keys.any { it.equals(resource.trim(), ignoreCase = true) }

    /** The types this addon answers for one resource, or empty when it does not restrict them. */
    fun types(resource: String): List<String> {
        val declared = domain.types(resource)
        if (declared.isNotEmpty()) return declared
        return when {
            resource.equals("catalog", ignoreCase = true) -> domain.catalogs.map { it.type }.distinct()
            resource.equals("addon_catalog", ignoreCase = true) -> domain.addonCatalogs.map { it.type }.distinct()
            else -> emptyList()
        }
    }

    /** Catalogs that answer a text search, which is what the search screen needs. */
    fun searchableCatalogs(): List<JSONObject> = domain.searchableCatalogs().mapNotNull { it.raw }

    fun catalogRequest(type: String, catalogId: String, legacyExtra: String): AddonRequest? =
        domain.planLegacyCatalog(type, catalogId, legacyExtra)

    fun metaRequest(type: String, remoteId: String): AddonRequest? = domain.planMeta(type, remoteId)

    fun streamRequest(type: String, remoteId: String): AddonRequest? = domain.planStreams(type, remoteId)

    fun subtitleRequest(type: String, remoteId: String, language: String): AddonRequest? =
        domain.planSubtitles(type, remoteId, language)
}

/**
 * The addon protocol over plain HTTP, plus the on-device JSON cache (standalone mode
 * Rule 2: standalone "talks to addons directly, keeps its own cache and DB on device").
 *
 * Same shape as the hub's addon host, deliberately: `manifest`, `catalog`, `meta`, `stream`,
 * `subtitles`. Everything the home screen asks for is cache-first — a fresh-enough answer comes back
 * immediately and a refresh is kicked off in the background, so a slow addon costs a shorter shelf,
 * never a hung TV. Only a detail page or a Play press waits for a live answer.
 *
 * Cache lives under `filesDir`, so it survives a restart, costs nothing to clear, and never touches
 * another app's storage. One file per URL: `{ at, url, body }`.
 */
class AddonClient(appContext: Context) {

    /**
     * The application context, kept for the life of this client. A constructor parameter is visible only
     * while the object is being built, so anything that asks a question later — which Hub address this
     * household paired with, which strings this build ships — needs this holder. It is the application
     * context rather than whatever screen created the client, so no Activity can be held past its own life.
     */
    private val context = appContext.applicationContext

    private val dir = File(context.filesDir, "scenix/addon-cache").apply { mkdirs() }

    /**
     * Background refreshes run here while the page the viewer is looking at keeps its answer. Two
     * threads were enough when a household had three sources; with a dozen installed, one slow host
     * holding a thread means the rails behind it wait for a queue instead of fetching in parallel.
     */
    private val pool = java.util.concurrent.Executors.newFixedThreadPool(4, ThreadFactory { r ->
        Thread(r, "scenix-addon").apply { isDaemon = true }
    })

    /** When each source last told this TV to stop asking, and when it last failed to answer at all. */
    private val refusedUntil = HashMap<String, Long>()
    private val silentUntil = HashMap<String, Long>()

    /**
     * The Hub origins this television is configured to talk to, as `host:port`.
     *
     * A Hub is itself an add-on — it answers `/manifest.json`, `/catalog/…` and `/meta/…` on its own
     * address — so the sources a household installed on the Hub can be installed here by pointing at
     * the Hub. Those addresses are LAN, which [publicEndpoint] refuses by design, so a paired Hub gets
     * exactly one exception: an endpoint whose authority is the same host AND port the app already
     * treats as its Hub (the selected address, or when nothing is selected the last one that answered
     * plus the ones the LAN announced — the same list `HubWatch`/`HubEndpoint` probe; the build ships
     * no default addresses). It is keyed on the authority, never on the address class: `192.168.0.99`
     * stays blocked while this TV's Hub is the household box, and a loopback Hub origin is dropped here
     * because that would mean the television fetching from itself.
     */
    private fun hubAuthorities(): Set<String> = try {
        val prefs = Prefs(context)
        prefs.hubUrlCandidates(context.getString(R.string.hub_urls))
            .mapNotNull { canonicalHttpUri(it.trim()) }
            .filter { !isLoopbackHost(it.host.orEmpty()) }
            .map { authorityOf(it) }
            .filter { it.isNotBlank() }
            .toSet()
    } catch (t: Throwable) {
        Log.w(TAG, "hub authority list unavailable", t)
        emptySet()
    }

    /** Fetch a manifest. `wait` = block this thread for the answer; otherwise cache-only. */
    fun manifest(spec: AddonSpec, wait: Boolean, ttlMs: Long): AddonManifest? {
        val o = json(spec.manifestUrl, wait, ttlMs) ?: return null
        return AddonManifest(spec, o)
    }

    fun catalog(am: AddonManifest, type: String, remoteCatalogId: String, extra: String, wait: Boolean, ttlMs: Long): JSONArray? {
        val request = am.catalogRequest(type, remoteCatalogId, extra) ?: return null
        val url = am.spec.endpoint(request.relativePath)
        val o = json(url, wait, ttlMs) ?: return null
        return o.optJSONArray("metas")
    }

    fun meta(am: AddonManifest, type: String, remoteId: String, wait: Boolean, ttlMs: Long): JSONObject? {
        val request = am.metaRequest(type, remoteId) ?: return null
        val url = am.spec.endpoint(request.relativePath)
        return json(url, wait, ttlMs)?.optJSONObject("meta")
    }

    fun streams(am: AddonManifest, type: String, remoteId: String, wait: Boolean, ttlMs: Long): JSONArray? {
        val request = am.streamRequest(type, remoteId) ?: return null
        val url = am.spec.endpoint(request.relativePath)
        return json(url, wait, ttlMs)?.optJSONArray("streams")
    }

    fun subtitles(am: AddonManifest, type: String, remoteId: String, lang: String, wait: Boolean, ttlMs: Long): JSONArray? {
        val request = am.subtitleRequest(type, remoteId, lang) ?: return null
        val url = am.spec.endpoint(request.relativePath)
        return json(url, wait, ttlMs)?.optJSONArray("subtitles")
    }

    // ---- cache + fetch ---------------------------------------------------------------------

    private fun fileFor(url: String): File = File(dir, sha1(url) + ".json")

    /** A cache entry as held in memory: the file it came from, and what that file said. */
    private data class Cached(val stamp: String, val at: Long, val body: JSONObject?)

    /**
     * The parsed form of the entries a page is reading right now, smallest first out. One home build
     * asks for the same catalog files over and over — once per shelf, then again for every Continue or
     * My-list tile it can fill from what this TV already met — and each ask used to be a file read plus
     * a JSON parse of up to two megabytes, with every other thread waiting on this lock while it
     * happened. An entry leaves the memo when its file changes or goes away, so a refresh is still seen
     * by the next ask; the memo itself is deliberately short, because this is a television's memory.
     */
    private val memo = object : LinkedHashMap<String, Cached>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: Map.Entry<String, Cached>): Boolean = size > MEMO_ENTRIES
    }

    @Synchronized
    private fun readCache(url: String): Pair<Long, JSONObject?>? {
        val f = fileFor(url)
        if (!f.isFile) {
            memo.remove(url)
            return null
        }
        val stamp = f.length().toString() + "@" + f.lastModified()
        memo[url]?.let { if (it.stamp == stamp) return it.at to it.body }
        return try {
            val o = JSONObject(f.readText(Charsets.UTF_8))
            val entry = Cached(stamp, o.optLong("at", 0L), o.optJSONObject("body"))
            memo[url] = entry
            entry.at to entry.body
        } catch (t: Throwable) {
            f.delete()
            memo.remove(url)
            null
        }
    }

    @Synchronized
    private fun writeCache(url: String, body: JSONObject) {
        try {
            val tmp = File(dir, sha1(url) + ".tmp")
            tmp.writeText(JSONObject().put("at", System.currentTimeMillis()).put("url", url).put("body", body).toString())
            val target = fileFor(url)
            if (!tmp.renameTo(target)) { target.delete(); tmp.renameTo(target) }
            memo.remove(url)   // the next read reparses what was just written
        } catch (t: Throwable) {
            // A configured manifest path may contain source-specific configuration; it is never a
            // useful diagnostic to print it to a shared device log.
            Log.w(TAG, "add-on cache write failed", t)
        }
        pruneIfNeeded()
    }

    /**
     * One file per URL is a simple rule, and without any limit at all it slowly fills the flash of a TV
     * that also stores its own library — a full disk is felt as an app that cannot remember anything
     * between launches. Oldest entries go first, off the request thread, with room left so a normal
     * browse never spends its time pruning.
     */
    private fun pruneIfNeeded() {
        val files = try {
            dir.listFiles()?.filter { it.isFile && it.name.endsWith(".json") } ?: return
        } catch (t: Throwable) {
            return
        }
        if (files.size <= MAX_CACHE_FILES) return
        val oldest = files.sortedBy { it.lastModified() }.take(files.size - KEEP_CACHE_FILES)
        try {
            pool.execute {
                var freed = 0L
                var dropped = 0
                for (f in oldest) {
                    try {
                        val url = urlOf(f)
                        if (f.delete()) {
                            freed += f.length()
                            dropped++
                            memo.remove(url)
                        }
                    } catch (t: Throwable) {
                        // A file another thread is mid-rewriting is not worth a warning; the next ask re-reads it.
                    }
                }
                Log.i(
                    TAG, "shelf-perf: addon-cache pruned files=" + oldest.size +
                        " kept=" + KEEP_CACHE_FILES + " freedKb=" + (freed / 1024L)
                )
            }
        } catch (t: Throwable) {
            Log.w(TAG, "add-on cache prune rejected", t)
        }
    }

    /** The URL a cache file was written for, read from its own header without parsing the whole body. */
    private fun urlOf(f: File): String = try {
        val head = f.readText(Charsets.UTF_8).take(4096)
        val key = "\"url\":\""
        val from = head.indexOf(key)
        if (from < 0) "" else {
            val start = from + key.length
            val end = head.indexOf('"', start)
            if (end < 0) "" else head.substring(start, end)
        }
    } catch (t: Throwable) {
        ""
    }

    /**
     * The whole caching rule in one place: a fresh entry answers at once; a stale one answers and
     * refreshes behind you; nothing cached answers only when the caller is willing to wait.
     */
    private fun json(url: String, wait: Boolean, ttlMs: Long): JSONObject? {
        // A persisted cache is not a trust exception. Validate before reading it so an old or
        // hand-edited settings file cannot make the app reuse data for a loopback/LAN endpoint.
        val safeUrl = publicEndpointFor(url, hubAuthorities())?.uri?.toString() ?: return null
        val hit = readCache(safeUrl)
        if (hit != null) {
            val age = System.currentTimeMillis() - hit.first
            val fresh = age < ttlMs
            if (fresh || !wait) {
                if (!fresh) {
                    // The page shows what this source said earlier tonight while the new answer is
                    // fetched; `shelf-perf:` records that choice so a slow upstream is visible as a
                    // served-but-older rail rather than a missing one.
                    Log.i(TAG, "shelf-perf: addon served remembered host=${hostLabel(safeUrl)} ageMs=$age")
                    refresh(safeUrl)   // answer now, be right next time
                }
                return hit.second
            }
        }
        if (!wait) { refresh(safeUrl); return null }
        val started = System.currentTimeMillis()
        val body = fetchBounded(safeUrl)
        Log.i(
            TAG, "shelf-perf: addon waited host=${hostLabel(safeUrl)} ms=" +
                (System.currentTimeMillis() - started) + " answered=" + (body != null) +
                " kept=" + (body == null && hit != null)
        )
        if (body != null) writeCache(safeUrl, body)
        return body ?: hit?.second
    }

    /**
     * A manifest install may wait on a hostname the TV cannot resolve. `connectTimeout` covers a
     * reachable host that is slow, not a DNS resolver that never answers, and a setup request must not
     * hang the page behind it. Run the fetch on its own daemon thread and stop waiting after the same
     * budget a home shelf would spend.
     */
    private fun fetchBounded(url: String): JSONObject? {
        var result: JSONObject? = null
        val t = Thread({ result = fetch(url) }, "scenix-addon-fetch").apply { isDaemon = true }
        t.start()
        try {
            t.join(ADDON_WAIT_MS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        // DNS and old platform HTTP stacks do not always honour an interrupt immediately, but do
        // request one once the caller's budget is spent. The thread is daemonized, so it can never
        // keep the TV process alive after a failed upstream.
        if (t.isAlive) t.interrupt()
        return result
    }

    private fun refresh(url: String) {
        try {
            pool.execute { fetch(url)?.let { writeCache(url, it) } }
        } catch (t: Throwable) {
            Log.w(TAG, "add-on refresh rejected", t)
        }
    }

    /**
     * One deliberately small HTTP boundary for standalone add-ons. The resolved public address is
     * carried through to the actual socket connect: `HttpURLConnection` would resolve the hostname
     * a second time after our check, leaving a DNS-rebinding window. HTTPS keeps the hostname for
     * SNI and certificate verification while its TCP socket remains pinned to that checked address.
     */
    private fun fetch(rawUrl: String): JSONObject? {
        var endpoint = publicEndpointFor(rawUrl, hubAuthorities()) ?: return null
        val deadline = System.currentTimeMillis() + ADDON_WAIT_MS
        for (hop in 0..MAX_REDIRECTS) {
            val response = fetchPinned(endpoint, deadline) ?: return null
            if (response.status in 300..399) {
                if (hop >= MAX_REDIRECTS) {
                    Log.w(TAG, "add-on redirect limit reached")
                    return null
                }
                val next = try { response.headers["location"]?.let { endpoint.uri.resolve(it) } }
                    catch (t: Throwable) { Log.w(TAG, "add-on redirect location could not be resolved", t); null }
                endpoint = next?.let { publicEndpointFor(it.toString(), hubAuthorities()) } ?: run {
                    Log.w(TAG, "add-on redirect was not a public HTTP(S) endpoint")
                    return null
                }
                continue
            }
            if (response.status !in 200..299) {
                Log.w(TAG, "add-on returned HTTP ${response.status}")
                // A source that answers 401/403/429 is telling us to stop asking, not that it is down.
                // The hub keeps the same ledger (hub/core/addons.js `rateLimited`) and shows it on its
                // shelf; this TV records its own so the shelf can say "refusing" rather than guess.
                if (response.status == 429 || response.status == 401 || response.status == 403) {
                    noteRefused(endpoint.uri.host.orEmpty(), System.currentTimeMillis() + REFUSAL_BACKOFF_MS)
                }
                return null
            }
            return try {
                JSONObject(String(response.body, Charsets.UTF_8))
            } catch (t: Throwable) {
                Log.w(TAG, "add-on did not return JSON", t)
                null
            }
        }
        return null
    }

    /** Try the validated DNS answers in resolver order; none is ever re-resolved by a socket. */
    private fun fetchPinned(endpoint: PublicEndpoint, deadline: Long): AddonResponse? {
        for (address in endpoint.addresses) {
            val remaining = deadline - System.currentTimeMillis()
            if (remaining <= 0L) {
                Log.w(TAG, "add-on request timed out")
                return null
            }
            val timeout = remaining.coerceIn(250L, CONNECT_TIMEOUT_MS.toLong()).toInt()
            val response = fetchPinnedAddress(endpoint.uri, address, timeout)
            if (response != null) return response
        }
        noteSilent(endpoint.uri.host.orEmpty(), System.currentTimeMillis() + SILENCE_BACKOFF_MS)
        Log.w(TAG, "add-on request failed")
        return null
    }

    /**
     * Direct HTTP/1.1 GET over a checked address. Add-ons need only JSON GETs, so this narrow reader
     * is intentionally smaller than a browser: no cookies, proxies, auth retries, compression or
     * connection reuse can create a second network path around the checked endpoint.
     */
    private fun fetchPinnedAddress(uri: URI, address: InetAddress, timeout: Int): AddonResponse? {
        val port = if (uri.port >= 0) uri.port else if (uri.scheme.equals("https", true)) 443 else 80
        val rawSocket = Socket()
        var transport: Socket = rawSocket
        try {
            rawSocket.connect(InetSocketAddress(address, port), timeout)
            rawSocket.soTimeout = timeout
            if (uri.scheme.equals("https", true)) {
                val host = uri.host ?: return null
                val tlsFactory = SSLSocketFactory.getDefault() as? SSLSocketFactory ?: return null
                val tlsSocket = (tlsFactory.createSocket(rawSocket, host, port, true) as? SSLSocket) ?: return null
                tlsSocket.soTimeout = timeout
                // API 26 is our floor. Explicit SNI avoids falling back to the numeric pinned address
                // on TLS providers that do not infer it from the factory's host argument.
                if (!isIpLiteral(host)) {
                    try {
                        val params = tlsSocket.sslParameters
                        params.serverNames = listOf(SNIHostName(host))
                        tlsSocket.sslParameters = params
                    } catch (t: Throwable) {
                        Log.w(TAG, "add-on TLS SNI parameter set failed", t)
                        // The factory still received `host`; an older provider may set SNI there.
                    }
                }
                tlsSocket.startHandshake()
                if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, tlsSocket.session)) {
                    Log.w(TAG, "add-on TLS hostname verification failed")
                    return null
                }
                transport = tlsSocket
            }
            val target = (uri.rawPath?.ifBlank { "/" } ?: "/") +
                (uri.rawQuery?.let { "?$it" } ?: "")
            val request = buildString {
                append("GET ").append(target).append(" HTTP/1.1\r\n")
                append("Host: ").append(hostHeader(uri)).append("\r\n")
                append("Accept: application/json\r\n")
                append("Accept-Encoding: identity\r\n")
                append("User-Agent: Scenix/0.2 (Android TV)\r\n")
                append("Connection: close\r\n\r\n")
            }
            transport.getOutputStream().apply {
                write(request.toByteArray(Charsets.ISO_8859_1))
                flush()
            }
            return readHttpResponse(BufferedInputStream(transport.getInputStream()))
        } catch (t: Throwable) {
            Log.w(TAG, "add-on pinned request failed", t)
            return null
        } finally {
            try { transport.close() } catch (_: Throwable) { }
            if (transport !== rawSocket) try { rawSocket.close() } catch (_: Throwable) { }
        }
    }

    private data class AddonResponse(val status: Int, val headers: Map<String, String>, val body: ByteArray)

    /** Parse one HTTP/1.1 response with independently bounded headers, chunks and body. */
    private fun readHttpResponse(input: InputStream): AddonResponse? {
        val head = readHeaderBlock(input) ?: return null
        val lines = String(head, Charsets.ISO_8859_1).split("\r\n")
        val status = Regex("^HTTP/\\d(?:\\.\\d)?\\s+(\\d{3})(?:\\s|$)").find(lines.firstOrNull().orEmpty())
            ?.groupValues?.getOrNull(1)?.toIntOrNull() ?: return null
        val headers = LinkedHashMap<String, String>()
        for (line in lines.drop(1)) {
            if (line.isBlank()) break
            val colon = line.indexOf(':')
            if (colon <= 0) return null
            val key = line.substring(0, colon).trim().lowercase()
            val value = line.substring(colon + 1).trim()
            headers[key] = if (headers[key].isNullOrBlank()) value else headers[key] + "," + value
        }
        // A redirect/error body is never part of the add-on protocol. Neither are HTTP's
        // explicitly body-less 204/205 success responses. Do not wait for a server to close an
        // unframed keep-alive response before following/rejecting its status.
        if (status !in 200..299 || status == 204 || status == 205) {
            return AddonResponse(status, headers, ByteArray(0))
        }
        val encoding = headers["content-encoding"]?.trim()?.lowercase().orEmpty()
        if (encoding.isNotBlank() && encoding != "identity") return null
        val declared = headers["content-length"]?.toLongOrNull()
        if (declared != null && (declared < 0L || declared > MAX_RESPONSE_BYTES)) return null
        val transfer = headers["transfer-encoding"].orEmpty().lowercase()
        val body = when {
            transfer.split(',').any { it.trim() == "chunked" } -> readChunked(input)
            declared != null -> readExactly(input, declared)
            else -> readToEnd(input)
        } ?: return null
        return AddonResponse(status, headers, body)
    }

    private fun readHeaderBlock(input: InputStream): ByteArray? {
        val output = ByteArrayOutputStream()
        val marker = byteArrayOf('\r'.code.toByte(), '\n'.code.toByte(), '\r'.code.toByte(), '\n'.code.toByte())
        var matched = 0
        while (output.size() < MAX_HEADER_BYTES) {
            val next = input.read()
            if (next < 0) return null
            output.write(next)
            if (next == (marker[matched].toInt() and 0xff)) {
                matched++
                if (matched == marker.size) return output.toByteArray()
            } else {
                matched = if (next == '\r'.code) 1 else 0
            }
        }
        return null
    }

    private fun readChunked(input: InputStream): ByteArray? {
        val output = ByteArrayOutputStream()
        while (true) {
            val line = readAsciiLine(input) ?: return null
            val chunkBytes = line.substringBefore(';').trim().toLongOrNull(16) ?: return null
            if (chunkBytes < 0L || output.size().toLong() + chunkBytes > MAX_RESPONSE_BYTES) return null
            if (chunkBytes == 0L) {
                // Consume trailer headers, still under the header ceiling, before returning the body.
                var trailerBytes = 0
                while (true) {
                    val trailer = readAsciiLine(input) ?: return null
                    trailerBytes += trailer.length
                    if (trailerBytes > MAX_HEADER_BYTES) return null
                    if (trailer.isBlank()) return output.toByteArray()
                }
            }
            val chunk = readExactly(input, chunkBytes) ?: return null
            output.write(chunk)
            if (input.read() != '\r'.code || input.read() != '\n'.code) return null
        }
    }

    private fun readAsciiLine(input: InputStream): String? {
        val output = ByteArrayOutputStream()
        while (output.size() < MAX_HEADER_BYTES) {
            val next = input.read()
            if (next < 0) return null
            if (next == '\n'.code) {
                val raw = output.toByteArray()
                val length = if (raw.lastOrNull() == '\r'.code.toByte()) raw.size - 1 else raw.size
                return String(raw, 0, length, Charsets.ISO_8859_1)
            }
            output.write(next)
        }
        return null
    }

    private fun readExactly(input: InputStream, size: Long): ByteArray? {
        if (size < 0L || size > MAX_RESPONSE_BYTES) return null
        val output = ByteArrayOutputStream(size.toInt())
        val buffer = ByteArray(8 * 1024)
        var remaining = size
        while (remaining > 0L) {
            val read = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
            if (read < 0) return null
            output.write(buffer, 0, read)
            remaining -= read.toLong()
        }
        return output.toByteArray()
    }

    private fun readToEnd(input: InputStream): ByteArray? {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8 * 1024)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (output.size().toLong() + read > MAX_RESPONSE_BYTES) return null
            output.write(buffer, 0, read)
        }
        return output.toByteArray()
    }

    private fun hostHeader(uri: URI): String {
        val host = uri.host.orEmpty()
        val text = if (host.contains(':')) "[$host]" else host
        val defaultPort = if (uri.scheme.equals("https", true)) 443 else 80
        return if (uri.port >= 0 && uri.port != defaultPort) "$text:${uri.port}" else text
    }

    /** Drop every cached answer — what "clear cache" in Settings does — and say how many went. */
    fun clearCache(): Int {
        var cleared = 0
        try { dir.listFiles()?.forEach { if (it.delete()) cleared++ } } catch (t: Throwable) { Log.w(TAG, "cache clear failed", t) }
        return cleared
    }

    /**
     * One row per answer this box is holding — whose address it is and when it arrived. The shelf report
     * counts these per source so a viewer can see what the TV already knows before pressing Play, the same
     * `cachedAnswers` / `cachedStreamAnswers` numbers a hub reports about its own memory. Only the head of
     * each file is read: a stream answer for a popular title is hundreds of kilobytes and the two fields
     * this needs are written first by [writeCache].
     */
    data class CacheRow(val url: String, val at: Long)

    @Synchronized
    fun cacheRows(): List<CacheRow> {
        val out = ArrayList<CacheRow>()
        try {
            for (f in dir.listFiles() ?: return out) {
                if (!f.isFile || !f.name.endsWith(".json")) continue
                val head = try {
                    // `readNBytes` is API 33; this box runs on older TVs, so read the cap by hand.
                    f.inputStream().use { ins ->
                        val buf = ByteArray(512)
                        var got = 0
                        while (got < buf.size) {
                            val n = ins.read(buf, got, buf.size - got)
                            if (n <= 0) break
                            got += n
                        }
                        String(buf, 0, got, Charsets.UTF_8)
                    }
                } catch (t: Throwable) { "" }
                val url = URL_FIELD.find(head)?.groupValues?.get(1) ?: continue
                val at = AT_FIELD.find(head)?.groupValues?.get(1)?.toLongOrNull() ?: f.lastModified()
                out += CacheRow(url, at)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "add-on cache scan failed", t)
        }
        return out
    }

    /**
     * Which sources last answered badly, and until when. This is the TV's equivalent of the hub's
     * `rateLimited` / `failing` ledgers: 401/403/429 means the host asked us to back off, a connect that
     * never completed means it is not there right now. The shelf report turns those into `refusing` /
     * `unreachable` with the remaining wait in `quietMs`, so "this source is quiet" is a measured statement
     * on both backends rather than a guess made from an empty screen.
     */
    @Synchronized
    internal fun noteRefused(host: String, untilMs: Long) {
        if (host.isEmpty()) return
        refusedUntil[host] = maxOf(refusedUntil[host] ?: 0L, untilMs)
    }

    @Synchronized
    internal fun noteSilent(host: String, untilMs: Long) {
        if (host.isEmpty()) return
        silentUntil[host] = maxOf(silentUntil[host] ?: 0L, untilMs)
    }

    /** host → (refuseUntil, silenceUntil), for the shelf report. */
    @Synchronized
    fun hostOutcomes(): Map<String, Pair<Long, Long>> {
        val keys = HashSet<String>().apply { addAll(refusedUntil.keys); addAll(silentUntil.keys) }
        return keys.associateWith { (refusedUntil[it] ?: 0L) to (silentUntil[it] ?: 0L) }
    }

    /** The source a cache line is about, with no path and none of the configuration a path may carry. */
    private fun hostLabel(url: String): String = try {
        java.net.URI(url).host ?: "?"
    } catch (t: Throwable) {
        "?"
    }

    private fun sha1(s: String): String = try {
        MessageDigest.getInstance("SHA-1").digest(s.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    } catch (t: Throwable) {
        Integer.toHexString(s.hashCode())
    }

    companion object {
        private const val TAG = "ScenixAddon"
        /** Freshness rule for the home path: an answer younger than this is used as-is. */
        const val TTL_MS = 6L * 60L * 60L * 1000L
        private const val ADDON_WAIT_MS = 12_000L
        private const val CONNECT_TIMEOUT_MS = 8_000
        private const val MAX_REDIRECTS = 3
        private const val MAX_RESPONSE_BYTES = 2L * 1024L * 1024L
        private const val MAX_HEADER_BYTES = 16 * 1024
        /** How long a source that refused us stays marked as refusing, and one that never answered. */
        private const val REFUSAL_BACKOFF_MS = 60_000L
        private const val SILENCE_BACKOFF_MS = 30_000L

        /** Parsed cache entries kept in memory while a page reads them. Short on purpose — this is a TV. */
        private const val MEMO_ENTRIES = 12

        /** Cache files on flash before pruning starts, and how many are left standing afterwards. */
        private const val MAX_CACHE_FILES = 400
        private const val KEEP_CACHE_FILES = 300
        private val URL_FIELD = Regex("\"url\"\\s*:\\s*\"([^\"]+)\"")
        private val AT_FIELD = Regex("\"at\"\\s*:\\s*(\\d+)")

        /** A URI plus the exact public DNS answers this request is allowed to connect to. */
        private data class PublicEndpoint(val uri: URI, val addresses: List<InetAddress>)

        /**
         * Canonical manifest address for persisted standalone configuration. This is intentionally
         * syntactic: resolving DNS belongs on the background fetch path, never the Settings UI
         * thread. [publicEndpoint] performs the network-side check before any cache or socket use.
         */
        fun canonicalManifestUrl(raw: String): String? {
            val uri = canonicalHttpUri(raw) ?: return null
            val trimmedPath = uri.rawPath.orEmpty().trimEnd('/')
            val path = when {
                trimmedPath.isBlank() -> "/manifest.json"
                trimmedPath.endsWith("/manifest.json", ignoreCase = true) -> trimmedPath
                else -> "$trimmedPath/manifest.json"
            }
            return rebuildUri(uri.scheme, uri.host, uri.port, path, uri.rawQuery)?.toString()
        }

        /** A configuration candidate whose address is usable: public, or public-shaped and unverifiable. */
        fun publicManifestUrl(raw: String): String? {
            val normalized = canonicalManifestUrl(raw) ?: return null
            // Resolving first, because a name that answers publicly is settled and needs no caveats.
            publicEndpoint(normalized)?.uri?.toString()?.let { return it }
            return normalized.takeIf { manifestAddressVerdict(it) == AddressVerdict.UNRESOLVED }
        }

        /**
         * Why one add-on address was accepted or refused, said apart from the DNS step.
         *
         * A name this television cannot resolve at this moment is a network condition, not a malformed
         * source. The old single answer conflated the two, so one failed lookup on the couch — wifi asleep,
         * resolver cold, a route missing for a second — told the owner "source must use a public HTTP(S)
         * address" about an address that was perfectly fine, and torrentio never installed on a standalone
         * panel. Resolution also used to happen inside this check, which meant it happened on the main
         * thread at startup. Nothing here connects to a network: names are judged by shape and reserved
         * suffixes, numeric hosts by their literal bytes. The first real request still resolves and
         * re-checks every IP before it opens a socket ([publicEndpoint]), so accepting an unverified name
         * cannot smuggle a loopback host past the wall — and a rebinding host that answers privately fails
         * there rather than being trusted once.
         */
        enum class AddressVerdict { PUBLIC, UNRESOLVED, NOT_PUBLIC, MALFORMED }

        /** @JvmStatic so the launcher's own parsing can be asserted without a device or a resolver. */
        @JvmStatic
        fun manifestAddressVerdict(raw: String): AddressVerdict {
            val normalized = canonicalManifestUrl(raw) ?: return AddressVerdict.MALFORMED
            val uri = canonicalHttpUri(normalized) ?: return AddressVerdict.MALFORMED
            val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]")?.trimEnd('.')?.lowercase().orEmpty()
            if (host.isBlank()) return AddressVerdict.MALFORMED
            if (host == "localhost" || RESERVED_SUFFIXES.any { host.endsWith(it) }) return AddressVerdict.NOT_PUBLIC
            // A written-out address can be judged exactly, with no lookup at all.
            if (isIpLiteral(host)) {
                val parsed = try { InetAddress.getByName(host) } catch (t: Throwable) { Log.w(TAG, "add-on address $host could not be parsed", t); null }
                    ?: return AddressVerdict.MALFORMED
                return if (isPublicAddress(parsed)) AddressVerdict.PUBLIC else AddressVerdict.NOT_PUBLIC
            }
            return AddressVerdict.UNRESOLVED
        }

        /** The accepted form of an add-on address, or null when the address itself is unusable. */
        @JvmStatic
        fun manifestAddress(raw: String): String? =
            canonicalManifestUrl(raw)?.let { if (manifestAddressVerdict(it) == AddressVerdict.MALFORMED) null else it }

        private val RESERVED_SUFFIXES = listOf(".localhost", ".local", ".internal", ".home", ".lan")

        /** A request endpoint must be HTTP(S), credential-free, and connected only to checked IPs. */
        private fun publicEndpoint(raw: String): PublicEndpoint? {
            val uri = canonicalHttpUri(raw) ?: return null
            val addresses = resolvePublicAddresses(uri) ?: return null
            return PublicEndpoint(uri, addresses)
        }

        /**
         * [publicEndpoint] with this television's Hub origin allowed as one narrow exception, and a log
         * line that names the reason an endpoint was refused.
         *
         * The public rule is tried first and untouched: a name that answers publicly needs no exception.
         * Only when it refuses is the Hub considered, and only for an endpoint whose host AND port are
         * identical to the Hub's — never for the LAN as a class. The answer list is still read in full
         * and every address in it is what [fetchPinned] connects to, so a Hub origin that rebinds to
         * loopback, or that mixes public with private answers, is refused exactly like any other source.
         */
        private fun publicEndpointFor(raw: String, hubAuthorities: Set<String>): PublicEndpoint? {
            val uri = canonicalHttpUri(raw) ?: return null
            val addresses = resolvePublicAddresses(uri)
            if (addresses != null) return PublicEndpoint(uri, addresses)
            val host = uri.host?.trim()?.lowercase().orEmpty()
            val answers = try { InetAddress.getAllByName(host) } catch (t: Throwable) { Log.w(TAG, "add-on host $host lookup failed", t); null }
            if (answers == null || answers.isEmpty()) {
                // One lookup failure used to be reported as "non-public", which told the owner their
                // address was wrong when the resolver simply had nothing to say. torrentio.strem.io is
                // exactly that case on this household's network: no A record at all.
                Log.w(TAG, "add-on host $host could not be resolved by this TV")
                return null
            }
            if (!hubAuthorities.contains(authorityOf(uri))) {
                Log.w(TAG, "blocked non-public add-on endpoint ($host)")
                return null
            }
            val usable = answers.filter { a ->
                !a.isLoopbackAddress && !a.isAnyLocalAddress && !a.isLinkLocalAddress && !a.isMulticastAddress
            }
            if (usable.size != answers.size) {
                Log.w(TAG, "add-on host $host is this TV's Hub origin but resolves to a loopback address")
                return null
            }
            return PublicEndpoint(uri, answers.toList())
        }

        /** `host:port` with the scheme default written out, so two origins compare exactly. */
        private fun authorityOf(uri: URI): String {
            val host = uri.host?.trim()?.lowercase().orEmpty()
            if (host.isBlank()) return ""
            val bracketed = if (host.contains(':')) "[$host]" else host
            val port = if (uri.port >= 0) uri.port else if (uri.scheme.equals("https", true)) 443 else 80
            return "$bracketed:$port"
        }

        /** Loopback by name or by literal bytes. A Hub origin that is loopback never earns the exception. */
        private fun isLoopbackHost(host: String): Boolean {
            val h = host.trim().removePrefix("[").removeSuffix("]").lowercase()
            if (h.isBlank() || h == "localhost" || h.endsWith(".localhost")) return true
            if (!isIpLiteral(h)) return false
            val parsed = try { InetAddress.getByName(h) } catch (t: Throwable) { Log.w(TAG, "loopback check: $h could not be parsed", t); return true }
            return parsed.isLoopbackAddress || parsed.isAnyLocalAddress
        }

        /** Normalize without following input fragments or allowing opaque/credential-bearing URLs. */
        private fun canonicalHttpUri(raw: String): URI? {
            // Redacted, not raw: a community address often carries its configuration — sometimes a
            // credential — in the path, and this line lands in logcat any other app can read.
            val parsed = try { URI(raw.trim()) } catch (t: Throwable) { Log.w(TAG, "add-on URL could not be parsed: ${AddonConfig.redactUrl(raw)}", t); return null }
            val scheme = parsed.scheme?.lowercase() ?: return null
            if (scheme != "http" && scheme != "https") return null
            if (parsed.isOpaque || parsed.userInfo != null || parsed.port !in -1..65535) return null
            val host = parsed.host?.trim()?.removePrefix("[")?.removeSuffix("]") ?: return null
            if (host.isBlank() || host.contains('%')) return null
            val path = parsed.rawPath?.ifBlank { "/" } ?: "/"
            if (!path.startsWith('/')) return null
            return rebuildUri(scheme, host, parsed.port, path, parsed.rawQuery)
        }

        /** Rebuild from already parsed components so a fragment never becomes a cache/request key. */
        private fun rebuildUri(scheme: String?, host: String?, port: Int, path: String, query: String?): URI? {
            val safeScheme = scheme?.lowercase() ?: return null
            val safeHost = host?.trim()?.removePrefix("[")?.removeSuffix("]") ?: return null
            if (safeHost.isBlank()) return null
            val authorityHost = if (safeHost.contains(':')) "[$safeHost]" else safeHost
            val authorityPort = if (port >= 0) ":$port" else ""
            val suffix = query?.let { "?$it" } ?: ""
            return try {
                URI("$safeScheme://$authorityHost$authorityPort$path$suffix")
            } catch (t: Throwable) {
                Log.w(TAG, "add-on URL could not be rebuilt", t)
                null
            }
        }

        /** Reject loopback, LAN, link-local, documentation, multicast and DNS answers mixed with them. */
        private fun resolvePublicAddresses(uri: URI): List<InetAddress>? {
            val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]")
                ?.trimEnd('.')?.lowercase().orEmpty()
            if (host.isBlank() || host == "localhost" ||
                host.endsWith(".localhost") || host.endsWith(".local") ||
                host.endsWith(".internal") || host.endsWith(".home") || host.endsWith(".lan")
            ) return null
            val answers = try { InetAddress.getAllByName(host) } catch (t: Throwable) { Log.w(TAG, "add-on host $host could not be resolved", t); return null }
            return answers.takeIf { it.isNotEmpty() && it.all(::isPublicAddress) }?.toList()
        }

        private fun isPublicAddress(address: InetAddress): Boolean {
            if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
                address.isSiteLocalAddress || address.isMulticastAddress
            ) return false
            val bytes = address.address
            return when (bytes.size) {
                4 -> isPublicIpv4(bytes)
                16 -> isPublicIpv6(bytes)
                else -> false
            }
        }

        private fun isIpLiteral(host: String): Boolean = host.contains(':') ||
            Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$").matches(host)

        private fun isPublicIpv4(bytes: ByteArray): Boolean {
            if (bytes.size != 4) return false
            val a = bytes[0].toInt() and 0xff
            val b = bytes[1].toInt() and 0xff
            // 0/8, private ranges, loopback, link-local, CGNAT, documentation/testing and
            // multicast/reserved ranges never describe an upstream add-on.
            if (a == 0 || a == 10 || a == 127 || a >= 224) return false
            if (a == 100 && b in 64..127) return false
            if (a == 169 && b == 254) return false
            if (a == 172 && b in 16..31) return false
            if (a == 192 && (b == 0 || b == 2 || b == 168)) return false
            if (a == 198 && (b == 18 || b == 19 || b == 51)) return false
            if (a == 203 && b == 0) return false
            return true
        }

        private fun isPublicIpv6(bytes: ByteArray): Boolean {
            if (bytes.size != 16) return false
            val groups = IntArray(8) { i ->
                ((bytes[i * 2].toInt() and 0xff) shl 8) or (bytes[i * 2 + 1].toInt() and 0xff)
            }
            if (groups.all { it == 0 }) return false // ::
            if (groups.take(7).all { it == 0 } && groups[7] == 1) return false // ::1
            val first = groups[0]
            if ((first and 0xfe00) == 0xfc00) return false // fc00::/7 unique local
            if ((first and 0xffc0) == 0xfe80 || (first and 0xffc0) == 0xfec0) return false
            if ((first and 0xff00) == 0xff00) return false // multicast
            if (first == 0x2001 && (groups[1] == 0 || groups[1] == 0x0002 || groups[1] == 0x0db8)) return false
            if (first == 0x2002) return false // 6to4 can conceal a private v4 destination

            val compatible = groups.take(6).all { it == 0 }
            val mapped = groups.take(5).all { it == 0 } && groups[5] == 0xffff
            val translated = groups.take(4).all { it == 0 } && groups[4] == 0xffff && groups[5] == 0
            if (compatible || mapped || translated) return isPublicIpv4(bytes.copyOfRange(12, 16))

            // The well-known NAT64 prefix encodes a v4 destination in the final 32 bits.
            if (first == 0x0064 && groups[1] == 0xff9b && groups.slice(2..5).all { it == 0 }) {
                return isPublicIpv4(bytes.copyOfRange(12, 16))
            }
            return true
        }
    }
}
