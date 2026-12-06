package com.scenix.tv.core

import android.graphics.Color
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.ceil
import kotlin.math.roundToInt

/** Shared art and caption geometry for ScenixTube shelf, console and grid cards. */
internal object TubeCardLayout {
    fun scaledSize(width: Double, aspect: Double, canvasScale: Float, widthLimit: Int): Pair<Int, Int> {
        val target = (width * canvasScale).roundToInt().coerceIn(1, widthLimit.coerceAtLeast(1))
        return target to (target * aspect).roundToInt().coerceAtLeast(1)
    }

    fun columns(width: Int, tileWidth: Int, gap: Int): Int =
        (width / (tileWidth + gap).coerceAtLeast(1)).coerceAtLeast(1)

    fun byline(value: String): String = value.substringBefore(" · ").trim()

    fun captionHeight(theme: Theme): Int = maxOf(
        theme.space("tubeCaptionBlock", 0f),
        ceil(1.25 * (2 * theme.type("caption", 19f) + theme.type("meta", 14f))).toInt() + theme.px(14f),
    )

    fun caption(card: FrameLayout, app: AppContext, artHeight: Int): Pair<TextView, TextView> {
        val theme = app.theme
        val title = Views.text(app, "caption", 19f, theme.colorOr("captionInk", theme.ink),
            "", bold = true, maxLines = 2)
        val subtitle = Views.text(app, "meta", 14f, theme.colorOr("captionSub", theme.ink2), "")
        val copy = LinearLayout(card.context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.px(4f), theme.px(7f), theme.px(4f), theme.px(4f))
            addView(title, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            addView(subtitle, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(3f)
            })
        }
        card.addView(copy, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, captionHeight(theme)).apply {
            gravity = Gravity.TOP
            topMargin = artHeight
        })
        return title to subtitle
    }

    fun duration(app: AppContext): TextView = Views.text(app, "meta", 13f, Color.WHITE, "", bold = true).apply {
        val theme = app.theme
        setPadding(theme.px(6f), theme.px(2f), theme.px(6f), theme.px(2f))
        background = Views.rounded(Color.argb(195, 8, 8, 8), theme.px(5f))
    }

    fun durationPosition(theme: Theme, captionHeight: Int, inset: Int = 0) = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.END,
    ).apply {
        marginEnd = theme.px(8f) + inset
        bottomMargin = captionHeight + theme.px(8f) + inset
    }
}
