package com.scenix.tv.tube

import android.app.Activity
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.scenix.tv.ScenixApp
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Views

/**
 * The player's transport: one component, not one copy per screen.
 *
 * Before this file, the transport lived twice — inline in `YouTubeActivity` (bypassed) and again in
 * `PlayerActivity` — so every fix landed in one copy and rotted in the other. The owner's ruling was
 * blunt and right: *"tumne kisi bhi cheej ko component level pe banaya he nahi hai isliye itne issues a
 * rahe hai."* This is that component.
 *
 * What it owns:
 *  · the bottom bar (gradient scrim + gutter padding) with a header slot for the title row,
 *  · the timeline ([TubeSeekLine]) and the elapsed / remaining readout,
 *  · the chip row built from the surface's declared [RowEntry] list, with stable chip identities,
 *  · the D-pad grammar over those stops — [TransportPad] is the arithmetic, tested on the JVM,
 *  · the in-place menu sheet: the styled box, the scroll, the focus trap, the restore-to-anchor,
 *    and the sheet's own UP/DOWN walk,
 *  · the `tube-ctl` log lines that make a focus claim checkable from `adb logcat`.
 *
 * What it does NOT own — the surface supplies, because it is content rather than transport:
 *  · the current value of each control (quality/subtitle/audio labels, save state, speed, badges),
 *  · what a chip does, what a sheet's rows are, and which one starts focused,
 *  · the picture, the player, the failover ladder, the kids fence, one-BACK-to-the-tube-page.
 *
 * The component holds no [Activity] state beyond its context and a [Host] for the three moments the
 * transport has to ask the surface something. That is what makes a second mount point (a mini player, a
 * preview) possible: build one, hand it a row and the callbacks, add [view] to a container.
 *
 * A host row BELOW the transport (the ScenixTube up-next strip) is consulted before the arithmetic —
 * [Host.onBelow] — exactly as the player did before this extraction.
 */
class TubeTransport(
    private val activity: Activity,
    private val overlay: FrameLayout,
    private val host: Host,
) {

    /** The three things the transport cannot decide for itself. */
    interface Host {
        /** The timeline was pressed (an air-mouse or touch panel); the surface decides what that means. */
        fun onSeekPressed()

        /** Name the focused control above the bar, or null to hide that line. */
        fun onHint(text: String?)

        /**
         * A row below the transport wants the ring (the tube up-next strip). Return true when the press
         * was consumed; false lets the transport's own arithmetic run.
         */
        fun onBelow(): Boolean = false

        fun onDismiss() {}

        /** The sheet appeared / left. The surface owns auto-hide and its own panel bookkeeping. */
        fun onSheetOpened(kind: SheetKind) {}

        fun onSheetClosed(kind: SheetKind?) {}
    }

    // ---- what a surface declares ------------------------------------------------------------------

    /**
     * One mountable chip. [id] is the identity the surface keeps using across repaints ("quality",
     * "next"); [control] is the transport vocabulary the D-pad arithmetic speaks.
     */
    data class ChipSpec(
        val id: String,
        val control: Control,
        val glyph: Int,
        val desc: String,
        val seconds: Int = 0,
        val visible: Boolean = true,
        val onPress: () -> Unit,
    )

    /** One item in the visual row: a chip or the hairline group break between chips. */
    class RowEntry private constructor(val spec: ChipSpec?, val startPx: Int) {
        companion object {
            fun chip(spec: ChipSpec, startPx: Int = 0) = RowEntry(spec, startPx)
            fun divider(startPx: Int = 0) = RowEntry(null, startPx)
        }
    }

    /** Everything the transport needs to draw one sheet. The content belongs to the surface. */
    class SheetSpec(
        val kind: SheetKind,
        val anchor: View,
        /** Recomputed on every repaint: the heading can carry the current value ("Quality · 720p"). */
        val title: () -> String,
        val widthPx: Int,
        /** Height of the scroll window when the sheet has more than eight rows. */
        val scrollHeightPx: Int,
        /** The row the content wants the ring on when nothing better is known. */
        val selectedRow: () -> Int = { 0 },
        /** A row the surface wants preserved across a rebuild (the episode the viewer was on). */
        val preferred: (List<View>) -> View? = { null },
        /** Whether the ring the viewer already had (if it survives the rebuild) wins over [selectedRow]. */
        val keepFocus: Boolean = true,
        val build: (LinearLayout) -> Unit,
    )

    // ---- context ------------------------------------------------------------------------------------

    private val app: AppContext = (activity.application as ScenixApp).ctx
    private val theme get() = app.theme
    private val playerInk = Color.WHITE
    private val playerInk3 = Color.argb(0x99, 255, 255, 255)

    /**
     * The cinema chrome's accent comes from the pack, so the seeker belongs to the theme the viewer
     * chose. A pack whose brand is almost black (Kids) would disappear on the black player page; those
     * packs lend their bright kids/alert colour instead.
     */
    val accent: Int
        get() {
            val explicit = theme.colorOr("playerAccent", -1)
            if (explicit != -1) return explicit
            val brand = theme.color("brand", "#2D8CFF")
            val lum = (0.299f * Color.red(brand) + 0.587f * Color.green(brand)
                + 0.114f * Color.blue(brand)) / 255f
            return if (lum < 0.18f) theme.color("kids", "#FFD60A") else brand
        }

    // ---- the bar ------------------------------------------------------------------------------------

    /** The bottom chrome: [view] is what a surface adds to its overlay. */
    val view: LinearLayout = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(theme.gutter, theme.px(64f), theme.gutter, theme.px(28f))
        background = GradientDrawable(
            GradientDrawable.Orientation.BOTTOM_TOP,
            intArrayOf(Color.argb(0xF5, 0, 0, 0), Color.argb(0xC4, 0, 0, 0), Color.TRANSPARENT),
        )
    }

    lateinit var seekLine: TubeSeekLine
        private set
    lateinit var elapsed: TextView
        private set
    lateinit var remaining: TextView
        private set
    private lateinit var chipRow: LinearLayout
    private val chipViews = LinkedHashMap<String, TubeGlyphView>()
    private val chipControls = LinkedHashMap<String, Control>()

    /**
     * Build the bar. [header] is the surface's identity line (title, badges, episode note) — it keeps its
     * own behaviour; the component only gives it the top slot of the scrim. [row] is the visual order of
     * chips and group breaks, which is also the D-pad's left-to-right order.
     */
    fun mount(header: View, row: List<RowEntry>) {
        view.removeAllViews()
        view.addView(header, wrap())
        seekLine = TubeSeekLine(activity, accent)
        seekLine.isFocusable = true
        seekLine.isClickable = true
        seekLine.setOnClickListener { host.onSeekPressed() }
        // A ring around a full-width timeline reads as a giant empty capsule. The timeline shows focus
        // through its knob glow instead, so no outline view is attached here.
        Focus.attach(seekLine, null, app, theme.radius("button", 6f), scale = false, elevate = false,
            onFocus = { focused ->
                host.onHint(if (focused) "Timeline · LEFT / RIGHT to seek" else null)
            })
        view.addView(seekLine, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(54f)
        ).apply { topMargin = theme.px(6f) })

        chipRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, theme.px(4f), 0, 0)
        }
        for (entry in row) {
            if (entry.spec == null) {
                chipRow.addView(divider(), dividerParams(entry.startPx))
                continue
            }
            val spec = entry.spec
            val v = icon(spec)
            chipViews[spec.id] = v
            chipControls[spec.id] = spec.control
            v.visibility = if (spec.visible) View.VISIBLE else View.GONE
            chipRow.addView(v, wrap().apply { marginStart = entry.startPx })
        }
        chipRow.addView(View(activity), LinearLayout.LayoutParams(0, 1, 1f))
        elapsed = Views.text(app, "meta", 18f, Color.WHITE, "0:00", maxLines = 1)
        remaining = Views.text(app, "meta", 18f, Color.argb(0xA6, 255, 255, 255), " / 0:00", maxLines = 1)
        chipRow.addView(elapsed, wrap())
        chipRow.addView(remaining, wrap())
        view.addView(chipRow, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(2f) })
        rewire()
    }

    /** A row below the transport (the up-next strip) rides in the same scrim and fades with it. */
    fun addBelow(row: View) {
        view.addView(row, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))
    }

    fun removeBelow(row: View) {
        if (row.parent === view) view.removeView(row)
    }

    fun chip(id: String): TubeGlyphView? = chipViews[id]

    fun controlOf(id: String): Control? = chipControls[id]

    /** The chips the viewer can actually land on, in visual order — invisible chips are not stops. */
    fun visibleChips(): List<TubeGlyphView> =
        chipViews.values.filter { it.visibility == View.VISIBLE }

    fun isTransportStop(v: View?): Boolean =
        v != null && (v === seekLine || chipViews.values.any { it === v })

    /** One quiet line above the transport naming the focused control — the surface draws that line. */
    fun setHint(text: String?) = host.onHint(text)

    // ---- focus ----------------------------------------------------------------------------------

    /**
     * State the remote's route explicitly. Geometric focus search across a flexible spacer is what made
     * "the chip row looks right but only two controls are reachable" possible; every row here is a chain,
     * and the ends are walls, not holes.
     */
    fun rewire() {
        val controls = visibleChips()
        if (controls.isEmpty() || !::seekLine.isInitialized) return
        controls.forEach { if (it.id == View.NO_ID) it.id = View.generateViewId() }
        if (seekLine.id == View.NO_ID) seekLine.id = View.generateViewId()
        controls.forEachIndexed { index, control ->
            control.nextFocusLeftId = controls[(index - 1).coerceAtLeast(0)].id
            control.nextFocusRightId = controls[(index + 1).coerceAtMost(controls.lastIndex)].id
            control.nextFocusUpId = seekLine.id
            // DOWN from a chip is the transport's own decision (see handleKey); geometry must never
            // hand the ring to a card that happens to sit below.
            control.nextFocusDownId = control.id
        }
        seekLine.nextFocusDownId = controls.first().id
        seekLine.nextFocusUpId = seekLine.id
    }

    /** The stop the ring is on right now, as the arithmetic sees it. */
    fun currentStop(): Stop {
        val focused = activity.currentFocus ?: return Stop.Seek
        if (focused === seekLine) return Stop.Seek
        val index = visibleChips().indexOfFirst { it === focused }
        return if (index >= 0) Stop.Chip(index) else Stop.Seek
    }

    private fun stopCount(): Int = visibleChips().size

    /** Move the ring to [stop]; false when that stop is not on screen. */
    fun applyStop(stop: Stop): Boolean {
        val target: View = when (stop) {
            Stop.Hidden -> return false
            Stop.Seek -> seekLine
            is Stop.Chip -> visibleChips().getOrNull(stop.index) ?: return false
            is Stop.Sheet -> return false
        }
        return target.requestFocus()
    }

    /**
     * The transport's half of the key map. Returns true when the press belonged to the transport.
     *
     * A press that would leave the row is CONSUMED rather than handed to Android: a no-op is a truthful
     * answer, a focus escape is how the ring ended up somewhere invisible.
     */
    fun handleKey(code: Int, down: Boolean, chromeVisible: Boolean, dismissAtTop: Boolean = false): Boolean {
        if (!down || !chromeVisible || sheetOpen()) return false
        if (!::seekLine.isInitialized) return false
        when (code) {
            KeyEvent.KEYCODE_DPAD_DOWN -> {
                // The strip below only ever claims a press that starts ON THE CHIP ROW. This ordering is
                // the whole story behind the owner's "options select nahi kar sakta" on the build that
                // first shipped the up-next tiles: DOWN from the timeline asked the strip first, the ring
                // jumped over the chip row into a suggestion, and every OK after that opened the wrong
                // thing. The transport's own row comes first; a row below is reached from it, never past
                // it. Proven by TransportPadTest.belowCanOnlyBeClaimedFromTheChipRow.
                val from = currentStop()
                if (belowClaimAllowed(from)) {
                    val anchor = activity.currentFocus
                    val chip = chipViews.entries.firstOrNull { it.value === anchor }?.key
                    if (host.onBelow()) {
                        Log.i(TAG, "tube-ctl: strip claimed from chip=$chip")
                        return true
                    }
                }
                val to = TransportPad.nextStop(from, PadKey.DOWN, stopCount())
                if (to != from) return applyStop(to)
                // DOWN from a chip: the end of the transport, so the press does nothing and stays here.
                return from is Stop.Chip
            }
            KeyEvent.KEYCODE_DPAD_UP -> {
                val from = currentStop()
                val to = TransportPad.nextStop(
                    from, PadKey.UP, stopCount(), dismissAtTop && activity.currentFocus === seekLine,
                )
                if (to === Stop.Hidden) {
                    host.onDismiss()
                    return true
                }
                if (to != from && applyStop(to)) return true
                return from === Stop.Seek || from is Stop.Chip
            }
        }
        return false
    }

    /** Mark the bar focusable/unfocusable while a sheet or a card owns the screen. */
    fun markFocusable(on: Boolean) {
        if (!::seekLine.isInitialized) return
        for (v in chipViews.values + seekLine) {
            if (v.visibility != View.VISIBLE) continue
            v.isFocusable = on
            if (!on) v.clearFocus()
        }
    }

    // ---- chrome state helpers --------------------------------------------------------------------

    /** A live channel has no position, a film does. Hidden controls are not stops. */
    fun setPlayheadVisible(show: Boolean) {
        if (!::seekLine.isInitialized) return
        val visibility = if (show) View.VISIBLE else View.GONE
        seekLine.visibility = visibility
        elapsed.visibility = visibility
        remaining.visibility = visibility
        chipViews["speed"]?.visibility = visibility
        chipViews["rewind"]?.visibility = visibility
        rewire()
    }

    fun setTimes(elapsedText: String, remainingText: String) {
        if (!::elapsed.isInitialized) return
        elapsed.text = elapsedText
        remaining.text = remainingText
    }

    /**
     * The `tube-ctl` line a focus claim is checked against: how many chips the surface mounted, how many
     * of them the remote can actually reach, and whether the row fits on one line. `chips` and `focusable`
     * sitting apart is the whole point — "chips=10" next to two reachable stops was the original bug.
     */
    fun logChromeShown(rows: Int = 1) {
        val chips = chipViews.values
        val focusable = chips.count { it.isFocusable && it.visibility == View.VISIBLE }
        Log.i(TAG, "tube-ctl: chrome shown, chips=${chips.size}, focusable=$focusable, " +
            "rows=$rows, fitted=${rows == 1}, focus=${currentStop().label(chips.size)}")
    }

    private fun Stop.label(chips: Int): String = when (this) {
        Stop.Hidden -> "hidden"
        Stop.Seek -> "seek"
        is Stop.Chip -> "chip[$index]/$chips"
        is Stop.Sheet -> "sheet[$kind/$row]"
    }

    // ---- chips ------------------------------------------------------------------------------------

    private fun icon(spec: ChipSpec): TubeGlyphView {
        val v = TubeGlyphView(activity, spec.glyph, spec.seconds)
        v.contentDescription = spec.desc
        v.minimumWidth = theme.px(64f)
        v.minimumHeight = theme.px(56f)
        Focus.attach(
            v, null, app, theme.px(20f),
            scale = false, elevate = false, onClick = spec.onPress,
            // The player's focus is an underline and a soft plate, not the app's blue capsule.
            onFocus = { focused ->
                v.focused = focused
                host.onHint(if (focused) v.contentDescription?.toString() else null)
            },
        )
        return v
    }

    /** The hairline group break used between transport and the track/settings cluster. */
    private fun divider(): View {
        val v = View(activity)
        v.setBackgroundColor(Color.argb(0x4D, 255, 255, 255))
        return v
    }

    /**
     * A plain View measures AT_MOST as "fill the parent", so a divider added with wrap_content became a
     * full-height white slab and stretched the transport to the whole screen. State the hairline's size.
     */
    private fun dividerParams(start: Int) = LinearLayout.LayoutParams(
        theme.px(1f), theme.px(26f)
    ).apply { marginStart = start }

    private fun wrap() = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
    )

    // ===============================================================================================
    // the in-place sheet
    // ===============================================================================================

    private var sheet: View? = null
    private var sheetKind: SheetKind? = null
    private var sheetAnchor: View? = null
    private val sheetRows = ArrayList<View>()
    private var reopen: ((Boolean) -> Unit)? = null

    val sheetView: View? get() = sheet
    val openKind: SheetKind? get() = sheetKind
    fun sheetOpen(): Boolean = sheet != null

    /** The rows a sheet's content registered, in build order. The surface's row factory appends here. */
    fun registerRow(row: View) {
        sheetRows.add(row)
    }

    fun rows(): List<View> = sheetRows

    /**
     * Open (or rebuild) the transport's standard sheet: heading, rows, scroll when tall, one focus trap.
     * The content is the surface's — this only owns the frame.
     */
    fun openSheet(spec: SheetSpec, keepFocus: Boolean = spec.keepFocus) {
        prepareSheet(spec.kind)
        reopen = { keep -> openSheet(spec, keep) }
        sheetKind = spec.kind
        sheetAnchor = spec.anchor
        sheetRows.clear()

        val box = styledBox(elevated = true)
        box.addView(
            Views.text(app, "panelTitle", 28f, playerInk, spec.title(), bold = true),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = theme.px(12f) },
        )
        val rows = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        spec.build(rows)
        if (rows.childCount > 8) {
            val scroll = ScrollView(activity).apply {
                isVerticalScrollBarEnabled = false
                isFocusable = false
                isFocusableInTouchMode = false
            }
            scroll.addView(rows)
            box.addView(scroll, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, spec.scrollHeightPx
            ))
        } else {
            box.addView(rows, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ))
        }
        attachSheet(box, spec.widthPx)
        settleSheet(keepFocus, spec.preferred, spec.selectedRow)
        logSheetOpened()
    }

    /**
     * Open a sheet whose frame is a layout of the surface's own (the subtitle sheet's three columns).
     * The component still owns the styled box, the placement, the motion, the trap and the restore.
     */
    fun openSheetFrame(
        kind: SheetKind,
        anchor: View,
        widthPx: Int,
        keepFocus: Boolean = true,
        elevated: Boolean = true,
        preferred: (List<View>) -> View? = { null },
        selectedRow: () -> Int = { 0 },
        afterTrap: (List<View>) -> Unit = {},
        build: (LinearLayout) -> Unit,
    ) {
        prepareSheet(kind)
        reopen = { keep ->
            openSheetFrame(kind, anchor, widthPx, keep, elevated, preferred, selectedRow, afterTrap, build)
        }
        sheetKind = kind
        sheetAnchor = anchor
        sheetRows.clear()
        val box = styledBox(elevated)
        build(box)
        attachSheet(box, widthPx)
        settleSheet(keepFocus, preferred, selectedRow, afterTrap)
        logSheetOpened()
    }

    /** Repaint the open sheet from current state (an answer arrived, a season changed, a style cycled). */
    fun refreshSheet(keepFocus: Boolean = true) {
        val reopenNow = reopen ?: return
        reopenNow(keepFocus)
    }

    fun closeSheet(restore: Boolean = true) {
        val had = sheet != null
        val kind = sheetKind
        val anchor = sheetAnchor
        val going = sheet
        sheet = null
        sheetKind = null
        sheetAnchor = null
        sheetRows.clear()
        reopen = null
        going?.let { p ->
            // A menu leaves the way chrome does: a quick fade, never a hard pop.
            Motion.outAlpha(p, theme,
                (theme.token("anim", "cardFadeInMs", 220.0).toLong() * 2 / 3).coerceIn(60L, 400L)) {
                if (p.parent === overlay) overlay.removeView(p)
            }
        }
        markFocusable(true)
        if (had && restore) {
            anchor?.post { if (anchor.isShown) anchor.requestFocus() }
        }
        if (had) host.onSheetClosed(kind)
    }

    /**
     * The surface is going away. Detach the sheet with no motion, no callbacks and no focus restore: a
     * host that re-arms its auto-hide on [Host.onSheetClosed] must not be handed one during destroy.
     */
    fun abandon() {
        sheet?.let { p -> if (p.parent === overlay) overlay.removeView(p) }
        sheet = null
        sheetKind = null
        sheetAnchor = null
        sheetRows.clear()
        reopen = null
    }

    /**
     * A sheet replaced by the SAME kind is a repaint: detach it instantly so the two never overlap. A
     * different kind is a switch, and the old panel leaves the way every panel does — on a quick fade.
     */
    private fun prepareSheet(kind: SheetKind) {
        if (sheet != null && sheetKind != kind) closeSheet(restore = false) else dropSheet()
    }

    /** Detach the open sheet without motion or focus restoration (a rebuild replaces it on the same frame). */
    private fun dropSheet() {
        sheet?.let { p -> if (p.parent === overlay) overlay.removeView(p) }
        sheet = null
    }

    private fun styledBox(elevated: Boolean): LinearLayout = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(theme.px(34f), theme.px(28f), theme.px(34f), theme.px(26f))
        background = Views.rounded(
            Color.argb(0xFF, 16, 17, 24), theme.px(18f), theme.px(1f),
            Color.argb(0x33, 255, 255, 255),
        )
        if (elevated) elevation = theme.px(16f).toFloat()
    }

    private fun attachSheet(box: View, widthPx: Int) {
        // The player's sheets are centered cinema panels, not a corner popup: the same language the
        // subtitle sheet speaks, so every option in the player feels like one system.
        val container = FrameLayout(activity)
        container.addView(box, FrameLayout.LayoutParams(widthPx, ViewGroup.LayoutParams.WRAP_CONTENT))
        overlay.addView(container, FrameLayout.LayoutParams(
            widthPx, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.CENTER })
        sheet = container
        Motion.sheetIn(container, theme)
        markFocusable(false)
        host.onSheetOpened(sheetKind ?: SheetKind.AUDIO)
    }

    /**
     * Wire the sheet's own walk with the same arithmetic the tests pin: each row points at its neighbour
     * and the ends point at themselves, so UP/DOWN cannot fall out of the panel.
     */
    private fun settleSheet(
        keepFocus: Boolean,
        preferred: (List<View>) -> View?,
        selectedRow: () -> Int,
        afterTrap: (List<View>) -> Unit = {},
    ) {
        val rows = sheetRows
        if (rows.isEmpty()) return
        for (r in rows) if (r.id == View.NO_ID) r.id = View.generateViewId()
        rows.forEachIndexed { index, row ->
            row.nextFocusUpId = rows[(index - 1).coerceAtLeast(0)].id
            row.nextFocusDownId = rows[(index + 1).coerceAtMost(rows.lastIndex)].id
        }
        afterTrap(rows)
        val focused = activity.currentFocus
        val target = when {
            keepFocus && focused != null && rows.contains(focused) -> focused
            else -> preferred(rows) ?: rows.getOrNull(selectedRow()) ?: rows.firstOrNull()
        }
        target?.let { focusSheetTarget(it, sheet) }
    }

    /**
     * A panel is attached after its rows are built. Requesting focus one frame too early makes Android
     * focus the first season chip instead of the episode row; retry the exact target until the sheet owns
     * it, while ignoring an older sheet that has already been replaced.
     */
    private fun focusSheetTarget(target: View, owner: View?, tries: Int = 0) {
        if (owner == null || sheet !== owner) return
        if (target.isShown && target.requestFocus()) return
        if (tries < 8) target.postDelayed({ focusSheetTarget(target, owner, tries + 1) }, 80L)
    }

    /** One line per sheet open: which sheet, how many rows, and which chip owns the way back. */
    private fun logSheetOpened() {
        val anchorId = chipViews.entries.firstOrNull { it.value === sheetAnchor }?.key ?: "?"
        Log.i(TAG, "tube-ctl: sheet open kind=${sheetKind}, rows=${sheetRows.size}, anchor=$anchorId")
    }

    // ---- clock -----------------------------------------------------------------------------------

    companion object {
        private const val TAG = "ScenixPlayer"

        /**
         * The cinema bar prints 00:43 / 01:48:39, not 0:43 / 1:48:39: two-digit fields keep the
         * elapsed/total pair from shifting as the hour rolls over.
         */
        fun clockText(ms: Long): String {
            val total = (ms / 1000L).coerceAtLeast(0L)
            val h = total / 3600L
            val m = (total % 3600L) / 60L
            val s = total % 60L
            return if (h > 0) "%02d:%02d:%02d".format(h, m, s) else "%02d:%02d".format(m, s)
        }
    }
}

/**
 * The transport's marks. Drawn, not font glyphs and not labels: on a television the row is read at three
 * metres, and a 20 px word is harder to hit than a 24 px mark.
 */
object TubeGlyph {
    const val PLAY = 0
    const val REWIND = 1
    const val FORWARD = 2
    const val AUDIO = 3
    const val SUBS = 4
    const val SPEED = 5
    const val QUALITY = 6
    const val BACK = 7
    const val EPISODES = 8
    const val NEXT = 9
    const val VOLUME = 10
    const val EXPAND = 11
    /** The one ScenixTube-only mark: Save to Watch later, filled once the card is on the shelf. */
    const val BOOKMARK = 12
}

/**
 * One transport control. It carries the current value as a [badge]/[marked] dot rather than a word, and
 * the value lives in its content description (so a dump, a screen reader, and the hint line all agree).
 */
class TubeGlyphView(context: Context, val glyph: Int, val seconds: Int = 0) : View(context) {
    private val app2 = (context.applicationContext as ScenixApp).ctx
    private val theme2 get() = app2.theme
    var qualityLabel = ""
        set(value) {
            if (field != value) { field = value; invalidate() }
        }
    var playing = false
        set(value) {
            if (field != value) { field = value; invalidate() }
        }
    var badge = false
        set(value) {
            if (field != value) { field = value; invalidate() }
        }
    /** The speaker glyph is crossed out while the in-app volume is muted. */
    var muted = false
        set(value) {
            if (field != value) { field = value; invalidate() }
        }
    /** The bookmark is filled while the clip is on the household's Watch later shelf. */
    var marked = false
        set(value) {
            if (field != value) { field = value; invalidate() }
        }
    var focused = false
        set(value) {
            if (field != value) { field = value; invalidate() }
        }

    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        color = Color.WHITE
    }
    private val solid = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
        color = Color.WHITE
    }
    private val letters = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textAlign = Paint.Align.CENTER
        typeface = Typeface.DEFAULT_BOLD
    }
    private val focusPlate = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.argb(0x22, 255, 255, 255)
    }
    // Transport glyphs redraw with playback/focus state. Reuse their tiny geometry and paints so a
    // stationary player bar does not produce per-frame garbage on lower-memory TV hardware.
    private val focusAccent = Paint(Paint.ANTI_ALIAS_FLAG)
    private val glyphPath = Path()
    private val glyphBounds = RectF()
    private val waveformHeights = floatArrayOf(5f, 10f, 16f, 21f, 15f, 9f, 4f)
    private val speedTickDegrees = intArrayOf(210, 240, 270, 300, 330)
    private val arrowWingDeltas = doubleArrayOf(2.7, -2.7)
    private val secondsText = seconds.coerceAtLeast(1).toString()

    // A plain View measures AT_MOST as "fill the parent"; without this a wrap_content icon button became
    // the whole bottom bar. The glyph box is the suggested minimum.
    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        setMeasuredDimension(
            resolveSize(minimumWidth, widthSpec),
            resolveSize(minimumHeight, heightSpec),
        )
    }

    override fun onDraw(canvas: Canvas) {
        val cx = width / 2f
        val cy = height / 2f
        val u = minOf(width, height).toFloat() / 38f
        stroke.strokeWidth = theme2.px(2.4f) * (u.coerceAtMost(1.3f))
        if (focused) {
            canvas.drawRoundRect(cx - 19 * u, cy - 15 * u, cx + 19 * u, cy + 15 * u,
                12 * u, 12 * u, focusPlate)
            focusAccent.color = app2.let {
                val explicit = it.theme.colorOr("playerAccent", -1)
                if (explicit != -1) explicit else {
                    val b = it.theme.color("brand", "#2D8CFF")
                    val lum = (0.299f * Color.red(b) + 0.587f * Color.green(b)
                        + 0.114f * Color.blue(b)) / 255f
                    if (lum < 0.18f) it.theme.color("kids", "#FFD60A") else b
                }
            }
            canvas.drawRoundRect(cx - 13 * u, cy + 17 * u, cx + 13 * u, cy + 19.5f * u,
                1.5f * u, 1.5f * u, focusAccent)
        }
        when (glyph) {
            TubeGlyph.PLAY -> if (playing) {
                val w = 3.4f * u
                val h = 10.5f * u
                canvas.drawRoundRect(cx - 8 * u, cy - h, cx - 8 * u + w, cy + h, 1.2f * u, 1.2f * u, solid)
                canvas.drawRoundRect(cx + 4.6f * u, cy - h, cx + 4.6f * u + w, cy + h, 1.2f * u, 1.2f * u, solid)
            } else {
                glyphPath.reset()
                glyphPath.moveTo(cx - 6.5f * u, cy - 10.5f * u)
                glyphPath.lineTo(cx + 10 * u, cy)
                glyphPath.lineTo(cx - 6.5f * u, cy + 10.5f * u)
                glyphPath.close()
                canvas.drawPath(glyphPath, solid)
            }
            TubeGlyph.REWIND -> {
                // A bar and two left chevrons: the same rewind mark the reference row uses. The number
                // lived inside a circular arrow before and read as "replay".
                val y = 9 * u
                canvas.drawLine(cx - 11 * u, cy - y, cx - 11 * u, cy + y, stroke)
                for (k in 0..1) {
                    val x = cx - 5 * u + k * 7.5f * u
                    glyphPath.reset()
                    glyphPath.moveTo(x + 6 * u, cy - y)
                    glyphPath.lineTo(x - 1 * u, cy)
                    glyphPath.lineTo(x + 6 * u, cy + y)
                    canvas.drawPath(glyphPath, stroke)
                }
            }
            TubeGlyph.FORWARD -> seekIcon(canvas, cx, cy, u, back = false)
            TubeGlyph.BACK -> {
                glyphPath.reset()
                glyphPath.moveTo(cx + 3.5f * u, cy - 8 * u)
                glyphPath.lineTo(cx - 4 * u, cy)
                glyphPath.lineTo(cx + 3.5f * u, cy + 8 * u)
                canvas.drawPath(glyphPath, stroke)
            }
            TubeGlyph.VOLUME -> {
                // A speaker with waves, crossed out when muted: this is the player's own trim, distinct
                // from the Audio pill, which picks a language track.
                glyphPath.reset()
                glyphPath.moveTo(cx - 12 * u, cy - 4.5f * u)
                glyphPath.lineTo(cx - 6.5f * u, cy - 4.5f * u)
                glyphPath.lineTo(cx - 1 * u, cy - 10 * u)
                glyphPath.lineTo(cx - 1 * u, cy + 10 * u)
                glyphPath.lineTo(cx - 6.5f * u, cy + 4.5f * u)
                glyphPath.lineTo(cx - 12 * u, cy + 4.5f * u)
                glyphPath.close()
                canvas.drawPath(glyphPath, solid)
                if (muted) {
                    canvas.drawLine(cx + 2 * u, cy - 4.5f * u, cx + 12 * u, cy + 4.5f * u, stroke)
                    canvas.drawLine(cx + 12 * u, cy - 4.5f * u, cx + 2 * u, cy + 4.5f * u, stroke)
                } else {
                    glyphBounds.set(cx + 1 * u, cy - 6 * u, cx + 9 * u, cy + 6 * u)
                    canvas.drawArc(glyphBounds, -62f, 124f, false, stroke)
                    glyphBounds.set(cx + 1 * u, cy - 10 * u, cx + 15 * u, cy + 10 * u)
                    canvas.drawArc(glyphBounds, -55f, 110f, false, stroke)
                }
            }
            TubeGlyph.AUDIO -> {
                // A waveform, not a speaker: the control picks a language track, and the bars read as
                // "sound" at a glance without implying a volume slider.
                for (i in waveformHeights.indices) {
                    val x = cx + (i - 3) * 3.6f * u
                    val h = waveformHeights[i] * u
                    canvas.drawLine(x, cy - h / 2f, x, cy + h / 2f, stroke)
                }
            }
            TubeGlyph.SUBS -> {
                // A speech bubble with two cue lines and a tail, matching the reference's subtitle
                // affordance; "CC" in a box read as a broadcast caption service.
                glyphBounds.set(cx - 12 * u, cy - 10 * u, cx + 12 * u, cy + 6 * u)
                canvas.drawRoundRect(glyphBounds, 3.2f * u, 3.2f * u, stroke)
                canvas.drawLine(cx - 7 * u, cy - 3.4f * u, cx + 7 * u, cy - 3.4f * u, stroke)
                canvas.drawLine(cx - 7 * u, cy + 1.4f * u, cx + 2 * u, cy + 1.4f * u, stroke)
                glyphPath.reset()
                glyphPath.moveTo(cx - 5 * u, cy + 6 * u)
                glyphPath.lineTo(cx - 7.5f * u, cy + 12 * u)
                glyphPath.lineTo(cx - 1 * u, cy + 6 * u)
                canvas.drawPath(glyphPath, stroke)
            }
            TubeGlyph.SPEED -> {
                // A dial with ticks and a needle: the same speedometer language as the reference.
                val r = 10 * u
                canvas.drawCircle(cx, cy, r, stroke)
                for (deg in speedTickDegrees) {
                    val a = Math.toRadians(deg.toDouble())
                    canvas.drawCircle(
                        cx + (r - 2.8f * u) * Math.cos(a).toFloat(),
                        cy + (r - 2.8f * u) * Math.sin(a).toFloat(),
                        0.9f * u, solid,
                    )
                }
                val a = Math.toRadians(300.0)
                canvas.drawLine(cx, cy, cx + (6.8 * u * Math.cos(a)).toFloat(),
                    cy + (6.8 * u * Math.sin(a)).toFloat(), stroke)
                canvas.drawCircle(cx, cy, 1.5f * u, solid)
            }
            TubeGlyph.QUALITY -> {
                // A display: the quality/source sheet is about what the panel is receiving.
                val y = if (qualityLabel.isBlank()) cy else cy - 7 * u
                glyphBounds.set(cx - 12 * u, y - 8 * u, cx + 12 * u, y + 5 * u)
                canvas.drawRoundRect(glyphBounds, 2.4f * u, 2.4f * u, stroke)
                canvas.drawLine(cx, y + 5 * u, cx, y + 9.5f * u, stroke)
                canvas.drawLine(cx - 5 * u, y + 9.5f * u, cx + 5 * u, y + 9.5f * u, stroke)
                if (qualityLabel.isNotBlank()) {
                    letters.textSize = 10 * u
                    canvas.drawText(qualityLabel, cx, cy + 14 * u, letters)
                }
            }
            TubeGlyph.EXPAND -> {
                // Two diagonal arrows, the standard "picture size" mark: top-right and bottom-left
                // point out from the frame.
                val d = 8.2f * u
                canvas.drawLine(cx - 1 * u, cy - 1 * u, cx - 1 * u + d, cy - 1 * u - d, stroke)
                canvas.drawLine(cx - 1 * u + d, cy - 1 * u - d, cx - 1 * u + d - 5 * u, cy - 1 * u - d, stroke)
                canvas.drawLine(cx - 1 * u + d, cy - 1 * u - d, cx - 1 * u + d, cy - 1 * u - d + 5 * u, stroke)
                canvas.drawLine(cx + 1 * u, cy + 1 * u, cx + 1 * u - d, cy + 1 * u + d, stroke)
                canvas.drawLine(cx + 1 * u - d, cy + 1 * u + d, cx + 1 * u - d + 5 * u, cy + 1 * u + d, stroke)
                canvas.drawLine(cx + 1 * u - d, cy + 1 * u + d, cx + 1 * u - d, cy + 1 * u + d - 5 * u, stroke)
            }
            TubeGlyph.NEXT -> {
                // skip-forward: a solid triangle against a bar
                glyphPath.reset()
                glyphPath.moveTo(cx - 9 * u, cy - 9 * u)
                glyphPath.lineTo(cx + 5 * u, cy)
                glyphPath.lineTo(cx - 9 * u, cy + 9 * u)
                glyphPath.close()
                canvas.drawPath(glyphPath, solid)
                canvas.drawRoundRect(cx + 7 * u, cy - 9 * u, cx + 11 * u, cy + 9 * u,
                    1.2f * u, 1.2f * u, solid)
            }
            TubeGlyph.EPISODES -> {
                // A stacked episode list: three still-thumb blocks with a title line beside each, the
                // same language the episode rows themselves use.
                for (i in 0..2) {
                    val y = cy + (i - 1) * 7.4f * u
                    glyphBounds.set(cx - 12 * u, y - 3.2f * u, cx - 4.2f * u, y + 3.2f * u)
                    canvas.drawRoundRect(glyphBounds, 1f * u, 1f * u, stroke)
                    canvas.drawLine(cx - 1 * u, y, cx + 12 * u, y, stroke)
                }
            }
            TubeGlyph.BOOKMARK -> {
                // A bookmark ribbon: outlined while the clip is not saved, solid once it is, so the one
                // press that changes the shelf is visible without a word next to it.
                val w = 8.6f * u
                glyphPath.reset()
                glyphPath.moveTo(cx - w, cy - 11 * u)
                glyphPath.lineTo(cx + w, cy - 11 * u)
                glyphPath.lineTo(cx + w, cy + 11 * u)
                glyphPath.lineTo(cx, cy + 5.4f * u)
                glyphPath.lineTo(cx - w, cy + 11 * u)
                glyphPath.close()
                canvas.drawPath(glyphPath, if (marked) solid else stroke)
            }
        }
        if (badge) {
            canvas.drawCircle(width - 11 * theme2.scale, 11 * theme2.scale, 3.4f * theme2.scale, solid)
        }
    }

    /** A circular arrow with the seconds inside it — the television convention for "jump". */
    private fun seekIcon(canvas: Canvas, cx: Float, cy: Float, u: Float, back: Boolean) {
        val r = 10.5f * u
        glyphBounds.set(cx - r, cy - r, cx + r, cy + r)
        val start = if (back) 240f else 300f
        val sweep = if (back) -300f else 300f
        canvas.drawArc(glyphBounds, start, sweep, false, stroke)
        val end = Math.toRadians((start + sweep).toDouble())
        val ex = cx + (r * Math.cos(end)).toFloat()
        val ey = cy + (r * Math.sin(end)).toFloat()
        // Tangent at the arc's end, in the direction the viewer reads as "back"/"forward".
        val tx = if (back) Math.sin(end) else -Math.sin(end)
        val ty = if (back) -Math.cos(end) else Math.cos(end)
        val tip = Math.atan2(ty, tx)
        for (delta in arrowWingDeltas) {
            val a = tip + delta
            canvas.drawLine(
                ex, ey,
                ex + (4.6f * u * Math.cos(a)).toFloat(),
                ey + (4.6f * u * Math.sin(a)).toFloat(),
                stroke,
            )
        }
        letters.textSize = 9.4f * u
        canvas.drawText(secondsText, cx, cy + 3.5f * u, letters)
    }
}

/**
 * The timeline above the chip row. It draws four depths of the same bar (track, buffered, played, knob)
 * and the seek target bubble; the surface only feeds it the playhead.
 */
class TubeSeekLine(context: Context, private val accent: Int) : View(context) {
    private val app3 = (context.applicationContext as ScenixApp).ctx
    private val theme3 get() = app3.theme

    var fraction = 0f
    var buffered = 0f
    /** Film time being sought to; -1 hides the bubble. */
    var targetMs = -1L
    var targetFraction = 0f

    // The unfilmed part of the bar is the pack's own track colour, so a pack tunes its scrubber with
    // the same token it uses everywhere else. Today's translucent white is the fallback.
    private val track = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = theme3.colorOr("track", Color.argb(0x4D, 255, 255, 255))
    }
    private val buf = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(0x99, 255, 255, 255) }
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = accent }
    private val knob = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = accent }
    private val bubbleBg = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = theme3.color("panelScrim", "#E6000000")
    }
    private val bubbleText = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textAlign = Paint.Align.CENTER
        typeface = Typeface.DEFAULT_BOLD
    }
    private val knobGlow = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.argb(0x55, 140, 123, 255)
    }
    private val knobCradle = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.argb(0xCC, 0, 0, 0)
    }
    private val targetBounds = RectF()

    override fun onFocusChanged(
        gainFocus: Boolean,
        direction: Int,
        previouslyFocusedRect: android.graphics.Rect?,
    ) {
        super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val h = height.toFloat()
        val w = width.toFloat()
        val focused = isFocused
        val bar = theme3.px(if (focused) 6f else 4f).toFloat()
        // The bar sits low in the view: the extra height above it is the seek bubble's room, so the row
        // can keep a 54 px touch/focus box without moving the bottom bar.
        val cy = (h - theme3.px(18f)).coerceAtLeast(bar)
        // The timeline grows under the ring: on a 10-foot screen a 6 px bar is a hairline, and the
        // focused state is where a viewer actually reads it. Buffered and played ranges keep their own
        // colours so the three depths stay distinguishable at TV distance.
        val r = bar / 2f
        canvas.drawRoundRect(0f, cy - bar / 2f, w, cy + bar / 2f, r, r, track)
        if (buffered > 0f) {
            canvas.drawRoundRect(0f, cy - bar / 2f, w * buffered, cy + bar / 2f, r, r, buf)
        }
        if (fraction > 0f) {
            canvas.drawRoundRect(0f, cy - bar / 2f, w * fraction, cy + bar / 2f, r, r, fill)
        }
        val knobR = theme3.px(if (focused) 12f else 8f).toFloat()
        if (w > knobR * 2f) {
            val kx = (w * fraction).coerceIn(knobR, w - knobR)
            if (focused) {
                // The knob is the only focus decoration a full-width timeline needs.
                canvas.drawCircle(kx, cy, knobR + theme3.px(9f), knobGlow)
            }
            // A dark cradle under the knob keeps it legible over the light played range.
            canvas.drawCircle(kx, cy, knobR + theme3.px(3f), knobCradle)
            canvas.drawCircle(kx, cy, knobR, knob)
        }
        if (targetMs >= 0L) drawTarget(canvas, w, cy, bar / 2f)
    }

    /**
     * The target time in a bubble over the playhead, clamped to the view so a seek at either end never
     * draws a clipped pill. The played, buffered and knob layers underneath are untouched: the bubble is
     * feedback about the press, not a second playhead.
     */
    private fun drawTarget(canvas: Canvas, w: Float, barCy: Float, barHalf: Float) {
        val label = TubeTransport.clockText(targetMs)
        val pad = theme3.px(12f).toFloat()
        bubbleText.textSize = theme3.px(16f).toFloat()
        val textW = bubbleText.measureText(label)
        val bubbleH = theme3.px(24f).toFloat()
        val bubbleW = (textW + pad * 2).coerceAtMost(w)
        val center = (w * targetFraction).coerceIn(0f, w)
        val left = (center - bubbleW / 2f).coerceIn(0f, (w - bubbleW).coerceAtLeast(0f))
        val bottom = (barCy - barHalf - theme3.px(4f)).coerceAtLeast(bubbleH)
        val top = bottom - bubbleH
        targetBounds.set(left, top, left + bubbleW, bottom)
        canvas.drawRoundRect(targetBounds, bubbleH / 2f, bubbleH / 2f, bubbleBg)
        canvas.drawText(label, left + bubbleW / 2f,
            top + bubbleH / 2f + bubbleText.textSize * 0.35f, bubbleText)
    }
}