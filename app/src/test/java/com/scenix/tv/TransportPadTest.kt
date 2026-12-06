package com.scenix.tv

import com.scenix.tv.tube.Control
import com.scenix.tv.tube.PadKey
import com.scenix.tv.tube.SheetKind
import com.scenix.tv.tube.Stop
import com.scenix.tv.tube.TransportPad
import com.scenix.tv.tube.belowClaimAllowed
import com.scenix.tv.tube.TransportRows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

/**
 * The transport's D-pad contract, pinned without a screen.
 *
 * The owner's complaint ("tumne kisi bhi cheej ko component level pe banaya he nahi hai") is why this
 * file exists: before the component, "is every chip reachable from the timeline?" could only be answered
 * by a person pressing keys on the sofa, and a focus bug had no failing test behind it. These walk the
 * arithmetic in [TransportPad] instead.
 *
 * Every case names the behaviour a remote delivers, not an implementation detail: the count fed in is the
 * number of chips the surface actually mounted (invisible chips are not stops).
 */
class TransportPadTest {

    private val allKeys = PadKey.entries.toList()

    // ---- what a surface declares -----------------------------------------------------------

    @Test fun `the component knows exactly the ten controls the owner named`() {
        assertEquals(10, TransportRows.standard.size)
        assertEquals(TransportRows.standard.size, TransportRows.standard.distinct().size)
        assertEquals(
            listOf(
                Control.PLAY, Control.PREVIOUS, Control.BACK_10, Control.FORWARD_10, Control.NEXT,
                Control.SPEED, Control.QUALITY, Control.SUBTITLES, Control.AUDIO, Control.SAVE,
            ),
            TransportRows.standard,
        )
    }

    @Test fun `a tube clip keeps its tube-only chips in the approved order`() {
        assertEquals(
            listOf(
                Control.PLAY, Control.BACK_10, Control.SUBTITLES, Control.AUDIO, Control.SPEED,
                Control.QUALITY, Control.PICTURE_SIZE, Control.NEXT, Control.SAVE,
            ),
            TransportRows.tube,
        )
        assertTrue(Control.SAVE in TransportRows.tube)
        assertTrue(Control.NEXT in TransportRows.tube)
        assertFalse(Control.EPISODES in TransportRows.tube)
        assertEquals(TransportRows.tube.size, TransportRows.tube.distinct().size)
    }

    @Test fun `household media never mounts a tube-only chip`() {
        // The household row is the pre-component chrome: play, −10, Subtitles, Audio, Speed, Quality,
        // Picture size, then Next episode and the series-only Episodes list.
        assertEquals(
            listOf(
                Control.PLAY, Control.BACK_10, Control.SUBTITLES, Control.AUDIO, Control.SPEED,
                Control.QUALITY, Control.PICTURE_SIZE, Control.NEXT, Control.EPISODES,
            ),
            TransportRows.household,
        )
        for (only in TransportRows.tubeOnly) {
            assertFalse("household chrome grew $only", only in TransportRows.household)
        }
        assertFalse(Control.EPISODES in TransportRows.tube)
        assertEquals(TransportRows.household.size, TransportRows.household.distinct().size)
    }

    // ---- seek bar → chips ------------------------------------------------------------------

    @Test fun `DOWN from the seek bar lands in the chip row`() {
        for (n in 1..10) {
            assertEquals(Stop.Chip(0), TransportPad.nextStop(Stop.Seek, PadKey.DOWN, n))
        }
    }

    @Test fun `every chip is reachable from the seek bar in one DOWN and a walk`() {
        for (n in 1..10) {
            // One DOWN is the whole distance to the row...
            val entered = TransportPad.nextStop(Stop.Seek, PadKey.DOWN, n)
            assertEquals(Stop.Chip(0), entered)
            // ...and from there RIGHT visits each chip once, in the order the eye reads them.
            var at: Stop = entered
            for (i in 0 until n) {
                assertEquals(Stop.Chip(i), at)
                at = TransportPad.nextStop(at, PadKey.RIGHT, n)
            }
            // The last RIGHT is the end of the row, and it stays there.
            assertEquals(Stop.Chip(n - 1), at)
        }
    }

    @Test fun `every chip is reachable from every other chip`() {
        for (n in 1..10) {
            for (from in 0 until n) {
                assertEquals(
                    "chips unreachable from Chip($from) of $n",
                    (0 until n).toSet(),
                    TransportPad.reachableChips(Stop.Chip(from), n),
                )
            }
        }
    }

    @Test fun `UP on the tube timeline dismisses chrome while household focus stays`() {
        assertEquals(Stop.Hidden, TransportPad.nextStop(Stop.Seek, PadKey.UP, 9, dismissAtTop = true))
        assertEquals(Stop.Seek, TransportPad.nextStop(Stop.Seek, PadKey.UP, 9))
    }

    @Test fun `UP from any chip returns to the seek bar`() {
        for (n in 1..10) {
            for (i in 0 until n) {
                assertEquals(Stop.Seek, TransportPad.nextStop(Stop.Chip(i), PadKey.UP, n))
            }
        }
    }

    @Test fun `DOWN from the last chip does nothing at all`() {
        for (n in 1..10) {
            val last = Stop.Chip(n - 1)
            assertEquals(last, TransportPad.nextStop(last, PadKey.DOWN, n))
        }
        // And from the middle of the row too: DOWN is not a third way to walk it.
        assertEquals(Stop.Chip(3), TransportPad.nextStop(Stop.Chip(3), PadKey.DOWN, 9))
    }

    @Test fun `the row ends are walls, not holes`() {
        for (n in 1..10) {
            assertEquals(Stop.Chip(0), TransportPad.nextStop(Stop.Chip(0), PadKey.LEFT, n))
            assertEquals(Stop.Chip(n - 1), TransportPad.nextStop(Stop.Chip(n - 1), PadKey.RIGHT, n))
        }
    }

    // ---- hidden chrome ---------------------------------------------------------------------

    @Test fun `a direction press on a hidden chrome reveals it onto the seek bar`() {
        for (n in 0..10) {
            for (k in listOf(PadKey.UP, PadKey.DOWN, PadKey.LEFT, PadKey.RIGHT)) {
                assertEquals("n=$n key=$k", Stop.Seek, TransportPad.nextStop(Stop.Hidden, k, n))
            }
        }
    }

    @Test fun `BACK on a hidden chrome is left to the surface`() {
        // The player exits on that press; the transport does not pretend it is a focus move.
        for (n in 0..10) {
            assertEquals(Stop.Hidden, TransportPad.nextStop(Stop.Hidden, PadKey.BACK, n))
        }
    }

    // ---- sheets ----------------------------------------------------------------------------

    @Test fun `BACK from a sheet returns the ring to the chip that opened it`() {
        for (n in 1..10) {
            for (anchor in 0 until n) {
                val sheet = TransportPad.sheetStop(Stop.Chip(anchor), SheetKind.QUALITY, rows = 6, selected = 2)
                assertTrue(sheet is Stop.Sheet)
                assertEquals(
                    Stop.Chip(anchor),
                    TransportPad.nextStop(sheet, PadKey.BACK, n),
                )
            }
        }
    }

    @Test fun `OK inside a sheet gives the ring back to its anchor too`() {
        for (n in 1..10) {
            val sheet = TransportPad.sheetStop(Stop.Chip(n - 1), SheetKind.AUDIO, rows = 4, selected = 3)
            assertEquals(Stop.Chip(n - 1), TransportPad.nextStop(sheet, PadKey.OK, n))
        }
    }

    @Test fun `a sheet's own walk clamps at both ends`() {
        val sheet = TransportPad.sheetStop(Stop.Chip(1), SheetKind.SPEED, rows = 7, selected = 3)
            as Stop.Sheet
        assertEquals(SheetKind.SPEED, sheet.kind)
        assertEquals(3, sheet.row)
        // DOWN to the last row, then no further.
        var at: Stop = sheet
        for (expected in 4..6) {
            at = TransportPad.nextStop(at, PadKey.DOWN, 9)
            assertEquals(expected, (at as Stop.Sheet).row)
        }
        assertEquals(6, (TransportPad.nextStop(at, PadKey.DOWN, 9) as Stop.Sheet).row)
        // UP back to the first row, then no further.
        for (expected in 5 downTo 0) {
            at = TransportPad.nextStop(at, PadKey.UP, 9)
            assertEquals(expected, (at as Stop.Sheet).row)
        }
        assertEquals(0, (TransportPad.nextStop(at, PadKey.UP, 9) as Stop.Sheet).row)
    }

    @Test fun `opening a sheet from the timeline anchors on the first chip`() {
        val sheet = TransportPad.sheetStop(Stop.Seek, SheetKind.AUDIO, rows = 3, selected = 0) as Stop.Sheet
        assertEquals(0, sheet.anchor)
        assertEquals(Stop.Chip(0), TransportPad.nextStop(sheet, PadKey.BACK, 5))
    }

    @Test fun `a selected row outside the sheet clamps into it`() {
        val high = TransportPad.sheetStop(Stop.Chip(0), SheetKind.QUALITY, rows = 3, selected = 9) as Stop.Sheet
        assertEquals(2, high.row)
        val low = TransportPad.sheetStop(Stop.Chip(0), SheetKind.QUALITY, rows = 3, selected = -4) as Stop.Sheet
        assertEquals(0, low.row)
        val empty = TransportPad.sheetStop(Stop.Chip(0), SheetKind.QUALITY, rows = 0, selected = 5) as Stop.Sheet
        assertEquals(0, empty.row)
        // An empty sheet cannot strand the viewer: BACK still returns the ring.
        assertEquals(Stop.Chip(0), TransportPad.nextStop(empty, PadKey.BACK, 3))
    }

    // ---- degenerate rows -------------------------------------------------------------------

    @Test fun `an empty chip row cannot strand the ring`() {
        assertEquals(Stop.Seek, TransportPad.nextStop(Stop.Seek, PadKey.DOWN, 0))
        assertEquals(Stop.Seek, TransportPad.nextStop(Stop.Seek, PadKey.UP, 0))
        assertEquals(Stop.Seek, TransportPad.normalize(Stop.Chip(4), 0))
        assertEquals(Stop.Seek, TransportPad.normalize(Stop.Chip(-2), 0))
        assertTrue(TransportPad.reachableChips(Stop.Seek, 0).isEmpty())
    }

    @Test fun `a chip row that shrank keeps the ring inside it`() {
        assertEquals(Stop.Chip(2), TransportPad.normalize(Stop.Chip(7), 3))
        assertEquals(Stop.Chip(0), TransportPad.normalize(Stop.Chip(-1), 3))
        // The ring then walks the smaller row normally.
        assertEquals(Stop.Chip(1), TransportPad.nextStop(Stop.Chip(2), PadKey.LEFT, 3))
    }

    // ---- the whole keyboard, hammered ------------------------------------------------------

    @Test fun `no sequence of presses can leave the legal stops`() {
        val rand = Random(52)
        for (n in 0..10) {
            var at: Stop = Stop.Hidden
            repeat(20_000) {
                val key = allKeys[rand.nextInt(allKeys.size)]
                at = TransportPad.nextStop(at, key, n)
                when (val s = at) {
                    Stop.Hidden, Stop.Seek -> Unit
                    is Stop.Chip -> assertTrue(
                        "Chip(${s.index}) outside a row of $n", s.index in 0 until n,
                    )
                    is Stop.Sheet -> {
                        assertTrue("row ${s.row} of ${s.rows}", s.rows == 0 || s.row in 0 until s.rows)
                        assertTrue("anchor ${s.anchor} of $n", s.anchor in 0..maxOf(n - 1, 0))
                    }
                }
            }
        }
    }

    @Test fun `the pad is a pure function of its inputs`() {
        // Same stop + key + count answers the same route twice — the component relies on being able to
        // ask again (a rebuild, a retry) without the answer depending on what was pressed before.
        for (n in 1..10) {
            for (i in 0 until n) {
                for (k in allKeys) {
                    val a = TransportPad.nextStop(Stop.Chip(i), k, n)
                    val b = TransportPad.nextStop(Stop.Chip(i), k, n)
                    assertEquals(a, b)
                }
            }
        }
    }

    @Test fun `the tube row's chips are all stops on the same route`() {
        // The declaration and the arithmetic are pinned to each other: mount the tube row, and every
        // chip in it is a stop the timeline can reach and UP can leave.
        val n = TransportRows.tube.size
        assertEquals((0 until n).toSet(), TransportPad.reachableChips(Stop.Seek, n))
        for (i in 0 until n) {
            assertEquals(Stop.Seek, TransportPad.nextStop(Stop.Chip(i), PadKey.UP, n))
            assertNotEquals(Stop.Chip(i), TransportPad.nextStop(Stop.Chip(i), PadKey.UP, n))
        }
    }

    @Test fun `below can only be claimed from the chip row`() {
        // The owner's "options select nahi kar sakta" (2026-11-22) happened because a suggestion strip
        // below the transport claimed DOWN pressed on the timeline, skipping the controls entirely.
        // A row below may only ever take the ring from a chip — never past the row.
        assertFalse(belowClaimAllowed(Stop.Hidden))
        assertFalse(belowClaimAllowed(Stop.Seek))
        assertTrue(belowClaimAllowed(Stop.Chip(0)))
        assertTrue(belowClaimAllowed(Stop.Chip(8)))
        // And with such a strip mounted, the timeline's own DOWN is still the first chip.
        for (chips in 1..9) assertEquals(Stop.Chip(0), TransportPad.nextStop(Stop.Seek, PadKey.DOWN, chips))
    }
}
