package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The letter pad is now one component instead of two copies, so its grammar gets asserted rather than
 * eyeballed on a television. What matters here is that every search surface in the app edits text the
 * same way: plates are labelled in capitals and type lower case, space is a character rather than a
 * separator, delete never walks past empty, and one plate layout is shared — because the owner's ruling
 * on 2026-11-21 was that ScenixTube must use the keypad native search already has, not a second shape.
 */
class LetterPadTest {

    @Test
    fun `one grid for every search surface`() {
        assertEquals(
            listOf(
                listOf("A", "B", "C", "D", "E", "F", "G"),
                listOf("H", "I", "J", "K", "L", "M", "N"),
                listOf("O", "P", "Q", "R", "S", "T", "U"),
                listOf("V", "W", "X", "Y", "Z", "SPACE", "DEL"),
            ),
            LetterPad.ROWS,
        )
    }

    @Test
    fun `capital plates type lower-case letters`() {
        val q = StringBuilder()
        LetterPad.edit(q, "C")
        LetterPad.edit(q, "A")
        LetterPad.edit(q, "T")
        assertEquals("cat", q.toString())
    }

    @Test
    fun `space is a character and delete stops at empty`() {
        val q = StringBuilder()
        LetterPad.edit(q, "SPACE")
        assertEquals(" ", q.toString())
        LetterPad.edit(q, "DEL")
        assertEquals("", q.toString())
        LetterPad.edit(q, "DEL")
        assertEquals("", q.toString())
    }

    @Test
    fun `a query stops at the same length everywhere`() {
        val q = StringBuilder("x".repeat(LetterPad.MAX_QUERY))
        LetterPad.edit(q, "Y")
        LetterPad.edit(q, "SPACE")
        assertEquals(LetterPad.MAX_QUERY, q.length)
    }
}
