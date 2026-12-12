package com.scenix.tv.core

import android.app.Activity
import android.graphics.Color
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs

/**
 * The app's letter pad: the grid of A–Z plates every search surface in Scenix is built from.
 *
 * It lives in `core/` because it is not the search page's keyboard — it is the pack's text-entry
 * grammar, and a second copy of it would be the first divergence in the system. Measured cost of the
 * duplication this replaces: ScenixTube asked its viewers to hunt a title out of a QWERTY sheet while
 * the catalogue's own search offered big light plates beside the results, so two screens of one app
 * taught two different gestures. The owner's ruling on 2026-11-21 was explicit — *"key keypad must be
 * the same what we have in our native search/theme"* — and this file is that ruling made structural:
 * one row layout, one plate size, one focus treatment, one query line, mounted by whichever screen
 * needs letters.
 *
 * What stays with the host is only what genuinely differs per screen: where the pad sits, which query
 * it feeds, and how fast that query is searched. The pad itself never decides when a search runs; it
 * reports every change and lets the screen keep its own debounce and generation guard.
 */
class LetterPad(
    activity: Activity,
    private val app: AppContext,
    /**
     * The letters typed so far. Passed in by a host that already owns a query buffer so there is one
     * source of truth for what has been typed, not two copies kept in step.
     */
    val query: StringBuilder = StringBuilder(),
    /** Fired after any edit, so a host can run its own live search against [query]. */
    private val onChange: () -> Unit = {},
    /**
     * A touch device only needs the buffer and query field.
     */
    val plates: Boolean = true,
    private val compact: Boolean = false,
) {

    /** Text standing on the pack's wall — the same token rule every wall-borne label uses. */
    private val ink get() = app.theme.colorOr("wallInk", app.theme.ink)

    /**
     * The colour a focused key's letter is read in.
     *
     * `keyFocusInk` is named by no shipped pack, so the fallback is what the viewer actually sees: the
     * plate under a focused key is the pack's own ink, and the letter takes whichever partner
     * separates from it — the pack's wall when the wall already contrasts, otherwise the far end of
     * the palette. Trusting the wall blindly is what made the focused letter vanish on a light pack,
     * where the wall and the ink are the same lightness.
     */
    private fun inkFor(fill: Int): Int = app.theme.colorOr("keyFocusInk", legibleOn(fill))

    /** Whichever partner reads on [fill]: the wall when it separates, else black or white by lightness. */
    private fun legibleOn(fill: Int): Int {
        val wall = app.theme.bg
        if (separation(fill, wall) >= 0.45) return wall
        return if (luminance(fill) < 0.5) Color.WHITE else Color.BLACK
    }

    /** How far apart two opaque colours sit on the lightness scale: 0.0 identical, 1.0 opposite. */
    private fun separation(a: Int, b: Int): Double = abs(luminance(a) - luminance(b))

    /** Relative luminance of an opaque colour, 0.0 black to 1.0 white. */
    private fun luminance(color: Int): Double {
        val r = Color.red(color) / 255.0
        val g = Color.green(color) / 255.0
        val b = Color.blue(color) / 255.0
        // sRGB weights. A perceptual approximation is enough to choose a legible partner; this is not
        // a colour-managed contrast calculation and does not need to be one.
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    /** The column of rows. Hosts place it and give it their own padding. */
    val root: LinearLayout = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        clipChildren = false
        clipToPadding = false
    }

    init {
        if (plates) buildRows(activity)
    }

    /** The plate to focus when a surface opens: the top-left letter, exactly as native search does. */
    fun firstKey(): View? = (root.getChildAt(0) as? ViewGroup)?.getChildAt(0)

    /** A whole title arrived at once (the remote sheet, a phone, a deep link). */
    fun setQuery(value: String) {
        query.setLength(0)
        query.append(value.take(MAX_QUERY))
        onChange()
    }

    /** Letters handed over by a phone keyboard or dictated text; returns false when nothing fit. */
    fun appendText(text: String): Boolean {
        var took = false
        for (ch in text) {
            if (query.length >= MAX_QUERY) break
            query.append(ch)
            took = true
        }
        if (took) onChange()
        return took
    }

    fun press(label: String) {
        edit(query, label)
        onChange()
    }

    /**
     * Paint the letters the pack paints them: faint hint while empty, then the query with a caret so
     * the field shows that it is live rather than looking like a heading.
     */
    fun renderQuery(field: TextView, emptyHint: String) {
        if (query.isEmpty()) {
            field.text = emptyHint
            field.setTextColor(app.theme.colorOr("wallInk2", app.theme.ink3))
        } else {
            field.text = query.toString() + "▌"
            field.setTextColor(ink)
        }
    }

    /** The line the letters are read back from, at the size every search field uses. */
    fun newQueryField(activity: Activity): TextView =
        Views.text(app, "li", 22f, ink, "", bold = true, maxLines = 1).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_PX, app.theme.px(38f).toFloat())
        }

    /**
     * The plate those letters sit on — same fill, radius and height as the search page's field, because
     * a query is a control in this pack and must look like one wherever it appears. [onOpenWholeTitle]
     * is the only per-screen difference: where a whole title can be typed in one go, the plate is a
     * button; where it cannot, it stays a read-out of the letters already picked.
     */
    fun queryShell(activity: Activity, field: TextView, onOpenWholeTitle: (() -> Unit)?): LinearLayout {
        val shell = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(app.theme.px(24f), 0, app.theme.px(24f), 0)
            background = Views.rounded(app.theme.surface2, app.theme.radius("field", 14f))
        }
        shell.addView(field, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        if (onOpenWholeTitle != null) {
            shell.isFocusable = true
            shell.isClickable = true
            shell.contentDescription = "Search query. Press OK to type with the on-screen keypad."
            shell.setOnClickListener { onOpenWholeTitle() }
            Focus.attach(
                shell, shell, app, app.theme.radius("field", 14f),
                scale = false, elevate = false, glowInset = app.theme.focusGlowInsetSm, control = true,
            )
        }
        return shell
    }

    private fun buildRows(activity: Activity) {
        val rows = if (compact) ROWS + listOf(listOf("1", "2", "3", "4", "5", "6", "7"),
            listOf("8", "9", "0", "-", "'", ".", "&")) else ROWS
        for (row in rows) {
            val line = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            for (label in row) {
                val key = Views.text(app, "li", 22f, ink, label, bold = true, gravity = Gravity.CENTER)
                key.setTextSize(TypedValue.COMPLEX_UNIT_PX, app.theme.px(if (label.length > 1) 17f else 25f).toFloat())
                key.isFocusable = true
                key.isClickable = true
                key.setOnClickListener { press(label) }
                // Large, stable light plate: on a TV a focused key must be visible from across
                // the room, without the layout shift produced by the old lift-only focus.
                fun paintKey(focused: Boolean) {
                    val fill = if (focused) app.theme.ink else app.theme.surface2
                    key.background = Views.rounded(fill, app.theme.radius("key", 10f))
                    key.setTextColor(if (focused) inkFor(fill) else ink)
                }
                paintKey(false)
                // The key carries the pack's own halo focus — the same control ring the stage
                // pills and shelf chips get — instead of a colour swap alone.
                Focus.attach(
                    key, key, app, app.theme.radius("key", 10f), scale = false, elevate = false,
                    glowInset = app.theme.focusGlowInsetSm, control = true,
                    onFocus = { focused -> paintKey(focused) },
                )
                val keyParams = if (compact) LinearLayout.LayoutParams(0, app.theme.px(50f), 1f)
                    else LinearLayout.LayoutParams(app.theme.px(88f), app.theme.px(64f))
                if (label != row.first()) keyParams.marginStart = app.theme.px(if (compact) 4f else 8f)
                line.addView(key, keyParams)
            }
            root.addView(line, LinearLayout.LayoutParams(
                if (compact) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT,
                app.theme.px(if (compact) 56f else 72f)))
        }
    }

    fun lastKeyInRow(index: Int): View? {
        val row = root.getChildAt(index.coerceIn(0, root.childCount - 1)) as? ViewGroup ?: return null
        return row.getChildAt(row.childCount - 1)
    }

    companion object {

        /** A title longer than this is not a search, it is a paste; the pad stops at the limit. */
        const val MAX_QUERY = 48

        /**
         * Four rows of seven plates: letters in the order a TV remote walks them, with the two edits a
         * viewer actually reaches for next to the alphabet instead of buried in a corner.
         */
        val ROWS: List<List<String>> = listOf(
            listOf("A", "B", "C", "D", "E", "F", "G"),
            listOf("H", "I", "J", "K", "L", "M", "N"),
            listOf("O", "P", "Q", "R", "S", "T", "U"),
            listOf("V", "W", "X", "Y", "Z", "SPACE", "DEL"),
        )

        /**
         * One press's effect on the buffer, kept free of views so the grammar of editing — uppercase
         * labels typing lowercase letters, space as a character, delete never going past empty — is a
         * fact that can be tested rather than observed through a screenshot.
         */
        @JvmStatic
        fun edit(query: StringBuilder, label: String) {
            when (label) {
                "DEL" -> if (query.isNotEmpty()) query.deleteCharAt(query.length - 1)
                "SPACE" -> if (query.length < MAX_QUERY) query.append(' ')
                else -> if (query.length < MAX_QUERY) query.append(label.lowercase())
            }
        }
    }
}
