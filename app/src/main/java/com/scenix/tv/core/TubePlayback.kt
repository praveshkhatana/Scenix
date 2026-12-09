package com.scenix.tv.core

/** Matching uploads share a tile and retain a bounded, ordered list of playback candidates. */
object TubePlayback {
    private val videoId = Regex("[A-Za-z0-9_-]{11}")
    private const val MAX_UPLOADS = 4

    fun uploadIds(primary: String, alternatives: List<String>): List<String> =
        (listOf(primary) + alternatives).filter(videoId::matches).distinct().take(MAX_UPLOADS)

    data class Selection<T>(val id: String, val copies: List<T>)

    /** Try the selected level, then the copy that already rendered. Other adaptive levels are not the request. */
    fun qualitySwitchCopies(copies: List<YtStream>, previous: YtStream, height: Int?): List<YtStream> {
        // A rung that is ciphered or already carries an error will not serve here; keep it out of
        // what is proposed, the same filter the resolve path applies before handing a list in. The
        // copy that already rendered is never dropped — a rung that cannot be served must not kill
        // playback — and the order (requested, rendered, self-contained) stands.
        fun alive(copy: YtStream) = !copy.ciphered && copy.error.isBlank()
        val requested = if (height == null) copies.filter { alive(it) }.take(1)
        else copies.filter { it.height == height && alive(it) }.take(2)
        val selfContained =
            copies.firstOrNull { it.audioUrl.isBlank() && it.height <= previous.height && alive(it) }
        return (requested + previous + listOfNotNull(selfContained)).distinctBy { it.url }
    }

    fun <T> firstPlayable(
        ids: List<String>,
        attempted: MutableSet<String>,
        candidates: (String) -> List<T>,
    ): Selection<T>? {
        for (id in ids) {
            if (!attempted.add(id)) continue
            val copies = candidates(id)
            if (copies.isNotEmpty()) return Selection(id, copies)
        }
        return null
    }
}
