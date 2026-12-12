package com.scenix.tv.core

import android.content.Context
import android.content.res.AssetManager
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLDecoder
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The HTTP half of standalone mode. The native client speaks the `/app/v1` contract over HTTP exactly
 * as it does against a hub on another machine, so in this mode the app is its own hub: the same
 * routes on loopback, answered by the same [LocalHub] the native screens call.
 *
 * One consequence worth stating: there is no second backend implementation to keep in step. The JSON
 * a hub answers and the JSON this answers come from the same functions, so the native client cannot
 * tell which machine it is talking to.
 */
class LocalServer private constructor(
    private val hub: LocalHub,
    assets: AssetManager,
    private val context: android.content.Context,
) : LoopbackServer(
    assets,
    // Every interface, on a fixed port: a standalone TV is a hub for this house too, and typing
    // `http://<this TV>:8787` on a laptop must be possible, not a promise the loopback bind broke.
    java.net.InetAddress.getByName("0.0.0.0"),
    8787,
) {

    override fun route(method: String, target: String, body: String, res: Res) {
        // substringBefore's second argument is the value returned when the delimiter is ABSENT, so asking
        // for "/" there silently renamed every path without a query string to the site root.
        val path = target.substringBefore('?')
        val query = queryOf(target)

        // The media machinery runs before any other consideration: a request from another machine
        // must not start this TV's playback, serve its files or feed its transcoder, and must not
        // be forwarded to the paired hub with an attacker-chosen target either. The pairing surface
        // the phone uses (web pages, the remote channel, the send-to-TV stream question, the
        // Settings reads and PIN-gated writes) is unaffected — see core/LocalServerAccess.
        if (LocalServerAccess.gate(res.fromLoopback, method, path) == LocalServerAccess.Verdict.DEVICE_ONLY) {
            res.json(403, JSONObject()
                .put("error", "this route runs this TV's own playback machinery and answers this TV only")
                .put("deviceOnly", true))
            return
        }

        // A TV paired to a hub keeps the page and hands the data questions to that hub, so
        // `http://<this TV>:8787` and `http://<the hub>:8788` open the same household. The person on the
        // sofa has one address in their phone, not two, and whichever one they typed has to work.
        val upstream = pairedHub
        if (!upstream.isNullOrBlank() && path != "/healthz") {
            res.send(302, "text/html; charset=utf-8", ByteArray(0), mapOf("Location" to upstream + target))
            return
        }

        val profileId = query["profile"] ?: query["profileId"]
        val readsContent = path in PROFILE_CONTENT_ROUTES ||
            path.startsWith("/app/v1/row/") || path.startsWith("/app/v1/meta/") ||
            path.startsWith("/app/v1/stream/")
        if (readsContent && !checkContentProfile(profileId, res)) return

        when {
            path == "/" || path == "/index.html" || path == "/remote" || path == "/remote/" ||
                path.startsWith("/ui/") -> {
                // Standalone phone pairing: the TV itself hosts the web Settings UI on :8787.
                // A phone scanning the QR opens "/" or "/remote" and the hub's adminlock.js then
                // prompts for the Settings PIN before any protected write.
                if (!serveWeb(res, method, path)) notFound(res, path)
            }

            path == "/healthz" || path == "/app/v1/healthz" ->
                res.json(200, JSONObject()
                    .put("ok", true)
                    .put("backend", "standalone")
                    .put("status", "ok"))

            path == "/app/v1/manifest" ->
                res.json(200, hub.manifestJson())

            path == "/app/v1/caps" ->
                res.json(200, hub.capsJson())

            // Phone remote. The same five routes the hub answers in core/remote.js: the scanned
            // page posts keys/text here, and the Settings screen polls them back over loopback.
            path == "/app/v1/remote/register" && method == "POST" -> {
                val bodyObject = parse(body) ?: JSONObject()
                val out = RemoteSession.register(bodyObject)
                res.json(out.status, out.body)
            }
            path == "/app/v1/remote/events" && method == "GET" -> {
                val out = RemoteSession.events(query["t"].orEmpty(), query["after"]?.toIntOrNull() ?: 0)
                res.json(out.status, out.body)
            }
            path == "/app/v1/remote/send" && method == "POST" -> {
                val bodyObject = parse(body) ?: JSONObject()
                val out = RemoteSession.send(bodyObject)
                res.json(out.status, out.body)
            }
            path == "/app/v1/remote/state" && method == "GET" -> {
                val out = RemoteSession.state(query["t"].orEmpty())
                res.json(out.status, out.body)
            }
            path == "/app/v1/remote/close" && method == "POST" -> {
                val bodyObject = parse(body) ?: JSONObject()
                val out = RemoteSession.close(bodyObject)
                res.json(out.status, out.body)
            }

            path == "/app/v1/profiles" && method == "POST" -> {
                // Profile creation is household administration when the Settings lock is enabled.
                // The profile-unlock route below deliberately stays outside this gate: it verifies a
                // profile's own PIN and is needed to obtain that independent proof.
                if (!requireAdminSession(res)) return
                val o = parse(body)
                val out = if (o == null) JSONObject().put("error", "body must be JSON") else hub.addProfile(o)
                if (out.has("error")) res.json(400, out)
                else res.json(200, JSONObject().put("ok", true).put("profile", out.opt("profile")))
            }

            path == "/app/v1/profiles" -> res.json(200, hub.profilesJson())

            path.startsWith("/app/v1/profiles/") && method == "POST" -> {
                // The one place a PIN is checked. This backend holds the code, so it may compare it; a hub
                // never lets the asking machine see one, and the UI never sends it anywhere but here.
                val id = decode(path.removePrefix("/app/v1/profiles/").removeSuffix("/unlock"))
                val out = hub.unlockProfile(id, parse(body)?.optString("pin", "") ?: "")
                when {
                    s(out, "error", "") == "no such profile" -> res.json(404, out)
                    out.has("error") -> res.json(403, out)
                    else -> res.json(200, out)
                }
            }

            path.startsWith("/app/v1/profiles/") && (method == "PUT" || method == "PATCH") -> {
                if (!requireAdminSession(res)) return
                val id = decode(path.removePrefix("/app/v1/profiles/"))
                val o = parse(body)
                val out = if (o == null) JSONObject().put("error", "body must be JSON") else hub.patchProfile(id, o)
                if (s(out, "error", "") == "no such profile") res.json(404, out)
                else if (out.has("error")) res.json(400, out)
                else res.json(200, JSONObject().put("ok", true).put("profile", out.opt("profile")))
            }

            path.startsWith("/app/v1/profiles/") && method == "DELETE" -> {
                if (!requireAdminSession(res)) return
                val id = decode(path.removePrefix("/app/v1/profiles/"))
                val out = hub.removeProfile(id)
                if (s(out, "error", "") == "no such profile") res.json(404, out)
                else if (out.has("error")) res.json(400, out)
                else res.json(200, JSONObject().put("ok", true).put("removed", out.opt("removed")))
            }

            path == "/app/v1/home" -> res.json(200, hub.homeJson(profileId))

            path.startsWith("/app/v1/row/") -> {
                // Unwrapped, exactly as a hub answers one row: `{id, title, card, items}`.
                val rowId = decode(path.removePrefix("/app/v1/row/"))
                val adultAccess = hub.adultContentEnabled(profileId)
                val row = hub.rowJson(rowId, profileId)?.put("xxxEnabled", adultAccess)
                if (row == null) res.json(404, JSONObject().put("error", "no such row").put("rowId", rowId))
                else res.json(200, row)
            }

            path == "/app/v1/search" -> {
                // A hub answers a search with a flat list of items; this backend also has the shelf it
                // grouped them into. Both are sent, so the same page reads either.
                val term = query["q"] ?: ""
                val found = hub.searchJson(term, profileId)
                val flat = JSONArray()
                found.optJSONArray("rows")?.let { rows ->
                    for (i in 0 until rows.length()) {
                        rows.optJSONObject(i)?.optJSONArray("items")?.let { a ->
                            for (j in 0 until a.length()) {
                                val item = a.optJSONObject(j) ?: continue
                                flat.put(item)
                            }
                        }
                    }
                }
                res.json(200, found.put("q", term).put("items", flat))
            }

            // The surfaces a hub answers that this backend used to leave unrouted, so every screen that
            // reaches them drew an error plate on a standalone TV. Each keeps the hub's response shape —
            // the same page reads either backend — and where this TV holds no such data at all it answers
            // honestly empty instead of failing.
            path == "/app/v1/genre" && method == "GET" -> {
                val genre = (query["name"] ?: query["genre"] ?: "").trim()
                if (genre.isEmpty()) res.json(400, JSONObject().put("error", "genre name required"))
                else res.json(200, hub.genreJson(genre, profileId))
            }

            path == "/app/v1/addon-catalog" && method == "GET" -> {
                val shelf = hub.addonCatalogJson(
                    query["addon"] ?: "", query["catalog"] ?: "", profileId,
                )
                if (shelf == null) res.json(404, JSONObject().put("error", "no such addon catalog"))
                else res.json(200, shelf)
            }

            path == "/app/v1/live/channels" && method == "GET" -> {
                val adultAccess = hub.adultContentEnabled(profileId)
                res.json(200, hub.liveChannelsJson(profileId, query["manage"] == "1").put("xxxEnabled", adultAccess))
            }

            path == "/app/v1/community-addon-directory" && method == "GET" ->
                res.json(200, hub.communityDirectoryJson(query["type"], query["q"]))

            path.startsWith("/app/v1/community-addon-directory/") && method == "GET" ->
                // The directory above holds no entries on this TV, so there is no opaque entry id to open;
                // the hub's own words for that case answer here.
                res.json(
                    404,
                    JSONObject()
                        .put("error", "no such community source")
                        .put("id", decode(path.removePrefix("/app/v1/community-addon-directory/"))),
                )

            path.startsWith("/app/v1/source-setups/") && method == "GET" ->
                // A setup code is a session minted by a community install, which a standalone TV does not
                // run; the hub's answer for a code it does not hold is the honest one here.
                res.json(404, JSONObject().put("error", "setup code is unavailable or expired"))

            path.startsWith("/app/v1/meta/") -> {
                val item = hub.metaJson(decode(path.removePrefix("/app/v1/meta/")), query["type"], profileId)
                if (item == null) res.json(404, JSONObject().put("error", "unknown title"))
                else res.json(200, JSONObject().put("item", item))
            }

            path.startsWith("/app/v1/stream/") && method == "GET" -> {
                // A browser or pairing client asks what a title can be watched from, without the TV's
                // player session. This TV already owns that resolver — it is the one that found the seats
                // this household played — so the answer comes from here rather than sending the caller to a
                // hub that says it only exposes the local API. It runs `play` and nothing else, because a
                // second stream lookup would mean a second decision about what this TV can play.
                val wanted = decode(path.removePrefix("/app/v1/stream/"))
                if (wanted.isBlank()) res.json(400, JSONObject().put("error", "identity required"))
                else servePlayAnswer(
                    res,
                    hub.streamJson(
                        wanted, query["type"], profileId,
                        query["season"]?.toIntOrNull() ?: 0, query["episode"]?.toIntOrNull() ?: 0,
                    ),
                    wanted,
                )
            }

            path == "/app/v1/play" || path == "/app/v1/switch" -> {
                // `switch` asks the same question a second time: give me another source for this title. A
                // hub re-probes the file and re-decides; this TV has nothing to re-probe, so it asks its
                // addons again and answers in the same shape.
                val o = parse(body)
                if (o == null) res.json(400, JSONObject().put("error", "body must be JSON"))
                else if (checkContentProfile(o.optString("profile").ifBlank { o.optString("profileId") }, res)) {
                    servePlayAnswer(res, hub.playJson(o), o.optString("identity", ""))
                }
            }

            path == "/app/v1/progress" && method == "GET" -> {
                val identity = query["identity"].orEmpty()
                if (identity.isBlank()) res.json(400, JSONObject().put("error", "identity required"))
                else res.json(200, hub.readProgressJson(profileId, identity))
            }
            path == "/app/v1/progress" && method == "POST" -> {
                val o = parse(body)
                if (o == null) res.json(400, JSONObject().put("error", "body must be JSON"))
                else res.json(200, hub.progressJson(o))
            }

            path == "/app/v1/progress/dismiss" -> {
                val o = parse(body)
                if (o == null) res.json(400, JSONObject().put("error", "body must be JSON"))
                else res.json(200, hub.dismissJson(o))
            }

            path == "/app/v1/progress/reset" -> {
                val o = parse(body)
                if (o == null) res.json(400, JSONObject().put("error", "body must be JSON"))
                else res.json(200, hub.resetProgressJson(o))
            }

            path == "/app/v1/list" -> {
                if (method == "POST") {
                    val o = parse(body)
                    if (o == null) res.json(400, JSONObject().put("error", "body must be JSON"))
                    else res.json(200, hub.listPostJson(o))
                } else res.json(200, hub.listJson(query["profile"] ?: query["profileId"]))
            }

            path == "/app/v1/reaction" -> {
                val o = parse(body)
                if (o == null) res.json(400, JSONObject().put("error", "body must be JSON"))
                else res.json(200, hub.reactionJson(o))
            }

            path == "/app/v1/seen" -> {
                val o = parse(body)
                if (o == null) res.json(400, JSONObject().put("error", "body must be JSON"))
                else res.json(200, hub.seenJson(o))
            }

            path == "/app/v1/prefs" -> {
                val o = parse(body)
                when {
                    method == "POST" && o != null -> {
                        val id = profileId ?: o.optString("profile").ifBlank { o.optString("profileId") }
                            .takeIf { it.isNotBlank() }
                        if (checkContentProfile(id, res)) res.json(200, hub.setPrefsJson(o, id))
                    }
                    method == "POST" -> res.json(400, JSONObject().put("error", "body must be JSON"))
                    else -> res.json(200, hub.prefsJson(profileId))
                }
            }

            path == "/app/v1/theme" -> {
                if (checkContentProfile(profileId, res)) res.json(200, hub.themeJson(profileId))
            }

            path == "/app/v1/settings/unlock" && method == "POST" -> {
                val bodyObject = parse(body)
                if (bodyObject == null) {
                    res.json(400, JSONObject().put("error", "body must be JSON"))
                } else {
                    val out = hub.unlockSettings(bodyObject.optString("pin", ""), res.headers)
                    when {
                        out.optString("error") == "too many attempts" -> res.json(429, out)
                        out.has("error") -> res.json(403, out)
                        else -> res.json(200, out)
                    }
                }
            }

            path == "/app/v1/settings/lock" && method == "POST" -> {
                val bodyObject = parse(body)
                if (bodyObject == null) {
                    res.json(400, JSONObject().put("error", "body must be JSON"))
                } else {
                    val out = hub.setSettingsLock(bodyObject, res.headers)
                    when {
                        out.optString("error") == "too many attempts" -> res.json(429, out)
                        out.has("error") -> res.json(403, out)
                        else -> res.json(200, out)
                    }
                }
            }

            path == "/app/v1/settings" -> {
                val o = parse(body)
                when {
                    // A hub is patched with PUT; POST is accepted too so a page has one less thing to
                    // know about which machine it is on.
                    (method == "PUT" || method == "POST") && o != null -> {
                        if (!requireAdminSession(res)) return
                        // `addonsResynced` is the one effect a TV can cause: new addon URLs mean the shelves
                        // are fetched again. There is no live tuner here to reload.
                        // A caller may send the patch itself or wrap it in `{settings: {...}}`, the shape
                        // a hub's PUT accepts and every native settings screen sends. Unwrapping here is
                        // what made a standalone save look successful while writing nothing.
                        val patch = o.optJSONObject("settings") ?: o
                        if (patch.has("theme") && !hub.supportsWebTheme(patch.optString("theme", ""))) {
                            res.json(400, JSONObject()
                                .put("error", "this theme is available on this TV only")
                                .put("requestedId", patch.optString("theme", "")))
                            return
                        }
                        val touchedAddons = patch.has("addons")
                        hub.setSettings(patch)
                        // The token is write-only: answer with the redacted settings envelope, never the
                        // object that was just stored.
                        res.json(
                            200,
                            JSONObject().put("ok", true)
                                .put("settings", hub.settingsEnvelope().optJSONObject("settings"))
                                .put("effects", JSONObject().put("addonsResynced", touchedAddons)),
                        )
                    }
                    method == "PUT" || method == "POST" ->
                        res.json(400, JSONObject().put("error", "expected a JSON object of settings"))
                    else -> res.json(200, hub.settingsEnvelope())
                }
            }

            // Standalone owns no remotely reviewed catalogue. Keep the contract explicit so a TV
            // never mistakes an empty directory for a failed request or tries to send a URL here.
            path == "/app/v1/addon-registry" && method == "GET" ->
                res.json(200, JSONObject()
                    .put("reviewed", JSONArray())
                    .put("manualInstall", JSONObject().put("available", true).put("safety", "advanced-unreviewed")))

            path.startsWith("/app/v1/addon-registry/") && method == "POST" ->
                res.json(404, JSONObject().put("error", "no such reviewed source"))

            path == "/app/v1/addons" && method == "POST" -> {
                if (!requireAdminSession(res)) return
                val o = parse(body)
                val out = if (o == null) JSONObject().put("error", "an addon is a URL")
                    else hub.addAddon(o.optString("url", o.optString("manifest", "")), o.optString("name", ""))
                if (out.has("error")) res.json(addonErrorCode(s(out, "error", "")), out)
                else {
                    hub.refreshAddons()
                    res.json(
                        200,
                        JSONObject().put("ok", true).put("addon", out.opt("addon"))
                            .put("addons", hub.addonsJson()),
                    )
                }
            }

            // The four add-on control shapes a hub serves, over loopback: what one source's configuration
            // is, what setting it would do, what the installed sources can discover, and how each source is
            // behaving right now. Same paths, same keys, same honest refusals — the phone front end runs
            // unchanged against either backend.
            path == "/app/v1/addons/shelf" && method == "GET" ->
                res.json(200, JSONObject().put("shelf", hub.shelfJson()))

            path == "/app/v1/addons/discover" && method == "GET" ->
                res.json(
                    200,
                    JSONObject()
                        .put("addons", hub.discoverAddonsJson(
                            query["q"] ?: "",
                            (query["limit"]?.toIntOrNull() ?: 12).coerceIn(1, 50),
                        ))
                        .put("curated", false),
                )

            path.startsWith("/app/v1/addons/") && path.endsWith("/configure") && method == "GET" -> {
                val which = decode(path.removePrefix("/app/v1/addons/").removeSuffix("/configure"))
                val reveal = query["reveal"] == "1" || query["reveal"].orEmpty().equals("true", ignoreCase = true)
                val info = hub.addonConfigureJson(which, reveal)
                if (info == null) res.json(404, JSONObject().put("error", "no such addon").put("id", which))
                else res.json(200, JSONObject().put("addon", info))
            }

            path.startsWith("/app/v1/addons/") && path.endsWith("/configure") && method == "POST" -> {
                if (!requireAdminSession(res)) return
                val which = decode(path.removePrefix("/app/v1/addons/").removeSuffix("/configure"))
                val o = parse(body)
                // `options` is what the configure page sends; `config` is the older spelling the hub also
                // accepts. An explicit empty string means "take the options off", so absence is the only 400.
                val given = when {
                    o == null -> null
                    o.has("options") -> o.opt("options")
                    o.has("config") -> o.opt("config")
                    else -> null
                }
                if (given == null) {
                    res.json(400, JSONObject()
                        .put("error", "send the options to set, or an empty string to clear them"))
                    return
                }
                val out = hub.setAddonConfig(which, given.toString())
                if (!out.optBoolean("ok", false)) {
                    res.json(out.optInt("status", 500), out.put("id", which))
                } else {
                    // setAddonConfig already re-mounted the source; a hub invalidates its row caches at the
                    // same moment, and this backend has none — its cache is the on-device add-on answers.
                    res.json(200, out)
                }
            }

            path.startsWith("/app/v1/addons/") && method == "POST" -> {
                if (!requireAdminSession(res)) return
                val rest = path.removePrefix("/app/v1/addons/")
                val which = decode(rest.substringBefore('/'))
                val verb = rest.substringAfter('/', "")
                val changed = if (verb == "enable" || verb == "disable")
                    hub.setAddonEnabled(which, verb == "enable") else null
                if (changed == null) res.json(404, JSONObject().put("error", "no such addon").put("id", which))
                else res.json(200, JSONObject().put("ok", true).put("addon", changed))
            }

            path.startsWith("/app/v1/addons/") && method == "DELETE" -> {
                if (!requireAdminSession(res)) return
                val which = decode(path.removePrefix("/app/v1/addons/"))
                val removed = hub.removeAddon(which)
                if (removed == null) res.json(404, JSONObject().put("error", "no such addon").put("id", which))
                else res.json(200, JSONObject().put("ok", true).put("removed", removed).put("addons", hub.addonsJson()))
            }

            path == "/app/v1/addons" ->
                res.json(
                    200,
                    // Add-on metadata is enough to manage sources. Do not disclose this TV's private
                    // settings path to the embedded browser or another loopback caller.
                    JSONObject().put("addons", hub.addonsJson()),
                )

            path == "/app/v1/cache/clear" && method == "POST" -> {
                if (!requireAdminSession(res)) return
                // Every addon response is kept for a while so a shelf redraws without the network. This
                // throws that away: the next look at a catalogue is a real one.
                res.json(200, JSONObject().put("ok", true).put("cleared", hub.clearAddonCache()))
            }

            path.startsWith("/app/v1/trailer/") ->
                // This backend does not advertise trailers, so a UI that branches on capabilities never
                // asks. One that does not is answered in the same words a hub uses.
                res.json(
                    404,
                    JSONObject().put("error", "no trailer")
                        .put("identity", decode(path.removePrefix("/app/v1/trailer/")))
                        .put("reason", "this TV plays only the files it is given"),
                )

            path.startsWith("/app/v1/subs/") -> {
                val identity = decode(path.removePrefix("/app/v1/subs/"))
                // A hub reads the wanted languages from `lang` and falls back to what the profile listens
                // in; the page spells the same list `langs`. Both are read here, and the fallback is the
                // profile's own, so neither client has to know which machine it is answering.
                val asked = query["lang"] ?: query["langs"] ?: ""
                val langs = asked.split(",").map { it.trim() }.filter { it.isNotBlank() }
                    .ifEmpty { hub.subtitleLanguages(query["profile"]) }
                res.json(
                    200,
                    JSONObject().put("identity", identity).put("langs", JSONArray(langs))
                        .put("subs", hub.subsJson(identity, langs, query["type"])),
                )
            }

            path == "/app/v1/avatars/characters" ->
                res.json(200, hub.charactersJson(query["limit"]?.toIntOrNull(), query["seed"] ?: ""))

            path.startsWith("/app/v1/avatars/character/") -> {
                val face = hub.characterImage(decode(path.removePrefix("/app/v1/avatars/character/")))
                if (face == null) res.json(404, JSONObject().put("error", "no cached face"))
                else res.send(200, face.type, face.bytes)
            }

            // A hub's avatar proxy fetches a face from somewhere else and keeps it. A TV fetches nothing at
            // run time — whatever faces it has came in with the build — so this answers the way a hub with no
            // avatar service answers, and a page that was going to ask falls back to drawing a face itself.
            path.startsWith("/app/v1/avatars/proxy") ->
                res.json(503, JSONObject().put("error", "no avatar service on this TV"))

            path == "/app/v1/avatars/warm" && method == "POST" ->
                res.json(200, JSONObject().put("ok", true).put("faces", 0))

            path.startsWith("/app/v1/local/") -> localFile(res, method, path)

            path.startsWith("/app/v1/torrent/") -> torrent(res, method, path)

            path.startsWith("/app/v1/transcode/") -> {
                // Standalone-mode HEVC→H.264 transcoding: the answer carries a /app/v1/transcode/<url-encoded>
                // address when the screen cannot decode the copy's native codec. ffmpeg re-encodes video to
                // H.264 in fragmented MP4 and pipes it out; audio is copied when MP4 can carry it.
                if (method != "GET") {
                    res.json(405, JSONObject().put("error", "method not allowed"))
                    return
                }
                val encoded = path.removePrefix("/app/v1/transcode/")
                val sourceUrl = java.net.URLDecoder.decode(encoded, "UTF-8")
                // The route runs on this TV only (the gate above); this wall is the second one, for the
                // copy the play resolver chose: a public source or a file this TV minted, never the
                // household's own network probed through ffmpeg. Self-minted relative paths come back
                // as their loopback address, which is also what lets a torrent-prepared HEVC copy be
                // transcoded at all — the old http(s) prefix check refused it and answered 400.
                val resolved = TranscodeAllowlist.check(sourceUrl, port)
                if (resolved == null) {
                    res.json(403, JSONObject().put("error", TranscodeAllowlist.refusal()))
                    return
                }
                transcodeStream(res, resolved)
            }

            else -> notFound(res, path)
        }
    }

    private fun checkContentProfile(id: String?, res: Res): Boolean {
        if (id.isNullOrEmpty() || hub.hasProfileId(id)) return true
        res.json(404, JSONObject().put("error", "Choose a profile to continue").put("code", "profile-not-found"))
        return false
    }

    /** Mirror the Hub's household lock on standalone. */
    private fun requireAdminSession(res: Res): Boolean {
        if (!hub.settingsLockActive() || hub.hasAdminSession(res.headers)) return true
        res.json(403, JSONObject()
            .put("error", "the household settings PIN is needed")
            .put("gate", "settings-lock")
            .put("sessionRequired", true))
        return false
    }

    /**
     * How this server answers a stream resolution — the player's POST and the browser-facing GET share it,
     * including which status code each outcome carries. `identity` is only a backfill for the cases where the
     * resolver bailed out before it stamped one on the answer.
     */
    private fun servePlayAnswer(res: Res, answered: JSONObject, identity: String = "") {
        if (!answered.has("identity") && identity.isNotBlank()) answered.put("identity", identity)
        // A local torrent answer is a path this server owns. Make it absolute for the page
        // and the native player, which do not share this server's base URL otherwise.
        val u = answered.optString("url", "")
        if (u.startsWith("/app/v1/torrent/") || u.startsWith("/app/v1/local/")) {
            answered.put("url", "http://127.0.0.1:$port$u")
        }
        val code = when {
            !answered.has("error") -> 200
            answered.optBoolean("droppedByRule") -> 403
            answered.optBoolean("warming") -> 503
            else -> 409
        }
        res.json(code, answered)
    }

    /**
     * One indexed local file with HTTP Range support. The player sees ordinary HTTP, so it seeks and
     * retries through the same path it uses for every other copy; the opaque id is resolved through the
     * index and never treated as a filesystem path.
     */
    private fun localFile(res: Res, method: String, path: String) {
        val id = decode(path.removePrefix("/app/v1/local/"))
        val opened = hub.localStream(id)
            ?: return res.json(404, JSONObject().put("error", "no such local file").put("id", id))
        opened.use { stream ->
            val entry = stream.entry
            val size = stream.size
            if (size <= 0) return res.json(404, JSONObject().put("error", "this file is empty"))
            var start = 0L
            var end = size - 1
            var partial = false
            val range = res.headers["range"]?.trim().orEmpty()
            if (range.startsWith("bytes=", ignoreCase = true)) {
                val spec = range.substringAfter('=').substringBefore(',').trim()
                val a = spec.substringBefore('-').trim()
                val b = spec.substringAfter('-', "").trim()
                start = when {
                    a.isEmpty() && b.isNotEmpty() -> (size - (b.toLongOrNull() ?: 0L)).coerceAtLeast(0L)
                    else -> a.toLongOrNull() ?: 0L
                }
                end = if (b.isEmpty()) size - 1 else b.toLongOrNull()?.coerceAtMost(size - 1) ?: (size - 1)
                partial = true
            }
            if (start < 0 || start >= size || end < start) {
                return res.json(416, JSONObject().put("error", "range not satisfiable"))
            }
            val length = end - start + 1
            val type = TorrentEngine.mimeOf(entry.name)
            val extra = LinkedHashMap<String, String>()
            extra["Accept-Ranges"] = "bytes"
            if (partial) extra["Content-Range"] = "bytes $start-$end/$size"
            if (method == "HEAD") {
                res.begin(if (partial) 206 else 200, type, length, extra)
                return res.end()
            }
            try {
                stream.input.channel.position(start)
            } catch (t: Throwable) {
                return res.json(416, JSONObject().put("error", "this provider cannot seek"))
            }
            res.begin(if (partial) 206 else 200, type, length, extra)
            val buf = ByteArray(LOCAL_CHUNK)
            var left = length
            while (left > 0) {
                val want = minOf(buf.size.toLong(), left).toInt()
                val n = try { stream.input.read(buf, 0, want) } catch (t: Throwable) { -1 }
                if (n <= 0) break
                if (!res.write(buf, 0, n)) break
                left -= n
            }
            res.end()
        }
    }

    /**
     * A prepared torrent file with HTTP Range support. The first chunk is awaited before the head is
     * written so a cold swarm answers 503 (warming) rather than a truncated 200; after that every read
     * waits only for the pieces covering that byte range.
     */
    private fun torrent(res: Res, method: String, path: String) {
        val rest = path.removePrefix("/app/v1/torrent/")
        val hash = decode(rest.substringBefore('/'))
        val fileId = rest.substringAfter('/', "").toIntOrNull()
        if (hash.isBlank() || fileId == null) {
            return res.json(400, JSONObject().put("error", "torrent and file are required"))
        }
        var opened = TorrentEngine.find(hash, fileId)
        if (opened == null) {
            // This address outlives the process that minted it: the player keeps the URL across a pause, a
            // crash, an app update and a resume tomorrow. The in-memory registry does not, while the swarm
            // and most of the cached pieces do. Answering 404 at an address the screen is still holding is
            // what made a resumed film look broken, so re-resolve the magnet remembered for this hash —
            // normally instant, because the pieces are already on disk.
            opened = TorrentEngine.reopen(hash)?.let { TorrentEngine.find(it.hash, it.fileId) }
                ?: return res.json(404, JSONObject()
                    .put("error", "torrent not prepared")
                    .put("hash", hash)
                    .put("detail", "this TV no longer has this copy open, and the swarm could not be found again"))
        }
        val size = opened.prepared.size
        var start = 0L
        var end = size - 1
        var partial = false
        val range = res.headers["range"]?.trim().orEmpty()
        if (range.startsWith("bytes=", ignoreCase = true)) {
            val spec = range.substringAfter('=').substringBefore(',').trim()
            val a = spec.substringBefore('-').trim()
            val b = spec.substringAfter('-', "").trim()
            start = when {
                a.isEmpty() && b.isNotEmpty() -> (size - b.toLongOrNull().orZero()).coerceAtLeast(0L)
                else -> a.toLongOrNull() ?: 0L
            }
            end = if (b.isEmpty()) size - 1 else b.toLongOrNull()?.coerceAtMost(size - 1) ?: (size - 1)
            partial = true
        }
        if (start < 0 || start >= size || end < start) {
            return res.json(416, JSONObject().put("error", "range not satisfiable"))
        }
        val length = end - start + 1
        val type = TorrentEngine.mimeOf(opened.prepared.name)
        val extra = LinkedHashMap<String, String>()
        extra["Accept-Ranges"] = "bytes"
        if (partial) extra["Content-Range"] = "bytes $start-$end/$size"
        if (method == "HEAD") {
            res.begin(if (partial) 206 else 200, type, length, extra)
            return res.end()
        }

        // Wait for the first chunk before committing the status line. A cold copy then answers 503,
        // which the player already knows how to retry; a 200 followed by silence is not honest.
        val first = TorrentEngine.read(opened, start, TORRENT_CHUNK)
            ?: return res.json(503, JSONObject().put("error", "torrent warming").put("warming", true).put("retryAfterMs", 5000))
        res.begin(if (partial) 206 else 200, type, length, extra)
        if (!res.write(first)) return
        var at = start + first.size
        while (at <= end) {
            val want = minOf(TORRENT_CHUNK.toLong(), end - at + 1).toInt()
            val chunk = TorrentEngine.read(opened, at, want) ?: break
            if (chunk.isEmpty()) break
            if (!res.write(chunk)) break
            at += chunk.size
        }
        res.end()
    }

    /**
     * Standalone-mode transcoding: ffmpeg re-encodes `sourceUrl` to H.264 fragmented MP4 and pipes
     * it to this HTTP response. Mirrors `hub/core/remux.js` `tc=1`. The client sees an ordinary
     * seekable HTTP address; ffmpeg dies when the connection closes.
     */
    private fun transcodeStream(res: Res, sourceUrl: String) {
        // Write the HTTP head first with no Content-Length (stream length is unknown — the
        // connection close signals end of body, same as a hub's progressive MP4 answer).
        res.begin(200, "video/mp4", -1, extra = mapOf("X-Transcoded" to "h264"))

        // Block this route handler until the client disconnects or ffmpeg finishes. The socket
        // stays open for the duration of the transcode; LoopbackServer closes it when route()
        // returns. This ties up one pool thread per transcode — acceptable for single-playback TV.
        val latch = java.util.concurrent.CountDownLatch(1)
        val cancel = AtomicBoolean(false)
        val sessionId = VideoTranscoder.get(context).transcode(
            sourceUrl, res.output(), cancel,
            onWriteFailed = { cancel.set(true); latch.countDown() },
            onComplete = { latch.countDown() }
        )
        res.onClose {
            cancel.set(true)
            latch.countDown()
        }

        try { latch.await() } catch (_: InterruptedException) {}
        cancel.set(true)

        // Redacted, not raw: a copy's address may carry a debrid token in its path, and this line
        // lands in a logcat any other app on the TV can read. The session id stays, so a stuck
        // transcode can still be matched to the press that asked for it.
        Log.i("ScenixLocalServer", "transcode session=$sessionId source=${AddonConfig.redactUrl(sourceUrl)} done")
    }

    private fun Long?.orZero(): Long = this ?: 0L

    private fun addonErrorCode(error: String): Int = when (error) {
        "already installed" -> 409
        "manifest not reachable" -> 502
        else -> 400
    }


    companion object {
        private val PROFILE_CONTENT_ROUTES = setOf(
            "/app/v1/home", "/app/v1/search", "/app/v1/genre", "/app/v1/addon-catalog",
            "/app/v1/live/channels", "/app/v1/prefs",
        )
        private const val TORRENT_CHUNK = 256 * 1024
        private const val LOCAL_CHUNK = 128 * 1024

        /**
         * Set while the TV is paired to a hub: the address this TV hands every question about data to.
         * It is what lets `http://<this TV>:8787` open the household's page while the TV is paired — one
         * household, two addresses, so whichever one a person happens to have typed works.
         */
        @Volatile @JvmStatic var pairedHub: String? = null

        @Volatile private var instance: LocalServer? = null

        /**
         * One server per process, on one port, started when the native client asks for it. The port is
         * ephemeral and never written down: the client uses it only as its local API origin, so nothing
         * outside this app has to know the number.
         */
        fun portFor(context: Context): Int {
            instance?.let { return it.port }
            synchronized(this) {
                instance?.let { return it.port }
                val s = try {
                    LocalServer(LocalHub.get(context), context.assets, context)
                } catch (t: Throwable) {
                    // The screens fall back to the paired hub when this answers 0; leave a record of
                    // why the TV's own server did not start, or the fallback looks like a config bug.
                    android.util.Log.w("ScenixLocalServer", "own server not started", t)
                    return 0
                }
                s.start()
                instance = s
                return s.port
            }
        }

        /**
         * The TV-local API's LAN address. This is not a browser-management address: standalone keeps
         * browser controls on a paired Hub until it ships an independently secured web surface.
         */
        fun webBase(context: Context): String {
            val port = portFor(context)
            val ip = runCatching {
                java.util.Collections.list(java.net.NetworkInterface.getNetworkInterfaces())
                    .asSequence()
                    .filter { it.isUp && !it.isLoopback }
                    .flatMap { n -> java.util.Collections.list(n.inetAddresses).asSequence() }
                    .firstOrNull { a -> a is java.net.Inet4Address && !a.isLoopbackAddress && a.isSiteLocalAddress }
                    ?.hostAddress
            }.getOrNull()
            return if (ip.isNullOrBlank()) "" else "http://$ip:$port"
        }
    }
}
