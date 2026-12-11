package com.scenix.tv.core

import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs

/**
 * An on-screen keyboard the remote can actually drive.
 *
 * Android TV's stock IME is not dependable on every set — this Sony BRAVIA frequently raises no
 * keyboard at all for an EditText, which left hub settings fields unreadable and untypeable. A grid
 * of real focusable buttons needs no IME: the D-pad moves the same focus the rest of the app moves,
 * and OK types. It deliberately borrows the app's own focus language instead of a system dialog's.
 */
object TvKeypad {

    /** One completion offered beside the keys: the name a press would type, and where it came from. */
    data class Suggestion(val id: String, val name: String)

    /** The sheet as every caller has always drawn it: a centred overlay, no completion column. */
    fun prompt(activity: Activity, app: AppContext, title: String, initial: String, onResult: (String) -> Unit) {
        prompt(activity, app, title, initial, onResult, null)
    }

    /**
     * [suggest], when given, feeds the completion column: called with the value typed so far and
     * answered with the names to offer. The sheet debounces the calls itself, so one implementation
     * serves every keystroke. Callers that omit it keep the sheet exactly as it was — the column
     * exists only where a loader arrives.
     */
    fun prompt(
        activity: Activity,
        app: AppContext,
        title: String,
        initial: String,
        onResult: (String) -> Unit,
        suggest: ((String, (List<Suggestion>) -> Unit) -> Unit)?,
    ) {
        Sheet(activity, app, title, initial, onResult, suggest).show()
    }

    /** The overlay owns its own lifecycle, so no host screen has to change anything but the call. */
    private class Sheet(
        private val activity: Activity,
        private val app: AppContext,
        private val title: String,
        start: String,
        private val onResult: (String) -> Unit,
        private val suggestLoader: ((String, (List<Suggestion>) -> Unit) -> Unit)? = null,
    ) {
        private val theme = app.theme
        private val buffer = StringBuilder(start)
        private var shifted = false
        // The shift key itself, kept so an armed shift can be drawn as armed.
        private var shiftKey: Button? = null
        private lateinit var root: KeypadRoot
        private lateinit var readout: TextView
        private val letterKeys = ArrayList<Pair<Button, Char>>()
        private var firstKey: View? = null
        /**
         * A note spoken in the readout instead of the typed value — an empty clipboard, for instance.
         * It travels through [paintReadout] like every other change so the field can never be left
         * wearing a stale string, and it is dropped the moment the value changes again.
         */
        private var notice: String? = null

        // Completion state. The column exists only when a loader was given, and one generation drops
        // an answer that lands after the viewer has typed on past the question it answered.
        private val bottomSheet = suggestLoader != null
        private val suggestHandler = Handler(Looper.getMainLooper())
        private var suggestPoll: Runnable? = null
        private var suggestGen = 0
        private var suggestColumn: LinearLayout? = null
        private var suggestHeaderView: TextView? = null
        private val suggestionRowsMax = 8

        // The pack measures its own keys: type.key is the glyph size and type.keyWidth /
        // type.keyHeight the key face, all on the 1920x1080 canvas. This sheet used to invent fixed
        // cells of its own, so a pack that ships small keys still drew this one's. The historic
        // values stay as fallbacks for a pack that names nothing.
        //
        // At an enlarged interface scale those faces no longer fit: ten keys across the widest row
        // outgrow the card, and the stacked rows outgrow the screen, which clipped the last keys off
        // the edge at 130% and 150%. [fit] is one factor, measured against the real display and
        // applied to every length in the sheet equally — the pack keeps its proportions and the
        // sheet always fits. It stays 1.0 whenever the screen can hold the sheet exactly as the
        // pack measured it.
        // The five glyph rows, spelled once here so [measureFit] measures the row that is really the
        // widest: the punctuation row carries thirteen keys, and a fit computed against ten clips
        // its last keys off the card at every interface scale.
        private val rowSpecs = listOf("1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm", ".:/_-?,@#=")

        // The completion column beside the keys, in canvas pixels: wide enough for a title at the
        // packed word size, and counted into the width demand so the fit factor shrinks the keys to
        // make room instead of clipping the column off the card.
        private val suggestColumnW = 400f

        private val fit: Float = measureFit()

        private fun measureFit(): Float {
            val scale = theme.px(1f).coerceAtLeast(1)
            val screenW = activity.resources.displayMetrics.widthPixels.toFloat() / scale
            val screenH = activity.resources.displayMetrics.heightPixels.toFloat() / scale
            val keyW = theme.token("type", "keyWidth", 128.0).toFloat()
            val keyH = theme.token("type", "keyHeight", 128.0).toFloat()
            // The widest row actually built (thirteen keys with their margins) plus the card's side
            // margins and padding; with a completion column beside the keys, the column and the gap
            // before it join the demand, so the fit factor accounts for both.
            val demandW = rowSpecs.maxOf { it.length } * (keyW + 6f) + 2 * 90f + 2 * 28f +
                if (bottomSheet) suggestColumnW + 20f else 0f
            // Card padding, title, readout, five glyph rows and the controls row, in canvas pixels.
            val demandH = 46f + 40f + 99f + 5 * (keyH + 6f) + (keyH + 16f)
            // A bottom sheet leaves the top of the screen to what it covers — the results the viewer
            // is searching for — so the keys give up that height first. Below 0.6 a glyph stops being
            // comfortably readable, so that is the floor; past fitting the sheet, shrinking further
            // gains no space and only costs legibility.
            val hBudget = if (bottomSheet) screenH * 0.66f else screenH
            return minOf(1f, screenW / demandW, hBudget / demandH).coerceAtLeast(0.6f)
        }

        /** Every length in the sheet passes through here: the pack's measure, then the fit factor. */
        private fun fp(designPx: Float): Int = (theme.px(designPx) * fit).toInt()

        private val keyGlyphPx = fp(theme.token("type", "key", 48.0).toFloat())
        private val keyWordPx = fp(theme.token("type", "button", 26.0).toFloat())
        private val keyCellPx = fp(theme.token("type", "keyWidth", 128.0).toFloat())
        private val keyRowPx = fp(theme.token("type", "keyHeight", 128.0).toFloat())

        fun show() {
            root = KeypadRoot(activity) { dismiss() }
            // A completion sheet stands over the page it searches, so the wall above its card is
            // transparent and the results underneath stay readable; a plain prompt keeps the
            // translucent version of the pack's own background, so context stays visible.
            root.setBackgroundColor(if (bottomSheet) Color.TRANSPARENT
                else Color.argb(236, Color.red(theme.bg), Color.green(theme.bg), Color.blue(theme.bg)))

            val card = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                background = Views.rounded(theme.surface, theme.radius("button", 12f), theme.px(1f), theme.line)
                setPadding(fp(28f), fp(22f), fp(28f), fp(24f))
            }
            // Everything the keys need lives in one column: the card itself on a plain prompt, or a
            // column inside the horizontal body when completions stand beside the keyboard.
            val keyboard: LinearLayout = if (bottomSheet) LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
            } else card

            keyboard.addView(Views.text(app, "h3", 26f * fit, theme.ink, title.ifBlank { "Type" }, bold = true))

            readout = Views.text(app, "li", 30f * fit, theme.ink, render(), maxLines = 1)
            // A pasted hub address or debrid token is longer than the readout; trail it off the end
            // rather than letting a long value wrap the sheet taller than [measureFit] budgeted for.
            readout.ellipsize = TextUtils.TruncateAt.END
            readout.background = Views.rounded(theme.surface2, theme.radius("button", 8f), theme.px(1f), theme.line)
            readout.setPadding(fp(18f), fp(14f), fp(18f), fp(14f))
            keyboard.addView(readout, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = fp(14f); bottomMargin = fp(18f) })

            // Rows of the pack's own key faces rather than cells stretched to the sheet width: the
            // pack publishes the size a key should be, and a glyph row centred on those faces keeps
            // the keypad readable on every screen instead of smearing ten keys across the canvas.
            // The last row is not decoration — a hub address and an access
            // token are both untypeable without dot, colon, slash and dash.
            for (spec in rowSpecs) {
                val row = LinearLayout(activity).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER
                }
                spec.forEach { c -> addKey(row, labelFor(c), cell = true) { type(c) } }
                keyboard.addView(row, LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = fp(6f) })
            }

            val controls = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
            shiftKey = addKey(controls, "Aa", weight = 1f) { shifted = !shifted; relabel() }
            paintShiftKey()
            addKey(controls, "Space", weight = 1.8f) {
                buffer.append(' '); notice = null; paintReadout(); refreshSuggestions()
            }
            // An add-on address or a debrid token is long enough that pecking it one key at a time is a
            // punishment, and the value is usually already on the device clipboard. Offer it as one key.
            addKey(controls, "Paste", weight = 1.3f) { paste() }
            addKey(controls, "Delete", weight = 1.4f) {
                if (buffer.isNotEmpty()) {
                    buffer.deleteCharAt(buffer.length - 1); notice = null; paintReadout(); refreshSuggestions()
                }
            }
            addKey(controls, "Done", weight = 1.4f, accent = true) { commit() }
            addKey(controls, "Cancel", weight = 1.2f) { dismiss() }
            keyboard.addView(controls, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = fp(16f) })

            if (bottomSheet) {
                val body = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
                // The keyboard takes whatever width is left after the fixed completion column.
                body.addView(keyboard, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                body.addView(buildSuggestColumn(), LinearLayout.LayoutParams(
                    fp(suggestColumnW), ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { marginStart = fp(20f) })
                card.addView(body, LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ))
            }

            root.addView(card, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                // The completion sheet anchors to the bottom of the screen — a bottom sheet — and
                // leaves the top of the screen to the page it searches; a plain prompt stays centred.
                gravity = if (bottomSheet) Gravity.BOTTOM else Gravity.CENTER
                marginStart = fp(90f); marginEnd = fp(90f)
            })

            (activity.window.decorView as ViewGroup).addView(
                root, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            // Take focus on the layout pass rather than on a guessed delay. A fixed 120 ms is a race
            // on a cold device — the sheet is not measured yet, so the request lands on nothing and
            // the remote stays outside the keypad — and idle weight on a warm one. Asking for the
            // pass itself puts the ring on a key that already has a real box on screen.
            root.viewTreeObserver.addOnGlobalLayoutListener(object : ViewTreeObserver.OnGlobalLayoutListener {
                override fun onGlobalLayout() {
                    root.viewTreeObserver.removeOnGlobalLayoutListener(this)
                    if (!activity.isFinishing && !activity.isDestroyed) firstKey?.requestFocus()
                }
            })
            // Open on a value already typed — a saved query re-opened for editing — and offer its
            // completions right away, instead of waiting for the first keypress.
            if (bottomSheet && buffer.isNotBlank()) refreshSuggestions()
        }

        private fun labelFor(c: Char): String =
            if (shifted && c.isLetter()) c.uppercaseChar().toString() else c.toString()

        /**
         * One key cell.
         *
         * A glyph cell is the pack's own key face — [keyCellPx] wide by [keyRowPx] tall, drawn at the
         * pack's glyph size — so a pack that ships small keys ships small keys here too. A word cell
         * ("Space", "Paste", "Delete") keeps its stretchy width and takes the packed key height,
         * because a labelled control cannot be folded into a glyph square without cutting its word.
         * Every letter cell is remembered so a shift press can relabel it.
         */
        private fun addKey(
            row: LinearLayout,
            label: String,
            weight: Float = 1f,
            cell: Boolean = false,
            accent: Boolean = false,
            action: () -> Unit,
        ): Button {
            val b = Button(activity).apply {
                text = label
                isAllCaps = false
                minWidth = 0
                minimumWidth = 0
                setTextColor(if (accent) theme.onBrand else theme.ink)
                background = Views.rounded(
                    if (accent) theme.brand else theme.surface2,
                    theme.radius("button", 8f), theme.px(1f), theme.line)
                if (cell) {
                    gravity = Gravity.CENTER
                    setTextSize(TypedValue.COMPLEX_UNIT_PX, keyGlyphPx.toFloat())
                } else {
                    setPadding(fp(6f), 0, fp(6f), 0)
                    setTextSize(TypedValue.COMPLEX_UNIT_PX, keyWordPx.toFloat())
                }
                // Single glyphs must not be widened by Android's default button letter spacing.
                letterSpacing = 0f
            }
            Focus.attach(b, b, app, theme.radius("button", 8f), scale = false, elevate = false, onClick = action)
            val lp = if (cell) {
                LinearLayout.LayoutParams(keyCellPx, keyRowPx)
            } else {
                LinearLayout.LayoutParams(0, keyRowPx, weight)
            }
            lp.marginStart = fp(3f); lp.marginEnd = fp(3f)
            row.addView(b, lp)
            root.keys += b
            if (label.length == 1 && label[0].isLetter()) letterKeys += b to label[0]
            if (firstKey == null) firstKey = b
            return b
        }

        /** Typing keeps the shift state one keystroke deep, exactly like a phone keyboard. */
        private fun type(c: Char) {
            buffer.append(if (shifted && c.isLetter()) c.uppercaseChar() else c)
            if (shifted) { shifted = false; relabel() }
            notice = null
            paintReadout()
            refreshSuggestions()
        }

        private fun relabel() {
            letterKeys.forEach { (b, c) -> b.text = labelFor(c) }
            paintShiftKey()
        }

        /**
         * The shift key wears the brand face while it is armed. One keystroke of shift is invisible
         * until a letter lands, so the armed state is drawn on the key itself — the affordance every
         * phone keyboard gives its shift, and the only reliable answer on a screen nobody can warn
         * before a capital arrives.
         */
        private fun paintShiftKey() {
            val b = shiftKey ?: return
            b.setTextColor(if (shifted) theme.onBrand else theme.ink)
            b.background = Views.rounded(
                if (shifted) theme.brand else theme.surface2,
                theme.radius("button", 8f), theme.px(1f), theme.line)
        }

        /** The note outranks the value while it stands: "Clipboard is empty" is the useful answer. */
        private fun render(): String =
            notice ?: if (buffer.isEmpty()) "—" else buffer.toString()

        /** Every change to what the field shows goes through here, so the paint never trails the value. */
        private fun paintReadout() { readout.text = render() }

        private fun commit() {
            val value = buffer.toString()
            dismiss()
            onResult(value)
        }

        /**
         * Paste the clipboard into the value being typed. Android lets only the focused app read the
         * clip, and this sheet is mounted by the focused activity, so the read is allowed here.
         */
        private fun paste() {
            val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? android.content.ClipboardManager
            val clip = cm?.primaryClip
            if (clip == null || clip.itemCount == 0) {
                // Say so on the readout through the same paint path every keystroke takes. Writing the
                // field directly leaves it showing the last typed value until the next character.
                notice = "Clipboard is empty"
                paintReadout()
                return
            }
            // A copied URL rarely arrives alone — it comes with a newline or a trailing space.
            val text = clip.getItemAt(0).coerceToText(activity).toString().trim()
            if (text.isEmpty()) return
            buffer.append(text)
            notice = null
            paintReadout()
            refreshSuggestions()
        }

        /** The completion column: a quiet heading standing over the names the hub offers. */
        private fun buildSuggestColumn(): LinearLayout {
            val column = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            suggestHeaderView = Views.text(app, "li", 22f * fit, theme.ink2, "Suggestions")
            column.addView(suggestHeaderView!!, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = fp(10f) })
            suggestColumn = column
            return column
        }

        /**
         * Completions lag the fingers by one short pause: a burst of keys costs one question to the
         * hub, and an answer that lands after the value has moved on is dropped by generation. An
         * empty value clears the column and asks nothing.
         */
        private fun refreshSuggestions() {
            val loader = suggestLoader ?: return
            suggestPoll?.let { suggestHandler.removeCallbacks(it) }
            val value = buffer.toString().trim()
            if (value.isEmpty()) {
                suggestGen++
                paintSuggestions(emptyList())
                return
            }
            val mine = ++suggestGen
            val poll = Runnable {
                suggestPoll = null
                loader(value) { hits -> if (mine == suggestGen) paintSuggestions(hits) }
            }
            suggestPoll = poll
            suggestHandler.postDelayed(poll, 140L)
        }

        /**
         * Draws the offered names beside the keys. The heading stands over an empty column only while
         * names are coming; with none, it hides and the keyboard keeps the sheet to itself. Rows join
         * the sheet's focusable population, so the D-pad walks them with the keys.
         */
        private fun paintSuggestions(hits: List<Suggestion>) {
            val column = suggestColumn ?: return
            column.removeViews(1, column.childCount - 1)
            suggestHeaderView?.visibility = if (hits.isEmpty()) View.GONE else View.VISIBLE
            for (hit in hits.take(suggestionRowsMax)) {
                val name = hit.name.trim()
                if (name.isEmpty()) continue
                val b = Button(activity).apply {
                    text = name
                    isAllCaps = false
                    minWidth = 0
                    minimumWidth = 0
                    setTextColor(theme.ink)
                    background = Views.rounded(theme.surface2, theme.radius("button", 8f), theme.px(1f), theme.line)
                    setPadding(fp(12f), 0, fp(12f), 0)
                    setTextSize(TypedValue.COMPLEX_UNIT_PX, keyWordPx.toFloat())
                    isSingleLine = true
                    ellipsize = TextUtils.TruncateAt.END
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, fp(76f)
                    ).apply { topMargin = fp(6f) }
                }
                Focus.attach(b, b, app, theme.radius("button", 8f), scale = false, elevate = false,
                    onClick = { pick(hit) })
                column.addView(b)
                root.keys += b
            }
            // A repaint while the ring stood on a removed name would drop it; put the ring back on
            // the first key rather than leaving the sheet unfocused.
            if (root.keys.none { it.isFocused }) firstKey?.requestFocus()
        }

        /** Choosing a name is the typed value: the buffer takes it whole, and the sheet answers it. */
        private fun pick(hit: Suggestion) {
            buffer.setLength(0)
            buffer.append(hit.name)
            notice = null
            paintReadout()
            dismiss()
            onResult(hit.name)
        }

        private fun dismiss() {
            suggestPoll?.let { suggestHandler.removeCallbacks(it) }
            suggestPoll = null
            suggestGen++
            (root.parent as? ViewGroup)?.removeView(root)
        }
    }

    /**
     * Swallows BACK so the remote leaves the keypad, not the screen that opened it.
     *
     * BACK is answered on the press, not on the release. A release-only handler lets the DOWN fall
     * through to the screen behind the sheet, where a save button or an EditText can finish the
     * activity out from under the keypad — the sheet vanishes with its host already gone. The
     * directional keys are trapped for the same reason: the sheet is modal, and the platform's focus
     * search will happily hand the ring to a tile on the dimmed page behind it. When it does, the ring
     * is wrapped back to this sheet's own edge instead of being allowed to leave.
     */
    private class KeypadRoot(context: Context, private val onBack: () -> Unit) : FrameLayout(context) {

        /** Every key in the sheet, in build order — the sheet's whole focusable population. */
        val keys = ArrayList<View>()

        override fun dispatchKeyEvent(event: KeyEvent): Boolean {
            val down = event.action == KeyEvent.ACTION_DOWN
            if (event.keyCode == KeyEvent.KEYCODE_BACK) {
                if (down) onBack()
                return true
            }
            if (!down) return super.dispatchKeyEvent(event)
            val dir = directionOf(event.keyCode)
            if (dir != 0) {
                val current = keys.firstOrNull { it.isFocused }
                val target = current?.focusSearch(dir)
                if (target != null && keys.contains(target)) {
                    target.requestFocus()
                    return true
                }
                wrapEdge(current, dir)?.requestFocus()
                return true
            }
            return super.dispatchKeyEvent(event)
        }

        private fun directionOf(code: Int): Int = when (code) {
            KeyEvent.KEYCODE_DPAD_UP -> View.FOCUS_UP
            KeyEvent.KEYCODE_DPAD_DOWN -> View.FOCUS_DOWN
            KeyEvent.KEYCODE_DPAD_LEFT -> View.FOCUS_LEFT
            KeyEvent.KEYCODE_DPAD_RIGHT -> View.FOCUS_RIGHT
            else -> 0
        }

        /**
         * This sheet's own edge in the pressed direction: LEFT/RIGHT wrap along the pressed row and
         * UP/DOWN wrap along the pressed column. Wrapping rather than stopping is deliberate — a
         * keypad that refuses to move at its edge reads as a dead remote.
         */
        private fun wrapEdge(from: View?, dir: Int): View? {
            if (keys.isEmpty()) return null
            val horizontal = dir == View.FOCUS_LEFT || dir == View.FOCUS_RIGHT
            val backward = dir == View.FOCUS_LEFT || dir == View.FOCUS_UP
            val pool = if (from == null) keys
            else keys.filter { inBand(it, from, horizontal) }
            if (pool.isEmpty()) return keys.first()
            return if (backward) pool.minByOrNull { if (horizontal) it.left else it.top }!!
            else pool.maxByOrNull { if (horizontal) it.right else it.bottom }!!
        }

        /** Whether [key] shares the row ([horizontal]) or the column of [from]. */
        private fun inBand(key: View, from: View, horizontal: Boolean): Boolean {
            val slack = maxOf(if (horizontal) key.height else key.width,
                if (horizontal) from.height else from.width) / 2
            val cy = (key.top + key.bottom) / 2f
            val fy = (from.top + from.bottom) / 2f
            val cx = (key.left + key.right) / 2f
            val fx = (from.left + from.right) / 2f
            val delta = if (horizontal) abs(cy - fy) else abs(cx - fx)
            return delta <= slack
        }
    }
}
