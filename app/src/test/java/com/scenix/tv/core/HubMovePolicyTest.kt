package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The one decision a television may make for itself when its Hub goes quiet: is this the same service at
 * a new address, or a different machine it has no business choosing between? Stated here because the cost
 * of getting it wrong in either direction was measured on 2026-11-21 — a renewed DHCP lease read as a
 * deleted installation and every screen on the set went to an error page, while a watcher that simply
 * grabbed "whatever answers first" would have moved a family onto somebody else's library.
 */
class HubMovePolicyTest {

    @Test
    fun `one hub on the same port is the same hub, moved`() {
        assertEquals(
            "http://192.168.0.177:8793",
            HubMovePolicy.adoption("http://192.168.0.171:8793", listOf("http://192.168.0.177:8793")),
        )
    }

    @Test
    fun `two hubs answering is a person's choice, not the watcher's`() {
        assertNull(
            HubMovePolicy.adoption(
                "http://192.168.0.171:8793",
                listOf("http://192.168.0.177:8793", "http://192.168.0.190:8793"),
            ),
        )
    }

    @Test
    fun `a different port is a different service`() {
        // The dev laptop runs a second hub beside the household one; following it would silently
        // switch which library this TV is showing.
        assertNull(HubMovePolicy.adoption("http://192.168.0.171:8793", listOf("http://192.168.0.177:8788")))
    }

    @Test
    fun `nothing paired means nothing to move`() {
        assertNull(HubMovePolicy.adoption(null, listOf("http://192.168.0.177:8793")))
        assertNull(HubMovePolicy.adoption("", listOf("http://192.168.0.177:8793")))
    }

    @Test
    fun `an address that still answers is not a move`() {
        assertNull(HubMovePolicy.adoption("http://192.168.0.177:8793/", listOf("http://192.168.0.177:8793")))
    }

    @Test
    fun `the implied port of an https hub counts as its port`() {
        assertEquals(
            "https://hub.example.net:8793",
            HubMovePolicy.adoption("https://old.example.net:8793", listOf("https://hub.example.net:8793")),
        )
        assertNull(HubMovePolicy.adoption("https://old.example.net", listOf("http://192.168.0.9:8788")))
    }
}
