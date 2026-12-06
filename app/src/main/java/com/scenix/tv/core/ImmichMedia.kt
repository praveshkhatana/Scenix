package com.scenix.tv.core

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/** The account key stays on the configured origin, including every Range request and redirect. */
@OptIn(UnstableApi::class)
internal object ImmichMedia {
    private const val IMAGE_LIMIT = 12 * 1024 * 1024
    private val redirects = setOf(301, 302, 303, 307, 308)

    private fun open(cfg: ImmichClient.ImmichConfig, address: String, range: String? = null): HttpURLConnection {
        val origin = URL(cfg.baseUrl)
        var current = URL(address)
        repeat(5) {
            if (!ImmichClient.sameOrigin(origin, current) || !CleartextPolicy.allowsCleartext(current.toString())) {
                throw IOException("Immich media left the configured server")
            }
            val response = current.openConnection() as HttpURLConnection
            try {
                response.instanceFollowRedirects = false
                response.useCaches = false
                response.connectTimeout = cfg.timeoutMs
                response.readTimeout = cfg.timeoutMs
                response.setRequestProperty("Accept-Encoding", "identity")
                ImmichClient.authHeaders(cfg).forEach(response::setRequestProperty)
                if (range != null) response.setRequestProperty("Range", range)
                val status = response.responseCode
                if (status in 200..299) return response
                if (status !in redirects) throw IOException("Immich media returned HTTP $status")
                current = URL(current, response.getHeaderField("Location") ?: throw IOException("Immich media redirect was empty"))
            } catch (error: Exception) {
                response.disconnect()
                throw error
            }
            response.disconnect()
        }
        throw IOException("Immich media redirected too many times")
    }

    fun bitmap(cfg: ImmichClient.ImmichConfig, address: String, width: Int): Bitmap? = try {
        val response = open(cfg, address)
        try {
            val bytes = response.inputStream.use { input ->
                val body = ByteArrayOutputStream()
                val buffer = ByteArray(16 * 1024)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    if (body.size() + count > IMAGE_LIMIT) throw IOException("Immich image is too large")
                    body.write(buffer, 0, count)
                }
                body.toByteArray()
            }
            val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
            val larger = maxOf(options.outWidth, options.outHeight)
            var sample = 1
            while (larger / (sample * 2) >= width.coerceAtLeast(1)) sample *= 2
            options.inJustDecodeBounds = false
            options.inSampleSize = sample
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        } finally { response.disconnect() }
    } catch (_: Exception) { null }

    fun factory(cfg: ImmichClient.ImmichConfig): DataSource.Factory = DataSource.Factory { Source(cfg) }

    private class Source(private val cfg: ImmichClient.ImmichConfig) : BaseDataSource(true) {
        private var response: HttpURLConnection? = null
        private var input: InputStream? = null
        private var remaining = C.LENGTH_UNSET.toLong()
        private var started = false

        override fun open(dataSpec: DataSpec): Long {
            transferInitializing(dataSpec)
            val length = dataSpec.length
            val range = if (dataSpec.position > 0 || length != C.LENGTH_UNSET.toLong()) {
                val end = if (length == C.LENGTH_UNSET.toLong()) "" else (dataSpec.position + length - 1).toString()
                "bytes=${dataSpec.position}-$end"
            } else null
            val connection = open(cfg, dataSpec.uri.toString(), range)
            response = connection
            try {
                if (dataSpec.position > 0) {
                    val actual = connection.getHeaderField("Content-Range").orEmpty().substringAfter("bytes ", "")
                        .substringBefore('-').toLongOrNull()
                    if (connection.responseCode != 206 || actual != dataSpec.position) {
                        throw IOException("Immich media did not honor the seek position")
                    }
                }
                input = connection.inputStream
                val available = connection.contentLengthLong.takeIf { it >= 0 } ?: C.LENGTH_UNSET.toLong()
                remaining = if (length == C.LENGTH_UNSET.toLong()) available else length
                transferStarted(dataSpec)
                started = true
                return remaining
            } catch (error: Exception) {
                close()
                throw error
            }
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (length == 0) return 0
            if (remaining == 0L) return C.RESULT_END_OF_INPUT
            val max = if (remaining < 0) length else minOf(length.toLong(), remaining).toInt()
            val count = input?.read(buffer, offset, max) ?: C.RESULT_END_OF_INPUT
            if (count < 0) {
                if (remaining > 0) throw EOFException("Immich media ended early")
                return count
            }
            if (remaining >= 0) remaining -= count
            bytesTransferred(count)
            return count
        }

        override fun getUri(): Uri? = response?.url?.let { Uri.parse(it.toString()) }

        override fun close() {
            try { input?.close() } finally {
                input = null
                response?.disconnect()
                response = null
                if (started) {
                    started = false
                    transferEnded()
                }
            }
        }
    }
}
