package com.scenix.tv.core

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.scenix.tv.R

/**
 * The rule the app follows: the hub is the source of truth, but a TV with no data on screen is a TV
 * nobody watches. So one probe of `GET /healthz` decides whether the page is reachable, and it keeps
 * trying in the background so the catalogue comes back by itself when the hub does.
 *
 * A Hub is a plain Node process the owner can move to any machine — a box in the house, a laptop, a
 * hosted address — so there is rarely one permanent address to write into the TV. A selected address
 * is probed by itself: a miss must not silently fan out to every discovered machine on the LAN. Before
 * a person has selected an address, [Prefs.hubUrlCandidates] provides the deliberate first-run and
 * recovery candidates.
 *
 * When there is no candidate at all the app does not spin: one LAN announcement search
 * ([HubDiscovery]) per pass, and if nothing answers, [unpaired] is set so the app can ask the viewer
 * what to do instead of probing an empty network forever.
 *
 * Two states stay out of this file's way completely: a pinned fixture (adb `--es fixture …`) and
 * standalone mode, where this app IS the backend and there is nothing to reach.
 */
class HubWatch(context: Context, private val ctx: AppContext) {

    private val app = context.applicationContext
    private val main = Handler(Looper.getMainLooper())

    // Both switches are read when a pass runs, not when this object is built: Settings and the pairing
    // screen change them mid-session, and a watcher frozen at the mode the TV booted in keeps
    // overwriting the choice the viewer just made.
    private val pinned: Boolean get() = !ctx.prefs.fixture().isNullOrBlank()

    /** Standalone mode has no network backend to follow: this app answers for itself. */
    private val standalone: Boolean get() = ctx.prefs.standalone()

    @Volatile private var online = true
    private var running = false

    /** When the last "is my hub simply moving?" LAN search ran, so a down hub is not swept every 10 s. */
    private var lastMoveSearchAt = 0L

    /** True when nothing is paired and the LAN search found no hub — the app asks instead of waiting. */
    @Volatile var unpaired = false
        private set

    /** First probe, then the caller decides what to show; retries continue on their own. */
    fun start(onReady: ((Boolean) -> Unit)? = null) {
        running = true
        if (pinned) {
            Log.i(TAG, "fixture pinned by the user, no hub probing")
            onReady?.invoke(false)
            return
        }
        if (standalone) {
            Log.i(TAG, "standalone mode: this TV is the backend, no hub probing")
            online = true
            onReady?.invoke(true)
            return
        }
        check(onReady)
    }

    fun stop() {
        running = false
        main.removeCallbacksAndMessages(null)
    }

    /**
     * The viewer has just chosen a backend — an address typed in, a hub picked off the LAN list, or
     * this TV on its own. Forget the previous pass and look again now, instead of leaving the pairing
     * screen up while the old state drains out at the next scheduled probe.
     */
    fun rechoose(onReady: ((Boolean) -> Unit)? = null) {
        main.removeCallbacksAndMessages(null)
        unpaired = false
        running = true
        online = false
        HubUpdate.reset() // the new backend deserves the same "follow the app" nudge
        start(onReady)
    }

    /** One pass over the allowed candidates. A selected hub produces exactly one request. */
    private fun check(done: ((Boolean) -> Unit)? = null) {
        // A scheduled pass can land after the viewer has already chosen standalone. There is nothing
        // to reach in that mode, so the watcher stands down instead of probing a network this TV left.
        if (standalone) {
            online = true
            done?.invoke(true)
            return
        }
        val list = ctx.prefs.hubUrlCandidates(app.getString(R.string.hub_urls))
        if (list.isEmpty()) {
            // Nothing paired. Ask the network once rather than probing an empty list forever, and
            // leave the answer to the caller: with nothing found the app offers pairing or
            // standalone, which is what a stranger's first run needs.
            unpaired = true
            val target = app.getString(R.string.ssdp_search_target)
            val ms = app.resources.getInteger(R.integer.ssdp_search_ms)
            HubDiscovery.scan(app, target, ms) { found ->
                if (found.isNotEmpty()) {
                    ctx.prefs.setDiscoveredHubs(found)
                    Log.i(TAG, "found ${found.size} hub(s) on the LAN, probing them")
                    check(done)
                } else {
                    Log.i(TAG, "no hub on this network and none paired")
                    settle(false, done)
                }
            }
            return
        }
        unpaired = false
        // [Prefs.hubUrlCandidates] collapses an explicit choice to one origin. Starting anywhere
        // else would silently override what the viewer selected.
        tryAt(list, 0, tried = 0, done = done)
    }

    /** Try candidate `i`; on a miss move to the next one. A miss is normal, not an error. */
    private fun tryAt(list: List<String>, i: Int, tried: Int, done: ((Boolean) -> Unit)?) {
        if (tried >= list.size) {
            // Every address this TV is allowed to use is silent. Before telling the family that the
            // hub is gone, ask the network once whether that same hub is merely answering from a new
            // address: a laptop renewing its lease looks identical to a deleted installation, and it
            // is the failure that actually happened in this house on 2026-11-21.
            if (!adoptMovedHub(done)) settle(false, done)
            return
        }
        val url = list[i]
        // Do not write a candidate into the explicit-hub slot before it has answered: a failed first
        // candidate would otherwise become the remembered choice and mask the address the viewer set.
        Thread({
            val ok = HubProbe.healthy(url)
            if (ok) {
                // Remember a successful recovery probe, but do not turn an automatically found
                // origin into an explicit selection. Only pairing/settings may select a Hub.
                ctx.prefs.setHubLastWorking(url)
                Log.i(TAG, "hub answering at $url")
                // And follow the hub: if this backend sits behind its own newest build, pull it
                // now (hub core/update.js), so installing a new APK here never leaves an old hub.
                HubUpdate.followIfNeeded(app, url, ctx.prefs.hubToken())
                main.post {
                    apply(true)
                    done?.invoke(true)
                    if (running) schedule()
                }
            } else {
                Log.i(TAG, "no answer from $url (${tried + 1}/${list.size})")
                tryAt(list, (i + 1) % list.size, tried + 1, done)
            }
        }, "scenix-probe").apply { isDaemon = true }.start()
    }

    /**
     * One LAN search per failure streak, and one narrow decision inside it: follow a hub that is the
     * same service at another address ([HubMovePolicy]). Returns false when no search was allowed to
     * run, which is how the caller falls back to the honest "unreachable" page.
     */
    private fun adoptMovedHub(done: ((Boolean) -> Unit)?): Boolean {
        // The address this TV has been using, whichever slot it came from: a person's explicit choice,
        // or the origin that last answered when nothing was chosen. Both are "my hub", and both go quiet
        // for the same reason when the box behind them renews its lease.
        val selected = ctx.prefs.hubSelected() ?: ctx.prefs.hubLastWorking() ?: return false
        // The setup screen or an earlier pass already owns the network while it is scanning.
        if (HubDiscovery.isScanning()) return false
        val now = System.currentTimeMillis()
        if (now - lastMoveSearchAt < MOVE_SEARCH_MS) return false
        lastMoveSearchAt = now
        Log.i(TAG, "nothing answered for $selected; searching this network once for its new address")
        val target = app.getString(R.string.ssdp_search_target)
        val ms = app.resources.getInteger(R.integer.ssdp_search_ms)
        HubDiscovery.scan(app, target, ms) { found ->
            val urls = found.map { it.url }
            val to = HubMovePolicy.adoption(selected, urls)
            if (to == null) {
                Log.i(TAG, "no hub answering for $selected; LAN search returned ${urls.size} other origin(s)")
                settle(false, done)
                return@scan
            }
            Log.i(TAG, "hub moved: nothing answers at $selected, and the only hub on this network is $to — following it")
            // Write the slot the address actually came from. An explicit choice stays explicit; a TV
            // that never chose anything must not be given a selection it never made.
            if (ctx.prefs.hubSelected() != null) ctx.prefs.setHubUrl(to) else ctx.prefs.setHubLastWorking(to)
            ctx.prefs.setDiscoveredHubs(found)
            check(done)
        }
        return true
    }

    private fun settle(ok: Boolean, done: ((Boolean) -> Unit)?) {
        main.post {
            apply(ok)
            done?.invoke(ok)
            if (running) schedule()
        }
    }

    /** Remember a change of reachability so the next scheduled pass uses the right interval. */
    private fun apply(ok: Boolean) {
        if (pinned || ok == online) return
        online = ok
        Log.i(TAG, if (ok) "hub reachable again" else "hub unreachable")
    }

    /**
     * Online: a cheap check every 30 s. Offline with something paired: retry every 10 s, because the
     * family is waiting. Nothing paired: re-announce-search every 60 s, which is how a hub started
     * after this TV finds its way in without anyone touching the remote.
     */
    private fun schedule() {
        val ms = when {
            unpaired -> SEARCH_MS
            online -> ONLINE_MS
            else -> RETRY_MS
        }
        main.postDelayed({ if (running) check() }, ms)
    }

    companion object {
        private const val TAG = "ScenixHubWatch"
        private const val ONLINE_MS = 30_000L
        private const val RETRY_MS = 10_000L
        private const val SEARCH_MS = 60_000L

        /** A selected address that stays dead is genuinely dead: sweep for its new home once a minute. */
        private const val MOVE_SEARCH_MS = 60_000L
    }
}
