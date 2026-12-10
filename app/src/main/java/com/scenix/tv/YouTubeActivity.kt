package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.CardActionSheet
import com.scenix.tv.core.HomeLayoutSpec
import com.scenix.tv.core.Item
import com.scenix.tv.core.LeftRail
import com.scenix.tv.core.TopNav
import com.scenix.tv.core.TubeProfile
import com.scenix.tv.core.Progress
import com.scenix.tv.core.Screens
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Views
import com.scenix.tv.core.YtCard
import com.scenix.tv.core.YtFeed
import com.scenix.tv.core.YtFeedSpec
import com.scenix.tv.core.YouTubeTubePlugin
import com.scenix.tv.core.PhonePairing
import com.scenix.tv.core.TubeLibrary
import com.scenix.tv.core.TubeCardLayout
import com.scenix.tv.core.TubeRows
import com.scenix.tv.core.TubeTopics

/**
 * ScenixTube inside the Scenix TV app — ad-free YouTube that keeps this app's own look.
 *
 * The screen opens onto CONTENT: a column of real YouTube shelves for a category, with search as a
 * secondary action. Cards are pulled keyless from Innertube by [YouTubeTubePlugin] (search/browse, no
 * account, no Google services).
 *
 * This page does not play anything itself. Every press — a card in a shelf, a slide on the stage, a tile
 * in the console zone, a shared watch link — is handed to [PlayerActivity] through
 * [openTubeInDefaultPlayer], which is the household's ONE player: the same surface, chrome, transport and
 * menus a library film opens. That is the owner's ruling of 2026-11-22 — one player, one chrome, one
 * menu. The second inline player this file used to carry was deleted rather than kept in step with the
 * real one, because every transport bug existed twice while both were alive.
 *
 * Inside this screen the viewer is browsing, so the navigation feels like YouTube's TV app: the pack's own
 * top bar, its left-hand sections panel, and the shelves this screen can answer. What it does NOT do is
 * wear YouTube's clothes: every plate, ring and rail here is drawn from the active Scenix theme pack, the
 * same grammar the home page and the film player use, so Game, Dark, Kids, Scene and Ember each look like
 * themselves.
 *
 * Scenix keeps exactly ONE door here — the first row of that panel, the Scenix mark labelled "Scenix
 * Home" — plus BACK, which peels off one layer at a time: menu, then search, then this whole screen.
 * Nothing from Scenix's own rails is mixed into the YouTube shelves; one app, one voice per screen, and
 * one obvious way out.
 */
class YouTubeActivity : Activity() {

    private lateinit var app: AppContext
    // Carries the person watching into every Innertube ask, so a Kid profile is gated at the source rather
    // than filtered after the fact.
    private val tube by lazy { YouTubeTubePlugin(applicationContext, profileId) }
    /** The hub's read-only browse API. The shelf tile needs it for its artwork queue and its long-press
     *  sheet; ScenixTube's own content never travels through it. */
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }


    private var category = TubeTopics.HOME
    private var cards: List<YtCard> = emptyList()
    private var query = ""
    /** The honest one-line state under the heading, kept so a screen rebuild can repeat it. */
    private var lastNote = ""

    /** Stale-response guards: the newest feed/search/play request is the only one allowed to paint. */
    private var feedGen = 0

    // Browse-screen views, rebuilt whenever the screen is (re)shown.
    /** The box the skeleton and the empty state are painted into; the grid itself is its own scroller. */
    private var feedBox: FrameLayout? = null
    private var busyView: View? = null
    private var emptyView: View? = null
    private var recentSearchView: View? = null
    /** The home page's stack of shelves, and the grid a search answer uses instead of them. */
    private var shelvesScroll: ScrollView? = null
    /**
     * The column the rail bands live in. Held because the band set is not knowable when the page is built:
     * [tube.feedCategories] answers nothing until the profile band is resolved, so a page built before that
     * answer had four local bands and no section rows at all — measured 2026-11-21 as "content bhi limited
     * load ho raha hai", a ScenixTube home with two rails on it. A section that arrives later is mounted
     * into this column instead of being dropped.
     */
    private var shelfColView: LinearLayout? = null
    private var gridScroll: View? = null
    /**
     * ScenixTube's own search: the same letter plates native search stands on ([LetterPad]), mounted
     * beside the answer grid so the letters and what they found are read together. It is built when
     * search is opened and thrown away with the page, never a second keyboard.
     */
    private var pad: com.scenix.tv.core.LetterPad? = null
    private var padColumn: LinearLayout? = null
    private var padField: TextView? = null

    /** The pad's query line, kept beside the plates so a rebuild can put both back together. */
    private var padShell: View? = null

    /** True while search is the surface being shown, so a rebuilt page re-mounts the pad instead of losing it. */
    private var searchOpen = false
    /**
     * The row that carries the search answer (letter pad + grid). It is a WEIGHTED sibling of the shelf
     * column, and nothing ever toggled its visibility: on a 1080-tall window the two split the leftover
     * space in half, so the ScenixTube home was drawn in a 480-px strip with the search strip's empty
     * half underneath it — measured 2026-11-21 as "only the Continue watching row shows and the rest of
     * the page is empty". One of the two surfaces is on screen at a time; this is the one that was left on.
     */
    private var searchRowView: LinearLayout? = null
    private var statusLine: TextView? = null
    private val chipFor = LinkedHashMap<String, View>()
    private var topicBar: HorizontalScrollView? = null
    private val topicForBand = HashMap<String, String>()
    private val requestedTopics = HashSet<String>()

    // ---- YouTube mode's own menu -----------------------------------------------------------------
    /**
     * The slide-out menu of YouTube mode. It lives INSIDE this screen — a layer over the grid rather
     * than another Activity — because the way back to Scenix has to cost nothing: finishing this
     * activity reveals the Scenix home that is already alive underneath it, instead of building a
     * second one.
     */
    /** The household's own left-hand sections panel, mounted from the shared component. */
    private var leftRail: LeftRail? = null
    /** Where the thumb stood before the menu opened, so closing hands it straight back. */
    private var guideReturn: View? = null

    /** Guards the category rails the way [feedGen] guards the grid: a newer screen drops older answers. */
    private var railGen = 0

    // ---- sign-in, in the rails ---------------------------------------------------------------------
    /** The plate a viewer presses for a code, and the sheet a code turns into. */
    private var signInPlate: TextView? = null
    /** Whether this launch came in through the account door, and whether that has been honoured yet. */
    private var signInRequested = false
    private var signInHonoured = false
    private var searchRequested = false
    private var searchHonoured = false
    /** True when the console shelf page opened this page as its ScenixTube zone. */
    private var enteredFromZone = false
    private var focusDiscovery = false
    private val discoveryLoading = "Loading ScenixTube…"
    private val localRailKeys get() = TubeRows.order(kidsProfile(), false, emptyList())
    private var signInQr: ImageView? = null

    /** A band's root view, so an empty band can step out of the layout instead of holding a row open. */
    private val railBands = LinkedHashMap<String, View>()

    /** The grid the search answers and a chosen section fill, when the hub's rail is not being used. */
    private var feedRail: RecyclerView? = null

    private var accountEnabled = false
    private var accountLocked = false
    private var accountTitle: String? = null
    private var accountBusy = false
    private var accountAsked = false
    private data class AccountPairing(val poll: String, val expiresAt: Long)
    private var accountPairing: AccountPairing? = null
    private var pollTask: Runnable? = null
    private var signInQrRow: View? = null
    private var authGen = 0
    private var subscriptionCards = emptyList<YtCard>()
    private var subscriptionError: String? = null

    /** Whose lists these are. Watch later and History are kept per profile on this television. */
    private var profileId: String = ""

    /** The shelves on this page, in the order a viewer is meant to read them. */
    private val railKeys = ArrayList<String>()
    /**
     * The rails themselves. Each one is the hub's own shelf adapter — [ShelfAdapter] is "the one card every
     * look at a title uses". The pack's `cards.tube` geometry and the current viewer's scale apply to the
     * same card in Home, ScenixTube search, and the player’s up-next rail.
     */
    private val railRails = LinkedHashMap<String, RecyclerView>()
    /** The card a rail tile is showing, by video id, so the hub tile can route back into the tube player. */
    private val tubeCards = HashMap<String, YtCard>()
    /** Which band the thumb last stood in, and on which view: what makes UP/DOWN mean "one band over". */
    private var lastRailTile: View? = null
    private var lastRailKey: String = ""
    /** The stage this home opens with, built from the clip this television stopped last. */
    private var heroView: View? = null
    // The home page's own composition: the pack's structural surface (billboard, focused hub, glass
    // cards …) and the hub's top bar, both built by the classes every other Scenix page uses. Nothing
    // here is tube-specific furniture; changing the active pack moves this page with it.
    private var homeSurface: HomeSurface? = null
    private var navBar: View? = null
    private var heroSlides: List<Item> = emptyList()
    /** Whether this page has already asked the backend what the household installed. */
    private var tubeCapsAsked = false
    private var tubeLive = false
    private var tubeGames = true
    private var heroIndex = 0
    private var navAnchorId = View.NO_ID
    private val railNotes = LinkedHashMap<String, TextView>()
    /** A catalogue row is titled by YouTube itself, not by a label table in this file. */
    private val railHeads = LinkedHashMap<String, TextView>()

    /** Main-thread handler for the search debounce and the sign-in poll: one per screen, not per timer. */
    private val ui = Handler(Looper.getMainLooper())
    private var tubeSyncActive = false
    private val tubeSync = object : Runnable {
        override fun run() {
            syncTubeLibrary()
            ui.postDelayed(this, 30_000L)
        }
    }

    override fun onResume() {
        super.onResume()
        tubeSyncActive = true
        tubeSync.run()
    }

    override fun onPause() {
        tubeSyncActive = false
        ui.removeCallbacks(tubeSync)
        super.onPause()
    }

    private fun syncTubeLibrary() {
        val profile = profileId
        TubeLibrary.sync(this, profile) { changed ->
            if (changed && tubeSyncActive && !isFinishing && !isDestroyed && profileId == profile) {
                loadLocalRails()
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = (application as ScenixApp).ctx
        // The rails and the home page already carry the profile through an extra; Watch later and
        // History are scoped by it, so two people on one television keep two lists.
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        signInRequested = intent?.getBooleanExtra(EXTRA_SIGN_IN, false) == true
        searchRequested = intent?.getBooleanExtra(EXTRA_ASK_SEARCH, false) == true
        enteredFromZone = intent?.getStringExtra(EXTRA_ENTRY) == ENTRY_ZONE
        // Who is watching decides what this page may show, so the hub's answer is asked for before the
        // first paint rather than after it; a change rebuilds the bands around the new gate.
        learnProfileAge()
        val raw = intent?.getStringExtra(EXTRA_URL).orEmpty()
        if (raw.isBlank()) {
            focusDiscovery = !searchRequested
            showBrowse()
        } else playLink(raw, intent?.getStringExtra(EXTRA_TITLE).orEmpty())
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!intent.getBooleanExtra(EXTRA_TUBE_HOME, false)) return
        setIntent(intent)
        if (intent.getStringExtra(EXTRA_PROFILE).orEmpty() != profileId) {
            recreate()
            return
        }
        ui.removeCallbacks(padSearch)
        feedGen++
        searchOpen = false
        query = ""
        cards = emptyList()
        lastNote = ""
        searchRequested = false
        signInRequested = false
        category = TubeTopics.HOME
        focusDiscovery = true
        Log.i(TAG, "tube-nav: returned from player to discovery home")
        showBrowse()
    }

    // ---- the content grid ----------------------------------------------------------------------

    /** The default state: heading, categories, search, and a grid of YouTube cards. */
    private fun showBrowse() {
        // The band set is about to be rebuilt, so the previous build's registrations go with it: an answer
        // that lands late must not paint into a row that no longer stands on this page.
        railNotes.clear(); railKeys.clear(); railBands.clear(); railHeads.clear()
        topicForBand.clear(); requestedTopics.clear(); chipFor.clear()
        recentSearchView = null
        lastRailTile = null
        lastRailKey = ""
        cancelLink()
        signInPlate = null; signInQr = null; signInQrRow = null
        val theme = app.theme

        // The ground every other page in Scenix stands on — the pack's own wall, the same drawable
        // Settings, Browse and Detail read. A flat bg fill here was half of why this page looked like a
        // different app: the console pack paints a lit navy stage behind its rails, and it showed nowhere
        // in ScenixTube.
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = Screens.wall(app) ?: ColorDrawable(theme.bg)
            // No top padding: the hub's bar occupies the first `px(96)` row from the top edge, and a
            // page that pads above it puts the same tabs 27 device-px lower than home.
            setPadding(0, 0, 0, 0)
            isFocusable = false
        }

        // Everything above the rails is the hub's: the same TopNav class, the same route ids, the
        // same 96 canvas-px bar the pack reserves for it. A composition that carries its own controls
        // (the console hub) asks for none, exactly as Browse honours that.
        val spec = app.theme.homeLayout
        val ownsNavigation = spec.navigation == HomeLayoutSpec.Navigation.UTILITY ||
            spec.navigation == HomeLayoutSpec.Navigation.NONE
        if (!ownsNavigation) {
            // Which doors the bar prints is the add-on's answer, not this page's guess — the same
            // persisted caps Browse reads, so home and ScenixTube never disagree about Games or Live TV.
            val caps = app.prefs.addonCaps()
            tubeLive = caps?.first ?: false
            tubeGames = (caps?.second ?: true) && BuildConfig.FEATURE_GAMES
            navBar = tubeTopBar()
            root.addView(navBar!!, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, theme.px(96f)))
        }


        val topics = TubeTopics.navigation(TubeProfile.context(this, profileId))
        if (topics.none { it.key == category }) category = TubeTopics.HOME
        val topicChips = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(theme.gutter, theme.space("listGap", 10f), theme.gutter, theme.space("listGap", 10f))
            clipChildren = false
            clipToPadding = false
        }
        topics.forEach { addCategoryChip(topicChips, it) }
        topicBar = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            isFocusable = false
            clipChildren = false
            clipToPadding = false
            addView(topicChips, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }.also { root.addView(it) }

        // Two content views, never both at once. Home is a column of named shelves — Continue watching, Up
        // next, Watch later, History, Sign in, Subscriptions, then the sections YouTube answers — because a
        // wall of same-size tiles says nothing about which list a card came from. A search answer is the one
        // case where a grid is right: the viewer is looking at one flat result set, not at collections.
        val shelfCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
            setPadding(0, 0, 0, theme.space("listGap", 10f))
        }
        railKeys.clear(); railRails.clear(); railNotes.clear(); railBands.clear()
        tubeCards.clear()
        // The home page opens the way the pack's own home does: a full-bleed stage carrying one featured
        // clip, then the rails beneath it. The stage is fed from ScenixTube's own record — the clip this
        // television stopped last, else the most recent history card — so it is never a blank rectangle and
        // never needs a network round trip before the page can paint.
        // ScenixTube takes no part of the pack's private hero surface. Two facts settled it, both measured
        // on this set: the reference (com.google.android.youtube.tv) has no billboard on its home page at
        // all — it opens with a heading and a row of cards — and that surface is a SECOND card
        // implementation (its tile factory builds art plates with no TextView in them), which is exactly how
        // the same video grew facts under one theme and lost them under another. A pack may change tokens,
        // geometry and ordering; it must never change which facts exist or whether a row is there at all.
        heroView = null
        Log.i(TAG, "tube-anat: pack hero surface dropped — every card row on this page is drawn by the one" +
            " shared tile component, ${railOrder().size} band(s) queued")
        // Tiles are the hub's tile at the pack's poster size, so the band under a rail is cut off by the
        // fold — which is what tells a viewer the page continues.
        for (key in railOrder()) {
            railKeys.add(key)
            topicForBand[key] = if (key in localRailKeys || key == "signin" || key == "subscriptions") {
                TubeTopics.LIBRARY
            } else key
            val band = railBlock(key)
            band.visibility = View.GONE
            shelfCol.addView(band, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.space("tubeRowGap", 12f) })
        }
        val shelves = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            clipToPadding = false
            clipChildren = false
            addView(shelfCol, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        shelvesScroll = shelves
        shelfColView = shelfCol
        root.addView(shelves, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        // The search answer scrolls inside its own RecyclerView. A vertical list handed to this page's
        // outer scroll column was measured with no height bound at all and painted as an empty room —
        // 24 results, not one tile — so the grid is now the scroller and can never be given zero.
        val gridHost = FrameLayout(this).apply {
            clipChildren = false
            clipToPadding = false
            visibility = View.GONE
        }
        val grid = RecyclerView(this).apply {
            layoutManager = GridLayoutManager(this@YouTubeActivity, columns())
            itemAnimator = null
            clipChildren = false
            clipToPadding = false
            setPadding(theme.gutter, theme.space("railGlowPad", 44f), theme.gutter,
                theme.space("railGlowPad", 44f))
        }
        feedRail = grid
        grid.addOnLayoutChangeListener { _, left, _, right, _, oldLeft, _, oldRight, _ ->
            if (right - left != oldRight - oldLeft && cards.isNotEmpty()) grid.post {
                if (feedRail === grid && grid.isShown) renderFeed()
            }
        }
        gridHost.addView(grid, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        feedBox = gridHost
        this.gridScroll = gridHost
        // A search answer and the letters that produced it belong on one surface: the pad sits at the
        // left, exactly where native search puts it, and the grid takes the room beside it. The column
        // is GONE until search opens, so browsing never pays for it.
        val searchRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            clipChildren = false
            clipToPadding = false
        }
        val letters = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(theme.gutter, theme.px(10f), theme.px(20f), theme.px(12f))
        }
        padColumn = letters
        // A band arriving rebuilds this whole surface — measured: seven rebuilds inside one second while a
        // Kid profile's sections land — so the pad cannot be mounted once and trusted to survive. The pad
        // instance keeps the letters already typed; only the column it stands in is replaced, and search
        // has to follow it. Mounting into a column that was thrown away is exactly how the plates ended up
        // laid out at 1050x960 and visible=true while nothing painted.
        if (searchOpen) {
            try {
                remountPad()
            } catch (t: Throwable) {
                // A lost mount costs the letters, not the television: an uncaught throw here took the whole
                // app down on the second search open, which reads as a black screen on this set.
                Log.e(TAG, "tube-pad: re-mount into the rebuilt surface failed: ${t.message}", t)
                pad = null; padField = null; padShell = null
            }
        } else { pad = null; padField = null; padShell = null }
        searchRow.addView(letters, LinearLayout.LayoutParams(
            // Wide enough for the widest row of plates as the component defines it — seven plates at
            // 88x64 dp on an 8 dp gap. A fixed narrower box silently cut the seventh plate in half.
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
        searchRow.addView(gridHost, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
        searchRowView = searchRow
        root.addView(searchRow, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        statusLine = Views.text(app, "sub", 24f, theme.ink2, "", gravity = Gravity.CENTER)
        root.addView(statusLine!!, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.space("tubeStatusHeight", 56f)))
        // A rebuild lands on top of whatever surface was in use, so it has to restore that surface: leaving
        // search here gave the letter pad a 480 px strip for four rows of plates and the last row fell off
        // the bottom of the television.
        showGrid(searchOpen || query.isNotBlank())

        // This screen's own views are about to be replaced, so any menu that was open went with them.
        leftRail = null
        guideReturn = null

        // The grid and the menu are siblings in one frame: the menu slides OVER the grid, so closing it
        // leaves the exact row of cards the viewer was looking at rather than rebuilding the page.
        val frame = FrameLayout(this).apply { setBackgroundColor(theme.bg) }
        frame.addView(root, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        // The sections panel is not this page's drawing: it is the same component every other Scenix page
        // mounts — same rows, same focus pill, same scrim — fed by the shared door list and gated by the
        // caps the bar already reads. KEYCODE_MENU opens it here exactly as it does on home.
        buildTubeRail(frame)
        setContentView(frame)

        // Home does not guess its doors from a preference file: it asks the backend what this household
        // installed and keeps that answer. Read the same one, so a door can never appear here — in the panel
        // or on the bar — that home itself refuses to open.
        if (!tubeCapsAsked) {
            tubeCapsAsked = true
            api.caps(profileId) { got ->
                runOnUiThread {
                    if (isFinishing || isDestroyed || got == null) return@runOnUiThread
                    val live = got.live
                    val games = got.games && BuildConfig.FEATURE_GAMES
                    if (live == tubeLive && games == tubeGames) return@runOnUiThread
                    Log.i(TAG, "tube-nav: doors follow the backend's caps live=$live games=$games")
                    tubeLive = live
                    tubeGames = games
                    showBrowse()
                }
            }
        }

        loadLocalRails()
        refreshTopicBands()
        loadCategoryRails()
        window.decorView.post { refreshTubeRail() }
        if (searchRequested && !searchHonoured) {
            searchHonoured = true
            Log.i(TAG, "tube-nav: the page was opened at its search line")
            window.decorView.post { if (!isFinishing && !isDestroyed) askSearch() }
        }
        if (!accountAsked) refreshTubeAccount()
        if (accountEnabled && !kidsProfile() && signInRequested && !signInHonoured) {
            signInHonoured = true
            window.decorView.post {
                if (!isFinishing && !isDestroyed) {
                    selectTopic(TubeTopics.LIBRARY)
                    focusBand("signin")
                }
            }
        }
        if (query.isNotBlank()) renderFeed() else {
            setNote(lastNote)
            if (searchOpen) paintRecentSearches()
        }
        if (enteredFromZone) Log.i(TAG, "tube-nav: opened as a room of the console; BACK returns there")
        else showBackHintOnce()
    }

    // ---- the home shell this page borrows ----------------------------------------------------

    /**
     * The hub's top bar, standing on ScenixTube as its section. Route ids are the shared ones, so
     * Movies / Series / Live / Games / Settings / Profile land on exactly the pages they do from home,
     * and the bar's geometry and wordmark come from whichever pack is active.
     */
    /**
     * The left-hand sections panel, built from [LeftRail] rather than redrawn here. Its doors come from the
     * shared [LeftRail.doors] list and are gated only by what the household installed — the same caps that
     * gate the top bar — so ScenixTube can never show a thinner or a fatter menu than home.
     */
    private fun buildTubeRail(shell: FrameLayout) {
        val rail = LeftRail(this, app, tubeRailEntries())
        leftRail = rail
        shell.addView(rail, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    }

    /**
     * The panel follows the room it is standing in. Everywhere else in Scenix the panel lists the
     * household's doors; inside ScenixTube it lists this section's own rows — the shelves the page really
     * shows, the search line, and one named way back to Scenix home. Same [LeftRail] component, same row
     * treatment, a different door set: one wheel, two contexts.
     */
    private fun tubeRailEntries(): List<LeftRail.Entry> {
        val out = ArrayList<LeftRail.Entry>()
        out += LeftRail.Entry(
            if (enteredFromZone) "Back to Scenix home" else "Scenix home",
            R.drawable.ic_rail_home, "home") { goScenixHome() }
        out += LeftRail.Entry("Search ScenixTube", R.drawable.ic_nav_search, "search") { askSearch() }
        for (topic in TubeTopics.navigation(TubeProfile.context(this, profileId))) {
            out += LeftRail.Entry(topic.title, iconFor(topic.key), topic.key) { selectTopic(topic.key, focusContent = true) }
        }
        if (accountEnabled && !kidsProfile()) {
            out += LeftRail.Entry("YouTube account", R.drawable.ic_rail_home, "tube-account") {
                selectTopic(TubeTopics.LIBRARY)
                focusBand("signin")
            }
        }
        return out
    }

    /**
     * The way out of this section. When a hub page is already underneath — the usual case, the door was
     * opened from home — going home means stepping back down, not stacking a second copy of the same page,
     * so finish() is the answer and it lands the viewer on whichever surface this pack calls home. Only when
     * nothing is underneath (a deep link, or the launcher opened this page directly) does the way out build
     * a home surface, choosing it with the same test the hub uses to hand itself over.
     */
    private fun goScenixHome() {
        if (!isTaskRoot) {
            Log.i(TAG, "tube-nav: leaving ScenixTube back down to the page that opened it")
            finish()
            return
        }
        val console = app.theme.homeLayout.hero == HomeLayoutSpec.Hero.FOCUSED_HUB
        Log.i(TAG, "tube-nav: leaving ScenixTube for ${(if (console) "ShelfActivity" else "BrowseActivity")}")
        if (console) {
            startActivity(
                Intent(this, ShelfActivity::class.java)
                    .putExtra(ShelfActivity.EXTRA_PROFILE, profileId)
                    .putExtra(ShelfActivity.EXTRA_ZONE, ShelfActivity.ZONE_HOME)
            )
        } else {
            startActivity(
                Intent(this, BrowseActivity::class.java)
                    .putExtra(BrowseActivity.EXTRA_TAB, "home")
                    .putExtra(BrowseActivity.EXTRA_PROFILE, profileId)
            )
        }
        finish()
    }

    /** Re-draw the panel's rows as bands answer, keeping the open/closed state and the page underneath. */
    private fun refreshTubeRail() {
        leftRail?.setEntries(tubeRailEntries())
    }

    private fun tubeTopBar(): View {
        val nav = TopNav(
            this, app, profileId, "youtube", false, R.id.shelf_list,
            showsGames = tubeGames,
            showsLive = tubeLive,
            profileView = tubeProfileDisc(),
            callbacks = object : TopNav.Callbacks {
                override fun goTab(route: String) = tubeGoTab(route)
                override fun onGames() = tubeGoTab("games")
                override fun onLive() = tubeGoTab("live")
                override fun onYouTube() = Unit
                override fun onSearch() = askSearch()
                override fun onSettings() = tubeGoTab("settings")
                override fun onProfile() = tubeGoTab("profile")
                override fun onChromeFocused() = Unit
            },
        )
        navAnchorId = nav.anchor?.id ?: View.NO_ID
        return nav
    }

    /** The bar's face for the household this page belongs to, filled when Scenix answers. */
    private fun tubeProfileDisc(): View {
        val theme = app.theme
        val size = theme.px(36f)
        val disc = FrameLayout(this).apply {
            isFocusable = true
            isClickable = true
            setOnClickListener { tubeGoTab("profile") }
            layoutParams = LinearLayout.LayoutParams(size, size).apply { marginEnd = theme.px(8f) }
        }
        val face = ImageView(this).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
        disc.addView(face, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, size))
        api.profiles { people, _ ->
            if (isFinishing || isDestroyed) return@profiles
            val me = people?.firstOrNull { it.id == profileId } ?: return@profiles
            if (me.avatar.isNotBlank()) BrowseImages.load(face, api.absolute(me.avatar), size)
        }
        return disc
    }

    /**
     * One shared route resolver: a tab, a section strip or a chip all name the same destinations, and
     * ScenixTube answers every one of them the way the hub does. The YouTube tab is this page, so it
     * has nowhere to go.
     */
    private fun tubeGoTab(route: String) {
        when (route) {
            "search" -> askSearch()
            "youtube" -> Unit
            "live" -> startActivity(Intent(this, LiveChannelsActivity::class.java)
                .putExtra(LiveChannelsActivity.EXTRA_PROFILE, profileId))
            "games" -> startActivity(Intent("com.scenix.tv.action.games").setPackage(packageName)
                .putExtra("profile", profileId))
            "settings" -> startActivity(Intent(this, SettingsActivity::class.java)
                .putExtra(SettingsActivity.EXTRA_PROFILE, profileId))
            "profile" -> startActivity(Intent(this, ProfilesActivity::class.java)
                .putExtra(ProfilesActivity.EXTRA_FROM_BROWSE, true))
            else -> startActivity(Intent(this, BrowseActivity::class.java)
                .putExtra(BrowseActivity.EXTRA_TAB, route)
                .putExtra(BrowseActivity.EXTRA_PROFILE, profileId))
        }
    }

    /**
     * The stage at the head of the page is the active pack's own Home composition — the console hub's
     * focused cards, Netflix's billboard, Glass's feature pair — handed YouTube titles instead of the
     * hub library's. It is not a tube drawing of a stage: switch packs and this changes with home,
     * because it is the same class BrowseActivity instantiates.
     */
    private fun buildHomeStage(): View? {
        val slides = heroFeedItems()
        heroSlides = slides
        if (slides.isEmpty()) return null
        val surface = HomeSurfaceFactory.create(this, app, HomeSurfaceCallbacks(
            // The billboard's Play picks the clip up where this television stopped it; opening the card
            // is the same play, from the beginning.
            onPlay = { item -> openStageItem(item, resume = true) },
            onOpen = { item -> openStageItem(item, resume = false) },
            onSelected = { at -> if (heroSlides.isNotEmpty())
                heroIndex = at.coerceIn(0, heroSlides.size - 1) },
            onStep = { delta -> stepHero(delta) },
            onHeroFocused = { },
            onSection = { target -> tubeGoTab(target) },
            onProfile = { tubeGoTab("profile") },
            onSearch = { askSearch() },
            onSettings = { tubeGoTab("settings") },
            onShelf = { shelfId -> focusBand(shelfId) },
            section = "youtube",
            showsLive = tubeLive,
            showsGames = tubeGames,
        ))
        homeSurface = surface
        heroIndex = heroIndex.coerceIn(0, (slides.size - 1).coerceAtLeast(0))
        surface.render(slides, heroIndex)
        // A composition that owns its controls answers up with its own strip; a stacked page hands the
        // bar's first stop back, exactly as the hub does.
        surface.setNextFocusUp(surface.navigationAnchor?.id ?: navAnchorId)
        // A composition that prints its own shelf shortcuts gets this page's real bands, so a chip is a
        // shortcut into the row below rather than a second, invented category line.
        surface.setChips(railOrder().filter { it != "signin" }.map { it to railLabel(it) })
        api.profiles { people, _ ->
            if (isFinishing || isDestroyed) return@profiles
            val me = people?.firstOrNull { it.id == profileId } ?: return@profiles
            surface.setProfile(me.name, if (me.avatar.isNotBlank()) api.absolute(me.avatar) else null)
        }
        return surface.root
    }

    /** The height the pack asked its stage to have, capped the way the hub caps its own hero slot. */
    private fun heroStageHeight(stage: View): Int {
        val theme = app.theme
        // Reference anatomy, photographed side by side with com.google.android.youtube.tv on this set: that
        // page opens with a plain heading and a row of cards, and nothing on it claims more than half the
        // window. Here the stage was allowed heightPixels − heroReserve ≈ 880 px of a 1080 px screen, which
        // pushed every rail below the fold — ScenixTube read as a poster with two tiles on it rather than
        // as YouTube. The stage now gets under half the window so a heading and one row of cards are always
        // on screen without a key press; the composition may still ask for less.
        val wanted = homeSurface?.preferredHeightPx ?: stage.measuredHeight
            .takeIf { it > 0 } ?: resources.displayMetrics.heightPixels / 2
        val room = resources.displayMetrics.heightPixels * 46 / 100
        return wanted.coerceAtMost(maxOf(room, theme.px(360f)))
    }

    /** Left and right on the stage walk the same list of titles the rails are made of. */
    private fun stepHero(delta: Int) {
        val slides = heroSlides
        if (slides.isEmpty()) return
        heroIndex = ((heroIndex + delta) % slides.size + slides.size) % slides.size
        homeSurface?.render(slides, heroIndex)
    }

    private fun openStageItem(item: Item, resume: Boolean) {
        val card = tubeCards[item.identity] ?: return
        val retained = TubeLibrary.retainedForPlayback(this, profileId, item) ?: return
        playFromRail(card.copy(alternateVideoIds = retained.tubeAlternateVideoIds), resume = resume)
    }

    private fun heroFeedItems(): List<Item> {
        val kept = TubeLibrary.continueWatching(this, profileId)
        val source = if (kept.isEmpty()) TubeLibrary.history(this, profileId)
            else kept
        val seen = HashSet<String>()
        val out = ArrayList<Item>()
        for (entry in source) {
            val card = entry.asCard()
            if (card.videoId.isBlank() || !seen.add(card.videoId)) continue
            tubeCards[card.videoId] = card
            out.add(TubeRows.itemOf(card))
            if (out.size >= 8) break
        }
        return out
    }

    // ---- YouTube mode's menu ---------------------------------------------------------------------

    private fun rowParams(): LinearLayout.LayoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        theme_rowHeight()
    ).apply { bottomMargin = app.theme.space("panelRowGap", 10f) }

    /** One menu row's height, from the pack's panel geometry rather than from a constant here. */
    private fun theme_rowHeight(): Int =
        app.theme.px(app.theme.token("panel", "rowHeight", 70.0).toFloat())

    /** Icons for the sections this screen can answer, from the set the home page already ships. */
    private fun iconFor(cat: String): Int = when (cat.lowercase()) {
        TubeTopics.HOME -> R.drawable.ic_rail_youtube
        TubeTopics.LIBRARY -> R.drawable.ic_chip_star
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

    /** Open the household's panel over this page, standing on ScenixTube's own row. */
    private fun openGuide() {
        val rail = leftRail ?: return
        if (rail.isOpen) return
        rail.open(category)
    }

    private fun closeGuide() {
        leftRail?.close()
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

        // The pack's own panel grammar, because this plate sits over video and not over a page: what is
        // readable about a surface is the pack's business, not this file's.
        val hint = Views.text(app, "chip", 19f, theme.colorOr("chromeInk", Color.WHITE),
            "BACK returns to Scenix", bold = true, gravity = Gravity.CENTER).apply {
            setPadding(theme.space("chipPadX", 20f), theme.space("chipPadY", 11f),
                theme.space("chipPadX", 20f), theme.space("chipPadY", 11f))
            background = Views.rounded(
                theme.colorOr("panelScrim", scrim(theme.bg, 225)), theme.radius("chip", 999f),
                theme.px(1f), theme.colorOr("listStroke", scrim(Color.WHITE, 140)))
            setShadowLayer(theme.focusElevationPx / 3f, 0f, 0f, scrim(theme.bg, 230))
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
    private fun addCategoryChip(parent: LinearLayout, topic: TubeTopics.Topic) {
        val theme = app.theme
        val chip = Views.text(app, "badge", 15f, theme.ink2, topic.title, bold = true,
            gravity = Gravity.CENTER).apply {
            setPadding(theme.px(22f), theme.px(11f), theme.px(22f), theme.px(11f))
        }
        parent.addView(chip, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = theme.px(14f) })
        chipFor[topic.key] = chip
        Focus.attach(chip, chip, app, theme.px(999f), scale = false, elevate = false, control = true,
            onClick = { selectTopic(topic.key) })
        paintChip(chip, topic.key == category)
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
        chip.isSelected = active
        chip.background = Views.rounded(
            if (active) theme.surface2 else Color.TRANSPARENT,
            theme.px(999f), theme.px(1f), if (active) theme.brand else theme.line
        )
    }

    private fun labelFor(cat: String): String = when (cat.lowercase()) {
        TubeTopics.HOME -> "Discover"
        TubeTopics.LIBRARY -> "Library"
        // Not "Trending". Keyless `/browse FEtrending` is answered HTTP 400 by every client, with and
        // without consent cookies, and the `feed/trending` web page ships an empty `richGridRenderer`
        // shell — 16 KB of a 979 KB page, zero video ids. So this section can only ever be what the
        // next line admits it is: a search. Calling it "Trending" promises a chart the app cannot fetch.
        "trending" -> "Popular searches"
        "music" -> "Music"
        "gaming" -> "Gaming"
        "news" -> "News"
        "live" -> "Live"
        "movies" -> "Movies & TV"
        "podcasts" -> "Podcasts"
        "kids_shows" -> "Shows"
        "kids_explore" -> "Explore"
        "sports" -> "Sports"
        // The child's shelf set. railOrder() carries every section key the plug-in offers straight into a
        // band, so a new kids row needs nothing here but an honest name — without one, a key like
        // `kids_learning` would headline the screen as “Kids_learning”, which reads like a debug dump and
        // not like a shelf a kid can point at. These cover the kid-safe sections keyless InnerTube is
        // known to answer; anything else still lands with the readable fallback below.
        "kids" -> "Kids"
        "kids_music", "music_kids" -> "Music for kids"
        "kids_learning", "learning_kids", "learning", "educational" -> "Learning"
        "kids_popular", "popular_kids", "kids_trending", "trending_kids" -> "Popular with kids"
        "kids_gaming", "gaming_kids" -> "Gaming for kids"
        "kids_movies", "movies_kids" -> "Movies for kids"
        "nursery", "nursery_rhymes", "rhymes" -> "Nursery rhymes"
        "cartoons" -> "Cartoons"
        "stories", "storytime" -> "Stories"
        else -> cat.lowercase().split('_').joinToString(" ") { it.replaceFirstChar { c -> c.uppercase() } }
    }

    /**
     * The one honest line under the heading: where these cards actually came from.
     *
     * YouTube answers keyless `/browse` for a channel id but not for any `FE*` section id, so most
     * sections here are searches. [YouTubeTubePlugin] reports which one it used in `via`; this turns
     * that into a sentence instead of letting the label imply curation that never happened.
     */
    private fun feedSourceNote(label: String, via: String): String = when {
        via.startsWith("browse · ") -> "$label — ScenixTube's own list for this"
        via.startsWith("search · ") -> "$label — ScenixTube search for “${via.removePrefix("search · ")}”"
        else -> label
    }

    /**
     * Search on this screen is the pack's letter pad, opened in place: the same plates, the same field
     * and the same live-search rule native search teaches, so one gesture works on both pages. A whole
     * title can still be typed at once through the rail's own entry or a phone remote — what is removed
     * is a second, differently-shaped keyboard that made ScenixTube feel like another app.
     */
    private fun askSearch() {
        val column = padColumn ?: return
        var p = pad
        if (p == null) p = com.scenix.tv.core.LetterPad(this, app, onChange = { padChanged() })
        // Reopening search keeps the letters that were already paid for.
        if (p.query.isEmpty() && query.isNotBlank()) {
            p.query.setLength(0)
            p.query.append(query.take(com.scenix.tv.core.LetterPad.MAX_QUERY))
        }
        pad = p
        searchOpen = true
        if (padField == null) padField = p.newQueryField(this)
        remountPad()
        p.renderQuery(padField!!, "Search ScenixTube")
        showGrid(true)
        setNote(if (p.query.isEmpty()) "Choose letters to find a video" else "")
        if (p.query.isEmpty()) paintRecentSearches()
        column.postDelayed({ if (!isFinishing) pad?.firstKey()?.requestFocus() }, 120)
    }

    private fun hideRecentSearches() {
        recentSearchView?.let { feedBox?.removeView(it) }
        recentSearchView = null
    }

    private fun paintRecentSearches() {
        hideRecentSearches()
        val box = feedBox ?: return
        feedRail?.visibility = View.GONE
        busyView?.let(box::removeView)
        emptyView?.let(box::removeView)
        busyView = null
        emptyView = null
        val searches = TubeLibrary.recentSearches(this, profileId)
        if (searches.isEmpty()) return
        val theme = app.theme
        val list = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.gutter, theme.space("gap", 24f), theme.gutter, theme.space("gap", 24f))
        }
        list.addView(Views.text(app, "rowTitle", 26f, theme.ink, "Recent searches", bold = true))
        for (term in searches) {
            list.addView(actionChip(term) {
                pad?.firstKey()?.requestFocus()
                pad?.setQuery(term)
            }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        list.addView(actionChip("Clear search history") {
            TubeLibrary.clearSearches(this, profileId)
            pad?.firstKey()?.requestFocus()
            hideRecentSearches()
            setNote("Search history cleared.")
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        recentSearchView = ScrollView(this).apply {
            isFocusable = false
            isVerticalScrollBarEnabled = false
            addView(list)
        }.also { box.addView(it, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)) }
    }

    /**
     * Put the pack's letter pad — plates and query line together — into whichever column the browse
     * surface currently owns, and assert that it landed. This is not a one-time mount: every band that
     * arrives rebuilds the surface underneath, so the mount has to be repeatable and idempotent or the
     * component ends up attached to a view nobody is looking at. The log line is the proof, because
     * captures on this set are unreliable — the household launcher keeps pulling other windows forward.
     */
    private fun remountPad(): LinearLayout? {
        val column = padColumn ?: return null
        val p = pad ?: return null
        val field = padField ?: p.newQueryField(this).also { padField = it }
        var shell = padShell
        if (shell == null) {
            shell = p.queryShell(this, field, null)
            padShell = shell
        }
        if (column.indexOfChild(shell) < 0) attachInto(
            column, shell,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(78f)).apply {
                bottomMargin = app.theme.px(18f)
            },
        )
        if (column.indexOfChild(p.root) < 0) attachInto(
            column, p.root,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT),
        )
        column.visibility = View.VISIBLE
        column.post {
            Log.i(TAG, "tube-pad: ${com.scenix.tv.core.LetterPad.ROWS.sumOf { it.size }} plates mounted, " +
                "column=${column.width}x${column.height} rows=${p.root.childCount} " +
                "attached=${p.root.parent === column && shell.parent === column}")
        }
        return column
    }

    /**
     * Move a view into this page's current column, detaching it from the column it was in before. The
     * old browse surface is discarded rather than torn down, so a child still carries its previous
     * parent — adding it straight into the new one is what threw "The specified child already has a
     * parent" and took the whole app down the second time search opened.
     */
    private fun attachInto(column: LinearLayout, view: View, params: LinearLayout.LayoutParams) {
        (view.parent as? ViewGroup)?.removeView(view)
        column.addView(view, params)
    }

    /**
     * One press of one plate. Two letters is the first question worth asking a catalogue — one letter
     * answers with everything — so shorter input repaints the note instead of spending a request, and
     * 320 ms of patience turns a walk across the alphabet into one search rather than five.
     */
    private fun padChanged() {
        val p = pad ?: return
        p.renderQuery(padField ?: return, "Search ScenixTube")
        ui.removeCallbacks(padSearch)
        val text = p.query.toString().trim()
        feedGen++
        if (text.length < 2) {
            query = ""
            cards = emptyList()
            feedRail?.visibility = View.GONE
            busyView?.let { feedBox?.removeView(it) }
            emptyView?.let { feedBox?.removeView(it) }
            setNote(if (text.isEmpty()) "Choose letters to find a video" else "One more letter to search")
            if (text.isEmpty()) paintRecentSearches() else hideRecentSearches()
        } else {
            hideRecentSearches()
            ui.postDelayed(padSearch, PAD_SEARCH_DEBOUNCE_MS)
        }
    }

    /** The debounced half of [padChanged]: ask the catalogue with the letters as they now stand. */
    private val padSearch = Runnable {
        val text = pad?.query?.toString()?.trim().orEmpty()
        if (text.isEmpty()) clearSearch() else {
            query = text
            showGrid(true)
            loadSearch(text)
        }
    }

    /** True while the letter pad is the surface the viewer is looking at. */
    private fun padOpen(): Boolean = padColumn?.visibility == View.VISIBLE

    // ---- feed / search loading -----------------------------------------------------------------

    /** Home shows shelves, search shows the grid. Only one of them is ever on screen. */
    private fun showGrid(searching: Boolean) {
        val browse = if (searching) View.GONE else View.VISIBLE
        heroView?.visibility = browse
        shelvesScroll?.visibility = browse
        topicBar?.visibility = browse
        // The tube home is fed by rail bands, and those bands were left standing while search opened, so
        // search was laid out in the bottom half of the window — the letter pad measured 1050x480 and its
        // four rows had nowhere to go. Real YouTube TV gives a search its whole surface; so does this.
        gridScroll?.visibility = if (searching) View.VISIBLE else View.GONE
        // The strip that holds both of those is a weighted sibling of the shelf column, so it has to leave
        // the layout entirely when no search is up — a GONE grid inside a VISIBLE strip still claimed half
        // the window and pushed every rail below it out of sight.
        searchRowView?.visibility = if (searching) View.VISIBLE else View.GONE
    }

    /** A topic narrows the existing provider shelves without losing their order or rebuilding the page. */
    private fun selectTopic(key: String, focusContent: Boolean = false) {
        if (key !in chipFor) return
        closeGuide()
        if (searchOpen || query.isNotBlank()) clearSearch()
        category = key
        setNote("")
        refreshTopicBands()
        shelvesScroll?.scrollTo(0, 0)
        if (focusContent && !focusRail(firstFilledRail())) chipFor[key]?.requestFocus()
        if (key == TubeTopics.LIBRARY && railKeys.none { railBands[it]?.visibility == View.VISIBLE }) {
            setNote("Videos you watch or save on this profile will appear here.")
        }
        val hasTopicCards = railKeys.any {
            topicForBand[it] == key && (railRails[it]?.adapter?.itemCount ?: 0) > 0
        }
        if (key in tube.feedCategories() && !hasTopicCards) loadTopicFallback(key)
    }

    private fun refreshTopicBands() {
        chipFor.forEach { (key, chip) -> paintChip(chip, key == category) }
        railKeys.forEach(::updateBandVisibility)
    }

    private fun updateBandVisibility(key: String) {
        val topic = topicForBand[key] ?: return
        val hasContent = key == "signin" || (railRails[key]?.adapter?.itemCount ?: 0) > 0 ||
            !railNotes[key]?.text.isNullOrBlank()
        railBands[key]?.visibility = if (TubeTopics.rowVisible(category, topic) && hasContent) {
            View.VISIBLE
        } else View.GONE
    }

    /** Back out of a search into the shelves the viewer was reading. */
    private fun clearSearch() {
        ui.removeCallbacks(padSearch)
        feedGen++
        if (searchOpen) TubeLibrary.rememberSearch(this, profileId, query)
        query = ""
        pad?.query?.setLength(0)
        cards = emptyList()
        searchOpen = false
        padColumn?.visibility = View.GONE
        hideRecentSearches()
        showGrid(false)
        refreshTopicBands()
        setNote("")
        if (!focusRail(firstFilledRail())) chipFor[category]?.requestFocus()
    }

    private fun loadTopicFallback(cat: String) {
        if (!requestedTopics.add(cat)) return
        setNote("Loading ${labelFor(cat)}…")
        setRailNote(cat, "")
        val gen = railGen
        val viewer = TubeProfile.context(this, profileId)
        Thread({
            val answer = runCatching { tube.feed(cat, retryRejectedBrowse = true) }.getOrDefault(YtFeed())
            runOnUiThread {
                if (isFinishing || isDestroyed || gen != railGen || viewer != TubeProfile.context(this, profileId)) {
                    return@runOnUiThread
                }
                requestedTopics.remove(cat)
                val hasCatalogueRows = railKeys.any { it != cat && topicForBand[it] == cat &&
                    (railRails[it]?.adapter?.itemCount ?: 0) > 0 }
                if (!hasCatalogueRows) renderRail(cat, answer.cards)
                if (category == cat && !searchOpen) setNote(if (answer.cards.isEmpty() && !hasCatalogueRows)
                    "${labelFor(cat)} is unavailable. Choose the category again to retry." else "")
            }
        }, "scenix-tube-feed").apply { isDaemon = true }.start()
    }

    private fun loadSearch(q: String) {
        hideRecentSearches()
        setNote("Searching “$q”…")
        showBusy()
        val gen = ++feedGen
        Thread({
            val found = tube.search(q, 24)
            runOnUiThread {
                if (isFinishing || gen != feedGen) return@runOnUiThread
                cards = found
                setNote(if (found.isEmpty())
                    "Nothing for “$q” — ScenixTube did not answer, or the search is blocked here."
                else "Search · $q · ${found.size} results")
                renderFeed()
            }
        }, "scenix-tube-search").apply { isDaemon = true }.start()
    }

    /** Honest loading state: a skeleton row of posters plus a spinner, so the grid never flashes blank. */
    /** Honest loading state: a skeleton row of posters plus a spinner, so the grid never flashes blank. */
    private fun showBusy() {
        val box = feedBox ?: return
        val theme = app.theme
        busyView?.let { box.removeView(it) }
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.gutter, theme.space("railGlowPad", 44f), theme.gutter, 0)
        }
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val gap = theme.tubeTileGapPx()
        val (tileWidth, artHeight) = feedTilePx()
        repeat(TubeCardLayout.columns(feedContentWidth(), tileWidth, gap)) {
            val plate = View(this).apply {
                background = Views.rounded(theme.surface2, theme.px(6f))
                layoutParams = LinearLayout.LayoutParams(tileWidth, artHeight).apply {
                    marginEnd = gap; topMargin = gap
                }
            }
            row.addView(plate)
        }
        col.addView(row, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val wait = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(34f) }
        }
        wait.addView(Views.spinner(app, theme.ink2, theme.px(3f)), LinearLayout.LayoutParams(
            theme.px(28f), theme.px(28f)))
        val waiting = Views.text(app, "li", 20f, theme.ink2, "Loading ScenixTube…", maxLines = 1).apply {
            // Spoken as well as shown. The spinner and the skeleton row say nothing to a TalkBack
            // viewer, so the wait is announced while it happens rather than after it has ended.
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            contentDescription = "Loading ScenixTube"
        }
        wait.addView(waiting, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginStart = theme.px(16f) })
        col.addView(wait)
        box.addView(col, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        busyView = col
    }

    private fun feedContentWidth(): Int {
        val grid = feedRail
        return if (grid != null && grid.width > 0) grid.width - grid.paddingLeft - grid.paddingRight
        else resources.displayMetrics.widthPixels - app.theme.gutter * 2
    }

    /* The profile's tube-card percent sizes the tile after the theme has spoken: 100 leaves the
       authored geometry untouched, 150 grows it for a far couch, and the rail re-fits around it. */
    private fun feedTilePx(): Pair<Int, Int> {
        val pct = app.prefs.tubeCardPercent() / 100f
        val (width, height) = app.theme.tubeTilePx(
            resources.displayMetrics.widthPixels,
            (feedContentWidth() - app.theme.tubeTileGapPx()).coerceAtLeast(1),
        )
        return Pair(Math.round(width * pct), Math.round(height * pct))
    }

    private fun columns(): Int = TubeCardLayout.columns(
        feedContentWidth(), feedTilePx().first, app.theme.tubeTileGapPx(),
    )

    private fun renderFeed() {
        val box = feedBox ?: return
        val rail = feedRail ?: return
        busyView?.let { box.removeView(it) }
        busyView = null
        emptyView?.let { box.removeView(it) }
        emptyView = null
        if (cards.isEmpty()) {
            rail.visibility = View.GONE
            val note = emptyState()
            box.addView(note, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            emptyView = note
            return
        }
        val items = cards.map(TubeRows::itemOf)
        rail.layoutManager = GridLayoutManager(this, columns())
        rail.adapter = ShelfAdapter(this, TubeShelfHost("feed"),
            BrowseRow("feed", labelFor(category), "poster", items),
            tubeWidthLimit = (feedContentWidth() - app.theme.tubeTileGapPx()).coerceAtLeast(1),
        )
        rail.visibility = View.VISIBLE
        rail.post {
            if (padColumn?.hasFocus() != true) rail.findViewHolderForAdapterPosition(0)?.itemView?.requestFocus()
        }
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
        val why = statusLine?.text?.toString().orEmpty().ifBlank { "ScenixTube did not answer." }
        col.addView(Views.text(app, "liMeta", 20f, theme.ink2, why, maxLines = 3,
            gravity = Gravity.CENTER), LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(14f) })
        col.addView(actionChip("Try again") { if (query.isNotBlank()) loadSearch(query) else paintRecentSearches() },
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(28f) })
        return col
    }

    private fun setNote(text: String) {
        lastNote = text
        statusLine?.apply {
            this.text = text
            // The note is this page's only spoken state — a search, a load and a refusal all land
            // here, and a TalkBack viewer otherwise hears the page go quiet with no word about it.
            // Polite, so an announcement never interrupts a sentence already being read, and the same
            // sentence as the state description, because that is what is heard.
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            contentDescription = text
            visibility = if (text.isBlank()) View.GONE else View.VISIBLE
        }
    }

    // ---- a press → the household's one player --------------------------------------------------

    /**
     * The link path (EXTRA_URL): a shared watch URL, or a tile in the hub's ScenixTube zone, hands the clip
     * to the household's one player. Owner ruling 2026-11-22: one player, not two — this page resolves
     * nothing and owns no surface of its own to play on.
     */
    private fun playLink(raw: String, title: String) {
        val videoId = extractYouTubeId(raw)
        if (videoId.isBlank()) {
            showBrowse()
            setNote("That is not a ScenixTube link — browse the categories instead.")
            return
        }
        if (openTubeInDefaultPlayer(YtCard(videoId, title, "", ""), resume = false)) {
            finish()
            return
        }
        showBrowse()
        setNote("The player would not open for that link — press the card again, or browse instead.")
    }

    /** Alpha on a theme colour, so every pack keeps its own ink while an overlay still reads. */
    private fun scrim(color: Int, alpha: Int): Int = (color and 0x00FFFFFF) or (alpha shl 24)
    /** Up next, Watch later, History, then the categories the plugin can actually answer. */
    private fun railOrder(): List<String> =
        tube.feedCategories() + localRailKeys + if (accountEnabled && !kidsProfile()) {
            listOf("signin", "subscriptions")
        } else emptyList()

    /**
     * A Kid profile gets no sign-in plate at all: offering to log a child's Google account in would undo the
     * household's adult-content rule with one press. The authority for that is the hub's own per-profile flag,
     * remembered the first time the profile list is read (see learnProfileAge); the active pack's Kids stage
     * stands in only while nobody has answered for this person yet.
     */
    private fun kidsProfile(): Boolean {
        // A page that does not know who is watching must never serve the general catalogue. Measured
        // 2026-11-22: opened from a path that carried no profile id, this screen ran ungated and rendered
        // grown rows ("Top news", "Popular podcasts", "Live now") on a television whose active person is a
        // child. Unknown viewer therefore means kids-safe, which is the only failure mode that cannot hurt
        // anyone: the cost is an adult seeing fewer rows until the profile is passed, not a child seeing news.
        if (profileId.isBlank()) {
            if (!loggedUnknownViewer) {
                loggedUnknownViewer = true
                Log.w(TAG, "tube-gate: no profile on this intent — treating the viewer as a child (fail-safe)")
            }
            return true
        }
        return TubeProfile.kidsForContent(this, profileId)
    }

    private var loggedUnknownViewer = false


    /**
     * Ask the hub who is watching and remember its answer, because every tube decision that follows — band
     * order, which sections are offered, what a search may return, what autoplay rolls into — is gated by the
     * viewer's age rather than by the wallpaper. Measured on p17: an adult pack with a Kid profile logged in
     * answered with adult categories, which is exactly what this call exists to prevent.
     */
    private fun learnProfileAge() {
        val profile = profileId
        if (profile.isBlank()) return
        val before = TubeProfile.context(this, profile)
        fun current() = !isFinishing && !isDestroyed && profileId == profile &&
            app.prefs.profileScope(profile) == before.scope
        api.profiles { people, _ ->
            if (!current()) return@profiles
            val me = people?.firstOrNull { it.id == profile } ?: return@profiles
            // Flag, age and language preferences together: the hub gates its own rows by exactly this record,
            // and ScenixTube reads the same one so the household cannot have two different rules for one child.
            TubeProfile.remember(this, me.id, me.kids, me.age, me.languages)
            val now = TubeProfile.context(this, profile)
            if (now == before) return@profiles
            if (tubeSyncActive) syncTubeLibrary()
            Log.i(TAG, "tube-gate: ${now.describe()} — sections, search filter and autoplay rebuilt around it")
            window.decorView.post {
                if (!current()) return@post
                showBrowse()
                refreshTubeRail()
            }
        }
    }

    /**
     * One band of the page: the section's name across the full width in the pack's shelf voice, its honest
     * status beneath that, then the hub's own rail of tiles. BrowseActivity composes a shelf exactly this way
     * (a `rowTitle` head padded by `gutter`, then a horizontal RecyclerView padded by `railGlowPad`) — a tube
     * band and a hub band on the same theme are now the same object, including how far a lifted tile's glow
     * is allowed to step outside the rail.
     */
    private fun railBlock(key: String): View {
        // Sign-in is a band of its own: instead of a row of cards it carries one plate, and once a code is
        // issued, the code itself beside it. Everything else in the rail set is a card row.
        if (key == "signin") return buildSignInBand()
        val theme = app.theme
        val band = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        val head = Views.text(
            app, "rowTitle", 28f, theme.colorOr("rowInk", theme.ink),
            railLabel(key), bold = true, maxLines = 2,
        )
        head.setPadding(theme.gutter, 0, theme.gutter, theme.space("tubeRowTitlePad", 2f))
        band.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val note = Views.text(app, "sub", 20f, theme.ink3, "", maxLines = 2)
        note.setPadding(theme.gutter, 0, theme.gutter, 0)
        note.visibility = View.GONE
        railNotes[key] = note
        railHeads[key] = head
        band.addView(note, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val rail = RecyclerView(this).apply {
            layoutManager = LinearLayoutManager(this@YouTubeActivity, RecyclerView.HORIZONTAL, false)
            itemAnimator = null
            isNestedScrollingEnabled = false
            setHasFixedSize(true)
            clipChildren = false
            clipToPadding = false
            // The clear space a lifted, glowing tile needs — the same inset the hub's rails carry, so a
            // focused tube card is not clipped by its own row the way the old hand-drawn one was.
            val glowPad = theme.space("tubeRailGlowPad", 12f)
            setPadding(theme.gutter, glowPad, theme.gutter, glowPad)
        }
        railRails[key] = rail
        band.addView(rail, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        railBands[key] = band
        refreshTubeRail()
        return band
    }

    /**
     * The shelf tile's routes, pointed at tube content: pressing a tile plays that video here, and every
     * hub-only gesture (hide this row from Home, see-all, favourite writes against the hub record) steps
     * aside, because a tube card belongs to YouTube rather than to this household's library.
     */
    private inner class TubeShelfHost(private val key: String) : ShelfHost {
        override fun app() = this@YouTubeActivity.app
        override fun api(): BrowseApi = this@YouTubeActivity.api
        override fun profileId(): String = this@YouTubeActivity.profileId
        override fun heroPos(): Int = -1
        override fun navAnchorId(): Int = View.NO_ID
        override fun onCardFocused(card: View, item: Item) {
            lastRailTile = card
            lastRailKey = key
        }
        override fun onSlideFocused(position: Int) {}
        override fun focusFeatured(position: Int) {}
        override fun openDetail(item: Item) {
            val clip = if (TubeRows.isLibraryBand(key)) {
                TubeLibrary.retainedForPlayback(this@YouTubeActivity, profileId, item) ?: run {
                    loadLocalRails()
                    setNote("That saved clip is unavailable for this profile.")
                    return
                }
            } else item
            if (!openTubeItem(clip, resume = key == "continue" || key == "history")) {
                setNote("The player would not open — press the card again, or pick another.")
            } else if (key == "feed" && searchOpen) {
                TubeLibrary.rememberSearch(this@YouTubeActivity, profileId, query)
            }
        }
        override fun openLive(item: Item) = openDetail(item)
        override fun openRowFull(row: BrowseRow) {
            // A tube row is already the whole answer YouTube gives for it; there is no deeper hub list to
            // open, so the see-all tile would be a door onto the same room.
        }
        override fun managesRows(): Boolean = false
        override fun allowsTubeCardActions() = true
        override fun onTubeWatchLaterChanged(position: Int) {
            renderWatchLater(if (key == "watchlater") position else null)
        }
    }

    /** The QR's side in canvas px, so the code row and the proof log measure the same thing. */
    private fun signInQrPx(): Int = app.theme.space("signInQrSize", 116f).coerceAtLeast(app.theme.px(184f))

    /**
     * The sign-in block, drawn in the rails rather than over the picture: this screen's video surface hands
     * a UI inspector no nodes at all, so a promise painted on top of it could not be verified afterwards,
     * and a plate that lives where the rows live makes the dependency obvious — signing in alters the
     * account-fed rows, nothing else. It borrows the phone-pairing sheet's grammar, because a television
     * should have exactly one "point your phone at this" gesture.
     */
    private fun buildSignInBand(): View {
        val theme = app.theme
        // One band of the page, composed like every other band on it: the section's name across the width in
        // the shelf voice, its honest status under that, then the affordance itself.
        val band = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        val head = Views.text(
            app, "rowTitle", 28f, theme.colorOr("rowInk", theme.ink),
            railLabel("signin"), bold = true, maxLines = 2,
        )
        head.setPadding(theme.gutter, 0, theme.gutter, theme.px(12f))
        band.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val note = Views.text(app, "sub", 20f, theme.ink3, "", maxLines = 3)
        note.setPadding(theme.gutter, 0, theme.gutter, 0)
        railNotes["signin"] = note

        val plate = Views.text(app, "li", 22f, theme.ink, "", bold = true, maxLines = 1)
        plate.contentDescription = "Manage the YouTube account for this profile"
        // The plate is the pack's list row: `radii.listItem`, its `listFill` and `listStroke`, its panel
        // padding — the same treatment My List and Settings give a single pressable line.
        plate.setPadding(theme.space("panelPad", 30f), theme.space("panelPadV", 26f),
            theme.space("panelPad", 30f), theme.space("panelPadV", 26f))
        signInPlate = plate
        Focus.attach(plate, plate, app, Screens.listRadius(app), scale = false, elevate = false,
            control = true, onClick = { signInPress() })
        val plateWrap = FrameLayout(this).apply {
            clipChildren = false
            clipToPadding = false
            addView(plate, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        val qrRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            visibility = View.GONE
            clipChildren = false
            clipToPadding = false
        }
        val qr = ImageView(this).apply {
            scaleType = ImageView.ScaleType.FIT_CENTER
            setBackgroundColor(Color.WHITE)
            setPadding(theme.px(6f), theme.px(6f), theme.px(6f), theme.px(6f))
        }
        signInQr = qr
        val qrSide = signInQrPx()
        qrRow.addView(qr, LinearLayout.LayoutParams(qrSide, qrSide))
        val codeCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isFocusable = false
        }
        codeCol.addView(Views.text(app, "meta", 16f, theme.ink2,
            "Scan with your phone to continue", maxLines = 3))
        qrRow.addView(codeCol, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { leftMargin = theme.px(20f) })
        val affordance = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.gutter, 0, theme.gutter, 0)
            clipChildren = false
            clipToPadding = false
        }
        affordance.addView(plateWrap, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        affordance.addView(qrRow, LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
        ).apply { leftMargin = theme.space("gutter", 64f) / 3 })
        band.addView(note, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.space("captionGap", 12f) })
        band.addView(affordance, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.space("listGap", 10f) })
        signInQrRow = qrRow
        railBands["signin"] = band
        paintSignIn()
        return band
    }

    private fun refreshTubeAccount() {
        if (isFinishing || isDestroyed || app.prefs.standalone() || profileId.isBlank()) return
        accountAsked = true
        val scope = app.prefs.profileScope(profileId)
        api.tubeAccount(profileId) { answer, _, _ ->
            if (isFinishing || isDestroyed || scope != app.prefs.profileScope(profileId)) return@tubeAccount
            val enabled = answer?.optBoolean("enabled") == true
            val rebuild = accountEnabled != enabled
            accountEnabled = enabled
            accountLocked = answer?.optBoolean("locked") == true
            accountTitle = answer?.takeIf { it.optBoolean("linked") }?.optString("title")?.takeIf(String::isNotBlank)
            if (rebuild) showBrowse()
            paintSignIn()
            loadSubscriptions()
        }
    }

    private fun signInPress() {
        if (!accountEnabled || kidsProfile() || accountBusy) return
        if (accountLocked) {
            @Suppress("DEPRECATION")
            startActivityForResult(Intent(this, PinActivity::class.java)
                .putExtra(PinActivity.EXTRA_PROFILE, profileId), TUBE_ACCOUNT_UNLOCK)
            return
        }
        if (accountPairing != null) {
            cancelLink()
            paintSignIn()
            return
        }
        val generation = ++authGen
        accountBusy = true
        paintSignIn()
        val action = if (accountTitle != null) "/disconnect" else "/pair"
        api.tubeAccount(profileId, action) { answer, status, error ->
            val poll = answer?.optString("poll").orEmpty()
            if (isFinishing || isDestroyed || generation != authGen) {
                if (poll.isNotBlank()) api.tubeAccount(profileId, "/cancel", poll) { _, _, _ -> }
                return@tubeAccount
            }
            accountBusy = false
            accountLocked = answer?.optBoolean("locked") == true
            if (action == "/disconnect" && status == 200) {
                accountTitle = null
                subscriptionCards = emptyList()
                subscriptionError = null
                renderSubscriptions()
                paintSignIn(if (answer?.optBoolean("revoked") == false) "Disconnected from this profile." else null)
                return@tubeAccount
            }
            val url = answer?.optString("url").orEmpty()
            val expiresAt = answer?.optLong("expiresAt") ?: 0L
            if (status != 200 || poll.isBlank() || !url.startsWith("https://") || expiresAt <= System.currentTimeMillis()) {
                paintSignIn(error ?: "Could not create a QR code. Try again.")
                return@tubeAccount
            }
            val bitmap = PhonePairing.renderQr(url, 512)
            if (bitmap == null) {
                api.tubeAccount(profileId, "/cancel", poll) { _, _, _ -> }
                paintSignIn("Could not draw the QR code. Try again.")
                return@tubeAccount
            }
            signInQr?.setImageBitmap(bitmap)
            accountPairing = AccountPairing(poll, expiresAt)
            paintSignIn()
            pollLink(generation)
        }
    }

    private fun pollLink(generation: Int) {
        val pairing = accountPairing ?: return
        val task = Runnable {
            if (pairing.expiresAt <= System.currentTimeMillis()) {
                cancelLink()
                paintSignIn("QR code expired. Create a new one to try again.")
                return@Runnable
            }
            api.tubeAccount(profileId, "/poll", pairing.poll) { answer, status, error ->
                if (isFinishing || isDestroyed || generation != authGen) return@tubeAccount
                when (answer?.optString("status")) {
                    "pending", "approving" -> pollLink(generation)
                    "linked" -> {
                        cancelLink(sendCancel = false)
                        refreshTubeAccount()
                    }
                    "expired", "failed", "declined", "cancelled" -> {
                        cancelLink(sendCancel = false)
                        paintSignIn("YouTube account not linked. Create a new QR code to try again.")
                    }
                    else -> {
                        if (status == 0 || status >= 500) pollLink(generation)
                        else {
                            accountLocked = answer?.optBoolean("locked") == true
                            cancelLink(sendCancel = false)
                            paintSignIn(error)
                        }
                    }
                }
            }
        }
        pollTask = task
        ui.postDelayed(task, 2000L)
    }

    private fun cancelLink(sendCancel: Boolean = true) {
        authGen++
        accountBusy = false
        pollTask?.let(ui::removeCallbacks)
        pollTask = null
        val pairing = accountPairing
        accountPairing = null
        signInQr?.setImageDrawable(null)
        if (sendCancel && pairing != null) api.tubeAccount(profileId, "/cancel", pairing.poll) { _, _, _ -> }
    }

    private fun paintSignIn(note: String? = null) {
        val plate = signInPlate ?: return
        val theme = app.theme
        plate.text = when {
            accountBusy -> "Working…"
            accountLocked -> "Unlock profile"
            accountTitle != null -> "Disconnect YouTube"
            accountPairing != null -> "Cancel pairing"
            else -> "Link YouTube from your phone"
        }
        signInQrRow?.visibility = if (accountPairing != null) View.VISIBLE else View.GONE
        plate.background = Views.rounded(
            theme.colorOr(if (accountTitle != null) "listFillFocused" else "listFill", theme.surface2),
            Screens.listRadius(app), theme.focusRingPx.coerceAtMost(theme.px(2f)),
            if (accountTitle != null) theme.brand else theme.colorOr("listStroke", theme.line))
        setRailNote("signin", note ?: when {
            accountLocked -> "Enter this profile’s PIN to manage its YouTube account."
            accountTitle != null -> "Connected as ${accountTitle}. Find uploads from your subscriptions in the Library."
            accountPairing != null -> "Open your camera, scan the QR code and approve on your phone."
            else -> "Link your YouTube account to see uploads from your subscriptions."
        })
    }

    private fun loadSubscriptions() {
        if (accountTitle == null || kidsProfile()) {
            subscriptionCards = emptyList()
            subscriptionError = null
            renderSubscriptions()
            return
        }
        val generation = authGen
        api.tubeAccount(profileId, "/subscriptions") { answer, _, error ->
            if (isFinishing || isDestroyed || generation != authGen) return@tubeAccount
            val videos = answer?.optJSONArray("videos")
            subscriptionCards = (0 until (videos?.length() ?: 0)).mapNotNull { index ->
                val video = videos?.optJSONObject(index) ?: return@mapNotNull null
                YtCard(video.optString("videoId"), video.optString("title"),
                    video.optString("thumb"), video.optString("channel"))
            }
            subscriptionError = error
            if (answer != null && !answer.optBoolean("linked", true)) accountTitle = null
            renderSubscriptions()
            paintSignIn()
        }
    }

    @Deprecated("Profile PIN activity result")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == TUBE_ACCOUNT_UNLOCK && resultCode == RESULT_OK) refreshTubeAccount()
    }

    override fun onDestroy() {
        cancelLink()
        super.onDestroy()
    }

    private fun railLabel(key: String): String = when (key) {
        "continue" -> "Continue watching"
        "signin" -> "YouTube account"
        "subscriptions" -> "Subscriptions"
        "upnext" -> "Up next"
        // Not "ScenixTube's Watch later". Keyless Innertube answers FEhistory HTTP 401 and the Watch later
        // playlist id HTTP 400, so this list can only ever be ScenixTube's own.
        "watchlater" -> "Watch later"
        "history" -> "History"
        else -> labelFor(key)
    }

    /** Paint one band from a list of cards. An empty band leaves its note to explain itself. */
    /**
     * Every band of this page answers through this one call: local lists, section feeds, an account's
     * rows. That is deliberately the single place a row set arrives, so the cache-first layer being
     * built for the hub (paint from what is stored, diff in the background, redraw only the bands that
     * changed) can be wired here without touching how any band is drawn or ordered.
     */
    private fun renderRail(key: String, cards: List<YtCard>, progress: Map<String, Float> = emptyMap()) {
        val rail = railRails[key] ?: return
        val items = cards.take(UP_NEXT_LIMIT).map { card ->
            val fraction = progress[card.videoId] ?: 0f
            TubeRows.itemOf(card).copy(
                progress = if (fraction > 0f)
                    Progress(positionMs = (1000f * fraction).toLong(), watchedMs = 1000L)
                else null,
            )
        }
        rail.adapter = ShelfAdapter(
            this, TubeShelfHost(key),
            // The shelf takes the pack's poster geometry — the same adapter Home uses, which is why a tube
            // band and a hub band never drift apart visually.
            BrowseRow(key, railLabel(key), "poster", items),
        )
        // A band with nothing in it takes a whole row of a television screen to say "nothing". It steps out
        // only when it also has nothing to explain: a note — why a row is empty, where its cards came from,
        // or that YouTube refused this clip — is content. Collapsing the band along with the note left bare
        // strips under the film and read to the household as "content bhi limited hai".
        Log.i(TAG, "tube-anat: band $key rendered with ${items.size} card(s), key present=${railRails.containsKey(key)}")
        updateBandVisibility(key)
    }

    /**
     * Move the thumb into the rails, starting at [index] and walking away from it while a band is collapsed:
     * an empty band is not a stop, so DOWN never parks the viewer on a row that shows nothing.
     */
    private fun focusRail(index: Int, backwards: Boolean = false): Boolean {
        var i = index
        while (i in railKeys.indices) {
            if (focusBand(railKeys[i])) return true
            i += if (backwards) -1 else 1
        }
        return false
    }

    private fun focusBand(key: String, position: Int = 0): Boolean {
        // The sign-in band has no cards to walk into, so its plate is the stop.
        if (key == "signin") {
            val plate = signInPlate ?: return false
            if (railBands[key]?.visibility != View.VISIBLE || plate.visibility != View.VISIBLE) return false
            return plate.requestFocus()
        }
        if (railBands[key]?.visibility != View.VISIBLE) return false
        val rail = railRails[key] ?: return false
        val count = rail.adapter?.itemCount ?: 0
        if (count == 0) return false
        // A RecyclerView builds its tiles as they come into view, so the first holder may not exist yet at
        // the moment the thumb is asked to jump here. Scroll it into place, take the holder if it is already
        // there, and otherwise follow up on the next frame — the walk never dead-ends on a tile that has not
        // been measured.
        val target = position.coerceIn(0, count - 1)
        rail.scrollToPosition(target)
        rail.findViewHolderForAdapterPosition(target)?.itemView?.let { return it.requestFocus() }
        rail.post { rail.findViewHolderForAdapterPosition(target)?.itemView?.requestFocus() }
        return true
    }
    /** The first band with something in it, so DOWN from the transport never lands on an empty row. */
    private fun firstFilledRail(): Int {
        for (i in railKeys.indices) {
            val key = railKeys[i]
            if (railBands[key]?.visibility == View.VISIBLE &&
                (key == "signin" || (railRails[key]?.adapter?.itemCount ?: 0) > 0)) return i
        }
        return 0
    }

    private fun setRailNote(key: String, text: String) {
        val note = railNotes[key] ?: return
        // The line under a section name is only ever an explanation — why a row is empty, where its cards
        // came from — so an empty one takes no space rather than leaving a gap under the heading.
        note.text = text
        note.visibility = if (text.isBlank()) View.GONE else View.VISIBLE
        // A band emptied first and explained second must stand back up to carry its note; the answer and
        // the reason it failed arrive on different passes.
        updateBandVisibility(key)
    }

    /** Paint the locally cached ScenixTube lists immediately, including while the Hub is offline. */
    private fun loadLocalRails() {
        // Up next is a session memory rather than a stored list: before anything has played there is nothing
        // to show, and an empty band must close up instead of holding a heading open over nothing.
        renderRail("upnext", emptyList())
        val cont = continueCards()
        renderRail("continue", cont.map { it.first }, cont.associate { it.first.videoId to it.second })
        setRailNote("continue", "")
        renderWatchLater()
        val history = TubeLibrary.history(this, profileId)
        mergedRail("history", history.map { it.asCard() }, history.associate { it.videoId to it.fraction() })
        renderSubscriptions()
    }

    private fun renderWatchLater(position: Int? = null) {
        val key = "watchlater"
        val rail = railRails[key]
        val restore = position ?: currentFocus?.takeIf { it.parent === rail }
            ?.let { rail?.getChildAdapterPosition(it) }?.takeIf { it >= 0 }
        val saved = TubeLibrary.watchLater(this, profileId)
        mergedRail(key, saved.map { it.asCard() }, saved.associate { it.videoId to it.fraction() })
        refreshTubeRail()
        if (restore != null && !focusBand(key, restore)) {
            val row = railKeys.indexOf(key)
            if (!focusRail(row + 1) && !focusRail(row - 1, backwards = true)) chipFor[category]?.requestFocus()
        }
    }

    private fun mergedRail(key: String, cards: List<YtCard>, fractions: Map<String, Float>) {
        renderRail(key, cards.distinctBy { it.videoId }, fractions)
        setRailNote(key, "")
    }

    private fun renderSubscriptions() {
        if (!railKeys.contains("subscriptions")) return
        renderRail("subscriptions", subscriptionCards)
        setRailNote("subscriptions", when {
            accountTitle == null -> ""
            subscriptionError != null -> subscriptionError.orEmpty()
            subscriptionCards.isEmpty() -> railEmptyNote("subscriptions")
            else -> ""
        })
    }

    /** Half-watched clips, newest first — the band that makes History read as a memory. */
    private fun continueCards(): List<Pair<YtCard, Float>> =
        TubeLibrary.continueWatching(this, profileId).map { it.asCard() to it.fraction() }

    private fun railEmptyNote(key: String): String = when (key) {
        "watchlater" -> "Hold a video card to save it here."
        "history" -> "Watched videos will appear here."
        "continue" -> "Nothing half-watched here yet."
        "subscriptions" -> "That account has no subscriptions ScenixTube can show."
        else -> ""
    }

    /** Paint this viewer's last catalogue immediately and refresh it off the UI thread. */
    private fun loadCategoryRails() {
        val gen = ++railGen
        val cached = TubeRows.rememberedSpecs(this, profileId)
        if (cached.isNotEmpty()) {
            paintCatalog(cached)
            loadLocalRails()
        } else if (!searchRequested && !searchOpen && query.isBlank()) {
            setNote(discoveryLoading)
        }
        Thread({
            val specs = runCatching { TubeRows.catalogSpecs(this, profileId, tube) }
                .onFailure { Log.w(TAG, "tube-catalog: catalogue ask failed", it) }
                .getOrDefault(emptyList())
            runOnUiThread {
                if (isFinishing || isDestroyed || gen != railGen) return@runOnUiThread
                if (specs.isEmpty()) {
                    if (cached.isEmpty()) loadFallbackRails()
                } else {
                    if (specs != cached) paintCatalog(specs)
                    if (cached.isEmpty()) loadLocalRails()
                    if (lastNote == discoveryLoading) setNote("")
                }
            }
        }, "scenix-tube-catalog").apply { isDaemon = true }.start()
    }

    private fun paintCatalog(specs: List<YtFeedSpec>) {
        val catalogKeys = specs.mapTo(HashSet()) { it.key }
        val topics = tube.feedCategories()
        val retired = railKeys.filter { it !in catalogKeys && it !in topics && it !in localRailKeys }
        for (key in retired) {
            railKeys.remove(key)
            railBands.remove(key)?.let { shelfColView?.removeView(it) }
            railRails.remove(key)
            railHeads.remove(key)
            railNotes.remove(key)
            topicForBand.remove(key)
        }
        for (spec in specs) {
            mountBand(spec.key, spec.title, spec.topic)
            renderRail(spec.key, spec.cards)
        }
        for (key in topics) {
            if (specs.any { it.topic == key }) {
                railRails[key]?.adapter = null
                setRailNote(key, "")
            }
        }
        refreshTopicBands()
        refreshTubeRail()
        focusDiscoveryRail(specs.firstOrNull { it.cards.isNotEmpty() &&
            TubeTopics.rowVisible(category, it.topic) }?.key)
        Log.i(TAG, "tube-nav: mounted ScenixTube discovery home with ${specs.size} rows")
    }

    private fun focusDiscoveryRail(key: String?) {
        if (key == null || !focusDiscovery || searchOpen || railBands[key]?.visibility != View.VISIBLE) return
        val scroll = shelvesScroll ?: return
        val rail = railRails[key] ?: return
        scroll.post {
            if (focusDiscovery && !searchOpen && rail === railRails[key]) {
                focusBand(key)
                scroll.scrollTo(0, 0)
                focusDiscovery = false
            }
        }
    }

    /** Mount a band this page was built without, or correct the heading of one already standing. */
    private fun mountBand(key: String, title: String, topic: String) {
        val col = shelfColView ?: return
        topicForBand[key] = topic
        if (railRails[key] == null) {
            val index = railKeys.indexOfFirst { it in localRailKeys }.takeIf { it >= 0 } ?: railKeys.size
            railKeys.add(index, key)
            col.addView(railBlock(key), index, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = app.theme.space("tubeRowGap", 12f) })
        }
        if (title.isNotBlank()) railHeads[key]?.text = title
    }

    private fun loadFallbackRails() {
        val offered = tube.feedCategories()
        val wanted = offered.filter { it != "trending" && railRails.containsKey(it) }
        val gen = railGen
        val viewer = TubeProfile.context(this, profileId)
        var foundDiscovery = false
        Log.i(TAG, "tube-anat: category rails asked=$wanted offered=${offered.size} " +
            "mounted=${railRails.size} gen=$gen")
        Thread({
            for (cat in wanted) {
                if (isFinishing || isDestroyed || gen != railGen) return@Thread
                val answer = tube.feed(cat)
                Log.i(TAG, "tube-anat: $cat answered cards=${answer.cards.size} " +
                    "error=${answer.error.ifBlank { "none" }} via=${answer.via.ifBlank { "?" }}")
                runOnUiThread {
                    // Home and the player carry the same bands now, so an answer paints wherever it lands;
                    // the row itself is the guard, because a rebuilt screen has already dropped it.
                    if (isFinishing || isDestroyed || gen != railGen || viewer != TubeProfile.context(this, profileId)) {
                        return@runOnUiThread
                    }
                    if (railRails[cat] == null) return@runOnUiThread
                    renderRail(cat, answer.cards)
                    setRailNote(cat, if (answer.cards.isEmpty()) {
                        val why = answer.error.ifBlank { "answered nothing" }
                        Log.i(TAG, "tube: ${cat} band answered nothing: $why")
                        "${labelFor(cat)} did not answer just now. Try again in a moment."
                    } else "")
                    refreshTubeRail()
                    if (answer.cards.isNotEmpty()) {
                        if (!foundDiscovery) {
                            foundDiscovery = true
                            loadLocalRails()
                            if (lastNote == discoveryLoading) setNote("")
                        }
                        focusDiscoveryRail(cat)
                    }
                }
            }
            runOnUiThread {
                if (!isFinishing && !isDestroyed && gen == railGen && !foundDiscovery && lastNote == discoveryLoading) {
                    setNote("ScenixTube discovery is unavailable right now")
                }
            }
        }, "scenix-tube-rails").apply { isDaemon = true }.start()
    }

    /**
     * Hand a tube card to the household's player — the one surface every press in this app plays on.
     * Returns false when the hand-off cannot be built, so the caller can say so on the page instead of
     * dropping the press.
     */
    private fun openTubeInDefaultPlayer(card: YtCard, resume: Boolean): Boolean =
        openTubeItem(TubeRows.itemOf(card), resume)

    private fun openTubeItem(item: Item, resume: Boolean): Boolean = try {
        startActivity(PlayerActivity.tubeIntent(this, profileId, item, resume))
        true
    } catch (t: Throwable) {
        Log.w(TAG, "tube-open: hand-off failed, staying on this page: ${t.message}", t)
        false
    }

    /** A rail card (or a slide on the stage) was pressed: the clip goes to the household's one player. */
    private fun playFromRail(card: YtCard, resume: Boolean = false) {
        // Owner ruling 2026-11-22: one player, not two. A ScenixTube clip opens the household's own player —
        // the mature one with the scrubber, the chips, the resume and the failover — and that screen asks this
        // page's plug-in for the copy. Keeping a second inline player here is how the same feature set drifted
        // apart: controls that existed in one and not the other, a seam the viewer reads as a bug.
        if (openTubeInDefaultPlayer(card, resume)) return
        // The hand-off is a startActivity inside this app. If it cannot be built, the press has to say so on
        // this page — there is no second player to fall back to any more.
        Log.w(TAG, "tube-open: could not open the household player for ${card.videoId}")
        setNote("The player would not open — press the card again, or pick another.")
    }
    /**
     * Keys the remote sends that no view asked for: the walk between shelves, and the sections panel.
     * Playback keys are not answered here — the household player owns its own transport, and this page
     * never has a picture to seek.
     */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (CardActionSheet.isOpen()) {
            if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
                CardActionSheet.close()
                return true
            }
            return super.dispatchKeyEvent(event)
        }
        if (event.action == KeyEvent.ACTION_DOWN) focusDiscovery = false
        // The rails are a column of bands, so one press of UP or DOWN means exactly one band over. The hub's
        // tile brings its own focus look but knows nothing about this screen's geography, so the walk between
        // bands is answered here, before the view tree's focus search can send the thumb sideways into a
        // neighbouring row.
        // The grid's first column still answers LEFT with the section menu, as the hand-drawn cards did:
        // the menu is where a viewer goes when the row they want is not on this page.
        // On a card, MENU and holding OK both open its actions. Elsewhere MENU opens sections.
        if (event.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_MENU) {
            if (currentFocus === lastRailTile && currentFocus?.isLongClickable == true) {
                return super.dispatchKeyEvent(event)
            }
            if (leftRail?.isOpen == true) closeGuide() else openGuide()
            return true
        }
        if (event.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_DPAD_DOWN &&
            currentFocus in chipFor.values && focusRail(firstFilledRail())) return true
        if (event.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_DPAD_LEFT &&
            !padOpen() &&
            currentFocus != null && currentFocus === lastRailTile && lastRailKey.isNotBlank()) {
            val grid = lastRailKey == "feed"
            val rail: RecyclerView? = if (grid) feedRail else railRails[lastRailKey]
            val position = rail?.getChildAdapterPosition(currentFocus!!) ?: -1
            val span = (rail?.layoutManager as? GridLayoutManager)?.spanCount ?: 1
            // A LEFT that cannot move sideways — the first column of the grid, the head of a shelf — is the
            // way into the panel, which is the rule home teaches.
            if (position >= 0 && (if (grid) position % span == 0 else position == 0)) {
                openGuide()
                return true
            }
        }
        if (event.action == KeyEvent.ACTION_DOWN && currentFocus === lastRailTile &&
            lastRailKey.isNotBlank() &&
            (event.keyCode == KeyEvent.KEYCODE_DPAD_UP || event.keyCode == KeyEvent.KEYCODE_DPAD_DOWN)) {
            val at = railKeys.indexOf(lastRailKey)
            if (at >= 0) {
                if (event.keyCode == KeyEvent.KEYCODE_DPAD_DOWN) {
                    focusRail(at + 1)
                    return true
                }
                if (focusRail(at - 1, backwards = true) || chipFor[category]?.requestFocus() == true) return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    /**
     * BACK peels this page off one layer at a time, which is the only rule a viewer has to remember: the
     * sections panel closes before the page does, and search closes before the page does. The last step
     * uncovers the Scenix page that launched this activity — it does not rebuild it.
     */
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        when {
            CardActionSheet.isOpen() -> CardActionSheet.close()
            leftRail?.isOpen == true -> closeGuide()
            // Letters first, then the page: BACK steps out of search back to the shelves the viewer was
            // reading rather than quitting the screen they only wanted to leave the keyboard of.
            accountPairing != null -> {
                cancelLink()
                paintSignIn()
            }
            padOpen() -> clearSearch()
            category != TubeTopics.HOME -> {
                selectTopic(TubeTopics.HOME)
                chipFor[TubeTopics.HOME]?.requestFocus()
            }
            else -> super.onBackPressed()
        }
    }

    /** Strip a bare video ID out of any YouTube URL shape (watch?v=, youtu.be/, embed/, shorts/). */
    /**
     * A bare video id, or nothing at all. The rule lives in [TubeLibrary.youtubeId] because the hub needs
     * exactly the same strictness for the same kind of input; this is the screen's door to it.
     */
    private fun extractYouTubeId(input: String): String = TubeLibrary.youtubeId(input)

    companion object {
        const val EXTRA_URL = "url"
        const val EXTRA_TITLE = "title"
        const val EXTRA_TUBE_HOME = "tube_home"
        const val EXTRA_PROFILE = "profile"
        /** Open this page already at its sign-in plate, which is what the console zone's door asks for. */
        const val EXTRA_SIGN_IN = "tube_signin"
        /** Open this page already at its search line, which is what the tube panel's Search row asks for. */
        const val EXTRA_ASK_SEARCH = "tube_search"
        /** How the viewer reached this page: as a room of the console shelf page, or on its own. The word
         *  decides what BACK and the panel's way out promise, so the two entries never leak into each other. */
        const val EXTRA_ENTRY = "tube_entry"
        const val ENTRY_ZONE = "zone"
        const val ENTRY_PAGE = "page"
        private const val TAG = "ScenixTube"

        /** A walk across the letter plates costs one search, not one per letter. */
        private const val PAD_SEARCH_DEBOUNCE_MS = 320L
        /**
         * Cards per rail. This was 10, which is what "content bhi limited load ho raha hai" looks like on a
         * television: a shelf of ten tiles ends in the middle of the screen with empty wall beside it, while
         * the answer that fed it carried twenty or more. A row now runs as far as the answer went.
         */
        private const val UP_NEXT_LIMIT = 24
        private const val TUBE_ACCOUNT_UNLOCK = 7301
        /** Scenix's one preference file, named here rather than through `core/Prefs.kt` (no key yet). */
        private const val PREFS_FILE = "scenix"
        /** Written the first time this install sees the YouTube grid: the BACK hint is taught once. */
        private const val PREF_YT_HINT = "yt_back_hint_shown"

        /** One door for future in-app callers (detail-page trailers, share intents). */
        fun intent(activity: Activity, url: String): Intent =
            Intent(activity, YouTubeActivity::class.java).putExtra(EXTRA_URL, url)
    }
}
