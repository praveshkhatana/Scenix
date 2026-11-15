package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The wait a never-started copy gets must come from what the copy asked for, not from media3's default.
 * Measured on the household hub, one dead proxy source held the screen for 121,792 ms and was retried
 * three times before the panel gave up; the answer had already stated `need=3.54`.
 */
class StallBudgetTest {

    @Test
    fun `a copy stating a high bitrate is judged quickly`() {
        // 8 MB at 100 Mbps would land in 687 ms; the floor keeps that from becoming a handshake race.
        assertEquals(StallBudget.FLOOR_MS, StallBudget.firstByteMs(100.0))
        assertTrue(StallBudget.firstByteMs(20.0) < StallBudget.CAP_MS)
    }

    @Test
    fun `the rate on tonight's dead source gets seconds not two minutes`() {
        // 8 MB of cushion at 3.54 Mbps would take ~19 s to fill, so an empty source is proof long before.
        val ms = StallBudget.firstByteMs(3.54)
        assertTrue("was $ms", ms in StallBudget.FLOOR_MS..StallBudget.CAP_MS)
        assertEquals(StallBudget.CAP_MS, ms)
        assertTrue("must beat media3's observed 121792ms wait", ms < 121_792L / 4)
    }

    @Test
    fun `a slow copy still gets the full cap rather than being killed early`() {
        assertEquals(StallBudget.CAP_MS, StallBudget.firstByteMs(0.2))
    }

    @Test
    fun `an answer that states no bitrate is treated as unknown, not as instant`() {
        assertEquals(StallBudget.CAP_MS, StallBudget.firstByteMs(null))
        assertEquals(StallBudget.CAP_MS, StallBudget.firstByteMs(0.0))
        assertEquals(StallBudget.CAP_MS, StallBudget.firstByteMs(Double.NaN))
    }

    @Test
    fun `the bitrate is read from the proxy url the hub hands the player`() {
        assertEquals(3.54, StallBudget.needOf(
            "http://10.0.2.2:8795/app/v1/proxy?u=http%3A%2F%2F127.0.0.1%3A8090%2Fapi%2Fstream%2Fc62974&need=3.54",
        )!!, 0.0001)
        assertNull(StallBudget.needOf("http://10.0.2.2:8795/app/v1/proxy?u=http%3A%2F%2F127.0.0.1%3A8090"))
        assertNull(StallBudget.needOf("/app/v1/local/imdb:tt7526136"))
        assertNull(StallBudget.needOf(null))
        assertNull(StallBudget.needOf("http://h/p?need=0"))
        assertNull(StallBudget.needOf("http://h/p?needy=3"))
    }

    @Test
    fun `the floor and cap bracket every possible answer`() {
        for (need in doubleArrayOf(0.01, 0.5, 1.0, 8.0, 100.0, 10_000.0)) {
            val ms = StallBudget.firstByteMs(need)
            assertTrue("need=$need -> $ms", ms >= StallBudget.FLOOR_MS && ms <= StallBudget.CAP_MS)
        }
    }
}
