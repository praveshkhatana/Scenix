package com.scenix.tv.core

/**
 * What a failed copy of a video means to a person holding a remote. The household rule is that a viewer
 * never reads a machine's own vocabulary, so the media3 error names stay in logcat — where they are a
 * diagnosis — and only these sentences reach the screen. An unknown name still yields an honest line
 * rather than the enum, because a banner that prints a constant is a banner nobody can act on.
 */
internal object TubeCopyWords {

    /** One short clause naming what went wrong, in the viewer's language. Never contains an error code. */
    fun line(code: String): String = when (code) {
        // Google kept the bytes for itself: refused at the HTTP layer, or answered something that isn't media.
        "ERROR_CODE_IO_BAD_HTTP_STATUS", "ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE" ->
            "YouTube would not hand over this copy"
        "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", "ERROR_CODE_IO_NO_POSITIONAL_READ_SUPPORT",
        "ERROR_CODE_IO_UNSPECIFIED" ->
            "This television could not reach YouTube for this copy"
        "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT" ->
            "YouTube took too long to answer for this copy"
        "ERROR_CODE_BEHIND_LIVE_WINDOW" ->
            "The clip moved on while this copy was loading"
        "ERROR_CODE_TIMEOUT" ->
            "YouTube took too long to open this copy"
        // The copy arrived but the hardware cannot read it.
        "ERROR_CODE_DECODING_FAILED", "ERROR_CODE_DECODER_INIT_FAILED",
        "ERROR_CODE_DECODER_RESOURCE_MISSING", "ERROR_CODE_DECODER_QUERY_FAILED" ->
            "This television cannot decode this copy"
        "ERROR_CODE_PARSING_MANIFEST_MALFORMED", "ERROR_CODE_PARSING_CONTAINER_MALFORMED",
        "ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED", "ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED" ->
            "The list YouTube offered for this copy is not one this player can read"
        "ERROR_CODE_BEHIND_LIVE_WINDOW_RETRYABLE" ->
            "That live copy fell behind — trying another"
        "ERROR_CODE_AUTHENTICATION_EXPIRED", "ERROR_CODE_LICENSE_SERVER_STATUS_CODE",
        "ERROR_CODE_LICENSE_ERROR", "ERROR_CODE_NEEDS_REFRESH" ->
            "YouTube wants this account signed in before it lends this copy"
        "ERROR_CODE_CONTENT_ALREADY_PLAYING", "ERROR_CODE_PLAYLIST_ENDED",
        "ERROR_CODE_PLAYLIST_IN_PROGRESS", "ERROR_CODE_PLAYLIST_INVALID_ENTRY",
        "ERROR_CODE_PLAYLIST_INVALID_START", "ERROR_CODE_PLAYLIST_UNSUPPORTED_FRAGMENT" ->
            "That copy was already finished with"
        else -> "That copy did not play"
    }

    /** True when a sentence is safe to print: it carries no machine token, whatever the map above becomes. */
    fun printable(text: String): Boolean =
        !Regex("ERROR_CODE|PlaybackException|IllegalState|HttpException").containsMatchIn(text)
}
