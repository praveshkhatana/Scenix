package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.dash.DashMediaSource
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.MergingMediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Views
import com.scenix.tv.core.YtCard
import com.scenix.tv.core.YtNext
import com.scenix.tv.core.YtStream
import com.scenix.tv.core.YouTubeTubePlugin
import com.scenix.tv.core.TvKeypad

/**
 * YouTube/Tube inside the Scenix TV app — SmartTube-style ad-free YouTube.
 *
 * The screen opens onto CONTENT: a D-pad grid of real YouTube cards for a category, with search as
 * a secondary action. Cards are pulled keyless from Innertube by [YouTubeTubePlugin] (search/browse,
 * no account, no Google services), and a card press resolves stream URLs off the UI thread before
 * Media3 opens them here — not in an external YouTube app.
 *
 * A link still works: launched with [EXTRA_URL] (a watch/youtu.be/shorts URL or a bare 11-char ID)
 * it goes straight to the same resolver and plays, which is what the rails and detail pages use.
 *
 * Inside this screen the viewer is in YouTube, so the navigation feels like YouTube: a slide-out menu
 * of the sections this screen can answer, category tabs, and an up-next run under the player that rolls
 * over when a video ends. Scenix keeps exactly ONE door here — the first row of that menu, the Scenix
 * mark labelled "Scenix Home" — plus BACK, which peels off one layer at a time: player, then menu, then
 * this whole screen. Nothing from Scenix's own rails is mixed into the YouTube grid; one app, one voice
 * per screen, and one obvious way out.
 */
@OptIn(UnstableApi::class)
class YouTubeActivity : Activity() {

    private var player: ExoPlayer? = null
    private lateinit var app: AppContext
    private val tube by lazy { YouTubeTubePlugin(applicationContext) }

    /** Which half of this screen is on top; BACK from the player returns to the grid, not out. */
    private var mode = MODE_BROWSE

    /**
     * The copies YouTube offered for what is on screen, best first, and which one is loaded now.
     * When Media3 fails on one, the listener moves to the next instead of ending the video.
     */
    private var playQueue: List<YtStream> = emptyList()
    // The video currently in the player, so a total failure can still be handed to another YouTube app.
    private var playingId: String = ""
    private var playIdx = 0
    private var playerView: PlayerView? = null
    private var playLabel: TextView? = null

    private var category = "trending"
    private var cards: List<YtCard> = emptyList()
    private var query = ""
    /** The honest one-line state under the heading, kept so a screen rebuild can repeat it. */
    private var lastNote = ""

    /** Stale-response guards: the newest feed/search/play request is the only one allowed to paint. */
    private var feedGen = 0
    private var playGen = 0
    private var resolving = false

    // Browse-screen views, rebuilt whenever the screen is (re)shown.
    private var feedBox: LinearLayout? = null
    private var statusLine: TextView? = null
    private val chipFor = LinkedHashMap<String, View>()
    private var tileW = 0
    private var tileGap = 0
    private var artH = 0

    // ---- YouTube mode's own menu -----------------------------------------------------------------
    /**
     * The slide-out menu of YouTube mode. It lives INSIDE this screen — a layer over the grid rather
     * than another Activity — because the way back to Scenix has to cost nothing: finishing this
     * activity reveals the Scenix home that is already alive underneath it, instead of building a
     * second one.
     */
    private var guideScrim: View? = null
    private var guidePanel: LinearLayout? = null
    private val guideRows = ArrayList<View>()
    private var guideOpen = false
    /** Where the thumb stood before the menu opened, so closing hands it straight back. */
    private var guideReturn: View? = null

    // ---- what comes next -------------------------------------------------------------------------
    /** Views of the player screen's up-next band; rebuilt whenever the player screen is built. */
    private var nextRow: LinearLayout? = null
    private var nextNote: TextView? = null
    /** Tile width of that band, so the band's height and its cards are always the same arithmetic. */
    private var nextTileW = 0
    /** The up-next run for whatever is in the player now; empty until YouTube answers. */
    private var upNext: List<YtCard> = emptyList()
    /** The video YouTube's own answer would roll into, when its payload named one. */
    private var autoplayId = ""
    /** Armed while a video is playing and unfinished — the only state where an ending may chain. */
    private var autoplayArmed = false
    /** Stale guards for the up-next work, the same job [feedGen] does for the grid. */
    private var nextGen = 0
    private var resolvingNext = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = (application as ScenixApp).ctx
        val raw = intent?.getStringExtra(EXTRA_URL).orEmpty()
        if (raw.isBlank()) showBrowse() else playLink(raw, intent?.getStringExtra(EXTRA_TITLE).orEmpty())
    }

    // ---- the content grid ----------------------------------------------------------------------

    /** The default state: heading, categories, search, and a grid of YouTube cards. */
    private fun showBrowse() {
        mode = MODE_BROWSE
        releasePlayer()
        // The player screen's views are about to be replaced; drop them so a later card builds fresh.
        playerView = null
        playLabel = null
        playQueue = emptyList()
        playIdx = 0
        // The up-next band belongs to the player screen, so its views go with it — along with any
        // answer still on the road for the video that just stopped.
        nextRow = null
        nextNote = null
        upNext = emptyList()
        autoplayId = ""
        autoplayArmed = false
        resolvingNext = false
        nextGen++
        val theme = app.theme

        // Tile geometry comes from the active pack so this grid matches every other rail; a 16:9
        // poster because YouTube thumbnails are 16:9, not the tall posters the film rails use.
        tileW = theme.px(theme.packInt("ytTileWidth", 400).toFloat())
        tileGap = theme.px(theme.packInt("ytTileGap", 24).toFloat())
        artH = tileW * 9 / 16

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(theme.bg)
            setPadding(theme.gutter, theme.px(34f), theme.gutter, 0)
            isFocusable = false
        }

        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        // The door to the menu sits top-left, where a viewer already looks for it in YouTube.
        head.addView(actionChip("Menu") { openGuide() }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = theme.px(26f) })
        head.addView(Views.text(app, "h2", 38f, theme.ink, "YouTube", bold = true))
        head.addView(actionChip("Search") { askSearch() }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginStart = theme.px(26f) })
        if (cards.isNotEmpty() && query.isNotBlank()) {
            head.addView(actionChip("Clear search") { loadFeed(category) }, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = theme.px(16f) })
        }
        root.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        statusLine = Views.text(app, "liMeta", 20f, theme.ink2,
            lastNote.ifBlank {
                if (query.isNotBlank()) "Search: $query"
                else "Ad-free, no account. Menu holds YouTube's sections; BACK returns to Scenix."
            },
            maxLines = 1)
        root.addView(statusLine!!, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(10f) })

        val chips = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        chipFor.clear()
        for (cat in tube.feedCategories()) addCategoryChip(chips, cat)
        val chipScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            addView(chips, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        root.addView(chipScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(20f) })

        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        feedBox = box
        val scroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            clipToPadding = false
            addView(box, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        root.addView(scroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        // This screen's own views are about to be replaced, so any menu that was open went with them.
        guideOpen = false
        guideScrim = null
        guidePanel = null
        guideReturn = null

        // The grid and the menu are siblings in one frame: the menu slides OVER the grid, so closing it
        // leaves the exact row of cards the viewer was looking at rather than rebuilding the page.
        val frame = FrameLayout(this).apply { setBackgroundColor(theme.bg) }
        frame.addView(root, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        frame.addView(buildGuide(), FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(frame)

        if (cards.isEmpty()) loadFeed(category) else renderFeed()
        showBackHintOnce()
    }

    // ---- YouTube mode's menu ---------------------------------------------------------------------

    /**
     * The menu of YouTube mode, in the shape YouTube's TV app uses: one left column of rows, opened over
     * the page, closed by BACK or by choosing a row.
     *
     * Two rules the rest of this file obeys:
     *  - It lists ONLY the sections [YouTubeTubePlugin] can actually answer here — search and the
     *    category feeds. There is no Home, Subscriptions or History row, because keyless `/browse`
     *    answers HTTP 400 for every one of those ids and a row that opens an empty shelf teaches the
     *    viewer that this app is broken.
     *  - Its FIRST row is the only way back to Scenix: the mark, labelled "Scenix Home". One door,
     *    always in the same place, above everything YouTube-specific. It finishes this activity, which
     *    reveals the BrowseActivity still alive underneath (both are `singleTop`), so the home page the
     *    viewer left is exactly as they left it — no rebuild, no second hub query, no reload loop.
     */
    private fun buildGuide(): FrameLayout {
        val theme = app.theme
        val width = theme.px(340f)

        val scrim = View(this).apply {
            setBackgroundColor(Color.argb(170, 0, 0, 0))
            visibility = View.GONE
            isClickable = true
            setOnClickListener { closeGuide() }
        }
        guideScrim = scrim

        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.argb(245, 9, 10, 14))
            setPadding(theme.px(24f), theme.px(26f), theme.px(18f), theme.px(24f))
            visibility = View.GONE
            translationX = -width.toFloat()
            elevation = theme.px(18f).toFloat()
        }
        panel.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(Views.text(app, "li", 20f, theme.ink2, "YOUTUBE", bold = true).apply {
                letterSpacing = 0.18f
            }, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = theme.px(20f) })

        guideRows.clear()
        panel.addView(guideRow("Scenix Home", R.drawable.brand_mark, brand = true) { leaveToScenix() },
            rowParams())
        panel.addView(guideRow("Search", R.drawable.ic_nav_search) { askSearch() }, rowParams())
        for (cat in tube.feedCategories()) {
            panel.addView(guideRow(labelFor(cat), iconFor(cat)) { loadFeed(cat) }, rowParams())
        }
        guidePanel = panel

        val frame = FrameLayout(this).apply {
            clipChildren = false
            clipToPadding = false
        }
        frame.addView(scrim, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        frame.addView(panel, FrameLayout.LayoutParams(width, ViewGroup.LayoutParams.MATCH_PARENT))
        return frame
    }

    private fun rowParams(): LinearLayout.LayoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(66f)
    ).apply { bottomMargin = app.theme.px(4f) }

    /** One menu row: mark or icon on the left, label beside it, the shared halo when focused. */
    private fun guideRow(label: String, iconRes: Int, brand: Boolean = false, onPress: () -> Unit): View {
        val theme = app.theme
        val radius = theme.px(12f)
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(16f), 0, theme.px(16f), 0)
            isFocusable = true
            isClickable = true
            contentDescription = label
            background = Views.rounded(Color.TRANSPARENT, radius)
        }
        val icon = ImageView(this).apply {
            setImageResource(iconRes)
            // The Scenix mark is the one thing in here that is not YouTube's, so it keeps its own
            // colour instead of being washed to the row's ink like every other icon.
            setColorFilter(if (brand) theme.brand else theme.ink2,
                android.graphics.PorterDuff.Mode.SRC_IN)
            scaleType = ImageView.ScaleType.FIT_CENTER
        }
        row.addView(icon, LinearLayout.LayoutParams(
            if (brand) theme.px(34f) else theme.px(24f),
            if (brand) theme.px(34f) else theme.px(24f)))
        row.addView(Views.text(app, "li", 23f, if (brand) theme.brand else theme.ink, label, bold = true),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = theme.px(18f) })
        guideRows += row
        Focus.attach(row, row, app, radius, scale = false, elevate = false,
            onClick = { chooseGuide(onPress) },
            onFocus = { focused ->
                if (focused) {
                    row.background = Views.rounded(Color.WHITE, radius)
                } else {
                    paintGuideRows()
                }
                for (i in 0 until row.childCount) {
                    val c = row.getChildAt(i)
                    if (c is ImageView) c.setColorFilter(
                        if (focused) Color.BLACK else if (brand) theme.brand else theme.ink2,
                        android.graphics.PorterDuff.Mode.SRC_IN)
                    if (c is TextView) c.setTextColor(
                        if (focused) Color.BLACK else if (brand) theme.brand else theme.ink)
                }
            },
            // While the menu is up the arrows belong to the menu. LEFT must not run Android's default
            // focus search THROUGH the scrim onto the dimmed cards behind it — that strands a half-open
            // door over a page the viewer stopped looking at — and the column holds at its ends. RIGHT
            // walks back out through the same door the menu came in by.
            arrow = { code ->
                when (code) {
                    KeyEvent.KEYCODE_DPAD_RIGHT -> { closeGuide(); true }
                    KeyEvent.KEYCODE_DPAD_LEFT -> true
                    KeyEvent.KEYCODE_DPAD_UP -> guideRows.firstOrNull() === row
                    KeyEvent.KEYCODE_DPAD_DOWN -> guideRows.lastOrNull() === row
                    else -> false
                }
            })
        return row
    }

    /** Icons for the sections this screen can answer, from the set the home page already ships. */
    private fun iconFor(cat: String): Int = when (cat.lowercase()) {
        "trending" -> R.drawable.ic_chip_trend
        "music" -> R.drawable.ic_chip_play
        "gaming" -> R.drawable.ic_rail_games
        "news" -> R.drawable.ic_chip_globe
        "live" -> R.drawable.ic_rail_live
        "sports" -> R.drawable.ic_chip_star
        else -> R.drawable.ic_chevron_right
    }

    /** A row was chosen: the menu goes away first, then its action runs. */
    private fun chooseGuide(press: () -> Unit) {
        closeGuide()
        press()
    }

    /**
     * Mark which section this screen is actually showing: that row wears a plate, the way YouTube's
     * guide marks the page you are on. Repainted on every opening because the category can change from
     * the chips without this menu being rebuilt.
     */
    private fun paintGuideRows() {
        val theme = app.theme
        val radius = theme.px(12f)
        val wanted = if (query.isNotBlank()) "Search" else labelFor(category)
        for (row in guideRows) {
            if (row.isFocused) continue
            row.background = Views.rounded(
                if (row.contentDescription == wanted) theme.surface2 else Color.TRANSPARENT,
                radius, theme.px(1f), if (row.contentDescription == wanted) theme.line else Color.TRANSPARENT
            )
        }
    }

    private fun openGuide() {
        val panel = guidePanel ?: return
        if (guideOpen) return
        guideOpen = true
        guideReturn = currentFocus
        paintGuideRows()
        guideScrim?.visibility = View.VISIBLE
        panel.visibility = View.VISIBLE
        panel.animate().translationX(0f).setDuration(180L).start()
        // The door opens on its first row — the way out — so a lost viewer finds it without hunting.
        guideRows.firstOrNull()?.post {
            if (guideOpen && !isFinishing && !isDestroyed) guideRows.firstOrNull()?.requestFocus()
        }
    }

    private fun closeGuide() {
        val panel = guidePanel ?: return
        if (!guideOpen) return
        guideOpen = false
        guideScrim?.visibility = View.GONE
        val width = panel.width.takeIf { it > 0 } ?: app.theme.px(340f)
        panel.animate().translationX(-width.toFloat()).setDuration(160L).withEndAction {
            if (!guideOpen) panel.visibility = View.GONE
        }.start()
        guideReturn?.takeIf { it.isAttachedToWindow }?.requestFocus()
        guideReturn = null
    }

    /**
     * The one door out of YouTube mode. `finish()` is the whole trick: BrowseActivity launched this
     * screen and is still alive underneath it, so going home means uncovering it, never rebuilding it.
     */
    private fun leaveToScenix() {
        autoplayArmed = false
        releasePlayer()
        finish()
    }

    /**
     * Once per install, on first entry: a chip that says how to get out. It fades by itself, and the
     * flag lives in Scenix's own preference file so the lesson is taught once and clearing app data
     * re-teaches it — the same file [com.scenix.tv.core.Prefs] uses, written here directly because
     * that helper has no key for this screen yet.
     */
    private fun showBackHintOnce() {
        val theme = app.theme
        val sp = getSharedPreferences(PREFS_FILE, MODE_PRIVATE)
        if (sp.getBoolean(PREF_YT_HINT, false)) return
        sp.edit().putBoolean(PREF_YT_HINT, true).apply()

        val hint = Views.text(app, "badge", 17f, Color.WHITE, "BACK returns to Scenix",
            bold = true, gravity = Gravity.CENTER).apply {
            setPadding(theme.px(24f), theme.px(13f), theme.px(24f), theme.px(13f))
            background = Views.rounded(Color.argb(225, 8, 9, 12), theme.px(999f),
                theme.px(1f), Color.argb(140, 255, 255, 255))
            setShadowLayer(theme.px(6f).toFloat(), 0f, 0f, Color.BLACK)
            // A label the remote should never stop on: it says something, it does nothing.
            isFocusable = false
            isClickable = false
        }
        (window.decorView as? ViewGroup)?.let { decor ->
            if (decor is FrameLayout) {
                decor.addView(hint, FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply {
                    gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                    bottomMargin = theme.px(48f)
                })
            }
        }
        if (theme.motionEnabled) {
            hint.animate().alpha(0f).setStartDelay(4_000L).setDuration(700L)
                .withEndAction { hint.visibility = View.GONE }.start()
        } else {
            hint.postDelayed({ hint.visibility = View.GONE }, 4_000L)
        }
    }

    /** A category tab: it swaps the feed in place, which is what makes this feel like a channel. */
    private fun addCategoryChip(parent: LinearLayout, cat: String) {
        val theme = app.theme
        val chip = Views.text(app, "badge", 15f, theme.ink2, labelFor(cat), bold = true,
            gravity = Gravity.CENTER).apply {
            setPadding(theme.px(22f), theme.px(11f), theme.px(22f), theme.px(11f))
        }
        parent.addView(chip, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = theme.px(14f) })
        chipFor[cat] = chip
        Focus.attach(chip, chip, app, theme.px(999f), scale = false, elevate = false, control = true,
            onClick = { loadFeed(cat) })
        paintChip(chip, cat == category)
    }

    private fun actionChip(label: String, onPress: () -> Unit): View {
        val theme = app.theme
        val chip = Views.text(app, "badge", 15f, app.theme.brand, label, bold = true,
            gravity = Gravity.CENTER).apply {
            setPadding(theme.px(22f), theme.px(11f), theme.px(22f), theme.px(11f))
        }
        Focus.attach(chip, chip, app, theme.px(999f), scale = false, elevate = false, control = true,
            onClick = onPress)
        return chip
    }

    private fun paintChip(chip: View, active: Boolean) {
        val theme = app.theme
        chip.background = Views.rounded(
            if (active) theme.surface2 else Color.TRANSPARENT,
            theme.px(999f), theme.px(1f), if (active) theme.brand else theme.line
        )
    }

    private fun labelFor(cat: String): String = when (cat.lowercase()) {
        // Not "Trending". Keyless `/browse FEtrending` is answered HTTP 400 by every client, with and
        // without consent cookies, and the `feed/trending` web page ships an empty `richGridRenderer`
        // shell — 16 KB of a 979 KB page, zero video ids. So this section can only ever be what the
        // next line admits it is: a search. Calling it "Trending" promises a chart the app cannot fetch.
        "trending" -> "Popular searches"
        "music" -> "Music"
        "gaming" -> "Gaming"
        "news" -> "News"
        "live" -> "Live"
        "sports" -> "Sports"
        else -> cat.replaceFirstChar { it.uppercase() }
    }

    /**
     * The one honest line under the heading: where these cards actually came from.
     *
     * YouTube answers keyless `/browse` for a channel id but not for any `FE*` section id, so most
     * sections here are searches. [YouTubeTubePlugin] reports which one it used in `via`; this turns
     * that into a sentence instead of letting the label imply curation that never happened.
     */
    private fun feedSourceNote(label: String, via: String): String = when {
        via.startsWith("browse · ") -> "$label — YouTube's own list for this"
        via.startsWith("search · ") -> "$label — YouTube search for “${via.removePrefix("search · ")}”"
        else -> label
    }

    /** D-pad keypad search — the app's own TV keypad, so no second keyboard is built here. */
    private fun askSearch() {
        TvKeypad.prompt(this, app, "Search YouTube", query) { q ->
            val text = q.trim()
            if (text.isEmpty()) { loadFeed(category) } else { query = text; loadSearch(text) }
        }
    }

    // ---- feed / search loading -----------------------------------------------------------------

    private fun loadFeed(cat: String) {
        category = cat
        query = ""
        chipFor.forEach { (name, chip) -> paintChip(chip, name == cat) }
        setNote("Loading ${labelFor(cat).lowercase()}…")
        showBusy()
        val gen = ++feedGen
        Thread({
            val answer = tube.feed(cat)
            runOnUiThread {
                if (isFinishing || gen != feedGen || mode != MODE_BROWSE) return@runOnUiThread
                cards = answer.cards
                setNote(if (answer.cards.isEmpty()) answer.error.ifBlank {
                    "No cards came back for ${labelFor(cat).lowercase()}."
                } else feedSourceNote(labelFor(cat), answer.via))
                renderFeed()
            }
        }, "scenix-tube-feed").apply { isDaemon = true }.start()
    }

    private fun loadSearch(q: String) {
        setNote("Searching “$q”…")
        showBusy()
        val gen = ++feedGen
        Thread({
            val found = tube.search(q, 24)
            runOnUiThread {
                if (isFinishing || gen != feedGen || mode != MODE_BROWSE) return@runOnUiThread
                cards = found
                setNote(if (found.isEmpty())
                    "Nothing for “$q” — YouTube did not answer, or the search is blocked here."
                else "Search · $q · ${found.size} results")
                renderFeed()
            }
        }, "scenix-tube-search").apply { isDaemon = true }.start()
    }

    /** Honest loading state: a skeleton row of posters plus a spinner, so the grid never flashes blank. */
    private fun showBusy() {
        val box = feedBox ?: return
        val theme = app.theme
        box.removeAllViews()
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        repeat(columns()) {
            val plate = View(this).apply {
                background = Views.rounded(theme.surface2, theme.px(6f))
                layoutParams = LinearLayout.LayoutParams(tileW, artH).apply {
                    marginEnd = tileGap; topMargin = tileGap
                }
            }
            row.addView(plate)
        }
        box.addView(row)
        val wait = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(34f) }
        }
        wait.addView(Views.spinner(app, theme.ink2, theme.px(3f)), LinearLayout.LayoutParams(
            theme.px(28f), theme.px(28f)))
        wait.addView(Views.text(app, "li", 20f, theme.ink2, "Loading YouTube…", maxLines = 1),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = theme.px(16f) })
        box.addView(wait)
    }

    private fun columns(): Int {
        val usable = resources.displayMetrics.widthPixels - app.theme.gutter * 2 - tileGap
        return ((usable + tileGap) / (tileW + tileGap)).coerceAtLeast(1)
    }

    /** Paint the grid: rows of equal-width cards, D-pad up/down walking rows by geometry. */
    private fun renderFeed() {
        val box = feedBox ?: return
        val theme = app.theme
        box.removeAllViews()
        if (cards.isEmpty()) {
            box.addView(emptyState(), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(40f) })
            return
        }
        val cols = columns()
        var i = 0
        while (i < cards.size) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                clipChildren = false
                clipToPadding = false
            }
            for (j in 0 until cols) {
                val card = cards.getOrNull(i + j) ?: break
                // The left-hand column answers LEFT with the menu, the way YouTube's TV grid does;
                // every other arrow belongs to Android's focus search, which walks rows by geometry.
                row.addView(makeCard(card, j == 0))
            }
            box.addView(row)
            i += cols
        }
        // Land the thumb on the first card so the remote has somewhere to go immediately.
        (box.getChildAt(0) as? ViewGroup)?.let { first ->
            (first.getChildAt(0))?.requestFocus()
        }
    }

    /** One card: 16:9 poster, two title lines, one meta line — focus lifts it like every other tile. */
    private fun makeCard(card: YtCard, leftEdge: Boolean = false): View {
        val theme = app.theme
        val w = tileW
        val radius = theme.px(6f)
        val pad = theme.focusGlowInsetSm
        val copyH = theme.px(74f)
        val totalH = artH + copyH

        val root = FrameLayout(this).apply {
            id = View.generateViewId()
            isFocusable = true
            isClickable = true
            clipChildren = false
            clipToPadding = false
            contentDescription = "${card.title}. Play"
            layoutParams = LinearLayout.LayoutParams(w, totalH).apply {
                marginEnd = tileGap; topMargin = tileGap
            }
        }
        val halo = View(this)
        root.addView(halo, FrameLayout.LayoutParams(w + pad * 2, totalH + pad * 2).apply {
            leftMargin = -pad; topMargin = -pad
        })
        val art = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(theme.surface2)
            clipToOutline = true
            outlineProvider = object : android.view.ViewOutlineProvider() {
                override fun getOutline(v: View, o: android.graphics.Outline) {
                    o.setRoundRect(0, 0, v.width, v.height, radius.toFloat())
                }
            }
        }
        root.addView(art, FrameLayout.LayoutParams(w, artH))
        // YouTube posters are already the right size; ask for exactly the tile width so the shared
        // image cache does not keep a second oversized bitmap per card.
        BrowseImages.load(art, card.thumb, w)

        val keyline = View(this).apply {
            visibility = View.INVISIBLE
            background = Views.ring(Color.argb(150, 255, 255, 255), radius, theme.px(2f))
        }
        root.addView(keyline, FrameLayout.LayoutParams(w, artH))

        val copy = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        copy.addView(Views.text(app, "li", 19f, theme.ink, card.title, bold = true, maxLines = 2))
        if (card.meta.isNotBlank()) {
            copy.addView(Views.text(app, "meta", 14f, theme.ink3, card.meta, maxLines = 1),
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = theme.px(6f) })
        }
        root.addView(copy, FrameLayout.LayoutParams(w, copyH).apply {
            leftMargin = 0; topMargin = artH + theme.px(8f)
        })

        Focus.attach(
            root, halo, app, radius,
            scale = true,
            elevate = false,
            glowInset = pad,
            scaleTo = 1.08f,
            onClick = { openCard(card) },
            onFocus = { focused -> keyline.visibility = if (focused) View.VISIBLE else View.INVISIBLE },
            arrow = { code ->
                if (leftEdge && !guideOpen && code == KeyEvent.KEYCODE_DPAD_LEFT) {
                    openGuide(); true
                } else false
            },
        )
        return root
    }

    /** Empty state: what went wrong in plain words, plus a retry the remote can reach. */
    private fun emptyState(): View {
        val theme = app.theme
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(0, theme.px(30f), 0, theme.px(40f))
            isFocusable = false
        }
        col.addView(Views.text(app, "sub", 26f, theme.ink, "Nothing to show yet", bold = true,
            gravity = Gravity.CENTER), LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val why = statusLine?.text?.toString().orEmpty().ifBlank { "YouTube did not answer." }
        col.addView(Views.text(app, "liMeta", 20f, theme.ink2, why, maxLines = 3,
            gravity = Gravity.CENTER), LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(14f) })
        col.addView(actionChip("Try again") { if (query.isNotBlank()) loadSearch(query) else loadFeed(category) },
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(28f) })
        return col
    }

    private fun setNote(text: String) {
        lastNote = text
        statusLine?.text = text
    }

    // ---- card press → resolve → play -----------------------------------------------------------

    /** Resolve streams off the UI thread, then hand them to the existing ExoPlayer screen. */
    private fun openCard(card: YtCard) {
        if (resolving) return
        resolving = true
        setNote("Preparing ${card.title.take(48)}…")
        val gen = ++playGen
        Thread({
            val queue = tube.candidatesFor(card.videoId, MAX_TRIES)
            runOnUiThread {
                if (isFinishing || gen != playGen || mode != MODE_BROWSE) { resolving = false; return@runOnUiThread }
                resolving = false
                if (queue.isEmpty()) {
                    // Nothing came back keyless. Rather than resolve a second time on the UI thread,
                    // offer the player this TV already has; if there is none, say so and keep the grid.
                    if (handOffToExternalPlayer(card.videoId)) return@runOnUiThread
                    setNote("No playable copy of this video — try another, or press Search.")
                    return@runOnUiThread
                }
                openPlayer(queue, card.title, card.videoId)
            }
        }, "scenix-tube-resolve").apply { isDaemon = true }.start()
    }

    /** The link path (EXTRA_URL): same resolver, so a shared link obeys the same codec policy. */
    private fun playLink(raw: String, title: String) {
        val videoId = extractYouTubeId(raw)
        if (videoId.isBlank()) {
            showBrowse()
            setNote("That is not a YouTube link — browse the categories instead.")
            return
        }
        resolving = true
        val gen = ++playGen
        Thread({
            val queue = tube.candidatesFor(videoId, MAX_TRIES)
            runOnUiThread {
                if (isFinishing || gen != playGen) return@runOnUiThread
                resolving = false
                if (queue.isEmpty()) {
                    showBrowse()
                    if (handOffToExternalPlayer(videoId)) return@runOnUiThread
                    setNote("Nothing playable for that link.")
                    return@runOnUiThread
                }
                openPlayer(queue, title, videoId)
            }
        }, "scenix-tube-resolve").apply { isDaemon = true }.start()
    }

    /**
     * The playback half: one PlayerView, and a queue of copies to load into it. The shape is the same
     * as the link-only version; what is new is that a failure moves to the next copy instead of
     * ending the video.
     */
    private fun openPlayer(queue: List<YtStream>, title: String, videoId: String = "") {
        playQueue = queue
        playingId = videoId
        playIdx = 0
        if (mode != MODE_PLAYER || playerView == null) {
            mode = MODE_PLAYER
            val theme = app.theme
            val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
            // The up-next row owns a band at the bottom of the screen, so the player hands that band
            // over instead of letting its transport bar sit on top of the cards. A very slightly smaller
            // picture is the honest trade, and it is how YouTube's own TV app lays suggestions out.
            nextTileW = theme.px(theme.packInt("ytNextTileWidth", 220).toFloat())
            val stripH = nextTileW * 9 / 16 + theme.px(112f)
            val view = PlayerView(this).apply {
                useController = true
                controllerAutoShow = true
                setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
                setShutterBackgroundColor(Color.BLACK)
                setPadding(0, 0, 0, stripH)
            }
            playerView = view
            root.addView(view, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            val label = Views.text(app, "li", 20f, Color.WHITE, title.ifBlank { "YouTube" }, bold = true)
            label.setPadding(theme.px(36f), theme.px(24f), theme.px(36f), 0)
            label.setShadowLayer(theme.px(8f).toFloat(), 0f, 0f, Color.BLACK)
            playLabel = label
            root.addView(label, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.TOP or Gravity.START })
            root.addView(buildNextStrip(), FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, stripH
            ).apply { gravity = Gravity.BOTTOM or Gravity.START })
            setContentView(root)

            releasePlayer()
            val p = ExoPlayer.Builder(this).build()
            player = p
            view.player = p
            // One listener for the life of the screen: it is what turns a refused copy into the next try,
            // and an ending video into the next video.
            p.addListener(object : Player.Listener {
                override fun onPlayerError(error: PlaybackException) {
                    Log.w(TAG, "tube: playback failed on copy ${playIdx + 1}: ${error.errorCodeName}")
                    autoplayArmed = false
                    onCandidateFailed(error.errorCodeName)
                }

                override fun onPlaybackStateChanged(state: Int) {
                    if (state == Player.STATE_ENDED) onVideoEnded()
                }
            })
        } else {
            playLabel?.text = title.ifBlank { "YouTube" }
        }
        playCurrent("")
        loadUpNext(videoId)
    }

    /** Load the copy at [playIdx]. `progress`, when set, explains the move to the viewer. */
    private fun playCurrent(progress: String) {
        val p = player ?: return
        val s = playQueue.getOrNull(playIdx) ?: return
        if (progress.isNotBlank()) playLabel?.text = progress

        // YouTube stream URLs are picky about the caller: they answer 403 to a default agent.
        val http = DefaultHttpDataSource.Factory()
            .setUserAgent(PLAYER_UA)
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(20_000)
        try {
            val source = when (s.kind) {
                // A master manifest already carries audio and adapts quality by itself, so it goes to
                // the Media3 module that understands it rather than being read as one file.
                "hls" -> HlsMediaSource.Factory(http).createMediaSource(MediaItem.fromUri(s.url))
                "dash" -> DashMediaSource.Factory(http).createMediaSource(MediaItem.fromUri(s.url))
                else -> {
                    val f = ProgressiveMediaSource.Factory(http)
                    val video = f.createMediaSource(MediaItem.fromUri(s.url))
                    if (s.audioUrl.isNotBlank()) {
                        // Innertube's adaptive copies carry picture and sound apart; merging them is the
                        // difference between a watchable video and a silent one.
                        MergingMediaSource(video, f.createMediaSource(MediaItem.fromUri(s.audioUrl)))
                    } else video
                }
            }
            p.setMediaSource(source)
            p.prepare()
            p.playWhenReady = true
            // This video is now allowed to roll into the next one when it ends. BACK takes that
            // permission away, and so does a candidate that refused to play.
            autoplayArmed = true
        } catch (t: Throwable) {
            Log.w(TAG, "tube: could not load copy ${playIdx + 1}", t)
            onCandidateFailed(t.javaClass.simpleName)
        }
    }

    // ---- what comes next -------------------------------------------------------------------------

    /**
     * The band under the player: a heading, an honest status line, and one row of up-next cards. It is
     * built once per player screen and re-filled per video, because rebuilding it mid-playback would
     * move the thumb out from under whoever is holding the remote.
     */
    private fun buildNextStrip(): View {
        val theme = app.theme
        val strip = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.argb(235, 8, 9, 12))
            clipChildren = false
            clipToPadding = false
        }
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(36f), theme.px(14f), theme.px(36f), 0)
        }
        head.addView(Views.text(app, "li", 20f, Color.WHITE, "Next up", bold = true))
        val note = Views.text(app, "meta", 15f, theme.ink3, "", maxLines = 1)
        nextNote = note
        strip.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        strip.addView(note, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            leftMargin = theme.px(36f); topMargin = theme.px(4f)
        })

        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        nextRow = row
        val scroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            clipToPadding = false
            setPadding(theme.px(36f), 0, theme.px(36f), 0)
            addView(row, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        strip.addView(scroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
        ).apply { topMargin = theme.px(10f) })
        return strip
    }

    /** Fetch the run off the UI thread: `/next` is a second network call and must not stall playback. */
    private fun loadUpNext(videoId: String) {
        upNext = emptyList()
        autoplayId = ""
        // Clear the old run first: a strip still showing the previous video's suggestions reads as if
        // YouTube had nothing to offer the one now playing.
        renderNextRow()
        setNextNote("Finding what comes next…")
        if (videoId.isBlank()) {
            setNextNote("Pick another card when this one ends.")
            renderNextRow()
            return
        }
        val gen = ++nextGen
        Thread({
            val answer = YtNext.related(videoId, UP_NEXT_LIMIT)
            runOnUiThread {
                // A late answer for a video the viewer already left must not repaint the strip.
                if (isFinishing || isDestroyed || gen != nextGen || mode != MODE_PLAYER) return@runOnUiThread
                upNext = answer.cards.filter { it.videoId.isNotBlank() && it.videoId != videoId }
                autoplayId = when {
                    answer.autoplayId.isNotBlank() && answer.autoplayId != videoId -> answer.autoplayId
                    else -> upNext.firstOrNull()?.videoId.orEmpty()
                }
                setNextNote(when {
                    upNext.isEmpty() && autoplayId.isBlank() ->
                        answer.error.ifBlank { "YouTube offered nothing next — pick another card." }
                    // YouTube's own app counts down before rolling over; this one rolls the moment the
                    // video ends, so the note says what will actually happen rather than quoting its
                    // countdown seconds back at the viewer.
                    autoplayId.isNotBlank() -> "Rolling into the next one as soon as this ends."
                    else -> "Choose a card below to play it here."
                })
                renderNextRow()
            }
        }, "scenix-tube-next").apply { isDaemon = true }.start()
    }

    /** The one line under the "Next up" heading: what this band is doing or why it is empty. */
    private fun setNextNote(text: String) {
        nextNote?.text = text
    }

    /** Paint the row: small 16:9 posters, one title line, tapping one plays it in this same player. */
    private fun renderNextRow() {
        val row = nextRow ?: return
        val theme = app.theme
        row.removeAllViews()
        if (upNext.isEmpty()) return
        val w = nextTileW
        val h = w * 9 / 16
        for (card in upNext.take(UP_NEXT_LIMIT)) {
            row.addView(makeNextCard(card, w, h), LinearLayout.LayoutParams(
                w, h + theme.px(44f)
            ).apply { marginEnd = theme.px(18f) })
        }
    }

    private fun makeNextCard(card: YtCard, w: Int, artH2: Int): View {
        val theme = app.theme
        val radius = theme.px(6f)
        val root = LinearLayout(this).apply {
            id = View.generateViewId()
            orientation = LinearLayout.VERTICAL
            isFocusable = true
            isClickable = true
            clipChildren = false
            clipToPadding = false
            contentDescription = "${card.title}. Play next"
        }
        val art = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(theme.surface2)
            clipToOutline = true
            outlineProvider = object : android.view.ViewOutlineProvider() {
                override fun getOutline(v: View, o: android.graphics.Outline) {
                    o.setRoundRect(0, 0, v.width, v.height, radius.toFloat())
                }
            }
        }
        root.addView(art, LinearLayout.LayoutParams(w, artH2))
        BrowseImages.load(art, card.thumb, w)
        root.addView(Views.text(app, "meta", 15f, Color.WHITE, card.title, bold = true, maxLines = 1),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(8f) })
        // A compact control: the ring and a lift only, since these cards sit in a fixed band where a
        // scale-up would be clipped by the strip.
        Focus.attach(root, root, app, radius, scale = false, elevate = false, control = true,
            glowInset = theme.focusGlowInsetSm, onClick = { playUpNext(card) })
        return root
    }

    /** Tap an up-next card: it replaces what is playing, from the start, in the same PlayerView. */
    private fun playUpNext(card: YtCard) {
        if (resolvingNext) return
        resolvingNext = true
        autoplayArmed = false
        setNextNote("Preparing ${card.title.take(40)}…")
        val gen = ++playGen
        Thread({
            val queue = tube.candidatesFor(card.videoId, MAX_TRIES)
            runOnUiThread {
                resolvingNext = false
                if (isFinishing || isDestroyed || gen != playGen || mode != MODE_PLAYER) return@runOnUiThread
                if (queue.isEmpty()) {
                    setNextNote("No playable copy of that one — try another.")
                    if (handOffToExternalPlayer(card.videoId)) return@runOnUiThread
                    return@runOnUiThread
                }
                openPlayer(queue, card.title, card.videoId)
            }
        }, "scenix-tube-next-resolve").apply { isDaemon = true }.start()
    }

    /**
     * A video finished. YouTube's TV app rolls straight into its own suggested next, so this does too —
     * but only when the ending was the video's, not the viewer's: BACK disarms first, and a chained
     * video is armed again by [playCurrent], which is what keeps the chain from running away after a
     * press nobody meant.
     */
    private fun onVideoEnded() {
        if (!autoplayArmed || mode != MODE_PLAYER || resolvingNext) return
        autoplayArmed = false
        val target = autoplayId.ifBlank { upNext.firstOrNull()?.videoId.orEmpty() }
        if (target.isBlank()) {
            playLabel?.text = "Finished. Press BACK to go back to the grid."
            setNextNote("YouTube offered nothing next — pick another card.")
            return
        }
        val card = upNext.firstOrNull { it.videoId == target }
        chainTo(target, card?.title.orEmpty())
    }

    private fun chainTo(videoId: String, title: String) {
        if (resolvingNext) return
        resolvingNext = true
        setNextNote("Up next: ${title.ifBlank { videoId }.take(40)}…")
        val gen = ++playGen
        Thread({
            val queue = tube.candidatesFor(videoId, MAX_TRIES)
            runOnUiThread {
                resolvingNext = false
                if (isFinishing || isDestroyed || gen != playGen || mode != MODE_PLAYER) return@runOnUiThread
                if (queue.isEmpty()) {
                    setNextNote("Nothing playable for what was next — press BACK for the grid.")
                    playLabel?.text = "Finished. That next pick would not play here."
                    if (handOffToExternalPlayer(videoId)) return@runOnUiThread
                    return@runOnUiThread
                }
                openPlayer(queue, title, videoId)
            }
        }, "scenix-tube-autoplay").apply { isDaemon = true }.start()
    }

    /**
     * Media3 refused this copy. Move to the next candidate YouTube offered — at most [MAX_TRIES] in
     * total — and when those run out, say so plainly instead of quoting YouTube's web-page wording.
     */
    private fun onCandidateFailed(code: String) {
        if (mode != MODE_PLAYER) return
        val next = playIdx + 1
        if (next < playQueue.size) {
            playIdx = next
            val s = playQueue[next]
            playCurrent("That copy failed ($code) — trying ${s.label.ifBlank { "another" }} " +
                "(${next + 1} of ${playQueue.size})…")
            return
        }
        // Our own copy of YouTube gave up. This TV already runs SmartTube for YouTube, and that app
        // carries a signed-in player we cannot reproduce keyless — so hand the link over instead of
        // leaving the viewer at a dead screen.
        if (playingId.isNotBlank() && handOffToExternalPlayer(playingId)) return
        playLabel?.text = "YouTube refused this video — none of the ${playQueue.size} copies it offered " +
            "would play ($code). Press BACK to go back to the grid."
        releasePlayer()
        playerView?.player = null
    }

    /** Apps on this TV that play a plain YouTube link properly. Measured on the BRAVIA: an implicit
     *  VIEW with setPackage does not resolve (SmartTube only claims those links while it is set as the
     *  system's YouTube handler), so both the package and its entry activity are named. */
    private val externalPlayers = listOf(
        "org.smarttube.stable" to "com.liskovsoft.smartyoutubetv2.tv.ui.main.SplashActivity",
        "org.smarttube" to "com.liskovsoft.smartyoutubetv2.tv.ui.main.SplashActivity",
    )

    private fun handOffToExternalPlayer(videoId: String): Boolean {
        val link = Uri.parse("https://www.youtube.com/watch?v=$videoId")
        for ((pkg, entry) in externalPlayers) {
            val intent = Intent(Intent.ACTION_VIEW, link).setClassName(pkg, entry)
            if (intent.resolveActivity(packageManager) == null) continue
            // Say what happened, not which package answered: a viewer does not read a reverse-DNS id,
            // and naming someone else's app on screen makes Scenix look like a launcher for it.
            playLabel?.text = "Handing this one to another YouTube app on this TV…"
            releasePlayer()
            playerView?.player = null
            return try {
                startActivity(intent); true
            } catch (e: Exception) {
                false
            }
        }
        return false
    }

    /**
     * BACK peels YouTube off one layer at a time, which is the only rule a viewer has to remember:
     * the menu closes before the player closes, and the player closes before this screen does. The
     * last step uncovers the Scenix home page that launched this activity — it does not rebuild it.
     */
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        when {
            // The menu only ever exists over the grid, so it is peeled off in browse mode alone.
            guideOpen && mode == MODE_BROWSE -> closeGuide()
            mode == MODE_PLAYER -> {
                // The viewer stopped this video; stopping is not the same as its ending, so nothing
                // may roll on into the next one.
                autoplayArmed = false
                showBrowse()
            }
            else -> super.onBackPressed()
        }
    }

    private fun releasePlayer() {
        player?.release()
        player = null
    }

    override fun onStop() {
        super.onStop()
        if (mode == MODE_PLAYER) releasePlayer()
    }

    /** HOME and back to this screen: playback released itself, so put the viewer back on the grid. */
    override fun onStart() {
        super.onStart()
        if (mode == MODE_PLAYER && player == null) showBrowse()
    }

    override fun onDestroy() {
        releasePlayer()
        super.onDestroy()
    }

    /** Strip a bare video ID out of any YouTube URL shape (watch?v=, youtu.be/, embed/, shorts/). */
    private fun extractYouTubeId(input: String): String {
        val trimmed = input.trim()
        if (trimmed.length == 11 && trimmed.matches(Regex("[A-Za-z0-9_-]+"))) return trimmed
        Regex("youtu\\.be/([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        Regex("[?&]v=([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        Regex("(?:embed|shorts|v)/([A-Za-z0-9_-]{11})").find(trimmed)?.let { return it.groupValues[1] }
        return ""
    }

    companion object {
        const val EXTRA_URL = "url"
        const val EXTRA_TITLE = "title"
        const val EXTRA_PROFILE = "profile"
        private const val TAG = "ScenixTube"
        private const val MODE_BROWSE = 0
        private const val MODE_PLAYER = 1
        /** How many copies of a video one press is allowed to try before giving up honestly. */
        private const val MAX_TRIES = 3
        /** Cards in the up-next band. More than this is a wall of thumbnails under a film. */
        private const val UP_NEXT_LIMIT = 10
        /** Scenix's one preference file, named here rather than through `core/Prefs.kt` (no key yet). */
        private const val PREFS_FILE = "scenix"
        /** Written the first time this install sees the YouTube grid: the BACK hint is taught once. */
        private const val PREF_YT_HINT = "yt_back_hint_shown"
        /** YouTube answers 403 to a generic agent; a TV-shaped one gets through. */
        private const val PLAYER_UA =
            "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0"
        /** One door for future in-app callers (detail-page trailers, share intents). */
        fun intent(activity: Activity, url: String): Intent =
            Intent(activity, YouTubeActivity::class.java).putExtra(EXTRA_URL, url)
    }
}
