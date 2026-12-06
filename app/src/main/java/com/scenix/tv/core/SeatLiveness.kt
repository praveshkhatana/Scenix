package com.scenix.tv.core

/**
 * Which copy of a title gets asked for first.
 *
 * Why this file exists: a Play press seats a handful of copies and tries them in order, and until the 15th
 * November the order was decided by what a copy looks like — resolution, then size — while the one number
 * that decides whether a torrent can play at all, how many peers will answer, was read only to notice that
 * it was zero. Measured on the hub against a live torrentio shelf for `imdb:tt7526136`: the seats went to
 * the best quality/size pairs, every copy the engine tried had no peer (`Torrent added, 0 files, peers=0`),
 * the walk gave up with copies untried — and a release of the same film stating **3,340 seeders** sat inside
 * the very same answer, never asked. A television running its own engine has the same shelf and the same
 * budget per seat (up to 12 s of metadata wait each), so it fails the same way: the viewer watches a spinner
 * on a title that plays in four seconds.
 *
 * Whether a copy can be watched is decided by its swarm; how sharp it looks only decides what watching it is
 * like. So liveness is seated first and the household's taste — quality, then size — breaks ties between
 * copies equally able to play. The tiers mirror `hub/index.js` `swarmTier` one-for-one, because the same
 * title should not play in hub mode and stall in standalone.
 */
object SeatLiveness {

    /** The add-on row stated no peer count. Unknown is neutral: it is a fact about the shelf's formatting. */
    const val UNKNOWN = -1

    /** At this many answering peers a copy is treated as live and takes the front seat. */
    const val LIVE_SEEDERS = 25

    /** Below this many, the swarm will probably not deliver an opening chunk inside the press's patience. */
    const val WEAK_SEEDERS = 3

    // "👤 3,340" is torrentio's own wording for answering seeders; the digit grouping varies by locale, which
    // is why both separators are stripped rather than read as a decimal point.
    private val PEERS = Regex("\uD83D\uDC64\\s*([0-9.,]+)")

    /**
     * The peer count an add-on states in its own row text, or [UNKNOWN] when it states none. Deliberately
     * narrow: the 👤 marker is what a torrent index uses for seeders, and a number elsewhere on the line
     * ("1.5 GB", "640Kbps") is a size or a bitrate, not a swarm.
     */
    fun statedSeeders(text: String?): Int {
        val found = text?.let { PEERS.find(it) } ?: return UNKNOWN
        val digits = found.groupValues[1].replace(",", "").replace(".", "")
        return digits.toIntOrNull() ?: UNKNOWN
    }

    /**
     * The two sort keys of one torrent seat, in order: the swarm tier first, then whether this address was
     * already left resolving on a previous press. Kept here because the pair, not either half, is the rule —
     * a copy the engine is mid-way through must not sink to the back of the queue, and a copy with no peers
     * must not lead it. Sorting is stable, so copies with identical keys stay in the household's quality order.
     */
    fun seatKeys(tier: Int, warming: Boolean): Pair<Int, Int> = tier to if (warming) 1 else 0

    /**
     * Lower returns nearer the front seat.
     *
     * `stated` is what the shelf claims (the number a viewer can see on the tile), `counted` is what this
     * engine has actually measured for that hash, and `engineHolds` says the local engine already carries
     * this torrent — metadata arriving or bytes already on disk. Unknown swarms get no boost and no penalty
     * unless the engine itself holds the copy; that exception exists because "the shelf does not report peers"
     * describes the add-on, not the torrent.
     */
    fun tier(stated: Int, counted: Int, engineHolds: Boolean): Int {
        val best = when {
            stated >= 0 && counted >= 0 -> maxOf(stated, counted)
            stated >= 0 -> stated
            counted >= 0 -> counted
            else -> UNKNOWN
        }
        if (best < 0) return if (engineHolds) -1 else 0
        if (best >= LIVE_SEEDERS) return -1
        if (best < WEAK_SEEDERS) return 1
        return 0
    }
}
