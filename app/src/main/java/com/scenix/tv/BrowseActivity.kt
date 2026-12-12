package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.Shader
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.PerfProbe
import com.scenix.tv.core.TopNav
import com.scenix.tv.core.CardActionSheet
import com.scenix.tv.core.LibraryChanges
import com.scenix.tv.core.CardActions
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Prefs
import com.scenix.tv.core.HomeLayoutSpec
import com.scenix.tv.core.Item
import com.scenix.tv.core.LeftRail
import com.scenix.tv.core.Updates
import com.scenix.tv.core.TubeProfile
import com.scenix.tv.core.TubeRows
import com.scenix.tv.core.TubeLibrary
import com.scenix.tv.core.Views

/**
 * Stage one of the native front end: the Home/browse shelves.
 *
 * The hub still owns the catalogue and the web UI still owns Detail, Player and Settings. This
 * activity renders the same `/app/v1/home` rows in a native vertical RecyclerView of horizontal
 * RecyclerViews, so a D-pad walk reuses card views and scrolls a compositor layer instead of
 * repainting a 262-card page. A tile opens the web Detail route; the web Home action comes back here.
 */
class BrowseActivity : Activity() {

    private lateinit var app: AppContext
    private lateinit var profileId: String
    private val immichIdle by lazy {
        com.scenix.tv.core.ImmichIdle(this, { if (::profileId.isInitialized) profileId else "" }) {
            leftRail?.isOpen != true
        }
    }
    private lateinit var list: RecyclerView
    private lateinit var status: TextView
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }
    private var loaded = false
    private var tubeHome: BrowseRow? = null
    private var tubeHomeProfile = ""
    private var tubeHomeGeneration = 0
    /**
     * The pack's answer to an empty or failed shelf (owner ruling: a bare line of text on the
     * wall reads as a bug, not a state). A frost plate stands in the middle of the page — glyph,
     * what happened, and a focusable Try again that re-runs the load. A pack that publishes no
     * surface of its own keeps the plain status line, which is its language.
     */
    private var emptyOverlay: View? = null
    /** The quiet centred line a section with no titles shows instead of the hub's refusal text. */
    private var sectionEmpty: View? = null

    /** Surfaces a plate may be drawn from; the first one a pack publishes is its own material. */
    private val plateSurfaces = listOf("gatePlate", "glassSurface", "frostSurface", "panelScrim")

    /** Never a colour a pack names, so a miss can be told apart from a real value. */
    private val plateProbe = Color.MAGENTA

    /**
     * Whether this pack can carry a plate in the middle of the page.
     *
     * The polished empty state is a frost plate: it draws its rim, its disc and its wall ink from the
     * pack and falls back to neutrals wherever a pack names nothing, so any pack that publishes one
     * surface of its own can carry it. Gating on `hero == GLASS_CARDS` instead meant no shipped pack
     * satisfied the test, so the polished answer was invisible in all five themes — the plate existed
     * and never appeared. Probing for a surface token lets a pack opt in by publishing the material it
     * already uses; a pack that publishes none of them keeps the plain status line.
     *
     * `Theme.colors` is private and exposes no presence accessor, so the only honest test is
     * `colorOr` against a sentinel no pack can accidentally name.
     */
    private fun canDrawPlate(): Boolean =
        app.theme.homeLayout.hero == HomeLayoutSpec.Hero.GLASS_CARDS ||
            plateSurfaces.any { app.theme.colorOr(it, plateProbe) != plateProbe }

    private fun showEmpty(title: String, sub: String) {
        hideEmpty()
        val host = window.decorView.findViewById<ViewGroup>(android.R.id.content)
        val wrap = FrameLayout(this).apply { clipChildren = false; clipToPadding = false }
        val card = GlassKit.emptyState(this, app, title, sub, true) { load() }
        wrap.addView(card, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.CENTER })
        host.addView(wrap, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
        emptyOverlay = wrap
        if (app.theme.motionEnabled) Motion.sheetIn(card, app.theme)
        card.post { card.findViewWithTag<View>("retry")?.requestFocus() }
    }

    private fun hideEmpty() {
        (emptyOverlay as? ViewGroup)?.let { host ->
            window.decorView.findViewById<ViewGroup>(android.R.id.content).removeView(host)
        }
        emptyOverlay = null
    }

    /**
     * A section this profile carries nothing for. The hub's own sentence ("row not for this
     * profile") is a refusal written for machines; printed on a black page it reads as a crash.
     * This is the same quiet statement the billboard language uses: what the state is, and that
     * another section still has titles.
     */
    private fun showSectionEmpty() {
        showSkeleton(false)
        status.visibility = View.GONE
        val copies = if (section == "series") "series" else "films"
        val sub = "This profile holds no $copies yet. Another section still has titles."
        if (canDrawPlate()) {
            showEmpty("Nothing in this section yet", sub)
            return
        }
        val host = contentRoot ?: return
        sectionEmpty?.let { host.removeView(it) }
        val theme = app.theme
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(theme.px(90f), 0, theme.px(90f), theme.px(80f))
        }
        box.addView(Views.text(app, "h1", 32f, theme.ink, "Nothing in this section yet",
            bold = true, gravity = Gravity.CENTER))
        box.addView(Views.text(app, "sub", 19f, theme.ink2, sub, gravity = Gravity.CENTER,
            maxLines = 2).apply { setPadding(0, theme.px(14f), 0, 0) })
        host.addView(box, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        sectionEmpty = box
        box.post { pillStops.firstOrNull { it.visibility == View.VISIBLE }?.requestFocus() }
    }

    private fun hideSectionEmpty() {
        sectionEmpty?.let { contentRoot?.removeView(it) }
        sectionEmpty = null
    }
    private var stage: Stage? = null
    /** Last shelf card which changed the room. Avoids repeating backdrop work on the same card. */
    private var roamingCard: View? = null
    private var heroItem: Item? = null
    // "" = Home; "movies"/"series" open the same surface filtered to a section. The pill stays on
    // screen across those switches, so one LEFT/RIGHT walks whole sections without a trip back.
    private var section = ""
    private var skeleton: View? = null
    private var contentRoot: ViewGroup? = null
    /** The floating nav fades once the billboard has gone under it, and always shows when the
     * remote is standing on it or back at the top of the page. */
    private var chromeBar: View? = null

    // The hero and the first shelf are ONE section, the way Apple's shelf-top works: the slides the
    // hero shows are the tiles of the Featured row, and whichever side moves, the other follows.
    private var slides: List<Item> = emptyList()
    private var heroPos = 0
    private var browseAdapter: BrowseAdapter? = null
    // Which optional add-ons the household installed. The bar is painted before the hub can answer,
    // so `caps` is the last known fact (from Prefs) and `barCaps` is the snapshot this page's bar
    // was actually drawn from — the load that follows compares the fresh answer against that, not
    // against the cache, so a first launch still resolves to one shape.
    private var caps: FeatureCaps? = null
    private var barCaps: FeatureCaps? = null
    /** The Live TV doors on screen (pill, classic bar), so an older hub can still earn one from a row. */
    private var liveNav: View? = null
    // The pill floats over a full-bleed stage, so geometric focus search can't be trusted to walk
    // from a tile up into it. One named anchor on the pill and one on the list make the route
    // explicit: UP from the featured tiles lands on the bar, DOWN from the bar returns to the top.
    private var navAnchor: View? = null
    private var pillGroup: ViewGroup? = null
    /** Ordered remote stops in this pack's top bar — whichever grammar the pack drew. */
    private var pillStops: List<View> = emptyList()
    private var shelfListId = View.NO_ID
    // The left rail is the way to another screen from the middle of the page. Netflix and YouTube
    // put navigation on the left edge for the same reason: asking a viewer to scroll
    // back to a top bar to change tabs is a trap. It is an overlay, so the shelf keeps its place.
    private var leftRail: LeftRail? = null
    // The chrome (bar + rail) is the only part of this page whose shape depends on the optional
    // add-ons, so it is kept addressable: a later answer redraws those doors in place instead of
    // rebuilding Home underneath the viewer.
    private var topBarView: View? = null
    private var topBarTransparent = false
    /** The page shell, so an empty library can explain itself above every theme layout. */
    private var shellView: FrameLayout? = null
    private var emptyPanel: LinearLayout? = null
    private val clock = Handler(Looper.getMainLooper())
    private val libraryWatcher = LibraryChanges.Watcher {
        if (section.isBlank()) askHome(android.os.SystemClock.elapsedRealtime())
    }
    private var rotationPaused = false
    // Apple's billboard never moves under the viewer's hands: any key on the remote rewinds the
    // idle clock, and the slide show only resumes once the room has been quiet for a while. This
    // is what makes one press mean one step — the old free-running timer re-drew the featured
    // row mid-walk, and the dropped focus read as a double press.
    private var lastKeyAt = 0L
    private val rotateHero = object : Runnable {
        override fun run() {
            // A preview that is running is the viewer paying attention: rotation waits for it.
            val watching = browseAdapter?.heroVideo()?.visibility == View.VISIBLE
            val idleFor = android.os.SystemClock.elapsedRealtime() - lastKeyAt
            if (!rotationPaused && slides.size > 1 && !watching && idleFor > 9_000L)
                setHero((heroPos + 1) % slides.size)
            clock.postDelayed(this, app.theme.token("hero", "rotateMs", 6000.0).toLong())
        }
    }

    override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
        // A hold sheet owns the page. Its rows keep the D-pad and Back closes the sheet — the shelf
        // behind it, the rail and the section-walk all stay deaf until it is down.
        if (CardActionSheet.isOpen()) {
            if (event.keyCode == android.view.KeyEvent.KEYCODE_BACK &&
                event.action == android.view.KeyEvent.ACTION_UP
            ) {
                CardActionSheet.close()
                return true
            }
            return super.dispatchKeyEvent(event)
        }
        // A section tab re-launches BrowseActivity with CLEAR_TOP, so Home is not underneath in
        // the task stack and a bare BACK would leave the app. From a section, BACK walks to the
        // unfiltered Home first; the next BACK from Home exits, as expected (owner, round 6).
        if (event.keyCode == android.view.KeyEvent.KEYCODE_BACK &&
            event.action == android.view.KeyEvent.ACTION_UP && section.isNotEmpty()) {
            goTab("")
            return true
        }
        if (event.action == android.view.KeyEvent.ACTION_DOWN) {
            lastKeyAt = android.os.SystemClock.elapsedRealtime()
            val rail = leftRail
            if (rail?.isOpen == true) {
                when (event.keyCode) {
                    android.view.KeyEvent.KEYCODE_DPAD_UP -> { rail.move(-1); return true }
                    android.view.KeyEvent.KEYCODE_DPAD_DOWN -> { rail.move(1); return true }
                    android.view.KeyEvent.KEYCODE_DPAD_LEFT,
                    android.view.KeyEvent.KEYCODE_DPAD_RIGHT,
                    android.view.KeyEvent.KEYCODE_BACK -> { rail.close(); return true }
                    android.view.KeyEvent.KEYCODE_DPAD_CENTER,
                    android.view.KeyEvent.KEYCODE_ENTER,
                    android.view.KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                        // One press, one section. A held OK repeats, and a rail that moves on every repeat
                        // walks straight past the section the viewer was aiming at.
                        if (event.repeatCount == 0) rail.focusedRow()?.performClick()
                        return true
                    }
                }
                return true
            }
            // LEFT at the left edge of a row (or a one-slide billboard) is the way into the rail.
            // A LEFT that can still move within the row belongs to the row.
            if (event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_LEFT &&
                shouldOpenRail(currentFocus)) {
                leftRail?.open(section)
                return true
            }
            val adapter = browseAdapter
            val focus = currentFocus
            val heroFamily = app.theme.homeLayout.hero
            // Preview tiles live inside the billboard: UP is the one explicit step from a slide
            // selector to its Play action, rather than a geometric jump to an unrelated shelf.
            if (event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_UP &&
                heroFamily == HomeLayoutSpec.Hero.SHARED_SLIDER &&
                adapter != null && isInside(adapter.heroSelector, focus)) {
                adapter.heroPlay?.requestFocus()
                return true
            }
            // UP once more from the billboard reaches the navigation pill.  This preserves a
            // simple, visible hierarchy: nav → hero action → featured slides → shelves.
            val anchor = navAnchor
            if (anchor != null && heroFamily != HomeLayoutSpec.Hero.FOCUSED_HUB &&
                event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_UP && onTopRow(focus)) {
                anchor.requestFocus()
                // The billboard is the page, not a strip above it. Once the remote is back on the
                // bar the household should see the banner, not one Play button clipped under it.
                list.scrollToPosition(0)
                return true
            }
            // DOWN out of the pill lands on the preview belonging to the visible hero slide. The
            // tile is a carousel point, so entering the hero never drops the viewer into a second
            // content rail.
            if (event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_DOWN &&
                slides.isNotEmpty() && isInside(pillGroup, currentFocus)) {
                // Only step into the preview strip when it is really on screen. A pack whose hero
                // row carries a single slide hides it, and routing DOWN into a GONE strip was a
                // dead key: the viewer pressed down from the pill or Play and nothing moved.
                if (hasHeroSelector()) {
                    focusFeatured(heroPos.coerceIn(0, slides.size - 1))
                } else {
                    adapter?.heroPlay?.requestFocus()
                }
                return true
            }
            // The billboard itself needs to be a real carousel too.  Before this route existed,
            // LEFT/RIGHT only worked after navigating down into its small Featured tiles, which
            // made the large hero appear frozen.  A step updates the hero immediately and then
            // lands focus on the matching tile, so subsequent remote presses remain predictable.
            if (event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_LEFT ||
                event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_RIGHT) {
                if (heroFamily == HomeLayoutSpec.Hero.SHARED_SLIDER && slides.size > 1 && adapter != null &&
                    isInside(adapter.heroRoot, focus) &&
                    // The embedded preview strip is a real slider: it owns LEFT/RIGHT so focus
                    // stays on its selected thumbnail. The Hero Play stop also supports arrows,
                    // but returning focus to Play from a preview made the selector feel detached.
                    !isInside(adapter.heroSelector, focus)) {
                    stepHero(if (event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_RIGHT) 1 else -1)
                    return true
                }
            }
            // Vertical movement between shelves is routed by shelf position, not left to geometric
            // focus search. A row below the viewport is not laid out yet, so search could not find
            // it and fell back to the hero; after walking back up, DOWN was trapped on the billboard.
            if (event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_DOWN ||
                event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_UP) {
                if (focus != null && adapter != null && isInside(list, focus)) {
                    val down = event.keyCode == android.view.KeyEvent.KEYCODE_DPAD_DOWN
                    val from = outerPositionOf(focus)
                    // The focused-hub and dual-card surfaces own the relationship between their
                    // navigation strip, content tiles and actions. Let their explicit next-focus
                    // graph answer UP/DOWN rather than forcing the Apple carousel hierarchy on them.
                    if (heroFamily in setOf(HomeLayoutSpec.Hero.FOCUSED_HUB,
                            HomeLayoutSpec.Hero.DUAL_CARDS,
                            HomeLayoutSpec.Hero.GLASS_CARDS,
                            HomeLayoutSpec.Hero.KIDS_STAGE) &&
                        isInside(adapter.heroRoot, focus)) {
                        return super.dispatchKeyEvent(event)
                    }
                    if (heroFamily == HomeLayoutSpec.Hero.SHARED_SLIDER &&
                        isInside(adapter.heroSelector, focus)) {
                        // A selector is the bottom edge of the one Hero component. DOWN leaves the
                        // slider for the first ordinary shelf; it must not re-enter itself.
                        if (down) {
                            moveVertical(1, focus)
                            return true
                        }
                        adapter.heroPlay?.requestFocus()
                        return true
                    }
                    if (isInside(adapter.heroRoot, focus)) {
                        if (heroFamily == HomeLayoutSpec.Hero.CINEMA_BILLBOARD) {
                            if (down) moveVertical(1, focus) else navAnchor?.requestFocus()
                            return true
                        }
                        if (down && hasHeroSelector()) {
                            focusFeatured(heroPos.coerceIn(0, slides.lastIndex))
                            return true
                        }
                        // No preview strip to land on (a single featured title): DOWN is the
                        // ordinary way out of the billboard and belongs to the first shelf.
                        moveVertical(if (down) 1 else -1, focus)
                        return true
                    }
                    if (from >= 0) {
                        moveVertical(if (down) 1 else -1, focus)
                        return true
                    }
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    /**
     * The floating bar belongs to the top of the page: the whole bar — wordmark, pill, and action
     * icons together — steps aside once the billboard has actually gone under it, so a shelf
     * heading never sits beneath it. It is measured from the hero's own frame, because the
     * RecyclerView's scroll offset is an estimate with variable-height rows. A strict threshold
     * with nothing re-asserting it is how Home kept no nav at all after a DOWN-and-UP: the fade
     * animates (opacity only), and standing on the bar or on the billboard always brings it back,
     * so a focus stop is never invisible.
     */
    private fun updateBrandFade() {
        val bar = chromeBar ?: return
        val f = currentFocus
        val onTopChrome = f != null && (isInside(bar, f) || outerPositionOf(f) == 0)
        val lm = list.layoutManager as? LinearLayoutManager
        val hero = lm?.findViewByPosition(0)
        // Before the list is laid out there is no hero frame to measure; the bar starts visible.
        // Hiding it on "not measured yet" is how Home came up with no wordmark at all.
        val visible = onTopChrome || (hero != null && hero.bottom > app.theme.px(96f))
        val target = if (visible) 1f else 0f
        if (bar.alpha == target) return
        val ms = app.theme.token("anim", "navFadeMs", 180.0).toLong().coerceIn(60L, 400L)
        bar.animate().cancel()
        bar.animate().alpha(target).setDuration(ms).start()
    }

    /**
     * The billboard's height. A pack may ask for a tall banner, but a banner that eats the whole
     * page is a page with no shelves on it: at the household zoom a 720dp hero filled 1080p down
     * to the last pixel and the first shelf was a sliver too short to lay out or focus. One
     * shelf's heading and a strip of its tiles always stay in view.
     */
    private fun heroSlotHeight(wantedPx: Int): Int {
        val theme = app.theme
        val room = resources.displayMetrics.heightPixels - theme.space("heroReserve", 200f)
        return wantedPx.coerceAtMost(maxOf(room, theme.px(420f)))
    }

    /**
     * The Glass caption line: "● 7.8 · 2023" — an accent dot welded to the rating, the year
     * quieter after it, exactly as the reference prints it under every poster.
     */
    /** Advance the visible hero exactly one slide, wrapping like the Featured rail. */
    private fun stepHero(delta: Int) {
        if (slides.size < 2) return
        // Direct-billboard packs deliberately use the CTA edges as their slider controls. Keep
        // the remote on that same control after its title changes; snapping More Info back to Play
        // would make Netflix navigation feel like a dropped or duplicated press.
        val retainFocus = currentFocus
        val next = Math.floorMod(heroPos + delta, slides.size)
        // Do not move the outer shelf while the remote is changing a slide. A D-pad press should
        // only change the hero, never make the whole page visibly jump.
        onSlideFocused(next)
        if (retainFocus?.requestFocus() != true) browseAdapter?.heroPlay?.requestFocus()
    }

    /** The outer-list position whose row contains [v], or -1 when it is not on a shelf. */
    private fun outerPositionOf(v: View?): Int {
        var cur: View? = v
        while (cur != null) {
            val parent = cur.parent
            if (parent === list) return list.getChildAdapterPosition(cur)
            cur = parent as? View
        }
        return -1
    }

    /**
     * One row per press, skipping rows that carry no focusable card. The column is preserved by the
     * tile's own adapter position, not by where its centre happened to be: rows differ in card width
     * (poster, landscape, ranked), so matching screen x landed on the first tile of the next row
     * whenever the new rail had only its left edge laid out — the "random tile" hop.
     */
    private fun moveVertical(direction: Int, from: View) {
        val current = outerPositionOf(from)
        if (current < 0) return
        val x = screenCenterX(from)
        val rowHeight = outerRowHeight(from) ?: app.theme.px(360f)
        var target = current + direction
        // The Hero selector is now inside the hero. Moving out of the top component lands on the
        // first ordinary shelf at position one.
        if (current == 0 && direction > 0) target = 1
        val total = list.adapter?.itemCount ?: 0
        while (target in 0 until total) {
            if (target == 0) {
                // Each structural home defines its own re-entry point: Apple returns to its
                // preview selector, Netflix to Play, and PS5 to the selected square tile.
                val hero = list.findViewHolderForAdapterPosition(0) as? HeroHolder
                if (hero?.surface?.focusEntry(heroPos) == true) {
                    // The banner is the point of the step. RecyclerView only scrolls the focused
                    // child into view, which left Play clipped at the top and the artwork above it
                    // hidden, so "back to the hero" looked like it never happened.
                    list.scrollToPosition(0)
                    return
                }
                if (hero == null) {
                    list.scrollToPosition(0)
                    list.postDelayed({
                        currentFocus?.let { focus -> moveVertical(direction, focus) }
                    }, 60L)
                }
                return
            }
            if (focusShelfAt(target, x, direction, rowHeight, 0)) return
            target += direction
        }
    }

    /** The height of the outer row containing [v], used to move the page by one row, not one page. */
    private fun outerRowHeight(v: View?): Int? {
        var cur: View? = v
        while (cur != null) {
            val parent = cur.parent
            if (parent === list) return cur.height.takeIf { it > 0 }
            cur = parent as? View
        }
        return null
    }

    /** The x centre of a view on screen, used to land on the tile in the same column below. */
    private fun screenCenterX(v: View?): Int {
        if (v == null) return 0
        val loc = IntArray(2)
        v.getLocationOnScreen(loc)
        return loc[0] + v.width / 2
    }

    /**
     * Focus the tile in the same visual column on the row at [position]. Rows differ in card width
     * (poster, landscape, ranked), so the column is the card nearest [x] on screen — not an adapter
     * index, which lands at the left edge when a row's width differs from the one above.
     *
     * A row that is not attached yet, or a rail whose laid-out window does not cover [x], is moved
     * one step and retried. Focusing the only card that happened to be laid out was the "jump to a
     * random tile" bug: the first frame of a new row showed the viewer its left edge.
     */
    private fun focusShelfAt(
        position: Int,
        x: Int,
        direction: Int,
        rowHeight: Int,
        tries: Int,
    ): Boolean {
        val holder = list.findViewHolderForAdapterPosition(position)
        val attached = holder?.itemView?.isAttachedToWindow == true
        if (attached && holder is ShelfHolder) {
            val rail = holder.rail
            if (rail.childCount > 0) {
                val first = rail.getChildAt(0)
                val last = rail.getChildAt(rail.childCount - 1)
                val firstCenter = screenCenterX(first)
                val lastCenter = screenCenterX(last)
                val firstPos = rail.getChildAdapterPosition(first)
                val lastPos = rail.getChildAdapterPosition(last)
                val count = rail.adapter?.itemCount ?: 0
                val needLeft = x < firstCenter - themeGapPx() && firstPos > 0
                val needRight = x > lastCenter + themeGapPx() && lastPos < count - 1
                if (needLeft) {
                    rail.scrollBy(x - firstCenter, 0)
                } else if (needRight) {
                    rail.scrollBy(x - lastCenter, 0)
                } else {
                    val target = nearestCard(rail, x) ?: first
                    if (target.requestFocus()) {
                        keepRowBelowBar(position)
                        return true
                    }
                }
            }
            // The rail is laying out, or has just been scrolled toward the viewer's column.
        } else if (attached && holder is HeroHolder) {
            if (holder.surface.primaryControl.requestFocus()) return true
        } else {
            // The row is not attached yet. Move the viewport by one row in the direction of travel;
            // top-aligning it made every UP hop look like a jump to another section.
            list.scrollBy(0, direction * rowHeight)
        }
        if (tries < 8) list.postDelayed(
            { focusShelfAt(position, x, direction, rowHeight, tries + 1) }, 45L
        )
        return true
    }

    /** A tile's own gap, used as the tolerance before scrolling a rail to reach a column. */
    private fun themeGapPx(): Int = app.theme.px(20f)

    /**
     * A row scrolled to the very top puts its heading under the floating pill and wordmark. Nudge the
     * list only when that actually happened; rows already clear of the bar are left where they are.
     */
    private fun keepRowBelowBar(position: Int) {
        // After the focus request has had its own layout pass: scrolling in the same frame was
        // undone by the RecyclerView bringing the card into view.
        list.postDelayed({
            val holder = list.findViewHolderForAdapterPosition(position) ?: return@postDelayed
            val bar = app.theme.px(96f)
            val top = holder.itemView.top
            if (top < bar) list.scrollBy(0, top - bar)
        }, 70L)
    }

    private fun nearestCard(rail: RecyclerView, x: Int): View? {
        var best: View? = null
        var bestDistance = Int.MAX_VALUE
        for (i in 0 until rail.childCount) {
            val card = rail.getChildAt(i) ?: continue
            if (!card.isFocusable || card.visibility != View.VISIBLE) continue
            val distance = kotlin.math.abs(screenCenterX(card) - x)
            if (distance < bestDistance) {
                bestDistance = distance
                best = card
            }
        }
        return best
    }

    private fun isInside(container: View?, v: View?): Boolean {
        if (container == null || v == null) return false
        if (container === v) return true
        var p: android.view.ViewParent? = v.parent
        while (p != null) {
            if (p === container) return true
            p = p.parent
        }
        return false
    }

    private fun onTopRow(f: View?): Boolean {
        if (f == null || f === navAnchor) return false
        val adapter = browseAdapter ?: return false
        if (isInside(adapter.heroRoot, f)) return true
        return isInside(adapter.heroSelector, f)
    }

    /**
     * The left rail: every destination the top pill carries, plus the profile gate, in one vertical
     * list that floats over the page. A viewer halfway down Home can change screens without a trip
     * back to the top; the rail closes onto the exact tile they left.
     */
    private fun buildLeftRail(shell: FrameLayout) {
        // Sources are a household control, not an everyday destination: the only door is Settings →
        // Access & safety, where the household Settings PIN is asked before the directory is drawn.
        // A left-rail entry here bypassed that gate for every adult profile.
        val rail = LeftRail(this, app, railEntries())
        leftRail = rail
        shell.addView(rail, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
    }

    /**
     * This page's doors, drawn from the shared [LeftRail.DOORS] list and gated only by what the
     * household installed and what this flavour ships — never by the pack the page is wearing.
     */
    private fun railEntries(): List<LeftRail.Entry> = (barCaps ?: effectiveCaps()).let { nav ->
        LeftRail.doors(nav.games && BuildConfig.FEATURE_GAMES, nav.live,
            ImmichGalleryActivity.mayView(this, profileId))
            .map { door -> LeftRail.Entry(door.label, door.iconRes, door.route) { railGo(door.route) } }
    }

    /**
     * Resolve one shared route id to this page's action. The ids come from [LeftRail.DOORS], so a
     * destination added there arrives on Home and on the console hub at the same time.
     */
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
            "youtube" -> startActivity(
                Intent(this, YouTubeActivity::class.java)
                    .putExtra(YouTubeActivity.EXTRA_PROFILE, profileId)
            )
            "games" -> startActivity(
                Intent("com.scenix.tv.action.games").setPackage(packageName).putExtra("profile", profileId)
            )
            "live" -> startActivity(
                Intent(this, LiveChannelsActivity::class.java)
                    .putExtra(LiveChannelsActivity.EXTRA_PROFILE, profileId)
            )
            "gallery" -> startActivity(ImmichGalleryActivity.intent(this, profileId))
            "settings" -> startActivity(
                Intent(this, SettingsActivity::class.java)
                    .putExtra(SettingsActivity.EXTRA_PROFILE, profileId)
            )
            else -> goTab(if (route == "home") "" else route)
        }
    }

    private fun shouldOpenRail(focus: View?): Boolean {
        if (focus == null || leftRail == null) return false
        val adapter = browseAdapter
        if (adapter != null && isInside(adapter.heroRoot, focus)) {
            // A multi-slide Apple billboard owns LEFT for its carousel. Every other hero — the
            // Glass cards, the Kids stage — only hands LEFT to the rail from the first card of a
            // row: LEFT on the second card is a step back to the first, not a jump to the menu.
            if (slides.size > 1 && app.theme.homeLayout.hero == HomeLayoutSpec.Hero.SHARED_SLIDER) return false
            return firstInItsRow(focus)
        }
        if (pillGroup != null && isInside(pillGroup, focus)) {
            val first = pillStops.firstOrNull() ?: return false
            return isInside(first, focus) || first === focus
        }
        var cur: View? = focus
        while (cur != null) {
            val parent = cur.parent
            if (parent is RecyclerView && parent !== list) {
                // Only the first tile of a rail hands LEFT to the navigation rail. A tile at
                // position 1 must still be reachable from position 2, even when the rail cannot
                // scroll further; "cannot scroll left" was too eager and skipped that step.
                val position = parent.getChildAdapterPosition(cur)
                return position <= 0
            }
            cur = parent as? View
        }
        return false
    }

    /** True when no focusable sibling sits to the left in the same row. */
    private fun firstInItsRow(v: View): Boolean {
        val parent = v.parent as? ViewGroup ?: return true
        for (i in 0 until parent.indexOfChild(v)) {
            val c = parent.getChildAt(i)
            if (c.isFocusable && c.visibility == View.VISIBLE) return false
        }
        return true
    }

    override fun onBackPressed() {
        // A hold sheet owns the page while it is up: Back closes the sheet, it does not leave Home.
        if (CardActionSheet.isOpen()) {
            CardActionSheet.close()
            return
        }
        if (leftRail?.isOpen == true) {
            leftRail?.close()
            return
        }
        super.onBackPressed()
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent == null) return
        val next = intent.getStringExtra(EXTRA_PROFILE).orEmpty().ifBlank { profileId }
        val sc = application as ScenixApp
        val sameViewer = next == profileId
        // Reopening for the same viewer keeps the current section when the caller supplies no tab.
        val tab = intent.getStringExtra(EXTRA_TAB)?.takeUnless { it == "home" }
            ?: if (!intent.hasExtra(EXTRA_TAB) && sameViewer) section else ""
        setIntent(intent.putExtra(EXTRA_PROFILE, next).putExtra(EXTRA_TAB, tab))
        if (!sameViewer || tab != section || app !== sc.appearanceContext(next)) {
            homeRequestGeneration++
            tubeHomeGeneration++
            recreate()
        } else load()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val sc = application as ScenixApp
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        section = intent?.getStringExtra(EXTRA_TAB).orEmpty().takeUnless { it == "home" }.orEmpty()
        if (profileId.isBlank()) {
            // Never guess who is watching. The native profile gate is the one place a PIN is checked.
            startActivity(Intent(this, ProfilesActivity::class.java))
            finish()
            return
        }
        app = sc.appearanceContext(profileId)
        Log.d(TAG, "Home appearance pack=${app.theme.id} layout=${app.theme.homeLayout.family} scale=${app.theme.scale}")
        // The focused-hub household lives in one grammar everywhere now - the shelf browser owns
        // every zone (Home/Movies/Series/Games/Live) with its row-title strip and single rail.
        // Under the focused-hub pack this host is only an entry door: hand the viewer over so every
        // way in (launcher, profile pick, phone-remote HOME, section tabs) lands on the same screen.
        if (app.theme.homeLayout.hero == HomeLayoutSpec.Hero.FOCUSED_HUB) {
            val zone = when (section.lowercase()) {
                "movies" -> ShelfActivity.ZONE_MOVIES
                "series" -> ShelfActivity.ZONE_SERIES
                else -> ShelfActivity.ZONE_HOME
            }
            startActivity(
                Intent(this, ShelfActivity::class.java)
                    .putExtra(ShelfActivity.EXTRA_PROFILE, profileId)
                    .putExtra(ShelfActivity.EXTRA_ZONE, zone)
            )
            finish()
            return
        }
        // The bar is painted from the last answer about optional add-ons; load() asks the hub again
        // and rebuilds only if the household changed its add-ons since that answer.
        caps = app.prefs.addonCaps()?.let { FeatureCaps(it.first, it.second) }
        barCaps = effectiveCaps()

        // An immersive scene uses a shared room behind the page. A PS5-style hub owns its own
        // backdrop and compact utility strip instead, so it deliberately stays out of this host
        // stage and does not inherit an Apple/Netflix application bar.
        val stageMode = app.theme.packString("stage", "off") == "focus"
        val ownsHomeNavigation = app.theme.homeLayout.navigation in setOf(
            HomeLayoutSpec.Navigation.UTILITY,
            HomeLayoutSpec.Navigation.NONE,
        )
        // The Clean and Kids compositions sit their blocks directly on the wallpaper, so the
        // wall is the whole page's background — fixed behind the rails while they scroll —
        // not a hero-slot backdrop with a seam where the hero ends.
        val fullWall: android.graphics.drawable.Drawable? = when (app.theme.homeLayout.hero) {
            HomeLayoutSpec.Hero.DUAL_CARDS -> GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(app.theme.color("wallA", "#8FA5B8"), app.theme.color("wallB", "#54687C")),
            )
            // One shared wash component — the same drawable Home, Detail and Settings paint.
            HomeLayoutSpec.Hero.GLASS_CARDS -> GlassKit.wall(app)
            HomeLayoutSpec.Hero.KIDS_STAGE -> {
                // The reference is not flat sunshine: the page edge keeps a saturated yellow rim,
                // while the whole content sits on one huge lighter-yellow sheet with soft corners.
                val ground = GradientDrawable(
                    GradientDrawable.Orientation.TOP_BOTTOM,
                    intArrayOf(app.theme.color("stageYellow", "#FFC93A"), app.theme.color("stageDeep", "#F4B81E")),
                )
                val sheet = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = app.theme.px(56f).toFloat()
                    setColor(app.theme.color("stageSheet", "#FFF3D0"))
                }
                android.graphics.drawable.LayerDrawable(arrayOf(ground, sheet)).apply {
                    setLayerInset(1, app.theme.px(36f), app.theme.px(18f), app.theme.px(36f), 0)
                }
            }
            else -> null
        }
        val content: ViewGroup = if (stageMode) FrameLayout(this) else LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(app.theme.bg)
        }
        fullWall?.let { content.background = it }
        val root: View = if (stageMode) {
            val frame = FrameLayout(this).apply { setBackgroundColor(app.theme.bg) }
            // `debug.scenix.abl=stage` removes the full-screen room image; `veil` keeps it but drops
            // the gradient layer over it. Both exist so scripts/tvjank.mjs can attribute a 15 ms GPU
            // frame to a specific layer instead of guessing which one the panel cannot pay for.
            val s = if (PerfProbe.ablate("stage")) null else Stage()
            stage = s
            if (s != null) frame.addView(s.frame, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            frame.addView(content, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            frame
        } else content

        list = RecyclerView(this).apply {
            layoutManager = LinearLayoutManager(this@BrowseActivity)
            setHasFixedSize(true)
            setItemViewCacheSize(24)
            setBackgroundColor(if (stageMode || fullWall != null) Color.TRANSPARENT else app.theme.bg)
            itemAnimator = null
            clipToPadding = false
            clipChildren = false
            // A surface that owns its own top controls (the console hub) begins at the display
            // edge, exactly like a stage. Other packs reserve their host bar.
            setPadding(0, if (stageMode || ownsHomeNavigation) 0 else app.theme.px(16f), 0, app.theme.px(64f))
        }
        // A declared id, not generateViewId(): the latter is a process-wide counter, so a recreated
        // activity gives the shelf a different number and the old RecyclerView state lands on an
        // unrelated view ("Wrong state class"), killing the app on a tab switch.
        shelfListId = R.id.shelf_list
        list.id = shelfListId
        contentRoot = content
        status = Views.text(app, "sub", 24f, app.theme.ink2, "", gravity = Gravity.CENTER)
        if (stageMode) {
            // Apple's scene page has no layout row for the nav: the hero fills the screen from the
            // top edge and the bar floats over its art — a stacked page would cut the banner off
            // where the bar used to end.
            content.addView(list, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            content.addView(topBar(true), FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(96f)
            ))
            content.addView(status, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(80f)
            ).apply { gravity = Gravity.BOTTOM })
        } else if (ownsHomeNavigation) {
            // Ps5HomeLayout contains its own compact context and utility controls. Rendering a
            // host topBar here was the source of the incorrect Apple-like navbar in that theme.
            content.addView(list, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            content.addView(status, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(80f)))
        } else {
            content.addView(topBar(false), LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(96f)
            ))
            content.addView(list, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            content.addView(status, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(80f)))
        }
        // Every pack draws its own page; the rail is a host overlay so no theme has to leave room
        // for it. A FrameLayout shell works for both the stage composition and the stacked one.
        val shell = FrameLayout(this).apply { setBackgroundColor(app.theme.bg) }
        shellView = shell
        shell.addView(root, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        buildLeftRail(shell)
        setContentView(shell)
        Motion.enter(app.theme, root)
        list.addOnScrollListener(object : RecyclerView.OnScrollListener() {
            override fun onScrolled(rv: RecyclerView, dx: Int, dy: Int) {
                updateBrandFade()
            }

            override fun onScrollStateChanged(rv: RecyclerView, state: Int) {
                GlassKit.slabScrolling(rv, app, state != RecyclerView.SCROLL_STATE_IDLE)
            }
        })
        // A focus change without a scroll — UP from the first row lands on the bar itself — must
        // bring the bar back too, or the ring sits on an invisible stop.
        window.decorView.viewTreeObserver.addOnGlobalFocusChangeListener { _, _ -> updateBrandFade() }
        load()
        maybeCheckUpdate()
    }

    /**
     * Auto-update, quietly: with the Settings switch on, the shell asks the project's GitHub
     * releases at most once a day. Finding a build is the app's job; installing it is always the
     * person's — the dialog offers, Android's installer confirms. (core/Updates.kt)
     *
     * The day's stamp is written only once the check has an answer. Stamping before the call meant a
     * failed check spent the whole day's allowance and left the page believing nothing had been
     * asked; a failure is now logged and shown, so a silent boot check stays silent only when it
     * actually succeeded.
     */
    private fun maybeCheckUpdate() {
        val local = (application as ScenixApp).prefs
        if (!local.autoUpdate()) return
        val now = System.currentTimeMillis()
        if (now - local.lastUpdateCheck() < 20L * 3600_000L) return
        Updates.check(this) { rel, error ->
            if (isFinishing || isDestroyed) return@check
            val failed = error != null
            // Only a check that got an answer earns the day. An update found is worth stamping too —
            // the offer follows either way — so the stamp rides on "the check ran", not on "it agreed".
            if (!failed) local.setLastUpdateCheck(System.currentTimeMillis())
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (failed) {
                    Log.w(TAG, "update-check failed: $error")
                    android.widget.Toast.makeText(
                        this, "Update check failed: $error", android.widget.Toast.LENGTH_LONG,
                    ).show()
                }
                val release = rel
                if (release != null) Updates.offer(this, release)
            }
        }
    }

    /**
     * One intentionally soft backdrop for a pack that opts into `stage: focus`. It follows the
     * Hero's preview selectors while ordinary shelf focus leaves it quiet. Two ImageViews are
     * enough for a crossfade; `front` is whichever one is currently opaque.
     */
    private inner class Stage {
        val frame = FrameLayout(this@BrowseActivity)
        private val a = ImageView(this@BrowseActivity).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            alpha = 0f
        }
        private val b = ImageView(this@BrowseActivity).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            alpha = 0f
        }
        private val veil = View(this@BrowseActivity).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                // The artwork is atmosphere, not the reading surface. A pack owns this three-stop
                // veil so a blue console scene remains blue instead of inheriting a black Apple
                // wash, while the lower rails retain a stable, high-contrast reading field.
                intArrayOf(
                    app.theme.color("stageVeilTop", "rgba(0,0,0,0.43)"),
                    app.theme.color("stageVeilMid", "rgba(0,0,0,0.75)"),
                    app.theme.color("stageVeilBottom", "rgba(0,0,0,0.96)"),
                )
            )
            alpha = 0.96f
        }
        private var front = a
        private var current: String? = null
        private var roaming = false

        init {
            frame.addView(a, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            frame.addView(b, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            if (!PerfProbe.ablate("veil")) frame.addView(veil, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )) else veil.alpha = 0f
        }

        fun show(url: String?) {
            val clean = url?.trim().orEmpty()
            if (clean.isEmpty() || clean == current) return
            current = clean
            val incoming = if (front === a) b else a
            incoming.animate().cancel()
            incoming.alpha = 0f
            // The stage is intentionally a low-resolution, RGB_565 atmosphere image. Upscaling
            // this small sample behind the dark veil gives the background a soft blur while
            // keeping a second full-HD decode out of every hero transition.
            BrowseImages.load(incoming, clean, app.theme.px(360f).coerceIn(240, 420)) { ok ->
                if (isFinishing || isDestroyed) return@load
                if (!ok || current != clean) return@load
                incoming.animate().alpha(1f).setDuration(320).withEndAction {
                    front.alpha = 0f
                    front = incoming
                }.start()
            }
        }

        fun setRoaming(roam: Boolean) {
            if (roaming == roam) return
            roaming = roam
            // The room dims while the viewer walks the shelves. The visual softness comes from the
            // pre-sampled stage bitmap, not a live RenderEffect blur; that avoids re-rendering the
            // full 1080p window on every D-pad hop.
            veil.animate().cancel()
            veil.alpha = if (roam) 1f else 0.96f
        }
    }

    /** Every mounted card in every visible rail, for the stage's "everything but the ring dims" pass. */
    private fun eachCard(block: (View) -> Unit) {
        for (i in 0 until list.childCount) {
            val shelf = list.getChildAt(i)
            if (shelf !is ViewGroup) continue
            for (j in 0 until shelf.childCount) {
                val rail = shelf.getChildAt(j)
                if (rail is RecyclerView) {
                    for (k in 0 until rail.childCount) {
                    val card = rail.getChildAt(k)
                    // A category plate is already a wash; dimming it to 58% lets the stage show
                    // through and reads as a poster behind the text. Keep plates opaque.
                    if (card.tag == "genre") {
                        if (card.alpha != 1f) card.alpha = 1f
                    } else block(card)
                }
                }
            }
        }
    }

    private fun onCardFocused(card: View, item: Item) {
        if (roamingCard === card) return
        roamingCard = card
        // The billboard is a header, not a carousel running under the viewer's hands. Once a shelf
        // tile has focus, the rotation timer must not rebind the featured row or re-render the
        // stage while the viewer is walking the rows.
        rotationPaused = true
        // A focus-stage pack keeps one sampled room image behind its Hero rather than waking a
        // trailer decoder on every remote stop. This is structural, not an Apple-only exception:
        // PS5 and any future immersive pack opt in with `stage: focus` too.
        if (stage == null) {
            clock.removeCallbacks(trailerTick)
            clock.removeCallbacks(trailerRelease)
            hideTrailerNow()
            clock.postDelayed(trailerRelease, 250L)
        }
        val s = stage ?: return
        s.setRoaming(true)
        // The selected card has its own keyline/glow. Dimming every mounted card is a costly
        // compositor churn on each D-pad press and fights a stage's deliberately blurred depth.
        eachCard { if (it.alpha != 1f) it.alpha = 1f }
    }

    /**
     * A tile of the Featured row holds focus: the hero above it follows to that slide, and the room
     * stays lit — walking the hero's own section is browsing the hero, not roaming the shelves.
     */
    private fun onSlideFocused(pos: Int) {
        roamingCard = null
        rotationPaused = true
        // Focus must not re-position the vertical list. The former snap-to-top made DOWN from
        // Play focus a Featured tile that was cut off below the viewport. The hero and its preview
        // rail remain in the viewer's current composition; only their title-scoped state changes.
        setHero(pos)
        scheduleTrailer()
        val s = stage ?: return
        s.setRoaming(false)
        eachCard { if (it.alpha != 1f) it.alpha = 1f }
    }

    /**
     * LEFT/RIGHT on the billboard's Play button walks the carousel. The hero is its own focus stop,
     * so without this the remote asks the framework for a neighbour beside the button, finds none,
     * and the slide show appears frozen.
     */
    private fun cycleHero(delta: Int) {
        if (slides.size < 2) return
        rotationPaused = true
        lastKeyAt = android.os.SystemClock.elapsedRealtime()
        setHero((heroPos + delta + slides.size) % slides.size)
    }

    private fun setHero(pos: Int) {
        if (slides.isEmpty()) return
        val next = pos.coerceIn(0, slides.size - 1)
        val item = slides[next]
        // Re-focusing the tile already on the billboard must not tear the trailer down and start it
        // again; that loop is a visible stutter every time the ring lands on the same slide.
        if (next == heroPos && heroItem === item) return
        heroPos = next
        heroItem = item
        browseAdapter?.showSlide(heroPos)
        if (stage != null) {
            // The soft stage, hero copy, and one active preview tile change as one slide. Stage
            // images are sampled at 360px off the main thread, so this remains cheap for Apple,
            // PS5 and every future stage-driven pack.
            stage?.show(item.backdrop ?: item.poster ?: item.logo)
        } else {
            clock.removeCallbacks(trailerTick)
            clock.removeCallbacks(trailerRelease)
            hideTrailerNow()
            clock.postDelayed(trailerRelease, 250L)
        }
    }

    private val trailerTick = Runnable { loadTrailer() }
    /** A preview starts a beat after attention settles on a slide, not mid-step. */
    private fun scheduleTrailer() {
        clock.removeCallbacks(trailerTick)
        // A focus-stage pack is deliberately artwork-led. A sampled background establishes depth
        // at a fraction of the decoder/compositor cost of a looping preview, so its carousel stays
        // responsive across Apple, PS5 and future stage-driven packs.
        if (stage != null) return
        if (app.theme.token("preview", "enabled", 1.0) <= 0.0) return
        val delay = app.theme.token("preview", "delayMs", 1500.0).toLong().coerceIn(300L, 5000L)
        clock.postDelayed(trailerTick, delay)
    }

    /** The cheap half of stopping a preview: take the surface and its subtitles out of the frame. */
    private fun hideTrailerNow() {
        browseAdapter?.heroVideo()?.let {
            it.animate().cancel()
            it.alpha = 0f
            it.visibility = View.GONE
        }
        browseAdapter?.heroSubs()?.let {
            it.text = ""
            it.visibility = View.GONE
        }
    }

    /** The expensive half: stopPlayback tears the decoder down on this thread. */
    private val trailerRelease = Runnable {
        browseAdapter?.heroVideo()?.let { runCatching { it.stopPlayback() } }
    }

    private fun stopTrailer() {
        clock.removeCallbacks(trailerRelease)
        hideTrailerNow()
        browseAdapter?.heroVideo()?.let { runCatching { it.stopPlayback() } }
    }

    private fun loadTrailer() {
        val item = slides.getOrNull(heroPos) ?: return
        api.trailer(item.identity) { url, _ ->
            if (isFinishing || isDestroyed) return@trailer
            // A lookup that answers after the billboard moved on is stale art: drop it.
            if (slides.getOrNull(heroPos) !== item) return@trailer
            val video = browseAdapter?.heroVideo() ?: return@trailer
            val target = url?.takeIf { it.isNotBlank() } ?: return@trailer
            video.setOnPreparedListener { mp ->
                mp.isLooping = true
                mp.setVolume(0f, 0f)
                mp.setOnTimedTextListener { _, timed ->
                    val line = timed?.text
                    browseAdapter?.heroSubs()?.let { s ->
                        s.text = line ?: ""
                        s.visibility = if (line.isNullOrBlank()) View.GONE else View.VISIBLE
                    }
                }
                // VideoView keeps its size callback to itself, but the raw player is here: the
                // cover view learns the clip's shape from the player and measures itself to fill.
                if (video is HeroCoverVideoView) {
                    mp.setOnVideoSizeChangedListener { _, w, h -> video.coverSize(w, h) }
                    if (mp.videoWidth > 0) video.coverSize(mp.videoWidth, mp.videoHeight)
                }
                mp.start()
                video.animate().alpha(1f).setDuration(500).start()
            }
            video.setOnErrorListener { _, _, _ ->
                if (!isFinishing && !isDestroyed) video.visibility = View.GONE
                true
            }
            // A GONE VideoView has no surface, so it would never prepare. It goes up transparent
            // with the URI set, and the fade to opaque happens on the first real frame — a black
            // box over the backdrop is worse than a beat of nothing. If nothing ever prepared,
            // take it back down so the billboard is not parked on an empty slot forever.
            video.alpha = 0f
            video.visibility = View.VISIBLE
            video.setVideoURI(Uri.parse(api.absolute(target)))
            video.postDelayed({
                if (video.alpha == 0f) {
                    runCatching { video.stopPlayback() }
                    video.visibility = View.GONE
                }
            }, 8000L)
        }
    }

    private fun onChromeFocused() {
        roamingCard = null
        rotationPaused = true
        val s = stage ?: return
        s.setRoaming(false)
        eachCard { if (it.alpha != 1f) it.alpha = 1f }
    }

    private fun topBar(transparent: Boolean = false): View {
        val nav = TopNav(
            this, app, profileId, section, transparent, shelfListId,
            showsGames = (barCaps ?: effectiveCaps()).games && BuildConfig.FEATURE_GAMES,
            showsLive = (barCaps ?: effectiveCaps()).live,
            profileView = profileDisc(),
            callbacks = object : TopNav.Callbacks {
                override fun goTab(route: String) = this@BrowseActivity.goTab(route)
                override fun onGames() {
                    startActivity(Intent("com.scenix.tv.action.games").setPackage(packageName).putExtra("profile", profileId))
                }
                override fun onLive() {
                    startActivity(Intent(this@BrowseActivity, LiveChannelsActivity::class.java)
                        .putExtra(LiveChannelsActivity.EXTRA_PROFILE, profileId))
                }
                override fun onYouTube() {
                    startActivity(Intent(this@BrowseActivity, YouTubeActivity::class.java)
                        .putExtra(YouTubeActivity.EXTRA_PROFILE, profileId))
                }
                override fun onSearch() {
                    startActivity(Intent(this@BrowseActivity, SearchActivity::class.java)
                        .putExtra(SearchActivity.EXTRA_PROFILE, profileId))
                }
                override fun onSettings() {
                    startActivity(Intent(this@BrowseActivity, SettingsActivity::class.java)
                        .putExtra(SettingsActivity.EXTRA_PROFILE, profileId))
                }
                override fun onProfile() {
                    startActivity(Intent(this@BrowseActivity, ProfilesActivity::class.java)
                        .putExtra(ProfilesActivity.EXTRA_FROM_BROWSE, true))
                }
                override fun onChromeFocused() = this@BrowseActivity.onChromeFocused()
            },
        )
        navAnchor = nav.anchor
        pillGroup = nav.group
        pillStops = nav.stops
        liveNav = nav.liveStop
        topBarView = nav
        topBarTransparent = transparent
        if (transparent) chromeBar = nav
        return nav
    }

    private fun profileDisc(): View {
        val theme = app.theme
        val size = theme.px(36f)
        val disc = FrameLayout(this).apply {
            clipToOutline = true
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(v: View, o: android.graphics.Outline) {
                    o.setRoundRect(0, 0, v.width, v.height, size.toFloat())
                }
            }
            background = Views.rounded(theme.surface2, size / 2, theme.px(1f), theme.line)
        }
        val face = ImageView(this).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
        disc.addView(face, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, size))
        val ini = Views.text(app, "li", 16f, theme.ink2, "?", bold = true, gravity = Gravity.CENTER)
        disc.addView(ini, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.CENTER })
        disc.isFocusable = true
        disc.isClickable = true
        disc.setOnClickListener {
            startActivity(
                Intent(this@BrowseActivity, ProfilesActivity::class.java)
                    .putExtra(ProfilesActivity.EXTRA_FROM_BROWSE, true)
            )
        }
        Focus.attach(disc, disc, app, size / 2, scale = false, elevate = false,
            onFocus = { if (it) onChromeFocused() })
        disc.layoutParams = LinearLayout.LayoutParams(size, size).apply {
            marginEnd = theme.px(8f)
        }
        api.profiles { people, _ ->
            if (isFinishing || isDestroyed) return@profiles
            val me = people?.firstOrNull { it.id == profileId } ?: return@profiles
            ini.text = me.name.trim().take(1).uppercase()
            if (me.avatar.isNotBlank()) {
                BrowseImages.load(face, api.absolute(me.avatar), size) { ok ->
                    if (!isFinishing && !isDestroyed) ini.visibility = if (ok) View.GONE else View.VISIBLE
                }
            }
        }
        return disc
    }

    /**
     * What the navigation may offer: the hub's last answer about optional add-ons, or — until a hub
     * answers once — the legacy signals (a live row means live TV; Games keeps its old behaviour).
     */
    private fun effectiveCaps(): FeatureCaps =
        caps ?: app.prefs.addonCaps()?.let { FeatureCaps(live = it.first, games = it.second) }
            ?: FeatureCaps(live = liveSeen, games = true)

    private fun load() {
        hideSectionEmpty()
        showSkeleton(true)
        // The two optional modes are doors to installed add-ons, so ask what this household has.
        // This runs beside the rows, not in front of them: a tiny answer must never hold the page,
        // and an unreachable hub must not wait out this request before showing its own error. The
        // bar and the rail were painted from the last known answer; a different answer redraws only
        // those doors, in place, wherever the viewer happens to be standing.
        api.caps(profileId) { answer ->
            if (isFinishing || isDestroyed) return@caps
            if (answer != null) {
                caps = answer
                app.prefs.setAddonCaps(answer.live, answer.games)
                // Doors, not the page. A hub re-warming its optional add-ons answers this differently
                // from one poll to the next, and the blind recreate() here turned that flicker into
                // Home reloading over and under the viewer's thumb (owner, 2026-11-18: "profile
                // screen pe tap karne ke baad screen reload ho rahi hai baar baar"). Only the bar's
                // and the rail's doors depend on this answer, so only those are redrawn — the shelves,
                // the scroll position and the focused tile stay exactly where they were.
                if (barCaps != answer) {
                    barCaps = answer
                    repaintChrome()
                }
            }
        }
        loadHome()
    }

    /**
     * Redraw the two pieces of chrome whose doors follow the add-on answer, in the slots they already
     * occupy. Nothing else on the page knows or cares which optional add-ons the household installed.
     */
    private fun repaintChrome() {
        repaintTopBar()
        repaintLeftRail()
        updateBrandFade()
    }

    private fun repaintTopBar() {
        val old = topBarView ?: return
        val parent = old.parent as? ViewGroup ?: return
        val index = parent.indexOfChild(old)
        if (index < 0) return
        val wasOnBar = old.hasFocus()
        parent.removeViewAt(index)
        val fresh = topBar(topBarTransparent)
        parent.addView(fresh, index, old.layoutParams)
        // A bar that had faded out over the shelves must not flash back at full alpha while the new
        // one waits for the next focus change to be re-measured.
        fresh.alpha = old.alpha
        if (wasOnBar) navAnchor?.requestFocus()
    }

    private fun repaintLeftRail() {
        // The rows are replaced inside the open panel, so the scrim, the slide-in position and the
        // row the remote was standing on all survive; only a doorway that no longer exists — or has
        // just arrived — changes shape.
        leftRail?.setEntries(railEntries())
    }

    private fun loadHome() {
        if (tubeHomeProfile != profileId) {
            tubeHomeProfile = profileId
            tubeHome = null
            browseAdapter?.dropShelf(TubeRows.HOME_ROW)
        }
        val started = android.os.SystemClock.elapsedRealtime()
        // Paint first, ask second. Whatever this television showed this page last time goes on screen
        // in the same step the page opens — the backend's own bytes, kept on the device — and the
        // network answer then changes only the rails whose titles actually moved. A cold install has
        // nothing remembered, so placeholder rails stand instead of a void.
        homeTries = 0
        val remembered = rememberedShelves()
        paintedFromMemory = remembered != null && remembered.isNotEmpty()
        if (paintedFromMemory) {
            loaded = true
            showSkeleton(false)
            present(withTubeHome(remembered!!), keepPlace = false)
            Log.i(
                TAG, "shelf-perf: ${sectionTag()} first-paint ms=" +
                    (android.os.SystemClock.elapsedRealtime() - started) + " from=memory rows=" +
                    remembered.size + " cards=" + remembered.sumOf { it.items.size } +
                    " ageMs=" + api.rememberedAgeMs(profileId, if (section.isBlank()) "" else "row:$section")
            )
        } else {
            showSkeleton(true)
        }
        askHome(started)
        if (section.isBlank()) loadTubeHome()
    }

    private fun withTubeHome(rows: List<BrowseRow>): List<BrowseRow> {
        val local = tubeHome ?: return rows
        return if (section.isBlank()) listOf(local) + rows.filterNot { it.id == TubeRows.HOME_ROW } else rows
    }

    private fun loadTubeHome() {
        val profile = profileId
        val generation = ++tubeHomeGeneration
        fun current() = generation == tubeHomeGeneration && profileId == profile &&
            section.isBlank() && !isFinishing && !isDestroyed
        api.profiles { profiles, _ ->
            if (!current()) return@profiles
            profiles?.firstOrNull { it.id == profile }?.let { viewer ->
                val learned = TubeProfile.kidsOf(this, profile) != null
                TubeProfile.remember(this, profile, viewer.kids, viewer.age, viewer.languages)
                if (!learned) TubeLibrary.sync(this, profile)
                leftRail?.setEntries(railEntries())
                immichIdle.touch()
            }
            TubeRows.fetchHome(this, profile) { row ->
                runOnUiThread {
                    if (!current() || row == null) return@runOnUiThread
                    tubeHome = row
                    val adapter = browseAdapter
                    if (adapter == null || adapter.itemCount == 0) {
                        slides = emptyList()
                        present(listOf(row))
                    } else {
                        adapter.putTubeHome(row)
                        shownStamp = stampOf(adapter.shelfRows())
                    }
                }
            }
        }
    }

    /** The last shelf set this page had, in the shape Home draws, or null when it never had one. */
    private fun rememberedShelves(): List<BrowseRow>? {
        if (section.isNotBlank()) {
            val items = api.rememberedRow(profileId, section)?.second.orEmpty()
            if (items.isEmpty()) return null
            return deriveShelves(section, items).ifEmpty { null }
        }
        val rows = api.rememberedRows(profileId)
        if (rows.isEmpty()) return null
        return homeShelves(rows).ifEmpty { null }
    }

    private var paintedFromMemory = false

    /** How many times this page has re-asked a backend that answered nothing. */
    private var homeTries = 0

    /** The shelf set currently on screen, as a structural stamp. */
    private var shownStamp = ""

    /** The hero slides the page was last laid out with. */
    private var lastSlideIds: List<String> = emptyList()

    /**
     * Which rails and which titles a page is holding. Two equal stamps are the same page, so a fresh
     * answer that stamps equal changes nothing on screen — no relayout, no moved ring, no flicker.
     */
    private fun stampOf(rows: List<BrowseRow>): String =
        rows.joinToString(";") { row ->
            "${row.id}:${row.title}:" + row.items.joinToString(",") { item ->
                val progress = item.progress
                "${item.identity}/${item.inList}/${progress?.positionMs}/${progress?.durationMs}"
            }
        }

    /**
     * Whether a fresh answer can be poured into the page already standing there: the same rails, in the
     * same order, under an unchanged billboard. When it can, each rail that moved rebinds on its own and
     * everything else — the scroll position, the focused tile, the billboard mid-preview — is left alone.
     */
    private fun canUpdateInPlace(next: List<BrowseRow>): Boolean {
        val adapter = browseAdapter ?: return false
        if (slides.map { it.identity } != lastSlideIds) return false
        return adapter.shelfIds() == next.map { it.id }
    }


    private fun sectionTag(): String = section.ifBlank { "home" }

    /**
     * Ask the backend for this page. Both halves of a section (its deep row and the filtered Home
     * shelves it sits inside) are asked at once rather than in sequence — a slow add-on delays its own
     * rail, not the whole page.
     */
    private var homeRequestGeneration = 0

    private fun askHome(started: Long) {
        val generation = ++homeRequestGeneration
        fun current() = !isFinishing && !isDestroyed && generation == homeRequestGeneration
        if (section.isNotBlank()) {
            api.row(profileId, section) { _, items, _ ->
                if (!current()) return@row
                if (!items.isNullOrEmpty()) {
                    loaded = true
                    presentFresh(deriveShelves(section, items), started)
                    return@row
                }
                // A hub need not carry generic movie/series rows for every profile — a kid
                // profile answers "row not for this profile" and keeps only kids shelves. Those
                // shelves ARE this section's titles, so build it from them instead of printing the
                // hub's refusal sentence on a black page. The fallback used to sit after this
                // branch and only ran when the row had answered, which left every profile without
                // a generic row stuck on that sentence for good.
                api.load(profileId) { rows, _ ->
                    if (!current()) return@load
                    val wanted = if (section == "series") "series" else "movie"
                    val pool = LinkedHashMap<String, Item>()
                    for (row in rows.orEmpty()) {
                        if (row.id == "hero" || row.card == "channel") continue
                        for (item in row.items) {
                            if (item.type == wanted && item.identity.isNotBlank() &&
                                !pool.containsKey(item.identity)) {
                                pool[item.identity] = item
                            }
                        }
                    }
                    if (pool.isEmpty()) {
                        homeAnsweredWithNothing(null)
                        return@load
                    }
                    loaded = true
                    presentFresh(deriveShelves(section, pool.values.toList()), started)
                }
            }
            return
        }
        api.load(profileId) { rows, error ->
            if (!current()) return@load
            if (rows == null) {
                loaded = false
                homeAnsweredWithNothing(error)
                return@load
            }
            loaded = true
            // A hub that cannot answer /app/v1/caps still earns the Live door from its own live row;
            // a hub that answered has already decided the bar's shape. Once known, the tab never
            // withdraws: a hub mid re-warm briefly answers with stale empty rows, and a tab that
            // keeps changing shape under the thumb is worse than one that arrives late.
            if (rows.any { it.id == "live" || it.card == "channel" }) liveSeen = true
            if (caps == null && liveSeen && !(barCaps?.live ?: false)) {
                // The earned door must appear on both surfaces at once: a Live stop in the bar with no
                // matching row in the rail is exactly how the two menus drifted apart before.
                barCaps = FeatureCaps(live = true, games = barCaps?.games ?: true)
                liveNav?.visibility = View.VISIBLE
                wirePillFocus()
                repaintLeftRail()
            }
            presentFresh(homeShelves(rows), started)
        }
    }

    /**
     * A fresh answer for the page, applied without moving the viewer. If the shelf set reads the same
     * as what is already painted, nothing is rebuilt at all; when only some rails moved, only those
     * rebind and the page keeps its scroll and the tile under the ring.
     */
    private fun presentFresh(library: List<BrowseRow>, started: Long) {
        val shelves = withTubeHome(library)
        showSkeleton(false)
        status.visibility = View.GONE
        val stamp = stampOf(shelves)
        if (stamp == shownStamp) {
            Log.i(TAG, "shelf-perf: ${sectionTag()} refresh unchanged ms=" +
                (android.os.SystemClock.elapsedRealtime() - started))
            return
        }
        val adapter = browseAdapter
        val alreadyShowing = adapter != null && adapter.itemCount > 0
        if (alreadyShowing && adapter != null && canUpdateInPlace(shelves)) {
            var moved = 0
            for (row in shelves) {
                if (!adapter.replaceShelf(row.id, row)) continue
                moved++
            }
            shownStamp = stamp
            Log.i(TAG, "shelf-perf: ${sectionTag()} refresh ms=" +
                (android.os.SystemClock.elapsedRealtime() - started) +
                " rails-updated=$moved/${shelves.size} kept-place=true")
            return
        }
        shownStamp = stamp
        present(shelves, keepPlace = alreadyShowing)
        Log.i(TAG, "shelf-perf: ${sectionTag()} refresh ms=" +
            (android.os.SystemClock.elapsedRealtime() - started) + " relaid=true rows=${shelves.size}")
    }

    /**
     * An ask that came back with nothing on it. A page already holding remembered shelves keeps them
     * and says what is late in counted words; only a page that has never had content prints a sentence.
     */
    private fun homeAnsweredWithNothing(error: String?) {
        showSkeleton(false)
        if (paintedFromMemory || tubeHome != null) {
            if (!paintedFromMemory) return
            api.sourceHealth { health ->
                if (isFinishing || isDestroyed || !paintedFromMemory) return@sourceHealth
                status.visibility = View.VISIBLE
                // Counted answers in the viewer's language. `timeout` — the word a socket threw, and the
                // word that used to sit alone in the middle of Home — says nothing about what is late or
                // how much of the library is still on its way.
                status.text = health?.label() ?: "Still asking the sources"
            }
            Log.i(TAG, "shelf-perf: ${sectionTag()} answered-nothing err=${error ?: "empty"} kept=memory")
            return
        }
        if (section.isNotBlank() && error == null) {
            showSectionEmpty()
            return
        }
        if (canDrawPlate()) {
            status.visibility = View.GONE
            showEmpty("The hub is not answering",
                error ?: "Check that the hub is awake, then try again.")
        } else {
            status.visibility = View.VISIBLE
            status.text = error?.takeIf { it.isNotBlank() } ?: "The hub is not answering"
        }
        // Nothing remembered and nothing answered: the placeholders go back up and the page asks again
        // on its own clock, so a source that was asleep fills the page without the viewer leaving it.
        if (homeTries < MAX_HOME_TRIES && shownStamp.isEmpty()) {
            homeTries++
            val asked = section
            Log.i(TAG, "shelf-perf: ${sectionTag()} retry=$homeTries/$MAX_HOME_TRIES in=${HOME_RETRY_MS}ms")
            clock.postDelayed({
                if (isFinishing || isDestroyed || section != asked || shownStamp.isNotEmpty()) return@postDelayed
                status.visibility = View.GONE
                showSkeleton(true)
                askHome(android.os.SystemClock.elapsedRealtime())
            }, HOME_RETRY_MS)
        }
    }
    /**
     * Compose one Home answer into the hero's slides and the shelves under it. A remembered set and a
     * fresh one come through this same function, so the page is built identically whichever of them
     * painted first — the viewer cannot tell a repaint from a first paint.
     */
    private fun homeShelves(rows: List<BrowseRow>): List<BrowseRow> {
        // Live has a whole tab and a wall of its own; the Home shelves are for films and shows,
        // so the old live strip is no longer parked on the front page.
        val others = rows.filter {
            it.id != "hero" && it.items.isNotEmpty() && it.id != "live" && it.card != "channel"
        }
        // Rank local + Bollywood/Hindi content first, respecting the user's locale.
        // This ensures Indian/Regional content appears at the top of Home for users who prefer it.
        val rankedOthers = rankByLocale(others)
        // The hub sometimes sends the hero as its own row and sometimes folds the featured
        // titles into the first shelf. Either way Home opens on a hero — the viewer's first
        // sight on this set is the featured title, never a bare shelf head. Its preview tiles
        // now live *inside* the HeroComponent, so the data source does not become a duplicate
        // Featured shelf below it.
        val maxSlides = app.theme.token("hero", "maxItems", 5.0).toInt().coerceAtLeast(1)
        // A slide with no artwork at all still gets a tile, but its selector square is an empty
        // dark hole — the blank tiles in the Featured strip. Only titles with real art become
        // slides; a hub row of artless items keeps its shelf but never becomes the hero.
        fun pickSlides(items: List<Item>) =
            items.filter { !it.backdrop.isNullOrBlank() || !it.poster.isNullOrBlank() }.take(maxSlides)
        val heroRow = rows.firstOrNull { it.id == "hero" }
        val shelves: List<BrowseRow>
        if (heroRow != null && heroRow.items.isNotEmpty()) {
            slides = pickSlides(heroRow.items)
            shelves = rankedOthers
        } else {
            val first = rankedOthers.firstOrNull()
            if (first == null) {
                slides = emptyList()
                shelves = rankedOthers
            } else {
                slides = pickSlides(first.items)
                // If the first shelf supplied the hero, do not draw that same row again under
                // it. The hero owns its compact previews; subsequent rows remain browse rows.
                shelves = rankedOthers.drop(1)
            }
        }
        // The console-style rail IS the home screen: two lonely tiles read as a broken strip,
        // while the reference's launch rail spans the screen. When the hub's featured row is
        // thin, the rail borrows the next titles the household actually has — real items, no
        // invention — and the shelf below still shows them in full. The dual-card pack needs
        // the same guarantee: two distinct titles, never one duplicated across both cards.
        if (app.theme.homeLayout.hero in setOf(HomeLayoutSpec.Hero.FOCUSED_HUB,
                HomeLayoutSpec.Hero.DUAL_CARDS,
                HomeLayoutSpec.Hero.GLASS_CARDS,
                HomeLayoutSpec.Hero.KIDS_STAGE) &&
            slides.size in 1 until maxSlides) {
            val seen = slides.mapTo(HashSet()) { it.identity.ifBlank { it.title } }
            for (row in rankedOthers) {
                if (slides.size >= maxSlides) break
                slides = slides + row.items.filter {
                    (!it.backdrop.isNullOrBlank() || !it.poster.isNullOrBlank()) &&
                        seen.add(it.identity.ifBlank { it.title })
                }.take(maxSlides - slides.size)
            }
        }
        return shelves
    }

    /**
     * Rank shelves so that local + Bollywood/Hindi content appears first, respecting the user's locale.
     * Uses the profile's language preferences to determine which content should be promoted.
     */
    private fun rankByLocale(rows: List<BrowseRow>): List<BrowseRow> {
        val viewer = try {
            com.scenix.tv.core.TubeProfile.context(app.app, profileId)
        } catch (_: Exception) { null } ?: return rows

        val prefLangs = viewer.languages.map { it.lowercase() }.toSet()
        if (prefLangs.isEmpty()) return rows

        // Languages that indicate local/Bollywood content preference.
        val localLanguages = setOf("hi", "ur", "pa", "bn", "mr", "gu", "ta", "te", "kn", "ml")
        val prefersLocal = prefLangs.any { localLanguages.contains(it) }

        if (!prefersLocal) return rows

        // Score each row: higher score = more relevant to the user's locale.
        fun rowScore(row: BrowseRow): Int {
            var score = 0
            for (item in row.items) {
                val langs = item.languages.map { it.lowercase() }.toSet()
                if (langs.intersect(prefLangs).isNotEmpty()) score += 3
                // Bollywood detection: title hints or genre keywords.
                val titleLower = item.title.lowercase()
                if (titleLower.contains("bollywood") || titleLower.contains("hindi") ||
                    titleLower.contains("indian")) score += 2
                // Check genres for Indian content signals.
                val genresText = item.genres.joinToString(" ").lowercase()
                if (genresText.contains("bollywood") || genresText.contains("hindi")) score += 1
            }
            return score
        }

        // Stable sort: rows with higher scores come first, preserving original order within equal scores.
        return rows.sortedByDescending { rowScore(it) }
    }

    /** Rebuild the ordered D-pad path after an optional pill action (such as Live TV) appears. */
    private fun wirePillFocus() {
        val stops = pillStops.filter { it.visibility == View.VISIBLE }
        if (stops.isEmpty()) return
        for (index in stops.indices) {
            stops[index].nextFocusLeftId = stops[(index - 1).coerceAtLeast(0)].id
            stops[index].nextFocusRightId = stops[(index + 1).coerceAtMost(stops.lastIndex)].id
        }
    }

    /**
     * A section arrives from the hub as one flat list, exactly as the web browse page finds it.
     * The shelves are the hub's own tags read back — newest, best-matched, best-rated, the genres
     * this section holds most, and the languages its titles actually carry. Nothing is invented:
     * every rail is titles the hub delivered, ordered by fields each item already sends.
     */
    private fun deriveShelves(kind: String, raw: List<Item>): List<BrowseRow> {
        val label = if (kind == "series") "Series" else "Movies"
        val byId = LinkedHashMap<String, Item>()
        for (it in raw) if (it.identity.isNotBlank() && !byId.containsKey(it.identity)) byId[it.identity] = it
        val items = ArrayList(byId.values)
        val maxSlides = app.theme.token("hero", "maxItems", 5.0).toInt().coerceAtLeast(1)
        slides = items.filter { !it.backdrop.isNullOrBlank() }
            .sortedByDescending { it.match + if (it.isNew) 20 else 0 }
            .take(maxSlides)
        val out = ArrayList<BrowseRow>()
        // HeroComponent owns the selected title's previews. A top-level Featured row would make
        // the same items look like a second browse shelf and would give them a conflicting OK
        // action, so it is deliberately not added to [out].
        // A rail shows eighteen tiles; `total` says what the shelf really holds, so See all appears
        // exactly when titles are waiting off-rail — and opens them.
        fun add(id: String, title: String, pool: List<Item>) {
            if (pool.size < 6) return
            out.add(BrowseRow(id, title, "poster", pool.take(18), pool.size))
        }
        add("trending", "Trending now", items.sortedByDescending { it.match })
        val news = items.filter { it.isNew }.ifEmpty { items }.sortedByDescending { it.addedAt }
        add("recent", "New on $label", news)
        add("top-rated", "Top rated", items.filter { it.rating > 0 }.sortedByDescending { it.rating })
        // The genres this section has the most depth in.
        val counts = LinkedHashMap<String, Int>()
        for (it in items) for (g in it.genres) if (g.isNotBlank()) counts[g] = (counts[g] ?: 0) + 1
        for ((g, n) in counts.entries.sortedByDescending { it.value }.take(6)) {
            if (n >= 8) add("genre:$g", g, items.filter { it.genres.contains(g) }.sortedByDescending { it.match })
        }
        // Indian households browse by language; the shelves come straight off each item's own tags.
        for (lang in listOf("Hindi", "Telugu", "Tamil", "Malayalam", "Kannada", "Bengali", "Marathi")) {
            val pool = items.filter { it.languages.any { l -> l.contains(lang, ignoreCase = true) } }
            if (pool.size >= 8) add("lang:$lang", "Top $lang $label", pool.sortedByDescending { it.rating * 10 + it.match / 10 })
        }
        // A kid section holds a handful of titles, and every gate above reads a rail of four as too
        // thin to print — the tab then showed a hero over an empty page. When nothing else passes,
        // the section prints itself whole rather than showing a blank below the hero (owner round 7).
        if (out.isEmpty() && items.isNotEmpty()) {
            out.add(BrowseRow("all", "All $label", "poster", items.take(18), items.size))
        }
        return out
    }

    /** Put a finished set of shelves on screen: hero, stage, rails, rotation and first focus. */
    /**
     * What a fresh standalone install sees: this TV has no hub, no add-ons and therefore no titles.
     * The screen says that in one sentence and gives the only two ways forward, instead of a black
     * page behind a nav bar (which is what standalone used to be).
     */
    private fun showEmptyState() {
        showSkeleton(false)
        status.visibility = View.GONE
        val shell = shellView ?: return
        val standalone = app.prefs.backendChoice() == Prefs.BACKEND_STANDALONE
        val panel = emptyPanel ?: buildEmptyPanel().also {
            emptyPanel = it
            shell.addView(it, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        val title = panel.getChildAt(0) as? TextView
        val body = panel.getChildAt(1) as? TextView
        title?.text = if (standalone) "This TV is running on its own"
        else "This hub has no titles to show"
        body?.text = if (standalone) {
            // Standalone owns the playback backend, but it deliberately does not pretend its local API
            // is a browser control centre.  Sending an owner to the TV address produced a JSON 404 and
            // made a working native Sources screen look broken.
            "Scenix is the backend on this TV. If its shelves are still empty, check the add-on list " +
                "and network in Settings → Sources. Standalone does not host browser management; pair " +
                "a Hub when you want to manage this household from a phone or computer."
        }
        else
            "The hub is reachable, but its shelves are empty. Add an add-on to the hub in Settings, or " +
                "check that its library has finished its first scan — or open its address on a " +
                "computer, where typing is not done with a remote."
        panel.visibility = View.VISIBLE
        panel.getChildAt(2)?.post { panel.getChildAt(2)?.requestFocus() }
    }

    private fun buildEmptyPanel(): LinearLayout {
        val theme = app.theme
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(theme.bg)
            setPadding(theme.px(80f), 0, theme.px(80f), theme.px(60f))
            visibility = View.GONE
        }
        panel.addView(Views.text(app, "h1", 40f, theme.ink, "", bold = true,
            gravity = Gravity.CENTER))
        panel.addView(Views.text(app, "sub", 22f, theme.ink2, "", gravity = Gravity.CENTER,
            maxLines = 3), LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(18f) })
        val actions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }
        fun action(label: String, primary: Boolean, click: () -> Unit): View {
            val row = Views.text(app, "button", 21f,
                if (primary) theme.onBrand else theme.ink, label, bold = true,
                gravity = Gravity.CENTER)
            row.setPadding(theme.px(26f), theme.px(13f), theme.px(26f), theme.px(13f))
            row.background = if (primary) Views.rounded(theme.brand, theme.radius("button", 6f))
            else Views.rounded(theme.surface, theme.radius("button", 6f), theme.px(1f), theme.line)
            row.isFocusable = true
            row.isClickable = true
            row.contentDescription = label
            Focus.attach(row, row, app, theme.radius("button", 6f), scale = false, elevate = false,
                onClick = click)
            return row
        }
        actions.addView(action("Open Settings", primary = true) {
            startActivity(Intent(this, SettingsActivity::class.java)
                .putExtra(SettingsActivity.EXTRA_PROFILE, profileId))
        })
        actions.addView(action("Connect a hub", primary = false) {
            startActivity(Intent(this, MainActivity::class.java).putExtra("setup", true))
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginStart = theme.px(20f) })
        panel.addView(actions, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(30f) })
        return panel
    }

    private fun present(incoming: List<BrowseRow>, keepPlace: Boolean = false) {
        // `debug.scenix.abl=rows=4` puts fewer shelves on Home. Same page, same tiles, fewer rows —
        // it is how the per-frame cost of the composition gets measured against its row count.
        val cap = PerfProbe.ablateInt("rows", 0)
        val shelves = if (cap > 0) incoming.take(cap) else incoming
        // Where the viewer was standing, so a background answer that changes the page does not move them.
        val manager = list.layoutManager as? LinearLayoutManager
        val anchorPos = manager?.findFirstVisibleItemPosition() ?: -1
        val anchorTop = if (manager != null && anchorPos >= 0) {
            manager.findViewByPosition(anchorPos)?.top ?: 0
        } else 0
        // A reachable backend with nothing in it is not a black page. Standalone with no add-ons
        // is the common case for a first install, so it explains itself and offers the one useful
        // action instead of leaving the viewer on an unexplained empty Home.
        if (slides.isEmpty() && shelves.isEmpty()) {
            showEmptyState()
            return
        }
        emptyPanel?.visibility = View.GONE
        hideSectionEmpty()
        showSkeleton(false)
        status.visibility = View.GONE
        hideEmpty()
        heroPos = 0
        heroItem = slides.firstOrNull()
        stage?.show(heroItem?.backdrop ?: heroItem?.poster
            ?: shelves.firstOrNull()?.items?.firstOrNull()?.backdrop)
        // The ring's stop, taken while its view is still attached: the swap below recycles every
        // holder, and the keep-place path hands focus back from this descriptor when the swap
        // leaves the ring nowhere.
        val carriedSeed = if (keepPlace) captureFocusSeed() else null
        val adapter = BrowseAdapter(heroItem, ArrayList(shelves))
        browseAdapter = adapter
        list.adapter = adapter
        if (keepPlace && manager != null && anchorPos >= 0) {
            // A background answer relaid the page; the viewer stays exactly where they had scrolled.
            manager.scrollToPositionWithOffset(anchorPos, anchorTop)
        }
        shownStamp = stampOf(shelves)
        lastSlideIds = slides.map { it.identity }
        list.post { updateBrandFade() }
        list.postDelayed({ updateBrandFade() }, 600)
        // The billboard follows its own embedded preview tiles. It does not run by itself: a timer
        // that rotated while the viewer walked the shelves re-rendered the stage mid-step, which
        // read as lag and fought focus.
        clock.removeCallbacks(rotateHero)
        rotationPaused = true
        if (keepPlace) {
            // A background answer redrawd the page; it does not move the ring. The viewer keeps the row
            // they had scrolled to and the tile their thumb was already on.
            //
            // The swap above recycled the holder the ring lived on, so this promise needs keeping
            // in code, not only in words: when the swap left no focus behind, hand the ring back to
            // the stop the viewer stood on moments ago instead of returning a ringless page.
            if (currentFocus == null) {
                restoreHomeFocus(carriedSeed, android.os.SystemClock.elapsedRealtime())
            }
            return
        }
        // Home opens on the billboard's Play button, the way a streaming service does: it is always
        // fully on screen, and LEFT/RIGHT on it walks the carousel. Landing on a Featured tile
        // instead meant that on a zoomed stage pack the rail was not laid out yet and focus was lost
        // altogether — no ring, no key handling, a "frozen" hero.
        //
        // The first attempt is not enough: the stage trailer binds a beat later and re-binds the
        // hero, which drops the ring it had just been given. Keep re-asserting focus until the
        // viewer touches the remote, and never fight a key they have already pressed.
        val homeAt = android.os.SystemClock.elapsedRealtime()
        list.postDelayed(object : Runnable {
            var tries = 0
            override fun run() {
                if (lastKeyAt > homeAt) return
                val held = currentFocus
                if (held == null || !isInside(list, held)) {
                    adapter.focusFirstSlide()
                    val landed = currentFocus
                    if (landed == null || !isInside(list, landed)) {
                        // The profile gate is a tap, so Home can open in touch mode. A TV target
                        // refuses focus there; make the landing control an exception for this one
                        // request instead of leaving Home with no ring and a frozen hero.
                        val target = adapter.heroPlay ?: firstFocusable(list)
                        if (target?.isInTouchMode == true && !target.isFocusableInTouchMode) {
                            target.isFocusableInTouchMode = true
                        }
                        target?.requestFocus()
                    }
                }
                if (++tries < 10) list.postDelayed(this, 600)            }
        }, 400)
    }

    /** Quiet placeholder rails while the hub thinks, instead of a sentence on a black page. */
    private fun showSkeleton(on: Boolean) {
        val host = contentRoot ?: return
        if (!on) {
            skeleton?.let { host.removeView(it) }
            skeleton = null
            return
        }
        if (skeleton != null) return
        val theme = app.theme
        val box = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            // The placeholder page mirrors the real one: a billboard band where the hero sits and rails
            // below it. It used to start far enough down that the placeholders sat under the fold, which
            // is why a slow load looked like a blank page rather than a page building.
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(theme.gutter, theme.px(120f), theme.gutter, 0)
        }
        val cardW = theme.px(220f)
        val artH = theme.px(320f)
        val hair = maxOf(1, theme.px(1f))
        box.addView(View(this).apply {
            background = Views.rounded(theme.surface, theme.radius("hero", 14f), hair, theme.line)
        }, android.widget.LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(280f)
        ).apply { bottomMargin = theme.px(34f) })
        for (r in 0 until 2) {
            box.addView(View(this).apply { background = Views.rounded(theme.surface, theme.px(6f)) },
                android.widget.LinearLayout.LayoutParams(theme.px(300f), theme.px(20f)).apply {
                    bottomMargin = theme.px(14f)
                })
            val rail = android.widget.LinearLayout(this).apply {
                orientation = android.widget.LinearLayout.HORIZONTAL
            }
            val across = ((resources.displayMetrics.widthPixels - theme.gutter * 2 + theme.px(24f)) /
                (cardW + theme.px(24f))).coerceAtLeast(3)
            for (c in 0 until across) rail.addView(View(this).apply {
                background = Views.rounded(
                    theme.surface2, theme.radius("card", 6f), theme.px(1f), theme.line,
                )
            }, android.widget.LinearLayout.LayoutParams(cardW, artH).apply { marginEnd = theme.px(24f) })
            box.addView(rail, android.widget.LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, artH
            ).apply { bottomMargin = theme.px(30f) })
        }
        skeleton = box
        host.addView(box, ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
        box.animate().alpha(0.45f).setDuration(900).withEndAction(object : Runnable {
            override fun run() {
                if (skeleton !== box || isFinishing || isDestroyed) return
                box.animate().alpha(1f).setDuration(900).withEndAction(this).start()
            }
        }).start()
    }

    override fun onResume() {
        super.onResume()
        if (::profileId.isInitialized && profileId.isNotBlank()) {
            libraryWatcher.resume(api.libraryViewer(profileId))
            leftRail?.setEntries(railEntries())
            immichIdle.resume()
        }
        // Every route out of Home — Detail, the player, Settings, profiles, search, sections —
        // pauses this activity, and every one of them owes the viewer the ring they left with.
        // The framework keeps it only while the view under it survives; the save made in
        // [onPause] and the restore below make that promise hold on every theme and device.
        val seed = departureSeed
        departureSeed = null
        restoreHomeFocus(seed, android.os.SystemClock.elapsedRealtime())
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        immichIdle.touch()
    }

    override fun onPause() {
        // Save the ring's stop before this page leaves the screen, named by identity so a later
        // redraw can still find it. Saved here rather than in each caller because every route out
        // of Home passes through this one method.
        departureSeed = captureFocusSeed()
        immichIdle.pause()
        libraryWatcher.pause()
        super.onPause()
    }

    override fun onDestroy() {
        clock.removeCallbacks(rotateHero)
        super.onDestroy()
    }

    // -------------------------------------------------------------------------
    // The ring carried across a pause
    //
    // Two things routinely take the ring away on the way back to Home, and neither is a theme
    // matter: a refresh that relaid the page underneath the viewer recycles every holder, so the
    // focused view is detached and the framework has nothing to hand back; and a device that
    // simply drops the window's focus on a return trip leaves the remote holding nothing at all.
    // Both defects live on the path every pack shares, which is why Dark and Ember showed them
    // alike. The remedy is one save/restore pair that names the spot by identity — a row id plus
    // a tile identity, a slide index, or a labelled stop — never by a pack-private view id, so
    // every theme family restores the same way.
    // -------------------------------------------------------------------------

    /** Where the ring stood when this page left the screen, described by identity. */
    private var departureSeed: FocusSeed? = null

    /**
     * Describe where the ring stands right now, by identity rather than by view. Null when
     * nothing holds focus, so a later resume knows there was no spot to bring back.
     */
    private fun captureFocusSeed(): FocusSeed? {
        val held = currentFocus ?: return null
        if (isInside(topBarView, held)) return FocusSeed.Stop(labelOf(held))
        val rail = leftRail
        if (rail != null && rail.isOpen && isInside(rail, held)) return FocusSeed.Stop(labelOf(held))
        val adapter = browseAdapter ?: return null
        val heroAt = if (adapter.heroRoot != null) 0 else -1
        for (i in 0 until list.childCount) {
            val child = list.getChildAt(i)
            if (child == null || !isInside(child, held)) continue
            val pos = list.getChildAdapterPosition(child)
            if (pos == RecyclerView.NO_POSITION) continue
            if (heroAt >= 0 && pos == heroAt) return FocusSeed.Billboard(heroPos)
            val row = adapter.shelfRows().getOrNull(pos - if (heroAt >= 0) 1 else 0) ?: continue
            val holder = list.findViewHolderForAdapterPosition(pos) as? ShelfHolder ?: continue
            return FocusSeed.Tile(row.id, tileUnder(holder.rail, held))
        }
        return null
    }

    /**
     * The identity of the tile under [view] inside a row rail; empty when the tile is a row
     * affordance — a See all tile — that carries no identity of its own.
     */
    private fun tileUnder(rail: RecyclerView, view: View): String {
        for (i in 0 until rail.childCount) {
            val tile = rail.getChildAt(i)
            if (tile == null || !isInside(tile, view)) continue
            val card = rail.getChildViewHolder(tile) as? ShelfCardHolder
            return card?.item?.identity.orEmpty()
        }
        return ""
    }

    /**
     * The accessible name of a stop: its content description, or the text it displays. Both belong
     * to the pack's own vocabulary and never to a view id, so a saved label still finds its stop
     * after the chrome has been redrawn.
     */
    private fun labelOf(view: View): String =
        view.contentDescription?.toString()?.trim()?.takeIf { it.isNotEmpty() }
            ?: (view as? TextView)?.text?.toString()?.trim().orEmpty()

    /**
     * Put the ring back on [seed]'s stop. True when this attempt landed focus, so the caller
     * stops; false when the page no longer holds anything that matches, and the caller either
     * retries or falls through to the defined default.
     */
    private fun applyFocusSeed(seed: FocusSeed): Boolean = when (seed) {
        is FocusSeed.Billboard -> {
            // The surface picks its own entry stop per family, exactly as a cold open does.
            focusFeatured(seed.position.coerceIn(0, maxOf(0, slides.lastIndex)))
            val hero = browseAdapter?.heroRoot
            val held = currentFocus
            hero != null && held != null && isInside(hero, held)
        }
        is FocusSeed.Stop -> findStop(seed.label)?.requestFocus() == true
        is FocusSeed.Tile -> focusTile(seed)
    }

    /**
     * Bring the ring back to a saved tile. The row is scrolled into view first, then the tile is
     * found by identity inside the row's rail; a tile parked outside the rail's viewport is
     * reached by scrolling its slot into view for the next attempt.
     */
    private fun focusTile(seed: FocusSeed.Tile): Boolean {
        val adapter = browseAdapter ?: return false
        val at = adapter.shelfRows().indexOfFirst { it.id == seed.rowId }
        if (at < 0) return false
        val pos = at + (if (adapter.heroRoot != null) 1 else 0)
        list.scrollToPosition(pos)
        val holder = list.findViewHolderForAdapterPosition(pos) as? ShelfHolder ?: return false
        val rail = holder.rail
        if (seed.identity.isEmpty()) {
            // The saved tile was a row affordance with no identity of its own; its first tile
            // stands in for it, the same stand-in a vanished row gets in [rowHidden].
            val first = rail.takeIf { it.childCount > 0 }?.getChildAt(0)
            return first?.requestFocus() == true
        }
        for (i in 0 until rail.childCount) {
            val tile = rail.getChildAt(i)
            if (tile == null) continue
            val card = rail.getChildViewHolder(tile) as? ShelfCardHolder
            if (card?.item?.identity == seed.identity) return tile.requestFocus()
        }
        val slot = (rail.adapter as? ShelfAdapter)?.slotOf(seed.identity) ?: return false
        rail.scrollToPosition(slot)
        return false
    }

    /**
     * Find a chrome stop by its accessible label, searching the top bar first and then the left
     * rail. Falls back to the pack's named anchor, so a resume never leaves the ring nowhere.
     */
    private fun findStop(label: String): View? {
        if (label.isNotEmpty()) {
            findByLabel(topBarView, label)?.let { return it }
            findByLabel(leftRail, label)?.let { return it }
        }
        return navAnchor
    }

    private fun findByLabel(root: View?, label: String): View? {
        if (root == null) return null
        val described = root.contentDescription?.toString()?.trim()
        val shownText = (root as? TextView)?.text?.toString()?.trim()
        if (root.isFocusable && (described == label || shownText == label)) return root
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) {
                findByLabel(root.getChildAt(i), label)?.let { return it }
            }
        }
        return null
    }

    /**
     * Give the ring back after this page returns to the front. Mirrors the fresh-load defence in
     * [present]: retry while a relaid page settles, yield the moment the remote answers again,
     * and land on the defined default — the billboard's own entry stop — when the saved spot is
     * gone, so a resumed page never leaves the remote holding nothing.
     */
    private fun restoreHomeFocus(seed: FocusSeed?, startedAt: Long, tries: Int = 0) {
        if (isFinishing || isDestroyed || !::list.isInitialized) return
        if (lastKeyAt > startedAt) return
        val held = currentFocus
        if (seed == null && held != null) return
        if (seed != null && applyFocusSeed(seed)) return
        if (tries < 10) {
            list.postDelayed({ restoreHomeFocus(seed, startedAt, tries + 1) }, 60)
            return
        }
        if (currentFocus == null) landOnDefaultHome()
    }

    /** The defined default landing: the same stop a cold open of Home reaches. */
    private fun landOnDefaultHome() {
        val adapter = browseAdapter
        if (adapter?.focusFirstSlide() == true) return
        val target = adapter?.heroPlay ?: firstFocusable(list)
        if (target?.isInTouchMode == true && !target.isFocusableInTouchMode) {
            target.isFocusableInTouchMode = true
        }
        if (target?.requestFocus() != true) navAnchor?.requestFocus()
    }

    private fun firstFocusable(parent: ViewGroup): View? {
        for (i in 0 until parent.childCount) {
            val c = parent.getChildAt(i)
            if (c.isFocusable && c.visibility == View.VISIBLE) return c
            if (c is ViewGroup) firstFocusable(c)?.let { return it }
        }
        return null
    }

    /**
     * True when the hero actually exposes a preview strip with a tile for every slide. The strip
     * is built only for a multi-slide hero, so a single-slide billboard must not pretend DOWN can
     * enter it.
     */
    private fun hasHeroSelector(): Boolean =
        slides.size > 1 && browseAdapter?.heroSelector?.visibility == View.VISIBLE

    /** Move focus to this structural Home surface's entry point for a slide. */
    private fun focusFeatured(pos: Int, tries: Int = 0) {
        val component = browseAdapter?.homeSurface() ?: return
        // This route is normally fully laid out. Posting it unconditionally meant a rapid DOWN,
        // DOWN from the pill saw the pill twice and dropped the second intent. Take focus in this
        // frame whenever possible; only a cold/rebound hero needs the short layout retry.
        if (component.focusEntry(pos)) return
        if (tries < 8) component.root.postDelayed({ focusFeatured(pos, tries + 1) }, 32L)
    }

    /**
     * A pill tab. Movies and Series are this same page filtered to one section — the bar stays on
     * screen and one LEFT/RIGHT walks the whole app — so the tab re-enters Home rather than opening
     * a separate grid screen.
     */
    private fun goTab(tab: String) {
        if (tab == section) {
            list.smoothScrollToPosition(0)
            return
        }
        startActivity(
            Intent(this, BrowseActivity::class.java)
                .putExtra(EXTRA_PROFILE, profileId)
                .putExtra(EXTRA_TAB, tab)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        )
        // Section switches rebuild the page; the new one rises under the old instead of snapping.
        overridePendingTransition(R.anim.scenix_enter, R.anim.scenix_exit)
    }

    /** A full-list page for one shelf: the hub's row by id, or a search for a derived shelf's tag. */
    /**
     * The hub has taken a shelf off this profile's Home. The page drops it where it stands and hands
     * focus to the shelf that took its place, so the remote is never left holding a view that has
     * just left the page.
     */
    private fun rowHidden(rowId: String) {
        val adapter = browseAdapter ?: return
        val pos = adapter.dropShelf(rowId)
        if (pos < 0) return
        list.post {
            val holder = list.findViewHolderForAdapterPosition(pos) as? ShelfHolder
            val stop = holder?.rail?.takeIf { it.childCount > 0 }?.getChildAt(0)
            (stop ?: list).requestFocus()
            // The row that left re-laid the whole page out, and the tile that took its place slid up
            // while the glass was already standing where that tile used to be. Once the page settles,
            // the slab goes back onto the tile that holds focus.
            list.postDelayed({ GlassKit.reseatSlab(list, app) }, 340)
        }
    }

    private fun openRowFull(row: BrowseRow) {
        if (row.id == TubeRows.HOME_ROW) {
            startActivity(Intent(this, YouTubeActivity::class.java)
                .putExtra(YouTubeActivity.EXTRA_PROFILE, profileId))
            return
        }
        val id = row.id
        // Derived section shelves (trending, new, top-rated) are orderings of the whole section —
        // their See all is the section's own full grid.
        if (section.isNotBlank() && (id == "trending" || id == "recent" || id == "top-rated")) {
            startActivity(
                Intent(this, SectionActivity::class.java)
                    .putExtra(SectionActivity.EXTRA_PROFILE, profileId)
                    .putExtra(SectionActivity.EXTRA_SECTION, section)
            )
            return
        }
        if (id.startsWith("genre:")) {
            startActivity(
                Intent(this, SectionActivity::class.java)
                    .putExtra(SectionActivity.EXTRA_PROFILE, profileId)
                    .putExtra(SectionActivity.EXTRA_GENRE, row.title)
                    .putExtra(SectionActivity.EXTRA_TITLE, row.title)
            )
            return
        }
        if (id.startsWith("lang:")) {
            startActivity(
                Intent(this, SectionActivity::class.java)
                    .putExtra(SectionActivity.EXTRA_PROFILE, profileId)
                    .putExtra(SectionActivity.EXTRA_QUERY, id.substringAfter(':'))
                    .putExtra(SectionActivity.EXTRA_TITLE, row.title)
            )
            return
        }
        startActivity(
            Intent(this, SectionActivity::class.java)
                .putExtra(SectionActivity.EXTRA_PROFILE, profileId)
                .putExtra(SectionActivity.EXTRA_SECTION, id)
        )
    }

    /** A live tile is a channel, not a title page: pressing it tunes it. */
    private fun openLive(item: Item) {
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra(PlayerActivity.EXTRA_PROFILE, profileId)
                .putExtra(PlayerActivity.EXTRA_IDENTITY, item.identity)
                .putExtra(PlayerActivity.EXTRA_TYPE, "channel")
                .putExtra(PlayerActivity.EXTRA_TITLE, item.title)
                .putExtra(PlayerActivity.EXTRA_POSTER, item.poster.orEmpty())
        )
    }

    private fun openDetail(item: Item) {
        if (item.isTubeVideo) {
            startActivity(PlayerActivity.tubeIntent(this, profileId, item))
            return
        }
        startActivity(
            Intent(this, DetailActivity::class.java)
                .putExtra(DetailActivity.EXTRA_PROFILE, profileId)
                .putExtra(DetailActivity.EXTRA_IDENTITY, item.identity)
                .putExtra(DetailActivity.EXTRA_TITLE, item.title)
        )
    }

    /**
     * The billboard's Play button. A hero is the biggest Play in the product, so it starts the film
     * (or the remembered episode of a series) instead of opening another page to press Play again.
     * The player resolves the copy itself from identity; the tile only supplies where to resume.
     */
    private fun playItem(item: Item) {
        val p = item.progress
        val series = item.type == "series"
        val season = p?.episode?.season ?: if (series) 1 else 0
        val episode = p?.episode?.episode ?: if (series) 1 else 0
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra(PlayerActivity.EXTRA_PROFILE, profileId)
                .putExtra(PlayerActivity.EXTRA_IDENTITY, item.identity)
                .putExtra(PlayerActivity.EXTRA_TYPE, item.type)
                .putExtra(PlayerActivity.EXTRA_TITLE, item.title)
                .putExtra(PlayerActivity.EXTRA_SEASON, season)
                .putExtra(PlayerActivity.EXTRA_EPISODE, episode)
                .putExtra(PlayerActivity.EXTRA_POSITION_MS, p?.positionMs ?: 0L)
                .putExtra(PlayerActivity.EXTRA_MATURITY, item.maturity)
                .putExtra(PlayerActivity.EXTRA_POSTER, item.poster.orEmpty())
                .putExtra(PlayerActivity.EXTRA_BACKDROP, item.backdrop.orEmpty())
                .putExtra(PlayerActivity.EXTRA_LOGO, item.logo.orEmpty())
        )
    }

    private inner class BrowseAdapter(
        private val hero: Item?,
        private val shelves: MutableList<BrowseRow>,
    ) : RecyclerView.Adapter<RecyclerView.ViewHolder>() {

        var heroPlay: View? = null
            private set
        var heroRoot: View? = null
            private set
        private var heroHolder: HeroHolder? = null
        /** Some surfaces expose an integrated selector rail; Netflix deliberately does not. */
        val heroSelector: View? get() = heroHolder?.surface?.selectorRoot

        fun homeSurface(): HomeSurface? = heroHolder?.surface

        /** Each composition chooses its own entry stop: Apple preview, Netflix Play or PS5 tile. */
        fun focusFirstSlide(): Boolean = heroHolder?.surface?.focusEntry(heroPos) ?: false

        fun heroVideo(): android.widget.VideoView? = heroHolder?.surface?.videoView

        fun heroSubs(): TextView? = heroHolder?.surface?.subtitleView

        fun showSlide(pos: Int) {
            heroPos = pos.coerceIn(0, slides.size - 1)
            heroHolder?.let { renderHero(it) }
        }

        /**
         * Takes a shelf off Home once the hub has agreed to hide it. The page is edited in place
         * rather than reloaded: a rebuild would throw away the viewer's place on the page because
         * one row left it. Answers with the adapter position that now holds the next row, so the
         * caller can move focus to something that still exists, or -1 when this page has no such row.
         */
        fun dropShelf(rowId: String): Int {
            val at = shelves.indexOfFirst { it.id == rowId }
            if (at < 0) return -1
            shelves.removeAt(at)
            val first = if (hero != null) 1 else 0
            notifyItemRemoved(at + first)
            notifyItemRangeChanged(first, shelves.size)
            return (at + first).coerceAtMost(itemCount - 1)
        }

        /** The rails this page is holding, in order. A refresh compares against these before it touches anything. */
        fun shelfIds(): List<String> = shelves.map { it.id }

        fun shelfRows(): List<BrowseRow> = shelves

        fun putTubeHome(row: BrowseRow) {
            if (shelves.any { it.id == row.id }) {
                replaceShelf(row.id, row)
                return
            }
            shelves.add(0, row)
            notifyItemInserted(if (hero != null) 1 else 0)
            heroHolder?.surface?.setChips(shelves.map { it.id to it.title })
        }

        /**
         * Pour a fresh rail into the slot that already holds it. Only that one row rebinds: the page's
         * scroll position, the billboard, and the tile under the ring are not touched, so an update that
         * arrives while the viewer is walking the shelves is felt as new titles appearing, not as Home
         * rebuilding itself under their feet.
         */
        fun replaceShelf(rowId: String, next: BrowseRow): Boolean {
            val at = shelves.indexOfFirst { it.id == rowId }
            if (at < 0) return false
            if (stampOf(listOf(shelves[at])) == stampOf(listOf(next))) return false
            shelves[at] = next
            notifyItemChanged(at + (if (hero != null) 1 else 0))
            return true
        }

        override fun getItemCount(): Int = (if (hero != null) 1 else 0) + shelves.size

        override fun getItemViewType(position: Int): Int =
            if (hero != null && position == 0) TYPE_HERO else TYPE_SHELF

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder =
            PerfProbe.span("browse.createVH type=$viewType", 3.0) { createVH(parent, viewType) }

        private fun createVH(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            val theme = app.theme
            return if (viewType == TYPE_HERO) {
                // The typed pack contract selects a complete structural surface, not merely a
                // paint treatment.  Its callbacks are the stable Browse responsibilities shared
                // by every family: routes, the one active title index, and profile identity.
                val surface = HomeSurfaceFactory.create(
                    this@BrowseActivity,
                    app,
                    HomeSurfaceCallbacks(
                        onPlay = ::playItem,
                        onOpen = ::openDetail,
                        onFavourite = { item ->
                            // The hero answers a hold with the same sheet as a shelf card, so the
                            // confirmation is identical wherever the ring happens to be standing.
                            // Its own Continue row is left to the shelves: the billboard is built
                            // from the featured titles, and a slide that left watching would sit
                            // under the viewer's eye until the page reloaded.
                            CardActions.holdSheet(
                                this@BrowseActivity, app, api, profileId, item,
                                canDismissContinue = false,
                            )
                        },
                        onSelected = ::onSlideFocused,
                        onStep = ::stepHero,
                        onHeroFocused = ::onChromeFocused,
                        // A composition's own strip (Kids tabs, the console category line) names the
                        // same shared route ids as the rail, so one resolver answers all of them and no
                        // page invents its own subset of the destinations.
                        onSection = { target -> railGo(target) },
                        onProfile = {
                            startActivity(
                                Intent(this@BrowseActivity, ProfilesActivity::class.java)
                                    .putExtra(ProfilesActivity.EXTRA_FROM_BROWSE, true)
                            )
                        },
                        onSearch = {
                            startActivity(
                                Intent(this@BrowseActivity, SearchActivity::class.java)
                                    .putExtra(SearchActivity.EXTRA_PROFILE, profileId)
                            )
                        },
                        onSettings = {
                            startActivity(
                                Intent(this@BrowseActivity, SettingsActivity::class.java)
                                    .putExtra(SettingsActivity.EXTRA_PROFILE, profileId)
                            )
                        },
                        onShelf = { shelfId ->
                            // A Clean chip is a shortcut into the real page below, not a fake tab.
                            val index = shelves.indexOfFirst { it.id == shelfId }
                            if (index >= 0) {
                                list.smoothScrollToPosition(index + (if (hero != null) 1 else 0))
                            }
                        },
                        section = this@BrowseActivity.section,
                        // Same gate as the bar and the rail: a lite build has no games screens to
                        // open, whatever the hub says about its add-ons.
                        showsLive = effectiveCaps().live,
                        showsGames = effectiveCaps().games && BuildConfig.FEATURE_GAMES,
                    ),
                )
                surface.root.layoutParams = RecyclerView.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    heroSlotHeight(surface.preferredHeightPx),
                )
                // Clean and Kids headers print the household's name and face in their own corner;
                // surfaces without a header cluster ignore the update.
                api.profiles { people, _ ->
                    if (isFinishing || isDestroyed) return@profiles
                    val me = people?.firstOrNull { it.id == profileId } ?: return@profiles
                    surface.setProfile(
                        me.name,
                        if (me.avatar.isNotBlank()) api.absolute(me.avatar) else null,
                    )
                }
                HeroHolder(surface)
            } else {
                val box = LinearLayout(this@BrowseActivity).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                    // More breathing room between shelves for a cleaner, less congested layout.
                    setPadding(0, theme.space("railTopGap", 28f), 0, 0)
                }
                // Packs that print rails on a light wallpaper override these two colours in the
                // pack JSON; every other pack keeps reading them in its own ink.
                val head = Views.text(app, "rowTitle", 28f, theme.colorOr("rowInk", theme.ink), "", bold = true)
                head.setPadding(theme.gutter, 0, theme.gutter, theme.px(18f))
                box.addView(head, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
                val rail = RailView(this@BrowseActivity).apply {
                    layoutManager = LinearLayoutManager(this@BrowseActivity, LinearLayoutManager.HORIZONTAL, false)
                    setHasFixedSize(true)
                    // `abl=norecycle` puts the page back the way it ran before this fix: every rail
                    // keeps its own private tile pool and a deep off-screen cache, and bindVH below
                    // throws its adapter away on each pass. One build, both behaviours, so the panel
                    // can be measured with one variable changed at a time.
                    // `abl=ownpool` puts every rail back on its OWN tile pool instead of the shared
                    // one. Sharing is what lets a tile built for one rail serve another without being
                    // rebuilt — but it also means a rail entering a tile re-binds a holder that was
                    // showing a different row, and the panel measured that as rail-scroll jank going
                    // up. Both shapes are kept measurable until the numbers say which wins.
                    if (!noRecycle && !ownPool) setRecycledViewPool(railPool)
                    setItemViewCacheSize(PerfProbe.ablateInt("railcache", if (noRecycle) 16 else 4))
                    itemAnimator = null
                    isNestedScrollingEnabled = false
                    // 44px of clear space lets a lifted, glowing lockup remain fully visible;
                    // the former 18px top inset clipped focus so it looked like an underline.
                    setPadding(theme.gutter, theme.space("railGlowPad", 44f), theme.gutter, theme.space("railGlowPad", 44f))
                    clipToPadding = false
                    clipChildren = false
                    // The focused tile's glass slab steps out while this rail is moving and comes
                    // back to the tile holding focus when it settles (GlassKit.slabScrolling): a
                    // lens re-bends the poster under it every frame, which the panel cannot pay for
                    // a tile that is on its way past.
                    addOnScrollListener(object : RecyclerView.OnScrollListener() {
                        override fun onScrollStateChanged(rv: RecyclerView, state: Int) {
                            GlassKit.slabScrolling(rv, app, state != RecyclerView.SCROLL_STATE_IDLE)
                        }
                    })
                }
                box.addView(rail, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
                ShelfHolder(box, head, rail)
            }
        }

        override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) =
            PerfProbe.span("browse.bindVH pos=$position", 3.0) { bindVH(holder, position) }

        private fun bindVH(holder: RecyclerView.ViewHolder, position: Int) {
            if (holder is HeroHolder) {
                if (slides.isEmpty()) return
                heroHolder = holder
                renderHero(holder)
                heroPlay = holder.surface.primaryControl
                heroRoot = holder.surface.root
                // A PS5-style surface owns its compact context strip; it becomes the return
                // anchor rather than receiving a hidden/legacy host navbar target.
                holder.surface.navigationAnchor?.let { navAnchor = it }
                holder.surface.setNextFocusUp(
                    (holder.surface.navigationAnchor ?: navAnchor)?.id ?: View.NO_ID,
                )
                holder.surface.setChips(shelves.map { it.id to it.title })
            } else if (holder is ShelfHolder) {
                val row = shelves[position - (if (hero != null) 1 else 0)]
                holder.head.text = row.title
                // One adapter per rail, re-pointed at whatever shelf lands in this holder. Building
                // a fresh ShelfAdapter (and the ShelfHost behind it) on every bind threw away the
                // rail's layout and its recycled tiles each time a row scrolled back into view, which
                // on the panel was measured as a 25-132 ms construction burst inside the frame.
                val cards = holder.cards?.takeUnless { noRecycle }
                    ?: ShelfAdapter(this@BrowseActivity, shelfHost, row).also {
                        holder.cards = it
                        holder.rail.adapter = it
                    }
                if (!noRecycle && cards.currentRow() !== row) PerfProbe.span("rail.rebind ${row.id}", 3.0) {
                    cards.bindRow(row)
                } else Unit
                holder.rail.recycledViewPool.setMaxRecycledViews(
                    cards.tileShape(), if (noRecycle) 24 else railTileCap)
            }
        }

        /** The rails' shared tile pool: identical tile shapes are recycled across rows, not just
         *  within one row, so a page of ten poster shelves builds a tile once per shape that fits. */
        private val railPool = RecyclerView.RecycledViewPool()
        private val railTileCap: Int = PerfProbe.ablateInt("tilecap", 14)
        /** Ablation switch only (`debug.scenix.abl=norecycle`): restores the pre-fix per-bind adapter
         *  and per-rail pool so the fix can be measured against itself on one build. */
        private val noRecycle: Boolean = PerfProbe.ablate("norecycle")
    private val ownPool: Boolean = PerfProbe.ablate("ownpool")

        /** The page a rail belongs to, told to the rail as a stable interface. Nothing in it depends
         *  on which shelf is showing, so every rail in the app shares this one instance. */
        private val shelfHost = object : ShelfHost {
                    override fun app() = this@BrowseActivity.app
                    override fun api() = this@BrowseActivity.api
                    override fun profileId() = this@BrowseActivity.profileId
                    override fun heroPos() = this@BrowseActivity.heroPos
                    override fun navAnchorId() = navAnchor?.id ?: View.NO_ID
                    override fun onCardFocused(card: View, item: Item) = this@BrowseActivity.onCardFocused(card, item)
                    override fun onSlideFocused(position: Int) = this@BrowseActivity.onSlideFocused(position)
                    override fun focusFeatured(position: Int) = this@BrowseActivity.focusFeatured(position)
                    override fun openDetail(item: Item) = this@BrowseActivity.openDetail(item)
                    override fun openLive(item: Item) = this@BrowseActivity.openLive(item)
                    override fun openRowFull(row: BrowseRow) = this@BrowseActivity.openRowFull(row)
                    // Only Home offers to hide a row: a section tab's shelves are this app's own
                    // groupings of one pool of titles, and their ids are not the hub's row ids.
                    override fun managesRows() = section.isEmpty()
                    override fun onRowHidden(rowId: String) = this@BrowseActivity.rowHidden(rowId)
                    override fun allowsTubeCardActions() = true
                }

        /** Render the active title inside the selected structural surface. */
        private fun renderHero(holder: HeroHolder) {
            if (slides.isEmpty()) return
            holder.surface.render(slides, heroPos)
        }
    }

    private inner class HeroHolder(val surface: HomeSurface) : RecyclerView.ViewHolder(surface.root)

    private inner class ShelfHolder(
        view: View, val head: TextView, val rail: RecyclerView,
    ) : RecyclerView.ViewHolder(view) {
        /** The rail's adapter, built once for this holder and rebound to whatever shelf arrives. */
        var cards: ShelfAdapter? = null
    }

    companion object {
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_TAB = "tab"
        // Whether this hub carries a Live TV row. It is the fallback signal for a hub too old to
        // answer /app/v1/caps; /app/v1/caps is the fact the navigation prefers.
        internal var liveSeen = false
        private const val TYPE_HERO = 1
        private const val TYPE_SHELF = 2

        /** The prefix every load-timing line from this page carries, for an adb walk of the television. */
        private const val TAG = "ScenixBrowse"

        /**
         * A first ask that answered nothing is asked again on this page's own clock, twice, six seconds
         * apart. An add-on host that was asleep usually answers the second ask; making the viewer leave
         * Home and come back to find out is what made the page feel broken. Two tries, because a hub that
         * is genuinely down should still get its honest sentence, not an endless wait.
         */
        private const val MAX_HOME_TRIES = 2
        private const val HOME_RETRY_MS = 6_000L
    }

    /**
     * A shelf rail that keeps its column when D-pad focus arrives from the row above or below.
     * The framework hands focus to the rail container and its default descendant search takes the
     * first tile — so every vertical hop dragged the viewer back to the left edge. Pick instead the
     * tile whose horizontal span overlaps the incoming focus rectangle the most: pressing Down from
     * the third card lands on the third card of the next shelf.
     */
    private class RailView(context: android.content.Context) : RecyclerView(context) {
        override fun onRequestFocusInDescendants(
            direction: Int,
            previouslyFocusedRect: android.graphics.Rect?,
        ): Boolean {
            val prev = previouslyFocusedRect
            if (prev != null && !prev.isEmpty && (direction and (FOCUS_UP or FOCUS_DOWN)) != 0) {
                var best: View? = null
                var bestOverlap = -1L
                for (i in 0 until childCount) {
                    val c = getChildAt(i) ?: continue
                    if (!c.isFocusable) continue
                    val r = android.graphics.Rect()
                    c.getDrawingRect(r)
                    offsetDescendantRectToMyCoords(c, r)
                    val overlap = minOf(r.right.toLong(), prev.right.toLong()) -
                        maxOf(r.left.toLong(), prev.left.toLong())
                    if (overlap > bestOverlap) {
                        bestOverlap = overlap
                        best = c
                    }
                }
                if (best != null && best.requestFocus(direction, prev)) return true
            }
            return super.onRequestFocusInDescendants(direction, previouslyFocusedRect)
        }
    }
}

/**
 * Where the ring stood when this page left the screen, described by identity rather than by view.
 * Detail, the player, Settings and the section pages all pause this activity, and the framework
 * hands focus back only while the view under it survives: a refresh that relaid the page recycled
 * it, and a device that dropped the window's focus cleared it outright. Naming the spot
 * semantically — a row id plus a tile identity, a slide index, or a labelled stop — lets every
 * theme family restore the same way, because none of these names is a pack-private view id.
 */
private sealed interface FocusSeed {
    /** A tile inside one shelf row: [rowId] finds the row, [identity] the tile within it. */
    data class Tile(val rowId: String, val identity: String) : FocusSeed

    /** The featured billboard, restored to the slide the viewer left on. */
    data class Billboard(val position: Int) : FocusSeed

    /** A stop on the top bar or the left rail, named by its accessible label. */
    data class Stop(val label: String) : FocusSeed
}
