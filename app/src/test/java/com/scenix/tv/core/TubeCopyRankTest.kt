package com.scenix.tv.core

import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The queue law for ScenixTube copies, pinned with the numbers this household's television actually gets
 * offered: one muxed copy (itag 18, picture and sound in one file) beside video-only adaptive copies
 * (itag 137 at 1080p) and, when the answer includes it, a separate audio track to merge.
 *
 * Two rules are pinned because both were earned from refusals on the wire rather than chosen for taste:
 * a licence-wrapped copy cannot be fed to this player at all, and a silent picture with nothing to pair its
 * sound with must never lead a queue. Picture size is only ever allowed to argue inside a kind of copy.
 */
class TubeCopyRankTest {

    private fun muxed(height: Int = 360, companion: Boolean = true) = TubeCopyRank.score(
        hasAudio = true, ciphered = false, muxedItag = true, manifest = false, licenceGuarded = false,
        codecScore = 34.0, height = height, fps = 30, bitrate = 0L, ceiling = 2160,
        audioCompanion = companion,
    )

    private fun adaptive(
        height: Int = 1080, companion: Boolean = true, licence: Boolean = false,
        sustained: Boolean = true,
    ) = TubeCopyRank.score(
        hasAudio = false, ciphered = false, muxedItag = false, manifest = false, licenceGuarded = licence,
        codecScore = 40.0, height = height, fps = 60, bitrate = 5_000_000L, ceiling = 2160,
        audioCompanion = companion, audioSustained = sustained,
    )

    @Test
    fun `a pair whose soundtrack cannot be fetched in full loses to the copy carrying its own`() {
        /* Measured against Google's CDN with no account attached: a picture leg is served at any offset in any
         * window, while a separate sound leg is served only inside its first megabyte. An answer offering a
         * 23 MB Opus track beside a 2 GB picture is therefore offering a pair this build can play for about
         * fifty seconds — and a clip that runs out of sound mid-way is worse than the small copy that never
         * does. The pair may not lead the queue on the strength of its picture alone. */
        assertTrue(muxed() > adaptive(sustained = false))
    }

    @Test
    fun `a pair that can actually be fed keeps its place ahead of the small copy`() {
        assertTrue(adaptive(companion = true, sustained = true) > muxed())
    }

    @Test
    fun `a silent picture with no track to merge it never leads the queue`() {
        assertTrue(muxed(companion = false) > adaptive(companion = false))
    }

    @Test
    fun `best picture leads again when the answer really did carry an audio track`() {
        assertTrue(adaptive(companion = true) > muxed(companion = true))
    }

    @Test
    fun `a licence-wrapped copy loses to the clear copy of its own kind`() {
        assertTrue(adaptive(licence = false) > adaptive(licence = true))
    }

    @Test
    fun `one clear manifest that carries both tracks beats every separate file`() {
        val manifest = TubeCopyRank.score(
            hasAudio = true, ciphered = false, muxedItag = false, manifest = true, licenceGuarded = false,
            codecScore = 40.0, height = 1080, fps = 60, bitrate = 0L, ceiling = 2160,
            audioCompanion = false,
        )
        assertTrue(manifest > adaptive(companion = true))
        assertTrue(manifest > muxed(companion = false))
    }

    @Test
    fun `picture size argues inside a tier but never across one`() {
        // A tiny muxed copy still outranks a huge silent one when there is no audio track to pair with it,
        // and a tall video-only copy still outranks a short one of the same tier.
        assertTrue(muxed(height = 144, companion = false) > adaptive(height = 2160, companion = false))
        // ...and a silent copy still orders sensibly among its own kind.
        assertTrue(adaptive(height = 2160, companion = false) > adaptive(height = 480, companion = false))
        assertTrue(adaptive(height = 2160) > adaptive(height = 480))
    }
}
