package com.scenix.tv.core

import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The household rule that a viewer never reads a machine's vocabulary, applied to playback. Media3 names
 * its failures as constants; a banner that prints one of those constants tells the viewer nothing they can
 * act on. Every name the player can raise is pinned here so an unmapped one falls to an honest sentence
 * instead of leaking the constant, and so no future wording can smuggle a token back onto the screen.
 */
class TubeCopyWordsTest {

    private val media3Codes = listOf(
        "ERROR_CODE_IO_UNSPECIFIED", "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
        "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT", "ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE",
        "ERROR_CODE_IO_BAD_HTTP_STATUS", "ERROR_CODE_IO_NO_POSITIONAL_READ_SUPPORT",
        "ERROR_CODE_BEHIND_LIVE_WINDOW", "ERROR_CODE_TIMEOUT",
        "ERROR_CODE_DECODER_INIT_FAILED", "ERROR_CODE_DECODER_QUERY_FAILED",
        "ERROR_CODE_DECODING_FAILED", "ERROR_CODE_DECODER_RESOURCE_MISSING",
        "ERROR_CODE_PARSING_CONTAINER_MALFORMED", "ERROR_CODE_PARSING_MANIFEST_MALFORMED",
        "ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED", "ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED",
        "ERROR_CODE_AUTHENTICATION_EXPIRED", "ERROR_CODE_LICENSE_ERROR",
        "ERROR_CODE_LICENSE_SERVER_STATUS_CODE", "ERROR_CODE_NEEDS_REFRESH",
        "ERROR_CODE_PLAYLIST_ENDED", "ERROR_CODE_PLAYLIST_IN_PROGRESS",
        "ERROR_CODE_PLAYLIST_INVALID_ENTRY", "ERROR_CODE_PLAYLIST_INVALID_START",
        "ERROR_CODE_PLAYLIST_UNSUPPORTED_FRAGMENT", "ERROR_CODE_PLAYLIST_PENDING_LOAD",
    )

    @Test
    fun everyMedia3NameBecomesASentenceNobodyHasToLookUp() {
        for (code in media3Codes) {
            val line = TubeCopyWords.line(code)
            assertTrue("empty line for $code", line.isNotBlank())
            assertTrue("machine token printed for $code: $line", TubeCopyWords.printable(line))
            assertTrue("the constant itself was echoed for $code", line != code)
        }
    }

    @Test
    fun anUnrecognisedNameStillSaysSomethingHonest() {
        val line = TubeCopyWords.line("ERROR_CODE_FROM_A_FUTURE_MEDIA3_RELEASE")
        assertTrue(TubeCopyWords.printable(line))
        assertTrue(line.isNotBlank())
    }

    @Test
    fun theGuardRejectsTheVocabularyItIsThereToKeepOffScreen() {
        assertTrue(TubeCopyWords.printable("YouTube would not hand over this copy"))
        assertTrue(!TubeCopyWords.printable("That copy failed (ERROR_CODE_IO_BAD_HTTP_STATUS)"))
        assertTrue(!TubeCopyWords.printable("PlaybackException: Source error"))
    }
}
