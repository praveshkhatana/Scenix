package com.scenix.tv.core

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.FrameMetrics
import android.view.Window
import androidx.recyclerview.widget.RecyclerView
import java.util.TreeMap

/**
 * The in-app frame profiler. Off unless a developer asks for it, so no viewer pays for it:
 *
 *     adb shell setprop debug.scenix.perf 1                  # also: debug.scenix.perf.ms=<budget>
 *                                                           #       debug.scenix.perf.every=<frames>
 *
 * Two things come out, both tagged `ScenixPerf`:
 *
 *  - one line per frame the compositor could not make, with Android's own stage split (input /
 *    animation / layout+measure / draw / sync / command issue / swap). That is what says whether the
 *    television is losing frames to *measuring* views or to *painting* them — the difference between
 *    a recycling bug and a shader bug, decided from numbers instead of from a hunch.
 *  - one line per expensive stretch of main-thread work the browse UI calls out ([span]): building a
 *    shelf row, binding a rail, decoding artwork. Dropped frames are the symptom; these are the
 *    causes, printed with the row that asked for the work.
 *
 * [dumpSummary] aggregates per screen (`summary <Activity> frames=N over-budget=M worst=<ms> [...]
 * sum-stages ...`) so a scripted walk like scripts/tvjank.mjs can read one line per screen instead of
 * scraping every frame.
 */
object PerfProbe {

    const val TAG = "ScenixPerf"

    /** Frame budget in ns; frames over it get a line. Overridable for a 30 fps panel. */
    private var budgetNs = 16_600_000L

    @PublishedApi internal var enabled = false

    /** True when the build is debuggable AND the developer switched the probe on. */
    fun wanted(app: android.content.Context): Boolean {
        if ((app.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) == 0) return false
        return prop("debug.scenix.perf", "0") == "1"
    }

    /** Called once from Application.onCreate. A release build never arms, whatever the property says. */
    fun arm(app: android.content.Context) {
        enabled = wanted(app)
        if (!enabled) return
        prop("debug.scenix.perf.ms", "0").toDoubleOrNull()?.let { if (it > 0) budgetNs = (it * 1e6).toLong() }
        prop("debug.scenix.perf.every", "0").toIntOrNull()?.let { if (it > 0) every = it }
        Log.i(TAG, "armed budget=${budgetNs / 1_000_000}ms summary-every=$every frames")
    }

    private val armed: MutableSet<Window> = java.util.Collections.newSetFromMap(java.util.IdentityHashMap())

    /** Arm the frame listener for one window (idempotent per Window). */
    fun install(activity: Activity) {
        if (!enabled || !hasFrameMetrics) return
        val window: Window = activity.window
        if (!armed.add(window)) return
        val name = activity.javaClass.simpleName
        try {
            window.addOnFrameMetricsAvailableListener({ _, metrics, _ ->
                val total = try { metrics.getMetric(FrameMetrics.TOTAL_DURATION) } catch (t: Throwable) { -1L }
                if (total < 0L) return@addOnFrameMetricsAvailableListener
                if (total >= budgetNs) Log.i(TAG, "frame $name total=${ms(total)} ${stages(metrics)}")
                tally(name, total, metrics)
            }, Handler(Looper.getMainLooper()))
        } catch (t: Throwable) {
            Log.w(TAG, "frame metrics unavailable: ${t.message}")
        }
    }

    private val hasFrameMetrics get() = android.os.Build.VERSION.SDK_INT >= 29

    /* ------------------------------------------------------------ stages ---- */
    private val stageKeys = linkedMapOf(
        "input" to FrameMetrics.INPUT_HANDLING_DURATION,
        "anim" to FrameMetrics.ANIMATION_DURATION,
        "layout" to FrameMetrics.LAYOUT_MEASURE_DURATION,
        "draw" to FrameMetrics.DRAW_DURATION,
        "sync" to FrameMetrics.SYNC_DURATION,
        "issue" to FrameMetrics.COMMAND_ISSUE_DURATION,
        "swap" to FrameMetrics.SWAP_BUFFERS_DURATION,
        "delay" to FrameMetrics.UNKNOWN_DELAY_DURATION,
        // GPU_DURATION is what gfxinfo's histogram measures from the other side: how long the
        // RenderThread's commands took on the GPU. When it sits at ~16 ms while every CPU stage is
        // under 1 ms, the television is not janking over code — it is janking over pixels, and the
        // fix is fewer layers, smaller bitmaps and less overdraw, not better recycling.
        "gpu" to FrameMetrics.GPU_DURATION,
    )

    private fun stages(m: FrameMetrics): String = stageKeys.entries.mapNotNull { (k, key) ->
        val v = try { m.getMetric(key) } catch (t: Throwable) { 0L }
        if (v > 0L) "$k=${ms(v)}" else null
    }.joinToString(" ")

    private fun ms(ns: Long) = String.format(java.util.Locale.US, "%.1fms", ns / 1e6)

    /* ------------------------------------------------------- aggregation ---- */
    private class Agg {
        var frames = 0
        var slow = 0
        var worstTotal = 0L
        var worstFrame = ""
        val stageNs = HashMap<String, Long>()
        val histogram = TreeMap<Int, Int>()   // rounded ms -> count, so p95 is readable from one line
    }
    private val byScreen = LinkedHashMap<String, Agg>()
    private var sinceSummary = 0
    private var every = 40

    private fun tally(name: String, total: Long, m: FrameMetrics) {
        val agg = byScreen.getOrPut(name) { Agg() }
        agg.frames++
        agg.histogram[(total / 1_000_000L).toInt()] = (agg.histogram[(total / 1_000_000L).toInt()] ?: 0) + 1
        if (total >= budgetNs) {
            agg.slow++
            if (total > agg.worstTotal) { agg.worstTotal = total; agg.worstFrame = stages(m) }
            for ((k, key) in stageKeys) {
                val v = try { m.getMetric(key) } catch (t: Throwable) { 0L }
                if (v > 0L) agg.stageNs[k] = (agg.stageNs[k] ?: 0L) + v
            }
        }
        if (++sinceSummary >= every) { dumpSummary(); sinceSummary = 0 }
    }

    /** Print what the probe learned per screen, then reset. Safe to call any time. */
    fun dumpSummary() {
        if (!enabled) return
        for ((screen, agg) in byScreen) {
            if (agg.frames == 0) continue
            val parts = agg.stageNs.entries.sortedByDescending { it.value }.joinToString(" ") {
                "${it.key}=${String.format(java.util.Locale.US, "%.0f", it.value / 1e6)}ms"
            }
            Log.i(TAG, "summary $screen frames=${agg.frames} over-budget=${agg.slow} " +
                "worst=${ms(agg.worstTotal)} [${agg.worstFrame}] p50=${percentile(agg, 0.5)} " +
                "p95=${percentile(agg, 0.95)} sum-stages $parts")
            agg.frames = 0; agg.slow = 0; agg.stageNs.clear(); agg.worstTotal = 0; agg.worstFrame = ""
            agg.histogram.clear()
        }
    }

    private fun percentile(agg: Agg, q: Double): String {
        if (agg.histogram.isEmpty()) return "-"
        val target = kotlin.math.ceil(agg.frames * q).toInt().coerceAtLeast(1)
        var run = 0
        for ((bucketMs, count) in agg.histogram) { run += count; if (run >= target) return "${bucketMs}ms" }
        return "-"
    }

    /* --------------------------------------------------- main-thread spans ---- */
    /**
     * Time one piece of UI work and log it when it is big enough to cost a frame. The default budget
     * is about a quarter of a 60 Hz frame: three of these inside one vsync is a dropped frame, which
     * is the arithmetic behind "the app feels sluggish".
     */
    inline fun <T> span(label: String, budgetMs: Double = 4.0, body: () -> T): T {
        if (!enabled) return body()
        val t0 = System.nanoTime()
        val out = body()
        val took = (System.nanoTime() - t0) / 1e6
        if (took >= budgetMs) Log.i(TAG, "span $label ${String.format(java.util.Locale.US, "%.1fms", took)}")
        return out
    }

    /**
     * Cumulative checkpoints inside one long piece of work, e.g. building a shelf tile. Each call
     * reports the time spent since the previous checkpoint, and only when it is big enough to matter.
     * A whole tree of view constructors is dozens of statements; wrapping each in a lambda would bury
     * the design under brackets, while these read like comments about where the milliseconds live.
     */
    private var markNs = 0L
    private var markPrefix = ""

    fun marksBegin(prefix: String) {
        if (!enabled) return
        markPrefix = prefix; markNs = System.nanoTime()
    }

    fun marks(label: String) {
        if (!enabled) return
        val now = System.nanoTime()
        val took = (now - markNs) / 1e6
        markNs = now
        if (took >= 1.0) Log.i(TAG, "step $markPrefix.$label ${String.format(java.util.Locale.US, "%.1fms", took)}")
    }

    fun marksEnd() {
        if (!enabled) return
        val now = System.nanoTime()
        val took = (now - markNs) / 1e6
        markNs = now
        if (took >= 1.0) Log.i(TAG, "step finish ${String.format(java.util.Locale.US, "%.1fms", took)}")
    }

    /** Cheap identity for a RecyclerView, so a span line says WHICH rail cost the frame. */
    fun tagOf(rv: RecyclerView): String =
        "${rv.javaClass.simpleName}#${System.identityHashCode(rv) and 0xffff}"

    private fun readAbl() {
        if (ablRead) return
        ablRead = true
        abl = prop("debug.scenix.abl", "").split(',').map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
    }

    fun on(): Boolean = enabled

    /* ------------------------------------------------------------ ablation ---- */
    private var abl: Set<String> = emptySet()
    private var ablRead = false

    /**
     * Ablation switches, read once per process:
     *
     *     adb shell setprop debug.scenix.abl stage,veil,heroart
     *
     * Each name turns OFF one piece of what a screen draws, with everything else left exactly as the
     * pack specifies. That is how a 15 ms GPU frame gets attributed instead of argued about: run the
     * same walk with one piece gone and read the histogram. The screens consult these where the piece
     * is built, so an ablated build is a measurement rig, not a shipping look.
     */
    fun ablate(name: String): Boolean {
        readAbl()
        return name.lowercase() in abl
    }

    /** A numeric ablation, e.g. `debug.scenix.abl=rows=4` → 4 shelves on Home (0 = off). */
    fun ablateInt(name: String, dflt: Int = 0): Int {
        readAbl()
        val hit = abl.firstOrNull { it.startsWith("$name=") } ?: return dflt
        return hit.substringAfter('=').toIntOrNull() ?: dflt
    }

    private fun prop(key: String, dflt: String): String = try {
        val c = Class.forName("android.os.SystemProperties")
        val get = c.getMethod("get", String::class.java, String::class.java)
        (get.invoke(null, key, dflt) as? String) ?: dflt
    } catch (t: Throwable) { dflt }
}
