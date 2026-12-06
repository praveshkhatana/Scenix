package com.scenix.tv.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * The question the television could not answer quickly: does a real category answer actually contain cards, or
 * does the parser hand back blanks? A saved `FEtopics_music` payload from the television client is parsed by the
 * same code the app runs, with no network, no profile and no screen involved.
 *
 * The payload itself lives outside the repository (`/tmp/fe_music.json`) because it is a 320 KB recording of
 * what Google answered one afternoon, not a fixture we own; without it the test states that plainly rather than
 * pretending to have checked something.
 */
class TubeFeedParseTest {

    private val payloadPath = "/tmp/fe_music.json"

    @Test
    fun `a saved television category answer parses into watchable cards`() {
        // android.jar's org.json is a stub in unit tests; without a real implementation this test would be
        // measuring a stub, so say so instead of reporting a number nobody should believe.
        val probe = JSONObject("""{"adPlacements":[{},{}]}""")
        assumeTrue(
            "unit-test classpath carries the stubbed android org.json; real JSON parsing needs " +
                "testImplementation 'org.json:json'",
            probeArrayLength(probe) == 2,
        )
        val file = File(payloadPath)
        assumeTrue("no saved category payload at $payloadPath to parse", file.isFile)

        val payload = file.readText()
        val cards = TubeParse.cards(payload, 24)
        val withThumb = cards.count { it.thumb.isNotBlank() }
        val withTitle = cards.count { it.title.isNotBlank() && it.title != "ScenixTube video" }
        val withMeta = cards.count { it.meta.isNotBlank() }

        println("tube-parse: ${payload.length} bytes of $payloadPath -> ${cards.size} card(s), " +
            "$withThumb with a thumbnail, $withTitle with a title, $withMeta with a byline/duration line")
        cards.take(3).forEach { card ->
            println("tube-parse:   ${card.videoId} | ${card.title.take(60)} | " +
                "${card.thumb.substringBefore('?').take(70)} | ${card.meta.take(50)}")
        }

        // A television category page is `tvBrowseRenderer → sectionListRenderer → shelfRenderer →
        // horizontalListRenderer → tileRenderer`, 24 tiles a page, and the first tiles are channels and
        // playlists: their onSelectCommand carries a browseEndpoint and no videoId at all. Both halves of that
        // have to hold — the non-video tiles must be skipped rather than turned into dead tiles, and the video
        // tiles must come out drawable.
        val tiles = payload.split("\"tileRenderer\"").size - 1
        println("tube-parse: $tiles tileRenderer tile(s) in the payload; ${cards.size} became cards")
        assertTrue("no cards parsed from a real television category answer", cards.isNotEmpty())
        assertEquals("the saved music page holds 24 tiles", 24, tiles)
        assertTrue("channel and playlist tiles must not become cards ($cards.size of $tiles tiles)",
            cards.size < tiles)
        assertEquals("every card needs an eleven-character video id", 0, cards.count { it.videoId.length != 11 })
        assertEquals("cards without a thumbnail would render as blank tiles on the set", cards.size, withThumb)
        assertTrue("a card with no title at all is a bug, not a gap in the payload", withTitle == cards.size)
    }

    /**
     * The Kids shelf set, asked on its own client (`TVHTML5_KIDS`, measured 12:00 from this machine with the
     * same user agent the app sends: HTTP 200, 129,541 bytes, 14 `compactVideoRenderer` tiles). A child's page
     * is only real if those tiles become cards with pictures, so the saved answer is parsed here exactly the
     * way the tube screen parses it.
     */
    @Test
    fun `the kids shelf answer parses into cards a child can actually tap`() {
        val file = File("/tmp/fe_kids.json")
        assumeTrue("no saved kids payload at /tmp/fe_kids.json to parse", file.isFile)
        val cards = TubeParse.cards(file.readText(), 24)
        println("tube-parse: kids home -> ${cards.size} card(s), " +
            "${cards.count { it.thumb.isNotBlank() }} with a thumbnail, " +
            "${cards.count { it.title.isNotBlank() }} with a title")
        assertTrue("the kids home answer must produce tappable cards", cards.isNotEmpty())
        assertEquals("every kids card needs an eleven-character video id",
            0, cards.count { it.videoId.length != 11 })
    }

    private fun probeArrayLength(o: JSONObject): Int = o.optJSONArray("adPlacements")?.length() ?: -1
}
