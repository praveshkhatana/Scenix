package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.CardActionSheet
import com.scenix.tv.core.CardActions
import com.scenix.tv.core.Console
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Item
import com.scenix.tv.core.LeftRail
import com.scenix.tv.core.LibraryChanges
import com.scenix.tv.core.TubeRows
import com.scenix.tv.core.TubeCardLayout
import com.scenix.tv.core.TubeLibrary
import com.scenix.tv.core.TubeProfile
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Views
import org.json.JSONArray
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Every section of the TV app wearing one grammar - the console-library screen the owner approved
 * for Games: a quiet status line, a strip of row titles across the top with only the active one
 * boxed, full-bleed key art that crossfades as the selection moves, ONE rail of art-first tiles,
 * and the remote's legend in the lower right. The sections themselves live in a left panel (the
 * same LeftRail Home has), opened by pressing LEFT on the first tile: from any zone, LEFT opens
 * the panel, the zones swap the page in place without leaving it.
 *
 * What the rail keys do here:
 * - LEFT/RIGHT slide along the current row; the ends hold (no wrap), because the left end is where
 *   the panel door is.
 * - UP/DOWN step to the previous/next row title WITHOUT climbing to the strip - the chip follows
 *   the row, and focus lands on the same column position so the walk feels like lifting the whole
 *   wall one shelf at a time. This is the owner's request: no trip back to the menu bar to change
 *   which row you're in.
 * - OK opens the title (game -> its hub page, movie/series -> Detail, channel -> straight to tune).
 * - L1/R1 page the row-title strip, exactly as in Games.
 */
class ShelfActivity : Activity() {

    private lateinit var app: AppContext
    private lateinit var profileId: String
    private val immichIdle by lazy {
        com.scenix.tv.core.ImmichIdle(this, { if (::profileId.isInitialized) profileId else "" }) {
            !::leftRail.isInitialized || !leftRail.isOpen
        }
    }
    private var zone = ZONE_HOME
    private var zoneGeneration = 0
    private var tubePreview: Shelf? = null
    private var tubePreviewGeneration = 0
    private var lastHomeShelves = emptyList<Shelf>()
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }
    private val libraryWatcher = LibraryChanges.Watcher {
        if (zone == ZONE_HOME || zone == ZONE_MOVIES || zone == ZONE_SERIES) {
            zoneGeneration++
            askZone()
        }
    }

    /** One card on a shelf, whatever mode the shelf belongs to. */
    private data class Card(
        val identity: String,
        val title: String,
        val kind: String,               // movie | series | channel | game | category
        val poster: String,
        val backdrop: String,
        val game: GameCard?,
        val channel: LiveChannel?,
        /**
         * A ScenixTube clip's own byline — "channel · views · runtime" — as the parser composed it. A hub
         * card never carries one, which is what keeps the household zones' tiles exactly what they were.
         */
        val cardMeta: String = "",
        /** The runtime the clip's card burns into the art's bottom-right corner ("21:37"); "" = none stated. */
        val cardDuration: String = "",
        val tubeItem: Item? = null,
        val retainedTubeItem: Boolean = false,
        val libraryItem: Item? = null,
    )

    private data class Shelf(val label: String, val cards: List<Card>, val rowId: String? = null)

    private lateinit var stageA: ImageView
    private lateinit var stageB: ImageView
    private lateinit var stageFront: ImageView
    private lateinit var stageBack: ImageView
    private lateinit var rail: LinearLayout
    private lateinit var railScroll: HorizontalScrollView
    private lateinit var chipScroll: HorizontalScrollView
    private lateinit var chips: LinearLayout
    private lateinit var status: TextView
    private lateinit var clock: TextView
    private lateinit var who: TextView
    private lateinit var zoneLabel: TextView
    private lateinit var leftRail: LeftRail
    private var optionsLegend: View? = null

    private val shelves = ArrayList<Shelf>()
    private val chipViews = ArrayList<View>()
    private val tiles = ArrayList<View>()
    private var activeShelf = 0
    private var selected = 0
    private var selectedCard: Card? = null
    private var stageGeneration = 0L
    private var barCaps: FeatureCaps? = null
    private var focusSettled = false

    private val ticker = Handler(Looper.getMainLooper())
    private var tubeSyncActive = false
    private var tubeAccountScope: String? = null
    private var tubeAccountGeneration = 0

    private fun refreshTubeAccountDoor() {
        if (zone != ZONE_TUBE || !::profileId.isInitialized || app.prefs.standalone()) return
        val profile = profileId
        val scope = app.prefs.profileScope(profile)
        val generation = ++tubeAccountGeneration
        api.tubeAccount(profile) { answer, _, _ ->
            if (isFinishing || isDestroyed || zone != ZONE_TUBE || profileId != profile ||
                scope != app.prefs.profileScope(profile) || generation != tubeAccountGeneration) return@tubeAccount
            val enabledScope = scope.takeIf { answer?.optBoolean("enabled") == true }
            if (enabledScope != tubeAccountScope) {
                tubeAccountScope = enabledScope
                leftRail.setEntries(railEntries())
            }
        }
    }

    private val tubeSync = object : Runnable {
        override fun run() {
            syncTubeLibrary()
            ticker.postDelayed(this, 30_000L)
        }
    }

    private fun syncTubeLibrary() {
        if (!tubeSyncActive || zone != ZONE_TUBE || !::profileId.isInitialized) return
        val profile = profileId
        TubeLibrary.sync(this, profile) { changed ->
            if (!changed || !tubeSyncActive || zone != ZONE_TUBE || profileId != profile
                || isFinishing || isDestroyed) return@sync
            refreshTubeLibraryShelves()
        }
    }

    private fun refreshTubeLibraryShelves() {
        val discovery = tubeShelves(TubeRows.rememberedCatalog(this, profileId))
            .ifEmpty { shelves.filter { it.rowId?.let(TubeRows::isLibraryBand) == false } }
        val rows = discovery + tubeShelves(TubeRows.remembered(this, profileId))
        val fallbackShelf = if (shelves.getOrNull(activeShelf)?.rowId == "watchlater") activeShelf else 0
        if (rows.isNotEmpty() || shelves.isNotEmpty()) applyFresh(rows, fallbackShelf)
        if (shelves.isEmpty()) profileChip?.requestFocus()
    }
    private val clockFormat = SimpleDateFormat("HH:mm", Locale.getDefault())
    private var clockTick: Runnable? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        if (profileId.isBlank()) {
            startActivity(Intent(this, ProfilesActivity::class.java))
            finish()
            return
        }
        app = (application as ScenixApp).appearanceContext(profileId)
        zone = when (intent?.getStringExtra(EXTRA_ZONE)?.lowercase(Locale.US)) {
            "movies" -> ZONE_MOVIES
            "series" -> ZONE_SERIES
            "games" -> ZONE_GAMES
            "live" -> ZONE_LIVE
            "youtube" -> ZONE_TUBE
            else -> ZONE_HOME
        }

        val theme = app.theme
        val root = FrameLayout(this).apply { id = View.generateViewId(); setBackgroundColor(Console.bg) }

        // Two full-bleed layers so moving along the rail crossfades the room instead of snapping.
        fun stageLayer() = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(Console.surface)
        }
        stageA = stageLayer()
        stageB = stageLayer().apply { alpha = 0f }
        stageFront = stageA
        stageBack = stageB
        root.addView(stageA, match())
        root.addView(stageB, match())

        root.addView(View(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                intArrayOf(Color.argb(190, 4, 7, 14), Color.argb(96, 4, 7, 14), Color.argb(8, 4, 7, 14)),
            )
        }, match())
        root.addView(View(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.BOTTOM_TOP,
                intArrayOf(Color.argb(214, 3, 5, 11), Color.argb(76, 3, 5, 11), Color.TRANSPARENT),
            )
        }, match())

        root.addView(makeStatusStrip(), FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(72f),
        ).apply {
            gravity = Gravity.TOP
            leftMargin = theme.gutter
            rightMargin = theme.gutter
            topMargin = theme.px(22f)
        })

        chips = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(8f), 0, theme.px(8f), 0)
        }
        chipScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            isFocusable = false
            clipChildren = false
            clipToPadding = false
            addView(chips, ViewGroup.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        root.addView(chipScroll, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(54f),
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            leftMargin = theme.px(52f)
            rightMargin = theme.px(52f)
            topMargin = theme.px(112f)
        })

        rail = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            clipChildren = false
            clipToPadding = false
            setPadding(theme.px(46f), theme.px(26f), theme.px(46f), theme.px(26f))
        }
        railScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            isFillViewport = false
            isFocusable = false
            isFocusableInTouchMode = false
            clipChildren = false
            clipToPadding = false
            id = View.generateViewId()
            addView(rail, ViewGroup.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        val railHost = FrameLayout(this).apply {
            clipChildren = false
            clipToPadding = false
        }
        railHost.addView(railScroll, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
        ))
        root.addView(railHost, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(theme.packInt("railHeight", 306).toFloat()),
        ).apply {
            gravity = Gravity.BOTTOM
            bottomMargin = theme.px(theme.packInt("railBottom", 146).toFloat())
        })
        this.railHost = railHost

        val platform = Views.text(app, "meta", 13f, Console.ink3, "SCENIX", bold = true).apply {
            letterSpacing = 0.28f
        }
        root.addView(platform, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.START
            leftMargin = theme.gutter
            bottomMargin = theme.px(40f)
        })

        root.addView(makeLegend(), FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.END
            rightMargin = theme.gutter
            bottomMargin = theme.px(34f)
        })

        // The wall line in the pack's own ink. `Console.ink2` is a fixed grey from a fixed palette, so
        // on a light wall — the Kids pack paints its wall near-white — the copy sat at almost the same
        // lightness as the page and the viewer saw a blank while the zone loaded. `wallInk` is the
        // token for text standing on the wall, with the pack's ink behind it.
        status = Views.text(app, "sub", 22f, app.theme.colorOr("wallInk", app.theme.ink), "Loading…",
            gravity = Gravity.CENTER).apply {
            // The only spoken state on this page: everything else swaps silently, so a viewer on
            // TalkBack hears nothing at all when a zone loads, fails or arrives.
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        root.addView(status, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { gravity = Gravity.CENTER })

        // The section panel: the owner's door between zones, opened by LEFT on a row's first tile.
        leftRail = LeftRail(this, app, railEntries())
        root.addView(leftRail, match())

        setContentView(root)
        Motion.enter(theme, root)
        startClock()
        api.caps(profileId) { answer ->
            if (!isFinishing && !isDestroyed && answer != null) {
                // The doors follow this answer, the page does not. Redrawing the rows keeps the zone,
                // the shelf and the tile under the remote — a panel that rebuilt the whole screen on
                // every flip of an add-on that is still warming up read as a stuck, reloading app.
                val painted = railCaps()
                barCaps = answer
                if (painted != answer) leftRail.setEntries(railEntries())
            }
        }
        loadZone(focus = true)
        api.profiles { profiles, _ ->
            if (isFinishing || isDestroyed) return@profiles
            val me = profiles?.firstOrNull { it.id == profileId }
            if (me != null) {
                who.text = me.name
                profileInitial?.text = me.name.trim().firstOrNull()?.uppercase() ?: "P"
                // The hub's own age flag, remembered for ScenixTube: what a Kid may be shown is decided by
                // who is watching, not by which pack this television is wearing. If that answer differs from
                // the one the tube zone painted with, the zone is reloaded rather than left half-gated.
                // Flag, age and languages together, so the tube zone obeys the same household record the hub's
                // own rows are gated by — a Kids pack with an adult profile is not a child's page, and an adult
                // pack with a seven-year-old in it is.
                val before = com.scenix.tv.core.TubeProfile.context(this@ShelfActivity, me.id)
                com.scenix.tv.core.TubeProfile.remember(
                    this@ShelfActivity, me.id, me.kids, me.age, me.languages)
                val now = com.scenix.tv.core.TubeProfile.context(this@ShelfActivity, me.id)
                if (now != before && me.id == profileId) {
                    leftRail.setEntries(railEntries())
                    immichIdle.touch()
                    tubePreviewGeneration++
                    tubePreview = null
                    if (zone == ZONE_TUBE) {
                        Log.i(TAG, "shelf-tube: ${now.describe()}; zone rebuilt around this profile")
                        loadZone(focus = false)
                        syncTubeLibrary()
                    }
                }
            }
            if (zone == ZONE_HOME) {
                TubeLibrary.sync(this, profileId)
                loadTubePreview()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!intent.getBooleanExtra(EXTRA_TUBE_HOME, false)) return
        setIntent(intent)
        val next = intent.getStringExtra(EXTRA_PROFILE).orEmpty().ifBlank { profileId }
        if (next != profileId || app !== (application as ScenixApp).appearanceContext(next)) {
            setIntent(intent.putExtra(EXTRA_PROFILE, next).putExtra(EXTRA_ZONE, ZONE_TUBE))
            recreate()
            return
        }
        leftRail.close()
        if (zone == ZONE_TUBE) loadZone(focus = true) else setZone(ZONE_TUBE)
    }

    override fun onResume() {
        super.onResume()
        tubeSyncActive = true
        tubeSync.run()
        if (::profileId.isInitialized && profileId.isNotBlank()) {
            libraryWatcher.resume(api.libraryViewer(profileId))
            if (::leftRail.isInitialized) leftRail.setEntries(railEntries())
            refreshTubeAccountDoor()
            immichIdle.resume()
        }
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        immichIdle.touch()
    }

    override fun onPause() {
        tubeSyncActive = false
        ticker.removeCallbacks(tubeSync)
        immichIdle.pause()
        libraryWatcher.pause()
        super.onPause()
    }

    private fun match() = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
    )

    // ---- the quiet status line ----------------------------------------------------------------

    private var profileChip: View? = null
    private var profileInitial: TextView? = null

    /** The honest little state word in the strip: which sources are answering, not a socket's complaint. */
    private var statusPill: TextView? = null

    private fun makeStatusStrip(): View {
        val theme = app.theme
        val strip = FrameLayout(this).apply {
            clipChildren = false
            clipToPadding = false
        }
        val left = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        clock = Views.text(app, "meta", 18f, Console.ink, clockFormat.format(Date()), bold = true)
        left.addView(clock, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        val wifi = ImageView(this).apply {
            setImageResource(R.drawable.ic_wifi)
            setColorFilter(Console.ink, android.graphics.PorterDuff.Mode.SRC_IN)
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "Connected"
        }
        left.addView(wifi, LinearLayout.LayoutParams(theme.px(28f), theme.px(28f)).apply {
            marginStart = theme.px(12f)
        })
        zoneLabel = Views.text(app, "meta", 13f, Console.ink3, zoneTag(zone), bold = true).apply {
            letterSpacing = 0.22f
        }
        left.addView(zoneLabel, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { marginStart = theme.px(16f) })
        // A source going quiet is a fact about tonight, not an error the viewer must decode. The pill
        // prints counted answers — "sources: 9/12 · retrying" — and only ever appears when something is
        // actually late. It never replaces a shelf with a sentence.
        val pill = Views.text(app, "meta", 12f, Console.ink3, "", bold = true, gravity = Gravity.CENTER).apply {
            letterSpacing = 0.14f
            setPadding(theme.px(12f), theme.px(5f), theme.px(12f), theme.px(5f))
            background = Views.rounded(Color.TRANSPARENT, theme.px(999f), theme.px(1f), Console.line)
            visibility = View.GONE
        }
        statusPill = pill
        left.addView(pill, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { marginStart = theme.px(16f) })
        strip.addView(left, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT,
        ).apply { gravity = Gravity.START or Gravity.CENTER_VERTICAL })

        val right = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isFocusable = false
            isClickable = true
            contentDescription = "Switch profile"
            setPadding(theme.px(10f), theme.px(4f), theme.px(10f), theme.px(4f))
            setOnClickListener { startActivity(Intent(this@ShelfActivity, ProfilesActivity::class.java)) }
        }
        val avatar = Views.text(app, "meta", 15f, Console.ink, "P", bold = true, gravity = Gravity.CENTER).apply {
            background = Views.rounded(Console.surface, theme.px(999f), theme.px(1f), Console.line)
        }
        right.addView(avatar, LinearLayout.LayoutParams(theme.px(34f), theme.px(34f)))
        who = Views.text(app, "meta", 15f, Console.ink2, "", maxLines = 1)
        right.addView(who, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { marginStart = theme.px(10f) })
        strip.addView(right, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT,
        ).apply { gravity = Gravity.END or Gravity.CENTER_VERTICAL })
        profileChip = right
        profileInitial = avatar
        return strip
    }

    private fun makeLegend(): View {
        val theme = app.theme
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        row.addView(legendMark("≡", "SECTIONS"))
        row.addView(legendMark("⏎", "DETAILS"))
        optionsLegend = legendMark("⏎", "HOLD FOR OPTIONS").also { row.addView(it) }
        updateOptionsLegend()
        row.addView(legendMark("▲▼", "ROWS"))
        row.addView(legendMark("←", "BACK"))
        return row
    }

    private fun updateOptionsLegend() {
        optionsLegend?.visibility =
            if (zone == ZONE_HOME || zone == ZONE_MOVIES || zone == ZONE_SERIES) View.VISIBLE else View.GONE
    }

    private fun legendMark(glyph: String, label: String): View {
        val theme = app.theme
        val group = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(12f), 0, 0, 0)
        }
        val mark = Views.text(app, "badge", 12f, Console.ink2, glyph, bold = true, gravity = Gravity.CENTER).apply {
            background = Views.rounded(Color.TRANSPARENT, theme.px(999f), theme.px(1f), Console.line)
        }
        group.addView(mark, LinearLayout.LayoutParams(theme.px(28f), theme.px(28f)))
        group.addView(Views.text(app, "meta", 12f, Console.ink3, label, bold = true).apply {
            letterSpacing = 0.14f
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { marginStart = theme.px(8f) })
        return group
    }

    // ---- placeholders while the first answer is on its way ---------------------------------------

    private var railHost: FrameLayout? = null
    private var skeleton: View? = null
    private var skeletonBreath: android.animation.ObjectAnimator? = null

    /**
     * Placeholder tiles in this pack's own tile geometry, drawn from the console's own surfaces, while
     * the very first answer for a zone is on its way. A cold install has nothing remembered to paint;
     * a black room with one word floating in it reads as a broken app, where a wall of quiet shapes
     * reads as a page that is building. Nothing here pretends to be content — no fake titles, no spinners.
     */
    private fun showSkeleton(on: Boolean) {
        val host = railHost ?: return
        if (!on) {
            skeletonBreath?.cancel()
            skeletonBreath = null
            skeleton?.let { host.removeView(it) }
            skeleton = null
            return
        }
        if (skeleton != null) return
        val theme = app.theme
        val width = theme.px(theme.packInt("tileWidth", 192).toFloat())
        val height = theme.px(theme.packInt("tileHeight", 256).toFloat())
        val gap = theme.px(theme.packInt("tileGap", 18).toFloat())
        val radius = theme.px(4f)
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            clipChildren = false
            setPadding(theme.px(46f), 0, theme.px(46f), 0)
        }
        val across = ((resources.displayMetrics.widthPixels + gap) / (width + gap)).coerceAtLeast(3)
        for (i in 0 until across) {
            row.addView(
                View(this).apply { background = Views.rounded(Console.surface, radius) },
                LinearLayout.LayoutParams(width, height).apply { marginEnd = gap },
            )
        }
        host.addView(row, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
        ))
        skeleton = row
        if (app.theme.motionEnabled) {
            skeletonBreath = android.animation.ObjectAnimator.ofFloat(row, "alpha", 0.5f, 1f).apply {
                duration = 1100L
                repeatCount = android.animation.ValueAnimator.INFINITE
                repeatMode = android.animation.ValueAnimator.REVERSE
                start()
            }
        }
    }

    // ---- zones and data ------------------------------------------------------------------------

    /**
     * The zone panel draws the app's one destination list, the same [LeftRail.DOORS] Home's rail
     * draws in the same order, so a viewer who moves between the classic pages and this console page
     * finds the identical menu. A door is missing only because the household never installed that
     * add-on — or because this flavour ships no games screens at all — never because of the pack the
     * page is wearing.
     */
    private fun railEntries(): List<LeftRail.Entry> =
        if (zone == ZONE_TUBE) tubeZoneEntries() else householdEntries()

    /** The household's doors, exactly as every other surface draws them. */
    private fun householdEntries(): List<LeftRail.Entry> =
        LeftRail.doors(railCaps().games && BuildConfig.FEATURE_GAMES, railCaps().live,
            ImmichGalleryActivity.mayView(this, profileId))
            .map { door -> LeftRail.Entry(door.label, door.iconRes, door.route) { railGo(door.route) } }

    /**
     * Inside the ScenixTube zone the panel is that section's child menu: the way out to plain Scenix home
     * first, then the rows this zone actually has on screen, each one jumping to its row the way L1/R1 and
     * the chip strip already do. The same [LeftRail] component draws it — only the set of rows changes with
     * the room, so there is still exactly one panel in this app.
     */
    private fun tubeZoneEntries(): List<LeftRail.Entry> {
        val out = ArrayList<LeftRail.Entry>()
        out += LeftRail.Entry("Back to Scenix home", R.drawable.ic_rail_home, "home") { setZone(ZONE_HOME) }
        out += LeftRail.Entry("Search ScenixTube", R.drawable.ic_nav_search, ZONE_TUBE) {
            startActivity(
                Intent(this, YouTubeActivity::class.java)
                    .putExtra(YouTubeActivity.EXTRA_PROFILE, profileId)
                    .putExtra(YouTubeActivity.EXTRA_ENTRY, YouTubeActivity.ENTRY_ZONE)
                    .putExtra(YouTubeActivity.EXTRA_ASK_SEARCH, true)
            )
        }
        if (tubeAccountScope == app.prefs.profileScope(profileId) && !app.prefs.standalone() &&
            !TubeProfile.kidsForContent(this, profileId)) {
            out += LeftRail.Entry("YouTube account", R.drawable.ic_rail_youtube, "tube-account") {
                openTubeAccount()
            }
        }
        shelves.forEachIndexed { index, shelf ->
            out += LeftRail.Entry(shelf.label, R.drawable.ic_rail_youtube, "$ZONE_TUBE:shelf:$index") {
                setShelf(index, focusRail = true, keepIndex = -1)
            }
        }
        return out
    }

    /**
     * What the doors may offer. Until this hub answers, both optional doors are drawn rather than
     * guessed away: a section the viewer cannot find at all is worse than one that steps out of the
     * way a moment later. The answer re-draws the rows in place — see onCreate's caps callback.
     */
    private fun railCaps(): FeatureCaps = barCaps
        ?: app.prefs.addonCaps()?.let { FeatureCaps(live = it.first, games = it.second) }
        ?: FeatureCaps(live = true, games = true)

    /** Resolve one shared route id. Zones swap in place; the rest open their own screen. */
    private fun railGo(route: String) {
        when (route) {
            "profile" -> startActivity(
                Intent(this, ProfilesActivity::class.java)
                    .putExtra(ProfilesActivity.EXTRA_FROM_BROWSE, true)
            )
            "search" -> startActivity(
                Intent(this, SearchActivity::class.java)
                    .putExtra(SearchActivity.EXTRA_PROFILE, profileId)
            )
            // ScenixTube is a room of this console, not a detour out of it: the door swaps the zone in
            // place like Movies or Series does, and the page underneath is still the one the tube plugin
            // answers. YouTubeActivity stays reachable for playback — a clip tile opens it with that clip
            // already loaded — and for the old entry points, which still launch it directly.
            "gallery" -> startActivity(ImmichGalleryActivity.intent(this, profileId))
            "settings" -> startActivity(
                Intent(this, SettingsActivity::class.java)
                    .putExtra(SettingsActivity.EXTRA_PROFILE, profileId)
            )
            ZONE_TUBE -> setZone(ZONE_TUBE)
            ZONE_MOVIES -> setZone(ZONE_MOVIES)
            ZONE_SERIES -> setZone(ZONE_SERIES)
            ZONE_GAMES -> setZone(ZONE_GAMES)
            ZONE_LIVE -> setZone(ZONE_LIVE)
            else -> setZone(ZONE_HOME)
        }
    }

    private fun setZone(next: String) {
        if (next == zone) return
        zone = next
        zoneLabel.text = zoneTag(zone)
        updateOptionsLegend()
        // The panel's rows follow the room: the tube zone is browsed by its bands, every other zone by the
        // household's doors. Redrawn in place, so opening and closing the panel never disturbs the page.
        leftRail.setEntries(railEntries())
        loadZone(focus = true)
        syncTubeLibrary()
        refreshTubeAccountDoor()
        if (zone == ZONE_HOME && tubePreview == null) loadTubePreview()
    }

    private fun openTubeAccount() {
        if (zone != ZONE_TUBE || app.prefs.standalone() ||
            tubeAccountScope != app.prefs.profileScope(profileId) ||
            TubeProfile.kidsForContent(this, profileId)) return
        startActivity(
            Intent(this, YouTubeActivity::class.java)
                .putExtra(YouTubeActivity.EXTRA_PROFILE, profileId)
                .putExtra(YouTubeActivity.EXTRA_ENTRY, YouTubeActivity.ENTRY_ZONE)
                .putExtra(YouTubeActivity.EXTRA_SIGN_IN, true)
        )
    }

    private fun loadTubePreview() {
        val generation = ++tubePreviewGeneration
        TubeRows.fetchHome(this, profileId) { row ->
            runOnUiThread {
                if (isFinishing || isDestroyed || generation != tubePreviewGeneration || row == null) {
                    return@runOnUiThread
                }
                val cards = row.items.mapNotNull(::tubeCardFor)
                if (cards.isEmpty()) return@runOnUiThread
                tubePreview = Shelf(row.title, cards, row.id)
                if (zone == ZONE_HOME) applyFresh(lastHomeShelves)
            }
        }
    }

    private fun loadZone(focus: Boolean) {
        // A zone is only as good as its answer — but it is not a blank screen while that answer is
        // on its way. What this console showed last time (its own memory of the backend's answer,
        // kept under filesDir) goes straight onto the strip and rail; the network then updates only
        // what actually moved. Nothing here invents content: the tiles are the last real ones.
        focusRequested = focus
        zoneGeneration++
        zoneStartedAt = android.os.SystemClock.elapsedRealtime()
        zoneTries = 0
        shelves.clear()
        chips.removeAllViews()
        chipViews.clear()
        rail.removeAllViews()
        tiles.clear()
        activeShelf = -1
        statusPill?.text = ""
        statusPill?.visibility = View.GONE
        val remembered = rememberedShelves()
        if (zone == ZONE_HOME) lastHomeShelves = remembered
        rememberedPaint = remembered.isNotEmpty() || zone == ZONE_HOME && tubePreview != null
        if (rememberedPaint) {
            buildShelves(remembered)
            Log.i(
                TAG, "shelf-perf: zone=$zone first-paint ms=" +
                    (android.os.SystemClock.elapsedRealtime() - zoneStartedAt) +
                    " from=memory shelves=${remembered.size} cards=${remembered.sumOf { it.cards.size }}" +
                    " ageMs=${rememberedAge()}"
            )
        } else {
            // Cold cache: placeholder rails in the pack's own tile geometry, so the console reads as
            // "building" instead of an empty room with one word in it.
            showSkeleton(true)
            status.visibility = View.VISIBLE
            status.text = if (zone == ZONE_TUBE) "Loading ScenixTube…" else "Loading…"
            announceStatus(if (zone == ZONE_TUBE) "Loading ScenixTube" else "Loading")
        }
        askZone()
    }

    /**
     * What this zone had on screen last time, read from the TV's memory of the backend's own bytes.
     * A cold install has never painted a page, so it answers nothing and the placeholders stand.
     */
    private fun rememberedShelves(): List<Shelf> = when (zone) {
        ZONE_GAMES -> parseGameRows(api.rememberedGameRows())
        ZONE_LIVE -> parseLive(api.rememberedWall(profileId)?.channels ?: emptyList())
        ZONE_TUBE -> tubeShelves(TubeRows.rememberedCatalog(this, profileId) + TubeRows.remembered(this, profileId))
        ZONE_MOVIES, ZONE_SERIES -> {
            val out = ArrayList<Shelf>()
            api.rememberedRow(profileId, zone)?.let { (title, items) ->
                val cards = items.mapNotNull { cardFor(it) }
                if (cards.isNotEmpty()) out += Shelf(shortLabel(title), cards)
            }
            out += parseHome(api.rememberedRows(profileId))
            out
        }
        else -> parseHome(api.rememberedRows(profileId))
    }

    /** How stale the memory this zone painted from is, for the `shelf-perf:` line. -1 = never shown. */
    private fun rememberedAge(): Long = when (zone) {
        ZONE_GAMES -> api.rememberedAgeMs("", "games")
        ZONE_LIVE -> api.rememberedAgeMs(profileId, "live")
        ZONE_MOVIES, ZONE_SERIES -> api.rememberedAgeMs(profileId, "row:$zone")
        // ScenixTube discovery is held in the process cache rather than BrowseApi storage.
        ZONE_TUBE -> -1L
        else -> api.rememberedAgeMs(profileId)
    }

    private var zoneStartedAt = 0L
    private var rememberedPaint = false
    private var zoneTries = 0

    /**
     * The network half of a zone. Every source for the zone is asked at once — the shelf set and the
     * deep section row are separate answers, and one slow add-on must not hold up the other.
     */
    private fun askZone() {
        val myZone = zone
        val generation = zoneGeneration
        fun current() = !isFinishing && !isDestroyed && zone == myZone && generation == zoneGeneration
        when (myZone) {
            ZONE_GAMES -> api.games { rowsJson, error ->
                if (!current()) return@games
                val fresh = parseGameRows(rowsJson)
                if (fresh.isEmpty()) zoneFailed(error) else applyFresh(fresh)
            }
            ZONE_LIVE -> api.liveChannels(profileId) { wall, error ->
                if (!current()) return@liveChannels
                val fresh = parseLive(wall?.channels ?: emptyList())
                if (fresh.isEmpty()) zoneFailed(error) else applyFresh(fresh)
            }
            // The hub's Movies and Series tabs are doors into whole sections. The zone takes that
            // deep shelf as its floor and keeps the filtered Home shelves beside it, so the strip
            // keeps variety while the zone still stands for the entire library.
            ZONE_MOVIES, ZONE_SERIES -> {
                var home: List<Shelf>? = null
                var section: Shelf? = null
                var arrived = 0
                fun finish() {
                    if (arrived < 2 || !current()) return
                    val shelves = ArrayList<Shelf>()
                    section?.let { shelves += it }
                    shelves += home ?: emptyList()
                    if (shelves.isEmpty()) zoneFailed(null) else applyFresh(shelves)
                }
                api.load(profileId) { rows, _ ->
                    if (!current()) return@load
                    home = parseHome(rows ?: emptyList()); arrived++; finish()
                }
                api.row(profileId, myZone) { title, items, _ ->
                    if (!current()) return@row
                    val cards = items?.mapNotNull { cardFor(it) } ?: emptyList()
                    if (cards.isNotEmpty()) section = Shelf(shortLabel(title), cards)
                    arrived++; finish()
                }
            }
            // The category answers lead the discovery shelves. Personal rows are mounted beside them
            // only when there is discovery to show.
            ZONE_TUBE -> TubeRows.fetch(this, TubeRows.categories(this, profileId), profileId) { bands, refusals ->
                runOnUiThread {
                    if (!current()) return@runOnUiThread
                    val fresh = tubeShelves(bands)
                    Log.i(TAG, "shelf-tube: zone answered bands=${fresh.size} refused=$refusals")
                    if (fresh.isEmpty()) zoneFailed("ScenixTube discovery is unavailable right now") else {
                        applyFresh(fresh + tubeShelves(TubeRows.remembered(this, profileId)))
                        Log.i(TAG, "tube-nav: mounted ScenixTube discovery zone")
                    }
                }
            }
            else -> api.load(profileId) { rows, error ->
                if (!current()) return@load
                val fresh = parseHome(rows ?: emptyList())
                if (rows != null) lastHomeShelves = fresh
                if (fresh.isEmpty() && tubePreview == null) zoneFailed(error)
                else applyFresh(lastHomeShelves)
            }
        }
    }

    /**
     * Name the state the page just took, for a viewer who cannot see it.
     *
     * The status line is the only thing on this page that changes while a zone loads, fails or
     * arrives; with no spoken state a TalkBack viewer hears the page go quiet and cannot tell "still
     * working" from "gave up". Polite, so an announcement never interrupts a sentence already being
     * read, and a whole sentence rather than a code, because that is what is heard.
     */
    private fun announceStatus(state: String) {
        status.accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        status.contentDescription = state
    }

    /**
     * An answer that carried nothing. If the page already has shelves on it from memory, they stay —
     * a source that went quiet does not take the library away — and the strip says which sources are
     * answering instead of printing a socket's one-word complaint in the middle of the screen. The
     * retry is automatic and quiet: an add-on host that was asleep usually answers the next ask.
     */
    private fun zoneFailed(error: String?) {
        showSkeleton(false)
        if (rememberedPaint) {
            status.visibility = View.GONE
        } else {
            status.visibility = View.VISIBLE
            status.text = error?.takeIf { it.isNotBlank() } ?: "Nothing to show right now"
            announceStatus(status.text.toString())
        }
        Log.i(TAG, "shelf-perf: zone=$zone answered-nothing err=${error ?: "empty"}")
        api.sourceHealth { health ->
            if (isFinishing || isDestroyed || health == null) return@sourceHealth
            statusPill?.text = health.label()
            statusPill?.visibility = View.VISIBLE
        }
        if (zoneTries < MAX_ZONE_TRIES) {
            zoneTries++
            val asked = zone
            ticker.postDelayed({
                if (!isFinishing && !isDestroyed && zone == asked && shelves.isEmpty()) {
                    rememberedPaint = rememberedShelves().isNotEmpty()
                    askZone()
                }
            }, RETRY_MS)
        }
    }

    /**
     * Put a fresh answer on the page without moving the viewer. A shelf set that reads the same as
     * what is already painted changes nothing at all; one that moved updates only the rows that
     * changed, and the rail keeps its scroll and the tile under the remote's ring.
     */
    private fun applyFresh(list: List<Shelf>, fallbackShelf: Int = 0) {
        val started = android.os.SystemClock.elapsedRealtime()
        showSkeleton(false)
        // Announce while the line is still on the page: a state set on a hidden view is never spoken,
        // so the hide follows the announcement instead of leading it.
        announceStatus("${zoneTag(zone)} is ready")
        status.post { if (!isFinishing && !isDestroyed) status.visibility = View.GONE }
        val next = composeShelves(list)
        val wasIndex = activeShelf.coerceAtLeast(0)
        val oldShelf = shelves.getOrNull(wasIndex)
        val focusedChipLabel = shelves.getOrNull(chipViews.indexOfFirst { it.hasFocus() })?.label
        val focusedTile = currentFocus?.let { held -> tiles.any { it === held || held.parent === it } } == true
        val wasColumn = focusedColumn()
        val wasScroll = railScroll.scrollX
        val before = stampOf(shelves)
        if (before == stampOf(next)) {
            Log.i(TAG, "shelf-perf: zone=$zone refresh ms=${SystemClock.elapsedRealtime() - started} unchanged")
            return
        }
        if (oldShelf == null && next.isNotEmpty()) {
            paintShelves(next)
            return
        }
        val sameShape = shelves.size == next.size &&
            shelves.indices.all { shelves[it].label == next[it].label }
        if (sameShape) {
            // Only the rails whose titles actually moved are rebuilt.
            var changed = 0
            for (i in shelves.indices) {
                if (stampOf(listOf(shelves[i])) == stampOf(listOf(next[i]))) continue
                shelves[i] = next[i]
                changed++
                if (i == wasIndex) renderRail(next[i].cards)
            }
            restoreRail(wasIndex, wasColumn, wasScroll, focus = focusedTile)
            Log.i(
                TAG, "shelf-perf: zone=$zone refresh ms=${SystemClock.elapsedRealtime() - zoneStartedAt}" +
                    " rows-changed=$changed/${next.size} kept-place=true"
            )
            return
        }
        shelves.clear()
        shelves += next
        chips.removeAllViews()
        chipViews.clear()
        shelves.forEachIndexed { index, shelf ->
            val stop = makeChip(index, shelf)
            chipViews += stop
            chips.addView(stop)
        }
        val nextIndex = shelves.indexOfFirst { it.label == oldShelf?.label }.takeIf { it >= 0 }
            ?: fallbackShelf.coerceIn(0, shelves.lastIndex.coerceAtLeast(0))
        val newShelf = shelves.getOrNull(nextIndex)
        if (newShelf != oldShelf) renderRail(newShelf?.cards.orEmpty())
        restoreRail(nextIndex, wasColumn, wasScroll, focus = focusedTile)
        if (focusedChipLabel != null) {
            val chip = chipViews.getOrNull(shelves.indexOfFirst { it.label == focusedChipLabel })
            chip?.requestFocus()
        }
        // New rows mean new destinations in the tube child menu; an open panel redraws without moving.
        if (zone == ZONE_TUBE) leftRail.setEntries(railEntries())
        Log.i(
            TAG, "shelf-perf: zone=$zone refresh ms=${SystemClock.elapsedRealtime() - zoneStartedAt}" +
                " rows=${next.size} relaid=true"
        )
    }

    /** Put the ring and the rail back exactly where the viewer was standing. */
    private fun restoreRail(index: Int, column: Int, scroll: Int, focus: Boolean) {
        val at = index.coerceIn(0, (shelves.size - 1).coerceAtLeast(0))
        activeShelf = at
        if (tiles.isEmpty()) shelves.getOrNull(at)?.cards?.let { renderRail(it) }
        if (tiles.isEmpty()) {
            railScroll.scrollTo(scroll, 0)
        } else {
            val land = column.coerceIn(0, tiles.lastIndex)
            select(land, focus = false)
            rail.post {
                val tile = tiles.getOrNull(land) ?: return@post
                // The rail keeps its own centring rule; a refresh must not slide the wall sideways.
                railScroll.scrollTo((tile.left - app.theme.px(120f)).coerceAtLeast(0), 0)
                if (focus) tile.requestFocus()
            }
        }
        chipViews.forEachIndexed { i, chip ->
            chip.background = boxed(app.theme, i == activeShelf)
            ((chip as ViewGroup).getChildAt(0) as? TextView)?.setTextColor(
                if (i == activeShelf) Console.ink else Console.ink2
            )
        }
    }

    /** Which column of the current rail the ring is standing on, or 0 when nothing holds focus. */
    private fun focusedColumn(): Int {
        val held = currentFocus ?: return 0
        val at = tiles.indexOfFirst { it === held || (it.parent === rail && held.parent === it) }
        return if (at >= 0) at else 0
    }

    /** Home rows, narrowed by the zone: Movies keeps movies, Series keeps series, Home keeps all. */
    private fun parseHome(rows: List<BrowseRow>): List<Shelf> {
        val out = ArrayList<Shelf>()
        for (row in rows) {
            // A pack may declare that its categories are served from the top of the page, and then the
            // hub's aggregate "Browse by category" row is that same list printed a second time: the hub
            // sends a shelf per category as well (hub/rows/taste_*.js carry the identical names). Drop
            // the aggregate so one screen holds one answer. The declaration is a pack token, never a
            // theme id, so a pack that says nothing keeps every row the hub sends — which is what every
            // other theme does today.
            if (app.theme.categoriesAtTop && isCategoryRow(row)) continue
            val cards = row.items.mapNotNull { cardFor(it) }
            if (cards.isEmpty()) continue
            val label = if (row.id == "hero") "FEATURED" else shortLabel(row.title)
            out += Shelf(label, cards, row.id)
            if (out.size >= 14) break
        }
        return out
    }

    /**
     * True for a hub row that is nothing but categories: the hub marks such a row by its own id, and
     * its items say so by carrying a genre type with no artwork of their own. Reading both keeps the
     * drop working if the row is renamed or gains sibling rows of the same shape.
     */
    private fun isCategoryRow(row: BrowseRow): Boolean =
        row.id == "genres" || (row.items.isNotEmpty() && row.items.all { it.type == "genre" })

    /** ScenixTube's bands in the console's shelf shape — same labels, same tiles, one mapping. */
    private fun tubeShelves(bands: List<TubeRows.Band>): List<Shelf> {
        val out = ArrayList<Shelf>()
        for (band in bands) {
            val retained = TubeRows.isLibraryBand(band.row.id)
            val cards = band.row.items.mapNotNull { tubeCardFor(it)?.copy(retainedTubeItem = retained) }
            if (cards.isEmpty()) continue
            out += Shelf(shortLabel(band.row.title), cards, band.row.id)
        }
        return out
    }

    /**
     * A clip tile. The hub's own mapping turns clips away because a clip is not part of a library section;
     * here a clip is the whole point, so it keeps its identity and poster and opens in the player.
     */
    private fun tubeCardFor(item: Item): Card? {
        if (item.identity.isBlank() || item.title.isBlank()) return null
        // The account door is a tile like any other here; only what it opens differs.
        if (item.type == TubeRows.SIGNIN_TYPE) {
            return Card(
                identity = item.identity, title = item.title, kind = "signin",
                poster = "", backdrop = "", game = null, channel = null,
            )
        }
        val poster = item.poster ?: item.backdrop ?: ""
        return Card(
            identity = item.identity, title = item.title, kind = "video",
            poster = poster, backdrop = item.backdrop ?: poster, game = null, channel = null,
            // The three facts every other surface prints on a clip card. They are carried through as the
            // parser composed them — never re-derived from the byline here — so this zone and ShelfAdapter
            // cannot disagree about a title's channel, its views or its runtime.
            cardMeta = item.cardMeta,
            cardDuration = item.cardDuration,
            tubeItem = item,
        )
    }

    private fun cardFor(item: Item): Card? {
        if (item.identity.isBlank() || item.title.isBlank()) return null
        val kind = when (item.type) {
            "series" -> "series"
            "channel" -> return null
            "video" -> if (item.isTubeVideo) return null else "movie"
            // A category tile carries no artwork at all: the hub's category row sends the name and a
            // count with null art (hub/rows/genres.js), so it is kept as its own kind and the tile
            // prints the name instead of waiting for an image that never arrives. Treating it as a
            // movie is what made every tile in that row render as an empty plate.
            "genre" -> "category"
            else -> "movie"
        }
        if (zone == ZONE_MOVIES && kind != "movie") return null
        if (zone == ZONE_SERIES && kind != "series") return null
        val poster = item.poster ?: item.backdrop ?: ""
        return Card(
            identity = item.identity, title = item.title, kind = kind,
            poster = poster, backdrop = item.backdrop ?: poster, game = null, channel = null,
            libraryItem = item.takeUnless { it.type == "genre" },
        )
    }

    private fun parseGameRows(arr: JSONArray?): List<Shelf> {
        if (arr == null) return emptyList()
        val out = ArrayList<Shelf>()
        for (i in 0 until arr.length()) {
            val r = arr.optJSONObject(i) ?: continue
            val itemsArr = r.optJSONArray("items") ?: continue
            val cards = ArrayList<Card>()
            for (j in 0 until itemsArr.length()) {
                val o = itemsArr.optJSONObject(j) ?: continue
                val url = o.optString("playUrl")
                if (url.isBlank()) continue
                val cover = o.optString("poster").ifBlank { o.optString("backdrop") }
                val g = GameCard(
                    identity = o.optString("identity").ifBlank { "game:" + o.optString("title") },
                    title = o.optString("title"), poster = cover,
                    backdrop = o.optString("backdrop").ifBlank { cover },
                    playUrl = url, fallbackUrl = o.optString("fallbackUrl"),
                    coi = o.optBoolean("coi"), pad = o.optBoolean("pad"),
                    kb = o.optBoolean("kb", true), touch = o.optBoolean("touch"),
                    ua = o.optString("ua"), desc = o.optString("desc"),
                    category = r.optString("title"),
                )
                cards += Card(g.identity, g.title, "game", g.poster, g.backdrop, g, null)
            }
            if (cards.isNotEmpty()) out += Shelf(shortLabel(r.optString("title")), cards)
        }
        return out
    }

    private fun parseLive(channels: List<LiveChannel>): List<Shelf> {
        // Group by the hub's own categories; a household with kids does not need an adult group
        // surfaced here even when a profile's scope still carries one.
        val skip = listOf("adult", "xxx", "porn", "latenight", "late night", "juicy")
        val byGroup = LinkedHashMap<String, MutableList<Card>>()
        for (c in channels) {
            if (c.name.isBlank() || c.identity.isBlank()) continue
            val group = (c.groups.firstOrNull { it.isNotBlank() } ?: c.group.ifBlank { "CHANNELS" })
            if (skip.any { group.contains(it, ignoreCase = true) }) continue
            byGroup.getOrPut(shortLabel(group)) { ArrayList() } += Card(
                identity = c.identity, title = c.name, kind = "channel",
                poster = c.logo, backdrop = "", game = null, channel = c,
            )
        }
        return byGroup.entries.take(14).map { Shelf(it.key, it.value) }
    }

    /** Long shelf names become one uppercase word, as the reference prints them. */
    private fun shortLabel(title: String): String {
        val t = title.trim()
        return when {
            t.startsWith("Play now", true) -> "CONTROLLER"
            t.contains("Racing", true) -> "RACING"
            t.contains("Fighting", true) -> "FIGHTING"
            t.contains("classics", true) -> "CLASSICS"
            t.contains("Web", true) -> "WEB"
            t.contains("Retro", true) || t.contains("arcade", true) -> "ARCADE"
            t.contains("Every", true) -> "ALL PORTS"
            t.contains("Highlight", true) -> "FEATURED"
            t.equals("Continue watching", true) -> "CONTINUE WATCHING"
            else -> t.uppercase(Locale.US).let { if (it.length <= 12) it else it.split(' ').first() }
        }
    }

    /**
     * The strip must never print the same word twice. [shortLabel] collapses a long hub row title to
     * one word, which quietly merges different rows - "Popular on Netflix" and "Popular this week"
     * both become POPULAR - and a strip reading POPULAR · POPULAR · FEATURED · FEATURED tells the
     * viewer nothing about what either tab opens. A repeated label therefore borrows the next word of
     * its own title; only when even that collides does it take a number.
     */
    private fun distinctLabels(shelves: List<Shelf>): List<Shelf> {
        val seen = HashMap<String, Int>()
        return shelves.map { shelf ->
            val base = shortLabel(shelf.label)
            var label = base
            if ((seen[base] ?: 0) > 0) {
                val extra = shelf.label.split(' ').drop(1)
                    .firstOrNull { it.isNotBlank() && !it.all { c -> !c.isLetterOrDigit() } }
                    ?.let { shortLabel(it) }
                if (extra != null && extra != base) label = "$base $extra"
            }
            val n = (seen[label] ?: 0) + 1
            seen[label] = n
            shelf.copy(label = if (n > 1) "$label ${n - 1}" else label)
        }
    }

    // ---- the strip and rail ---------------------------------------------------------------------

    private fun buildShelves(list: List<Shelf>) {
        // A zone switch rebuilds the strip around index 0 again; without this, setShelf(0) would
        // see "same shelf" and leave the PREVIOUS zone's tiles standing on the rail.
        activeShelf = -1
        paintShelves(composeShelves(list))
    }

    /** What a zone answer becomes on screen: the merged ALL row plus the capped, distinctly named rows. */
    private fun composeShelves(list: List<Shelf>): List<Shelf> {
        // A rail is a wall of hand-built views with live image loads; inflating every card of
        // every shelf at once (a Home ALL can reach three hundred) stalls the first focus event
        // long enough to look like an ANR. The rail only ever shows a screenful, so each shelf is
        // capped here - deeper rows keep their "see all" depth on the hub, the browser page does
        // not need it.
        val layout = com.scenix.tv.sdk.ThemeScreenContract.home.presentation.getJSONObject("focusedHub")
        val perShelf = layout.getInt("itemsPerShelf")
        val perShelfInAll = layout.getInt("itemsFromEachInAll")
        val localTube = tubePreview.takeIf { zone == ZONE_HOME }
        val catalog = if (localTube == null) list else list.filterNot { it.rowId == TubeRows.HOME_ROW }
        val capped = distinctLabels(catalog.map { shelf ->
            if (shelf.cards.size <= perShelf) shelf else shelf.copy(cards = shelf.cards.take(perShelf))
        })
        val all = LinkedHashMap<String, Card>()
        for (shelf in capped) {
            for (card in shelf.cards.take(perShelfInAll)) {
                all.putIfAbsent(card.identity, card)
            }
        }
        val out = ArrayList<Shelf>()
        if (all.isNotEmpty()) out += Shelf("ALL", all.values.toList())
        localTube?.let { out += it }
        out += capped
        return out
    }

    /**
     * A structural stamp of a row set: which rows there are, and which titles stand in them. Two equal
     * stamps mean a fresh answer carries the very shelves the viewer is looking at, so the page may be
     * left exactly where it is — no relayout, no moved ring, no flicker under the thumb.
     */
    private fun stampOf(list: List<Shelf>): String =
        list.joinToString(";") { shelf ->
            shelf.label + ":" + shelf.cards.joinToString(",") { card ->
                val item = card.libraryItem
                if (item == null) card.identity else
                    "${card.identity}/${item.inList}/${item.progress?.positionMs}/${item.progress?.durationMs}"
            }
        }

    /** Lay the strip and the first rail out from an already-composed row set. */
    private fun paintShelves(final: List<Shelf>) {
        shelves.clear()
        shelves += final
        chips.removeAllViews()
        chipViews.clear()
        val theme = app.theme
        chips.addView(shoulder("L1"))
        shelves.forEachIndexed { index, shelf ->
            val stop = makeChip(index, shelf)
            chipViews += stop
            chips.addView(stop)
        }
        chips.addView(shoulder("R1"))
        status.visibility = View.GONE
        setShelf(0, focusRail = focusRequested, keepIndex = -1)
    }

    private var focusRequested = true

    private fun shoulder(label: String): View {
        val theme = app.theme
        val chip = Views.text(app, "badge", 10f, Console.ink3, label, bold = true, gravity = Gravity.CENTER).apply {
            background = Views.rounded(Color.TRANSPARENT, theme.px(999f), theme.px(1f), Console.line)
        }
        chip.alpha = 0.75f
        return chip.apply {
            val lp = LinearLayout.LayoutParams(theme.px(30f), theme.px(30f))
            lp.marginStart = theme.px(8f)
            lp.marginEnd = theme.px(8f)
            layoutParams = lp
        }
    }

    private fun makeChip(index: Int, shelf: Shelf): View {
        val theme = app.theme
        val stop = FrameLayout(this).apply {
            id = View.generateViewId()
            isFocusable = true
            isClickable = true
            contentDescription = "${shelf.label} shelf"
            setPadding(theme.px(16f), theme.px(9f), theme.px(16f), theme.px(9f))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { marginEnd = theme.px(6f) }
            setOnClickListener { setShelf(index, focusRail = true, keepIndex = -1) }
            setOnFocusChangeListener { _, focused ->
                // A chip gaining focus while the rail is being repainted is Android's own
                // default-focus restore, not the viewer climbing to the strip - ignore it.
                if (focused && !repaintingRail) {
                    setShelf(index, focusRail = false, keepIndex = -1)
                    chipScroll.smoothScrollTo((left - theme.px(90f)).coerceAtLeast(0), 0)
                }
            }
        }
        val label = Views.text(
            app, "meta", 14f, if (index == activeShelf) Console.ink else Console.ink2,
            shelf.label.uppercase(Locale.US), bold = true, gravity = Gravity.CENTER,
        ).apply { letterSpacing = 0.08f }
        stop.addView(label, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { gravity = Gravity.CENTER })
        stop.background = boxed(theme, index == activeShelf)
        return stop
    }

    private fun boxed(theme: com.scenix.tv.core.Theme, active: Boolean) =
        if (active) Views.rounded(Color.TRANSPARENT, theme.px(999f), theme.px(2f), Console.lineStrong) else null

    /**
     * Show one shelf's tiles. `keepIndex` >= 0 lands focus on that column of the new row (the
     * up/down wall-walk); focusRail means the rail takes focus now; -1 with no rail focus is what
     * a chip being focused calls, so the strip keeps its own focus.
     */
    private fun setShelf(index: Int, focusRail: Boolean, keepIndex: Int) {
        if (index !in shelves.indices) return
        val changed = index != activeShelf
        activeShelf = index
        val theme = app.theme
        chipViews.forEachIndexed { i, chip ->
            chip.background = boxed(theme, i == index)
            ((chip as ViewGroup).getChildAt(0) as? TextView)?.setTextColor(if (i == index) Console.ink else Console.ink2)
        }
        // The boxed tab travels with the walk. A wall-walk or L1/R1 step repaints the box onto a
        // chip that can sit off-screen — then the viewer has no idea which row they are on. The
        // strip shifts with the same grammar as the tile rows: bring the boxed tab back into view.
        if (changed) {
            val stop = chipViews.getOrNull(index)
            if (stop != null) {
                chipScroll.post {
                    chipScroll.smoothScrollTo((stop.left - theme.px(90f)).coerceAtLeast(0), 0)
                }
            }
        }
        if (changed || tiles.isEmpty()) {
            renderRail(shelves[index].cards)
            select(keepIndex.coerceAtLeast(0), focus = false)
        }
        if (focusRail && tiles.isNotEmpty()) {
            // Take the focus NOW: emptying the rail mid-key leaves the window's default focus
            // to land on the first chip, and a focused chip switches the shelf back - the walk
            // would undo itself. The posted retry is only the safety net for pre-layout misses.
            val land = keepIndex.coerceAtLeast(0).coerceAtMost(tiles.lastIndex)
            tiles[land].requestFocus()
            rail.post { if (!railScroll.hasFocus()) focusTile(land) }
        }
    }

    // While the rail empties, Android restores default focus to the FIRST focusable view in
    // tree order - a chip - and a focused chip would switch the shelf back mid-walk.
    private var repaintingRail = false

    private fun renderRail(items: List<Card>) {
        fitTubeRail(items.any { it.tubeItem != null })
        repaintingRail = true
        rail.removeAllViews()
        tiles.clear()
        items.forEachIndexed { index, item ->
            val tile = makeTile(index, item)
            tiles += tile
            rail.addView(tile)
        }
        val firstId = tiles.firstOrNull()?.id ?: View.NO_ID
        chipViews.forEach { it.nextFocusDownId = firstId }
        val activeChip = chipViews.getOrNull(activeShelf)
        tiles.forEach { tile ->
            tile.nextFocusUpId = activeChip?.id ?: railScroll.id
            tile.nextFocusDownId = View.NO_ID
        }
        profileChip?.nextFocusDownId = activeChip?.id ?: firstId
        repaintingRail = false
    }

    /** Console shelf navigation uses its own focus targets and the shared Tube card geometry. */
    private fun makeTile(index: Int, item: Card): View {
        val theme = app.theme
        val tube = item.tubeItem != null
        val tubeAction = (item.tubeItem ?: item.libraryItem)?.takeIf { TubeRows.videoIdOf(it) != null }
        val (width, artHeight) = if (tube) tubeTileSize() else
            theme.px(theme.packInt("tileWidth", 192).toFloat()) to theme.px(theme.packInt("tileHeight", 256).toFloat())
        val band = if (tube) TubeCardLayout.captionHeight(theme) else 0
        val height = artHeight + band
        // A screen reader hears the same three facts the eye gets; a hub tile is announced exactly as before.
        val say = if (item.tubeItem != null) {
            listOf(item.title, TubeCardLayout.byline(item.cardMeta), item.cardDuration, "Play video")
                .filter { it.isNotBlank() }.joinToString(". ")
        } else if (item.kind == "category") "Browse ${item.title}" else "${item.title}. Open details"
        val outerPad = theme.focusGlowInsetSm
        val radius = theme.px(4f)
        val root = FrameLayout(this).apply {
            id = View.generateViewId()
            isFocusable = true
            isClickable = true
            clipChildren = false
            clipToPadding = false
            contentDescription = when {
                tubeAction != null -> "$say · Hold for options"
                item.libraryItem != null -> CardActions.announcement(app, profileId, item.libraryItem, say)
                else -> say
            }
            layoutParams = LinearLayout.LayoutParams(width, height).apply {
                marginEnd = if (tube) theme.tubeTileGapPx() else theme.px(theme.packInt("tileGap", 18).toFloat())
            }
        }
        val halo = View(this)
        root.addView(halo, FrameLayout.LayoutParams(width + outerPad * 2, height + outerPad * 2).apply {
            leftMargin = -outerPad
            topMargin = -outerPad
        })
        val art = ImageView(this).apply {
            scaleType = if (tube) ImageView.ScaleType.FIT_CENTER else ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(Console.surface)
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(v: View, o: android.graphics.Outline) {
                    o.setRoundRect(0, 0, v.width, v.height, radius.toFloat())
                }
            }
        }
        root.addView(art, FrameLayout.LayoutParams(width, artHeight))
        val progress = item.libraryItem?.progress
        if (progress != null && progress.positionMs > 0L && progress.fraction > 0f) {
            val track = FrameLayout(this).apply { setBackgroundColor(Console.line) }
            track.addView(View(this).apply { setBackgroundColor(theme.brand) },
                FrameLayout.LayoutParams((width * progress.fraction).toInt().coerceAtLeast(1),
                    ViewGroup.LayoutParams.MATCH_PARENT))
            root.addView(track, FrameLayout.LayoutParams(width, theme.px(5f), Gravity.BOTTOM))
        }
        if (item.kind == "channel") {
            // Channel tiles are logos on a plate, not posters; CENTER_CROP would guillotine a wordmark.
            art.scaleType = ImageView.ScaleType.FIT_CENTER
            art.setPadding(theme.px(14f), theme.px(14f), theme.px(14f), theme.px(14f))
        }
        if (item.kind == "category") paintCategoryTile(root, art, item.title, width, artHeight)
        else BrowseImages.load(art, item.poster.ifBlank { item.backdrop }, width)
        val keyline = View(this).apply {
            visibility = View.INVISIBLE
            background = Views.ring(Color.argb(150, 255, 255, 255), radius, theme.px(2f))
        }
        // The ring frames the ART, not the caption band under it — the same treatment a shelf card takes
        // everywhere else, where the poster is the thing the focus box belongs to.
        root.addView(keyline, FrameLayout.LayoutParams(width, artHeight))
        if (tube) {
            val (title, byline) = TubeCardLayout.caption(root, app, artHeight)
            title.text = item.title
            val label = TubeCardLayout.byline(item.cardMeta)
            byline.text = label
            byline.visibility = if (label.isBlank()) View.GONE else View.VISIBLE
            if (item.cardDuration.isNotBlank()) {
                val duration = TubeCardLayout.duration(app).apply { text = item.cardDuration }
                root.addView(duration, TubeCardLayout.durationPosition(theme, band))
            }
        }
        if (tubeAction != null) {
            var savedOnCard = tubeAction.identity.startsWith("yt:") && tubeAction.inList
            root.setOnLongClickListener {
                CardActions.tubeSheet(this, app, profileId, tubeAction, savedByHub = savedOnCard) { saved ->
                    savedOnCard = tubeAction.identity.startsWith("yt:") && saved
                    if (zone == ZONE_TUBE) refreshTubeLibraryShelves()
                }
            }
        } else item.libraryItem?.let { libraryItem ->
            root.setOnLongClickListener {
                val continuing = shelves.firstOrNull { it.rowId == "continue" }?.cards
                    ?.firstOrNull { it.identity == libraryItem.identity }?.libraryItem
                CardActions.holdSheet(this, app, api, profileId, continuing ?: libraryItem,
                    canDismissContinue = continuing != null)
            }
        }
        Focus.attach(
            root,
            halo,
            app,
            radius,
            scale = true,
            elevate = false,
            glowInset = outerPad,
            scaleTo = 1.1f,
            onClick = { open(item) },
            onFocus = { focused ->
                keyline.visibility = if (focused) View.VISIBLE else View.INVISIBLE
                if (focused) {
                    focusSettled = true
                    select(index, focus = true)
                    // Focus can arrive before the fresh rail is measured (the walk grabs it
                    // synchronously); defer the centering to after layout so root.left is real.
                    root.post { railScroll.smoothScrollTo((root.left - theme.px(120f)).coerceAtLeast(0), 0) }
                }
            },
            arrow = { key ->
                when (key) {
                    // The row walk. UP/DOWN change WHICH shelf is showing - the strip follows and
                    // the same column of tiles stays under the thumb - without a trip to the strip.
                    KeyEvent.KEYCODE_DPAD_UP -> stepShelf(-1, index)
                    KeyEvent.KEYCODE_DPAD_DOWN -> stepShelf(1, index)
                    // The left end of a row is the panel door, not a wrap-around.
                    KeyEvent.KEYCODE_DPAD_LEFT -> if (index == 0) {
                        leftRail.open(zone); true
                    } else false
                    else -> false
                }
            },
        )
        root.isFocusableInTouchMode = true
        return root
    }

    /**
     * A category tile IS its artwork. The hub's category row sends the category's name and a count with
     * null art (hub/rows/genres.js), so an empty plate read as a broken card. The tile is painted here
     * in the language the home shelves already speak for the same tiles: a diagonal wash keyed to the
     * name, so every shelf shows the same category in the same colours, with the name set inside it.
     */
    private fun paintCategoryTile(host: FrameLayout, art: ImageView, title: String, width: Int, height: Int) {
        var hash = 0
        for (c in title.lowercase()) hash = (hash * 31 + c.code) % 360
        val hue = hash.toFloat()
        // Retag the recycled views first, so a late image callback for the card this view used to hold
        // cannot show through the colour plate.
        art.tag = "category:" + title
        art.setImageDrawable(null)
        art.setBackgroundColor(Color.TRANSPARENT)
        art.background = GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            intArrayOf(
                Color.HSVToColor(floatArrayOf(hue, 0.55f, 0.78f)),
                Color.HSVToColor(floatArrayOf((hue + 42f) % 360f, 0.80f, 0.42f)),
            ),
        )
        host.addView(
            TextView(this).apply {
                text = title
                setTextColor(Color.WHITE)
                gravity = Gravity.CENTER
                maxLines = 2
                setPadding(app.theme.px(16f), 0, app.theme.px(16f), 0)
                setShadowLayer(app.theme.px(10f).toFloat(), 0f, app.theme.px(2f).toFloat(),
                    app.theme.colorOr("scrim", Color.argb(160, 0, 0, 0)))
                setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, height * 0.22f)
            },
            FrameLayout.LayoutParams(width, height),
        )
    }

    /* Same percent as the feed screen: one profile knob, every tube rail obeys it. */
    private fun tubeTileSize(): Pair<Int, Int> {
        val pct = app.prefs.tubeCardPercent() / 100f
        val (width, height) = app.theme.tubeTilePx(resources.displayMetrics.widthPixels)
        return Pair(Math.round(width * pct), Math.round(height * pct))
    }

    private fun fitTubeRail(tube: Boolean) {
        val host = railHost ?: return
        val theme = app.theme
        val baseHeight = theme.px(theme.packInt("railHeight", 306).toFloat())
        val height = if (tube) {
            val baseArt = theme.px(theme.packInt("tileHeight", 256).toFloat())
            maxOf(0, baseHeight - baseArt) + tubeTileSize().second + TubeCardLayout.captionHeight(theme)
        } else baseHeight
        val layout = host.layoutParams as? FrameLayout.LayoutParams ?: return
        if (layout.height == height) return
        layout.height = height
        host.layoutParams = layout
    }

    /** Move one shelf up/down keeping the viewer's column. Ends hold so the walk feels bounded. */
    private fun stepShelf(direction: Int, column: Int): Boolean {
        val next = activeShelf + direction
        if (next !in shelves.indices) return true   // consumed: the wall ends here, don't escape focus
        setShelf(next, focusRail = true, keepIndex = column)
        return true
    }

    private fun focusTile(index: Int, tries: Int = 0) {
        val tile = tiles.getOrNull(index) ?: return
        if (tile.requestFocus()) return
        if (tries < 40) rail.postDelayed({ focusTile(index, tries + 1) }, 60L)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && !focusSettled && tiles.isNotEmpty()) {
            rail.postDelayed({ if (!focusSettled) focusTile(selected.coerceAtMost(tiles.lastIndex)) }, 120L)
        }
    }

    private fun select(index: Int, focus: Boolean) {
        val items = shelves.getOrNull(activeShelf)?.cards ?: return
        if (items.isEmpty()) return
        selected = index.coerceIn(0, items.lastIndex)
        val item = items[selected]
        selectedCard = item
        if (item.backdrop.isNotBlank()) setStage(item.backdrop) else setStage(item.poster)
    }

    private fun setStage(url: String?) {
        if (url.isNullOrBlank()) return
        val generation = ++stageGeneration
        val target = stageBack
        val fadeMs = app.theme.token("hero", "rotateFadeMs", 260.0).toLong().coerceIn(80L, 600L)
        BrowseImages.load(target, url, app.theme.px(1440f)) { ok ->
            if (!ok || generation != stageGeneration) return@load
            target.animate().cancel()
            stageFront.animate().cancel()
            if (!app.theme.motionEnabled) {
                stageFront.alpha = 0f
                target.alpha = 1f
            } else {
                stageFront.animate().alpha(0f).setDuration(fadeMs).start()
                target.animate().alpha(1f).setDuration(fadeMs).start()
            }
            val previous = stageFront
            stageFront = target
            stageBack = previous
        }
    }

    // ---- actions ------------------------------------------------------------------------------

    private fun open(item: Card) {
        when (item.kind) {
            "game" -> item.game?.let { g -> if (BuildConfig.FEATURE_GAMES) runCatching {
                startActivity(
                    Intent("com.scenix.tv.action.game-hub").setPackage(packageName)
                        .putExtra("identity", g.identity)
                        .putExtra("title", g.title)
                        .putExtra("poster", g.poster)
                        .putExtra("backdrop", g.backdrop)
                        .putExtra("url", g.playUrl)
                        .putExtra("fallback", g.fallbackUrl)
                        .putExtra("coi", g.coi)
                        .putExtra("pad", g.pad)
                        .putExtra("kb", g.kb)
                        .putExtra("touch", g.touch)
                        .putExtra("desktopUa", g.ua == "desktop")
                        .putExtra("desc", g.desc)
                        .putExtra("category", g.category)
                        .putExtra("profile", profileId)
                )
            } }
            "signin" -> openTubeAccount()
            // A clip from the ScenixTube zone: the player page, opened on this clip rather than on a grid,
            // which is the same link path a shared watch URL already takes.
            "video" -> item.tubeItem?.let { source ->
                val clip = if (item.retainedTubeItem) {
                    TubeLibrary.retainedForPlayback(this, profileId, source) ?: run {
                        loadZone(focus = true)
                        return
                    }
                } else source
                startActivity(PlayerActivity.tubeIntent(this, profileId, clip, resume = zone == ZONE_TUBE))
            }
            "channel" -> startActivity(
                Intent(this, PlayerActivity::class.java)
                    .putExtra(PlayerActivity.EXTRA_PROFILE, profileId)
                    .putExtra(PlayerActivity.EXTRA_IDENTITY, item.identity)
                    .putExtra(PlayerActivity.EXTRA_TYPE, "channel")
                    .putExtra(PlayerActivity.EXTRA_TITLE, item.title)
                    .putExtra(PlayerActivity.EXTRA_POSTER, item.poster)
            )
            // A category tile opens that category's own list - the same door the home shelves open for
            // the same tiles - and never a detail page for an identity nobody can play.
            "category" -> {
                val intent = Intent(this, SectionActivity::class.java)
                    .putExtra(SectionActivity.EXTRA_PROFILE, profileId)
                    .putExtra(SectionActivity.EXTRA_TITLE, item.title)
                if (item.identity.startsWith("catalog:")) {
                    val rest = item.identity.removePrefix("catalog:")
                    intent.putExtra(SectionActivity.EXTRA_ADDON, rest.substringBefore(':'))
                    intent.putExtra(SectionActivity.EXTRA_CATALOG, rest.substringAfter(':', ""))
                } else {
                    intent.putExtra(SectionActivity.EXTRA_GENRE, item.title)
                }
                startActivity(intent)
            }
            else -> startActivity(
                Intent(this, DetailActivity::class.java)
                    .putExtra(DetailActivity.EXTRA_PROFILE, profileId)
                    .putExtra(DetailActivity.EXTRA_IDENTITY, item.identity)
                    .putExtra(DetailActivity.EXTRA_TITLE, item.title)
            )
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        when (keyCode) {
            KeyEvent.KEYCODE_MENU -> {
                if (CardActionSheet.isOpen()) return true
                // The legend at the foot of this page reads "≡ SECTIONS", and for two builds MENU
                // opened Settings instead - a key that promises one door and walks you through
                // another. MENU now does what the legend says: it opens the same zone panel that
                // pressing LEFT on the first tile opens. Settings stays where it always was, as a
                // door inside that panel and in the top bar.
                leftRail.open(zone)
                return true
            }
            KeyEvent.KEYCODE_BUTTON_L1 -> {
                if (shelves.isNotEmpty()) setShelf((activeShelf - 1 + shelves.size) % shelves.size, focusRail = true, keepIndex = -1)
                return true
            }
            KeyEvent.KEYCODE_BUTTON_R1 -> {
                if (shelves.isNotEmpty()) setShelf((activeShelf + 1) % shelves.size, focusRail = true, keepIndex = -1)
                return true
            }
            KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                selectedCard?.let { open(it) }
                return true
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onBackPressed() {
        if (CardActionSheet.isOpen()) {
            CardActionSheet.close()
            return
        }
        if (leftRail.isOpen) {
            leftRail.close()
            rail.post { focusTile(selected.coerceAtMost(tiles.lastIndex)) }
            return
        }
        if (zone != ZONE_HOME) {
            setZone(ZONE_HOME)
            return
        }
        super.onBackPressed()
    }

    private fun startClock() {
        val tick = object : Runnable {
            override fun run() {
                clock.text = clockFormat.format(Date())
                ticker.postDelayed(this, 30_000L)
            }
        }
        clockTick = tick
        ticker.postDelayed(tick, 30_000L)
    }

    override fun onDestroy() {
        clockTick?.let { ticker.removeCallbacks(it) }
        super.onDestroy()
    }

    companion object {
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_ZONE = "zone"
        const val EXTRA_TUBE_HOME = "tube_home"
        const val ZONE_HOME = "home"
        const val ZONE_MOVIES = "movies"
        const val ZONE_SERIES = "series"
        const val ZONE_GAMES = "games"
        const val ZONE_LIVE = "live"

        /** ScenixTube as a room of this console. The id is the shared route every door already uses. */
        const val ZONE_TUBE = TubeRows.TAB

        private fun zoneTag(zone: String): String = when (zone) {
            ZONE_MOVIES -> "MOVIES"
            ZONE_SERIES -> "SERIES"
            ZONE_GAMES -> "GAMES"
            ZONE_LIVE -> "LIVE TV"
            ZONE_TUBE -> "SCENIXTUBE"
            else -> "HOME"
        }

        /** The prefix every load-timing line from this page carries, for an adb walk of the television. */
        private const val TAG = "ScenixShelf"

        /** How many extra asks a zone gets when it answered with nothing. A source that is asleep usually answers the second one. */
        private const val MAX_ZONE_TRIES = 2
        private const val RETRY_MS = 6_000L
    }
}
