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

    @Test fun `the over-art bit is its own shape, clear of the band bit and of ShelfShape`() {
        // A holder built for a band UNDER the art must never come back as the over-art shape: the two
        // differ by a whole caption band of height, which a shared pool would paint as a cropped picture
        // or a floating name. So the overlay answer gets a bit of its own, disjoint from everything else.
        assertTrue(ShelfAdapter.FACTS_OVERLAY_BIT > 0)
        assertEquals(0, ShelfAdapter.FACTS_OVERLAY_BIT and ShelfAdapter.FACTS_BIT)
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
        assertEquals(0, ShelfAdapter.FACTS_OVERLAY_BIT and shapeUnion)
    }

    // ---- cards.tube.caption: "overlay" ---------------------------------------------------------
    //
    // The owner's density ruling: the tube home must feel like the reference television app, three rows
    // a screen. The reserved band under the art is what made one rail 588 px on a 1080 panel, so a pack
    // can now say `cards.tube.caption: "overlay"` and get title + byline + runtime pill ON the picture.
    // These tests hold the arithmetic that replaces the band; the device only has to show it.

    @Test fun `the token's vocabulary keeps every old pack on its band`() {
        assertTrue(com.scenix.tv.core.tubeCaptionIsOverlay("overlay"))
        assertTrue(com.scenix.tv.core.tubeCaptionIsOverlay("  OVERLAY "))
        // The old Boolean the five packs shipped before this token: org.json hands it over as a string.
        assertFalse(com.scenix.tv.core.tubeCaptionIsOverlay("true"))
        assertFalse(com.scenix.tv.core.tubeCaptionIsOverlay("false"))
        assertFalse(com.scenix.tv.core.tubeCaptionIsOverlay("below"))
        // A pack that says nothing keeps today's below-art band — the default is the shipped look.
        assertFalse(com.scenix.tv.core.tubeCaptionIsOverlay(null))
        assertFalse(com.scenix.tv.core.tubeCaptionIsOverlay(""))
    }

    @Test fun `an over-art row reserves no band and every other row keeps its own`() {
        // Hub rows never carry facts, so they have no band to lose in either mode.
        assertEquals(0, ShelfAdapter.factsBandHeight(overlay = false, bandPx = 0))
        assertEquals(0, ShelfAdapter.factsBandHeight(overlay = true, bandPx = 0))
        // A tube row under a band pack keeps the exact band it had; an over-art row reserves nothing.
        assertEquals(85, ShelfAdapter.factsBandHeight(overlay = false, bandPx = 85))
        assertEquals(0, ShelfAdapter.factsBandHeight(overlay = true, bandPx = 85))
    }

    @Test fun `the over-art block is exactly the band it replaces`() {
        // Classic pack numbers on the canvas: type.caption 19, type.meta 17, and the same paddings the
        // reserved band was measured with — so the facts lose nothing but the space they used to occupy.
        val block = ShelfAdapter.tubeBandPx(19f, 17f, 10, 8, 6, 6)
        assertEquals(93, block) // two 19 px title lines (46) + 10 + gap 6 + 17 + 8 + 6
        // The wash behind it is the block plus half again of fade up the picture …
        assertEquals(block + block / 2, ShelfAdapter.overlayScrimPx(block, artPx = 0))
        // … capped at two thirds of the artwork, so a big-type pack cannot black out its whole thumbnail.
        assertEquals(2 * 189 / 3, ShelfAdapter.overlayScrimPx(block, artPx = 189))
        // On a tile too short for the cap, covering the text still wins: facts never stand on bare pixel.
        assertEquals(block, ShelfAdapter.overlayScrimPx(block, artPx = 100))
    }

    @Test fun `the runtime pill clears the title block instead of covering it`() {
        // The title's bottom margin is the byline box (its height, padding and the gap) — the band's own
        // arithmetic. The pill stands a further two title lines up, so a two-line title cannot collide.
        val metaPx = 17f
        val nameBottom = ShelfAdapter.tubeNameBottomMargin(6, metaPx, 8, 6)
        assertEquals(6 + 17 + 8 + 6, nameBottom)
        val twoLines = ShelfAdapter.twoTitleLinesPx(19f)
        assertEquals(46, twoLines)
        val pill = ShelfAdapter.overlayPillBottomPx(nameBottom, 19f, 6)
        assertEquals(nameBottom + twoLines + 6, pill)
        assertTrue("the pill's bottom edge must sit above the title's top edge", pill - twoLines >= nameBottom)
        // And it still stands on the picture: pill + its own height stays inside the 16:9 tile.
        assertTrue(pill < 189)
    }

    @Test fun `the block drops to one title line only when the pill cannot stand above two`() {
        // Dark pack on the canvas: byline box 37, two 19 px title lines 46, the pill's gap 6 and the pill
        // itself (type.meta 13 + its own 3+3 padding) — 108 px of slot inside a 189 px picture.
        val nameBottom = ShelfAdapter.tubeNameBottomMargin(6, 17f, 8, 6)
        val pill = 13 + 6
        val slotTwo = ShelfAdapter.overlayPillSlotPx(nameBottom, 2, 19f, 6, pill)
        val slotOne = ShelfAdapter.overlayPillSlotPx(nameBottom, 1, 19f, 6, pill)
        assertEquals(108, slotTwo)
        assertTrue(slotOne < slotTwo)
        assertEquals(2, ShelfAdapter.overlayTitleLines(artPx = 189, pillSlotTwoLinesPx = slotTwo))
        // Without a known picture height the reference's two lines win.
        assertEquals(2, ShelfAdapter.overlayTitleLines(artPx = 0, pillSlotTwoLinesPx = slotTwo))
        // Kids at a 1.5 household zoom: type.caption 36, type.meta 22, on a 158 px inset picture. Two lines
        // would need 179 px, so the block takes ONE line — 153 px — rather than printing off the tile.
        val kidsName = ShelfAdapter.tubeNameBottomMargin(9, 22f, 12, 9)
        val kidsSlotTwo = ShelfAdapter.overlayPillSlotPx(kidsName, 2, 36f, 9, 22 + 9)
        assertEquals(179, kidsSlotTwo)
        assertEquals(1, ShelfAdapter.overlayTitleLines(artPx = 158, pillSlotTwoLinesPx = kidsSlotTwo))
        val kidsSlotOne = ShelfAdapter.overlayPillSlotPx(kidsName, 1, 36f, 9, 22 + 9)
        assertTrue("one line is what makes the pill fit", kidsSlotOne <= 158)
        // And the block it reserves shrinks with it, so the wash follows the lines that are printed.
        assertTrue(
            ShelfAdapter.tubeBandPx(36f, 22f, 10, 8, 6, 6, lines = 1) <
                ShelfAdapter.tubeBandPx(36f, 22f, 10, 8, 6, 6, lines = 2),
        )
    }

    @Test fun `a taller type scale widens the block and the wash together`() {
        val small = ShelfAdapter.tubeBandPx(18f, 15f, 10, 8, 6, 6)
        val big = ShelfAdapter.tubeBandPx(36f, 30f, 10, 8, 6, 6)
        assertTrue(big > small)
        // Given a tile tall enough for the cap not to bind, both follow the type scale.
        assertTrue(ShelfAdapter.overlayScrimPx(big, artPx = 600) > ShelfAdapter.overlayScrimPx(small, artPx = 600))
        // A fixed 140 px wash would stop covering a block this tall; the derived one never does.
        assertTrue(ShelfAdapter.overlayScrimPx(big, artPx = 0) > 140)
    }

    @Test fun `the rail is shorter by exactly the reserved band`() {
        // The rail's RecyclerView is wrap_content: two railGlowPad insets plus the tallest tile. So the
        // whole rail change is the band, and nothing else may move with it.
        for (band in intArrayOf(60, 80, 85, 120)) {
            val art = 189
            val railBefore = 2 * 44 + art + band
            val railAfter = 2 * 44 + art + ShelfAdapter.factsBandHeight(overlay = true, bandPx = band)
            assertEquals(band, railBefore - railAfter)
            // A hub row's rail is the same before and after, which is the invariance the owner asked for.
            assertEquals(railBefore, 2 * 44 + art + ShelfAdapter.factsBandHeight(overlay = false, bandPx = band))
        }
    }

    @Test fun `a 1080 screen at the canvas scale holds the third row once the band is gone`() {
        // The measured defect, as arithmetic: one rail on a 1080 panel is the rail's insets + a 337 px
        // 16:9 tile (189) + the 85 px band + one line of type.rowTitle (32 at 1.22) and its 12 px pad.
        val insets = 2 * 44
        val art = 189
        val band = 85
        val head = ((32 * 1.22f).toInt()) + 12
        val before = 1080 / (insets + art + band + head)
        val after = 1080 / (insets + art + ShelfAdapter.factsBandHeight(overlay = true, bandPx = band) + head)
        assertEquals(2, before) // "a screen shows under two rows" — the owner's report
        assertEquals(3, after)  // three rows on the same panel
    }
}
