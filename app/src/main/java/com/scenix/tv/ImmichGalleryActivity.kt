package com.scenix.tv

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Focus
import com.scenix.tv.core.ImmichClient
import com.scenix.tv.core.ImmichClient.ImmichSettings
import com.scenix.tv.core.ImmichMedia
import com.scenix.tv.core.Screens
import com.scenix.tv.core.TubeProfile
import com.scenix.tv.core.Views
import com.scenix.tv.sdk.ThemeButton
import java.util.concurrent.Executors
import androidx.media3.ui.R as MediaUiR

@OptIn(UnstableApi::class)
class ImmichGalleryActivity : Activity() {
    private enum class Page { ALBUMS, CONTENTS, VIEWER, SLIDES }
    private data class Tile(val title: String, val note: String, val cover: String?, val open: () -> Unit)

    private lateinit var app: AppContext
    private lateinit var cfg: ImmichClient.ImmichConfig
    private lateinit var profile: String
    private lateinit var state: TextView
    private var page = Page.ALBUMS
    private var albums = emptyList<ImmichClient.Album>()
    private var selectedAlbumId: String? = null
    private var contentsTitle = "Gallery"
    private var returnToAlbums = false
    private var assets = emptyList<ImmichClient.Asset>()
    private var nextPage: String? = null
    private val galleryCursors = HashSet<String>()
    private var loadingPage = false
    private var position = 0
    private var revision = 0
    private var consecutiveFailures = 0
    private var player: ExoPlayer? = null
    private var clipView: PlayerView? = null
    private var mediaHost: FrameLayout? = null
    private var strip: LinearLayout? = null
    private var appliedFocus = 0
    private val nextSlide = Runnable { showItem(position + 1) }
    private var preview = false
    private var idle = false
    private var returnFromSettings = false
    private val io = Executors.newSingleThreadExecutor()
    private val thumbnails = Executors.newFixedThreadPool(2)
    private val session = Handler(Looper.getMainLooper())
    private val hideClipControls = Runnable {
        if (page == Page.VIEWER && player?.isPlaying == true) clipView?.hideController()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        profile = intent.getStringExtra(PROFILE).orEmpty()
        if (!mayView(this, profile)) { finish(); return }
        app = (application as ScenixApp).ctx
        cfg = ImmichSettings.load(this)
        val mode = intent.getStringExtra(MODE)
        idle = mode == IDLE
        preview = mode == PREVIEW
        if (idle || preview) {
            // The stage takes the pack's own backdrop, so a pack that tints its cinema tints this too;
            // black stays the fallback wherever a pack names nothing.
            setContentView(FrameLayout(this).apply {
                setBackgroundColor(app.theme.colorOr("stageBackdrop", Color.BLACK))
            })
            showScreensaver()
        } else loadGallery()
    }

    override fun onResume() {
        super.onResume()
        if (returnFromSettings) {
            returnFromSettings = false
            if (!mayView(this, profile)) { finish(); return }
            cfg = ImmichSettings.load(this)
            loadGallery()
        }
    }

    private fun surface(title: String, gallerySettings: Boolean = false): LinearLayout {
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = Screens.wall(app) ?: android.graphics.drawable.ColorDrawable(app.theme.bg)
        }
        val (header, note) = Screens.topBar(this, app, title, ::back)
        state = note
        if (gallerySettings) {
            header.addView(ThemeButton.primary(app, "Gallery settings", glass = true, press = ::settings),
                LinearLayout.LayoutParams(-2, -2).apply { marginStart = app.theme.px(20f) })
        }
        column.addView(header, LinearLayout.LayoutParams(-1, app.theme.px(82f)))
        setContentView(column)
        return column
    }

    /**
     * Say what the page is doing, in writing and in speech.
     *
     * The note under the title is the only thing on this screen that changes while a gallery loads,
     * fails or empties; a viewer on TalkBack otherwise hears the page go quiet with no word about what
     * happened. Polite, so an announcement never interrupts a sentence already being read, and a whole
     * sentence rather than a code, because that is what is heard.
     */
    private fun say(text: String) {
        state.accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        state.accessibilityStateDescription = text
        state.text = text
    }

    private fun loadGallery() {
        ++revision
        releaseMedia()
        cfg = ImmichSettings.load(this)
        returnToAlbums = false
        val albumIds = cfg.galleryAlbumIds
        val albumId = albumIds.singleOrNull()
        if (albumId != null) {
            val name = ImmichSettings.galleryNames(this).firstOrNull() ?: "Gallery album"
            openContents(albumId, name)
            return
        }
        if (albumIds.isEmpty()) {
            if (cfg.apiKey.isNotBlank()) openContents(null, ImmichSettings.ALL_MEDIA_LABEL)
            else {
                page = Page.ALBUMS
                message(surface("Gallery", gallerySettings = true),
                    "Choose an album to browse this shared Gallery.", "Gallery settings", ::settings)
            }
            return
        }
        albums = emptyList()
        renderAlbums()
        say("Loading albums…")
        val token = ++revision
        val config = cfg
        io.execute {
            val answer = ImmichClient.albums(config)
            onResult(token) {
                albums = answer.value.orEmpty().filter { it.id in config.galleryAlbumIds }
                renderAlbums()
                say(answer.message().ifBlank {
                    if (albums.isEmpty()) "The selected album is unavailable." else ""
                })
            }
        }
    }

    private fun renderAlbums() {
        page = Page.ALBUMS
        val tiles = albums.map { album ->
            Tile(album.name, "${album.assetCount} items", album.coverAssetId) {
                openContents(album.id, album.name, fromAlbumList = true)
            }
        }
        renderGrid(surface("Gallery", gallerySettings = true), tiles)
    }

    private fun openContents(albumId: String?, title: String, fromAlbumList: Boolean = false) {
        releaseMedia()
        page = Page.CONTENTS
        selectedAlbumId = albumId
        contentsTitle = title
        returnToAlbums = fromAlbumList
        assets = emptyList()
        nextPage = null
        galleryCursors.clear()
        loadingPage = false
        appliedFocus = 0
        loadContentsPage()
    }

    private fun loadContentsPage() {
        if (loadingPage) return
        loadingPage = true
        val cursor = nextPage
        val column = if (cursor == null) surface(contentsTitle, gallerySettings = true) else null
        say("Loading photos and videos…")
        val token = ++revision
        val config = cfg
        val albumId = selectedAlbumId
        io.execute {
            val answer = ImmichClient.galleryPage(config, albumId, cursor)
            onResult(token) {
                loadingPage = false
                val result = answer.value
                if (result == null) {
                    if (column == null) say(answer.message())
                    else message(column, answer.message(), "Try again", ::loadContentsPage)
                    return@onResult
                }
                val lastCount = assets.size
                assets = (assets + result.items.filter { it.type == "IMAGE" || it.isVideo }).distinctBy { it.id }
                nextPage = result.nextCursor?.takeIf(galleryCursors::add)
                if (assets.isEmpty() && nextPage == null && column != null) {
                    val empty = if (albumId == null) "No photos or videos are visible in the timeline."
                    else "This album has no photos or videos."
                    message(column, empty, "Back", ::back)
                } else {
                    appliedFocus = lastCount.coerceAtMost((assets.size - 1).coerceAtLeast(0))
                    renderContents()
                }
            }
        }
    }

    private fun renderContents() {
        page = Page.CONTENTS
        val column = surface(contentsTitle, gallerySettings = true)
        val tiles = buildList {
            for ((index, asset) in assets.withIndex()) {
                add(Tile(asset.fileName.ifBlank { if (asset.isVideo) "Video" else "Photo" },
                    if (asset.isVideo) "Video" else asset.takenAt.take(10), asset.id) {
                    appliedFocus = index
                    loadingPage = false
                    mediaSurface(Page.VIEWER)
                    showItem(index)
                })
            }
            if (nextPage != null) add(Tile("Load more", "Photos and videos", null, ::loadContentsPage))
        }
        renderGrid(column, tiles, appliedFocus)
    }

    private fun settings() {
        ++revision
        returnFromSettings = true
        startActivity(Intent(this, SettingsActivity::class.java)
            .putExtra(SettingsActivity.EXTRA_PROFILE, profile)
            .putExtra(EXTRA_SHOW_SETTINGS, true))
    }

    private fun message(column: LinearLayout, text: String, action: String, open: () -> Unit) {
        state.text = ""
        column.addView(Views.text(app, "li", 24f, app.theme.colorOr("wallInk", app.theme.ink),
            text, maxLines = 4).apply { setPadding(app.theme.gutter, app.theme.px(24f), app.theme.gutter, app.theme.px(24f)) })
        val button = ThemeButton.primary(app, action, press = open)
        column.addView(button, LinearLayout.LayoutParams(-2, -2).apply { marginStart = app.theme.gutter })
        button.requestFocus()
    }

    private fun renderGrid(column: LinearLayout, tiles: List<Tile>, focused: Int = 0) {
        val theme = app.theme
        val gap = theme.space("gap", 20f)
        val available = resources.displayMetrics.widthPixels - 2 * theme.gutter
        val columns = (available / (theme.posterTilePx().first + gap).coerceAtLeast(1)).coerceIn(2, 7)
        val manager = GridLayoutManager(this, columns)
        val config = cfg
        val grid = RecyclerView(this).apply {
            layoutManager = manager
            setPadding(theme.gutter, gap, theme.gutter, gap)
            clipToPadding = false
            itemAnimator = null
        }
        class Holder(val tile: LinearLayout, val art: ImageView, val title: TextView, val note: TextView) :
            RecyclerView.ViewHolder(tile)
        grid.adapter = object : RecyclerView.Adapter<Holder>() {
            override fun getItemCount() = tiles.size

            override fun onCreateViewHolder(parent: android.view.ViewGroup, type: Int): Holder {
                val tile = LinearLayout(this@ImmichGalleryActivity).apply {
                    orientation = LinearLayout.VERTICAL
                    background = Screens.rowFill(app)
                    clipToOutline = true
                    isFocusable = true
                    layoutParams = RecyclerView.LayoutParams(-1, -2).apply {
                        setMargins(gap / 2, gap / 2, gap / 2, gap / 2)
                    }
                }
                val art = ImageView(this@ImmichGalleryActivity).apply {
                    scaleType = ImageView.ScaleType.CENTER_CROP
                    setBackgroundColor(theme.surface2)
                }
                val cropHeight = ((resources.displayMetrics.widthPixels - 2 * theme.gutter) / columns * 9 / 16)
                tile.addView(art, LinearLayout.LayoutParams(-1, cropHeight))
                val title = Views.text(app, "li", 22f, theme.ink, "", bold = true)
                val note = Views.text(app, "meta", 17f, theme.ink2, "")
                for (label in listOf(title, note)) {
                    label.setPadding(gap / 2, gap / 3, gap / 2, gap / 3)
                    tile.addView(label)
                }
                Focus.attach(tile, tile, app, Screens.listRadius(app), scale = false, elevate = false)
                return Holder(tile, art, title, note)
            }

            override fun onBindViewHolder(holder: Holder, index: Int) {
                val tile = tiles[index]
                holder.title.text = tile.title
                holder.note.text = tile.note
                holder.tile.contentDescription = "${tile.title}, ${tile.note}"
                holder.tile.setOnClickListener { tile.open() }
                val artKey = tile.cover
                holder.art.tag = artKey
                holder.art.setImageDrawable(null)
                if (artKey == null) return
                val width = resources.displayMetrics.widthPixels / columns
                thumbnails.execute {
                    val bitmap = ImmichMedia.bitmap(config, ImmichClient.thumbUrl(config, artKey), width)
                    runOnUiThread {
                        if (!isDestroyed && holder.art.tag == artKey && holder.art.isAttachedToWindow) {
                            holder.art.setImageBitmap(bitmap)
                        }
                    }
                }
            }

            override fun onViewRecycled(holder: Holder) {
                holder.art.tag = null
                holder.art.setImageDrawable(null)
            }
        }
        column.addView(grid, LinearLayout.LayoutParams(-1, 0, 1f))
        grid.scrollToPosition(focused)
        grid.post { manager.findViewByPosition(focused)?.requestFocus() }
    }

    private fun showScreensaver() {
        if (!cfg.screensaverOpen) { finish(); return }
        val column = if (preview) surface("Screensaver preview") else null
        if (column != null) say("Loading the selected source…")
        val config = cfg
        val token = ++revision
        io.execute {
            val answer = screensaverAssets(config)
            onResult(token) {
                assets = answer.value.orEmpty().filter { it.type == "IMAGE" || (config.screensaverVideo && it.isVideo) }
                    .distinctBy { it.id }
                    .let { if (config.screensaverShuffle) it.shuffled() else it.sortedBy { asset -> asset.takenAt } }
                if (assets.isEmpty()) {
                    if (column != null) message(column, answer.message().ifBlank { "There are no items in this source." },
                        "Back", ::back)
                    else finish()
                    return@onResult
                }
                mediaSurface(Page.SLIDES)
                showItem(0)
            }
        }
    }

    private fun screensaverAssets(config: ImmichClient.ImmichConfig): ImmichClient.Reply<List<ImmichClient.Asset>> {
        val videos = config.screensaverVideo
        val count = config.screensaverCap
        if (config.screensaverMode == ImmichSettings.MODE_RANDOM) {
            return ImmichClient.randomAssets(config, emptyList(), videos = videos, count = count)
        }
        if (config.screensaverMode == ImmichSettings.MODE_FAVORITES) {
            return ImmichClient.favoriteAssets(config, videos = videos, limit = count)
        }
        val ids = if (config.screensaverMode == ImmichSettings.MODE_GALLERY) config.galleryAlbumIds else config.screensaverAlbumIds
        val items = ArrayList<ImmichClient.Asset>()
        var failure: ImmichClient.Failure? = null
        for (id in ids) {
            if (items.size >= count) break
            val answer = ImmichClient.albumAssets(config, id, videos = videos, limit = count - items.size)
            failure = failure ?: answer.failure
            items += answer.value.orEmpty()
        }
        return ImmichClient.Reply(items, if (items.isEmpty()) failure else null)
    }

    private fun mediaSurface(mode: Page) {
        page = mode
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // The stage and its control strip take the pack's own backdrop and scrim: a pack that tints
        // its cinema, or lightens the veil over footage, changes here too. Today's values are the
        // fallbacks, so a pack that names nothing sees exactly what it saw before.
        val stage = FrameLayout(this).apply {
            setBackgroundColor(app.theme.colorOr("stageBackdrop", Color.BLACK))
        }
        mediaHost = FrameLayout(this)
        stage.addView(mediaHost, FrameLayout.LayoutParams(-1, -1))
        if (mode == Page.VIEWER) {
            strip = LinearLayout(this).apply {
                gravity = Gravity.CENTER
                orientation = LinearLayout.HORIZONTAL
                setBackgroundColor(app.theme.colorOr("scrim", Color.argb(160, 0, 0, 0)))
                setPadding(app.theme.gutter, app.theme.px(12f), app.theme.gutter, app.theme.px(12f))
            }
            stage.addView(strip, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM))
        }
        setContentView(stage)
    }

    private fun showItem(index: Int) {
        if (assets.isEmpty() || !mayView(this, profile)) { finish(); return }
        session.removeCallbacks(nextSlide)
        releasePlayer()
        position = Math.floorMod(index, assets.size)
        val asset = assets[position]
        val show = page == Page.SLIDES
        val config = cfg
        val token = ++revision
        val host = mediaHost ?: return
        host.removeAllViews()
        val still = ImageView(this).apply { scaleType = ImageView.ScaleType.FIT_CENTER }
        host.addView(still, FrameLayout.LayoutParams(-1, -1))
        if (!show) {
            appliedFocus = position
            viewerActions(asset)
        }
        if (asset.isVideo) {
            playClip(asset, show)
        } else {
            val width = resources.displayMetrics.widthPixels
            thumbnails.execute {
                val bitmap = ImmichMedia.bitmap(config, ImmichClient.thumbUrl(config, asset.id, "preview"), width)
                onResult(token) {
                    if (bitmap != null) {
                        still.setImageBitmap(bitmap)
                        consecutiveFailures = 0
                        if (show) session.postDelayed(nextSlide, 8_000L)
                    } else if (show) {
                        skipUnavailableSlide()
                    } else {
                        host.addView(Views.text(app, "li", 23f, Color.WHITE, "This photo couldn’t load",
                            gravity = Gravity.CENTER), FrameLayout.LayoutParams(-1, -1))
                    }
                }
            }
        }
    }

    private fun viewerActions(asset: ImmichClient.Asset) {
        val bar = strip ?: return
        (bar.layoutParams as FrameLayout.LayoutParams).let { params ->
            // Video playback controls occupy the bottom of the frame.
            params.gravity = if (asset.isVideo) Gravity.TOP else Gravity.BOTTOM
            bar.layoutParams = params
        }
        bar.visibility = View.VISIBLE
        bar.removeAllViews()
        val prev = ThemeButton.primary(app, "Previous") { showItem(position - 1) }
        val next = ThemeButton.primary(app, "Next") { showItem(position + 1) }
        val close = ThemeButton.primary(app, "Back", press = ::back)
        val caption = Views.text(app, "li", 20f, Color.WHITE,
            asset.fileName.ifBlank { if (asset.isVideo) "Video" else "Photo" })
        bar.addView(caption, LinearLayout.LayoutParams(0, -2, 1f))
        for (button in listOf(prev, next, close)) bar.addView(button, LinearLayout.LayoutParams(-2, -2).apply {
            marginStart = app.theme.px(12f)
        })
        close.requestFocus()
    }

    private fun playClip(asset: ImmichClient.Asset, slide: Boolean) {
        val frame = mediaHost ?: return
        val texture = layoutInflater.inflate(R.layout.scenix_tube_player_view, frame, false) as PlayerView
        clipView = texture
        texture.useController = !slide
        if (!slide) {
            texture.isFocusable = true
            // Gallery owns the timer so it starts when playback begins and covers both control bars.
            texture.controllerShowTimeoutMs = 0
            texture.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility ->
                if (clipView === texture) {
                    strip?.visibility = visibility
                    if (visibility == View.GONE) texture.requestFocus()
                    armClipControlsHide()
                }
            })
        }
        frame.addView(texture, FrameLayout.LayoutParams(-1, -1))
        player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(ImmichMedia.factory(cfg)))
            .build().also { active ->
                texture.player = active
                active.volume = if (slide) 0f else 1f
                active.addListener(object : Player.Listener {
                    override fun onIsPlayingChanged(isPlaying: Boolean) {
                        if (!slide && player === active) armClipControlsHide()
                    }
                    override fun onPlaybackStateChanged(state: Int) {
                        if (player !== active || !slide) return
                        if (state == Player.STATE_READY) consecutiveFailures = 0
                        if (state == Player.STATE_ENDED) showItem(position + 1)
                    }
                    override fun onPlayerError(error: PlaybackException) {
                        if (player !== active) return
                        if (slide) skipUnavailableSlide()
                        else {
                            releasePlayer()
                            frame.removeView(texture)
                            viewerActions(asset)
                            val failure = Views.text(app, "li", 23f, Color.WHITE, "This video couldn’t play", gravity = Gravity.CENTER)
                            frame.addView(failure, FrameLayout.LayoutParams(-1, -1))
                        }
                    }
                })
                active.setMediaItem(MediaItem.fromUri(ImmichClient.playbackUrl(cfg, asset.id)))
                active.prepare()
                active.playWhenReady = true
                if (slide) session.postDelayed(nextSlide, 30_000L)
                else texture.showController()
            }
    }

    private fun armClipControlsHide() {
        session.removeCallbacks(hideClipControls)
        if (page == Page.VIEWER && player?.isPlaying == true && strip?.visibility == View.VISIBLE) {
            val delay = app.theme.token("player", "controlsHideMs", 6_000.0).toLong().coerceAtLeast(2_000L)
            session.postDelayed(hideClipControls, delay)
        }
    }

    private fun skipUnavailableSlide() {
        session.removeCallbacks(nextSlide)
        if (++consecutiveFailures < assets.size) session.postDelayed(nextSlide, 750L)
        else if (preview) {
            releaseMedia()
            message(surface("Screensaver preview"), "The selected media could not load.", "Back", ::back)
        }
        else finish()
    }

    private fun onResult(token: Int, update: () -> Unit) {
        runOnUiThread { if (token == revision && !isFinishing && !isDestroyed) update() }
    }

    private fun releasePlayer() {
        session.removeCallbacks(hideClipControls)
        val active = player
        player = null
        val clip = clipView
        clipView = null
        clip?.player = null
        active?.release()
    }

    private fun releaseMedia() {
        session.removeCallbacks(nextSlide)
        releasePlayer()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        mediaHost = null
        strip = null
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (idle || (preview && page == Page.SLIDES && mediaHost != null)) {
            if (event.action == KeyEvent.ACTION_DOWN) finish()
            return true
        }
        if (page == Page.VIEWER && handleViewerKey(event)) return true
        return super.dispatchKeyEvent(event)
    }

    private fun handleViewerKey(event: KeyEvent): Boolean {
        val code = event.keyCode
        val clip = clipView
        val direction = when (code) {
            KeyEvent.KEYCODE_CHANNEL_UP, KeyEvent.KEYCODE_MEDIA_NEXT -> 1
            KeyEvent.KEYCODE_CHANNEL_DOWN, KeyEvent.KEYCODE_MEDIA_PREVIOUS -> -1
            KeyEvent.KEYCODE_DPAD_RIGHT -> if (clip == null) 1 else 0
            KeyEvent.KEYCODE_DPAD_LEFT -> if (clip == null) -1 else 0
            else -> 0
        }
        if (direction != 0) {
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0 && assets.size > 1) {
                showItem(position + direction)
            }
            return true
        }
        if (clip == null || event.action != KeyEvent.ACTION_DOWN) return false
        return when (code) {
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                val hidden = !clip.isControllerFullyVisible
                clip.showController()
                armClipControlsHide()
                if (hidden) {
                    if (code == KeyEvent.KEYCODE_DPAD_LEFT) player?.seekBack() else player?.seekForward()
                    clip.findViewById<View>(MediaUiR.id.exo_progress)?.requestFocus()
                }
                hidden
            }
            KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                val hidden = !clip.isControllerFullyVisible
                clip.showController()
                armClipControlsHide()
                hidden
            }
            else -> false
        }
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (idle || (preview && page == Page.SLIDES && mediaHost != null)) {
            if (event.actionMasked == MotionEvent.ACTION_UP) finish()
            return true
        }
        if (page == Page.VIEWER && event.actionMasked == MotionEvent.ACTION_DOWN) {
            session.removeCallbacks(hideClipControls)
        }
        val handled = super.dispatchTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            armClipControlsHide()
        }
        return handled
    }

    @Deprecated("Android back callback")
    override fun onBackPressed() = back()

    private fun back() {
        ++revision
        when (page) {
            Page.VIEWER -> { releaseMedia(); renderContents() }
            Page.CONTENTS -> if (returnToAlbums) renderAlbums() else finish()
            else -> finish()
        }
    }

    override fun onPause() {
        player?.pause()
        if (idle || preview) finish()
        super.onPause()
    }

    override fun onDestroy() {
        ++revision
        releaseMedia()
        io.shutdownNow()
        thumbnails.shutdownNow()
        super.onDestroy()
    }

    companion object {
        private const val PROFILE = "profile"
        private const val MODE = "mode"
        internal const val IDLE = "idle"
        internal const val PREVIEW = "preview"
        internal const val EXTRA_SHOW_SETTINGS = "show_immich_settings"

        internal fun mayView(context: Context, profile: String): Boolean =
            !TubeProfile.kidsForContent(context, profile) && ImmichSettings.load(context).galleryOpen

        internal fun intent(context: Context, profile: String, mode: String = ""): Intent =
            Intent(context, ImmichGalleryActivity::class.java).putExtra(PROFILE, profile).putExtra(MODE, mode)
    }
}
