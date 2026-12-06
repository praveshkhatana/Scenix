package com.scenix.tv.core

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Offline coverage for the house rule on plain HTTP (core/CleartextPolicy).
 *
 * Every verdict below is decided without touching the network — that is part of the contract: a
 * literal address is judged from its own bytes, and a name that would need DNS to be judged is
 * never allowed to be called private. The pinned boundary is the one the manifest's cleartext
 * permit could not express: inside the house yes, the public internet no.
 */
class CleartextPolicyTest {

    @Test
    fun `the household's own addresses answer over plain HTTP`() {
        // Loopback: a standalone TV is its own hub.
        assertTrue(CleartextPolicy.allowsCleartext("http://127.0.0.1:8787/app/v1/home"))
        assertTrue(CleartextPolicy.allowsCleartext("http://localhost:8788/app/v1/home"))
        assertTrue(CleartextPolicy.isLanOrLocalHost("::1"))
        // The private ranges a paired hub lives on.
        assertTrue(CleartextPolicy.isLanOrLocalHost("192.168.1.50"))
        assertTrue(CleartextPolicy.isLanOrLocalHost("10.0.0.2"))
        assertTrue(CleartextPolicy.isLanOrLocalHost("172.16.5.4"))
        // Link-local is how discovery answers before DHCP has settled anything.
        assertTrue(CleartextPolicy.isLanOrLocalHost("169.254.3.2"))
        assertTrue(CleartextPolicy.isLanOrLocalHost("fe80::1"))
        // Unique-local IPv6 and the reserved LAN spellings.
        assertTrue(CleartextPolicy.isLanOrLocalHost("fd00::5"))
        assertTrue(CleartextPolicy.isLanOrLocalHost("hub.local"))
        assertTrue(CleartextPolicy.isLanOrLocalHost("nas.internal"))
    }

    @Test
    fun `the public internet does not answer over plain HTTP`() {
        assertFalse(CleartextPolicy.allowsCleartext("http://torrentio.strem.fun/manifest.json"))
        assertFalse(CleartextPolicy.allowsCleartext("http://8.8.8.8/dns"))
        assertFalse(CleartextPolicy.allowsCleartext("http://example.com/feed.json"))
        // CGNAT space is a carrier's network, not this house's.
        assertFalse(CleartextPolicy.isLanOrLocalHost("100.64.1.2"))
        // Global IPv6.
        assertFalse(CleartextPolicy.isLanOrLocalHost("2a00::1"))
        // A bare name without a dot can land anywhere through a resolver's search suffix.
        assertFalse(CleartextPolicy.isLanOrLocalHost("hub"))
        // Multicast is not a destination this app fetches from.
        assertFalse(CleartextPolicy.isLanOrLocalHost("224.0.0.1"))
        // An address this cannot parse is refused, not waved through.
        assertFalse(CleartextPolicy.allowsCleartext("not a url"))
        assertFalse(CleartextPolicy.allowsCleartext("http://"))
    }

    @Test
    fun `https and non-http schemes are not cleartext`() {
        assertTrue(CleartextPolicy.allowsCleartext("https://torrentio.strem.fun/manifest.json"))
        assertTrue(CleartextPolicy.allowsCleartext("https://8.8.8.8/"))
    }

    @Test
    fun `the refusal sentence names the host`() {
        val sentence = CleartextPolicy.refusal("hub.example.net")
        assertTrue(sentence.contains("hub.example.net"))
    }
}
