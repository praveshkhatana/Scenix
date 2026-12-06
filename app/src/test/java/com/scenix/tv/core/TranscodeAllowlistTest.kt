package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Offline coverage for what this TV's own transcoder may be pointed at (core/TranscodeAllowlist).
 *
 * The route answers this TV only (core/LocalServerAccess); these tests pin the second wall, for
 * the copy the play resolver chose: ffmpeg opens a public copy or a file this TV minted, and
 * never the household's own network. The self-minted classes exist because they are what the play
 * answer produces — the relative torrent and local-file paths — and the loopback-port rule exists
 * because ffmpeg opening another port on this box would turn a transcode request into a probe of
 * whatever else is listening here.
 */
class TranscodeAllowlistTest {

    private val port = 8787

    @Test
    fun `files this TV minted are allowed and resolved to its own loopback`() {
        assertEquals(
            "http://127.0.0.1:8787/app/v1/torrent/9f2c1d0e/3",
            TranscodeAllowlist.check("/app/v1/torrent/9f2c1d0e/3", port),
        )
        assertEquals(
            "http://127.0.0.1:8787/app/v1/local/library-3",
            TranscodeAllowlist.check("/app/v1/local/library-3", port),
        )
        // The same files in the absolute spelling an earlier answer may still carry.
        assertEquals(
            "http://127.0.0.1:8787/app/v1/torrent/9f2c1d0e/3",
            TranscodeAllowlist.check("http://127.0.0.1:8787/app/v1/torrent/9f2c1d0e/3", port),
        )
    }

    @Test
    fun `public copies are allowed unchanged`() {
        assertEquals(
            "https://real-debrid.example/d/AbCdEf123456",
            TranscodeAllowlist.check("https://real-debrid.example/d/AbCdEf123456", port),
        )
        assertEquals(
            "http://cdn.example.net/file.mkv",
            TranscodeAllowlist.check("http://cdn.example.net/file.mkv", port),
        )
        // A name that cannot be judged from its spelling is a copy the player would fetch itself;
        // the transcoder gains no reach the player does not have.
        assertEquals(
            "http://some-host.example/file.mkv",
            TranscodeAllowlist.check("http://some-host.example/file.mkv", port),
        )
    }

    @Test
    fun `the household's network is never opened by ffmpeg`() {
        assertNull(TranscodeAllowlist.check("http://192.168.1.1/admin", port))
        assertNull(TranscodeAllowlist.check("http://10.0.0.9:5000/video", port))
        assertNull(TranscodeAllowlist.check("http://nas.local/file.mkv", port))
        assertNull(TranscodeAllowlist.check("http://hub/", port))
        assertNull(TranscodeAllowlist.check("http://169.254.1.1/x", port))
    }

    @Test
    fun `other services on this TV are not probed through the transcoder`() {
        // A loopback address on a different port is somebody else's service on this box.
        assertNull(TranscodeAllowlist.check("http://127.0.0.1:6379/", port))
        // Even this server's own port is only allowed on the routes it mints itself.
        assertNull(TranscodeAllowlist.check("http://127.0.0.1:8787/app/v1/prefs", port))
        assertNull(TranscodeAllowlist.check("http://localhost:8787/app/v1/local/../prefs", port))
    }

    @Test
    fun `anything that is not an http address is refused`() {
        assertNull(TranscodeAllowlist.check("", port))
        assertNull(TranscodeAllowlist.check("   ", port))
        assertNull(TranscodeAllowlist.check("ftp://cdn.example.net/file.mkv", port))
        assertNull(TranscodeAllowlist.check("/not/a/minted/route", port))
        // A zero port means "no server to mint against"; nothing passes.
        assertNull(TranscodeAllowlist.check("/app/v1/torrent/h/1", 0))
        // A `..` segment must not walk a minted route off its own path.
        assertNull(TranscodeAllowlist.check("/app/v1/local/../prefs", port))
        assertNull(TranscodeAllowlist.check("/app/v1/torrent/../prefs", port))
    }
}
