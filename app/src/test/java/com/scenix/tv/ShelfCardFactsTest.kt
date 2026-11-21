package com.scenix.tv

import com.scenix.tv.core.Item
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The arithmetic of the p42 card-facts fix, pinned without a device.
 *
 * Two rules the owner set and p42 broke, stated as numbers:
 *  1. A HUB row's tile must be byte-identical to before the fix — same caption band, same byline gate.
 *  2. A TUBE row (items carry `cardMeta`/`cardDuration`) reserves a real band for title+byline under
 *     EVERY card geometry — below, frame, overlay, glass — at least as tall as the pack's own type
 *     sizes demand, and its views sit above any elevated art plate on glass.
 *
 * [ShelfAdapter]'s companion holds those decisions as pure functions precisely so this file can fail
 * when a device cannot easily tell "never painted" from "painted under something".
 */
class ShelfCardFactsTest {

    // ---- row-level fact policy ------------------------------------------------------------

    @Test fun `hub rows carry no facts`() {
        assertFalse(ShelfAdapter.factsIn(listOf(Item(title = "Wildwood"), Item(title = "Poseidon"))))
    }

    @Test fun `a tube row is one whose items bring their own byline or runtime`() {
        assertTrue(ShelfAdapter.factsIn(listOf(Item(), Item(cardMeta = "Kid's Day · 226M views · 2 years ago"))))
        assertTrue(ShelfAdapter.factsIn(listOf(Item(cardDuration = "21:37"))))
        assertFalse(ShelfAdapter.factsIn(listOf(Item(cardMeta = "", cardDuration = ""))))
        assertFalse(ShelfAdapter.factsIn(emptyList()))
    }

    // ---- caption band: hub numbers never move ---------------------------------------------

    private val minBand = 40 // stand-in; overridden per case below

    @Test fun `hub bands keep their exact pre-p42 numbers in every geometry`() {
        // below packs: the pack's own captionBlock, never grown because a stranger row has facts.
        assertEquals(101, ShelfAdapter.captionBand(below = true, frame = false, tubeFacts = false,
            captionBlockPx = 101, framePx = 56, tubeExtraPx = 58, minTubeBandPx = minBand))
        // frame packs: fixed 56 for hub rows.
        assertEquals(56, ShelfAdapter.captionBand(below = false, frame = true, tubeFacts = false,
            captionBlockPx = 62, framePx = 56, tubeExtraPx = 58, minTubeBandPx = minBand))
        // overlay + glass (ps5): zero band for hub rows — art is the caption surface there.
        assertEquals(0, ShelfAdapter.captionBand(below = false, frame = false, tubeFacts = false,
            captionBlockPx = 62, framePx = 56, tubeExtraPx = 58, minTubeBandPx = minBand))
    }

    @Test fun `below packs are untouched even when the row carries facts`() {
        // The Kids/apple/scene tube path passed on-device pre-p42; it must not move a pixel.
        assertEquals(101, ShelfAdapter.captionBand(below = true, frame = false, tubeFacts = true,
            captionBlockPx = 101, framePx = 56, tubeExtraPx = 58, minTubeBandPx = 999))
    }

    @Test fun `tube rows grow the band under overlay, glass and frame alike`() {
        val ps5 = ShelfAdapter.tubeBandPx(18f, 15f, 10, 8, 6, 6) // scenix-ps5: type.caption 18, type.meta 15
        // ps5 numbers: the p42 build reserved 62+58=120; the fit check agrees it was enough for the TEXT,
        // which is why the p42 bug was visibility, not room.
        assertTrue(ps5 <= 120)
        assertEquals(120, ShelfAdapter.captionBand(below = false, frame = false, tubeFacts = true,
            captionBlockPx = 62, framePx = 56, tubeExtraPx = 58, minTubeBandPx = ps5))
        // A frame pack's tube row used to keep the hub's 56px — too small once a byline joins the title.
        val big = ShelfAdapter.tubeBandPx(30f, 20f, 10, 8, 6, 6)
        assertEquals(maxOf(56 + 58, big), ShelfAdapter.captionBand(below = false, frame = true, tubeFacts = true,
            captionBlockPx = 62, framePx = 56, tubeExtraPx = 58, minTubeBandPx = big))
    }

    @Test fun `a pack with huge type gets a band that actually fits its own letters`() {
        // 40px title lines with a 30px byline: 120px (the old constant sum) could never hold them.
        val needed = ShelfAdapter.tubeBandPx(40f, 30f, 10, 8, 6, 6)
        assertTrue(needed > 120)
        val band = ShelfAdapter.captionBand(below = false, frame = false, tubeFacts = true,
            captionBlockPx = 62, framePx = 56, tubeExtraPx = 58, minTubeBandPx = needed)
        assertEquals(needed, band)
        // The reserved band must hold BOTH lines stacked at their margins — the collision p42 suspects c
        // and b predicted for any pack whose type runs bigger than the constants were tuned for.
        val nameMargin = ShelfAdapter.tubeNameBottomMargin(6, 30f, 8, 6)
        val twoLines = (2f * 40f * 1.22f).toInt() + 10
        assertTrue(nameMargin + twoLines <= band)
    }

    @Test fun `ps5 numbers keep title clear of the byline`() {
        val metaPx = 15f
        val bottomPad = 6
        val margin = ShelfAdapter.tubeNameBottomMargin(bottomPad, metaPx, 8, 6)
        // Byline top edge sits at bottomPad + its height (meta + bottom padding); the title's bottom
        // margin must clear it by the gap.
        assertEquals(bottomPad + metaPx.toInt() + 8 + 6, margin)
        assertTrue(margin >= bottomPad + metaPx.toInt() + 8)
    }

    // ---- the byline gate --------------------------------------------------------------------

    private fun legacySub(below: Boolean, onTileFacts: Boolean, tubeFacts: Boolean) =
        (below || tubeFacts) && !onTileFacts

    @Test fun `hub rows collapse to exactly the old gate`() {
        for (below in booleanArrayOf(false, true))
            for (onTile in booleanArrayOf(false, true)) {
                assertEquals(
                    legacySub(below, onTile, false),
                    ShelfAdapter.subVisible(below, onTile, tubeRow = false, itemHasFacts = false),
                )
                // Even an item that somehow carries facts in a hub-shaped row changes nothing:
                // the ROW decides hub policy, and factsIn said this row is hub.
                assertEquals(
                    legacySub(below, onTile, false),
                    ShelfAdapter.subVisible(below, onTile, tubeRow = false, itemHasFacts = true),
                )
            }
    }

    @Test fun `tube rows show the byline under every geometry including the Kids tile`() {
        // glass/frame/overlay: same as before the fix.
        assertTrue(ShelfAdapter.subVisible(below = false, onTileFacts = false, tubeRow = true, itemHasFacts = true))
        // below non-square (apple scene): same as before.
        assertTrue(ShelfAdapter.subVisible(below = true, onTileFacts = false, tubeRow = true, itemHasFacts = true))
        // Kids square tile (below+poster+tileSquare): p42 hid the byline here — one pack missing a fact.
        assertTrue(ShelfAdapter.subVisible(below = true, onTileFacts = true, tubeRow = true, itemHasFacts = true))
        assertFalse(legacySub(below = true, onTileFacts = true, tubeFacts = true)) // the old answer, for the record
    }

    @Test fun `the only divergence from the old gate is a tube item carrying facts on a tile-facts pack`() {
        for (below in booleanArrayOf(false, true))
            for (onTile in booleanArrayOf(false, true))
                for (facts in booleanArrayOf(false, true)) {
                    val legacy = legacySub(below, onTile, true)
                    val now = ShelfAdapter.subVisible(below, onTile, tubeRow = true, itemHasFacts = facts)
                    // The old gate keyed off `below`; the new one keys off the item. So the byline comes
                    // back on EVERY pack whose tiles previously swallowed it (kids square tiles AND the
                    // glass/overlay on-tile-facts layout) — but only for items that actually carry facts,
                    // and never on a tube item without them.
                    if (onTile && facts) assertTrue("tube facts must reach the byline", now && !legacy)
                    else assertEquals(legacy, now)
                }
    }

    // ---- pool identity -----------------------------------------------------------------------

    @Test fun `the fact band never collides with a ShelfShape flag`() {
        // ShelfShape owns 1..256; the adapter's fact bit must live clear of it so a recycled holder is
        // never shared between a banded and an unbanded tile of every other identical property.
        var shapeUnion = 0
        for (bit in listOf(
            com.scenix.tv.core.ShelfShape.POSTER, com.scenix.tv.core.ShelfShape.LANDSCAPE,
            com.scenix.tv.core.ShelfShape.RANKED, com.scenix.tv.core.ShelfShape.FRAME,
            com.scenix.tv.core.ShelfShape.BELOW, com.scenix.tv.core.ShelfShape.SQUARE,
            com.scenix.tv.core.ShelfShape.GLASS, com.scenix.tv.core.ShelfShape.FEATURED,
            com.scenix.tv.core.ShelfShape.SEE_ALL,
        )) {
            shapeUnion = shapeUnion or bit
        }
        assertEquals(0, ShelfAdapter.FACTS_BIT and shapeUnion)
        assertTrue(ShelfAdapter.FACTS_BIT > 0)
    }
}
