package com.scenix.tv.core

import android.graphics.Color

/**
 * The console library's own ink and ground.
 *
 * A theme pack owns the browser's wall, but a console library is a separate room: the reference's
 * grammar — black stage, white type, one electric blue — has to hold even when the household has
 * chosen a light pack for everything else. Only scale, spacing and motion are inherited from the
 * pack; these values are the game mode's surface identity.
 *
 * They are nevertheless tokens, not scattered literals: [adopt] lets the installed pack restate any of
 * them through `console*` keys, and a pack that names none keeps exactly the identity above. Screens
 * therefore never reprint a hex of their own for this room — Detail used to carry a copy of the stage
 * ground and drifted a shade away from every other console surface.
 */
object Console {
    private var bgColor = Color.parseColor("#07090D")
    private var stageColor = Color.parseColor("#0B0D11")
    private var surfaceColor = Color.parseColor("#151A22")
    private var inkColor = Color.parseColor("#F3F6FA")
    private var ink2Color = Color.parseColor("#C2CBD6")
    private var ink3Color = Color.parseColor("#8A94A2")
    private var lineStrongColor = Color.parseColor("#DDE4EC")
    private var brandColor = Color.parseColor("#2E7DFF")

    val bg get() = bgColor
    val stage get() = stageColor
    val surface get() = surfaceColor
    val ink get() = inkColor
    val ink2 get() = ink2Color
    val ink3 get() = ink3Color
    val line = Color.argb(56, 255, 255, 255)
    val lineStrong get() = lineStrongColor
    val brand get() = brandColor

    /**
     * Restates the room from the pack the viewer chose. Called once per [AppContext], which is the one
     * place a theme meets a screen; a key the pack does not name keeps the value above, so adopting is
     * additive and cannot darken or lighten the console by accident.
     */
    fun adopt(theme: Theme) {
        bgColor = theme.colorOr("consoleBg", bgColor)
        stageColor = theme.colorOr("consoleStage", stageColor)
        surfaceColor = theme.colorOr("consoleSurface", surfaceColor)
        inkColor = theme.colorOr("consoleInk", inkColor)
        ink2Color = theme.colorOr("consoleInk2", ink2Color)
        ink3Color = theme.colorOr("consoleInk3", ink3Color)
        lineStrongColor = theme.colorOr("consoleLineStrong", lineStrongColor)
        brandColor = theme.colorOr("consoleBrand", brandColor)
    }
}
