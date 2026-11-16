package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * An estimate no byte went into must not read like one that did.
 *
 * Measured on emulator-5554 in standalone mode, one Play press: the first line of the session was
 * `bandwidth estimate 2400 kbps (0B in 0ms)`, and the very next line was a pacing decision taken from
 * it — the player asked a copy for 5.83 Mbps, that copy delivered nothing for 11.5 s, and the press
 * went on to a second dead copy before reaching one that streamed at 23 Mbps. The number was not
 * measured at all: media3's `DefaultBandwidthMeter.onNetworkTypeChanged` recomputes a country and
 * network-type table default and reports it through the same `bandwidthSample` event a real sample
 * uses, with zero bytes and zero elapsed time. At HEAD the same event carries our own
 * `LOCAL_LADDER_INITIAL_BITRATE_BPS` (9 Mbps) instead, which is the same defect wearing a different
 * constant: a configured assumption emitted in the shape of a measurement.
 *
 * These tests are pure JVM because the decision is arithmetic on two integers. What is being pinned is
 * not the value of the constant — the constant is allowed to exist, and seeding a ladder from an
 * assumption is a legitimate optimisation. What is pinned is that the value is never *called* a
 * measurement unless bytes were counted, and never counted as evidence about the link.
 */
class BandwidthHonestyTest {

    @Test
    fun `zero bytes is an assumption and says so`() {
        val reading = BandwidthHonesty.of(bitrateBps = 2_400_000L, totalBytesLoaded = 0L, totalLoadTimeMs = 0)
        assertFalse("0B in 0ms must never be reported as measured", reading.measured)
        assertEquals("assumed", reading.kind)
    }

    @Test
    fun `the head of a session is the case that actually shipped`() {
        // The literal pair from the logcat timeline in the report.
        val reading = BandwidthHonesty.of(bitrateBps = 2_400_000L, totalBytesLoaded = 0L, totalLoadTimeMs = 0)
        assertEquals(2400L, reading.kbps)
        assertTrue("must not read as a measurement", reading.describe().contains("assumed"))
        assertFalse(reading.describe().contains("measured"))
    }

    @Test
    fun `bytes with no elapsed time is still not a rate`() {
        // media3 emits `(N B in 0ms)` on some paths; a rate needs a duration to divide by.
        val reading = BandwidthHonesty.of(bitrateBps = 9_000_000L, totalBytesLoaded = 4096L, totalLoadTimeMs = 0)
        assertFalse(reading.measured)
    }

    @Test
    fun `a real sample is a measurement and says so`() {
        val reading = BandwidthHonesty.of(bitrateBps = 23_147_000L, totalBytesLoaded = 4_088_512L, totalLoadTimeMs = 1413)
        assertTrue(reading.measured)
        assertEquals("measured", reading.kind)
        assertTrue(reading.describe().contains("measured"))
    }

    @Test
    fun `bytes with no estimate is not a measurement of anything`() {
        val reading = BandwidthHonesty.of(bitrateBps = 0L, totalBytesLoaded = 5_000L, totalLoadTimeMs = 120)
        assertFalse("an unknown rate is not measured", reading.measured)
    }

    @Test
    fun `an unmeasured estimate is not evidence about the link`() {
        // This is the consequence that matters: the pacing decision must not consume it as fact.
        val assumed = BandwidthHonesty.of(9_000_000L, totalBytesLoaded = 0L, totalLoadTimeMs = 0)
        val measured = BandwidthHonesty.of(9_000_000L, totalBytesLoaded = 900_000L, totalLoadTimeMs = 800)
        assertFalse(BandwidthHonesty.evidence(assumed))
        assertTrue(BandwidthHonesty.evidence(measured))
    }

    @Test
    fun `the reading survives the division media3 itself does`() {
        // The estimate is the rate; kbps is only presentation. Both must agree in both directions.
        assertEquals(0L, BandwidthHonesty.of(0L, 0L, 0).kbps)
        assertEquals(2L, BandwidthHonesty.of(2_400L, 0L, 0).kbps)
    }

    @Test
    fun `a single byte in a millisecond is a measurement, however small`() {
        // The floor of the honest case: the moment anything was counted, the label may say measured.
        val reading = BandwidthHonesty.of(bitrateBps = 1_000L, totalBytesLoaded = 1L, totalLoadTimeMs = 1)
        assertTrue(reading.measured)
    }
}
