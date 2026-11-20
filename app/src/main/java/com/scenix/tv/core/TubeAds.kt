package com.scenix.tv.core

import org.json.JSONObject

/**
 * What this file is for: proving, in a log line, that an advertisement never reaches the screen.
 *
 * The mechanism is not a strip pass. SmartTube removes no ad payload anywhere — greps across its repos return
 * zero hits for `adPlacements`, `adTagUrl` or `CUE-OUT` — and ads never appear for it because every ask is
 * made inside the television client envelope (Fire-TV user agent, `Referer: https://www.youtube.com/tv`,
 * `tvAppInfo{appQuality, zylonLeftNav}`) and the player answer that envelope produces carries no ad structure
 * to begin with. ScenixTube takes the same route: the player asks through the television client (see
 * YouTubeTubePlugin.clientContext), so ad-free is decided upstream rather than repaired afterwards, and no
 * viewer here ever sees a Skip button counting down.
 *
 * What remains here is the honest part of that claim:
 *  - [signals], a guard. If an answer ever does name breaks, one warning line says so and nothing about them
 *    is fetched, which turns a silent regression into a reportable event.
 *  - [stripHls] and [stripDash], the tested fallback, kept ready in case a payload arrives with cue ranges
 *    spliced into its own media playlist. media3 1.4.1 has no HLS interstitial parser at all — checked against
 *    the artifact this app builds on, which contains no interstitial or DATERANGE class — so such a segment
 *    would play as ordinary content. Nothing wires these in today; they exist so that decision can be made in
 *    one place if Google changes what the envelope hands back.
 */
object TubeAds {

    /** What one manifest lost, in the units that matter when reading a log line. */
    data class Tally(val cues: Int = 0, val segments: Int = 0, val periods: Int = 0) {
        val clean get() = cues == 0 && segments == 0 && periods == 0
        fun describe(): String = buildString {
            if (segments > 0) append("$segments ad segment(s)")
            if (cues > 0) append(if (isNotEmpty()) ", " else "").append("$cues cue(s)")
            if (periods > 0) append(if (isNotEmpty()) ", " else "").append("$periods ad period(s)")
        }
    }

    /** The ad-structure field names Google's own player recognises, in the order worth naming in a log. */
    private val MARKERS = listOf("adPlacements", "adBreakDates", "adBreakSignals", "adTagUrl")

    /**
     * Whether this answer carries ad structure at all — counted by name over the raw payload, because that is
     * what the guard is for: one cheap scan, no parse, no rewriting. A television-envelope answer comes back
     * with none of these names in it; the day one of them appears, the guard says so and the household rule
     * gets re-checked rather than quietly broken.
     */
    fun markers(payload: String): Int {
        var present = 0
        for (name in MARKERS) if (payload.contains(name)) present++
        return present
    }

    /**
     * How many breaks Google asked its own player to insert in this answer. Counted from the payload we
     * already hold; none of it is requested, fetched, or merged. `adPlacements` comes from the player side,
     * `adBreakSignals` from the tracker side — name the same break once, never twice.
     */
    fun signals(playerResponse: JSONObject): Int {
        var placements = 0
        try { placements = playerResponse.getJSONArray("adPlacements").length() } catch (_: Exception) {}
        var signals = 0
        try { signals = playerResponse.getJSONArray("adBreakSignals").length() } catch (_: Exception) {}
        return if (placements > 0) placements else signals
    }


    /**
     * Remove ad structure from a playlist or manifest, whatever kind it turns out to be. Returns the text to
     * hand media3 and what was taken out. A payload that needs no surgery is returned unchanged, so nothing
     * is rewritten by accident.
     */
    fun strip(text: String): Pair<String, Tally> {
        val trimmed = text.trimStart()
        return when {
            trimmed.startsWith("#EXTM3U") || trimmed.startsWith("#EXT") -> stripHls(text)
            trimmed.contains("<MPD") -> stripDash(text)
            else -> text to Tally()
        }
    }

    /**
     * HLS: drop the marker lines and every segment that sits inside a cue range.
     *
     * A range opens on `#EXT-X-CUE-OUT` (or a `#EXT-X-DATERANGE` carrying SCTE-35 OUT, or YouTube's own
     * `#EXT-X-SCTE35`) and closes on the matching IN. Between them the playlist may already hold the break's
     * own segments — those are the ones that would otherwise play as content. Key, map/init and media-sequence
     * bookkeeping lines are left alone: they describe how to decode, not what to show, and dropping one can
     * break the segment that follows the cut.
     */
    fun stripHls(text: String): Pair<String, Tally> {
        val out = ArrayList<String>(text.count { it == '\n' } + 1)
        var cues = 0
        var segments = 0
        var inAd = false
        for (line in text.split('\n')) {
            val t = line.trim()
            when {
                t.startsWith("#EXT-X-CUE-OUT") || t.startsWith("#EXT-X-SCTE35") ||
                    (t.startsWith("#EXT-X-DATERANGE") &&
                        (t.contains("SCTE35-OUT") || t.contains("ID=\"ad") || t.contains("ID=ad"))) -> {
                    cues++
                    inAd = true
                }
                t.startsWith("#EXT-X-CUE-IN") ||
                    (t.startsWith("#EXT-X-DATERANGE") && t.contains("SCTE35-IN")) -> {
                    if (inAd) cues++
                    inAd = false
                }
                // Inside a break: the duration line and its URI are the ad's own frames.
                inAd && (t.startsWith("#EXTINF") || t.startsWith("#EXT-X-BYTERANGE")) -> {}
                inAd && t.isNotEmpty() && !t.startsWith("#") -> segments++
                else -> out.add(line)
            }
        }
        val tally = Tally(cues = cues, segments = segments)
        return if (tally.clean) text to tally else out.joinToString("\n") to tally
    }

    /**
     * DASH: drop the signalling that would create an ad group, plus any period pulled in from elsewhere.
     *
     * `<EventStream>` (SCTE-35 in various schemes) is how a DASH manifest tells a player to stop for a break;
     * with it gone no group is ever formed. A `<Period>` that carries an `xlink:href` is not part of this
     * film's own timeline — it is a slot for something fetched separately, which is exactly how server-side
     * insertion arrives — so those periods go, in document order, without disturbing the first one.
     */
    fun stripDash(text: String): Pair<String, Tally> {
        var cues = 0
        var periods = 0
        var out = text
        // EventStream elements, self-closing or paired, in whatever whitespace the pack wrote them in.
        val events = Regex("<EventStream[^>]*/>|<EventStream[^>]*>.*?</EventStream>",
            RegexOption.DOT_MATCHES_ALL).findAll(out).toList()
        if (events.isNotEmpty()) {
            cues = events.size
            out = events.reversed().fold(out) { acc, m -> acc.removeRange(m.range) }
        }
        val periodMatcher = Regex("<Period\\b[^>]*>.*?</Period>", RegexOption.DOT_MATCHES_ALL)
        val all = periodMatcher.findAll(out).toList()
        if (all.size > 1) {
            val drop = all.drop(1).filter { it.value.contains("xlink:href") || it.value.contains("href=\"http") }
            if (drop.isNotEmpty()) {
                periods = drop.size
                out = drop.reversed().fold(out) { acc, m -> acc.removeRange(m.range) }
            }
        }
        val tally = Tally(cues = cues, periods = periods)
        return if (tally.clean) text to tally else out to tally
    }

}
