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
            if (numericPin) filters = arrayOf(InputFilter.LengthFilter(8))
            imeOptions = EditorInfo.IME_ACTION_DONE
            setBackgroundColor(app.theme.surface2)
            setPadding(app.theme.px(18f), app.theme.px(14f), app.theme.px(18f), app.theme.px(14f))
            setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, app.theme.px(26f).toFloat())
            isFocusable = true
            isFocusableInTouchMode = true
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

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val save = button("Save") { save() }
        val cancel = button("Cancel") { finish() }
        row.addView(save, LinearLayout.LayoutParams(app.theme.px(150f), app.theme.px(56f)))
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
        field.postDelayed({
            field.requestFocus()
            val imm = getSystemService(INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager
            imm.showSoftInput(field, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT)
        }, 120)
    }

    private fun button(label: String, action: () -> Unit): TextView {
        val b = Views.text(app, "li", 22f, app.theme.ink, label, bold = true, gravity = Gravity.CENTER)
        b.background = Views.rounded(app.theme.surface2, app.theme.px(9f))
        b.isFocusable = true
        b.isClickable = true
        b.setOnClickListener { action() }
        Focus.attach(b, b, app, app.theme.px(9f), scale = false, elevate = false)
        return b
    }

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
    }
}
