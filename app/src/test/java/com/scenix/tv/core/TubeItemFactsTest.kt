package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * A tube card carried through [TubeRows.itemOf] must arrive at a tile with its FACTS, on every surface.
 *
 * The defect this holds shut was measured on p42: the hub's ScenixTube zone built its items through
 * `TubeRows.itemOf`, which copied the artwork but nothing else, so the zone painted art with no title, no
 * "channel · views" byline and no runtime pill while the tube's own page showed all three. One mapping is
 * used by every surface, so the fix and this test belong to the mapping, not to a screen.
 */
class TubeItemFactsTest {

    private val card = YtCard(
        videoId = "VJwoSfTOhyM",
        title = "A kids clip",
        thumb = "https://i.ytimg.com/vi/VJwoSfTOhyM/hqdefault.jpg",
        meta = "Kids Channel · 1.2M views · 1 month ago",
        duration = "3:06",
    )

    @Test
    fun `a tube card's byline and runtime survive the card-to-item mapping`() {
        val item = TubeRows.itemOf(card)
        assertEquals("VJwoSfTOhyM", item.identity)
        assertEquals("A kids clip", item.title)
        assertEquals(card.meta, item.cardMeta)
        assertEquals(card.duration, item.cardDuration)
        assertEquals(card.artwork(), item.poster)
        assertEquals(card.artwork(), item.backdrop)
    }

    @Test
    fun `runtime belongs in the pill even when legacy metadata repeats it`() {
        val legacy = card.copy(meta = "Kids Channel · 3:06 · 1.2M views", duration = "")
        val item = TubeRows.itemOf(legacy)
        assertEquals("Kids Channel · 1.2M views", item.cardMeta)
        assertEquals("3:06", item.cardDuration)
    }

    @Test
    fun `a card from a tube answer still gets artwork when the answer named none`() {
        // The bands this television keeps itself are rebuilt from ids, which carry no poster address.
        val saved = YtCard(
            videoId = "VJwoSfTOhyM",
            title = "Saved from playback",
            thumb = "",
            meta = "",
        )
        val item = TubeRows.itemOf(saved)
        assertEquals("https://i.ytimg.com/vi/VJwoSfTOhyM/hqdefault.jpg", item.poster)
        assertEquals("", item.cardMeta)
        assertEquals("", item.cardDuration)
    }
}