package com.scenix.tv.core

import android.content.Context
import android.util.Base64
import android.util.Log
import com.scenix.tv.R
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec
import kotlin.math.roundToInt

/**
 * Standalone mode: this app hosts the `/app/v1` contract itself (mirroring
 * Rule 2). It answers the same JSON a hub answers, over loopback, so the page cannot tell which
 * machine it is talking to. The only thing the UI branches on is what a backend says it can do —
 * the `capabilities` list in its manifest.
 *
 * Where the content comes from: addons, over plain HTTP, in the community manifest protocol
 * (`manifest`, `catalog`, `meta`, `stream`, `subtitles`). Which addons, and how each is configured,
 * belongs to the owner — it is read from this app's own settings, never from a constant, so a build
 * ships no content source at all and an empty home is a normal first-run state rather than a bug.
 *
 * What this mode honestly does: addons, direct HTTP/HLS/DASH, a local torrent engine, an optional
 * Real-Debrid account, profiles and an M3U live wall. What it does not have is stated in
 * `capabilities` instead of broken in the UI: there is no local file browser and no server-side
 * remux/track probing; a source is playable if it is direct or the engine/provider can hand over HTTP.
 * There is no live tuner, no local files, no
 * trailer search. Anything not listed is not offered.
 *
 * Everything the addons answer is cached under `filesDir`, along with this app's own profiles,
 * progress and memory of the titles it has shown. The home path is cache-first, so a slow addon
 * costs a shorter shelf rather than a hung TV; only a detail page and a Play press wait for an
 * answer.
 */
class LocalHub private constructor(context: Context) {

    /**
     * Declared first, deliberately. Kotlin initialises in declaration order, and the [init] block far
     * below reaches this monitor through [readJson]; while the field lived at the bottom of the file
     * every construction died with "NullPointerException: Null reference used for synchronization", so
     * LocalHub never existed — the phone remote printed port 0 and standalone playback had no server.
     */
    private val lock = Any()

    private val appContext = context.applicationContext
    private val assets = appContext.assets
    private val addons = AddonClient(appContext)
    /** YouTube/Innertube stream extraction — SmartTube-style tube support as a plugin. */
    private val tube = YouTubeTubePlugin(appContext)

    /** Everything this app owns for itself: settings, profiles, what it has seen, where people stopped. */
    private val data = File(appContext.filesDir, "scenix").apply { mkdirs() }
    private val settingsFile = File(data, "settings.json")
    private val profilesFile = File(data, "profiles.json")
    private val libraryFile = File(data, "library.json")
    private val progressFile = File(data, "progress.json")
    private val listFile = File(data, "list.json")
    private val reactionFile = File(data, "reaction.json")
    private val prefStore = File(data, "profile-prefs.json")
    // A standalone browser is still a separate caller from the native Settings screen. Keep proof
    // of an administrator unlock in memory, with a short expiry, rather than treating the local
    // loopback port as proof that every write is allowed.
    private val adminSessions = HashMap<String, AdminSession>()
    private val secureRandom = SecureRandom()
    private var failedSettingsUnlocks: FailedUnlocks? = null

    private data class AdminSession(val client: String, val expiresAt: Long)
    private data class FailedUnlocks(var count: Int, var until: Long)

    // ---- the owner's settings -----------------------------------------------------------------

    /**
     * `{ addons: [...], audioLanguages: [...], subtitleLanguages: [...], adult: false }` in one file.
     * A brand-new install starts the same way a fresh hub does — with the handful of keyless, public
     * sources the product ships as defaults (metadata, subtitle search, watch links) — so the home
     * screen fills with content instead of an empty-state card. An owner who removes every addon keeps
     * an empty list: the seed applies while no source list has ever been stored, and stops applying the
     * moment one is saved — including a save of an empty list.
     */
    fun settings(): JSONObject = synchronized(lock) {
        val o = readJson(settingsFile)
        // Seeded when no source list has ever been stored — not merely when the file is missing. The first
        // settings write (a theme choice, a PIN, an adult flag) persists whatever settings() returned at
        // that moment, and keying the seed on the file's existence meant that write turned the factory
        // sources into a stored empty array forever: a panel that had never chosen a single source ended up
        // with a shelf that plays nothing. An owner who deletes every source still keeps none, because a
        // removal writes the key explicitly.
        val seededAddons = if (!o.has("addons")) JSONArray(DEFAULT_STANDALONE_ADDONS.map { JSONObject(it) }) else null
        val savedLock = o.optJSONObject("lock") ?: JSONObject()
        JSONObject()
            .put("addons", o.optJSONArray("addons") ?: seededAddons ?: JSONArray())
            .put("audioLanguages", o.optJSONArray("audioLanguages") ?: JSONArray())
            .put("subtitleLanguages", o.optJSONArray("subtitleLanguages") ?: JSONArray())
            .put("adult", o.optBoolean("adult", false))
            .put("cacheTtlHours", o.optInt("cacheTtlHours", 6))
            .put("theme", o.optString("theme", "scenix-ps5"))
            .put("debrid", o.optJSONObject("debrid") ?: defaultDebrid())
            .put("live", o.optJSONObject("live") ?: JSONObject())
            // Only the internal model sees the verifier. [publicSettings] replaces it with the
            // `enabled`/`pinSet` state that every Settings surface is allowed to display.
            .put("lock", JSONObject()
                .put("enabled", savedLock.optBoolean("enabled", false))
                .put("pinHash", savedLock.optString("pinHash").trim()))
            // The folder this TV may read, as a SAF tree URI plus the words the owner sees. Empty is
            // a normal state: there are no local files until someone picks a folder.
            .put("local", o.optJSONObject("local") ?: JSONObject())
    }

    /**
     * What a fresh standalone install has enabled, mirroring what a fresh hub seeds (addons.example.json):
     * keyless public sources only — the title catalogue and metadata, the subtitle search, the watch-link
     * service. No torrent index, no paid account, no credential, and nothing that names who built this
     * hub: the games shelf is generated by `hub/tools/build-game-addon.js` as a self-hosted catalogue, so
     * an owner installs it by URL instead of a factory panel phoning the author’s GitHub Pages on its
     * first browse.
     */
    private val DEFAULT_STANDALONE_ADDONS = listOf(
        mapOf("id" to "cinemeta", "name" to "Cinemeta",
            "url" to "https://v3-cinemeta.strem.io/manifest.json", "enabled" to true, "priority" to 40),
        // Torrentio is what makes Play actually play: metadata addons answer catalogues, but a
        // standalone TV needs a stream source the local engine can seat and stream. Without it the
        // fresh-install walk found zero copies and every press answered "nothing here is a file
        // this TV can open on its own". The host is `strem.fun`, not `strem.io`: the .io name has no
        // A record at all (the TV's resolver answers "unknown host"), so a source seeded with it can
        // never fetch a manifest and every Play press lands on zero streams.
        mapOf("id" to "torrentio", "name" to "Torrentio",
            "url" to "https://torrentio.strem.fun/manifest.json", "enabled" to true, "priority" to 41),
        mapOf("id" to "opensubtitles", "name" to "OpenSubtitles v3",
            "url" to "https://opensubtitles-v3.strem.io/manifest.json", "enabled" to true, "priority" to 42),
        mapOf("id" to "watchhub", "name" to "WatchHub",
            "url" to "https://watchhub.strem.io/manifest.json", "enabled" to true, "priority" to 43),
    )

    /**
     * Which factory list an install has already been brought up to. Bumping this number is how a new
     * release ships an added default source to televisions that stored their list before it existed,
     * and how a one-time repair of a stored source reaches them (v3: Torrentio's protocol host moved from
     * the unresolvable `torrentio.strem.io` to `torrentio.strem.fun`).
     */
    private val ADDON_SEED_VERSION = 3

    /**
     * Bring an older standalone install up to a factory list it predates.
     *
     * The seed above only applies to an install that never stored a source list, so a television that
     * saved its addons before this build shipped a stream source keeps a catalogue that plays nothing:
     * metadata answers, Play finds no copy. One additive pass appends the factory sources that are
     * missing. The stamp file makes it run once per install, which is what keeps a source the owner
     * deleted later deleted.
     */
    private fun migrateAddonSeeds() {
        // Runs inside the constructor, once per install, before any request can read the source list.
        synchronized(lock) {
            val done = try {
                File(data, "addon-seed").readText().trim().toIntOrNull() ?: 0
            } catch (t: Throwable) {
                0
            }
            if (done >= ADDON_SEED_VERSION) return
            val stored = readJson(settingsFile).optJSONArray("addons") ?: return
            val next = JSONArray(stored.toString())
            // One narrow repair rides along with the additive pass. Torrentio serves the add-on protocol
            // on `torrentio.strem.fun`; this build once seeded `torrentio.strem.io`, a name that has no
            // A record at all (the television's own resolver answers "unknown host"), so an install made
            // before that change holds a stream source that can never fetch a manifest: metadata answers,
            // Play finds no copy. Only an entry whose own host is exactly that dead name is moved; its
            // path, options and priority stay, and a source the owner pointed elsewhere is untouched.
            var moved = 0
            for (i in 0 until next.length()) {
                val entry = next.optJSONObject(i) ?: continue
                val url = entry.optString("url", "")
                val fixed = movedDeadHost(url)
                if (fixed != url) {
                    entry.put("url", fixed)
                    moved++
                }
            }
            val have = HashSet<String>()
            for (i in 0 until next.length()) have += next.optJSONObject(i)?.optString("id").orEmpty()
            val missing = DEFAULT_STANDALONE_ADDONS.filter { (it["id"] ?: "") !in have }
            missing.forEach { next.put(JSONObject(it)) }
            if (moved > 0 || missing.isNotEmpty()) {
                writeJson(
                    settingsFile,
                    JSONObject(readJson(settingsFile).toString()).put("addons", next),
                )
                Log.i(TAG, "standalone seed v$ADDON_SEED_VERSION added ${missing.size} source(s), " +
                    "moved $moved source(s) off a dead host")
            }
            try {
                File(data, "addon-seed").writeText(ADDON_SEED_VERSION.toString())
            } catch (t: Throwable) {
                Log.w(TAG, "addon seed stamp unwritable; will re-run next start", t)
            }
        }
    }

    /**
     * The one host this build knows to have moved: Torrentio's add-on protocol lives on
     * `torrentio.strem.fun`, and the `torrentio.strem.io` name seeded by earlier builds answers no
     * DNS query at all. Everything but the host is kept — a configured path such as
     * `/sizefilter=200MB-1.5GB/manifest.json`, its query, and any port — and any other host is
     * returned exactly as it came.
     */
    private fun movedDeadHost(url: String): String = try {
        val uri = java.net.URI(url.trim())
        val dead = "torrentio.strem.io"
        if ((uri.scheme?.equals("http", true) == true || uri.scheme?.equals("https", true) == true) &&
            uri.host?.equals(dead, ignoreCase = true) == true
        ) url.trim().replaceFirst(dead, "torrentio.strem.fun") else url
    } catch (t: Throwable) {
        Log.w(TAG, "seed URL kept as written (not a valid URI)", t)
        url
    }

    /** Merge what the caller sent into what is stored, so a screen that edits one field keeps the rest. */
    fun setSettings(body: JSONObject): JSONObject = synchronized(lock) {
        val merged = settings()
        // Source addresses are never a generic settings field. They enter only through addAddon(),
        // where their manifest is checked at the public-network boundary before persistence.
        for (k in arrayOf("audioLanguages", "subtitleLanguages")) {
            if (body.has(k)) merged.put(k, body.optJSONArray(k) ?: JSONArray())
        }
        if (body.has("adult")) merged.put("adult", body.optBoolean("adult", false))
        if (body.has("cacheTtlHours")) merged.put("cacheTtlHours", body.optInt("cacheTtlHours", 6))
        if (body.has("theme")) merged.put("theme", body.optString("theme", "scenix-ps5"))
        if (body.has("debrid")) {
            // A token is write-only: null removes it, a blank string keeps the stored one.
            val cur = merged.optJSONObject("debrid") ?: defaultDebrid()
            val next = body.optJSONObject("debrid") ?: JSONObject()
            val out = JSONObject(cur.toString())
            if (next.has("enabled")) out.put("enabled", next.optBoolean("enabled", false))
            if (next.has("provider")) out.put("provider", next.optString("provider", "real-debrid"))
            if (next.has("token")) {
                if (next.isNull("token")) out.put("token", "")
                else next.optString("token").takeIf { it.isNotBlank() }?.let { out.put("token", it) }
            }
            merged.put("debrid", out)
        }
        if (body.has("live")) merged.put("live", body.optJSONObject("live") ?: JSONObject())
        if (body.has("local")) {
            // A tree URI is a capability, not a preference: store it only if this app still holds the
            // grant, so a restored settings file cannot point at a folder the OS will refuse.
            val next = body.optJSONObject("local") ?: JSONObject()
            val uri = next.optString("tree").trim()
            val name = next.optString("name").trim()
            val out = JSONObject()
            if (uri.isNotBlank() && localLibrary.hasAccess(uri)) {
                out.put("tree", uri).put("name", name.ifBlank { "Local files" })
                localLibrary.refresh(uri)
            }
            merged.put("local", out)
        }
        writeJson(settingsFile, merged)
        merged
    }

    /** Whether a write needs a short-lived administrator capability at this moment. */
    fun settingsLockActive(): Boolean = synchronized(lock) {
        val saved = settings().optJSONObject("lock") ?: return@synchronized false
        saved.optBoolean("enabled", false) && saved.optString("pinHash").isNotBlank()
    }

    /** Verify a settings PIN and mint client-bound, process-memory proof for later protected writes. */
    fun unlockSettings(pin: String, headers: Map<String, String>): JSONObject = synchronized(lock) {
        val saved = settings().optJSONObject("lock") ?: JSONObject()
        val pinHash = saved.optString("pinHash").trim()
        if (pinHash.isBlank()) return@synchronized JSONObject().put("ok", true).put("pinSet", false)
        val now = System.currentTimeMillis()
        if (!settingsUnlockAllowed(now)) {
            val retry = ((failedSettingsUnlocks?.until ?: now) - now).coerceAtLeast(0L)
            return@synchronized JSONObject()
                .put("ok", false)
                .put("error", "too many attempts")
                .put("retryAfterMs", retry)
        }
        if (!pinMatches(pinHash, pin)) {
            settingsUnlockFailed(now)
            return@synchronized JSONObject().put("ok", false).put("error", "wrong PIN")
        }
        failedSettingsUnlocks = null
        val session = mintAdminSession(headers)
        JSONObject()
            .put("ok", true)
            .put("pinSet", true)
            .put("adminSession", session.first)
            .put("adminSessionExpiresAt", session.second)
    }

    /**
     * The dedicated lock route mirrors the Hub contract. The PIN verifier is never accepted by a
     * generic settings PATCH, and every PIN/lock change revokes outstanding capabilities first.
     */
    fun setSettingsLock(body: JSONObject, headers: Map<String, String>): JSONObject = synchronized(lock) {
        val current = settings().optJSONObject("lock") ?: JSONObject()
        val currentHash = current.optString("pinHash").trim()
        val currentPin = body.optString("pinCurrent", body.optString("current", "")).trim()
        if (currentHash.isNotBlank() && !hasAdminSession(headers)) {
            // This route verifies the current PIN too.  Keep its failure budget identical to the
            // dedicated unlock route so it cannot be used as an unlimited PIN oracle.
            val now = System.currentTimeMillis()
            if (!settingsUnlockAllowed(now)) {
                val retry = ((failedSettingsUnlocks?.until ?: now) - now).coerceAtLeast(0L)
                return@synchronized JSONObject()
                    .put("error", "too many attempts")
                    .put("retryAfterMs", retry)
            }
            if (!pinMatches(currentHash, currentPin)) {
                settingsUnlockFailed(now)
                return@synchronized JSONObject().put("error", "the current settings PIN is needed")
            }
            failedSettingsUnlocks = null
        }

        var nextHash = currentHash
        if (body.has("pin")) {
            if (body.isNull("pin")) {
                nextHash = ""
            } else {
                val fresh = body.optString("pin").trim()
                if (!PIN.matcher(fresh).matches()) {
                    return@synchronized JSONObject().put("error", "the PIN must be 4 to 8 digits")
                }
                nextHash = hashPin(fresh)
            }
        }
        val enabled = body.optBoolean("enabled", false)
        if (enabled && nextHash.isBlank()) {
            return@synchronized JSONObject().put("error", "set a PIN before turning the lock on")
        }

        val merged = settings()
        merged.put("lock", JSONObject().put("enabled", enabled).put("pinHash", nextHash))
        writeJson(settingsFile, merged)
        adminSessions.clear()
        failedSettingsUnlocks = null
        val session = if (enabled && nextHash.isNotBlank()) mintAdminSession(headers) else null
        JSONObject()
            .put("ok", true)
            .put("lock", JSONObject().put("enabled", enabled).put("pinSet", nextHash.isNotBlank()))
            .also { out ->
                if (session != null) {
                    out.put("adminSession", session.first)
                    out.put("adminSessionExpiresAt", session.second)
                }
            }
    }

    /** True when a locked standalone backend received the unexpired proof for this HTTP client. */
    fun hasAdminSession(headers: Map<String, String>): Boolean = synchronized(lock) {
        val token = headers[ADMIN_SESSION_HEADER].orEmpty().trim()
        if (!TOKEN.matcher(token).matches()) return@synchronized false
        val now = System.currentTimeMillis()
        pruneAdminSessions(now)
        val session = adminSessions[token] ?: return@synchronized false
        session.expiresAt > now && MessageDigest.isEqual(
            session.client.toByteArray(Charsets.UTF_8), clientKey(headers).toByteArray(Charsets.UTF_8),
        )
    }

    private fun mintAdminSession(headers: Map<String, String>): Pair<String, Long> {
        val now = System.currentTimeMillis()
        pruneAdminSessions(now)
        val bytes = ByteArray(32)
        secureRandom.nextBytes(bytes)
        val token = bytes.joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }
        val expiresAt = now + ADMIN_SESSION_TTL_MS
        adminSessions[token] = AdminSession(clientKey(headers), expiresAt)
        return token to expiresAt
    }

    private fun pruneAdminSessions(now: Long) {
        adminSessions.entries.removeIf { (_, session) -> session.expiresAt <= now }
    }

    private fun settingsUnlockAllowed(now: Long): Boolean {
        val attempts = failedSettingsUnlocks ?: return true
        if (attempts.until <= now) {
            failedSettingsUnlocks = null
            return true
        }
        return attempts.count < MAX_UNLOCK_ATTEMPTS
    }

    private fun settingsUnlockFailed(now: Long) {
        val attempts = failedSettingsUnlocks
        if (attempts == null || attempts.until <= now) {
            failedSettingsUnlocks = FailedUnlocks(1, now + UNLOCK_WINDOW_MS)
        } else {
            attempts.count++
        }
    }

    private fun clientKey(headers: Map<String, String>): String {
        val userAgent = headers["user-agent"].orEmpty().take(512)
        val authorization = headers["authorization"].orEmpty().take(2048)
        return digestHex("$userAgent\n$authorization".toByteArray(Charsets.UTF_8))
    }

    private fun hashPin(pin: String): String {
        val salt = ByteArray(PIN_SALT_BYTES)
        secureRandom.nextBytes(salt)
        val derived = derivePin(pin, salt, PIN_ITERATIONS) ?: return ""
        return "pbkdf2-sha256:$PIN_ITERATIONS:${Base64.encodeToString(salt, Base64.NO_WRAP)}:" +
            Base64.encodeToString(derived, Base64.NO_WRAP)
    }

    private fun pinMatches(stored: String, entered: String): Boolean {
        if (!PIN.matcher(entered).matches()) return false
        val parts = stored.split(':')
        if (parts.size != 4 || parts[0] != "pbkdf2-sha256") return false
        val iterations = parts[1].toIntOrNull()?.coerceIn(MIN_PIN_ITERATIONS, MAX_PIN_ITERATIONS) ?: return false
        val salt = try { Base64.decode(parts[2], Base64.NO_WRAP) } catch (t: Throwable) { Log.w(TAG, "pin check: stored salt undecodable", t); return false }
        val expected = try { Base64.decode(parts[3], Base64.NO_WRAP) } catch (t: Throwable) { Log.w(TAG, "pin check: stored hash undecodable", t); return false }
        if (salt.size != PIN_SALT_BYTES || expected.size != PIN_HASH_BYTES) return false
        val actual = derivePin(entered, salt, iterations) ?: return false
        return MessageDigest.isEqual(expected, actual)
    }

    private fun derivePin(pin: String, salt: ByteArray, iterations: Int): ByteArray? {
        val spec = PBEKeySpec(pin.toCharArray(), salt, iterations, PIN_HASH_BYTES * 8)
        return try {
            SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        } catch (t: Throwable) {
            Log.w(TAG, "PBKDF2 unavailable", t)
            null
        } finally {
            spec.clearPassword()
        }
    }

    private fun digestHex(value: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(value).joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }

    /**
     * The addons this TV has been told about. Content asks for the enabled ones; the list shown to the
     * owner includes the switched-off ones, because an addon that is off still has to be seen to be
     * turned back on.
     */
    fun addonSpecs(includeDisabled: Boolean = false): List<AddonSpec> {
        val arr = settings().optJSONArray("addons") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val url = AddonClient.canonicalManifestUrl(s(o, "manifest", s(o, "url", "")))
                ?: return@mapNotNull null
            val name = s(o, "name", "").trim()
            AddonSpec(
                id = s(o, "id", "").ifBlank { slug(url) },
                name = name.ifBlank { hostOf(url) },
                manifestUrl = url,
                enabled = o.optBoolean("enabled", true),
            )
        }.filter { it.enabled || includeDisabled }
    }

    /** Addons this app can answer for right now — an unread manifest simply contributes nothing. */
    private fun addonManifests(): List<AddonManifest> =
        addonSpecs().mapNotNull { addons.manifest(it, wait = false, ttlMs = ttlMs()) }

    private fun ttlMs(): Long = settings().optLong("cacheTtlHours", 6L).coerceIn(1L, 24L) * 3600_000L

    /**
     * The envelope a hub answers `GET /app/v1/settings` with: what is stored, what an untouched file would
     * mean, the words the language codes in it stand for, and where the values live on this box. A screen
     * needs the defaults beside the settings to tell an owner's choice from a build's silence. It
     * intentionally omits device file paths: an API response is not a debugging channel and no
     * Settings surface needs the private on-disk location to do its job.
     */
    fun settingsEnvelope(): JSONObject = JSONObject()
        .put("settings", publicSettings())
        .put("defaults", defaultSettings())
        .put("languageNames", languageNames())
        .put("themes", themeCatalog())
        .put("debrid", debridStatus())
        .put("live", liveEnvelope())

    private fun defaultDebrid(): JSONObject = JSONObject()
        .put("enabled", false).put("provider", "real-debrid").put("token", "")

    /** The settings shape a screen may see: the token is write-only and never crosses the contract. */
    private fun publicSettings(): JSONObject {
        val out = JSONObject(settings().toString())
        // Installed source addresses can contain per-source configuration. The dedicated `/addons`
        // route returns a redacted management summary, so no full settings response needs this array.
        out.remove("addons")
        val d = out.optJSONObject("debrid") ?: defaultDebrid()
        d.remove("token")
        d.put("tokenSet", ((settings().optJSONObject("debrid") ?: JSONObject()).optString("token")).isNotBlank())
        out.put("debrid", d)
        val lock = out.optJSONObject("lock") ?: JSONObject()
        // The PIN verifier is strictly server-private. The app only needs the two state bits to
        // decide whether to show a lock toggle or ask for the existing PIN.
        out.put("lock", JSONObject()
            .put("enabled", lock.optBoolean("enabled", false))
            .put("pinSet", lock.optString("pinHash").isNotBlank()))
        return out
    }

    private fun debridToken(): String {
        val d = settings().optJSONObject("debrid") ?: return ""
        if (!d.optBoolean("enabled", false)) return ""
        if (d.optString("provider", "real-debrid") != "real-debrid") return ""
        return d.optString("token").trim()
    }

    fun debridStatus(): JSONObject {
        val d = settings().optJSONObject("debrid") ?: defaultDebrid()
        val token = d.optString("token").trim()
        val enabled = d.optBoolean("enabled", false)
        val ready = enabled && d.optString("provider", "real-debrid") == "real-debrid" && token.isNotBlank()
        val note = when {
            !enabled -> "off: P2P copies use this TV's engine"
            token.isBlank() -> "enabled, but no token is stored"
            else -> "Real-Debrid is configured; magnets are tried before the local engine"
        }
        return JSONObject()
            .put("enabled", enabled)
            .put("provider", d.optString("provider", "real-debrid"))
            .put("providerLabel", "Real-Debrid")
            .put("tokenSet", token.isNotBlank())
            .put("ready", ready)
            .put("providers", JSONArray().put(JSONObject().put("id", "real-debrid").put("label", "Real-Debrid")))
            .put("note", note)
    }

    /**
     * Live settings and the owner's channel list, in the shape the web and native settings expect.
     *
     * This is the channel manager's list, not the row: every channel is here, including one the owner
     * switched off, because a channel that is off still has to be seen to be switched back on. The
     * fields are the hub's `channelList()` fields — `identity`, `enabled`, `number`, `quality`,
     * `groups` — and the native manager ignores a tile without an `identity`, which is why this used
     * to draw an empty wall.
     */
    private fun liveEnvelope(): JSONObject {
        val live = settings().optJSONObject("live") ?: JSONObject()
        val hidden = ids(live.optJSONArray("hidden")).toSet()
        val channels = channelsJson(waitForFirst = true)
        val list = JSONArray()
        for (i in 0 until channels.length()) {
            val c = channels.optJSONObject(i) ?: continue
            val identity = c.optString("identity", c.optString("id"))
            if (identity.isBlank()) continue
            val groups = jsonStrings(c.optJSONArray("groups"))
            val enabled = identity !in hidden && !liveGroupHidden(live, groups)
            val number = liveHealth.numberFor(identity)
            list.put(
                JSONObject()
                    .put("identity", identity)
                    .put("name", c.optString("name"))
                    .put("group", c.optString("group"))
                    .put("groups", JSONArray(groups))
                    .put("logo", c.optString("logo"))
                    .put("quality", c.optString("quality"))
                    .put("enabled", enabled)
                    .put("number", if (number > 0) number else JSONObject.NULL)
                    .put("health", liveHealth.healthOf(identity))
                    .put("latencyMs", liveHealth.get(identity)?.optLong("latencyMs", 0L) ?: 0L)
            )
        }
        val groups = liveGroups(channels)
        // Every group this playlist publishes, named and counted, plus which ones the family rail is
        // holding back by default and which the household has already revealed. This is the shape the
        // Settings → Live TV panel reads: one row per adult group with a reveal/hide switch that writes
        // its name into `live.groupsShown` (reveal) or removes it (hide again). Nothing is invented here
        // — a group only appears if the playlist itself published it.
        val counts = HashMap<String, Int>()
        for (i in 0 until channels.length()) {
            for (g in jsonStrings(channels.optJSONObject(i)?.optJSONArray("groups"))) {
                counts[g] = (counts[g] ?: 0) + 1
            }
        }
        val shown = ids(live.optJSONArray("groupsShown")).toSet()
        val hiddenByOwner = ids(live.optJSONArray("groupsHidden")).toSet()
        val adult = JSONArray()
        for (i in 0 until groups.length()) {
            val g = groups.optString(i)
            if (!isAdultGroupName(g)) continue
            adult.put(
                JSONObject()
                    .put("name", g)
                    .put("channels", counts[g] ?: 0)
                    .put("hidden", g !in shown && g !in hiddenByOwner)
                    .put("revealed", g in shown),
            )
        }
        return JSONObject(live.toString())
            .put("channels", list)
            .put("groups", groups)
            .put("adultGroups", adult)
            .put("health", liveHealth.status())
    }

    private fun ids(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val out = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            val v = arr.optString(i, "").trim()
            if (v.isNotBlank() && v !in out) out.add(v)
        }
        return out
    }

    /**
     * Live groups a family with children in the room should not have to filter by hand. Measured, not
     * guessed: iptv-org's own category registry (api/categories.json, 31 categories) publishes exactly
     * one adult category — `XXX`, id `xxx` — while `Adult`, `18+` and `JAV` are spellings individual
     * playlist authors use outside that registry. This household's playlist (iptv-org `countries/in.m3u`,
     * 819 rows, 38 group strings, 24 atomic groups after the `;` split) contains none of these four, so
     * default-hiding changes nothing on this box today; it is the rule that stops a different playlist
     * from putting porn in a child's rail.
     *
     * Matching is on the GROUP and never on the channel title — "Hot" and "Prime" appear in children's
     * channel names — and it compares the whole group name after collapsing punctuation, so "18+" reads
     * as `18` while "Adult Swim" collapses to `adultswim` and survives. A channel carrying an adult group
     * alongside a family one ("Adult;Comedy") is held back too: the safe reading wins.
     */
    private val adultGroupWords = setOf("xxx", "adult", "18", "jav")

    private fun isAdultGroupName(name: String): Boolean {
        val key = name.trim().lowercase().replace(Regex("[^a-z0-9]+"), "")
        return key.isNotEmpty() && key in adultGroupWords
    }

    /**
     * Whether this channel's groups keep it out of the rail: a group the owner switched off, or an adult
     * group nobody has revealed yet. The reveal is a deliberate household decision stored as
     * `live.groupsShown`, so a wrongly-categorised channel can come back without touching the playlist.
     */
    private fun liveGroupHidden(live: JSONObject, groups: Collection<String>): Boolean {
        if (groups.any { it in ids(live.optJSONArray("groupsHidden")).toSet() }) return true
        val shown = ids(live.optJSONArray("groupsShown")).toSet()
        return groups.any { isAdultGroupName(it) && it !in shown }
    }

    /** What a settings file that says nothing means: no addon, no language and no channel preselected. */
    private fun defaultSettings(): JSONObject = JSONObject()
        .put("addons", JSONArray())
        .put("audioLanguages", JSONArray())
        .put("subtitleLanguages", JSONArray())
        .put("adult", false)
        .put("cacheTtlHours", 6)
        .put("theme", "scenix-ps5")
        .put("debrid", defaultDebrid())
        .put("lock", JSONObject().put("enabled", false).put("pinHash", ""))
        .put("live", JSONObject())
        .put("local", JSONObject())

    /**
     * Words for the codes this backend actually holds. There is no table of every language baked in here —
     * which tongues a household listens in is not a fact about this app — so a screen labels exactly the
     * choices in front of it.
     */
    /** The complete registry compiled into this TV. It includes TV-only layout families. */
    private fun allThemeCatalog(): JSONArray {
        return try {
            val text = assets.open("themes.json").bufferedReader().use { it.readText() }
            JSONObject(text).optJSONArray("themes") ?: JSONArray()
        } catch (t: Throwable) {
            JSONArray().put(JSONObject().put("id", "scenix-ps5")
                .put("name", "Game").put("asset", "theme-ps5.json").put("pack", "Classic")
                .put("targets", JSONArray().put("android-tv").put("web")))
        }
    }

    /**
     * Browser-facing projection of the registry. A web page is offered only layouts it genuinely
     * ships, never a TV-specific family it would approximate with an unrelated fallback.
     */
    fun themeCatalog(): JSONArray {
        val out = JSONArray()
        val all = allThemeCatalog()
        for (i in 0 until all.length()) {
            val choice = all.optJSONObject(i) ?: continue
            val targets = choice.optJSONArray("targets") ?: continue
            var web = false
            for (j in 0 until targets.length()) if (targets.optString(j) == "web") web = true
            if (web) out.put(choice)
        }
        return out
    }

    /** Whether a value may enter the household's browser-facing setting. */
    fun supportsWebTheme(id: String): Boolean {
        val themes = themeCatalog()
        for (i in 0 until themes.length()) {
            if (themes.optJSONObject(i)?.optString("id") == id) return true
        }
        return false
    }

    /** `GET /app/v1/theme`: selected browser tokens, with an explicit effective id on fallback. */
    fun themeJson(profileId: String? = null): JSONObject {
        val themes = themeCatalog()
        val appearance = profileId?.let { readProfilePrefs(it).optJSONObject("appearance") }
        val wanted = appearance?.optString("theme").orEmpty()
            .ifBlank { settings().optString("theme", "scenix-ps5") }
        var choice: JSONObject? = null
        for (i in 0 until themes.length()) {
            val o = themes.optJSONObject(i) ?: continue
            if (o.optString("id") == wanted) { choice = o; break }
        }
        if (choice == null) {
            for (i in 0 until themes.length()) {
                val candidate = themes.optJSONObject(i) ?: continue
                if (candidate.optString("id") == "scenix-ps5") { choice = candidate; break }
            }
        }
        if (choice == null && themes.length() > 0) choice = themes.optJSONObject(0)
        val id = choice?.optString("id") ?: "scenix-ps5"
        val name = choice?.optString("name") ?: "Game"
        val asset = choice?.optString("asset")?.takeIf { it.isNotBlank() } ?: "theme-ps5.json"
        val tokens = try {
            JSONObject(assets.open(asset).bufferedReader().use { it.readText() })
        } catch (t: Throwable) {
            JSONObject()
        }
        return JSONObject()
            // `id` is retained for older callers. New callers can distinguish what was requested
            // from what this renderer actually drew.
            .put("id", id)
            .put("name", name)
            .put("requestedId", wanted)
            .put("effectiveId", id)
            .put("available", id == wanted)
            .put("reason", if (id == wanted) "" else "This theme is available on this TV only")
            .put("themes", themes)
            .put("tokens", tokens)
            .apply {
                if (!profileId.isNullOrBlank()) put("profile", profileId).put("appearance", appearance ?: JSONObject())
            }
    }

    private fun languageNames(): JSONObject {
        val codes = LinkedHashSet<String>()
        val owned = settings()
        for (k in arrayOf("audioLanguages", "subtitleLanguages")) {
            owned.optJSONArray(k)?.let { a -> for (i in 0 until a.length()) codes.add(a.optString(i)) }
        }
        for (p in profileList()) {
            p.optJSONArray("languages")?.let { a -> for (i in 0 until a.length()) codes.add(a.optString(i)) }
        }
        val out = JSONObject()
        for (c in codes.filter { it.isNotBlank() }) out.put(c, Format.langName(c))
        return out
    }

    // ---- the contract in JSON -----------------------------------------------------------------
    // [LocalServer] answers these paths directly, so the standalone page cannot drift from the
    // contract a hub serves.

    fun manifestJson(): JSONObject {
        val manifests = addonManifests()
        // The same object of facts the hub answers with, so a client UI branches once and cannot tell
        // which machine it is talking to. The keys a hub sets from machinery this TV does not have are
        // stated here as false rather than left out: an absent key reads as "unknown", and the whole
        // point is that nothing here is unknown.
        val caps = JSONObject()
            .put("gateway", true)      // a local libtorrent engine streams torrents over loopback HTTP
            // An owner-supplied M3U is a channel list this TV can tune; there is no terrestrial tuner.
            .put("live", settings().optJSONObject("live")?.optString("playlist")?.isNotBlank() == true)
            // True only while the owner's folder is still readable. A revoked grant says so rather
            // than advertising a shelf of files the OS will not open.
            .put("localFiles", localLibrary.hasAccess(localTree()))
            .put("remux", false)       // a file plays as it is, or not at all
            .put("tracks", false)      // languages are not read out of containers, only from addons
            .put("announce", false)    // a TV does not announce itself as a backend
            .put("search", true)       // one word, answered across every installed addon
            .put("subtitles", manifests.any { it.has("subtitles") })
            .put("settingsAdmin", true)// addons and languages: GET+PUT /app/v1/settings, answered here
            .put("addonAdmin", true)   // addons are added, enabled, disabled and removed over HTTP
            .put("prefsEdit", true)    // the definition of "the stream I want" is kept on this TV
            .put("profileEdit", true)  // this backend creates, changes and removes the people
            .put("cacheAdmin", true)   // what was cached from upstream can be thrown away on purpose
            .put("avatarFaces", hasFaces())  // only if this build actually carries the pictures
        if (debridStatus().optBoolean("ready")) caps.put("debrid", true)
        // No key is left out. A key that is absent reads as "the backend did not say", and the point of
        // this list is that a TV answering for itself says something about every one of them.
        val rows = JSONArray()
        for (r in declaredRows(manifests)) {
            rows.put(JSONObject().put("id", r.id).put("title", r.title).put("card", r.card).put("order", r.order))
        }
        return JSONObject()
            .put("id", "standalone")
            .put("name", appContext.getString(R.string.app_name))
            .put("version", appContext.getString(R.string.app_name) + " standalone")
            .put("theme", settings().optString("theme", "scenix-ps5"))
            .put("api", "/app/v1")
            .put("capabilities", caps)
            .put("addons", addonsJson())
            .put("rows", rows)
            .put("cards", JSONArray(listOf("poster", "hero", "continue")))
            .put("players", JSONArray(listOf("http", "hls", "dash")))
    }

    /**
     * The two optional doors, in the small shape the navigation asks for. Same facts as the
     * manifest carries: live is a playlist this TV can tune, games is an installed addon that
     * declares the games resource. A TV answering for itself draws the same bar as a hub.
     */
    fun capsJson(): JSONObject {
        val live = settings().optJSONObject("live")?.optString("playlist")?.isNotBlank() == true
        val games = addonManifests().any { it.has("games") }
        return JSONObject().put("live", live).put("games", games)
    }

    fun hasProfileId(id: String): Boolean = profileList().any { s(it, "id", "") == id }

    fun profilesJson(): JSONObject {
        ensureProfiles()
        val out = JSONArray()
        for (p in profileList()) {
            out.put(
                wireProfile(p)
                    .put("prefs", readProfilePrefs(s(p, "id", "")))
                    // The shelves this backend declares — its addons' catalogs — not the ones that happened
                    // to return something on one pass. A hub says the same thing about its own row list.
                    .put("rows", JSONArray(declaredRows(addonManifests()).map { it.id })),
            )
        }
        return JSONObject().put("profiles", out)
    }

    /**
     * A profile as it leaves this app, with the same fields a hub sends. The code itself never travels:
     * `pinSet` says one exists and `locked` says one will actually be asked for, because a flag with no code
     * behind it is a wall that checks nothing and a code with no flag is a gate that never opens. This
     * backend holds the secret, so it is the one that knows which of the two is true.
     */
    private fun wireProfile(p: JSONObject): JSONObject {
        val out = JSONObject()
        for (k in p.keys()) if (k != "pin") out.put(k, p.opt(k))
        val pinSet = s(p, "pin", "").isNotEmpty()
        return out
            .put("pinSet", pinSet)
            .put("locked", pinSet && p.optBoolean("pinRequired", false))
            .put("effectivePrefs", effectivePrefs(p))
    }

    /** What this profile really ranks with: what the viewer wrote, with the household's defaults filling the gaps. */
    private fun effectivePrefs(p: JSONObject): JSONObject {
        val mine = readProfilePrefs(s(p, "id", ""))
        val out = JSONObject()
        for (k in mine.keys()) out.put(k, mine.opt(k))
        val owned = settings()
        for (k in arrayOf("audioLanguages", "subtitleLanguages")) {
            if ((out.optJSONArray(k)?.length() ?: 0) == 0) out.put(k, owned.optJSONArray(k) ?: JSONArray())
        }
        // As on the hub, a child's profile never reports the dark-red switch on, whatever is stored.
        val kids = s(p, "kind", "").equals("kids", true) || p.optBoolean("isKids", false)
        if (kids && out.optBoolean("xxxEnabled", false)) out.put("xxxEnabled", false)
        return out
    }

    /**
     * The live wall, cache-first.
     *
     * A playlist is a network resource the size of a book, and home must not wait for it. A cached
     * list is answered immediately and refreshed behind the caller; a cold list answers empty on the
     * home path and starts one background fetch. Only a screen that has nothing else to show —
     * the settings channel manager, or a Play press for a channel — asks to wait.
     */
    fun channelsJson(waitForFirst: Boolean = false): JSONArray {
        val live = settings().optJSONObject("live") ?: JSONObject()
        val playlist = live.optString("playlist").trim()
        if (playlist.isBlank()) return JSONArray()
        val cached = synchronized(lock) {
            if (playlist != liveCacheKey) {
                // A different address is a different wall. Do not show yesterday's channels under it.
                liveCache = JSONArray()
                liveVariants.clear()
                liveNames.clear()
                liveCacheKey = playlist
                liveCacheAt = 0L
            }
            liveCache
        }
        val fresh = System.currentTimeMillis() - liveCacheAt < LIVE_TTL_MS
        if (fresh) {
            startLiveProbe()
            return cached
        }
        if (cached.length() == 0 && !waitForFirst) {
            refreshLiveAsync(playlist)
            return cached
        }
        if (cached.length() == 0) {
            val text = fetchText(playlist, 9000)
            if (!text.isNullOrBlank()) applyPlaylist(playlist, text)
        } else {
            refreshLiveAsync(playlist)
        }
        startLiveProbe()
        return synchronized(lock) { liveCache }
    }

    private fun refreshLiveAsync(playlist: String) {
        if (liveLoading) return
        liveLoading = true
        Thread({
            try {
                val text = fetchText(playlist, 9000)
                if (!text.isNullOrBlank()) {
                    applyPlaylist(playlist, text)
                    startLiveProbe()
                }
            } catch (t: Throwable) {
                Log.w(TAG, "live playlist refresh failed", t)
            } finally {
                liveLoading = false
            }
        }, "scenix-live-refresh").apply { isDaemon = true }.start()
    }

    private fun applyPlaylist(playlist: String, text: String) {
        data class Parsed(
            val identity: String, val name: String, val groups: List<String>,
            val logo: String, val url: String, val quality: String,
        )

        val live = settings().optJSONObject("live") ?: JSONObject()
        val parsed = ArrayList<Parsed>()
        val seen = HashSet<String>()
        var pending: JSONObject? = null
        for (raw in text.split("\n")) {
            val line = raw.trim()
            if (line.isEmpty()) continue
            if (line.startsWith("#EXTINF", true)) {
                pending = JSONObject()
                    .put("name", line.substringAfter(',', "").trim())
                    .put("group", attr(line, "group-title"))
                    .put("logo", attr(line, "tvg-logo"))
                continue
            }
            if (line.startsWith("#") || pending == null) continue
            var name = pending.optString("name").trim()
            var quality = ""
            // A trailing "(1080p)" is the playlist's own quality label, not part of the channel name.
            Regex("\\((\\d{3,4}p)\\)\\s*$", RegexOption.IGNORE_CASE).find(name)?.let { m ->
                quality = m.groupValues[1].lowercase()
                name = name.substring(0, m.range.first).trim()
            }
            val logo = pending.optString("logo").trim()
            val groups = pending.optString("group").split(";")
                .map { it.trim() }.filter { it.isNotBlank() }
                .ifEmpty { listOf("Live") }
            val identity = "norm:" + slugOf(name)
            val key = name.lowercase() + "|" + quality
            pending = null
            if (name.isBlank() || identity == "norm:" || !seen.add(key)) continue
            parsed.add(Parsed(identity, name, groups, logo, line, quality))
        }
        // By name, then lightest variant first: a Wi-Fi dip should land on the 480p feed, not the
        // 1080p one that stalls. qbits() keeps "1080p" numerically higher than "720p".
        parsed.sortWith(compareBy({ it.name.lowercase() }, { qbits(it.quality) }))

        val hidden = ids(live.optJSONArray("hidden")).toSet()
        val out = JSONArray()
        val variants = HashMap<String, MutableList<LiveVariant>>()
        val names = HashMap<String, String>()
        val numbered = ArrayList<String>()
        for (c in parsed) {
            val kind = if (c.url.contains(".m3u8", true)) "hls" else "http"
            variants.getOrPut(c.identity) { ArrayList() }.add(LiveVariant(c.url, c.quality, kind))
            names[c.identity] = c.name
            if (out.length() == 0 || lastIdentity(out) != c.identity) {
                out.put(
                    JSONObject()
                        .put("id", c.identity)
                        .put("identity", c.identity)
                        .put("name", c.name)
                        .put("group", c.groups.first())
                        .put("groups", JSONArray(c.groups))
                        .put("logo", c.logo)
                        .put("quality", c.quality)
                        .put("url", c.url),
                )
                if (c.identity !in hidden && !liveGroupHidden(live, c.groups)) {
                    numbered.add(c.identity)
                }
            }
        }
        synchronized(lock) {
            liveCache = out
            liveVariants.clear()
            liveVariants.putAll(variants)
            liveNames.clear()
            liveNames.putAll(names)
            liveCacheKey = playlist
            liveCacheAt = System.currentTimeMillis()
        }
        liveHealth.assignNumbers(numbered)
        saveLiveCache()
    }

    /**
     * The parsed list survives a restart. Without this, every cold start would show no live row until
     * a playlist the size of a book had been fetched again — the exact wait this cache exists to avoid.
     */
    private fun saveLiveCache() {
        try {
            val (playlist, list) = synchronized(lock) { liveCacheKey to liveCache }
            if (playlist.isBlank() || list.length() == 0) return
            val root = JSONObject().put("playlist", playlist).put("at", System.currentTimeMillis())
                .put("channels", list)
            val tmp = File(data, "live-cache.json.tmp")
            tmp.writeText(root.toString())
            if (!tmp.renameTo(liveCacheFile)) {
                liveCacheFile.writeText(tmp.readText())
                tmp.delete()
            }
        } catch (t: Throwable) {
            Log.w(TAG, "live cache write failed", t)
        }
    }

    private fun loadLiveCache() {
        try {
            if (!liveCacheFile.exists()) return
            val root = JSONObject(liveCacheFile.readText())
            val playlist = root.optString("playlist")
            val list = root.optJSONArray("channels") ?: return
            val current = settings().optJSONObject("live")?.optString("playlist")?.trim().orEmpty()
            if (playlist.isBlank() || playlist != current) return
            val variants = HashMap<String, MutableList<LiveVariant>>()
            val names = HashMap<String, String>()
            for (i in 0 until list.length()) {
                val c = list.optJSONObject(i) ?: continue
                val identity = c.optString("identity")
                if (identity.isBlank()) continue
                val url = c.optString("url")
                if (url.isBlank()) continue
                val kind = if (url.contains(".m3u8", true)) "hls" else "http"
                variants.getOrPut(identity) { ArrayList() }.add(LiveVariant(url, c.optString("quality"), kind))
                names[identity] = c.optString("name")
            }
            synchronized(lock) {
                liveCache = list
                liveVariants.clear()
                liveVariants.putAll(variants)
                liveNames.clear()
                liveNames.putAll(names)
                liveCacheKey = playlist
                // Deliberately old: the first home answers from disk and refreshes in the background.
                liveCacheAt = 0L
            }
        } catch (t: Throwable) {
            Log.w(TAG, "live cache unreadable", t)
        }
    }

    private fun lastIdentity(arr: JSONArray): String =
        (arr.optJSONObject(arr.length() - 1) ?: JSONObject()).optString("identity")

    private fun qbits(quality: String): Int =
        quality.filter { it.isDigit() }.toIntOrNull() ?: 0

    /**
     * Ask the prober to check the playlist in the background. It is rate-limited and never runs while
     * a film is playing, so this is safe to call from the home path.
     */
    private fun startLiveProbe() {
        if (liveVariants.isEmpty()) return
        val live = settings().optJSONObject("live") ?: JSONObject()
        val hidden = ids(live.optJSONArray("hidden")).toSet()
        val visible = HashSet<String>()
        for (i in 0 until liveCache.length()) {
            val c = liveCache.optJSONObject(i) ?: continue
            val identity = c.optString("identity")
            if (identity.isBlank() || identity in hidden) continue
            if (liveGroupHidden(live, jsonStrings(c.optJSONArray("groups")))) continue
            visible.add(identity)
        }
        val targets = liveVariants.asSequence()
            .filter { it.key in visible }
            // Never checked first, then the oldest evidence: repeated passes walk the whole wall
            // instead of re-checking the same head of the alphabet.
            .sortedBy { liveHealth.get(it.key)?.optLong("checkedAt", 0L) ?: 0L }
            .take(MAX_PROBE_PER_PASS)
            .map { (identity, list) ->
                LiveTarget(identity, liveNames[identity].orEmpty(), list.toList())
            }
            .toList()
        liveHealth.maybeProbe(targets)
    }

    private fun liveGroups(channels: JSONArray): JSONArray {
        val groups = LinkedHashSet<String>()
        for (i in 0 until channels.length()) {
            val c = channels.optJSONObject(i) ?: continue
            val list = c.optJSONArray("groups")
            if (list != null) {
                for (j in 0 until list.length()) {
                    val g = list.optString(j).trim()
                    if (g.isNotBlank()) groups.add(g)
                }
            } else {
                val g = c.optString("group").trim()
                if (g.isNotBlank()) groups.add(g)
            }
        }
        return JSONArray(groups.sorted().toList())
    }

    private fun attr(line: String, key: String): String {
        val m = Regex(key + "=\"([^\"]*)\"", RegexOption.IGNORE_CASE).find(line)
        if (m != null) return m.groupValues[1]
        val u = Regex(key + "=([^\\s,]+)", RegexOption.IGNORE_CASE).find(line)
        return u?.groupValues?.getOrNull(1) ?: ""
    }

    private fun fetchText(url: String, timeoutMs: Int): String? {
        var conn: java.net.HttpURLConnection? = null
        return try {
            val opened = (java.net.URL(url).openConnection() as java.net.HttpURLConnection).apply {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("User-Agent", "Scenix/standalone")
            }
            conn = opened
            if (opened.responseCode !in 200..299) null
            else opened.inputStream.bufferedReader().use { it.readText() }
        } catch (t: Throwable) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    /**
     * The live wall as §1 items: one tile per channel name, every variant as a source. The working
     * variant leads, then the lightest; a channel the prober watched fail sorts behind one that
     * answered, and one that was never checked sits between them (unknown is not dead).
     */
    private fun channelItems(waitForFirst: Boolean = false): List<Item> {
        val out = ArrayList<Item>()
        val channels = channelsJson(waitForFirst = waitForFirst)
        val live = settings().optJSONObject("live") ?: JSONObject()
        val hidden = ids(live.optJSONArray("hidden")).toSet()
        for (i in 0 until channels.length()) {
            val c = channels.optJSONObject(i) ?: continue
            val identity = c.optString("identity", c.optString("id"))
            if (identity.isBlank() || identity in hidden) continue
            val groups = jsonStrings(c.optJSONArray("groups")).ifEmpty {
                listOf(c.optString("group", "Live")).filter { it.isNotBlank() }
            }
            if (liveGroupHidden(live, groups)) continue
            val name = c.optString("name", "Channel")
            val variants = liveVariants[identity].orEmpty()
            val working = liveHealth.workingUrl(identity)
            val ordered = variants.sortedWith(compareBy(
                { if (working != null && it.url == working) 0 else 1 },
                { qbits(it.quality) },
            ))
            val sources = ordered.mapIndexed { index, v ->
                Source(
                    provider = "live",
                    label = liveLabel(v, index, ordered.size),
                    kind = v.kind,
                    quality = v.quality,
                    mode = "direct",
                    score = if (working != null && v.url == working) 10.0 else 0.0,
                    why = listOfNotNull(
                        "live channel",
                        v.quality.takeIf { it.isNotBlank() },
                        liveHealth.healthOf(identity).takeIf { it == "working" }?.let { "this feed answered" },
                    ),
                )
            }
            val best = ordered.maxByOrNull { qbits(it.quality) }?.quality.orEmpty()
            val h = liveHealth.get(identity)
            out.add(Item(
                identity = identity,
                type = "channel",
                title = name,
                poster = c.optString("logo").takeIf { it.isNotBlank() },
                genres = groups,
                live = Live(
                    now = groups.firstOrNull().orEmpty(),
                    quality = best,
                    number = liveHealth.numberFor(identity),
                    health = liveHealth.healthOf(identity),
                    checkedAt = h?.optLong("checkedAt", 0L) ?: 0L,
                    latencyMs = h?.optLong("latencyMs", 0L) ?: 0L,
                    error = h?.optString("error").orEmpty(),
                ),
                sources = sources,
            ))
        }
        out.sortWith(compareBy({ liveHealth.rank(it.identity) }, { it.live?.number ?: Int.MAX_VALUE }, { it.title.lowercase() }))
        return out
    }

    /** "1080p · host" when a channel has several feeds, the plain quality when it has one. */
    private fun liveLabel(v: LiveVariant, index: Int, total: Int): String {
        val q = v.quality.ifBlank { "stream" }
        val short = hostOf(v.url).ifBlank { "#" + (index + 1) }
        return if (total <= 1) q else q + " · " + short
    }

    fun homeJson(profileId: String?): JSONObject {
        val started = android.os.SystemClock.elapsedRealtime()
        // A shelf whose add-on is quiet tonight is one missing rail, not an empty home. The build has
        // always been per-row tolerant; this keeps the page alive if the whole build goes wrong — a
        // bad manifest, an out-of-memory mid-parse, anything. The last home page that had content is
        // kept on disk per profile and served when this build has nothing to show.
        val built = try {
            buildRows(profileId)
        } catch (t: Throwable) {
            Log.w(TAG, "shelf-perf: home build threw profile=${profileId ?: "-"}", t)
            emptyList()
        }
        val rowsJson = JSONArray(built.map { rowJson(it) })
        val answered = built.any { it.items.isNotEmpty() }
        var from = "built"
        if (!answered) {
            val kept = readHomeRowsJson(profileId)
            if (kept != null && kept.length() > 0) {
                for (i in 0 until kept.length()) rowsJson.put(kept.opt(i))
                from = "remembered"
            }
        } else {
            writeHomeSnapshot(profileId, rowsJson)
        }
        val out = JSONObject().put("rows", rowsJson)
        val profile = profileId?.let { pid -> profileList().firstOrNull { s(it, "id", "") == pid } }
        val kids = profile != null && (s(profile, "kind", "").equals("kids", true) || profile.optBoolean("isKids", false))
        // The switch a child holds is inert, exactly as core/prefs.js resolve masks it on the hub: the app
        // is told what this profile may reach, not about what a stray write once stored.
        out.put("xxxEnabled", if (kids) false else profileId?.let { readProfilePrefs(it).optBoolean("xxxEnabled", false) } ?: false)
        out.put("profileKids", kids)
        Log.i(
            TAG, "shelf-perf: home ms=" + (android.os.SystemClock.elapsedRealtime() - started) +
                " profile=${profileId ?: "-"} from=$from rows=" + rowsJson.length() +
                " items=" + built.sumOf { it.items.size } +
                " empty-rows=" + built.count { it.items.isEmpty() }
        )
        return out
    }

    /** Where this box keeps the last home page that had content, one file per profile. */
    private fun homeSnapshotFile(profileId: String?): File =
        File(File(data, "home-v2"), slugOf(profileId.orEmpty().ifBlank { "default" }) + ".json")

    /**
     * The snapshot is written off the request thread and without ceremony: a home page that answered is
     * the answer worth keeping for the next time an add-on refuses to reply, and nobody should wait on
     * that write to see this one.
     */
    private fun writeHomeSnapshot(profileId: String?, rows: JSONArray) {
        val f = homeSnapshotFile(profileId)
        val body = JSONObject().put("at", System.currentTimeMillis()).put("rows", rows).toString()
        Thread({
            try {
                f.parentFile?.mkdirs()
                val tmp = File(f.parentFile, f.name + ".tmp")
                tmp.writeText(body, Charsets.UTF_8)
                if (!tmp.renameTo(f)) {
                    f.delete()
                    tmp.renameTo(f)
                }
            } catch (w: Throwable) {
                Log.w(TAG, "shelf-perf: home snapshot write failed", w)
            }
        }, "scenix-home-snapshot").apply {
            isDaemon = true
            start()
        }
    }

    private fun readHomeRowsJson(profileId: String?): JSONArray? = try {
        val f = homeSnapshotFile(profileId)
        if (!f.isFile) null
        else JSONObject(f.readText(Charsets.UTF_8)).optJSONArray("rows")?.let { rows ->
            val who = profileId ?: "default"
            val progress = readJson(progressFile).optJSONObject(who)
            val saved = ids(readJson(listFile).optJSONArray(who)).toSet()
            JSONArray((0 until rows.length()).mapNotNull { index ->
                val row = rows.optJSONObject(index) ?: return@mapNotNull null
                val remembered = Item.list(row.optJSONArray("items"))
                val current = when (row.optString("id")) {
                    "continue" -> remembered.mapNotNull { item ->
                        continueProgress(progress?.optJSONObject(item.identity))?.let { item.copy(progress = it) }
                    }
                    "mylist" -> remembered.filter { it.identity in saved }
                    else -> remembered
                }
                val items = gatedFor(current, profileId)
                row.takeIf { items.isNotEmpty() }?.put("items", JSONArray(items.map(::itemJson)))
            })
        }
    } catch (t: Throwable) {
        Log.w(TAG, "shelf-perf: home snapshot unreadable", t)
        null
    }

    /**
     * One shelf by id. When this build has nothing for it — an add-on quiet tonight, a build that threw —
     * the rail this page served last time answers from the snapshot instead, so a section opens on what
     * the viewer knows is there rather than on an empty shell.
     */
    fun rowJson(rowId: String, profileId: String?): JSONObject? =
        buildRows(profileId).firstOrNull { it.id == rowId }?.let { rowJson(it) }
            ?: readHomeRowsJson(profileId)?.let { rows ->
                for (i in 0 until rows.length()) {
                    val o = rows.optJSONObject(i) ?: continue
                    if (o.optString("id") == rowId) return o
                }
                null
            }

    fun searchJson(q: String, profileId: String?): JSONObject {
        val term = q.trim()
        val found = ArrayList<Item>()
        if (term.isNotEmpty()) {
            for (am in addonManifests()) {
                if (!am.has("catalog")) continue
                for (c in am.searchableCatalogs()) {
                    val type = communityType(s(c, "type", "movie")) ?: continue
                    val extra = "search=" + term
                    val metas = addons.catalog(am, type, s(c, "id", ""), extra, wait = false, ttlMs = ttlMs())
                        ?: continue
                    found.addAll(itemsFromMetas(metas, am, type))
                }
            }
            // Whatever this TV already met is searchable with the network down, and it is the part that
            // answers at once: titles that have been on a shelf or played before.
            found.addAll(libraryItems().filter { it.title.contains(term, true) })
            found.addAll(localItems().filter { it.title.contains(term, true) })
        }
        val items = gatedFor(dedupe(found), profileId)
            .sortedByDescending { it.match }
        val rows = JSONArray()
        if (items.isNotEmpty()) {
            rows.put(
                JSONObject()
                    .put("id", "search").put("title", "Search results").put("card", "poster")
                    .put("items", JSONArray(items.map { itemJson(it) })),
            )
        }
        return JSONObject().put("rows", rows)
    }

    /**
     * A category page in the shape a hub answers `/app/v1/genre` with: `{genre, items}`.
     *
     * A genre is a category query, not a title-word search — "Crime" has to bring crime titles, not titles
     * named Crime. Two things this TV genuinely holds answer it: the titles it has already met, matched on
     * their own genre words, and the installed addons' genre shelves, which take the protocol's `genre=`
     * extra (Cinemeta redirects it to a real filtered catalogue). Every result is checked against the genre
     * word once more before it is shown, so an addon that ignored the filter cannot pass its front page off
     * as a category. A tile's slug ("sci-fi") is resolved back to the spelling the addons filter on
     * ("Sci-Fi") through the library's own words first, because a spelling mismatch would otherwise answer
     * zero for the wrong reason. That lookup happens twice over: the library's spelling first, because it
     * is free and instant, and then each catalogue's own declared option list, because the request planner
     * refuses an extra value the manifest never offered.
     */
    fun genreJson(name: String, profileId: String?): JSONObject {
        val want = name.trim()
        val key = want.lowercase()
        val held = (libraryItems() + localItems())
            .filter { it.genres.any { g -> genreWordsMatch(g, key) } }
        var display = want
        for (item in held) {
            val exact = item.genres.firstOrNull { g -> genreWordsMatch(g, key) }
            if (exact != null) {
                display = exact.trim()
                break
            }
        }
        val found = ArrayList<Item>(held)
        // A genre tile is a deliberate press, not an auto-shelf that must paint in milliseconds, so these
        // asks wait for the shelf instead of answering from remembered titles alone. Waiting is still capped:
        // at most GENRE_CATALOGS_PER_ADDON shelves per add-on, each fetch bounded by the add-on client's own
        // 12 s budget (AddonClient.ADDON_WAIT_MS), and once GENRE_WAIT_BUDGET_MS has gone the remaining
        // shelves refresh in the background and answer on the next press. Worst case for this press is that
        // budget plus the one fetch already in flight. Measured on this household: Crime answered its full
        // shelf in 1.5 s, and a cold Horror press went from 21 remembered titles to 91 real ones.
        val deadline = System.currentTimeMillis() + GENRE_WAIT_BUDGET_MS
        outer@ for (am in addonManifests()) {
            if (!am.has("catalog")) continue
            val catalogs = am.body.optJSONArray("catalogs") ?: continue
            var asked = 0
            for (i in 0 until catalogs.length()) {
                val c = catalogs.optJSONObject(i) ?: continue
                val type = communityType(s(c, "type", "")) ?: continue
                val catalogId = s(c, "id", "")
                if (catalogId.isBlank() || asked >= GENRE_CATALOGS_PER_ADDON) continue
                // Ask in the words this addon publishes. A tile carries a slug ("sci-fi"); Cinemeta filters
                // its shelf on "Sci-Fi"; and the request planner refuses an extra value the manifest did
                // not declare, so an undeclared question would come back as an unfiltered shelf. The
                // catalogue's own option list is what resolves one spelling into the other.
                val ask = declaredGenreOption(c, key, display) ?: continue
                asked++
                val metas = addons.catalog(
                    am, type, catalogId, "genre=$ask",
                    wait = System.currentTimeMillis() < deadline,
                    ttlMs = ttlMs(),
                ) ?: continue
                for (item in itemsFromMetas(metas, am, type)) {
                    // Guard against an addon that ignored the extra and sent its front shelf, but never
                    // against a spelling. The catalogue answered THIS question ("genre=$ask"), so its own
                    // declared words on the item are as good a match as the tile's: comparing the item to
                    // the viewer's raw spelling is what made a "Sci Fi" press come back empty while the
                    // shelf it had just fetched sat in memory.
                    if (item.genres.any { g -> genreWordsMatch(g, key) || genreWordsMatch(g, ask) }) {
                        found.add(item)
                    }
                }
                if (found.size >= GENRE_ITEM_CEILING) break@outer
            }
        }
        val items = gatedFor(dedupe(found), profileId)
            .sortedByDescending { it.match }
            .take(GENRE_ITEM_CEILING)
        return JSONObject()
            .put("genre", want)
            .put("items", JSONArray(items.map { itemJson(it) }))
    }

    /**
     * The value to put after `genre=` for one catalogue declaration: the addon's own option that answers
     * to the requested genre, or [fallback] when the catalogue declares a genre extra without listing its
     * options. Null means this catalogue cannot be asked — it publishes no genre extra, or it publishes one
     * whose options do not contain this genre. Guessing past that is how a category page ends up showing a
     * front shelf wearing a genre's name.
     */
    private fun declaredGenreOption(catalog: JSONObject, wantKey: String, fallback: String): String? {
        val extras = catalog.optJSONArray("extra") ?: catalog.optJSONArray("extras") ?: return null
        for (i in 0 until extras.length()) {
            val e = extras.optJSONObject(i) ?: continue
            if (s(e, "name", s(e, "key", "")).trim().lowercase() != "genre") continue
            val options = jsonStrings(e.optJSONArray("options"))
            if (options.isEmpty()) return fallback.trim()
            return options.firstOrNull { genreWordsMatch(it, wantKey) }?.trim()
        }
        return null
    }

    /** "Sci-Fi" against "sci-fi", and "Fantasy" against "fantasy": the same category as a tile spells it. */
    private fun genreWordsMatch(value: String, wantKey: String): Boolean {
        val got = value.trim().lowercase()
        if (got == wantKey) return true
        val compact = got.replace(Regex("[^a-z0-9]+"), "")
        return compact.isNotEmpty() && compact == wantKey.replace(Regex("[^a-z0-9]+"), "")
    }

    /**
     * One catalogue of one installed addon, in the shape a hub answers `/app/v1/addon-catalog` with:
     * `{addon, catalog, items}`. Null when this TV has no such addon or the addon publishes no such
     * catalogue — the hub calls that 404 "no such addon catalog" and this backend repeats it rather than
     * inventing a page that shows nothing.
     */
    fun addonCatalogJson(addonId: String, catalogId: String, profileId: String?): JSONObject? {
        val wanted = addonId.trim()
        val catalog = catalogId.trim()
        if (wanted.isEmpty() || catalog.isEmpty()) return null
        val am = addonManifests().firstOrNull { it.spec.id == wanted } ?: return null
        if (!am.has("catalog")) return null
        val declared = am.body.optJSONArray("catalogs")?.let { arr ->
            (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }.firstOrNull { c ->
                s(c, "id", "") == catalog && communityType(s(c, "type", "")) != null
            }
        } ?: return null
        val type = communityType(s(declared, "type", "")) ?: return null
        // This is a deliberate press on one named shelf, so wait for the answer instead of returning an
        // empty page that the screen has to retry; the cache behind it keeps later presses instant.
        val metas = addons.catalog(am, type, catalog, "", wait = true, ttlMs = ttlMs()) ?: JSONArray()
        val items = gatedFor(dedupe(itemsFromMetas(metas, am, type)), profileId)
        return JSONObject()
            .put("addon", wanted)
            .put("catalog", catalog)
            .put("items", JSONArray(items.map { itemJson(it) }))
    }

    /**
     * The Community directory in the shape a hub answers it with, including the acknowledgement envelope
     * the screen treats as fail-closed. A standalone TV fetches no community catalogue of its own — the
     * list is the Hub's editorial job — so it answers the contract honestly with an empty `entries`, which
     * renders as "no community sources here" instead of an error plate.
     */
    fun communityDirectoryJson(type: String?, q: String?): JSONObject {
        val asked = communityType(type.orEmpty())
        val term = q.orEmpty().trim()
        return JSONObject()
            .put("version", 1)
            .put("trust", "community")
            .put("nonEndorsed", true)
            .put(
                "notice",
                "Community sources are not reviewed or endorsed. Review privacy, legality, and " +
                    "availability before installation.",
            )
            .put(
                "acknowledgement",
                JSONObject().put("required", true).put("field", "nonEndorsementAcknowledged"),
            )
            .put(
                "filters",
                JSONObject().put("types", JSONArray(listOf("channel", "movie", "other", "series"))),
            )
            .put(
                "query",
                JSONObject()
                    .put("type", asked?.let { if (it == "tv") "channel" else it } ?: JSONObject.NULL)
                    .put("q", if (term.isBlank()) JSONObject.NULL else term),
            )
            .put("entries", JSONArray())
    }

    /**
     * The live wall as one profile may watch it, in the shape a hub answers `/app/v1/live/channels` with:
     * `{channels, lineup, unlisted, groups, status}`. `channels` is in zap order — the order the remote
     * walks — and `unlisted` says how many channels the lineup is holding back, so the screen can say
     * "your lineup shows 12 of 358" rather than quietly hiding the rest. This TV has no programme guide,
     * so `now`/`next` are honestly null; everything else comes from the playlist it parsed and probed.
     */
    fun liveChannelsJson(profileId: String?, manage: Boolean = false): JSONObject {
        val shared = settings().optJSONObject("live") ?: JSONObject()
        val local = readProfilePrefs(profileId ?: "default").optJSONObject("live") ?: JSONObject()
        val only = ids(local.optJSONArray("only"))
        val order = ids(local.optJSONArray("order"))
        val lineup = (only + order).toSet()
        val available = gatedFor(channelItems(waitForFirst = true), profileId, manageLive = true)
        val items = profileLiveItems(available, local)
        fun channel(item: Item): JSONObject {
            val live = item.live
            val number = live?.number ?: 0
            return JSONObject()
                .put("identity", item.identity)
                .put("channel", item.identity)
                .put("name", item.title)
                .put("group", item.genres.firstOrNull().orEmpty())
                .put("groups", JSONArray(item.genres))
                .put("logo", item.logo ?: item.poster ?: "")
                .put("number", if (number > 0) number else JSONObject.NULL)
                .put("quality", live?.quality.orEmpty())
                .put("health", live?.health ?: "unknown")
                .put("error", live?.error?.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
                .put("checkedAt", live?.checkedAt?.takeIf { it > 0 } ?: JSONObject.NULL)
                .put("now", JSONObject.NULL)
                .put("next", JSONObject.NULL)
                .put("inLineup", item.identity in lineup)
        }
        val playlist = shared.optString("playlist").trim()
        return JSONObject()
            .put("channels", JSONArray(items.map(::channel)))
            .apply { if (manage) put("editable", JSONArray(available.map(::channel))) }
            .put("lineup", JSONObject().put("only", JSONArray(only)).put("order", JSONArray(order))
                .put("hidden", JSONArray(ids(local.optJSONArray("hidden"))))
                .put("groupsHidden", JSONArray(ids(local.optJSONArray("groupsHidden")))))
            .put("unlisted", (available.size - items.size).coerceAtLeast(0))
            .put("groups", JSONArray((if (manage) available else items).flatMap { it.genres }.distinct().sorted()))
            .put("status", JSONObject()
                .put("playlist", if (playlist.isBlank()) JSONObject.NULL else playlist)
                .put("channels", available.size)
                .put("lastError", if (playlist.isBlank()) "no playlist configured" else JSONObject.NULL))
    }

    private fun profileLiveItems(items: List<Item>, local: JSONObject?): List<Item> {
        val order = ids(local?.optJSONArray("order")).ifEmpty { ids(local?.optJSONArray("only")) }
            .ifEmpty { ids(settings().optJSONObject("live")?.optJSONArray("order")) }
        val rank = order.withIndex().associate { it.value to it.index }
        return filterLiveLineup(items, local).sortedWith(compareBy(
            { rank[it.identity] ?: Int.MAX_VALUE },
            { liveHealth.rank(it.identity) },
            { it.live?.number ?: Int.MAX_VALUE },
            { it.title.lowercase() },
        ))
    }

    private fun filterLiveLineup(items: List<Item>, local: JSONObject?): List<Item> {
        if (local == null) return items
        val hidden = ids(local.optJSONArray("hidden")).toSet()
        val groups = ids(local.optJSONArray("groupsHidden")).toSet()
        val only = ids(local.optJSONArray("only")).toSet()
        return items.filter { item ->
            item.type != "channel" || (item.identity !in hidden && item.genres.none { it in groups }
                && (only.isEmpty() || item.identity in only))
        }
    }

    private fun gatedFor(items: List<Item>, profileId: String?, manageLive: Boolean = false): List<Item> {
        val ceiling = kidsCeiling(profileId)
        val kept = gatedFor(items, ceiling, ceiling < 0 && adultContentEnabled(profileId))
        return if (manageLive || kept.none { it.type == "channel" }) kept
            else filterLiveLineup(kept, readProfilePrefs(profileId ?: "default").optJSONObject("live"))
    }

    private fun gatedFor(items: List<Item>, kidsAge: Int, adultContentEnabled: Boolean): List<Item> =
        if (kidsAge >= 0) {
            // A child's shelf is allow-listed AND never carries anything this backend classifies as adult:
            // the hub hides tier 3 from a kid even with the switch on, and this backend owes the same
            // answer without hub ratings to ask. The allow-list alone misses a title whose maturity or
            // name says adult while its rating and genres slip through.
            items.filter { KidsContentPolicy.allows(it, kidsAge) && !isAdultContent(it) }.map { item ->
                if (item.sources.none { it.kind == "torrent" }) item
                else item.copy(sources = item.sources.filterNot { it.kind == "torrent" })
            }
        } else if (adultContentEnabled) items else items.filterNot(::isAdultContent)

    internal fun adultContentEnabled(profileId: String?): Boolean =
        profileId?.let { readProfilePrefs(it).optBoolean("xxxEnabled", false) } ?: false

    /**
     * The age a child's shelf stops at, or -1 for a profile that is not a child's. A hub records an explicit
     * `age` beside `kind`; when this TV holds none it falls back to the ceiling it has always used, so a
     * profile created before that field existed keeps behaving as it did. An id this TV does not recognise
     * gets the child band, not the adult one: a profile nobody can vouch for is treated as the strictest
     * viewer, because failing open would put adult rows on a screen that cannot prove it earned them.
     */
    private fun kidsCeiling(profileId: String?): Int {
        val p = profileList().firstOrNull { s(it, "id", "") == (profileId ?: "default") } ?: return KIDS_MAX_AGE
        val kids = s(p, "kind", "").equals("kids", true) || p.optBoolean("isKids", false)
        if (!kids) return -1
        val age = p.optInt("age", -1)
        return if (age in 2..18) age else KIDS_MAX_AGE
    }

    // ---- local files -----------------------------------------------------------------------------
    // The owner picks a folder once; LocalLibrary walks it and remembers the files. A local item is
    // an ordinary §1 item of type "video" whose one source is this TV's own byte route, so the
    // player receives a URL exactly as it does for a hub, and seeking is Range over loopback.

    private fun localTree(): String = settings().optJSONObject("local")?.optString("tree").orEmpty()

    fun localPermissionName(): String = localLibrary.mediaPermissionName()
    fun localPermissionNames(): Array<String> = localLibrary.mediaPermissionNames()
    fun localPermission(): Boolean = localLibrary.mediaPermission()

    fun localStatus(): JSONObject {
        val local = settings().optJSONObject("local") ?: JSONObject()
        return localLibrary.status(localTree())
            .put("name", local.optString("name", ""))
    }

    fun localEntry(id: String): LocalLibrary.Entry? =
        if (id.startsWith("local:")) localLibrary.find(localTree(), id) else null

    fun localStream(id: String): LocalLibrary.Stream? {
        val entry = localEntry(id) ?: return null
        return localLibrary.open(entry)
    }

    private fun localItems(): List<Item> {
        val tree = localTree()
        if (!localLibrary.hasAccess(tree)) return emptyList()
        return localLibrary.entries(tree).map { e ->
            val quality = e.quality
            Item(
                identity = e.id,
                type = "video",
                title = titleFromFile(e.name),
                year = 0,
                genres = listOfNotNull(e.path.substringBeforeLast('/', "").takeIf { it.isNotBlank() }),
                addedAt = e.modifiedAt,
                sources = listOf(
                    Source(
                        provider = "local",
                        label = listOfNotNull(
                            quality.takeIf { it.isNotBlank() },
                            sizeLabel(e.sizeBytes).takeIf { e.sizeBytes > 0 },
                        ).joinToString(" · ").ifBlank { "file" },
                        kind = "file",
                        quality = quality,
                        sizeBytes = e.sizeBytes,
                        mode = "direct",
                    ),
                ),
            )
        }
    }

    private fun sizeLabel(bytes: Long): String = when {
        bytes <= 0L -> ""
        bytes >= 1_000_000_000L -> String.format(java.util.Locale.US, "%.1f GB", bytes / 1e9)
        bytes >= 1_000_000L -> Math.round(bytes / 1e6).toString() + " MB"
        else -> Math.round(bytes / 1e3).toString() + " KB"
    }

    private fun titleFromFile(name: String): String =
        name.substringBeforeLast('.').replace('.', ' ').replace('_', ' ').replace(Regex("\\s+"), " ").trim()
            .ifBlank { name }

    fun metaJson(identity: String, type: String?, profileId: String?): JSONObject? {
        localEntry(identity)?.let { e ->
            val item = gatedFor(localItems().filter { it.identity == e.id }, profileId)
                .firstOrNull() ?: return null
            rememberItem(item)
            return itemJson(item)
        }
        // A live channel is not a catalogue title: it has no addon meta and no sources lookup. Answer
        // from the parsed playlist so the native Detail/Play path can open it.
        channelItems().firstOrNull { it.identity == identity }?.let {
            return gatedFor(listOf(it), profileId).firstOrNull()?.let(::itemJson)
        }
        val item = catalogItem(identity, type) ?: return null
        val merged = gatedFor(listOf(item), profileId).firstOrNull() ?: return null
        // A series tile is thin under one addon and complete under another that indexes the same show
        // under its own id. The hub learned this the hard way when a 4,862-episode soap answered
        // "one episode": take the longer list BEFORE the answer ships, union rather than replace.
        var eps = merged.episodes
        if (merged.type == "series" && eps.size < 5) {
            Log.i("ScenixLocalHub", "meta $identity thin (${eps.size} episodes), joining siblings")
            eps = adoptEpisodeSiblings(merged, eps)
            Log.i("ScenixLocalHub", "meta $identity joined -> ${eps.size} episodes")
        }
        // Stamp per-profile state: My List, progress, reaction, seen.
        val who = profileId?.ifBlank { "default" } ?: "default"
        val myListIds = readJson(listFile).optJSONArray(who) ?: JSONArray()
        val inList = (0 until myListIds.length()).any { myListIds.optString(it) == merged.identity }
        val reactionRoot = readJson(reactionFile)
        val reactionForWho = reactionRoot.optJSONObject(who) ?: JSONObject()
        val reaction = s(reactionForWho, merged.identity, "")
        val seen = reactionForWho.optBoolean(merged.identity + ":seen", false)
        // Apply playback limits to the same copies the Detail screen will offer.
        val kids = kidsCeiling(profileId) >= 0
        val withSources = merged.copy(
            episodes = eps,
            inList = inList,
            reaction = reaction,
            seen = seen,
            sources = applyCaps(collectSources(identity, merged.type, wait = true), profileId)
                .filterNot { kids && it.kind == "torrent" },
            subtitleLanguages = if (manifestsHaveSubs()) settings().optStringList("subtitleLanguages") else emptyList(),
        )
        rememberItem(withSources)
        return itemJson(withSources)
    }

    private fun catalogItem(identity: String, type: String?): Item? {
        val seed = seedFromLibrary(identity)
        val asked = type?.takeIf { it.isNotBlank() } ?: knownType(identity)
        val answers = ArrayList<Item>()
        // An identity says nothing about whether it is a series or a film. Asking only as "movie" is
        // how a fresh Bluey tile answered with a 1976 drama and poisoned its own remembered record:
        // ask each addon as a series first (a series meta carries the episode list every later screen
        // needs), fall back to the film answer.
        val asks = asked?.let { a -> listOf(a) + listOf("series", "movie").filter { it != a } }
            ?: listOf("series", "movie")
        for (am in addonManifests()) {
            if (!am.has("meta") || !addressableBy(identity, am.spec.id)) continue
            val remote = remoteIdFor(identity, am.spec.id)
            for (ask in asks) {
                val meta = addons.meta(am, communityType(ask) ?: "movie", remote, wait = true, ttlMs = ttlMs())
                    ?: continue
                answers.add(Item.from(itemFromMeta(meta, am, ask)))
                break
            }
        }
        if (answers.isEmpty() && seed == null) return null
        return dedupe(answers).firstOrNull() ?: seed
    }

    /**
     * Stream resolution for a caller that is not this TV's own player — a paired browser or a casting page
     * that asks `GET /app/v1/stream/<id>` the way it asks a hub. It hands the question to [playJson] and
     * returns that answer, so there is exactly one place in this backend that decides what can be watched:
     * the same gates, the same codec negotiation, the same gateway decision, and the same envelope the app
     * already parses.
     *
     * Worth recording because it surprised us: the hub answers 404 `{"error":"not found"}` at this very path
     * (measured against the hub box), since it resolves streams only through `POST /app/v1/play`. So this
     * path is an addition to the standalone contract, not a hub match, and its empty case is the play
     * answer's own shape rather than an invented one.
     */
    fun streamJson(
        identity: String,
        type: String?,
        profileId: String?,
        season: Int = 0,
        episode: Int = 0,
    ): JSONObject {
        val body = JSONObject().put("identity", identity)
        if (!type.isNullOrBlank()) body.put("type", type)
        if (!profileId.isNullOrBlank()) body.put("profile", profileId)
        if (season > 0) body.put("season", season)
        if (episode > 0) body.put("episode", episode)
        return playJson(body)
    }

    fun playJson(body: JSONObject): JSONObject {
        val identity = s(body, "identity", "")
        if (identity.isBlank()) return JSONObject().put("error", "identity required")
        val profileId = s(body, "profile", "").ifBlank { s(body, "profileId", "") }.takeIf { it.isNotBlank() }
        val age = kidsCeiling(profileId)
        val type = s(body, "type", "").ifBlank { knownType(identity) ?: "movie" }
        if (age >= 0 || !adultContentEnabled(profileId)) {
            val item = when {
                identity.startsWith("local:") -> localItems().firstOrNull { it.identity == identity }
                type == "channel" || identity.startsWith("live:") -> channelItems().firstOrNull { it.identity == identity }
                else -> seedFromLibrary(identity) ?: catalogItem(identity, type)
            }
            if (item == null || gatedFor(listOf(item), profileId).isEmpty()) {
                return JSONObject().put("error", "This title is unavailable for this profile")
                    .put("droppedByRule", true)
            }
        }
        if (identity.startsWith("local:")) {
            val e = localEntry(identity)
                ?: return JSONObject().put("error", "this file is no longer in the chosen folder")
            return JSONObject()
                .put("url", "/app/v1/local/" + identity)
                .put("kind", "http")
                .put("mode", "direct")
                .put("headers", JSONObject())
                .put("sizeBytes", e.sizeBytes)
                .put("sourceName", e.name)
                .put("title", titleFromFile(e.name))
                .put("why", JSONArray(listOf("local file", "served from this TV by Range")))
                .put("episode", JSONObject.NULL)
                .put("nextEpisode", JSONObject.NULL)
        }
        val season = body.optInt("season", 0)
        val episode = body.optInt("episode", 0)
        // A series is one tile with many addresses: the addon names an episode `<show>:<season>:<episode>`.
        val address = if (season > 0 && episode > 0) "$identity:$season:$episode" else identity
        // What this screen's player can decode — the hub echoes this back as `codecs` in its play
        // request, and standalone mode must honor it the same way so HEVC lands on the transcoder
        // instead of a player that will refuse the first frame.
        val clientCodecs = body.optJSONArray("codecs")?.let { arr ->
            (0 until arr.length()).mapNotNull { arr.optString(it) }.filter { it.isNotBlank() }
        } ?: emptyList()
        if (type == "channel" || liveVariants.containsKey(identity) || identity.startsWith("live:")) {
            val allowed = gatedFor(channelItems(waitForFirst = true), profileId).any { it.identity == identity }
            if (!allowed && liveVariants.containsKey(identity)) {
                return JSONObject().put("error", "This channel is unavailable for this profile")
                    .put("droppedByRule", "live-lineup")
            }
            val variants = liveVariants[identity].orEmpty()
            if (variants.isNotEmpty()) {
                val skip = exclusions(body.optJSONArray("exclude"))
                val wanted = wantedSource(body)
                val working = liveHealth.workingUrl(identity)
                // The feed that answered is the first thing tried; inside equal health the lightest
                // variant is, so a weak line lands on 480p instead of the 1080p feed that stalls.
                val ordered = variants.sortedWith(compareBy(
                    { if (working != null && it.url == working) 0 else 1 },
                    { qbits(it.quality) },
                ))
                val asked = wanted?.let { w ->
                    val label = s(w, "label", "").trim()
                    val quality = s(w, "quality", "").trim()
                    ordered.withIndex().firstOrNull { (index, v) ->
                        (label.isNotBlank() &&
                            (liveLabel(v, index, ordered.size).equals(label, true) || v.url == label)) ||
                            (quality.isNotBlank() && v.quality.equals(quality, true))
                    }?.value
                }
                val pick = asked ?: ordered.withIndex().firstOrNull { (index, v) ->
                    v.url.lowercase() !in skip && liveLabel(v, index, ordered.size).lowercase() !in skip
                }?.value
                if (pick != null) {
                    // A probe pass must not compete with the channel the viewer is watching.
                    liveHealth.quietFor(15 * 60_000L)
                    val alternatives = ordered.filter { it.url != pick.url }.map { v ->
                        variantJson(identity, v, ordered)
                    }
                    return JSONObject()
                        .put("url", pick.url)
                        .put("kind", pick.kind)
                        .put("mode", "direct")
                        .put("live", true)
                        .put("headers", liveHeaders(pick.url))
                        .put("title", s(body, "title", "Live"))
                        .put("sourceName", liveLabel(pick, 0, ordered.size))
                        .put("health", liveHealth.healthOf(identity))
                        .put("alternatives", JSONArray(alternatives))
                        .put("episode", JSONObject.NULL)
                        .put("nextEpisode", JSONObject.NULL)
                }
                return JSONObject()
                    .put("error", "every feed for this channel was already tried")
                    .put("live", true)
                    .put("sources", JSONArray(ordered.map { variantJson(identity, it, ordered) }))
                    .put("episode", JSONObject.NULL)
                    .put("nextEpisode", JSONObject.NULL)
            }
        }
        val sources = applyCaps(collectSources(address, type, wait = true), profileId)
            .filterNot { age >= 0 && it.kind == "torrent" }
        val skip = exclusions(body.optJSONArray("exclude"))
        val wanted = wantedSource(body)
        // The title a copy's own release name must match. The shelf remembered this tile long before
        // the press, so the ladder never needs the client to carry a name.
        val wantTitle = s(body, "title", "").ifBlank { seedFromLibrary(identity)?.title ?: "" }
        val wantYear = seedFromLibrary(identity)?.year ?: 0
        // Copies this player already watched fail. Ignoring `exclude` is what made "Next copy" re-pick
        // the same dead link forever — on a night when several upstreams died at once that is exactly
        // how a standalone TV read the evening as "nothing works".
        val fresh = sources.filter { src ->
            skip.isEmpty() || listOf(
                src.id.lowercase(), src.label.lowercase(), src.provider.lowercase(), src.quality.lowercase(),
                src.url.lowercase(),
            ).none { it.isNotBlank() && it in skip }
        }
        val named = wanted?.let { w ->
            val sourceId = s(w, "id", "").trim()
            val label = s(w, "label", "").trim()
            val quality = s(w, "quality", "").trim()
            val provider = s(w, "provider", "").trim()
            when {
                sourceId.isNotBlank() -> sources.firstOrNull { it.id == sourceId }
                label.isNotBlank() -> sources.firstOrNull {
                    it.label == label || it.url == label
                }
                quality.isNotBlank() -> sources.firstOrNull { it.quality.equals(quality, true) }
                else -> sources.firstOrNull { provider.isNotBlank() && it.provider.equals(provider, true) }
            }
        }
        if (named == null && wanted != null && s(wanted, "id", "").isNotBlank()) {
            return JSONObject()
                .put("error", "That copy is no longer available.")
                .put("alternatives", alternativesJson(fresh, null))
        }
        // The picture level this title was pinned to, if any. The press says it (`quality: "720p"`, or
        // `auto` to let go again) and the TV keeps it for the show, because "this night needs less
        // buffering" was said about the series rather than about one file inside it — same keying rule as
        // the hub's `titleKey`, and the same contract: an explicit tier is honoured absolutely and never
        // silently crossed. If nothing in this answer carries that tier the press says so and leaves the
        // other copies listed; taking the nearest smaller band instead is the silent downgrade that makes a
        // pinned choice untrustworthy the next evening.
        val askedTier = s(body, "quality", "").trim().ifBlank { storedPin(profileId, address) }
        val pinTier = QualityFacts.parseTier(askedTier)
        rememberPin(profileId, address, askedTier)
        var pinUnavailable: String? = null
        var eligible = fresh
        if (pinTier != null && fresh.isNotEmpty()) {
            val keep = QualityFacts.seatForTier(fresh.map { factsOf(it) }, pinTier)
            if (keep.kept.isEmpty()) {
                pinUnavailable = keep.unavailable
                val levels = QualityFacts.tiersOffered(sources.map { factsOf(it) })
                // The same id the answer carries, in the log line beside it: on the hub a blocked mix is
                // assertable on either channel and a silent downgrade passes neither, and a television should
                // hold its own refusal to the same standard.
                Log.i("ScenixLocalHub", "play $address pinned=$pinTier refused: no copy at that level, " +
                    "${levels.size} offered, mixBlocked=${QualityFacts.MIX_STANDALONE}")
                return JSONObject()
                    .put("error", "nothing here is ${QualityFacts.bandName(pinTier)} — this TV lists every " +
                        "level it was actually offered and kept the picture where you put it")
                    .put("quality", jsonOf(QualityFacts.qualityBody(
                        current = null,
                        askedTier = pinTier,
                        auto = false,
                        unavailable = pinUnavailable,
                        offered = levels,
                        copies = sources.size,
                        mixBlocked = QualityFacts.MIX_STANDALONE,
                    )))
                    .put("sources", JSONArray(sources.map { sourceJson(it) }))
                    .put("alternatives", alternativesJson(sources, null))
            }
            eligible = keep.kept.map { fresh[it] }
        }
        // Room for a torrent is not only what is free this second: the engine drops the oldest cached
        // copies before it refuses a new one, and seating on the bare free number pushed a 2.7 GB 1080p
        // copy behind every 480p one on a television with 3.8 GB free, so the better copy was never tried.
        val roomFree = TorrentEngine.freeBytes(appContext).coerceAtMost(64L * 1024 * 1024 * 1024)
        val torrentRoom = roomFree + TorrentEngine.evictableBytes(appContext) -
            TorrentHandoff.CACHE_RESERVE_BYTES
        // Seat the copies the way the hub seats them: the named pick first, then direct files, then a
        // torrent that fits this TV's free space, then the rest. A 2160p copy that cannot fit never
        // holds the front seat while a working 720p copy waits behind it.
        val queue = ArrayList<Source>()
        if (named != null) queue.add(named)
        val rest = if (named != null) eligible.filter { it !== named } else eligible
        // Which copy can play at all is decided by how many peers answer it; resolution only decides what
        // playing it looks like. Measured twice on the same class of title: on a hub whose shelf held 218
        // copies, six seats went to the best quality/size pairs, every copy tried had no peer, and a release
        // stating 3,340 seeders sat untried in the same answer; on a panel with 156 copies of another film,
        // the walk spent its whole 35 s budget on three cold seats at 12 s each while the magnets that had
        // actually started resolving were demoted to last, where the budget never reached them. So the swarm
        // is the first key and quality breaks ties between copies equally able to answer. The count comes from
        // the two places that can know: the row's own "👤 N", and this engine's status for that hash. Unknown
        // stays neutral — a shelf that reports no peers says nothing about the torrent.
        //
        // A seat this press already left resolving (the warming mark) drops behind an equally live fresh seat
        // but no further: it is the copy whose metadata is closest to arriving, and demoting it outright is
        // what made every press on that panel start over from zero.
        val swarmTier = HashMap<String, Int>()
        fun tierFor(src: Source): Int = swarmTier.getOrPut(srcKey(src)) {
            val magnet = src.magnet ?: ""
            val hash = if (magnet.isNotBlank()) TorrentEngine.hashOf(magnet) ?: "" else ""
            val holds = hash.isNotBlank() && TorrentEngine.pending(magnet)
            val counted = if (hash.isNotBlank()) {
                (TorrentEngine.progressOf(hash)["seeds"] as? Int) ?: SeatLiveness.UNKNOWN
            } else SeatLiveness.UNKNOWN
            SeatLiveness.tier(src.seeds, counted, holds)
        }
        // The third seat key mirrors `fitRank` in hub/index.js for the case that walk is blind to: nothing
        // has measured a rate through this engine yet, so the only honest ordering between two copies the
        // shelf describes identically is how much of the pipe each one claims. On the emulator tonight
        // every walk opened with `P2P · 2160p · 4.3 GB`, never got metadata for it, and demoted downward
        // through 2.9 GB and 2.5 GB while the copy that eventually played (1080p · 1.6 GB) sat behind it.
        // The displayed ladder is untouched - Quality still lists best-first; only the order the press asks
        // its engine about changes. Copies whose size is unknown keep their existing standing, and the
        // too-big-for-the-cache group stays last for the reason the lines below give.
        fun torrentSeats(pred: (Source) -> Boolean) =
            rest.filter(pred)
                .map { it to SeatLiveness.seatKeys(tierFor(it), warmingSeat(address, it)) }
                .sortedWith(compareBy({ it.second.first }, { it.second.second },
                    { if (it.first.sizeBytes > 0) it.first.sizeBytes else Long.MAX_VALUE }))
                .map { it.first }
        queue.addAll(rest.filter { it.mode == "direct" })
        queue.addAll(torrentSeats { it.mode == "torrent" && it.sizeBytes > 0 && it.sizeBytes <= torrentRoom })
        queue.addAll(torrentSeats { it.mode == "torrent" && it.sizeBytes == 0L })
        queue.addAll(torrentSeats { it.mode == "torrent" && it.sizeBytes > torrentRoom })
        queue.addAll(rest.filter { it.mode != "direct" && it.mode != "torrent" })
        Log.i("ScenixLocalHub", "play $address: ${sources.size} sources, ${queue.size} seats to try")
        // One press walks the seats until something plays, instead of answering after the first copy
        // and making the viewer press "Next copy" through every dead one. Same shape the hub's
        // picker proved on the 7th November: a dead copy costs its reason and the next one its chance.
        val token = debridToken()
        val tried = ArrayList<String>()
        val triedIds = HashSet<String>()
        var coldWarm = false
        val deadline = System.currentTimeMillis() + PLAY_TOTAL_BUDGET_MS
        for ((index, cand) in queue.withIndex()) {
            if (index >= PLAY_MAX_TRIES) break
            val left = deadline - System.currentTimeMillis()
            if (left <= 0L) { tried.add("out of time after ${tried.size} tries"); break }
            triedIds.add(cand.id)
            val label = cand.label.ifBlank { cand.provider }
            if (type != "channel" && wantTitle.isNotBlank()) {
                val mismatch = wrongReleaseName(cand, wantTitle, wantYear, season, episode)
                if (mismatch != null) { tried.add(mismatch); continue }
            }
            if (cand.mode == "torrent") {
                val magnet = cand.magnet
                if (token.isNotBlank() && magnet != null) {
                    val d = Debrid.resolveMagnet(magnet, season, episode, token)
                    if (d.url != null) {
                        return playAnswer(debrid = d, cand = cand, season = season, episode = episode, tried = tried, alternates = sources.filter { it.id !in triedIds || it === cand }, clientCodecs = clientCodecs)
                    }
                }
                if (magnet == null) { tried.add("$label: this copy has no magnet the local engine can use"); continue }
                if (cand.sizeBytes > 0 && cand.sizeBytes > torrentRoom) {
                    tried.add("$label: this copy is larger than the free space on this TV"); continue
                }
                // One engine path, shared with hub mode (PlayerActivity hands the same work to the same
                // helper when the hub answers `mode:"client-torrent"`).
                // Patience follows the swarm, not the seat number. A copy this engine is already resolving, or
                // one whose row states a real swarm, gets the engine's full metadata patience; a copy nobody
                // has evidence for gets a short look so the walk can still reach the next seat. Measured on a
                // panel with 156 copies of one film: every cold seat was given 12 s, three of them spent the
                // whole budget, and the magnets that had actually started resolving were demoted to last by the
                // warming rule — so nothing ever finished and the viewer watched a spinner on a title that plays.
                val worthWaiting = TorrentEngine.pending(magnet) || tierFor(cand) <= 0
                val wait = if (worthWaiting) minOf(left, TorrentEngine.METADATA_WAIT_MS)
                           else minOf(left, 12_000L)
                val openAt = System.currentTimeMillis()
                when (val handed = TorrentHandoff.open(appContext, magnet, season, episode, wait)) {
                    is TorrentHandoff.Outcome.Playing -> return playAnswer(
                        prepared = handed.prepared, cand = cand, season = season, episode = episode,
                        tried = tried, alternates = sources.filter { it.id !in triedIds || it === cand },
                        warmMs = System.currentTimeMillis() - openAt,
                        warmedBytes = handed.warmedBytes.toLong(),
                        clientCodecs = clientCodecs,
                    )
                    is TorrentHandoff.Outcome.Waiting -> {
                        tried.add("$label: ${handed.reason}")
                        // A running engine does not forget a magnet: it keeps resolving in the background.
                        // Note the seat as "warming" — the next press tries it last, while fresh seats
                        // get their first look — and answer `warming` when the walk runs out.
                        if (TorrentEngine.hasSession()) {
                            coldWarm = true
                            warmingNote(address, magnet)
                        }
                        continue
                    }
                    is TorrentHandoff.Outcome.Failed -> {
                        tried.add("$label: ${handed.reason}")
                        continue
                    }
                }
            }
            // A hoster page the addon handed over is not a media file, but a debrid account can turn
            // it into one. Direct files are left alone: they already play and must not spend a provider call.
            if (token.isNotBlank() && cand.mode != "direct") {
                val hoster = cand.url
                if (hoster.startsWith("http")) {
                    val d = Debrid.unrestrict(hoster, token)
                    if (d.url != null) {
                        return playAnswer(debrid = d, cand = cand, season = season, episode = episode, tried = tried, alternates = sources.filter { it.id !in triedIds || it === cand }, pinTier = pinTier, clientCodecs = clientCodecs)
                    }
                }
            }
            val url = cand.url
            if (cand.mode != "direct" || url.isBlank()) {
                tried.add("$label: no direct video link")
                continue
            }
            return playAnswer(url = url, cand = cand, season = season, episode = episode, tried = tried, alternates = sources.filter { it.id !in triedIds || it === cand }, pinTier = pinTier, clientCodecs = clientCodecs)
        }
        if (coldWarm) return warmingAnswer(address, tried, fresh.filter { it.id !in triedIds })
        return JSONObject()
            .put("error", if (sources.isNotEmpty() && fresh.isEmpty()) "every copy here was already tried"
                else "nothing here is a file this TV can open on its own")
            .put("sources", JSONArray(sources.map { sourceJson(it) }))
            .put("alternatives", alternativesJson(fresh.filter { it.id !in triedIds }, null))
            .put("tried", JSONArray(tried))
            .also { Log.i("ScenixLocalHub", "play $address failed: ${JSONArray(tried)}") }
    }

    /**
     * The engine HAS these copies — magnets accepted, metadata resolving — but no peer has sent the
     * opening bytes yet. That is preparation, not refusal: the client retries /play on its own
     * clock, the magnets keep resolving in the background, and a later try mints almost at once.
     */
    private fun warmingAnswer(
        address: String,
        tried: List<String>,
        alternates: List<Source> = emptyList(),
    ): JSONObject =
        JSONObject()
            .put("warming", true)
            .put("retryAfterMs", 6000L)
            .put("message", "this copy is still finding its first peers")
            .put("error", "the peer-to-peer copies on this TV had not started sending bytes yet")
            .put("alternatives", alternativesJson(alternates, null))
            .put("tried", JSONArray(tried))
            .also { Log.i("ScenixLocalHub", "play $address warming: ${JSONArray(tried)}") }

    /** Seats whose swarm had not answered metadata on a recent press; they wait behind fresh ones. */
    private val warmingSeats = HashMap<String, HashMap<String, Long>>()

    private fun warmingSeat(address: String, src: Source): Boolean = synchronized(lock) {
        val magnet = src.magnet ?: return false
        val hash = TorrentEngine.hashOf(magnet) ?: return false
        val at = warmingSeats[address]?.get(hash) ?: return false
        System.currentTimeMillis() - at < WARMING_DEMOTE_MS
    }

    private fun warmingNote(address: String, magnet: String) {
        val hash = TorrentEngine.hashOf(magnet) ?: return
        val now = System.currentTimeMillis()
        synchronized(lock) {
            val seats = warmingSeats.getOrPut(address) { HashMap() }
            seats[hash] = now
            for (k in seats.keys.toList()) if (now - seats.getValue(k) > 10 * 60_000L) seats.remove(k)
        }
    }

    /**
     * One seat that answered, in the shape the player expects. `tried` rides along so the Quality
     * menu and the next press know what was already ruled out on this walk. The key set matches the hub's
     * gateway answer on purpose — `torrent` and `prebuffer` included — so PlayerActivity never has to know
     * whether a hub or this TV's own engine produced the stream; `scripts/check-gateway-seam.mjs` fails when
     * the two drift apart.
     */
    private fun playAnswer(
        url: String? = null,
        prepared: TorrentEngine.Prepared? = null,
        debrid: Debrid.Result? = null,
        cand: Source,
        season: Int,
        episode: Int,
        tried: List<String>,
        alternates: List<Source> = emptyList(),
        warmMs: Long = -1L,
        warmedBytes: Long = -1L,
        pinTier: String? = null,
        clientCodecs: List<String> = emptyList(),
    ): JSONObject {
        val episodeJson = if (season > 0 && episode > 0) JSONObject()
            .put("season", season).put("episode", episode) else JSONObject.NULL
        val nextJson = if (season > 0 && episode > 0) JSONObject()
            .put("season", season).put("episode", episode + 1) else JSONObject.NULL
        val out = JSONObject()
            .put("headers", JSONObject())
            .put("episode", episodeJson)
            .put("nextEpisode", nextJson)
            .put("picked", sourceJson(cand))
        // Decide the final delivery URL before building the mode-specific block. If the chosen
        // copy's video codec is not decodable on this screen, wrap it in the standalone transcode
        // endpoint so ffmpeg re-encodes to H.264 instead of the player refusing the file.
        val deliveryUrl = when {
            prepared != null -> "/app/v1/torrent/${prepared.hash}/${prepared.fileId}"
            debrid != null -> debrid!!.url ?: ""
            else -> url ?: ""
        }
        val finalUrl = if (needsTranscode(cand.videoCodec, clientCodecs) && deliveryUrl.isNotBlank()) {
            "/app/v1/transcode/" + java.net.URLEncoder.encode(deliveryUrl, "UTF-8")
        } else deliveryUrl

        // YouTube/Tube sources need Innertube stream extraction before the player can open them.
        // Resolve the video ID through YouTubeTubePlugin and pick the best stream this screen can decode.
        val tubeResolvedUrl = if (cand.kind == "yt" || cand.kind == "tube") {
            val videoId = extractYouTubeId(finalUrl)
            if (videoId.isNotBlank()) {
                val streams = tube.streamsFor(videoId)
                val playable = streams.firstOrNull { s -> needsTranscode(s.videoCodec, clientCodecs).not() }
                    ?: streams.firstOrNull()
                if (playable != null) {
                    // Re-check transcoding for the resolved YouTube stream
                    val resolvedUrl = playable.url
                    if (needsTranscode(playable.videoCodec, clientCodecs) && resolvedUrl.isNotBlank()) {
                        "/app/v1/transcode/" + java.net.URLEncoder.encode(resolvedUrl, "UTF-8")
                    } else resolvedUrl
                } else finalUrl
            } else finalUrl
        } else finalUrl
        when {
            prepared != null -> {
                // What this device's own engine can say about the copy at the moment the answer is minted.
                // The hub answers these same two blocks for a stream it serves itself (`torrent` in
                // hub/index.js is what the title screen prints and attributes a peer count to; `prebuffer`
                // is how much film is already in RAM before the player opens the file). Minting them here
                // too is what lets one renderer drive both modes instead of the client branching on which
                // backend it happens to be talking to.
                val live = try {
                    TorrentEngine.progressOf(prepared.hash, prepared.fileId)
                } catch (t: Throwable) {
                    emptyMap()
                }
                val have = maxOf(0L, maxOf(warmedBytes, (live["doneBytes"] as? Long) ?: -1L))
                val seeds = (live["seeds"] as? Int)
                // The cushion this TV asked the swarm for before promising a stream. It is counted in bytes,
                // not seconds, because nothing on this side knows the film's bitrate — so `sec`, `neededSec`
                // and `neededMbps` stay null rather than being invented from `size / something`, which is the
                // guess that cost the hub a working copy (see PREBUFFER_MIN_BYTES in core/readahead.js).
                val ask = minOf(TorrentHandoff.FIRST_CHUNK_BYTES.toLong(),
                    if (prepared.size > 0) prepared.size else Long.MAX_VALUE)
                out
                    .put("url", tubeResolvedUrl)
                    .put("kind", "http")
                    .put("mode", "gateway") // libtorrent streams it; the player sees ordinary HTTP
                    .put("proxied", true)
                    .put("sizeBytes", prepared.size)
                    .put("sourceName", prepared.name)
                    .put("why", JSONArray(cand.why))
                    .put("torrent", JSONObject()
                        .put("hash", prepared.hash)
                        .put("fileId", prepared.fileId)
                        .put("fileName", prepared.name)
                        .put("fileSize", prepared.size)
                        // The engine's live seed count for this torrent. Null when the session cannot say:
                        // an addon's seeder figure is a cached claim about a swarm, this number is a
                        // measurement of the peers this TV is holding right now, and mixing the two under one
                        // key would make the peer chip mean something different in each mode.
                        .put("seeders", seeds ?: JSONObject.NULL))
                    .put("prebuffer", JSONObject()
                        .put("bytes", have)
                        .put("sec", JSONObject.NULL)
                        .put("neededSec", JSONObject.NULL)
                        .put("neededMbps", JSONObject.NULL)
                        .put("complete", have >= ask)
                        .put("ms", if (warmMs >= 0L) warmMs else 0L))
            }
            debrid != null -> out
                .put("url", tubeResolvedUrl)
                .put("kind", debrid.kind)
                .put("mode", "debrid")
                .put("sizeBytes", if (debrid.fileSize > 0) debrid.fileSize else cand.sizeBytes)
                .put("sourceName", debrid.fileName ?: cand.label)
                .put("debrid", JSONObject().put("provider", "real-debrid").put("providerLabel", "Real-Debrid"))
                .put("why", JSONArray(listOf("${cand.provider} \u00B7 served by Real-Debrid")))
            else -> out
                .put("url", tubeResolvedUrl)
                .put("kind", cand.kind)
                .put("mode", "direct")     // this device reads the file itself: no gateway, no re-mux
                .put("why", JSONArray(cand.why))
        }
        if (tried.isNotEmpty()) out.put("tried", JSONArray(tried))
        val alts = alternativesJson(alternates, cand)
        if (alts.length() > 0) out.put("alternatives", alts)
        // The same `quality{}` block the hub answers with, so one renderer can drive both modes instead of
        // the player branching on which backend it happens to be talking to. `mixedFrom` is deliberately
        // absent: this round a TV has no muxer (media3 1.4.1 only — no ffmpeg, no muxer dependency in the
        // app), and an invented pairing is a promise the serve path cannot keep. `mixBlocked` says which
        // party is missing, naming the backend rather than implying machinery we do not have.
        val chosenFacts = factsOf(cand, prepared?.name, prepared?.hash)
        val levels = QualityFacts.tiersOffered(alternates.map { factsOf(it, null, null) })
        out.put("quality", jsonOf(QualityFacts.qualityBody(
            current = chosenFacts,
            askedTier = pinTier,
            auto = pinTier == null,
            unavailable = null,
            offered = levels,
            copies = alternates.size,
            mixBlocked = QualityFacts.MIX_STANDALONE,
        )))
        return out
    }

    /**
     * What can honestly be said about one copy's picture, in the hub's key names. The engine's own filename
     * for a torrent this TV accepted beats any add-on label, because it is what the file is called rather
     * than what a row claimed; a counted swarm comes from this device's session when it holds one, and
     * [SeatLiveness.UNKNOWN] stays `null` on the wire instead of becoming a confident zero.
     */
    private fun factsOf(src: Source, realName: String? = null, hashHint: String? = null): QualityFacts.Facts {
        var peers = src.seeds
        // A swarm this TV is holding itself is a measurement; an add-on's seeder figure is a cached claim.
        // Only the first upgrades an unknown, and only for the copy whose hash we were given.
        if (peers == SeatLiveness.UNKNOWN && !hashHint.isNullOrBlank()) {
            val seen = try { (TorrentEngine.progressOf(hashHint)["seeds"] as? Int) ?: SeatLiveness.UNKNOWN }
            catch (t: Throwable) { SeatLiveness.UNKNOWN }
            if (seen != SeatLiveness.UNKNOWN) peers = seen
        }
        return QualityFacts.describe(
            label = src.label,
            quality = src.quality,
            filename = realName,
            peersRaw = if (peers == SeatLiveness.UNKNOWN) null else peers,
        )
    }

    /** A Map answer as JSON, with Java nulls written as explicit JSON nulls rather than dropped keys. */
    private fun jsonOf(values: Map<String, Any?>): JSONObject {
        val out = JSONObject()
        for ((k, v) in values) out.put(k, v ?: JSONObject.NULL)
        return out
    }

    /** The picture level kept for this show on this profile, or "" when the viewer left it on auto. */
    private fun storedPin(profileId: String?, address: String): String {
        val who = profileId ?: "default"
        val key = QualityFacts.titleKey(address)
        return synchronized(lock) {
            readProfilePrefs(who).optJSONObject("qualityPins")?.optString(key, "") ?: ""
        }
    }

    /**
     * Keep a pressed level for the show rather than for one file in it, and let `auto` clear it. Written
     * through the same profile-prefs store the settings screen uses, so a pin belongs to the household that
     * set it and travels with the profile.
     */
    private fun rememberPin(profileId: String?, address: String, askedTier: String) {
        if (askedTier.isBlank() || profileId.isNullOrEmpty()) return
        val who = profileId
        val key = QualityFacts.titleKey(address)
        val tier = QualityFacts.parseTier(askedTier)
        synchronized(lock) {
            val prefs = readProfilePrefs(who)
            val pins = prefs.optJSONObject("qualityPins") ?: JSONObject()
            if (tier == null) pins.remove(key) else pins.put(key, tier)
            prefs.put("qualityPins", pins)
            writeProfilePrefs(who, prefs)
        }
    }

    /**
     * The copies this TV could try next, in the shape the player's failover reads. A standalone panel
     * answered a failed press with `tried[]` alone; the player drives "next copy" from `alternatives[]`, so
     * a stalled first copy left the viewer with one dead title where the hub shows six live copies and a
     * button for each, carrying the opaque id used by the same playback resolver.
     */
    private fun alternativesJson(all: List<Source>, chosen: Source?): JSONArray {
        val out = JSONArray()
        val seen = HashSet<String>()
        for (src in all) {
            if (chosen != null && src.id == chosen.id) continue
            if (!seen.add(srcKey(src))) continue
            out.put(JSONObject()
                .put("id", src.id)
                .put("provider", src.provider)
                .put("label", src.label)
                .put("kind", src.kind)
                // The add-on's own words about size, kept under a name that says so. The alias this used to
                // also go out under — `quality` — is retired on this backend: audio-pref switched the row's
                // prose to read `playlistQuality` with `label` then `provider` behind it (`c9a0855`, proven on
                // device where one row shows the scraped name and its neighbour, which has no such field, still
                // renders its old label), and nothing on a television now asks a row for `quality`. Keeping it
                // would have preserved exactly the overload this parity pass was run to end: one word meaning a
                // scraped label on a row and the decision object at the top of the same answer.
                .put("playlistQuality", src.quality)
                .put("mode", src.mode)
                .put("sizeBytes", src.sizeBytes)
                .put("score", src.score)
                // The facts the hub puts beside every copy: which band this picture really is, where that
                // was learned, how the print was made, and how many peers are answering it. A standalone
                // row used to offer none of it, so the sheet task-10 asked for could not be drawn on a TV
                // that plays by itself even once the screen existed.
                .apply {
                    // An explicit JSON null, not an absent key: "nobody counted this swarm" has to
                    // read the same way on both backends, or a client cannot tell unknown from unstated.
                    QualityFacts.rowFacts(factsOf(src)).forEach { (k, v) -> put(k, v ?: JSONObject.NULL) }
                }
                .put("why", JSONArray(src.why)))
            if (out.length() >= ALT_LIST_MAX) break
        }
        return out
    }

    /** The `source` a client names: an object (native player) or a plain label string (older screens). */
    private fun wantedSource(body: JSONObject): JSONObject? {
        body.optJSONObject("source")?.let { return it }
        val label = s(body, "source", "").trim().ifBlank { s(body, "provider", "").trim() }
        return if (label.isBlank()) null else JSONObject().put("label", label)
    }

    /** Sources this client already tried, lowercased for a forgiving comparison. */
    private fun exclusions(arr: JSONArray?): Set<String> {
        if (arr == null) return emptySet()
        val out = HashSet<String>()
        for (i in 0 until arr.length()) {
            val v = arr.optString(i, "").trim().lowercase()
            if (v.isNotBlank()) out.add(v)
        }
        return out
    }

    private fun variantJson(identity: String, v: LiveVariant, all: List<LiveVariant>): JSONObject {
        val index = all.indexOf(v)
        val label = liveLabel(v, index, all.size)
        return JSONObject()
            .put("id", "live:" + Integer.toHexString((identity + "|" + v.url).hashCode()))
            .put("provider", "live")
            .put("label", label)
            .put("kind", v.kind)
            .put("quality", v.quality)
            .put("mode", "direct")
            .put("score", if (liveHealth.workingUrl(identity) == v.url) 10.0 else 0.0)
    }

    /**
     * What a live host often demands before it answers: a browser-shaped user agent and a referer from
     * its own origin. The hub sends the same pair; without them a great many feeds return 403 while
     * the playlist still looks healthy.
     */
    private fun liveHeaders(url: String): JSONObject = JSONObject()
        .put("User-Agent", LiveHealth.UA)
        .put("Referer", LiveHealth.originOf(url) + "/")

    fun prefsJson(profileId: String?): JSONObject {
        val who = profileId ?: "default"
        return JSONObject().put("profile", who).put("prefs", wirePrefs(who))
    }

    fun setPrefsJson(values: JSONObject, profileId: String?): JSONObject = synchronized(lock) {
        val who = profileId ?: "default"
        val patch = values.optJSONObject("prefs") ?: values
        val merged = readProfilePrefs(who)
        for (key in patch.keys()) {
            if (key == "profile" || key == "profileId") continue
            if (key !in setOf("appearance", "live", "rows")) {
                merged.put(key, patch.opt(key))
                continue
            }
            val supplied = patch.optJSONObject(key) ?: continue
            val previous = merged.optJSONObject(key) ?: JSONObject()
            if (key == "appearance") {
                val theme = supplied.optString("theme").trim()
                if (supportsWebTheme(theme)) previous.put("theme", theme)
                val zoom = supplied.opt("textScale") as? Number
                if (zoom?.toDouble() in listOf(1.0, 1.15, 1.3, 1.5)) previous.put("textScale", zoom)
                val scale = supplied.opt("tubeCardScale") as? Number
                if (scale != null && scale.toDouble() == scale.toInt().toDouble() && scale.toInt() in 100..150) {
                    previous.put("tubeCardScale", scale.toInt())
                }
            } else {
                val keys = if (key == "live") listOf("only", "order", "hidden", "groupsHidden")
                    else listOf("order", "hidden")
                for (list in keys) supplied.optJSONArray(list)?.let { previous.put(list, JSONArray(ids(it).take(600))) }
            }
            merged.put(key, previous)
        }
        // The same inertness the hub gives a kids profile: a switch written for a child is stored off, so
        // no later read can conclude the dark-red zone is open for them.
        val target = profileList().firstOrNull { s(it, "id", "") == who }
        if (target != null && s(target, "kind", "").equals("kids", true)) merged.put("xxxEnabled", false)
        writeProfilePrefs(who, merged)
        if (patch.has("xxxEnabled") && !merged.optBoolean("xxxEnabled")) {
            val progress = readJson(progressFile)
            val bucket = progress.optJSONObject(who)
            if (bucket != null) {
                val hidden = bucket.keys().asSequence().filter {
                    bucket.optJSONObject(it)?.optBoolean("adultContent") == true || !visibleRecord(who, it)
                }.toList()
                hidden.forEach(bucket::remove)
                if (hidden.isNotEmpty()) writeJson(progressFile, progress)
            }
        }
        JSONObject().put("profile", who).put("prefs", wirePrefs(who))
    }

    /**
     * The shape a hub's `/app/v1/prefs` answers with, not the raw sparse file: quality steps a
     * settings screen can draw, the size/bitrate ceilings those steps imply, and the adult switch.
     * A page that gets only what the viewer typed cannot draw a single control, which is exactly what
     * happened before this existed.
     */
    private fun wirePrefs(profileId: String): JSONObject {
        val profile = profileList().firstOrNull { s(it, "id", "") == profileId }
        val out = effectivePrefs(profile ?: JSONObject())
        val kids = profile?.let { s(it, "kind", "").equals("kids", true) } == true
        val asked = s(out, "qualityCap", "").trim()
        val cap = when (asked.lowercase()) {
            "auto", "any", "highest", "off" -> "auto"
            "4k", "2160p", "uhd" -> "4k"
            "1080p", "1080", "fullhd", "fhd" -> "1080p"
            "720p", "720", "hd" -> "720p"
            "480p", "480", "sd" -> "480p"
            else -> if (kids) "720p" else "1080p"
        }
        val level = when (cap) {
            "480p" -> 2 to 2
            "720p" -> 3 to 4
            "1080p" -> 4 to 8
            "4k" -> 5 to 25
            else -> 99 to 25
        }
        val size = when {
            out.has("maxSizeGB") && out.optDouble("maxSizeGB", 0.0) > 0 -> out.optDouble("maxSizeGB")
            else -> level.second.toDouble()
        }
        val bitrate = when {
            out.has("maxBitrateMbps") && out.optDouble("maxBitrateMbps", 0.0) > 0 -> out.optDouble("maxBitrateMbps")
            level.first == 2 -> 4.0
            level.first == 3 -> 8.0
            else -> 0.0
        }
        out.put("qualityCap", cap)
        out.put("qualityCapAsked", if (asked.isBlank()) JSONObject.NULL else asked)
        out.put("quality", if (s(out, "quality", "") == "lowest") "lowest" else "highest")
        out.put("preferAdaptive", out.optBoolean("preferAdaptive", true))
        out.put("maxSizeGB", size)
        out.put("maxBitrateMbps", if (bitrate > 0) bitrate else JSONObject.NULL)
        out.put("maxSizeBytes", Math.round(size * 1e9))
        out.put("maxFileSizeBytes", Math.round(size * 1e9))
        out.put("maxBitrate", Math.round(bitrate * 1e6))
        // A child's switch is inert here exactly as on the hub (core/prefs.js): never reported on.
        out.put("xxxEnabled", if (kids) false else out.optBoolean("xxxEnabled", false))
        out.put("qualityLevels", JSONArray(listOf("auto", "4k", "1080p", "720p", "480p")))
        return out
    }

    /**
     * The addons this TV has been told about, reported the way a hub reports its own: what each one is,
     * whether it is switched on, which resources its manifest declares. `error` says what is not working in
     * the owner's own words: the manifest is not fetched yet, or it did not answer. A TV keeps no per-addon
     * tally of what it streamed, so it does not invent one.
     */
    fun addonsJson(): JSONArray {
        val out = JSONArray()
        for (spec in addonSpecs(includeDisabled = true)) out.put(addonStats(spec))
        return out
    }

    private fun addonStats(spec: AddonSpec): JSONObject {
        val am = addons.manifest(spec, wait = false, ttlMs = ttlMs())
        val kind = when {
            am == null -> "video"
            am.catalogs.any { communityType(s(it, "type", "")) == "tv" } -> "channel"
            am.catalogs.any { communityType(s(it, "type", "")) != null } -> "title"
            else -> "video"
        }
        return JSONObject()
            .put("id", spec.id)
            .put("name", publicAddonName(spec))
            .put("native", false)   // nothing on a TV was shipped by a build: the owner typed every URL
            .put("provenance", "manual")
            .put("enabled", spec.enabled)
            .put("kind", kind)
            .put("resources", JSONArray(resourceNames(am)))
            .put("catalogs", am?.catalogs?.size ?: 0)
            .put("error", if (am == null) "manifest not fetched yet" else JSONObject.NULL)
    }

    private fun resourceNames(am: AddonManifest?): List<String> = am?.resources?.keys?.sorted() ?: emptyList()

    /** A label may be useful in Settings; an endpoint or a configuration string never is. */
    private fun publicAddonName(spec: AddonSpec): String {
        val name = spec.name.trim()
        if (name.isBlank() || name.contains("://") || name.startsWith("magnet:", true) ||
            Regex("(?:token|secret|password|api[_-]?key|config)=", RegexOption.IGNORE_CASE).containsMatchIn(name)
        ) return "Advanced manual source"
        return name.take(80)
    }

    /** One addon's report, found by the id or the URL a caller used. */
    private fun addonStatsFor(which: String): JSONObject? =
        addonSpecs(includeDisabled = true).firstOrNull {
            it.id == which || it.manifestUrl.trim() == which.trim() || slug(it.manifestUrl) == which
        }?.let { addonStats(it) }

    // ---- add-on control surface ----------------------------------------------------------------
    // The four shapes a hub serves over /app/v1/addons — configureInfo, setConfig, discoverAddons and
    // shelfReport (hub/core/addons.js:2691-2849) — answered here from what this TV can see, so one front end
    // manages sources whichever box is answering. Key names match the hub exactly
    // (scripts/check-addon-control-parity.mjs fails when either side drifts); the values stay honest, because
    // a television has no built-in sources to mark and no hours-old rate-limit ledger to read.

    private fun findSpec(which: String): AddonSpec? =
        addonSpecs(includeDisabled = true).firstOrNull {
            it.id == which || it.manifestUrl.trim() == which.trim() || slug(it.manifestUrl) == which
        }

    private fun hostOfSpec(url: String): String = try { java.net.URI(url).host.orEmpty() } catch (e: Exception) { "" }

    /**
     * What configuring this source would involve: its host, the options it currently carries (masked, because
     * a screenshot of Settings travels), the page that would produce new ones, and what it can answer for.
     */
    /**
     * `reveal` is a deliberate flag on the route (`GET …/configure?reveal=1`), not something inferred from
     * who is asking. A Settings screen renders this answer into a list a screenshot can carry, so values
     * that look like credentials come back masked by default; the person typing an API key can ask to see
     * what is actually stored. The hub answers the same contract the same way (`addons.configureInfo(id,
     * { reveal })`), and both halves must agree or `/app/v1` means two things depending on which backend
     * the television reached.
     */
    fun addonConfigureJson(which: String, reveal: Boolean = false): JSONObject? {
        val spec = findSpec(which) ?: return null
        val segs = AddonConfig.optionSegments(spec.manifestUrl)
        val masked = if (reveal) segs else segs.map { AddonConfig.redactSegment(it) }
        val am = addons.manifest(spec, wait = false, ttlMs = ttlMs())
        val prefixes = am?.body?.optJSONArray("idPrefixes") ?: JSONArray()
        return JSONObject()
            .put("id", spec.id)
            .put("name", publicAddonName(spec))
            .put("host", hostOfSpec(spec.manifestUrl))
            .put("enabled", spec.enabled)
            .put("native", false)          // every source on a TV was typed by a person
            .put("configurable", true)
            .put("configPage", configPageAddress(spec.manifestUrl, segs))
            .put("options", JSONArray(masked))
            .put("secretsHidden", !reveal && masked != segs)
            .put("idPrefixes", prefixes)
            .put("resources", JSONArray(resourceNames(am)))
            .put("lastError", if (am == null) "manifest not fetched yet" else JSONObject.NULL)
    }

    /** `https://host/<options>/configure` — the page that hands back the option path. */
    private fun configPageAddress(manifestUrl: String, segs: List<String>): String = try {
        val u = java.net.URI(manifestUrl)
        val joined = segs.joinToString("/")
        java.net.URI(u.scheme, u.authority, (if (joined.isEmpty()) "" else "/$joined") + "/configure", null, null).toString()
    } catch (e: Exception) {
        ""
    }

    /**
     * Point one installed source at a new configuration. Nothing is written until the rebuilt address answers
     * as an add-on manifest, because the source that was working is on the shelf right now and a typo in a
     * configure box would take it away. The hub's rule, mirrored exactly: build the candidate, probe it, and
     * refuse with 422 rather than half-apply.
     */
    fun setAddonConfig(which: String, options: String?): JSONObject {
        val spec = findSpec(which)
            ?: return JSONObject().put("ok", false).put("status", 404).put("error", "no such addon").put("id", which)
        val before = spec.manifestUrl
        val built = AddonConfig.buildAddress(before, options)
        val verdict = if (built == null) AddonClient.Companion.AddressVerdict.MALFORMED
            else AddonClient.manifestAddressVerdict(built)
        val address = built?.let { AddonClient.manifestAddress(it) }
        if (address == null) {
            return JSONObject().put("ok", false).put("status", 400)
                .put("error", when (verdict) {
                    AddonClient.Companion.AddressVerdict.UNRESOLVED ->
                        "options build an address whose host is not reachable from this TV yet"
                    else -> "options must build a public HTTP(S) add-on manifest address"
                })
        }
        val beforeCaps = JSONArray(resourceNames(addons.manifest(spec, wait = false, ttlMs = ttlMs())))
        val probe = AddonSpec(spec.id + "-probe", "probe", address, true)
        val manifest = addons.manifest(probe, wait = true, ttlMs = 0)
        if (manifest == null || (manifest.body.optString("id", "").isEmpty() &&
                manifest.body.optString("name", "").isEmpty() &&
                manifest.catalogs.isEmpty() && manifest.resources.isEmpty())) {
            // Nothing was written, so the source keeps answering exactly as it was.
            return JSONObject().put("ok", false).put("status", 422)
                .put("error", "those options do not answer as an add-on manifest")
        }
        if (!editAddon(which) { it.put("url", address) }) {
            return JSONObject().put("ok", false).put("status", 404).put("error", "no such addon").put("id", which)
        }
        refreshAddons()
        val after = findSpec(which)?.manifestUrl ?: address
        return JSONObject()
            .put("ok", true)
            .put("changed", before != after)
            .put("before", AddonConfig.redactUrl(before))
            .put("after", AddonConfig.redactUrl(after))
            .put("capabilities", JSONObject()
                .put("before", beforeCaps)
                .put("after", JSONArray(resourceNames(addons.manifest(
                    AddonSpec(spec.id, spec.name, after, spec.enabled), wait = false, ttlMs = 0)))))
            // A person just typed these options; showing them back masked would read as "the key did not
            // take". The hub reveals on its own write answer for the same reason (addons.js:2778).
            .put("addon", addonConfigureJson(which, reveal = true))
    }

    /**
     * The community half of the protocol: installed sources may publish catalogs of type `addon`, and those
     * lists are where the sources people actually share live. Rows are marked unreviewed because they answer
     * to whoever runs that host — a hub's curated registry answers to a repository, and this TV has no such
     * thing. Addresses already installed are filtered out so the list does not offer the same source twice.
     */
    fun discoverAddonsJson(query: String, limit: Int): JSONArray {
        val found = JSONArray()
        val seen = HashSet<String>()
        for (spec in addonSpecs()) AddonClient.canonicalManifestUrl(spec.manifestUrl)?.let { seen += it }
        var asks = 0
        for (spec in addonSpecs()) {
            val am = addons.manifest(spec, wait = true, ttlMs = ttlMs()) ?: continue
            for (cat in am.catalogs.filter { s(it, "type", "") == "addon" }) {
                if (asks++ >= 12) break
                val searchable = cat.optJSONArray("extra")?.let { extra ->
                    (0 until extra.length()).any { extra.optString(it) == "search" }
                } == true
                val extra = if (query.isNotBlank() && searchable) "search=$query" else ""
                val metas = addons.catalog(am, "addon", cat.optString("id", ""), extra, wait = true, ttlMs = ttlMs())
                    ?: continue
                for (i in 0 until metas.length()) {
                    val item = metas.optJSONObject(i) ?: continue
                    val manifestUrl = s(item, "url", "")
                    if (!Regex("/manifest\\.json$", RegexOption.IGNORE_CASE).containsMatchIn(manifestUrl)) continue
                    val canonical = AddonClient.canonicalManifestUrl(manifestUrl) ?: continue
                    if (seen.contains(canonical)) continue
                    seen += canonical
                    found.put(JSONObject()
                        .put("id", s(item, "id", canonical))
                        .put("name", s(item, "name", hostOfSpec(manifestUrl)))
                        .put("version", if (s(item, "version", "").isBlank()) JSONObject.NULL else s(item, "version", ""))
                        .put("description", s(item, "description", "").take(300))
                        .put("manifestUrl", manifestUrl)
                        .put("reviewed", false)
                        .put("discoveredFrom", spec.id)
                        .put("types", item.optJSONArray("types") ?: JSONArray()))
                    if (found.length() >= limit) return found
                }
            }
        }
        return found
    }

    /**
     * What each source is doing right now and what this box already holds for it — the shelf a viewer reads
     * before pressing Play. `state` comes from the last thing the host actually said to this TV: 401/403/429 is
     * `refusing`, a connect that never completed is `unreachable`, anything else with a manifest behind it is
     * `answering`. A television keeps no hours-long ledger, so `quietMs` is the backoff that refusal bought,
     * not a promise about the rest of the evening.
     */
    fun shelfJson(): JSONArray {
        val now = System.currentTimeMillis()
        val rows = addons.cacheRows()
        val outcomes = addons.hostOutcomes()
        val out = JSONArray()
        for (spec in addonSpecs(includeDisabled = true)) {
            val host = hostOfSpec(spec.manifestUrl)
            val mine = rows.filter { host.isNotEmpty() && it.url.contains(host) }
            val am = addons.manifest(spec, wait = false, ttlMs = ttlMs())
            val refused = outcomes[host]?.first ?: 0L
            val silent = outcomes[host]?.second ?: 0L
            out.put(JSONObject()
                .put("id", spec.id)
                .put("name", publicAddonName(spec))
                .put("host", host)
                .put("enabled", spec.enabled)
                .put("native", false)
                .put("state", when {
                    refused > now -> "refusing"
                    am == null && silent > now -> "unreachable"
                    am == null -> "unreachable"      // nothing has ever answered for this source
                    else -> "answering"
                })
                .put("quietMs", maxOf(0L, maxOf(refused, silent) - now))
                .put("cachedAnswers", mine.size)
                .put("cachedStreamAnswers", mine.count { it.url.contains("/stream/") })
                .put("oldestAnswerMin", if (mine.isEmpty()) JSONObject.NULL
                    else ((now - mine.minOf { it.at }) / 60000L))
                .put("freshestAnswerMin", if (mine.isEmpty()) JSONObject.NULL
                    else ((now - mine.maxOf { it.at }) / 60000L))
                .put("streamTtlMin", minOf(ttlMs(), AddonClient.TTL_MS) / 60000L))
        }
        return out
    }

    // ---- the owner's addons -------------------------------------------------------------------
    // Same verbs as the hub's own addon routes, answered here from the settings file: an installed
    // addon is a URL the owner typed, and nothing about it is decided by a build.

    /**
     * Take an addon by URL, checked the way a hub checks one. An address that is not http(s) is refused; an
     * address already installed is not installed twice; the manifest is read before the owner is told it
     * worked, because a TV that accepted a dead URL would show an empty shelf and never say why. The address
     * is stored the way a hub stores it, with the manifest file named, so the same URL means the same addon on
     * either backend.
     */
    fun addAddon(url: String, name: String = ""): JSONObject {
        // The launcher hands `--es addon_url` to this function on the main thread. Reading a manifest is a
        // network call and the old form resolved the host first, so a cold resolver cost the interface a
        // stall measured in seconds before the shelf had even drawn — and when the lookup failed the
        // install was refused with "must use a public HTTP(S) address", about an address that was fine.
        // Off the main thread the same work runs unchanged; on it, the answer is "installing" and the log
        // line says what actually happened.
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            Thread({
                val r = addAddonNow(url, name)
                // Redacted, not raw: the address may carry its credential in a path option, and
                // logcat is readable by any app on this TV.
                Log.i("ScenixAddon", "background install of ${AddonConfig.redactUrl(url.trim())}: " +
                    r.optString("error", "added"))
            }, "scenix-addon-install").apply { isDaemon = true; start() }
            return JSONObject().put("installing", true).put("url", url.trim())
        }
        return addAddonNow(url, name)
    }

    private fun addAddonNow(url: String, name: String = ""): JSONObject = synchronized(lock) {
        val verdict = AddonClient.manifestAddressVerdict(url)
        val address = AddonClient.manifestAddress(url)
            ?: return JSONObject().put("error", when (verdict) {
                AddonClient.Companion.AddressVerdict.MALFORMED -> "source is not a usable HTTP(S) address"
                else -> "source is on a private or reserved network this TV will not fetch from"
            })
        if (verdict == AddonClient.Companion.AddressVerdict.UNRESOLVED) {
            // Say which it was, because the distinction is the whole point: the address is accepted and
            // its every request is still resolved and re-checked before a socket opens.
            Log.i("ScenixAddon", "address for $address could not be resolved right now; accepting and verifying on first fetch")
        }
        val arr = settings().optJSONArray("addons") ?: JSONArray()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (sameAddress(s(o, "manifest", s(o, "url", "")), address)) {
                return JSONObject().put("error", "already installed").put("id", slug(address))
            }
        }
        val spec = AddonSpec(slug(address), name.trim(), address, true)
        if (addons.manifest(spec, wait = true, ttlMs = 0) == null) {
            return JSONObject().put("error", "manifest not reachable")
        }
        val entry = JSONObject().put("url", address)
        if (name.isNotBlank()) entry.put("name", name.trim())
        arr.put(entry)
        writeAddonEntries(arr)
        JSONObject().put("addon", addonStats(spec))
    }

    /**
     * An add-on address is judged by its shape and its host — no lookup, because a lookup here used to run
     * on the main thread at startup and reported a cold resolver as an invalid source. The first fetch
     * resolves and checks every answer again before it opens a socket.
     */
    private fun manifestAddress(url: String): String? = AddonClient.manifestAddress(url)

    /** Internal source mutations use this narrow writer; generic Settings writes cannot smuggle URLs. */
    private fun writeAddonEntries(entries: JSONArray) = synchronized(lock) {
        val merged = settings()
        merged.put("addons", entries)
        writeJson(settingsFile, merged)
    }

    private fun sameAddress(a: String, b: String): Boolean =
        a.trim().trimEnd('/').lowercase() == b.trim().trimEnd('/').lowercase()

    /** Switch one addon on or off, matched by id or by the URL it was given. */
    fun setAddonEnabled(which: String, enabled: Boolean): JSONObject? =
        if (editAddon(which) { it.put("enabled", enabled) }) addonStatsFor(which) else null

    /** Forget an addon entirely, and say which went. Its cached answers stay until the cache is cleared. */
    fun removeAddon(which: String): String? {
        val kept = JSONArray()
        val arr = settings().optJSONArray("addons") ?: JSONArray()
        var removed = false
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (matchesAddon(o, which)) removed = true else kept.put(o)
        }
        if (!removed) return null
        writeAddonEntries(kept)
        return which
    }

    private fun editAddon(which: String, patch: (JSONObject) -> Unit): Boolean = synchronized(lock) {
        val arr = settings().optJSONArray("addons") ?: return false
        var hit = false
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (matchesAddon(o, which)) {
                patch(o)
                hit = true
            }
        }
        if (!hit) return false
        writeAddonEntries(arr)
        return true
    }

    private fun matchesAddon(o: JSONObject, which: String): Boolean {
        val url = s(o, "manifest", s(o, "url", "")).trim()
        return s(o, "id", "") == which || url == which.trim() || slug(url) == which
    }

    /**
     * The languages a profile listens in — what a hub falls back to when a subtitle request names none, and
     * so what this backend falls back to as well.
     */
    fun subtitleLanguages(profileId: String?): List<String> {
        val who = profileId ?: "default"
        val p = profileList().firstOrNull { s(it, "id", "") == who } ?: return emptyList()
        return effectivePrefs(p).optStringList("audioLanguages")
    }

    /**
     * `GET /app/v1/subs/<identity>?lang=<the profile's subtitle languages>` — subtitles the installed
     * addons offer, in the profile's languages, asked one language at a time because that is how this
     * protocol addresses them. An addon that has no subtitles resource is not asked at all.
     */
    fun subsJson(identity: String, langs: List<String>, type: String?): JSONArray {
        val out = JSONArray()
        val t = communityType(type ?: knownType(identity) ?: "movie") ?: return out
        val seen = LinkedHashSet<String>()
        for (am in addonManifests()) {
            if (!am.has("subtitles") || !addressableBy(identity, am.spec.id)) continue
            for (lang in langs) {
                val arr = addons.subtitles(am, t, remoteIdFor(identity, am.spec.id), lang, wait = true, ttlMs = ttlMs())
                    ?: continue
                for (i in 0 until arr.length()) {
                    val sub = arr.optJSONObject(i) ?: continue
                    val url = s(sub, "url", "")
                    if (url.isBlank() || !seen.add(url)) continue
                    out.put(
                        JSONObject()
                            .put("id", s(sub, "id", "$identity-$lang"))
                            .put("addon", am.spec.name)
                            .put("lang", s(sub, "lang", lang))
                            .put("url", url)
                            .put("label", s(sub, "name", "")),
                    )
                }
            }
        }
        return out
    }

    fun readProgressJson(profileId: String?, identity: String): JSONObject = synchronized(lock) {
        val who = profileId ?: "default"
        val entry = readJson(progressFile).optJSONObject(who)?.optJSONObject(identity)
        val allowed = visibleRecord(who, identity) && (entry?.optBoolean("adultContent") != true || adultContentEnabled(who))
        JSONObject().put("ok", true).put("identity", identity)
            .put("progress", if (allowed) entry ?: JSONObject.NULL else JSONObject.NULL)
    }

    fun progressJson(body: JSONObject): JSONObject = synchronized(lock) {
        val who = s(body, "profile", "default").ifBlank { "default" }
        val identity = s(body, "identity", "")
        if (identity.isBlank()) return JSONObject().put("error", "identity required")
        val media = seedFromLibrary(identity) ?: body.optJSONObject("item")?.let(Item::from)
        if (!visibleRecord(who, identity, media ?: Item(identity = identity, title = body.optString("title")))) return JSONObject().put("error", "Title unavailable for this profile")
        val root = readJson(progressFile)
        val forWho = root.optJSONObject(who) ?: JSONObject()
        val previous = forWho.optJSONObject(identity)
        val previousEpisode = previous?.optJSONObject("episode")
        val addressed = body.optJSONObject("episode") ?: body
        val season = addressed.optInt("season")
        val number = addressed.optInt("episode")
        val hasEpisode = season > 0 && number > 0
        val switchedEpisode = hasEpisode && previousEpisode != null &&
            (season != previousEpisode.optInt("season") || number != previousEpisode.optInt("episode"))
        val entry = if (hasEpisode) JSONObject().put("season", season).put("episode", number)
            .put("title", addressed.optString("title")) else previousEpisode
        val oldPosition = previous?.optLong("positionMs") ?: 0L
        val position = body.optLong("positionMs", if (switchedEpisode) 0L else oldPosition).coerceAtLeast(0L)
        val duration = body.optLong("durationMs").takeIf { it > 0L }
            ?: previous?.optLong("durationMs")?.takeUnless { switchedEpisode } ?: 0L
        val watched = body.optLong("watchedMs", position).coerceAtLeast(0L)
        val next = JSONObject().put("positionMs", position).put("watchedMs", watched)
            .put("durationMs", duration).put("episode", entry ?: JSONObject.NULL)
            .put("updatedAt", System.currentTimeMillis())
        if (media?.let(::isAdultContent) == true || previous?.optBoolean("adultContent") == true) next.put("adultContent", true)
        val dismissedAt = previous?.optLong("dismissedAt") ?: 0L
        if (dismissedAt > 0L && !switchedEpisode && position <= oldPosition) next.put("dismissedAt", dismissedAt)
        forWho.put(identity, next)
        root.put(who, forWho)
        writeJson(progressFile, root)
        rememberItem(body.optJSONObject("item"))
        JSONObject().put("ok", true).put("identity", identity).put("progress", next)
    }

    /**
     * "Remove from Continue watching": keep the position and hide the tile until playback advances.
     */
    fun dismissJson(body: JSONObject): JSONObject = synchronized(lock) {
        val who = s(body, "profile", "default").ifBlank { "default" }
        val identity = s(body, "identity", "")
        if (identity.isBlank()) return JSONObject().put("error", "identity required")
        val root = readJson(progressFile)
        val forWho = root.optJSONObject(who) ?: return JSONObject().put("ok", true).put("dismissed", false)
        val entry = forWho.optJSONObject(identity) ?: return JSONObject().put("ok", true).put("dismissed", false)
        entry.put("dismissedAt", System.currentTimeMillis())
        root.put(who, forWho)
        writeJson(progressFile, root)
        JSONObject().put("ok", true).put("dismissed", true).put("identity", identity)
    }

    /** "Start over": rewind the record to never-started. Run before seeking, exactly like the hub. */
    fun resetProgressJson(body: JSONObject): JSONObject = synchronized(lock) {
        val who = s(body, "profile", "default").ifBlank { "default" }
        val identity = s(body, "identity", "")
        if (identity.isBlank()) return JSONObject().put("error", "identity required")
        val root = readJson(progressFile)
        val forWho = root.optJSONObject(who) ?: JSONObject()
        val cur = forWho.optJSONObject(identity)
        val fresh = JSONObject()
            .put("positionMs", 0L).put("watchedMs", 0L).put("updatedAt", System.currentTimeMillis())
            .put("episode", cur?.opt("episode") ?: JSONObject.NULL)
        forWho.put(identity, fresh)
        root.put(who, forWho)
        writeJson(progressFile, root)
        JSONObject().put("ok", true).put("identity", identity).put("progress", fresh)
    }

    fun reactionJson(body: JSONObject): JSONObject = synchronized(lock) {
        val who = s(body, "profile", "default").ifBlank { "default" }
        val identity = s(body, "identity", "")
        if (identity.isBlank()) return JSONObject().put("error", "identity required")
        val reaction = s(body, "reaction", "")
        val root = readJson(reactionFile)
        val forWho = root.optJSONObject(who) ?: JSONObject()
        forWho.put(identity, reaction)
        root.put(who, forWho)
        writeJson(reactionFile, root)
        JSONObject().put("ok", true).put("identity", identity).put("reaction", reaction)
    }

    fun seenJson(body: JSONObject): JSONObject = synchronized(lock) {
        val who = s(body, "profile", "default").ifBlank { "default" }
        val identity = s(body, "identity", "")
        if (identity.isBlank()) return JSONObject().put("error", "identity required")
        val seen = body.optBoolean("seen", false)
        val root = readJson(reactionFile)
        val forWho = root.optJSONObject(who) ?: JSONObject()
        forWho.put(identity + ":seen", seen)
        root.put(who, forWho)
        writeJson(reactionFile, root)
        JSONObject().put("ok", true).put("identity", identity).put("seen", seen)
    }

    // ---- My List, on this box (standalone mode speaks the same /app/v1/list contract as the hub) --

    fun listJson(profileId: String?): JSONObject = synchronized(lock) {
        val who = profileId?.ifBlank { "default" } ?: "default"
        val visible = ids(readJson(listFile).optJSONArray(who)).filter { visibleRecord(who, it) }
        JSONObject().put("profile", who).put("ids", JSONArray(visible))
    }

    fun listPostJson(body: JSONObject): JSONObject = synchronized(lock) {
        val who = s(body, "profile", "default").ifBlank { "default" }
        val identity = s(body, "identity", "")
        if (identity.isBlank()) return JSONObject().put("error", "identity required")
        val root = readJson(listFile)
        val ids = root.optJSONArray(who) ?: JSONArray()
        val was = indexOfIdentity(ids, identity) >= 0
        val on = if (body.has("add")) body.optBoolean("add") else !was
        if (on && !visibleRecord(who, identity)) return JSONObject().put("error", "Title unavailable for this profile")
        if (on) {
            if (!was) ids.put(0, identity)
        } else if (was) {
            val next = JSONArray()
            for (i in 0 until ids.length()) if (i != indexOfIdentity(ids, identity)) next.put(ids.optString(i))
            root.put(who, next)
            writeJson(listFile, root)
            return JSONObject().put("ok", true).put("identity", identity).put("inList", false).put("ids", listJson(who).getJSONArray("ids"))
        }
        root.put(who, ids)
        writeJson(listFile, root)
        JSONObject().put("ok", true).put("identity", identity).put("inList", on).put("ids", listJson(who).getJSONArray("ids"))
    }

    private fun indexOfIdentity(ids: JSONArray, identity: String): Int {
        for (i in 0 until ids.length()) if (ids.optString(i) == identity) return i
        return -1
    }

    /** Drop every cached addon answer — what "Clear cached copies" in Settings does. */
    fun clearAddonCache() = addons.clearCache()

    /**
     * Ask every installed addon for its manifest right now, and report how many answered. Every other
     * path is cache-first, so this is what makes a freshly added addon fill the home screen instead of
     * waiting for the next visit to answer.
     */
    /**
     * Re-read every installed manifest and warm its catalogs. The home path is cache-only, so
     * installing an addon and immediately opening Home must not show an empty screen until the next
     * background pass: the first catalog fetch is kicked off here, and the next Home reload has it.
     */
    fun refreshAddons(): Int {
        var ok = 0
        for (spec in addonSpecs()) {
            val am = addons.manifest(spec, wait = true, ttlMs = ttlMs()) ?: continue
            ok++
            for (c in am.catalogs.take(MAX_CATALOGS_PER_ADDON)) {
                val type = communityType(s(c, "type", "movie")) ?: continue
                addons.catalog(am, type, s(c, "id", ""), "default", wait = false, ttlMs = ttlMs())
            }
        }
        return ok
    }

    // ---- rows ---------------------------------------------------------------------------------

    private data class LocalRow(
        val id: String, val title: String, val card: String,
        val order: Int, val scope: String, val items: List<Item>,
    )

    /** Which rows this backend has, before any profile's rules run. The manifest mirrors these ids. */
    private fun declaredRows(manifests: List<AddonManifest>): List<LocalRow> {
        val out = ArrayList<LocalRow>()
        out.add(LocalRow("continue", "Continue watching", "continue", 5, "all", emptyList()))
        out.add(LocalRow("justadded", "Recently added", "poster", 10, "all", emptyList()))
        if (settings().optJSONObject("live")?.optString("playlist")?.isNotBlank() == true) {
            out.add(LocalRow("live", "Live TV", "channel", 15, "all", emptyList()))
        }
        if (localLibrary.hasAccess(localTree())) {
            out.add(LocalRow("local", "Local files", "poster", 16, "all", emptyList()))
        }
        // The two section tabs are rows like any other, even when empty: the native Movies/Series grid
        // asks /app/v1/row/movies or /series, and a fresh install should answer "nothing yet" rather
        // than 404.
        out.add(LocalRow("movies", "Movies", "poster", 60, "all", emptyList()))
        out.add(LocalRow("series", "Series", "poster", 61, "all", emptyList()))
        var order = 20
        for (am in manifests) {
            for (c in am.catalogs.take(MAX_CATALOGS_PER_ADDON)) {
                val type = communityType(s(c, "type", "movie")) ?: continue
                out.add(
                    LocalRow(
                        id = rowIdFor(am, type, s(c, "id", "default")),
                        title = s(c, "name", am.spec.name),
                        card = "poster",
                        order = order++,
                        scope = "all",
                        items = emptyList(),
                    ),
                )
            }
        }
        return out
    }

    private fun rowIdFor(am: AddonManifest, type: String, catalogId: String): String =
        "addon:${am.spec.id}/$type/$catalogId"

    /**
     * The home rows. Cache-first by construction: [AddonClient] answers out of the on-device cache and
     * refreshes behind the caller, so this never waits on the network after the first cold fetch, and
     * an addon that is down costs one missing shelf rather than a hung screen.
     */
    private fun buildRows(profileId: String?): List<LocalRow> {
        val out = ArrayList<LocalRow>()
        val started = android.os.SystemClock.elapsedRealtime()
        val kidsAge = kidsCeiling(profileId)
        val adultContent = kidsAge < 0 && adultContentEnabled(profileId)
        fun visible(items: List<Item>) = gatedFor(items, kidsAge, adultContent)

        // Featured / hero row: the best titles this box knows — newest releases first, with match
        // and rating stamped — designed to sit behind a hero plate on the home screen.
        val library = visible(libraryItems())
        val featured = library.filter { it.poster?.isNotBlank() == true || it.backdrop?.isNotBlank() == true }
            .sortedByDescending { it.releasedAt }
            .sortedByDescending { it.match }
            .take(ROW_MAX)
        if (featured.isNotEmpty()) {
            out.add(LocalRow("featured", "Featured", "hero", 1, "all", featured))
        }

        // Continue watching: what this profile stopped, most recently stopped first. A tile the
        // viewer dismissed (dismissedAt) stays out until the next progress post rebuilds the entry.
        val who = profileId ?: "default"
        val progress = readJson(progressFile).optJSONObject(who)
        if (progress != null && progress.length() > 0) {
            val items = ArrayList<Item>()
            val names = ArrayList<String>()
            for (k in progress.keys()) names.add(k)
            names.sortByDescending { progress.optJSONObject(it)?.optLong("updatedAt") ?: 0L }
            for (identity in names.take(ROW_MAX)) {
                val entry = continueProgress(progress.optJSONObject(identity)) ?: continue
                val seed = seedFromLibrary(identity) ?: continue
                if (seed.type != "channel" && seed.live == null) items.add(seed.copy(progress = entry))
            }
            if (items.isNotEmpty()) out.add(LocalRow("continue", "Continue watching", "continue", 5, "all", items))
        }

        // My List: the shelf this person stocked themselves, newest first, same order the hub's
        // rows/mylist.js sends.
        val listIds = readJson(listFile).optJSONArray(who)
        if (listIds != null && listIds.length() > 0) {
            val items = ArrayList<Item>()
            for (i in 0 until minOf(listIds.length(), ROW_MAX)) {
                val seed = seedFromLibrary(listIds.optString(i)) ?: continue
                items.add(seed)
            }
            if (items.isNotEmpty()) out.add(LocalRow("mylist", "My List", "poster", 12, "all", items))
        }

        // Recently added: this app's own memory of what it has put on a shelf, newest first.
        val recentlyAdded = libraryItems().filter { it.addedAt > 0 }.sortedByDescending { it.addedAt }.take(ROW_MAX)
        if (recentlyAdded.isNotEmpty()) out.add(LocalRow("justadded", "Recently added", "poster", 10, "all", recentlyAdded))

        // Live TV: the household's hidden channels and groups were already removed by channelItems();
        // now the profile's own lineup and order, then health and the stable zap number. This is the
        // same order the hub's rows/live.js applies, so the remote walks the same wall on either host.
        //
        val profileLive = readProfilePrefs(who).optJSONObject("live")
        val liveChannels = profileLiveItems(visible(channelItems()), profileLive)
        if (liveChannels.isNotEmpty()) out.add(LocalRow("live", "Live TV", "channel", 15, "all", liveChannels))
        val local = localItems()
        if (local.isNotEmpty()) out.add(LocalRow("local", "Local files", "poster", 16, "all", local))

        val movies = library.filter { it.type == "movie" }
            .sortedByDescending { it.releasedAt }
        if (movies.isNotEmpty()) out.add(LocalRow("movies", "Movies", "poster", 60, "all", movies.take(300)))
        val series = library.filter { it.type == "series" }
            .sortedByDescending { it.releasedAt }
        if (series.isNotEmpty()) out.add(LocalRow("series", "Series", "poster", 61, "all", series.take(300)))

        // What tonight's sources actually did, counted per build. A rail that is missing because an
        // add-on has not answered yet is a different fact from a home that has nothing in it, and the
        // status line on the TV says the first one in counted words — "sources: 9/12" — never as a
        // socket's complaint.
        var asked = 0
        var answered = 0
        var silent = 0
        for (am in addonManifests()) {
            if (!am.has("catalog")) continue
            for (c in am.catalogs.take(MAX_CATALOGS_PER_ADDON)) {
                val type = communityType(s(c, "type", "movie")) ?: continue
                asked++
                val metas = addons.catalog(am, type, s(c, "id", ""), "default", wait = false, ttlMs = ttlMs())
                if (metas == null) {
                    // Nothing remembered for this rail and the source is not answering right now. It is
                    // one missing shelf out of the page, and the count is what the status line reports.
                    silent++
                    continue
                }
                answered++
                val items = itemsFromMetas(metas, am, type)
                if (items.isEmpty()) continue
                // Cinemeta's movie and series catalogs carry the same names ("Popular", "New"), and a
                // fresh install with the default sources on showed two "Popular" shelves side by side.
                // The second one says what it holds.
                val plain = s(c, "name", am.spec.name)
                val label = if (out.any { it.title == plain })
                    "$plain ${if (type == "series") "series" else if (type == "movie") "movies" else type}"
                else plain
                out.add(
                    LocalRow(
                        id = rowIdFor(am, type, s(c, "id", "default")),
                        title = label,
                        card = "poster",
                        order = 20 + out.size,
                        scope = "all",
                        items = items,
                    ),
                )
            }
        }

        // One tile per title across the whole page, the rule the hub applies for the same reason: a
        // second addon that knows the same film adds sources to the surviving tile, it does not add a
        // second copy of the same poster to the screen.
        //
        val seen = LinkedHashSet<String>()
        val merged = out.mapNotNull { row ->
            val items = visible(row.items)
                .filter { !row.id.startsWith("addon:") || seen.add(it.identity) }
            row.copy(items = items).takeIf { items.isNotEmpty() }
        }
        // One write for the whole page instead of one per rail. This is the step that puts tonight's
        // titles into this box's own memory; rewriting a full library once per shelf was seconds of
        // flash and JSON work spent before a single tile could be drawn.
        val rememberedAt = System.currentTimeMillis()
        rememberLibrary(merged.flatMap { it.items })
        Log.i(
            TAG, "shelf-perf: rows built ms=" + (android.os.SystemClock.elapsedRealtime() - started) +
                " shelves=" + merged.size + " items=" + merged.sumOf { it.items.size } +
                " sources-asked=$asked answered=$answered silent=$silent" +
                " remember-ms=" + (System.currentTimeMillis() - rememberedAt)
        )
        return merged.sortedBy { it.order }
    }

    /**
     * True when an item carries an adult/maturity label (R, NC-17, TV-MA, XXX, 18+) or its
     * row identity/tags say adult. Kids profiles must never see these; adult profiles only see
     * them when `xxxEnabled` is switched on in household settings.
     */
    private val explicitSource = Regex("porn|xxx|hentai|nsfw|erotica", RegexOption.IGNORE_CASE)
    private val explicitLabel = Regex("""\b(porn\w*|xxx|hentai|nsfw|hardcore|creampie\w*|blowjob\w*|explicit sex|adult only|late night|latenight)\b""", RegexOption.IGNORE_CASE)

    private fun isAdultContent(it: Item): Boolean {
        if (it.adultContent || explicitSource.containsMatchIn(it.identity.substringBefore(':'))) return true
        if (it.maturity.trim().uppercase() in setOf("R", "NC-17", "TV-MA", "XXX", "18+", "ADULT", "X")) return true
        return it.genres.any { isAdultGroupName(it) || it.equals("Erotic", true) || explicitLabel.containsMatchIn(it) }
            || explicitLabel.containsMatchIn(it.title) || explicitLabel.containsMatchIn(it.overview)
    }

    private fun visibleRecord(profile: String?, identity: String, supplied: Item? = null): Boolean {
        val item = seedFromLibrary(identity) ?: supplied ?: Item(identity = identity)
        return gatedFor(listOf(item), profile).isNotEmpty()
    }

    private fun itemsFromMetas(metas: JSONArray, am: AddonManifest, type: String): List<Item> {
        val out = ArrayList<Item>()
        for (i in 0 until metas.length()) {
            val m = metas.optJSONObject(i) ?: continue
            out.add(Item.from(itemFromMeta(m, am, type)))
        }
        return out
    }

    /**
     * One addon `meta` object -> the §1 item shape. The identity gains its namespace here, which is
     * what lets two addons that name the same film differently still land on one tile: `imdb:tt…` is
     * the shared key, an addon's own id is namespaced by that addon.
     */
    private fun itemFromMeta(m: JSONObject, am: AddonManifest, type: String): JSONObject {
        val remote = s(m, "id", "")
        val t = communityType(s(m, "type", type)) ?: type
        val released = parseIso(s(m, "released", ""))
        val declaredYear = m.optInt("year", 0)
        val year = if (declaredYear in 1888..2100) declaredYear else released?.let { yearOf(it) } ?: 0
        val rating = s(m, "imdbRating", "")
        val match = rating.toDoubleOrNull()?.let { (it * 10).roundToInt() } ?: 0
        val runtime = runtimeMs(s(m, "runtime", ""))
        val episodes = episodesFromMeta(m)
        val castArr = m.optJSONArray("cast")
        val cast = if (castArr != null) {
            (0 until castArr.length()).mapNotNull { i -> castArr.optString(i) }.filter { it.isNotBlank() }
        } else emptyList()
        val director = s(m, "director", "")
        val tagline = s(m, "tagline", "")
        val advisoriesArr = m.optJSONArray("advisories")
        val advisories = if (advisoriesArr != null) {
            (0 until advisoriesArr.length()).mapNotNull { i -> advisoriesArr.optString(i) }.filter { it.isNotBlank() }
        } else emptyList()
        return JSONObject()
            .put("identity", identityFor(remote, am.spec.id))
            .put("adultContent", m.optBoolean("adult") || m.optJSONObject("behaviorHints")?.optBoolean("adult") == true ||
                am.body.optJSONObject("behaviorHints")?.optBoolean("adult") == true || explicitSource.containsMatchIn(am.spec.id))
            .put("type", t)
            .put("title", s(m, "name", s(m, "title", "")))
            .put("year", year)
            .put("poster", s(m, "poster", ""))
            .put("backdrop", s(m, "background", s(m, "logo", "")))
            .put("logo", s(m, "logo", ""))
            .put("match", match)
            .put("rating", rating.toDoubleOrNull() ?: JSONObject.NULL)
            .put("ratingSource", "imdb")
            .put("genres", JSONArray(jsonStrings(m.optJSONArray("genres"))))
            .put("maturity", s(m, "maturity", s(m, "certification", "")))
            .put("languages", JSONArray(jsonStrings(m.optJSONArray("language"))))
            .put("overview", s(m, "description", ""))
            .put("tagline", tagline)
            .put("director", director)
            .put("cast", JSONArray(cast as List<*>))
            .put("advisories", JSONArray(advisories as List<*>))
            .put("releasedAt", released ?: 0L)
            .put("durationMs", runtime ?: 0L)
            .put("addedAt", parseIso(s(m, "released", "")) ?: 0L)
            .put("episodes", JSONArray(episodes as List<*>))
    }

    /**
     * Episodes, when the addon lists them. Some addons publish a season/episode map, some publish
     * nothing; a series tile stays one tile either way, and the Play button names the earliest episode
     * it was told about.
     */
    private fun episodesFromMeta(m: JSONObject): List<JSONObject> {
        val out = ArrayList<JSONObject>()
        // One show, one seat: an addon that publishes the same list under two keys must not
        // count an episode twice, and the season/episode pair is the only address the Play path
        // can use (`<identity>:<season>:<episode>`, see playJson).
        val seats = HashSet<Pair<Int, Int>>()
        fun add(
            season: Int,
            number: Int,
            title: String,
            thumb: String = "",
            synopsis: String = "",
            releasedAt: Long = 0L,
        ) {
            if (season <= 0 || number <= 0) return
            if (!seats.add(season to number)) return
            out.add(
                JSONObject().put("season", season).put("episode", number).put("title", title)
                    .put("synopsis", synopsis)
                    .put("releasedAt", if (releasedAt > 0L) releasedAt else JSONObject.NULL)
                    .put("thumb", thumb)
            )
        }
        // The same text under whichever names an addon happens to use. Cinemeta says `thumbnail` and
        // `overview`; a community season map says `thumb` and `description`; the hub's own episode
        // records say `thumb` and `synopsis`. One read, three spellings, no field invented here.
        fun art(o: JSONObject): String = s(o, "thumbnail", s(o, "thumb", ""))
        fun blurb(o: JSONObject): String = s(o, "overview", s(o, "synopsis", s(o, "description", "")))
        fun airMs(o: JSONObject): Long {
            val stated = o.optLong("releasedAt", 0L)
            if (stated > 0L) return stated
            return parseIso(s(o, "released", s(o, "firstAired", s(o, "release", "")))) ?: 0L
        }
        // Some addons publish a season/episode map, some publish the flat episode list under
        // `episodes` and no `seasons` at all (the community soaps do exactly this). Read both;
        // answering zero for a show that HAS a published list is what read as "no episodes".
        val flat = m.optJSONArray("episodes")
        if (flat != null) {
            for (j in 0 until flat.length()) {
                val e = flat.optJSONObject(j) ?: continue
                val number = numberFromEpisode(s(e, "id", ""))
                val n = number ?: e.optInt("number", e.optInt("episode", 0))
                val season = e.optInt("season", seasonFromEpisode(s(e, "id", "")) ?: 0)
                add(season, n, s(e, "title", ""), art(e), blurb(e), airMs(e))
            }
        }
        val seasons = m.optJSONArray("seasons")
        if (seasons != null) {
            for (i in 0 until seasons.length()) {
                val season = seasons.optJSONObject(i) ?: continue
                val number = season.optInt("number", season.optInt("index", i + 1))
                val eps = season.optJSONArray("episodes") ?: continue
                for (j in 0 until eps.length()) {
                    val e = eps.optJSONObject(j) ?: continue
                    add(
                        number, e.optInt("number", j + 1),
                        s(e, "name", s(e, "title", "")), art(e), blurb(e), airMs(e)
                    )
                }
            }
        }
        // Cinemeta — the default source for every series on this TV — publishes neither key. Its
        // series meta carries the episode list under `videos`, one entry per episode as
        // `{id:"<imdb>:<season>:<episode>", name, season, number, episode, thumbnail, released}`;
        // the hub reads that same array and ships it as `episodes`. Reading only `episodes`/`seasons`
        // answered Game of Thrones with 0 episodes while the hub answered the same title with 73, and
        // the sibling join could not rescue it, because every sibling answer from the same addon is
        // thin in exactly the same way.
        // Season 0 entries are specials/extras and the hub leaves them out, so they stay out here too.
        val videos = m.optJSONArray("videos")
        if (videos != null) {
            for (j in 0 until videos.length()) {
                val v = videos.optJSONObject(j) ?: continue
                val idNumber = numberFromEpisode(s(v, "id", ""))
                val n = firstPositive(v, "number", "episode").takeIf { it > 0 } ?: idNumber ?: 0
                val season = v.optInt("season", seasonFromEpisode(s(v, "id", "")) ?: 0)
                add(season, n, s(v, "name", s(v, "title", "")), art(v), blurb(v), airMs(v))
            }
        }
        if (out.isEmpty() && s(m, "type", "") == "series") {
            Log.i(
                "ScenixLocalHub",
                "meta ${s(m, "id", "")} published no episodes: " +
                    "episodes=${m.optJSONArray("episodes")?.length() ?: "-"} " +
                    "seasons=${m.optJSONArray("seasons")?.length() ?: "-"} " +
                    "videos=${m.optJSONArray("videos")?.length() ?: "-"}"
            )
        }
        return out
    }

    /** The first of these keys that carries a positive integer, else 0. */
    private fun firstPositive(o: JSONObject, vararg keys: String): Int {
        for (k in keys) {
            val n = o.optInt(k, 0)
            if (n > 0) return n
        }
        return 0
    }

    /** A community episode id is often `<show>:<season>:<episode>`; read the numbers off it. */
    private fun seasonFromEpisode(id: String): Int? =
        Regex("""^(?:.*:)?(\d+):\d+$""").find(id)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it > 0 }

    private fun numberFromEpisode(id: String): Int? =
        Regex("""^.*:(\d+)$""").find(id)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it > 0 }

    private fun rowJson(r: LocalRow): JSONObject = JSONObject()
        .put("id", r.id).put("title", r.title).put("card", r.card).put("scope", r.scope).put("order", r.order)
        .put("items", JSONArray(r.items.map { itemJson(it) }))

    private fun itemJson(i: Item): JSONObject = JSONObject()
        .put("identity", i.identity).put("type", i.type).put("title", i.title).put("year", i.year)
        .put("adultContent", isAdultContent(i))
        .put("poster", i.poster ?: "").put("backdrop", i.backdrop ?: "").put("logo", i.logo ?: "")
        .put("match", i.match).put("maturity", i.maturity).put("durationMs", i.durationMs)
        .put("rating", if (i.rating > 0) i.rating else JSONObject.NULL)
        .put("ratingSource", i.ratingSource.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
        .put("genres", JSONArray(i.genres)).put("languages", JSONArray(i.languages))
        .put("addedAt", i.addedAt).put("releasedAt", i.releasedAt).put("inCinemas", i.inCinemas)
        .put("kids", i.kids)
        .put("tagline", i.tagline.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
        // The hub names this key `overview` and the detail page reads exactly that, so standalone must
        // answer the same word or the description is simply missing under every theme.
        .put("overview", i.overview)
        .put("director", i.director.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
        .put("cast", JSONArray(i.cast as List<*>))
        .put("advisories", JSONArray(i.advisories as List<*>))
        .put("subtitleLanguages", JSONArray(i.subtitleLanguages as List<*>))
        .put("inList", i.inList)
        .put("reaction", i.reaction.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
        .put("seen", i.seen)
        .put("progress", i.progress?.let { p ->
            JSONObject()
                .put("positionMs", p.positionMs).put("watchedMs", p.watchedMs)
                .put("durationMs", p.durationMs)
                .put("episode", p.episode?.let { JSONObject().put("season", it.season).put("episode", it.episode).put("title", it.title) } ?: JSONObject.NULL)
        } ?: JSONObject.NULL)
        .put("episodes", JSONArray(i.episodes.map { episodeJson(it) }))
        // A channel's health and zap number live on `live`, not on the item: the player reads
        // `item.live.number` for its station badge, and without this block every standalone channel
        // showed a zero in place of its number.
        .put("live", i.live?.let { l ->
            JSONObject()
                .put("now", l.now.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
                .put("quality", l.quality.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
                .put("number", if (l.number > 0) l.number else JSONObject.NULL)
                .put("health", l.health.takeIf { it.isNotBlank() } ?: "unknown")
                .put("checkedAt", if (l.checkedAt > 0) l.checkedAt else JSONObject.NULL)
                .put("latencyMs", if (l.latencyMs > 0) l.latencyMs else JSONObject.NULL)
                .put("error", l.error.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
        } ?: JSONObject.NULL)
        .put("sources", JSONArray(i.sources.map { sourceJson(it) }))

    /**
     * One episode as the hub spells it — `season, episode, title, synopsis, releasedAt, thumb`. The
     * detail page paints `thumb` on the episode tile and prints `synopsis` beside it, so a standalone
     * answer that ships only the numbers loses both, even when the addon knew them.
     */
    private fun episodeJson(e: Episode): JSONObject = JSONObject()
        .put("season", e.season).put("episode", e.episode).put("title", e.title)
        .put("synopsis", e.synopsis)
        .put("releasedAt", if (e.releasedAt > 0L) e.releasedAt else JSONObject.NULL)
        .put("thumb", e.thumb)

    private fun sourceJson(src: Source): JSONObject = JSONObject()
        .put("id", src.id)
        .put("provider", src.provider).put("label", src.label).put("kind", src.kind)
        .put("quality", src.quality).put("sizeBytes", src.sizeBytes).put("risk", src.risk)
        .put("mode", src.mode).put("score", src.score).put("why", JSONArray(src.why))
        // Same key the hub's sources[] carry, and the same honesty: null means nobody stated a swarm, 0 means
        // someone stated a dead one. A client that reads this list must not have to guess which backend made
        // it. See scripts/check-gateway-seam.mjs, which compares the two answers key by key.
        .put("seeders", if (src.seeds < 0) JSONObject.NULL else src.seeds)

    // ---- streams ------------------------------------------------------------------------------

    /** Keep exact stream URLs indexed by an opaque id so equal display labels can coexist. */
    private fun collectSources(address: String, type: String, wait: Boolean): List<Source> {
        val t = communityType(type) ?: return emptyList()
        val found = ArrayList<Source>()
        for (am in addonManifests()) {
            if (!am.has("stream") || !addressableBy(address, am.spec.id)) continue
            val streams = addons.streams(am, t, remoteIdFor(address, am.spec.id), wait, ttlMs = ttlMs()) ?: continue
            for (i in 0 until streams.length()) {
                val e = streams.optJSONObject(i) ?: continue
                val parsed = parseStream(e, am.spec.name) ?: continue
                val magnet = if (parsed.kind == "torrent") torrentUri(e) else null
                val locator = magnet ?: parsed.url
                val identity = JSONArray(listOf(am.spec.id, parsed.kind, locator, e.opt("fileIdx")))
                val id = "src" + digestHex(identity.toString().toByteArray()).take(20)
                found.add(parsed.copy(id = id, magnet = magnet))
            }
        }
        return rankSources(found)
    }

    /** A magnet in whichever field the addon chose, or a magnet built from a bare info hash. */
    private fun torrentUri(e: JSONObject): String? {
        val magnet = listOf(s(e, "externalUrl", ""), s(e, "url", ""), s(e, "magnet", ""))
            .firstOrNull { it.startsWith("magnet:", true) }
        if (magnet.isNullOrBlank()) {
            val hash = s(e, "infoHash", s(e, "hash", ""))
            if (!Regex("^[a-fA-F0-9]{40}$").matches(hash)) return null
            return withTrackers("magnet:?xt=urn:btih:$hash")
        }
        return withTrackers(magnet)
    }

    /**
     * A torrent index like Torrentio names only the info hash, and a magnet without a `tr=` line
     * must find the swarm through the DHT alone — on a television that means metadata arrives in
     * 10 s or never. The well-known announce servers ride on every bare magnet we mint, which is
     * how a phone app resolves the same torrent in one announce.
     */
    private fun withTrackers(magnet: String): String {
        if (magnet.contains("tr=", true)) return magnet
        return magnet + TRACKERS.joinToString("") { "&tr=$it" }
    }

    private fun srcKey(src: Source): String = src.id.ifBlank {
        "${src.provider}|${src.kind}|${src.quality}|${src.sizeBytes}|${src.label}"
    }

    // ---- live TV ----------------------------------------------------------------------------
    // The owner pastes an M3U URL; this parses it into the same channel objects the hub's live row
    // carries. The URL stays in the app's settings, and the parsed list is cached so home does not
    // refetch a playlist on every shelf.
    // identity -> every quality variant of that channel name, in playlist order. A channel is ONE
    // tile with several sources, exactly as a film is; this is what lets a dead feed fail over to the
    // next variant of the same channel instead of to another channel.
    private val liveVariants = HashMap<String, MutableList<LiveVariant>>()
    private val liveNames = HashMap<String, String>()
    private var liveCacheAt = 0L
    private var liveCacheKey = ""
    private var liveCache: JSONArray = JSONArray()
    private val liveCacheFile = File(data, "live-cache.json")

    @Volatile
    private var liveLoading = false

    init {
        // A settings read is cheap and does not touch the network; this is what makes the live row
        // exist on the first frame after a restart.
        loadLiveCache()
        // One pass per install, before any request reads the source list, so an older standalone TV
        // gets the stream source this build ships with instead of an empty Play result.
        migrateAddonSeeds()
    }
    private val liveHealth = LiveHealth(File(data, "live-health.json"))
    private val localLibrary = LocalLibrary(appContext, File(data, "local-index.json"))

    private val MAX_PROBE_PER_PASS = 80

    private val MEDIA_EXT = Regex("\\.(mp4|mkv|webm|m4v|mov|avi|ts|m2ts|flv|wmv|m3u8|mpd)(\\?|#|$)", RegexOption.IGNORE_CASE)

    /**
     * One upstream stream entry -> one [Source], the same reading the hub's addon host applies: quality
     * and size out of the text of the entry, and the kind decided by what the URL actually is.
     *
     * A magnet or info-hash entry is a torrent, which this mode has no engine for; a bare link to a
     * page is not a file either. Both stay in the list marked as what they are — `mode` is not
     * `direct`, so the UI shows them and a Play press never pretends they will start.
     */
    private fun parseStream(e: JSONObject, addonName: String): Source? {
        val nameLines = s(e, "name", "").split("\n")
        val tag = (nameLines.getOrNull(1) ?: nameLines.firstOrNull() ?: "").trim()
        val desc = s(e, "title", "")
        val magnet = s(e, "externalUrl", "").takeIf { it.startsWith("magnet:") } ?: ""
        val isTorrent = magnet.isNotEmpty() || s(e, "infoHash", "").isNotBlank()
        val direct = listOf(s(e, "url", ""), s(e, "externalUrl", ""), s(e, "yt", "")).firstOrNull { it.isNotBlank() } ?: ""
        val quality = QUALITY_P.find(tag)?.value ?: QUALITY_P.find(desc)?.value
            ?: if (FOUR_K.containsMatchIn("$tag $desc")) "2160p" else ""
        val size = e.optLong("videoSize", 0L).takeIf { it > 0 } ?: parseSize("$desc $tag")
        val playable = !isTorrent && direct.isNotBlank() && MEDIA_EXT.containsMatchIn(direct)
        val kind = when {
            isTorrent -> "torrent"
            direct.contains(".m3u8", true) -> "hls"
            direct.contains(".mpd", true) -> "dash"
            else -> "http"
        }
        val label = when {
            playable -> listOf(quality.ifBlank { "stream" }, Format.size(size ?: 0L)).filter { it.isNotBlank() }.joinToString(" \u00B7 ")
            isTorrent -> listOf("P2P", quality, Format.size(size ?: 0L)).filter { it.isNotBlank() }.joinToString(" \u00B7 ")
            else -> "link \u00B7 " + hostOf(direct)
        }
        val why = when {
            playable -> listOf("$addonName \u00B7 a file this TV reads on its own")
            isTorrent -> listOf("$addonName \u00B7 streamed peer-to-peer on this TV")
            else -> listOf("not a file this player can open")
        } +
            // The release name rides on the source so the play walk can check it before spending
            // fifteen seconds on the P2P engine — the same wrong-title reject the hub's picker proved.
            // Addons put the provider word first and the release name on the line after it, with the
            // full filename in the description; read the lines that actually name the copy.
            listOf(NAME_TAG + listOf(tag, desc).joinToString(" "))
        return Source(
            provider = addonName,
            label = label,
            kind = kind,
            quality = quality,
            sizeBytes = size ?: 0L,
            risk = if (!playable && !isTorrent) "not a file" else "",
            mode = when {
                playable -> "direct"
                isTorrent -> "torrent"
                else -> "none"
            },
            score = when {
                playable -> 1.0 + qualityRank(quality) * 0.1
                isTorrent -> 0.5 + qualityRank(quality) * 0.1
                else -> 0.0
            },
            why = why,
            url = if (isTorrent) "" else direct,
            // The swarm count the row states for itself. Parsed here because the seat order needs it: a
            // 2 GB 1080p copy whose swarm is silent used to take the front seat while a 480p copy stating
            // thousands of peers waited behind it, and each dead seat costs this TV up to 12 s of metadata
            // wait. Same reading the hub's addon host applies (`hub/core/addons.js`).
            seeds = SeatLiveness.statedSeeders(desc),
        )
    }

    /** The ranking this app applies where a hub's engine would have: what plays, then what looks best. */
    private fun rankSources(list: List<Source>): List<Source> {
        val seen = LinkedHashSet<String>()
        val uniq = ArrayList<Source>()
        for (src in list) {
            if (!seen.add(srcKey(src))) continue
            uniq.add(src)
        }
        return uniq.sortedWith(
            compareByDescending<Source> { it.mode == "direct" }
                .thenByDescending { qualityRank(it.quality) }
                .thenByDescending { it.sizeBytes },
        )
    }

    /** The profile's caps, read when the request is made — the ceiling is never a constant here. */
    private fun applyCaps(sources: List<Source>, profileId: String?): List<Source> {
        val p = readProfilePrefs(profileId ?: "default")
        val cap = s(p, "quality", "").lowercase()
        val maxBytes = p.optLong("maxFileSizeBytes", 0L)
        // The profile's bitrate ceiling is not applied here because a community addon states no bitrate
        // for a stream: there is nothing on this path to compare it against. Size and resolution are.
        val capped = sources.filter { src ->
            (maxBytes <= 0L || src.sizeBytes == 0L || src.sizeBytes <= maxBytes) &&
                (cap.isBlank() || cap == "auto" || cap == "highest" || qualityRank(src.quality) <= qualityRank(cap))
        }
        // A cap that hides everything is a cap the viewer did not mean: show the list and let them see
        // why, rather than an empty "Play from".
        return capped.ifEmpty { sources }
    }

    private fun qualityRank(q: String): Int = when (q.lowercase().removeSuffix("p")) {
        "2160", "4k" -> 5
        "1080" -> 4
        "720" -> 3
        "480" -> 2
        "360" -> 1
        else -> 0
    }

    /** True when the source's native video codec won't decode on this screen and ffmpeg should
     * re-encode to H.264 instead of serving the copy unchanged. Mirrors hub/core/remux.js `tc=1`. */
    private fun needsTranscode(videoCodec: String, clientCodecs: List<String>): Boolean {
        if (videoCodec.isBlank()) return false
        val family = videoCodec.lowercase()
        // HEVC is the big one — the emulator can't decode it; most Android TVs can't either past 4K.
        if (family.contains("hevc") || family.contains("h265")) return true
        // AV1 and VP9 decode is spotty on TV-class boxes; keep it simple and transcode anything
        // not obviously H.264/AVC which every screen understands.
        if (family.contains("av1") || family.contains("vp9")) return true
        if (family.contains("h264") || family.contains("avc")) return false
        // Unknown codecs: try direct and let the player fall back to transcode on decode failure.
        return false
    }

    /** The one YouTube id extractor in this app; see [TubeLibrary.youtubeId] for the rule. */
    private fun extractYouTubeId(urlOrId: String): String = TubeLibrary.youtubeId(urlOrId)

    // ---- identity namespaces --------------------------------------------------------------------

    private fun identityFor(remoteId: String, addonId: String): String = when {
        remoteId.startsWith("tt") -> "imdb:" + remoteId.substringBefore(":")
        remoteId.startsWith("imdb:") || remoteId.startsWith("yt:") -> remoteId
        addonId.isNotBlank() -> "$addonId:$remoteId"
        else -> remoteId
    }

    private fun remoteIdFor(identity: String, addonId: String): String = when {
        identity.startsWith("imdb:") -> identity.removePrefix("imdb:")
        identity.startsWith("$addonId:") -> identity.removePrefix("$addonId:")
        else -> identity
    }

    /** Whether this addon can be asked for this identity at all: its own namespace, or a shared one. */
    private fun addressableBy(identity: String, addonId: String): Boolean =
        identity.startsWith("imdb:") || identity.startsWith("yt:") || identity.startsWith("$addonId:")

    /** Our `type` -> the type this protocol uses for the same thing. */
    private fun communityType(t: String): String? = when (t.lowercase()) {
        "movie" -> "movie"
        "series" -> "series"
        "channel", "tv" -> "tv"
        "video" -> null
        else -> null
    }

    // ---- this app's own memory -------------------------------------------------------------------

    private fun profileList(): List<JSONObject> {
        val arr = readJson(profilesFile).optJSONArray("profiles") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
    }

    /** A build ships no household: exactly one neutral profile, created here, renamed by the viewer. */
    private fun ensureProfiles() {
        synchronized(lock) {
            if (profileList().isNotEmpty()) return
            writeJson(
                profilesFile,
                JSONObject().put("profiles", JSONArray().put(
                    JSONObject().put("id", "viewer").put("name", "Viewer")
                        .put("kind", "adult").put("pinRequired", false),
                )),
            )
        }
    }

    /**
     * Create a profile from the same fields a hub accepts: a name, whether this is a child, an age ceiling,
     * languages, a face. A name already taken is refused rather than numbered, so nobody ends up with
     * "Viewer" and "Viewer-2" without having chosen that.
     */
    fun addProfile(spec: JSONObject): JSONObject = synchronized(lock) {
        ensureProfiles()
        val name = s(spec, "name", "").trim()
        if (name.isBlank()) return@synchronized JSONObject().put("error", "a profile needs a name")
        val existing = profileList()
        val id = s(spec, "id", "").trim().ifBlank { profileId(name) }
        if (existing.any { s(it, "id", "") == id }) {
            return@synchronized JSONObject().put("error", "that profile already exists").put("id", id)
        }
        val p = JSONObject()
            .put("id", id)
            .put("name", name)
            .put("kind", if (s(spec, "kind", "").equals("kids", true)) "kids" else "adult")
            .put("pinRequired", spec.optBoolean("pinRequired", false))
        if (!spec.optDouble("age", Double.NaN).isNaN()) p.put("age", spec.optInt("age"))
        spec.optJSONArray("languages")?.takeIf { it.length() > 0 }?.let { p.put("languages", it) }
        s(spec, "avatar", "").trim().takeIf { it.isNotEmpty() }?.let { p.put("avatar", it.take(400)) }
        val arr = JSONArray()
        existing.forEach { arr.put(it) }
        arr.put(p)
        writeJson(profilesFile, JSONObject().put("profiles", arr))
        JSONObject().put("profile", wireProfile(p))
    }

    /**
     * Change one profile, under the same whitelist a hub accepts and its rule about a face: a face travels as
     * a path this backend serves, so a TV never needs an image host to draw its start screen. A code and the
     * wish to be asked for one stay one decision, because the half-state is what leaves a viewer standing
     * behind a wall nothing can open.
     */
    fun patchProfile(id: String, patch: JSONObject): JSONObject = synchronized(lock) {
        val existing = profileList()
        val at = existing.indexOfFirst { s(it, "id", "") == id }
        if (at < 0) return@synchronized JSONObject().put("error", "no such profile").put("id", id)
        val next = JSONObject()
        for (k in existing[at].keys()) next.put(k, existing[at].opt(k))
        var changed = false
        for (k in arrayOf("name", "kind", "age", "languages", "rules", "prefs", "pin", "pinRequired", "avatar")) {
            if (!patch.has(k)) continue
            when (k) {
                "avatar" -> {
                    val face = s(patch, "avatar", "").trim().take(400)
                    if (face.isNotEmpty() && !face.startsWith("/") &&
                        !face.startsWith("http://") && !face.startsWith("https://")) {
                        return@synchronized JSONObject().put(
                            "error", "avatar must be a path this backend serves or an http(s) URL",
                        )
                    }
                    if (face.isEmpty()) next.remove(k) else next.put(k, face)
                }
                "pin" -> {
                    val code = s(patch, "pin", "").trim().take(12)
                    if (code.isEmpty()) next.remove("pin") else next.put("pin", code)
                    next.put("pinRequired", code.isNotEmpty())
                }
                "prefs" -> patch.optJSONObject("prefs")?.let { writeProfilePrefs(id, it) }
                "kind" -> next.put("kind", if (s(patch, "kind", "").equals("kids", true)) "kids" else "adult")
                else -> next.put(k, patch.opt(k))
            }
            changed = true
        }
        if (patch.optBoolean("pinRequired", false) && !patch.has("pin") && s(next, "pin", "").isEmpty()) {
            return@synchronized JSONObject().put("error", "set a PIN before asking for one")
        }
        if (!changed) return@synchronized JSONObject().put("error", "nothing to change")
        val arr = JSONArray()
        existing.forEachIndexed { i, p -> if (i != at) arr.put(p) }
        arr.put(next)
        writeJson(profilesFile, JSONObject().put("profiles", arr))
        JSONObject().put("profile", wireProfile(next))
    }

    /** Forget a profile. The last one stays: a TV with no person on it has no home screen to show. */
    fun removeProfile(id: String): JSONObject = synchronized(lock) {
        val existing = profileList()
        if (existing.size <= 1) return@synchronized JSONObject().put("error", "the last profile cannot be removed")
        val keep = existing.filter { s(it, "id", "") != id }
        if (keep.size == existing.size) return@synchronized JSONObject().put("error", "no such profile").put("id", id)
        writeJson(profilesFile, JSONObject().put("profiles", JSONArray(keep)))
        JSONObject().put("removed", id)
    }

    /**
     * Ask that a profile be opened. Here the code is this app's own secret, so it is compared here; against a
     * hub the client sends the code and asks, and never learns what the hub was holding either way.
     */
    fun unlockProfile(id: String, pin: String): JSONObject = synchronized(lock) {
        val held = profileList().firstOrNull { s(it, "id", "") == id }
            ?: return@synchronized JSONObject().put("error", "no such profile").put("id", id)
        val code = s(held, "pin", "")
        when {
            code.isEmpty() -> JSONObject().put("ok", true).put("unlocked", id).put("noPin", true)
            pin == code -> JSONObject().put("ok", true).put("unlocked", id)
            else -> JSONObject().put("error", "wrong PIN").put("unlocked", JSONObject.NULL)
        }
    }

    /** A profile id, with a fallback so a name made entirely of punctuation still gets one. */
    private fun profileId(name: String): String = slugOf(name).ifBlank { "p" }

    /**
     * The way a hub turns words into an identifier. A profile id and the slug a cached face is stored under
     * are derived the same way there, so they are derived the same way here: lowercased, with anything that is
     * not a letter or a digit becoming a dash.
     */
    private fun slugOf(text: String): String =
        text.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-')

    private fun writeProfilePrefs(who: String, values: JSONObject) {
        val root = readJson(prefStore)
        root.put(who, values)
        writeJson(prefStore, root)
    }

    // ---- faces -----------------------------------------------------------------------------------
    // The character list, and whatever pictures had already been cached where the app was built, come in from
    // the hub's own directory (build.gradle). A TV asks its own backend for a face and never learns a
    // third-party hostname. A build that carries no pictures says so with `avatarFaces: false` rather than
    // offering a rail of nothing.

    /** One cached face: the bytes, and the content type recorded beside them when they were cached. */
    class Face(val bytes: ByteArray, val type: String)

    private var faceIndex: Set<String>? = null

    private fun faceSlugs(): Set<String> {
        var cached = faceIndex
        if (cached == null) {
            val listed = runCatching { appContext.assets.list(FACE_DIR) }.getOrNull() ?: emptyArray()
            cached = listed.filter { it.endsWith(".img") }.map { it.removeSuffix(".img") }.toSet()
            faceIndex = cached
        }
        return cached
    }

    private fun hasFaces(): Boolean = faceSlugs().isNotEmpty()

    /** What the source called this picture: what it is, and how tall it is, so a card crops it knowingly. */
    private fun faceMeta(slug: String): JSONObject? = runCatching {
        JSONObject(readAsset("$FACE_DIR/$slug.json"))
    }.getOrNull()

    /**
     * The faces this build carries, in the shape a hub's list has. The bundled file names the characters a
     * household may choose; only the ones with a picture beside them are offered, which is what a hub answers
     * when it has cached nothing yet. `limit` bounds the candidates, as it does there, and `seed` is the same
     * reshuffle, so "another set" needs no memory on either side.
     */
    fun charactersJson(limit: Int?, seed: String = ""): JSONObject {
        val wanted = runCatching {
            JSONObject(readAsset("characters/characters.json")).optJSONArray("characters")
        }.getOrNull() ?: JSONArray()
        val n = (limit ?: 40).coerceIn(1, 200)
        val carried = faceSlugs()
        val out = ArrayList<JSONObject>()
        for (i in 0 until minOf(wanted.length(), n)) {
            val entry = wanted.optJSONObject(i) ?: continue
            val page = s(entry, "page", s(entry, "name", ""))
            val slug = slugOf(page)
            if (slug.isEmpty() || slug !in carried) continue
            val meta = faceMeta(slug)
            val w = meta?.optInt("width", 0) ?: 0
            val h = meta?.optInt("height", 0) ?: 0
            out.add(
                JSONObject()
                    .put("id", slug)
                    .put("name", s(entry, "name", ""))
                    .put("label", s(entry, "name", ""))
                    .put("image", "/app/v1/avatars/character/$slug")
                    .put("source", meta?.let { s(it, "attribution", "") } ?: "")
                    .put("page", meta?.let { s(it, "page", "") }.orEmpty().ifBlank { page })
                    .put("licence", meta?.opt("licence") ?: JSONObject.NULL)
                    .put("licenceUrl", meta?.opt("licenceUrl") ?: JSONObject.NULL)
                    .put("description", meta?.let { s(it, "description", "") } ?: "")
                    .put("from", meta?.let { s(it, "source", "") }.orEmpty().ifBlank { "wikipedia" })
                    .put("publisher", JSONObject.NULL)
                    .put("fullName", JSONObject.NULL)
                    .put("alignment", JSONObject.NULL)
                    .put("powerScore", JSONObject.NULL)
                    .put("width", w)
                    .put("height", h)
                    .put("portrait", h >= w),
            )
        }
        return JSONObject().put("characters", JSONArray(orderBySeed(out, seed)))
    }

    /** One cached face by slug, with an honest content type. */
    fun characterImage(id: String): Face? {
        if (!FACE_SLUG.matches(id)) return null
        val bytes = runCatching { appContext.assets.open("$FACE_DIR/$id.img").use { it.readBytes() } }.getOrNull()
            ?: return null
        return Face(bytes, faceMeta(id)?.optString("type")?.takeIf { it.isNotBlank() } ?: "image/jpeg")
    }

    /** The shuffle the hub uses, so a picker's "another set" is a reshuffle rather than a new question. */
    private fun orderBySeed(items: List<JSONObject>, seed: String): List<JSONObject> {
        if (seed.isEmpty()) return items
        fun key(t: String): Long {
            // The hub's own 32-bit FNV-1a. JavaScript wraps this arithmetic at 32 bits (`Math.imul`, then
            // `>>> 0`), so every step here is masked to 32 bits as well; otherwise the two backends would
            // shuffle the same picker into a different order and a household would see different faces on
            // whichever machine it happened to open.
            var x = 2166136261L
            for (ch in t) {
                x = (x xor ch.code.toLong()) and 0xFFFFFFFFL
                x = (x * 16777619L) and 0xFFFFFFFFL
            }
            return x
        }
        return items.sortedWith { a, b ->
            val ka = key(s(a, "id", "") + "|" + seed)
            val kb = key(s(b, "id", "") + "|" + seed)
            if (ka != kb) ka.compareTo(kb) else s(a, "id", "").compareTo(s(b, "id", ""))
        }
    }

    private fun readAsset(path: String): String =
        appContext.assets.open(path).reader().use { it.readText() }

    private fun readProfilePrefs(who: String): JSONObject = readJson(prefStore).optJSONObject(who) ?: JSONObject()

    private fun libraryItems(): List<Item> = libraryMemo().items

    /** A parsed `library.json` and the titles it holds, valid while the file's stamp is unchanged. */
    private class LibraryMemo(val stamp: String, val root: JSONObject, val items: List<Item>)

    private var libMemo: LibraryMemo? = null

    private fun libraryRoot(): JSONObject = libraryMemo().root

    /**
     * The parsed `library.json`, kept between writes instead of re-read every time somebody asks what
     * this TV has met. A home build reads it once per shelf and once more for every Continue or My-list
     * tile it can fill from memory; on a full library that was the same megabytes read from flash and
     * handed to the JSON parser a dozen times before a single tile appeared. The cached parse is thrown
     * away by [writeJson] the moment anything writes the file, which is the only way it changes here.
     */
    private fun libraryMemo(): LibraryMemo = synchronized(lock) {
        val stamp = libraryStamp()
        val held = libMemo
        if (held != null && held.stamp == stamp) return held
        val root = readJson(libraryFile)
        val map = root.optJSONObject("items")
        val items = if (map == null) emptyList() else map.keys().asSequence()
            .mapNotNull { map.optJSONObject(it) }
            .map { Item.from(it) }
            .toList()
        LibraryMemo(stamp, root, items).also { libMemo = it }
    }

    /** Cheap identity for the memo: this box is the only writer, so size plus mtime is enough. */
    private fun libraryStamp(): String = try {
        if (!libraryFile.isFile) "absent"
        else libraryFile.length().toString() + "@" + libraryFile.lastModified()
    } catch (t: Throwable) {
        "unknown"
    }

    private fun seedFromLibrary(identity: String): Item? =
        libraryRoot().optJSONObject("items")?.optJSONObject(identity)?.let { Item.from(it) }

    private fun knownType(identity: String): String? =
        libraryRoot().optJSONObject("items")?.optJSONObject(identity)?.optString("type")?.takeIf { it.isNotBlank() }

    /**
     * Remember what a shelf showed, so Continue watching and Recently added answer with the network
     * down. Bounded, because this is a 2 GB TV: the newest titles this app has ever put on screen.
     */
    private fun rememberLibrary(items: List<Item>) {
        if (items.isEmpty()) return
        synchronized(lock) {
            val root = readJson(libraryFile)
            val map = root.optJSONObject("items") ?: JSONObject()
            var changed = false
            for (i in items) {
                if (i.identity.isBlank() || map.has(i.identity)) continue
                map.put(i.identity, itemJson(i.copy(addedAt = if (i.addedAt > 0) i.addedAt else System.currentTimeMillis())))
                changed = true
            }
            while (map.length() > LIBRARY_MAX) {
                // Drop the oldest entry; `keys()` is insertion-ordered, which is the order we added them.
                val oldest = map.keys().asSequence().firstOrNull() ?: break
                map.remove(oldest)
            }
            if (changed) {
                root.put("items", map)
                writeJson(libraryFile, root)
            }
        }
    }

    /** A detail page knows more than a shelf did, so it overwrites its own entry. */
    private fun rememberItem(o: JSONObject?) {
        if (o == null) return
        val identity = s(o, "identity", "")
        if (identity.isBlank()) return
        synchronized(lock) {
            val root = readJson(libraryFile)
            val map = root.optJSONObject("items") ?: JSONObject()
            // A thin tile must never overwrite a fatter one. The hub learned this when a search result
            // with no episodes replaced the remembered record that held 4,862 of them, and the next
            // open of the same show answered "one episode". Keep the longer episode list either way.
            val old = map.optJSONObject(identity)
            val merged = if (old != null &&
                o.optJSONArray("episodes").length() < old.optJSONArray("episodes").length()
            ) JSONObject(o.toString()).put("episodes", old.optJSONArray("episodes")) else o
            map.put(identity, merged)
            root.put("items", map)
            writeJson(libraryFile, root)
        }
    }

    private fun rememberItem(i: Item) = rememberItem(itemJson(i))

    // ---- merge ---------------------------------------------------------------------------------

    /** One tile per identity: the first answer keeps each field, the rest fill gaps and add sources. */
    private fun dedupe(items: List<Item>): List<Item> {
        val out = LinkedHashMap<String, Item>()
        for (it in items) {
            if (it.identity.isBlank()) continue
            val keep = out[it.identity] ?: it.also { n -> out[it.identity] = n }
            if (keep === it) continue
            out[it.identity] = keep.copy(
                title = keep.title.ifBlank { it.title },
                poster = keep.poster ?: it.poster,
                backdrop = keep.backdrop ?: it.backdrop,
                logo = keep.logo ?: it.logo,
                maturity = keep.maturity.ifBlank { it.maturity },
                adultContent = keep.adultContent || it.adultContent,
                type = if (keep.type == "movie" && it.type != "movie") it.type else keep.type,
                year = if (keep.year != 0) keep.year else it.year,
                match = if (keep.match != 0) keep.match else it.match,
                // The detail page prints `overview`; an addon that had no description must not end up
                // with none just because a thin answer was seen first.
                overview = keep.overview.ifBlank { it.overview },
                durationMs = if (keep.durationMs != 0L) keep.durationMs else it.durationMs,
                releasedAt = if (keep.releasedAt != 0L) keep.releasedAt else it.releasedAt,
                addedAt = if (keep.addedAt != 0L) keep.addedAt else it.addedAt,
                inCinemas = keep.inCinemas || it.inCinemas,
                genres = (keep.genres + it.genres).distinct(),
                languages = (keep.languages + it.languages).distinct(),
                episodes = unionEpisodes(keep.episodes, it.episodes),
                subtitleLanguages = (keep.subtitleLanguages + it.subtitleLanguages).distinct(),
                sources = rankSources(keep.sources + it.sources),
            )
        }
        return out.values.toList()
    }

    /**
     * One identity's episodes, from every source that has them: deduped by season/episode and sorted.
     * A thin addon and a complete one both speak for the same show; neither is allowed to blank the
     * other out, so each seat keeps the best of every field the addons stated — title, artwork,
     * synopsis, air date.
     */
    private fun unionEpisodes(a: List<Episode>, b: List<Episode>): List<Episode> {
        val bySeat = LinkedHashMap<Pair<Int, Int>, Episode>()
        for (e in a + b) {
            if (e.season <= 0 || e.episode <= 0) continue
            val key = e.season to e.episode
            val old = bySeat[key]
            bySeat[key] = old?.copy(
                title = old.title.ifBlank { e.title },
                thumb = old.thumb.ifBlank { e.thumb },
                synopsis = old.synopsis.ifBlank { e.synopsis },
                releasedAt = if (old.releasedAt > 0L) old.releasedAt else e.releasedAt,
            ) ?: e
        }
        return bySeat.values.sortedWith(compareBy({ it.season }, { it.episode }))
    }

    /**
     * A series whose meta is thin, joined with the same show under other addons' ids, BEFORE the meta
     * answer ships. Cinemeta answers many Indian soaps with artwork and no episode list at all, while a
     * community addon that indexes the same title carries thousands of episodes under its own id: the
     * hub adopted the sibling the same way and that is what turned "no episodes" into "Season 1 - 4,862
     * episodes". Search is the only shared address space, so that is where the sibling is looked for.
     */
    private fun adoptEpisodeSiblings(item: Item, eps: List<Episode>): List<Episode> {
        if (item.title.isBlank()) return eps
        var out = eps
        for (am in addonManifests()) {
            if (!am.has("meta")) continue
            val term = item.title
            for (c in am.searchableCatalogs()) {
                val type = communityType(s(c, "type", "series")) ?: continue
                val metas = addons.catalog(am, type, s(c, "id", ""), "search=$term", wait = true, ttlMs = ttlMs())
                if (metas == null) continue
                for (i in 0 until metas.length()) {
                    val m = metas.optJSONObject(i) ?: continue
                    val siblingId = s(m, "id", "")
                    if (siblingId.isBlank() || remoteIdFor(item.identity, am.spec.id) == siblingId) continue
                    if (!s(m, "name", "").equals(term, ignoreCase = true)) continue
                    val full = addons.meta(am, type, siblingId, wait = true, ttlMs = ttlMs()) ?: continue
                    Log.i("ScenixLocalHub", "join: sibling $siblingId meta -> ${episodesFromMeta(full).size} episodes")
                    out = unionEpisodes(out, episodesFromMeta(full).map { Episode.from(it) })
                    if (out.size >= 5) return out
                }
                if (out.size >= 5) return out
            }
            if (out.size >= 5) break
        }
        return out
    }

    /**
     * Does this copy's release name belong to the title the viewer pressed? Torrent addons name the
     * file, so a copy whose name matches neither the title nor the SxxExx being asked for is the wrong
     * show, and the P2P engine would spend fifteen seconds proving it. `null` = no objection (a copy
     * that carries no name stays innocent); otherwise the reason to tell the player.
     */
    private fun wrongReleaseName(cand: Source, wantTitle: String, wantYear: Int, season: Int, episode: Int): String? {
        val named = cand.why.firstOrNull { it.startsWith(NAME_TAG) }?.removePrefix(NAME_TAG)?.trim().orEmpty()
        if (named.isBlank()) return null
        val flat = named.lowercase()
        if (season > 0 && episode > 0) {
            // The copy names the very episode being played: the show's own words may be missing or
            // abbreviated, but the number is the address, and the address agrees.
            val code = "S%02dE%02d".format(season, episode)
            if (flat.contains(code.lowercase()) || flat.contains("S$season E$episode".lowercase())) return null
        }
        val want = NAME_WORD.splitToSequence(wantTitle.lowercase()).filter { it.length >= 3 }.toList()
        if (want.isEmpty()) return null
        val have = NAME_WORD.splitToSequence(named.lowercase()).filter { it.length >= 3 }.toSet()
        val hits = want.count { have.contains(it) }
        if (hits >= minOf(want.size, 2)) return null
        Log.i("ScenixLocalHub", "wrong-name reject: name=\"$named\" want=$want")
        val label = cand.label.ifBlank { cand.provider }
        return "$label: its release name doesn't match ${wantTitle.take(40)}"
    }

    // ---- small helpers --------------------------------------------------------------------------

    // `lock` lives at the top of this class, not here: construction-time code already takes it.

    private fun readJson(f: File): JSONObject = synchronized(lock) {
        try {
            if (f.isFile) JSONObject(f.readText(Charsets.UTF_8)) else JSONObject()
        } catch (t: Throwable) {
            Log.w(TAG, "${f.name} unreadable, starting over", t)
            JSONObject()
        }
    }

    private fun writeJson(f: File, o: JSONObject) {
        synchronized(lock) {
            try {
                val tmp = File(f.parentFile, f.name + ".tmp")
                tmp.writeText(o.toString())
                if (!tmp.renameTo(f)) {
                    f.delete()
                    tmp.renameTo(f)
                }
                if (f === libraryFile) {
                    // The file moved underneath the memo; the next reader reparses it.
                    libMemo = null
                }
                Unit
            } catch (t: Throwable) {
                Log.w(TAG, "${f.name} write failed", t)
            }
        }
    }

    private fun JSONObject.optStringList(name: String): List<String> = jsonStrings(optJSONArray(name))

    private fun slug(text: String): String =
        text.lowercase().replace(Regex("[^a-z0-9]+"), "").take(12).ifBlank { "addon" }

    private fun hostOf(url: String): String = url.substringAfter("://").substringBefore('/').substringBefore(':')

    private fun parseIso(iso: String): Long? = try {
        if (iso.isBlank()) null
        else java.time.Instant.parse(if (iso.length == 10) "${iso}T00:00:00Z" else iso).toEpochMilli()
    } catch (t: Throwable) {
        null
    }

    private fun yearOf(epochMs: Long): Int =
        java.util.Calendar.getInstance().apply { timeInMillis = epochMs }.get(java.util.Calendar.YEAR)

    private fun runtimeMs(runtime: String): Long? =
        MINUTES.find(runtime)?.groupValues?.get(1)?.toLongOrNull()?.times(60_000L)

    private fun parseSize(text: String): Long? = SIZE.find(text)?.let {
        val v = it.groupValues[1].toDoubleOrNull() ?: return null
        (v * when (it.groupValues[2].uppercase()) {
            "GB" -> 1e9
            "MB" -> 1e6
            else -> 1e3
        }).toLong()
    }

    /** One viewer's stopping place per title, under their profile id. */
    private fun continueProgress(raw: JSONObject?): Progress? {
        if (raw == null || raw.optLong("dismissedAt") > 0L) return null
        return Progress.from(raw)?.takeIf { p ->
            (p.positionMs > 0L || p.watchedMs > 0L) &&
                (p.episode != null || p.durationMs <= 0L || p.fraction < 0.97f)
        }
    }

    private fun manifestsHaveSubs(): Boolean = addonManifests().any { it.has("subtitles") }

    /**
     * A brand-new standalone install ships with the default sources enabled AND their shelves warmed:
     * the home path is cache-only, so seeding the list without warming it would show the empty-state
     * card on the very screen the defaults exist to fill. This runs as the LAST field initialiser, not
     * in `init` — `settings()` synchronises on a lock that does not exist yet when `init` runs.
     */
    private val firstBoot: Unit = run {
        try {
            if (!settingsFile.exists()) {
                val seeded = settings().optJSONArray("addons")
                if (seeded != null && seeded.length() > 0) {
                    setSettings(JSONObject().put("addons", seeded))
                    Thread { refreshAddons() }.apply { isDaemon = true; name = "scenix-warm" }.start()
                }
            }
        } catch (t: Throwable) {
            // A first-boot convenience must never break the hub this object serves.
            android.util.Log.w("ScenixLocalHub", "first-boot seed skipped", t)
        }
    }

    companion object {
        private const val TAG = "ScenixLocal"
        private const val ROW_MAX = 30
        private const val MAX_CATALOGS_PER_ADDON = 6
        // A category page walks a bounded slice of the installed addons: enough catalogues to get past one
        // addon's first page, few enough that a genre press stays inside the screen's patience.
        private const val GENRE_CATALOGS_PER_ADDON = 2
        private const val GENRE_ITEM_CEILING = 120
        // How long one genre press may spend fetching shelves before it answers with what it has. Each
        // individual fetch is already capped by the add-on client (12 s); this caps the press.
        private const val GENRE_WAIT_BUDGET_MS = 15_000L
        private const val LIBRARY_MAX = 800
        // Where the faces this build happens to carry live inside the APK, and the shape of the slug each is
        // named by. Both come from how a hub stores them, so the same path answers on either backend.
        private const val FACE_DIR = "characters/faces"
        private val FACE_SLUG = Regex("[a-z0-9-]+")
        // The age a kids profile is held to, the same default the app's own kids rule uses. A page served
        // by this backend runs no rules of its own, so this is the one that protects a kids shelf.
        private const val KIDS_MAX_AGE = 7
        private const val NAME_TAG = "name="
        // One press walks this many copies of the title before it gives up, and the walk as a whole
        // stays inside the player's own patience (the client waits 40 s for /play and /switch). A
        // cold P2P engine on a television needs most of that budget for its FIRST copy: the magnet
        // keeps resolving in the background, so a second press finds it at once.
        private const val PLAY_MAX_TRIES = 6
        private const val PLAY_TOTAL_BUDGET_MS = 35_000L
        // The opening block a torrent must have in hand before its URL goes to the player.
        private const val TORRENT_FIRST_CHUNK = 256 * 1024

        // How many sibling copies one answer names, matching the hub0027s own list ceiling so a failover
        // walk costs the same number of presses on either backend.
        private const val ALT_LIST_MAX = 9
        // How long a seat that failed to answer stays demoted behind fresh swarms.
        private const val WARMING_DEMOTE_MS = 5 * 60_000L
        // Public announce servers, percent-encoded, added to every magnet that lacks its own `tr=`.
        // (The same list the big phone players ship; a magnet with no tracker is DHT-only luck.)
        private val TRACKERS = listOf(
            "udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce",
            "udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce",
            "udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce",
            "udp%3A%2F%2Fexodus.desync.com%3A66%2Fannounce",
            "udp%3A%2F%2Ftracker.tiny-vps.com%3A6969%2Fannounce",
            "udp%3A%2F%2Ftracker.theoks.net%3A6969%2Fannounce",
            "udp%3A%2F%2Ftracker.files.fm%3A6969%2Fannounce",
            "udp%3A%2F%2Ftracker.pomf.se%3A80%2Fannounce",
        )
        // A release name, split the way a title is read: words, not punctuation.
        private val NAME_WORD = Regex("[^a-z0-9]+")
        private const val LIVE_TTL_MS = 5 * 60_000L
        private const val ADMIN_SESSION_HEADER = "x-scenix-admin-session"
        private const val ADMIN_SESSION_TTL_MS = 30 * 60_000L
        private const val PIN_ITERATIONS = 120_000
        private const val MIN_PIN_ITERATIONS = 10_000
        private const val MAX_PIN_ITERATIONS = 300_000
        private const val PIN_SALT_BYTES = 16
        private const val PIN_HASH_BYTES = 32
        private const val MAX_UNLOCK_ATTEMPTS = 10
        private const val UNLOCK_WINDOW_MS = 5 * 60_000L

        private val QUALITY_P = Regex("(\\d{3,4})p", RegexOption.IGNORE_CASE)
        private val FOUR_K = Regex("\\b4k\\b|\\buhd\\b|\\b2160\\b", RegexOption.IGNORE_CASE)
        private val MINUTES = Regex("(\\d+)\\s*min", RegexOption.IGNORE_CASE)
        private val SIZE = Regex("([\\d.]+)\\s*(GB|MB|KB)", RegexOption.IGNORE_CASE)
        private val PIN = java.util.regex.Pattern.compile("^\\d{4,8}$")
        private val TOKEN = java.util.regex.Pattern.compile("^[a-f0-9]{64}$", java.util.regex.Pattern.CASE_INSENSITIVE)

        /**
         * One instance per process. [LocalServer] and the HTTP client must answer out of the same
         * cache, profiles and settings, or standalone mode would drift from the contract it serves.
         */
        @Volatile private var instance: LocalHub? = null

        fun get(context: Context): LocalHub = instance ?: synchronized(this) {
            instance ?: LocalHub(context).also { instance = it }
        }
    }
}
