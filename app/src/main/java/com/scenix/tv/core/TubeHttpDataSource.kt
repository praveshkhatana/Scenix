package com.scenix.tv.core

import android.net.Uri
import android.util.Log
import androidx.media3.common.C
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.TransferListener
import java.io.InputStream

/**
 * The one HTTP source every ScenixTube copy is fetched through, shared by the tube page and by the player.
 *
 * Owner ruling 2026-11-22: one player, not two. Two copies of this class was the first step towards two
 * players that drift apart, so the windowed fetch lives here and both call sites use it.
 *
 * Measured on this set 2026-11-21/22: an unbounded request for one of YouTube's signed copies answers
 * **302** and hands back a throttled stream that crawls and dies, while a bounded range answers 206 —
 * including ranges that start deep inside the file. A partial range is not a discount, it is the only
 * shape Google serves, so every open carries a window and a read that reaches its end opens the next one
 * at the byte where the last stopped. Nothing about the caller's position decides the request start: a
 * mid-file start is re-anchored at 0 and the prefix is discarded, because a range that begins away from
 * the granted window answers 403.
 */
class TubeHttpDataSource(
    private val userAgent: String,
    private val tag: String = "ScenixTube",
    private val onSoundRefused: () -> Unit = {},
    private val extraHeaders: Map<String, String> = emptyMap(),
) : DataSource.Factory {

        init {
            // Proof that a progressive copy really is being pulled through here rather than through the
            // plain factory: the window policy is announced when the player builds its source.
            Log.i(tag, "tube-net: picture windows of ${WINDOW_BYTES / (1024 * 1024)} MiB, " +
                "sound windows of ${SOUND_WINDOW_BYTES / 1024} KiB")
        }

        override fun createDataSource(): DataSource = Source()

        private inner class Source : HttpDataSource {

            /** How many requests this source has described; enough to see the pattern, not flood logcat. */
            private var opens = 0
            /** Bytes of the current response that sat before the caller's position; read once, discarded. */
            private var swallow = 0L
            private var discard: ByteArray? = null

            private val inner = DefaultHttpDataSource.Factory()
                .setUserAgent(userAgent)
                .apply { if (extraHeaders.isNotEmpty()) setDefaultRequestProperties(extraHeaders) }
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(15_000)
                .setReadTimeoutMs(20_000)
                .createDataSource()

            /** The bytes this request may carry. Longer than a minute at 1080p, short enough that a seek
             *  still answers at once — and much smaller for a sound leg, which Google fences past 1 MiB. */
            private fun bounded(dataSpec: DataSpec): DataSpec =
                if (dataSpec.length == C.LENGTH_UNSET.toLong()) {
                    dataSpec.buildUpon().setLength(windowFor(dataSpec.uri)).build()
                } else dataSpec

            /**
             * The self-contained copy (itag 18/22) is the exception the measurements found: Google serves
             * the WHOLE file and honours a range that starts deep inside it (206 at 5 MB and 12 MB offsets,
             * measured 2026-11-22), while an adaptive leg only ever grants a window anchored at 0.
             *
             * That distinction is the difference between a film that plays and one that re-downloads its own
             * prefix on every read: measured in the unified player, the anchored path asked for
             * bytes=0-8388607, then 0-15843544, then 0-24232152 — the same opening bytes bought three times,
             * which is what a stalling picture looks like. A muxed copy therefore passes the caller's range
             * through untouched, so a seek is a seek and playback is one pass.
             */
            private fun isSelfContained(uri: android.net.Uri?): Boolean {
                val itag = uri?.getQueryParameter("itag").orEmpty()
                return itag == "18" || itag == "22"
            }

            /** The window this address tolerates: an audio leg gets the small one, everything else the big
             *  one. Both legs of a paired copy share host, path and signature, so only the address itself can
             *  say which size to send — guessing per source is what produced the 403s. The parameter carries a
             *  full media type (`mime=audio/mp4`), so the family prefix is what identifies the leg. */
            private fun windowFor(uri: android.net.Uri?): Long =
                if (uri?.getQueryParameter("mime").orEmpty().startsWith("audio", true)) SOUND_WINDOW_BYTES
                else WINDOW_BYTES

            override fun open(dataSpec: DataSpec): Long {
                // The whole argument about this address is what was actually put on the wire, so say it:
                // whether the caller left the window unstated, what we sent instead, and how Google answered.
                // Only host and path are named — the query carries the signature, which is nobody's business
                // in a log and changes nothing about the diagnosis.
                val askedUnbounded = dataSpec.length == C.LENGTH_UNSET.toLong()
                var spec = bounded(dataSpec)
                // Re-anchored at zero. Measured on the set (20:49 keyless cascade, kid clip): the allowance
                // one signed address grants is a contiguous run from byte 0 per leg — `it=251/sound
                // bytes=0-1048575` is served, while the next window the player wants,
                // `bytes=1048576-2097151`, re-buys nothing and dies 403 through all twelve copies. So a leg
                // is only ever fetched from its start with the end stated; whatever sits before the
                // caller's position is read here and discarded. A scrub re-pulls the prefix instead of
                // resuming it — bandwidth paid, video bought back. Muxed itag-18 copies are one whole-file
                // leg anyway, so 0-anchoring costs them nothing they were already getting.
                val wanted = spec.position
                // A self-contained copy is the measured exception: Google serves its whole file and honours
                // deep starts, so the caller's own range goes on the wire untouched and a seek costs a seek
                // instead of the prefix again.
                val selfContained = isSelfContained(dataSpec.uri)
                if (!selfContained && wanted > 0L) {
                    spec = spec.buildUpon().setPosition(0L).setLength(wanted + spec.length).build()
                }
                swallow = if (selfContained) 0L else wanted
                val to = spec.position + spec.length - 1
                val range = "bytes=" + (if (selfContained && wanted > 0L) wanted else 0L) + "-" + to
                val where = targetOf(dataSpec.uri)
                opens += 1
                val res: Long
                try {
                    res = inner.open(spec)
                } catch (t: Throwable) {
                    if (opens <= LOG_LIMIT) Log.w(tag,
                        "tube-net: GET $where $range (caller left the window " +
                            (if (askedUnbounded) "unstated, closed it" else "already stated") +
                            (if (!selfContained && wanted > 0L) ", re-anchored at 0 past ${wanted}B" else "") +
                            ") refused: ${t.javaClass.simpleName} code=${refusedCode(t)}")
                    // A refused *sound* leg is the one pattern worth learning from: Google fences the
                    // separate audio track of a paired copy on this network while handing over its
                    // picture, so every later adaptive pair would fail the same way. Say so once, and the
                    // plugin puts self-contained copies first instead of discovering it again at 8 s a
                    // video. The adaptive pair stays in the list behind it in case signing in brings it back.
                    if (where.endsWith("/sound") && refusedCode(t) == 403) onSoundRefused()
                    throw t
                }
                if (opens <= LOG_LIMIT) Log.i(tag,
                    "tube-net: GET $where $range (window " +
                        (if (askedUnbounded) "closed by ScenixTube" else "stated by the player") +
                        (if (!selfContained && wanted > 0L) ", re-anchored at 0 past ${wanted}B"
                         else if (selfContained && wanted > 0L) ", range honoured from ${wanted}B" else "") +
                        ") -> ${inner.responseCode} bytes=${if (res < 0) "?" else res} " +
                        "served=${header("Content-Range")}")
                // The loader counted on bytes starting at the position it asked for; hand it an honest
                // count of what lies ahead of the prefix this source will swallow on read. A sentinel
                // answer (-1 / "as much as exists") is passed through exactly as the server gave it.
                return if (res <= 0L || res == Long.MAX_VALUE) res else maxOf(res - wanted, 0L)
            }

            private fun header(name: String): String =
                inner.responseHeaders[name]?.firstOrNull() ?: "-"

            /** The answer Google gave, when the failure carries one, so a 403 is named as a 403. */
            private fun refusedCode(t: Throwable): Int = when (t) {
                is HttpDataSource.InvalidResponseCodeException -> t.responseCode
                else -> -1
            }

            /**
             * Host and path of a signed address, plus the two query parameters that name which copy is
             * asking — `itag`, YouTube's own format number, and `mime`, which says whether this leg carries
             * sound. Measured on p17: an adaptive copy arrives as two legs over the same host and path, one
             * answering 206 inside a closed window (256 MB for itag 313, 85 MB for 271) and the other refusing
             * the very same window with 403. Without the numbers both legs print identically and the failure
             * cannot be attributed, so these two — never the signature parameters — are what the line names.
             */
            private fun targetOf(uri: android.net.Uri?): String {
                val u = uri ?: return "(no address)"
                val itag = u.getQueryParameter("itag")?.takeIf { it.isNotBlank() }
                val mime = u.getQueryParameter("mime").orEmpty().substringBefore('/')
                val leg = when {
                    itag == null -> ""
                    mime == "audio" -> " it=$itag/sound"
                    mime == "video" -> " it=$itag/picture"
                    else -> " it=$itag"
                }
                return "${u.host.orEmpty()}${u.path.orEmpty()}$leg"
            }

            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                // The prefix an anchored open re-pulled: swallowed here, where the loader can't see it, so
                // the stream it reads still begins exactly where its DataSpec said it would.
                while (swallow > 0L) {
                    val d = discard ?: ByteArray(64 * 1024).also { discard = it }
                    val got = inner.read(d, 0, minOf(d.size.toLong(), swallow).toInt())
                    if (got <= 0) { swallow = 0L; break }
                    swallow -= got
                }
                return inner.read(buffer, offset, length)
            }

            override fun close() {
                inner.close()
            }

            override fun getUri(): Uri? = inner.uri
            override fun getResponseCode(): Int = inner.responseCode
            override fun getResponseHeaders(): Map<String, List<String>> = inner.responseHeaders
            override fun setRequestProperty(name: String, value: String) =
                inner.setRequestProperty(name, value)

            override fun clearRequestProperty(name: String) = inner.clearRequestProperty(name)
            override fun clearAllRequestProperties() = inner.clearAllRequestProperties()
            override fun addTransferListener(listener: TransferListener) =
                inner.addTransferListener(listener)
        }

    private companion object {
        /** One request's ceiling for a picture leg. Long enough that a normal minute of viewing is a single
         *  open, short enough that a seek answers at once. */
        private const val WINDOW_BYTES = 8L * 1024 * 1024
        /** A sound leg is fenced much tighter by Google than a picture leg; measured, not guessed. */
        private const val SOUND_WINDOW_BYTES = 1L * 1024 * 1024
        /** Opens beyond this many are still correct, just not worth a log line each. */
        private const val LOG_LIMIT = 12
    }
}
