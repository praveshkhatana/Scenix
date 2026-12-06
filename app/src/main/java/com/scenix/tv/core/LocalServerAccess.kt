package com.scenix.tv.core

/**
 * Which requests on the TV's own HTTP server may come from another machine.
 *
 * The standalone TV binds `0.0.0.0:8787` on purpose: the phone-pairing flow hands a phone the
 * address `http://<this TV>:8787` (core/PhonePairing), so the web remote and the Settings page must
 * answer over the LAN. That same socket, however, also carries the routes that run the household's
 * media machinery — playback control, the local-file and torrent servers, and the transcoder, which
 * opens whatever URL it is given. None of those are part of the pairing surface: the phone remote
 * sends key and text events (`core/RemoteSession`), the send-to-TV flow asks `GET /app/v1/stream/`
 * what a title can be watched from and then drives the TV with key events, and no page this TV
 * serves calls play, transcode or the file servers — their answers carry loopback addresses that
 * mean a different machine on the phone. A pairing token is the alternative shape, but the pairing
 * flow has no token channel for `/app/v1` (the QR encodes a bare origin), so the gate here is the
 * origin itself: the machine's own player talks to this server over loopback, and everything that
 * can start playback, serve this TV's files or fetch a URL into ffmpeg is refused to every other
 * address on the network.
 */
object LocalServerAccess {

    /** The decision for one request: answer it, or answer that it is not the caller's to make. */
    enum class Verdict { ALLOW, DEVICE_ONLY }

    /**
     * One gate, evaluated before anything else on the route. Loopback callers — the TV's own
     * screens, its player and its own HTTP client — always pass; every other address passes only
     * when the path is outside the media machinery.
     */
    fun gate(fromLoopback: Boolean, method: String, path: String): Verdict =
        if (!fromLoopback && isDeviceInternal(method, path)) Verdict.DEVICE_ONLY else Verdict.ALLOW

    /**
     * The routes only this TV's own player may reach. Paths arrive already stripped of their query
     * string, so matching is exact-prefix on the path alone; the method does not change the answer,
     * because each of these paths exists only to run or serve playback machinery — the parameter
     * rides the signature so the contract is complete and the test can pin that it stays that way.
     *
     * Deliberately outside this set:
     *  · `GET /app/v1/stream/` — the send-to-TV question a paired phone asks in flight.
     *  · the `/app/v1/remote` routes — the pairing channel itself.
     *  · the read-only browsing and Settings reads — what the paired phone's page reads.
     *  · the Settings/admin writes — they carry their own gate (the household Settings PIN,
     *    `requireAdminSession`), which is what the pairing flow authenticates with.
     */
    @Suppress("UNUSED_PARAMETER")
    fun isDeviceInternal(method: String, path: String): Boolean = when {
        // Start and switch playback on this TV.
        path == "/app/v1/play" || path == "/app/v1/switch" -> true
        // ffmpeg re-encodes whatever URL it is handed — an arbitrary-URL proxy if left open.
        path.startsWith("/app/v1/transcode/") -> true
        // This TV's local library and torrent-prepared files, served with Range support.
        path.startsWith("/app/v1/local/") || path.startsWith("/app/v1/torrent/") -> true
        else -> false
    }
}
