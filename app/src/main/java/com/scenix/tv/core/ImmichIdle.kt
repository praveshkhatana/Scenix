package com.scenix.tv.core

import android.app.Activity
import android.os.Handler
import android.os.Looper
import com.scenix.tv.ImmichGalleryActivity

/** A foreground browsing timer. Android's system screensaver selection is owned by the TV. */
internal class ImmichIdle(
    private val host: Activity,
    private val profile: () -> String,
    private val canOpen: () -> Boolean,
) {
    private val handler = Handler(Looper.getMainLooper())
    private var active = false
    private val show = Runnable {
        if (active && host.hasWindowFocus() && canOpen() && allowed()) {
            host.startActivity(ImmichGalleryActivity.intent(host, profile(), ImmichGalleryActivity.IDLE))
        } else touch()
    }

    fun resume() {
        active = true
        touch()
    }

    fun pause() {
        active = false
        handler.removeCallbacks(show)
    }

    fun touch() {
        handler.removeCallbacks(show)
        if (!active || !allowed()) return
        val idleMs = ImmichClient.ImmichSettings.load(host).screensaverIdleMs.coerceAtLeast(30_000L)
        handler.postDelayed(show, idleMs)
    }

    private fun allowed() = !TubeProfile.kidsForContent(host, profile()) &&
        ImmichClient.ImmichSettings.load(host).screensaverOpen
}
