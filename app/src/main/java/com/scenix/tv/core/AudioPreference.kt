package com.scenix.tv.core

/**
 * What the household asked to hear, and which row of the copy in front of us can actually deliver it.
 *
 * The order is user data. It is the list the person sets on the TV under Settings → Audio language
 * (`prefs.audioLanguages`, the same ordered list `hub/core/prefs.js` resolves for a profile), and this
 * object's whole job is to answer one question with it: *of the languages this file carries, which one
 * does this person want first?* Nothing here knows what Hindi is or that anyone in this house prefers
 * it — the player that hard-codes a family's tastes turns one household's setting into everyone's
 * product, and the second family to open the app finds their own preference ignored and no way to say
 * so. So there are no language constants in this file beyond the codes that mean "unstated".
 *
 * Two rules the rest of the player leans on:
 *
 *  * **Order, not a single preferred language.** The list is ranked: the top rung the copy carries wins,
 *    and if the copy carries none of them the answer is `null`, which means *accept whatever this copy
 *    calls default*. That last step matters as much as the first: a copy nobody configured is still a
 *    copy worth watching, and inventing a language for it (or refusing to play) is the player arguing
 *    with the viewer.
 *  * **Match by language, never by position.** A row's index belongs to one file. The same show at
 *    another quality is a different file with its streams in a different order, so an index carried
 *    across copies selects a silent wrong language — the sound changes without anyone asking and the
 *    panel still shows what was pressed before. Every lookup here goes through [Row.language], the
 *    language the hub recorded for that row.
 */
object AudioPreference {

    /**
     * One audio row exactly as the hub recorded it: an id inside that copy (`a:1`), the language the
     * hub wrote for the row, and the codec it names. The id is only ever a handle for the copy that
     * produced it; the language is the thing that survives a Quality change.
     */
    data class Row(val id: String, val language: String, val codec: String)

    /** Codes that mean "the file did not say". They must never match a preference or be announced. */
    private val UNSPOKEN = setOf("und", "mis", "zxx", "qaa", "unknown", "")

    /**
     * A language tag as written on the tin, reduced to the bare code the household's list also uses.
     * Region suffixes (`pt-BR`) drop the region: a person choosing Portuguese is choosing Portuguese,
     * not one spelling of it. Case is meaningless in these codes.
     */
    fun normalize(raw: String?): String {
        val tag = (raw ?: "").trim().lowercase()
        if (tag.isEmpty()) return ""
        val primary = tag.substringBefore('-').substringBefore('_')
        return if (primary in UNSPOKEN) "" else primary
    }

    /**
     * The ordered list exactly as the person left it, with unstated entries and repeats removed.
     * Order is preserved because order *is* the setting: `[hin, eng]` and `[eng, hin]` are different
     * households, and the player may not notice the difference. An empty result means nobody stated a
     * preference, which is not the same as stating a preference for English.
     */
    fun orderOf(stored: List<String?>?): List<String> =
        (stored ?: emptyList())
            .map { normalize(it) }
            .filter { it.isNotEmpty() }
            .distinct()

    /** The same list read out of a JSON array, for callers holding a hub answer. */
    fun orderOf(stored: org.json.JSONArray?): List<String> =
        orderOf((0 until (stored?.length() ?: 0)).map { stored?.optString(it) })

    /** Rows of one copy, from the parallel arrays the answer's `audioTracks` spells out. */
    fun rowsOf(ids: List<String>, languages: List<String?>, codecs: List<String?>): List<Row> =
        ids.mapIndexed { i, id ->
            Row(id, normalize(languages.getOrNull(i)), codecs.getOrNull(i).orEmpty())
        }

    /**
     * Do two spellings name the same language? ISO-639-2/T (`hin`, `pan`) is what this hub records and
     * what Matroska carries; ISO-639-1 (`hi`, `pa`) is what older profiles and hand-typed lists hold,
     * and media3 reports either depending on how the container tagged the track. The prefix rule covers
     * that gap without a lookup table; an unrelated three-letter code does not begin with the two
     * letters of a different family, so the widening cannot invent a match between Hindi and Tamil.
     */
    fun matches(a: String, b: String): Boolean {
        val x = normalize(a)
        val y = normalize(b)
        if (x.isEmpty() || y.isEmpty()) return false
        if (x == y) return true
        return (x.length == 2 && y.length >= 3 && y.startsWith(x)) ||
            (y.length == 2 && x.length >= 3 && x.startsWith(y))
    }

    /** Does this copy carry the language at all? */
    fun carries(rows: List<Row>, language: String?): Boolean =
        normalize(language).let { want -> rows.any { row -> matches(row.language, want) } }

    /** Every row the copy has that speaks a language, in the container's own order. Used for logging. */
    fun spokenLanguages(rows: List<Row>): List<String> = rows.map { it.language }.filter { it.isNotEmpty() }

    /**
     * The language to play: the first rung of `order` this copy actually carries, or `null` when it
     * carries none of them — which means "play whatever this copy calls default", not "play nothing".
     * A codec the household blocked (it failed once on this device) cannot satisfy a rung either, so
     * the search moves to the next language instead of selecting a track that will not decode.
     */
    fun wanted(order: List<String>, rows: List<Row>, blockedCodecs: Set<String> = emptySet()): String? {
        for (rung in order) {
            val speaking = usableRows(rows, rung, blockedCodecs)
            if (speaking.isEmpty()) continue
            // Return the copy's own spelling of the language: media3 compares tags with tags, and the
            // two-letter code a person typed is not what the file wrote.
            return speaking.first().language.ifBlank { normalize(rung) }
        }
        return null
    }

    /** The rows that speak one rung of the list AND name a codec this device will still try. */
    private fun usableRows(rows: List<Row>, rung: String, blockedCodecs: Set<String>): List<Row> =
        rows.filter { matches(it.language, rung) && !blocksItsCodec(it, blockedCodecs) }

    /**
     * The whole list a player should rank by: the rungs of `order` this copy can satisfy, still in the
     * household's order. Feeding media3 the ranked list — rather than one "preferred language" — is
     * what makes a copy missing Hindi fall to English by itself, on the same rule that picked Hindi
     * when it was there. An empty result leaves media3 alone with the copy's default flag.
     */
    fun ranking(order: List<String>, rows: List<Row>, blockedCodecs: Set<String> = emptySet()): List<String> {
        val seen = LinkedHashSet<String>()
        for (rung in order) {
            val speaking = usableRows(rows, rung, blockedCodecs)
            if (speaking.isEmpty()) continue
            val tag = speaking.first().language.ifBlank { normalize(rung) }
            if (tag.isNotBlank()) seen.add(tag)
        }
        return seen.toList()
    }

    /**
     * The row that plays `language`, preferring one whose codec the device can still decode. Never a
     * positional guess: when no row speaks the language the answer is `null`, and the caller says so out
     * loud instead of selecting the track that happens to share the old row's number.
     */
    fun rowFor(rows: List<Row>, language: String?, blockedCodecs: Set<String> = emptySet()): Row? {
        val want = normalize(language)
        if (want.isEmpty()) return null
        val speaking = rows.filter { matches(it.language, want) }
        if (speaking.isEmpty()) return null
        if (blockedCodecs.isEmpty()) return speaking.first()
        return speaking.firstOrNull { row -> !blocksItsCodec(row, blockedCodecs) } ?: speaking.first()
    }

    /** Would this row's codec be refused on this device? Blank codec names are never refused. */
    fun blocksItsCodec(row: Row, blockedCodecs: Set<String>): Boolean {
        val codec = row.codec.trim().lowercase()
        if (codec.isEmpty() || blockedCodecs.isEmpty()) return false
        return blockedCodecs.any { blocked ->
            val b = blocked.trim().lowercase()
            b.isNotEmpty() && (codec == b || codec.startsWith("$b/") || codec.contains(b))
        }
    }

    /** The first language in the person's list, for the message that says this copy does not have it. */
    fun firstAsk(order: List<String>): String = order.firstOrNull().orEmpty()
}
