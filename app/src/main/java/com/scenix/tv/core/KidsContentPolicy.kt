package com.scenix.tv.core

/** Local classification for a child when the standalone backend has no Hub ratings service. */
internal object KidsContentPolicy {
    private val childGenres = setOf("family", "kids", "children")
    private val childGroups = childGenres + setOf("animation", "education")
    private val adultGenres = setOf("horror", "crime", "thriller", "war", "mystery")
    private val ages = mapOf(
        "g" to 0, "u" to 0, "tv-y" to 0, "tv-g" to 0, "tv-y7" to 7, "tv-y7-fv" to 7,
        "u/a 7+" to 7, "pg" to 7, "tv-pg" to 7, "pg-13" to 13, "tv-14" to 14,
        "ua" to 13, "u/a" to 13, "m" to 15,
    )
    private val numericCertificate = Regex("^(?:u/a )?([0-9]{1,2})[+a]?$")

    fun allows(item: Item, age: Int): Boolean {
        val rating = item.maturity.trim().lowercase()
        val genres = item.genres.map { it.trim().lowercase() }
        if (rating.isNotBlank()) {
            val minimum = ages[rating] ?: numericCertificate.matchEntire(rating)?.groupValues?.get(1)
                ?.toIntOrNull()?.takeIf { it in 3..18 }
            if (minimum == null || minimum >= 16 || minimum > age) return false
        }
        val groups = if (item.identity.startsWith("local:")) genres.flatMap { it.split('/') } else genres
        return when (item.type) {
            "channel", "video" -> groups.any(childGroups::contains)
            "movie", "series" -> rating.isNotBlank() ||
                (genres.any(childGenres::contains) && genres.none(adultGenres::contains))
            else -> false
        }
    }
}
