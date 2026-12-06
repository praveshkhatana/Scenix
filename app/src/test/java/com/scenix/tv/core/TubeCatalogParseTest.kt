package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * YouTube's own ROWS, read out of the answers YouTube actually sends a signed-out client.
 *
 * The owner's complaint was that the tube page carried "a short hardcoded category list" instead of
 * "location based rows jaise youtube/smarttube/netflix". A browse answer already names its rows — "Top
 * news", "Recommended", a kid's "Shows" — so the only honest way to draw them is to read the title the
 * answer itself put on the shelf. These tests hold [TubeParse.sections] to that: the title shapes measured
 * from three different clients, the fact that a shelf we cannot name is not drawn, and the de-duplication
 * the owner reported as "the same title twice, only one playable".
 *
 * The first three payloads are trimmed verbatim from live keyless answers to this network (2026-11-22);
 * the fourth reads the full saved answers when they are still on this machine, and states plainly that it
 * skipped when they are not, rather than pretending to have checked.
 */
class TubeCatalogParseTest {

    /** `tvBrowseRenderer → sectionListRenderer → shelfRenderer`, TV client: title under the wrapped header. */
    private val tvTopicAnswer = """
    {"contents":{"tvBrowseRenderer":{"content":{"tvSurfaceContentRenderer":{"content":{"sectionListRenderer":{
      "contents":[
        {"shelfRenderer":{"content":{"horizontalListRenderer":{"items":[
            {"tileRenderer":{"style":"TILE_STYLE_YTLR_DEFAULT",
              "header":{"tileHeaderRenderer":{"thumbnails":[],"thumbnailOverlays":[
                {"thumbnailOverlayTimeStatusRenderer":{"text":{"simpleText":"3:06"},"style":"DEFAULT"}}]}},
              "metadata":{"tileMetadataRenderer":{"title":{"simpleText":"Top news clip one"},
                "lines":[{"lineRenderer":{"items":[{"lineItemRenderer":{"text":{"simpleText":"New York Post"}}}]}}]}},
              "onSelectCommand":{"watchEndpoint":{"videoId":"aaaaaaaaaaa"}}}},
            {"tileRenderer":{"style":"TILE_STYLE_YTLR_DEFAULT",
              "metadata":{"tileMetadataRenderer":{"title":{"simpleText":"Top news clip two"}}},
              "onSelectCommand":{"watchEndpoint":{"videoId":"bbbbbbbbbbb"}}}}
          ]}},
          "trackingParams":"x",
          "headerRenderer":{"shelfHeaderRenderer":{"avatarLockup":{"avatarLockupRenderer":{
            "title":{"runs":[{"text":"Top news"}]}}}}}}},
        {"shelfRenderer":{"content":{"horizontalListRenderer":{"items":[
            {"tileRenderer":{"style":"TILE_STYLE_YTLR_DEFAULT",
              "metadata":{"tileMetadataRenderer":{"title":{"simpleText":"World news clip"}}},
              "onSelectCommand":{"watchEndpoint":{"videoId":"ccccccccccc"}}}}
          ]}},
          "trackingParams":"y",
          "headerRenderer":{"shelfHeaderRenderer":{"avatarLockup":{"avatarLockupRenderer":{
            "title":{"runs":[{"text":"World news"},{"text":""}]}}}}}}}
      ],"trackingParams":"z"}}}}}}}
    """.trimIndent()

    /** `singleColumnBrowseResultsRenderer → … → shelfRenderer.title.runs`, the VR/mobile feed. */
    private val vrFeedAnswer = """
    {"contents":{"singleColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"content":{"sectionListRenderer":{
      "contents":[
        {"shelfRenderer":{"title":{"runs":[{"text":"Recommended"}]},"trackingParams":"a",
          "content":{"verticalListRenderer":{"items":[
            {"compactVideoRenderer":{"videoId":"ddddddddddd",
              "thumbnail":{"thumbnails":[{"url":"https://i.ytimg.com/vi/ddddddddddd/hq720.jpg",
                "width":1280,"height":720}]},
              "title":{"runs":[{"text":"A video worth recommending"}]},
              "longBylineText":{"runs":[{"text":"Some Channel"}]},
              "publishedTimeText":{"runs":[{"text":"2 days ago"}]},
              "viewCountText":{"runs":[{"text":"1.2M views"}]}}},
            {"compactVideoRenderer":{"videoId":"eeeeeeeeeee",
              "title":{"runs":[{"text":"Another recommended video"}]},
              "longBylineText":{"runs":[{"text":"Other Channel"}]}}}
          ]}}}},
        {"shelfRenderer":{"title":{"runs":[{"text":"Recently uploaded"}]},"trackingParams":"b",
          "content":{"verticalListRenderer":{"items":[
            {"compactVideoRenderer":{"videoId":"fffffffffff",
              "title":{"runs":[{"text":"Fresh upload"}]},
              "longBylineText":{"runs":[{"text":"Channel Three"}]}}}
          ]}}}}
      ],"trackingParams":"c"}}}}]}}}
    """.trimIndent()

    /** `kidsHomeScreenRenderer.anchors[]`, the kids client: title as a plain string, content optional. */
    private val kidsAnswer = """
    {"contents":{"kidsHomeScreenRenderer":{"numRows":2,"trackingParams":"k","anchors":[
      {"anchoredSectionRenderer":{"title":"Shows","trackingParams":"s",
        "categoryType":"SHOWS",
        "content":{"sectionListRenderer":{"contents":[{"itemSectionRenderer":{"contents":[
          {"compactVideoRenderer":{"videoId":"ggggggggggg",
            "title":{"runs":[{"text":"A Day in the Life with Kuromi"}]},
            "longBylineText":{"runs":[{"text":"Hello Kitty and Friends"}]}}},
          {"compactVideoRenderer":{"videoId":"hhhhhhhhhhh",
            "title":{"runs":[{"text":"Another kids show"}]},
            "longBylineText":{"runs":[{"text":"Kids Channel"}]}}}
        ]}}]}}}},
      {"anchoredSectionRenderer":{"title":"Music","trackingParams":"m","categoryType":"MUSIC"}}
    ]}}}
    """.trimIndent()

    @Test
    fun `a tv topic answer yields YouTube's own row titles, not keys we invented`() {
        val sections = TubeParse.sections(tvTopicAnswer)
        assertEquals("one row per titled shelf", 2, sections.size)
        assertEquals(listOf("Top news", "World news"), sections.map { it.title })
        assertEquals(listOf(2, 1), sections.map { it.cards.size })
        assertEquals(
            listOf("aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"),
            sections.flatMap { sec -> sec.cards.map { it.videoId } },
        )
        assertEquals("Top news clip one", sections[0].cards[0].title)
        assertEquals("New York Post", sections[0].cards[0].meta.substringBefore(" ·"))
        assertEquals("the tile's runtime rides as its own fact", "3:06", sections[0].cards[0].duration)
    }

    @Test
    fun `the vr feed's shelf title sits on the shelf itself`() {
        val sections = TubeParse.sections(vrFeedAnswer)
        assertEquals(listOf("Recommended", "Recently uploaded"), sections.map { it.title })
        assertEquals(listOf(2, 1), sections.map { it.cards.size })
        assertEquals("A video worth recommending", sections[0].cards[0].title)
        assertTrue("a compact video's artwork must survive the parse",
            sections[0].cards[0].thumb.startsWith("https://i.ytimg.com/vi/ddddddddddd/"))
    }

    @Test
    fun `a kid's row is named by the answer and a title-only anchor is not drawn`() {
        val sections = TubeParse.sections(kidsAnswer)
        // The Music anchor carries a title and no content: there is no row to draw, and inventing one
        // would put an empty shelf on a child's screen.
        assertEquals(listOf("Shows"), sections.map { it.title })
        assertEquals(2, sections[0].cards.size)
        assertEquals("A Day in the Life with Kuromi", sections[0].cards[0].title)
    }

    @Test
    fun `a shelf with no title is never given one`() {
        val untitled = """
        {"contents":{"sectionListRenderer":{"contents":[
          {"shelfRenderer":{"content":{"horizontalListRenderer":{"items":[
            {"tileRenderer":{"metadata":{"tileMetadataRenderer":{"title":{"simpleText":"Loser"}}},
              "onSelectCommand":{"watchEndpoint":{"videoId":"iiiiiiiiiii"}}}}
          ]}}}}
        ]}}}
        """.trimIndent()
        assertEquals("an unnamed shelf is not a row a viewer can be given",
            emptyList<TubeParse.YtSection>(), TubeParse.sections(untitled))
    }

    @Test
    fun `rows never overlap, even when a shelf arrives nested inside another`() {
        val nested = """
        {"contents":{"sectionListRenderer":{"contents":[
          {"shelfRenderer":{"title":{"runs":[{"text":"Outer"}]},"content":{"verticalListRenderer":{"items":[
            {"compactVideoRenderer":{"videoId":"jjjjjjjjjjj","title":{"runs":[{"text":"Outer one"}]}}},
            {"shelfRenderer":{"title":{"runs":[{"text":"Inner"}]},"content":{"verticalListRenderer":{"items":[
              {"compactVideoRenderer":{"videoId":"kkkkkkkkkkk","title":{"runs":[{"text":"Inner one"}]}}}
            ]}}}}
          ]}}}}
        ]}}}
        """.trimIndent()
        val sections = TubeParse.sections(nested)
        assertEquals("one shelf is one row, never two overlapping ones", 1, sections.size)
        assertEquals("Outer", sections[0].title)
        assertEquals(listOf("jjjjjjjjjjj", "kkkkkkkkkkk"), sections[0].cards.map { it.videoId })
    }

    @Test
    fun `one title is one tile and one id is one tile`() {
        // The owner's own search came back as the same title twice under two ids, only one playable: a
        // grid that offers two identical titles and plays one of them is a wrong answer, not a choice.
        val payload = """
        {"contents":{"sectionListRenderer":{"contents":[{"itemSectionRenderer":{"contents":[
          {"videoRenderer":{"videoId":"lllllllllll","title":{"runs":[{"text":"The  Vvaan  (song)"}]}}},
          {"videoRenderer":{"videoId":"mmmmmmmmmmm","title":{"runs":[{"text":"the vvaan (SONG)"}]}}},
          {"videoRenderer":{"videoId":"lllllllllll","title":{"runs":[{"text":"A different title"}]}}},
          {"videoRenderer":{"videoId":"nnnnnnnnnnn","title":{"runs":[{"text":"Something else"}]}}}
        ]}}]}}}
        """.trimIndent()
        val cards = TubeParse.cards(payload, 24)
        assertEquals("case and repeated spaces are not a difference a viewer can see", 2, cards.size)
        assertEquals(listOf("lllllllllll", "nnnnnnnnnnn"), cards.map { it.videoId })
        assertEquals(listOf("mmmmmmmmmmm"), cards.first().alternateVideoIds)
        assertEquals(listOf("mmmmmmmmmmm"), TubeParse.cards(payload, 1).single().alternateVideoIds)
        val kept = TubeParse.cards(payload, 1) { it.videoId != "lllllllllll" && it.title != "A different title" }
        assertEquals("mmmmmmmmmmm", kept.single().videoId)
        assertEquals(emptyList<String>(), kept.single().alternateVideoIds)
        val withoutAlternate = TubeParse.cards(payload, 1) { it.videoId != "mmmmmmmmmmm" }
        assertEquals(emptyList<String>(), withoutAlternate.single().alternateVideoIds)

        val tile = cards.first()
        val uploads = TubePlayback.uploadIds(tile.videoId, tile.alternateVideoIds)
        val tried = linkedSetOf<String>()
        val first = TubePlayback.firstPlayable(uploads, tried) { id ->
            if (id == "lllllllllll") emptyList() else listOf("working copy")
        }
        assertEquals("mmmmmmmmmmm", first?.id)
        assertEquals(listOf("working copy"), first?.copies)
        assertEquals(uploads, tried.toList())

        // Once the first upload's quality ladder runs out, the same walk resumes at its sibling.
        tried.clear()
        val initial = TubePlayback.firstPlayable(uploads, tried) { listOf(it) }
        val replacement = TubePlayback.firstPlayable(uploads, tried) { listOf(it) }
        assertEquals("lllllllllll", initial?.id)
        assertEquals("mmmmmmmmmmm", replacement?.id)
        assertEquals(null, TubePlayback.firstPlayable(uploads, tried) { listOf(it) })
    }

    @Test
    fun `a row's own cards are de-duplicated the same way`() {
        val payload = """
        {"contents":{"sectionListRenderer":{"contents":[
          {"shelfRenderer":{"title":{"runs":[{"text":"Popular"}]},"content":{"verticalListRenderer":{"items":[
            {"compactVideoRenderer":{"videoId":"ooooooooooo","title":{"runs":[{"text":"Same Name"}]}}},
            {"compactVideoRenderer":{"videoId":"ppppppppppp","title":{"runs":[{"text":"same name"}]}}}
          ]}}}}
        ]}}}
        """.trimIndent()
        val sections = TubeParse.sections(payload)
        assertEquals(1, sections.size)
        assertEquals("one title, one tile inside a row too", 1, sections[0].cards.size)
    }

    /**
     * The full saved answers from the census probe, when they are still on this machine. Skipped elsewhere
     * rather than silently green: the assertion is about real YouTube payloads, and a synthetic fixture
     * cannot prove what YouTube sends.
     */
    @Test
    fun `the saved census answers carry the rows the catalogue reports`() {
        val answers = File("/tmp/rows/answers3")
        assumeTrue("no saved census answers at ${answers.path} to parse", answers.isDirectory)
        val cases = listOf(
            "TVHTML5_FEtopics_news.json" to "Top news",
            "TVHTML5_FEtopics_gaming.json" to "Trending videos",
            "TVHTML5_FEtopics_music.json" to "Top charts",
            "VR_FEwhat_to_watch.json" to "Recommended",
            "TVHTML5_KIDS_FEkids_home.json" to "Shows",
        )
        for ((name, expectedTitle) in cases) {
            val file = File(answers, name)
            assumeTrue("census answer $name missing", file.isFile)
            val sections = TubeParse.sections(file.readText(), 24)
            println("tube-catalog: $name -> " +
                sections.joinToString(" | ") { "\"${it.title}\"=${it.cards.size}" })
            assertTrue("$name carried no titled rows", sections.isNotEmpty())
            assertTrue("$name did not carry the row \"$expectedTitle\" (saw " +
                sections.joinToString { it.title } + ")", sections.any { it.title == expectedTitle })
            assertEquals("every row card needs an eleven-character video id", 0,
                sections.flatMap { it.cards }.count { it.videoId.length != 11 })
        }
    }
}