package com.scenix.tv.core

import android.app.Activity
import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import com.scenix.tv.R

/**
 * The host overlay menu on the left edge.
 *
 * It is a real component, not a drawing: BrowseActivity and the design-system Studio both mount
 * this view and get the same rows, focus pill, scrim and close-onto-the-tile behaviour. The host
 * supplies the destinations (Games and Live TV are omitted when their add-ons are absent) and the
 * routes; the rail owns the interaction.
 */
class LeftRail(
    private val activity: Activity,
    private val app: AppContext,
    entries: List<Entry>,
) : FrameLayout(activity) {

    /** One destination row. [route] is the section id the rail should stand on when it opens. */
    data class Entry(
        val label: String,
        val iconRes: Int,
        val route: String,
        val run: () -> Unit,
    )

    /**
     * One destination in the app's one destination law: its label, its glyph, the route the host
     * resolves, and the optional add-on it waits for. Every navigation surface draws from this list —
     * BrowseActivity's rail, ShelfActivity's zone panel, and the two TopNav bars present the same set
     * in the same order — so a pack can never ship a thinner menu than another pack by accident.
     * A door with a [gate] is missing only because the household never installed that add-on, never
     * because of the theme it happens to wear.
     */
    data class Door(val label: String, val iconRes: Int, val route: String, val gate: String? = null)

    private val theme = app.theme
    private val width = theme.px(340f)
    private val scrim: View
    private val panel: LinearLayout
    private val entryColumn: LinearLayout
    private val rows = ArrayList<View>()
    private var returnFocus: View? = null
    /** The section this rail was opened over, so a late caps answer can put focus back on its row. */
    private var openedSection: String? = null

    var isOpen: Boolean = false
        private set

    init {
        setBackgroundColor(Color.TRANSPARENT)
        isClickable = false
        isFocusable = false

        scrim = View(activity).apply {
            setBackgroundColor(Color.argb(170, 0, 0, 0))
            visibility = View.GONE
            isClickable = true
            setOnClickListener { close() }
        }
        addView(scrim, LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))

        panel = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.argb(245, 9, 10, 14))
            setPadding(theme.px(24f), theme.px(26f), theme.px(18f), theme.px(24f))
            visibility = View.GONE
            translationX = -width.toFloat()
            elevation = theme.px(18f).toFloat()
        }
        panel.addView(
            Views.text(app, "li", 20f, theme.ink2, "SCENIX", bold = true).apply {
                letterSpacing = 0.18f
            },
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                leftMargin = theme.px(16f)
                bottomMargin = theme.px(18f)
            },
        )
        entryColumn = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        panel.addView(ScrollView(activity).apply {
            isFocusable = false
            isVerticalScrollBarEnabled = false
            addView(entryColumn)
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        addView(panel, LayoutParams(width, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.START))
        setEntries(entries)
    }

    /**
     * Replace the destination rows in place. The hub answers which optional add-ons a household
     * installed only after the page was painted, and on a warming hub that answer can still change;
     * recreating the activity over it reloaded the screen under the viewer's thumb. The caption stays
     * at index 0 — only the rows below it are replaceable — and an open door keeps the row the remote
     * was standing on.
     */
    fun setEntries(entries: List<Entry>) {
        val heldRoute = rows.firstOrNull { it.isFocused }?.tag
        entryColumn.removeAllViews()
        rows.clear()
        for (entry in entries) {
            val row = railRow(entry)
            rows += row
            entryColumn.addView(row, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, theme.px(66f)
            ).apply { bottomMargin = theme.px(4f) })
        }
        if (isOpen) {
            val target = rows.firstOrNull { it.tag == heldRoute } ?: targetFor(openedSection.orEmpty())
            target?.requestFocus()
        }
    }

    /** The row a rail opened over [section] should hand focus to. */
    private fun wantedRowLabel(section: String): String = when (section) {
        "movies" -> "Movies"
        "series" -> "Series"
        "youtube" -> "ScenixTube"
        "games" -> "Games"
        "live" -> "Live TV"
        else -> "Home"
    }

    private fun targetFor(section: String): View? = rows.firstOrNull { it.tag == section }
        ?: rows.firstOrNull { it.contentDescription == wantedRowLabel(section) } ?: rows.firstOrNull()

    fun open(section: String) {
        if (isOpen) return
        isOpen = true
        openedSection = section
        returnFocus = activity.currentFocus
        scrim.visibility = View.VISIBLE
        panel.visibility = View.VISIBLE
        panel.animate().translationX(0f).setDuration(180L).start()
        val target = targetFor(section)
        target?.post {
            if (isOpen && !activity.isFinishing && !activity.isDestroyed) target.requestFocus()
        }
    }

    fun close() {
        if (!isOpen) return
        isOpen = false
        openedSection = null
        scrim.visibility = View.GONE
        panel.animate().translationX(-width.toFloat()).setDuration(160L).withEndAction {
            if (!isOpen) panel.visibility = View.GONE
        }.start()
        returnFocus?.takeIf { it.isAttachedToWindow }?.requestFocus()
        returnFocus = null
    }

    fun move(delta: Int) {
        if (rows.isEmpty()) return
        val at = rows.indexOfFirst { it.isFocused }
        val next = if (at < 0) 0 else (at + delta).coerceIn(0, rows.lastIndex)
        rows.getOrNull(next)?.requestFocus()
    }

    /**
     * While the door is open the D-pad belongs to the door. Without this, LEFT/RIGHT ran Android's
     * default focus search THROUGH the scrim onto the dimmed tiles behind — the page changed under
     * a half-looked-at menu and the rail was left stranded. UP/DOWN walk the destinations and hold
     * at the ends; LEFT holds at the screen edge; RIGHT exits through the same door it came in,
     * handing focus back to the tile the viewer stood on. OK still activates the row itself.
     */
    override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
        if (isOpen && event.action == android.view.KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                android.view.KeyEvent.KEYCODE_DPAD_UP -> { move(-1); return true }
                android.view.KeyEvent.KEYCODE_DPAD_DOWN -> { move(1); return true }
                android.view.KeyEvent.KEYCODE_DPAD_LEFT -> return true
                android.view.KeyEvent.KEYCODE_DPAD_RIGHT -> { close(); return true }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    fun focusedRow(): View? = rows.firstOrNull { it.isFocused }

    private fun railRow(entry: Entry): View {
        val radius = theme.px(12f)
        val idleInk = theme.color("railInk", "#F4F8FC")
        val idleIcon = theme.color("railInk2", "#B9C6D2")
        val focusInk = theme.color("railFocusInk", "#0A0F14")
        val row = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(16f), 0, theme.px(16f), 0)
            isFocusable = true
            isClickable = true
            contentDescription = entry.label
            tag = entry.route
            background = Views.rounded(Color.TRANSPARENT, radius)
        }
        val icon = ImageView(activity).apply {
            setImageResource(entry.iconRes)
            setColorFilter(idleIcon)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
        }
        row.addView(icon, LinearLayout.LayoutParams(theme.px(24f), theme.px(24f)))
        val text = Views.text(app, "li", 23f, idleInk, entry.label, bold = true)
        text.setPadding(theme.px(18f), 0, 0, 0)
        row.addView(text, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))
        Focus.attach(row, row, app, radius, scale = false, elevate = false,
            // Choosing a destination closes the rail first: leaving it up would cover the page the
            // viewer just asked for, and coming back from another activity would still show it.
            onClick = { close(); entry.run() },
            onFocus = { focused ->
                row.background = if (focused) Views.rounded(Color.WHITE, radius)
                else Views.rounded(Color.TRANSPARENT, radius)
                text.setTextColor(if (focused) focusInk else idleInk)
                icon.setColorFilter(if (focused) focusInk else idleIcon)
            })
        return row
    }

    companion object {
        /** The gates a door can wait on: an optional add-on this household may not have installed. */
        const val GATE_GAMES = "games"
        const val GATE_LIVE = "live"
        const val GATE_GALLERY = "gallery"

        /**
         * The destination law, in the order the remote walks it. BrowseActivity's rail and
         * ShelfActivity's zone panel both draw this list through [doors], and TopNav's two bars carry
         * the same nine stops in this same order in whatever grammar their pack chose. Change it here
         * and every surface changes with it; that is the point — the owner asked why one theme's menu
         * was fuller than another's, and a hand-copied list per screen is how that drifted.
         */
        val DOORS = listOf(
            Door("Switch profile", R.drawable.ic_rail_profile, "profile"),
            Door("Search", R.drawable.ic_nav_search, "search"),
            Door("Home", R.drawable.ic_rail_home, "home"),
            Door("Movies", R.drawable.ic_rail_movies, "movies"),
            Door("Series", R.drawable.ic_rail_series, "series"),
            // YouTube is built in, so no gate: it is the app's own ad-free browse/search section,
            // not a door into somebody's add-on.
            Door("ScenixTube", R.drawable.ic_rail_youtube, "youtube"),
            Door("Games", R.drawable.ic_rail_games, "games", GATE_GAMES),
            Door("Live TV", R.drawable.ic_rail_live, "live", GATE_LIVE),
            Door("Gallery", R.drawable.ic_rail_gallery, "gallery", GATE_GALLERY),
            Door("Settings", R.drawable.ic_nav_settings, "settings"),
        )

        /** The doors this household can actually use — an add-on nobody installed gets no dead row. */
        fun doors(showsGames: Boolean, showsLive: Boolean, showsGallery: Boolean = false): List<Door> = DOORS.filter { door ->
            when (door.gate) {
                GATE_GAMES -> showsGames
                GATE_LIVE -> showsLive
                GATE_GALLERY -> showsGallery
                else -> true
            }
        }
    }
}
