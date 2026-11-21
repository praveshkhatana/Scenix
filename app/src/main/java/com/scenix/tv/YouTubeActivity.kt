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
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.TransferListener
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
import com.scenix.tv.core.FIRE_TV_USER_AGENT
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
import com.scenix.tv.core.YtNext
import com.scenix.tv.core.YtStream
import com.scenix.tv.core.YouTubeTubePlugin
import com.scenix.tv.core.TubeCaptionTrack
import com.scenix.tv.core.TubeCaptions
import com.scenix.tv.core.PhonePairing
import com.scenix.tv.core.TubeAuth
import com.scenix.tv.core.TubeEntry
import com.scenix.tv.core.TubeCopyWords
import com.scenix.tv.core.TubeHttpDataSource
import com.scenix.tv.core.TubeLibrary
import com.scenix.tv.core.TubeRows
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
    // Carries the person watching into every Innertube ask, so a Kid profile is gated at the source rather
    // than filtered after the fact.
    private val tube by lazy { YouTubeTubePlugin(applicationContext, profileId) }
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
    /** The box the skeleton and the empty state are painted into; the grid itself is its own scroller. */
    private var feedBox: FrameLayout? = null
    private var busyView: View? = null
    private var emptyView: View? = null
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
    /** The household's own left-hand sections panel, mounted from the shared component. */
    private var leftRail: LeftRail? = null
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
    /** Whether this launch came in through the account door, and whether that has been honoured yet. */
    private var signInRequested = false
    private var signInHonoured = false
    private var searchRequested = false
    private var searchHonoured = false
    /** True when the console shelf page opened this page as its ScenixTube zone. */
    private var enteredFromZone = false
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
    /** The chip row(s), and each chip's ring-carrying holder, for the fit pass (`fitTransportRow`). */
    private var chipRow: LinearLayout? = null
    private var chipRowExtra: LinearLayout? = null
    private val chipHolders = HashMap<TextView, FrameLayout>()
    /** Whether the transport has been fitted against a real width yet (chrome starts GONE). */
    private var chromeFitted = false
    /** When a BACK just handed the player screen to tube browse, so one press cannot cascade into a
     *  second answer: remotes that repeat, or a thumb that double-taps, used to land on the hub home
     *  because the follow-up press was read as "back from browse". */
    private var playerBackAtMs = 0L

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
    /** Whether this page has already asked the backend what the household installed. */
    private var tubeCapsAsked = false
    private var tubeLive = false
    private var tubeGames = true
    private var heroIndex = 0
    private var navAnchorId = View.NO_ID
    private val railNotes = LinkedHashMap<String, TextView>()
    /** A catalogue row is titled by YouTube itself, not by a label table in this file. */
    private val railHeads = LinkedHashMap<String, TextView>()
    private var railsScroll: ScrollView? = null
    /** The column the player's rail bands live in, kept so the strip around them can be measured. */
    private var railColumn: LinearLayout? = null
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
        signInRequested = intent?.getBooleanExtra(EXTRA_SIGN_IN, false) == true
        searchRequested = intent?.getBooleanExtra(EXTRA_ASK_SEARCH, false) == true
        enteredFromZone = intent?.getStringExtra(EXTRA_ENTRY) == ENTRY_ZONE
        // Who is watching decides what this page may show, so the hub's answer is asked for before the
        // first paint rather than after it; a change rebuilds the bands around the new gate.
        learnProfileAge()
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
            shelfCol.addView(railBlock(key), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.space("rowGap", 24f) })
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

        // The hub's status row: same slot height, same type token, and it says nothing until there is
        // something true to say.
        statusLine = Views.text(app, "sub", 24f, theme.ink2, "", gravity = Gravity.CENTER)
        root.addView(statusLine!!, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(80f)))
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
                    if (isFinishing || isDestroyed || got == null || mode != MODE_BROWSE) return@runOnUiThread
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

        // The shelves fill themselves: Scenix's own lists need no network, the section rows come from the
        // plugin, and an account's rows join when a Google account is attached to this television.
        loadLocalRails()
        loadCategoryRails()
        loadAccountRails()
        window.decorView.post { refreshTubeRail() }
        // The account door: land on the plate and ask Google for the code straight away, so someone who
        // pressed "Sign in" is not left hunting for a row they have already chosen.
        if (searchRequested && !searchHonoured) {
            searchHonoured = true
            Log.i(TAG, "tube-nav: the page was opened at its search line")
            window.decorView.post { if (!isFinishing && !isDestroyed) askSearch() }
        }
        if (signInRequested && !signInHonoured) {
            signInHonoured = true
            Log.i(TAG, "tube-auth: the page was opened at its sign-in plate")
            window.decorView.post { if (!isFinishing && !isDestroyed) signInPress() }
        }
        if (query.isNotBlank()) renderFeed() else setNote(lastNote)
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
        for (key in railOrder()) {
            // A band that answered nothing gets no row here either: a destination that goes nowhere is the
            // one thing a panel must never offer.
            if (railBands[key]?.visibility != View.VISIBLE) continue
            out += LeftRail.Entry(railLabel(key), R.drawable.ic_rail_youtube, key) { jumpToBand(key) }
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
        playFromRail(card, resume = resume)
    }

    /**
     * What feeds the stage: ScenixTube's own record, never a network round trip. The clip this television
     * stopped last comes first, then what it watched; a stage with nothing behind it stays off the page
     * rather than standing as an empty rectangle.
     */
    /**
     * The reference wears the runtime on the art's bottom-right corner. TubeParse already resolved it and
     * folded it into the byline (`cardDuration` in core/TubeParse.kt), so the tile takes it back out of that
     * composed line rather than paying for a second read of JSON it has already parsed.
     */
    private fun durationFrom(meta: String): String =
        Regex("""\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b""").find(meta)?.value.orEmpty()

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
                poster = card.artwork().ifBlank { null }, backdrop = card.artwork().ifBlank { null },
                cardMeta = card.meta, cardDuration = durationFrom(card.meta),
            ))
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
     * The one door out of YouTube mode. `finish()` is the whole trick: BrowseActivity launched this
     * screen and is still alive underneath it, so going home means uncovering it, never rebuilding it.
     */
    /** Open the household's panel over this page, standing on ScenixTube's own row. */
    private fun openGuide() {
        val rail = leftRail ?: return
        if (rail.isOpen) return
        rail.open("youtube")
    }

    private fun closeGuide() {
        leftRail?.close()
    }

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
        "movies" -> "Movies"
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
        column.postDelayed({ if (!isFinishing) pad?.firstKey()?.requestFocus() }, 120)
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
        when {
            text.isEmpty() -> setNote("Choose letters to find a video")
            text.length < 2 -> setNote("One more letter to search")
            else -> ui.postDelayed(padSearch, PAD_SEARCH_DEBOUNCE_MS)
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
        // The tube home is fed by rail bands, and those bands were left standing while search opened, so
        // search was laid out in the bottom half of the window — the letter pad measured 1050x480 and its
        // four rows had nowhere to go. Real YouTube TV gives a search its whole surface; so does this.
        // In the player the same scroll view carries "Up next", which search never shows, so it stays put.
        if (mode != MODE_PLAYER) railsScroll?.visibility = browse
        gridScroll?.visibility = if (searching) View.VISIBLE else View.GONE
        // The strip that holds both of those is a weighted sibling of the shelf column, so it has to leave
        // the layout entirely when no search is up — a GONE grid inside a VISIBLE strip still claimed half
        // the window and pushed every rail below it out of sight.
        searchRowView?.visibility = if (searching) View.VISIBLE else View.GONE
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
        searchOpen = false
        padColumn?.visibility = View.GONE
        showGrid(false)
        chipFor.forEach { (name, chip) -> paintChip(chip, name == category) }
        setNote(lastNote)
        focusRail(firstFilledRail())
    }

    private fun loadFeed(cat: String) {
        category = cat
        query = ""
        searchOpen = false
        padColumn?.visibility = View.GONE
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
            val raw = tube.search(q, 24)
            // Measured 2026-11-22 (owner's own search, "the vvaan"): the answer carried the same title
            // twice under two ids and only one of them resolved to a playable copy — a grid that offers two
            // identical titles and plays one of them is a wrong answer, not a choice. One title, one tile.
            val found = raw.distinctBy { it.title.trim().lowercase() }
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
        repeat(columns()) {
            val plate = View(this).apply {
                background = Views.rounded(theme.surface2, theme.px(6f))
                layoutParams = LinearLayout.LayoutParams(tileW, artH).apply {
                    marginEnd = tileGap; topMargin = tileGap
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
        wait.addView(Views.text(app, "li", 20f, theme.ink2, "Loading ScenixTube…", maxLines = 1),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = theme.px(16f) })
        col.addView(wait)
        box.addView(col, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        busyView = col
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
    /**
     * Paint the grid: the hub's own tile, laid out in rows of equal width by the same adapter every other
     * collection page uses, so a search result here and one in the hub are cut from the same cloth — same
     * corner, same caption block, same glow when the thumb lifts a tile. The list is its own scroller, which
     * is why a 24-result answer can no longer measure itself to nothing.
     */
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
        val items = cards.map { card ->
            tubeCards[card.videoId] = card
            bandOf[card.videoId] = "feed"
            Item(
                identity = card.videoId, type = "video", title = card.title,
                poster = card.artwork().ifBlank { null }, backdrop = card.artwork().ifBlank { null },
                cardMeta = card.meta, cardDuration = durationFrom(card.meta),
            )
        }
        rail.layoutManager = GridLayoutManager(this, columns())
        rail.adapter = ShelfAdapter(this, tubeHost,
            BrowseRow("feed", labelFor(category), "poster", items))
        rail.visibility = View.VISIBLE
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
        // A link — a shared watch URL or a tile from the hub's ScenixTube zone — goes to the household's one
        // player, the same screen a library film opens. Owner ruling 2026-11-22: one player, not two, and
        // the deep-link path was the last one still building its own.
        if (openTubeInDefaultPlayer(YtCard(videoId, title, "", ""), resume = false)) {
            // This page was only a doorway: a tile in the ScenixTube zone (or a shared link) asked for this
            // clip to play. It hands the clip to the player and steps out of the stack, so BACK from the
            // player returns to the zone — the page the household calls ScenixTube's home — instead of to
            // a second tube screen nobody asked to see. Reported on the set 2026-11-22: "back karne pe yeh
            // ab bhi galat home screen pe le ja rha hai".
            Log.i(TAG, "tube-open: doorway page stepping out of the stack; BACK from the player lands on the zone")
            finish()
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
     * Measured history, kept honest: an older arrangement gave the PlayerView the whole width but pushed a
     * 353 px band out of its bottom, so the view measured 1920x727 and
     * [AspectRatioFrameLayout.RESIZE_MODE_FIT] letterboxed the picture to 1292x727 — 314 px of dead black
     * on each side — while the band's cards ran off the bottom of the screen.
     *
     * The current arrangement gives the surface the entire window and draws everything else over it, the
     * rail strip included (it lives inside the chrome that fades away). Two log lines make any remaining
     * black band attributable rather than arguable: `tube-geo` prints the window and the surface as laid
     * out, `tube-fit` prints the clip's own frame size beside the view that received it.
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
                    // The transport's own verdict, in logcat: media3 wraps the refused request in an
                    // InvalidResponseCodeException whose message names the HTTP status Google answered
                    // with, which is the difference between a signature that expired and a token demand.
                    var cause: Throwable? = error.cause
                    var depth = 0
                    while (cause != null && depth < 4) {
                        Log.w(TAG, "tube: copy ${playIdx + 1} cause $depth: " +
                            "${cause.javaClass.simpleName}: ${cause.message}")
                        cause = cause.cause
                        depth += 1
                    }
                    Log.w(TAG, "tube: playback failed on copy ${playIdx + 1}: ${error.errorCodeName}")
                    autoplayArmed = false
                    onCandidateFailed(error.errorCodeName)
                }

                override fun onPlaybackStateChanged(state: Int) {
                    if (state == Player.STATE_ENDED) onVideoEnded()
                }

                override fun onVideoSizeChanged(size: androidx.media3.common.VideoSize) {
                    // A black band on screen is either this clip's own frame or this layout's doing, and one
                    // line says which: the clip's real pixels against the surface that received them.
                    val sar = "%.3f".format(size.pixelWidthHeightRatio)
                    Log.i(TAG, "tube-fit: video=${size.width}x${size.height} sar=$sar " +
                        "view=${playerView?.width ?: 0}x${playerView?.height ?: 0}")
                }

                override fun onTracksChanged(tracks: androidx.media3.common.Tracks) {
                    // DIAGNOSTIC (black-video hunt): say which video tracks the selector exposed and whether
                    // any is selected, plus the surface the renderer would draw into. A muxed itag-18 copy
                    // declares avc1 in its moov, so a group with type=video should exist and be selected.
                    val vg = tracks.groups.filter { it.type == C.TRACK_TYPE_VIDEO }
                    val desc = vg.joinToString { g ->
                        "len=${g.length} selected=${g.isSelected} supported=${g.isSupported} " +
                            "fmt=" + (0 until g.length).joinToString(",") { i -> g.getTrackFormat(i).sampleMimeType ?: "?" }
                    }
                    Log.i(TAG, "tube-tracks: videoGroups=${vg.size} [$desc] videoSize=${p.videoSize} " +
                        "view=${playerView?.width ?: 0}x${playerView?.height ?: 0} " +
                        "surface=${playerView?.videoSurfaceView != null}")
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
        // The picture owns the whole window. A 16:9 clip fills it edge to edge, and anything with a
        // different aspect gets black only where its own shape demands it — the PlayerView fits the frame,
        // it is never handed a smaller one to sit inside. Nothing reserves a strip under the picture any
        // more; the rails that used to live there are part of the overlay now, so nothing shows through.
        return PlayerBox(w, h, w, h, tileW, bandH)
    }

    /** The player screen: one frame for the picture and its overlays, one scroll region of rails. */
    private fun buildPlayerScreen(title: String) {
        val theme = app.theme
        box = playerGeometry()
        Log.i(TAG, "tube-geo window=${box.windowW}x${box.windowH} surface=${box.surfaceW}x${box.surfaceH}" +
            " pictureTop=0 pictureBottom=${box.surfaceH} overlayRailBand=${box.bandH}" +
            " railTile=${box.railTileW} fullBleed=true")

        val root = FrameLayout(this).apply {
            setBackgroundColor(theme.bg)
            clipChildren = false
            clipToPadding = false
        }

        val frame = FrameLayout(this).apply { clipChildren = false; clipToPadding = false }
        playerFrame = frame
        val view = (android.view.LayoutInflater.from(this)
            .inflate(com.scenix.tv.R.layout.scenix_tube_player_view, frame, false) as PlayerView).apply {
            // media3's own controller stays off: it carries YouTube-shaped chrome, and this screen's
            // transport is drawn in the same chip-and-ring grammar as the rest of Scenix. Verified against
            // media3 1.4.1, where PlayerView has no setControllerView to swap a foreign one in anyway.
            useController = false
            controllerAutoShow = false
            // The picture surface itself is a TextureView, chosen in the inflated layout's
            // surface_type attribute (media3 1.4.1 exposes no runtime setter). Measured on the set
            // (p31): a SurfaceView here decoded video — the avc decoder ran and onVideoSizeChanged
            // reported 1280x720 for a live cam — yet the panel stayed pure black. A TextureView draws
            // the frames as an ordinary view in this window, so the chrome above it composites normally
            // and the picture is actually visible. This is the difference between a watchable video and
            // a black rectangle with sound.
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
        root.addView(frame, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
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
        // A fresh overlay starts un-fitted: holders, rows and the width it must answer to belong to this
        // build alone.
        chipRow = null; chipRowExtra = null; chipHolders.clear(); chromeFitted = false

        // The kept lists and up-next strip used to be a permanent band under the picture, which is what the
        // household saw as content showing through beneath the video. They live inside this overlay now: one
        // band tall, scrolling on its own, stepping out with the transport so the film plays uninterrupted.
        // A host of its own so the list can still be rebuilt — signing in adds a row that did not exist a
        // second ago — without touching anything else in the overlay.
        //
        // This host is the boundary, and it now clips. Measured on the set with p25 while the household was
        // watching: the rails column grew taller than the strip it was given (`tube-chrome: rail strip bound`
        // never once appeared in the log, because nothing had been measured yet when the strip was sized), and
        // with clipping off the overflow painted straight over the film — six bands of tiles on top of a
        // playing video, reported as "all tile cards are overlapping on the player screen". A band that cannot
        // fit scrolls inside itself; it does not spill onto the picture.
        val drawer = FrameLayout(this).apply { clipChildren = true; clipToPadding = false }
        railsHost = drawer
        drawer.addView(buildRails(), FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        band.addView(drawer, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            box.bandH + theme.space("listGap", 10f) * 2).apply {
            bottomMargin = theme.space("gap", 20f) })
        // Nothing has been measured yet at this instant, so the strip starts at its floor and is retaken from
        // the real bands as soon as this first layout pass finishes.
        drawer.post { fitRailBand() }
        Log.i(TAG, "tube-chrome: ${railOrder().size} band(s) under the film, strip given " +
            "${box.bandH + theme.space("listGap", 10f) * 2}px and clipping at its own edge — a rail that " +
            "does not fit scrolls inside the strip instead of painting over the picture")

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
        chipRow = row
        // Every lambda answers its chip even when the option is not available right now: an unavailable
        // press says its reason in the title line instead of doing nothing. The chip itself stays a D-pad
        // stop either way — measured on the set, greyed chips were also unfocusable (`styleChip` used to
        // tie focusability to availability), so a refused clip left the transport with two live stops and
        // the household's "player me koi bhi option select nahi kar sakta" followed straight from that.
        prevChip = controlChip(row, "Previous video") {
            if (playedStack.isEmpty()) announce("Nothing to go back to — this is the first clip of this run.")
            else playPreviousVideo()
        }
        back10Chip = controlChip(row, "Back ${seekFineMs / 1000} seconds") {
            if (player == null) announce("Nothing is playing to skip through.") else seekBy(-seekFineMs)
        }
        playChip = controlChip(row, "Play or pause") {
            if (player == null) announce("ScenixTube could not load this clip — try another card below.")
            else togglePlay()
        }
        fwd10Chip = controlChip(row, "Forward ${seekFineMs / 1000} seconds") {
            if (player == null) announce("Nothing is playing to skip through.") else seekBy(seekFineMs)
        }
        nextChip = controlChip(row, "Next video") { playNextVideo() }
        speedChip = controlChip(row, "Playback speed") { openMenu("speed") }
        qualityChip = controlChip(row, "Picture quality") { openMenu("quality") }
        subsChip = controlChip(row, "Subtitles") { openMenu("cc") }
        audioChip = controlChip(row, "Audio language") { openMenu("audio") }
        saveChip = controlChip(row, "Save for later") {
            if (playingCard == null) announce("Nothing is playing to save.") else toggleWatchLaterPress()
        }
        band.addView(row, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.space("chromeRowGap", 18f) })

        wireChromeArrows()
        paintControls()
        // Chips get their labels in `paintControls`, so the fit pass that keeps all ten inside the screen
        // has to run after them — and again once the overlay actually measures itself in `showChrome`.
        band.post { fitTransportRow() }
        return band
    }

    /**
     * Make the transport row answer on this television rather than overflow it.
     *
     * Ten WRAP_CONTENT chips laid out side by side measured wider than the screen on some packs: whatever
     * fell past the right edge was still a child, still focusable in principle, but invisible to the viewer
     * and not visible-to-user to uiautomator — “chips=10” in the log next to two reachable stops on panel
     * dumps. The row therefore shrinks inside the pack's own token floors (tighter padding, tighter gaps,
     * then smaller type down to a legibility floor), and if even that cannot carry all ten, the menu
     * cluster moves to a second row directly under the transport core. Either way every chip ends up on
     * screen and a real stop a thumb can land on.
     */
    private fun fitTransportRow() {
        val band = chrome ?: return
        val row = chipRow ?: return
        // Chrome starts GONE, so a measurement taken before the first `showChrome` is meaningless — that
        // call posts this again, which is where real widths first exist. No internal spin-retry here.
        if (band.width <= 0 || row.width <= 0) return
        chromeFitted = true
        val theme = app.theme
        val chips = chromeChips()
        fun gapOf(chip: TextView): Int =
            (chipHolders[chip]?.layoutParams as? LinearLayout.LayoutParams)?.marginEnd
                ?: theme.space("chipGap", 12f)
        fun natural(chip: TextView): Int =
            Math.round(chip.paint.measureText(chip.text.toString())) +
                chip.paddingLeft + chip.paddingRight + gapOf(chip)
        fun shrinkAt(list: List<TextView>, avail: Int, padX: Int, gap: Int) {
            for (chip in list) {
                chip.setPadding(padX, chip.paddingTop, padX, chip.paddingBottom)
                (chipHolders[chip]?.layoutParams as? LinearLayout.LayoutParams)?.marginEnd = gap
            }
            val total = list.sumOf { natural(it) }
            if (total > avail) {
                // Only then the type, scaled once so every chip reads at the same size, never below the
                // floor a three-metre seat can still decode.
                val floor = theme.px(13f).toFloat()
                val k = (avail.toFloat() / total).coerceIn(0f, 1f)
                val size = maxOf(floor, list.maxOf { it.textSize } * k)
                for (chip in list) chip.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, size)
            }
        }
        val avail = band.width - band.paddingLeft - band.paddingRight
        // Membership is read from where each holder actually stands, so a second call after labels change
        // ("Play"↔"Pause") measures against the rows the chips live in — not one combined width that would
        // keep shrinking type long after each row already fits.
        fun members(r: android.view.ViewGroup): List<TextView> =
            chips.filter { chipHolders[it]?.parent === r }
        var first = members(row)
        if (first.sumOf { natural(it) } > avail) {
            shrinkAt(first, avail, theme.space("chipPadXFit", 9f), theme.space("chipGapFit", 5f))
            first = members(row)
            // Still wider than the television: the transport core keeps row one and the menu cluster takes
            // a second row directly under it, so UP from any chip and DOWN from the scrub line still land
            // the thumb exactly where the screen says they should.
            if (first.sumOf { natural(it) } > avail && chipRowExtra == null) {
                var prefix = 0
                var used = 0
                for (chip in first) {
                    val w = natural(chip)
                    if (prefix > 0 && used + w > avail) break
                    used += w; prefix += 1
                }
                prefix = prefix.coerceAtLeast(1)
                val extra = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    clipChildren = false
                    clipToPadding = false
                }
                band.addView(extra, band.indexOfChild(row) + 1, LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = theme.space("chromeRowGap", 18f) })
                chipRowExtra = extra
                for (chip in first.drop(prefix)) {
                    // The holder is what sits in the row — moving the chip alone would leave its ring behind.
                    val h = chipHolders[chip] ?: continue
                    (h.parent as? ViewGroup)?.removeView(h)
                    val lp = h.layoutParams as? LinearLayout.LayoutParams
                        ?: LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                    lp.marginEnd = theme.space("chipGapFit", 5f)
                    extra.addView(h, lp)
                }
                Log.i(TAG, "tube-ctl: transport wrapped to two rows — $prefix + ${chips.size - prefix}")
            }
        }
        // A second row that grew past the screen on a later repaint (long CC label) shrinks on its own.
        chipRowExtra?.let { extra ->
            val second = members(extra)
            if (second.isNotEmpty() && second.sumOf { natural(it) } > avail) {
                val total = second.sumOf { natural(it) }
                val floor = theme.px(13f).toFloat()
                val k = (avail.toFloat() / total).coerceIn(0f, 1f)
                val size = maxOf(floor, second.maxOf { it.textSize } * k)
                for (chip in second) chip.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, size)
            }
        }
        // A chip that keeps a stale width would mislead the next fit; ask every row to re-measure.
        row.requestLayout()
        chipRowExtra?.requestLayout()
    }


    /** A transport control in this app's chip grammar: text, a plate, a ring — no Material widget. */
    private fun controlChip(parent: LinearLayout, desc: String, action: () -> Unit): TextView {
        val theme = app.theme
        val chip = Views.text(app, "chip", 19f, theme.colorOr("chromeInk", Color.WHITE), "",
            bold = true, gravity = Gravity.CENTER)
        chip.contentDescription = desc
        chip.setPadding(theme.space("chipPadX", 20f), theme.space("chipPadY", 11f),
            theme.space("chipPadX", 20f), theme.space("chipPadY", 11f))
        // The ring rides a holder, not the chip. Focus captures the background it restores on blur at
        // attach time; `paintControls` repaints plates long after that, so a chip painted directly used to
        // lose its plate the first time the thumb visited and left it. The holder takes the ring in its
        // foreground and the chip keeps its own background, so the greyed-but-present state survives every
        // repaint and every focus change.
        val holder = FrameLayout(this).apply {
            clipChildren = false
            clipToPadding = false
            addView(chip, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        parent.addView(holder, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = theme.space("chipGap", 12f) })
        chipHolders[chip] = holder
        // Every chip is a focus stop first and a button second: the ring is how a remote user learns that a
        // greyed-out option even exists. UP walks back to the scrub line and DOWN into the shelves under
        // the film — stated here rather than left to the system's geometry, since with two rows of chips
        // the default search sometimes prefers a diagonal over the control directly above. LEFT/RIGHT
        // answer false so the row itself carries the walk between chips.
        Focus.attach(chip, holder, app, theme.radius("chip", 999f), scale = false, elevate = false,
            control = true, onClick = { action(); armHide() },
            arrow = { code ->
                when (code) {
                    KeyEvent.KEYCODE_DPAD_UP -> { closeMenu(); focusSeekBar(); true }
                    KeyEvent.KEYCODE_DPAD_DOWN -> {
                        closeMenu(); setRailsShown(true); focusRail(firstFilledRail()); true
                    }
                    else -> false
                }
            })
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
        // Labels change width here ("Play"↔"Pause", "Speed Normal"↔"Speed 0.5×"), so the fit pass that
        // keeps every chip inside the screen has to see each of these repaints too.
        chrome?.post { fitTransportRow() }
    }

    /** One chip's label and plate. Availability colours it; it never removes it from the D-pad walk. */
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
        // Focusability deliberately does NOT follow availability. Measured on the set with uiautomator:
        // `showChrome` logged chips=10 while dumps found at most two focusable controls, because every
        // option this clip could not do right now — Previous before anything had been played, Subtitles
        // before the track list arrived, Audio for a keyless answer that never carries one — was greyed
        // AND unfocusable together. A thumb could only ever land on Play and the scrub line, which is
        // exactly the reported "player me koi bhi option select nahi kar sakta". Grey chips stay real
        // stops; pressing one says why it cannot answer instead of swallowing the key.
        chip.isFocusable = true
        chip.isClickable = true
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
            // The band inside this scroll view is measured and the strip around it resized to match (see
            // fitRailBand), but a strip is still a strip: what does not fit must be cut, not painted over the
            // transport row beneath it. Left unclipped, a taller-than-expected band spilled upward over the
            // scrub line and the −10/Pause/+10 chips — photographed on the Kids pack during an autoplay
            // hand-off, where "Up next" sat directly on top of the transport. Padding stays open so a focused
            // tile may still lift into it.
            clipChildren = true
            addView(col, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        railsScroll = scroll
        railColumn = col
        loadLocalRails()
        loadCategoryRails()
        return scroll
    }

    /**
     * Size the player's rail strip to the band actually standing in it.
     *
     * The strip used to be given a height computed from `ytRailTileWidth`, a token this page never draws
     * with: in player mode the rails are laid out by the hub's own adapter at the pack's `channel` card
     * geometry, which on every pack shipped here is taller than that guess. The difference was paid for by
     * the transport row underneath — measured on p17/Kids: a band ~230 canvas px tall inside a strip bound at
     * ~140, so the heading and the tops of the tiles painted across the scrub line. Now the tallest visible
     * band is asked how tall it is, the strip is set to that (bounded so one band can never eat the picture),
     * and whatever is still taller is clipped rather than allowed to overlap.
     */
    private fun fitRailBand() {
        val host = railsHost ?: return
        val col = railColumn ?: return
        var tallest = 0
        for (i in 0 until col.childCount) {
            val child = col.getChildAt(i)
            if (child.visibility == View.VISIBLE && child.height > tallest) tallest = child.height
        }
        // No band has painted yet, or every band is empty: leave the reserved minimum in place.
        if (tallest <= 0) return
        val floor = box.bandH
        // One band may take at most a third of the screen; beyond that the film is a thumbnail.
        val ceiling = (resources.displayMetrics.heightPixels * 0.34f).toInt().coerceAtLeast(floor)
        val want = tallest.coerceIn(floor, ceiling)
        val params = host.layoutParams as? LinearLayout.LayoutParams ?: return
        if (params.height == want) return
        params.height = want
        host.layoutParams = params
        Log.i(TAG, "tube-chrome: rail strip bound=${want}px from tallest band ${tallest}px " +
            "(floor ${floor}px, ceiling ${ceiling}px)")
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
        // A rebuild can change which band is tallest (signing in adds a row that did not exist a second ago),
        // so the strip around the rails is measured again rather than left at the old height.
        window.decorView.post { fitRailBand() }
        signInPlate?.requestFocus()
    }

    /** Up next, Watch later, History, then the categories the plugin can actually answer. */
    private fun railOrder(): List<String> {
        // Sign-in is the only affordance that changes what YouTube itself will answer, so it sits directly
        // above the rows YouTube feeds — not in front of the three local bands, which work signed out.
        // Subscriptions is the one band that exists only because of a sign-in, so it joins the order at the
        // same moment the plate becomes a signed-in line — and never on a Kids profile.
        // One order, shared with the row provider a console-pack zone would later host, so the two can
        // never drift apart into two different ScenixTubes.
        val base = TubeRows.order(kids = kidsProfile(), signedIn = TubeAuth.isSignedIn(this),
            categories = tube.feedCategories(), player = mode == MODE_PLAYER)
        // Tolerance for the row the plug-in adds next: whatever keyless InnerTube starts answering for this
        // household lands as a band without anyone reopening this file. If the shared order helper already
        // lists every offered section this is a no-op; if it has not caught up yet, the missing sections
        // append after the known ones rather than vanishing between the two layers. The Kids fence still
        // sits where it always did — inside the plug-in's answers, untouched here.
        return if (mode == MODE_PLAYER) base
        else base + tube.feedCategories().filter { it != "trending" && it !in base }
    }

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

    /** True when the person watching is in one of the two bands that are children: preschool or 7-12. */
    private fun childBand(): Boolean {
        val band = TubeProfile.context(this, profileId).band
        return band == TubeProfile.Band.PRESCHOOL || band == TubeProfile.Band.CHILD
    }

    /**
     * Ask the hub who is watching and remember its answer, because every tube decision that follows — band
     * order, which sections are offered, what a search may return, what autoplay rolls into — is gated by the
     * viewer's age rather than by the wallpaper. Measured on p17: an adult pack with a Kid profile logged in
     * answered with adult categories, which is exactly what this call exists to prevent.
     */
    private fun learnProfileAge() {
        if (profileId.isBlank()) return
        val before = TubeProfile.context(this, profileId)
        api.profiles { people, _ ->
            if (isFinishing || isDestroyed) return@profiles
            val me = people?.firstOrNull { it.id == profileId } ?: return@profiles
            // Flag, age and language preferences together: the hub gates its own rows by exactly this record,
            // and ScenixTube reads the same one so the household cannot have two different rules for one child.
            TubeProfile.remember(this, me.id, me.kids, me.age, me.languages)
            val now = TubeProfile.context(this, profileId)
            if (now.kids == before.kids && now.ageYears == before.ageYears) return@profiles
            Log.i(TAG, "tube-gate: ${now.describe()} — sections, search filter and autoplay rebuilt around it")
            window.decorView.post {
                if (isFinishing || isDestroyed) return@post
                if (mode == MODE_BROWSE) showBrowse() else rebuildRails()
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
            setPadding(theme.gutter, theme.space("railGlowPad", 44f), theme.gutter,
                theme.space("railGlowPad", 44f))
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
        val items = cards.take(if (mode == MODE_PLAYER) PLAYER_RAIL_LIMIT else UP_NEXT_LIMIT).map { card ->
            tubeCards[card.videoId] = card
            bandOf[card.videoId] = key
            val fraction = progress[card.videoId] ?: 0f
            Item(
                identity = card.videoId,
                type = "video",
                title = card.title,
                poster = card.artwork().ifBlank { null },
                backdrop = card.artwork().ifBlank { null },
                cardMeta = card.meta, cardDuration = durationFrom(card.meta),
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
        // A band with nothing in it takes a whole row of a television screen to say "nothing". It steps out
        // only when it also has nothing to explain: a note — why a row is empty, where its cards came from,
        // or that YouTube refused this clip — is content. Collapsing the band along with the note left bare
        // strips under the film and read to the household as "content bhi limited hai".
        Log.i(TAG, "tube-anat: band $key rendered with ${items.size} card(s), key present=${railRails.containsKey(key)}")
        if (key != "signin") {
            val explained = (railNotes[key]?.text ?: "").isNotBlank()
            railBands[key]?.visibility = if (items.isEmpty() && !explained) View.GONE else View.VISIBLE
            // A band arriving or stepping out changes how tall the tallest one is, and the strip around the
            // rails is sized from that measurement — so it is retaken here rather than only at build time.
            window.decorView.post { fitRailBand() }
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
        // A band emptied first and explained second must stand back up to carry its note; the answer and
        // the reason it failed arrive on different passes.
        if (text.isNotBlank()) {
            railBands[key]?.let { band ->
                if (band.visibility == View.GONE) {
                    band.visibility = View.VISIBLE
                    window.decorView.post { fitRailBand() }
                }
            }
        }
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
    /**
     * Paint ScenixTube from YouTube's own row catalogue. Returns false when the catalogue is empty, so the
     * page falls back to the legacy per-section fetch instead of showing nothing.
     *
     * Each row arrives with the answer's verbatim title and its own stable key; a row this page was built
     * without is mounted here, and one already standing only has its heading corrected. The kids fence is
     * not applied here: for a child band the plug-in asked a kids-only surface list, so every row reaching
     * this point is already safe for the person watching.
     */
    private fun catalogRails(): Boolean {
        val gen = ++railGen
        val worker = Thread({
            val specs = try { tube.feedCatalog() } catch (t: Throwable) {
                Log.w(TAG, "tube-catalog: catalogue ask failed: ${t.message}"); emptyList()
            }
            runOnUiThread {
                if (isFinishing || isDestroyed || gen != railGen || mode == MODE_PLAYER) return@runOnUiThread
                if (specs.isEmpty()) return@runOnUiThread
                Log.i(TAG, "tube-catalog: ${specs.size} row(s) from YouTube, " +
                    "${specs.sumOf { it.cards.size }} card(s)")
                for (spec in specs) {
                    mountBand(spec.key, spec.title)
                    renderRail(spec.key, spec.cards)
                    // No provenance line under a row that answered: it cost 40 px of a 1080 screen per rail
                    // and repeated the same sentence eleven times. A note is for a band that has nothing or
                    // that YouTube refused, not for one that worked.
                    if (spec.cards.isEmpty()) setRailNote(spec.key, "${spec.title} answered nothing just now.")
                }
                // A fixed-category band that the catalogue did not replace has nothing to show.
                val catalogKeys = specs.map { it.key }.toSet()
                for (key in tube.feedCategories()) {
                    if (key !in catalogKeys) railBands[key]?.visibility = View.GONE
                }
                window.decorView.post { fitRailBand() }
            }
        }, "scenix-tube-catalog")
        worker.isDaemon = true
        worker.start()
        return true
    }

    /** Mount a band this page was built without, or correct the heading of one already standing. */
    private fun mountBand(key: String, title: String) {
        val col = shelfColView ?: return
        if (railRails[key] == null) {
            railKeys.add(key)
            col.addView(railBlock(key), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = app.theme.space("rowGap", 24f) })
        }
        if (title.isNotBlank()) railHeads[key]?.text = title
    }

    private fun loadCategoryRails() {
        // Only the bands actually standing on this screen are asked for. While a film plays the strip carries
        // Up next alone, so the five category answers that used to be fetched regardless were five browse
        // round trips competing for bandwidth with the clip being watched — and one of them surfaced on the
        // screen as the bare word "timeout", which is a protocol word, not a sentence a viewer can act on.
        // Anything the plug-in now offers that this page was built without is mounted before it is asked
        // for. The band list is an answer from the profile resolver, and the first paint can happen first.
        for (cat in tube.feedCategories()) {
            if (cat == "trending" || railRails.containsKey(cat)) continue
            val col = shelfColView ?: break
            railKeys.add(cat)
            col.addView(railBlock(cat), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = app.theme.space("rowGap", 24f) })
            Log.i(TAG, "tube-anat: section \"$cat\" arrived after the page was built — band mounted")
        }
        // YouTube names its own rows and this page no longer invents a fixed list: the catalogue answer
        // carries titles like "Top 20 music videos in your region" or "Trending videos", already gated for
        // the band watching. The legacy per-category fetch stays below as the fallback.
        if (catalogRails()) {
            Log.i(TAG, "tube-catalog: this page is fed by YouTube's own row catalogue")
            return
        }
        val offered = tube.feedCategories()
        val wanted = offered.filter { it != "trending" && railRails.containsKey(it) }
        val gen = ++railGen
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
                    if (isFinishing || isDestroyed || gen != railGen) return@runOnUiThread
                    if (railRails[cat] == null) return@runOnUiThread
                    renderRail(cat, answer.cards)
                    setRailNote(cat, if (answer.cards.isEmpty()) {
                        val why = answer.error.ifBlank { "answered nothing" }
                        Log.i(TAG, "tube: ${cat} band answered nothing: $why")
                        "${labelFor(cat)} did not answer just now. Try again in a moment."
                    } else feedSourceNote(labelFor(cat), answer.via))
                }
            }
        }, "scenix-tube-rails").apply { isDaemon = true }.start()
    }

    /**
     * Hand a tube card to the household's player. Returns false when the hand-off cannot be built so the
     * caller keeps its own path instead of dropping the press.
     */
    private fun openTubeInDefaultPlayer(card: YtCard, resume: Boolean): Boolean = try {
        val startAt = if (resume) TubeLibrary.positionFor(this, profileId, card.videoId)?.positionMs
            ?.takeIf { it > 5_000L } ?: -1L else -1L
        autoplayArmed = false
        val i = Intent(this, PlayerActivity::class.java)
            .putExtra(PlayerActivity.EXTRA_PROFILE, profileId)
            .putExtra(PlayerActivity.EXTRA_IDENTITY, card.videoId)
            .putExtra(PlayerActivity.EXTRA_TYPE, "video")
            .putExtra(PlayerActivity.EXTRA_TITLE, card.title)
            .putExtra(PlayerActivity.EXTRA_POSTER, card.artwork())
            .putExtra(PlayerActivity.EXTRA_BACKDROP, card.artwork())
            .putExtra(PlayerActivity.EXTRA_TUBE, true)
            .putExtra(PlayerActivity.EXTRA_TUBE_PROFILE, profileId)
        if (startAt > 0L) i.putExtra(PlayerActivity.EXTRA_POSITION_MS, startAt)
        Log.i(TAG, "tube-open: ${card.videoId} handed to the household player" +
            (if (startAt > 0L) " at ${startAt}ms" else ""))
        startActivity(i)
        true
    } catch (t: Throwable) {
        Log.w(TAG, "tube-open: hand-off failed, staying on this page: ${t.message}", t)
        false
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
        // Owner ruling 2026-11-22: one player, not two. A ScenixTube clip opens the household's own player —
        // the mature one with the scrubber, the chips, the resume and the failover — and that screen asks this
        // page's plug-in for the copy. Keeping a second inline player here is how the same feature set drifted
        // apart: controls that existed in one and not the other, a seam the viewer reads as a bug.
        if (openTubeInDefaultPlayer(card, resume)) return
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

    /**
     * Take a rung the viewer chose in the Quality menu. The choice is remembered on the plugin for every
     * later open, and this clip is re-resolved with it leading; playback restarts at the same position —
     * the windowed fetcher re-anchors each leg at byte 0 (the only range Google honours keyless) and
     * discards the prefix, so a mid-file pick costs bytes, not a 403.
     */
    private fun chooseQuality(id: String, label: String) {
        val videoId = playingId
        if (videoId.isBlank()) return
        tube.preferredQuality = if (id == "auto") null else id
        Log.i(TAG, "tube-ctl: quality chosen '$id' ($label) — re-resolving ladder for $videoId")
        closeMenu()
        announce("Switching to $label…")
        // The copy that is playing RIGHT NOW is the rescue. Measured on this set: picking 1080p re-resolved a
        // ladder of 1080p pairs only, every one of them out past the free allowance, so the picture died and
        // the viewer was left reading "YouTube would not hand over this copy" on a black screen — a menu that
        // can brick playback is worse than no menu. The working copy now rides at the end of the new ladder,
        // so a rung that cannot be served falls back to what was already playing instead of stopping.
        val rescue = playQueue.getOrNull(playIdx)
        Thread({
            val q = try { tube.candidatesFor(videoId, MAX_TRIES) } catch (e: Exception) { emptyList() }
            runOnUiThread {
                if (isFinishing || isDestroyed || playingId != videoId || mode != MODE_PLAYER) return@runOnUiThread
                if (q.isEmpty()) { announce("That copy did not survive the resolve — staying where you were."); return@runOnUiThread }
                val at = player?.currentPosition ?: 0L
                playQueue = if (rescue != null && q.none { it.url == rescue.url }) q + rescue else q
                playIdx = 0
                triesLeft = MAX_TRIES
                playCurrent("", at)
            }
        }, "scenix-tube-quality").apply { isDaemon = true }.start()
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
            // The honest ladder, measured core-side: Auto (the self-contained copy) always leads, and every
            // taller rung says in its own label whether both legs of the pair fit WHOLE inside the free
            // signed allowance (~14 MiB per leg anchored at 0, measured on this set 2026-11-21) or whether
            // picking it risks stopping early. Listing raw copies hid that promise behind a height number.
            val ladder = try { tube.qualityChoices(playingId) } catch (e: Exception) { emptyList() }
            if (ladder.size > 1) {
                val currentHeight = playQueue.getOrNull(playIdx)?.height ?: 0
                ladder.map { c ->
                    val on = if (c.id == "auto") currentHeight <= 360 else c.id == "$currentHeight" + "p"
                    TubeOption(c.label, selected = on) { chooseQuality(c.id, c.label) }
                }
            } else {
                val list = copyChoices.ifEmpty { playQueue }
                val named = list.filter { it.url.isNotBlank() }
                if (named.size < 2) listOf(
                    TubeOption("Only one copy ScenixTube handed this TV", enabled = false),
                ) else named.map { s ->
                    TubeOption(qualityLabel(s), enabled = !s.ciphered || s.kind != "direct",
                        selected = s.url == playQueue.getOrNull(playIdx)?.url) { switchCopy(s) }
                }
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
        // The focusable count sits beside the chip count on purpose: the set showed "chips=10" next to a
        // dump with two focusable nodes, and one line carrying both numbers retires that argument.
        Log.i(TAG, "tube-ctl: chrome shown, chips=${chromeChips().size}, focus=" +
            (currentFocus?.javaClass?.simpleName ?: "none") +
            ", focusable=${chromeChips().count { it.isFocusable && it.visibility == View.VISIBLE }}" +
            ", rows=${1 + if (chipRowExtra != null) 1 else 0}, fitted=$chromeFitted")
        band.animate().alpha(1f).setDuration(if (app.theme.motionEnabled) 160L else 0L).start()
        // The overlay was GONE when the chrome was built, so this is usually the first moment the row has
        // a real width to fit against.
        band.post { fitTransportRow() }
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
            // A thumb that is walking the up-next strip inside this overlay is watching for a next video,
            // not standing idle: stepping out mid-walk would take the row out from under it.
            railsHost?.let { if (it.hasFocus()) { armHide(); return@Runnable } }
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
        // The remote's MENU key opens the same panel it opens on home; nothing about this page invented it.
        if (event.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_MENU &&
            mode == MODE_BROWSE) {
            if (leftRail?.isOpen == true) closeGuide() else openGuide()
            return true
        }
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
                // The scrub bar is where every key lands the thumb first, and the rails step out from under
                // it while the thumb sits on the transport — so a DOWN press there used to look for a rail
                // that was hidden, take nothing, and leave the viewer holding a remote whose buttons did
                // nothing ("koi bhi option select nahi ho raha"). DOWN from the scrub bar now means "walk
                // into the transport row", the one place Speed / Quality / CC / Save live.
                if (event.keyCode == KeyEvent.KEYCODE_DPAD_DOWN && currentFocus === seekLine) {
                    focusControl(2)
                    Log.i(TAG, "tube-ctl: scrub bar -> transport row, ${chromeChips().size} control(s) reachable")
                    return true
                }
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
        // …and they answer 403 to a caller that does not say how much it wants. A progressive copy is now
        // pulled through WindowedHttp, which names the window every time (see that class).
        try {
            var source = when (s.kind) {
                // A master manifest already carries audio and adapts quality by itself, so it goes to
                // the Media3 module that understands it rather than being read as one file.
                // No ad surgery here, on purpose: the player asks now carry the television envelope, and an
                // answer built that way contains no ad structure for anything to remove (TubeAds guards that
                // claim in the log rather than rewriting the manifest on the way in).
                "hls" -> HlsMediaSource.Factory(http).createMediaSource(MediaItem.fromUri(s.url))
                "dash" -> DashMediaSource.Factory(http).createMediaSource(MediaItem.fromUri(s.url))
                else -> {
                    val f = ProgressiveMediaSource.Factory(TubeHttpDataSource(PLAYER_UA, TAG, onSoundRefused = { tube.notePairedAudioRefused() }))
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
            // A child's band does not roll into the next video by itself: autoplay is what turns one rhyme
            // into an unsupervised two-hour stream. The Next chip keeps working, so continuing is still an
            // adult's press rather than the machine's decision.
            autoplayArmed = !childBand()
            if (!autoplayArmed) {
                Log.i(TAG, "tube-gate: ${TubeProfile.context(this, profileId).describe()} — autoplay held, " +
                    "Next stays a hand press")
            }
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
            val answer = YtNext.related(this@YouTubeActivity, videoId, profileId, UP_NEXT_LIMIT)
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
            Log.w(TAG, "tube: retrying $playingId on copy ${next + 1}/${playQueue.size}, " +
                "label=${s.label} kind=${s.kind} codec=${s.codec} height=${s.height} " +
                "ciphered=${s.ciphered} itag=${s.itag} drm=${s.drm} cause=$code")
            playCurrent("${TubeCopyWords.line(code)} — trying ${s.label.ifBlank { "another" }} " +
                "(${next + 1} of ${playQueue.size})…")
            return
        }
        // Our own copy of YouTube gave up. This TV already runs SmartTube for YouTube, and that app
        // carries a signed-in player we cannot reproduce keyless — so hand the link over instead of
        // leaving the viewer at a dead screen.
        tube.noteUnplayableAnswer(playingId)
        if (playingId.isNotBlank() && handOffToExternalPlayer(playingId)) return
        playLabel?.text = "ScenixTube refused this video — none of the ${playQueue.size} copies it offered " +
            "would play. Press BACK to go back to the grid."
        // The notice also belongs under "Up next", where the rails live: a screen that loses its picture
        // and keeps empty strips reads as the whole app running out of content. As a rail note it says the
        // same thing in one place the viewer already looks at, and the row itself stays standing.
        setRailNote("upnext", "YouTube would not hand over this copy — press BACK for the shelves.")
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
            mode == MODE_BROWSE && leftRail?.isOpen == true -> closeGuide()
            // Letters first, then the page: BACK steps out of search back to the shelves the viewer was
            // reading rather than quitting the screen they only wanted to leave the keyboard of.
            mode == MODE_BROWSE && padOpen() -> clearSearch()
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
                // One answer per press: record the hand-off before anything else can consume a second BACK
                // from the same physical press and finish the activity out from under the viewer — measured
                // as "player se back karne pe different layout pe land karta hai", landing on hub home with
                // tube browse skipped past entirely.
                playerBackAtMs = android.os.SystemClock.elapsedRealtime()
                showBrowse()
                Log.i(TAG, "tube-ctl: BACK from player -> tube browse in this window " +
                    "(mode=$mode rails=${railKeys.size} shelvesShown=" +
                    "${shelvesScroll?.visibility == View.VISIBLE})")
            }
            else -> {
                // Some remotes deliver the BACK press twice inside a few hundred ms (or the thumb bounces).
                // If that second arrival lands right after a player hand-off, it used to be read as
                // "back from browse" and finished the activity — the viewer never got to see the tube home
                // they had asked for. Swallow the repeat; a deliberate second press still leaves.
                val since = android.os.SystemClock.elapsedRealtime() - playerBackAtMs
                if (playerBackAtMs != 0L && since in 0..750L) {
                    Log.i(TAG, "tube-ctl: BACK repeat ${since}ms after player hand-off — staying on tube browse")
                    return
                }
                playerBackAtMs = 0L
                super.onBackPressed()
            }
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

    /**
     * A data source that always asks for a closed window of bytes, anchored at byte 0 of the leg.
     *
     * Measured on this clip family with the payload our own resolver chose: the very same signed address
     * answers 206 for `Range: bytes=0-5242879`, but 403 to a bare GET and 403 to an open-ended
     * `bytes=0-`. Nothing about the copy is DRM-protected and no proof-of-origin token is demanded —
     * Google will not stream these app-client addresses to a caller that leaves the end of its window
     * unstated, and Media3 does exactly that when a file's length is not known up front, which is why
     * every copy of every video died at the HTTP layer with "Response code: 403". So each request names
     * its length. And since the 20:49 set run, each request starts at zero too: the grant is one
     * contiguous run from byte 0 per signed address, so a second window that opens mid-file
     * (`bytes=1048576-2097151`) re-buys nothing and returns 403 — which is what let a kid clip cascade
     * through twelve copies and die. Walking further into the file therefore means opening the same leg
     * again from its start with a longer end; the already-seen prefix is fetched and discarded rather
     * than pretending a resume range survived signing.
     */

    companion object {
        const val EXTRA_URL = "url"
        const val EXTRA_TITLE = "title"
        const val EXTRA_PROFILE = "profile"
        /** Command-line override for the OAuth client id, used only by the sign-in probe. */
        const val EXTRA_CLIENT_ID = "tube_client_id"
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
        /** How many of one source's requests get described before the log is left to the failure lines. */
        private const val LOG_LIMIT = 16
        private const val MODE_BROWSE = 0
        private const val MODE_PLAYER = 1
        /** How many copies of a video one press is allowed to try before giving up honestly. */
        private const val MAX_TRIES = 3
        /** Cards in the up-next band. More than this is a wall of thumbnails under a film. */
        /**
         * Cards per rail. This was 10, which is what "content bhi limited load ho raha hai" looks like on a
         * television: a shelf of ten tiles ends in the middle of the screen with empty wall beside it, while
         * the answer that fed it carried twenty or more. A row now runs as far as the answer went, and the
         * player's own strip keeps a short reach because a film should not offer a long menu.
         */
        private const val UP_NEXT_LIMIT = 24
        private const val PLAYER_RAIL_LIMIT = 10
        /** How many unanswered polls one code is given, at Google's own interval (SmartTube's ceiling). */
        private const val MAX_POLL_ATTEMPTS = 200
        /** Rungs the Quality menu may list — wider than the ladder playback is allowed to climb. */
        private const val COPY_MENU_LIMIT = 12
        /** Scenix's one preference file, named here rather than through `core/Prefs.kt` (no key yet). */
        private const val PREFS_FILE = "scenix"
        /** Written the first time this install sees the YouTube grid: the BACK hint is taught once. */
        private const val PREF_YT_HINT = "yt_back_hint_shown"
        /** YouTube answers 403 to a generic agent; a TV-shaped one gets through. */
        /** One request's worth of a progressive copy: longer than a minute at 1080p, short enough that a
         *  seek still answers at once. */
        private const val WINDOW_BYTES = 8L * 1024 * 1024
        /**
         * A separate sound leg gets its own, smaller window. Measured against Google's CDN from this house, on
         * one long television clip (itag 315 picture / itag 251 Opus, both legs of the same signed answer): the
         * picture leg answers an 8 MiB and even a 32 MiB range with `206`, while the audio leg of the very same
         * copy answers `1 MiB → 206` and `2 MiB and above → 403`. That fence — not the network, not the format —
         * is what made every long video fall back to the self-contained 360p copy, because media3 asked for the
         * same window on both legs and lost the audio one. 1 MiB is roughly 50 seconds of Opus at 160 kbps, so
         * the extra round trips are invisible next to the resolution they buy back.
         */
        private const val SOUND_WINDOW_BYTES = 1L * 1024 * 1024

        /**
         * The agent the media legs are fetched with — the very same television agent the plugin signed those
         * addresses with, read from `core/YouTubeTubePlugin.FIRE_TV_USER_AGENT` instead of restated here, since
         * a restatement is how the two drifted apart once already. googlevideo answers the identical signed
         * address differently depending on who asks: on the set, an itag 251 sound leg pulled under the old
         * Tizen player agent was refused 403 at every window size tried, while from this machine that same leg
         * answered `206 bytes 0-1048575/22980238` under the Fire-TV and Android-app agents. A copy whose audio
         * leg is refused cannot play adaptive, and the player's only alternative is the self-contained 360p
         * file — which is the whole "picture is still blurry" complaint. Ask as the client that signed it.
         */
        private val PLAYER_UA = FIRE_TV_USER_AGENT
        /** One door for future in-app callers (detail-page trailers, share intents). */
        fun intent(activity: Activity, url: String): Intent =
            Intent(activity, YouTubeActivity::class.java).putExtra(EXTRA_URL, url)
    }
}
