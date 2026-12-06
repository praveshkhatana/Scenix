package com.scenix.tv.sdk

import android.view.Gravity
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.TextView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Views

/** Native renderer for the Theme SDK action. Android owns D-pad focus and activation. */
object ThemeButton {
    fun primary(app: AppContext, label: String, glass: Boolean = false, state: String = "default",
        press: () -> Unit): TextView {
        require(state in ThemeButtonContract.states)
        val theme = app.theme
        val radius = theme.radius("button", 6f)
        val enabled = state !in setOf("disabled", "loading")
        val view = Views.text(app, "button", 23f,
            if (glass) theme.color("ink1", "#FFFFFF") else theme.onBrand,
            label, bold = true, gravity = Gravity.CENTER)
        view.setPadding(theme.px(38f), theme.px(16f), theme.px(38f), theme.px(16f))
        view.background = if (glass) Views.rounded(theme.color("chipFillActive", "rgba(255,255,255,0.16)"),
            radius, theme.px(1f), theme.color("glassRim", "rgba(255,255,255,0.30)"))
        else Views.rounded(theme.brand, radius)
        view.accessibilityDelegate = object : View.AccessibilityDelegate() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                if (ThemeButtonContract.role == "button") info.className = Button::class.java.name
            }
        }
        view.isEnabled = enabled
        view.isFocusable = enabled
        if (enabled && "press" in ThemeButtonContract.events) {
            view.setOnClickListener { press() }
            Focus.attach(view, view, app, radius, scale = false, elevate = false)
        }
        return view
    }
}
