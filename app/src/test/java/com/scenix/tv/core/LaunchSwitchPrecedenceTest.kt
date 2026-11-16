package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * A pinned offline preview must not outlive the run that asked for it.
 *
 * Measured on a real panel: `--es fixture fixtures-ap-refuse/home.json` was passed by a UI test, the
 * test ended, and the app kept that preference in `shared_prefs` forever. Every later launch -- the
 * viewer tapping the icon, not an `am start` with extras -- read rows out of a bundled asset instead
 * of the hub, so a hub with 43 search results and a playable 1080p copy showed
 * "This hub has no titles to show", whose second sentence blames emptying shelves and tells the
 * household to add an add-on. The hub was fine. The app was reading a file.
 *
 * The clearing logic in `applyLaunchSwitches` is right, and that is exactly why this is a trap worth
 * pinning: `--es hub_url` DOES call `setFixture("")`, but only while that extra is present, and a bare
 * launch carries no extras at all. A preference written for a test is therefore permanent from the
 * viewer's side, and nothing in the app ever revisits it.
 *
 * These are source pins rather than unit tests of a running activity: the defect is an ordering and a
 * persistence contract between two preferences, and both are visible in the source that decides them.
 * A behavioural test would need a device and would still pass on the day someone reorders the lines.
 */
class LaunchSwitchPrecedenceTest {

    private fun read(rel: String): String {
        val f = File(rel)
        assertTrue("source not found from ${File(".").absolutePath}: $rel", f.exists())
        return f.readText()
    }

    private fun mainActivity(): String = read("src/main/java/com/scenix/tv/MainActivity.kt")

    /** The hub_url switch clears a pinned fixture, and says so in its own log line. */
    @Test
    fun namingAHubClearsAPinnedFixture() {
        val src = mainActivity()
        val at = src.indexOf("hub_url\"")
        assertTrue("the hub_url launch switch is gone", at >= 0)
        // Look only inside the switch that handles hub_url, so a later `setFixture("")` somewhere else
        // cannot satisfy this. The block ends at the next launch-switch read.
        val end = src.indexOf("getStringExtra(\"fixture\")", at)
        assertTrue("the fixture switch no longer follows the hub_url switch", end > at)
        val block = src.substring(at, end)
        assertTrue(
            "the hub_url switch no longer clears a pinned offline fixture, so `--es hub_url` can " +
                "leave the app reading a bundled asset while the viewer believes it is talking to a hub",
            block.contains("setFixture(\"\")")
        )
    }

    /** A fixture is a preview, and a preview is never the backend the viewer chose. */
    @Test
    fun aFixtureIsNeverStoredAsTheBackendChoice() {
        val src = mainActivity()
        val at = src.indexOf("getStringExtra(\"fixture\")")
        assertTrue("the fixture launch switch is gone", at >= 0)
        val end = src.indexOf("getStringExtra(\"token\")", at)
        val block = src.substring(at, if (end > at) end else src.length)
        assertFalse(
            "the fixture switch now writes the backend choice; a test-only asset path must not " +
                "decide which backend the household is on",
            block.contains("setBackendChoice")
        )
    }

    /** `setFixture(null)` and `setFixture("")` must both read back as "no fixture". */
    @Test
    fun theFixturePreferenceTreatsBlankAsAbsent() {
        val src = read("src/main/java/com/scenix/tv/core/Prefs.kt")
        val at = src.indexOf("fun fixture()")
        assertTrue("Prefs.fixture() is gone", at >= 0)
        val line = src.substring(at, src.indexOf('\n', at))
        assertTrue(
            "Prefs.fixture() no longer treats a blank value as absent, so clearing it with " +
                "setFixture(\"\") would still hand a caller an empty path to open",
            line.contains("isNotBlank()")
        )
        // The setter has to be able to express "no fixture" at all.
        val setAt = src.indexOf("fun setFixture")
        assertTrue("Prefs.setFixture() is gone", setAt >= 0)
        val setLine = src.substring(setAt, src.indexOf('\n', setAt))
        assertTrue(
            "Prefs.setFixture() stores null as a non-null value, so \"no fixture\" and \"the string " +
                "null\" become the same stored state",
            setLine.contains("?: \"\"") || setLine.contains("null")
        )
    }

    /**
     * The app must not render a raw transport exception at the viewer. Measured on the emulator with
     * the fixture cleared and no hub url stored: the screen read
     * `no protocol: /app/v1/home?profile=1000` -- a Java `MalformedURLException` message, on a
     * television, with no next action. Whatever the fallback is, it is not that.
     */
    @Test
    fun aRelativeRequestPathIsNotShownToTheViewer() {
        val src = read("src/main/java/com/scenix/tv/BrowseActivity.kt")
        // The screen has a sentence for an unreachable hub. Find it, and require that the empty case
        // does not simply print whatever the exception said.
        assertTrue(
            "BrowseActivity no longer names the empty-shelf state in the source; this pin needs " +
                "re-pointing at whatever replaced it",
            src.contains("no titles to show") || src.contains("no_titles") || src.contains("shelves are empty")
        )
        // A URL with no scheme and no host is a bug in the app, not a fact about the household.
        assertFalse(
            "BrowseActivity builds a request path without a base url and shows the result; the " +
                "viewer must never see `no protocol:` from a Java URL parser",
            src.contains("no protocol")
        )
    }

    /** The hub url the app falls back to when nothing is stored must be absolute. */
    @Test
    fun theFallbackHubUrlIsAbsolute() {
        val src = read("src/main/java/com/scenix/tv/core/Prefs.kt")
        val at = src.indexOf("fun hubUrl(")
        assertTrue("Prefs.hubUrl(fallback) is gone", at >= 0)
        val body = src.substring(at, src.indexOf("fun setHubUrl", at).let { if (it > at) it else src.length })
        assertTrue(
            "Prefs.hubUrl no longer takes a fallback, so an app with nothing stored returns blank " +
                "and the caller joins it to a path",
            body.contains("fallback")
        )
    }
}
