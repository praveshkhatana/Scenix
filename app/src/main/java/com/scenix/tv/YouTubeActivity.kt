package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.net.Uri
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
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.FileDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.dash.DashMediaSource
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.MergingMediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.source.SingleSampleMediaSource
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.media3.ui.PlayerView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.HomeLayoutSpec
import com.scenix.tv.core.Item
import com.scenix.tv.core.TopNav
import com.scenix.tv.core.Progress
import com.scenix.tv.core.Screens
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Views
import com.scenix.tv.core.YtCard
import com.scenix.tv.core.YtFeed
import com.scenix.tv.core.YtNext
import com.scenix.tv.core.YtStream
import com.scenix.tv.core.YouTubeTubePlugin
import com.scenix.tv.core.TubeCaptionTrack
import com.scenix.tv.core.TubeCaptions
import com.scenix.tv.core.PhonePairing
import com.scenix.tv.core.TubeAuth
import com.scenix.tv.core.TubeEntry
import com.scenix.tv.core.TubeLibrary
import com.scenix.tv.core.TvKeypad

/**
 * ScenixTube inside the Scenix TV app — ad-free YouTube that keeps this app's own look.
 *
 * The screen opens onto CONTENT: a D-pad grid of real YouTube cards for a category, with search as
 * a secondary action. Cards are pulled keyless from Innertube by [YouTubeTubePlugin] (search/browse,
 * no account, no Google services), and a card press resolves stream URLs off the UI thread before
 * Media3 opens them here — not in an external YouTube app.
 *
 * A link still works: launched with [EXTRA_URL] (a watch/youtu.be/shorts URL or a bare 11-char ID)
 * it goes straight to the same resolver and plays, which is what the rails and detail pages use.
 *
 * Inside this screen the viewer is watching YouTube, so the navigation feels like YouTube's TV app: a
 * slide-out menu of the sections this screen can answer, category tabs, and rails under the player that
 * roll into the next video when one ends. What it does NOT do is wear YouTube's clothes: every plate,
 * ring, chip and rail on these two screens is drawn from the active Scenix theme pack, the same grammar
 * the home page and the film player use, so Game, Dark, Kids, Scene and Ember each look like themselves.
 *
 * Scenix keeps exactly ONE door here — the first row of that menu, the Scenix mark labelled "Scenix
 * Home" — plus BACK, which peels off one layer at a time: menu, then player, then this whole screen.
 * Nothing from Scenix's own rails is mixed into the YouTube grid; one app, one voice per screen, and one
 * obvious way out.
 */
@OptIn(UnstableApi::class)
class YouTubeActivity : Activity() {

    private var player: ExoPlayer? = null
    private lateinit var app: AppContext
    private val tube by lazy { YouTubeTubePlugin(applicationContext) }
    /** The hub's read-only browse API. The shelf tile needs it for its artwork queue and its long-press
     *  sheet; ScenixTube's own content never travels through it. */
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }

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
    /** The home page's stack of shelves, and the grid a search answer uses instead of them. */
    private var shelvesScroll: ScrollView? = null
    private var gridScroll: ScrollView? = null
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
    /** Guards the category rails the way playGen guards playback: a newer screen drops older answers. */
    private var railGen = 0
    /** Every copy YouTube named for this clip, which is wider than the recovery ladder. */
    private var copyChoices: List<YtStream> = emptyList()
    /** Where a card was left last time, carried into the first load of a resumed clip. */
    private var pendingStartMs = -1L

    // ---- sign-in, in the rails ---------------------------------------------------------------------
    /** The plate a viewer presses for a code, and the sheet a code turns into. */
    private var signInPlate: TextView? = null
    private var signInQr: ImageView? = null
    private var signInCodeView: TextView? = null
    /** The line naming where to type the code, rewritten from whatever address Google hands back. */
    private var signInUrlView: TextView? = null

    /** A band's root view, so an empty band can step out of the layout instead of holding a row open. */
    private val railBands = LinkedHashMap<String, View>()

    /** The grid the search answers and a chosen section fill, when the hub's rail is not being used. */
    private var feedRail: RecyclerView? = null

    // One press of LEFT/RIGHT steps the fine jump, a held key the coarse one. Both are the hub player's own
    // numbers, read from the active pack (`player.seekBackMs` / `player.seekForwardMs`), so the console pack's
    // 10 s and 30 s are what a viewer feels here too and a pack that measures them differently moves this
    // screen with it. Crossing a twenty minute clip at one step a press is still a hundred presses, which is
    // why a held key switches to the coarse step from the third repeat on.
    private val seekFineMs get() = app.theme.seekBackMs.toLong()
    private val seekCoarseMs get() = app.theme.seekForwardMs.toLong()

    /** How long the overlay waits over a playing clip before stepping out — the pack's player number. */
    private val controlsHideMs
        get() = app.theme.token("player", "controlsHideMs", 6000.0).toInt().coerceAtLeast(2000)

    /** The chrome's in/out fades, in the pack's own animation family rather than in literals. */
    private fun chromeFadeMs(showing: Boolean): Long = app.theme.token(
        "anim", if (showing) "controlsFadeInMs" else "controlsFadeOutMs",
        if (showing) 220.0 else 360.0,
    ).toLong().coerceAtLeast(0L)
    private var signInOpen = false
    private var pendingCode: TubeAuth.DeviceCode? = null
    private var pollAttempts = 0
    private var pollTask: Runnable? = null
    private var signInQrRow: View? = null
    /** A newer code or a closed sheet drops whatever an older poll was still doing. */
    private var authGen = 0
    /** What the signed-in account answered, kept so a rail can be redrawn without asking again. */
    private var accountRows: Map<String, YtFeed> = emptyMap()
    private var accountGen = 0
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

    // ---- the player screen -----------------------------------------------------------------------
    /** Whose lists these are. Watch later and History are kept per profile on this television. */
    private var profileId: String = ""

    /** The measured boxes for this device, filled in when the player screen is built. */
    private data class PlayerBox(
        val windowW: Int, val windowH: Int,
        /** The 16:9 surface the picture fills edge to edge; there is no dead black inside it. */
        val surfaceW: Int, val surfaceH: Int,
        /** One rail row: poster plus one title line. The band under the player is exactly this tall. */
        val railTileW: Int, val bandH: Int,
    )
    private var box = PlayerBox(0, 0, 0, 0, 0, 0)

    /** The surface and everything drawn over it: title, transport, menus. */
    private var playerFrame: FrameLayout? = null
    private var chrome: LinearLayout? = null
    private var menuHolder: LinearLayout? = null
    private var menuKind: String = ""
    private var titleOverlay: TextView? = null
    private var seekLine: TubeSeekLine? = null
    private var elapsedText: TextView? = null
    private var durationText: TextView? = null
    private var prevChip: TextView? = null
    private var playChip: TextView? = null
    private var nextChip: TextView? = null
    private var back10Chip: TextView? = null
    private var fwd10Chip: TextView? = null
    private var speedChip: TextView? = null
    private var qualityChip: TextView? = null
    private var subsChip: TextView? = null
    private var audioChip: TextView? = null
    private var saveChip: TextView? = null

    /** Rails under the player, in the order a viewer is meant to read them. */
    private val railKeys = ArrayList<String>()
    /**
     * The rails themselves. Each one is the hub's own shelf adapter — [ShelfAdapter] is "the one card every
     * look at a title uses", and its geometry comes from `spacing.posterWidth/posterHeight`, `radii.card`,
     * `spacing.captionBlock` and the pack's `card`/`rows` choices — so ScenixTube's tiles are the same tile
     * Home, Search and My List draw under whichever theme is active, instead of a second drawing of it.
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
    private var heroIndex = 0
    private var navAnchorId = View.NO_ID
    private val railNotes = LinkedHashMap<String, TextView>()
    private var railsScroll: ScrollView? = null
    /** The slot the band list lives in, so the set can be rebuilt when sign-in state changes. */
    private var railsHost: FrameLayout? = null

    /** The card behind the chips: what a rail tap plays, and what Save for later stores. */
    private var playingCard: YtCard? = null
    /** Videos this press chain came through, so "Previous" can walk back without guessing. */
    private val playedStack = ArrayList<YtCard>()

    /** One video writes one History entry, however many times its copy is reloaded. */
    private var historyWrittenFor: String = ""

    // Subtitles and the option lists, all of them built from what YouTube actually answered.
    private var captionTracks: List<TubeCaptionTrack> = emptyList()
    private var captionChoice: TubeCaptionTrack? = null
    private var captionMenuNote: String = ""
    private var speeds = floatArrayOf(0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f)
    private var speedIdx = 2
    /** How many copies one play is allowed to fail through, whatever the quality menu offers. */
    private var triesLeft = 0

    /** Chrome fades on its own; any key brings it back. Both live on one main-thread handler. */
    private val ui = Handler(Looper.getMainLooper())
    private var hideTask: Runnable? = null
    private var tickTask: Runnable? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = (application as ScenixApp).ctx
        // The rails and the home page already carry the profile through an extra; Watch later and
        // History are scoped by it, so two people on one television keep two lists.
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        // The sign-in id can be handed to this screen once, from the command line, which is how the probe
        // that decides whether Google even accepts a television-shaped client gets run without a settings
        // page for a value nobody ships.
        intent?.getStringExtra(EXTRA_CLIENT_ID)?.takeIf { it.isNotBlank() }?.let {
            TubeAuth.setClientId(this, it)
        }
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
        stopTick()
        chrome = null; menuHolder = null; menuKind = ""; seekLine = null
        titleOverlay = null; railsScroll = null; playerFrame = null; railsHost = null
        railNotes.clear(); railKeys.clear(); railBands.clear()
        copyChoices = emptyList(); pendingStartMs = -1L
        playingCard = null
        cancelPoll(); pendingCode = null; signInOpen = false
        signInPlate = null; signInQr = null; signInCodeView = null; signInQrRow = null
        autoplayId = ""
        autoplayArmed = false
        resolvingNext = false
        nextGen++
        val theme = app.theme

        // Tile geometry comes from the active pack so this grid matches every other rail; a 16:9
        // poster because YouTube thumbnails are 16:9, not the tall posters the film rails use.
        // The grid's measure is the pack's poster card, not a size chosen for this page: `cards.poster`
        // declares the width and the aspect every other collection page lays its tiles out on.
        tileW = if (app.theme.rowStyle == "landscape") app.theme.space("posterWidth", 480f)
        else app.theme.posterTilePx().first
        tileGap = app.theme.space("gap", 24f)
        artH = if (app.theme.rowStyle == "landscape") app.theme.space("posterHeight", 270f)
        else app.theme.posterTilePx().second

        // The ground every other page in Scenix stands on — the pack's own wall, the same drawable
        // Settings, Browse and Detail read. A flat bg fill here was half of why this page looked like a
        // different app: the console pack paints a lit navy stage behind its rails, and it showed nowhere
        // in ScenixTube.
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = Screens.wall(app) ?: ColorDrawable(theme.bg)
            setPadding(0, theme.space("railTopGap", 18f), 0, 0)
            isFocusable = false
        }

        // Everything above the rails is the hub's: the same TopNav class, the same route ids, the
        // same 96 canvas-px bar the pack reserves for it. A composition that carries its own controls
        // (the console hub) asks for none, exactly as Browse honours that.
        val spec = app.theme.homeLayout
        val ownsNavigation = spec.navigation == HomeLayoutSpec.Navigation.UTILITY ||
            spec.navigation == HomeLayoutSpec.Navigation.NONE
        if (!ownsNavigation) {
            navBar = tubeTopBar()
            root.addView(navBar!!, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, theme.px(96f)))
        }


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
        heroView = buildHomeStage()
        heroView?.let {
            shelfCol.addView(it, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, heroStageHeight(it)))
        }
        // Tiles are the hub's tile at the pack's poster size, so the band under a rail is cut off by the
        // fold — which is what tells a viewer the page continues.
        for (key in railOrder()) {
            railKeys.add(key)
            shelfCol.addView(railBlock(key), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.space("rowGap", 38f) })
        }
        val shelves = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            clipToPadding = false
            clipChildren = false
            addView(shelfCol, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        shelvesScroll = shelves
        root.addView(shelves, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        val grid = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
            visibility = View.GONE
        }
        feedBox = grid
        val gridScroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            clipToPadding = false
            addView(grid, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        gridScroll.visibility = View.GONE
        this.gridScroll = gridScroll
        root.addView(gridScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        // The hub's status row: same slot height, same type token, and it says nothing until there is
        // something true to say.
        statusLine = Views.text(app, "sub", 24f, theme.ink2, "", gravity = Gravity.CENTER)
        root.addView(statusLine!!, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(80f)))
        showGrid(query.isNotBlank())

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

        // The shelves fill themselves: Scenix's own lists need no network, the section rows come from the
        // plugin, and an account's rows join when a Google account is attached to this television.
        loadLocalRails()
        loadCategoryRails()
        loadAccountRails()
        if (query.isNotBlank()) renderFeed() else setNote(lastNote)
        showBackHintOnce()
    }

    // ---- the home shell this page borrows ----------------------------------------------------

    /**
     * The hub's top bar, standing on ScenixTube as its section. Route ids are the shared ones, so
     * Movies / Series / Live / Games / Settings / Profile land on exactly the pages they do from home,
     * and the bar's geometry and wordmark come from whichever pack is active.
     */
    private fun tubeTopBar(): View {
        val nav = TopNav(
            this, app, profileId, "youtube", false, R.id.shelf_list,
            showsGames = BuildConfig.FEATURE_GAMES,
            showsLive = true,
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
            showsLive = true,
            showsGames = BuildConfig.FEATURE_GAMES,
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
        // The composition states its own height; the page only caps it so rails stay reachable below it.
        val wanted = homeSurface?.preferredHeightPx ?: stage.measuredHeight
            .takeIf { it > 0 } ?: resources.displayMetrics.heightPixels / 2
        val room = resources.displayMetrics.heightPixels - theme.space("heroReserve", 200f)
        return wanted.coerceAtMost(maxOf(room, theme.px(420f)))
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
        playFromRail(card, resume = resume)
    }

    /**
     * What feeds the stage: ScenixTube's own record, never a network round trip. The clip this television
     * stopped last comes first, then what it watched; a stage with nothing behind it stays off the page
     * rather than standing as an empty rectangle.
     */
    private fun heroFeedItems(): List<Item> {
        val kept = TubeLibrary.continueWatching(this, profileId)
        val source = if (kept.isEmpty()) TubeLibrary.entries(this, TubeLibrary.historyKey(profileId))
            else kept
        val seen = HashSet<String>()
        val out = ArrayList<Item>()
        for (entry in source) {
            val card = entry.asCard()
            if (card.videoId.isBlank() || !seen.add(card.videoId)) continue
            tubeCards[card.videoId] = card
            bandOf[card.videoId] = "hero"
            out.add(Item(
                identity = card.videoId, type = "video", title = card.title,
                poster = card.thumb.ifBlank { null }, backdrop = card.thumb.ifBlank { null },
            ))
            if (out.size >= 8) break
        }
        return out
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
        // The panel's measure is the pack's, not a number this file invented: the console pack declares a
        // 580 canvas-px menu column and a 18 canvas-px corner, so that is the door that opens here.
        val width = theme.px(theme.token("menu", "width", 580.0).toFloat())

        val scrim = View(this).apply {
            // The same veil the hub's pickers stand behind, so an open menu dims the page by the amount the
            // pack asked for instead of by a black wash chosen per screen.
            setBackgroundColor(Screens.dimColor(app))
            visibility = View.GONE
            isClickable = true
            setOnClickListener { closeGuide() }
        }
        guideScrim = scrim

        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = Screens.modalFill(app)
            setPadding(theme.space("panelPad", 30f), theme.space("panelPadV", 26f),
                theme.space("panelPad", 30f), theme.space("panelPadV", 26f))
            visibility = View.GONE
            translationX = -width.toFloat()
            elevation = theme.focusElevationPx.toFloat()
        }
        panel.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            // The page name in the voice every other page uses for a section head: `rowTitle` type, opened
            // out by the same tracking. A different word-size per screen is how a page stops looking themed.
            addView(Views.text(app, "rowTitle", 28f, theme.colorOr("rowInk", theme.ink), "ScenixTube",
                bold = true).apply { letterSpacing = 0.16f }, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = theme.space("captionGap", 12f) })

        guideRows.clear()
        panel.addView(guideRow("Scenix Home", R.drawable.brand_mark, brand = true) { leaveToScenix() },
            rowParams())
        panel.addView(guideRow("Search", R.drawable.ic_nav_search) { askSearch() }, rowParams())
        for (cat in tube.feedCategories()) {
            panel.addView(guideRow(labelFor(cat), iconFor(cat)) { jumpToBand(cat) }, rowParams())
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
        ViewGroup.LayoutParams.MATCH_PARENT,
        theme_rowHeight()
    ).apply { bottomMargin = app.theme.space("panelRowGap", 10f) }

    /** One menu row's height, from the pack's panel geometry rather than from a constant here. */
    private fun theme_rowHeight(): Int =
        app.theme.px(app.theme.token("panel", "rowHeight", 70.0).toFloat())

    /** One menu row: mark or icon on the left, label beside it, the shared halo when focused. */
    private fun guideRow(label: String, iconRes: Int, brand: Boolean = false, onPress: () -> Unit): View {
        val theme = app.theme
        // A menu row is a list row: the shared plate (`listItem` radius, the pack's `listFill` and its focused
        // fill, `listItem` height) rather than a white pill painted per screen.
        val radius = Screens.listRadius(app)
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = Screens.listHeight(app)
            setPadding(theme.space("panelPad", 30f) / 2, 0, theme.space("panelPad", 30f) / 2, 0)
            isFocusable = true
            isClickable = true
            contentDescription = label
            background = Screens.rowFill(app)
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
                    row.background = Screens.rowFillFocused(app) ?: Screens.rowFill(app)
                } else {
                    paintGuideRows()
                }
                // The focused plate carries the pack's own hover surface and its ink, so a lit row is the
                // hub's lit row; only the Scenix mark keeps its brand colour through the change.
                val onPlate = theme.colorOr("listInkFocused", theme.ink)
                for (i in 0 until row.childCount) {
                    val c = row.getChildAt(i)
                    if (c is ImageView) c.setColorFilter(
                        if (focused) theme.brand else if (brand) theme.brand else theme.ink2,
                        android.graphics.PorterDuff.Mode.SRC_IN)
                    if (c is TextView) c.setTextColor(
                        if (focused) onPlate else if (brand) theme.brand else theme.ink)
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
        val wanted = if (query.isNotBlank()) "Search" else labelFor(category)
        for (row in guideRows) {
            if (row.isFocused) continue
            // The row that names the page this screen is showing wears the pack's list plate; every other
            // row sits on nothing. Both are the shared fill so a marked row matches a marked row elsewhere.
            row.background = if (row.contentDescription == wanted) Screens.rowFill(app)
            else Views.rounded(Color.TRANSPARENT, Screens.listRadius(app))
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
        panel.animate().translationX(0f)
            .setDuration(app.theme.token("anim", "screenFadeMs", 180.0).toLong()).start()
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
        panel.animate().translationX(-width.toFloat())
            .setDuration(app.theme.token("anim", "screenFadeMs", 180.0).toLong()).withEndAction {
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
            onClick = { jumpToBand(cat) })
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
        via.startsWith("browse · ") -> "$label — ScenixTube's own list for this"
        via.startsWith("search · ") -> "$label — ScenixTube search for “${via.removePrefix("search · ")}”"
        else -> label
    }

    /** D-pad keypad search — the app's own TV keypad, so no second keyboard is built here. */
    private fun askSearch() {
        TvKeypad.prompt(this, app, "Search ScenixTube", query) { q ->
            val text = q.trim()
            if (text.isEmpty()) { clearSearch() } else { query = text; showGrid(true); loadSearch(text) }
        }
    }

    // ---- feed / search loading -----------------------------------------------------------------

    /** Home shows shelves, search shows the grid. Only one of them is ever on screen. */
    private fun showGrid(searching: Boolean) {
        heroView?.visibility = if (searching) View.GONE else View.VISIBLE
        shelvesScroll?.visibility = if (searching) View.GONE else View.VISIBLE
        gridScroll?.visibility = if (searching) View.VISIBLE else View.GONE
    }

    /**
     * A chip or a menu row jumps to the shelf it names instead of replacing the page. The shelf order is
     * fixed for a reason: a viewer learns where each collection lives, and walking back to it costs a key
     * press rather than a reload.
     */
    private fun jumpToBand(key: String) {
        closeGuide()
        if (query.isNotBlank()) {
            query = ""
            cards = emptyList()
            showGrid(false)
        }
        category = key
        chipFor.forEach { (name, chip) -> paintChip(chip, name == key) }
        val scroll = shelvesScroll ?: return
        railBands[key]?.let { scroll.smoothScrollTo(0, it.top) }
        // A collapsed band has nothing to focus; its heading note already said why when the answer landed.
        if (!focusBand(key)) setNote(railEmptyNote(key))
    }

    /** Back out of a search into the shelves the viewer was reading. */
    private fun clearSearch() {
        query = ""
        cards = emptyList()
        showGrid(false)
        chipFor.forEach { (name, chip) -> paintChip(chip, name == category) }
        setNote(lastNote)
        focusRail(firstFilledRail())
    }

    private fun loadFeed(cat: String) {
        category = cat
        query = ""
        showGrid(true)
        chipFor.forEach { (name, chip) -> paintChip(chip, name == cat) }
        setNote("Loading ${labelFor(cat).lowercase()}…")
        showBusy()
        val gen = ++feedGen
        Thread({
            val answer = tube.feed(cat)
            runOnUiThread {
                if (isFinishing || gen != feedGen || mode != MODE_BROWSE) return@runOnUiThread
                cards = answer.cards
                // A transport failure has its own name in the log; what the viewer reads is one honest
                // sentence, never a protocol word like a timeout or an HTTP number.
                if (answer.cards.isEmpty() && answer.error.isNotBlank())
                    Log.i(TAG, "tube: ${cat} feed answered nothing: ${answer.error}")
                setNote(if (answer.cards.isEmpty())
                    "YouTube did not answer ${labelFor(cat).lowercase()} just now. Try again in a moment."
                else feedSourceNote(labelFor(cat), answer.via))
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
                    "Nothing for “$q” — ScenixTube did not answer, or the search is blocked here."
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
        wait.addView(Views.text(app, "li", 20f, theme.ink2, "Loading ScenixTube…", maxLines = 1),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = theme.px(16f) })
        box.addView(wait)
    }

    private fun columns(): Int {
        val usable = resources.displayMetrics.widthPixels - app.theme.gutter * 2 - tileGap
        return ((usable + tileGap) / (tileW + tileGap)).coerceAtLeast(1)
    }

    /**
     * Paint the grid: the hub's own tile, laid out in rows of equal width by the same adapter every other
     * collection page uses, so a search result here and one in the hub are cut from the same cloth — same
     * corner, same caption block, same glow when the thumb lifts a tile.
     */
    private fun renderFeed() {
        val box = feedBox ?: return
        val theme = app.theme
        box.removeAllViews()
        if (cards.isEmpty()) {
            box.addView(emptyState(), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.space("rowGap", 38f) })
            return
        }
        val items = cards.map { card ->
            tubeCards[card.videoId] = card
            bandOf[card.videoId] = "feed"
            Item(
                identity = card.videoId, type = "video", title = card.title,
                poster = card.thumb.ifBlank { null }, backdrop = card.thumb.ifBlank { null },
            )
        }
        val rail = RecyclerView(this).apply {
            layoutManager = GridLayoutManager(this@YouTubeActivity, columns())
            itemAnimator = null
            clipChildren = false
            clipToPadding = false
            setPadding(theme.gutter, theme.space("railGlowPad", 44f), theme.gutter,
                theme.space("railGlowPad", 44f))
            adapter = ShelfAdapter(this@YouTubeActivity, tubeHost,
                BrowseRow("feed", labelFor(category), "poster", items))
        }
        feedRail = rail
        // A vertical list inside this page's scroll column would measure nothing at all — the page hands out
        // no height bound. So the grid states its own: rows of the pack's poster, plus the captions under
        // them, plus the glow padding top and bottom.
        val columns = columns().coerceAtLeast(1)
        val rows = (items.size + columns - 1) / columns
        val artH = theme.space("posterHeight", if (theme.rowStyle == "landscape") 270f else 420f)
        val captionH = theme.px(theme.type("h3", 34f)) + theme.space("captionGap", 12f)
        val glowPad = theme.space("railGlowPad", 44f)
        val height = rows * (artH + captionH) + (rows - 1) * theme.space("gap", 24f) + glowPad * 2
        box.addView(rail, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, height.coerceAtLeast(artH + captionH + glowPad * 2)))
        // The thumb starts on the first tile, so the remote has somewhere to go without a press first.
        rail.post { rail.findViewHolderForAdapterPosition(0)?.itemView?.requestFocus() }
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
                openPlayer(queue, card.title, card.videoId, card)
            }
        }, "scenix-tube-resolve").apply { isDaemon = true }.start()
    }

    /** The link path (EXTRA_URL): same resolver, so a shared link obeys the same codec policy. */
    private fun playLink(raw: String, title: String) {
        val videoId = extractYouTubeId(raw)
        if (videoId.isBlank()) {
            showBrowse()
            setNote("That is not a ScenixTube link — browse the categories instead.")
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
     * The playback half: a 16:9 surface, Scenix-drawn controls over it, and the rails under it.
     *
     * This is the answer to "the playable area looks temporary". Measured on the BRAVIA at a 1920x1080
     * window with the theme scale at 1.5, the old layout gave the PlayerView the whole width and pushed a
     * 353 px band out of its bottom, so the view was 1920x727 while
     * [AspectRatioFrameLayout.RESIZE_MODE_FIT] letterboxed the picture down to 1292x727 — 314 px of dead
     * black on each side — and the band's own cards ran off the bottom of the screen.
     *
     * The new geometry takes the picture first: the surface is exactly 16:9 and as tall as the window
     * allows once one rail band is left under it, so the view rect and the picture rect are the same box
     * (1550x870 here, plus 44 percent of picture area). Everything else is drawn OVER that box — title,
     * transport, menus — and the rails get the strip that remains, scrolling on their own. Both boxes are
     * logged (`tube-geo`) so the change can be checked from logcat, not only from a screenshot.
     */
    private fun openPlayer(queue: List<YtStream>, title: String, videoId: String = "",
        card: YtCard? = null, startAt: Long = -1L,
    ) {
        if (mode != MODE_PLAYER || playerView == null) {
            mode = MODE_PLAYER
            releasePlayer()
            playQueue = queue
            playingId = videoId
            playIdx = 0
            triesLeft = MAX_TRIES
            playingCard = card ?: YtCard(videoId, title, "", "")
            captionTracks = emptyList(); captionChoice = null; captionMenuNote = ""
            historyWrittenFor = ""
            speedIdx = 2
            copyChoices = emptyList()
            pendingStartMs = startAt
            buildPlayerScreen(title)
            val p = ExoPlayer.Builder(this).build()
            player = p
            playerView?.player = p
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
            playQueue = queue
            playingId = videoId
            playIdx = 0
            triesLeft = MAX_TRIES
            playingCard?.let { old ->
                if (old.videoId.isNotBlank() && old.videoId != videoId) {
                    playedStack.add(old)
                    while (playedStack.size > 20) playedStack.removeAt(0)
                }
            }
            playingCard = card ?: YtCard(videoId, title, "", "")
            captionTracks = emptyList(); captionChoice = null; captionMenuNote = ""
            historyWrittenFor = ""
            copyChoices = emptyList()
            pendingStartMs = startAt
        }
        showChrome(focus = false)
        titleOverlay?.text = title.ifBlank { "ScenixTube" }
        playCurrent("")
        pendingStartMs = -1L
        loadUpNext(videoId)
        loadCaptionTracks(videoId)
        startTick()
    }

    // ---- the player screen's geometry -------------------------------------------------------------

    /**
     * The arithmetic above, in one place, so the numbers a report quotes are the numbers the layout uses.
     * A rail band costs one poster plus one title line, and the picture keeps every pixel of height that
     * is left, capped at its own aspect ratio. `ytRailTileWidth` lets a theme ask for bigger cards; the
     * surface simply hands the difference back.
     */
    private fun playerGeometry(): PlayerBox {
        val theme = app.theme
        val dm = resources.displayMetrics
        val w = if (dm.widthPixels > 0) dm.widthPixels else theme.canvasWidth
        val h = if (dm.heightPixels > 0) dm.heightPixels else theme.canvasHeight
        val tileW = theme.px(theme.packInt("ytRailTileWidth", 180).toFloat())
        val bandH = tileW * 9 / 16 + theme.px(26f) + theme.px(12f)
        var surfaceH = minOf(h - bandH, w * 9 / 16).coerceAtLeast(theme.px(360f))
        var surfaceW = surfaceH * 16 / 9
        if (surfaceW > w) {
            surfaceW = w
            surfaceH = surfaceW * 9 / 16
        }
        return PlayerBox(w, h, surfaceW, surfaceH, tileW, bandH)
    }

    /** The player screen: one frame for the picture and its overlays, one scroll region of rails. */
    private fun buildPlayerScreen(title: String) {
        val theme = app.theme
        box = playerGeometry()
        Log.i(TAG, "tube-geo window=${box.windowW}x${box.windowH} surface=${box.surfaceW}x${box.surfaceH}" +
            " pictureTop=0 pictureBottom=${box.surfaceH} railBandTop=${box.surfaceH} railBand=${box.bandH}" +
            " railTile=${box.railTileW}")

        val root = FrameLayout(this).apply {
            setBackgroundColor(theme.bg)
            clipChildren = false
            clipToPadding = false
        }

        val frame = FrameLayout(this).apply { clipChildren = false; clipToPadding = false }
        playerFrame = frame
        val view = PlayerView(this).apply {
            // media3's own controller stays off: it carries YouTube-shaped chrome, and this screen's
            // transport is drawn in the same chip-and-ring grammar as the rest of Scenix. Verified against
            // media3 1.4.1, where PlayerView has no setControllerView to swap a foreign one in anyway.
            useController = false
            controllerAutoShow = false
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
            setShutterBackgroundColor(theme.bg)
            isFocusable = false
        }
        playerView = view
        frame.addView(view, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        // The title used to be a permanent strip above the video, height the picture paid for all film
        // long. It is an overlay now, and it steps out with the rest of the chrome.
        val label = Views.text(app, "li", 20f, app.theme.colorOr("chromeInk", Color.WHITE),
            title.ifBlank { "ScenixTube" },
            bold = true, maxLines = 1)
        label.setPadding(theme.px(28f), theme.px(20f), theme.px(28f), theme.px(22f))
        label.background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
            intArrayOf(scrim(theme.bg, 210), scrim(theme.bg, 0)))
        label.setShadowLayer(theme.px(8f).toFloat(), 0f, 0f, scrim(theme.bg, 230))
        titleOverlay = label
        playLabel = label
        frame.addView(label, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))

        frame.addView(buildChrome(), FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        root.addView(frame, FrameLayout.LayoutParams(box.surfaceW, box.surfaceH).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
        })

        // The rails sit below that box, never inside it: the picture's bottom edge and the first band's
        // top edge are the same number by construction.
        // A host of its own so the band list can be rebuilt — signing in adds a row that did not exist a
        // second ago — without touching the picture box above it. Same layout parameters as before, so the
        // first band still begins exactly at the picture's bottom edge.
        val host = FrameLayout(this)
        host.addView(buildRails(), FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        railsHost = host
        root.addView(host, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP
        ).apply { topMargin = box.surfaceH })
        setContentView(root)
    }

    /** Alpha on a theme colour, so every pack keeps its own ink while an overlay still reads. */
    private fun scrim(color: Int, alpha: Int): Int = (color and 0x00FFFFFF) or (alpha shl 24)

    /**
     * The overlay the viewer drives: one line of scrub, one line of transport, and menus that open in
     * place. Nothing here is permanently on screen — it steps out of the picture when the remote is quiet,
     * which is what makes the surface read as video rather than as a page with a video in it.
     */
    private fun buildChrome(): View {
        val theme = app.theme
        val band = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable(GradientDrawable.Orientation.BOTTOM_TOP,
                intArrayOf(scrim(theme.bg, 245), scrim(theme.bg, 150), Color.TRANSPARENT))
            setPadding(theme.gutter, theme.space("chromePadTop", 34f), theme.gutter,
                theme.space("panelPadV", 26f))
            clipChildren = false
            clipToPadding = false
            visibility = View.GONE
        }
        chrome = band

        // Menus open into this row instead of over a dialog, so the transport never moves under a thumb
        // that was already reaching for it.
        val menu = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            visibility = View.GONE
            clipChildren = false
            clipToPadding = false
        }
        menuHolder = menu
        band.addView(menu, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        val times = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        elapsedText = Views.text(app, "meta", 15f, theme.colorOr("chromeInk", Color.WHITE), "0:00")
        durationText = Views.text(app, "meta", 15f,
            scrim(theme.colorOr("chromeInk", Color.WHITE), 200), "", gravity = Gravity.END)
        val line = TubeSeekLine()
        seekLine = line
        times.addView(elapsedText, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        // The bar is a thumb-sized target, not a hairline: at 34 canvas px a thumb-sized row on a remote
        // still lands on it, and the pack may ask for more.
        times.addView(line, LinearLayout.LayoutParams(0, theme.space("seekHeight", 34f), 1f).apply {
            leftMargin = theme.space("gap", 24f); rightMargin = theme.space("gap", 24f)
        })
        times.addView(durationText!!, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        band.addView(times, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        prevChip = controlChip(row, "Previous video") { playPreviousVideo() }
        back10Chip = controlChip(row, "Back ${seekFineMs / 1000} seconds") { seekBy(-seekFineMs) }
        playChip = controlChip(row, "Play or pause") { togglePlay() }
        fwd10Chip = controlChip(row, "Forward ${seekFineMs / 1000} seconds") { seekBy(seekFineMs) }
        nextChip = controlChip(row, "Next video") { playNextVideo() }
        speedChip = controlChip(row, "Playback speed") { openMenu("speed") }
        qualityChip = controlChip(row, "Picture quality") { openMenu("quality") }
        subsChip = controlChip(row, "Subtitles") { openMenu("cc") }
        audioChip = controlChip(row, "Audio language") { openMenu("audio") }
        saveChip = controlChip(row, "Save for later") { toggleWatchLaterPress() }
        band.addView(row, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.space("chromeRowGap", 18f) })

        wireChromeArrows()
        paintControls()
        return band
    }

    /** A transport control in this app's chip grammar: text, a plate, a ring — no Material widget. */
    private fun controlChip(parent: LinearLayout, desc: String, action: () -> Unit): TextView {
        val theme = app.theme
        val chip = Views.text(app, "chip", 19f, theme.colorOr("chromeInk", Color.WHITE), "",
            bold = true, gravity = Gravity.CENTER)
        chip.contentDescription = desc
        chip.setPadding(theme.space("chipPadX", 20f), theme.space("chipPadY", 11f),
            theme.space("chipPadX", 20f), theme.space("chipPadY", 11f))
        parent.addView(chip, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = theme.space("chipGap", 12f) })
        // Every chip is a focus stop first and a button second: the ring is how a remote user sees that a
        // greyed-out option exists at all.
        Focus.attach(chip, chip, app, theme.radius("chip", 999f), scale = false, elevate = false,
            control = true, onClick = { action(); armHide() })
        return chip
    }

    /**
     * Paint the transport for what this clip can actually do right now. An option that is not available is
     * still drawn, greyed, with its reason in the label — a control that vanishes reads as a bug on a TV,
     * where nobody can scroll to look for it.
     */
    private fun paintControls() {
        val p = player
        val q = playQueue.getOrNull(playIdx)
        styleChip(prevChip, "Previous", playedStack.isNotEmpty())
        styleChip(back10Chip, "-10", p != null)
        styleChip(playChip, if (p?.playWhenReady == true) "Pause" else "Play", p != null)
        styleChip(fwd10Chip, "+10", p != null)
        styleChip(nextChip, "Next", upNext.any { it.videoId != playingId } || autoplayId.isNotBlank())
        styleChip(speedChip, "Speed ${speedLabel(speeds[speedIdx])}", p != null, selected = speedIdx != 2)
        styleChip(qualityChip, "Quality " + (q?.let { if (it.height > 0) "${it.height}p" else it.kind } ?: "-"),
            playQueue.count { it.url.isNotBlank() } > 0)
        val cc = captionChoice
        styleChip(subsChip, when {
            cc != null -> "CC " + cc.label.take(10)
            captionTracks.isEmpty() -> "CC none"
            else -> "CC off"
        }, captionTracks.isNotEmpty(), selected = cc != null)
        // Measured on the keyless player answer: no audioTracks block at all, so this chip is honest and
        // disabled rather than opening an empty menu.
        styleChip(audioChip, "Audio one track", enabled = false)
        val saved = playingCard?.videoId?.let { TubeLibrary.isSaved(this, profileId, it) } == true
        styleChip(saveChip, if (saved) "Saved" else "Save", playingCard != null, selected = saved)
    }

    /** One chip's label, plate and focusability: greyed but present when it cannot be used. */
    private fun styleChip(chip: TextView?, label: String, enabled: Boolean, selected: Boolean = false) {
        val theme = app.theme
        chip ?: return
        chip.text = label
        // A disabled control keeps its place and shows its reason; the pack's chip colours decide the plate
        // when it has one, and a translucent surface2 is what survives sitting over moving video.
        val ink = theme.colorOr("chromeInk", Color.WHITE)
        chip.setTextColor(when {
            !enabled -> scrim(theme.ink3, 150)
            selected -> theme.brand
            else -> ink
        })
        val packChip = theme.colorOr("chipBg", 0)
        chip.background = Views.rounded(
            if (selected && packChip != 0) packChip
            else if (selected) scrim(theme.surface2, 235)
            else scrim(theme.surface2, if (enabled) 120 else 60),
            theme.radius("chip", 999f), theme.px(1f),
            if (!enabled) scrim(theme.line, 110) else if (selected) theme.brand else scrim(theme.line, 160))
        chip.isFocusable = enabled
        chip.isClickable = enabled
    }

    /** LEFT/RIGHT on the scrub line seek instead of walking off it; DOWN hands the thumb to the rails. */
    private fun wireChromeArrows() {
        val seek = seekLine ?: return
        // One View following the same focus grammar as every other control here: a ring, no scale.
        Focus.attach(seek, seek, app, app.theme.radius("chip", 999f), scale = false, elevate = false,
            control = true,
            onClick = { togglePlay() },
            arrow = { code ->
                // LEFT and RIGHT never reach here: dispatchKeyEvent owns them so a held key can escalate to
                // minute-long steps. DOWN walks out of the transport into the shelves below the picture.
                when (code) {
                    KeyEvent.KEYCODE_DPAD_DOWN -> {
                        closeMenu()
                        setRailsShown(true)
                        focusRail(firstFilledRail())
                        true
                    }
                    else -> false
                }
            })
        seek.setOnFocusChangeListener { v, focused ->
            seek.focused = focused
            v.invalidate()
        }
    }

    // ---- the rails under the player ---------------------------------------------------------------

    /**
     * The scroll region below the picture: Up next, then ScenixTube's own Watch later and History, then
     * the category rows. Each band is a heading at the left of one horizontally scrolling row of cards, so
     * one band costs the picture exactly one poster height and the set as a whole never overlaps the video.
     */
    private fun buildRails(): View {
        val theme = app.theme
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
            setPadding(theme.gutter, theme.space("listGap", 10f), theme.gutter,
                theme.space("panelPadV", 26f))
        }
        railKeys.clear(); railNotes.clear(); railBands.clear()
        for (key in railOrder()) {
            railKeys.add(key)
            col.addView(railBlock(key), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.space("listGap", 10f) })
        }
        val scroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            clipToPadding = false
            clipChildren = false
            addView(col, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        railsScroll = scroll
        loadLocalRails()
        loadCategoryRails()
        return scroll
    }

    /**
     * Rebuild every band in place. Signing in adds the Subscriptions row and merges account cards into
     * Watch later and History; signing out takes both back away. The old scroll view is dropped rather than
     * patched, because a rail's focus order and its arrow wiring are built together.
     */
    private fun rebuildRails() {
        val host = railsHost ?: return
        railsScroll?.let { host.removeView(it) }
        host.addView(buildRails(), FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        signInPlate?.requestFocus()
    }

    /** Up next, Watch later, History, then the categories the plugin can actually answer. */
    private fun railOrder(): List<String> {
        // Sign-in is the only affordance that changes what YouTube itself will answer, so it sits directly
        // above the rows YouTube feeds — not in front of the three local bands, which work signed out.
        // Subscriptions is the one band that exists only because of a sign-in, so it joins the order at the
        // same moment the plate becomes a signed-in line — and never on a Kids profile.
        val account = if (!kidsProfile() && TubeAuth.isSignedIn(this)) listOf("subscriptions") else emptyList()
        val signIn = if (kidsProfile()) emptyList() else listOf("signin")
        return listOf("continue", "upnext", "watchlater", "history") + signIn + account +
            tube.feedCategories().filter { it != "trending" }
    }

    /**
     * A Kids profile gets no sign-in plate at all: the household's adult-content rule already governs what
     * those shelves may show, and offering to log a child's Google account in would undo it with one press.
     * The hub keeps its own per-profile flag private to LocalHub, so the active pack's Kids stage is the
     * signal this screen can read — the same one DetailActivity gates on.
     */
    private fun kidsProfile(): Boolean =
        app.theme.homeLayout.family == com.scenix.tv.core.HomeLayoutSpec.Family.KIDS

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
        val compact = mode == MODE_PLAYER
        val band = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        val head = Views.text(
            app, if (compact) "li" else "rowTitle", if (compact) 19f else 28f,
            if (compact) theme.ink else theme.colorOr("rowInk", theme.ink),
            railLabel(key), bold = true, maxLines = 2,
        )
        head.setPadding(theme.gutter, 0, theme.gutter, theme.px(12f))
        band.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val note = Views.text(app, "sub", 20f, theme.ink3, "", maxLines = 2)
        note.setPadding(theme.gutter, 0, theme.gutter, 0)
        note.visibility = View.GONE
        railNotes[key] = note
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
            setPadding(theme.gutter, theme.space("railGlowPad", 44f), theme.gutter,
                theme.space("railGlowPad", 44f))
        }
        railRails[key] = rail
        band.addView(rail, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        railBands[key] = band
        return band
    }

    /**
     * The shelf tile's routes, pointed at tube content: pressing a tile plays that video here, and every
     * hub-only gesture (hide this row from Home, see-all, favourite writes against the hub record) steps
     * aside, because a tube card belongs to YouTube rather than to this household's library.
     */
    private inner class TubeShelfHost : ShelfHost {
        override fun app() = this@YouTubeActivity.app
        override fun api(): BrowseApi = this@YouTubeActivity.api
        override fun profileId(): String = this@YouTubeActivity.profileId
        override fun heroPos(): Int = -1
        override fun navAnchorId(): Int = View.NO_ID
        override fun onCardFocused(card: View, item: Item) {
            lastRailTile = card
            lastRailKey = tubeCards[item.identity]?.let { bandOf[it.videoId] } ?: lastRailKey
        }
        override fun onSlideFocused(position: Int) {}
        override fun focusFeatured(position: Int) {}
        override fun openDetail(item: Item) {
            val card = tubeCards[item.identity] ?: return
            playFromRail(card, resume = lastRailKey == "continue" || lastRailKey == "history")
        }
        override fun openLive(item: Item) = openDetail(item)
        override fun openRowFull(row: BrowseRow) {
            // A tube row is already the whole answer YouTube gives for it; there is no deeper hub list to
            // open, so the see-all tile would be a door onto the same room.
        }
        override fun managesRows(): Boolean = false
    }

    private val tubeHost by lazy { TubeShelfHost() }

    /** Which band a card is currently drawn in — what lets a focused tile answer "which row am I in?". */
    private val bandOf = HashMap<String, String>()


    /** The QR's side in canvas px, so the code row and the proof log measure the same thing. */
    private fun signInQrPx(): Int = app.theme.space("signInQrSize", 116f)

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
        val compact = mode == MODE_PLAYER
        val head = Views.text(
            app, if (compact) "li" else "rowTitle", if (compact) 19f else 28f,
            if (compact) theme.ink else theme.colorOr("rowInk", theme.ink),
            railLabel("signin"), bold = true, maxLines = 2,
        )
        head.setPadding(theme.gutter, 0, theme.gutter, theme.px(12f))
        band.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val note = Views.text(app, "sub", 20f, theme.ink3, "", maxLines = 3)
        note.setPadding(theme.gutter, 0, theme.gutter, 0)
        railNotes["signin"] = note

        val plate = Views.text(app, "li", 22f, theme.ink, "", bold = true, maxLines = 1)
        plate.contentDescription = "Sign in with your Google account"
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
        // The code row: a QR for the phone's camera and the same code spelled out for someone typing it.
        // It is hidden until a code exists, so signed out this band is one plate tall like any other row.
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
        val code = Views.text(app, "li", 34f, theme.ink, "", bold = true, gravity = Gravity.START)
        code.letterSpacing = 0.12f
        signInCodeView = code
        codeCol.addView(code)
        signInUrlView = Views.text(app, "meta", 14f, theme.ink2,
            "Or type this code at " + TubeAuth.ACTIVATE_URL.removePrefix("https://"), maxLines = 2)
        codeCol.addView(signInUrlView)
        qrRow.addView(codeCol, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { leftMargin = theme.px(20f) })
        // Plate, QR and the typed code are siblings in one row on purpose. Measured on this television with
        // the Game pack active: a rail band is 141 px tall (railTile=180), and the tallest thing here is the
        // QR at theme.px(116) = 116 px, so the row costs one band and nothing has to scroll to finish a
        // sign-in. Stacked, plate over QR, the same content would have needed ~250 px — half below the fold.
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
        // A line that proves this band was built and in which state, readable from a log dump without
        // pressing anything. No token appears here, ever.
        Log.i(TAG, "tube-auth: sign-in band built height=${signInQrPx()}px plate=" +
            "${if (TubeAuth.clientId(this).isBlank()) "no-id" else "id-set"} " +
            "signedIn=${TubeAuth.isSignedIn(this)}")
        signInQrRow = qrRow
        railBands["signin"] = band
        paintSignIn()
        // The opening line has to survive a rebuild, since rebuilding is exactly what a sign-in triggers.
        setRailNote("signin", signInIdleNote())
        return band
    }

    /**
     * One press on the plate. Signed out it asks Google for a code, and pressing again replaces an old
     * code with a fresh one rather than leaving a dead QR on screen. Signed in it signs this television
     * out, which is the only account action a viewer is likely to want from a rail.
     */
    private fun signInPress() {
        if (TubeAuth.isSignedIn(this)) {
            TubeAuth.clear(this)
            cancelPoll()
            pendingCode = null
            accountRows = emptyMap()
            accountGen++
            // Rebuilding takes the Subscriptions band away and repaints every note from the now-signed-out
            // state, so no separate refresh call is needed here.
            rebuildRails()
            return
        }
        signInOpen = true
        signInQrRow?.visibility = View.GONE
        paintSignIn()
        issueSignIn()
    }

    /** Ask for a code. Network work, so off the UI thread like every other ask in this app. */
    private fun issueSignIn() {
        val gen = ++authGen
        setRailNote("signin", "Asking Google for a code…")
        Thread({
            val answer = TubeAuth.requestDeviceCode(this)
            runOnUiThread {
                if (isFinishing || isDestroyed || gen != authGen || !signInOpen) return@runOnUiThread
                val result = answer.first
                val code = answer.second
                when (result.status) {
                    TubeAuth.AuthStatus.OK -> {
                        // Non-null by contract (requestDeviceCode returns a code with OK), checked here so
                        // a half-filled Google answer cannot reach the poll loop.
                        val fresh = code ?: run {
                            setRailNote("signin", "Google gave no code to show.")
                            return@runOnUiThread
                        }
                        pendingCode = fresh
                        showSignInCode(fresh)
                        startPoll(fresh)
                    }
                    else -> {
                        pendingCode = null
                        signInCodeView?.text = ""
                        signInQr?.setImageDrawable(null)
                        setRailNote("signin", result.message)
                    }
                }
                paintSignIn()
            }
        }, "scenix-tube-auth").apply { isDaemon = true }.start()
    }

    /** Draw the QR and the typed code. The token itself is never drawn anywhere. */
    private fun showSignInCode(code: TubeAuth.DeviceCode?) {
        code ?: return
        signInQrRow?.visibility = View.VISIBLE
        val url = code.verificationUrl.ifBlank { TubeAuth.ACTIVATE_URL }
        val size = signInQrPx()
        val bitmap = PhonePairing.renderQr(url, size)
        if (bitmap == null) {
            // The encoder refusing is rare; the honest answer is the address, not a blank square.
            signInQr?.setImageDrawable(null)
            signInCodeView?.text = url
        } else {
            signInQr?.setImageBitmap(bitmap)
            signInCodeView?.text = code.userCode
        }
        signInCodeView?.letterSpacing = 0.12f
        // Google answers this client with its own address (measured: https://www.google.com/device), and a
        // viewer should be pointed where the code was issued rather than at an address ScenixTube guessed.
        signInUrlView?.text = "Or type this code at " + url.removePrefix("https://")
        setRailNote("signin", "Point a phone at the code, or type it in. ScenixTube will keep asking.")
    }

    /** Poll on the interval Google asked for — not faster, which is how a TV gets throttled. */
    private fun startPoll(code: TubeAuth.DeviceCode) {
        cancelPoll()
        val gen = ++authGen
        val task = object : Runnable {
            override fun run() {
                val current = pendingCode ?: return
                Thread({
                    val result = TubeAuth.pollDeviceToken(this@YouTubeActivity, current.deviceCode)
                    runOnUiThread {
                        // A code that has been replaced or closed mid-flight must not report back.
                        if (isFinishing || isDestroyed || gen != authGen ||
                            pendingCode?.deviceCode != current.deviceCode) return@runOnUiThread
                        when (result.status) {
                            TubeAuth.AuthStatus.OK -> onSignedIn()
                            TubeAuth.AuthStatus.PENDING -> {
                                // Google's own interval, held to a ceiling of its patience: an unanswered
                                // code is given up on rather than polled at a television forever.
                                pollAttempts++
                                if (pollAttempts > MAX_POLL_ATTEMPTS) {
                                    pendingCode = null
                                    signInCodeView?.text = ""
                                    signInQr?.setImageDrawable(null)
                                    setRailNote("signin",
                                        "Nobody approved that code. Press again for a new one.")
                                } else {
                                    setRailNote("signin", "Still waiting for the phone…")
                                    pollTask = this
                                    ui.postDelayed(this,
                                        (result.retryAfterSec.coerceAtLeast(1L)) * 1000L)
                                }
                            }
                            TubeAuth.AuthStatus.EXPIRED -> {
                                pendingCode = null
                                signInCodeView?.text = "Expired"
                                signInQr?.setImageDrawable(null)
                                setRailNote("signin", "That code timed out unapproved. Press again for a new one.")
                            }
                            else -> {
                                pendingCode = null
                                setRailNote("signin", result.message)
                            }
                        }
                    }
                }, "scenix-tube-auth-poll").apply { isDaemon = true }.start()
            }
        }
        pollAttempts = 0
        pollTask = task
        ui.postDelayed(task, code.intervalSec.coerceAtLeast(1L) * 1000L)
    }

    private fun cancelPoll() {
        val task = pollTask ?: return
        ui.removeCallbacks(task)
        pollTask = null
    }

    /** Google answered: the account rows can now be asked, and nothing about this is printed but lengths. */
    private fun onSignedIn() {
        cancelPoll()
        pendingCode = null
        signInOpen = false
        signInQrRow?.visibility = View.GONE
        paintSignIn()
        // Rebuild before asking: Subscriptions joins the set, and every band's opening line — including the
        // signed-in sentence on this one — is painted from the current state during the rebuild. Writing a
        // note first would only hand the old views to something about to be replaced.
        rebuildRails()
        loadAccountRails()
    }

    /** The plate says what pressing it will do right now, in one line. */
    private fun paintSignIn() {
        val plate = signInPlate ?: return
        val theme = app.theme
        plate.text = when {
            TubeAuth.isSignedIn(this) -> "Signed in — press to sign out"
            TubeAuth.clientId(this).isBlank() -> "No sign-in id on this TV yet"
            pendingCode != null -> "New code"
            else -> "Sign in with your Google account"
        }
        val signedIn = TubeAuth.isSignedIn(this)
        plate.background = Views.rounded(
            theme.colorOr(if (signedIn) "listFillFocused" else "listFill", theme.surface2),
            Screens.listRadius(app),
            theme.focusRingPx.coerceAtMost(theme.px(2f)),
            if (signedIn) theme.brand else theme.colorOr("listStroke", theme.line))
    }

    private fun closeSignIn() {
        signInOpen = false
        cancelPoll()
        pendingCode = null
        signInQrRow?.visibility = View.GONE
        paintSignIn()
    }

    /** What the sign-in row says before anyone presses it, for each of the three states it can be in. */
    private fun signInIdleNote(): String {
        val account = "Signed in on this television. Your account's History, Watch later and Subscriptions " +
            "join the rows below, source-labelled as yours rather than this TV's."
        val local = " Continue watching, Watch later and History are ScenixTube's own lists and work signed out."
        return when {
            TubeAuth.isSignedIn(this) -> account
            // Which door this television would sign through, stated before anyone presses: the pair read off
            // YouTube's own television player, an id this build carries, or nothing at all.
            TubeAuth.clientSource(this) == TubeAuth.ClientSource.TELEVISION ->
                "Optional. This television signs in as YouTube's own TV client." + local
            TubeAuth.clientId(this).isNotBlank() ->
                "Optional. This build carries its own Google sign-in id." + local
            else -> "ScenixTube has no sign-in id on this TV yet, so sign-in cannot start."
        }
    }

    private fun railLabel(key: String): String = when (key) {
        "continue" -> "Continue watching"
        "signin" -> "Sign in"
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
            tubeCards[card.videoId] = card
            bandOf[card.videoId] = key
            val fraction = progress[card.videoId] ?: 0f
            Item(
                identity = card.videoId,
                type = "video",
                title = card.title,
                poster = card.thumb.ifBlank { null },
                backdrop = card.thumb.ifBlank { null },
                // The tile draws its continue hairline from a ratio; the tube knows the ratio directly, so
                // it is carried as one second of watched time scaled to it rather than pretending to a length.
                progress = if (fraction > 0f)
                    Progress(positionMs = (1000f * fraction).toLong(), watchedMs = 1000L)
                else null,
            )
        }
        rail.adapter = ShelfAdapter(
            this, tubeHost,
            // A player rail stays a compact strip beside the picture; a home shelf takes the pack's poster
            // geometry. Both come from the same adapter, which is why the two never drift apart visually.
            BrowseRow(key, railLabel(key), if (mode == MODE_PLAYER) "channel" else "poster", items),
        )
        // A band with nothing in it takes a whole row of a television screen to say "nothing". The note is
        // still set for whoever reads the row after content arrives, but the empty row itself steps out —
        // which is also what keeps the first filled shelf partly above the fold on the home page.
        if (key != "signin") {
            railBands[key]?.visibility = if (items.isEmpty()) View.GONE else View.VISIBLE
        }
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

    private fun focusBand(key: String): Boolean {
        // The sign-in band has no cards to walk into, so its plate is the stop.
        if (key == "signin") {
            val plate = signInPlate ?: return false
            if (plate.visibility != View.VISIBLE) return false
            setRailsShown(true)
            return plate.requestFocus()
        }
        if (railBands[key]?.visibility != View.VISIBLE) return false
        val rail = railRails[key] ?: return false
        setRailsShown(true)
        // A RecyclerView builds its tiles as they come into view, so the first holder may not exist yet at
        // the moment the thumb is asked to jump here. Scroll it into place, take the holder if it is already
        // there, and otherwise follow up on the next frame — the walk never dead-ends on a tile that has not
        // been measured.
        rail.scrollToPosition(0)
        rail.findViewHolderForAdapterPosition(0)?.itemView?.let { return it.requestFocus() }
        rail.post { rail.findViewHolderForAdapterPosition(0)?.itemView?.requestFocus() }
        return true
    }

    /** Put the thumb on the first tile of a whole-page grid. */
    private fun focusRailTile0(rail: RecyclerView): Boolean {
        rail.findViewHolderForAdapterPosition(0)?.itemView?.let { return it.requestFocus() }
        rail.post { rail.findViewHolderForAdapterPosition(0)?.itemView?.requestFocus() }
        return true
    }

    /** Put the thumb on the first tile of a whole-page grid, by key. */
    private fun focusGrid(): Boolean = feedRail?.let { focusRailTile0(it) } ?: false

    /** The thumb into band [key], at tile [index]: what UP/DOWN between bands means in one place. */
    private fun focusRailTile(key: String, index: Int): Boolean {
        if (key == "signin") return focusBand("signin")
        if (railBands[key]?.visibility != View.VISIBLE) return false
        val rail = railRails[key] ?: return false
        setRailsShown(true)
        rail.scrollToPosition(index)
        rail.findViewHolderForAdapterPosition(index)?.itemView?.let { return it.requestFocus() }
        rail.post { rail.findViewHolderForAdapterPosition(index)?.itemView?.requestFocus() }
        return true
    }

    private fun focusControl(index: Int) {
        val chips = chromeChips()
        if (chips.getOrNull(index.coerceIn(0, chips.size - 1))?.requestFocus() == true) setRailsShown(false)
    }

    /**
     * Put the thumb on the seek bar — the control a viewer reaches for first. This used to land on the Play
     * chip, so LEFT and RIGHT did nothing until the viewer walked sideways to the bar; now the keys that
     * brought the overlay back also start seeking.
     */
    private fun focusSeekBar() {
        val seek = seekLine
        if (seek != null && seek.requestFocus()) {
            setRailsShown(false)
            return
        }
        focusControl(2)
    }

    /**
     * The rails step out while the thumb is on the transport over the picture, and come back when the
     * overlay fades or the viewer walks down into them. A row that stayed up beside a focused player was
     * the second half of the complaint: it looked like the shelf had swallowed the picture.
     */
    private fun setRailsShown(shown: Boolean) {
        val host = railsHost ?: return
        val want = if (shown) View.VISIBLE else View.GONE
        if (host.visibility == want) return
        if (shown) {
            host.alpha = 1f
            host.visibility = View.VISIBLE
            return
        }
        if (!app.theme.motionEnabled) {
            host.visibility = View.GONE
            return
        }
        host.animate().alpha(0f).setDuration(app.theme.focusDurationMs.toLong())
            .withEndAction {
                if (host.alpha == 0f) {
                    host.visibility = View.GONE
                    host.alpha = 1f
                }
            }
            .start()
    }

    /** The first band with something in it, so DOWN from the transport never lands on an empty row. */
    private fun firstFilledRail(): Int {
        for (i in railKeys.indices) {
            val key = railKeys[i]
            if (key == "signin" || (railRails[key]?.adapter?.itemCount ?: 0) > 0) return i
        }
        return 0
    }

    private fun chromeChips(): List<TextView> = listOfNotNull(
        prevChip, back10Chip, playChip, fwd10Chip, nextChip, speedChip, qualityChip, subsChip, audioChip,
        saveChip)

    private fun setRailNote(key: String, text: String) {
        val note = railNotes[key] ?: return
        // The line under a section name is only ever an explanation — why a row is empty, where its cards
        // came from — so an empty one takes no space rather than leaving a gap under the heading.
        note.text = text
        note.visibility = if (text.isBlank()) View.GONE else View.VISIBLE
    }

    /** Watch later and History come out of Scenix's preference file — no network, no account. */
    private fun loadLocalRails() {
        // Up next is a session memory rather than a stored list: before anything has played there is nothing
        // to show, and an empty band must close up instead of holding a heading open over nothing.
        renderRail("upnext", upNext)
        val cont = continueCards()
        renderRail("continue", cont.map { it.first }, cont.associate { it.first.videoId to it.second })
        setRailNote("continue", if (cont.isEmpty()) railEmptyNote("continue")
        else "Picks up where this television left off")
        for ((key, prefKey) in localPrefKeys()) {
            val list = TubeLibrary.entries(this, prefKey)
            mergedRail(key, list.map { it.asCard() }, list.associate { it.videoId to it.fraction() })
        }
        renderSubscriptions()
    }

    /**
     * One rail, drawn from whatever the account answered and whatever this television kept, in that order,
     * duplicates dropped in favour of the account copy. The note names both halves, because an account
     * History and a locally kept History are different memories, and a viewer is entitled to tell them apart
     * before pressing anything.
     */
    private fun mergedRail(key: String, localCards: List<YtCard>, fractions: Map<String, Float>) {
        val feed = accountRows[key]
        val account = feed?.cards.orEmpty()
        val seen = LinkedHashSet<String>()
        val cards = ArrayList<YtCard>()
        for (card in account) if (seen.add(card.videoId)) cards.add(card)
        for (card in localCards) if (seen.add(card.videoId)) cards.add(card)
        renderRail(key, cards, fractions)
        setRailNote(key, sourceNote(feed, account.size, localCards.size, key))
    }

    /** Where a row's contents came from, in one line that is read before anything is pressed. */
    private fun sourceNote(feed: YtFeed?, accountCount: Int, localCount: Int, key: String): String {
        val own = when {
            accountCount > 0 && localCount > 0 ->
                "$accountCount from your Google account, then $localCount kept on this television."
            accountCount > 0 ->
                "$accountCount from your Google account. Nothing of your own is kept here yet."
            localCount > 0 -> "$localCount kept on this TV"
            else -> railEmptyNote(key)
        }
        // A refused ask and an empty list are different sentences; only say "nothing" once it is certain the
        // ask itself succeeded.
        val refusal = if (accountCount == 0 && feed != null) feed.error else ""
        return (own + " " + refusal).trim()
    }

    /** The account-only band. Signed out there is nothing to render, because there is no such row. */
    private fun renderSubscriptions() {
        if (!railKeys.contains("subscriptions")) return
        val feed = accountRows["subscriptions"]
        val cards = feed?.cards.orEmpty()
        renderRail("subscriptions", cards)
        setRailNote("subscriptions", if (cards.isEmpty())
            (railEmptyNote("subscriptions") + " " + feed?.error.orEmpty()).trim()
        else "${cards.size} from your Google account")
    }

    /** Half-watched clips, newest first — the band that makes History read as a memory. */
    private fun continueCards(): List<Pair<YtCard, Float>> =
        TubeLibrary.continueWatching(this, profileId).map { it.asCard() to it.fraction() }

    private fun localPrefKeys(): List<Pair<String, String>> = listOf(
        "watchlater" to TubeLibrary.watchLaterKey(profileId),
        "history" to TubeLibrary.historyKey(profileId),
    )

    private fun railEmptyNote(key: String): String = when (key) {
        "watchlater" -> "Nothing saved yet. Use Save while a video is playing."
        "history" -> "Nothing watched here yet. This list is ScenixTube's own, kept on this television."
        "continue" -> "Nothing half-watched here yet."
        "subscriptions" -> "That account has no subscriptions ScenixTube can show."
        else -> ""
    }

    /** The category bands, asked off the UI thread and painted as each answer lands. */
    private fun loadCategoryRails() {
        val wanted = tube.feedCategories().filter { it != "trending" }
        val gen = ++railGen
        Thread({
            for (cat in wanted) {
                if (isFinishing || isDestroyed || gen != railGen) return@Thread
                val answer = tube.feed(cat)
                runOnUiThread {
                    // Home and the player carry the same bands now, so an answer paints wherever it lands;
                    // the row itself is the guard, because a rebuilt screen has already dropped it.
                    if (isFinishing || isDestroyed || gen != railGen) return@runOnUiThread
                    if (railRails[cat] == null) return@runOnUiThread
                    renderRail(cat, answer.cards)
                    setRailNote(cat, if (answer.cards.isEmpty())
                        answer.error.ifBlank { "ScenixTube did not answer this one." }
                    else feedSourceNote(labelFor(cat), answer.via))
                }
            }
        }, "scenix-tube-rails").apply { isDaemon = true }.start()
    }

    /**
     * Ask the signed-in account for its own History, Watch later and Subscriptions, then redraw the rows
     * that can show them. Network work, so off the UI thread; a token that has aged out is renewed inside
     * TubeAuth and nothing about it is ever shown on screen. Measured keyless this cannot work at all —
     * FEhistory answers 401 and FElibrary hands back a sign-in shell with zero video ids — which is the
     * whole reason this call exists next to the local lists rather than instead of them.
     */
    private fun loadAccountRails() {
        if (kidsProfile() || !TubeAuth.isSignedIn(this)) {
            accountRows = emptyMap()
            return
        }
        val gen = ++accountGen
        Thread({
            val token = TubeAuth.accessToken(this@YouTubeActivity)
            val rows = if (token.isNullOrBlank()) emptyMap() else tube.accountFeeds(token)
            runOnUiThread {
                if (isFinishing || isDestroyed || gen != accountGen || mode != MODE_PLAYER) return@runOnUiThread
                accountRows = rows
                loadLocalRails()
                // The counts are the proof that an account row actually arrived, as opposed to the local
                // list being shown on its own.
                for ((key, feed) in rows) {
                    Log.i(TAG, "tube-rails: account $key cards=${feed.cards.size} via=${feed.via} " +
                        "error=${feed.error.take(60)}")
                }
            }
        }, "scenix-tube-account").apply { isDaemon = true }.start()
    }

    /** A rail card was pressed: it plays here, and what was playing stays reachable through Previous. */
    private fun playFromRail(card: YtCard, resume: Boolean = false) {
        if (resolvingNext) return
        // History feels like history when a card carries on where it stopped, so the stored position goes
        // into the very first load rather than being seeked to after the fact.
        val startAt = if (resume) TubeLibrary.positionFor(this, profileId, card.videoId)?.positionMs
            ?.takeIf { it > 5_000L } ?: -1L else -1L
        resolvingNext = true
        autoplayArmed = false
        setRailNote("upnext", "Preparing ${card.title.take(40)}…")
        val gen = ++playGen
        Thread({
            val queue = tube.candidatesFor(card.videoId, MAX_TRIES)
            runOnUiThread {
                resolvingNext = false
                // No mode check here: pressing a tile on the home page is exactly how the player screen is
                // entered, and openPlayer builds that surface when it is handed the first queue.
                if (isFinishing || isDestroyed || gen != playGen) return@runOnUiThread
                if (queue.isEmpty()) {
                    setRailNote("upnext", "No playable copy of that one — try another.")
                    if (handOffToExternalPlayer(card.videoId)) return@runOnUiThread
                    return@runOnUiThread
                }
                openPlayer(queue, card.title, card.videoId, card, startAt)
            }
        }, "scenix-tube-rail").apply { isDaemon = true }.start()
    }

    // ---- transport: what the controls actually do ---------------------------------------------------

    /** One row of options in the overlay: a label, whether this clip can do it, and what choosing means. */
    private data class TubeOption(
        val label: String,
        val enabled: Boolean = true,
        val selected: Boolean = false,
        val action: () -> Unit = {},
    )

    private fun announce(text: String) {
        titleOverlay?.text = text
    }

    private fun togglePlay() {
        player?.let { it.playWhenReady = !it.playWhenReady }
        paintControls()
        armHide()
    }

    private fun seekBy(delta: Long) {
        val p = player ?: return
        val pos = p.currentPosition
        val dur = p.duration
        p.seekTo(if (dur == C.TIME_UNSET || dur <= 0L) pos + delta else (pos + delta).coerceIn(0L, dur))
        updateSeekLine()
        armHide()
    }

    /** The next card of the run YouTube named — the same target autoplay would have rolled into. */
    private fun playNextVideo() {
        val here = upNext.indexOfFirst { it.videoId == playingId }
        val card = upNext.getOrNull(here + 1) ?: upNext.firstOrNull { it.videoId != playingId }
        if (card == null) {
            announce("Nothing was named to come next — choose a card below.")
            return
        }
        playFromRail(card)
    }

    /** The video this press chain came from. Empty stack means the chip is shown disabled, not missing. */
    private fun playPreviousVideo() {
        if (playedStack.isEmpty()) return
        val card = playedStack.removeAt(playedStack.size - 1)
        playFromRail(card)
    }

    private fun setSpeed(index: Int) {
        speedIdx = index.coerceIn(speeds.indices)
        player?.playbackParameters = PlaybackParameters(speeds[speedIdx])
        closeMenu()
        announce("Speed ${speedLabel(speeds[speedIdx])}")
        paintControls()
        armHide()
    }

    private fun speedLabel(v: Float): String = if (v == 1f) "Normal" else "${v}×"

    /**
     * Choose a copy by hand. Every rung listed here came out of YouTube's own format answer for this clip,
     * so a choice is a real stream rather than a promise; the film keeps its place across the reload.
     */
    private fun switchCopy(stream: YtStream) {
        val p = player ?: return
        val at = p.currentPosition
        val idx = playQueue.indexOfFirst { it.url == stream.url }
        closeMenu()
        if (idx < 0) { announce("That copy is not in this video's ladder."); return }
        playIdx = idx
        triesLeft = MAX_TRIES
        playCurrent("Switching to ${qualityLabel(stream)}…", at)
    }

    private fun qualityLabel(s: YtStream): String {
        val tag = when (s.kind) {
            "hls" -> "adaptive"
            "dash" -> "adaptive"
            else -> s.codec.ifBlank { "file" }
        }
        return if (s.height > 0) "${s.height}p · $tag" else tag
    }

    /** Save for later, on this television, in ScenixTube's own list. */
    private fun toggleWatchLaterPress() {
        val card = playingCard ?: return
        val nowSaved = TubeLibrary.toggleWatchLater(this, profileId, card)
        loadLocalRails()
        paintControls()
        announce(if (nowSaved) "Saved for later on this TV" else "Taken out of Watch later")
        armHide()
    }

    // ---- the option menus -------------------------------------------------------------------------

    private fun menuTitle(kind: String): String = when (kind) {
        "speed" -> "Speed"
        "quality" -> "Quality"
        "cc" -> "Subtitles"
        "audio" -> "Audio language"
        else -> ""
    }

    /** Open a menu in place above the transport. Opening the same one again closes it. */
    private fun openMenu(kind: String) {
        val holder = menuHolder ?: return
        if (menuKind == kind) { closeMenu(); return }
        menuKind = kind
        holder.removeAllViews()
        holder.visibility = View.VISIBLE
        val theme = app.theme
        holder.addView(Views.text(app, "meta", 15f, theme.ink2, menuTitle(kind), bold = true, maxLines = 1),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT).apply { marginEnd = theme.px(18f) })
        for (o in menuItems(kind)) addMenuChip(holder, o)
        if (kind == "quality") loadCopyChoices()
        (0 until holder.childCount).map { holder.getChildAt(it) }
            .firstOrNull { it.isFocusable }?.requestFocus()
    }

    private fun closeMenu() {
        menuKind = ""
        menuHolder?.removeAllViews()
        menuHolder?.visibility = View.GONE
    }

    private fun menuItems(kind: String): List<TubeOption> = when (kind) {
        "speed" -> speeds.indices.map { i ->
            TubeOption(speedLabel(speeds[i]), selected = i == speedIdx) { setSpeed(i) }
        }
        "quality" -> {
            val list = copyChoices.ifEmpty { playQueue }
            val named = list.filter { it.url.isNotBlank() }
            if (named.size < 2) listOf(
                TubeOption("Only one copy ScenixTube handed this TV", enabled = false),
            ) else named.map { s ->
                TubeOption(qualityLabel(s), enabled = !s.ciphered || s.kind != "direct",
                    selected = s.url == playQueue.getOrNull(playIdx)?.url) { switchCopy(s) }
            }
        }
        "cc" -> {
            if (captionTracks.isEmpty()) listOf(
                // Measured: the keyless player answer for many clips carries no captionTracks block at
                // all, so the honest state is a disabled option rather than an empty list.
                TubeOption(captionMenuNote.ifBlank { "No subtitles for this clip" }, enabled = false),
            ) else listOf(TubeOption("Off", selected = captionChoice == null) { chooseCaption(null) }) +
                captionTracks.map { t ->
                    TubeOption(
                        t.label + if (t.autoGenerated) " (auto)" else "",
                        selected = captionChoice?.code == t.code && captionChoice?.videoId == t.videoId,
                    ) { chooseCaption(t) }
                }
        }
        "audio" -> listOf(
            // Measured on 2026-11-19: the keyless ANDROID, TVHTML5 and WEB player answers carry no
            // audioTracks key for the clips tried, so there is no second language to offer. The option is
            // shown and greyed with its reason instead of pretending a switch exists.
            TubeOption("ScenixTube gave this clip one audio track", enabled = false),
        )
        else -> emptyList()
    }

    private fun addMenuChip(parent: LinearLayout, option: TubeOption) {
        val theme = app.theme
        val chip = Views.text(app, "badge", 15f, theme.ink, option.label, bold = true,
            gravity = Gravity.CENTER, maxLines = 1)
        chip.contentDescription = option.label
        chip.setPadding(theme.px(20f), theme.px(11f), theme.px(20f), theme.px(11f))
        parent.addView(chip, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = theme.px(12f) })
        if (!option.enabled) {
            chip.setTextColor(scrim(theme.ink3, 150))
            chip.isFocusable = false
            chip.isClickable = false
            chip.background = Views.rounded(scrim(theme.surface2, 70), theme.px(999f),
                theme.px(1f), scrim(theme.line, 110))
            return
        }
        chip.background = Views.rounded(
            if (option.selected) scrim(theme.surface2, 235) else scrim(theme.surface2, 110),
            theme.px(999f), theme.px(1f), if (option.selected) theme.brand else scrim(theme.line, 150))
        Focus.attach(chip, chip, app, theme.px(999f), scale = false, elevate = false, control = true,
            onClick = option.action)
    }

    /** Turn a subtitle track on: fetch and convert it off the UI thread, then reload this copy at its place. */
    private fun chooseCaption(track: TubeCaptionTrack?) {
        closeMenu()
        val p = player ?: return
        val at = p.currentPosition
        if (track == null) {
            captionChoice = null
            playCurrent("Subtitles off", at)
            announce("Subtitles off")
            return
        }
        announce("Loading subtitles…")
        Thread({
            val file = TubeCaptions.vttFileFor(this, track)
            runOnUiThread {
                if (isFinishing || isDestroyed || mode != MODE_PLAYER) return@runOnUiThread
                if (file == null) {
                    captionMenuNote = "Those subtitles would not download here."
                    paintControls()
                    announce(captionMenuNote)
                    return@runOnUiThread
                }
                captionChoice = track
                playCurrent("", at)
                announce("Subtitles: ${if (track.autoGenerated) "${track.label} (auto)" else track.label}")
            }
        }, "scenix-tube-cc").apply { isDaemon = true }.start()
    }

    /** The wider format answer for this clip, so the quality list is every rung and not just the ladder. */
    private fun loadCopyChoices() {
        val id = playingId
        if (id.isBlank() || copyChoices.isNotEmpty()) return
        Thread({
            val wide = tube.candidatesFor(id, COPY_MENU_LIMIT)
            runOnUiThread {
                if (isFinishing || isDestroyed || playingId != id) return@runOnUiThread
                if (wide.isEmpty()) return@runOnUiThread
                copyChoices = wide
                // The ladder for automatic recovery keeps its own budget; the menu simply lists more rungs.
                val current = playQueue.getOrNull(playIdx)
                val merged = ArrayList(wide)
                if (current != null && merged.none { it.url == current.url }) merged.add(current)
                playQueue = merged
                playIdx = merged.indexOfFirst { it.url == current?.url }.coerceAtLeast(0)
                if (menuKind == "quality") openMenu("quality").let { }
                paintControls()
            }
        }, "scenix-tube-formats").apply { isDaemon = true }.start()
    }

    /** Ask YouTube what subtitles this clip has. Off the UI thread, like every other Innertube ask. */
    private fun loadCaptionTracks(videoId: String) {
        if (videoId.isBlank()) return
        captionMenuNote = ""
        Thread({
            val list = TubeCaptions.tracksFor(videoId)
            runOnUiThread {
                if (isFinishing || isDestroyed || playingId != videoId || mode != MODE_PLAYER) return@runOnUiThread
                captionTracks = list
                paintControls()
            }
        }, "scenix-tube-cc-tracks").apply { isDaemon = true }.start()
    }

    // ---- chrome visibility and the position tick ------------------------------------------------------

    private fun showChrome(focus: Boolean) {
        val band = chrome ?: return
        band.visibility = View.VISIBLE
        band.animate().alpha(1f).setDuration(if (app.theme.motionEnabled) 160L else 0L).start()
        if (focus) focusSeekBar()
        armHide()
        updateSeekLine()
    }

    /** The overlay steps out after a quiet moment — but never while the thumb is still on it. */
    private fun armHide() {
        hideTask?.let { ui.removeCallbacks(it) }
        val task = Runnable {
            val band = chrome ?: return@Runnable
            // Only an open menu holds the overlay in place now. It used to also refuse while the thumb sat
            // inside it — and opening a video parks the thumb on the seek bar, so the overlay never stepped
            // out for the whole watch, which is exactly what the household reported. Hiding is about quiet;
            // any key brings it straight back, and dispatchKeyEvent does that before the view tree sees it.
            if (menuKind.isNotBlank()) {
                armHide()
                return@Runnable
            }
            if (band.hasFocus()) band.clearFocus()
            if (app.theme.motionEnabled) {
                band.animate().alpha(0f).setDuration(chromeFadeMs(false))
                    .withEndAction {
                        if (menuKind.isBlank()) {
                            band.visibility = View.GONE
                            band.alpha = 1f
                        }
                    }
                    .start()
            } else {
                band.visibility = View.GONE
            }
            // The rails take over the moment the transport steps out: that is where browsing happens.
            setRailsShown(true)
        }
        hideTask = task
        ui.postDelayed(task, controlsHideMs.toLong())
    }

    private fun startTick() {
        stopTick()
        val task = object : Runnable {
            override fun run() {
                updateSeekLine()
                maybeWriteHistory()
                ui.postDelayed(this, 500L)
            }
        }
        tickTask = task
        ui.post(task)
    }

    private fun stopTick() {
        tickTask?.let { ui.removeCallbacks(it) }
        tickTask = null
    }

    private fun updateSeekLine() {
        val p = player ?: return
        val line = seekLine ?: return
        val dur = if (p.duration == C.TIME_UNSET) 0L else maxOf(p.duration, 0L)
        line.durationMs = dur
        line.positionMs = p.currentPosition.coerceAtLeast(0L)
        line.bufferedMs = p.bufferedPosition.coerceAtLeast(0L)
        line.invalidate()
        elapsedText?.text = clock(line.positionMs)
        durationText?.text = if (dur <= 0L) "" else clock(dur)
    }

    /** History is written once a clip has really been watched, not the moment it was opened. */
    private fun maybeWriteHistory() {
        val card = playingCard ?: return
        val p = player ?: return
        if (historyWrittenFor == card.videoId) return
        if (p.currentPosition < TubeLibrary.HISTORY_MIN_WATCH_MS) return
        TubeLibrary.recordWatched(this, profileId, card)
        historyWrittenFor = card.videoId
        lastSavedMs = p.currentPosition
        loadLocalRails()
    }

    private var lastSavedMs = -1L

    /** Keep the resume point fresh without writing preferences fifty times a minute. */
    private fun saveResumePoint() {
        val card = playingCard ?: return
        val p = player ?: return
        val pos = p.currentPosition
        if (pos <= 0L || historyWrittenFor != card.videoId) return
        if (kotlin.math.abs(pos - lastSavedMs) < 5_000L) return
        val dur = if (p.duration == C.TIME_UNSET) 0L else maxOf(p.duration, 0L)
        TubeLibrary.updatePosition(this, profileId, card.videoId, pos, dur)
        lastSavedMs = pos
    }

    private fun clock(ms: Long): String {
        val total = ms / 1000L
        val h = total / 3600L
        val m = (total / 60L) % 60L
        val s = total % 60L
        return if (h > 0L) "%d:%02d:%02d".format(h, m, s) else "%d:%02d".format(m, s)
    }

    /**
     * Keys the remote sends that no view asked for. Media keys drive transport, and any key at all brings
     * the overlay back — which is what makes a faded-out control set feel alive rather than missing.
     */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // The rails are a column of bands, so one press of UP or DOWN means exactly one band over — and
        // over the player the first band answers to the transport instead. The hub's tile brings its own
        // focus look but knows nothing about this screen's geography, so the walk between bands is answered
        // here, before the view tree's focus search can send the thumb sideways into a neighbouring row.
        // The grid's first column still answers LEFT with the section menu, as the hand-drawn cards did:
        // the menu is where a viewer goes when the row they want is not on this page.
        if (event.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_DPAD_LEFT &&
            currentFocus != null && currentFocus === lastRailTile && lastRailKey == "feed") {
            val rail = feedRail
            val position = rail?.getChildAdapterPosition(currentFocus!!) ?: -1
            val span = (rail?.layoutManager as? GridLayoutManager)?.spanCount ?: 1
            if (position >= 0 && position % span == 0) {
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
                if (mode == MODE_PLAYER) {
                    if (at == 0) showChrome(focus = true) else focusRail(at - 1, backwards = true)
                    return true
                }
                if (at > 0) {
                    focusRail(at - 1, backwards = true)
                    return true
                }
            }
        }
        if (mode == MODE_PLAYER && player != null) {
            val down = event.action == KeyEvent.ACTION_DOWN
            when (event.keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK ->
                    if (down) togglePlay() else return true
                KeyEvent.KEYCODE_MEDIA_PLAY -> if (down) {
                    player?.playWhenReady = true; paintControls(); armHide()
                } else return true
                KeyEvent.KEYCODE_MEDIA_PAUSE -> if (down) {
                    player?.playWhenReady = false; paintControls(); armHide()
                } else return true
                // The remote's own skip keys jump a minute: they are the coarse control, LEFT/RIGHT the fine one.
                KeyEvent.KEYCODE_MEDIA_REWIND -> if (down) seekBy(-seekCoarseMs) else return true
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> if (down) seekBy(seekCoarseMs) else return true
                KeyEvent.KEYCODE_MEDIA_NEXT -> if (down) playNextVideo() else return true
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> if (down) playPreviousVideo() else return true
            }
            if (down) {
                // Any key at all brings the controls back, before the view tree ever sees the press. If the
                // thumb had nowhere to be — the overlay stepped out from under it while the clip played — it
                // lands on the scrub bar, the one place where LEFT and RIGHT mean something for this clip.
                showChrome(focus = currentFocus == null || currentFocus === playerView)
                // LEFT and RIGHT mean "seek" whenever the thumb is not inside a rail of cards, which is
                // what every other player on this television does. On the seek bar this screen handles the
                // key itself rather than handing it to focus search: a held key repeats, and from the third
                // repeat every step is a minute, so holding RIGHT across an intro takes two seconds instead
                // of sixty presses.
                if ((event.keyCode == KeyEvent.KEYCODE_DPAD_LEFT ||
                        event.keyCode == KeyEvent.KEYCODE_DPAD_RIGHT) && currentFocus === seekLine) {
                    val step = if (event.repeatCount >= 2) seekCoarseMs else seekFineMs
                    seekBy(if (event.keyCode == KeyEvent.KEYCODE_DPAD_LEFT) -step else step)
                    return true
                }
                val held = currentFocus
                val inRails = railsScroll?.let { it.findFocus() != null } == true
                if (!inRails && (held == null || held === playerView)) {
                    when (event.keyCode) {
                        KeyEvent.KEYCODE_DPAD_LEFT -> if (down) seekBy(-seekFineMs) else return true
                        KeyEvent.KEYCODE_DPAD_RIGHT -> if (down) seekBy(seekFineMs) else return true
                    }
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    /**
     * Load the copy at [playIdx]. `progress`, when set, explains the move to the viewer; [atMs] carries a
     * quality change across the reload, so picking a different rung does not send the film back to the
     * beginning.
     */
    private fun playCurrent(progress: String, atMs: Long = -1L) {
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
            var source = when (s.kind) {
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
            val subs = captionChoice?.let { subtitleSource(it) }
            if (subs != null) {
                // A sidecar track merges into whatever the primary copy is — manifest or file — which is
                // how a keyless clip gets subtitles at all: YouTube hands them out as separate timedtext
                // payloads, never as tracks inside its own manifests here.
                source = MergingMediaSource(source, subs)
            }
            p.setMediaSource(source)
            p.prepare()
            val start = maxOf(atMs, pendingStartMs)
            if (start >= 0L) p.seekTo(start)
            applyTextTracks(p)
            p.playbackParameters = PlaybackParameters(speeds[speedIdx])
            p.playWhenReady = true
            // This video is now allowed to roll into the next one when it ends. BACK takes that
            // permission away, and so does a candidate that refused to play.
            autoplayArmed = true
            paintControls()
        } catch (t: Throwable) {
            Log.w(TAG, "tube: could not load copy ${playIdx + 1}", t)
            onCandidateFailed(t.javaClass.simpleName)
        }
    }

    /**
     * The chosen subtitle track as a media3 sidecar source: a local WebVTT file YouTube's srv3 payload
     * was converted into. Null when the file could not be fetched, which the menu says out loud instead of
     * leaving the viewer to discover it.
     */
    private fun subtitleSource(track: TubeCaptionTrack): SingleSampleMediaSource? {
        val file = TubeCaptions.vttFileFor(this, track) ?: run {
            captionMenuNote = "Those subtitles would not download here."
            return null
        }
        val config = MediaItem.SubtitleConfiguration.Builder(Uri.fromFile(file))
            .setMimeType(MimeTypes.TEXT_VTT)
            .setLanguage(track.code)
            .setLabel(if (track.autoGenerated) "${track.label} (auto)" else track.label)
            .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
            .build()
        return SingleSampleMediaSource.Factory(FileDataSource.Factory())
            .createMediaSource(config, C.TIME_UNSET)
    }

    /** Text tracks follow the toggle: off means disabled, so media3 cannot quietly select something. */
    private fun applyTextTracks(p: ExoPlayer) {
        val wanted = captionChoice != null
        val params = p.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, !wanted)
        if (!wanted) params.clearOverridesOfType(C.TRACK_TYPE_TEXT)
        p.trackSelectionParameters = params.build()
    }

    // ---- what comes next -------------------------------------------------------------------------

    /** Fetch the run off the UI thread: `/next` is a second network call and must not stall playback. */
    private fun loadUpNext(videoId: String) {
        upNext = emptyList()
        autoplayId = ""
        // Clear the old run first: a strip still showing the previous video's suggestions reads as if
        // YouTube had nothing to offer the one now playing.
        renderRail("upnext", upNext)
        setRailNote("upnext", "Finding what comes next…")
        if (videoId.isBlank()) {
            setRailNote("upnext", "Pick another card when this one ends.")
            renderRail("upnext", upNext)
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
                setRailNote("upnext", when {
                    upNext.isEmpty() && autoplayId.isBlank() ->
                        answer.error.ifBlank { "ScenixTube offered nothing next — pick another card." }
                    // YouTube's own app counts down before rolling over; this one rolls the moment the
                    // video ends, so the note says what will actually happen rather than quoting its
                    // countdown seconds back at the viewer.
                    autoplayId.isNotBlank() -> "Rolling into the next one as soon as this ends."
                    else -> "Choose a card below to play it here."
                })
                renderRail("upnext", upNext)
            }
        }, "scenix-tube-next").apply { isDaemon = true }.start()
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
            setRailNote("upnext", "ScenixTube offered nothing next — pick another card.")
            return
        }
        val card = upNext.firstOrNull { it.videoId == target }
        chainTo(target, card?.title.orEmpty())
    }

    private fun chainTo(videoId: String, title: String) {
        if (resolvingNext) return
        resolvingNext = true
        setRailNote("upnext", "Up next: ${title.ifBlank { videoId }.take(40)}…")
        val gen = ++playGen
        Thread({
            val queue = tube.candidatesFor(videoId, MAX_TRIES)
            runOnUiThread {
                resolvingNext = false
                if (isFinishing || isDestroyed || gen != playGen || mode != MODE_PLAYER) return@runOnUiThread
                if (queue.isEmpty()) {
                    setRailNote("upnext", "Nothing playable for what was next — press BACK for the grid.")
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
        playLabel?.text = "ScenixTube refused this video — none of the ${playQueue.size} copies it offered " +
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
            playLabel?.text = "Handing this one to another ScenixTube app on this TV…"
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
            // An open sign-in sheet peels off before anything else, so BACK never leaves a QR running
            // behind the player.
            mode == MODE_PLAYER && signInOpen -> closeSignIn()
            // An open Speed or Quality menu is peeled off before the player closes, so BACK never throws
            // the viewer out of a video they were only trying to get out of a menu.
            mode == MODE_PLAYER && menuKind.isNotBlank() -> showChrome(focus = true)
            mode == MODE_PLAYER -> {
                stopTick()
                saveResumePoint()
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
        if (mode == MODE_PLAYER) {
            stopTick()
            saveResumePoint()
            cancelPoll()
            releasePlayer()
        }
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
    /**
     * A bare video id, or nothing at all. The rule lives in [TubeLibrary.youtubeId] because the hub needs
     * exactly the same strictness for the same kind of input; this is the screen's door to it.
     */
    private fun extractYouTubeId(input: String): String = TubeLibrary.youtubeId(input)

    /**
     * The scrub line of this screen: a theme-coloured track, a buffered portion, a played portion, a knob.
     * One custom View rather than media3's DefaultTimeBar, because this overlay follows Scenix's own focus
     * grammar and no pack should have to restyle a widget it never asked for.
     */
    private inner class TubeSeekLine : View(this@YouTubeActivity) {
        var focused = false
        var positionMs = 0L
        var bufferedMs = 0L
        var durationMs = 0L
        private val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG)

        init {
            isFocusable = true
            isClickable = true
        }

        override fun onDraw(canvas: Canvas) {
            val theme = app.theme
            val w = width.toFloat(); val h = height.toFloat()
            if (w <= 0f || h <= 0f) return
            val knob = if (focused) theme.px(11f) else theme.px(7f)
            val trackH = theme.px(6f).toFloat()
            val left = knob.toFloat(); val right = w - knob.toFloat()
            val span = maxOf(right - left, 1f)
            val mid = h / 2f
            val frac = if (durationMs > 0L) (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f
            val buf = if (durationMs > 0L) (bufferedMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f
            paint.color = theme.colorOr("track", scrim(theme.ink, 70))
            canvas.drawRoundRect(left, mid - trackH / 2f, right, mid + trackH / 2f, trackH / 2f, trackH / 2f, paint)
            paint.color = scrim(theme.ink3, 200)
            canvas.drawRoundRect(left, mid - trackH / 2f, left + span * buf, mid + trackH / 2f, trackH / 2f, trackH / 2f, paint)
            paint.color = theme.brand
            canvas.drawRoundRect(left, mid - trackH / 2f, left + span * frac, mid + trackH / 2f, trackH / 2f, trackH / 2f, paint)
            paint.color = if (focused) theme.colorOr("chromeInk", Color.WHITE) else theme.brand
            canvas.drawCircle(left + span * frac, mid, knob.toFloat(), paint)
        }
    }

    companion object {
        const val EXTRA_URL = "url"
        const val EXTRA_TITLE = "title"
        const val EXTRA_PROFILE = "profile"
        /** Command-line override for the OAuth client id, used only by the sign-in probe. */
        const val EXTRA_CLIENT_ID = "tube_client_id"
        private const val TAG = "ScenixTube"
        private const val MODE_BROWSE = 0
        private const val MODE_PLAYER = 1
        /** How many copies of a video one press is allowed to try before giving up honestly. */
        private const val MAX_TRIES = 3
        /** Cards in the up-next band. More than this is a wall of thumbnails under a film. */
        private const val UP_NEXT_LIMIT = 10
        /** How many unanswered polls one code is given, at Google's own interval (SmartTube's ceiling). */
        private const val MAX_POLL_ATTEMPTS = 200
        /** Rungs the Quality menu may list — wider than the ladder playback is allowed to climb. */
        private const val COPY_MENU_LIMIT = 12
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
