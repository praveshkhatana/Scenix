package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Screens
import com.scenix.tv.core.Focus
import com.scenix.tv.core.TvKeypad
import com.scenix.tv.core.Views

/**
 * One native text field, for the few settings that are genuinely text: an add-on or source-pack URL,
 * a Debrid token, a playlist address. It is deliberately a separate screen rather than a dialog so
 * the D-pad can walk its keys and Back always means cancel.
 *
 * The typing itself belongs to [TvKeypad], the shared remote keypad. This class of set raises no soft
 * keyboard for a focused EditText at all, which left this field readable but impossible to fill. The
 * field stays a real EditText as the display of what has been entered: only the phantom IME is switched
 * off, so a hardware keyboard (a desktop, an ADB session) can still type straight into it, ENTER and
 * space included.
 */
class TextEntryActivity : Activity() {

    private lateinit var app: AppContext
    private lateinit var field: EditText

    /** The accept control. Focus lands back here whenever the keypad sheet closes. */
    private lateinit var accept: TextView

    private var promptTitle = "Enter a value"

    /** The PIN variant keeps its digits-only contract even though the keypad grid can type anything. */
    private var numericPin = false

    /** One sheet at a time: a stray OK must not stack a second keypad over the first. */
    private var keypadOpen = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        app = (application as ScenixApp).ctx
        val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty()
        val value = intent?.getStringExtra(EXTRA_VALUE).orEmpty()
        val hint = intent?.getStringExtra(EXTRA_HINT).orEmpty()
        val plainText = intent?.getBooleanExtra(EXTRA_PLAIN_TEXT, false) == true
        numericPin = intent?.getBooleanExtra(EXTRA_NUMERIC_PIN, false) == true
        promptTitle = title.ifBlank { promptTitle }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val wall = Screens.wall(app)
            if (wall != null) background = wall else setBackgroundColor(app.theme.bg)
            setPadding(app.theme.gutter, app.theme.px(42f), app.theme.gutter, app.theme.px(34f))
        }
        root.addView(Views.text(app, "li", 30f, app.theme.ink, promptTitle, bold = true))
        if (hint.isNotBlank()) {
            root.addView(Views.text(app, "meta", 18f, app.theme.ink3, hint, maxLines = 2),
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = app.theme.px(6f)
                })
        }

        field = EditText(this).apply {
            setText(value)
            setSelection(text.length)
            setHintTextColor(app.theme.ink3)
            setTextColor(app.theme.ink)
            setHint(hint)
            setSingleLine(true)
            inputType = when {
                // The same entry surface is also a small, reusable recovery prompt for a household
                // Settings PIN. Keep it numeric, masked and capped at the server contract's maximum;
                // callers still decide whether a shorter entry is meaningful before sending it.
                numericPin -> InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
                plainText -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PERSON_NAME
                // A person's name needs spaces; a URL or token wants the URI keyboard. The rest of
                // the settings keep the URI default they were written against.
                else -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            }
            if (numericPin) filters = arrayOf(InputFilter.LengthFilter(MAX_PIN_DIGITS))
            imeOptions = EditorInfo.IME_ACTION_DONE
            // Every value asked for here is one line, so the single-line keypad covers the whole screen.
            // A caller that ever wants multi-line prose would have to keep the IME path for that call —
            // the grid has no Enter key to make a line break.
            setBackgroundColor(app.theme.surface2)
            setPadding(app.theme.px(18f), app.theme.px(14f), app.theme.px(18f), app.theme.px(14f))
            setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, app.theme.px(26f).toFloat())
            isFocusable = true
            isFocusableInTouchMode = true
            // Do not beg for a soft keyboard that never arrives; the keypad is asked for instead. The
            // field stays editable, which is what keeps a real keyboard working on this same view.
            showSoftInputOnFocus = false
            isClickable = true
            setOnClickListener { openKeypad() }
            setOnKeyListener { _, code, event ->
                // Only OK on the field opens the keypad. ENTER is left to the editor action below so a
                // hardware keyboard can still commit, and SPACE is left as a character so names typed
                // from a desk can contain a space.
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0 &&
                    code == KeyEvent.KEYCODE_DPAD_CENTER) {
                    openKeypad(); true
                } else false
            }
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_DONE) {
                    save()
                    true
                } else false
            }
        }
        root.addView(field, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(72f)).apply {
            topMargin = app.theme.px(20f)
        })
        // Say what pressing the field does. Without this line the only way to know the value can be
        // changed on this set is to try it.
        root.addView(Views.text(app, "meta", 17f, app.theme.ink3, "OK opens the on-screen keypad"),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = app.theme.px(8f)
            })

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        // Edit sits first because it is the way anyone actually gets text into the field; Save and Cancel
        // keep their old places in the walk order so a viewer who already knows the screen is unaffected.
        val edit = button("Edit") { openKeypad() }
        accept = button("Save") { save() }
        val cancel = button("Cancel") { finish() }
        row.addView(edit, LinearLayout.LayoutParams(app.theme.px(150f), app.theme.px(56f)))
        row.addView(accept, LinearLayout.LayoutParams(app.theme.px(150f), app.theme.px(56f)).apply {
            marginStart = app.theme.px(14f)
        })
        row.addView(cancel, LinearLayout.LayoutParams(app.theme.px(150f), app.theme.px(56f)).apply {
            marginStart = app.theme.px(14f)
        })
        root.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = app.theme.px(22f)
        })

        root.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
        setContentView(root)
        Motion.enter(app.theme, root)
        field.requestFocus()
        // This used to be "grab focus and beg the IME to appear", and on this set the IME never did.
        // Open the keypad over the screen instead, one layout pass later, so the remote starts inside
        // the grid exactly as it does on every other value entry in the app. Cancelling the sheet leaves
        // focus on Save; pressing the field again reopens the keypad with what is already there.
        field.postDelayed({ if (!isFinishing && !keypadOpen) openKeypad() }, 120L)
    }

    /**
     * Type this field's value on the shared D-pad keypad, seeded with what it already holds.
     *
     * The sheet is mounted on the window's decor view, outside this screen's own view tree, so closing
     * it — Done, Cancel or BACK alike — leaves the window holding no focused view and the next remote
     * press can land anywhere. Adopting the sheet while it is mounted lets the screen put focus back on
     * Save the moment it goes away.
     */
    private fun openKeypad() {
        if (keypadOpen || isFinishing) return
        val decor = window.decorView as ViewGroup
        val sheetsBelow = decor.childCount
        keypadOpen = true
        TvKeypad.prompt(this, app, promptTitle, field.text?.toString().orEmpty()) { typed -> writeBack(typed) }
        // prompt() adds its sheet synchronously, so the newest decor child is that sheet.
        val sheet = if (decor.childCount > sheetsBelow) decor.getChildAt(sheetsBelow) else null
        if (sheet == null) {
            // A keypad that never mounted must not wedge the screen shut.
            keypadOpen = false
            accept.requestFocus()
            return
        }
        sheet.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {}
            override fun onViewDetachedFromWindow(v: View) {
                v.removeOnAttachStateChangeListener(this)
                keypadOpen = false
                // Posted on this screen's own view — the departing sheet would never run a post of its
                // own — so the typed value is already back in the field before focus moves.
                accept.post {
                    if (isFinishing) return@post
                    // A control that opted out of touch focus refuses the request while the window is in
                    // touch mode; the field never does. Either way the remote is left holding something.
                    if (!accept.requestFocus()) field.requestFocus()
                }
            }
        })
    }

    /** Put what the keypad returned into the field. [save] still trims and commits, as it always did. */
    private fun writeBack(typed: String) {
        // The grid offers letters and symbols; a PIN field never accepted them. Keep the old contract —
        // digits only, capped at the length the household-PIN callers validate against — rather than
        // trusting whatever came off the keypad.
        val cleaned = if (numericPin) typed.filter { it.isDigit() }.take(MAX_PIN_DIGITS) else typed
        field.setText(cleaned)
        field.setSelection(field.text?.length ?: 0)
    }

    private fun button(label: String, action: () -> Unit): TextView {
        val b = Views.text(app, "li", 22f, app.theme.ink, label, bold = true, gravity = Gravity.CENTER)
        b.background = Views.rounded(buttonFill(), app.theme.px(9f))
        b.isFocusable = true
        b.isClickable = true
        b.setOnClickListener { action() }
        Focus.attach(b, b, app, app.theme.px(9f), scale = false, elevate = false)
        return b
    }

    /**
     * The plate a button is drawn on.
     *
     * `listFill` is the surface grade this app already uses for anything that has to sit apart from
     * the page — the list-row fill — so a button takes it wherever the pack names one. Where the pack
     * does not, the old `surface2` over `bg` measured a 1.04 contrast: the button lay on the page and
     * was invisible on it. The fallback therefore pushes the pack's own wall far enough from itself to
     * read as a control, which keeps every shipped pack — including the two that publish no
     * `listFill` — showing a button rather than a rumour of one.
     */
    private fun buttonFill(): Int = app.theme.colorOr("listFill", apart(app.theme.bg))

    /** [against] pushed toward the far end of the palette until it separates from itself. */
    private fun apart(against: Int): Int {
        val toward = if (lightness(against) < 0.5) Color.WHITE else Color.BLACK
        val amount = 0.22f
        return Color.argb(
            Color.alpha(against),
            Math.round(Color.red(against) + (Color.red(toward) - Color.red(against)) * amount),
            Math.round(Color.green(against) + (Color.green(toward) - Color.green(against)) * amount),
            Math.round(Color.blue(against) + (Color.blue(toward) - Color.blue(against)) * amount),
        )
    }

    /** Relative lightness of an opaque colour: 0.0 black, 1.0 white. */
    private fun lightness(color: Int): Double =
        (0.2126 * Color.red(color) + 0.7152 * Color.green(color) + 0.0722 * Color.blue(color)) / 255.0

    private fun save() {
        val text = field.text?.toString().orEmpty().trim()
        setResult(RESULT_OK, Intent().putExtra(EXTRA_RESULT, text))
        finish()
    }

    companion object {
        const val EXTRA_TITLE = "title"
        const val EXTRA_VALUE = "value"
        const val EXTRA_HINT = "hint"
        const val EXTRA_PLAIN_TEXT = "plain_text"
        const val EXTRA_NUMERIC_PIN = "numeric_pin"
        const val EXTRA_RESULT = "text"

        /** The household Settings PIN ceiling; one number for the field's filter and for the keypad. */
        private const val MAX_PIN_DIGITS = 8
    }
}
