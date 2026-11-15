package com.scenix.tv.core

/**
 * The geometry of one shelf tile, reduced to the facts that decide which recycled holder may be
 * handed to it.
 *
 * A RecyclerView recycles by view type alone. Home's rails share one pool, so a tile that survives
 * one shelf is offered to the next — and a ranked numeral must never come back wearing a landscape
 * still's proportions, or a framed tile an unframed row's flat edges. [viewType] is therefore the
 * whole identity of a tile shape: two rows whose specs agree may share every holder between them, and
 * two rows whose specs differ can never share one. That is what makes a deeper, shared pool safe on a
 * 2 GB panel instead of merely larger.
 */
object ShelfShape {

    /** Everything about a row and its pack that changes the shape of the tiles it draws. */
    class Spec(
        val poster: Boolean,
        val landscape: Boolean,
        val ranked: Boolean,
        val frame: Boolean,
        val below: Boolean,
        val square: Boolean,
        val glass: Boolean,
        val featured: Boolean,
        val seeAll: Boolean,
    )

    const val POSTER = 1
    const val LANDSCAPE = 2
    const val RANKED = 4
    const val FRAME = 8
    const val BELOW = 16
    const val SQUARE = 32
    const val GLASS = 64
    const val FEATURED = 128
    const val SEE_ALL = 256

    /** One bit per shape fact, so equal specs give equal types and differing specs never do. */
    fun viewType(s: Spec): Int =
        (if (s.poster) POSTER else 0) or
            (if (s.landscape) LANDSCAPE else 0) or
            (if (s.ranked) RANKED else 0) or
            (if (s.frame) FRAME else 0) or
            (if (s.below) BELOW else 0) or
            (if (s.square) SQUARE else 0) or
            (if (s.glass) GLASS else 0) or
            (if (s.featured) FEATURED else 0) or
            (if (s.seeAll) SEE_ALL else 0)
}
