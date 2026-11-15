package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The masking and rebuild rules behind the add-on control routes. What matters here is not the parsing but
 * what a screenshot can carry away: a size filter should stay readable, an account token should not, and a
 * configure box must never be able to point an installed source at something that is not an address.
 */
class AddonConfigTest {

    @Test fun `the option part of a configured manifest is what sits before the manifest file`() {
        assertEquals(
            listOf("stream", "sizefilter=200MB-1.5GB"),
            AddonConfig.optionSegments("https://torrentio.strem.fun/stream/sizefilter=200MB-1.5GB/manifest.json"),
        )
        assertEquals(emptyList<String>(), AddonConfig.optionSegments("https://torrentio.strem.fun/manifest.json"))
        assertEquals(emptyList<String>(), AddonConfig.optionSegments("not a url"))
    }

    @Test fun `a preference stays readable and an account does not`() {
        assertEquals("sizefilter=200MB-1.5GB", AddonConfig.redactSegment("sizefilter=200MB-1.5GB"))
        assertEquals("apikey=***", AddonConfig.redactSegment("apikey=LTnw9dKpQe1fZ4mY"))
        // No name at all: a long opaque run is still a credential, and its label survives so the owner can
        // tell which source it belongs to.
        assertEquals("debrid:***", AddonConfig.redactSegment("debrid:LTnw9dKpQe1fZ4mYaBcD7xYz"))
    }

    @Test fun `masking an address leaves the host and hides every option segment`() {
        val red = AddonConfig.redactUrl("https://torrentio.strem.fun/sizefilter=200MB/manifest.json")
        assertEquals("https://torrentio.strem.fun/sizefilter=200MB/manifest.json", red)
        val secret = AddonConfig.redactUrl("https://debrid.example.com/apikey=S3cr3tTokenValueHere123456789/manifest.json")
        assertNotEquals("https://debrid.example.com/apikey=S3cr3tTokenValueHere123456789/manifest.json", secret)
        assertEquals("https://debrid.example.com/apikey=***/manifest.json", secret)
    }

    @Test fun `a configure string becomes the manifest address it describes`() {
        assertEquals(
            "https://torrentio.strem.fun/stream/sizefilter=200MB-1.5GB/manifest.json",
            AddonConfig.buildAddress("https://torrentio.strem.fun/stream/configure/manifest.json", "stream/sizefilter=200MB-1.5GB"),
        )
        // A full address is taken literally: a host may mount its add-ons under a prefix.
        assertEquals(
            "https://example.org/a/b/manifest.json",
            AddonConfig.buildAddress("https://torrentio.strem.fun/x/manifest.json", "https://example.org/a/b/manifest.json"),
        )
        // Clearing the options is a legal edit, not an empty string that means nothing.
        assertEquals("https://torrentio.strem.fun/manifest.json",
            AddonConfig.buildAddress("https://torrentio.strem.fun/sizefilter=200MB/manifest.json", ""))
    }

    @Test fun `a string that cannot build an address is refused rather than guessed at`() {
        assertNull(AddonConfig.buildAddress("not a url", "sizefilter=200MB"))
        assertNull(AddonConfig.buildAddress("ftp://example.org/manifest.json", "sizefilter=200MB"))
    }
}
