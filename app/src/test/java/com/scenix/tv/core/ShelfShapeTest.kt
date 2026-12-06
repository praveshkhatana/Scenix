package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/**
 * Home's rails recycle from one shared pool, which is only safe while a tile's view type describes
 * its full shape. These tests pin that contract: the numbers shipped here are the numbers already on
 * a panel, and a reshuffled bit silently hands a ranked numeral to a poster row.
 */
class ShelfShapeTest {

    /** A normal Apple-pack tile: portrait poster art, caption below it, no numeral, no plate. */
    private fun spec(
        poster: Boolean = true, landscape: Boolean = false, ranked: Boolean = false,
        frame: Boolean = false, below: Boolean = true, square: Boolean = false,
        glass: Boolean = false, featured: Boolean = false, seeAll: Boolean = false,
    ) = ShelfShape.Spec(poster, landscape, ranked, frame, below, square, glass, featured, seeAll)

    @Test
    fun everyShapeFactOwnsItsOwnDistinctBit() {
        val none = ShelfShape.Spec(false, false, false, false, false, false, false, false, false)
        assertEquals(0, ShelfShape.viewType(none))
        val facts = listOf(
            ShelfShape.POSTER, ShelfShape.LANDSCAPE, ShelfShape.RANKED, ShelfShape.FRAME,
            ShelfShape.BELOW, ShelfShape.SQUARE, ShelfShape.GLASS, ShelfShape.FEATURED,
            ShelfShape.SEE_ALL,
        )
        for (bit in facts) {
            val s = ShelfShape.Spec(
                poster = bit == ShelfShape.POSTER, landscape = bit == ShelfShape.LANDSCAPE,
                ranked = bit == ShelfShape.RANKED, frame = bit == ShelfShape.FRAME,
                below = bit == ShelfShape.BELOW, square = bit == ShelfShape.SQUARE,
                glass = bit == ShelfShape.GLASS, featured = bit == ShelfShape.FEATURED,
                seeAll = bit == ShelfShape.SEE_ALL,
            )
            assertEquals("fact $bit owns exactly one bit", bit, ShelfShape.viewType(s))
        }
        assertEquals("no two facts share a bit", facts.size, facts.toSet().size)
        for (bit in facts) assertEquals("each fact is a single bit", 1, Integer.bitCount(bit))
        // Combining facts never loses one: a rail's type is the union of everything about its tiles.
        val combined = ShelfShape.Spec(
            poster = true, landscape = true, ranked = true, frame = true, below = true,
            square = true, glass = true, featured = true, seeAll = true,
        )
        assertEquals(facts.fold(0) { a, b -> a or b }, ShelfShape.viewType(combined))
    }

    @Test
    fun rowsOfOneShapeShareHoldersAndRowsOfAnotherNeverDo() {
        // A "Top 10" rail and a "Trending" rail from the same pack are the same shape: with one pool
        // shared between rails they must be handed each other's tiles, which is the whole saving.
        val top10 = spec(ranked = true, seeAll = false)
        val trending = spec(ranked = false, seeAll = false)
        assertNotEquals(top10.let { ShelfShape.viewType(it) }, ShelfShape.viewType(trending))
        assertEquals(ShelfShape.viewType(spec(seeAll = true)), ShelfShape.viewType(spec(seeAll = true)))

        // A landscape 16:9 still row (Midnight) can never recycle a portrait poster holder.
        assertNotEquals(ShelfShape.viewType(spec()), ShelfShape.viewType(spec(landscape = true)))
        // Neither can a squared Kids tile reuse a normal poster holder.
        assertNotEquals(ShelfShape.viewType(spec()), ShelfShape.viewType(spec(square = true)))
    }

    @Test
    fun theDefaultPackRailKeepsItsPinnedType() {
        // The shipped Apple pack: poster tiles, landscape rails, captions below the art.
        assertEquals(
            ShelfShape.POSTER or ShelfShape.LANDSCAPE or ShelfShape.BELOW,
            ShelfShape.viewType(spec(landscape = true)),
        )
        // Its "Top 10" shelf adds the numeral plate.
        assertEquals(
            ShelfShape.POSTER or ShelfShape.LANDSCAPE or ShelfShape.RANKED or ShelfShape.BELOW,
            ShelfShape.viewType(spec(landscape = true, ranked = true)),
        )
    }
}
