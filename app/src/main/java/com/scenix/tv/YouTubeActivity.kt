package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.view.Gravity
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
                if (query.isNotBlank()) "Search: $query" else "Ad-free, no account. Pick a category or search."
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

        setContentView(root)

        if (cards.isEmpty()) loadFeed(category) else renderFeed()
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
        "trending" -> "Trending"
        "music" -> "Music"
        "gaming" -> "Gaming"
        "news" -> "News"
        "live" -> "Live"
        "sports" -> "Sports"
        else -> cat.replaceFirstChar { it.uppercase() }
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
                val where = answer.via.ifBlank { "YouTube" }
                setNote(if (answer.cards.isEmpty()) answer.error.ifBlank {
                    "No cards came back for ${labelFor(cat).lowercase()}."
                } else "${labelFor(cat)} · via $where${if (answer.error.isNotBlank()) " (${answer.error})" else ""}")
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
                row.addView(makeCard(card))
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
    private fun makeCard(card: YtCard): View {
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
            val view = PlayerView(this).apply {
                useController = true
                controllerAutoShow = true
                setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
                setShutterBackgroundColor(Color.BLACK)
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
            setContentView(root)

            releasePlayer()
            val p = ExoPlayer.Builder(this).build()
            player = p
            view.player = p
            // One listener for the life of the screen: it is what turns a refused copy into the next try.
            p.addListener(object : Player.Listener {
                override fun onPlayerError(error: PlaybackException) {
                    Log.w(TAG, "tube: playback failed on copy ${playIdx + 1}: ${error.errorCodeName}")
                    onCandidateFailed(error.errorCodeName)
                }
            })
        } else {
            playLabel?.text = title.ifBlank { "YouTube" }
        }
        playCurrent("")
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
        } catch (t: Throwable) {
            Log.w(TAG, "tube: could not load copy ${playIdx + 1}", t)
            onCandidateFailed(t.javaClass.simpleName)
        }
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
            playLabel?.text = "Playing in ${pkg.substringAfterLast('.')}…"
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

    /** BACK out of playback returns to the grid the viewer came from. */
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (mode == MODE_PLAYER) showBrowse() else super.onBackPressed()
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
        /** YouTube answers 403 to a generic agent; a TV-shaped one gets through. */
        private const val PLAYER_UA =
            "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0"
        /** One door for future in-app callers (detail-page trailers, share intents). */
        fun intent(activity: Activity, url: String): Intent =
            Intent(activity, YouTubeActivity::class.java).putExtra(EXTRA_URL, url)
    }
}
