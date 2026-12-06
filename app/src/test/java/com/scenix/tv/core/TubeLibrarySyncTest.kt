package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Test

class TubeLibrarySyncTest {
    private fun entry(id: String, at: Long) = TubeEntry(id, id, "", "", at)

    @Test
    fun `a temporarily missing clip stays local and a Hub removal clears an eligible clip`() {
        val missing = entry("missing", 1)
        val removed = entry("removed", 2)
        val shared = entry("shared", 3)
        val snapshot = TubeLibrary.reconcile(
            listOf(removed, missing), listOf(shared), setOf("removed", "shared"), emptySet(),
        )
        assertEquals(listOf(shared, missing), snapshot)
    }

    @Test
    fun `an outstanding local edit wins until the Hub acknowledges it`() {
        val saved = entry("saved", 4)
        val pending = setOf("saved", "unsaved")
        val remote = listOf(entry("unsaved", 3), entry("shared", 2), entry("shared", 2))
        val snapshot = TubeLibrary.reconcile(
            listOf(saved), remote, setOf("saved", "shared", "unsaved"), pending,
        )
        assertEquals(listOf(saved, entry("shared", 2)), snapshot)
    }

    @Test
    fun `Hub Kids eligibility approves only the exact synced upload`() {
        val clip = entry("approved", 1).copy(alternateVideoIds = listOf("other-upload"))
        val child = TubeProfile.Band.CHILD
        assertEquals(null, TubeLibrary.visibleEntry(clip, child, emptySet()))
        assertEquals(clip.copy(alternateVideoIds = emptyList()),
            TubeLibrary.visibleEntry(clip, child, emptySet(), setOf("approved", "other-upload")))
        assertEquals(null, TubeLibrary.visibleEntry(clip.copy(videoId = "unreviewed"), child,
            emptySet(), setOf("approved")))
    }

    @Test
    fun `native and Hub cards use the same Watch later identity`() {
        val id = "abcdefghijk"
        val tvCard = TubeRows.itemOf(YtCard(id, "Clip", "", ""))
        assertEquals(id, TubeRows.videoIdOf(tvCard))
        assertEquals(id, TubeRows.videoIdOf(tvCard.copy(identity = "yt:$id", isTubeVideo = false)))
        assertEquals(null, TubeRows.videoIdOf(tvCard.copy(isTubeVideo = false)))
        assertEquals(null, TubeRows.videoIdOf(tvCard.copy(identity = "yt:short")))
        assertEquals(null, TubeRows.videoIdOf(tvCard.copy(identity = "yt:$id", type = "movie")))
    }
}
