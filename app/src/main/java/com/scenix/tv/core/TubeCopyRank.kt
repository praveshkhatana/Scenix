package com.scenix.tv.core

/**
 * The law that decides which copy of a ScenixTube clip the player is asked to open first.
 *
 * Kept apart from the network code on purpose: this is the part a viewer's complaint is really about — "it
 * started with no sound", "it played the small copy when a big one was offered", "the protected copy died at
 * the byte level" — and it can be tested without a network, a Context or a television. A tier decides the
 * order; picture size only ever argues inside a tier, so a bigger number can never outvote a kind of copy
 * this build cannot actually feed to the player.
 *
 * Two rules come straight from measurements on this household's television rather than from taste:
 *  - a licence-wrapped copy answers 403 at the byte level for a build that runs no key server, so it sits
 *    below every clear copy it might otherwise outvote on picture size;
 *  - a video-only copy needs a second connection for its sound. If the answer carried no audio track to
 *    merge, that copy would play as a silent film, and the muxed floor — one file carrying picture AND
 *    sound — leads instead.
 */
internal object TubeCopyRank {

    /** Clear adaptive manifest: one address, both tracks, quality adapts on its own. */
    private const val TIER_MANIFEST_CLEAR = 9000.0

    /** Clear separate video-only copy: best picture, needs a matching audio track. */
    private const val TIER_ADAPTIVE_CLEAR = 7000.0

    /** A manifest whose own address is signature-hidden. */
    private const val TIER_MANIFEST_CIPHERED = 3500.0

    /** A separate video-only copy whose address is signature-hidden. */
    private const val TIER_ADAPTIVE_CIPHERED = 3000.0

    /** One file with picture and sound in it — never the first choice when better exists, always the floor. */
    private const val TIER_MUXED_CLEAR = 2000.0

    /** Anything else this build was offered but does not recognise. */
    private const val TIER_UNKNOWN = 1000.0

    /** A licence-wrapped copy: no key server runs here, so it must lose to every clear copy of its kind. */
    private const val LICENCE_PENALTY = 4000.0

    /** A picture with no sound and nothing to pair sound with: it plays as a silent film, so no amount of
     *  height or bitrate may lift it over a copy that carries its own audio track. */
    private const val TIER_SILENT = 1200.0

    fun score(
        hasAudio: Boolean,
        ciphered: Boolean,
        muxedItag: Boolean,
        manifest: Boolean,
        licenceGuarded: Boolean,
        codecScore: Double,
        height: Int,
        fps: Int,
        bitrate: Long,
        ceiling: Int,
        audioCompanion: Boolean,
    ): Double {
        val silent = !hasAudio && !audioCompanion
        var v = when {
            // Checked before anything else: this is a rule about what can be watched at all, not about how
            // nicely it would look.
            silent -> TIER_SILENT + codecScore
            manifest && !ciphered -> TIER_MANIFEST_CLEAR
            !ciphered && !muxedItag -> TIER_ADAPTIVE_CLEAR + codecScore
            manifest -> TIER_MANIFEST_CIPHERED
            ciphered && !muxedItag -> TIER_ADAPTIVE_CIPHERED + codecScore
            muxedItag && !ciphered -> TIER_MUXED_CLEAR
            else -> TIER_UNKNOWN
        }
        if (licenceGuarded) v -= LICENCE_PENALTY
        v += (height.coerceAtMost(2160) / 10.0)
        if (fps >= 60) v += 2.0
        if (bitrate > 0) v += Math.log1p(bitrate / 1_000_000.0)
        if (height in 1080..ceiling) v += 6.0
        return v
    }
}
