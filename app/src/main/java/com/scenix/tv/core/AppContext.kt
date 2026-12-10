package com.scenix.tv.core

import android.app.Application
import android.widget.FrameLayout

/**
 * Everything the native setup screen may reach: theme, prefs and the hub client.
 * The web shell does not use this object for its interface — it only borrows the same [Prefs] to
 * find the page — so this surface stays deliberately small.
 */
class AppContext(
    val app: Application,
    var theme: Theme,
    val prefs: Prefs,
) {
    /**
     * The console room reads its palette from the pack that owns this context, once per context:
     * every screen is handed one of these objects, so this is the single place a theme meets a screen
     * and the only spot that has to remember to hand the console library its tokens.
     */
    init {
        Console.adopt(theme)
    }

    /**
     * The watcher that decides whether this TV has a hub to open. Installed once by MainActivity;
     * the pairing screen reaches through it when the viewer picks a backend.
     */
    var watch: HubWatch? = null
}

/**
 * The surface a native screen is given. A screen never reaches into the Activity; it asks to be
 * moved, and the host decides how.
 */
interface ScreenHost {
    val app: AppContext

    /** The container this screen must fill. Already cleared. */
    fun container(): FrameLayout

    /** The id of the screen on top. */
    fun currentScreenId(): String

    /** Re-render the screen that is on top, without pushing it onto a stack. */
    fun refresh() {}

    fun toast(msg: String)

    /** Leave the setup screen and open the product: the hub's web UI over the native player. */
    fun openShell()
}
