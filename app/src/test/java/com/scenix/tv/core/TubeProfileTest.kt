package com.scenix.tv.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The age half of the household rule, stated as numbers so it can be argued about. A profile's own age decides
 * the band; the kids flag only speaks when no age was ever set; and nothing in this mapping reads the active
 * pack, which is the mistake that made a kids profile see adult shelves on p17.
 */
class TubeProfileTest {

    private fun viewer(kids: Boolean, age: Int?) = TubeProfile.Viewer("p1", kids, age, emptyList())

    /**
     * The content-type half of the kids rule, per band: what a search is allowed to ask for. Verified on the
     * set as Kid 2 (age 11 → CHILD): `tube-gate: band=child, age=11, kids=true — sections offered:
     * kids, music, gaming`, with 7 too-long cards dropped from the kids home and 9 from gaming. The token
     * itself was previously buried in the network plugin, where nothing could assert it.
     */
    @Test
    fun `a child band's search carries the video-type filter`() {
        assertEquals("EgIQAQ%3D%3D", TubeProfile.searchParams(TubeProfile.Band.PRESCHOOL))
        assertEquals("EgIQAQ%3D%3D", TubeProfile.searchParams(TubeProfile.Band.CHILD))
    }

    @Test
    fun `a teen or adult search asks for nothing`() {
        // null means the field is simply absent from the body, which is what "no narrowing" looks like.
        assertEquals(null, TubeProfile.searchParams(TubeProfile.Band.TEEN))
        assertEquals(null, TubeProfile.searchParams(TubeProfile.Band.ADULT))
    }

    @Test
    fun `the bands a search narrows for are exactly the two child ones`() {
        val narrowed = TubeProfile.Band.entries.filter { TubeProfile.searchParams(it) != null }
        assertEquals(listOf(TubeProfile.Band.PRESCHOOL, TubeProfile.Band.CHILD), narrowed)
    }

    @Test
    fun `the hub's age number picks the band`() {
        assertEquals(TubeProfile.Band.PRESCHOOL, viewer(true, 3).band)
        assertEquals(TubeProfile.Band.PRESCHOOL, viewer(true, 6).band)
        assertEquals(TubeProfile.Band.CHILD, viewer(true, 7).band)
        assertEquals(TubeProfile.Band.CHILD, viewer(true, 12).band)
        assertEquals(TubeProfile.Band.TEEN, viewer(false, 13).band)
        assertEquals(TubeProfile.Band.TEEN, viewer(false, 17).band)
        assertEquals(TubeProfile.Band.ADULT, viewer(false, 18).band)
    }

    /** An adult pack with a child logged in is still a child's tube; the flag alone decides when no age exists. */
    @Test
    fun `a kids profile with no age on record is treated as a child, never an adult`() {
        assertEquals(TubeProfile.Band.CHILD, viewer(true, null).band)
        assertEquals(TubeProfile.Band.ADULT, viewer(false, null).band)
    }

    /** A log line may name a band and an age; it never carries the person's name. */
    @Test
    fun `the gate describes itself without naming the viewer`() {
        val text = viewer(true, 5).describe()
        assertEquals("band=preschool, age=5, kids=true", text)
        assertEquals("band=teen, age=15", viewer(false, 15).describe())
    }
}
