package com.scenix.tv.tube

import com.scenix.tv.sdk.ThemeScreenContract

/**
 * The transport's D-pad grammar, as arithmetic.
 *
 * A television focus bug is normally found by a person on a sofa, one press at a time. This file is the
 * part of the transport that can be wrong in a way a machine can see: which stop the ring is on, and
 * where a press sends it. [TubeTransport] owns the views; this owns the route between them, and
 * `TransportPadTest` walks it without a screen.
 *
 * The contract the owner's remote sees, stated once:
 *
 * | from          | UP                | DOWN                      | LEFT / RIGHT      | OK / BACK          |
 * |---------------|-------------------|---------------------------|-------------------|--------------------|
 * | chrome hidden | reveal → seek bar | reveal → seek bar         | reveal → seek bar | (activity decides) |
 * | seek bar      | dismiss on Tube   | first chip (or stay empty)| (activity seeks)  | (activity decides) |
 * | chip          | seek bar          | stay — no dead end        | previous / next   | (runs the chip)    |
 * | sheet         | previous row      | next row                  | (content decides) | back to the anchor |
 *
 * "Stay" is deliberate rather than "fall through to Android focus search": a stop that hands focus to
 * geometry is a stop that can hand it to a hidden card, an invisible rail, or nowhere at all. The
 * component consumes the press instead, which is the difference between a focus bug and a no-op.
 *
 * A host row BELOW the transport (the ScenixTube up-next strip) is not part of this arithmetic, but its
 * claim is: [belowClaimAllowed] states from which stop a row below may take a DOWN at all. It can only
 * ever be claimed from a chip — the timeline's DOWN belongs to the chip row first. Skipping over the
 * controls to reach a suggestion is exactly what made "options select nahi kar sakta" (owner, 2026-11-22).
 */
enum class PadKey { UP, DOWN, LEFT, RIGHT, OK, BACK }

/** Whether a row mounted BELOW the transport may claim a DOWN pressed while the ring is on [from]. */
fun belowClaimAllowed(from: Stop): Boolean = from is Stop.Chip

/** The in-place sheets the transport can open. The content of each belongs to the surface that mounts it. */
enum class SheetKind { QUALITY, SUBTITLES, AUDIO, SPEED, EPISODES }

/** Where the ring can be. Pure data: no views, no context, no player. */
sealed interface Stop {
    /** The whole chrome is down and the picture is clean. */
    data object Hidden : Stop

    /** The timeline above the chip row. */
    data object Seek : Stop

    /** The [index]-th visible chip, left to right, in the order the surface mounted them. */
    data class Chip(val index: Int) : Stop

    /**
     * An in-place sheet: [row] is the ring inside it, [anchor] is the chip that opened it (so BACK can
     * give the ring back to exactly that control), and [rows] is how many rows the sheet holds.
     */
    data class Sheet(val kind: SheetKind, val row: Int, val anchor: Int, val rows: Int) : Stop
}

/**
 * The ten controls one transport component knows how to drive (the owner's list), in the order a
 * remote reads them. A surface mounts the subset it can actually act on; the ScenixTube-only two are
 * [NEXT] ("Next clip") and [SAVE].
 */
enum class Control {
    PLAY, PREVIOUS, BACK_10, FORWARD_10, NEXT, SPEED, QUALITY, SUBTITLES, AUDIO, SAVE,
    /** Household surfaces only: Fit/Fill/Zoom. Not a tube control. */
    PICTURE_SIZE,
    /** Household surfaces only: the episode list inside the player. Not a tube control. */
    EPISODES,
}

/**
 * The mounted orders, as data, so the declaration a surface makes can be asserted instead of
 * discovered: the tube row must keep its tube-only chips, and the household row must never gain one.
 */
object TransportRows {
    /** Every control the component can drive. */
    val standard: List<Control> = listOf(
        Control.PLAY, Control.PREVIOUS, Control.BACK_10, Control.FORWARD_10, Control.NEXT,
        Control.SPEED, Control.QUALITY, Control.SUBTITLES, Control.AUDIO, Control.SAVE,
    )

    /**
     * What a ScenixTube clip mounts today: play, −10 s, Subtitles, Audio, Speed, Quality, Picture size,
     * Next clip, Save — the chips the owner approved on /tmp/p61_chrome.png, in that visual order.
     */
    val tube: List<Control> = listOf(
        Control.PLAY, Control.BACK_10, Control.SUBTITLES, Control.AUDIO, Control.SPEED,
        Control.QUALITY, Control.PICTURE_SIZE, Control.NEXT, Control.SAVE,
    )

    /**
     * What household media mounts: the same transport, no tube-only chip. [Control.NEXT] is "Next episode"
     * here (hidden until the answer names one) and [Control.EPISODES] exists only for a series.
     */
    val household: List<Control> = controls("householdTransport")
    val householdDividers: Set<Control> = controls("dividersBefore").toSet()

    private fun controls(key: String): List<Control> {
        val names = ThemeScreenContract.player.presentation.getJSONArray(key)
        return List(names.length()) { Control.valueOf(names.getString(it)) }
    }

    /** The chips only a ScenixTube clip is allowed to mount. */
    val tubeOnly: Set<Control> = setOf(Control.SAVE)
}

/**
 * The arithmetic [TubeTransport] applies to every direction press. Pure by design: the tests below are
 * the proof, and the component is not allowed to invent its own route beside it.
 */
object TransportPad {

    /** Keep a stop inside the row that is actually mounted (a title can lose a chip between answers). */
    fun normalize(stop: Stop, chips: Int): Stop {
        val n = chips.coerceAtLeast(0)
        return when (stop) {
            Stop.Hidden, Stop.Seek -> stop
            is Stop.Chip -> if (n == 0) Stop.Seek else Stop.Chip(stop.index.coerceIn(0, n - 1))
            is Stop.Sheet -> stop.copy(
                row = if (stop.rows <= 0) 0 else stop.row.coerceIn(0, stop.rows - 1),
                anchor = if (n == 0) 0 else stop.anchor.coerceIn(0, n - 1),
            )
        }
    }

    /**
     * Where the ring goes on [key] from [from]. [chips] is how many chips the surface has mounted
     * (visible ones only — an invisible chip is not a stop a remote can land on).
     */
    fun nextStop(from: Stop, key: PadKey, chips: Int, dismissAtTop: Boolean = false): Stop {
        val n = chips.coerceAtLeast(0)
        return when (val here = normalize(from, n)) {
            Stop.Hidden -> if (key == PadKey.BACK) Stop.Hidden else Stop.Seek
            Stop.Seek -> when (key) {
                // DOWN is the road into the row: every chip is one press away from the timeline.
                PadKey.DOWN -> if (n == 0) Stop.Seek else Stop.Chip(0)
                PadKey.UP -> if (dismissAtTop) Stop.Hidden else Stop.Seek
                else -> Stop.Seek
            }
            is Stop.Chip -> when (key) {
                PadKey.UP -> Stop.Seek
                PadKey.LEFT -> Stop.Chip((here.index - 1).coerceAtLeast(0))
                // The last chip is the end of the row, not a hole in it.
                PadKey.RIGHT -> Stop.Chip((here.index + 1).coerceAtMost(n - 1))
                PadKey.DOWN, PadKey.OK, PadKey.BACK -> here
            }
            is Stop.Sheet -> when (key) {
                PadKey.UP -> here.copy(row = (here.row - 1).coerceAtLeast(0))
                PadKey.DOWN -> here.copy(row = (here.row + 1).coerceAtMost((here.rows - 1).coerceAtLeast(0)))
                PadKey.LEFT, PadKey.RIGHT -> here
                // A sheet ends where it began: the chip that opened it takes the ring back.
                PadKey.OK, PadKey.BACK -> Stop.Chip(if (n == 0) 0 else here.anchor.coerceIn(0, n - 1))
            }
        }
    }

    /**
     * The stop a freshly opened sheet puts the ring on. [anchor] is where the ring was when the chip was
     * pressed (a chip, normally; a surface that opens from the timeline is anchored on chip 0), [selected]
     * is the row the content wants the ring on, and [rows] is what the sheet actually built.
     */
    fun sheetStop(anchor: Stop, kind: SheetKind, rows: Int, selected: Int): Stop {
        val count = rows.coerceAtLeast(0)
        val anchorIndex = when (val a = anchor) {
            is Stop.Chip -> a.index.coerceAtLeast(0)
            else -> 0
        }
        val row = if (count == 0) 0 else selected.coerceIn(0, count - 1)
        return Stop.Sheet(kind, row, anchorIndex, count)
    }

    /** The chip a sheet's BACK/OK returns the ring to, or -1 when there is no chip row to return to. */
    fun anchorOf(sheet: Stop.Sheet, chips: Int): Int =
        if (chips <= 0) -1 else sheet.anchor.coerceIn(0, chips - 1)

    /**
     * Every chip index a viewer can reach by pressing keys from [from] without leaving the transport.
     * The tests use it for "reachable from anywhere"; the component uses it only for its own logging.
     */
    fun reachableChips(from: Stop, chips: Int): Set<Int> {
        val n = chips.coerceAtLeast(0)
        if (n == 0) return emptySet()
        val seen = LinkedHashSet<Int>()
        val queue = ArrayDeque<Stop>()
        val visited = HashSet<Stop>()
        queue.add(normalize(from, n))
        var guard = 0
        while (queue.isNotEmpty() && guard++ < 10_000) {
            val at = queue.removeFirst()
            if (!visited.add(at)) continue
            if (at is Stop.Chip) seen.add(at.index)
            for (k in PadKey.entries) {
                val next = nextStop(at, k, n)
                if (next is Stop.Sheet) continue   // a sheet is a detour, not a chip route
                if (next !in visited) queue.add(next)
            }
        }
        return seen
    }
}