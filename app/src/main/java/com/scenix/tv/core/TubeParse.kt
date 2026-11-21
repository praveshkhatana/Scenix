package com.scenix.tv.core

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * Innertube payload to cards, standing alone: no Context, no profile, no network. The plugin used to hold
 * these ~200 lines itself, which meant the only way to ask "does this answer really contain tiles?" was to
 * run the whole app on the television and look at a blank shelf. Pointed at a saved payload, this answers the
 * same question in a unit test — and it keeps the shape knowledge (which renderer names carry a card, where a
 * title or a thumbnail hides in each of the five layouts Google hands out) in exactly one place.
 *
 * What a viewer may be shown is decided elsewhere, by the age gate in [TubeProfile] applied by
 * YouTubeTubePlugin.parseCards; this object never drops a card on purpose, it only finds them.
 */
internal object TubeParse {

    /** Same log tag as the plugin, so one logcat filter still shows the whole story. */
    private const val TAG = "YouTubeTubePlugin"

    /** Every card in one content payload, de-duplicated by video id, capped at [limit]. */
    fun cards(payload: String, limit: Int): List<YtCard> {
        val out = LinkedHashMap<String, YtCard>()
        try {
            collectCards(JSONObject(payload), out, 0, limit)
        } catch (t: Throwable) {
            Log.w(TAG, "tube: card parse failed", t)
        }
        return out.values.toList()
    }

    /** Renderer names a card may arrive under, old shape and new view-model shape alike. */
    private val CARD_KEYS = setOf(
        "videoRenderer", "gridVideoRenderer", "compactVideoRenderer", "videoWithContextRenderer",
        "playlistVideoRenderer", "reelItemRenderer",
        "lockupViewModel", "shortsLockupViewModel", "reelLockupTile",
        // The TV client's own shelves (Music/Gaming channel browse) answer only in this renderer:
        // 10 tiles / 7 ids on Music, 82 tiles / 70 ids on Gaming, and no other renderer at all.
        "tileRenderer"
    )

    private fun collectCards(node: Any?, out: LinkedHashMap<String, YtCard>, depth: Int, limit: Int) {
        if (out.size >= limit || depth > 26) return
        when (node) {
            is JSONObject -> {
                val keys = node.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val v = node.opt(k)
                    if (v is JSONObject && CARD_KEYS.contains(k)) addCard(v, out, limit)
                    collectCards(v, out, depth + 1, limit)
                    if (out.size >= limit) return
                }
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    collectCards(node.opt(i), out, depth + 1, limit)
                    if (out.size >= limit) return
                }
            }
            else -> Unit
        }
    }

    private fun addCard(o: JSONObject, out: LinkedHashMap<String, YtCard>, limit: Int) {
        if (out.size >= limit) return
        // Skip anything without a real videoId — shelves, shelves headers, playlist rows.
        val id = findStringUnder(o, "videoId", 0)
            ?: findStringUnder(o, "contentId", 0)
            ?: return
        if (!isVideoId(id)) return

        val title = cardTitle(o)
        val thumb = cardThumb(o)
        val meta = cardMeta(o)
        // The runtime is a real fact, so it rides as its own field now — not only folded into the byline,
        // where a tile had to regex it back out again. The byline keeps carrying it too, unchanged.
        out[id] = YtCard(id, title.ifBlank { "ScenixTube video" }, thumb, meta, cardDuration(o))
    }

    private fun isVideoId(s: String): Boolean =
        s.length == 11 && s.all { it.isLetterOrDigit() || it == '-' || it == '_' }

    /** Title across both response shapes: runs/simpleText on renderers, `.content` on view models. */
    private fun cardTitle(o: JSONObject): String {
        textOf(o.optJSONObject("title"))?.let { return it }
        textOf(o.optJSONObject("headline"))?.let { return it }
        o.optJSONObject("metadata")
            ?.optJSONObject("lockupMetadataViewModel")
            ?.let { m -> textOf(m.optJSONObject("title"))?.let { return it } }
        // TV shelves arrive as tileRenderer, whose copy sits under tileMetadataRenderer/title; the
        // header variant appears on carousel tiles that carry no metadata block at all.
        o.optJSONObject("metadata")
            ?.optJSONObject("tileMetadataRenderer")
            ?.let { t -> textOf(t.optJSONObject("title"))?.let { return it } }
        textOf(o.optJSONObject("header")?.optJSONObject("tileHeaderRenderer")?.optJSONObject("title"))
            ?.let { return it }
        // Newest tiles carry only an accessibility label; better a long label than a blank card.
        val acc = o.optString("accessibilityText", "")
        return if (acc.isNotBlank() && acc.length <= 160) acc else ""
    }

    private fun textOf(node: JSONObject?): String? {
        node ?: return null
        node.optString("content", "").takeIf { it.isNotBlank() }?.let { return it }
        node.optString("simpleText", "").takeIf { it.isNotBlank() }?.let { return it }
        // Runs are fragments of one sentence ("49" + " videos"), so they are joined, not truncated to
        // the first piece; the space already lives inside the later runs.
        node.optJSONArray("runs")?.let { runs ->
            val sb = StringBuilder()
            for (i in 0 until minOf(runs.length(), 12)) {
                runs.optJSONObject(i)?.optString("text", "")?.let { sb.append(it) }
            }
            sb.toString().trim().takeIf { it.isNotBlank() }?.let { return it }
        }
        return null
    }

    /** A thumbnail URL from either the classic `thumbnail.thumbnails[]` or the new image sources. */
    private fun cardThumb(o: JSONObject): String {
        val thumbs = findArrayUnder(o, "thumbnails", 0) ?: findArrayUnder(o, "sources", 0)
            ?: return ""
        var best = ""
        var bestArea = -1L
        for (i in 0 until thumbs.length()) {
            val t = thumbs.optJSONObject(i) ?: continue
            val url = t.optString("url", "")
            if (url.isBlank() || !url.startsWith("http")) continue
            val area = t.optLong("width", 0L) * t.optLong("height", 0L)
            if (area > bestArea) {
                bestArea = area
                best = url
            }
        }
        return best
    }

    /** "channel · views · duration" from whatever this response chose to carry. */
    private fun cardMeta(o: JSONObject): String {
        val parts = ArrayList<String>()
        sequenceOf(
            "ownerText", "longBylineText", "channelOwnerText", "shortBylineText"
        ).mapNotNull { textOf(o.optJSONObject(it)) }.firstOrNull()?.let { parts.add(it) }
        sequenceOf("viewCountText", "shortViewCountText")
            .mapNotNull { textOf(o.optJSONObject(it)) }.firstOrNull()?.let { parts.add(it) }
        textOf(o.optJSONObject("publishedTimeText"))?.let { parts.add(it) }
        textOf(o.optJSONObject("lengthText"))?.let { parts.add(it) }
        // A TV tile spells channel / views / age out as lines[], and wears its runtime as an overlay
        // badge on the artwork instead of a lengthText field.
        if (parts.isEmpty()) {
            val rows = o.optJSONObject("metadata")?.optJSONObject("tileMetadataRenderer")
                ?.optJSONArray("lines") ?: JSONArray()
            for (i in 0 until minOf(rows.length(), 3)) {
                val items = rows.optJSONObject(i)?.optJSONObject("lineRenderer")?.optJSONArray("items")
                    ?: continue
                for (j in 0 until minOf(items.length(), 4)) {
                    val txt = textOf(
                        items.optJSONObject(j)?.optJSONObject("lineItemRenderer")?.optJSONObject("text")
                    )
                    if (!txt.isNullOrBlank() && txt != "•") parts.add(txt)
                }
            }
        }
        // The runtime stamp rides into the byline too, but only when this renderer actually carries one —
        // cardDuration answers "" for "no stamp stated", which must not become an empty meta part.
        val dur = cardDuration(o)
        if (dur.isNotBlank() && !parts.contains(dur)) parts.add(dur)
        if (parts.isEmpty()) {
            val rows = o.optJSONObject("metadata")
                ?.optJSONObject("lockupMetadataViewModel")
                ?.optJSONObject("metadata")
                ?.optJSONArray("content") ?: JSONArray()
            for (i in 0 until minOf(rows.length(), 3)) {
                rows.optJSONObject(i)?.optJSONObject("content")?.optString("content", "")
                    ?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
            }
            findStringUnder(o, "text", 0)?.let { if (!parts.contains(it)) parts.add(it) }
        }
        return parts.joinToString(" · ")
    }

    /**
     * The runtime exactly as this response spells it ("12:34" / "1:02:15"), or "" when it says none.
     *
     * Three spellings are measured live from this network's own answers: the classic renderers keep a
     * `lengthText` field, a TV tile wears the stamp as an overlay badge inside `tileHeaderRenderer`, and
     * a mobile-style compact tile puts the same badge on its `thumbnail`. This is now also what feeds
     * [YtCard.duration] — the byline at [cardMeta] still composes the same string into its parts.
     */
    internal fun cardDuration(o: JSONObject): String {
        textOf(o.optJSONObject("lengthText"))?.takeIf { it.isNotBlank() }?.let { return it }
        val overlays = o.optJSONObject("header")?.optJSONObject("tileHeaderRenderer")
            ?.optJSONArray("thumbnailOverlays")
            ?: o.optJSONObject("thumbnail")?.optJSONArray("thumbnailOverlays")
            ?: JSONArray()
        for (i in 0 until minOf(overlays.length(), 4)) {
            val badge = overlays.optJSONObject(i)
                ?.optJSONObject("thumbnailOverlayTimeStatusRenderer") ?: continue
            textOf(badge.optJSONObject("text"))?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return ""
    }

    /** First non-blank string stored under [key] anywhere below this node. Bounded on purpose. */
    internal fun findStringUnder(node: Any?, key: String, depth: Int): String? {
        if (depth > 12) return null
        return when (node) {
            is JSONObject -> {
                (node.opt(key) as? String)?.takeIf { it.isNotBlank() }?.let { return it }
                val keys = node.keys()
                while (keys.hasNext()) {
                    val found = findStringUnder(node.opt(keys.next()), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    val found = findStringUnder(node.opt(i), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            else -> null
        }
    }

    /** First JSONArray stored under [key] anywhere below this node. */
    private fun findArrayUnder(node: Any?, key: String, depth: Int): JSONArray? {
        if (depth > 12) return null
        return when (node) {
            is JSONObject -> {
                (node.opt(key) as? JSONArray)?.let { return it }
                val keys = node.keys()
                while (keys.hasNext()) {
                    val found = findArrayUnder(node.opt(keys.next()), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    val found = findArrayUnder(node.opt(i), key, depth + 1)
                    if (found != null) return found
                }
                null
            }
            else -> null
        }
    }
}
