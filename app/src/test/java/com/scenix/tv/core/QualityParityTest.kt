package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * The decision half of standalone playback quality: what kind of copy this is, which levels this title can
 * honestly be switched to, and what happens when a viewer pins one this TV cannot deliver.
 *
 * All of it lives in pure functions ([QualityFacts]) precisely so it can be asserted without a television:
 * no session, no disk, no Android, nothing to be flaky about. The hub's side of the same conversation is
 * `hub/core/quality.js`, proven by `hub/test/quality-tier-press.mjs` and `hub/test/audio-mix-pinned-band.mjs`;
 * these tests are the reason the two cannot silently fork — the last test reads that JS file and compares
 * the tables token by token.
 *
 * The contract being defended is the owner's, in their words: every source must be there with proper peer
 * counts and media resolution, low grades must be visible rather than hidden, and when a night feels like
 * more buffering they must be able to move ONE title off auto onto a level of their choosing — where an
 * explicit level is then honoured absolutely, never quietly crossed to something smaller.
 */
class QualityParityTest {

    // ---- what a release name says about the picture -------------------------------------------------

    private data class Named(val name: String, val band: String?, val grade: String?)

    private val names = listOf(
        Named("Oppenheimer.2023.2160p.WEB-DL.DDP5.1.Atmos.HDR.H.265", "2160p", "web"),
        Named("Some.Film.2019.1080p.BluRay.x264-GRP", "1080p", "bluray"),
        Named("Some.Film.2019.720p.HDTV.x264", "720p", "dvd"),
        Named("Thin.Movie.2021.480p.BRRip", "480p", "bluray"),
        Named("New.Release.2026.CAM.720p.x264", "720p", "cam"),
        Named("Old.Title.1998.DVDRip.DivX", null, "dvd"),
        Named("Show.S01E02.576p.PDTV", "576p", "dvd"),
        Named("Documentary.2024.1080i.AVC", "1080p", null),
        Named("A Film With No Words At All In Its Name", null, null),
        // `WEB-DL` also contains `web`; the better claim wins rather than the first token matched.
        Named("Series.S02.2160p.WEB-DL", "2160p", "web"),
        // A trailing `.ts` is a container, not a TeleSync.
        Named("Big.Show.S01E01.1080p.WEBRip.mkv.ts", "1080p", "web"),
    )

    @Test fun namesStateBandAndGradeIndependently() {
        for (n in names) {
            val f = QualityFacts.describe(label = n.name, quality = null)
            assertEquals("band for `${n.name}`", n.band, f.band)
            assertEquals("grade for `${n.name}`", n.grade, f.grade)
        }
    }

    @Test fun hdAloneIsMarketingNotASize() {
        val f = QualityFacts.describe(label = "Some Film 2020 HD X264-GROUP", quality = null)
        assertNull(f.band)
        assertNull(f.bandFrom)
    }

    @Test fun statedQualityFieldBeatsTheLabel() {
        // An add-on that files the copy under 720p while its label mentions 1080p says which one it is.
        val f = QualityFacts.describe(label = "Film 1080p CAM", quality = "720p")
        assertEquals("720p", f.band)
        assertEquals("addon", f.bandFrom)
        assertEquals("cam", f.grade)
    }

    @Test fun oddballSizesGetTheirNearestBand() {
        assertEquals("480p", QualityFacts.describe(label = "Film 540p x264").band)
        assertEquals("2160p", QualityFacts.describe(label = "Film 4K HDR").band)
        assertEquals("2160p", QualityFacts.describe(label = "Film UHD HDR").band)
    }

    // ---- peers: unknown is not zero -----------------------------------------------------------------

    @Test fun uncountedSwarmStaysUnknownOnTheRow() {
        val unknown = QualityFacts.describe(label = "Film 720p BluRay", quality = null, peersRaw = SeatLiveness.UNKNOWN)
        assertNull("an add-on that states no peer count says nothing, it does not say dead", unknown.peers)
        val counted = QualityFacts.describe(label = "Film 720p BluRay", quality = null, peersRaw = 0)
        assertEquals("a counted swarm of zero is a measurement and stays zero", 0, counted.peers!!.toInt())
    }

    // ---- the levels a switch can honestly offer ------------------------------------------------------

    @Test fun onlyLevelsThatExistAreOffered() {
        val rows = listOf(
            QualityFacts.describe(label = "Film 2024 2160p BluRay", quality = null),
            QualityFacts.describe(label = "Film 2024 1080p WEB-DL", quality = null),
            QualityFacts.describe(label = "Film 2024 1080p BluRay", quality = null),
            QualityFacts.describe(label = "Film 2024 CAM print", quality = null),      // no size stated
        )
        val tiers = QualityFacts.tiersOffered(rows)
        assertEquals(listOf("2160p", "1080p"), tiers.map { it.band })
        assertEquals(listOf(1, 2), tiers.map { it.count })
        assertEquals("4K", tiers.first().name)
    }

    // ---- the pin: honoured absolutely, never crossed --------------------------------------------------

    @Test fun pressedLevelsNormaliseLikeTheHubs() {
        assertEquals("2160p", QualityFacts.parseTier("4k"))
        assertEquals("2160p", QualityFacts.parseTier("UHD"))
        assertEquals("1080p", QualityFacts.parseTier("1080"))
        assertEquals("720p", QualityFacts.parseTier(" HD "))
        assertNull(QualityFacts.parseTier("auto"))
        assertNull(QualityFacts.parseTier(""))
        assertNull(QualityFacts.parseTier(null))
    }

    @Test fun pinnedTierKeepsOnlyThatTiersSeats() {
        val rows = listOf(
            QualityFacts.describe(label = "Film 2160p BluRay", quality = null),
            QualityFacts.describe(label = "Film 720p WEB-DL", quality = null),
            QualityFacts.describe(label = "Film 1080p BluRay", quality = null),
            QualityFacts.describe(label = "Film 720p DVDScr", quality = null),
        )
        val p = QualityFacts.seatForTier(rows, "720p")
        assertEquals(listOf(1, 3), p.kept)
        assertNull(p.unavailable)
        // auto is not a tier: every seat stays in play.
        assertEquals(rows.indices.toList(), QualityFacts.seatForTier(rows, null).kept)
    }

    @Test fun aPinnedLevelNothingHereCarriesIsRefusedNotDowngraded() {
        val rows = listOf(
            QualityFacts.describe(label = "Film 1080p BluRay", quality = null),
            QualityFacts.describe(label = "Film 720p WEB-DL", quality = null),
        )
        val p = QualityFacts.seatForTier(rows, "2160p")
        assertTrue("no seat may be handed over when the pinned level is absent", p.kept.isEmpty())
        assertEquals("the refusal names the level the viewer asked for", "2160p", p.unavailable)

        // Reached through the words a viewer actually presses. `4K` is display vocabulary and never a value any
        // row's `band` carries, so a refusal that echoed it back would be an honest-looking string a reader
        // comparing against the offered levels could never match: normalise first, refuse in the band vocabulary.
        val asked = QualityFacts.parseTier("4K")
        assertEquals("display words fold onto the token a row carries", "2160p", asked)
        assertEquals(
            "a refusal reached through display words still names the band",
            "2160p", QualityFacts.seatForTier(rows, asked).unavailable,
        )

        val body = QualityFacts.qualityBody(
            current = null, askedTier = "2160p", auto = false, unavailable = p.unavailable,
            offered = QualityFacts.tiersOffered(rows), copies = rows.size,
            mixBlocked = QualityFacts.MIX_STANDALONE,
        )
        assertNull(body["current"])
        assertEquals("2160p", body["unavailable"])
        assertEquals(false, body["auto"])
        // The other copies stay listed through `offered`, so the viewer can see what the shelf holds.
        assertEquals(listOf("1080p", "720p"), (body["offered"] as List<*>).map { (it as Map<*, *>)["band"] })
    }

    // ---- sound from another copy: the honest standalone answer ------------------------------------------

    @Test fun standaloneNeverInventsAPairing() {
        val chosen = QualityFacts.describe(label = "Film 2024 1080p BluRay", quality = null)
        val body = QualityFacts.qualityBody(
            current = chosen, askedTier = null, auto = true, unavailable = null,
            offered = QualityFacts.tiersOffered(listOf(chosen)), copies = 1,
            mixBlocked = QualityFacts.MIX_STANDALONE,
        )
        assertFalse("a TV with no muxer must not promise a mixed sound track", body.containsKey("mixedFrom"))
        assertEquals(QualityFacts.MIX_STANDALONE, body["mixBlocked"])
        assertEquals(chosen.band, body["current"])
    }

    @Test fun everyMixIdIsRegisteredAndNoneIsFreeText() {
        assertEquals(
            listOf("no-mix-binary", "handed-to-device-engine", "claimed-not-proven",
                "no-donor-for-that-language", "standalone-no-mix"),
            QualityFacts.MIX_BLOCKED_IDS,
        )
        val thrown = try {
            QualityFacts.qualityBody(null, null, true, null, emptyList(), 0, "sound-is-fine-here")
            null
        } catch (e: IllegalArgumentException) { e.message }
        assertTrue("an unregistered reason must not reach the wire", thrown?.contains("sound-is-fine-here") == true)
    }

    // ---- a pin belongs to the show ---------------------------------------------------------------------

    @Test fun aPinBelongsToTheShowNotOneFileInsideIt() {
        assertEquals("imdb:tt0000010", QualityFacts.titleKey("imdb:tt0000010"))
        assertEquals("imdb:tt1234567", QualityFacts.titleKey("imdb:tt1234567:2:14"))
        assertEquals("imdb:tt1234567", QualityFacts.titleKey("imdb:tt1234567:1:1"))
    }

    // ---- the two implementations cannot fork ------------------------------------------------------------
    //
    // The hub's tables are the source of truth for vocabulary; this file is the mirror. Reading the JS here
    // turns "someone added a grade to one side only" into a red test rather than a shelf where the TV calls a
    // copy something the hub refuses to name. Skipped (not passed) when the hub checkout is not beside the app
    // module, so an app-only build never reports a green it did not earn.
    @Test fun bandAndGradeTablesMatchTheHubsOwn() {
        val js = File("../hub/core/quality.js")
        assumeTrue("hub/core/quality.js not readable from the app module", js.isFile)
        val text = js.readText()
        for (b in listOf("360p", "480p", "576p", "720p", "1080p", "1440p", "2160p")) {
            assertTrue("the hub no longer names band $b", text.contains("'$b'"))
        }
        for (g in QualityFacts.GRADES) {
            for (w in g.words) {
                assertTrue("grade word `${w}` (${g.grade}) exists in Kotlin but not in the hub's table",
                    text.contains("'$w'"))
            }
        }
        for (id in QualityFacts.MIX_BLOCKED_IDS.filter { it != QualityFacts.MIX_STANDALONE }) {
            assertTrue("mix id $id is not in the hub's vocabulary", text.contains(id) ||
                File("../hub/index.js").readText().contains("'$id'"))
        }
    }

    @Test
    fun aRowCarriesEveryFactsKeyTheHubReturns() {
        // The hub's `describe()` returns nine facts; a standalone row must answer the same record, not eight
        // of them with one quietly dropped because no renderer asked for it yet. `bandRank` was exactly that:
        // `Facts` had the value, `rowFacts` left it off the wire, and the shape gate found the hole.
        val f = QualityFacts.describe(label = "Big.Show.S01E01.1080p.WEBRip.mkv", peersRaw = 12)
        assertEquals(
            setOf(
                "band", "bandRank", "bandFrom", "grade", "gradeName", "gradeRank", "gradeFrom",
                "resolution", "peers",
            ),
            QualityFacts.rowFacts(f).keys,
        )
        val wire = QualityFacts.rowFacts(f)
        assertEquals("1080p", f.band)
        // Asserted off the record that goes out, not the field: ranks are Doubles in Kotlin because 1440p is
        // 4.5, and JavaScript writes a whole rank as `4`. A television answering `4.0` would be byte-
        // incomparable with the hub for no reason a reader can see, so a whole rank must serialise as an Int.
        assertEquals(4, wire["bandRank"])
        assertEquals(4.5, QualityFacts.rowFacts(QualityFacts.describe(label = "Film.2026.1440p.BluRay"))["bandRank"])
        assertEquals(5, f.gradeRank)
        assertEquals(12, f.peers)
    }
}
