package com.scenix.tv

import android.app.Activity
import android.app.Application
import android.net.http.HttpResponseCache
import android.os.Bundle
import android.util.Log
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.HubEndpoint
import com.scenix.tv.core.PhoneRemote
import com.scenix.tv.core.PerfProbe
import com.scenix.tv.core.Prefs
import com.scenix.tv.core.Theme
import com.scenix.tv.core.TubeLibrary
import java.io.File

/**
 * Builds the app context exactly once: theme and prefs. The interface itself is the hub's web UI;
 * this is only what the native launcher needs before it can open the shell.
 */
class ScenixApp : Application() {

    lateinit var prefs: Prefs
        private set
    lateinit var theme: Theme
        private set
    lateinit var ctx: AppContext
        private set
    private var appearanceScope: String? = null

    /**
     * The phone remote belongs to the running app, not to the screen that showed its QR: keys steer
     * whatever is in front and typed text reaches the field on screen, so a pairing opened in
     * Settings keeps working through Search, Detail and the player until the TV leaves the foreground.
     */
    lateinit var phoneRemote: PhoneRemote
        private set

    override fun onCreate() {
        super.onCreate()
        val metrics = resources.displayMetrics
        val w = metrics.widthPixels
        val h = metrics.heightPixels

        installImageCache()

        prefs = Prefs(this)
        // Hand the image loader the hub's address once it is known, so posters fly over the LAN from the
        // hub's cached copies instead of from a distant CDN. Resolved on a background thread because the
        // resolver touches prefs and may bring up the local server; until it lands, images load direct.
        Thread {
            BrowseImages.setHubOrigin(runCatching { HubEndpoint.base(this) }.getOrNull())
        }.apply { isDaemon = true; name = "scenix-hub-origin" }.start()
        TubeLibrary.rememberLegacyBackend(this)
        val profileId = prefs.appearanceProfile()
        appearanceScope = profileId?.let(prefs::profileScope)
        theme = loadTheme(w, h, profileId)
        ctx = AppContext(this, theme, prefs)
        phoneRemote = PhoneRemote(this, ctx)
        // `adb shell setprop debug.scenix.perf 1` arms the frame profiler in this process. Nothing
        // is installed on a release build, so a viewer never pays for the measurement (core/PerfProbe).
        PerfProbe.arm(this)
        // The remote needs to know which screen is in front (keys are dispatched into it) and whether
        // the app has any screen at all (a backgrounded TV closes the pairing honestly).
        val catalog = BrowseApi(this, prefs)
        val visibility = java.util.WeakHashMap<Activity, Long>()
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                val profile = activity.intent?.getStringExtra("profile")
                if (profile != null && visibility[activity]?.let { it != catalog.visibilityRevision(profile) } == true) {
                    activity.window.decorView.visibility = android.view.View.INVISIBLE
                    activity.recreate()
                    return
                }
                phoneRemote.noteResumed(activity)
                PerfProbe.install(activity)
            }
            override fun onActivityPaused(activity: Activity) = phoneRemote.notePaused(activity)
            override fun onActivityStarted(activity: Activity) = phoneRemote.noteForeground(true)
            override fun onActivityStopped(activity: Activity) {
                phoneRemote.noteForeground(false)
                // Leave the foreground with the numbers the walk collected, not scattered through
                // the log behind the next screen's traffic.
                PerfProbe.dumpSummary()
            }
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
                if (activity is BrowseActivity || activity is ShelfActivity || activity is DetailActivity || activity is SearchActivity) {
                    activity.intent?.getStringExtra("profile")?.let { visibility[activity] = catalog.visibilityRevision(it) }
                }
            }
            override fun onActivityDestroyed(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
        })
    }

    /**
     * A disk cache for the artwork. Both CDNs Scenix uses send year-long `Cache-Control` headers, so
     * the HTTP layer can keep every poster/backdrop/still the TV has already seen. Without this,
     * opening Home after a restart — or scrolling back up a shelf — re-downloaded the same 30–90 KB
     * pictures through two workers, which is exactly the second of grey tiles the viewer saw after
     * a fast scroll. The in-memory LRU in [BrowseImages] still serves the current screen; this is
     * what makes the *next* screen, and the next launch, arrive from storage instead of the network.
     */
    private fun installImageCache() {
        try {
            if (HttpResponseCache.getInstalled() != null) return
            val size = 96L * 1024 * 1024
            HttpResponseCache.install(File(cacheDir, "images"), size)
            Log.i(TAG, "image disk cache installed (${size / (1024 * 1024)} MB)")
        } catch (t: Throwable) {
            // A TV with no room left is still a TV: artwork stays memory-only rather than crashing.
            Log.w(TAG, "image disk cache unavailable", t)
        }
    }

    /** Existing screens retain their appearance while the next screen is being composed. */
    fun reloadTheme() {
        val metrics = resources.displayMetrics
        val profileId = prefs.appearanceProfile()
        appearanceScope = profileId?.let(prefs::profileScope)
        useTheme(loadTheme(metrics.widthPixels, metrics.heightPixels, profileId))
    }

    /** Apply a viewer's pack before launching their screen and report whether the viewer changed. */
    fun selectAppearanceProfile(profileId: String, appearance: org.json.JSONObject?): Boolean {
        val scope = prefs.profileScope(profileId)
        val switched = appearanceScope != scope
        prefs.selectAppearanceProfile(profileId, appearance)
        val metrics = resources.displayMetrics
        val next = loadTheme(metrics.widthPixels, metrics.heightPixels, profileId)
        if (switched || next.id != theme.id || next.scale != theme.scale) useTheme(next)
        appearanceScope = scope
        return switched
    }

    fun isAppearanceProfile(profileId: String): Boolean = appearanceScope == prefs.profileScope(profileId)

    /** A restored activity may carry a viewer even when the process has no selected appearance. */
    fun appearanceContext(profileId: String): AppContext {
        if (isAppearanceProfile(profileId)) return ctx
        val metrics = resources.displayMetrics
        return themedContext(loadTheme(metrics.widthPixels, metrics.heightPixels, profileId))
    }

    private fun useTheme(next: Theme) {
        theme = next
        ctx = themedContext(next)
    }

    private fun themedContext(next: Theme): AppContext = AppContext(this, next, prefs).apply {
        watch = ctx.watch
    }

    private fun loadTheme(width: Int, height: Int, profileId: String?): Theme {
        val wanted = prefs.theme(profileId)
        val chosen = if (Theme.catalog(this, assets).any { it.id == wanted }) wanted else Theme.DEFAULT_ID
        return Theme.load(this, assets, width, height, Theme.assetFor(this, assets, chosen), prefs.uiZoom(profileId))
    }

    private companion object {
        const val TAG = "ScenixApp"
    }
}
