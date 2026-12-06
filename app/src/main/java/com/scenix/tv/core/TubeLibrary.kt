package com.scenix.tv.core

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.scenix.tv.BrowseApi
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

/**
 * One card ScenixTube saved for itself: Watch later or History.
 *
 * The shape mirrors [YtCard] on purpose, because a saved entry is painted by exactly the same tile
 * code as a card that came off the network, and a tap on either opens the same player.
 */
data class TubeEntry(
    val videoId: String,
    val title: String,
    val thumb: String,
    /** "channel · views · duration" — whatever the card carried when it was saved. */
    val meta: String,
    /** Epoch millis of the save (Watch later) or of the last watch (History). */
    val at: Long,
    /** Where the viewer stopped, so a History card resumes instead of starting over. */
    val positionMs: Long = 0L,
    /** How long this copy was when it was measured; 0 until a player ever learned. */
    val durationMs: Long = 0L,
    val alternateVideoIds: List<String> = emptyList(),
    val kidsCatalogBand: String = "",
) {
    /** 0..1 for the progress line on a card, or 0 when nothing is known yet. */
    fun fraction(): Float =
        if (durationMs > 0L && positionMs > 0L) (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
        else 0f

    fun asCard(): YtCard = YtCard(videoId, title, thumb, meta, clockFrom(durationMs), alternateVideoIds)

    /**
     * A saved copy's measured millisecond length back into the stamp shape a streamed card carries in
     * [YtCard.duration] — "4:12", or "1:02:15" past an hour; "" when nothing was ever measured, which is
     * exactly what a live answer without a stamp says too.
     */
    private fun clockFrom(ms: Long): String {
        if (ms <= 0L) return ""
        val s = ms / 1000
        return if (s >= 3600) "%d:%02d:%02d".format(s / 3600, (s / 60) % 60, s % 60)
        else "%d:%02d".format(s / 60, s % 60)
    }
}

/**
 * ScenixTube's per-profile Watch later and History, with a local copy for offline use.
 *
 * This is not YouTube's library, and the difference is measured rather than assumed. Probed from this
 * network on 2026-11-19, cookieless, with the public Innertube key, POST to `youtubei/v1/browse`:
 *
 *   - `FEhistory` → HTTP 401 on ANDROID/20.10.38 and TVHTML5/7.20250901.00.00. History is behind an
 *     account; a keyless client is not allowed to read it at all. WEB/2.20261116.00.00 answers 200 but
 *     the payload is the signed-out page, so nothing here depends on it.
 *   - `FElibrary` → HTTP 200, and that is the whole trap: ANDROID answers 5,995 bytes and TVHTML5 1,504
 *     bytes, both with zero video ids in them — an empty shell asking for sign-in. A shelf built on it
 *     would look like a bug on a Tuesday and a broken promise every other day.
 *   - The Watch later playlist id `SPAAKwuqylEeBGGx2xOrwLU` → HTTP 400 on all three clients.
 *
 * ScenixTube plays without a Google account ([YouTubeTubePlugin] never sends a session cookie), so
 * there is no account whose Watch later or History could be shown. The honest answer is ScenixTube's
 * own lists. Paired profiles share eligible entries with their Hub.
 *
 * Storage is the app's single preference file `scenix` (the same one `core/Prefs.kt` opens), as a JSON
 * array of entries, newest first, capped at [CAP]. Keys are profile-scoped so two household profiles
 * on one television keep separate lists, with the backend included because two Hubs can reuse a profile ID.
 */
object TubeLibrary {

    /**
     * The one YouTube id extractor in this app. Strict on purpose: only a bare 11-character video id, or an
     * id lifted out of a shape this app actually recognizes (youtu.be, ?v=, embed, shorts, /v/), comes back;
     * anything else yields "" so a fragment of a URL can never be handed to a player as an id. Two screens
     * and the hub used to carry their own copies of this rule with the same shape — this is now the one.
     */
    fun youtubeId(input: String): String {
        val trimmed = input.trim()
        if (trimmed.length == 11 && trimmed.matches(Regex("[A-Za-z0-9_-]+"))) return trimmed
        Regex("youtu\\.be/([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        Regex("[?&]v=([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        Regex("(?:embed|shorts|v)/([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        return ""
    }

    private const val TAG = "ScenixTube"

    /** One door into YouTube-shaped content, one preference file for its saved lists. */
    private const val PREFS_FILE = "scenix"

    private const val KEY_WATCH_LATER = "tube_watchlater"
    private const val KEY_HISTORY = "tube_history"
    private const val KEY_RECENT_SEARCHES = "tube_recent_searches"
    private const val LEGACY_BACKEND = "tube_library_v2_backend"

    /** Newest first; the oldest entry falls off past this. A 100-entry list is ~14 KB of JSON. */
    private const val CAP = 100
    private const val EDIT_CAP = 1000
    private val ui by lazy { Handler(Looper.getMainLooper()) }
    private val scheduled = mutableSetOf<String>()
    private val requests = mutableMapOf<String, MutableList<(Boolean) -> Unit>>()
    private val retryAfterRequest = mutableSetOf<String>()
    private var hubApi: BrowseApi? = null
    private data class HubCatalogue(val band: TubeProfile.Band, val ids: Set<String>, val validUntil: Long)
    private val hubCatalogues = ConcurrentHashMap<String, HubCatalogue>()

    /** Past this much of a clip the viewer really watched it, so History writes an entry. */
    const val HISTORY_MIN_WATCH_MS = 30_000L

    internal fun scopedKey(base: String, backendProfile: String): String = "${base}_v2_$backendProfile"

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)

    /** Capture the pre-upgrade backend before a viewer can pair this TV to a different one. */
    @Synchronized
    fun rememberLegacyBackend(ctx: Context) {
        val storage = prefs(ctx)
        if (storage.contains(LEGACY_BACKEND)) return
        val oldLists = storage.all.keys.any { key ->
            '|' !in key && (key.startsWith("${KEY_HISTORY}_") || key.startsWith("${KEY_WATCH_LATER}_"))
        }
        if (!oldLists) return
        val backend = Prefs(ctx).profileScope("").removeSuffix("|")
        storage.edit().putString(LEGACY_BACKEND, backend).apply()
    }

    internal fun canImportLegacy(backend: String?, scope: String, profile: String): Boolean =
        !backend.isNullOrBlank() && scope == "$backend|$profile"

    /** Import the old device-only lists once, when the active backend has confirmed the viewer. */
    @Synchronized
    private fun key(ctx: Context, base: String, profile: String): String? {
        if (profile.isBlank()) return null
        val scope = Prefs(ctx).profileScope(profile)
        if (scope == "|$profile") return null
        val storage = prefs(ctx)
        val marker = "tube_library_v2_claimed_$profile"
        if (!storage.contains(marker) && canImportLegacy(storage.getString(LEGACY_BACKEND, null), scope, profile)
            && TubeProfile.kidsOf(ctx, profile) != null) {
            val edit = storage.edit().putBoolean(marker, true)
            for (old in listOf(KEY_WATCH_LATER, KEY_HISTORY)) {
                val original = storage.getString("${old}_$profile", null)
                val current = scopedKey(old, scope)
                if (original != null && !storage.contains(current)) edit.putString(current, original)
            }
            edit.apply()
        }
        return scopedKey(base, scope)
    }

    fun history(ctx: Context, profile: String): List<TubeEntry> =
        key(ctx, KEY_HISTORY, profile)?.let { entries(ctx, profile, it) }.orEmpty()

    fun watchLater(ctx: Context, profile: String): List<TubeEntry> =
        key(ctx, KEY_WATCH_LATER, profile)?.let { entries(ctx, profile, it) }.orEmpty()

    fun recentSearches(ctx: Context, profile: String): List<String> {
        val key = key(ctx, KEY_RECENT_SEARCHES, profile) ?: return emptyList()
        val raw = prefs(ctx).getString(key, null) ?: return emptyList()
        val list = runCatching { JSONArray(raw) }.getOrNull() ?: return emptyList()
        return (0 until list.length()).mapNotNull { list.optString(it).takeIf(String::isNotBlank) }
    }

    @Synchronized
    fun rememberSearch(ctx: Context, profile: String, query: String) {
        val term = query.trim().take(LetterPad.MAX_QUERY)
        if (term.length < 2) return
        val key = key(ctx, KEY_RECENT_SEARCHES, profile) ?: return
        val next = listOf(term) + recentSearches(ctx, profile).filterNot { it.equals(term, ignoreCase = true) }
        prefs(ctx).edit().putString(key, JSONArray(next.take(8)).toString()).apply()
    }

    @Synchronized
    fun clearSearches(ctx: Context, profile: String) {
        val key = key(ctx, KEY_RECENT_SEARCHES, profile) ?: return
        prefs(ctx).edit().remove(key).apply()
    }

    /** The watchable entries for the current audience. Filtering never rewrites stored history. */
    private fun entries(ctx: Context, profile: String, key: String): List<TubeEntry> {
        val viewer = TubeProfile.context(ctx, profile)
        val catalogIds = TubeRows.kidsCatalogIds(viewer)
        val eligible = eligibleFromHub(viewer)
        return storedEntries(ctx, key).mapNotNull { visibleEntry(it, viewer.band, catalogIds, eligible) }
    }

    private fun eligibleFromHub(viewer: TubeProfile.Viewer): Set<String> =
        hubCatalogues[viewer.scope]?.takeIf { it.band == viewer.band && it.validUntil > SystemClock.elapsedRealtime() }
            ?.ids.orEmpty()

    internal fun visibleEntry(
        entry: TubeEntry,
        band: TubeProfile.Band,
        catalogIds: Set<String>,
        hubEligible: Set<String> = emptySet(),
    ): TubeEntry? {
        if (!needsKidsCatalog(band)) return entry
        if (entry.kidsCatalogBand != band.name && entry.videoId !in catalogIds && entry.videoId !in hubEligible) return null
        // The Hub vouches for its exact video ID. Only the native Kids catalogue can approve alternatives.
        return entry.copy(alternateVideoIds = entry.alternateVideoIds.filter(catalogIds::contains))
    }

    internal fun needsKidsCatalog(band: TubeProfile.Band): Boolean =
        band == TubeProfile.Band.PRESCHOOL || band == TubeProfile.Band.CHILD

    fun retainedForPlayback(ctx: Context, profile: String, item: Item): Item? {
        if (!needsKidsCatalog(TubeProfile.context(ctx, profile).band)) return item
        val entry = (history(ctx, profile) + watchLater(ctx, profile)).firstOrNull { it.videoId == item.identity }
            ?: return null
        return item.copy(tubeAlternateVideoIds = entry.alternateVideoIds)
    }

    /** The full stored list, newest first. Write paths must preserve entries hidden by the current policy. */
    private fun storedEntries(ctx: Context, key: String): List<TubeEntry> {
        val raw = prefs(ctx).getString(key, "") ?: ""
        if (raw.isBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            val out = ArrayList<TubeEntry>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id").trim()
                if (id.isEmpty()) continue
                val savedAlternates = o.optJSONArray("alts")
                val alternateIds = (0 until (savedAlternates?.length() ?: 0))
                    .mapNotNull { savedAlternates?.optString(it)?.takeIf(String::isNotBlank) }
                out.add(
                    TubeEntry(
                        videoId = id,
                        title = o.optString("t"),
                        thumb = o.optString("th"),
                        meta = o.optString("m"),
                        at = o.optLong("a"),
                        positionMs = o.optLong("p"),
                        durationMs = o.optLong("du"),
                        alternateVideoIds = TubePlayback.uploadIds(id, alternateIds).drop(1),
                        kidsCatalogBand = o.optString("kidsCatalogBand"),
                    )
                )
            }
            out
        } catch (t: Throwable) {
            Log.w(TAG, "tube-library: saved list is unreadable", t)
            emptyList()
        }
    }

    private fun encode(list: List<TubeEntry>): String {
        val arr = JSONArray()
        for (e in list.take(CAP)) {
            arr.put(JSONObject().put("id", e.videoId).put("t", e.title)
                .put("th", e.thumb).put("m", e.meta).put("a", e.at)
                .put("p", e.positionMs).put("du", e.durationMs)
                .put("alts", JSONArray(e.alternateVideoIds)).put("kidsCatalogBand", e.kidsCatalogBand))
        }
        return arr.toString()
    }

    private fun outboxKey(listKey: String): String = "${listKey}_hub_edits"

    private fun outbox(ctx: Context, listKey: String): MutableMap<String, JSONObject> {
        val raw = prefs(ctx).getString(outboxKey(listKey), null) ?: return linkedMapOf()
        val arr = runCatching { JSONArray(raw) }.getOrNull() ?: return linkedMapOf()
        val edits = linkedMapOf<String, JSONObject>()
        for (i in 0 until arr.length()) {
            val entry = arr.optJSONObject(i) ?: continue
            val id = entry.optString("identity").removePrefix("yt:")
            if (youtubeId(id) == id && id.isNotEmpty()) edits[id] = entry
        }
        return edits
    }

    private fun libraryEdit(id: String, at: Long) =
        JSONObject().put("identity", "yt:$id").put("at", at.coerceAtLeast(1L))

    private fun historyEdit(entry: TubeEntry) = libraryEdit(entry.videoId, entry.at)
        .put("positionMs", entry.positionMs).put("durationMs", entry.durationMs)

    private fun put(
        ctx: Context,
        profile: String,
        base: String,
        key: String,
        list: List<TubeEntry>,
        change: JSONObject,
    ) {
        val storage = prefs(ctx)
        val editor = storage.edit().putString(key, encode(list))
        if (!Prefs(ctx).standalone()) {
            val edits = outbox(ctx, key)
            val id = change.optString("identity").removePrefix("yt:")
            if (youtubeId(id) == id && id.isNotEmpty()) {
                if (!storage.contains(outboxKey(key))) {
                    edits.putAll(migrationEdits(ctx, key, base))
                }
                val previousAt = edits[id]?.optLong("at") ?: 0L
                if (change.optLong("at") <= previousAt) change.put("at", previousAt + 1)
                edits.remove(id)
                edits[id] = change
                editor.putString(outboxKey(key), JSONArray(edits.values.toList().takeLast(EDIT_CAP)).toString())
            }
        }
        editor.apply()
        schedule(ctx.applicationContext, profile)
    }

    private fun migrationEdits(ctx: Context, key: String, base: String): Map<String, JSONObject> =
        storedEntries(ctx, key).filter { it.videoId.isNotEmpty() && youtubeId(it.videoId) == it.videoId }
            .reversed().associate { entry ->
                entry.videoId to if (base == KEY_HISTORY) historyEdit(entry) else
                    libraryEdit(entry.videoId, entry.at).put("add", true).put("seed", true)
            }

    private fun schedule(ctx: Context, profile: String) {
        val preferences = Prefs(ctx)
        val scope = preferences.profileScope(profile)
        if (preferences.standalone() || !scheduled.add(scope)) return
        ui.postDelayed({
            synchronized(this) {
                scheduled.remove(scope)
                if (preferences.profileScope(profile) != scope) return@postDelayed
                if (scope in requests) retryAfterRequest.add(scope) else sync(ctx, profile)
            }
        }, 800L)
    }

    @Synchronized
    fun sync(ctx: Context, profile: String, changed: (Boolean) -> Unit = {}) {
        val context = ctx.applicationContext
        val preferences = Prefs(context)
        val scope = preferences.profileScope(profile)
        if (profile.isBlank() || scope == "|$profile" || preferences.standalone()
            || !preferences.fixture().isNullOrBlank() || TubeProfile.kidsOf(context, profile) == null) return
        requests[scope]?.let { it.add(changed); return }
        val origin = HubEndpoint.base(context)
        if (!origin.equals(scope.substringBeforeLast('|'), ignoreCase = true)) return
        val viewer = TubeProfile.context(context, profile)
        val savedKey = key(context, KEY_WATCH_LATER, profile) ?: return
        val historyKey = key(context, KEY_HISTORY, profile) ?: return
        val storage = prefs(context)
        val marker = storage.edit()
        fun edits(key: String, base: String): Map<String, JSONObject> {
            if (storage.contains(outboxKey(key))) return outbox(context, key)
            return migrationEdits(context, key, base).also {
                marker.putString(outboxKey(key), JSONArray(it.values.toList()).toString())
            }
        }
        val savedEdits = edits(savedKey, KEY_WATCH_LATER)
        val historyEdits = edits(historyKey, KEY_HISTORY)
        marker.apply()
        requests[scope] = mutableListOf(changed)
        val payload = JSONObject().put("profile", profile)
            .put("watchLater", JSONArray(savedEdits.values.toList()))
            .put("history", JSONArray(historyEdits.values.toList()))
        val api = hubApi ?: BrowseApi(context, preferences).also { hubApi = it }
        api.syncTubeLibrary(origin, payload) { reply ->
            val result = synchronized(this) {
                val current = preferences.profileScope(profile) == scope
                val callbacks = requests.remove(scope).orEmpty()
                val again = retryAfterRequest.remove(scope)
                val updated = if (current && reply != null && reply.optString("profile") == profile) {
                    applyHubLibrary(context, viewer, savedKey, historyKey, savedEdits, historyEdits, reply)
                } else {
                    current && hubCatalogues.remove(scope) != null
                }
                if (current && again) schedule(context, profile)
                updated to callbacks
            }
            result.second.forEach { it(result.first) }
        }
    }

    private fun applyHubLibrary(
        ctx: Context,
        viewer: TubeProfile.Viewer,
        savedKey: String,
        historyKey: String,
        savedEdits: Map<String, JSONObject>,
        historyEdits: Map<String, JSONObject>,
        reply: JSONObject,
    ): Boolean {
        val allowed = reply.optJSONArray("eligible") ?: return false
        val saved = reply.optJSONArray("watchLater") ?: return false
        val history = reply.optJSONArray("history") ?: return false
        val eligible = (0 until allowed.length()).mapNotNull { index ->
            val identity = allowed.optString(index)
            if (!identity.startsWith("yt:")) return@mapNotNull null
            val id = identity.removePrefix("yt:")
            id.takeIf { it.isNotEmpty() && youtubeId(it) == it }
        }.toSet()
        val editor = prefs(ctx).edit()
        var changed = needsKidsCatalog(viewer.band) && eligibleFromHub(viewer) != eligible
        // This approval expires independently of the durable library. An offline TV keeps the entries
        // and edits, while the native Kids catalogue remains the authority for playing them offline.
        if (needsKidsCatalog(viewer.band)) {
            hubCatalogues[viewer.scope] = HubCatalogue(viewer.band, eligible, SystemClock.elapsedRealtime() + 45_000L)
        }
        for ((key, remote, sent) in listOf(Triple(savedKey, saved, savedEdits), Triple(historyKey, history, historyEdits))) {
            val pending = outbox(ctx, key)
            for ((id, edit) in sent) {
                if (id in eligible && pending[id]?.toString() == edit.toString()) pending.remove(id)
            }
            editor.putString(outboxKey(key), JSONArray(pending.values.toList()).toString())
            val previous = storedEntries(ctx, key)
            val local = previous.associateBy(TubeEntry::videoId)
            val incoming = (0 until remote.length()).mapNotNull { index ->
                val item = remote.optJSONObject(index) ?: return@mapNotNull null
                val id = item.optString("identity").removePrefix("yt:")
                if (id !in eligible || id in pending) return@mapNotNull null
                val old = local[id]
                TubeEntry(id, item.optString("title").ifBlank { old?.title.orEmpty() },
                    item.optString("thumb").ifBlank { old?.thumb.orEmpty() },
                    item.optString("meta").ifBlank { old?.meta.orEmpty() },
                    item.optLong("at").takeIf { it > 0L } ?: old?.at ?: 0L,
                    item.optLong("positionMs"), item.optLong("durationMs", old?.durationMs ?: 0L),
                    old?.alternateVideoIds.orEmpty(), old?.kidsCatalogBand.orEmpty())
            }
            val merged = reconcile(previous, incoming, eligible, pending.keys)
            if (previous != merged) {
                editor.putString(key, encode(merged))
                changed = true
            }
        }
        editor.apply()
        return changed
    }

    internal fun reconcile(
        local: List<TubeEntry>,
        remote: List<TubeEntry>,
        eligible: Set<String>,
        pending: Set<String>,
    ): List<TubeEntry> {
        val retained = local.filter { it.videoId !in eligible || it.videoId in pending }
        val shared = remote.filter { it.videoId in eligible && it.videoId !in pending }
        return (retained + shared).distinctBy(TubeEntry::videoId)
            .sortedByDescending(TubeEntry::at).take(CAP)
    }

    fun isSaved(ctx: Context, profile: String, videoId: String): Boolean =
        key(ctx, KEY_WATCH_LATER, profile)?.let { key ->
            storedEntries(ctx, key).any { it.videoId == videoId.trim() }
        } ?: false

    /**
     * Save or un-save one card. Returns true when the card is now in Watch later, false when the press
     * took it out — so the caller can repaint the control and say which happened.
     */
    @Synchronized
    fun toggleWatchLater(ctx: Context, profile: String, card: YtCard): Boolean {
        val add = !isSaved(ctx, profile, card.videoId)
        return setWatchLater(ctx, profile, card, add) && add
    }

    /** Apply the choice shown on the menu even if an incoming sync changed the shelf meanwhile. */
    @Synchronized
    fun setWatchLater(ctx: Context, profile: String, card: YtCard, add: Boolean): Boolean {
        val id = card.videoId.trim()
        if (id.isEmpty() || youtubeId(id) != id) return false
        val key = key(ctx, KEY_WATCH_LATER, profile) ?: return false
        val current = storedEntries(ctx, key)
        if (add && current.any { it.videoId == id }) return true
        val next = if (!add) current.filter { it.videoId != id }
        else listOf(entryFor(ctx, profile, card)) + current
        put(ctx, profile, KEY_WATCH_LATER, key, next, libraryEdit(id, System.currentTimeMillis()).put("add", add))
        return true
    }

    /**
     * Write History for a clip that was actually watched. Re-watching the same video moves its entry to
     * the front instead of stacking duplicates, so the row shows what this person keeps coming back to.
     */
    @Synchronized
    fun recordWatched(ctx: Context, profile: String, card: YtCard) {
        val id = card.videoId.trim()
        if (id.isEmpty()) return
        val key = key(ctx, KEY_HISTORY, profile) ?: return
        val current = storedEntries(ctx, key)
        val confirmedBand = current.firstOrNull { it.videoId == id }?.kidsCatalogBand.orEmpty()
        val entry = entryFor(ctx, profile, card, confirmedBand)
        val next = listOf(entry) + current.filter { it.videoId != id }
        put(ctx, profile, KEY_HISTORY, key, next, historyEdit(entry))
    }

    /**
     * Remember where a clip was stopped, so the same card picks up where it left off. Only touches an
     * existing History entry; pausing something never watched is not a reason to invent one.
     */
    @Synchronized
    fun updatePosition(ctx: Context, profile: String, videoId: String, positionMs: Long, durationMs: Long) {
        val id = videoId.trim()
        if (id.isEmpty() || positionMs <= 0L) return
        val key = key(ctx, KEY_HISTORY, profile) ?: return
        val current = storedEntries(ctx, key)
        val old = current.firstOrNull { it.videoId == id } ?: return
        val duration = if (durationMs > 0L) durationMs else old.durationMs
        if (old.positionMs == positionMs && old.durationMs == duration) return
        val entry = old.copy(positionMs = positionMs, durationMs = duration,
            at = maxOf(System.currentTimeMillis(), old.at + 1))
        put(ctx, profile, KEY_HISTORY, key, current.map { if (it.videoId == id) entry else it }, historyEdit(entry))
    }

    /** Where this clip was left, or 0 when it has no History entry. */
    fun positionFor(ctx: Context, profile: String, videoId: String): TubeEntry? =
        history(ctx, profile).firstOrNull { it.videoId == videoId.trim() }

    /** The cards worth offering before everything else: half-watched, most recent first. */
    fun continueWatching(ctx: Context, profile: String, cap: Int = CAP): List<TubeEntry> =
        history(ctx, profile).filter { it.positionMs > 0L && it.fraction() < 0.97f }.take(cap)

    private fun entryFor(ctx: Context, profile: String, card: YtCard, previousBand: String = ""): TubeEntry {
        val viewer = TubeProfile.context(ctx, profile)
        val band = if (card.videoId in TubeRows.kidsCatalogIds(viewer)) viewer.band.name else previousBand
        return TubeEntry(card.videoId.trim(), card.title, card.thumb, card.meta, System.currentTimeMillis(),
            alternateVideoIds = TubePlayback.uploadIds(card.videoId, card.alternateVideoIds).drop(1),
            kidsCatalogBand = band)
    }
}

/** One subtitle track ScenixTube can offer for a clip: what YouTube named it, and where to fetch it. */
data class TubeCaptionTrack(
    val videoId: String,
    /** BCP-47 tag as YouTube labelled it, e.g. "en" or "pt-BR". */
    val code: String,
    /** Human label YouTube carried, falling back to the language tag. */
    val label: String,
    /** True for YouTube's machine transcript ("asr"), which is worth saying out loud on screen. */
    val autoGenerated: Boolean,
    /** The signed timedtext URL this answer handed over. */
    val url: String,
)

/**
 * Subtitles for a keyless clip, plus the honest limits of what a keyless clip can offer at all.
 *
 * Measured on 2026-11-19 from this network, cookieless, public Innertube key, POST `youtubei/v1/player`
 * for a clip that carries six tracks (`dQw4w9WgXcQ`):
 *
 *   - ANDROID/20.10.38 → HTTP 200, playability OK, and `captions.playerCaptionsTracklistRenderer` with
 *     six tracks (en, en-asr, de-DE, ja, pt-BR, es-419). This is the client this file asks.
 *   - TVHTML5/7.20250901.00.00 and WEB/2.20261116.00.00 → HTTP 200 but playability UNPLAYABLE ("The
 *     page needs to be reloaded"), no formats, no captions. They are useless here, so they are not asked.
 *   - The payload has NO `audioTracks` key at all on any of the three clients, which is why ScenixTube's
 *     audio-language option is shown greyed out instead of promising a list it cannot fill.
 *   - Every caption `baseUrl` answers HTTP 200 `text/xml` with `<timedtext format="3">` regardless of the
 *     `fmt=` parameter appended: srv3, json3, webvtt and vtt all returned the identical XML body. So the
 *     payload is fetched as-is and converted to WebVTT here, which is the one format media3's text
 *     decoder reads cleanly.
 */
object TubeCaptions {

    private const val TAG = "ScenixTube"
    private const val KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCil7_Y9_11ZcW8"
    private const val CLIENT_NAME = "ANDROID"
    private const val CLIENT_VERSION = "20.10.38"

    /** YouTube rotates these URLs with the player payload, so an answer is only trusted briefly. */
    private const val TTL_MS = 90_000L

    private data class Cached(val tracks: List<TubeCaptionTrack>, val at: Long)

    private val cache = ConcurrentHashMap<String, Cached>()

    /**
     * The subtitle tracks this clip offers keyless. Empty means YouTube handed this client no track at
     * all, and the player shows the subtitle option as unavailable rather than hiding it. Network work,
     * so callers run it off the UI thread like every other Innertube ask.
     */
    fun tracksFor(videoId: String): List<TubeCaptionTrack> {
        val id = videoId.trim()
        if (id.isEmpty()) return emptyList()
        cache[id]?.let { if (System.currentTimeMillis() - it.at < TTL_MS) return it.tracks }

        var tracks: List<TubeCaptionTrack> = emptyList()
        try {
            val body = JSONObject()
                .put("context", JSONObject().put("client", JSONObject()
                    .put("clientName", CLIENT_NAME)
                    .put("clientVersion", CLIENT_VERSION)
                    .put("androidSdkVersion", 30)
                    .put("hl", "en")
                    .put("gl", "US")))
                .put("videoId", id)
            val payload = post("https://www.youtube.com/youtubei/v1/player?key=" + KEY,
                body.toString(), androidSdkVersionHeaders()) ?: emptyJSONObject()
            val list = payload.optJSONObject("captions")
                ?.optJSONObject("playerCaptionsTracklistRenderer")
                ?.optJSONArray("captionTracks")
            if (list != null) {
                val out = ArrayList<TubeCaptionTrack>(list.length())
                for (i in 0 until list.length()) {
                    val o = list.optJSONObject(i) ?: continue
                    val url = o.optString("baseUrl")
                    val code = o.optString("languageCode")
                    if (url.isBlank() || code.isBlank()) continue
                    out.add(
                        TubeCaptionTrack(
                            videoId = id,
                            code = code,
                            label = captionLabel(o, code),
                            autoGenerated = o.optString("kind").equals("asr", true),
                            url = url,
                        )
                    )
                }
                tracks = out
            }
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: track list failed for $CLIENT_NAME: ${t.message}")
        }
        cache[idKey(videoId)] = Cached(tracks, System.currentTimeMillis())
        return tracks
    }

    private fun idKey(videoId: String): String = videoId.trim()

    /**
     * The caption payload as a local WebVTT file media3 can open, or null when this track cannot be
     * fetched. Written once per (video, language, signed URL); the file name carries a hash of the URL
     * so a rotated signature simply writes a new file instead of serving stale cues.
     */
    fun vttFileFor(ctx: Context, track: TubeCaptionTrack): File? {
        try {
            val dir = File(ctx.cacheDir, "tube_cc").apply { if (!exists()) mkdirs() }
            val file = File(dir, "cc_${track.videoId}_${track.code}_" +
                Integer.toHexString(track.url.hashCode()) + ".vtt")
            if (file.isFile && file.length() > 8L) return file
            val xml = fetch(track.url) ?: return null
            val vtt = timedtextToVtt(xml)
            if (vtt.isBlank()) return null
            val tmp = File(dir, file.name + ".tmp")
            tmp.writeText(vtt)
            if (!tmp.renameTo(file)) tmp.delete()
            return if (file.isFile) file else null
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: could not prepare ${track.code}: ${t.message}")
            return null
        }
    }

    private fun androidSdkVersionHeaders(): Map<String, String> = mapOf(
        "Content-Type" to "application/json",
        "User-Agent" to "com.google.android.youtube/$CLIENT_VERSION (Linux; U; Android 11) gzip",
        "Accept-Encoding" to "identity",
    )

    private fun emptyJSONObject(): JSONObject = JSONObject()

    private fun post(url: String, body: String, headers: Map<String, String>): JSONObject? {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 15_000
                doOutput = true
                instanceFollowRedirects = true
                headers.forEach { (k, v) -> setRequestProperty(k, v) }
            }
            conn.outputStream.use { it.write(body.toByteArray()) }
            if (conn.responseCode !in 200..299) return null
            return JSONObject(readBody(conn))
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: player ask failed: ${t.message}")
            return null
        } finally {
            conn?.disconnect()
        }
    }

    private fun fetch(url: String): String? {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 10_000
                readTimeout = 15_000
                setRequestProperty("User-Agent", androidSdkVersionHeaders()["User-Agent"] ?: "")
                setRequestProperty("Accept-Encoding", "identity")
            }
            if (conn.responseCode !in 200..299) return null
            return readBody(conn)
        } catch (t: Throwable) {
            Log.w(TAG, "tube-cc: caption fetch failed: ${t.message}")
            return null
        } finally {
            conn?.disconnect()
        }
    }

    private fun readBody(conn: HttpURLConnection): String =
        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { it.readText() }

    /** YouTube's own name for a track when it carried one, otherwise the language tag. */
    private fun captionLabel(track: JSONObject, code: String): String {
        val name = track.optJSONObject("name") ?: return code
        val simple = name.optString("simpleText").trim()
        if (simple.isNotBlank()) return simple
        val runs = name.optJSONArray("runs") ?: return code
        val sb = StringBuilder()
        for (i in 0 until runs.length()) sb.append(runs.optJSONObject(i)?.optString("text") ?: "")
        return sb.toString().ifBlank { code }
    }

    /**
     * srv3 timedtext → WebVTT. YouTube hands this shape out whatever `fmt` is asked for, so the parser
     * accepts both attribute spellings it has been seen using (`t`/`d` and `start`/`dur`) and keeps the
     * line breaks and character references that a naive strip would turn into garbage.
     */
    private fun timedtextToVtt(xml: String): String {
        val cues = ArrayList<Pair<Long, Long>>()
        val texts = ArrayList<String>()
        val open = Regex("""<p\s+([^>]*)>""", RegexOption.IGNORE_CASE)
        for (m in open.findAll(xml)) {
            val attrs = m.groupValues[1]
            val start = attrMs(attrs, "t") ?: attrMs(attrs, "start") ?: continue
            val dur = attrMs(attrs, "d") ?: attrMs(attrs, "dur") ?: 0L
            val end = m.range.last + 1
            val close = xml.indexOf("</p>", end, ignoreCase = true)
            if (close < 0) continue
            val text = cleanCue(xml.substring(m.range.last + 1, close))
            if (text.isBlank()) continue
            cues.add(start to (start + dur.coerceAtLeast(0L)))
            texts.add(text)
        }
        if (cues.isEmpty()) return ""
        val sb = StringBuilder("WEBVTT\n\n")
        for (i in cues.indices) {
            // A cue with no stated length must not swallow the next one.
            val start = cues[i].first
            var end = cues[i].second
            if (end <= start) end = if (i + 1 < cues.size) cues[i + 1].first else start + 2_500L
            if (end <= start) end = start + 2_500L
            sb.append(cueTime(start)).append(" --> ").append(cueTime(end)).append('\n')
            sb.append(texts[i]).append("\n\n")
        }
        return sb.toString()
    }

    private fun attrMs(attrs: String, name: String): Long? {
        val m = Regex("""\b$name="(\d+)"""").find(attrs) ?: return null
        return m.groupValues[1].toLongOrNull()
    }

    /** Cue text arrives as a fragment of XML with timing tags inside it; keep only what is spoken. */
    private fun cleanCue(raw: String): String = raw
        .replace(Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE), "\n")
        .replace(Regex("""</?[0-9a-zA-Z]+[^>]*>"""), "")
        .replace("&nbsp;", " ")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .split('\n')
        .joinToString("\n") { it.trim() }
        .trim()

    private fun cueTime(ms: Long): String {
        val total = ms.coerceAtLeast(0L)
        val h = total / 3_600_000L
        val m = (total / 60_000L) % 60L
        val s = (total / 1_000L) % 60L
        val t = total % 1_000L
        return "%02d:%02d:%02d.%03d".format(h, m, s, t)
    }
}
