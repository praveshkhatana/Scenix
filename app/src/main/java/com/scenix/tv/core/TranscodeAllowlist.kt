package com.scenix.tv.core

/**
 * Which source addresses this TV's own transcoder may open.
 *
 * The standalone transcode route re-encodes whatever URL arrives in it, and ffmpeg fetches that
 * URL with no further questions. The play resolver builds transcode requests from copies it
 * resolved itself, so the honest allowlist mirrors where those copies come from:
 *
 *  · an address this TV minted — the torrent and local-file servers it runs on its own loopback.
 *    These arrive as the relative paths the play answer carried (or as their absolute loopback
 *    spellings), and they are rewritten to the loopback address before ffmpeg is handed them.
 *  · a public address — the copies a third-party source handed over: the same URLs the player
 *    would open itself when no transcode is needed, over the same trust.
 *
 * Everything aimed at this TV's own network is refused: a private-range or link-local address, a
 * LAN spelling, or a loopback address that is not this server's own port — the last one matters
 * most, because ffmpeg opening `http://127.0.0.1:<other port>/` turns a transcode request into a
 * probe of whatever else is listening on this box. A bare name without a dot is refused too: it is
 * neither provably the household nor a resolvable copy, so ffmpeg is never handed one to guess with.
 *
 * The transcode route itself answers this TV only (core/LocalServerAccess), so these rules are the
 * second wall: the first keeps other machines away, this one keeps a resolved copy from pointing
 * ffmpeg into the household.
 */
object TranscodeAllowlist {

    /** The self-minted routes an ffmpeg source may ride. */
    private val SELF_ROUTES = listOf("/app/v1/torrent/", "/app/v1/local/")

    /**
     * The address ffmpeg should open, or null when the source is refused. A self-minted relative
     * path comes back as its loopback address; every other allowed address comes back unchanged.
     */
    fun check(sourceUrl: String, selfPort: Int): String? {
        val url = sourceUrl.trim()
        if (url.isBlank() || selfPort <= 0) return null
        if (SELF_ROUTES.any { url.startsWith(it) }) {
            // A `..` segment here would walk the minted route off its own path once the server
            // normalizes the URL, so a relative source is only taken literally.
            if (url.split('/').any { it == ".." || it == "." }) return null
            return "http://127.0.0.1:$selfPort$url"
        }

        val uri = try { java.net.URI(url) } catch (t: Throwable) { return null }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]")?.trimEnd('.')?.lowercase()
            ?: return null
        if (host.isBlank()) return null

        if (isLoopbackSpelling(host)) {
            // This TV's own files, in the absolute spelling an earlier answer may still carry —
            // but only this server's port and only the routes it mints, never another service.
            val selfPath = uri.rawPath.orEmpty()
            return if (portOf(uri, scheme) == selfPort &&
                SELF_ROUTES.any { selfPath.startsWith(it) } &&
                selfPath.split('/').none { it == ".." || it == "." }
            ) url else null
        }
        // Anything the household could be reached on is refused, and so is a bare label: neither
        // the household nor a resolvable copy. What remains is a real domain or a public literal —
        // the same class of address the player would open itself.
        if (CleartextPolicy.isLanOrLocalHost(host)) return null
        if (!host.contains('.') && !host.contains(':')) return null
        return url
    }

    /** A refusal sentence for the route's answer, so a refused source explains itself once. */
    fun refusal(): String =
        "the transcoder only opens public copies or files this TV prepared itself"

    private fun isLoopbackSpelling(host: String): Boolean =
        host == "localhost" || host.endsWith(".localhost") ||
            (host.contains(':') && host.startsWith("::1")) ||
            Regex("^127(?:\\.\\d{1,3}){3}$").matches(host)

    private fun portOf(uri: java.net.URI, scheme: String): Int = when {
        uri.port >= 0 -> uri.port
        scheme == "https" -> 443
        else -> 80
    }
}
