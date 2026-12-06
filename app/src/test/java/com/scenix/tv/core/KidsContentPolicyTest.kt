package com.scenix.tv.core

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KidsContentPolicyTest {
    @Test
    fun `unrated series need family evidence`() {
        assertFalse(KidsContentPolicy.allows(Item(type = "series", genres = listOf("Crime")), 11))
        assertFalse(KidsContentPolicy.allows(Item(type = "series", genres = listOf("Fantasy", "Drama")), 11))
        assertFalse(KidsContentPolicy.allows(Item(type = "series", genres = listOf("Animation", "Comedy")), 11))
        assertFalse(KidsContentPolicy.allows(Item(genres = listOf("Animation", "Horror")), 11))
        assertTrue(KidsContentPolicy.allows(Item(type = "series", genres = listOf("Animation", "Family")), 11))
    }

    @Test
    fun `certificates keep the childs age ceiling`() {
        assertFalse(KidsContentPolicy.allows(Item(maturity = "U/A 13+", genres = listOf("Family")), 11))
        assertTrue(KidsContentPolicy.allows(Item(maturity = "U/A 13+"), 13))
        assertFalse(KidsContentPolicy.allows(Item(maturity = "TV-MA", genres = listOf("Animation")), 17))
        assertTrue(KidsContentPolicy.allows(Item(type = "series", maturity = "TV-PG", genres = listOf("Animation")), 11))
        assertTrue(KidsContentPolicy.allows(Item(maturity = "TV-Y7-FV"), 7))
    }

    @Test
    fun `channels and local videos require a child group`() {
        assertTrue(KidsContentPolicy.allows(Item(type = "channel", genres = listOf("Education")), 11))
        assertFalse(KidsContentPolicy.allows(Item(type = "channel", genres = listOf("General")), 11))
        assertFalse(KidsContentPolicy.allows(Item(type = "video"), 11))
        assertTrue(KidsContentPolicy.allows(
            Item(identity = "local:example", type = "video", genres = listOf("Kids/Science")), 11,
        ))
    }
}
