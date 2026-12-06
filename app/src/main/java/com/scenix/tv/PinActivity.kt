package com.scenix.tv

import android.animation.ObjectAnimator
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Screens
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Views

/**
 * A remote-first PIN keypad. The code is checked by the hub; this screen only collects it.
 *
 * Screen pass 2026-11-03 (splash → profile → PIN → home): the gate stands on the pack's wall with
 * its keypad and dots on one frost plate — the same liquid-glass material as the Home chrome, a real
 * lens that bends the wall behind it (LiquidGlassKit) rather than a wash that only claims to. Input
 * has
 * motion: the dots pop on every digit, a wrong PIN shakes the whole plate, keys dip under the
 * press, and the plate rises into the gate rather than snapping in.
 */
class PinActivity : Activity() {

    private lateinit var app: AppContext
    private lateinit var profileId: String
    private lateinit var dots: TextView
    private lateinit var hint: TextView
    private lateinit var keys: LinearLayout
    private lateinit var panel: View
    private var pin = StringBuilder()
    private var busy = false
    /** The pack's PIN length: the gate checks the code the moment the last digit lands. */
    private var pinLength = 4
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        app = (application as ScenixApp).ctx
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        val name = intent?.getStringExtra(EXTRA_NAME).orEmpty()
        if (profileId.isBlank()) { finish(); return }

        val theme = app.theme
        // The pack owns the PIN's shape (the same `pin` block the web pad reads). `length` decides
        // when the gate submits itself; `keysPerRow` keeps the pad's rows in the pack's grid.
        pinLength = theme.token("pin", "length", 4.0).toInt().coerceIn(1, 8)
        val keysPerRow = theme.token("pin", "keysPerRow", 3.0).toInt().coerceIn(2, 4)
        val frame = FrameLayout(this).apply {
            setBackgroundColor(theme.bg)
            Screens.wall(app)?.let { background = it }
        }
        val plateR = theme.radius("hero", 26f)
        val glass = theme.homeLayout.hero == com.scenix.tv.core.HomeLayoutSpec.Hero.GLASS_CARDS
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            // The gate wears the pack's deep glass — the nav pill's own ink at plate weight — so
            // its white type carries full contrast and the rim reads as one edge, not a smudge
            // (the 59% wash over the frost sample had muddy two-tone edges on the light wall).
            // The lens pack paints this away; a pack without the lens wears it as the plate.
            background = Views.rounded(
                theme.color(if (glass) "gatePlate" else "glassSurface",
                    if (glass) "rgba(8,16,28,0.88)" else "rgba(8,10,14,0.59)"),
                plateR, theme.px(1.5f), theme.color("glassRim", "rgba(255,255,255,0.38)"))
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(v: View, o: android.graphics.Outline) {
                    o.setRoundRect(0, 0, v.width, v.height, plateR.toFloat())
                }
            }
            elevation = theme.space("plateElevation", 16f) / 2f
            setPadding(theme.px(56f), theme.px(40f), theme.px(56f), theme.px(36f))
        }
        panel = root

        root.addView(Views.text(app, "h1", 44f,
            if (theme.homeLayout.hero == com.scenix.tv.core.HomeLayoutSpec.Hero.GLASS_CARDS)
                theme.color("inkOnWall", "#FFFFFF") else theme.ink,
            "Enter your PIN", bold = true, gravity = Gravity.CENTER))
        if (name.isNotBlank()) {
            root.addView(Views.text(app, "sub", 24f, theme.ink2, name, gravity = Gravity.CENTER),
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = theme.px(8f)
                })
        }
        dots = Views.text(app, "h1", 36f,
            if (theme.homeLayout.hero == com.scenix.tv.core.HomeLayoutSpec.Hero.GLASS_CARDS)
                theme.color("inkOnWall", "#FFFFFF") else theme.ink, emptyDots(), bold = true, gravity = Gravity.CENTER)
        root.addView(dots, LinearLayout.LayoutParams(theme.px(560f), theme.px(90f)).apply {
            topMargin = theme.px(20f)
        })
        hint = Views.text(app, "meta", 20f, theme.ink3, entryHint(), gravity = Gravity.CENTER)
        root.addView(hint, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(42f)))

        keys = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL }
        // The keys ride a dark translucent plate; on the glass pack their ink must be light —
        // the pack's regular ink is near-black and vanished into the key fill.
        val keyInk = if (theme.homeLayout.hero == com.scenix.tv.core.HomeLayoutSpec.Hero.GLASS_CARDS)
            theme.color("inkOnWall", "#FFFFFF") else theme.ink
        val pad = (1..9).map { it.toString() } + listOf("CLEAR", "0", "OK")
        for (labels in pad.chunked(keysPerRow)) {
            val line = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER }
            for (label in labels) {
                val b = Views.text(app, "li", if (label.length > 1) 18f else 28f,
                    app.theme.colorOr("keyInk", app.theme.ink), label, bold = true, gravity = Gravity.CENTER)
                b.setPadding(app.theme.px(8f), 0, app.theme.px(8f), 0)
                // The keypad keys are solid plates with a control halo — the pack's chip language.
                // A translucent grey key on a yellow page read as mud, and the corner-bracket focus
                // was nearly invisible (owner round 8).
                val keyRadius = app.theme.radius("key", 12f)
                if (glass) {
                    // Glass keycaps: a light translucent fill with a hairline rim stands clearly on
                    // the deep plate — the legacy opaque grey squares read as dead plastic. OK is
                    // lit like the pack's active chip so the pad has one obvious destination.
                    b.background = Views.rounded(
                        theme.color(if (label == "OK") "chipFillActive" else "keyGlass",
                            "rgba(255,255,255,0.10)"),
                        keyRadius, theme.px(1f), theme.color("glassRim", "rgba(255,255,255,0.38)"))
                } else {
                    b.background = Views.rounded(app.theme.colorOr("keyBg", app.theme.surface2), keyRadius)
                }
                b.isFocusable = true
                b.isClickable = true
                b.setOnClickListener { press(label) }
                Focus.attach(b, b, app, keyRadius, scale = false, elevate = false,
                    glowInset = app.theme.focusGlowInsetSm, control = true)
                line.addView(b, LinearLayout.LayoutParams(app.theme.px(150f), app.theme.px(74f)).apply {
                    marginStart = app.theme.px(8f); marginEnd = app.theme.px(8f)
                })
            }
            keys.addView(line, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, app.theme.px(80f)))
        }
        root.addView(keys, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = theme.px(8f)
        })
        // The gate is one sheet of the pack's glass: the wall behind it bends along the plate's rim
        // instead of showing a flat wash with a hairline on it. The pad's keys keep their own fills —
        // twelve lenses on a 2 GB panel buy nothing a small control can show with a rim.
        val gate = if (glass) LiquidGlassKit.lens(this, app, plateR).apply {
            root.background = null
            elevation = root.elevation
            root.elevation = 0f
            addView(root)
        } else root
        frame.addView(gate, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER
        ))
        setContentView(frame)
        Motion.enter(theme, frame, listOf(gate))
        show()
        val firstRow = keys.getChildAt(0) as? ViewGroup
        (firstRow?.getChildAt(0) ?: keys)?.requestFocus()
    }

    private fun press(label: String) {
        if (busy) return
        when (label) {
            "CLEAR" -> { pin.setLength(0); show() }
            "OK" -> submit()
            else -> if (label.length == 1) {
                // The household rule is four to eight digits, but an older hub may hold a shorter
                // number — one profile was left with a single digit and could never be opened again
                // when the gate stopped at four. Accept up to eight and let the pack's length decide
                // when the gate submits itself; OK still opens a shorter legacy number.
                if (pin.length < 8) {
                    pin.append(label)
                    show()
                    popDots()
                    // The last digit is the enter key: the gate checks the code the moment it is
                    // complete. `submit` claims `busy` synchronously before the hub is asked, so a
                    // fast fifth keystroke or a stray OK cannot ask twice.
                    if (pin.length == pinLength) submit()
                }
            }
        }
    }

    /** The dots pop with every digit: the gate acknowledges the remote before the hub ever does. */
    private fun popDots() {
        if (!app.theme.motionEnabled) return
        dots.animate().cancel()
        dots.scaleX = 1f; dots.scaleY = 1f
        dots.animate().scaleX(1.18f).scaleY(1.18f).setDuration(90).withEndAction {
            dots.animate().scaleX(1f).scaleY(1f).setDuration(140).start()
        }.start()
    }

    /** A wrong PIN shakes the whole plate side to side — unmistakable without a sound. */
    private fun shakePanel() {
        if (!app.theme.motionEnabled) return
        val px = app.theme.px(16f).toFloat()
        ObjectAnimator.ofFloat(panel, View.TRANSLATION_X, 0f, -px, px * 0.75f, -px * 0.5f, px * 0.25f, 0f)
            .setDuration(420L).start()
    }

    private fun show() {
        // Filled dots use the same heavy bullet as the Settings pads: a 10-foot glance reads "●" as
        // filled where the light "•" was easy to mistake for a speck on the glass.
        val slots = maxOf(pinLength, pin.length).coerceIn(1, 8)
        dots.text = (0 until slots).joinToString(" ") { if (it < pin.length) "●" else "○" }
        hint.text = when {
            pin.isEmpty() -> entryHint()
            pin.length < pinLength -> "Press OK to confirm" // a shorter number stored by an older client
            else -> "Checking…"
        }
        hint.setTextColor(app.theme.ink3)
    }

    private fun emptyDots(): String =
        (0 until pinLength.coerceIn(1, 8)).joinToString(" ") { "○" }

    private fun entryHint(): String =
        "Enter $pinLength ${if (pinLength == 1) "digit" else "digits"} · it enters itself"

    private fun submit() {
        // One to eight: the household rule is four to eight, and a stored shorter number (written by
        // an older client) still has to open its profile so it can be replaced with a valid one.
        if (pin.isEmpty() || pin.length > 8 || busy) return
        busy = true
        hint.text = "Checking…"
        hint.setTextColor(app.theme.ink2)
        val entered = pin.toString()
        api.unlock(profileId, entered) { ok, error ->
            if (isFinishing || isDestroyed) return@unlock
            busy = false
            if (ok) {
                setResult(RESULT_OK, Intent().putExtra(EXTRA_PROFILE, profileId))
                finish()
            } else {
                // A household PIN is 4–8 digits, but the gate only knows the pack's four. Clearing a
                // four-digit attempt would leave a five-to-eight digit profile permanently locked out,
                // so a wrong automatic check keeps the digits: the owner can add the rest and press
                // OK, while a plain four-digit mistake starts over with CLEAR.
                val keep = entered.length == pinLength && pinLength < 8
                if (!keep) pin.setLength(0)
                show()
                shakePanel()
                hint.text = if (keep) "Wrong PIN — add the rest, or CLEAR" else failureMessage(error)
                hint.setTextColor(app.theme.color("warn", "#F2C33A"))
                keepKeypadFocus()
            }
        }
    }

    /** A refusal is said plainly; a rate-limit or an unreachable hub keeps its own words. */
    private fun failureMessage(error: String?): String {
        val text = error?.trim().orEmpty()
        val wrong = text.isEmpty() || text.contains("wrong pin", true) ||
            text.contains("not right", true) || text.contains("403")
        return if (wrong) "Wrong PIN, try again" else text
    }

    /** After a refusal the D-pad must still be on the pad, ready for the next number. */
    private fun keepKeypadFocus() {
        val focused = currentFocus
        if (focused != null && isInside(keys, focused)) return
        val firstRow = keys.getChildAt(0) as? ViewGroup
        (firstRow?.getChildAt(0) ?: keys).requestFocus()
    }

    private fun isInside(parent: View, child: View?): Boolean {
        var node: View? = child
        while (node != null) {
            if (node === parent) return true
            node = node.parent as? View
        }
        return false
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (busy) return true
        when (keyCode) {
            in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> {
                press((keyCode - KeyEvent.KEYCODE_0).toString())
                return true
            }
            KeyEvent.KEYCODE_DEL -> { if (pin.isNotEmpty()) { pin.deleteCharAt(pin.length - 1); show() }; return true }
            // Digits may repeat — a held key typing is what a keypad is for. Submitting may not: a held OK
            // would ask the hub to check the PIN several times over.
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                if (event.repeatCount == 0) submit()
                return true
            }
            KeyEvent.KEYCODE_BACK -> { finish(); return true }
            // DPAD keys let the remote walk between keypad keys — do not swallow them.
            KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN,
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> return false
        }
        // The gate swallows every other key (MENU, search, etc.) so a stray remote press can
        // never punch through to the page behind it or trip a global search shortcut.
        return true
    }

    companion object {
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_NAME = "name"
    }
}
