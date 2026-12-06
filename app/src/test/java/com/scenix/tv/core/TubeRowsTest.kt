package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Which bands stand on a screen, and how many of them.
 *
 * This came out of a complaint measured on the set rather than imagined: with p25 the playing screen mounted
 * six category bands under the film, which the household described as "all tile cards are overlapping on the
 * player screen" — and four of those bands were being fetched over the network while a clip was trying to
 * start. The browse page keeps its shelves; the playing screen answers one question, which is what comes next.
 */
class TubeRowsTest {

    @Test
    fun `the browse page keeps its local bands and its categories`() {
        val order = TubeRows.order(
            kids = false, signedIn = false,
            categories = listOf("music", "gaming", "trending"),
        )
        // No sign-in band: an accidental OK on it started a YouTube pairing dance the household decided
        // against, so nothing on the shelf offers it.
        assertEquals(
            listOf("continue", "upnext", "watchlater", "history", "music", "gaming"),
            order,
        )
    }

    @Test
    fun `a playing film carries exactly one band - up next`() {
        // Signed in or not, the trim is about the film, not about the account.
        assertEquals(
            listOf("upnext"),
            TubeRows.order(kids = false, signedIn = true,
                categories = listOf("music", "gaming", "news"), player = true),
        )
    }

    @Test
    fun `a child watching a film gets no sign-in band either`() {
        assertEquals(
            listOf("upnext"),
            TubeRows.order(kids = true, signedIn = false, categories = listOf("music"), player = true),
        )
    }
}
