package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Why this file exists: on the 15th November a Play press on a torrentio film never reached a moving picture,
 * and the reason was not the wire. The press seats a handful of copies and tries them in order; the seats went
 * to the best resolution/size pairs, every copy the engine tried had no peer answering, and a release of the
 * same film stating 3,340 seeders sat untried inside the very same shelf answer (measured on the hub against
 * `imdb:tt7526136`, 218 copies). A television running its own engine reads that same shelf and pays more per
 * dead seat — up to 12 s of metadata wait each — so the ordering is a defect, not a tuning detail.
 *
 * These are plain JVM tests: the parsing and the tiering are pure decisions with nothing Android in them, and
 * a regression here is invisible on a screen until a viewer waits thirty seconds for a title that plays in four.
 */
class SeatLivenessTest {

    // ---- what the shelf states -------------------------------------------------------------

    @Test
    fun `a torrentio row states its swarm and the app can read it`() {
        assertEquals(3340, SeatLiveness.statedSeeders("Torrentio · Movie (2024) 1080p 👤 3,340 💾 2.1 GB"))
        assertEquals(938, SeatLiveness.statedSeeders("👤 938"))
        assertEquals(0, SeatLiveness.statedSeeders("Movie 720p 👤 0"))
    }

    @Test
    fun `a row that states no swarm stays unknown rather than being called dead`() = assertTrue(
        SeatLiveness.statedSeeders("Torrentio · Movie (2024) 1080p x265 💾 1.5 GB (DD+5.1 - 640Kbps)")
            == SeatLiveness.UNKNOWN,
    )

    @Test
    fun `sizes and bitrates on the same line are not mistaken for peers`() {
        // The only number on the line is a size; reading it as a swarm would promote a dead copy.
        assertEquals(SeatLiveness.UNKNOWN, SeatLiveness.statedSeeders("1.5 GB 640Kbps"))
        assertEquals(SeatLiveness.UNKNOWN, SeatLiveness.statedSeeders(null))
        assertEquals(SeatLiveness.UNKNOWN, SeatLiveness.statedSeeders(""))
    }

    @Test
    fun `digit grouping is stripped the way the hub strips it`() {
        // Both backends read one shelf, so both must answer the same for the same row — including the
        // hub's deliberate removal of "." which turns "👤 1.5" into 15 (hub/core/addons.js).
        assertEquals(15, SeatLiveness.statedSeeders("👤 1.5"))
        assertEquals(1200, SeatLiveness.statedSeeders("👤 1,200"))
    }

    // ---- what a seat is worth --------------------------------------------------------------

    @Test
    fun `a live swarm takes the front seat ahead of better-looking copies`() {
        assertEquals(-1, SeatLiveness.tier(3340, SeatLiveness.UNKNOWN, engineHolds = false))
        assertEquals(-1, SeatLiveness.tier(SeatLiveness.LIVE_SEEDERS, SeatLiveness.UNKNOWN, engineHolds = false))
    }

    @Test
    fun `a swarm too small to answer in time drops behind everything with a chance`() {
        assertEquals(1, SeatLiveness.tier(0, SeatLiveness.UNKNOWN, engineHolds = false))
        assertEquals(1, SeatLiveness.tier(2, SeatLiveness.UNKNOWN, engineHolds = false))
        assertEquals(0, SeatLiveness.tier(SeatLiveness.WEAK_SEEDERS, SeatLiveness.UNKNOWN, engineHolds = false))
    }

    @Test
    fun `an unstated swarm is neutral so quality order survives`() {
        // The household's ranking must not be rewritten by a formatting habit of one add-on.
        assertEquals(0, SeatLiveness.tier(SeatLiveness.UNKNOWN, SeatLiveness.UNKNOWN, engineHolds = false))
    }

    @Test
    fun `the engine holding the torrent is itself a reason to seat it first`() {
        // Metadata already resolving, or bytes already cached: this seat can start now, whatever the shelf said.
        assertEquals(-1, SeatLiveness.tier(SeatLiveness.UNKNOWN, SeatLiveness.UNKNOWN, engineHolds = true))
    }

    @Test
    fun `a counted swarm can raise a stale claim but never silently cancel one`() {
        // The shelf number is minutes old; the engine has just seen the peers answering.
        assertEquals(-1, SeatLiveness.tier(1, 3340, engineHolds = false))
        // The other direction is a judgement call, taken deliberately: an engine can report no peers for a
        // torrent it has merely idled out, so a shelf stating thousands is not cancelled by that reading —
        // the walk pays one metadata wait and finds out. Both backends resolve the conflict the same way
        // (max of the two numbers), which is what this pins down.
        assertEquals(-1, SeatLiveness.tier(3340, 0, engineHolds = false))
    }

    @Test
    fun `the thresholds are the hub's thresholds`() {
        // One rule, two backends. hub/index.js: PLAY_LIVE_SEEDERS=25, PLAY_WEAK_SEEDERS=3.
        assertEquals(25, SeatLiveness.LIVE_SEEDERS)
        assertEquals(3, SeatLiveness.WEAK_SEEDERS)
        assertEquals(-1, SeatLiveness.UNKNOWN)
    }

    // ---- the seat cut itself ---------------------------------------------------------------
    // Measured on a panel with 156 copies of one film: every cold seat got 12 s of metadata wait, three of
    // them spent the whole 35 s budget, and the magnets that had actually started resolving sat last in the
    // queue because the warming mark outranked the swarm — so no press ever finished.

    private fun seatOrder(seats: List<Pair<Int, Boolean>>): List<String> =
        seats.mapIndexed { i, (tier, warming) -> i to SeatLiveness.seatKeys(tier, warming) }
            .sortedWith(compareBy({ it.second.first }, { it.second.second }))
            .map { it.first.toString() }

    @Test
    fun `a copy already mid-metadata is asked before a fresh copy with no peers`() {
        // 0 = live copy this engine is mid-way through (tier -1, warming), 1 = fresh copy whose swarm is dead.
        assertEquals(listOf("0", "1"), seatOrder(listOf(-1 to true, 1 to false)))
    }

    @Test
    fun `among equally live copies the one already warming waits behind a fresh one`() {
        assertEquals(listOf("1", "0"), seatOrder(listOf(-1 to true, -1 to false)))
    }

    @Test
    fun `an unstated swarm that is warming still waits behind an unstated fresh copy`() {
        assertEquals(listOf("1", "0"), seatOrder(listOf(0 to true, 0 to false)))
    }

    @Test
    fun `identical keys keep the quality order the household sees`() {
        // The walk reorders nothing when the evidence is the same; taste decides, as it always did.
        assertEquals(listOf("0", "1", "2"), seatOrder(listOf(-1 to false, -1 to false, -1 to false)))
    }
}
