package com.scenix.tv

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import com.scenix.tv.core.CleartextPolicy
import com.scenix.tv.core.HubEndpoint
import com.scenix.tv.core.Item
import com.scenix.tv.core.LibraryChanges
import com.scenix.tv.core.Prefs
import com.scenix.tv.core.TvKeypad
import com.scenix.tv.core.s
import com.scenix.tv.core.stringList
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.net.SocketTimeoutException
import java.util.Locale
import java.util.concurrent.Executors

/** One shelf the native browse surface draws. Same shape as `/app/v1/home`, parsed once. */
data class BrowseRow(
    val id: String,
    val title: String,
    val card: String,
    val items: List<Item>,
    // How many titles the shelf really holds. The home payload sends a slice; the gap is what the
    // shelf's "see all" tile opens.
    val total: Int = items.size,
)

/** Which optional add-ons this household installed: the doors the navigation is allowed to draw. */
data class FeatureCaps(val live: Boolean, val games: Boolean)

/** One person the native profile gate offers. */
data class ProfileInfo(
    val id: String,
    val name: String,
    val kids: Boolean,
    val pinSet: Boolean,
    val locked: Boolean,
    val avatar: String,
    /** The band the hub holds a Kids profile to; blank when the profile has no age. */
    val age: String = "",
    /** The profile's own language list; empty means it inherits the household's. */
    val languages: List<String> = emptyList(),
    val appearance: JSONObject? = null,
)

/** A face cached by the hub. The TV receives only the hub path, never an upstream image host. */
data class AvatarChoice(val label: String, val image: String)

/**
 * One channel on the hub's live wall, in the zap order the remote walks. `number` is the hub's stable
 * channel number (it survives a restart); `health` is what the hub's own probe last saw — `working`,
 * `dead`, `unknown`, or `blocked` when the channel's host refused this house rather than being absent.
 */
data class LiveChannel(
    val identity: String,
    val name: String,
    val group: String,
    val groups: List<String>,
    val logo: String,
    val number: Int,
    val quality: String,
    val health: String,
    val error: String,
    val now: String,
    val next: String,
    val inLineup: Boolean,
)

/** The live wall as one profile may watch it: the channels, the lineup, and why the wall is its size. */
data class LiveWall(
    val channels: List<LiveChannel>,
    /** The profile's lineup: the channels it switched on. Empty means "everything this profile may watch". */
    val only: List<String>,
    /** The lineup's order — the order the remote walks. */
    val order: List<String>,
    val hidden: List<String>,
    val groups: List<String>,
    /** Channels the lineup is holding back from this profile, stated rather than hidden. */
    val unlisted: Int,
    val playlist: String,
    val wallError: String,
    val editable: List<LiveChannel> = emptyList(),
)

/**
 * The native read path: Home, Detail, the player and the progress writes that keep Continue Watching
 * alive. The hub is still the source of truth — this only speaks the same `/app/v1` contract the web
 * page does, with the same optional Basic token, and never ranks or re-shapes a source itself.
 *
 * Three workers: a play answer can take the hub's whole play budget, a progress tick must still get
 * through, and a subtitle request may not hold either up. Callbacks are always delivered on the main
 * thread.
 */
/**
 * How many of this box's sources answered tonight. A status line that counts is a fact the viewer can
 * weigh — `sources: 9/12 · retrying` — where the word a socket threw (`timeout`) is a puzzle, and a
 * blanket "the hub is not answering" blames a hub that is doing fine.
 */
data class SourceHealth(val answering: Int, val enabled: Int, val quietMs: Long) {
    fun label(): String = when {
        enabled == 0 -> "no sources configured"
        answering == enabled -> "sources: $answering/$enabled"
        // Something is missing and it is being asked again; counted answers, in words, not a socket's
        // complaint. `quietMs` rides along in the log line for whoever walks the television with adb.
        else -> "sources: $answering/$enabled · retrying"
    }
}

class BrowseApi(private val context: Context, private val prefs: Prefs) {

    private val main = Handler(Looper.getMainLooper())
    private val pool = Executors.newFixedThreadPool(3) { r ->
        Thread(r, "scenix-browse").apply { isDaemon = true }
    }

    fun load(profileId: String, done: (rows: List<BrowseRow>?, error: String?) -> Unit) =
        load(profileId, "", done)

    /**
     * One shelf set for one page of Home. `tab` is `""` for Home itself; a caller may ask the same Home
     * answer under another label, which only chooses the key the answer is remembered under — a
     * section's own titles come from [row], remembered under `row:<id>`. The hub's own bytes for this
     * viewer are kept on the TV ([FeedMemory] below), so a page can paint what it last showed before
     * this request answers at all, and the fetch is timed with a `shelf-perf:` line so an adb walk of
     * the television says where the seconds actually went.
     */
    fun load(
        profileId: String,
        tab: String,
        done: (rows: List<BrowseRow>?, error: String?) -> Unit,
    ) {
        val started = android.os.SystemClock.elapsedRealtime()
        val key = feedKey(profileId, tab)
        request("/app/v1/home", "profile=" + enc(profileId), "GET", null, 20000) { root, _, error ->
            val ms = android.os.SystemClock.elapsedRealtime() - started
            if (key != feedKey(profileId, tab)) return@request
            val rows = root?.let { parse(it) }
            Log.i(
                TAG, "shelf-perf: home-fetch ms=$ms page=${tab.ifBlank { "home" }} rows=" +
                    (rows?.size ?: -1) + " items=" + (rows?.sumOf { it.items.size } ?: -1) +
                    " err=${error ?: "none"}"
            )
            if (root != null && rows != null && rows.any { it.items.isNotEmpty() }) {
                rememberViewerFeed(key, root)
            }
            done(rows, error)
        }
    }

    // ---- what this television last painted -----------------------------------------------------

    /** The TV's own memory of the shelf sets its screens have shown. */
    private val feed = FeedMemory(context)

    /** Only reuse a shelf offline if its backend explicitly built it with adult access disabled. */
    private fun rememberViewerFeed(key: String, body: JSONObject) {
        if (body.opt("xxxEnabled") == false) feed.remember(key, body)
    }

    /** Scope remembered shelves to the current backend. */
    private val visibilityPrefs = context.getSharedPreferences("profile-visibility", Context.MODE_PRIVATE)
    internal fun visibilityRevision(profileId: String): Long =
        visibilityPrefs.getLong(HubEndpoint.base(context) + "|" + profileId, 0L)

    private fun feedKey(profileId: String, tab: String): String =
        listOf("v2", HubEndpoint.base(context), profileId, visibilityRevision(profileId).toString(), tab).joinToString("\u0000")

    /**
     * The shelves this page had on screen last time, answered synchronously from memory — a cold run
     * says nothing rather than guessing. This is what lets Home paint in the same step it opens instead
     * of waiting on tonight's slowest add-on.
     */
    fun rememberedRows(profileId: String, tab: String = ""): List<BrowseRow> =
        feed.peek(feedKey(profileId, tab))?.let { parse(it) } ?: emptyList()

    /** How stale that memory is, in ms; -1 when this page was never painted here. */
    fun rememberedAgeMs(profileId: String, tab: String = ""): Long =
        feed.ageOf(feedKey(profileId, tab))

    /**
     * Counted source health for the status line, from the backend's own shelf report
     * (`GET /app/v1/addons/shelf`), which every backend — hub or loopback — already answers. Null when
     * the report itself did not answer; a screen then keeps whatever words it already had.
     */
    fun sourceHealth(done: (SourceHealth?) -> Unit) {
        request("/app/v1/addons/shelf", "", "GET", null, 4000) { root, _, _ ->
            val shelf = root?.optJSONArray("shelf")
            if (shelf == null) {
                done(null)
                return@request
            }
            var enabled = 0
            var answering = 0
            var quietest = 0L
            for (i in 0 until shelf.length()) {
                val o = shelf.optJSONObject(i) ?: continue
                if (!o.optBoolean("enabled", false)) continue
                enabled++
                if (s(o, "state", "") == "answering") {
                    answering++
                    continue
                }
                // How long this one has been quiet; the longest wait is what the line reports.
                quietest = maxOf(quietest, o.optLong("quietMs", 0L).coerceAtLeast(0L))
            }
            Log.i(TAG, "shelf-perf: sources answered=$answering enabled=$enabled quietMs=$quietest")
            done(SourceHealth(answering, enabled, quietest))
        }
    }


    /**
     * The optional add-ons this hub has installed. The navigation asks this before it draws a Games
     * or Live TV door: a tab for a mode the household never added is a door to an empty room. The
     * answer is per profile — a child's scope refuses the live row, and a Live tab that opens on
     * "not for this profile" is worse than no tab. A hub too old to answer returns null, and the
     * caller keeps its previous shape.
     */
    fun caps(profileId: String, done: (FeatureCaps?) -> Unit) {
        request("/app/v1/caps", "profile=" + enc(profileId), "GET", null, 8000) { root, status, _ ->
            val body = root
            done(
                if (status in 200..299 && body != null && body.has("live") && body.has("games")) {
                    FeatureCaps(body.optBoolean("live", false), body.optBoolean("games", false))
                } else null
            )
        }
    }

    /**
     * The live wall as this profile may watch it — the same list `/app/v1/row/live` builds, with the
     * channel manager's extra facts (numbers, health, now/next, the lineup itself). One source for the
     * wall and the zap ring is the point: a manager that offers channels the player cannot reach is how
     * "channel 214" becomes a key press that does nothing.
     */
    fun liveChannels(profileId: String, manage: Boolean = false, done: (wall: LiveWall?, error: String?) -> Unit) {
        val query = "profile=" + enc(profileId) + if (manage) "&manage=1" else ""
        val key = feedKey(profileId, "live")
        request("/app/v1/live/channels", query, "GET", null, 20000) { root, status, error ->
            if (root == null) { done(null, error); return@request }
            if (status == 404) { done(null, null); return@request }   // a hub too old to have this route
            if (status == 403) {
                done(null, error ?: "Live TV is not for this profile")
                return@request
            }
            if (key != feedKey(profileId, "live")) return@request
            rememberViewerFeed(key, root)
            done(wallOf(root), error)
        }
    }

    /** The live wall as this profile may watch it — from tonight's answer or from memory. */
    private fun wallOf(root: JSONObject): LiveWall {
        val lineup = root.optJSONObject("lineup")
        val status1 = root.optJSONObject("status") ?: JSONObject()
        val channels = liveChannelList(root.optJSONArray("channels"))
        return LiveWall(
            channels = channels,
            only = stringList(lineup?.optJSONArray("only")),
            order = stringList(lineup?.optJSONArray("order")),
            hidden = stringList(lineup?.optJSONArray("hidden")),
            groups = stringList(root.optJSONArray("groups")),
            unlisted = root.optInt("unlisted", 0),
            playlist = s(status1, "playlist", ""),
            wallError = s(status1, "lastError", ""),
            editable = root.optJSONArray("editable")?.let(::liveChannelList) ?: channels,
        )
    }

    private fun liveChannelList(source: JSONArray?): List<LiveChannel> {
        val channels = ArrayList<LiveChannel>()
        source?.let { arr ->
            for (i in 0 until arr.length()) {
                val c = arr.optJSONObject(i) ?: continue
                channels.add(
                    LiveChannel(
                        identity = s(c, "identity", ""),
                        name = s(c, "name", ""),
                        group = s(c, "group", ""),
                        groups = stringList(c.optJSONArray("groups")),
                        logo = s(c, "logo", ""),
                        number = c.optInt("number", 0),
                        quality = s(c, "quality", ""),
                        health = s(c, "health", "unknown"),
                        error = s(c, "error", ""),
                        now = c.optJSONObject("now")?.let { s(it, "title", "") }.orEmpty(),
                        next = c.optJSONObject("next")?.let { s(it, "title", "") }.orEmpty(),
                        inLineup = c.optBoolean("inLineup", false),
                    ),
                )
            }
        }
        return channels
    }

    /** The channel wall this TV last showed, kept so Live opens on names instead of placeholders. */
    fun rememberedWall(profileId: String): LiveWall? =
        feed.peek(feedKey(profileId, "live"))?.let { wallOf(it) }

    /** One section row (Movies, Series), as a native grid instead of a WebView browse page. */
    fun row(profileId: String, rowId: String, done: (title: String, items: List<Item>?, error: String?) -> Unit) {
        val key = feedKey(profileId, "row:$rowId")
        request("/app/v1/row/" + enc(rowId), "profile=" + enc(profileId), "GET", null, 20000) { root, _, error ->
            if (key != feedKey(profileId, "row:$rowId")) return@request
            if (root == null) { done(rowId, null, error); return@request }
            rememberViewerFeed(key, root)
            done(
                s(root, "title", rowId),
                Item.list(root.optJSONArray("items")),
                error,
            )
        }
    }

    /** The section this television last showed: its label and the titles it carried. */
    fun rememberedRow(profileId: String, rowId: String): Pair<String, List<Item>>? =
        feed.peek(feedKey(profileId, "row:$rowId"))?.let {
            s(it, "title", rowId) to Item.list(it.optJSONArray("items"))
        }

    /**
     * The Game mode shelves (`GET /app/v1/games`). A game is not a title — it carries a play address
     * and a controller flag instead of sources — so this hands the raw rows over rather than forcing
     * them through [Item].
     */
    fun games(done: (rows: JSONArray?, error: String?) -> Unit) {
        request("/app/v1/games", "", "GET", null, 12000) { root, _, error ->
            if (root != null && (root.optJSONArray("rows")?.length() ?: 0) > 0) {
                feed.remember(feedKey("", "games"), root)
            }
            done(root?.optJSONArray("rows"), error)
        }
    }

    /** The Game shelves this console last showed. */
    fun rememberedGameRows(): JSONArray? = feed.peek(feedKey("", "games"))?.optJSONArray("rows")

    /** The household settings PIN: verify it, or change the lock (the current PIN is required). */
    fun unlockSettings(pin: String, done: (ok: Boolean, error: String?) -> Unit) {
        request("/app/v1/settings/unlock", "", "POST", JSONObject().put("pin", pin), 10000) { root, status, error ->
            val ok = root?.optBoolean("ok") == true
            if (ok) {
                val session = root?.optString("adminSession", "")?.trim().orEmpty()
                if (session.isNotBlank()) {
                    prefs.setAdminSession(session, HubEndpoint.base(context),
                        root?.optLong("adminSessionExpiresAt", 0L) ?: 0L)
                } else {
                    // Unlocked/legacy hubs need no capability; do not retain one for a different lock.
                    prefs.clearAdminSession()
                }
            }
            done(ok, error ?: if (status == 403) "That PIN is not right" else null)
        }
    }

    fun saveSettingsLock(
        enabled: Boolean,
        pin: String?,
        current: String?,
        done: (root: JSONObject?, error: String?) -> Unit,
    ) {
        val body = JSONObject().put("enabled", enabled)
        if (!pin.isNullOrBlank()) body.put("pin", pin)
        if (!current.isNullOrBlank()) body.put("pinCurrent", current)
        request("/app/v1/settings/lock", "", "POST", body, 12000) { root, _, error ->
            if (root?.optBoolean("ok") == true) {
                val session = root.optString("adminSession", "").trim()
                if (session.isNotBlank()) {
                    prefs.setAdminSession(session, HubEndpoint.base(context),
                        root.optLong("adminSessionExpiresAt", 0L))
                } else {
                    prefs.clearAdminSession()
                }
            }
            done(root, error)
        }
    }

    /** Installed add-ons, with the same enable/remove/add calls the web settings uses. */
    fun addons(done: (addons: JSONArray?, error: String?) -> Unit) {
        request("/app/v1/addons", "", "GET", null, 12000) { root, _, error ->
            done(root?.optJSONArray("addons"), error)
        }
    }

    /** The Hub-owned, reviewed source directory. Older/standalone backends may answer an empty list. */
    fun reviewedAddons(done: (addons: JSONArray?, error: String?) -> Unit) {
        request("/app/v1/addon-registry", "", "GET", null, 12000) { root, _, error ->
            // `directory.entries` is the richer, manifest-derived directory contract.  Keep the
            // original `reviewed` field as a fallback so a TV can pair with an already-deployed
            // Hub without a coordinated update.  Neither shape contains a manifest URL.
            val entries = root?.optJSONObject("directory")?.optJSONArray("entries")
                ?: root?.optJSONArray("reviewed")
            done(entries, error)
        }
    }

    /**
     * The non-endorsed Community directory is Hub-owned. The native client accepts only its fixed
     * media-type vocabulary and an 80-character search term; it never receives provider addresses.
     */
    fun communityAddonDirectory(
        type: String,
        query: String,
        done: (directory: JSONObject?, error: String?) -> Unit,
    ) {
        val safeType = communityType(type)
        val safeQuery = query.trim().take(80)
        request(
            "/app/v1/community-addon-directory",
            "type=${enc(safeType)}&q=${enc(safeQuery)}",
            "GET",
            null,
            15000,
        ) { root, _, error -> done(root, error) }
    }

    /** Reads one opaque Community entry; the activity validates its non-endorsement contract. */
    fun communityAddonDetail(
        opaqueId: String,
        done: (entry: JSONObject?, error: String?) -> Unit,
    ) {
        val id = opaqueId.trim()
        if (id.isBlank()) {
            done(null, "That community source is unavailable")
            return
        }
        request("/app/v1/community-addon-directory/${enc(id)}", "", "GET", null, 15000) { root, _, error ->
            done(root, error)
        }
    }

    /** Community installation is opaque-ID-only and always carries the explicit acknowledgement. */
    fun installCommunityAddon(
        opaqueId: String,
        done: (root: JSONObject?, error: String?) -> Unit,
    ) {
        val id = opaqueId.trim()
        if (id.isBlank()) {
            done(null, "That community source is unavailable")
            return
        }
        request(
            "/app/v1/community-addon-directory/${enc(id)}/install",
            "",
            "POST",
            JSONObject().put("nonEndorsementAcknowledged", true),
            15000,
        ) { root, _, error -> done(root, error) }
    }

    fun setAddon(id: String, on: Boolean, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/addons/" + enc(id) + "/" + (if (on) "enable" else "disable"),
            "", "POST", null, 12000) { root, _, error -> done(root, error) }
    }

    fun removeAddon(id: String, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/addons/" + enc(id), "", "DELETE", null, 12000) { root, _, error -> done(root, error) }
    }

    fun addAddon(url: String, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/addons", "", "POST", JSONObject().put("url", url), 15000) { root, _, error ->
            done(root, error)
        }
    }

    /** Install only by the Hub's reviewed registry id; a TV never supplies the upstream URL. */
    fun addReviewedAddon(id: String, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/addon-registry/" + enc(id) + "/install", "", "POST", null, 15000) { root, _, error ->
            done(root, error)
        }
    }

    /**
     * Starts an opaque, expiring browser handoff for a configuration-required reviewed source.
     * The response contains only a short code and source label — never an upstream manifest or
     * configuration field/value — so the TV cannot become a place where setup secrets appear.
     */
    fun startReviewedSourceSetup(id: String, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/addon-registry/" + enc(id) + "/setup-session", "", "POST", null, 12000) { root, _, error ->
            done(root, error)
        }
    }

    /** Community setup keeps the same acknowledgement as installation before the Hub mints a code. */
    fun startCommunitySourceSetup(id: String, done: (root: JSONObject?, error: String?) -> Unit) {
        request(
            "/app/v1/community-addon-directory/" + enc(id) + "/setup-session",
            "",
            "POST",
            JSONObject().put("nonEndorsementAcknowledged", true),
            12000,
        ) { root, _, error -> done(root, error) }
    }

    /** Polls only the code's safe receipt state after the owner has finished setup on the web. */
    fun sourceSetupStatus(code: String, done: (root: JSONObject?, error: String?) -> Unit) {
        val clean = code.trim()
        if (clean.isBlank()) {
            done(null, "That setup code is unavailable")
            return
        }
        request("/app/v1/source-setups/" + enc(clean), "", "GET", null, 10000) { root, _, error ->
            done(root, error)
        }
    }

    /** The hub's settings document plus the row metadata the Home editor needs. */
    fun settings(done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/settings", "", "GET", null, 12000) { root, _, error -> done(root, error) }
    }

    /** A settings patch (the hub merges it, as the web settings writer does). */
    fun saveSettings(patch: JSONObject, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/settings", "", "PUT", patch, 12000) { root, _, error -> done(root, error) }
    }

    /**
     * The phone remote's session channel (hub/core/remote.js and core/RemoteSession.kt share this
     * contract). Registration is the only call that needs the household's hub credential; the phone
     * then proves itself with the random token alone.
     */
    fun remoteRegister(token: String, code: String, done: (root: JSONObject?, error: String?) -> Unit) {
        val body = JSONObject().put("token", token)
        if (code.isNotBlank()) body.put("code", code)
        request("/app/v1/remote/register", "", "POST", body, 10000) { root, _, error -> done(root, error) }
    }

    /** Long-poll-free event read: the TV asks after the last sequence it injected. */
    fun remoteEvents(token: String, after: Int, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/remote/events", "t=" + enc(token) + "&after=$after", "GET", null, 8000) { root, _, error ->
            done(root, error)
        }
    }

    /** End the phone session when Settings closes; it also expires on its own after 15 minutes. */
    fun remoteClose(token: String, done: (root: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/remote/close", "", "POST", JSONObject().put("token", token), 8000) { root, _, error ->
            done(root, error)
        }
    }

    /** The person's playback preferences, as the web settings page reads them. */
    fun prefs(profileId: String, done: (prefs: JSONObject?, error: String?) -> Unit) {
        request("/app/v1/prefs", "profile=" + enc(profileId), "GET", null, 12000) { root, _, error ->
            done(root?.optJSONObject("prefs"), error)
        }
    }

    /** `POST /app/v1/prefs` merges the patch into the profile and answers the resolved prefs. */
    fun savePrefs(profileId: String, patch: JSONObject, done: (prefs: JSONObject?, error: String?) -> Unit) {
        val body = JSONObject(patch.toString()).put("profile", profileId)
        request("/app/v1/prefs", "", "POST", body, 12000) { root, _, error ->
            val saved = root?.optJSONObject("prefs")
            if (saved != null && patch.has("xxxEnabled")) {
                visibilityPrefs.edit().putLong(HubEndpoint.base(context) + "|" + profileId, visibilityRevision(profileId) + 1).apply()
                if (!saved.optBoolean("xxxEnabled")) prefs.clearRecentSearches(profileId)
                LibraryChanges.committed(libraryViewer(profileId))
            }
            done(saved, error)
        }
    }

    /** The hub's search index, hit as the letters arrive: `GET /app/v1/search?q=&profile=`. */
    fun search(profileId: String, query: String, done: (items: List<Item>?, error: String?) -> Unit) {
        request(
            "/app/v1/search",
            "q=" + enc(query) + "&profile=" + enc(profileId),
            "GET", null, 15000,
        ) { root, _, error ->
            val arr = root?.optJSONArray("items")
            if (arr == null) done(emptyList(), error) else done(Item.list(arr), null)
        }
    }

    /**
     * Name completion while typing: `GET /app/v1/search/suggest?q=&profile=`. The hub answers from
     * the tile cache it already holds, never from an add-on, so the answer lands while the finger is
     * still on the key. The list is bare, so it arrives wrapped by [request] and reads back here.
     */
    fun suggest(profileId: String, query: String, done: (List<TvKeypad.Suggestion>, String?) -> Unit) {
        request(
            "/app/v1/search/suggest",
            "q=" + enc(query) + "&profile=" + enc(profileId),
            "GET", null, 6000,
        ) { root, _, error ->
            val arr = root?.optJSONArray("items")
            val hits = ArrayList<TvKeypad.Suggestion>()
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val name = obj.optString("name")
                    if (name.isBlank()) continue
                    hits.add(TvKeypad.Suggestion(obj.optString("id"), name))
                }
            }
            done(hits, error)
        }
    }

    /** A real genre shelf: crime films, not titles whose name contains the word "crime". */
    fun genre(profileId: String, genre: String, done: (items: List<Item>?, error: String?) -> Unit) {
        request(
            "/app/v1/genre",
            "name=" + enc(genre) + "&profile=" + enc(profileId),
            "GET", null, 30000,
        ) { root, _, error ->
            val arr = root?.optJSONArray("items")
            if (arr == null) done(emptyList(), error) else done(Item.list(arr), null)
        }
    }

    /** One catalogue an installed addon publishes, opened from the Browse addons row. */
    fun addonCatalog(
        profileId: String,
        addonId: String,
        catalogId: String,
        done: (items: List<Item>?, error: String?) -> Unit,
    ) {
        request(
            "/app/v1/addon-catalog",
            "addon=" + enc(addonId) + "&catalog=" + enc(catalogId) + "&profile=" + enc(profileId),
            "GET", null, 30000,
        ) { root, _, error ->
            val arr = root?.optJSONArray("items")
            if (arr == null) done(emptyList(), error) else done(Item.list(arr), null)
        }
    }

    /** The household, for the native profile gate. PINs are checked by `unlock` below. */
    fun profiles(done: (profiles: List<ProfileInfo>?, error: String?) -> Unit) {
        request("/app/v1/profiles", "", "GET", null, 15000) { root, _, error ->
            val arr = root?.optJSONArray("profiles") ?: root?.optJSONArray("items")
            if (arr == null) {
                done(null, error ?: "The hub did not send profiles")
                return@request
            }
            val out = ArrayList<ProfileInfo>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val langs = ArrayList<String>()
                o.optJSONArray("languages")?.let { la ->
                    for (j in 0 until la.length()) {
                        val v = la.optString(j, "")
                        if (v.isNotBlank()) langs.add(v)
                    }
                }
                out.add(
                    ProfileInfo(
                        id = s(o, "id", ""),
                        name = s(o, "name", ""),
                        kids = o.optBoolean("isKids", o.optBoolean("kids", false)) ||
                            s(o, "kind", "").equals("kids", true),
                        pinSet = o.optBoolean("pinSet", o.optBoolean("hasPin", o.optBoolean("pinRequired", false))),
                        locked = o.optBoolean("locked", false),
                        avatar = s(o, "avatar", ""),
                        age = if (o.isNull("age")) "" else o.opt("age")?.toString().orEmpty(),
                        languages = langs,
                        appearance = o.optJSONObject("prefs")?.optJSONObject("appearance"),
                    )
                )
            }
            done(out, null)
        }
    }

    /** `GET /app/v1/recents` — what each person left mid-way, for the gate's resume chips (build 96 loop).
     *  One top title per profile; an absent entry simply means no chip for that face. */
    fun recents(done: (map: Map<String, JSONObject>?, error: String?) -> Unit) {
        request("/app/v1/recents", "", "GET", null, 8000) { root, _, error ->
            val arr = root?.optJSONArray("profiles")
            if (arr == null) {
                done(null, error ?: "The hub did not send recents")
                return@request
            }
            val out = HashMap<String, JSONObject>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val r = o.optJSONArray("recents")
                if (r == null || r.length() == 0) continue
                val top = r.optJSONObject(0) ?: continue
                out[s(o, "id", "")] = top
            }
            done(out, null)
        }
    }

    /** Cached character faces for the native profile editor. Empty is a valid offline answer. */
    fun avatarCharacters(seed: String, done: (choices: List<AvatarChoice>?, error: String?) -> Unit) {
        request("/app/v1/avatars/characters", "limit=24&seed=" + enc(seed), "GET", null, 15000) { root, _, error ->
            val arr = root?.optJSONArray("characters")
            if (arr == null) {
                done(null, error ?: "The hub has no cached character faces yet")
                return@request
            }
            val choices = ArrayList<AvatarChoice>()
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val image = s(item, "image", s(item, "src", ""))
                if (image.isNotBlank()) choices.add(AvatarChoice(s(item, "label", s(item, "name", "Avatar")), image))
            }
            done(choices, null)
        }
    }

    fun unlock(profileId: String, pin: String, done: (ok: Boolean, error: String?) -> Unit) {
        val scope = prefs.profileScope(profileId)
        request(
            "/app/v1/profiles/${URLEncoder.encode(profileId, "UTF-8")}/unlock",
            "",
            "POST",
            JSONObject().put("pin", pin),
            15000,
        ) { root, _, error ->
            val session = root?.optJSONObject("tubeSession")
            if (session != null && scope == prefs.profileScope(profileId)) {
                tubeProfileSession = TubeProfileSession(scope, session.optString("token"), session.optLong("expiresAt"))
            }
            done(root?.optBoolean("ok") == true, error)
        }
    }

    fun tubeAccount(
        profile: String,
        action: String = "",
        poll: String? = null,
        done: (JSONObject?, Int, String?) -> Unit,
    ) {
        val path = TUBE_ACCOUNT + action
        val read = action.isEmpty() || action == "/subscriptions"
        val body = if (read) null else JSONObject().put("profile", profile).apply {
            if (poll != null) put("poll", poll)
        }
        request(path, "profile=" + enc(profile), if (read) "GET" else "POST", body, 24000, done = done)
    }

    /**
     * Create, change or remove a person. The status is handed over with the body because a refusal is
     * not one thing: a locked profile answers 403 with `locked`, an act that belongs to an adult answers
     * 403 with `gate: 'profiles'`, and only the body says which. The caller asks for the PIN the hub
     * named, then retries the same call with `pinCurrent`.
     */
    fun createProfile(body: JSONObject, done: (root: JSONObject?, status: Int, error: String?) -> Unit) =
        request("/app/v1/profiles", "", "POST", body, 15000) { root, status, error ->
            done(root, status, error)
        }

    /** `PUT /app/v1/profiles/<id>` — the hub answers PUT and PATCH with the same handler. */
    fun updateProfile(
        profileId: String,
        body: JSONObject,
        done: (root: JSONObject?, status: Int, error: String?) -> Unit,
    ) = request("/app/v1/profiles/" + enc(profileId), "", "PUT", body, 15000) { root, status, error ->
        done(root, status, error)
    }

    /** A DELETE may carry the body that proves the profile's PIN; no body means an unlocked profile. */
    fun deleteProfile(
        profileId: String,
        body: JSONObject,
        done: (root: JSONObject?, status: Int, error: String?) -> Unit,
    ) = request("/app/v1/profiles/" + enc(profileId), "", "DELETE", body, 15000) { root, status, error ->
        done(root, status, error)
    }

    fun absolute(path: String): String {
        if (path.isBlank() || path.startsWith("http://") || path.startsWith("https://")) return path
        return HubEndpoint.base(context) + (if (path.startsWith("/")) path else "/$path")
    }

    fun meta(identity: String, profileId: String, done: (item: JSONObject?, error: String?) -> Unit) {
        val path = "/app/v1/meta/" + enc(identity)
        // A cold hub resolving an eight-season series through its addons can sit well past the old
        // 20 s; a timeout there strands the player's Episodes menu on an empty list. A 404 is also
        // often a one-round-trip miss rather than a missing title: the row the person just tapped
        // came from a catalogue the hub may still be resolving. One quiet retry turns "not found"
        // into the detail page they asked for.
        fun attempt(tries: Int) {
            request(path, "profile=" + enc(profileId), "GET", null, 45000) { root, status, error ->
                val item = root?.optJSONObject("item") ?: root
                val missing = status == 404 || root?.optString("error") == "not found"
                // The hub now distinguishes "the addons said nothing" (404) from "an addon is still
                // answering" (503 warming, with its own retryAfterMs). Both deserve a quiet retry:
                // the answer is in transit, and the second ask lands in a warm cache.
                val warming = status == 503 &&
                    (root?.opt("warming") != null || root?.optString("error") == "warming")
                if ((missing || warming) && tries < 2) {
                    val wait = if (warming)
                        root?.optLong("retryAfterMs")?.takeIf { it in 300..5000 } ?: 1200L else 700L
                    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
                        { attempt(tries + 1) }, wait,
                    )
                    return@request
                }
                // A kids profile tapping an adult title gets a real answer — "the rules of this
                // profile say no" — and deserves those words, not a status code. The hub now names
                // the rule and the evidence, so the screen can say which setting did it.
                if (status == 403 && (root?.opt("droppedByRule") != null || root?.has("tier") == true)) {
                    val why = root.optString("detail").takeIf { it.isNotBlank() }
                        ?: "this profile can't watch this title"
                    done(null, why)
                    return@request
                }
                done(item, error)
            }
        }
        attempt(0)
    }

    /**
     * `POST /app/v1/play`. The reply body is handed over even on a non-2xx answer: a `503 warming`
     * carries `retryAfterMs`, `alternatives` and the hub's own words, and that is the difference
     * between "still preparing" and an error card. `error` here means only that no JSON came back.
     */
    fun play(body: JSONObject, done: (answer: JSONObject?, status: Int, error: String?) -> Unit) =
        request("/app/v1/play", "", "POST", body, 40000) { root, status, error ->
            done(root, status, error)
        }

    /** `POST /app/v1/switch` — the same question again, with the copies already tried excluded. */
    fun switchSource(body: JSONObject, done: (answer: JSONObject?, status: Int, error: String?) -> Unit) =
        request("/app/v1/switch", "", "POST", body, 40000) { root, status, error ->
            done(root, status, error)
        }

    /**
     * `GET /app/v1/subs/<identity>?profile=&lang=`. Optional: a subtitle list that arrives late is
     * still usable, a hub without subtitle addons answers an empty list, and neither delays playback.
     */
    fun subs(
        identity: String,
        profileId: String,
        langs: String,
        done: (subs: JSONArray?, error: String?) -> Unit,
    ) {
        val query = ArrayList<String>()
        if (profileId.isNotBlank()) query.add("profile=" + enc(profileId))
        if (langs.isNotBlank()) query.add("lang=" + enc(langs))
        request("/app/v1/subs/" + enc(identity), query.joinToString("&"), "GET", null, 12000) { root, _, error ->
            done(root?.optJSONArray("subs"), error)
        }
    }

    internal fun libraryViewer(profileId: String) =
        LibraryChanges.Viewer(HubEndpoint.base(context), profileId.ifBlank { "default" })

    internal fun syncTubeLibrary(
        origin: String,
        body: JSONObject,
        done: (JSONObject?) -> Unit,
    ) = request("/app/v1/tube/library", "", "POST", body, 15000, origin to prefs.hubToken()) { root, status, _ ->
        done(root?.takeIf { status in 200..299 })
    }

    /** `POST /app/v1/progress`. Losing one tick must never disturb the picture. */
    fun progress(body: JSONObject, done: (answer: JSONObject?, error: String?) -> Unit = { _, _ -> }) {
        val viewer = libraryViewer(body.optString("profile"))
        request("/app/v1/progress", "", "POST", body, 10000) { root, _, error ->
            if (error == null && root?.optBoolean("ok") == true &&
                body.optLong("positionMs") > 0L
            ) {
                LibraryChanges.committed(viewer)
            }
            done(root, error)
        }
    }

    /**
     * `GET /app/v1/progress` — the playhead the hub already holds for one identity on one profile.
     * A screen that opens a title without carrying a position asks here once, so a resume a list
     * forgot still picks up where the household left it. Short timeout by design: the answer is a
     * courtesy, and a slow hub must never hold a play hostage.
     */
    fun fetchProgress(profileId: String, identity: String, done: (answer: JSONObject?, error: String?) -> Unit) {
        val query = "identity=" + enc(identity) +
            if (profileId.isBlank()) "" else "&profile=" + enc(profileId)
        request("/app/v1/progress", query, "GET", null, 3000) { root, _, error -> done(root, error) }
    }

    /**
     * "Remove from Continue watching": the tile leaves Home, the position stays. Pressing the title
     * again posts progress and the row re-arms by itself (hub core/store.js).
     */
    fun dismiss(profileId: String, identity: String, done: (ok: Boolean) -> Unit = { }) {
        val viewer = libraryViewer(profileId)
        request("/app/v1/progress/dismiss", "", "POST",
            JSONObject().put("profile", profileId).put("identity", identity), 6000) { root, _, error ->
            val dismissed = error == null && root?.optBoolean("dismissed") == true
            if (dismissed) LibraryChanges.committed(viewer)
            done(dismissed)
        }
    }

    /** "Start over": the hub rewinds its record to never-started. Run BEFORE seeking to 0. */
    fun resetProgress(profileId: String, identity: String, done: (ok: Boolean) -> Unit = { }) =
        request("/app/v1/progress/reset", "", "POST",
            JSONObject().put("profile", profileId).put("identity", identity), 6000) { root, _, _ ->
            done(root?.optBoolean("ok", false) ?: false)
        }

    /**
     * My List, on the hub: one shelf for every screen in the house. GET answers the whole array so
     * the app can cache it per profile; POST adds or removes one identity.
     */
    fun myList(profileId: String, done: (ids: List<String>?, error: String?) -> Unit) {
        val query = if (profileId.isBlank()) "" else "profile=" + enc(profileId)
        request("/app/v1/list", query, "GET", null, 6000) { root, _, error ->
            val arr = root?.optJSONArray("ids")
            val ids = ArrayList<String>()
            if (arr != null) for (i in 0 until arr.length()) ids.add(arr.optString(i))
            done(if (error == null) ids else null, error)
        }
    }

    fun setMyList(profileId: String, identity: String, add: Boolean, done: (inList: Boolean) -> Unit = { }) {
        val viewer = libraryViewer(profileId)
        request("/app/v1/list", "", "POST",
            JSONObject().put("profile", profileId).put("identity", identity).put("add", add), 6000) { root, _, error ->
            val confirmed = error == null && root?.has("inList") == true
            if (confirmed) LibraryChanges.committed(viewer)
            done(if (confirmed) root?.optBoolean("inList") ?: !add else !add)
        }
    }

    /** Like / love / dislike, per profile; `none` clears it. */
    fun react(profileId: String, identity: String, reaction: String, done: (String?) -> Unit = { }) =
        request("/app/v1/reaction", "", "POST",
            JSONObject().put("profile", profileId).put("identity", identity).put("reaction", reaction),
            6000) { root, _, _ -> done(root?.optString("reaction").orEmpty().takeIf { it.isNotBlank() }) }

    /** Mark a title (or the episode the player reports) seen, or clear the mark. */
    fun setSeen(profileId: String, identity: String, seen: Boolean, done: (Boolean) -> Unit = { }) =
        request("/app/v1/seen", "", "POST",
            JSONObject().put("profile", profileId).put("identity", identity).put("seen", seen),
            6000) { root, _, _ -> done(root?.optBoolean("seen", seen) ?: seen) }

    /**
     * `GET /app/v1/trailer/<identity>` — the hub looks the clip up on its own box and answers a
     * playable URL. The proxied form is preferred: a signed clip demands headers a bare player
     * will not replay, and the hub proxy replays them.
     */
    fun trailer(identity: String, done: (url: String?, error: String?) -> Unit) {
        request("/app/v1/trailer/" + enc(identity), "", "GET", null, 30000) { root, _, error ->
            val proxied = root?.optString("proxiedUrl", "").orEmpty()
            val direct = root?.optString("url", "").orEmpty()
            done(proxied.ifBlank { direct }.takeIf { it.isNotBlank() }, error)
        }
    }

    private fun request(
        path: String,
        query: String,
        method: String,
        body: JSONObject?,
        timeoutMs: Int,
        pairedHub: Pair<String, String>? = null,
        done: (JSONObject?, Int, String?) -> Unit,
    ) {
        // A pause, explicit rewind, and the next resume read must reach the hub in that order.
        val executor = if (path == "/app/v1/progress" || path.startsWith("/app/v1/progress/")) progressRequests else pool
        executor.execute {
            var root: JSONObject? = null
            var status = 0
            var error: String? = null
            try {
                val base = pairedHub?.first ?: HubEndpoint.base(context)
                val url = "$base$path" + (if (query.isBlank()) "" else "?$query")
                // The hub client only ever speaks plain HTTP to a machine in this house — its own
                // loopback or a LAN hub. A cleartext address outside them is either a mistyped hub
                // or someone impersonating one, and the shelves it would hand back are the
                // household's data, so it is refused before a connection exists (core/CleartextPolicy).
                if (!CleartextPolicy.allowsCleartext(url)) {
                    Log.w(TAG, "native $path refused: cleartext to a host outside the house")
                    main.post { done(null, 0, "the hub address ${CleartextPolicy.refusal(URL(url).host)} is not allowed") }
                    return@execute
                }
                val conn = URL(url).openConnection() as HttpURLConnection
                try {
                    if (pairedHub != null || path.startsWith(TUBE_ACCOUNT) || path.endsWith("/unlock")) {
                        conn.instanceFollowRedirects = false
                    }
                    conn.connectTimeout = 10000
                    conn.readTimeout = timeoutMs
                    conn.requestMethod = method
                    conn.setRequestProperty("Accept", "application/json")
                    if (method == "GET" && (path == "/app/v1/home" || path.startsWith("/app/v1/row/"))) {
                        conn.setRequestProperty("Accept-Language", Locale.getDefault().toLanguageTag())
                    }
                    val token = pairedHub?.second ?: prefs.hubToken()
                    if (token.isNotBlank()) {
                        val basic = Base64.encodeToString("scenix:$token".toByteArray(), Base64.NO_WRAP)
                        conn.setRequestProperty("Authorization", "Basic $basic")
                    }
                    val adminSession = prefs.adminSessionFor(base)
                    if (adminSession.isNotBlank()) {
                        conn.setRequestProperty("X-Scenix-Admin-Session", adminSession)
                    }
                    if (path == TUBE_ACCOUNT || path.startsWith(TUBE_ACCOUNT + "/")) {
                        val profile = URLDecoder.decode(query.removePrefix("profile="), "UTF-8")
                        val session = tubeProfileSession
                        if (session != null && session.scope == prefs.profileScope(profile) &&
                            session.expiresAt > System.currentTimeMillis()) {
                            conn.setRequestProperty("X-Scenix-Tube-Session", session.token)
                        }
                    }
                    if (body != null) {
                        conn.doOutput = true
                        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                        conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                    }
                    status = conn.responseCode
                    val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                    val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
                    if (text.isNotBlank()) {
                        root = try {
                            JSONObject(text)
                        } catch (t: Throwable) {
                            // A bare-array answer — the name-completion endpoint answers exactly one —
                            // is wrapped so every caller keeps a single object shape; the array reads
                            // back through the same `items` key the search endpoint uses.
                            val wrapped = try {
                                val holder = JSONObject()
                                holder.put("items", JSONArray(text))
                                holder
                            } catch (t2: Throwable) {
                                null
                            }
                            if (wrapped == null) Log.w(TAG, "native $path answered non-JSON", t)
                            wrapped
                        }
                    }
                    if (status !in 200..299) {
                        // The backend's own word is often one technical token — `timeout` is what an
                        // add-on host that sat on a request turns into. It goes to logcat as said; the
                        // screen gets a sentence. Anything with real words in it ("wrong PIN", "too many
                        // attempts") passes through untouched, because callers compare against those.
                        error = honestHubWord(root?.optString("error", "").orEmpty())
                            .takeIf { it.isNotBlank() } ?: "The hub answered $status"
                        // A short-lived settings capability is only useful while the server accepts
                        // it. Drop an expired/revoked proof immediately so the next protected visit
                        // reopens the PIN gate instead of repeatedly sending a known-bad token.
                        if (status == 403 && root?.optBoolean("sessionRequired", false) == true) {
                            prefs.clearAdminSession()
                        }
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (t: Throwable) {
                // The technical word stays here, where it belongs. `SocketTimeoutException("timeout")`
                // used to travel straight onto the middle of Home, which is the "timeout" the owner kept
                // asking about.
                Log.w(TAG, "native request $path failed: ${t.javaClass.simpleName}: ${t.message}", t)
                error = honestTransport(t)
            }
            main.post { done(root, status, error) }
        }
    }

    private fun parse(root: JSONObject): List<BrowseRow> {
        val arr = root.optJSONArray("rows") ?: return emptyList()
        val out = ArrayList<BrowseRow>()
        for (i in 0 until arr.length()) {
            val r = arr.optJSONObject(i) ?: continue
            val itemsArr = r.optJSONArray("items") ?: continue
            val items = ArrayList<Item>()
            for (j in 0 until itemsArr.length()) {
                val o = itemsArr.optJSONObject(j) ?: continue
                val item = Item.from(o)
                if (item.identity.isNotBlank()) items.add(item)
            }
            if (items.isEmpty()) continue
            out.add(
                BrowseRow(
                    id = s(r, "id", ""),
                    title = s(r, "title", ""),
                    card = s(r, "card", "poster"),
                    items = items,
                    total = r.optInt("total", items.size),
                )
            )
        }
        return out
    }

    private data class TubeProfileSession(val scope: String, val token: String, val expiresAt: Long)

    private companion object {
        private val progressRequests = Executors.newSingleThreadExecutor { r ->
            Thread(r, "scenix-progress").apply { isDaemon = true }
        }
        private const val TUBE_ACCOUNT = "/app/v1/tube/account"
        @Volatile private var tubeProfileSession: TubeProfileSession? = null
        const val TAG = "ScenixBrowse"

        /** A path segment that survives a title identity and never doubles a slash. */
        fun enc(value: String): String =
            URLEncoder.encode(value, "UTF-8").replace("+", "%20")

        fun communityType(value: String): String = when (value.trim().lowercase()) {
            "movie", "series", "channel", "other" -> value.trim().lowercase()
            else -> "movie"
        }
    }
}

/**
 * A socket failure in the viewer's language. The word an exception carries — `timeout`,
 * `ECONNREFUSED`, `Connection reset` — is a diagnostic for logcat, and it used to reach the middle of
 * Home exactly as the socket said it (owner: "yeh 'timeout' ka kya error a raha hai"). The technical
 * string stays in the warning line beside it; the screen gets a sentence with an action implied.
 */
internal fun honestTransport(t: Throwable): String = when {
    t is SocketTimeoutException || t is java.io.InterruptedIOException ->
        "Taking longer than usual \u2014 retrying"
    t is java.net.UnknownHostException -> "The hub's address could not be found \u2014 retrying"
    t is java.net.ConnectException -> "Nothing is answering at the hub \u2014 retrying"
    t is javax.net.ssl.SSLException -> "The secure connection to the hub failed \u2014 retrying"
    else -> "The hub is not answering \u2014 retrying"
}

/**
 * A backend's one-word status is a socket failure wearing a body. Standalone and hub both say
 * `timeout` when an add-on host sat on a request; the viewer reads that as a broken app. Any message
 * with real words in it is passed through untouched, because it was written for them.
 */
internal fun honestHubWord(raw: String): String {
    val w = raw.trim().lowercase(Locale.US)
    if (w.length > 24) return raw
    return when (w) {
        "", "timeout", "timed out", "etimedout", "engine timeout", "upstream timeout" ->
            if (w.isEmpty()) "" else "A source took too long to answer \u2014 retrying"
        "unreachable", "econnrefused", "econnreset", "enotfound", "eai_again", "ehostunreach",
        "socket hang up", "network", "offline" ->
            "A source could not be reached \u2014 retrying"
        else -> raw
    }
}

/**
 * The television's own memory of what its screens last showed, one file per page key under
 * `filesDir/scenix/feed`. It holds the backend's answer — hub or loopback — exactly as it arrived, so a
 * page can be painted from bytes this box already trusts rather than from an invention, and it survives
 * a restart, which is why returning Home after the player or a cold start no longer costs the seconds of
 * tonight's slowest add-on.
 *
 * Reading is synchronous and answered from memory after the first look at a key; writing is not: a page
 * that just painted hands its body to one daemon writer thread, because a repaint must never wait on
 * flash. A cold install has nothing here, which is what the placeholder rails are for.
 */
private class FeedMemory(appContext: Context) {

    private val dir = File(File(appContext.filesDir, "scenix"), "feed").apply { mkdirs() }

    /** Parsed bodies held between asks, plus which keys have already been looked for on disk. */
    private val hits = HashMap<String, Pair<Long, JSONObject>>()
    private val consulted = HashSet<String>()

    private val writer = Executors.newSingleThreadExecutor { r ->
        Thread(r, "scenix-feed").apply { isDaemon = true }
    }

    /** The remembered body for a page, or null when this television never showed one. */
    @Synchronized
    fun peek(key: String): JSONObject? {
        hits[key]?.let { return it.second }
        if (consulted.contains(key)) return null
        consulted.add(key)
        val f = fileFor(key)
        if (!f.isFile) return null
        return try {
            val wrapper = JSONObject(f.readText(Charsets.UTF_8))
            val body = wrapper.optJSONObject("body") ?: return null
            hits[key] = (wrapper.optLong("at", 0L) to body)
            body
        } catch (t: Throwable) {
            // A half-written file from a TV that lost power mid-save is not worth keeping.
            f.delete()
            null
        }
    }

    /** How old that memory is in ms; -1 when there is none. */
    @Synchronized
    fun ageOf(key: String): Long = hits[key]?.first?.let { System.currentTimeMillis() - it } ?: -1L

    /** Keep a page's body. The write happens off the calling thread, after this returns. */
    fun remember(key: String, body: JSONObject) {
        val at = System.currentTimeMillis()
        synchronized(this) { hits[key] = (at to body) }
        val text = try {
            JSONObject().put("key", key).put("at", at).put("body", body).toString()
        } catch (t: Throwable) {
            return
        }
        try {
            writer.execute {
                try {
                    dir.mkdirs()
                    val target = fileFor(key)
                    val tmp = File(dir, nameFor(key) + ".tmp")
                    tmp.writeText(text, Charsets.UTF_8)
                    if (!tmp.renameTo(target)) {
                        target.delete()
                        tmp.renameTo(target)
                    }
                    trim()
                } catch (t: Throwable) {
                    Log.w(TAG, "feed memory write failed", t)
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "feed memory writer rejected", t)
        }
    }

    /** A few dozen pages of shelf sets is more than any household browses; the coldest go first. */
    @Synchronized
    private fun trim() {
        val files = dir.listFiles()?.filter { it.isFile && it.name.endsWith(".json") } ?: return
        var bytes = totalBytes(files)
        if (files.size <= MAX_FILES && bytes <= MAX_BYTES) return
        for (f in files.sortedBy { it.lastModified() }) {
            if (files.size <= MAX_FILES && bytes <= MAX_BYTES) break
            bytes -= f.length()
            f.delete()
        }
        // Anything this thread dropped from disk must be allowed to report a miss again.
        consultDiskAgainAfterTrim()
    }

    /** After a trim, a key whose file was dropped must be allowed to report a miss again. */
    private fun consultDiskAgainAfterTrim() {
        val present = dir.list()?.toSet() ?: emptySet()
        val dead = ArrayList<String>()
        for (key in hits.keys.toList()) if (!present.contains(nameFor(key) + ".json")) dead.add(key)
        for (key in dead) hits.remove(key)
        consulted.clear()
    }

    private fun totalBytes(files: List<File>): Long = files.sumOf { it.length() }

    private fun nameFor(key: String): String = try {
        java.security.MessageDigest.getInstance("SHA-1")
            .digest(key.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    } catch (t: Throwable) {
        Integer.toHexString(key.hashCode())
    }

    private fun fileFor(key: String): File = File(dir, nameFor(key) + ".json")

    private companion object {
        /** The tag the browse client logs under, so one logcat filter catches both halves of a load. */
        const val TAG = "ScenixBrowse"

        /** A few dozen page keys at a few hundred KB each; more than any household's Home needs. */
        const val MAX_FILES = 48
        const val MAX_BYTES = 24L * 1024L * 1024L
    }
}
