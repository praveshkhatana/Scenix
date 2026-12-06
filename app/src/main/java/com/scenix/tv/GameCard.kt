package com.scenix.tv

/** One shelf of the Game mode, and one card on it, as the hub's /app/v1/games answers them. */
/** One shelf of the Game mode, and one card on it, as the hub's /app/v1/games answers them. */
data class GameCard(
    val identity: String,
    val title: String,
    /** Portrait-ish cover for the rail — the artwork the reference prints into each launch tile. */
    val poster: String,
    /** The same art at stage scale; a wide key art when the catalogue has one. */
    val backdrop: String,
    val playUrl: String,
    /** A second address for titles whose first host refuses this region; empty when there is none. */
    val fallbackUrl: String,
    /** True when the port's server demands cross-origin isolation — Android WebView never grants it. */
    val coi: Boolean,
    /** Whether this port answers a real controller — the couch's first question. */
    val pad: Boolean,
    /** Whether the port still answers a keyboard. */
    val kb: Boolean,
    /** Whether the port answers touch gestures. */
    val touch: Boolean,
    /** "desktop" for hosts that answer web portals only when the browser claims a desktop UA. */
    val ua: String,
    val desc: String,
    /** The shelf the card came from, shown as a fact on its page. */
    val category: String,
    /** Playtested on this box class: loaded clean, ran frames, answered the remote. */
    val verified: Boolean = false,
)
