package com.scenix.tv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

/**
 * What a slow evening is allowed to say on the screen.
 *
 * The owner's complaint was exact: "yeh 'timeout' ka kya error aa raha hai baar baar screen pe?" — a
 * bare technical word sitting in the middle of Home, with nothing loaded under it. Two paths produced
 * it. Android's HTTP stack throws `SocketTimeoutException("timeout")`, and both backends answer a body
 * whose `error` field is the same word when an add-on host sat on a request. Either way that string used
 * to be printed verbatim into the status line, so a source being slow looked like a broken app.
 *
 * These hold the rule that replaced it: a socket's or a backend's one-word failure becomes a sentence
 * with an action in it, while an answer written for the viewer — "wrong PIN", "too many attempts", the
 * device-flow `authorization_pending` a caller compares against — passes through untouched. Business
 * answers are load-bearing elsewhere; rewriting them would break the PIN gate and the source-setup flow.
 */
class ShelfLoadHonestyTest {

    @Test
    fun `a timeout never reaches the screen as the word timeout`() {
        for (raw in listOf("timeout", "Timeout", "  timed out ", "ETIMEDOUT", "upstream timeout")) {
            val said = honestHubWord(raw)
            assertFalse("'$raw' still says timeout", said.equals("timeout", ignoreCase = true))
            assertTrue("'$raw' lost its action", said.contains("retrying"))
        }
    }

    @Test
    fun `an unreachable source says so in words the viewer can weigh`() {
        assertTrue(honestHubWord("ECONNREFUSED").contains("reached"))
        assertTrue(honestHubWord("socket hang up").contains("reached"))
        assertTrue(honestHubWord("offline").contains("reached"))
    }

    @Test
    fun `answers written for the viewer are passed through exactly`() {
        // Callers compare against these strings; paraphrasing them closes the PIN gate on a correct PIN.
        assertEquals("wrong PIN", honestHubWord("wrong PIN"))
        assertEquals("too many attempts", honestHubWord("too many attempts"))
        assertEquals("authorization_pending", honestHubWord("authorization_pending"))
        assertEquals("row not for this profile", honestHubWord("row not for this profile"))
        // No error at all is not a sentence either.
        assertEquals("", honestHubWord(""))
    }

    @Test
    fun `a transport failure is never quoted as the socket said it`() {
        assertFalse(honestTransport(SocketTimeoutException("timeout")).contains("timeout"))
        assertTrue(honestTransport(SocketTimeoutException("timeout")).contains("retrying"))
        assertTrue(honestTransport(UnknownHostException()).contains("address"))
        assertTrue(honestTransport(ConnectException()).contains("answering"))
    }

    @Test
    fun `source health is reported as counted answers, not as fear`() {
        assertEquals("sources: 12/12", SourceHealth(12, 12, 0).label())
        assertEquals("sources: 9/12 · retrying", SourceHealth(9, 12, 4_000).label())
        assertEquals("no sources configured", SourceHealth(0, 0, 0).label())
        // Everything answering is not a problem to announce, even if one source was quiet a minute ago.
        assertEquals("sources: 3/3", SourceHealth(3, 3, 60_000).label())
    }
}
