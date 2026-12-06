package com.scenix.tv.core

import java.net.URI

/**
 * When may a television decide on its own that its Hub has simply moved?
 *
 * [HubCandidatePolicy] deliberately refuses to fan out from an address a person selected, and that is
 * right: two different hubs in reach must never be swapped by a background thread. But a Hub is a process
 * sitting on somebody's laptop, and a laptop renews its DHCP lease. Measured in this household on
 * 2026-11-21: the hub answered `/healthz` all day on `192.168.0.177:8793` while the television kept
 * asking `192.168.0.171:8793`, so profiles, shelves and ScenixTube all showed an error page and the family
 * saw an app that "stopped working". Nothing in the product changed — one lease expired, and the only
 * thing that could have told the TV where the hub had gone (the LAN sweep) asks the default port, not the
 * one this hub answers on.
 *
 * So this rule is narrow on purpose: adopt a new origin only when it is **the same service on another
 * machine** — exactly one hub answering on the network, and answering on the very port this TV already
 * chose. More than one answer, or a different port, is a decision about which household to join, and that
 * stays a person's choice made from the pairing surface.
 */
object HubMovePolicy {

    /** The address to follow, or null when this TV must not decide by itself. */
    @JvmStatic
    fun adoption(selected: String?, found: List<String>): String? {
        val from = clean(selected) ?: return null
        // More than one hub answering means the network cannot say which one this TV belongs to.
        if (found.size != 1) return null
        val to = clean(found[0]) ?: return null
        if (to == from) return null
        val wanted = portOf(from) ?: return null
        val offered = portOf(to) ?: return null
        // Same port, different host: one process, one installation, a new address. Anything else is a
        // different service and therefore a different choice.
        if (wanted != offered) return null
        return to
    }

    private fun clean(value: String?): String? =
        value?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }

    /** The port an origin is actually reached on, including the scheme's implied one. */
    private fun portOf(url: String): Int? = runCatching {
        val uri = URI(url)
        when {
            uri.port > 0 -> uri.port
            uri.scheme.equals("https", true) -> 443
            uri.scheme.equals("http", true) -> 80
            else -> null
        }
    }.getOrNull()
}
