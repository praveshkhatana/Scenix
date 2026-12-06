package com.scenix.tv.core

import android.os.Handler
import android.os.Looper

/** Home can return before a player's final progress request has reached the Hub. */
internal object LibraryChanges {
    data class Viewer(val backend: String, val profile: String)

    private val revisions = HashMap<Viewer, Long>()
    private val watching = LinkedHashSet<Watcher>()

    // All callers use BrowseApi's main-thread completion or the activity lifecycle.
    fun committed(viewer: Viewer) {
        revisions[viewer] = (revisions[viewer] ?: 0L) + 1L
        watching.forEach { it.changed(viewer) }
    }

    class Watcher(private val refresh: () -> Unit) {
        private val main = Handler(Looper.getMainLooper())
        private var viewer: Viewer? = null
        private var revision = 0L
        private val refreshIfChanged = Runnable {
            val current = viewer ?: return@Runnable
            val latest = revisions[current] ?: 0L
            if (latest != revision) {
                revision = latest
                refresh()
            }
        }

        fun resume(next: Viewer) {
            if (viewer != next) {
                viewer = next
                revision = revisions[next] ?: 0L
            }
            watching += this
            changed(next)
        }

        fun pause() {
            watching -= this
            main.removeCallbacks(refreshIfChanged)
        }

        internal fun changed(changed: Viewer) {
            if (changed != viewer || (revisions[changed] ?: 0L) == revision) return
            main.removeCallbacks(refreshIfChanged)
            main.postDelayed(refreshIfChanged, 180L)
        }
    }
}
