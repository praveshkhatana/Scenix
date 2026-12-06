package com.scenix.tv.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The one rule these tests hold: an advertisement is taken out of what Google hands us before the player is
 * given anything, and the count of what was removed is reportable. A playlist that reaches media3 with its
 * cue ranges intact has not been blocked, it has merely been watched.
 */
class TubeAdsTest {

    /** A media playlist in the shape YouTube's TV HLS payloads arrive in: main content, a spliced break, more
     *  content, then the marker pair that tells a client-side player to fetch its own pre-roll. */
    private val hls = """
        #EXTM3U
        #EXT-X-TARGETDURATION:10
        #EXT-X-MEDIA-SEQUENCE:0
        #EXTINF:10.0,
        seg0.m4s
        #EXTINF:10.0,
        seg1.m4s
        #EXT-X-CUE-OUT:30.0
        #EXTINF:6.0,
        ad-break-1.m4s
        #EXTINF:6.0,
        ad-break-2.m4s
        #EXT-X-DISCONTINUITY
        #EXT-X-CUE-IN
        #EXTINF:10.0,
        seg2.m4s
        #EXT-X-DATERANGE:ID="ad-7",SCTE35-OUT=0xFC1E
        #EXTINF:8.0,
        ad-midroll.m4s
        #EXT-X-DATERANGE:ID="ad-7",SCTE35-IN=0xFC1E
        #EXTINF:10.0,
        seg2.m4s
        #EXT-X-ENDLIST
    """.trimIndent()

    @Test
    fun `hls cue ranges and their own segments are gone from the text media3 is handed`() {
        val (cut, tally) = TubeAds.strip(hls)
        // Four ad frames removed: two inside the spliced break, one opened by a DATERANGE, and the mid-roll
        // that a client without interstitial support would play as ordinary content.
        assertEquals(4, tally.segments)
        assertTrue(tally.cues >= 4)
        assertFalse(tally.clean)
        for (gone in listOf("ad-break-1.m4s", "ad-break-2.m4s", "ad-midroll.m4s", "#EXT-X-CUE-OUT",
            "#EXT-X-CUE-IN", "SCTE35-OUT")) {
            assertFalse("`$gone` survived the cut", cut.contains(gone))
        }
        // The film itself is untouched, in order.
        for (kept in listOf("seg0.m4s", "seg1.m4s", "seg2.m4s", "#EXT-X-TARGETDURATION:10")) {
            assertTrue("`$kept` was lost", cut.contains(kept))
        }
        assertEquals(listOf("seg0.m4s", "seg1.m4s", "seg2.m4s"),
            cut.lineSequence().filter { it.endsWith(".m4s") }.toList())
    }

    /** A manifest with no ad structure must come back byte-identical: stripping may never rewrite what it did
     *  not find. */
    @Test
    fun `a clean payload is returned unchanged`() {
        val plain = "#EXTM3U\n#EXTINF:10.0,\nonly-content.m4s\n#EXT-X-ENDLIST\n"
        val (cut, tally) = TubeAds.strip(plain)
        assertEquals(plain, cut)
        assertTrue(tally.clean)
    }

    private val dash = """
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4M16S">
          <Period id="0" start="PT0S">
            <AdaptationSet contentType="video"><Representation id="v"/></AdaptationSet>
            <EventStream schemeIdUri="urn:scte:scte35:2013:bin" value="0xFC1E">
              <Event presentationTime="120" duration="3000">ZWNobyBhZA==</Event>
            </EventStream>
          </Period>
          <Period id="1" start="PT30S" xlink:href="https://googlevideo.com/ad-period">
            <AdaptationSet contentType="video"><Representation id="ad"/></AdaptationSet>
          </Period>
          <Period id="2" start="PT60S">
            <AdaptationSet contentType="video"><Representation id="w"/></AdaptationSet>
          </Period>
        </MPD>
    """.trimIndent()

    @Test
    fun `dash signalling and an inserted period are cut, the film's own periods are kept`() {
        val (cut, tally) = TubeAds.strip(dash)
        assertEquals(1, tally.periods)
        assertEquals(1, tally.cues)
        assertFalse(cut.contains("<EventStream"))
        assertFalse(cut.contains("ad-period"))
        assertTrue(cut.contains("""<Period id="0""""))
        assertTrue(cut.contains("""<Period id="2""""))
        assertTrue(cut.contains("""id="w"""))
    }

    /** The guard is a scan, not a parse: it says which ad-structure names an answer carried, and asks for
     *  nothing of them. (The JSON half of that claim is proved on the television, in logcat; unit tests here
     *  run against stubbed android JSON, so the rule tested is the scan itself.) */
    @Test
    fun `the guard counts ad field names present in an answer and stays silent when none are`() {
        assertEquals(0, TubeAds.markers("""{"playabilityStatus":{"status":"OK"},"streams":[{"url":"x"}]}"""))
        assertEquals(1, TubeAds.markers("""{"streamingData":{},"adPlacements":[{},{}]}"""))
        // The three names the television envelope never sends, seen together in one answer.
        assertEquals(3, TubeAds.markers("""{"adBreakDates":[1],"adTagUrl":"https://…","adBreakSignals":["a"]}"""))
    }

    @Test
    fun `the tally reads as one honest line`() {
        assertEquals("4 ad segment(s), 5 cue(s)", TubeAds.Tally(cues = 5, segments = 4).describe())
        assertEquals("2 ad period(s)", TubeAds.Tally(periods = 2).describe())
    }
}
