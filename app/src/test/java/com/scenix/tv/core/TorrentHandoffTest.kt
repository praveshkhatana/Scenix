package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The part of the client-torrent handoff that is a decision rather than a device.
 *
 * A hub that has no P2P gateway can still answer Play, on one condition: this TV has to agree to run its own
 * engine for the magnet it is handed. Two of the bugs this system actually shipped were invisible until a
 * real title was pressed — an add-on info hash in base32, which this engine cannot look up, and a free-space
 * rule that refused a film a 2 GB box could have played after emptying its cache of older ones. Both live in
 * pure functions, so both live here: no session, no disk, no Android, nothing to be flaky about. The hub's
 * side of the same conversation is proven by `scripts/check-client-torrent-handoff.mjs`.
 */
class TorrentHandoffTest {

    private companion object {
        const val MIB = 1024L * 1024
        const val HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c"

        /** A magnet in the shape torrent.io writes: hex btih, announce list percent-encoded once. */
        const val MAGNET = "magnet:?xt=urn:btih:$HEX" +
            "&dn=Some+Film+2019+1080p" +
            "&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce" +
            "&tr=https%3A%2F%2Ftorrentio.strem.fun%2Ftrackers%2Fannounce"
    }

    // --- what the hash really is ---------------------------------------------------------------------

    @Test
    fun `a hex info hash is read from the magnet rather than trusted from an add-on field`() {
        val read = TorrentHandoff.parseMagnet(MAGNET)
        assertEquals(HEX, read.hash)
    }

    @Test
    fun `case carries no meaning in a hash`() {
        val upper = "magnet:?xt=urn:btih:" + HEX.uppercase()
        assertEquals(HEX, TorrentHandoff.parseMagnet(upper).hash)
    }

    /**
     * This engine looks torrents up by hex info hash. A base32 btih names the same torrent to a desktop
     * client and nothing to this one, so it has to be reported as "no hash" — quietly accepting it spends a
     * whole Play press waiting for a torrent that will never be found.
     */
    @Test
    fun `a base32 info hash is no hash at all to this engine`() {
        val base32 = "magnet:?xt=urn:btih:GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBV"
        assertNull(TorrentHandoff.parseMagnet(base32).hash)
        assertTrue(TorrentHandoff.accept(
            TorrentHandoff.MODE, base32, 800 * MIB, 3_000 * MIB, 0, engineReady = true,
        ) is TorrentHandoff.Offer.NotOffered)
    }

    @Test
    fun `a bare hash is still a copy the engine can open`() {
        assertEquals(HEX, TorrentHandoff.parseMagnet(HEX).hash)
    }

    /**
     * Trackers are what turn one magnet into a swarm. They arrive percent-encoded, sometimes twice written in
     * the same string; announcing to the same tracker two or three times buys nothing and the peer chip
     * reports a swarm that does not exist.
     */
    @Test
    fun `announce list is decoded once and said once`() {
        val trackers = TorrentHandoff.parseMagnet(MAGNET).trackers
        assertEquals(2, trackers.size)
        assertEquals("udp://tracker.opentrackr.org:1337/announce", trackers[0])
        assertEquals("https://torrentio.strem.fun/trackers/announce", trackers[1])

        val doubled = TorrentHandoff.parseMagnet(MAGNET + "&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce")
        assertEquals(2, doubled.trackers.size)
    }

    // --- whether this device should take the copy ------------------------------------------------------

    @Test
    fun `an answer that is not a handoff is not a handoff`() {
        assertTrue(TorrentHandoff.accept(
            "gateway", "http://127.0.0.1:8791/app/v1/proxy?u=x", 800 * MIB, 3_000 * MIB, 0, engineReady = true,
        ) is TorrentHandoff.Offer.NotOffered)
        assertTrue(TorrentHandoff.accept(
            TorrentHandoff.MODE, "", 800 * MIB, 3_000 * MIB, 0, engineReady = true,
        ) is TorrentHandoff.Offer.NotOffered)
    }

    /**
     * A dead libtorrent session is reported before any space arithmetic: telling a viewer "not enough room"
     * when the engine itself never started sends them to free storage they did not need to free.
     */
    @Test
    fun `no engine is named as no engine, not as no room`() {
        assertTrue(TorrentHandoff.accept(
            TorrentHandoff.MODE, MAGNET, 800 * MIB, 3_000 * MIB, 0, engineReady = false,
        ) is TorrentHandoff.Offer.NoEngine)
    }

    /**
     * The space rule the 2 GB TVs forced: refuse only when even an emptied cache could not hold the film, and
     * keep a reserve so downloading a copy cannot fill the partition the app itself runs from.
     */
    @Test
    fun `a copy is refused for space only once its cache eviction has been counted`() {
        val size = 1024 * MIB
        val room = TorrentHandoff.CACHE_RESERVE_BYTES

        // Nothing evictable, free space below size + reserve: this one genuinely does not fit.
        val tight = TorrentHandoff.accept(
            TorrentHandoff.MODE, MAGNET, size, 300 * MIB, 0, engineReady = true,
        )
        assertTrue(tight is TorrentHandoff.Offer.NoRoom)
        assertEquals(size, (tight as TorrentHandoff.Offer.NoRoom).sizeBytes)
        assertEquals(300 * MIB, tight.freeBytes)

        // Exactly size + reserve available once older cached torrents are included: take it.
        assertTrue(TorrentHandoff.accept(
            TorrentHandoff.MODE, MAGNET, size, 300 * MIB, size + room - 300 * MIB, engineReady = true,
        ) is TorrentHandoff.Offer.Take)

        // One byte short of that line is still a refusal — the reserve is not a rounding allowance.
        assertTrue(TorrentHandoff.accept(
            TorrentHandoff.MODE, MAGNET, size, 300 * MIB, size + room - 300 * MIB - 1, engineReady = true,
        ) is TorrentHandoff.Offer.NoRoom)
    }

    /**
     * Several add-ons state no size at all (Jackett-style packs, some Torrenthub rows). Refusing an unknown
     * size would refuse those titles on every box, so the space gate simply does not speak, and the engine's
     * own eviction decides while the film plays.
     */
    @Test
    fun `an unstated size is never refused for space`() {
        assertTrue(TorrentHandoff.accept(
            TorrentHandoff.MODE, MAGNET, 0L, 40 * MIB, 0, engineReady = true,
        ) is TorrentHandoff.Offer.Take)
    }

    @Test
    fun `the magnet handed to the engine is the magnet the hub sent, unchanged`() {
        val take = TorrentHandoff.accept(
            TorrentHandoff.MODE, MAGNET, 800 * MIB, 3_000 * MIB, 0, engineReady = true,
        ) as TorrentHandoff.Offer.Take
        assertEquals(MAGNET, take.magnet)
        assertEquals(HEX, take.hash)
    }

    /**
     * The loopback route the player is handed is the same one standalone mode serves, because both modes read
     * the file through one engine path — a second path is how "works on the hub, black screen on the TV"
     * comes back after a refactor.
     */
    @Test
    fun `the served address names the hash and the file the engine opened`() {
        val path = TorrentHandoff.pathFor(TorrentEngine.Prepared(HEX, 2, 800 * MIB, "Some Film 2019 1080p.mkv"))
        assertEquals("/app/v1/torrent/$HEX/2", path)
    }
}
