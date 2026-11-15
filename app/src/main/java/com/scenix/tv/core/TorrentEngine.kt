package com.scenix.tv.core

import android.content.Context
import android.util.Log
import org.libtorrent4j.FileStorage
import org.libtorrent4j.Priority
import org.libtorrent4j.SessionManager
import org.libtorrent4j.SessionParams
import org.libtorrent4j.Sha1Hash
import org.libtorrent4j.TorrentFlags
import org.libtorrent4j.TorrentHandle
import org.libtorrent4j.TorrentInfo
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.ConcurrentHashMap

/**
 * Standalone mode's torrent engine.
 *
 * It is a real libtorrent session inside the app, not a link to the hub. The hub remains the
 * preferred shape — one engine serves the whole house and a 2 GB television is a poor place to hash
 * pieces — but a TV on its own can now play a magnet instead of showing a dead source.
 *
 * The engine downloads a torrent sequentially into the app's cache and this object serves the chosen
 * file over the app's loopback HTTP server. The player therefore sees a normal, seekable file with
 * Range support; it never learns there is a swarm underneath. A read waits only for the pieces that
 * cover that byte range, so a seek near the end does not require the whole film first.
 *
 * Every libtorrent call can fail on a build that did not carry this ABI. Nothing here throws into the
 * page: [available] and a null return are the honest answers, and the direct-source path is untouched.
 */
object TorrentEngine {

    private const val TAG = "ScenixTorrent"
    private const val VIDEO = "mkv|mp4|avi|ts|m2ts|mov|webm|mpg|mpeg"
    /**
     * How long a copy this engine has never seen is allowed to take handing over its file list. Tracked
     * announces and the DHT are the slow part, not the television: 10 s was measured to be short enough
     * that a first press on an unseen magnet simply failed, which is why standalone looked broken on
     * titles it had never played. Both waits report progress, so patience costs the viewer nothing but a
     * line that changes.
     */
    const val METADATA_WAIT_MS = 30_000L

    /** How long one byte range may wait for the pieces under it before the read reports failure. */
    const val CHUNK_WAIT_MS = 45_000L

    /**
     * Space the cache keeps back from a torrent: the player's own buffer plus what Android needs to
     * keep the interface alive while the swarm is filling. Measured free space on the two devices this
     * runs on is 3.85 GB (the atv64 emulator's /data) and 4.94 GB (the BRAVIA), and the old rule — a
     * flat 400 MB floor, then refuse anything bigger than `free - 400 MB` — let a television play about
     * one 1080p film: the second title's 2.7 GB copy was refused as "larger than the free space on this
     * TV", which viewers read as a broken title rather than a full cache. The floor is applied AFTER
     * the oldest cached torrents are dropped, so a full cache costs a re-download instead of an evening.
     */
    private const val CACHE_RESERVE_BYTES = 256L * 1024 * 1024

    data class Prepared(val hash: String, val fileId: Int, val size: Long, val name: String)
    data class Opened(
        val prepared: Prepared,
        val handle: TorrentHandle,
        val info: TorrentInfo,
        val file: File,
    )

    private val opened = ConcurrentHashMap<String, Opened>()
    private var session: SessionManager? = null
    private var failure: String? = null
    private var saveDir: File? = null

    // Which magnet each hash came from, and the season/episode it was resolved with. A player keeps the
    // loopback address this engine mints across a crash, a pause and an app update; the in-memory registry
    // does not survive any of them, so both facts are written to the cache directory and read back on the
    // next start. Without them a resumed film answers 404 at an address the screen is still holding.
    private val magnets = ConcurrentHashMap<String, String>()
    private val knownPicks = ConcurrentHashMap<String, String>()
    private var magnetsLoaded = false
    private var appContext: Context? = null

    @Synchronized
    fun init(context: Context) {
        if (session != null || failure != null) return
        appContext = context.applicationContext
        saveDir = File(context.cacheDir, "torrents").apply { mkdirs() }
        readMagnets()
        try {
            val s = SessionManager()
            s.start(SessionParams())
            s.startDht()
            session = s
            Log.i(TAG, "libtorrent session started, save=${saveDir?.absolutePath}")
        } catch (t: Throwable) {
            failure = t.message ?: t.javaClass.simpleName
            Log.w(TAG, "libtorrent unavailable in this build", t)
        }
    }

    @Synchronized
    fun available(): Boolean = session != null || failure == null

    /** True once the P2P engine is running: magnets asked for it keep resolving in the background. */
    fun hasSession(): Boolean = session != null

    /** Bytes this app may use for a torrent, before the cushion reserved for the rest of the TV. */
    fun freeBytes(context: Context): Long = try {
        android.os.StatFs(File(context.cacheDir, "torrents").apply { mkdirs() }.absolutePath).availableBytes
    } catch (t: Throwable) {
        Long.MAX_VALUE
    }

    fun status(): Map<String, Any?> = mapOf(
        "available" to available(),
        "opened" to opened.size,
        "failure" to failure,
        "save" to saveDir?.absolutePath,
    )

    /**
     * Resolve a magnet (or an info-hash-only entry) to one file. Blocks up to [timeoutMs] for metadata
     * only; bytes are fetched later, when the player actually reads them.
     */
    fun prepare(context: Context, uri: String, season: Int, episode: Int, timeoutMs: Long = METADATA_WAIT_MS): Prepared? {
        init(context)
        val s = session ?: return null.also { Log.w(TAG, "prepare: no session ($failure)") }
        val hash = hashOf(uri) ?: return null.also { Log.w(TAG, "prepare: no info hash in \"$uri\"") }
        opened["$hash:meta"]?.let { return it.prepared }

        val dir = saveDir ?: return null.also { Log.w(TAG, "prepare: no save dir") }
        // Room is checked twice, because only the second number is honest: an add-on's `sizeBytes` is the
        // whole torrent - a season pack's 2.4 GB for a 350 MB episode - while the file this press plays is
        // known exactly once the metadata arrives. Both checks evict the oldest cached torrents first, so
        // a full cache costs a re-download rather than a refused title.
        var free = statFree(dir)
        if (free < CACHE_RESERVE_BYTES) free = evictFor(dir, CACHE_RESERVE_BYTES - free + 1L)
        if (free < CACHE_RESERVE_BYTES) {
            Log.w(TAG, "no room for a torrent here: $free bytes free, $CACHE_RESERVE_BYTES kept back")
            return null
        }

        // Remembered before anything can fail: the loopback address the player is holding outlives this
        // process, and a resume after a crash or an update has to know which magnet to re-resolve.
        rememberMagnet(hash, uri, season, episode)

        var handle: TorrentHandle? = null
        try {
            synchronized(this) {
                if (opened["$hash:meta"] == null) {
                    s.download(uri, dir, TorrentFlags.SEQUENTIAL_DOWNLOAD)
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "could not add magnet", t)
            return null
        }

        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            handle = s.find(Sha1Hash.parseHex(hash))
            val h = handle
            if (h != null && h.isValid) {
                val st = h.status()
                if (st.hasMetadata()) break
            }
            if (failure != null) return null
            try { Thread.sleep(120) } catch (e: InterruptedException) { return null }
        }
        val h = handle
        if (h == null || !h.isValid || !h.status().hasMetadata()) {
            // One line that separates "nobody answered this copy" from "the wire is broken", the standalone
            // twin of the hub's GATEWAY NO PEERS. A warming answer on a 3 GB copy otherwise reads like a bug
            // in the player when the swarm simply had nothing to hand this television.
            val detail = try {
                val st = h?.takeIf { it.isValid }?.status()
                val tr = h?.takeIf { it.isValid }?.trackers()
                "peers=" + (st?.numPeers() ?: -1) + " seeds=" + (st?.numSeeds() ?: -1) +
                    " state=" + (st?.state()?.name ?: "no handle") +
                    " bytes=" + (st?.totalWantedDone() ?: -1) + "/" + (st?.totalWanted() ?: -1) +
                    " trackers=" + (if (tr == null) "?" else "${tr.count { it.isVerified() }}/${tr.size} verified") +
                    " waited=" + timeoutMs + "ms"
            } catch (e: Throwable) {
                "status unavailable: ${e.message}"
            }
            Log.w(TAG, "metadata did not arrive for ${hash.take(10)} $detail")
            return null
        }

        return try {
            val info = h.torrentFile() ?: return null
            val files = info.files()
            val pick = chooseFile(files, season, episode) ?: return null
            val name = files.fileName(pick)
            val size = files.fileSize(pick)
            if (size <= 0) return null
            if (size > free - CACHE_RESERVE_BYTES) {
                // The honest order of operations: drop what the viewer watched last, then look again. Only
                // a copy that still does not fit after that is a copy this television cannot hold.
                free = evictFor(dir, size + CACHE_RESERVE_BYTES - free)
                if (size > free - CACHE_RESERVE_BYTES) {
                    Log.w(TAG, "torrent file $name ($size bytes) does not fit: $free free after eviction")
                    return null
                }
            }

            // Download only the chosen file. A season pack should not fetch seven other episodes
            // before the one the viewer pressed.
            for (i in 0 until files.numFiles()) {
                h.filePriority(i, if (i == pick) Priority.DEFAULT else Priority.IGNORE)
            }
            val firstPiece = info.mapFile(pick, 0, 1).piece()
            val lastPiece = info.mapFile(pick, size - 1, 1).piece()
            h.setSequentialRange(firstPiece, lastPiece)

            val file = File(files.filePath(pick, dir.absolutePath))
            val prepared = Prepared(hash, pick, size, name)
            opened["$hash:$pick"] = Opened(prepared, h, info, file)
            opened["$hash:meta"] = Opened(prepared, h, info, file)
            Log.i(TAG, "prepared $name ($size bytes) from ${hash.take(10)}")
            prepared
        } catch (t: Throwable) {
            Log.w(TAG, "could not choose a file in this torrent", t)
            null
        }
    }

    /** A prepared file by hash and file index, or null when it was never prepared by this process. */
    fun find(hash: String, fileId: Int): Opened? = opened["$hash:$fileId"]

    /**
     * What the engine knows about a copy right now: peers answering, how much of the wanted range has
     * landed, and the rate it is arriving at. This exists so a waiting screen can say something true
     * while a cold swarm wakes up. "Still preparing this copy…" that never changes reads as a hang even
     * when the download counter is climbing, and it was measured: on the first cold press the swarm took
     * 21 s to hand over metadata and a further 6 s to place the opening chunk.
     */
    fun progressOf(hash: String, fileId: Int = -1): Map<String, Any?> {
        val h = try {
            opened["$hash:$fileId"]?.handle ?: opened["$hash:meta"]?.handle ?: session?.find(Sha1Hash.parseHex(hash))
        } catch (t: Throwable) {
            null
        } ?: return emptyMap()
        return try {
            val st = h.status()
            mapOf(
                "peers" to st.numPeers(),
                "seeds" to st.numSeeds(),
                "doneBytes" to st.totalWantedDone(),
                "wantBytes" to st.totalWanted(),
                "bps" to st.downloadPayloadRate().toLong(),
                "metadata" to st.hasMetadata(),
            )
        } catch (t: Throwable) {
            emptyMap()
        }
    }

    /** The magnet this engine resolved a hash from, or null if it never saw one. */
    fun magnetFor(hash: String): String? = magnets[hash] ?: readMagnets()[hash]

    /**
     * Open again a copy the player still holds an address for. Standalone and hub mode both mint
     * `/app/v1/torrent/<hash>/<fileId>`, and the television keeps that URL across a pause, a crash and an
     * app update; after any of them the in-memory registry is empty while the swarm and the cached pieces
     * are both still there. Answering 404 at that address is what made a resumed film look broken, so the
     * remembered magnet is re-resolved here — normally from pieces already on disk, which is instant.
     */
    fun reopen(hash: String, season: Int = 0, episode: Int = 0, timeoutMs: Long = METADATA_WAIT_MS): Prepared? {
        val context = appContext ?: return null
        val magnet = magnetFor(hash) ?: return null.also { Log.w(TAG, "cannot reopen $hash: no remembered magnet") }
        // A route only carries the hash and the file index, so the S/E this copy was first resolved with
        // come from what was remembered; they are what makes a season pack choose the same episode again.
        val remembered = knownPicks[hash]
        val s = if (season > 0) season else remembered?.substringBefore('|')?.toIntOrNull() ?: 0
        val e = if (episode > 0) episode else remembered?.substringAfter('|')?.takeWhile { it.isDigit() }?.toIntOrNull() ?: 0
        return prepare(context, magnet, s, e, timeoutMs)
    }

    /** Remembered magnets, read once per process from the cache directory. */
    private fun readMagnets(): Map<String, String> {
        if (magnetsLoaded) return magnets
        magnetsLoaded = true
        val file = saveDir?.let { File(it, "magnets.properties") } ?: return magnets
        if (!file.isFile) return magnets
        try {
            val p = java.util.Properties()
            file.inputStream().use { p.load(it) }
            for (name in p.stringPropertyNames()) {
                val parts = (p.getProperty(name) ?: "").split("|", limit = 3)
                if (parts.size == 3 && parts[2].isNotBlank()) {
                    magnets.putIfAbsent(name, parts[2])
                    knownPicks.putIfAbsent(name, "${parts[0]}|${parts[1]}")
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "could not read remembered magnets", t)
        }
        return magnets
    }

    private fun writeMagnets() {
        val dir = saveDir ?: return
        try {
            val p = java.util.Properties()
            for ((hash, magnet) in magnets) p.setProperty(hash, "${knownPicks[hash] ?: "0|0"}|$magnet")
            File(dir, "magnets.properties").outputStream().use { p.store(it, "scenix torrent handoff") }
        } catch (t: Throwable) {
            Log.w(TAG, "could not remember a magnet for later", t)
        }
    }

    /** Free bytes on the cache volume, or [Long.MAX_VALUE] when the platform will not say. */
    private fun statFree(dir: File): Long = try {
        android.os.StatFs(dir.absolutePath).availableBytes
    } catch (t: Throwable) {
        Long.MAX_VALUE
    }

    /**
     * Drop whole cached torrents, oldest first, until [bytes] can be written, and report what is free
     * afterwards. A directory this process is actively reading is never touched; everything else here is
     * a copy somebody already watched, and the price of deleting it is downloading it again — measured
     * against the alternative, which on a 2 GB television was refusing most 1080p copies outright.
     */
    /**
     * Bytes this television could make room for by dropping older cached torrents — whole torrent
     * directories no player is holding open. The hand-off decision asks for it first: "bigger than what
     * is free" is only a refusal when there is nothing left to throw away, and refusing a title because a
     * cache full of already-watched films was the most common dead end measured on the 2 GB devices this
     * ships to.
     */
    fun evictableBytes(context: Context): Long = try {
        val dir = File(context.cacheDir, "torrents")
        if (!dir.isDirectory) 0L else evictableDirs(dir).sumOf { directoryBytes(it) }
    } catch (t: Throwable) {
        0L
    }

    /** Cached torrent directories this process is not reading, oldest first. */
    private fun evictableDirs(dir: File): List<File> {
        val live = opened.values.mapNotNull { it.file.absolutePath }.toSet()
        return (dir.listFiles()?.toList() ?: emptyList()).filter { file ->
            file.isDirectory && !live.any { it.startsWith(file.absolutePath + File.separator) }
        }.sortedBy { it.lastModified() }
    }

    private fun evictFor(dir: File, bytes: Long): Long {
        if (bytes <= 0) return statFree(dir)
        for (file in evictableDirs(dir)) {
            if (statFree(dir) >= bytes + CACHE_RESERVE_BYTES) break
            val size = directoryBytes(file)
            if (!file.deleteRecursively()) continue
            Log.i(TAG, "dropped cached torrent ${file.name} (${size / (1024 * 1024)} MB) to make room")
        }
        return statFree(dir)
    }

    private fun directoryBytes(file: File): Long = try {
        if (file.isFile) file.length()
        else (file.listFiles()?.toList() ?: emptyList()).sumOf { directoryBytes(it) }
    } catch (t: Throwable) {
        0L
    }

    /** The magnet a hash came from, kept so an address outlives the process that minted it. */
    private fun rememberMagnet(hash: String, uri: String, season: Int, episode: Int) {
        val magnet = if (uri.startsWith("magnet:")) uri else "magnet:?xt=urn:btih:$hash"
        val pick = "$season|$episode"
        if (magnets[hash] == magnet && knownPicks[hash] == pick) return
        magnets[hash] = magnet
        knownPicks[hash] = pick
        writeMagnets()
    }

    /** True when the engine already carries this magnet: metadata is resolving in the background. */
    fun pending(uri: String): Boolean {
        val s = session ?: return false
        val h = hashOf(uri) ?: return false
        return try {
            s.find(Sha1Hash.parseHex(h)) != null
        } catch (t: Throwable) {
            false
        }
    }

    /**
     * Block until the pieces covering [offset, offset+length) are present, then read exactly that
     * range. Null means the bytes did not arrive in time; the caller closes the stream rather than
     * serving zeros, which the decoder would report as a corrupt file.
     */
    fun read(target: Opened, offset: Long, length: Int, timeoutMs: Long = CHUNK_WAIT_MS): ByteArray? {
        if (length <= 0) return ByteArray(0)
        val want = length.coerceAtMost((target.prepared.size - offset).coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
        if (want <= 0) return ByteArray(0)
        val deadline = System.currentTimeMillis() + timeoutMs
        var firstPiece = 0
        var lastPiece = 0
        try {
            firstPiece = target.info.mapFile(target.prepared.fileId, offset, want).piece()
            lastPiece = target.info.mapFile(target.prepared.fileId, offset + want - 1, 1).piece()
            // A seek is a new sequential window. Without this, libtorrent keeps filling from the old
            // playhead while the player waits at the new one.
            target.handle.setSequentialRange(firstPiece, lastPiece)
        } catch (t: Throwable) {
            return null
        }
        while (System.currentTimeMillis() < deadline) {
            var missing = false
            for (p in firstPiece..lastPiece) {
                if (!target.handle.havePiece(p)) {
                    missing = true
                    try { target.handle.piecePriority(p, Priority.TOP_PRIORITY) } catch (t: Throwable) { }
                    try { target.handle.setPieceDeadline(p, 1) } catch (t: Throwable) { }
                }
            }
            if (!missing) break
            try { Thread.sleep(80) } catch (e: InterruptedException) { return null }
        }
        return try {
            if (!target.file.isFile) return null
            RandomAccessFile(target.file, "r").use { f ->
                // A piece can be verified in libtorrent's cache a beat before it lands on disk, and a
                // Matroska reader probes the TAIL of the file (the index) as soon as it opens. Without
                // this wait that race answers a spurious EOF and ExoPlayer drops the connection — seen
                // as `read failed at <near-EOF>` on a cold 1080p, 8th Nov.
                var flushed = false
                while (f.length() < offset + want && System.currentTimeMillis() < deadline) {
                    // libtorrent can hold a verified piece in its RAM cache and not extend the file
                    // until the cache flushes. Ask for that flush instead of waiting a minute for it:
                    // a Matroska reader needs the tail of the file the moment it opens.
                    if (!flushed) {
                        flushed = true
                        try { target.handle.flushCache() } catch (t: Throwable) { }
                    }
                    try { Thread.sleep(100) } catch (e: InterruptedException) { return null }
                }
                if (f.length() < offset + want) {
                    Log.w(TAG, "pieces for $offset..${offset + want} verified but not on disk yet")
                    return null
                }
                f.seek(offset)
                val buf = ByteArray(want)
                f.readFully(buf)
                buf
            }
        } catch (t: Throwable) {
            Log.w(TAG, "read failed at $offset", t)
            null
        }
    }

    private fun chooseFile(files: FileStorage, season: Int, episode: Int): Int? {
        val video = Regex("\\.($VIDEO)$", RegexOption.IGNORE_CASE)
        var best = -1
        var bestSize = 0L
        var exact = -1
        var exactSize = 0L
        for (i in 0 until files.numFiles()) {
            val size = files.fileSize(i)
            if (size <= 10L * 1024 * 1024) continue
            val name = files.fileName(i)
            if (!video.containsMatchIn(name)) continue
            if (season > 0 && episode > 0 && matchesEpisode(name, season, episode) && size > exactSize) {
                exact = i
                exactSize = size
            }
            if (size > bestSize) {
                best = i
                bestSize = size
            }
        }
        return if (exact >= 0) exact else best.takeIf { it >= 0 }
    }

    private fun matchesEpisode(name: String, season: Int, episode: Int): Boolean {
        val n = name.lowercase()
        return Regex("s0?${season}[ ._-]*e0?${episode}").containsMatchIn(n) ||
            Regex("${season}x0?${episode}").containsMatchIn(n)
    }

    fun hashOf(uri: String): String? {
        val m = Regex("btih:([a-fA-F0-9]{40})", RegexOption.IGNORE_CASE).find(uri)
        if (m != null) return m.groupValues[1].lowercase()
        if (Regex("^[a-fA-F0-9]{40}$").matches(uri.trim())) return uri.trim().lowercase()
        return null
    }

    fun mimeOf(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
        "mkv" -> "video/x-matroska"
        "mp4", "m4v" -> "video/mp4"
        "webm" -> "video/webm"
        "ts", "m2ts" -> "video/mp2t"
        "mov" -> "video/quicktime"
        "avi" -> "video/x-msvideo"
        else -> "application/octet-stream"
    }
}

/**
 * One path from "a hub named a torrent" to "this television is streaming it".
 *
 * Two callers need that path and must not have two versions of it. Standalone reaches it from its own
 * [LocalHub] while answering /app/v1/play; hub mode reaches it when the hub says `mode:"client-torrent"`
 * — the hub picked the copy, ranked it exactly as it would for a P2P gateway, and then handed the magnet
 * to the engine on this device instead of refusing for want of one. A second, separately written engine
 * path is how the two modes drift apart: standalone played magnets for months while the same television
 * in hub mode was told there was no playable source.
 *
 * The pure parts ([accept], [parseMagnet]) carry the decisions that cost someone an evening — is this
 * answer ours to act on, does the copy fit the cache — so they can be asserted without a device.
 */
object TorrentHandoff {

    const val MODE = "client-torrent"

    /** Bytes put on disk before the player is pointed at the file... */
    const val FIRST_CHUNK_BYTES = 256 * 1024

    /** Space kept back from any torrent: player buffer plus the rest of Android. The hub ranks with this
     * same number (hub/index.js `CLIENT_ENGINE_RESERVE_BYTES`) so the two sides cannot disagree about
     * which copy "fits". */
    const val CACHE_RESERVE_BYTES = 256L * 1024 * 1024

    /** What the hub's answer means for this device. */
    sealed class Offer {
        object NotOffered : Offer()                       // an older hub, or a mode this is not
        object NoEngine : Offer()                         // libtorrent missing or its session died
        data class NoRoom(val sizeBytes: Long, val freeBytes: Long) : Offer()
        data class Take(val magnet: String, val hash: String, val trackers: List<String>) : Offer()
    }

    /**
     * Decide whether to run the engine for this answer, without touching one. A copy is refused only when
     * even an emptied cache could not hold it: [evictableBytes] is what dropping older cached torrents
     * would give back, and watching an old film again is cheaper than telling a viewer this title does
     * not work.
     */
    @JvmStatic
    fun accept(
        mode: String?,
        url: String?,
        sizeBytes: Long,
        freeBytes: Long,
        evictableBytes: Long,
        engineReady: Boolean,
    ): Offer {
        if (!MODE.equals(mode, ignoreCase = true)) return Offer.NotOffered
        val magnet = url?.takeIf { it.isNotBlank() } ?: return Offer.NotOffered
        val read = parseMagnet(magnet)
        val hash = read.hash ?: return Offer.NotOffered
        if (!engineReady) return Offer.NoEngine
        if (sizeBytes > 0 && freeBytes + evictableBytes < sizeBytes + CACHE_RESERVE_BYTES) {
            return Offer.NoRoom(sizeBytes, freeBytes)
        }
        return Offer.Take(magnet, hash, read.trackers)
    }

    data class Magnet(val hash: String?, val trackers: List<String>)

    /**
     * The hash and the announce list a magnet states. The hash is what every piece of this system names a
     * torrent by — the engine, the loopback route, the buffer statistics — so it is read out of the string
     * rather than trusted from whichever field the add-on happened to fill. A base32 btih has no hex hash
     * and is reported as none: this engine cannot look one up, and handing it a name it cannot resolve
     * spends a whole play press on nothing.
     */
    @JvmStatic
    fun parseMagnet(uri: String): Magnet {
        val hex = Regex("btih:([a-fA-F0-9]{40})", RegexOption.IGNORE_CASE).find(uri)
            ?.groupValues?.get(1)?.lowercase()
            ?: Regex("^[a-fA-F0-9]{40}$").find(uri.trim())?.value?.lowercase()
        val trackers = Regex("[?&]tr=([^&\\s]+)").findAll(uri).mapNotNull { m ->
            val raw = m.groupValues.getOrNull(1) ?: return@mapNotNull null
            try { java.net.URLDecoder.decode(raw, "UTF-8") } catch (t: Throwable) { raw }
        }.distinct().toList()
        return Magnet(hex, trackers)
    }

    /** A snapshot of a resolving torrent, for the line the viewer watches while waiting. */
    data class Progress(val stage: String, val peers: Int, val doneBytes: Long, val wantBytes: Long, val bps: Long)

    sealed class Outcome {
        data class Playing(val prepared: TorrentEngine.Prepared, val path: String, val warmedBytes: Int) : Outcome()
        /** The engine has the copy but the swarm has not produced what the player needs yet. */
        data class Waiting(val reason: String) : Outcome()
        data class Failed(val reason: String) : Outcome()
    }

    /**
     * Resolve a magnet, choose the file, and put its opening bytes on disk — then name the loopback
     * address the player should read. Blocks; call it off the main thread.
     *
     * [onProgress] fires every couple of seconds with whatever the engine knows, which is what keeps a
     * cold first press from looking like a hang: metadata for a magnet this TV has never seen takes tens
     * of seconds (DHT plus an announce), and a spinner that never changes is read as broken at 15 s.
     */
    @JvmStatic
    fun open(
        context: Context,
        magnet: String,
        season: Int,
        episode: Int,
        metadataMs: Long = TorrentEngine.METADATA_WAIT_MS,
        warmMs: Long = 25_000L,
        onProgress: (Progress) -> Unit = {},
    ): Outcome {
        val read = parseMagnet(magnet)
        val hash = read.hash ?: return Outcome.Failed("this copy states no torrent hash this TV can read")
        // Metadata arrives on libtorrent's own clock, so the progress line is driven by a ticker beside the
        // blocking wait rather than by a callback this build does not have.
        val running = java.util.concurrent.atomic.AtomicBoolean(true)
        val ticker = Thread {
            while (running.get()) {
                try { Thread.sleep(2_000) } catch (e: InterruptedException) { break }
                if (!running.get()) break
                val p = TorrentEngine.progressOf(hash)
                onProgress(Progress(
                    if (p["metadata"] == true) "buffering" else "metadata",
                    (p["peers"] as? Int) ?: 0,
                    (p["doneBytes"] as? Long) ?: 0L,
                    (p["wantBytes"] as? Long) ?: 0L,
                    (p["bps"] as? Long) ?: 0L,
                ))
            }
        }.apply { isDaemon = true; start() }
        val prepared = try {
            TorrentEngine.prepare(context, magnet, season, episode, metadataMs)
        } finally {
            running.set(false)
        } ?: run {
            ticker.interrupt()
            return Outcome.Waiting("the peers for this copy have not named the file yet")
        }
        ticker.interrupt()
        val target = TorrentEngine.find(prepared.hash, prepared.fileId)
            ?: return Outcome.Failed("this TV lost the copy while opening it")
        // Point the player at a copy whose FIRST bytes already exist. Handing it a cold torrent instead is
        // how the loop reads "Still loading this copy…" forever: the reader's first Range request waits 45 s
        // for pieces nobody has asked the swarm for yet.
        val bytes = try {
            TorrentEngine.read(target, 0L, FIRST_CHUNK_BYTES, warmMs)
        } catch (t: Throwable) {
            null
        } ?: return Outcome.Waiting("no peer has sent the opening bytes of this copy yet")
        return Outcome.Playing(prepared, pathFor(prepared), bytes.size)
    }

    /** The loopback address [LocalServer] serves this prepared file from, with Range support. */
    @JvmStatic
    fun pathFor(prepared: TorrentEngine.Prepared): String =
        "/app/v1/torrent/${prepared.hash}/${prepared.fileId}"
}
