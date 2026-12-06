package com.scenix.tv.core

/** Keeps the first HLS rendition light until transfers and the decoder's buffer agree. */
class AdaptiveStartup {
    private var rungBitrate = 1_500_000L
    private var goodTransfers = 0
    private var pictureRendered = false

    fun reset(bitrate: Int = 0) {
        rungBitrate = bitrate.takeIf { it > 0 }?.toLong() ?: 1_500_000L
        goodTransfers = 0
        pictureRendered = false
    }

    fun rendered() { pictureRendered = true }

    fun sample(loadTimeMs: Int, bytes: Long, estimate: Long) {
        // Playlist and tiny metadata responses do not establish a useful delivery rate.
        if (bytes < 32 * 1024L || loadTimeMs <= 0) return
        val margin = rungBitrate * 3 / 2
        val received = bytes.toDouble() * 8_000 / loadTimeMs
        goodTransfers = if (estimate >= margin && received >= margin) (goodTransfers + 1).coerceAtMost(2) else 0
    }

    fun canRelease(bufferMs: Long): Boolean = pictureRendered && goodTransfers >= 2 && bufferMs >= 8_000
}
