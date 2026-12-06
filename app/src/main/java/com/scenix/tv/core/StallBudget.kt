package com.scenix.tv.core

/**
 * How long a copy that has never delivered a byte may keep the screen.
 *
 * The player's own patience is not a good bound here. Measured on a hub whose engine had adopted the
 * copy but could not feed it (`imdb:tt7526136`, TorrServer :8090), media3 stayed on one source for
 * 121,792 ms, retried it three times, and only then reported `ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT`
 * with a bandwidth estimate of `0B in 121792ms`. A viewer who pressed Play wants another copy inside a
 * few seconds; a hub that knows the copy's bitrate knows how long "no byte at all" is already proof.
 *
 * The threshold comes from the copy's own need, which the hub states twice on every gateway answer: as
 * `&need=<Mbps>` on the proxy URL (deliberately there so a reconnect an hour later can tell slow from
 * dead) and as `prebuffer.neededMbps`. Time to fill the hub's ready cushion at that rate is what this
 * computes - the amount of film both sides already agree must be in hand before a copy counts as moving.
 * It is floored so a fast copy cannot be killed mid-handshake, and capped so a copy stating no bitrate
 * still gets checked rather than waited on forever.
 */
object StallBudget {

    /** Never fail a copy faster than this: TLS, redirects and a magnet handshake all spend time first. */
    const val FLOOR_MS = 3_000L

    /** The most patience a zero-byte source gets, whatever it claims about its bitrate. */
    const val CAP_MS = 15_000L

    /**
     * The hub's definition of a ready copy, in bytes (`hub/core/readahead.js` `PREBUFFER_MIN_BYTES`).
     * Duplicated here on purpose as a number the viewer is waiting on, not as a tunable of the hub: the
     * wait is for "this copy has started moving", and both sides agree on what moving means.
     */
    const val READY_BYTES = 8L * 1024 * 1024

    /**
     * @param needMbps the bitrate this copy stated for itself; null/0 means "the answer said nothing".
     * @return milliseconds to wait for the first byte before treating the source as dead.
     */
    fun firstByteMs(needMbps: Double?): Long {
        val need = needMbps ?: 0.0
        if (!(need.isFinite()) || need <= 0.0) return CAP_MS
        val ms = (READY_BYTES * 8L * 1000L) / (need * 1_000_000.0).toLong()
        return ms.coerceIn(FLOOR_MS, CAP_MS)
    }

    /** The bitrate a proxy URL carries for this delivery: `/app/v1/proxy?u=…&need=3.54`. */
    fun needOf(url: String?): Double? {
        val u = url ?: return null
        val q = u.indexOf('?')
        if (q < 0) return null
        for (part in u.substring(q + 1).split('&')) {
            val eq = part.indexOf('=')
            if (eq <= 0) continue
            if (part.substring(0, eq).trim() != "need") continue
            val v = part.substring(eq + 1).trim().toDoubleOrNull() ?: return null
            return if (v.isFinite() && v > 0.0) v else null
        }
        return null
    }
}
