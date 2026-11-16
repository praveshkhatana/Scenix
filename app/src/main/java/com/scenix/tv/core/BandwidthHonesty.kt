package com.scenix.tv.core

/**
 * Whether a bandwidth figure the player was handed is a measurement or an assumption.
 *
 * Why this file exists. On emulator-5554 in standalone mode, one Play press opened with
 * `bandwidth estimate 2400 kbps (0B in 0ms)` and the very next line was a pacing decision taken from
 * that figure — the player asked a copy for 5.83 Mbps, the copy delivered nothing for 11.5 s, and the
 * press went on to a second dead copy before reaching one that streamed at 23 Mbps. Nobody measured
 * 2400 kbps. media3's `DefaultBandwidthMeter.onNetworkTypeChanged()` recomputes a country and
 * network-type table default and reports it through the *same* `bandwidthSample` event a real sample
 * uses, carrying zero bytes over zero elapsed time, so a constant arrives wearing the shape of a
 * measurement. At HEAD the same event carries this app's own
 * [PlaybackOriginPolicy.LOCAL_LADDER_INITIAL_BITRATE_BPS] instead, which is the same defect with a
 * different constant.
 *
 * Seeding a ladder from an assumption is legitimate: the optimistic local-ladder start is a real
 * optimisation and stays. What is not legitimate is presenting that assumption as something the link
 * was observed to do, because the log is what the next decision is read off — and the log is what
 * tonight's report was read off too. This type exists so the two can never be confused, and so the
 * confusion is a test failure rather than a puzzle in a logcat.
 *
 * Deliberately pure: two integers in, a labelled reading out. No Android, no clock, no player.
 */
object BandwidthHonesty {

    /** The rate is a fact about the wire: bytes were counted over a nonzero span of time. */
    const val MEASURED = "measured"

    /** The rate is a configured or tabulated starting point. It was chosen, not observed. */
    const val ASSUMED = "assumed"

    /**
     * One reported estimate, with the evidence that carried it.
     *
     * [bitrateBps] is what media3 offered as the rate, [totalBytesLoaded] and [totalLoadTimeMs] are the
     * sample the offer was derived from. [measured] is false whenever that sample cannot support a rate.
     */
    data class Reading(
        val kbps: Long,
        val totalBytesLoaded: Long,
        val totalLoadTimeMs: Int,
        val measured: Boolean,
    ) {
        val kind: String get() = if (measured) MEASURED else ASSUMED

        /**
         * The log line. An assumption is named as one in the same place a measurement is named as one,
         * so no reader — a person or a report — has to infer which of the two they are looking at from
         * the byte count alone.
         */
        fun describe(): String =
            "bandwidth estimate ${kbps} kbps ($kind: ${totalBytesLoaded}B in ${totalLoadTimeMs}ms)"

        /** The rate, and whether it may be spent as evidence about the link. */
        val usableAsEvidence: Boolean get() = measured
    }

    /**
     * A rate needs both halves of its evidence: bytes to divide, and a span to divide by. media3 emits
     * `(N B in 0ms)` and `(0B in Nms)` on its own paths, and neither is a rate — a table default is
     * reported exactly this way, and dividing by a zero span is not a faster link, it is no information.
     *
     * A zero estimate is never measured either: it says the rate is unknown, which is the opposite of a
     * measurement of zero.
     */
    @JvmStatic
    fun of(bitrateBps: Long, totalBytesLoaded: Long, totalLoadTimeMs: Int): Reading {
        val measured = totalBytesLoaded > 0L && totalLoadTimeMs > 0 && bitrateBps > 0L
        return Reading(
            kbps = if (bitrateBps > 0L) bitrateBps / 1000L else 0L,
            totalBytesLoaded = totalBytesLoaded,
            totalLoadTimeMs = totalLoadTimeMs,
            measured = measured,
        )
    }

    /**
     * Whether this reading may decide anything about the link — a pacing choice, a rung, a fit.
     *
     * Kept separate from [Reading.measured] so the rule is one word at the call site: an assumption is
     * allowed to *start* a ladder and is not allowed to be cited as what the link did.
     */
    @JvmStatic
    fun evidence(reading: Reading): Boolean = reading.measured
}
