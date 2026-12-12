package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.graphics.ColorUtils
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Item
import com.scenix.tv.core.Screens
import com.scenix.tv.core.Views
import com.scenix.tv.core.s
import com.scenix.tv.core.sa
import org.json.JSONArray
import org.json.JSONObject

/**
 * Native title page. The catalogue and the decision about which copy plays still live on the hub;
 * this page draws the record the web detail page reads (cast, advisories, episodes) with native
 * focus and scrolling. Play opens the native [PlayerActivity]; the hub still ranks and hands over
 * the copy, so nothing here parses or chooses a source.
 */
class DetailActivity : Activity() {

    private lateinit var app: AppContext
    private val detailLayout get() = com.scenix.tv.sdk.ThemeDetail.layout(app.theme)
    private val isGlassPack get() = detailLayout.glass

    /**
     * Ink for copy that stands BELOW the backdrop, directly on the pack's wall: a light pack
     * declares `wallInk`/`wallInk2` so its Cast and More-like-this text does not disappear into
     * the wash, while every dark pack falls back to its normal ink.
     */
    private fun wallInk(theme: com.scenix.tv.core.Theme): Int =
        theme.colorOr("wallInk", theme.ink)
    private fun wallInk2(theme: com.scenix.tv.core.Theme, fallback: Int): Int =
        theme.colorOr("wallInk2", fallback)
    private lateinit var profileId: String
    private lateinit var identity: String
    private var expectedTitle = ""
    private var askedFallback = false
    private val preloading = ArrayList<View>()
    private lateinit var body: LinearLayout
    private lateinit var scroll: ScrollView
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }
    private var item: JSONObject? = null

    // The console title page keeps a live clock in its status strip, exactly as the game hub does.
    private val ticker = android.os.Handler(android.os.Looper.getMainLooper())
    private val clockFormat = java.text.SimpleDateFormat("HH:mm", java.util.Locale.getDefault())
    private var clockTick: Runnable? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val sc = application as ScenixApp
        app = sc.ctx
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        identity = intent?.getStringExtra(EXTRA_IDENTITY).orEmpty()
        expectedTitle = intent?.getStringExtra(EXTRA_TITLE).orEmpty()
        if (profileId.isBlank() || identity.isBlank()) {
            finish()
            return
        }
        // A title page is part of the same house as its home: packs with a wall background
        // paint it here too; the legacy flat page colour stays for the rest.
        val ground = Screens.wall(app)
        scroll = ScrollView(this).apply {
            if (ground != null) background = ground else setBackgroundColor(app.theme.bg)
            // A ScrollView is itself a D-pad stop on Android; on a title page that stop is an
            // invisible full-screen ring. The page's controls are the only focus targets.
            isFocusable = false
            descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
        }
        body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, 0, 0, app.theme.px(64f))
        }
        scroll.addView(body, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        setContentView(scroll)
        Motion.enter(app.theme, scroll)
        loading()
        api.meta(identity, profileId) { record, error ->
            if (isFinishing || isDestroyed) return@meta
            // A cold hub sometimes answers with its error shape instead of a title. Painting that
            // leaves a wordless black page; say what happened instead.
            val got = record?.optString("title").orEmpty()
            val mismatch = got.isBlank() ||
                (expectedTitle.isNotBlank() && norm(got) != norm(expectedTitle))
            if (mismatch && expectedTitle.isNotBlank() && !askedFallback) {
                // The hub's shelves and its meta ids drift apart: the tile said "The Office", the
                // id it carried answered "not found" or a different title entirely. The viewer
                // clicked a name, not an id — ask for that name and follow what the hub's own
                // search vouches for.
                askedFallback = true
                api.search(profileId, expectedTitle) { items, _ ->
                    if (isFinishing || isDestroyed) return@search
                    val hit = items?.firstOrNull { norm(it.title) == norm(expectedTitle) }
                    if (hit != null && hit.identity != identity) {
                        identity = hit.identity
                        clearPreloader()
                        loading()
                        api.meta(identity, profileId) { record2, error2 ->
                            if (isFinishing || isDestroyed) return@meta
                            val got2 = record2?.optString("title").orEmpty()
                            if (record2 == null || got2.isBlank()) {
                                unavailable(error2 ?: error)
                            } else {
                                item = record2
                                paint(record2)
                            }
                        }
                    } else if (record != null && !got.isBlank()) {
                        // Search could not vouch for a better id; the record we have still has a
                        // title, so paint it rather than throw the page away.
                        item = record
                        paint(record)
                    } else {
                        unavailable(error)
                    }
                }
                return@meta
            }
            if (record == null || got.isBlank()) {
                unavailable(error)
            } else {
                item = record
                paint(record)
            }
        }
    }

    private fun unavailable(error: String?) {
        clearPreloader()
        body.addView(Views.text(app, "sub", 24f, app.theme.ink2, error ?: "This title is not available", gravity = Gravity.CENTER),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(240f)))
    }

    private fun norm(t: String): String = t.lowercase().replace(Regex("[^a-z0-9]+"), " ").trim()

    /**
     * The preloader blocks pulse forever; a detached view whose animation was never cancelled can
     * keep painting its ghost over the real page long after it was detached. Stop the pulse before
     * the blocks leave the tree.
     */
    private fun clearPreloader() {
        for (v in preloading) v.clearAnimation()
        preloading.clear()
        body.removeAllViews()
    }

    private fun loading() {
        // A word alone reads as a dead page on a TV. The shape of the title page — its hero, its
        // lines, its buttons, the shelf below — pulses in place of the real thing until meta lands.
        val theme = app.theme
        fun pulse(v: View): View {
            v.startAnimation(android.view.animation.AlphaAnimation(0.45f, 1f).apply {
                duration = 900
                repeatCount = android.view.animation.Animation.INFINITE
                repeatMode = android.view.animation.Animation.REVERSE
            })
            return v
        }
        fun block(w: Int, h: Int, radius: Int = theme.radius("card", 6f)): View =
            pulse(View(this).apply { background = Views.rounded(theme.surface2, radius) })
                .also { preloading.add(it); it.layoutParams = LinearLayout.LayoutParams(w, h) }
        body.addView(block(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(560f), 0),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(560f)))
        body.addView(block(theme.px(680.0f), theme.px(46f)),
            LinearLayout.LayoutParams(theme.px(680.0f), theme.px(46f)).apply {
                topMargin = theme.px(26f); leftMargin = theme.gutter
            })
        body.addView(block(theme.px(420.0f), theme.px(22f)),
            LinearLayout.LayoutParams(theme.px(420.0f), theme.px(22f)).apply {
                topMargin = theme.px(14f); leftMargin = theme.gutter
            })
        body.addView(block(theme.px(190.0f), theme.px(56f), theme.radius("button", 6f)),
            LinearLayout.LayoutParams(theme.px(190.0f), theme.px(56f)).apply {
                topMargin = theme.px(24f); leftMargin = theme.gutter
            })
        body.addView(block(theme.px(300.0f), theme.px(26f)),
            LinearLayout.LayoutParams(theme.px(300.0f), theme.px(26f)).apply {
                topMargin = theme.px(34f); leftMargin = theme.gutter
            })
        val rail = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        for (i in 0 until 6) rail.addView(block(theme.px(230.0f), theme.px(330f)),
            LinearLayout.LayoutParams(theme.px(230.0f), theme.px(330f)).apply {
                if (i > 0) marginStart = theme.px(14f)
            })
        body.addView(rail, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(330f)).apply {
            topMargin = theme.px(14f); leftMargin = theme.gutter; rightMargin = theme.gutter
        })
    }

    private fun paint(record: JSONObject) {
        clearPreloader()
        val theme = app.theme
        val title = s(record, "title", "")
        val backdrop = s(record, "backdrop", "").ifBlank { s(record, "poster", "") }
        val poster = s(record, "poster", "")
        val type = s(record, "type", "movie")
        val year = record.optInt("year", 0)
        val maturity = s(record, "maturity", "")
        val duration = record.optLong("durationMs", 0L)
        val match = record.optInt("match", 0)
        val isNew = record.optBoolean("isNew", false)
        val logoUrl = s(record, "logo", "").takeIf { it.isNotBlank() }

        // A console pack does not get its hero page restyled — it gets the game page itself:
        // art pushed to the right behind a left-to-right wash, an eyebrow and a giant title on
        // calm surface, fact columns beneath, and the PLAY STATUS plate anchored bottom-right.
        val layout = detailLayout
        if (layout.console) {
            paintConsole(record)
            return
        }

        // The Kids stage is a wall page, not a dark cinema sheet. Its reference detail puts the
        // words on the yellow wall at the left and the art as a tall panel at the right — the
        // backdrop layout painted dark meta text over a bright poster and was unreadable.
        val kids = layout.kids
        val split = layout.split
        val hasArt = backdrop.isNotBlank()
        // A wall pack with a BACKDROP hero (Clean, Glass) prints its copy over dark art while its
        // normal ink is tuned for the light wall; the hero therefore takes the wall's light ink.
        // The Kids split keeps its dark ink because its words stand on the yellow wall, not on art.
        val copyOnArt = !split && Screens.wall(app) != null
        val artTint = ColorUtils.blendARGB(Color.BLACK, theme.colorOr("heroScrim", theme.bg), 0.26f)
        val artShade = ColorUtils.setAlphaComponent(artTint, 232)
        val brightestShade = ColorUtils.compositeColors(artShade, Color.WHITE)
        fun readableInk(preferred: Int): Int {
            if (kids || !hasArt) return preferred
            val opaque = ColorUtils.compositeColors(preferred, brightestShade)
            if (ColorUtils.calculateContrast(opaque, brightestShade) >= 4.5) return opaque
            val lifted = ColorUtils.blendARGB(opaque, Color.WHITE, 0.6f)
            return if (ColorUtils.calculateContrast(lifted, brightestShade) >= 4.5) lifted else Color.WHITE
        }
        val heroInk = readableInk(if (copyOnArt) theme.color("inkOnWall", "#FFFFFF") else theme.ink)
        val heroInk2 = readableInk(if (copyOnArt)
            theme.color("inkOnWallMuted", "rgba(255,255,255,0.82)") else theme.ink2)
        val heroInk3 = readableInk(if (copyOnArt)
            theme.color("inkOnWallMuted", "rgba(255,255,255,0.72)") else theme.ink3)
        // Apple/PS5 heroes were forced to 600 px while their packs ask for 720/780; the reaction
        // row (the last thing in the words column) was clipped off those two themes. Use the pack's
        // own hero height with a 600 px floor, and give the Kids split room for the same row.
        val heroHeight = when {
            kids -> app.theme.heroHeightPx + theme.px(64f)
            split -> app.theme.heroHeightPx
            else -> maxOf(theme.px(600f), app.theme.heroHeightPx)
        }
        val hero = FrameLayout(this).apply {
            setBackgroundColor(if (kids) Color.TRANSPARENT else theme.surface2)
        }
        body.addView(hero, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, heroHeight))
        val art = ImageView(this).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
        val artW = if (kids) (resources.displayMetrics.widthPixels * 0.58f).toInt()
            else ViewGroup.LayoutParams.MATCH_PARENT
        hero.addView(art, FrameLayout.LayoutParams(artW, ViewGroup.LayoutParams.MATCH_PARENT).apply {
            if (kids) gravity = Gravity.END
        })
        BrowseImages.load(art, backdrop.ifBlank { poster }, theme.px(1300f))
        var firstFact: View? = null
        // Protect the title column and the full-width facts independently. The second fade starts
        // above the actual fact row, so a wrapped title or absent metadata cannot expose small copy.
        if (!kids && hasArt) hero.addView(object : View(this) {
            private val paint = Paint()
            private val clearShade = ColorUtils.setAlphaComponent(artShade, 0)
            private lateinit var titleShade: LinearGradient
            private var factShade: LinearGradient? = null
            private var shadedFrom = -1

            override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
                val titleEnd = (theme.gutter + theme.px(if (split) 1440f else 1100f))
                    .toFloat().coerceAtMost(w * 0.88f)
                titleShade = LinearGradient(titleEnd, 0f, w.toFloat().coerceAtLeast(titleEnd + 1), 0f,
                    artShade, clearShade, Shader.TileMode.CLAMP)
                shadedFrom = -1
            }

            override fun onDraw(canvas: Canvas) {
                val top = (firstFact?.top ?: (height * 0.62f).toInt()).coerceAtLeast(1)
                if (top != shadedFrom) {
                    factShade = LinearGradient(0f, (top - theme.px(130f)).coerceAtLeast(0).toFloat(),
                        0f, top.toFloat(), clearShade, artShade, Shader.TileMode.CLAMP)
                    shadedFrom = top
                }
                paint.shader = titleShade
                canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
                paint.shader = factShade
                canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
            }
        }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        if (!kids && Screens.wall(app) != null) {
            // The hero plate's bottom edge is still a hard rectangle where the art ends and the
            // wall begins. A short band fading to the wall's own colour at that height dissolves
            // the seam — the same trick the home hero uses where its plates meet the wall.
            val wa = theme.color("wallA", "#8FA5B8"); val wb = theme.color("wallB", "#54687C")
            val t = 0.8f
            val melt = Color.argb(255,
                (android.graphics.Color.red(wa) * (1 - t) + android.graphics.Color.red(wb) * t).toInt(),
                (android.graphics.Color.green(wa) * (1 - t) + android.graphics.Color.green(wb) * t).toInt(),
                (android.graphics.Color.blue(wa) * (1 - t) + android.graphics.Color.blue(wb) * t).toInt())
            hero.addView(View(this).apply {
                background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                    intArrayOf(Color.TRANSPARENT, melt))
            }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(140f)).apply {
                gravity = Gravity.BOTTOM
            })
        }

        val back = Views.text(app, "li", 28f, heroInk, "‹", bold = true, gravity = Gravity.CENTER)
        back.setPadding(theme.px(16f), theme.px(6f), theme.px(16f), theme.px(6f))
        if (!kids && hasArt) back.background = Views.rounded(artShade, theme.radius("button", 6f))
        back.contentDescription = "Back"
        back.isFocusable = true
        back.isClickable = true
        back.setOnClickListener { finish() }
        Focus.attach(back, back, app, theme.radius("button", 6f), scale = false, elevate = false)
        hero.addView(back, FrameLayout.LayoutParams(theme.px(64f), theme.px(54f)).apply {
            leftMargin = theme.px(32f); topMargin = theme.px(24f)
        })

        // An editorial pack puts the poster beside the words instead of hiding it behind the backdrop.
        if (split && !kids) {
            val posterView = ImageView(this).apply {
                scaleType = ImageView.ScaleType.CENTER_CROP
                setBackgroundColor(theme.surface2)
            }
            hero.addView(posterView, FrameLayout.LayoutParams(theme.px(300f), theme.px(450f)).apply {
                gravity = Gravity.START or Gravity.CENTER_VERTICAL
                leftMargin = theme.gutter
            })
            BrowseImages.load(posterView, poster.ifBlank { backdrop }, theme.px(420f))
        }
        val words = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = if (split) Gravity.CENTER_VERTICAL or Gravity.START else Gravity.BOTTOM or Gravity.START
            val right = when {
                kids -> (resources.displayMetrics.widthPixels * 0.58f).toInt() + theme.gutter
                split -> theme.px(340f) + theme.gutter
                else -> theme.gutter
            }
            setPadding(
                if (kids) theme.gutter else if (split) theme.gutter + theme.px(340f) else theme.gutter,
                theme.px(40f), right, theme.px(36f)
            )
        }
        // A long YouTube or file title must not fill the hero a line at a time. The web caps the
        // column at 1100 px; the same cap plus a smaller size for long names keeps the meta line and
        // Play where the eye expects them.
        val heading = Views.text(app, "h1", 54f, heroInk, title, bold = true, maxLines = 3)
        heading.setTextSize(
            android.util.TypedValue.COMPLEX_UNIT_PX,
            if (kids) theme.px(76f).toFloat()
            else if (title.length > 42) theme.px(70f).toFloat() else theme.px(104f).toFloat(),
        )
        val logo = ImageView(this).apply {
            scaleType = ImageView.ScaleType.FIT_START
            visibility = View.GONE
        }
        words.addView(logo, LinearLayout.LayoutParams(theme.px(560f), theme.px(130f)).apply {
            bottomMargin = theme.px(8f)
        })
        // Fill the padded words column; a fixed 1100 px child ran under the right-hand art panel
        // and clipped the title ("Other Momm…") on the Kids split.
        words.addView(heading, LinearLayout.LayoutParams(
            if (kids) ViewGroup.LayoutParams.MATCH_PARENT else theme.px(1100f),
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        // The Kids reference prints the title in the pack's own type, not an art logotype.
        if (logoUrl != null && !kids) {
            logo.visibility = View.VISIBLE
            BrowseImages.load(logo, logoUrl, theme.px(560f)) { ok ->
                logo.visibility = if (ok) View.VISIBLE else View.GONE
                heading.visibility = if (ok) View.GONE else View.VISIBLE
            }
        }
        val meta = ArrayList<String>()
        if (match > 0) meta.add("$match% match")
        if (isNew) meta.add("New")
        if (year > 0) meta.add(year.toString())
        if (maturity.isNotBlank() && !maturity.equals("null", true)) meta.add(maturity)
        if (duration > 0) meta.add(runtime(duration))
        val ratingVal = record.optDouble("rating", 0.0)
        if (ratingVal > 0) meta.add("%.1f ★".format(ratingVal))
        val director = s(record, "director", "").trim()
        if (director.isNotBlank() && !director.equals("null", true)) meta.add("Dir: $director")
        val tagline = s(record, "tagline", "").trim()
        if (tagline.isNotBlank() && !tagline.equals("null", true)) meta.add(tagline)
        val genres = record.optJSONArray("genres")
        if (genres != null) {
            val names = (0 until minOf(genres.length(), 3))
                .map { sa(genres, it, "") }
                .filter { it.isNotBlank() && !it.equals("null", true) }
            if (names.isNotEmpty()) meta.add(names.joinToString(", "))
        }
        if (meta.isNotEmpty()) {
            val facts = Views.text(app, "sub", 22f, heroInk2, meta.joinToString(" · "), maxLines = 2)
            firstFact = facts
            words.addView(facts,
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = theme.px(12f)
                })
        }
        val advisories = record.optJSONArray("advisories")
        if (advisories != null && advisories.length() > 0) {
            val text = (0 until advisories.length())
                .map { sa(advisories, it, "") }
                .filter { it.isNotBlank() && !it.equals("null", true) }
                .joinToString(" · ")
            val guidance = Views.text(app, "sub", 19f, heroInk3, text, maxLines = 2)
            if (firstFact == null) firstFact = guidance
            words.addView(guidance,
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = theme.px(8f)
                })
        }
        val overview = s(record, "overview", "")
        if (overview.isNotBlank() && !overview.equals("null", true)) {
            val synopsis = Views.text(app, "sub", 21f, heroInk2, overview, maxLines = 4)
            if (firstFact == null) firstFact = synopsis
            words.addView(synopsis,
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = theme.px(18f)
                })
        }
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val titleActions = mutableMapOf<String, Pair<View, LinearLayout.LayoutParams>>()
        val progress = record.optJSONObject("progress")
        val progressEpisode = progress?.optJSONObject("episode")
        val resumeSeason = progressEpisode?.optInt("season", 0) ?: 0
        val resumeEpisode = progressEpisode?.optInt("episode", 0) ?: 0
        val episodes = record.optJSONArray("episodes")
        val first = if (episodes != null && episodes.length() > 0) episodes.optJSONObject(0) else null
        val playSeason = if (resumeSeason > 0) resumeSeason else first?.optInt("season", 0) ?: 0
        val playEpisode = if (resumeEpisode > 0) resumeEpisode else first?.optInt("episode", 0) ?: 0
        val posMs = progress?.optLong("positionMs", 0L) ?: 0L
        val playText = if (posMs > 0L) "Resume" else "Play"
        val play = com.scenix.tv.sdk.ThemeButton.primary(app, playText, glass = layout.glass) {
            startPlay(playSeason, playEpisode)
        }
        titleActions["play"] = play to LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        // A title already started gets the honest second choice: Resume keeps the playhead, Start
        // over rewinds the hub's record and opens at zero. Visible, not buried under a long-press —
        // "watch from the beginning" is what people ask for mid-film.
        // The Kids reference has Resume and My List only; a third action crowds the narrow wall
        // column and clipped My List off the edge.
        if (posMs > 0L && !kids) {
            val restart = Views.text(app, "button", 23f, theme.ink, "↺ Start over", bold = true, gravity = Gravity.CENTER)
            restart.setPadding(theme.px(28f), theme.px(16f), theme.px(28f), theme.px(16f))
            restart.background = Views.rounded(theme.surface, theme.radius("button", 6f), theme.px(1f), theme.line)
            restart.isFocusable = true
            restart.isClickable = true
            restart.setOnClickListener {
                // Rewind the hub FIRST, then play: a record that still says 40:00 while the viewer
                // watches from 0:00 is the lie the next Continue tile would print.
                api.resetProgress(profileId, identity) { }
                progress?.put("positionMs", 0L)
                progress?.put("watchedMs", 0L)
                progress?.remove("dismissedAt")
                play.text = "Play"
                actions.removeView(restart)
                startPlay(playSeason, playEpisode, fromStart = true)
            }
            Focus.attach(restart, restart, app, theme.radius("button", 6f), scale = false, elevate = false)
            titleActions["restart"] = restart to LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                marginStart = theme.px(16f)
            }
        }
        // My List lives on the hub (data/list.json), so the living room's shelf IS the bedroom's
        // and the browser's. The hub already stamped this title's truth into record.inList; the
        // TV's prefs keep a copy for the moment the hub is briefly away. OK toggles in place.
        var onList = if (record.has("inList")) record.optBoolean("inList")
        else app.prefs.myList(profileId).contains(identity)
        val listBtn = Views.text(app, "button", 23f, theme.ink,
            if (onList) "✓ In My List" else "+ My List", bold = true, gravity = Gravity.CENTER)
        listBtn.setPadding(theme.px(28f), theme.px(16f), theme.px(28f), theme.px(16f))
        listBtn.background = Views.rounded(theme.surface, theme.radius("button", 6f), theme.px(1f), theme.line)
        listBtn.isFocusable = true
        listBtn.isClickable = true
        listBtn.setOnClickListener {
            // Optimistic: the button flips this frame. The POST confirms; a failed POST flips back.
            onList = !onList
            listBtn.text = if (onList) "✓ In My List" else "+ My List"
            val ids = app.prefs.myList(profileId)
            if (onList) { if (!ids.contains(identity)) ids.add(identity) } else ids.remove(identity)
            app.prefs.setMyList(profileId, ids)
            api.setMyList(profileId, identity, onList) { confirmed ->
                if (confirmed != onList) {
                    onList = confirmed
                    runOnUiThread { listBtn.text = if (onList) "✓ In My List" else "+ My List" }
                    val back = app.prefs.myList(profileId)
                    if (onList) { if (!back.contains(identity)) back.add(identity) } else back.remove(identity)
                    app.prefs.setMyList(profileId, back)
                }
            }
        }
        Focus.attach(listBtn, listBtn, app, theme.radius("button", 6f), scale = false, elevate = false)
        titleActions["list"] = listBtn to LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            marginStart = theme.px(16f)
        }
        for (action in com.scenix.tv.sdk.ThemeDetail.primaryActions) {
            titleActions[action]?.let { (view, params) -> actions.addView(view, params) }
        }
        words.addView(actions, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = theme.px(24f)
        })

        // The second band is the title's opinion of itself: trailer, seen, like, love, dislike,
        // share. Reactions live on the hub beside progress and My List (see hub/core/taste.js), so
        // the mood board on Home is informed by what this person actually pressed here.
        var reaction = record.optString("reaction").takeIf { it == "like" || it == "love" || it == "dislike" }
        var seen = record.optBoolean("seen", false)
        val social = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val pillRadius = theme.radius("button", 6f)
        fun socialChip(label: String, click: () -> Unit): TextView {
            // The one labelled control: a trailer is a destination with a name, not a state toggle.
            val b = Views.text(app, "button", 18f, theme.ink, label, bold = true, gravity = Gravity.CENTER)
            b.setPadding(theme.px(18f), theme.px(10f), theme.px(18f), theme.px(10f))
            b.background = Views.rounded(theme.surface, pillRadius, theme.px(1f), theme.line)
            b.isFocusable = true
            b.isClickable = true
            b.setOnClickListener { click() }
            Focus.attach(b, b, app, pillRadius, scale = false, elevate = false)
            return b
        }
        val reactionPills = LinkedHashMap<String, View>()
        val reactionIcons = LinkedHashMap<String, ImageView>()
        fun isTruthyTag(tag: String): Boolean = when (tag) {
            "like", "love", "dislike" -> reaction == tag
            "seen" -> seen
            else -> false
        }
        fun socialIcon(tag: String, iconRes: Int, desc: String, click: () -> Unit): View {
            val pill = FrameLayout(this).apply {
                this.tag = tag
                isFocusable = true
                isClickable = true
                contentDescription = desc
                background = Views.rounded(theme.surface, pillRadius, theme.px(1f), theme.line)
            }
            val icon = ImageView(this).apply {
                setImageResource(iconRes)
                setColorFilter(theme.ink)
                scaleType = ImageView.ScaleType.CENTER_INSIDE
            }
            pill.addView(icon, FrameLayout.LayoutParams(theme.px(24f), theme.px(24f)).apply {
                gravity = Gravity.CENTER
            })
            Focus.attach(pill, pill, app, pillRadius, scale = false, elevate = false,
                onClick = click,
                onFocus = { focused ->
                    val active = isTruthyTag(tag)
                    pill.background = if (focused || active) Views.rounded(Color.WHITE, pillRadius)
                        else Views.rounded(theme.surface, pillRadius, theme.px(1f), theme.line)
                    icon.setColorFilter(if (focused || active) Color.rgb(10, 15, 20) else theme.ink)
                })
            reactionPills[tag] = pill
            reactionIcons[tag] = icon
            return pill
        }
        fun repaintReactions() {
            for ((tag, pill) in reactionPills) {
                val icon = reactionIcons[tag] ?: continue
                val active = isTruthyTag(tag)
                val focused = pill.isFocused
                pill.background = if (focused || active) Views.rounded(Color.WHITE, pillRadius)
                    else Views.rounded(theme.surface, pillRadius, theme.px(1f), theme.line)
                icon.setColorFilter(if (focused || active) Color.rgb(10, 15, 20) else theme.ink)
            }
        }
        fun setReaction(next: String) {
            reaction = if (reaction == next) null else next
            repaintReactions()
            api.react(profileId, identity, reaction ?: "none") { confirmed ->
                val value = confirmed
                if ((value ?: "none") != (reaction ?: "none")) {
                    runOnUiThread { reaction = value; repaintReactions() }
                }
            }
        }
        val trailerBtn = socialChip("▶ Trailer") {
            api.trailer(identity) { url, error ->
                runOnUiThread {
                    if (url.isNullOrBlank()) {
                        android.widget.Toast.makeText(this, error ?: "No trailer for this title",
                            android.widget.Toast.LENGTH_SHORT).show()
                    } else {
                        startActivity(
                            Intent(this, TrailerActivity::class.java)
                                .putExtra(TrailerActivity.EXTRA_URL, url)
                                .putExtra(TrailerActivity.EXTRA_TITLE, s(record, "title", ""))
                        )
                    }
                }
            }
        }
        trailerBtn.tag = "trailer"
        social.addView(trailerBtn)
        val seenBtn = socialIcon("seen", R.drawable.ic_action_eye, "Mark as seen") {
            seen = !seen
            repaintReactions()
            api.setSeen(profileId, identity, seen) { confirmed ->
                if (confirmed != seen) runOnUiThread { seen = confirmed; repaintReactions() }
            }
        }
        social.addView(seenBtn, LinearLayout.LayoutParams(theme.px(58f), theme.px(44f)).apply {
            marginStart = theme.px(10f)
        })
        val actionIcons = listOf(
            Triple("like", R.drawable.ic_action_like, "Like"),
            Triple("love", R.drawable.ic_action_love, "Love"),
            Triple("dislike", R.drawable.ic_action_dislike, "Dislike"),
        )
        for ((tag, icon, desc) in actionIcons) {
            val v = socialIcon(tag, icon, desc) { setReaction(tag) }
            social.addView(v, LinearLayout.LayoutParams(theme.px(58f), theme.px(44f)).apply {
                marginStart = theme.px(10f)
            })
        }
        // Share is a phone/tablet/web affordance: a television has no share sheet worth opening,
        // and the owner asked for icons only. It stays out of this build.
        val socialScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            isFocusable = false
            isFocusableInTouchMode = false
            clipToPadding = false
            addView(social)
        }
        // Trailer, seen, like, love and dislike are standard on every pack — they feed the same
        // hub taste record and mood board. The row lives just under the hero, outside the fixed
        // hero height, so no pack can clip it when its title/logo/overview is tall.
        repaintReactions()
        hero.addView(words, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.gutter, theme.px(12f), theme.gutter, 0)
        }
        body.addView(content, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        content.addView(socialScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(6f); bottomMargin = theme.px(10f) })
        contentSlot = content

        val cast = record.optJSONArray("cast")
        if (cast != null && cast.length() > 0) castRow(content, cast, theme)

        if (episodes != null && episodes.length() > 0) {
            // A returning viewer should reopen at the season that owns their playhead, not be
            // dropped at season one and forced to rediscover where they were.
            episodeList(content, episodes, theme, resumeSeason)
        }
        relatedRow(record, theme)
        scroll.postDelayed({ play.requestFocus() }, 150L)
    }

    // ---- the console title page ---------------------------------------------------------------
    // The game hub IS this pack's detail screen; a film gets the same stage, the same wash, the
    // same hairline, the same fact columns and the same bottom-right plate — only the facts and
    // the action words change.

    private fun paintConsole(record: JSONObject) {
        val theme = app.theme
        val c = com.scenix.tv.core.Console
        val title = s(record, "title", "")
        val backdrop = s(record, "backdrop", "").ifBlank { s(record, "poster", "") }
        val poster = s(record, "poster", "")
        val type = s(record, "type", "movie")
        val series = type == "series"
        val year = record.optInt("year", 0)
        val maturity = s(record, "maturity", "")
        val duration = record.optLong("durationMs", 0L)
        val match = record.optInt("match", 0)
        val overview = s(record, "overview", "")
        val episodes = record.optJSONArray("episodes")
        val progress = record.optJSONObject("progress")
        val posMs = progress?.optLong("positionMs", 0L) ?: 0L
        val progressEpisode = progress?.optJSONObject("episode")
        val resumeSeason = progressEpisode?.optInt("season", 0) ?: 0
        val resumeEpisode = progressEpisode?.optInt("episode", 0) ?: 0
        val first = if (episodes != null && episodes.length() > 0) episodes.optJSONObject(0) else null
        val playSeason = if (resumeSeason > 0) resumeSeason else first?.optInt("season", 0) ?: 0
        val playEpisode = if (resumeEpisode > 0) resumeEpisode else first?.optInt("episode", 0) ?: 0

        fun full() = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        val root = FrameLayout(this).apply { setBackgroundColor(c.stage) }
        val stage = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(c.surface)
        }
        root.addView(stage, full())
        BrowseImages.load(stage, backdrop.ifBlank { poster }, theme.px(1600f))
        // The exact four-stop wash of the game page: dense through the reading column, almost
        // clear by the right edge where the key art stays alive.
        root.addView(View(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,
                intArrayOf(
                    Color.argb(236, 6, 8, 12), Color.argb(210, 6, 8, 12),
                    Color.argb(120, 6, 8, 12), Color.argb(10, 6, 8, 12),
                ),
            )
        }, full())
        root.addView(View(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.BOTTOM_TOP,
                intArrayOf(Color.argb(200, 4, 6, 10), Color.TRANSPARENT),
            )
        }, full())
        // The console splits the screen at the hairline. At the TV's 1.5 zoom the raw console
        // metrics run past that split (the plate ate the fourth fact column and the overview),
        // so both sides are capped to their own half first: facts stop before the divider, the
        // plate lives to the right of it.
        val screenW = resources.displayMetrics.widthPixels
        val dividerX = (screenW * 0.58f).toInt()
        val colW = dividerX - theme.gutter - theme.px(36f)
        val railW = minOf(theme.px(560f), screenW - dividerX - theme.gutter)
        val edge = View(this).apply { setBackgroundColor(Color.argb(46, 255, 255, 255)) }
        root.addView(edge, FrameLayout.LayoutParams(theme.px(1f), ViewGroup.LayoutParams.MATCH_PARENT).apply {
            gravity = Gravity.TOP or Gravity.START
            leftMargin = dividerX
        })

        // Status strip: clock, connection, and the zone this title belongs to.
        val strip = FrameLayout(this)
        val stripLeft = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val clock = Views.text(app, "meta", 18f, c.ink, clockFormat.format(java.util.Date()), bold = true)
        stripLeft.addView(clock)
        clockTick = object : Runnable {
            override fun run() {
                clock.text = clockFormat.format(java.util.Date())
                ticker.postDelayed(this, 30_000L)
            }
        }
        ticker.postDelayed(clockTick!!, 30_000L)
        stripLeft.addView(ImageView(this).apply {
            setImageResource(R.drawable.ic_wifi)
            setColorFilter(c.ink, android.graphics.PorterDuff.Mode.SRC_IN)
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "Connected"
        }, LinearLayout.LayoutParams(theme.px(28f), theme.px(28f)).apply { marginStart = theme.px(12f) })
        stripLeft.addView(Views.text(app, "meta", 13f, c.ink3, if (series) "SERIES" else "MOVIE", bold = true).apply {
            letterSpacing = 0.22f
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { marginStart = theme.px(16f) })
        strip.addView(stripLeft, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT,
        ).apply { gravity = Gravity.START or Gravity.CENTER_VERTICAL })
        root.addView(strip, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(72f),
        ).apply {
            gravity = Gravity.TOP
            leftMargin = theme.gutter
            rightMargin = theme.gutter
            topMargin = theme.px(20f)
        })

        root.addView(Views.text(app, "meta", 12f, c.ink3, if (series) "SCENIX SERIES" else "SCENIX MOVIE", bold = true).apply {
            letterSpacing = 0.30f
        }, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            leftMargin = theme.gutter
            topMargin = theme.px(212f)
        })

        val headline = Views.text(app, "display", 62f, c.ink, title, bold = true, maxLines = 2)
        root.addView(headline, FrameLayout.LayoutParams(
            minOf(theme.px(1040f), colW), ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            leftMargin = theme.gutter
            topMargin = theme.px(240f)
        })

        // Facts where the game page prints PLAYED FOR / SESSIONS / CONTROLLER / ENGINE: the same
        // capped labels and big values, filled with what a title actually offers a viewer.
        fun consoleStat(label: String, value: String): View {
            val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            col.addView(Views.text(app, "meta", 11f, c.ink3, label, bold = true).apply {
                letterSpacing = 0.12f
            })
            col.addView(Views.text(app, "li", 30f, c.ink, value, bold = true).apply {
                setPadding(0, theme.px(6f), 0, 0)
            })
            col.layoutParams = LinearLayout.LayoutParams(minOf(theme.px(236f), colW / 4), ViewGroup.LayoutParams.WRAP_CONTENT)
            return col
        }
        var seasonCount = 0
        var episodeCount = 0
        if (episodes != null) {
            episodeCount = episodes.length()
            val seenSeasons = HashSet<Int>()
            for (i in 0 until episodes.length()) {
                val n = episodes.optJSONObject(i)?.optInt("season", 0) ?: 0
                if (n > 0) seenSeasons.add(n)
            }
            seasonCount = seenSeasons.size
        }
        val factsBlock = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val facts = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.TOP
        }
        facts.addView(consoleStat("MATCH", if (match > 0) "$match%" else "—"))
        if (series) {
            facts.addView(consoleStat("SEASONS", if (seasonCount > 0) seasonCount.toString() else "—"))
            facts.addView(consoleStat("EPISODES", if (episodeCount > 0) episodeCount.toString() else "—"))
            facts.addView(consoleStat("RATED", maturity.ifBlank { "—" }))
        } else {
            facts.addView(consoleStat("RELEASED", if (year > 0) year.toString() else "—"))
            facts.addView(consoleStat("RATED", maturity.ifBlank { "—" }))
            facts.addView(consoleStat("LENGTH", if (duration > 0) runtime(duration) else "—"))
        }
        factsBlock.addView(facts, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        val advisories = record.optJSONArray("advisories")
        val adviceText = if (advisories != null && advisories.length() > 0)
            (0 until advisories.length()).map { sa(advisories, it, "") }
                .filter { it.isNotBlank() && !it.equals("null", true) }
                .joinToString(" · ") else ""
        if (adviceText.isNotBlank()) {
            factsBlock.addView(Views.text(app, "meta", 12f, c.ink3, adviceText.uppercase(), bold = true).apply {
                letterSpacing = 0.14f
            }, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = theme.px(40f) })
        }
        if (overview.isNotBlank() && !overview.equals("null", true)) {
            factsBlock.addView(Views.text(app, "sub", 19f, c.ink2, overview, maxLines = 4),
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = theme.px(if (adviceText.isNotBlank()) 24f else 40f)
                })
        }
        root.addView(factsBlock, FrameLayout.LayoutParams(
            colW, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            leftMargin = theme.gutter
            topMargin = theme.px(360f)
        })

        // The plate: same bottom-right anchor, caption rule and outlined boxes as START THE GAME.
        fun consolePlate(focused: Boolean) = Views.rounded(
            if (focused) Color.argb(28, 255, 255, 255) else Color.TRANSPARENT,
            theme.px(2f),
            theme.px(2f),
            if (focused) Color.WHITE else c.lineStrong,
        )
        // Every plate on this page, so the page below can be handed focus from any of them.
        val plateBoxes = ArrayList<View>()
        fun actionBox(label: String, click: () -> Unit): TextView {
            val box = Views.text(app, "li", 19f, c.ink, label, bold = true, gravity = Gravity.CENTER_VERTICAL).apply {
                letterSpacing = 0.06f
                isFocusable = true
                isClickable = true
                contentDescription = label
                setPadding(theme.px(28f), 0, theme.px(24f), 0)
                background = consolePlate(false)
                setOnClickListener { click() }
                setOnFocusChangeListener { v, focused -> v.background = consolePlate(focused) }
            }
            plateBoxes.add(box)
            return box
        }
        val rail = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.END
        }
        val progressHead = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        progressHead.addView(Views.text(app, "meta", 11f, c.ink2, "PLAY STATUS", bold = true).apply {
            letterSpacing = 0.16f
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        progressHead.addView(Views.text(app, "meta", 12f, c.ink, if (posMs > 0L) runtime(posMs) else "READY", bold = true).apply {
            letterSpacing = 0.12f
        })
        rail.addView(progressHead, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        rail.addView(View(this).apply {
            background = Views.rounded(c.ink, theme.px(2f))
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(5f),
        ).apply { topMargin = theme.px(9f) })

        val playBox = actionBox(if (posMs > 0L) "RESUME" else "PLAY") {
            startPlay(playSeason, playEpisode)
        }
        rail.addView(playBox, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(86f),
        ).apply { topMargin = theme.px(24f) })
        // The play glyph in the box's right shoulder, drawn as its own disc — the hub's exact move.
        val glyph = Views.text(app, "meta", 13f, c.ink, "▶", bold = true, gravity = Gravity.CENTER).apply {
            background = Views.rounded(Color.TRANSPARENT, theme.px(999f), theme.px(2f), c.ink)
        }
        rail.addView(glyph, LinearLayout.LayoutParams(theme.px(36f), theme.px(36f)).apply {
            gravity = Gravity.END
            topMargin = -theme.px(61f)
            rightMargin = theme.px(24f)
        })

        if (posMs > 0L) {
            rail.addView(actionBox("START OVER") {
                api.resetProgress(profileId, identity) { }
                progress?.put("positionMs", 0L)
                progress?.put("watchedMs", 0L)
                startPlay(playSeason, playEpisode, fromStart = true)
            }, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, theme.px(72f),
            ).apply { topMargin = theme.px(14f) })
        }
        var onList = if (record.has("inList")) record.optBoolean("inList")
        else app.prefs.myList(profileId).contains(identity)
        val listBox = actionBox(if (onList) "✓ IN MY LIST" else "+ MY LIST") {}
        listBox.setOnClickListener {
            // Optimistic flip, hub confirms, a refusal flips back — the same contract as the pills.
            onList = !onList
            listBox.text = if (onList) "✓ IN MY LIST" else "+ MY LIST"
            val ids = app.prefs.myList(profileId)
            if (onList) { if (!ids.contains(identity)) ids.add(identity) } else ids.remove(identity)
            app.prefs.setMyList(profileId, ids)
            api.setMyList(profileId, identity, onList) { confirmed ->
                if (confirmed != onList) {
                    onList = confirmed
                    runOnUiThread { listBox.text = if (onList) "✓ IN MY LIST" else "+ MY LIST" }
                    val back = app.prefs.myList(profileId)
                    if (onList) { if (!back.contains(identity)) back.add(identity) } else back.remove(identity)
                    app.prefs.setMyList(profileId, back)
                }
            }
        }
        rail.addView(listBox, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(72f),
        ).apply { topMargin = theme.px(14f) })

        root.addView(rail, FrameLayout.LayoutParams(
            railW, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.END
            rightMargin = theme.gutter
            bottomMargin = theme.px(112f)
        })

        // The console's key legend.
        val legend = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        for ((glyphText, label) in listOf("≡" to "OPTIONS", "⏎" to "SELECT", "←" to "BACK")) {
            val group = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(theme.px(12f), 0, 0, 0)
            }
            group.addView(Views.text(app, "badge", 12f, c.ink2, glyphText, bold = true,
                gravity = Gravity.CENTER).apply {
                background = Views.rounded(Color.TRANSPARENT, theme.px(999f), theme.px(1f), c.line)
            }, LinearLayout.LayoutParams(theme.px(28f), theme.px(28f)))
            group.addView(Views.text(app, "meta", 12f, c.ink3, label, bold = true).apply {
                letterSpacing = 0.14f
            }, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { marginStart = theme.px(8f) })
            legend.addView(group)
        }
        root.addView(legend, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.END
            rightMargin = theme.gutter
            bottomMargin = theme.px(34f)
        })

        // The console stage is exactly one screen tall, and until now it was also the whole page: a
        // Game-theme series header could honestly print "SEASONS 8 · EPISODES 73" while no season
        // strip and no episode existed anywhere beneath it. The stage keeps its one-screen height —
        // the reference composition asks for that — and the picker hangs below it, built by the same
        // episodeList every other pack builds with, wearing this pack's section-head grammar.
        val page = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(root, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, resources.displayMetrics.heightPixels,
        ))
        var enterBand: (() -> Boolean)? = null
        if (episodes != null && episodes.length() > 0) {
            val band = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                clipChildren = false
                clipToPadding = false
                setPadding(theme.gutter, theme.px(46f), theme.gutter, theme.px(40f))
            }
            page.addView(band, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ))
            enterBand = episodeList(band, episodes, theme, resumeSeason,
                head = { row ->
                    row.addView(Views.text(app, "meta", 13f, c.ink2, "EPISODES", bold = true).apply {
                        letterSpacing = 0.16f
                    })
                    row.addView(View(this).apply {
                        setBackgroundColor(Color.argb(46, 255, 255, 255))
                    }, LinearLayout.LayoutParams(0, theme.px(1f), 1f).apply {
                        marginStart = theme.px(24f)
                        marginEnd = theme.px(24f)
                    })
                },
                // Up out of the season strip goes back to the plate it came from, not to whatever
                // the geometric search happens to find above a viewport edge.
                onTabUp = { playBox.requestFocus() == true },
            )
        }
        // These plates draw their own keyline instead of using Focus.attach, so their downward route
        // into the picker is stated here rather than left to a geometric guess across the fold.
        for (box in plateBoxes) box.setOnKeyListener { _, code, event ->
            if (event.action != KeyEvent.ACTION_DOWN || code != KeyEvent.KEYCODE_DPAD_DOWN) false
            else enterBand?.invoke() ?: false
        }
        val stageScroll = ScrollView(this).apply {
            isFocusable = false
            isFocusableInTouchMode = false
            descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
            overScrollMode = View.OVER_SCROLL_NEVER
            addView(page, ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ))
        }
        // The console room's ground belongs to its owner ([com.scenix.tv.core.Console.stage]); printing
        // the same hex here is how a page drifts a shade away from every other console surface.
        val shell = FrameLayout(this).apply { setBackgroundColor(com.scenix.tv.core.Console.stage) }
        shell.addView(stageScroll, full())
        consoleShell = shell
        setContentView(shell)
        Motion.enter(theme, root)
        playBox.post { playBox.requestFocus() }
    }

    private var consoleShell: FrameLayout? = null
    private var titleOptions: View? = null
    private var titleOptionsOpener: View? = null

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode == KeyEvent.KEYCODE_MENU) {
            // The console page's legend reads "≡ OPTIONS" and for three builds ≡ opened Settings
            // instead - a key that promises one door and walks you through another. Shelf Activity
            // already settled that argument for its own "≡ SECTIONS" legend: the key opens what the
            // legend names, and Settings stays as a door inside the panel it opens. Every pack gets
            // the same answer here, because on the packs that paint no legend the actions behind
            // this key are still the title's own - and on Kids, where the page shows only Resume and
            // My List, they had no row at all.
            if (titleOptions != null) closeTitleOptions() else openTitleOptions()
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_BACK && titleOptions != null) {
            closeTitleOptions()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    /**
     * The title's own options, one press from anywhere on its page: Mark as seen, Like, Love,
     * Dislike, Trailer, and Settings as a door inside. On the console stage these actions had no
     * row and no key at all; on the wall packs they exist inline and this is the shortcut. The panel
     * paints itself from the pack's own tokens - surface, line, focus ring - so its copy reads the
     * same way on every theme, and the console pack keeps its two-pixel plate grammar.
     */
    private fun openTitleOptions() {
        val shell = consoleShell ?: window.decorView.findViewById<ViewGroup>(android.R.id.content)
            as? FrameLayout ?: return
        val record = item ?: return
        if (titleOptions != null) return
        val theme = app.theme
        val c = com.scenix.tv.core.Console
        val consolePack = detailLayout.console
        var seen = record.optBoolean("seen", false)
        var reaction = record.optString("reaction")
            .takeIf { it == "like" || it == "love" || it == "dislike" }
        // The console stage labels its plates in caps; every other pack keeps its own voice, so the
        // same row reads "Trailer" on Scene and "TRAILER" on the console page.
        fun word(text: String) =
            if (consolePack) text.uppercase() else text.replaceFirstChar { it.uppercase() }

        // Console plate grammar - the two-pixel keyline the action boxes on that page wear. Every
        // other pack gets its own surface, radius and focus ring from its tokens, so the panel's
        // copy is as readable on a bright wall as on the dark stage.
        fun plate(focused: Boolean, on: Boolean) = if (consolePack) Views.rounded(
            if (focused || on) Color.argb(28, 255, 255, 255) else Color.TRANSPARENT,
            theme.px(2f), theme.px(2f),
            if (focused) Color.WHITE else if (on) c.lineStrong else c.line,
        ) else Views.rounded(
            if (on) theme.surface2 else Color.TRANSPARENT,
            theme.radius("listItem", 6f),
            if (focused) theme.focusRingPx else 0,
            if (focused) theme.focusRingColor else Color.TRANSPARENT,
        )
        val scrim = FrameLayout(this).apply {
            setBackgroundColor(Color.argb(150, 4, 6, 10))
            descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
        }
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = Views.rounded(
                if (consolePack) c.surface else theme.surface,
                if (consolePack) theme.px(2f) else theme.radius("card", 10f),
                theme.px(1f), if (consolePack) c.line else theme.line,
            )
        }
        // Caption rule and hard hairline, lifted from the PLAY STATUS plate above it.
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(20f), theme.px(18f), theme.px(20f), 0)
        }
        head.addView(Views.text(app, "meta", 11f,
            if (consolePack) c.ink2 else theme.ink2, word("options"), bold = true).apply {
            letterSpacing = if (consolePack) 0.16f else 0.10f
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        head.addView(Views.text(app, "meta", 11f,
            if (consolePack) c.ink3 else theme.ink3, s(record, "title", ""), bold = true,
            maxLines = 1, gravity = Gravity.END))
        panel.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        panel.addView(View(this).apply {
            background = Views.rounded(if (consolePack) c.ink else theme.brand, theme.px(2f))
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(4f)).apply {
            topMargin = theme.px(9f)
        })

        val rows = ArrayList<TextView>()
        fun optionRow(label: () -> String, on: () -> Boolean, click: (() -> Unit) -> Unit): TextView {
            lateinit var row: TextView
            val repaint = {
                row.text = label()
                row.contentDescription = label()
                row.background = plate(row.isFocused, on())
            }
            row = Views.text(app, "li", if (consolePack) 18f else 20f,
                if (consolePack) c.ink else theme.ink, label(), bold = true,
                gravity = Gravity.CENTER_VERTICAL).apply {
                letterSpacing = if (consolePack) 0.06f else 0f
                isFocusable = true
                isClickable = true
                contentDescription = label()
                setPadding(theme.px(20f), theme.px(6f), theme.px(20f), theme.px(6f))
                background = plate(false, on())
                setOnFocusChangeListener { _, _ -> repaint() }
                setOnClickListener { click(repaint) }
            }
            rows.add(row)
            panel.addView(row, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, theme.px(64f),
            ).apply { topMargin = theme.px(10f) })
            return row
        }
        fun mark(on: Boolean, text: String) = if (on) "✓ ${word(text)}" else word(text)

        optionRow({ mark(seen, if (seen) "seen" else "mark as seen") }, { seen }) { repaint ->
            // Optimistic mark, hub confirms, a refusal repaints the row - the same contract as the
            // pills on every other pack's title page.
            seen = !seen
            runCatching { record.put("seen", seen) }
            repaint()
            api.setSeen(profileId, identity, seen) { confirmed ->
                if (confirmed != seen) runOnUiThread {
                    seen = confirmed
                    runCatching { record.put("seen", confirmed) }
                    repaint()
                }
            }
        }
        for (tag in listOf("like", "love", "dislike")) {
            optionRow({ mark(reaction == tag, tag) }, { reaction == tag }) { repaint ->
                reaction = if (reaction == tag) null else tag
                api.react(profileId, identity, reaction ?: "none") { confirmed ->
                    runOnUiThread {
                        reaction = confirmed?.takeIf { it != "none" }
                        repaint()
                    }
                }
            }
        }
        optionRow({ word("trailer") }, { false }) {
            api.trailer(identity) { url, error ->
                runOnUiThread {
                    if (url.isNullOrBlank()) {
                        android.widget.Toast.makeText(this, error ?: "No trailer for this title",
                            android.widget.Toast.LENGTH_SHORT).show()
                    } else {
                        startActivity(
                            Intent(this, TrailerActivity::class.java)
                                .putExtra(TrailerActivity.EXTRA_URL, url)
                                .putExtra(TrailerActivity.EXTRA_TITLE, s(record, "title", ""))
                        )
                    }
                }
            }
        }
        optionRow({ word("settings") }, { false }) {
            startActivity(Intent(this, SettingsActivity::class.java)
                .putExtra(SettingsActivity.EXTRA_PROFILE, profileId))
        }
        // The panel owns the D-pad while it is up: every stop routes to its neighbour, so a press
        // cannot walk focus behind the scrim and into the page underneath.
        for ((index, row) in rows.withIndex()) {
            row.setOnKeyListener { _, code, event ->
                if (event.action != KeyEvent.ACTION_DOWN) return@setOnKeyListener false
                when (code) {
                    KeyEvent.KEYCODE_DPAD_UP ->
                        (rows.getOrNull(index - 1)?.requestFocus() == true) || index == 0
                    KeyEvent.KEYCODE_DPAD_DOWN ->
                        (rows.getOrNull(index + 1)?.requestFocus() == true) || index == rows.lastIndex
                    KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> true
                    else -> false
                }
            }
        }
        val panelW = minOf(theme.px(430f), resources.displayMetrics.widthPixels - 2 * theme.gutter)
        scrim.addView(panel, FrameLayout.LayoutParams(
            panelW, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.END or Gravity.CENTER_VERTICAL
            rightMargin = theme.gutter
        })
        titleOptionsOpener = currentFocus
        shell.addView(scrim, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
        ))
        titleOptions = scrim
        scrim.post { rows.firstOrNull()?.requestFocus() }
    }

    private fun closeTitleOptions() {
        val scrim = titleOptions ?: return
        // The scrim comes out of whatever host put it up. consoleShell only exists on the console
        // stage; on every other pack the panel lives in the window's content frame, and removing it
        // from a null shell left the whole panel attached - so BACK closed nothing and the next MENU
        // stacked a second copy behind the first (measured on Scene/p8: twelve rows at identical
        // bounds instead of six).
        (scrim.parent as? ViewGroup)?.removeView(scrim)
        titleOptions = null
        titleOptionsOpener?.requestFocus()
        titleOptionsOpener = null
    }

    override fun onDestroy() {
        clockTick?.let { ticker.removeCallbacks(it) }
        super.onDestroy()
    }

    /**
     * "More like this" — the same honest rule the web page follows: related titles come from this
     * hub's own shelves, matched on the genres and the kind this very record carries. Nothing from
     * some outside taste engine; if the hub holds nothing alike, the row says so.
     */
    private fun relatedRow(record: JSONObject, theme: com.scenix.tv.core.Theme) {
        val type = s(record, "type", "movie")
        if (type != "movie" && type != "series") return
        val genres = ArrayList<String>()
        record.optJSONArray("genres")?.let { arr ->
            for (i in 0 until arr.length()) {
                val g = sa(arr, i, "")
                if (g.isNotBlank()) genres.add(g)
            }
        }
        val rail = androidx.recyclerview.widget.RecyclerView(this).apply {
            layoutManager = androidx.recyclerview.widget.LinearLayoutManager(
                this@DetailActivity, androidx.recyclerview.widget.LinearLayoutManager.HORIZONTAL, false)
            isNestedScrollingEnabled = false
            itemAnimator = null
            clipToPadding = false
            clipChildren = false
            setPadding(0, theme.px(30f), 0, theme.px(30f))
        }
        contentSlot?.addView(
            Views.text(app, "rowTitle", 27f, wallInk(theme), "More like this", bold = true),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(24f); bottomMargin = theme.px(12f)
            })
        contentSlot?.addView(rail,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(390f)))
        api.row(profileId, if (type == "series") "series" else "movies") { _, pool, _ ->
            if (isFinishing || isDestroyed) return@row
            val seen = HashSet<String>()
            seen.add(identity)
            val picks = (pool ?: emptyList()).filter {
                it.identity.isNotBlank() && !seen.contains(it.identity) &&
                    (it.type == type || it.genres.any { g -> genres.contains(g) })
            }.sortedByDescending { it.genres.count { g -> genres.contains(g) } * 100 + it.match }
                .take(14)
            if (picks.isEmpty()) {
                // The empty-state rule again: the heading stays only with an honest line under it,
                // and the placeholder rail collapses so there is no blank band pretending to load.
                rail.visibility = View.GONE
                contentSlot?.addView(Views.text(app, "sub", 20f, wallInk2(theme, theme.ink3),
                    "This hub has not found anything similar yet."),
                    LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
                return@row
            }
            rail.adapter = RelatedAdapter(picks, theme)
        }
    }

    private var contentSlot: LinearLayout? = null

    private inner class RelatedAdapter(
        private val items: List<Item>,
        private val theme: com.scenix.tv.core.Theme,
    ) : androidx.recyclerview.widget.RecyclerView.Adapter<RelatedHolder>() {

        override fun getItemCount(): Int = items.size

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RelatedHolder {
            val cardW = theme.px(230f)
            val artH = theme.px(330f)
            val card = FrameLayout(this@DetailActivity)
            card.layoutParams = androidx.recyclerview.widget.RecyclerView.LayoutParams(
                cardW, artH + theme.px(40f)
            ).apply { marginEnd = theme.px(22f) }
            card.isFocusable = true
            card.isClickable = true
            // The glow sits beneath the artwork, leaving the poster and its caption clean.
            val glowPad = theme.focusGlowInset
            val ringOn = View(this@DetailActivity)
            card.clipChildren = false
            card.addView(ringOn, FrameLayout.LayoutParams(cardW + glowPad * 2, artH + glowPad * 2).apply {
                gravity = Gravity.TOP or Gravity.START
                leftMargin = -glowPad; topMargin = -glowPad
            })
            val art = ImageView(this@DetailActivity).apply {
                scaleType = ImageView.ScaleType.CENTER_CROP
                setBackgroundColor(theme.surface2)
                clipToOutline = true
                outlineProvider = object : android.view.ViewOutlineProvider() {
                    override fun getOutline(v: View, outline: android.graphics.Outline) {
                        outline.setRoundRect(0, 0, v.width, v.height, theme.radius("card", 6f).toFloat())
                    }
                }
            }
            card.addView(art, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, artH))
            val name = Views.text(app, "caption", 17f, theme.ink, "", bold = true, maxLines = 1)
            name.setPadding(theme.px(4f), theme.px(8f), theme.px(4f), 0)
            card.addView(name, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(34f)).apply {
                gravity = Gravity.BOTTOM
            })
            Focus.attach(card, ringOn, app, theme.radius("card", 6f), animateScale = false,
                elevate = false, glowInset = glowPad)
            return RelatedHolder(card, art, name)
        }

        override fun onBindViewHolder(holder: RelatedHolder, position: Int) {
            val item = items[position]
            val card = holder.itemView as FrameLayout
            card.contentDescription = buildString {
                append(item.title)
                if (item.year > 0) append(", ").append(item.year)
                append(", open details")
            }
            BrowseImages.load(holder.art, item.poster ?: item.backdrop, theme.px(230f))
            holder.name.text = item.title
            card.setOnClickListener {
                startActivity(
                    Intent(this@DetailActivity, DetailActivity::class.java)
                        .putExtra(EXTRA_PROFILE, profileId)
                        .putExtra(EXTRA_IDENTITY, item.identity)
                        .putExtra(EXTRA_TITLE, item.title)
                )
            }
        }
    }

    private inner class RelatedHolder(
        view: View,
        val art: ImageView,
        val name: TextView,
    ) : androidx.recyclerview.widget.RecyclerView.ViewHolder(view)

    private fun castRow(parent: LinearLayout, cast: JSONArray, theme: com.scenix.tv.core.Theme) {
        // Empty-state rule for the whole page: a heading never paints above content that has
        // nothing to show. An entry with no name prints nothing, so it does not count as content;
        // if no entry counts, the Cast block simply is not there (Wildwood showed a bare heading).
        val people = ArrayList<JSONObject>()
        for (i in 0 until minOf(cast.length(), 8)) {
            // The hub answers with enriched people ({name, character, profile}) when the face
            // lookup had budget, and bare names when it did not; both are people. A bare name
            // rides the initial disc below.
            val person = when (val entry = cast.opt(i)) {
                is JSONObject -> entry
                is String -> JSONObject().put("name", entry)
                else -> continue
            }
            if (s(person, "name", "").isBlank()) continue
            people.add(person)
        }
        if (people.isEmpty()) return
        parent.addView(Views.text(app, "rowTitle", 27f, wallInk(theme), "Cast", bold = true),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(18f); bottomMargin = theme.px(12f)
            })
        val strip = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        for (person in people) {
            val box = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER_HORIZONTAL
                setPadding(theme.px(8f), 0, theme.px(8f), 0)
            }
            // A face without a photo is still a face: the disc carries the person's initial,
            // which steps aside only when the hub supplied a real portrait.
            val faceSlot = FrameLayout(this)
            faceSlot.addView(Views.text(app, "h3", 34f, wallInk(theme),
                s(person, "name", " ").trim().take(1).uppercase(), bold = true, gravity = Gravity.CENTER).apply {
                background = Views.rounded(theme.surface2, theme.px(999f))
            }, FrameLayout.LayoutParams(theme.px(112f), theme.px(112f)))
            val face = ImageView(this).apply {
                scaleType = ImageView.ScaleType.CENTER_CROP
                clipToOutline = true
                outlineProvider = object : android.view.ViewOutlineProvider() {
                    override fun getOutline(v: View, outline: android.graphics.Outline) {
                        outline.setOval(0, 0, v.width, v.height)
                    }
                }
            }
            faceSlot.addView(face, FrameLayout.LayoutParams(theme.px(112f), theme.px(112f)))
            box.addView(faceSlot, LinearLayout.LayoutParams(theme.px(112f), theme.px(112f)))
            BrowseImages.load(face, s(person, "profile", ""), theme.px(112f)) { ok ->
                if (!isFinishing && !isDestroyed && ok) {
                    (faceSlot.getChildAt(0) as? TextView)?.visibility = View.GONE
                }
            }
            box.addView(Views.text(app, "caption", 18f, wallInk(theme), s(person, "name", ""), maxLines = 1, gravity = Gravity.CENTER),
                LinearLayout.LayoutParams(theme.px(150f), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = theme.px(8f) })
            box.addView(Views.text(app, "meta", 15f, wallInk2(theme, theme.ink3), s(person, "character", ""), maxLines = 1, gravity = Gravity.CENTER),
                LinearLayout.LayoutParams(theme.px(150f), ViewGroup.LayoutParams.WRAP_CONTENT))
            strip.addView(box)
        }
        val h = android.widget.HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            // The cast is decorative: names and faces, not buttons. A focusable scroll view would
            // take the D-pad ring on a Down press and leave it nowhere visible.
            isFocusable = false
            isFocusableInTouchMode = false
        }
        h.addView(strip)
        parent.addView(h, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    /**
     * The season strip plus one season's episode rail. Returns a function that puts the remote
     * inside it, because the page above has to be able to hand focus down deliberately.
     */
    private fun episodeList(
        parent: LinearLayout,
        episodes: JSONArray,
        theme: com.scenix.tv.core.Theme,
        resumeSeason: Int,
        // A console title page writes its own section head in the pack's micro-label grammar and
        // needs a stated route back up out of the season strip into the action plate. Both defaults
        // leave every other pack painting exactly what it painted before.
        head: ((LinearLayout) -> Unit)? = null,
        onTabUp: (() -> Boolean)? = null,
    ): () -> Boolean {
        // A television title page must answer two questions independently: “which season?” and
        // “which episode?”. The old implementation put every season in one scrolling column, so
        // finding S4 E08 meant passing through all of S1–S3. This is a stable, focused selector
        // followed by exactly one season's episodes—the same hierarchy viewers expect from a TV
        // detail surface.
        val sorted = ArrayList<JSONObject>()
        for (i in 0 until episodes.length()) episodes.optJSONObject(i)?.let { sorted.add(it) }
        sorted.sortWith(compareBy({ it.optInt("season", 1) }, { it.optInt("episode", 1) }))
        val bySeason = sorted.groupBy { it.optInt("season", 1) }
        val seasons = bySeason.keys.sorted()
        if (seasons.isEmpty()) return { false }

        val section = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            // The focused episode lockup deliberately grows past its own bounds. Let the halo
            // breathe instead of trimming it into a hard rectangle at the section edge.
            clipChildren = false
            clipToPadding = false
        }
        parent.addView(section, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(30f) })

        val heading = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        if (head != null) {
            head(heading)
        } else {
            heading.addView(Views.text(app, "rowTitle", 27f, wallInk(theme), "Episodes", bold = true),
                LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        }
        val seasonSummary = Views.text(app, "meta", 18f, wallInk2(theme, theme.ink2), "", gravity = Gravity.END)
        heading.addView(seasonSummary)
        section.addView(heading, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = theme.px(12f) })

        val seasonStrip = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            isFillViewport = false
            isFocusable = false
            clipToPadding = false
            setPadding(0, theme.px(4f), 0, theme.px(8f))
        }
        val seasonTabs = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            clipChildren = false
        }
        seasonStrip.addView(seasonTabs, ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))
        section.addView(seasonStrip, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))

        val episodeHost = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        section.addView(episodeHost, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(6f) })

        var selectedSeason = resumeSeason.takeIf { it in seasons } ?: seasons.first()
        var selectedTab: View? = null
        var firstEpisode: View? = null
        var episodeRail: HorizontalScrollView? = null
        val episodeTiles = ArrayList<View>()
        val tabWashes = LinkedHashMap<Int, View>()
        val tabLabels = LinkedHashMap<Int, TextView>()
        val tabViews = LinkedHashMap<Int, View>()
        val tabFocusPlates = LinkedHashMap<Int, View>()

        fun paintTabs() {
            for (season in seasons) {
                val current = season == selectedSeason
                tabWashes[season]?.visibility = if (current) View.VISIBLE else View.INVISIBLE
                tabLabels[season]?.setTextColor(
                    if (current) (if (isGlassPack) wallInk(theme) else theme.onBrand)
                    else wallInk(theme))
                // A white selected tab needs a dark focus keyline; otherwise selection and focus
                // are indistinguishable. An unselected tab keeps the normal white focus ring.
                val plate = tabFocusPlates[season]
                if (tabViews[season]?.hasFocus() == true && current) {
                    plate?.background = Views.ring(
                        Color.argb(225, 20, 21, 26), theme.px(999f), theme.px(3f),
                    )
                } else if (tabViews[season]?.hasFocus() != true) {
                    plate?.background = null
                }
            }
        }

        /**
         * Move inside the rail deliberately. Android's geometric focus search can choose a title
         * in the next section when a large landscape lockup is partly offscreen; naming the next
         * tile makes every remote press deterministic and keeps the newly focused artwork visible.
         */
        fun focusEpisode(index: Int): Boolean {
            val target = episodeTiles.getOrNull(index) ?: return false
            if (!target.requestFocus()) return false
            val rail = episodeRail
            rail?.post {
                // A season change replaces the entire rail. Never let a deferred scroll from the
                // old rail reposition a newly rendered season beneath the current focus.
                if (episodeRail === rail && target.parent != null) {
                    rail.scrollTo((target.left - theme.px(30f)).coerceAtLeast(0), 0)
                }
            }
            return true
        }

        fun addEpisode(ep: JSONObject, season: Int, railItems: LinearLayout) {
            val number = ep.optInt("episode", 1)
            // A TV episode is a thing to watch, not a settings row. Keep the familiar Apple TV
            // lockup shape: a large 16:9 still floats above its title and quiet supporting copy.
            // Four wide cards fit with a fifth peeking in, making the remote's Right affordance
            // obvious without a scrollbar or an oversized list panel.
            val cardW = theme.px(432f)
            val artH = theme.px(243f)
            val copyH = theme.px(104f)
            val cardH = artH + copyH
            val haloPad = if (theme.focusStyle == "glow") theme.focusGlowInset else theme.px(5f)
            val tile = FrameLayout(this).apply {
                id = View.generateViewId()
                isFocusable = true
                isClickable = true
                clipChildren = false
                clipToPadding = false
                contentDescription = "Season $season, episode $number, ${s(ep, "title", "Episode $number")}, play episode"
            }
            // The focus treatment belongs behind the still rather than around a dark boxed card.
            // This keeps the unselected state quiet and lets Apple/other theme packs supply their
            // own ring, glow, or lift through the shared Focus helper.
            val focusPlate = View(this)
            tile.addView(focusPlate, FrameLayout.LayoutParams(
                cardW + haloPad * 2, artH + haloPad * 2
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                leftMargin = -haloPad
                topMargin = -haloPad
            })
            val thumb = ImageView(this).apply {
                scaleType = ImageView.ScaleType.CENTER_CROP
                setBackgroundColor(theme.surface2)
                clipToOutline = true
                outlineProvider = object : android.view.ViewOutlineProvider() {
                    override fun getOutline(v: View, outline: android.graphics.Outline) {
                        outline.setRoundRect(0, 0, v.width, v.height, theme.radius("card", 6f).toFloat())
                    }
                }
            }
            tile.addView(thumb, FrameLayout.LayoutParams(cardW, artH))
            // The image loader samples to the target card width, so this rail stays crisp enough
            // to read without decoding hero-sized bitmaps for every episode.
            BrowseImages.load(thumb, s(ep, "thumb", ""), cardW)

            val badge = Views.text(app, "badge", 15f, theme.ink, "E%02d".format(number), bold = true,
                gravity = Gravity.CENTER)
            badge.setPadding(theme.px(12f), theme.px(6f), theme.px(12f), theme.px(6f))
            badge.background = Views.rounded(theme.colorOr("scrim", Color.argb(190, 0, 0, 0)),
                theme.radius("badge", 8f))
            tile.addView(badge, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = Gravity.TOP or Gravity.START
                leftMargin = theme.px(14f)
                topMargin = theme.px(14f)
            })

            val copy = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(theme.px(4f), theme.px(12f), theme.px(8f), 0)
            }
            val episodeTitle = s(ep, "title", "").ifBlank { "Episode $number" }
            copy.addView(Views.text(app, "li", 23f, wallInk(theme), episodeTitle, bold = true, maxLines = 1))
            val synopsis = s(ep, "synopsis", "")
            val durationMs = ep.optLong("durationMs", 0L)
            val detail = when {
                synopsis.isNotBlank() -> synopsis
                durationMs > 0L -> runtime(durationMs)
                else -> "Episode $number"
            }
            copy.addView(Views.text(app, "meta", 17f, wallInk2(theme, theme.ink2), detail, maxLines = 2),
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = theme.px(5f)
                })
            tile.addView(copy, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, copyH
            ).apply { topMargin = artH })

            tile.setOnClickListener { startPlay(season, number) }
            val tileIndex = episodeTiles.size
            Focus.attach(tile, focusPlate, app, theme.radius("card", 6f), animateScale = false,
                elevate = false, glowInset = haloPad,
                arrow = { code ->
                    when (code) {
                        android.view.KeyEvent.KEYCODE_DPAD_LEFT ->
                            if (tileIndex == 0) true else focusEpisode(tileIndex - 1)
                        android.view.KeyEvent.KEYCODE_DPAD_RIGHT ->
                            if (tileIndex == episodeTiles.lastIndex) true else focusEpisode(tileIndex + 1)
                        android.view.KeyEvent.KEYCODE_DPAD_UP ->
                            selectedTab?.requestFocus() == true
                        else -> false
                    }
                })
            if (firstEpisode == null) firstEpisode = tile
            episodeTiles.add(tile)
            railItems.addView(tile, LinearLayout.LayoutParams(cardW, cardH).apply {
                marginEnd = theme.px(28f)
            })
        }

        fun renderSeason(season: Int) {
            selectedSeason = season
            paintTabs()
            val current = bySeason[season].orEmpty()
            seasonSummary.text = "Season $season · ${current.size} episode${if (current.size == 1) "" else "s"}"
            episodeHost.removeAllViews()
            firstEpisode = null
            episodeTiles.clear()

            val cardH = theme.px(243f) + theme.px(104f)
            val haloPad = if (theme.focusStyle == "glow") theme.focusGlowInset else theme.px(5f)
            val rail = HorizontalScrollView(this).apply {
                isHorizontalScrollBarEnabled = false
                isFillViewport = false
                isFocusable = false
                isFocusableInTouchMode = false
                overScrollMode = View.OVER_SCROLL_NEVER
                clipChildren = false
                clipToPadding = false
                // The inset reserves visual room for a halo while still allowing a next card to
                // peek in at the trailing edge.
                setPadding(haloPad, haloPad, haloPad, haloPad)
            }
            val railItems = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                clipChildren = false
                clipToPadding = false
            }
            rail.addView(railItems, ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ))
            episodeRail = rail
            // A daily soap carries more episodes than this TV can hold as Views. Every lockup is a
            // dozen Views and an image request, so painting all 4,862 of a season froze the page in
            // layout and GC on the 2 GB set (measured: 93 MB heap, GC pause 1.4 s, the remote's key
            // presses queued behind it). A season paints sixty at a time and the rail grows when
            // the viewer asks for more; the summary line has already told them how many exist.
            var shown = 0
            fun addMore(remaining: Int, railItems: LinearLayout, onLoad: () -> Unit) {
                val cardW = theme.px(432f)
                val cardH = theme.px(243f) + theme.px(104f)
                val haloPad = if (theme.focusStyle == "glow") theme.focusGlowInset else theme.px(5f)
                val tile = FrameLayout(this).apply {
                    id = View.generateViewId()
                    isFocusable = true
                    isClickable = true
                    clipChildren = false
                    clipToPadding = false
                    contentDescription = "load $remaining more episodes"
                }
                val focusPlate = View(this)
                tile.addView(focusPlate, FrameLayout.LayoutParams(
                    cardW + haloPad * 2, cardH + haloPad * 2
                ).apply {
                    gravity = Gravity.TOP or Gravity.START
                    leftMargin = -haloPad
                    topMargin = -haloPad
                })
                tile.addView(View(this).apply {
                    background = Views.rounded(theme.surface2, theme.radius("card", 6f))
                }, FrameLayout.LayoutParams(cardW, cardH))
                tile.addView(Views.text(app, "button", 22f, wallInk(theme),
                    "Load $remaining more", bold = true, gravity = Gravity.CENTER),
                    FrameLayout.LayoutParams(cardW, cardH))
                val tileIndex = episodeTiles.size
                Focus.attach(tile, focusPlate, app, theme.radius("card", 6f), animateScale = false,
                    elevate = false, glowInset = haloPad,
                    arrow = { code ->
                        when (code) {
                            android.view.KeyEvent.KEYCODE_DPAD_LEFT ->
                                if (tileIndex == 0) true else focusEpisode(tileIndex - 1)
                            android.view.KeyEvent.KEYCODE_DPAD_RIGHT ->
                                if (tileIndex == episodeTiles.lastIndex) true else focusEpisode(tileIndex + 1)
                            android.view.KeyEvent.KEYCODE_DPAD_UP ->
                                selectedTab?.requestFocus() == true
                            else -> false
                        }
                    })
                tile.setOnClickListener {
                    episodeTiles.remove(tile)
                    railItems.removeView(tile)
                    onLoad()
                    // Focus the first of the freshly added episodes, not the replacement button.
                    focusEpisode(tileIndex)
                }
                episodeTiles.add(tile)
                railItems.addView(tile, LinearLayout.LayoutParams(cardW, cardH).apply {
                    marginEnd = theme.px(28f)
                })
            }
            fun appendPage() {
                val until = (shown + 60).coerceAtMost(current.size)
                for (i in shown until until) addEpisode(current[i], season, railItems)
                shown = until
                if (shown < current.size) addMore(current.size - shown, railItems) { appendPage() }
            }
            appendPage()
            episodeHost.addView(rail, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, cardH + haloPad * 2
            ).apply { topMargin = theme.px(2f) })
        }

        fun focusSeason(season: Int): Boolean {
            val target = tabViews[season] ?: return false
            // A season chip is a real selector, not merely a focus stop. Switching as the remote
            // moves keeps its white selected state, the summary, and the episode rail in sync.
            selectedTab = target
            if (selectedSeason != season) renderSeason(season)
            if (!target.requestFocus()) return false
            seasonStrip.post {
                seasonStrip.scrollTo((target.left - theme.px(32f)).coerceAtLeast(0), 0)
            }
            return true
        }

        for (season in seasons) {
            val tab = FrameLayout(this).apply {
                id = View.generateViewId()
                isFocusable = true
                isClickable = true
                clipChildren = false
            }
            val wash = View(this).apply {
                background = if (isGlassPack)
                    Views.rounded(theme.color("chipFillActive", "rgba(255,255,255,0.16)"),
                        theme.px(999f), theme.px(1f), theme.color("glassRim", "rgba(255,255,255,0.30)"))
                else Views.rounded(theme.brand, theme.px(999f))
                visibility = View.INVISIBLE
            }
            val label = Views.text(app, "button", 19f, wallInk(theme), "Season $season", bold = true,
                gravity = Gravity.CENTER)
            label.setPadding(theme.px(21f), theme.px(11f), theme.px(21f), theme.px(11f))
            val focusPlate = View(this)
            tab.addView(wash, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            tab.addView(label, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ))
            tab.addView(focusPlate, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            tab.setOnClickListener {
                selectedTab = tab
                if (selectedSeason != season) renderSeason(season)
            }
            Focus.attach(tab, focusPlate, app, theme.px(999f), scale = false, elevate = false,
                onFocus = { focused ->
                    if (focused && season == selectedSeason) {
                        focusPlate.background = Views.ring(
                            Color.argb(225, 20, 21, 26), theme.px(999f), theme.px(3f),
                        )
                    }
                },
                arrow = { code ->
                    val index = seasons.indexOf(season)
                    when (code) {
                        android.view.KeyEvent.KEYCODE_DPAD_DOWN ->
                            firstEpisode?.requestFocus() == true
                        android.view.KeyEvent.KEYCODE_DPAD_LEFT -> {
                            seasons.getOrNull(index - 1)?.let { focusSeason(it) } ?: true
                        }
                        android.view.KeyEvent.KEYCODE_DPAD_RIGHT -> {
                            seasons.getOrNull(index + 1)?.let { focusSeason(it) } ?: true
                        }
                        android.view.KeyEvent.KEYCODE_DPAD_UP -> onTabUp?.invoke() == true
                        else -> false
                    }
                })
            tabWashes[season] = wash
            tabLabels[season] = label
            tabViews[season] = tab
            tabFocusPlates[season] = focusPlate
            seasonTabs.addView(tab, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginEnd = theme.px(12f) })
        }
        selectedTab = tabViews[selectedSeason]
        renderSeason(selectedSeason)
        // Whoever owns the page above gets one call to step inside the selector: the season strip
        // first, since it is what decides which episodes the rail is showing.
        return { focusSeason(selectedSeason) }
    }

    private fun startPlay(season: Int, episode: Int, fromStart: Boolean = false) {
        val record = item ?: return
        val progress = record.optJSONObject("progress")
        val progressEpisode = progress?.optJSONObject("episode")
        // Resume only the episode the viewer actually stopped in. A Play on S1 E1 must not open at
        // S1 E4's playhead just because that is what Continue Watching remembers.
        val sameEpisode = season > 0 && episode > 0 &&
            progressEpisode?.optInt("season", 0) == season &&
            progressEpisode?.optInt("episode", 0) == episode
        val position = if (fromStart) 0L else if ((season <= 0 && episode <= 0) || sameEpisode) {
            progress?.optLong("positionMs", 0L) ?: 0L
        } else 0L
        val advisories = ArrayList<String>()
        record.optJSONArray("advisories")?.let { arr ->
            for (i in 0 until arr.length()) {
                val v = sa(arr, i, "")
                if (v.isNotBlank()) advisories.add(v)
            }
        }
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra(PlayerActivity.EXTRA_PROFILE, profileId)
                .putExtra(PlayerActivity.EXTRA_IDENTITY, identity)
                .putExtra(PlayerActivity.EXTRA_TYPE, s(record, "type", "movie"))
                .putExtra(PlayerActivity.EXTRA_TITLE, s(record, "title", ""))
                .putExtra(PlayerActivity.EXTRA_SEASON, season)
                .putExtra(PlayerActivity.EXTRA_EPISODE, episode)
                .putExtra(PlayerActivity.EXTRA_POSITION_MS, position)
                .putExtra(PlayerActivity.EXTRA_FROM_START, fromStart)
                .putExtra(PlayerActivity.EXTRA_MATURITY, s(record, "maturity", ""))
                .putExtra(PlayerActivity.EXTRA_POSTER, s(record, "poster", ""))
                .putExtra(PlayerActivity.EXTRA_BACKDROP, s(record, "backdrop", ""))
                .putExtra(PlayerActivity.EXTRA_LOGO, s(record, "logo", ""))
                .putStringArrayListExtra(PlayerActivity.EXTRA_ADVISORIES, advisories)
        )
    }

    private fun runtime(ms: Long): String {
        val min = (ms / 60000L).toInt()
        return if (min >= 60) "${min / 60}h ${min % 60}m" else "${min}m"
    }

    companion object {
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_IDENTITY = "identity"
        const val EXTRA_TITLE = "title"
    }
}
