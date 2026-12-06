package com.scenix.tv.core

import java.net.URI

/**
 * The rules behind the add-on control surface — what the option part of a configured address is, how it is
 * masked before it reaches a screen, and how a configure string becomes an address again.
 *
 * These are the standalone twin of hub/core/addons.js:2651-2688 (`optionSegments`, `redactSegment`,
 * `withOptions`). The masking rule matters more on a television than on a hub: a Settings screenshot from a
 * support conversation carries whatever this returns, and a debrid token in that path is a paid account
 * belonging to someone in the house. One rule, two backends, so the same path reads redacted whichever box
 * answered.
 */
object AddonConfig {

    /** Option names whose value is a credential even when it does not look like one. */
    private val SECRET = Regex("(key|token|secret|pass|auth|login|cred|apikey)", RegexOption.IGNORE_CASE)

    /** A long opaque run is a credential whatever its name says. */
    private val OPAQUE = Regex("[A-Za-z0-9+/_-]{24,}")

    /** Path segments that carry configuration, i.e. everything between the host and `manifest.json`. */
    fun optionSegments(manifestUrl: String): List<String> = try {
        URI(manifestUrl).path.orEmpty().split('/').filter { it.isNotEmpty() && !it.endsWith(".json", true) }
    } catch (e: Exception) {
        emptyList()
    }

    /**
     * Hide the value, keep the shape: `sizefilter=200MB-1.5GB` stays readable because it is a preference,
     * `premiumize:LTnw…` and `apikey=…` do not, because they are an account.
     */
    fun redactSegment(seg: String): String {
        val s = seg
        val eq = s.indexOf('=')
        val name = if (eq < 0) s else s.substring(0, eq)
        val value = if (eq < 0) "" else s.substring(eq + 1)
        val opaque = OPAQUE.containsMatchIn(if (value.isNotEmpty()) value else s)
        if (!SECRET.containsMatchIn(name) && !SECRET.containsMatchIn(value) && !opaque) return s
        return if (eq < 0) name.substringBefore(':') + ":***" else name + "=***"
    }

    /** Every option segment of an address, masked — for a log line or a Settings row. */
    fun redactUrl(url: String): String = try {
        val u = URI(url)
        val path = u.path.orEmpty().split('/').joinToString("/") { if (it.isEmpty()) it else redactSegment(it) }
        URI(u.scheme, u.authority, path, u.query, u.fragment).toString()
    } catch (e: Exception) {
        url
    }

    /**
     * Turn what a configure page hands back into the manifest address that address implies. A caller may send
     * the option path (`stream/200MB-1.5GB`), a bare `sizefilter=…`, a full manifest URL, or an empty string,
     * which means "take the options off". Null when the strings do not describe an HTTP(S) address at all —
     * the caller must then refuse the change rather than unmount a working source.
     *
     * Same construction as hub/core/addons.js:2745-2747: the origin of the installed source plus the option
     * path the configure page returned. A host that mounts its add-ons under a directory prefix spells that
     * prefix into the string it hands back, because it is part of the options as far as that host is concerned.
     */
    fun buildAddress(before: String, options: String?): String? {
        val raw = (options ?: "").trim()
        return try {
            // `String.matches` anchors both ends, and the hub's rule is a prefix test — so test that way.
            if (Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(raw)) raw
            else {
                val u = URI(before)
                if (u.scheme == null || u.authority == null) return null
                if (!u.scheme.equals("http", true) && !u.scheme.equals("https", true)) return null
                val joined = raw.trim('/')
                val path = (if (joined.isEmpty()) "" else "/$joined") + "/manifest.json"
                URI(u.scheme, u.authority, path, null, null).toString()
            }
        } catch (e: Exception) {
            null
        }
    }
}
