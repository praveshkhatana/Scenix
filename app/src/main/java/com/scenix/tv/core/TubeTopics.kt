package com.scenix.tv.core

/** Names of content destinations. Each catalogue row keeps the destination of the provider that served it. */
internal object TubeTopics {
    const val HOME = "tube_home"
    const val LIBRARY = "library"

    data class Topic(val key: String, val title: String)

    private val grown = listOf(
        Topic("music", "Music"), Topic("gaming", "Gaming"), Topic("sports", "Sports"),
        Topic("news", "News"), Topic("live", "Live"), Topic("movies", "Movies & TV"),
        Topic("podcasts", "Podcasts"),
    )
    private val child = listOf(
        Topic("kids_shows", "Shows"), Topic("kids_music", "Music"),
        Topic("kids_learning", "Learning"), Topic("kids_explore", "Explore"),
    )

    fun discovery(band: TubeProfile.Band): List<Topic> = when (band) {
        TubeProfile.Band.PRESCHOOL -> child.filterNot { it.key == "kids_explore" }
        TubeProfile.Band.CHILD -> child
        TubeProfile.Band.TEEN -> grown.filterNot { it.key == "live" }
        TubeProfile.Band.ADULT -> grown
    }

    fun navigation(viewer: TubeProfile.Viewer): List<Topic> =
        listOf(Topic(HOME, "Discover")) + discovery(viewer.band) + Topic(LIBRARY, "Library")

    fun rowVisible(selected: String, topic: String): Boolean = selected == HOME || selected == topic
}
