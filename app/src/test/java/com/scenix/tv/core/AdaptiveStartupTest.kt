package com.scenix.tv.core

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AdaptiveStartupTest {
    @Test
    fun `startup waits for the picture actual transfers and decode buffer`() {
        val startup = AdaptiveStartup()
        startup.reset(1_500_000)
        startup.sample(0, 0, 20_000_000)
        startup.sample(10, 4_096, 20_000_000)
        assertFalse(startup.canRelease(15_000))
        startup.sample(400, 400_000, 8_000_000)
        startup.sample(400, 400_000, 8_000_000)
        assertFalse(startup.canRelease(15_000))
        startup.rendered()
        assertFalse(startup.canRelease(3_000))
        assertTrue(startup.canRelease(8_000))
    }

    @Test
    fun `a slow transfer clears the good run even while the estimate is high`() {
        val startup = AdaptiveStartup()
        startup.reset(1_500_000)
        startup.rendered()
        startup.sample(300, 300_000, 8_000_000)
        startup.sample(800, 64_000, 8_000_000)
        startup.sample(300, 300_000, 8_000_000)
        assertFalse(startup.canRelease(12_000))
        startup.sample(300, 300_000, 8_000_000)
        assertTrue(startup.canRelease(12_000))
        startup.reset(1_500_000)
        assertFalse(startup.canRelease(15_000))
    }
}
