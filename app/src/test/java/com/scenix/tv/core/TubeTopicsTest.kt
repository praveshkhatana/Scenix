package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class TubeTopicsTest {
    @Test
    fun `TV topics follow the viewer and preschool never sees grown categories`() {
        assertEquals(listOf("kids_shows", "kids_music", "kids_learning"),
            TubeTopics.discovery(TubeProfile.Band.PRESCHOOL).map { it.key })
        assertEquals(listOf("kids_shows", "kids_music", "kids_learning", "kids_explore"),
            TubeTopics.discovery(TubeProfile.Band.CHILD).map { it.key })
        assertFalse(TubeTopics.discovery(TubeProfile.Band.TEEN).any { it.key == "live" })
        assertTrue(TubeTopics.discovery(TubeProfile.Band.ADULT).any { it.key == "podcasts" })
        assertTrue(TubeTopics.rowVisible(TubeTopics.HOME, "music"))
        assertTrue(TubeTopics.rowVisible("music", "music"))
        assertFalse(TubeTopics.rowVisible("music", "news"))
        assertFalse(TubeTopics.rowVisible("music", TubeTopics.LIBRARY))
    }

    @Test
    fun `browse language comes from this viewer and region comes from locale`() {
        val viewer = TubeProfile.Viewer("1", false, 32, listOf("hin"))
        val india = TubeProfile.catalogLocale(viewer, Locale.forLanguageTag("en-IN"))
        assertEquals("hi", india.language)
        assertEquals("IN", india.country)
        val french = TubeProfile.catalogLocale(viewer.copy(languages = listOf("fr-CA")), Locale.US)
        assertEquals("fr", french.language)
        assertEquals("CA", french.country)
    }

    @Test
    fun `same profile ID on a second backend has different Tube storage`() {
        val a = TubeLibrary.scopedKey("tube_history", "http://hub-a|one")
        val b = TubeLibrary.scopedKey("tube_history", "http://hub-b|one")
        val c = TubeLibrary.scopedKey("tube_history", "http://hub-a|two")
        assertNotEquals(a, b)
        assertNotEquals(a, c)
        assertTrue(TubeLibrary.canImportLegacy("http://hub-a", "http://hub-a|one", "one"))
        assertFalse(TubeLibrary.canImportLegacy("http://hub-a", "http://hub-b|one", "one"))
        assertFalse(TubeLibrary.canImportLegacy(null, "http://hub-a|one", "one"))
    }
}
