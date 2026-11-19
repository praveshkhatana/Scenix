package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Contract coverage for the default-auth gate on the TV's own HTTP server (core/LocalServerAccess).
 *
 * A standalone TV binds 0.0.0.0:8787, so on a fresh install — no pairing token, no Settings PIN —
 * the question "what can a stranger on the household's Wi-Fi reach?" has to have a fixed answer,
 * decided by [LocalServerAccess] and wired into [LocalServer] via `Res.fromLoopback` (the socket's
 * real peer address, never a header). These tests pin that answer:
 *
 *  · this TV's own playback machinery (play, switch, transcode, the local-file and torrent
 *    servers, the arbitrary-URL transcoder proxy) answers the TV only — loopback callers always
 *    pass, every other address is refused, on every method;
 *  · the pairing surface the QR flow needs stays open from the LAN: the web pages, the remote
 *    channel, health, identification, the send-to-TV stream question and the Settings surface
 *    (whose writes keep their own gate, the household Settings PIN).
 */
class LocalServerAccessTest {

    private fun assertAllowed(fromLoopback: Boolean, method: String, path: String) {
        assertEquals(
            "$method $path must answer",
            LocalServerAccess.Verdict.ALLOW,
            LocalServerAccess.gate(fromLoopback, method, path),
        )
    }

    private fun assertDeviceOnly(fromLoopback: Boolean, method: String, path: String) {
        assertEquals(
            "$method $path must be refused",
            LocalServerAccess.Verdict.DEVICE_ONLY,
            LocalServerAccess.gate(fromLoopback, method, path),
        )
    }

    @Test
    fun `loopback caller is always allowed`() {
        // The TV's own screens, its player and its own HTTP client: every route answers.
        for (path in listOf(
            "/", "/ui/app.js", "/app/v1/play", "/app/v1/switch",
            "/app/v1/transcode/http%3A%2F%2Fexample.test%2Fa.mkv",
            "/app/v1/local/library-3", "/app/v1/torrent/tid/7/file.mkv",
            "/app/v1/home", "/app/v1/stream/tt0000001", "/app/v1/remote/send",
        )) {
            for (method in listOf("GET", "POST", "PUT", "DELETE")) {
                assertAllowed(true, method, path)
            }
        }
    }

    @Test
    fun `playback machinery is refused from the LAN`() {
        // Start and switch playback.
        assertDeviceOnly(false, "POST", "/app/v1/play")
        assertDeviceOnly(false, "POST", "/app/v1/switch")
        // The transcoder is an arbitrary-URL proxy: the strongest refusal of all.
        assertDeviceOnly(false, "GET", "/app/v1/transcode/http%3A%2F%2Fexample.test%2Fa.mkv")
        // This TV's files, served with Range support.
        assertDeviceOnly(false, "GET", "/app/v1/local/library-3")
        assertDeviceOnly(false, "GET", "/app/v1/torrent/tid/7/file.mkv")
        // The method never changes the verdict: these paths exist only to run playback.
        assertDeviceOnly(false, "HEAD", "/app/v1/local/library-3")
        assertDeviceOnly(false, "PUT", "/app/v1/play")
    }

    @Test
    fun `the pairing surface stays open from the LAN`() {
        // The QR hands a phone a bare origin, so these routes are what pairing is made of.
        assertAllowed(false, "GET", "/")
        assertAllowed(false, "HEAD", "/index.html")
        assertAllowed(false, "GET", "/remote")
        assertAllowed(false, "GET", "/ui/remote.html")
        assertAllowed(false, "GET", "/healthz")
        assertAllowed(false, "GET", "/app/v1/healthz")
        assertAllowed(false, "GET", "/app/v1/manifest")
        assertAllowed(false, "GET", "/app/v1/caps")
        assertAllowed(false, "POST", "/app/v1/remote/register")
        assertAllowed(false, "GET", "/app/v1/remote/events?after=0")
        assertAllowed(false, "POST", "/app/v1/remote/send")
        // The send-to-TV question a paired phone asks in flight.
        assertAllowed(false, "GET", "/app/v1/stream/tt0000001")
    }

    @Test
    fun `browsing reads and settings writes keep their documented shape`() {
        // Browsing reads stay open to the paired phone's page; admin writes are not decided here —
        // they carry the household Settings PIN (requireAdminSession) as their own second gate.
        // This test pins that THIS gate does not silently widen to include or exclude them.
        assertAllowed(false, "GET", "/app/v1/home")
        assertAllowed(false, "GET", "/app/v1/row/trending")
        assertAllowed(false, "POST", "/app/v1/profiles")
        assertAllowed(false, "POST", "/app/v1/settings/lock")
    }

    @Test
    fun `query strings do not smuggle an internal path`() {
        // Paths arrive stripped of their query, but a query must not turn a device-internal route
        // into a pairing route either: the prefix decides, on the path alone.
        assertDeviceOnly(false, "GET", "/app/v1/transcode/x")
        assertDeviceOnly(false, "GET", "/app/v1/local/../play")
    }
}
