package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewOutlineProvider
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.RecyclerView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.PerfProbe
import com.scenix.tv.core.ShelfShape
import com.scenix.tv.core.CardActions
import com.scenix.tv.core.Focus
import com.scenix.tv.core.Item
import com.scenix.tv.core.Views

/**
 * The shelf tile: the one card every look at a title uses — Home, Search, Sections, My List.
 *
 * Extracted from BrowseActivity so the design-system Studio renders the *same* tile the television
 * does instead of a second drawing of it. The adapter still owns row policy (see-all, genres,
 * continue dismissal); the host supplies the routes and the profile.
 */
internal interface ShelfHost {
    fun app(): AppContext
    fun api(): BrowseApi
    fun profileId(): String
    fun heroPos(): Int
    fun navAnchorId(): Int
    fun onCardFocused(card: View, item: Item)
    fun onSlideFocused(position: Int)
    fun focusFeatured(position: Int)
    fun openDetail(item: Item)
    fun openLive(item: Item)
    fun openRowFull(row: BrowseRow)
    /** Home offers to take a whole shelf off the page; a section or a search grid shows titles that
     *  belong to many shelves, so it offers only the title's own actions. */
    fun managesRows(): Boolean = false
    /** The shelf is gone from the hub's Home record; the page drops it too. */
    fun onRowHidden(rowId: String) {}
}

internal class ShelfAdapter(
    private val activity: Activity,
    private val host: ShelfHost,
    row: BrowseRow,
) : RecyclerView.Adapter<ShelfCardHolder>() {
    private val app = host.app()
    private val api = host.api()
    private val profileId = host.profileId()

    private val theme = app.theme
    // Everything below is derived from the row this rail is showing. A Home page recycles its shelf
    // rows as the viewer walks them; re-pointing one rail at a new row must not mean throwing away
    // the rail, its layout and its recycled tiles, so the row-dependent parts live in [bindRow].
    private var row: BrowseRow = row
    private var style = row.card
    // The featured tiles are the hero's slide list: focus on one turns the billboard above it.
    private var featured = row.id == "featured"
    // The pack owns the rail shape: Midnight turns ordinary poster shelves into wide 16:9 stills,
    // Ember keeps portraits but frames them. Ranked rows keep their numeral geometry.
    private var landscape = style == "poster" && theme.rowStyle == "landscape"
    private var poster = if (landscape) false else style == "poster" || style == "rank" || style == "hero"
    private var ranked = style == "rank"
    private val frame = theme.cardStyle == "frame"
    // The pack's card token picks the tile GEOMETRY (overlay/glass/below/frame); the material
    // is a separate decision. The Glass pack draws below-art captions yet wants its rails to
    // carry the same translucent plates as its hero, so tileMaterial declares the material
    // independently of the geometry.
    private val glass = theme.cardStyle == "glass" || theme.packString("tileMaterial", "") == "glass"
    // Apple's scene cards keep the name under the art instead of over it.
    private val below = theme.cardStyle == "below"
    // A ScenixTube row brings its own facts — byline and runtime — and must show them under EVERY pack.
    // Until now those two lines existed only where a pack's card token happened to say "below", which is how
    // the same video ended up with three facts in one theme and none in another (owner ruling: the core is
    // identical across themes; a pack may change tokens, geometry and placement only).
    // p42 root cause #1 (glass/ps5): this flag was computed ONCE from the row the rail was first built for
    // and never recomputed on bindRow, so a rail re-pointed at a tube row kept the hub row's zero band, and
    // the shared recycled pool handed that band-less tile back forever (the viewType did not know the row
    // carried facts). It is now recomputed per rebind, and its bit rides in the view type so no pool mix-up
    // can give a fact tile to a shape that reserved no room for it.
    private var tubeFacts = false
    private var captionH = 0
    // A tube row under a pack whose `cards.tube.caption` says `overlay` prints its own facts ON the art instead
    // of under it: the reserved band goes to zero and the title, the byline and the runtime pill ride a scrim
    // at the artwork's bottom. Hub rows are never in this mode (it needs `tubeFacts`), so nothing about a
    // household tile moves. Recomputed with the rest of the fact policy on every rebind, because a rail IS
    // re-pointed at other rows in place (see [bindRow]).
    private var tubeOverlay = false

    // ---- the over-art fact block ---------------------------------------------------------------
    // Every number that positions the title, the byline and the runtime pill over the artwork comes from the
    // pack's own type scale and the paddings the reserved band already used — never from a magic pixel. A pack
    // that raises `type.caption`/`type.meta` widens the whole block (and the scrim behind it) instead of letting
    // its own two lines collide.
    private val overlayCaptionPx = theme.type("caption", if (below) 18f else 19f)
    private val overlayMetaPx = theme.type("meta", 14f)
    private val overlayGapPx = theme.px(6f)
    private val overlaySubPadPx = theme.px(8f)
    private val overlayBottomPadPx = theme.px(6f)
    private val overlayNamePadPx = theme.px(10f)
    /** The runtime pill's own height: its type step plus the vertical padding the badge view is built with. */
    private val overlayPillPx = theme.type("meta", 13f).toInt() + 2 * theme.px(3f)
    /** Bottom margin that lifts an over-art title clear of its byline — the band's own arithmetic. */
    private val overlayNameBottomPx =
        tubeNameBottomMargin(overlayBottomPadPx, overlayMetaPx, overlaySubPadPx, overlayGapPx)
    // The four numbers below are getters: each is priced against the tile's own art height ([cardH],
    // [tileInset]), and those geometry properties are initialised after this block.
    /** The picture the facts stand on: the tile minus the framed plate's inset. */
    private val overlayArtPx: Int get() = cardH - tileInset * 2
    /**
     * Two title lines when the picture has room for the block AND for the runtime pill to stand above it,
     * one when it has not (a big household zoom multiplies the type but not the tile's own height).
     */
    private val overlayTitleLines: Int
        get() = overlayTitleLines(
            artPx = overlayArtPx,
            pillSlotTwoLinesPx = overlayPillSlotPx(
                overlayNameBottomPx, 2, overlayCaptionPx, overlayGapPx, overlayPillPx),
        )
    /** The fact block itself: the height the reserved band would have taken, now printed on the picture. */
    private val overlayBlockPx: Int
        get() = tubeBandPx(
            overlayCaptionPx, overlayMetaPx, overlayNamePadPx, overlaySubPadPx, overlayBottomPadPx,
            overlayGapPx, lines = overlayTitleLines,
        )
    /** The dark wash behind the block, priced by the block and capped by the picture. */
    private val overlayScrimHeightPx: Int get() = overlayScrimPx(overlayBlockPx, overlayArtPx)
    /** The runtime pill's bottom margin: lifted clear ABOVE the title block, so it cannot cover a title line. */
    private val overlayPillBottomPx: Int
        get() = overlayPillBottomPx(overlayNameBottomPx, overlayCaptionPx, overlayGapPx, overlayTitleLines)
    /** Over-art ink. White by default because the scrim is dark on every pack — including the light ones. */
    private val overlayNameInk = theme.colorOr("captionOnArt", Color.WHITE)
    private val overlaySubInk = theme.colorOr("captionOnArtSub", Color.argb(210, 255, 255, 255))

    /** Recompute the row-derived fact policy: which rows carry facts, and how much band they reserve. */
    private fun computeFactBand() {
        tubeFacts = factsIn(row.items)
        // The pack decides WHERE the facts go; the row decides WHETHER there are any. A pack that says nothing
        // keeps `below`, so this collapses to the pre-token behaviour for every shipped asset that predates it.
        tubeOverlay = tubeFacts && theme.tubeCaptionOverlay
        val captionPx = theme.type("caption", if (below) 18f else 19f)
        val metaPx = theme.type("meta", 14f)
        // An over-art row reserves NOTHING under the art: card = picture, which is the whole point of the token.
        captionH = factsBandHeight(tubeOverlay, captionBand(
            below = below, frame = frame, tubeFacts = tubeFacts,
            // Hub rows keep the pack's own caption block. A tube row uses `cards.tube.captionBlock` when the
            // pack states one, else a compact block sized from the pack's own type — a streaming row is a
            // picture with a name and one fact under it, not a poster with a plate.
            captionBlockPx = if (tubeFacts) theme.space("tubeCaptionBlock", 60f)
                else theme.space("captionBlock", 62f),
            framePx = theme.px(56f),
            tubeExtraPx = if (tubeFacts) theme.px(12f) else theme.px(58f),
            minTubeBandPx = tubeBandPx(captionPx, metaPx, theme.px(8f), theme.px(6f), theme.px(4f), theme.px(4f)),
        ))
    }

    /**
     * One line per tube row decision, so a device capture can answer "did the pack's token reach the rail?"
     * without guessing from pixels: `caption=overlay` with `band=0` and a tile that is exactly the picture's
     * height is the whole change. Hub rows print nothing — they never change, and their pages must stay quiet.
     */
    private fun logFactPolicy() {
        if (!tubeFacts) return
        val (artW, artH) = tubeCardPx()
        Log.i(TAG, "tube-facts: row=${row.id} caption=${if (tubeOverlay) "overlay" else "below"} " +
            "art=${artW}x${artH} band=$captionH block=$overlayBlockPx scrim=$overlayScrimHeightPx " +
            "tile=${artW}x${artH + captionH}")
    }

    init { computeFactBand() }


    // A pack may resize the poster lockup from its spacing tokens (Glass replicates the
    // reference's 264×373 tiles at 27px gaps); packs that omit the keys keep the classic
    // geometry byte for byte. The Kids contract squares its tiles from `cards.poster` instead.
    private val tileSquare = theme.packInt("tileSquare", 0) == 1
    /**
     * A tube row's tile size is a THEME token, not a number chosen here: the pack decides how many cards a
     * row holds and at what aspect, exactly as it decides every other geometry. [tubeCardPx] reads that
     * token and falls back to the shape a television streaming row uses — five across a 1080 window at
     * 16:9 — so a pack that says nothing still lands on the reference look instead of the film-poster
     * lockup it inherited.
     */
    private fun tubeCardPx(): Pair<Int, Int> {
        val (w, h) = theme.tubeTilePx(activity.resources.displayMetrics.widthPixels)
        return w.coerceAtLeast(160) to h.coerceAtLeast(90)
    }

    private val cardW = if (tubeFacts) tubeCardPx().first
        else if (poster && tileSquare) theme.posterTilePx().first
        else if (poster) theme.space("posterWidth", if (landscape) 480f else 280f)
        else theme.px(320f)
    private val cardH = if (tubeFacts) tubeCardPx().second
        else if (poster && tileSquare) theme.posterTilePx().second
        else if (poster) theme.space("posterHeight", if (landscape) 270f else 420f)
        else theme.px(180f)
    private val radius = if (poster && tileSquare) theme.radius("tile", 24f)
        else theme.radius("card", 6f)
    // A pack whose below-captions name a plate colour (the Kids stage frames every tile in its own yellow)
    // gets chunky framed tiles: the photo sits INSIDE a rounded plate with a soft glow, as in the reference,
    // never pasted bare onto the sheet. Both numbers are theme/density constants, so they live with the rest of
    // the tile geometry rather than inside the builder: the over-art block has to sit inside the same inset.
    private val tilePlate = if (below) theme.colorOr("cardTint", 0) else 0
    private val tileInset = if (tilePlate != 0) theme.space("kidsTileInset", 12f) else 0
    /** Where an over-art fact block starts: the plate's own inset, so the facts sit on the PHOTO, not the frame. */
    private val overlayInsetPx: Int get() = if (tubeOverlay) tileInset else 0
    // When the shelf is a slice of a bigger list, its end carries one more tile: the full list.
    private var seeAll = !featured && row.total > row.items.size
    // A tile's geometry is part of its identity. The recycled pool hands holders to whoever asks
    // next - a rail rebound to a new row, tiles surviving from the last one - and a ranked tile
    // with numerals or a landscape 16:9 still must not come back as a portrait poster. Encoding
    // the shape in the viewType keeps every tile the pool holds a tile built for this row's
    // exact shape, which is also what lets the rails keep a deeper pool without visual bugs. The fact band
    // is part of that shape from p42 on: a tube row reserves a caption band under the art that a hub row of
    // every other property equal does not, so the two must never recycle through one another's holders.
    private var tileType: Int = ShelfShape.viewType(shape()) or factBit()

    init { logFactPolicy() }

    /** One bit above every [ShelfShape] flag: this row's tiles reserve the ScenixTube fact band. */
    private fun factBit(): Int =
        (if (tubeFacts) FACTS_BIT else 0) or (if (tubeOverlay) FACTS_OVERLAY_BIT else 0)


    override fun getItemViewType(position: Int): Int = tileType

    /** The tile shape this row needs holders built for, so a pool can be sized for it. */
    fun tileShape(): Int = tileType

    /** Everything about the current row and pack that decides a holder's shape. See [ShelfShape]. */
    private fun shape() = ShelfShape.Spec(
        poster = poster, landscape = landscape, ranked = ranked, frame = frame, below = below,
        square = tileSquare, glass = glass, featured = featured, seeAll = seeAll,
    )
    // Continue is the one shelf a viewer can clean up in place: long-press removes the tile and
    // the hub marks the record dismissed (the position survives; pressing the title re-arms it).
    // The mutable copy exists so the removal animates without re-reading Home.
    private var dismissible = row.id == "continue"
    // My List is the mirror image: a held tile that leaves the list should leave the shelf too.
    private var myListRow = row.id == "mylist"
    private var shown: MutableList<Item> = row.items.toMutableList()

    /** The row this rail is showing, for a caller that wants to know whether a rebind is needed. */
    fun currentRow(): BrowseRow = row

    // Which overlays THIS row can ever ask for, worked out from the row once instead of per tile as it
    // slides in. Overlay views are lazy (see [createCard]) because most tiles in the shipped packs show
    // none of them — but building a chip inside the frame that is already scrolling a rail in just
    // moves the cost into the scroll, which the panel measured as rail jank going 26% -> 46%. A row that
    // does use chips pays for them once, when their holder is built; a row that never uses them still
    // builds nothing.
    private var planLogo = false
    private var planBadge = false
    private var planCorner = false
    private var planNum = false
    private var planChevron = false
    private var planProgress = false

    private fun planOverlays() {
        val onTileFacts = below && poster && tileSquare
        val onArt = !below || glass || onTileFacts
        // Same tests the bind applies, read across the row's items rather than one at a time.
        planCorner = onArt && shown.any { it.rating > 0 || it.maturity.isNotBlank() }
        planBadge = (!below || onTileFacts) && shown.any { it.isNew || it.match > 0 } ||
            (glass && !below && shown.any { it.isNew || it.match >= 90 }) ||
            (tubeFacts && shown.any { it.cardDuration.isNotBlank() })
        planNum = ranked || seeAll || shown.any { it.type == "genre" }
        planChevron = seeAll
        planLogo = shown.any { !it.logo.isNullOrBlank() }
        planProgress = shown.any { (it.progress?.watchedMs ?: 0L) > 0L }
    }

    init { planOverlays() }

    companion object {
        private const val TAG = "ShelfAdapter"

        /** One bit clear of every [ShelfShape] flag (which uses 1..256): this row's tiles carry facts. */
        const val FACTS_BIT = 512

        /**
         * The next bit up: this row's facts are printed ON the artwork instead of in a band under it, so its
         * tile reserves no band at all. It rides in the view type for the same reason [FACTS_BIT] does — a
         * holder built for a band under the art must never come back as the over-art shape (or the other way
         * round) out of the shared pool, and the two differ by a whole caption band of height.
         */
        const val FACTS_OVERLAY_BIT = 1024

        /** The row-level fact policy: a ScenixTube row is one whose items bring their own byline/runtime. */
        internal fun factsIn(items: List<Item>): Boolean =
            items.any { it.cardMeta.isNotBlank() || it.cardDuration.isNotBlank() }

        /** The line box one title line occupies at a pack's caption size (the factor the band always used). */
        private const val TITLE_LINE = 1.22f

        /** [lines] title lines at the pack's own caption size, in device pixels. */
        internal fun titleLinesPx(lines: Int, captionPx: Float): Int =
            (lines.toFloat() * captionPx * TITLE_LINE).toInt()

        /** Two title lines at the pack's own caption size, in device pixels. */
        internal fun twoTitleLinesPx(captionPx: Float): Int = titleLinesPx(2, captionPx)

        /**
         * The band reserved UNDER the art for the fact lines. Hub rows keep their exact pre-p42 numbers —
         * below packs pay `captionBlock`, frame packs 56, overlay/glass zero — so nothing about a hub
         * tile moves. A row that carries facts grows, and it grows at least to [minTubeBandPx], computed
         * from the pack's OWN type sizes, so title+byline fit under glass/frame/overlay as surely as they
         * do under "below" (the p42 glass defect was a grown-flag-but-never-painted band; a band too
         * small for the pack's type is the same defect wearing different clothes).
         */
        internal fun captionBand(
            below: Boolean, frame: Boolean, tubeFacts: Boolean,
            captionBlockPx: Int, framePx: Int, tubeExtraPx: Int, minTubeBandPx: Int,
        ): Int = when {
            below -> captionBlockPx
            frame && tubeFacts -> maxOf(framePx + tubeExtraPx, minTubeBandPx)
            frame -> framePx
            tubeFacts -> maxOf(captionBlockPx + tubeExtraPx, minTubeBandPx)
            else -> 0
        }

        /**
         * The band a row actually reserves. An over-art row (`cards.tube.caption: "overlay"`) reserves none:
         * its facts stand on the picture, so a rail is exactly one picture tall and a 1080 screen holds the
         * rows the reference app holds. Every other row — every hub row, and a tube row under a pack that
         * still asks for a band — is [bandPx], byte for byte.
         */
        internal fun factsBandHeight(overlay: Boolean, bandPx: Int): Int = if (overlay) 0 else bandPx

        /** Two title lines plus the byline, measured in the pack's own type sizes, with its paddings. */
        internal fun tubeBandPx(
            captionPx: Float, metaPx: Float,
            namePadBottomPx: Int, subPadPx: Int, bottomPadPx: Int, gapPx: Int, lines: Int = 2,
        ): Int = titleLinesPx(lines, captionPx) + namePadBottomPx +
                gapPx + metaPx.toInt() + subPadPx + bottomPadPx

        /** Bottom margin that lifts the title clear of the byline inside the reserved band. */
        internal fun tubeNameBottomMargin(bottomPadPx: Int, metaPx: Float, subPadPx: Int, gapPx: Int): Int =
            bottomPadPx + metaPx.toInt() + subPadPx + gapPx

        /**
         * The dark wash behind the over-art facts: the fact block plus half again as the fade up the
         * artwork. Derived from the pack's own type sizes, because a fixed 140 px wash is exactly how a
         * pack with taller type ends up with half its title on bright thumbnail.
         */
        internal fun overlayScrimPx(blockPx: Int, artPx: Int): Int {
            val wanted = blockPx + blockPx / 2
            if (artPx <= 0) return wanted
            // Just over the block always wins: text must never stand on bare pixel. Below that, the wash is
            // capped at two thirds of the picture, because a pack with big caption type on a small tile (Kids:
            // 24 px type on a 193 px photo) would otherwise print its facts on an almost-black card.
            return minOf(wanted, maxOf((artPx * 2) / 3, blockPx))
        }

        /**
         * The runtime pill's bottom margin over the art: it stands just ABOVE the title block, so it can never
         * cover a line of the title it sits beside. Same arithmetic that places the title.
         */
        internal fun overlayPillBottomPx(
            nameBottomPx: Int, captionPx: Float, gapPx: Int, lines: Int = 2,
        ): Int = nameBottomPx + titleLinesPx(lines, captionPx) + gapPx

        /** The room the pill's slot needs from the picture's bottom edge: the slot plus the pill itself. */
        internal fun overlayPillSlotPx(
            nameBottomPx: Int, lines: Int, captionPx: Float, gapPx: Int, pillPx: Int,
        ): Int = overlayPillBottomPx(nameBottomPx, captionPx, gapPx, lines) + pillPx

        /**
         * How many title lines an over-art block can afford: two — the reference's own count — while the
         * picture has room for the block AND the runtime pill standing above it, one when it has not. A pack
         * whose caption type is large against its tile (Kids: 24 px on 193) or a big household zoom, which
         * multiplies type but not the tile's height, lands on one line instead of printing off the picture.
         */
        internal fun overlayTitleLines(artPx: Int, pillSlotTwoLinesPx: Int): Int =
            if (artPx <= 0 || pillSlotTwoLinesPx <= artPx) 2 else 1

        /**
         * Who gets the byline view. A hub row keeps its exact old gate — `below`, unless the Kids square
         * tile prints facts on canvas. A tube row shows it everywhere, and on the Kids tile too whenever
         * THIS item carries facts: the canvas captions print the title, never the byline, so hiding the
         * byline there is how a Kids rail ended up with two facts and every other pack three.
         */
        internal fun subVisible(below: Boolean, onTileFacts: Boolean, tubeRow: Boolean, itemHasFacts: Boolean): Boolean =
            if (tubeRow) !onTileFacts || itemHasFacts else below && !onTileFacts
    }


    /**
     * Re-point this rail at another shelf in place. The tiles survive: the pool keeps holders only for
     * the exact tile shape they were built for ([tileType] is part of the view type), so a rail rebound
     * to a differently shaped row simply asks for the shapes it needs instead of throwing its whole
     * layout away the way handing the RecyclerView a brand-new adapter did.
     */
    fun bindRow(next: BrowseRow) {
        if (next === row) return
        row = next
        style = row.card
        featured = row.id == "featured"
        landscape = style == "poster" && theme.rowStyle == "landscape"
        poster = if (landscape) false else style == "poster" || style == "rank" || style == "hero"
        ranked = style == "rank"
        seeAll = !featured && row.total > row.items.size
        dismissible = row.id == "continue"
        myListRow = row.id == "mylist"
        computeFactBand()
        tileType = ShelfShape.viewType(shape()) or factBit()
        logFactPolicy()

        shown = row.items.toMutableList()
        planOverlays()
        notifyDataSetChanged()
    }

    override fun getItemCount(): Int = shown.size + if (seeAll) 1 else 0

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ShelfCardHolder =
        PerfProbe.span("card.create ${row.id} style=$style", 0.0) { createCard(parent, viewType) }

    private fun createCard(parent: ViewGroup, viewType: Int): ShelfCardHolder {
        PerfProbe.marksBegin("tile")
        val card = FrameLayout(activity)
        card.layoutParams = RecyclerView.LayoutParams(cardW, cardH + captionH).apply {
            // Apple's shelves breathe; tiles never touch each other. Glass measures a
            // poster gap, the Kids contract a wider plate gap; both win over the classic 26.
            marginEnd = if (theme.token("spacing", "posterGap", 0.0) > 0.0)
                theme.space("posterGap", 26f) else theme.space("cardGap", 26f)
        }
        card.isFocusable = true
        card.isFocusableInTouchMode = true
        card.isClickable = true
        card.setBackgroundColor(if (frame) theme.surface else Color.TRANSPARENT)
        // This transparent, oversized view is the focus treatment's canvas. It must be the
        // first child so the artwork masks the centre of the halo; adding it last painted the
        // former focus bands over the poster and caption.
        val glowPad = theme.focusGlowInset
        PerfProbe.marks("tile.ringOn")
        val ringOn = View(activity)
        card.clipChildren = false
        card.addView(ringOn, FrameLayout.LayoutParams(cardW + glowPad * 2, cardH + glowPad * 2).apply {
            gravity = Gravity.TOP or Gravity.START
            leftMargin = -glowPad
            topMargin = -glowPad
        })
        // A pack whose below-captions name a plate colour (the Kids stage frames every tile in
        // its own yellow) gets chunky framed tiles: the photo sits INSIDE a rounded plate with
        // a soft glow, as in the reference, never pasted bare onto the sheet.
        // (Both numbers are row-independent theme constants — see the [tilePlate] property.)
        PerfProbe.marks("tile.art")
        if (tilePlate != 0) {
            card.addView(View(activity).apply {
                background = Views.rounded(tilePlate,
                    if (poster && tileSquare) radius else radius + theme.px(10f))
                elevation = theme.px(10f).toFloat()
            }, FrameLayout.LayoutParams(cardW, cardH).apply { gravity = Gravity.TOP })
        }
        PerfProbe.marks("tile.shade")
        val art = ImageView(activity).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(theme.surface2)
            clipToOutline = true
            // The plate sits at elevation 10 to cast its glow; the photo must sit above it or
            // Android's z-order paints the plate over the artwork.
            if (tilePlate != 0) elevation = theme.px(12f).toFloat()
            // Glass tiles are bare art plates: the pack's depth cue is a real cast shadow
            // under the rounded outline, separate from the focus glow painted behind.
            if (glass) elevation = theme.space("posterElevation", 10f).toFloat()
            outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(v: View, outline: android.graphics.Outline) {
                    outline.setRoundRect(0, 0, v.width, v.height, theme.radius("card", 6f).toFloat())
                }
            }
        }
        card.addView(art, FrameLayout.LayoutParams(cardW - tileInset * 2, cardH - tileInset * 2).apply {
            gravity = Gravity.TOP
            leftMargin = tileInset
            topMargin = tileInset
        })
        PerfProbe.marks("tile.plates")
        if (tubeOverlay) {
            // A row that prints its facts ON the art needs a dark wash under them on EVERY pack — not only on
            // the packs whose card style already drew one. White letters on bright thumbnail art are not
            // readable, and the reference's own tiles carry exactly this bottom gradient. The wash is sized
            // from the pack's own fact block (block + half again as the fade), so a bigger type scale gets a
            // taller gradient instead of a title half off the wash. Hub rows never reach this branch.
            val scrim = View(activity).apply {
                background = GradientDrawable(
                    GradientDrawable.Orientation.BOTTOM_TOP,
                    intArrayOf(Color.argb(if (glass) 190 else 235, 0, 0, 0), Color.TRANSPARENT)
                )
                // Parents paint by Z; the glass art plate and a framed tile's photo are both elevated.
                elevation = factsZ()
            }
            card.addView(scrim, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, overlayScrimHeightPx).apply {
                gravity = Gravity.BOTTOM
                // A framed Kids plate keeps the photo inside it; the wash belongs to the photo, not the frame.
                leftMargin = overlayInsetPx; rightMargin = overlayInsetPx; bottomMargin = overlayInsetPx
            })
        } else if (!frame && !below) {
            val shade = View(activity).apply {
                background = GradientDrawable(
                    GradientDrawable.Orientation.BOTTOM_TOP,
                    intArrayOf(Color.argb(if (glass) 190 else 235, 0, 0, 0), Color.TRANSPARENT)
                )
                // Parents paint by Z: the elevated glass art would cover a Z-0 shade.
                if (glass) elevation = theme.space("posterElevation", 10f) + 2f
            }
            card.addView(shade, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(140f)).apply {
                gravity = Gravity.BOTTOM
                bottomMargin = captionH
            })
        }
        if (frame) {
            // An editorial card is a printed plate: opaque caption bar, hairline border, art above.
            // An over-art row has no caption bar to print — its facts are on the picture — so the bar keeps
            // its zero-band (i.e. no bar) and only the hairline border stands, exactly as it did at height 0.
            card.addView(View(activity).apply { setBackgroundColor(theme.surface) },
                FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, captionH).apply {
                    gravity = Gravity.BOTTOM
                })
            card.addView(View(activity).apply {
                background = Views.ring(theme.line, radius, theme.px(1f))
            }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        } else if (glass && !below && !tubeOverlay) {
            // A glass tile that OVERLAYS its name gets a darker name strip welded to the art.
            // A below-caption pack must NOT get one: the strip would paint as a stray grey box
            // floating on the wall under every poster (owner ruling 2026-11-03 — the reference
            // rail caption is bare text on the wall; the tile itself is the plate).
            // p42 (glass tube rows): a fixed 84px strip left the reserved fact band half plate,
            // half wall — the byline poked out below it and a two-line title started above its top
            // edge. On a row that carries facts the strip grows to span the whole band (plus 24px
            // biting into the art's bottom edge, so it stays WELDED), and it rides at the overlay Z
            // like the captions themselves — child order keeps the text above it, and a hub row's
            // strip stays exactly 84px over its art. An OVER-ART tube row gets the scrim above instead
            // of a strip: it has no band for a nameplate to span.
            card.addView(View(activity).apply {
                // A console pack's glass is cool blue; a cinema pack can keep the neutral
                // dark plate. The card shape stays shared while colour remains declarative.
                background = Views.rounded(
                    theme.color("glassSurface", "rgba(8,10,14,0.59)"),
                    theme.radius("card", 6f),
                    theme.px(1f),
                    theme.color("glassLine", "rgba(255,255,255,0.35)"),
                )
                if (tubeFacts) elevation = overlayZ()
            }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                if (tubeFacts) captionH + theme.px(24f) else theme.px(84f)).apply {
                gravity = Gravity.BOTTOM
                leftMargin = theme.px(8f); rightMargin = theme.px(8f)
                // Measured on the set 2026-11-21: with the same 8 px bottom margin the plate stopped
                // short of the card's bottom edge, so the byline — whose own margin is smaller — was
                // painted on the wall BELOW the plate and read as text falling out of the card. A plate
                // that carries the facts reaches the bottom edge; a hub tile's 84 px strip keeps its inset.
                bottomMargin = if (tubeFacts) 0 else theme.px(8f)
            })
        }
        PerfProbe.marks("tile.name")
        // An over-art title gets the reference's TWO lines whenever the picture can hold them — a band pack
        // may keep its one-line lockup (below), because its facts live under the art and the picture is the
        // name, but a row that prints facts on the picture has no band to fall back on. When the pack's own
        // type scale (or a big household zoom) makes two lines taller than the tile, the block drops to one
        // rather than printing off the picture — see [overlayTitleLines].
        val name = Views.text(app, "caption", if (below) 18f else 19f,
            if (tubeOverlay) overlayNameInk else theme.colorOr("captionInk", theme.ink), "", bold = true,
            maxLines = if (tubeOverlay) overlayTitleLines else if (below) 1 else 2)
        if (poster && tileSquare) {
            // The Kids contract prints captions as letter-spaced capitals.
            name.isAllCaps = true
            name.letterSpacing = 0.12f
        }
        // Same 12 px side inset a caption over the art always had; the bottom padding is the block's own
        // `overlayNamePad`, so the title's last line clears the byline's box instead of touching it.
        val nameSidePadPx = if (below && !tubeOverlay) theme.px(4f) else theme.px(12f) + overlayInsetPx
        name.setPadding(nameSidePadPx, 0, nameSidePadPx,
            if (tubeOverlay) overlayNamePadPx else theme.px(if (below) 0f else 10f))
        card.addView(name, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            gravity = Gravity.BOTTOM
            bottomMargin = when {
                // The over-art block's own arithmetic: byline box + its padding + the gap. The band that
                // used to hold this margin is gone, so the numbers here are the only thing keeping the two
                // lines apart.
                tubeOverlay -> overlayNameBottomPx + overlayInsetPx
                below -> if (poster && tileSquare) theme.space("kidsCaptionGap", 16f)
                    else theme.space("captionNameBottom", 26f)
                // p42: lift the title clear of the byline with the band's OWN arithmetic — byline height,
                // its bottom padding and a gap, all from pack tokens — instead of trusting a fixed 30px
                // that a pack with taller type walks straight through.
                tubeFacts -> tubeNameBottomMargin(theme.px(6f), theme.type("meta", 14f), theme.px(8f), theme.px(6f))
                frame -> theme.px(8f)
                else -> 0
            }
        })
        // p42 (ps5/glass): a FrameLayout paints elevated children over EVERY Z-0 sibling regardless of
        // child order. The glass art plate rides at posterElevation and the shade two above it, so on the
        // tube rows — whose facts live in the reserved band, not welded into the artwork like the pack's
        // own home tiles — the captions must ride at the same overlay Z or an elevated overlay (halo,
        // lens) can bury them the way the shade buried everything before line 267 learned this trick.
        // An over-art row goes one step higher still: it must clear the art itself, which a framed tile
        // raises to px(12) and whose own chips ride at px(14).
        if (tubeOverlay) name.elevation = factsZ() else if (glass && tubeFacts) name.elevation = overlayZ()

        PerfProbe.marks("tile.sub")
        val sub = Views.text(app, "meta", 14f,
            if (tubeOverlay) overlaySubInk else theme.colorOr("captionSub", theme.ink3), "", maxLines = 1)
        // Measured on the set 2026-11-21: a one-line byline on a tube row ("Azura RL · 13K views · 5 days
        // ago · 17:40") is WIDER than the card, and without an ellipsis it simply drew on past the card's
        // right edge into the next tile's space. The title already clips; the byline now ends in an ellipsis
        // at the card's own padding instead of bleeding across the row.
        sub.ellipsize = android.text.TextUtils.TruncateAt.END
        val subSidePadPx = theme.px(4f) + overlayInsetPx
        sub.setPadding(subSidePadPx, 0, subSidePadPx, theme.px(4f))
        sub.visibility = if (below || tubeFacts) View.VISIBLE else View.GONE
        card.addView(sub, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            gravity = Gravity.BOTTOM
            bottomMargin = if (tubeOverlay) overlayBottomPadPx + overlayInsetPx else theme.px(6f)
        })
        // Same insurance as the title: the byline rides above any elevated art-side overlay on glass.
        if (tubeOverlay) sub.elevation = factsZ() else if (glass && tubeFacts) sub.elevation = overlayZ()

        // Everything between here and the featured marker is OPTIONAL: a plain tile in this pack is
        // art, a name and a subtitle. A franchise logo, a NEW chip, a rank numeral, a See-all chevron,
        // a rating corner and a resume playhead appear on some tiles and not others — and each one used
        // to be constructed, measured, laid out and (for the chips) given two drawables on EVERY tile,
        // which the panel measured as most of a 25-132 ms tile build. They are built the first time a
        // bind actually asks for them; `abl=eager` and the Kids plate keep the old all-at-once tree so
        // both paths stay measurable against each other.
        val holder = ShelfCardHolder(card, art, name, sub)
        // Hold OK on a card asks first: the hold opens the choice sheet and a second OK on a row is
        // the confirmation. Acting on the hold itself dropped Continue tiles the instant a viewer
        // rested a thumb on one (owner report, 2026-11-03). Every theme walks this one adapter, so
        // the gesture and its wording belong to the app rather than to a pack. The handler is fitted
        // ONCE per tile instead of allocated on every bind: a recycled tile used to build a fresh
        // ten-capture closure inside the same frame it was already laying out, and it can read the
        // item off the holder at the moment the key lands, which is the same item either way.
        card.setOnLongClickListener { holdSheet(holder) }
        // `abl=eager` keeps the old all-at-once tree measurable against the planned one; a framed
        // Kids plate has always stood every overlay up front because its z-order needs them all.
        if (PerfProbe.ablate("eager")) {
            ensureLogo(holder); ensureBadge(holder); ensureNum(holder)
            ensureChevron(holder); ensureCorner(holder); ensureProgress(holder)
        } else {
            if (tilePlate != 0 || planLogo) ensureLogo(holder)
            if (tilePlate != 0 || planBadge) ensureBadge(holder)
            if (tilePlate != 0 || planNum) ensureNum(holder)
            if (tilePlate != 0 || planChevron) ensureChevron(holder)
            if (tilePlate != 0 || planCorner) ensureCorner(holder)
            if (tilePlate != 0 || planProgress) ensureProgress(holder)
        }
        PerfProbe.marks("tile.slideState")
        val slideState = if (featured) View(activity).apply {
            // Featured tiles are previews of the hero, not a second focus target. Apple gets
            // one short active-slide marker; other packs retain their existing full rim.
            background = if (theme.packString("featuredMarker", "rim") == "bar") {
                // A black cradle keeps the white marker legible even over a bright poster;
                // this is state, not another card outline, so it cannot be mistaken for focus.
                LayerDrawable(arrayOf(
                    Views.rounded(Color.argb(205, 0, 0, 0), theme.px(999f)),
                    Views.rounded(Color.WHITE, theme.px(999f)),
                )).apply {
                    val side = theme.px(11f)
                    setLayerInset(1, side, theme.px(3f), side, theme.px(3f))
                }
            } else {
                Views.ring(Color.argb(140, 255, 255, 255), radius, theme.px(2f))
            }
            visibility = View.GONE
        } else null
        if (slideState != null) {
            holder.slideState = slideState
            val markerLayout = if (theme.packString("featuredMarker", "rim") == "bar") {
                FrameLayout.LayoutParams(theme.px(84f), theme.px(10f)).apply {
                    gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                    bottomMargin = captionH + theme.px(10f)
                }
            } else {
                FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, cardH).apply {
                    gravity = Gravity.TOP
                }
            }
            card.addView(slideState, markerLayout)
        }
        if (tilePlate != 0) {
            // On a framed tile the photo itself rides above the opaque plate; every overlay —
            // badge, rating corner, rank numeral, genre label, logo, playhead — must ride above
            // the photo or Android's z-order buries it under the plate (owner round 5: category
            // tiles rendered blank, shelf badges never showed).
            for (v in listOfNotNull(holder.badge, holder.corner, holder.num, holder.chevron,
                                   holder.logo, holder.progress))
                v.elevation = theme.px(14f).toFloat()
        }
        // Glass tiles lift on focus exactly like the hero plates (halo + elevation on the same
        // resting cast shadow); other packs keep the flat, perf-first treatment.
        Focus.attach(card, ringOn, app, radius, animateScale = false, elevate = glass,
            glowInset = glowPad,
            // The hero's rail is a loop, not a corridor: walking off either end lands on the
            // other, the way the prototype's tiles wrap and the billboard never dead-ends.
            arrow = if (featured) { code ->
                when (code) {
                    android.view.KeyEvent.KEYCODE_DPAD_RIGHT ->
                        if (holder.bindingAdapterPosition >= itemCount - 1) { host.focusFeatured(0); true } else false
                    android.view.KeyEvent.KEYCODE_DPAD_LEFT ->
                        if (holder.bindingAdapterPosition == 0) { host.focusFeatured(itemCount - 1); true } else false
                    else -> false
                }
            } else null,
            onFocus = { focused ->
                if (!focused) return@attach
                if (featured) host.onSlideFocused(holder.bindingAdapterPosition)
                else holder.item?.let { host.onCardFocused(card, it) }
            })
        // The focused tile wears a slab of the pack's glass over its own artwork: the poster bends,
        // splits colour and lights its rim while the card holds focus. The slab is invisible on every
        // unfocused tile, so only one lens is ever compositing.
        GlassKit.onGlassFocus(card, art, app, radius)
        PerfProbe.marksEnd()
        return holder
    }

    /** What a held tile does — asked of the holder, not of the bind that last touched it. */
    private fun holdSheet(h: ShelfCardHolder): Boolean {
        val item = h.item ?: return false
        if (item.isLive() || item.type == "genre") return false
        val at = h.bindingAdapterPosition
        if (at !in shown.indices) return false
        CardActions.holdSheet(
            activity, app, api, profileId, item,
            canDismissContinue = dismissible,
            rowId = if (host.managesRows()) row.id else null,
            rowTitle = row.title,
            afterList = { onList ->
                val now = h.bindingAdapterPosition
                if (!onList && myListRow && now in shown.indices) {
                    shown.removeAt(now)
                    notifyItemRemoved(now)
                    notifyItemRangeChanged(now, shown.size - now)
                }
                h.itemView.contentDescription =
                    CardActions.announcement(app, profileId, shown.getOrNull(now) ?: item,
                        itemAnnouncement(item))
                // The sheet just changed what this tile IS, so the next bind has to re-say it.
                h.announcedFor = null
            },
            afterDismiss = {
                val now = h.bindingAdapterPosition
                if (now in shown.indices) {
                    shown.removeAt(now)
                    notifyItemRemoved(now)
                    notifyItemRangeChanged(now, shown.size - now)
                }
                h.announcedFor = null
            },
            afterHideRow = { host.onRowHidden(row.id) },
        )
        return true
    }

    /* --- optional overlays -------------------------------------------------
     * Built the first time a bind asks for them, never on the way past a tile that will not show
     * them. Each builder adds its view at the position the eager tree used, so paint order cannot
     * drift between the two paths.
     */

    /** Add an overlay where the all-at-once tree would have put it: below the featured marker. */
    private fun addOverlay(h: ShelfCardHolder, v: View, lp: FrameLayout.LayoutParams) {
        val tail = h.slideState
        if (tail == null) h.card.addView(v, lp)
        else h.card.addView(v, h.card.indexOfChild(tail), lp)
    }

    /** Anything standing ON the elevated art needs its own step of elevation or the art buries it. */
    private fun overlayZ() = theme.space("posterElevation", 10f) + 2f

    /**
     * The top of a tile's own Z stack: the step a framed plate's overlays ride at. Anything printed OVER the
     * artwork itself — the scrim and the three facts of an over-art tube card — has to clear the photo (which
     * a framed tile elevates above its plate) as well as the glass plate, or the picture paints over the text.
     */
    private fun factsZ() = theme.px(14f).toFloat()

    private fun ensureLogo(h: ShelfCardHolder): ImageView {
        h.logo?.let { return it }
        PerfProbe.span("tile.build logo", 1.0) {
            val logo = ImageView(activity).apply {
                scaleType = ImageView.ScaleType.FIT_CENTER
                visibility = View.GONE
            }
            addOverlay(h, logo, FrameLayout.LayoutParams(cardW - theme.px(28f),
                if (landscape) theme.px(64f) else theme.px(76f)).apply {
                gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                bottomMargin = when {
                    below -> captionH + theme.px(10f)
                    frame -> theme.px(10f)
                    else -> theme.px(8f)
                }
            })
            if (glass) logo.elevation = overlayZ()
            h.logo = logo
        }
        return h.logo!!
    }

    private fun ensureBadge(h: ShelfCardHolder): TextView {
        h.badge?.let { return it }
        PerfProbe.span("tile.build badge", 1.0) {
            val badge = Views.text(app, "meta", 13f,
                if (glass) theme.color("match", "#EF9F42") else Color.WHITE, "", bold = true, maxLines = 1)
            badge.setPadding(theme.px(8f), theme.px(3f), theme.px(8f), theme.px(3f))
            badge.background = if (glass) {
                // The glass chip: the same deep-glass capsule the PIN keys and nav pill ride,
                // with the pack's hairline rim — labels sit ON the art, where the eye lands
                // first (owner ask, 2026-11-03).
                badge.setPadding(theme.px(12f), theme.px(4f), theme.px(12f), theme.px(4f))
                Views.rounded(theme.color("gatePlate", "rgba(8,16,28,0.88)"), theme.px(999f),
                    theme.px(1f), theme.color("glassRim", "rgba(255,255,255,0.38)"))
            } else Views.rounded(Color.argb(185, 8, 8, 8), theme.px(5f))
            addOverlay(h, badge, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                if (tubeOverlay) {
                    // The runtime pill over the art: bottom-right, and lifted clear ABOVE the two-line title
                    // block so it never covers a line of it. Both numbers come from the block's own
                    // arithmetic ([overlayPillBottomPx]); a band pack keeps the placement below.
                    gravity = Gravity.BOTTOM or Gravity.END
                    rightMargin = theme.px(8f) + overlayInsetPx
                    bottomMargin = overlayPillBottomPx + overlayInsetPx
                } else if (tubeFacts) {
                    // The runtime belongs on the artwork's bottom-right edge, above the caption band that
                    // `captionH` just reserved under the art — the reference's own placement.
                    gravity = Gravity.BOTTOM or Gravity.END
                    rightMargin = theme.px(8f); bottomMargin = captionH + theme.px(8f)
                } else {
                    gravity = Gravity.TOP or Gravity.START
                    leftMargin = theme.px(10f); topMargin = theme.px(10f)
                }
            })
            if (tubeOverlay) badge.elevation = factsZ() else if (glass) badge.elevation = overlayZ()
            h.badge = badge
        }
        return h.badge!!
    }

    private fun ensureNum(h: ShelfCardHolder): TextView {
        h.num?.let { return it }
        PerfProbe.span("tile.build num", 1.0) {
            val num = Views.text(app, "h1", 0f, Color.WHITE, "", bold = true, gravity = Gravity.CENTER)
            num.visibility = if (ranked) View.VISIBLE else View.GONE
            addOverlay(h, num, FrameLayout.LayoutParams(theme.px(110f),
                ViewGroup.LayoutParams.MATCH_PARENT).apply { gravity = Gravity.START })
            if (glass) num.elevation = overlayZ()
            h.num = num
        }
        return h.num!!
    }

    private fun ensureChevron(h: ShelfCardHolder): ImageView {
        h.chevron?.let { return it }
        PerfProbe.span("tile.build chevron", 1.0) {
            // The See all tile's badge: a feather chevron on a quiet disc, hidden on every other tile.
            val chevron = ImageView(activity).apply {
                setImageResource(R.drawable.ic_chevron_right)
                scaleType = ImageView.ScaleType.CENTER_INSIDE
                setPadding(theme.px(20f), theme.px(20f), theme.px(20f), theme.px(20f))
                if (glass) {
                    // On a frosted plate the disc is itself frost, with light ink.
                    setColorFilter(theme.color("inkOnWall", "#FFFFFF"), android.graphics.PorterDuff.Mode.SRC_IN)
                    background = Views.rounded(theme.color("discGlass", "rgba(255,255,255,0.16)"), theme.px(999f))
                } else {
                    setColorFilter(theme.ink, android.graphics.PorterDuff.Mode.SRC_IN)
                    background = Views.rounded(theme.surface2, theme.px(999f))
                }
                visibility = View.GONE
            }
            addOverlay(h, chevron, FrameLayout.LayoutParams(theme.px(78f), theme.px(78f)).apply {
                gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
                topMargin = (cardH - theme.px(78f)) / 2 - theme.px(24f)
            })
            if (glass) chevron.elevation = overlayZ()
            h.chevron = chevron
        }
        return h.chevron!!
    }

    private fun ensureCorner(h: ShelfCardHolder): LinearLayout {
        h.corner?.let { return it }
        PerfProbe.span("tile.build corner", 1.0) {
            // IMDb rating and the certificate ride the top-right corner, gold star and plain badge,
            // exactly as the pack's card design drew them.
            val imdb = Views.text(app, "meta", 13f, Color.parseColor("#F6C621"), "", bold = true, maxLines = 1)
            val cert = Views.text(app, "meta", 13f, Color.WHITE, "", bold = true, maxLines = 1)
            if (glass) {
                // Same deep-glass capsule as the NEW/HOT chip: the rating rides ON the art,
                // where the eye lands first (owner ask, 2026-11-03).
                imdb.setPadding(theme.px(12f), theme.px(4f), theme.px(12f), theme.px(4f))
                cert.setPadding(theme.px(12f), theme.px(4f), theme.px(12f), theme.px(4f))
                imdb.background = Views.rounded(theme.color("gatePlate", "rgba(8,16,28,0.88)"),
                    theme.px(999f), theme.px(1f), theme.color("glassRim", "rgba(255,255,255,0.38)"))
                cert.background = imdb.background
            } else {
                imdb.setPadding(theme.px(8f), theme.px(3f), theme.px(8f), theme.px(3f))
                imdb.background = Views.rounded(Color.argb(185, 8, 8, 8), theme.px(5f))
                cert.setPadding(theme.px(8f), theme.px(3f), theme.px(8f), theme.px(3f))
                cert.background = Views.rounded(Color.argb(185, 8, 8, 8), theme.px(5f))
            }
            val corner = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                visibility = View.GONE
            }
            corner.addView(imdb)
            corner.addView(cert, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = theme.px(6f) })
            addOverlay(h, corner, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = Gravity.TOP or Gravity.END
                rightMargin = theme.px(10f); topMargin = theme.px(10f)
            })
            if (glass) corner.elevation = overlayZ()
            h.imdb = imdb; h.cert = cert; h.corner = corner
        }
        return h.corner!!
    }

    /** The rating corner as one call: the bind either shows all three pieces or hides them. */
    private fun cornerOf(h: ShelfCardHolder): Triple<TextView, TextView, LinearLayout> {
        ensureCorner(h)
        return Triple(h.imdb!!, h.cert!!, h.corner!!)
    }

    private fun ensureProgress(h: ShelfCardHolder): android.widget.ProgressBar {
        h.progress?.let { return it }
        PerfProbe.span("tile.build progress", 1.0) {
            val progress = android.widget.ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
                max = 1000
                // The prior bar was the old Netflix red hard-code.  In the Apple pack this is a
                // quiet white playhead over a translucent track, matching the neutral controls.
                val track = GradientDrawable().apply {
                    setColor(Color.argb(84, 255, 255, 255))
                    cornerRadius = theme.px(2f).toFloat()
                }
                val fill = ClipDrawable(GradientDrawable().apply {
                    setColor(Color.argb(235, 255, 255, 255))
                    cornerRadius = theme.px(2f).toFloat()
                }, Gravity.LEFT, ClipDrawable.HORIZONTAL)
                progressDrawable = LayerDrawable(arrayOf(track, fill)).apply {
                    setId(0, android.R.id.background)
                    setId(1, android.R.id.progress)
                }
                visibility = View.GONE
            }
            addOverlay(h, progress, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                theme.px(4f)).apply {
                gravity = Gravity.BOTTOM
                bottomMargin = captionH
            })
            if (glass) progress.elevation = overlayZ()
            h.progress = progress
        }
        return h.progress!!
    }

    override fun onBindViewHolder(holder: ShelfCardHolder, position: Int) {
        // A rail entering a tile pays for this bind inside the frame that is already compositing the
        // rail, so it is measured per tile rather than averaged over the row.
        PerfProbe.span("card.bind ${row.id}", 0.0) { bindCard(holder, position) }
    }

    private fun bindCard(holder: ShelfCardHolder, position: Int) {
        if (seeAll && position >= shown.size) {
            bindSeeAll(holder)
            return
        }
        val item = shown[position]
        holder.item = item
        if (holder.announcedFor !== item || holder.announcedRowId != row.id) {
            // Screen-reader wording costs a buildString per tile; a tile recycled to show the same
            // title on the same row has already been described and needs no re-wording.
            holder.announcedFor = item
            holder.announcedRowId = row.id
            holder.itemView.contentDescription = CardActions.announcement(
                app, profileId, item, itemAnnouncement(item),
                holdHint = "holding opens its options",
            )
        }
        if (item.type == "genre") {
            bindGenre(holder, item)
            return
        }
        holder.itemView.isLongClickable = item.type != "genre"
        holder.chevron?.visibility = View.GONE
        if (featured) holder.itemView.nextFocusUpId = host.navAnchorId()
        // A square framed tile (the Kids stage) wears its facts ON the art like every other
        // card pack — a NEW pill and the rating corner — while its name stays printed below
        // (owner round 5). Scene packs still keep the meta line under the artwork instead.
        val onTileFacts = below && poster && tileSquare
        // p42 parity gate: a tube item that carries its own byline shows it EVEN on the Kids square tile —
        // those tiles print title caps to a Canvas and have never painted a channel line, so gating them
        // out left one pack missing a fact every other pack showed (owner ruling). Hub rows carry no facts,
        // so their gate collapses to exactly the old `(below) && !onTileFacts`.
        val itemFacts = item.cardMeta.isNotBlank() || item.cardDuration.isNotBlank()
        holder.name.text = item.title
        holder.name.visibility = View.VISIBLE
        holder.sub.visibility = if (subVisible(below, onTileFacts, tubeFacts, itemFacts)) View.VISIBLE else View.GONE
        if (subVisible(below, onTileFacts, tubeFacts, itemFacts)) {

            if (theme.packString("captionMeta", "") == "dot") {
                // The glass reference prints "● 7.8 · 2023": an accent dot welded to the
                // rating, the year quieter behind it. One shared format for the whole pack.
                // With the rating and NEW/HOT chips moved ON the art (owner ask, 2026-11-03)
                // the glass caption keeps only the year — repeating the facts under the tile
                // is how they got buried in the first place.
                holder.sub.text = if (glass)
                    (if (item.year > 0) item.year.toString() else "")
                else captionDotLine(item)
            } else {
                val sub = ArrayList<String>()
                // Scene cards put their facts below the artwork; overlay and glass cards use the
                // on-art badge/corner treatment instead. This is a card-layout decision, not a
                // named-theme exception, so any future spacious pack inherits it cleanly.
                if (ranked && below) sub.add("#${position + 1}")
                if (below && item.isNew) sub.add("New")
                if (item.year > 0) sub.add(item.year.toString())
                if (item.match > 0) sub.add("${item.match}% match")
                if (below && item.rating > 0) {
                    sub.add(String.format(java.util.Locale.US, "★ %.1f", item.rating))
                }
                if (below && item.maturity.isNotBlank()) sub.add(item.maturity)
                item.genres.firstOrNull()?.takeIf { it.isNotBlank() }?.let { sub.add(it) }
                holder.sub.text = sub.joinToString(" · ")
            }
            // A ScenixTube card arrives with YouTube's own fact line already composed by the parser
            // (core/TubeParse.kt cardMeta). It outranks the hub-shaped facts above because a YouTube video
            // has no year, no match percentage and no IMDb score to show.
            if (item.cardMeta.isNotBlank()) holder.sub.text = item.cardMeta
        }
        holder.logo?.visibility = View.GONE
        holder.logo?.tag = item.identity + ":logo"
        val imdbR = if (item.rating > 0) String.format(java.util.Locale.US, "★ %.1f", item.rating) else ""
        // The glass pack moved its facts ON the art (owner ask, 2026-11-03): a rating chip
        // top-right and a NEW/HOT chip top-left, deep-glass capsules over the poster — the
        // reference's own tiles carry no text at all, so on-art chips beat a caption line the
        // eye never reaches while scanning. Scene lockups still keep metadata under the image.
        val onArt = !below || glass || onTileFacts
        if (onArt && (imdbR.isNotEmpty() || item.maturity.isNotBlank())) {
            val (imdb, cert, corner) = cornerOf(holder)
            imdb.text = imdbR
            imdb.visibility = if (imdbR.isNotEmpty()) View.VISIBLE else View.GONE
            cert.text = item.maturity
            cert.visibility = if (item.maturity.isNotBlank()) View.VISIBLE else View.GONE
            corner.visibility = View.VISIBLE
        } else {
            // Nothing to show: hide what an earlier tile left standing, build nothing if there is
            // nothing to hide.
            holder.imdb?.let { it.text = ""; it.visibility = View.GONE }
            holder.cert?.let { it.text = ""; it.visibility = View.GONE }
            holder.corner?.visibility = View.GONE
        }
        val facts = ArrayList<String>()
        if (item.cardDuration.isNotBlank()) facts.add(item.cardDuration)
        if (!below || onTileFacts) {
            if (item.isNew) facts.add("NEW")
            if (item.match > 0) facts.add("${item.match}% match")
        } else if (glass) {
            if (item.isNew) facts.add("NEW")
            // The hub's match is how strongly a title fits this house; at 90+ it IS the hot
            // signal, and it reads as one word instead of a percentage on a small chip.
            if (item.match >= 90) facts.add("HOT")
        }
        if (facts.isEmpty()) holder.badge?.visibility = View.GONE
        else ensureBadge(holder).apply {
            text = facts.joinToString(" · ")
            visibility = View.VISIBLE
        }
        val artUrl = if (landscape) item.backdrop ?: item.poster else item.poster ?: item.backdrop
        val logoUrl = item.logo
        // Posters first, logos after: the queue is newest-first, so enqueueing a logo right
        // after its poster ran the decoration ahead of the art. Title logos belong on WIDE tiles
        // (owner ruling): a plain poster is already a title lockup, and the glass pass-12
        // exception for portrait posters is retired (2026-11-03) — the hub's poster art already
        // composes its own lockup, so the overlay double-painted it.
        BrowseImages.load(holder.art, artUrl, cardW) {
            // A wide tile carries the title logo; a poster already has its own lockup. The one
            // portrait exception is a tile with no artwork at all — a logo there names a plate
            // that would otherwise be empty.
            if (logoUrl.isNullOrBlank()) return@load
            if (!landscape && !artUrl.isNullOrBlank()) return@load
            val logo = ensureLogo(holder)
            logo.tag = item.identity + ":logo"
            logo.visibility = View.VISIBLE
            BrowseImages.load(logo, logoUrl, cardW) { ok ->
                logo.visibility = if (ok) View.VISIBLE else View.GONE
                // A scene card keeps its name under the art even when the art carries a logo.
                holder.name.visibility = if (ok && !below) View.GONE else View.VISIBLE
            }
        }
        if (ranked && !below) {
            // A recycled tile may have worn the See all lockup; the rank column rides the left edge.
            val num = ensureNum(holder)
            num.visibility = View.VISIBLE
            num.setPadding(0, 0, 0, 0)
            num.layoutParams = FrameLayout.LayoutParams(theme.px(110f), ViewGroup.LayoutParams.MATCH_PARENT).apply {
                gravity = Gravity.START
            }
            num.text = (position + 1).toString()
            num.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, cardH * 0.44f)
            num.setShadowLayer(theme.px(6f).toFloat(), 0f, 0f, Color.BLACK)
            if (theme.packString("rank", "solid") == "outline") {
                // Apple's board numerals are hollow, not filled: the art stays visible through them.
                num.setTextColor(Color.WHITE)
                num.paint.style = android.graphics.Paint.Style.STROKE
                num.paint.strokeWidth = theme.px(3f).toFloat()
            } else {
                num.setTextColor(Color.WHITE)
                num.paint.style = android.graphics.Paint.Style.FILL
            }
        } else {
            // Reset mutable text paint in case this holder later serves a genre or See all tile.
            holder.num?.let {
                it.visibility = View.GONE
                it.paint.style = android.graphics.Paint.Style.FILL
                it.setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
            }
        }
        val p = item.progress
        if (p != null && p.watchedMs > 0L) {
            ensureProgress(holder).apply {
                visibility = View.VISIBLE
                progress = ((p.positionMs.toFloat() / p.watchedMs.toFloat()).coerceIn(0f, 1f) * 1000).toInt()
            }
        } else {
            holder.progress?.visibility = View.GONE
        }
        // The marker is state, not focus: it stays on the preview belonging to the hero while
        // the visible keyline/glow belongs only to the real D-pad target.
        holder.slideState?.visibility = if (position == host.heroPos()) {
            View.VISIBLE
        } else {
            View.GONE
        }
        holder.itemView.tag = null
        holder.itemView.setOnClickListener {
            if (item.isLive()) host.openLive(item) else host.openDetail(item)
        }
    }

    /**
     * Poster art is intentionally not announced: the card already has a short, useful label.
     * This keeps TalkBack's D-pad walk aligned with the visual hierarchy instead of reading a
     * title, badge, artwork and caption as four separate stops.
     */
    private fun itemAnnouncement(item: Item): String = buildString {
        append(item.title)
        if (item.year > 0) append(", ").append(item.year)
        if (item.match > 0) append(", ").append(item.match).append("% match")
        if (item.isLive()) append(", live")
        append(", open details")
    }

    /** The shelf's last tile: a quiet bordered card with a chevron disc and the words "See all". */
    private fun captionDotLine(item: Item): CharSequence {
        val theme = app.theme
        val sb = android.text.SpannableStringBuilder()
        val rating = when {
            item.rating > 0 -> String.format(java.util.Locale.US, "%.1f", item.rating)
            item.match > 0 -> "${item.match}%"
            else -> null
        }
        if (rating != null) {
            sb.append("●")
            sb.setSpan(android.text.style.ForegroundColorSpan(theme.color("match", "#EF9F42")),
                0, 1, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.append(" ").append(rating)
            sb.setSpan(android.text.style.ForegroundColorSpan(theme.color("captionInk", "#EAF1F6")),
                2, sb.length, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            if (item.year > 0) sb.append("   ").append(item.year.toString())
        } else if (item.year > 0) {
            sb.append(item.year.toString())
        }
        if (item.isNew) {
            if (sb.isNotEmpty()) sb.append("   ")
            sb.append("New")
            sb.setSpan(android.text.style.ForegroundColorSpan(theme.color("match", "#EF9F42")),
                sb.length - 3, sb.length, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        return sb
    }

    private fun bindSeeAll(holder: ShelfCardHolder) {
        holder.item = null
        holder.itemView.tag = "see-all"
        holder.itemView.contentDescription = "See all ${row.title}"
        // Cancel any in-flight poster/logo decode from the card this view used to hold; a
        // callback that still matches the old URL would paint over the See all lockup.
        holder.art.tag = "see-all:" + row.id
        holder.logo?.tag = "see-all:" + row.id
        holder.art.setImageDrawable(null)
        holder.art.setBackgroundColor(Color.TRANSPARENT)
        // Glass: a frosted translucent plate on the wall (fill + rim + sheen + cast shadow),
        // not an opaque paper card — other packs keep their bordered sheet.
        holder.art.background = if (glass) GlassKit.tilePlate(app, theme.radius("card", 6f),
            theme.color("seeAllGlassA", "rgba(232,240,248,0.16)"),
            theme.color("seeAllGlassB", "rgba(196,210,224,0.08)"))
        else Views.rounded(theme.surface, theme.radius("card", 6f), theme.px(1f), theme.line)
        holder.name.text = row.title
        holder.name.visibility = View.VISIBLE
        holder.sub.visibility = View.GONE
        holder.logo?.visibility = View.GONE
        holder.corner?.visibility = View.GONE
        holder.badge?.visibility = View.GONE
        holder.progress?.visibility = View.GONE
        holder.slideState?.visibility = View.GONE
        // The See all lockup is a chevron and one centred label: the only two overlays this tile needs.
        ensureChevron(holder).visibility = View.VISIBLE
        val num = ensureNum(holder)
        num.visibility = View.VISIBLE
        num.setPadding(0, 0, 0, 0)
        num.text = "See all"
        num.setTextColor(if (glass) theme.color("inkOnWall", "#FFFFFF") else theme.ink2)
        num.gravity = Gravity.CENTER
        num.paint.style = android.graphics.Paint.Style.FILL
        num.setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
        num.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, theme.px(21f).toFloat())
        num.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            topMargin = (cardH - theme.px(78f)) / 2 + theme.px(64f)
        }
        holder.itemView.setOnClickListener { host.openRowFull(row) }
    }

    /**
     * A genre has no poster of its own — the hub sends null art for these tiles, and an empty
     * plate with a badge read as a broken card. So the tile IS the artwork: a diagonal colour
     * wash keyed to the genre's name (every shelf shows the same tile in the same colours),
     * with the name set large inside it, as Apple TV's category tiles are.
     */
    private fun bindGenre(holder: ShelfCardHolder, item: Item) {
        holder.itemView.tag = "genre"
        holder.itemView.contentDescription = "Browse ${item.title}"
        var hash = 0
        for (c in item.title.lowercase()) hash = (hash * 31 + c.code) % 360
        val hue = hash.toFloat()
        // The tile is a wash, not a poster. Retag the recycled views first so a late image
        // callback for the card they used to hold cannot show through the colour plate.
        holder.art.tag = "genre:" + item.identity
        holder.logo?.tag = "genre:" + item.identity
        holder.art.setImageDrawable(null)
        holder.art.setBackgroundColor(Color.TRANSPARENT)
        // The Glass pack never prints an opaque plate: the genre's own colour wash sits at
        // translucent alpha over the wall with the pack's rim + sheen, and the tile's
        // elevation casts its shadow — same three material layers as every Glass surface.
        holder.art.background = if (glass) GlassKit.tilePlate(app, theme.radius("card", 6f),
            Color.HSVToColor(0xA8, floatArrayOf(hue, 0.55f, 0.78f)),
            Color.HSVToColor(0x88, floatArrayOf((hue + 42f) % 360f, 0.80f, 0.42f)))
        else GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            intArrayOf(
                Color.HSVToColor(floatArrayOf(hue, 0.55f, 0.78f)),
                Color.HSVToColor(floatArrayOf((hue + 42f) % 360f, 0.80f, 0.42f)),
            ),
        )
        holder.name.visibility = View.GONE
        holder.sub.visibility = View.GONE
        holder.logo?.visibility = View.GONE
        holder.badge?.visibility = View.GONE
        holder.corner?.visibility = View.GONE
        holder.progress?.visibility = View.GONE
        holder.slideState?.visibility = View.GONE
        holder.chevron?.visibility = View.GONE
        // A category tile is one label on a wash of colour: the numeral view is its label.
        val num = ensureNum(holder)
        num.visibility = View.VISIBLE
        num.text = item.title
        num.setTextColor(Color.WHITE)
        num.gravity = Gravity.CENTER
        num.maxLines = 2
        num.setPadding(theme.px(16f), 0, theme.px(16f), 0)
        num.paint.style = android.graphics.Paint.Style.FILL
        num.setShadowLayer(theme.px(10f).toFloat(), 0f, theme.px(2f).toFloat(), Color.argb(160, 0, 0, 0))
        num.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, cardH * 0.22f)
        num.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, cardH
        ).apply { gravity = Gravity.TOP }
        // A genre tile opens the genre's own full list, not a title-word search for "crime".
        // A catalogue tile (from the Browse addons row) opens that addon's catalogue instead.
        holder.itemView.setOnClickListener {
            val intent = Intent(activity, SectionActivity::class.java)
                .putExtra(SectionActivity.EXTRA_PROFILE, profileId)
                .putExtra(SectionActivity.EXTRA_TITLE, item.title)
            if (item.identity.startsWith("catalog:")) {
                val rest = item.identity.removePrefix("catalog:")
                intent.putExtra(SectionActivity.EXTRA_ADDON, rest.substringBefore(':'))
                intent.putExtra(SectionActivity.EXTRA_CATALOG, rest.substringAfter(':', ""))
            } else {
                intent.putExtra(SectionActivity.EXTRA_GENRE, item.title)
            }
            activity.startActivity(intent)
        }
    }
}


/**
 * One shelf tile. Four views are permanent — the card itself, its artwork and its two caption lines —
 * because every tile draws them. The rest are created on demand by [ShelfAdapter]'s ensure* builders
 * and stay null on the tiles that never show them: on this pack an ordinary poster tile carries six
 * views, not fourteen, and the panel pays for the eight only where a logo, a chip, a numeral, a
 * chevron, a rating corner or a resume playhead actually stands.
 */
class ShelfCardHolder(
    val card: FrameLayout, val art: ImageView, val name: TextView, val sub: TextView,
) : RecyclerView.ViewHolder(card) {
    var logo: ImageView? = null
    var badge: TextView? = null
    var num: TextView? = null
    var progress: android.widget.ProgressBar? = null
    var slideState: View? = null
    var imdb: TextView? = null
    var cert: TextView? = null
    var corner: LinearLayout? = null
    var chevron: ImageView? = null
    var item: Item? = null

    /** What this tile was last described as, so a recycled re-bind does not re-word it. */
    var announcedFor: Any? = null
    var announcedRowId: String? = null
}


