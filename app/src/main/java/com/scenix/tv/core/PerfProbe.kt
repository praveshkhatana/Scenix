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
 *                                                           #       debug.scenix.perf.gap=<ms>
 *                                                           #       debug.scenix.trace=<seconds>
 *
 * Three things come out, all tagged `ScenixPerf`:
 *
 *  - one line per frame the compositor could not make, with Android's own stage split (input /
 *    animation / layout+measure / draw / sync / command issue / swap). That is what says whether the
 *    television is losing frames to *measuring* views or to *painting* them — the difference between
 *    a recycling bug and a shader bug, decided from numbers instead of from a hunch.
 *  - one line per expensive stretch of main-thread work the browse UI calls out ([span]): building a
 *    shelf row, binding a rail, decoding artwork. Dropped frames are the symptom; these are the
 *    causes, printed with the row that asked for the work.
 *  - one line per Choreographer callback that RAN LATE relative to its own vsync, naming the spans that
 *    held the thread during the lateness and how much of it they do NOT explain. This is the answer to
 *    `delay=`: a frame listener cannot see work done before a frame exists, so an inflated screen or an
 *    encoded QR shows up as hundreds of milliseconds of "unknown" with no owner.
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
        prop("debug.scenix.perf.gap", "0").toDoubleOrNull()?.let { if (it > 0) gapNs = (it * 1e6).toLong() }
        maybeTrace(app)
        Log.i(TAG, "armed budget=${budgetNs / 1_000_000}ms gap=${gapNs / 1_000_000}ms summary-every=$every frames")
    }

    private val armed: MutableSet<Window> = java.util.Collections.newSetFromMap(java.util.IdentityHashMap())
    private var ticking = false

    /** Arm the frame listener for one window (idempotent per Window). */
    fun install(activity: Activity) {
        if (!enabled || !hasFrameMetrics) return
        val window: Window = activity.window
        if (!armed.add(window)) return
        val name = activity.javaClass.simpleName
        if (!ticking) { ticking = true; android.view.Choreographer.getInstance().postFrameCallback(tick) }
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
        tickTrace()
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
        recOpen(label, t0)
        val out = try {
            body()
        } finally {
            recClose(label, t0)
            val took = (System.nanoTime() - t0) / 1e6
            if (took >= budgetMs) Log.i(TAG, "span $label ${String.format(java.util.Locale.US, "%.1fms", took)}")
        }
        return out
    }

    /* ----------------------------------------------------- gap attribution ---- */
    /**
     * `delay=` (UNKNOWN_DELAY_DURATION) is the one bucket that explains nothing: it says a frame began late,
     * and the wait happened before the frame existed, so no per-frame metric can see it. Tonight it cost ~600 ms
     * on the launch panel and the only way to price it was to line the span log up against `Choreographer: Skipped
     * 36 frames!` and do 36 × 16.7 ms by hand.
     *
     * The answer is in the callback the platform already hands us: `doFrame` receives the vsync it was scheduled
     * for, and the wall clock says when it actually ran. A callback that ran 600 ms late IS the blockage, and the
     * spans whose start/end windows fall inside that lateness name it — with whatever they do NOT cover reported
     * honestly as uncovered, which is what a sampling trace ([maybeTrace]) is for.
     */
    private var gapNs = 33_000_000L
    private var lastCbNs = 0L
    private var clockChecked = false

    private class Rec(val label: String, val startNs: Long, val endNs: Long)

    // Bounded: the probe must not become the thing it measures on a 2 GB panel.
    private val recs = ArrayDeque<Rec>()
    private val stack = ArrayList<Pair<String, Long>>()
    private val tick = object : android.view.Choreographer.FrameCallback {
        override fun doFrame(now: Long) {
            tickTrace()                       // closes the sampling window on vsyncs, see maybeTrace
            // `now` is the vsync this callback was scheduled for; the wall clock says when it actually ran.
            // A callback that runs late is the blockage itself, and unlike the interval between consecutive
            // callbacks it cannot be faked by an idle screen — a settled Home simply has no callbacks at all,
            // which tonight produced a `gap 96600ms` line for a television sitting quietly on a profile gate.
            val ran = System.nanoTime()
            val late = ran - now
            // Only a screen that is actively drawing can be late: a callback whose previous one was seconds ago
            // belongs to a UI that had nothing to draw, and tonight's first version called an 11.9 s idle stretch
            // on the profile gate a dropped frame. lastCb also anchors the first callback after arming, which has
            // no predecessor at all.
            if (!clockChecked) {
                clockChecked = true
                // Sanity check before trusting a lateness figure: doFrame's timestamp and System.nanoTime() are
                // documented as sharing a timebase, and if that is not true on this device the difference shows up
                // here as a constant offset instead of a measurement.
                Log.i(TAG, "clock delta nano-vsync=${String.format(java.util.Locale.US, "%.1f", (ran - now) / 1e6)}ms uptimeMs=${android.os.SystemClock.uptimeMillis()}")
            }
            val active = lastCbNs > 0L && now - lastCbNs < 1_000_000_000L
            lastCbNs = now
            if (active && late >= gapNs) reportGap(now, ran, late)
            android.view.Choreographer.getInstance().postFrameCallback(this)
        }
    }

    @PublishedApi
    internal fun recOpen(label: String, atNs: Long) {
        stack.add(label to atNs)
        // Mirror every span into the system trace too. Tonight's atrace run showed ~1.1 s of main-thread cpu time
        // OUTSIDE any frame callback (1887 ms on-cpu against 758 ms inside doFrame) with no kernel name for it,
        // while this probe already has one. One call lets both tools price the same millisecond — and when nothing
        // is tracing, beginSection is a no-op.
        android.os.Trace.beginSection(label.take(127))
    }

    @PublishedApi
    internal fun recClose(label: String, startNs: Long) {
        android.os.Trace.endSection()                // pairs the beginSection in recOpen; span() closes in a finally
        recs.addLast(Rec(label, startNs, System.nanoTime()))
        while (recs.size > 800) recs.removeFirst()
        // Nested work is normal (a tile build inside a row build); pop the newest frame that matches.
        for (i in stack.indices.last downTo 0) if (stack[i].first == label) { stack.removeAt(i); break }
    }

    /** Record a checkpoint interval too — the marks inside one long build are the finest labels we have. */
    private fun recStep(label: String, fromNs: Long, toNs: Long) {
        recs.addLast(Rec(label, fromNs, toNs))
        while (recs.size > 800) recs.removeFirst()
    }

    private fun reportGap(from: Long, to: Long, gap: Long) {
        class Seg(val s: Long, val e: Long)
        val segs = ArrayList<Seg>()
        val perLabel = HashMap<String, Long>()
        for (r in recs) {
            if (r.endNs <= from || r.startNs >= to) continue
            val s = maxOf(r.startNs, from); val e = minOf(r.endNs, to)
            segs.add(Seg(s, e)); perLabel[r.label] = (perLabel[r.label] ?: 0L) + (e - s)
        }
        // Merge overlapping intervals before totalling: a tile build sits INSIDE a row build, so summing the
        // spans would bill the same milliseconds twice and make an unexplained gap look explained.
        segs.sortBy { it.s }
        var covered = 0L; var curS = 0L; var curE = 0L
        for (sg in segs) {
            if (curE == 0L || sg.s > curE) { if (curE > curS) covered += curE - curS; curS = sg.s; curE = sg.e }
            else if (sg.e > curE) curE = sg.e
        }
        if (curE > curS) covered += curE - curS
        val named = perLabel.entries.sortedByDescending { it.value }
            .take(3).joinToString(", ") { "${it.key} ${ms(it.value)}" }
        // A span still executing when the gap ended is the likeliest culprit and has no end yet: report it as
        // open rather than letting its time read as unexplained.
        val live = stack.joinToString(", ") { "${it.first}…" }
        if (gap >= 5 * gapNs) traceUrgent = true
        Log.i(TAG, "late ${ms(gap)} inside=${if (named.isEmpty()) "none" else named} " +
            "covered=${ms(covered.coerceAtMost(gap))} uncovered=${ms((gap - covered).coerceAtLeast(0L))}" +
            if (live.isNotEmpty()) " open=[$live]" else "")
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
        if (markNs > 0L && markPrefix.isNotEmpty()) recStep("$markPrefix.$label", markNs, now)
        markNs = now
        if (took >= 1.0) Log.i(TAG, "step $markPrefix.$label ${String.format(java.util.Locale.US, "%.1fms", took)}")
    }

    fun marksEnd() {
        if (!enabled) return
        val now = System.nanoTime()
        val took = (now - markNs) / 1e6
        if (markNs > 0L && markPrefix.isNotEmpty()) recStep("$markPrefix.finish", markNs, now)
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

    /**
     * `adb shell setprop debug.scenix.trace 3` records a sampling method trace for three seconds from process
     * start. Gap lines report how much of a block they could NOT attribute to a named span; on the launch panel
     * that residue was ~600 ms, and a .dm file is the cheapest way to put a method name on it — 23 MB of Perfetto
     * and no parser on the workstation is how that finding stayed ownerless tonight.
     */
    private var tracePath: String? = null
    private var traceFramesLeft = 0
    private var traceUrgent = false

    /**
     * `adb shell setprop debug.scenix.trace 180` records a sampling method trace for 180 vsync callbacks (~3 s of
     * screen time) from process start. Gap lines report how much of a block they could NOT attribute to a named
     * span; on the launch panel that residue was ~600 ms, and a .dm file is the cheapest way to put a method name
     * on it — 23 MB of Perfetto with no parser on the workstation is how that finding stayed ownerless tonight.
     *
     * The unit is Choreographer callbacks, and the window closes inside them. Two other designs failed here:
     * counting DRAWN frames left an empty file behind an idle screen (a settled Home draws almost nothing), and a
     * background timer thread was observed asleep in `ps -T` having logged nothing at all. The vsync callback runs
     * whether or not anything is drawn, so it is the only clock this probe can trust.
     */
    private fun maybeTrace(app: android.content.Context) {
        val frames = prop("debug.scenix.trace", "0").toIntOrNull() ?: 0
        if (frames <= 0) return
        val dir = app.getExternalFilesDir("trace") ?: app.cacheDir
        val file = java.io.File(dir, "scenix-${System.currentTimeMillis()}.dm")
        try {
            // Second argument is a byte buffer (min 1024), not an interval — the sampler ticks at 1 ms
            // whatever you pass; passing 1000 there fails with "buffer size < 1024".
            android.os.Debug.startMethodTracingSampling(file.absolutePath, 8_192 /*buffer bytes*/, 96 * 1024 * 1024)
            tracePath = file.absolutePath
            traceFramesLeft = frames
            Log.i(TAG, "sampling trace -> $tracePath over $frames vsync callbacks")
        } catch (t: Throwable) { Log.w(TAG, "trace unavailable: ${t.message}") }
    }

    /** Called from the frame path so the trace closes on measured time, never on wall-clock guesses. */
    private fun tickTrace() {
        val p = tracePath ?: return
        // A gap over ~5 vsyncs is the event the trace exists to name; stop as soon as one has been seen rather
        // than sampling hundreds more idle frames and filling the buffer with nothing.
        if (--traceFramesLeft > 0 && !traceUrgent) return
        traceUrgent = false
        tracePath = null
        try { android.os.Debug.stopMethodTracing(); Log.i(TAG, "trace written $p") }
        catch (t: Throwable) { Log.w(TAG, "trace stop failed: ${t.message}") }
    }

    private fun prop(key: String, dflt: String): String = try {
        val c = Class.forName("android.os.SystemProperties")
        val get = c.getMethod("get", String::class.java, String::class.java)
        (get.invoke(null, key, dflt) as? String) ?: dflt
    } catch (t: Throwable) { dflt }
}
