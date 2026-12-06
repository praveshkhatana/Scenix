package com.scenix.tv.sdk

import com.scenix.tv.core.Theme
import java.util.Locale

internal object ThemeDetail {
    data class Layout(val console: Boolean, val split: Boolean, val kids: Boolean, val glass: Boolean)

    private val presentation get() = ThemeScreenContract.detail.presentation
    val primaryActions: List<String> by lazy {
        val actions = presentation.getJSONArray("primaryActions")
        (0 until actions.length()).map { actions.getString(it) }
    }

    fun layout(theme: Theme): Layout {
        val home = theme.homeLayout
        val hero = home.hero.name.lowercase(Locale.US).replace('_', '-')
        val kids = home.family.name.lowercase(Locale.US) == presentation.getString("splitFamily")
        return Layout(
            console = hero == presentation.getString("consoleHero") && !kids,
            split = kids || theme.detailStyle == "split",
            kids = kids,
            glass = hero == presentation.getString("glassHero"),
        )
    }
}
