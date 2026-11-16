package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The household's ordered audio list, exercised against copies that do not agree with each other.
 *
 * Every case here is about one rule: the order belongs to the person, the languages belong to the file,
 * and the player's only job is to meet them by LANGUAGE. No test in this file asserts that Hindi beats
 * English in general — it asserts that whatever the list says first is what wins, and that swapping the
 * list swaps the winner. A test that hardcoded the family's taste would pass on a build that had thrown
 * their setting away.
 */
class AudioPreferenceTest {

    private val hinEng = listOf(AudioPreference.Row("a:0", "eng", "aac"), AudioPreference.Row("a:1", "hin", "ac3"))
    // Same two languages, streams listed the other way round — a different file of the same title, which
    // is exactly what one step on the Quality ladder is. The ids move with the streams, because they name
    // positions in THIS container and nothing else.
    private val copyBHindiFirst = listOf(AudioPreference.Row("a:0", "hin", "ac3"), AudioPreference.Row("a:1", "eng", "aac"))
    private val englishOnly = listOf(AudioPreference.Row("a:0", "eng", "aac"))
    private val tamilOnly = listOf(AudioPreference.Row("a:0", "tam", "aac"))

    @Test
    fun `the order the household left is the order used`() {
        val hindiFirst = AudioPreference.orderOf(listOf("hin", "eng"))
        val englishFirst = AudioPreference.orderOf(listOf("eng", "hin"))
        // One file, two households: nothing about the file decides this, and no constant in the player does.
        assertEquals("hin", AudioPreference.wanted(hindiFirst, hinEng))
        assertEquals("eng", AudioPreference.wanted(englishFirst, hinEng))
        // The second family gets their answer on the other copy too, whose streams are numbered the other way.
        assertEquals("eng", AudioPreference.wanted(englishFirst, copyBHindiFirst))
    }

    @Test
    fun `selection follows the language written on the row, never its position`() {
        // Hindi is the second row of one copy and the first row of the next; each must select the Hindi row
        // of the copy it is playing, even though the row ids disagree.
        assertEquals("a:1", AudioPreference.rowFor(hinEng, "hin")?.id)
        assertEquals("a:0", AudioPreference.rowFor(copyBHindiFirst, "hin")?.id)
        // And a copy that has no Hindi at all answers null rather than a positional stand-in.
        assertNull(AudioPreference.rowFor(englishOnly, "hin"))
    }

    @Test
    fun `the next rung applies when the copy cannot carry the first`() {
        val order = AudioPreference.orderOf(listOf("hin", "eng"))
        assertEquals("eng", AudioPreference.wanted(order, englishOnly))
        // The ranking handed to the player holds only what this copy can actually do, in the viewer's order.
        assertEquals(listOf("eng"), AudioPreference.ranking(order, englishOnly))
        assertEquals(listOf("hin", "eng"), AudioPreference.ranking(order, hinEng))
    }

    @Test
    fun `nothing stated means the copy s own default is accepted`() {
        val none = AudioPreference.orderOf(emptyList<String>())
        assertNull(AudioPreference.wanted(none, tamilOnly))
        // An empty ranking is the player telling media3 it has no opinion; the copy's own default flag rules.
        assertTrue(AudioPreference.ranking(none, tamilOnly).isEmpty())
        // Accepting the default is not the same as refusing the file: Tamil stays Tamil.
        assertEquals(listOf("tam"), AudioPreference.spokenLanguages(tamilOnly))
    }

    @Test
    fun `a language nobody carries is reported as missing, not silently substituted`() {
        val order = AudioPreference.orderOf(listOf("pan", "hin"))
        assertNull(AudioPreference.wanted(order, tamilOnly))
        assertEquals("pan", AudioPreference.firstAsk(order))
        assertFalse(AudioPreference.carries(tamilOnly, "pan"))
        assertTrue(AudioPreference.carries(hinEng, "hin"))
    }

    @Test
    fun `two spellings of one code are one language`() {
        // Profiles hold ISO-639-1 (`pa`), Matroska and this hub hold ISO-639-2/T (`pan`).
        val order = AudioPreference.orderOf(listOf("pa", "en"))
        assertEquals("pan", AudioPreference.wanted(order, listOf(AudioPreference.Row("a:2", "pan", "aac"))))
        assertTrue(AudioPreference.matches("hi", "hin"))
        assertTrue(AudioPreference.matches("eng", "en"))
        // The prefix rule widens a code to its own family; it must not invent a match across families.
        assertFalse(AudioPreference.matches("hin", "tam"))
        assertFalse(AudioPreference.matches("ta", "pan"))
    }

    @Test
    fun `unstated language tags match nothing and announce nothing`() {
        val und = listOf(AudioPreference.Row("a:0", "und", "aac"))
        assertEquals("", AudioPreference.normalize("und"))
        assertEquals("", AudioPreference.normalize("zxx"))
        assertNull(AudioPreference.wanted(AudioPreference.orderOf(listOf("hin")), und))
        assertNull(AudioPreference.rowFor(und, "hin"))
    }

    @Test
    fun `region suffixes and case do not split one language in two`() {
        assertEquals("pt", AudioPreference.normalize("pt-BR"))
        assertEquals("hin", AudioPreference.normalize("HIN"))
        val order = AudioPreference.orderOf(listOf("pt-BR ", "EN-US"))
        assertEquals(listOf("pt", "en"), order)
    }

    @Test
    fun `repeats in the stored list collapse to their first place`() {
        assertEquals(listOf("hin", "eng"), AudioPreference.orderOf(listOf("hin", "eng", "hin", "", null)))
    }

    @Test
    fun `a codec this device refused does not satisfy a rung`() {
        val rows = listOf(
            AudioPreference.Row("a:0", "hin", "eac3"),
            AudioPreference.Row("a:1", "hin", "aac"),
            AudioPreference.Row("a:2", "eng", "aac"),
        )
        val order = AudioPreference.orderOf(listOf("hin", "eng"))
        // The blocked AC3-ish row is skipped for ranking; the AAC Hindi row still satisfies the top rung.
        assertEquals("hin", AudioPreference.wanted(order, rows, setOf("eac3")))
        assertEquals("a:1", AudioPreference.rowFor(rows, "hin", setOf("eac3"))?.id)
        // A language whose only row the device refused falls to the next rung instead of picking it again.
        val oneRow = listOf(AudioPreference.Row("a:0", "hin", "eac3"), AudioPreference.Row("a:1", "eng", "aac"))
        assertEquals("eng", AudioPreference.wanted(order, oneRow, setOf("eac3")))
    }

    @Test
    fun `ranking spells languages the way the copy does`() {
        // media3 compares tags with tags: a person who typed `hi` still gets the file's `hin` handed over.
        val order = AudioPreference.orderOf(listOf("hi"))
        val ranked = AudioPreference.ranking(order, hinEng)
        assertNotNull(ranked)
        assertEquals(listOf("hin"), ranked)
    }
    // Subtitles go through the same object because the household named ONE preference — what they want to
    // hear and what they want to read. Text rows carry no codec this device refuses, and their ids live in
    // the container's own `s:` namespace; the rule under test is unchanged: language decides, position does
    // not, and a copy that cannot answer keeps its own default instead of inventing a language.
    private val subsEnglishFirst = listOf(AudioPreference.Row("s:1", "eng", ""), AudioPreference.Row("s:2", "hin", ""))
    private val subsHindiFirst = listOf(AudioPreference.Row("s:1", "hin", ""), AudioPreference.Row("s:2", "eng", ""))
    private val subsTamilOnly = listOf(AudioPreference.Row("s:1", "tam", ""))

    @Test
    fun `the ordered list picks what the viewer reads, at whichever row number this file put it`() {
        val hindiFirst = AudioPreference.orderOf(listOf("hin", "eng"))
        // Hindi is the second subtitle stream in one copy and the first in the other — the same title one
        // step along the Quality ladder. Both must resolve to Hindi's row, by name.
        assertEquals("s:2", AudioPreference.rowFor(subsEnglishFirst, "hin")?.id)
        assertEquals("s:1", AudioPreference.rowFor(subsHindiFirst, "hin")?.id)
        // A subtitle the viewer pressed on the previous copy is remembered as a language, so the new copy
        // answers with ITS english row rather than whichever track shares the old number.
        assertEquals("s:1", AudioPreference.rowFor(subsEnglishFirst, "eng")?.id)
        assertEquals("s:2", AudioPreference.rowFor(subsHindiFirst, "eng")?.id)
        // An ask no subtitle here can meet is no answer at all: the copy keeps its own default, and the
        // player says so instead of quietly showing whatever came first.
        assertNull(AudioPreference.wanted(hindiFirst, subsTamilOnly))
        // Settings writes "Not set" as a blank at the FRONT of the stored list (`["", "hin", …]`,
        // SettingsActivity.showLanguagePicker), so a blank has to mean "nothing asked here" and must never
        // match a track whose own language is blank — that would light up an undubbed row as if it were a
        // chosen language.
        assertEquals(listOf("hin"), AudioPreference.orderOf(listOf("", "hin", "")))
        assertTrue(AudioPreference.orderOf(listOf("", "")).isEmpty())
        assertNull(AudioPreference.wanted(AudioPreference.orderOf(listOf("", "")), subsEnglishFirst))
        assertNull(AudioPreference.rowFor(subsEnglishFirst, ""))
        assertFalse(AudioPreference.matches("", "und"))

        // The list handed to media3 for ranking is the household's order, not the file's stream order.
        assertEquals(listOf("hin", "eng"), AudioPreference.ranking(hindiFirst, subsEnglishFirst))
        assertEquals(listOf("hin", "eng"), AudioPreference.ranking(hindiFirst, subsHindiFirst))
    }
}
