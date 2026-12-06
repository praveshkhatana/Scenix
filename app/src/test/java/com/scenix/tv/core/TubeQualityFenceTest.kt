package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject

/**
 * The byte-fence honesty of the keyless quality ladder, pinned with the numbers measured on this network
 * 2026-11-21: signed legs serve one contiguous window anchored at 0, roughly 12–16 MiB of it, and any
 * mid-file resume answers 403 — so a pair counts as watchable only when BOTH declared legs fit under
 * FENCE_BYTES together. The rungs probed here are the real ones from an ANDROID/20.10.38 player answer
 * for dQw4w9WgXcQ: vp9 480p = 8.9 MiB + opus 3.3 MiB (fits), h264/vp9/av01 720p = 16.8–25.2 MiB (does
 * not), 1080p = 29.0–77.2 MiB (most certainly does not); muxed itag 18 declares no length and stays the
 * unlimited safe pick.
 */
class TubeQualityFenceTest {

    @Test fun `a retained kids entry needs current catalogue evidence and cannot inherit an unverified upload`() {
        val previous = TubeEntry("first-video", "Previously watched", "", "", 1L,
            alternateVideoIds = listOf("other-video", "third-video"))
        val child = TubeProfile.Band.CHILD
        assertEquals(null, TubeLibrary.visibleEntry(previous, child, emptySet()))
        assertEquals(
            listOf("other-video"),
            TubeLibrary.visibleEntry(previous, child, setOf("first-video", "other-video"))?.alternateVideoIds,
        )
        val known = previous.copy(kidsCatalogBand = child.name)
        assertTrue(TubeLibrary.visibleEntry(known, child, emptySet()) != null)
        assertEquals(null, TubeLibrary.visibleEntry(known, TubeProfile.Band.PRESCHOOL, emptySet()))
        assertEquals(previous, TubeLibrary.visibleEntry(previous, TubeProfile.Band.ADULT, emptySet()))
    }

    @Test fun `a picked level falls back directly to the copy that rendered`() {
        val previous = YtStream(url = "playing", height = 360)
        val requested = YtStream(url = "requested", height = 480, audioUrl = "sound")
        val second = requested.copy(url = "second")
        val third = requested.copy(url = "third")
        val unrelated = requested.copy(url = "other", height = 1080)
        val renewed = previous.copy(url = "fresh-muxed")
        assertEquals(
            listOf(requested, second, previous, renewed),
            TubePlayback.qualitySwitchCopies(listOf(requested, second, third, unrelated, renewed), previous, 480),
        )
    }

    @Test fun `an unavailable requested level restores the current source without probing unrelated levels`() {
        val previous = YtStream(url = "playing", height = 360)
        val unrelated = YtStream(url = "other", height = 1080, audioUrl = "sound")
        assertEquals(listOf(previous), TubePlayback.qualitySwitchCopies(listOf(unrelated, previous), previous, 480))
    }

    // ---- fence fit: the measurements, not a tuning knob ----

    @Test fun `measured 480p vp9 plus opus pair fits the free fence`() {
        assertTrue(pairFitsKeylessFence(9_332_220L, 3_428_876L)) // 8.9 + 3.3 ≈ 12.2 MiB ≤ 14
    }

    @Test fun `measured 720p pair does not fit`() {
        assertFalse(pairFitsKeylessFence(17_721_000L, 3_428_876L)) // 16.9 + 3.3 ≈ 20.2 > 14
    }

    @Test fun `measured 1080p legs do not fit even beside a small audio leg`() {
        assertFalse(pairFitsKeylessFence(30_831_000L, 1_048_576L)) // itag 248 29.4 MiB
        assertFalse(pairFitsKeylessFence(80_950_016L, 1_048_576L)) // itag 137 77.2 MiB
    }

    @Test fun `a leg with no declared size is never proven to fit`() {
        // Muxed itag 18 declares nothing and needs no proof; an adaptive leg that says nothing gets no faith.
        assertFalse(pairFitsKeylessFence(0L, 3_428_876L))
        assertFalse(pairFitsKeylessFence(9_332_220L, 0L))
    }

    @Test fun `each leg and the sum must all sit under the fence`() {
        assertTrue(pairFitsKeylessFence(FENCE_BYTES - 1_048_576L, 1_048_576L)) // exactly 14 MiB combined
        assertFalse(pairFitsKeylessFence(FENCE_BYTES, 1_048_576L))             // 15 combined: over
        assertFalse(pairFitsKeylessFence(FENCE_BYTES + 1, 1L))                 // one byte over on its own
    }

    // ---- the honest menu ----

    @Test fun `ladder leads with auto and labels every rung by its measured fit`() {
        val rungs = listOf(
            LadderRung(1080, 30_831_000L, 3_428_876L),
            LadderRung(720, 17_721_000L, 3_428_876L),
            LadderRung(480, 9_332_220L, 3_428_876L),
        )
        val menu = qualityLadder(muxedHeight = 360, rungs)
        assertEquals("auto", menu.first().id)
        assertTrue(menu.first().fits)
        assertEquals(listOf("1080p", "720p", "480p"), menu.drop(1).map { it.id })
        assertTrue(menu.any { it.id == "480p" && it.fits && it.label.contains("fits free allowance") })
        assertTrue(menu.any { it.id == "720p" && !it.fits && it.label.contains("may stop early") })
        assertTrue(menu.any { it.id == "1080p" && !it.fits && it.label.contains("likely stops early") })
    }

    @Test fun `rungs at or below the self-contained copy are not offered as upgrades`() {
        val menu = qualityLadder(480, listOf(LadderRung(480, 1_000_000L, 500_000L)))
        assertEquals(listOf("auto"), menu.map { it.id })
    }

    @Test fun `only the first rung per height is offered — the copy the ladder actually plays`() {
        val menu = qualityLadder(
            360,
            listOf(
                LadderRung(480, 9_332_220L, 3_428_876L),   // vp9 8.9 MiB — best rank, what gets played
                LadderRung(480, 14_155_776L, 3_428_876L),  // h264 13.5 MiB — same height, never leads
            ),
        )
        assertEquals(2, menu.size)
        assertTrue(menu.last().fits) // judged on the copy that would actually be picked
    }

    // ---- YtCard.duration: real field, compatible constructor ----

    @Test fun `four-argument cards still build with an empty duration`() {
        assertEquals("", YtCard("dQw4w9WgXcQ", "t", "", "m").duration)
    }

    @Test fun `lengthText feeds the duration field and keeps the byline whole`() {
        val payload = """{"contents":{"videoRenderer":{"videoId":"dQw4w9WgXcQ",
            "title":{"simpleText":"a video"},"ownerText":{"simpleText":"Chan"},
            "lengthText":{"simpleText":"12:34"}}}}"""
        val card = TubeParse.cards(payload, 8).single()
        assertEquals("12:34", card.duration)
        assertTrue(card.meta.contains("12:34")) // byline unchanged — existing tiles keep painting
    }

    @Test fun `tv tile badge and compact thumbnail badge feed duration, no stamp states empty`() {
        val tile = JSONObject(
            """{"header":{"tileHeaderRenderer":{"thumbnailOverlays":[
               {"thumbnailOverlayTimeStatusRenderer":{"text":{"content":"1:02:15"}}}]}}}""",
        )
        assertEquals("1:02:15", TubeParse.cardDuration(tile))
        val compact = JSONObject(
            """{"thumbnail":{"thumbnailOverlays":[
               {"thumbnailOverlayTimeStatusRenderer":{"text":{"simpleText":"4:12"}}}]}}""",
        )
        assertEquals("4:12", TubeParse.cardDuration(compact))
        assertEquals("", TubeParse.cardDuration(JSONObject("""{"videoId":"x"}""")))
    }

    @Test fun `an empty duration never becomes an empty byline part`() {
        val payload = """{"contents":{"videoRenderer":{"videoId":"dQw4w9WgXcQ",
            "title":{"simpleText":"a video"},"ownerText":{"simpleText":"Chan"}}}}"""
        val card = TubeParse.cards(payload, 8).single()
        assertEquals("", card.duration)
        assertFalse(card.meta.contains("··"))
        assertFalse(card.meta.endsWith("·"))
    }

    // ---- saved library cards restate their runtime from measured millis ----

    @Test fun `library entries carry a stamp again, blank when nothing was ever measured`() {
        assertEquals("1:02", TubeEntry("id", "t", "", "", 0L, 0L, 62_000L).asCard().duration)
        assertEquals("1:02:05", TubeEntry("id", "t", "", "", 0L, 0L, 3_725_000L).asCard().duration)
        assertEquals("", TubeEntry("id", "t", "", "", 0L).asCard().duration)
    }
}
