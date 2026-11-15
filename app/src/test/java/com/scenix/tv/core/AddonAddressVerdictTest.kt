package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/** The three verdicts an add-on address can get; spelled once so each case reads as a sentence. */
private typealias V = AddonClient.Companion.AddressVerdict

/**
 * Judging an add-on address without the internet.
 *
 * The bug this pins down was reported on a TV that could reach the add-on perfectly well: pasting
 * `https://torrentio.strem.fun/manifest.json` answered "source must use a public HTTP(S) address", because
 * the check resolved the hostname synchronously on the calling thread and treated *any* lookup failure —
 * captive portal, dead resolver, the DNS blocklibtorrent puts on this network stack — as proof the address
 * was private. A name that could not be checked is not a forbidden name. These tests hold the line between
 * the three answers, all of them reachable with no network at all: unusable text, an address that is known
 * from its own bytes to be on a LAN or a loopback, and a hostname whose truth only a fetch can tell.
 */
class AddonAddressVerdictTest {

    @Test
    fun `text that is not an http address is refused as text`() {
        assertEquals(V.MALFORMED, AddonClient.manifestAddressVerdict(""))
        assertEquals(V.MALFORMED, AddonClient.manifestAddressVerdict("not a url"))
        assertEquals(V.MALFORMED, AddonClient.manifestAddressVerdict("ftp://torrentio.strem.fun/manifest.json"))
        // Credentials in an authority are a smuggled host, not a location.
        assertEquals(V.MALFORMED, AddonClient.manifestAddressVerdict("http://user:pw@torrentio.strem.fun/manifest.json"))
        assertNull(AddonClient.manifestAddress("file:///sdcard/manifest.json"))
    }

    /**
     * Names and addresses that describe this house rather than the internet. A TV fetching its own box over
     * loopback works, but it is not an add-on install and it is the first thing a viewer pastes by mistake;
     * the refusal has to say which of the two cases it is, because "unusable address" sent people off to
     * retype a perfectly good URL.
     */
    @Test
    fun `loopback, mDNS-style names and private ranges are recognised without asking DNS`() {
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://localhost:9093/manifest.json"))
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://scenix.local/manifest.json"))
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://hub.home/manifest.json"))
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://127.0.0.1:9093/manifest.json"))
        // The emulator's alias for the host machine, and the two LAN ranges a household actually uses.
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://10.0.2.2:8791/manifest.json"))
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://192.168.0.45/manifest.json"))
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://172.16.4.9/manifest.json"))
        // Carrier-grade NAT: routable-looking, never a public add-on host.
        assertEquals(V.NOT_PUBLIC, AddonClient.manifestAddressVerdict("http://100.64.1.5/manifest.json"))
    }

    /**
     * A public hostname is UNRESOLVED here, not PUBLIC: nothing on this path may do a DNS lookup, because
     * the caller is the add-on screen on the UI thread and a lookup under a bad network is a frozen remote.
     * The address is accepted and verified when it is first fetched instead — the difference between this
     * verdict and the old behaviour is that an unreachable resolver no longer looks like a private host.
     */
    @Test
    fun `a public hostname is accepted as unverifiable rather than guessed`() {
        assertEquals(V.UNRESOLVED, AddonClient.manifestAddressVerdict("https://torrentio.strem.fun/manifest.json"))
        assertNotNull(AddonClient.publicManifestUrl("https://torrentio.strem.fun/manifest.json"))
        // A bare origin still names a manifest, so a viewer pasting the site gets the same answer as one
        // pasting the file.
        val normalized = AddonClient.publicManifestUrl("https://torrentio.strem.fun")
        assertNotNull(normalized)
        assertEquals("https://torrentio.strem.fun/manifest.json", normalized)
    }
}
