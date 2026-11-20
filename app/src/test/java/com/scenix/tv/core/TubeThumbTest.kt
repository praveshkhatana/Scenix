package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * What a tile paints when the list that named the video carried no artwork.
 *
 * Measured on p27: six Continue plates came up empty and the app said why — `poster: ? — this card carried no
 * picture address at all`, six times, one per blank tile. A saved watch entry keeps a video id and no poster,
 * yet every valid id has artwork on the same public host the rails already download from. So the id fills the
 * gap; a malformed id does not invent a URL that would only fail again, quietly.
 */
class TubeThumbTest {

    @Test
    fun `a real answer's poster is never overwritten`() {
        assertEquals(
            "https://i.ytimg.com/vi-web/sddefault.jpg",
            YtCard("dQw4w9WgXcQ", "Title", "https://i.ytimg.com/vi-web/sddefault.jpg", "").artwork(),
        )
    }

    @Test
    fun `a card that arrived with no artwork derives it from its id`() {
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            YtCard("dQw4w9WgXcQ", "Title", "", "").artwork(),
        )
    }

    @Test
    fun `an id that is not an id paints nothing rather than a made-up address`() {
        assertEquals("", YtCard("", "Title", "", "").artwork())
        assertEquals("", YtCard("not an id!", "Title", "", "").artwork())
    }

    @Test
    fun `a shelf tile built from a saved id carries that artwork`() {
        // The exact regression: TubeRows.itemOf passed the raw thumb through, so every band this television
        // keeps itself painted as an empty plate.
        val item = TubeRows.itemOf(YtCard("dQw4w9WgXcQ", "Half-watched clip", "", ""))
        assertEquals("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", item.poster)
        assertEquals("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", item.backdrop)
    }
}
