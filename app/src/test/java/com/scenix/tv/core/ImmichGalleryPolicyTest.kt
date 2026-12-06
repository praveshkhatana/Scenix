package com.scenix.tv.core

import com.scenix.tv.core.ImmichClient.ImmichConfig
import com.scenix.tv.core.ImmichClient.ImmichSettings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URL

class ImmichGalleryPolicyTest {
    private val configured = ImmichConfig(
        enabled = true,
        baseUrl = "http://127.0.0.1:2283",
        apiKey = "fixture-account-key",
        shareKey = "",
        galleryAlbumIds = emptyList(),
        screensaverMode = ImmichSettings.MODE_OFF,
        screensaverAlbumIds = emptyList(),
        screensaverVideo = false,
        screensaverShuffle = true,
        screensaverIdleMs = 300_000,
        screensaverCap = 250,
        thumbSize = "thumbnail",
        fullSize = "preview",
        timeoutMs = 2_000,
    )

    @Test fun `Gallery opens for a configured connection before its first album is bound`() {
        assertTrue(configured.galleryOpen)
        assertFalse(configured.copy(enabled = false).galleryOpen)
        assertFalse(configured.copy(apiKey = "").galleryOpen)
        assertFalse(configured.screensaverOpen)
    }

    @Test fun `slideshow scopes stay independent and refuse unbound album modes`() {
        val withGallery = configured.copy(galleryAlbumIds = listOf("gallery"))
        assertFalse(withGallery.screensaverOpen)
        assertFalse(withGallery.copy(screensaverMode = ImmichSettings.MODE_ALBUMS).screensaverOpen)
        assertTrue(withGallery.copy(screensaverMode = ImmichSettings.MODE_GALLERY).screensaverOpen)
        assertFalse(configured.copy(screensaverMode = ImmichSettings.MODE_GALLERY,
            screensaverAlbumIds = listOf("slideshow")).screensaverOpen)
        assertTrue(configured.copy(screensaverMode = ImmichSettings.MODE_ALBUMS,
            screensaverAlbumIds = listOf("slideshow")).screensaverOpen)
    }

    @Test fun `account key stays in the header and shared clip links start their query correctly`() {
        val accountUrl = ImmichClient.playbackUrl(configured, "clip")
        assertFalse(accountUrl.contains(configured.apiKey))
        assertEquals(configured.apiKey, ImmichClient.authHeaders(configured)["x-api-key"])
        val shared = configured.copy(apiKey = "", shareKey = "scoped token")
        assertEquals("key=scoped%20token", URL(ImmichClient.playbackUrl(shared, "clip")).query)
        assertEquals("size=thumbnail&key=scoped%20token", URL(ImmichClient.thumbUrl(shared, "photo")).query)
    }

    @Test fun `credentials follow relative redirects on their server only`() {
        val origin = URL(configured.baseUrl)
        assertTrue(ImmichClient.sameOrigin(origin, URL(origin, "/api/asset-files/asset")))
        assertFalse(ImmichClient.sameOrigin(origin, URL("http://127.0.0.1:8080/")))
        assertFalse(ImmichClient.sameOrigin(origin, URL("https://127.0.0.1:2283/")))
        assertFalse(ImmichClient.sameOrigin(origin, URL("http://other.local:2283/")))
    }

    @Test fun `only a nonempty string can continue a search page`() {
        val page = { cursor: String ->
            ImmichClient.parseAssetPage("""{"assets":{"items":[],"nextCursor":$cursor}}""")!!
        }
        assertNull(page("null").nextCursor)
        assertNull(page("72").nextCursor)
        assertNull(page("\"\"").nextCursor)
        assertEquals("opaque+token=", page("\"opaque+token=\"").nextCursor)
        assertNull(ImmichClient.parseAssetPage("""{"assets":{"notItems":[]}}"""))
    }

}
