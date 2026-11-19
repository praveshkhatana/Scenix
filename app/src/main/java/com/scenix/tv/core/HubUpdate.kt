package com.scenix.tv.core

import android.content.Context
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * The hub keeps its own build current, so a household that updates its television does not end up
 * with a new app driving an old backend.
 *
 * The hub's checkout is the same repository this app is built from, and the hub publishes the facts
 * about itself at `GET /app/v1/hub/update` and the clean fast-forward pull at `POST` (the hub's
 * core/update.js). This file is the television's half of that agreement: Settings gives the person an
 * "Update hub" row, and [followIfNeeded] nudges once per app run right after a hub answers — so an
 * APK installed today drags its hub forward today, with nobody walking to the machine the hub runs on.
 *
 * VERSION CONTRACT (`hub-update/2`). The one rule this half depends on: `behind == 0` never means
 * "up to date" by itself. A hub on a branch with no upstream, a hub whose origin it cannot reach, a
 * detached hub and a hub installed from a tarball all answer `behind: 0`, because there is nothing to
 * count against. The hub therefore names its situation in `state` — current | behind | diverged |
 * dirty | detached | no-upstream | fetch-failed | nogit — plus a one-sentence `summary`. Reading only
 * `behind` is exactly how a hub that had never been asked logged "is current" while it sat 361 commits
 * behind. Every decision here goes through [isCurrent], which refuses to call anything current that
 * the hub cannot actually demonstrate.
 *
 * The same route also carries the release identity of this household: `version` (channel, hubVersion,
 * and the app version code/name this build was cut from) and `apk` (what the hub will hand out at
 * `?apk=1`). [Updates] reads those through here, so a paired television learns where its releases live
 * from the machine it already trusts instead of from a repository name baked into the APK.
 *
 * The nudge never asks and never nags: when the hub declines (its checkout carries the owner's own
 * edits, it is not a git checkout at all, or it predates this route), that is the hub's business — the
 * Settings row surfaces the same answer on demand, and the hub logs it too.
 */
object HubUpdate {
    private const val TAG = "ScenixHubUpdate"

    /** What the hub says about its own build. */
    data class State(
        val git: Boolean,
        val commit: String?,
        val branch: String?,
        val behind: Int,
        val canUpdate: Boolean,
        val blocked: String?,
        // ---- contract hub-update/2 -------------------------------------------------------------
        // Defaults keep an older hub's answer parseable rather than wrong: with no `state` field this
        // says "I do not know", and [isCurrent] is the only place that decides what "current" means.
        val state: String = "unknown",
        val ahead: Int = 0,
        val upstream: String? = null,
        val summary: String? = null,
        /** Whether the hub will restart itself after pulling, or whether a supervisor has to. */
        val restarts: Boolean = true,
        /** Where this hub's history comes from — the release host the household actually uses. */
        val originHost: String = "",
        val originSlug: String = "",
        /** The release identity this install was cut from (the hub's VERSION file). */
        val channel: String = "",
        val hubVersion: String = "",
        val appVersionCode: Int = 0,
        val appVersionName: String = "",
        /** The newest APK this hub will serve, or null when none is published. */
        val apk: Apk? = null,
    )

    /** An APK the hub is holding for this household. Compared by integer, never by hash. */
    data class Apk(
        val versionCode: Int,
        val versionName: String,
        val channel: String,
        val size: Long,
        val sha256: String,
        /** Path on the hub, e.g. `/app/v1/hub/update?apk=1`. */
        val path: String,
    )

    /**
     * Read the hub's build state. Blocks — call off the main thread. Null when this hub predates
     * the route (a 404) or did not answer JSON; that is an old hub, not an error to shout about.
     */
    fun status(base: String, token: String): State? {
        val s = call(base, token, "GET", 15_000) ?: return null
        if (!s.has("git")) return null
        val apk = s.optJSONObject("apk")?.takeIf { it.optBoolean("published") }?.let { a ->
            Apk(
                versionCode = a.optInt("versionCode"),
                versionName = a.optString("versionName"),
                channel = a.optString("channel"),
                size = a.optLong("size"),
                sha256 = a.optString("sha256"),
                path = a.optString("url", "/app/v1/hub/update?apk=1"),
            )
        }
        val remote = s.optJSONObject("remote")
        val version = s.optJSONObject("version")
        return State(
            git = s.optBoolean("git"),
            commit = s.optString("commit").ifBlank { null },
            branch = s.optString("branch").ifBlank { null },
            behind = s.optInt("behind"),
            canUpdate = s.optBoolean("canUpdate"),
            blocked = s.optString("blocked").ifBlank { null },
            state = s.optString("state").ifBlank { legacyState(s) },
            ahead = s.optInt("ahead"),
            upstream = s.optString("upstream").ifBlank { null },
            summary = s.optString("summary").ifBlank { null },
            restarts = if (s.has("restarts")) s.optBoolean("restarts") else true,
            originHost = remote?.optString("host").orEmpty(),
            originSlug = remote?.optString("slug").orEmpty(),
            channel = version?.optString("channel").orEmpty(),
            hubVersion = version?.optString("hubVersion").orEmpty(),
            appVersionCode = version?.optInt("appVersionCode") ?: 0,
            appVersionName = version?.optString("appVersionName").orEmpty(),
            apk = apk,
        )
    }

    /**
     * What a pre-contract hub was saying. Those builds only ever set `blocked` when something stops
     * them and left `behind` at 0 for every other reason too, so an unanswered question is reported as
     * "unknown" rather than "current" — that conflation is the bug this contract exists to kill.
     */
    private fun legacyState(s: JSONObject): String {
        if (!s.optBoolean("git")) return "nogit"
        val blocked = s.optString("blocked")
        if (blocked.isNotBlank()) return when {
            blocked.contains("not a git") -> "nogit"
            blocked.contains("detached") -> "detached"
            blocked.contains("uncommitted") -> "dirty"
            blocked.contains("upstream") -> "no-upstream"
            else -> "blocked"
        }
        return if (s.optInt("behind") > 0) "behind" else "unknown"
    }

    /** Only true when the hub demonstrated it is at its upstream's tip. Everything else is a sentence. */
    fun isCurrent(s: State): Boolean = s.state == "current"

    /** One honest line for a screen: what this hub is, in the words the hub itself chose. */
    fun rowText(s: State): String = when {
        !s.git -> s.summary ?: s.blocked ?: "This Hub is not a git checkout"
        isCurrent(s) -> "The Hub is up to date (${s.commit}, ${s.channel.orEmpty()})"
        s.behind > 0 && s.canUpdate -> "The Hub is ${s.behind} commit(s) behind and can update now"
        else -> s.summary ?: s.blocked ?: "The Hub cannot tell whether it is current"
    }

    /** Ask the hub to pull and restart. Blocks; the process gap is a second or two. */
    fun updateNow(base: String, token: String): JSONObject? = call(base, token, "POST", 120_000)

    private fun call(base: String, token: String, method: String, timeoutMs: Int): JSONObject? {
        // This call is authenticated with the hub token; plain HTTP outside the house would hand
        // that credential to whoever impersonates the hub, so it is refused here first.
        if (!CleartextPolicy.allowsCleartext("$base/app/v1/hub/update")) {
            Log.w(TAG, "hub update refused: ${CleartextPolicy.refusal(base)}")
            return null
        }
        return try {
            val conn = URL("$base/app/v1/hub/update").openConnection() as HttpURLConnection
            conn.connectTimeout = 10_000
            conn.readTimeout = timeoutMs
            conn.requestMethod = method
            conn.setRequestProperty("Accept", "application/json")
            if (token.isNotBlank()) conn.setRequestProperty("Authorization", basicAuth(token))
            if (method == "POST") {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write("{}".toByteArray()) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            if (code == 404 || text.isBlank()) null else runCatching { JSONObject(text) }.getOrNull()
        } catch (e: Exception) {
            null
        }
    }

    /** The hub's shared-token gate, in the one place that knows how this app speaks to a hub. */
    internal fun basicAuth(token: String): String =
        "Basic " + Base64.encodeToString("scenix:$token".toByteArray(), Base64.NO_WRAP)

    @Volatile private var nudged = false

    /** Forget the once-per-run guard: a viewer who just chose a different hub deserves the nudge again. */
    fun reset() { nudged = false }

    /**
     * Once per run, right after a hub answers: if that hub is behind its origin and allowed to
     * fast-forward, pull it now. Silent either way — the hub restarts within a second and
     * [HubWatch]'s probe re-finders it — because this is the household staying coherent, not an
     * event a viewer chose. Every branch logs something different on purpose: "current", "behind" and
     * "could not tell" used to be one line, which is how a stale hub passed for an up-to-date one.
     */
    fun followIfNeeded(context: Context, base: String, token: String) {
        if (nudged) return
        nudged = true
        Thread({
            val s = status(base, token)
            when {
                s == null -> Log.i(TAG, "hub at $base answers no update route — an older hub, left alone")
                !s.git -> Log.i(TAG, "hub at $base is not a git checkout: ${s.blocked} — it updates by being replaced")
                !isCurrent(s) && s.behind <= 0 ->
                    Log.i(TAG, "hub at $base cannot confirm it is current (${s.state}): ${s.blocked ?: s.summary}")
                s.behind > 0 && !s.canUpdate ->
                    Log.i(TAG, "hub at $base is ${s.behind} commits behind but will not self-pull: ${s.blocked}")
                s.behind > 0 -> {
                    val r = updateNow(base, token)
                    Log.i(
                        TAG,
                        if (r?.optBoolean("updated") == true) {
                            "hub followed the app: " + r.optString("from") + " -> " + r.optString("to") +
                                (if (r.optBoolean("restarts", true)) ", hub restarts" else ", hub waits for its supervisor")
                        } else {
                            "hub declined to update: " + (r?.optString("reason") ?: "no answer")
                        },
                    )
                }
                else -> Log.i(TAG, "hub at $base is current (${s.commit} on ${s.branch}, channel ${s.channel})")
            }
        }, "scenix-hubupdate").apply { isDaemon = true }.start()
    }
}
