package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The television page is one long document, and the client its player signs with sits well inside it. A
 * reader that stops early — or one that only recognises an absolute `<script src="https:\u2026">` — reports a
 * page that named no player at all, and the viewer meets the consent wall again because the build\u2019s own
 * testing client was used instead. Both shapes Google has shipped are pinned here, past the ceiling a page
 * used to be cut at. Values are invented (RFC 5737-safe): a real pair never enters a fixture.
 */
class TvClientScanTest {

    /** Past the two-megabyte ceiling an older reader stopped at, so an offset regression fails loudly. */
    private val deep = "x".repeat(2_100_000)

    private val id = "999999999999-tvtestclientid.apps.googleusercontent.com"
    private val secret = "TvTestSecretTwentyFourChars"

    private val page = "<!DOCTYPE html><html><head><title>YouTube TV</title></head><body>" + deep +
        "<script nonce=\"a\">window.loadParams = {\"player_url\":\"/s/player/6b3d0364/" +
        "tv-player-ias.vflset/tv-player-ias.js\"};var oa={clientId:\"$id\",u:\"$secret\"};" +
        "var legacy=\"https://www.youtube.com/tv-player-vflold.js\";</script></body></html>"

    @Test
    fun aBundleNamedRelativeToTheHostIsStillAFollowableUrl() {
        val urls = TubeAuth.TvClientScan.scriptUrls(page)
        assertTrue("root-relative bundle: $urls",
            urls.contains("https://www.youtube.com/s/player/6b3d0364/tv-player-ias.vflset/tv-player-ias.js"))
        assertTrue("absolute bundle: $urls", urls.contains("https://www.youtube.com/tv-player-vflold.js"))
    }

    @Test
    fun clientConstantsReadFromThePageItselfArePairedAndOrderedFirst() {
        val pairs = TubeAuth.TvClientScan.pairs(page)
        assertTrue("inline pair missing from $pairs", pairs.first() == (id to secret))
    }

    @Test
    fun aPairSittingDeepInThePageIsWhereAnEarlyStopWouldLoseIt() {
        val offset = TubeAuth.TvClientScan.offsetOfFirstId(page)
        assertTrue("pair found at $offset, expected past the old 2 MB ceiling", offset > 2_000_000)
    }
}
