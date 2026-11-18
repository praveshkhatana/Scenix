package com.scenix.tv.core

import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView

/**
 * An on-screen keyboard the remote can actually drive.
 *
 * Android TV's stock IME is not dependable on every set — this Sony BRAVIA frequently raises no
 * keyboard at all for an EditText, which left hub settings fields unreadable and untypeable. A grid
 * of real focusable buttons needs no IME: the D-pad moves the same focus the rest of the app moves,
 * and OK types. It deliberately borrows the app's own focus language instead of a system dialog's.
 */
object TvKeypad {

    fun prompt(activity: Activity, app: AppContext, title: String, initial: String, onResult: (String) -> Unit) {
        Sheet(activity, app, title, initial, onResult).show()
    }

    /** The overlay owns its own lifecycle, so no host screen has to change anything but the call. */
    private class Sheet(
        private val activity: Activity,
        private val app: AppContext,
        private val title: String,
        start: String,
        private val onResult: (String) -> Unit,
    ) {
        private val theme = app.theme
        private val buffer = StringBuilder(start)
        private var shifted = false
        private lateinit var root: KeypadRoot
        private lateinit var readout: TextView
        private val letterKeys = ArrayList<Pair<Button, Char>>()
        private var firstKey: View? = null

        fun show() {
            root = KeypadRoot(activity) { dismiss() }
            // Translucent version of the pack's own background, so context stays visible underneath.
            root.setBackgroundColor(Color.argb(236, Color.red(theme.bg), Color.green(theme.bg), Color.blue(theme.bg)))

            val card = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                background = Views.rounded(theme.surface, theme.radius("button", 12f), theme.px(1f), theme.line)
                setPadding(theme.px(28f), theme.px(22f), theme.px(28f), theme.px(24f))
            }
            card.addView(Views.text(app, "h3", 26f, theme.ink, title.ifBlank { "Type" }, bold = true))

            readout = Views.text(app, "li", 30f, theme.ink, render(), maxLines = 1)
            readout.background = Views.rounded(theme.surface2, theme.radius("button", 8f), theme.px(1f), theme.line)
            readout.setPadding(theme.px(18f), theme.px(14f), theme.px(18f), theme.px(14f))
            card.addView(readout, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(14f); bottomMargin = theme.px(18f) })

            // Weighted rows: the sheet scales with the screen instead of hard-coding a TV canvas.
            // The last row is not decoration — a hub address (`http://192.168.0.24:8788`) and an access
            // token are both untypeable without dot, colon, slash and dash.
            for (spec in listOf("1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm", ".:/_-?,@#=")) {
                val row = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
                spec.forEach { c -> addKey(row, labelFor(c), weight = 1f) { type(c) } }
                card.addView(row, LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = theme.px(6f) })
            }

            val controls = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
            addKey(controls, "Aa", weight = 1f) { shifted = !shifted; relabel() }
            addKey(controls, "Space", weight = 1.8f) { buffer.append(' '); paintReadout() }
            // An add-on address or a debrid token is long enough that pecking it one key at a time is a
            // punishment, and the value is usually already on the device clipboard. Offer it as one key.
            addKey(controls, "Paste", weight = 1.3f) { paste() }
            addKey(controls, "Delete", weight = 1.4f) {
                if (buffer.isNotEmpty()) buffer.deleteCharAt(buffer.length - 1); paintReadout()
            }
            addKey(controls, "Done", weight = 1.4f, accent = true) { commit() }
            addKey(controls, "Cancel", weight = 1.2f) { dismiss() }
            card.addView(controls, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(16f) })

            root.addView(card, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.CENTER; marginStart = theme.px(90f); marginEnd = theme.px(90f) })

            (activity.window.decorView as ViewGroup).addView(
                root, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            // First key takes focus once measured, so the remote is already inside the keypad.
            root.postDelayed({ firstKey?.requestFocus() }, 120L)
        }

        private fun labelFor(c: Char): String =
            if (shifted && c.isLetter()) c.uppercaseChar().toString() else c.toString()

        /** One key cell. Every letter cell is remembered so a shift press can relabel it. */
        private fun addKey(row: LinearLayout, label: String, weight: Float, accent: Boolean = false, action: () -> Unit) {
            val b = Button(activity).apply {
                text = label
                isAllCaps = false
                minWidth = 0
                minimumWidth = 0
                setTextColor(if (accent) theme.onBrand else theme.ink)
                background = Views.rounded(
                    if (accent) theme.brand else theme.surface2,
                    theme.radius("button", 8f), theme.px(1f), theme.line)
                setPadding(0, theme.px(9f), 0, theme.px(9f))
                // Single glyphs must not be widened by Android's default button letter spacing.
                letterSpacing = 0f
            }
            Focus.attach(b, b, app, theme.radius("button", 8f), scale = false, elevate = false, onClick = action)
            row.addView(b, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, weight).apply {
                leftMargin = theme.px(3f); rightMargin = theme.px(3f)
            })
            if (label.length == 1 && label[0].isLetter()) letterKeys += b to label[0]
            if (firstKey == null) firstKey = b
        }

        /** Typing keeps the shift state one keystroke deep, exactly like a phone keyboard. */
        private fun type(c: Char) {
            buffer.append(if (shifted && c.isLetter()) c.uppercaseChar() else c)
            if (shifted) { shifted = false; relabel() }
            paintReadout()
        }

        private fun relabel() {
            letterKeys.forEach { (b, c) -> b.text = labelFor(c) }
        }

        private fun render(): String = if (buffer.isEmpty()) "—" else buffer.toString()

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
                readout.text = "Clipboard is empty"
                return
            }
            // A copied URL rarely arrives alone — it comes with a newline or a trailing space.
            val text = clip.getItemAt(0).coerceToText(activity).toString().trim()
            if (text.isEmpty()) return
            buffer.append(text)
            paintReadout()
        }

        private fun dismiss() {
            (root.parent as? ViewGroup)?.removeView(root)
        }
    }

    /** Swallows BACK so the remote leaves the keypad, not the screen that opened it. */
    private class KeypadRoot(context: Context, private val onBack: () -> Unit) : FrameLayout(context) {
        override fun dispatchKeyEvent(event: KeyEvent): Boolean {
            if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
                onBack(); return true
            }
            return super.dispatchKeyEvent(event)
        }
    }
}
