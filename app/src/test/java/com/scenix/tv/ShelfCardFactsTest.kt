package com.scenix.tv

import com.scenix.tv.core.Item
import com.scenix.tv.core.ShelfShape
import com.scenix.tv.core.TubeCardLayout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShelfCardFactsTest {
    @Test fun `tube cards reserve their captions even without optional facts`() {
        assertTrue(ShelfAdapter.factsIn(listOf(Item(isTubeVideo = true))))
        assertTrue(ShelfAdapter.factsIn(listOf(Item(cardMeta = "Scenix · 42K views"))))
        assertTrue(ShelfAdapter.factsIn(listOf(Item(cardDuration = "21:37"))))
        assertFalse(ShelfAdapter.factsIn(listOf(Item(title = "Ordinary film"))))
        assertFalse(ShelfAdapter.factsIn(emptyList()))
    }

    @Test fun `library caption bands keep their theme geometry`() {
        assertEquals(101, ShelfAdapter.captionBand(below = true, frame = false, captionBlockPx = 101, framePx = 56))
        assertEquals(56, ShelfAdapter.captionBand(below = false, frame = true, captionBlockPx = 62, framePx = 56))
        assertEquals(0, ShelfAdapter.captionBand(below = false, frame = false, captionBlockPx = 62, framePx = 56))
    }

    @Test fun `a tube holder cannot be recycled as a library holder`() {
        val flags = listOf(ShelfShape.POSTER, ShelfShape.LANDSCAPE, ShelfShape.RANKED, ShelfShape.FRAME,
            ShelfShape.BELOW, ShelfShape.SQUARE, ShelfShape.GLASS, ShelfShape.FEATURED, ShelfShape.SEE_ALL)
        assertEquals(0, ShelfAdapter.FACTS_BIT and flags.reduce(Int::or))
    }

    @Test fun `thumbnail uses the same canvas scale as the whole interface`() {
        assertEquals(320 to 180, TubeCardLayout.scaledSize(320.0, 0.5625, 1f, Int.MAX_VALUE))
        assertEquals(384 to 216, TubeCardLayout.scaledSize(320.0, 0.5625, 1.2f, Int.MAX_VALUE))
        assertEquals(480 to 270, TubeCardLayout.scaledSize(320.0, 0.5625, 1.5f, Int.MAX_VALUE))
    }

    @Test fun `a narrow grid preserves thumbnail aspect and never produces zero columns`() {
        assertEquals(270 to 152, TubeCardLayout.scaledSize(320.0, 0.5625, 1.5f, 270))
        assertEquals(3, TubeCardLayout.columns(1060, 320, 24))
        assertEquals(2, TubeCardLayout.columns(1060, 480, 24))
        assertEquals(1, TubeCardLayout.columns(294, 270, 24))
        assertEquals(1, TubeCardLayout.columns(0, 320, 24))
    }

    @Test fun `one companion fact does not repeat the duration or crowd the title`() {
        assertEquals("Creator", TubeCardLayout.byline("Creator · 2M views · 2 years ago"))
        assertEquals("Creator", TubeCardLayout.byline("  Creator  "))
        assertEquals("", TubeCardLayout.byline(""))
    }
}
