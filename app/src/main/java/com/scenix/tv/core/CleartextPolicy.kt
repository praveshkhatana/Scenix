package com.scenix.tv.core

import java.net.Inet6Address
import java.net.InetAddress

/**
 * Where plain-HTTP is allowed from this app's own hands, and where it is not.
 *
 * The manifest ships a network security config that keeps cleartext permitted, because the
 * household's own infrastructure is addressed over it: a paired hub is `http://<lan-ip>:8788`
 * (core/PhonePairing), a standalone TV is its own hub on loopback, and Android's domain rules
 * cannot express "any private address" — a `domain-config` holds names, not ranges. Scoping the
 * XML down would silently cut every TV in the house off from its hub, so the permit stays and the
 * rule is enforced in code instead, at the fetch sites whose peer is the household's own
 * infrastructure (the hub client, the hub probe, the hub update call, the Immich server, the
 * update feed): plain HTTP answers only when the target is provably inside this house — loopback,
 * a private-range address, a link-local address, or a name spelled as one.
 *
 * Deliberately outside this rule, and no accident:
 *  · Player URLs (media3) — the copies add-ons hand over are played as they are given, over
 *    whatever scheme the copy carries; gating them here would break every `http://` copy a
 *    third-party source serves. This client's fetches of those same copies (core/VideoTranscoder)
 *    follow the same rule.
 *  · Add-on requests (core/AddonClient) — a stricter wall already exists there: every endpoint is
 *    resolved and pinned, and nothing private is ever connected to except the household hub.
 */
object CleartextPolicy {

    /** Names that only ever describe a machine in this house, never a host on the internet. */
    private val LAN_SUFFIXES = listOf(".localhost", ".local", ".internal", ".home", ".lan", ".test")

    /**
     * True when a plain-HTTP request to this URL is allowed. HTTPS and non-HTTP schemes are not
     * cleartext and are always allowed; a URL this cannot parse is refused — the caller loses a
     * fetch, never gains an unjudged connection.
     */
    fun allowsCleartext(rawUrl: String): Boolean {
        val uri = try { java.net.URI(rawUrl.trim()) } catch (t: Throwable) { return false }
        if (!uri.scheme.equals("http", true)) return true
        return isLanOrLocalHost(uri.host ?: return false)
    }

    /**
     * True only when the host is provably inside this house, judged without the network: loopback
     * and private/link-local ranges from the literal bytes, and the reserved LAN spellings. A bare
     * name without a dot is refused on purpose — through a resolver's search suffix it can land on
     * any public host, so it is not provably the household's.
     */
    fun isLanOrLocalHost(rawHost: String): Boolean {
        val host = rawHost.trim().removePrefix("[").removeSuffix("]").trimEnd('.').lowercase()
        if (host.isBlank()) return false
        if (host == "localhost" || host.endsWith(".localhost")) return true
        if (LAN_SUFFIXES.any { host.endsWith(it) }) return true
        // Only literals are judged here, so no unit test and no UI thread ever waits on DNS.
        if (!host.contains(':') && !Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$").matches(host)) return false
        val address = try { InetAddress.getByName(host) } catch (t: Throwable) { return false }
        if (address is Inet6Address) {
            // Java's `isSiteLocalAddress` only still answers the retired fec0::/10, so the modern
            // unique-local range fc00::/7 is judged from the first byte here.
            val b = address.address
            return address.isLoopbackAddress || address.isLinkLocalAddress ||
                (b.isNotEmpty() && (b[0].toInt() and 0xfe) == 0xfc)
        }
        // Carrier-grade NAT (100.64.0.0/10) is what Tailscale and some household mesh VPNs hand
        // out; a hub reached over one of those addresses is still this house, so allow it too.
        val octets = address.address
        val cgnat = octets.size >= 2 && octets[0].toInt() == 100 && (octets[1].toInt() and 0xC0) == 0x40
        return address.isLoopbackAddress || address.isSiteLocalAddress ||
            address.isLinkLocalAddress || cgnat
    }

    /**
     * The refusal an app-side fetch prints when this policy stops it, or null when the request may
     * go out. One sentence, so every refused fetch answers the same way on every screen.
     */
    fun refusal(host: String): String =
        "plain HTTP is only answered inside this house; $host is not a LAN or loopback address"
}
