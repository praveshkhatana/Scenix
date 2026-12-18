package com.scenix.tv

import android.animation.ValueAnimator
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.util.Base64
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MergingMediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.PlayerView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.scenix.tv.core.HubEndpoint
import com.scenix.tv.core.LocalServer
import com.scenix.tv.core.TorrentEngine
import com.scenix.tv.core.TorrentHandoff
import com.scenix.tv.core.YouTubeTubePlugin
import com.scenix.tv.core.TubeHttpDataSource
import com.scenix.tv.core.TubeCaptionTrack
import com.scenix.tv.core.TubeCaptions
import com.scenix.tv.core.TubeLibrary
import com.scenix.tv.core.TubePlayback
import com.scenix.tv.core.YtCard
import com.scenix.tv.core.YtNext
import com.scenix.tv.core.YtStream
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Focus
import com.scenix.tv.core.HomeLayoutSpec
import com.scenix.tv.core.TubeRows
import com.scenix.tv.core.Item
import com.scenix.tv.core.Programme
import com.scenix.tv.core.Motion
import com.scenix.tv.core.PlaybackOriginPolicy
import com.scenix.tv.core.AdaptiveStartup
import com.scenix.tv.core.QualityChoice
import com.scenix.tv.core.BandwidthHonesty
import com.scenix.tv.core.AudioPreference
import com.scenix.tv.core.Theme
import com.scenix.tv.core.Views
import com.scenix.tv.tube.Control
import com.scenix.tv.tube.SheetKind
import com.scenix.tv.tube.TransportPad
import com.scenix.tv.tube.TransportRows
import com.scenix.tv.tube.TubeGlyph
import com.scenix.tv.tube.TubeGlyphView
import com.scenix.tv.tube.TubeSeekLine
import com.scenix.tv.tube.TubeTransport
import com.scenix.tv.plugins.player.Ceilings
import org.json.JSONArray
import org.json.JSONObject

/**
 * Native television playback.
 *
 * The hub still owns the decision: it ranks the copies, measures them and answers `POST /app/v1/play`
 * with one URL, its headers, its tracks and the next episode. This activity only opens that answer in
 * Media3 and draws the remote-first chrome around it — play/pause, a scrubber, audio, subtitles,
 * speed and source. Nothing here re-ranks, transcodes or guesses; the same contract the web player
 * speaks is spoken natively, with the same optional Basic token.
 *
 * The behaviours that make a free copy watchable live here too:
 *   · `503 warming` is a Preparing state, not an error: ask again at the hub's `retryAfterMs`.
 *   · a copy that fails is replaced by the next ranked one at the same position, bounded, through
 *     `POST /app/v1/switch` with the tried copies excluded.
 *   · progress is posted every [progressPostMs] and on pause/exit, so Continue Watching is the hub's.
 *   · a live channel has no scrubber and no speed, and left/right at rest zaps the live row.
 *   · a series rolls into its next episode with a visible countdown and an Undo window.
 */
// Media3's player tuning and analytics surface is intentionally experimental. The TV player is the
// only owner of that surface; opting in here keeps the acknowledgement scoped to playback code.
@OptIn(UnstableApi::class)
class PlayerActivity : Activity() {

    private lateinit var app: AppContext
    private lateinit var profileId: String
    /**
     * Non-blank when this screen plays a ScenixTube clip. The play answer then comes from the tube plug-in
     * instead of the hub, and the fetch honours the one thing YouTube's signed URLs insist on: a bounded
     * range per request (an unbounded one answers 302 and silently throttles the stream to nothing).
     */
    private var tubeVideoId: String = ""
    private var tubeResolvedVideoId = ""
    private var tubeUploadResolving = false
    private var tubeAlternateVideoIds: List<String> = emptyList()
    private val tubeAttemptedUploads = LinkedHashSet<String>()
    private val tube by lazy { YouTubeTubePlugin(applicationContext, profileId) }
    // ---- ScenixTube extras, all of them inert while [tubeVideoId] is blank ---------------------------------
    /**
     * The copies of this clip this screen may still try, best first: the ladder behind whatever is playing.
     * A rung the viewer picked leads it; the last rendered copy follows the requested level directly.
     */
    private val tubeLadder = ArrayList<YtStream>()
    /** Addresses already asked for in this clip, so a failover never re-offers the copy that just failed. */
    private val tubeTried = HashSet<String>()
    /** The candidate attached to the player. */
    private var tubeCurrent: YtStream? = null
    /** A first video frame confirms a candidate before it is shown as playing or used for recovery. */
    private var tubeRendered: YtStream? = null
    private var tubeRenderedHeight = 0
    /** The previously rendered copy kept while a requested quality is being tried. */
    private var tubeRescue: YtStream? = null
    /** The quality menu's rows for this clip, computed on the resolve thread so the sheet never waits on a network. */
    private var tubeQualityChoices: List<QualityChoice> = emptyList()
    /** The subtitle rows this clip offered, and whether that question has been answered yet. */
    private var tubeCaptions: List<TubeCaptionTrack> = emptyList()
    private var tubeCaptionsReady = false
    /** Requests a late caption answer must not overwrite a newer clip's answer. */
    private var tubeCaptionsGen = 0
    /** The factory the tube copy is fetched through, kept so a merged picture+sound attach uses it too. */
    private var tubeMediaFactory: DataSource.Factory? = null
    private var tubeNextBusy = false
    /** History is written once a clip has really been watched, not the moment it was opened. */
    private var tubeHistoryWritten = false
    // ---- the up-next strip under the transport (tube only) --------------------------------------
    /**
     * The rail of YouTube's own suggestions, drawn with the SHARED shelf card ([ShelfAdapter]) so the
     * tile under this film is the same object as the one on the tube page. Null until the chrome first
     * appears for a clip: a clip whose chrome never comes up never pays for the query, and household
     * media never builds any of this at all.
     */
    private var tubeNextRail: RecyclerView? = null
    /** The "Up next" head plus the shared card's rail, carried as one band so a reset removes both. */
    private var tubeNextRailWrap: LinearLayout? = null
    private var tubeNextAdapter: ShelfAdapter? = null
    /** The rail's own routes, pointed at this screen: a tile plays in place, nothing leaves the player. */
    private val tubeNextHost by lazy { TubeNextShelfHost() }
    private var tubeNextLoading = false
    private var tubeNextLoaded = false
    /** Guards a late answer from painting tiles for a clip that is no longer on screen. */
    private var tubeNextGen = 0
    /** The transport control the ring left to walk the rail; UP and BACK return it there. */
    private var tubeNextReturn: View? = null
    private var tubeNextPosition = RecyclerView.NO_POSITION
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }
    private val handler = Handler(Looper.getMainLooper())
    private val theme get() = app.theme
    /**
     * The cinema chrome's accent comes from the pack, so the seeker and the preloader belong to the
     * theme the viewer chose. A pack whose brand is almost black (Kids) would disappear on the black
     * player page; those packs lend their bright kids/alert colour instead.
     */
    private val playerAccent: Int
        get() {
            val explicit = theme.colorOr("playerAccent", -1)
            if (explicit != -1) return explicit
            val brand = theme.color("brand", "#2D8CFF")
            val lum = (0.299f * Color.red(brand) + 0.587f * Color.green(brand)
                + 0.114f * Color.blue(brand)) / 255f
            return if (lum < 0.18f) theme.color("kids", "#FFD60A") else brand
        }
    // The player is a black room in every pack. Wall-pack inks (Kids is dark, Clean is light) belong
    // to their shelves, not over a film, so the cinema chrome states its own palette once.
    private val playerInk = Color.WHITE
    private val playerInk2 = Color.argb(0xB9, 255, 255, 255)
    private val playerInk3 = Color.argb(0x99, 255, 255, 255)
    // The rating star is a fact colour owned by the pack ([Theme.ratingStar]), so the cinema chrome and
    // the shelves draw one gold instead of each carrying its own.
    private val playerGold get() = theme.ratingStar

    // ---- what is playing ------------------------------------------------------------------
    private data class PlaySpec(
        val identity: String,
        val type: String,
        val season: Int,
        val episode: Int,
        val title: String,
    )

    /** A stable identity for a row in the episode sheet while its views are rebuilt per season. */
    private data class EpisodeRowKey(val season: Int, val episode: Int)

    private var spec: PlaySpec? = null
    /** The spec the player is actually holding, which can trail [spec] while a new answer is in flight. */
    private var loadedSpec: PlaySpec? = null
    private var loadedTitle = ""
    private var loadedAnswer: JSONObject? = null
    private var answer: JSONObject? = null
    private var live = false
    /** Cached next-episode play reply for instant "Play next" with zero buffering. */
    private var prefetchedNextReply: JSONObject? = null
    /** Whether a prefetch request is currently in flight. */
    private var prefetchInFlight = false
    /** Sponsor segments for the current video, from sponsor.ajay.app: [startMs, endMs] pairs. */
    private var sponsorSegments: List<Pair<Long, Long>> = emptyList()
    /** Whether a sponsor lookup is in flight. */
    private var sponsorLookupInFlight = false
    /** The sponsor segment the viewer is currently inside or approaching (within 5s). */
    private var currentSponsorSegment: Pair<Long, Long>? = null
    /** Chip for skipping a sponsor segment, mirrors skipChip. */
    private var skipAdChip: TextView? = null
    /** Debug catalogue: draw the real chrome on a sample title, without asking the hub for a copy. */
    private var previewMode = false
    /** Whether the chrome is up; captions ride above it when it is, and drop to the safe area when not. */
    private var chromeUp = true
    private var captionFraction = 0.29f
    /** One pending remux re-open per seek gesture; a held key must not spawn a stream per repeat. */
    private var seekApplied = false
    private var landingCheck: Runnable? = null
    private var retriedLanding = false
    /**
     * Cold-seek guard state (see [seekGuardCheck]): one warmer-copy switch and one revert per committed
     * seek. [seekGuardTargetMs] < 0 disarms them; [seekWarmPlayed] remembers the copies that put a
     * picture up this session, the strongest warmth evidence a client can honestly hold.
     */
    private var seekGuardTargetMs = -1L
    private var seekGuardArmedAtMs = 0L
    private var seekFailoverUsed = false
    private var seekRevertUsed = false
    private var seekFailoverFromSource: JSONObject? = null
    private var seekFailoverFromKey = ""
    private var seekFailoverSwitchedAtMs = 0L
    private var seekRevertTicks = 0
    private var seekCatchUpChipActive = false
    private val seekWarmPlayed = HashSet<String>()
    /** The target of a seek still waiting for its remux; repeated presses accumulate from it. */
    private var pendingSeekTarget = -1L
    /** Latest position a user seek has asked for; coalesced and applied after a quiet period. */
    private var seekGeneration = 0
    /** Runnable that applies the coalesced user seek once the quiet period elapses. */
    private var userSeekRunnable: Runnable? = null
    /** Why the last manual copy did not start; shown at the top of Quality until one does. */
    private var sourceFailureNote = ""
    private var displayTitle = ""
    private var currentSourceLabel = ""
    /** The copy the viewer explicitly picked; empty means Auto (the hub's ranked pick). */
    private var chosenSourceKey = ""
    /** The engine's live peer count for the copy being watched, or -1 when it is not P2P. */
    private var peerCount = -1
    /** The viewer named this copy; a stall must be reported, never silently swapped for another. */
    private var strictSource = false
    /** Set while a manual switch is in flight, so success can record the choice. */
    private var pendingSourceKey = ""
    private var audioTracks = JSONArray()
    /** Languages this title can play, including donors the hub can mix into the picture. */
    private var audioOptions = JSONArray()
    // The audio languages this TITLE offers, not just the copy on screen. A quality/source switch
    // re-answers /play, and a different file (or a different donor pool) used to hand back a
    // different language list: Hindi present at 480p, gone at 1080p, English only at 4K. A language
    // belongs to the title, so entries are merged by language and never dropped while the same
    // episode is playing.
    private val audioCatalog = LinkedHashMap<String, JSONObject>()
    private var audioCatalogKey = ""
    // Every copy this title has offered, keyed by its label. The Quality menu is a property of the
    // title too: after switching 1080 → 720 → Auto, the hub answered with fewer alternatives each
    // time and the previous copy vanished from the list. Remembering them keeps the menu stable and
    // still lets the hub verify a stale one when it is chosen.
    private val sourceCatalog = LinkedHashMap<String, JSONObject>()
    private var embeddedSubs = JSONArray()
    private var hubSubs = JSONArray()
    private var subsInItem = 0
    private var alternatives = JSONArray()
    private var nextEpisode: JSONObject? = null
    /** Full episode list for the series in play, read from meta the first time Episodes is opened. */
    private var episodesList: JSONArray? = null
    private var episodesFetching = false
    /** Season the Episodes menu is showing; 0 means "follow whatever episode is playing". */
    private var epSeason = 0
    /**
     * A season switch rebuilds the sheet. Keep the episode number as data across that rebuild so
     * there is one focus request, rather than a race between the default selection and a later
     * attempt to restore the viewer's position.
     */
    private var pendingEpisodeFocus: EpisodeRowKey? = null
    private var selectedAudioId: String? = null
    private var selectedSubId: String? = null
    /** How many times this session swapped audio tracks after the panel refused a codec. */
    private var audioTrackSwitches = 0
    /** The language column's current filter in the subtitle sheet. */
    private var subLangFilter = ""
    private var audioChosen = false
    /**
     * The household's ordered audio languages, as user data — `prefs.audioLanguages` for this profile,
     * read from `/app/v1/prefs` when the player opens. It arrives in whatever order the person left it
     * and this file never adds to it: nothing here knows that Hindi outranks English, because that is a
     * fact about one family, not about the product. Empty means nobody stated an order, and then the
     * copy's own default is what plays.
     */
    private var prefAudioOrder = listOf<String>()
    /** Where [prefAudioOrder] came from for this answer: `prefs`, `cache` or `none`. Logged, so a proof can say which. */
    private var prefAudioSource = "none"
    /** Guards a late prefs reply from a profile/person that has since changed mid-open. */
    private var prefAudioGen = 0
    /**
     * The LANGUAGE of the track the viewer pressed, kept across copies. A row id belongs to one file, so
     * carrying it into another is how a Quality change used to move the sound without anyone touching Audio.
     */
    private var chosenAudioLang = ""
    /** A language the viewer asked for by hand; ranked above the household's list until they choose Auto. */
    private var requestedAudioLang = ""
    /** Set when the copy in play cannot carry the language asked for, so the screen says so once per answer. */
    private var audioUnmetLang = ""
    /** The codec of the row the viewer pressed, so a new copy can offer the same thing rather than its number. */
    private var chosenAudioCodec = ""
    /**
     * The ordered list for what the viewer READS. The household named one preference — "Hindi → English →
     * content language" — and it governs sound and text alike, so this is their subtitle list when they
     * spelled one out and [prefAudioOrder] otherwise. Two hardcoded sorts, one for each track type, is how
     * a family's taste ends up hardcoded twice and wrong twice.
     */
    private var prefSubOrder = listOf<String>()
    /** Where [prefSubOrder] came from: `prefs`, `cache` or `audio` (the household never split the two). */
    private var prefSubSource = "none"
    /** The LANGUAGE of the subtitle row the viewer pressed, kept across copies the way audio's is. */
    private var chosenSubLang = ""
    private var subChosen = false
    private var speed = 1f
    /**
     * In-app volume, separate from the television's own hardware level: the remote owns the room,
     * but a stream whose mix is louder than the rest still needs a per-player trim. The level is a
     * field, not derived from ExoPlayer, so it survives source/episode switches for the session.
     */
    private var volume = 1f
    private var muted = false
    private var volumeBeforeMute = 1f
    private var durationMs = 0L
    /** A Hub HLS ladder opens on its lightest supported rung while the link is being measured. */
    private var startRungPending = false
    private var startRungLocked = false
    private val adaptiveStartup = AdaptiveStartup()
    /** A rung the viewer pinned from the Quality menu, in pixels; 0 means adaptive selection. */
    private var forcedRungHeight = 0
    private var bandwidthMeter: DefaultBandwidthMeter? = null
    /**
     * Film time where the current HLS ladder begins. An adaptive resume is transcoded from the saved
     * playhead, so the player's own timeline starts at zero while the viewer still expects 12:34.
     * Every readout, seek and saved progress adds this back; zero for a direct copy.
     */
    private var timelineOffsetMs = 0L
    private var maxPosition = 0L
    private var lastSavedPosition = -1L
    private var nextProgressAt = 0L
    /**
     * The last position the viewer actually committed to, in film time: a seek target, the position a
     * start() was told to open at, or the playhead while frames were moving. A (re)prepared player
     * clock reads 0 before its first frame, and a recovery that samples [filmPosition] then hands that
     * 0 to the hub — the resume or seek restarts from the beginning and the restart overwrites the
     * viewer's next press. Every recovery sampler below takes the max of the two.
     */
    private var lastIntentPositionMs = 0L
    /** Live watch time, counted only while frames move, flushed to the hub as `watchMs` deltas. */
    private var liveWatchMs = 0L
    private var liveWatchBaseAt = 0L
    private var requestGen = 0

    /**
     * The hub said "this copy is preparing, ask again" and a retry is already scheduled. While that
     * is true the preloader must not fail over on its own clock: a cold P2P engine on a television
     * legitimately spends 30 s on its first peer lookup, and a failover walk racing the warming
     * retry only splits the engine between two copies.
     */
    private var warmingPending = false
    private var subsGen = 0
    private var failovers = 0
    private var sameCopyRetries = 0
    /** Set when a subtitle payload failed to parse (bad VTT/SRT); subtitles stay off for this title. */
    private var textTrackBlocked = false

    // build 96 loop: resuming into a cold swarm used to end in CANNOT PLAY even though the same title
    // plays from zero within seconds. These three fields power one honest self-fallback (see
    // handlePlaybackError) plus its promise that the saved spot survives until the viewer passes it.
    private var resumeFallback = false

    // build 96 loop fix: the spot the cold-swarm fallback is holding for the viewer. start(0) must not
    // re-aim through pendingSeekTarget (that looped 403 -> fallback -> same offset forever), but the
    // progress guard below still needs the saved spot to protect, which it now reads from here.
    private var resumeHeldMs = 0L

    // build 96 loop: whether the cold-swarm sentence has already been spoken this viewing, so a press
    // that the hub restarted from zero mentions it once and not on every re-preparation.
    private var resumeFallbackSpoken = false

    // build 96 loop: how many times this viewing has re-opened itself after the parser met garbage, and
    // whether the sentence about it has been spoken. Two re-opens is patience; a third malformed header
    // means the copy itself is broken and the failure card is honest news rather than a recoverable slip.
    private var parseRetries = 0
    private var parseNoteSpoken = false
    private var lastRequestedStartMs = 0L
    private var frameGeometryReady = false
    /** Bounded re-tunes after a live feed closed its body mid-evening; reset when a picture plays. */
    private var liveEndedRetries = 0
    private var bufferingSince = 0L
    private var recoveryScheduled = false
    /** Picture the player is holding, in ms ahead of the playhead, and how long it has been shrinking. */
    private var cushionAheadMs = -1L
    private var cushionFalling = 0
    private var cushionSwitches = 0
    /**
     * The last cushion evidence taken while a frame was actually moving, kept across the freeze that
     * follows it. [cushionAheadMs] is cleared the moment playback stops, so by the time the 12 s stall
     * clock fires the only record of WHY the picture froze has been erased — and a copy that was being
     * outrun by its own film then gets the same patience as one the hub merely reopened behind the scenes.
     */
    private var lastLiveCushionMs = -1L
    private var lastLiveFallingTicks = 0
    /** True when this buffering spell began with the picture already running out. */
    private var ranDry = false
    /**
     * A copy that is still filling is not a copy that failed. The watchdog waits before spending the
     * retry/failover budget; an ExoPlayer error still gets its own two soft reloads first.
     */
    private fun usableAlternative(src: JSONObject): Boolean =
        playbackSourceKey(src).isNotBlank() && !src.optBoolean("unsupported", false) && deadHint(src).isBlank()

    private fun canRotate(list: JSONArray? = alternatives): Boolean =
        !live && !strictSource && tubeVideoId.isBlank() && failovers < MAX_FAILOVERS &&
            list != null && (0 until list.length()).any { i ->
                list.optJSONObject(i)?.let { usableAlternative(it) &&
                    playbackSourceKey(it) != playbackSourceKey(answer?.optJSONObject("picked")) } == true
            }

    /** Stall count for this session's picture: every buffer edge AFTER this source played, web tally parity. */
    private var stallCount = 0

    // ExoPlayer need not emit another BUFFERING edge when a seek replaces a pending load.
    private fun ensureBufferWatch(p: ExoPlayer) {
        if (p.playbackState != Player.STATE_BUFFERING || bufferingSince != 0L || recoveryScheduled) return
        bufferingSince = System.currentTimeMillis()
        // A buffer edge after this source has put a picture on screen is a stall, not a late start.
        // Count it the way the web's watchdog counts "waiting" events, and speak at the counts the
        // web speaks at (2 and 5). A source that never played is a start failure: the preloader and
        // dead-copy clocks own that story, and the tally must not borrow it.
        if (!live && readyForThisSource) {
            stallCount++
            if (stallCount == 2 || stallCount == 5) {
                setStatus(
                    "This source has stalled $stallCount times since play began · Quality lists the others",
                    "warn",
                )
            }
        }
        handler.postDelayed(stallCheck, if (canRotate()) 8_000L else STALL_AFTER_MS)
    }

    private val stallCheck = Runnable {
        if (isFinishing || isDestroyed || tubeUploadResolving) return@Runnable
        val p = player ?: return@Runnable
        if (p.playbackState != Player.STATE_BUFFERING) {
            bufferingSince = 0L
            return@Runnable
        }
        // Max of the committed intent and the live clock: during a stall the clock can still read 0
        // (a restart in flight), and restarting there would drop the viewer back to the beginning.
        val pos = playhead(p)
        // A freeze that began with a thin cushion is a copy losing the rate race, not a hiccup on a copy
        // that is keeping pace. The second twelve-second reload of the same starved stream is twelve more
        // seconds of loading card, so a copy that ran dry gets one retry before the viewer is moved.
        if (!canRotate() && sameCopyRetries < (if (ranDry) 1 else 2)) {
            sameCopyRetries++
            showCenter("Still loading this copy…", true)
            // Gen-guarded like every HTTP path: a switch or an episode jump that resolved while this
            // retry was queued must not be restarted at the OLD item's playhead when the lambda fires.
            val gen = requestGen
            handler.postDelayed({
                if (!isFinishing && gen == requestGen) answer?.let { start(it, pos, playWhenReady = true) }
            }, 1200L)
            bufferingSince = 0L
            return@Runnable
        }
        if (!recoveryScheduled) {
            recoveryScheduled = true
            showCenter("This copy is taking too long — trying a lighter one…", true)
            failoverToNext(preferLower = true)
        }
    }
    private val tried = LinkedHashSet<String>()
    /** When this copy was last started, and whether it has ever produced a playable state. */
    private var sourceStartedAt = 0L
    private var readyForThisSource = false
    private var firstByteDeadlineMs = com.scenix.tv.core.StallBudget.CAP_MS
    /** What the answer said about this copy's bitrate, kept only so the log can name the threshold used. */
    private var firstByteNeedMbps: Double? = null
    /**
     * A source that never delivers a byte is not "still loading". The stall clock above re-loads the same
     * dead copy twice before it spends a failover, which is right for a copy that once had a picture and
     * wrong for one that has never had anything; media3 sits on such a source for two minutes by itself.
     * This check ends that wait at the deadline the copy's own stated bitrate sets (see [StallBudget]).
     */
    private val deadCopyCheck = Runnable {
        if (isFinishing || isDestroyed || recoveryScheduled || readyForThisSource || tubeUploadResolving) return@Runnable
        val p = player ?: return@Runnable
        if (p.playbackState != Player.STATE_BUFFERING) return@Runnable
        if (live || strictSource || failovers >= MAX_FAILOVERS) return@Runnable
        recoveryScheduled = true
        val waited = System.currentTimeMillis() - sourceStartedAt
        Log.i(TAG, "no byte from this copy in ${waited}ms" +
            (firstByteNeedMbps?.let { " (it asked for ${String.format("%.2f", it)} Mbps)" } ?: "") +
            " — asking for another")
        showCenter("This copy never started — trying another one…", true)
        failoverToNext(preferLower = true)
    }

    /**
     * Cold-seek guard. A committed seek on a cold copy spends seconds re-joining its swarm before the
     * picture moves, and the hub cannot serve that wait away. If the picture has not reached the mark
     * by 2.5 s and another listed copy is warmer — played with a picture this session, a file host that
     * needs no swarm handshake, or a counted live swarm — switch to it once at the same offset. One
     * attempt per seek, never during a resume fallback, never on top of a stall recovery already in
     * flight, and the switch spends the same [MAX_FAILOVERS] budget the stall watchdog counts against.
     */
    private val seekGuardCheck: Runnable = Runnable {
        if (isFinishing || isDestroyed) return@Runnable
        val p = player ?: return@Runnable
        val target = seekGuardTargetMs
        if (target < 0 || live || resumeFallback || pendingSeekTarget < 0) return@Runnable
        if (p.playbackState == Player.STATE_READY && filmPosition(p) >= target - 1000L) return@Runnable
        // Bytes started arriving a beat ago: this copy is landing, the guard is spent.
        if (bufferingSince != 0L && System.currentTimeMillis() - bufferingSince < 1200L) return@Runnable
        val cur = answer ?: return@Runnable
        val curKey = playbackSourceKey(cur.optJSONObject("picked"))
        if (recoveryScheduled) {
            Log.i(TAG, "SEEK GUARD: stall recovery already in flight on $curKey — the watchdog owns this seek")
            return@Runnable
        }
        if (failovers >= MAX_FAILOVERS) {
            Log.i(TAG, "SEEK GUARD: failover budget spent — staying on $curKey")
            return@Runnable
        }
        if (seekFailoverUsed) return@Runnable
        val spec = spec ?: return@Runnable
        val warmer = warmerSeekAlternative(curKey)
        if (warmer == null) {
            Log.i(TAG, "SEEK GUARD: no warmer candidate in the shelf — the cold copy keeps this seek")
            return@Runnable
        }
        val warmerKey = playbackSourceKey(warmer)
        seekFailoverFromSource = cur.optJSONObject("picked")
        seekFailoverFromKey = curKey
        seekFailoverUsed = true
        failovers++
        if (curKey.isNotBlank()) tried.add(curKey)
        val waitedMs = System.currentTimeMillis() - seekGuardArmedAtMs
        Log.i(TAG, "SEEK FAILOVER $curKey->$warmerKey ms=$waitedMs target=$target")
        setStatus("Catching up on a warmer copy…", "warn")
        seekFailoverSwitchedAtMs = System.currentTimeMillis()
        seekRevertTicks = 0
        askSwitch(bodyFor(spec, target, warmer, tried.toMutableSet()), target,
            playWhenReady = true, warmTries = 4, automatic = true, quiet = true, cause = "seek")
        handler.postDelayed(seekRevertCheck, 500L)
    }

    /**
     * The judge after the warmer switch: if that copy also fails to reach the mark, go back to the copy
     * the viewer was on exactly once. A revert that stalls too is left to the stall watchdog — the pair
     * can never ping-pong.
     */
    private val seekRevertCheck: Runnable = Runnable {
        if (isFinishing || isDestroyed) return@Runnable
        val target = seekGuardTargetMs
        if (target < 0) return@Runnable
        val p = player ?: return@Runnable
        if (pendingSeekTarget < 0 ||
            (p.playbackState == Player.STATE_READY && filmPosition(p) >= target - 1000L)) {
            seekGuardTargetMs = -1L
            return@Runnable
        }
        seekRevertTicks++
        if (seekRevertTicks > 60) {
            Log.i(TAG, "SEEK REVERT: judge gave up after 30s of checks — the stall watchdog owns it from here")
            seekGuardTargetMs = -1L
            seekFailoverFromSource = null
            return@Runnable
        }
        // The warmer copy has not attached yet: the judge keeps polling instead of reverting onto the
        // copy that is already running, which would cancel the switch mid-flight.
        val curKeyNow = playbackSourceKey(answer?.optJSONObject("picked"))
        val attached = curKeyNow.isNotBlank() && curKeyNow != seekFailoverFromKey
        val waitedLongEnough = System.currentTimeMillis() - seekFailoverSwitchedAtMs >= 4000L
        if (!attached || !waitedLongEnough) {
            repostSeekRevertCheck()
            return@Runnable
        }
        val back = seekFailoverFromSource
        if (seekRevertUsed || back == null) {
            seekGuardTargetMs = -1L
            seekFailoverFromSource = null
            return@Runnable
        }
        seekRevertUsed = true
        val newKey = curKeyNow
        val backKey = playbackSourceKey(back)
        Log.i(TAG, "SEEK REVERT $newKey->$backKey ms=${System.currentTimeMillis() - seekFailoverSwitchedAtMs} target=$target")
        setStatus("Going back to your first copy…", "warn")
        askSwitch(bodyFor(spec ?: return@Runnable, target, back, tried.toMutableSet()), target,
            playWhenReady = true, warmTries = 4, automatic = true, quiet = true, cause = "seek")
        seekFailoverSwitchedAtMs = System.currentTimeMillis()
    }

    /** The revert judge re-checks itself every 500 ms; a named post keeps the val's initializer finite. */
    private fun repostSeekRevertCheck() {
        handler.postDelayed(seekRevertCheck, 500L)
    }

    /** Honest catch-up chip: 1.5 s without the picture at the mark is a wait the viewer should hear about. */
    private val seekCatchUpChip: Runnable = Runnable {
        if (isFinishing || isDestroyed) return@Runnable
        if (seekCatchUpChipActive) return@Runnable
        val p = player ?: return@Runnable
        // Only a buffering player means "no picture at your mark"; a READY player sitting on an old
        // position is the landingCheck's problem, not the chip's.
        if (pendingSeekTarget >= 0 && !live && seekGuardTargetMs >= 0 && p.playbackState != Player.STATE_READY) {
            seekCatchUpChipActive = true
            Log.i(TAG, "SEEK CATCH-UP: no picture at target after 1500ms — chip shown")
            setStatus("Catching up at your mark…", "warn")
        }
    }
    private var liveChannels: List<Item> = emptyList()
    /** Channels this session already failed to tune. The zap ring parks them (see [markChannelDead]). */
    private val deadChannels = HashSet<String>()
    /** True while Picture size is on Zoom; the surface stays scaled across retunes. */
    private var zoomSurface = false
    private var liveLoaded = false
    /** How many times the live wall has been asked for after answering empty (see [prefetchLiveChannels]). */
    private var liveRetries = 0
    private var pausedForBackground = false
    /** True while the viewer asked for the picture's own audio instead of the hub's language mix. */
    private var mixDisabled = false
    /** The last `audioMix` the hub negotiated, kept so the Audio menu can switch back to it. */
    private var mixHint: JSONObject? = null
    /** The hub can mark an episode's intro window; zero means no window, so no button is invented. */
    private var introStartMs = 0L
    private var introEndMs = 0L
    private var skipChip: TextView? = null

    // ---- media ----------------------------------------------------------------------------
    private var player: ExoPlayer? = null
    /** Whether [player]'s meter was created for a verified hub-owned local HLS ladder. */
    private var playerUsesLocalLadderSeed = false
    private var http: DefaultHttpDataSource.Factory? = null
    private var playerView: PlayerView? = null
    private var preloadOverlay: FrameLayout? = null
    private var preloadLine: PreloadLine? = null
    private var preloadFill: ValueAnimator? = null
    private var preloadDismissing = false
    private var preloadShownAt = 0L
    /** The playhead-buffer mark taken when the preloader appears; growth past it means bytes are flowing. */
    private var preloadBufferMarkMs = -1_500L
    private var preloadStatus: TextView? = null
    private var preloadFallback: Runnable? = null

    /** How far the player has buffered, in ms from the media start (0 when nothing is buffered yet). */
    private fun bufferedMs(): Long = player?.let { p ->
        if (p.playbackState == Player.STATE_IDLE) return 0L
        maxOf(0L, p.bufferedPosition)
    } ?: 0L

    // ---- chrome ---------------------------------------------------------------------------
    private lateinit var root: FrameLayout
    private lateinit var overlay: FrameLayout
    private lateinit var topBar: LinearLayout
    /**
     * The one transport component. It owns the bottom bar, the timeline, the chip row and the in-place
     * sheets; this activity supplies what each control currently says and what pressing it does. The
     * fields below are the surface's handles onto it, not a second copy of its views.
     */
    private lateinit var transport: TubeTransport
    private val bottomBar: LinearLayout get() = transport.view
    private val seekLine: TubeSeekLine get() = transport.seekLine
    private val elapsed: TextView get() = transport.elapsed
    private val remaining: TextView get() = transport.remaining
    /** The name of the focused control, shown above the transport while the viewer is in it. */
    private lateinit var controlHint: TextView
    private lateinit var titleView: TextView
    private lateinit var metaView: TextView
    private lateinit var ratingBadge: TextView
    private lateinit var statusView: TextView
    private lateinit var liveBadge: TextView
    /** The resolution the decoder is actually showing, not the one the menu asked for. */
    private lateinit var qualityBadge: TextView
    private val playButton: TubeGlyphView get() = chip("play")
    private val rewindButton: TubeGlyphView get() = chip("rewind")
    private val nextButton: TubeGlyphView? get() = transport.chip("next")
    private val audioButton: TubeGlyphView get() = chip("audio")
    private val subButton: TubeGlyphView get() = chip("subs")
    private val speedButton: TubeGlyphView get() = chip("speed")
    private val qualityButton: TubeGlyphView get() = chip("quality")
    private val aspectButton: TubeGlyphView get() = chip("aspect")
    private val episodesButton: TubeGlyphView? get() = transport.chip("episodes")
    private val tubeNextButton: TubeGlyphView? get() = transport.chip("tube-next")
    private val tubeSaveButton: TubeGlyphView? get() = transport.chip("tube-save")
    private var volumeShowing = false
    private var volumePanel: View? = null
    private var volumeSlider: VolumeSlider? = null
    private var volumeValue: TextView? = null
    private var volumeIconView: ImageView? = null
    private lateinit var centerBox: LinearLayout
    private lateinit var centerSpinner: android.view.View
    private lateinit var centerText: TextView

    /** The open sheet, as the component sees it (the frame and the trap are its; the rows are ours). */
    private val panel: View? get() = transport.sheetView
    private val panelKind: SheetKind? get() = transport.openKind
    private val panelRows: List<View> get() = transport.rows()

    private var errorShowing = false
    private var nextShowing = false
    private var undoShowing = false
    private var undoSpec: PlaySpec? = null
    /** Where the viewer sat in the episode auto-advance just left; Undo goes back TO it, not to 0. */
    private var undoPositionMs = 0L

    private val hideRunnable = Runnable { hideChrome() }
    /** Clears the scrub target bubble shortly after the last LEFT/RIGHT press. */
    private var scrubClear: Runnable? = null
    private var ticker: Runnable? = null
    private var nextTicker: Runnable? = null
    private var undoRunnable: Runnable? = null
    private var statusClear: Runnable? = null

    private val controlsHideMs
        get() = theme.token("player", "controlsHideMs", 6000.0).toInt().coerceAtLeast(2000)
    private val progressPostMs
        get() = theme.token("player", "progressPostMs", 10000.0).toLong().coerceAtLeast(5000L)
    private val autoplayMs
        get() = theme.token("player", "autoplayCountdownMs", 7000.0).toInt().coerceAtLeast(0)
    private val seekBackMs get() = theme.seekBackMs.toLong()
    private val seekForwardMs get() = theme.seekForwardMs.toLong()

    // =========================================================================================
    // lifecycle
    // =========================================================================================

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        app = (application as ScenixApp).ctx
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        val identity = intent?.getStringExtra(EXTRA_IDENTITY).orEmpty()
        previewMode = intent?.getBooleanExtra(EXTRA_PREVIEW, false) == true
        // A catalogue capture may ask for a pack the television is not currently wearing. Load it for
        // this activity only; the next process start returns to the household's saved theme.
        if (previewMode) {
            intent?.getStringExtra(EXTRA_THEME)?.takeIf { it.isNotBlank() }?.let { id ->
                val dm = resources.displayMetrics
                app.theme = Theme.load(this, assets, dm.widthPixels, dm.heightPixels,
                    Theme.assetFor(assets, id), app.prefs.uiZoom())
            }
        }
        // The catalogue opens the chrome on a sample title; a real play still requires a profile and
        // an identity, exactly as before.
        if (!previewMode && (profileId.isBlank() || identity.isBlank())) {
            finish()
            return
        }
        tubeVideoId = if (intent?.getBooleanExtra(EXTRA_TUBE, false) == true) identity else ""
        if (tubeVideoId.isNotBlank()) {
            tubeAlternateVideoIds = intent?.getStringArrayListExtra(EXTRA_TUBE_ALTERNATES).orEmpty()
        }
        val spec = PlaySpec(
            identity = identity,
            type = intent?.getStringExtra(EXTRA_TYPE).orEmpty().ifBlank { "movie" },
            season = intent?.getIntExtra(EXTRA_SEASON, 0) ?: 0,
            episode = intent?.getIntExtra(EXTRA_EPISODE, 0) ?: 0,
            title = intent?.getStringExtra(EXTRA_TITLE).orEmpty(),
        )
        displayTitle = spec.title
        // The real player is built only after /play identifies the delivery origin. A Studio preview
        // has no delivery answer, so it keeps an unseeded player solely for its static chrome.
        if (previewMode) buildPlayer(seedLocalLadder = false)
        buildViews()
        setContentView(root)
        if (previewMode) {
            showChromePreview()
            return
        }
        open(spec, intent?.getLongExtra(EXTRA_POSITION_MS, 0L) ?: 0L,
            resume = intent?.getBooleanExtra(EXTRA_FROM_START, false) != true)
        if (live || spec.type == "channel" || spec.type == "live") prefetchLiveChannels()
        ticker = object : Runnable {
            override fun run() {
                tick()
                handler.postDelayed(this, 500L)
            }
        }.also { handler.postDelayed(it, 500L) }
    }

    override fun onStop() {
        super.onStop()
        if (isFinishing) return
        // A TV asleep behind a paused activity must not keep decoding, and the hub still deserves the
        // playhead the viewer left on.
        pausedForBackground = player?.isPlaying == true
        player?.playWhenReady = false
        saveProgress(force = true)
    }

    override fun onStart() {
        super.onStart()
        // Coming back from the launcher to a paused player with the chrome already faded left a black
        // screen until a key was pressed. Bring the ring back; the viewer decides whether to resume.
        if (pausedForBackground) {
            pausedForBackground = false
            updatePlayLabel()
            showChrome(focus = true)
        }
    }

    override fun onDestroy() {
        saveProgress(force = true)
        ticker?.let { handler.removeCallbacks(it) }
        nextTicker?.let { handler.removeCallbacks(it) }
        undoRunnable?.let { handler.removeCallbacks(it) }
        statusClear?.let { handler.removeCallbacks(it) }
        handler.removeCallbacks(hideRunnable)
        userSeekRunnable?.let { handler.removeCallbacks(it) }
        landingCheck?.let(handler::removeCallbacks)
        userSeekRunnable = null
        seekGeneration++
        // A suggestion query still in flight belongs to a screen that no longer exists; the generation
        // bump makes its answer discard itself instead of painting tiles on a finished activity.
        resetTubeNextRail()
        if (::transport.isInitialized) transport.abandon()
        playerView?.player = null
        player?.release()
        player = null
        bandwidthMeter = null
        playerUsesLocalLadderSeed = false
        super.onDestroy()
    }

    // =========================================================================================
    // media
    // =========================================================================================

    private fun buildPlayer(seedLocalLadder: Boolean) {
        val httpFactory = DefaultHttpDataSource.Factory()
            // NOT setUserAgent: DefaultHttpDataSource applies the factory's UA AFTER the per-request
            // properties, so the hub's own User-Agent — the browser UA live feeds demand — was silently
            // replaced by ours on every IPTV request (Referer survived, UA did not). The fallback lives
            // in defaultRequestProperties instead, which the answer's headers may still override.
            .setConnectTimeoutMs(10000)
            .setReadTimeoutMs(30000)
            .setAllowCrossProtocolRedirects(true)
        httpFactory.setDefaultRequestProperties(mapOf("User-Agent" to "Scenix/0.1"))
        http = httpFactory

        val ctx = app
        // A hub with HUB_TOKEN protects its own URLs, including the gateway's stream. The token is
        // added only for this hub's origin: a direct third-party stream must never learn the
        // household's token.
        val base = HubEndpoint.base(this)
        val hubOrigin = Uri.parse(base)
        // A ScenixTube copy is fetched through the windowed source: YouTube's signed addresses answer a
        // bounded range with 206 and an unbounded one with a 302 into a throttled stream, which is the
        // difference between a clip that plays and one that spins. The same source also serves the copy's
        // adaptive SOUND leg and its side-loaded subtitles — and those subtitles are local `file://`
        // documents no HTTP source can open — so a tube route chooses its source per address. Everything
        // downstream, and the household route below, is unchanged: on a household title this whole block
        // stays null and the very same factory as before is built.
        tubeMediaFactory = if (tubeVideoId.isNotBlank()) {
            val tubeSource = TubeHttpDataSource(
                TUBE_UA, TAG,
                // A refused separate sound leg is the one pattern the plug-in learns from, and this screen
                // is where the refusal is seen. Without it every later open leads with a pair Google fences.
                onSoundRefused = { tube.notePairedAudioRefused() },
                extraHeaders = mapOf("Referer" to "https://www.youtube.com/tv"),
            )
            TubeRouteDataSourceFactory(tubeSource, DefaultDataSource.Factory(this, httpFactory))
        } else null
        val dataSource: DataSource.Factory = if (tubeMediaFactory != null) tubeMediaFactory!!
        else ResolvingDataSource.Factory(
            DefaultDataSource.Factory(this, httpFactory)
        ) { dataSpec ->
            val token = app.prefs.hubToken()
            if (token.isNotBlank() && sameOrigin(dataSpec.uri, hubOrigin)) {
                val basic = Base64.encodeToString("scenix:$token".toByteArray(), Base64.NO_WRAP)
                dataSpec.withAdditionalHeaders(mapOf("Authorization" to "Basic $basic"))
            } else {
                dataSpec
            }
        }
        // A Hub ladder gets a conservative seed before the supported tracks are known. Other
        // delivery origins use Media3's own estimate.
        val meterBuilder = DefaultBandwidthMeter.Builder(this)
            // A network-type callback at startup would otherwise replace the LAN seed with media3's
            // country default (often 1 Mbps) before the first segment is measured.
            .setResetOnNetworkTypeChange(false)
        if (seedLocalLadder) {
            meterBuilder.setInitialBitrateEstimate(PlaybackOriginPolicy.LOCAL_LADDER_INITIAL_BITRATE_BPS)
        }
        val meter = meterBuilder.build()
        bandwidthMeter = meter
        val builder = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(dataSource))
            .setBandwidthMeter(meter)
            .setLoadControl(Ceilings.loadControl(ctx))
        Ceilings.seekIncrements(builder, ctx)
        Ceilings.live(builder, ctx)
        val p = builder.build()
        Ceilings.applyDefaults(p, ctx)
        // Audio focus: a television may hand the speakers to another input or app. Without this the
        // decoder keeps running silently behind it; with it the film pauses and resumes with the room.
        p.setAudioAttributes(androidx.media3.common.AudioAttributes.DEFAULT, true)
        p.addListener(listener())
        p.addAnalyticsListener(object : AnalyticsListener {
            override fun onRenderedFirstFrame(eventTime: AnalyticsListener.EventTime, output: Any, renderTimeMs: Long) {
                Log.i(TAG, "first video frame on screen")
                // The picture is visibly playing; whatever was covering it was a state that has
                // now ended on its own.
                hasPicture = true
                if (tubeVideoId.isNotBlank() && eventTime.mediaPeriodId == eventTime.currentMediaPeriodId) {
                    tubeRendered = tubeCurrent
                    tubeRenderedHeight = selectedVideoHeight().takeIf { it > 0 } ?: tubeCurrent?.height ?: 0
                    paintChips()
                }
                if (errorShowing) clearError()
                hideCenter()
                if (eventTime.mediaPeriodId == eventTime.currentMediaPeriodId) adaptiveStartup.rendered()
                maybeReleaseStartRung()
            }

            override fun onVideoSizeChanged(eventTime: AnalyticsListener.EventTime, videoSize: androidx.media3.common.VideoSize) {
                Log.i(TAG, "video size ${videoSize.width}x${videoSize.height} par=${videoSize.pixelWidthHeightRatio}")
                if (videoSize.width > 0) frameGeometryReady = true
                if (tubeVideoId.isNotBlank()) paintChips()
            }

            override fun onBandwidthEstimate(
                eventTime: AnalyticsListener.EventTime,
                totalLoadTimeMs: Int,
                totalBytesLoaded: Long,
                bitrateEstimate: Long,
            ) {
                // A network-type table default and this app's own local-ladder seed both arrive on this
                // event with 0 bytes behind them (see [BandwidthHonesty]). The line says which it is, so
                // an assumption is never read as something the link was observed to do.
                val reading = BandwidthHonesty.of(bitrateEstimate, totalBytesLoaded, totalLoadTimeMs)
                Log.i(TAG, reading.describe())
                // build 94: keep the newest honest measurement, in memory and on disk, so the next play
                // press reports this panel's real downlink to the hub. An assumed rate is never evidence
                // and never becomes this number.
                if (reading.usableAsEvidence) {
                    measuredLinkMbps = reading.kbps / 1000.0
                    app.prefs.setMeasuredLinkMbps(reading.kbps / 1000.0f)
                }
                if (startRungLocked && eventTime.mediaPeriodId == eventTime.currentMediaPeriodId) {
                    adaptiveStartup.sample(totalLoadTimeMs, totalBytesLoaded, bitrateEstimate)
                }
            }

            override fun onDroppedVideoFrames(eventTime: AnalyticsListener.EventTime, droppedFrames: Int, elapsedMs: Long) {
                Log.w(TAG, "dropped $droppedFrames video frames in ${elapsedMs}ms")
            }
        })
        player = p
        playerUsesLocalLadderSeed = seedLocalLadder
        playerView?.player = p
    }

    /**
     * A player owns its bandwidth meter, so switch it when the delivery policy changes. This keeps a
     * prior local-ladder measurement from becoming the starting estimate for a later direct remote
     * source (or the other way round) in the same activity.
     */
    private fun ensurePlayer(seedLocalLadder: Boolean) {
        if (player != null && playerUsesLocalLadderSeed == seedLocalLadder) return
        playerView?.player = null
        player?.release()
        player = null
        bandwidthMeter = null
        buildPlayer(seedLocalLadder)
    }

    private fun listener() = object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
            when (state) {
                Player.STATE_BUFFERING -> {
                    if (!errorShowing && !preloading()) showCenter(if (live) "Tuning…" else "Buffering…", true)
                    if (bufferingSince == 0L) {
                        bufferingSince = System.currentTimeMillis()
                        handler.removeCallbacks(stallCheck)
        handler.removeCallbacks(deadCopyCheck)
                        // The freeze says nothing on its own; what the cushion was doing a second earlier
                        // does. A thin cushion that had already been shrinking for seconds is a copy being
                        // outrun by its own film, and twelve seconds of "Buffering…" plus two same-copy
                        // reloads on top of it only postpones the switch the viewer needs. A cushion that
                        // was full and vanished is the hub reopening behind the scenes, and that one has
                        // earned the patience the stall clock gives it.
                        ranDry = lastLiveFallingTicks >= CUSHION_FALL_TICKS - 2 ||
                            (lastLiveCushionMs in 0L until CUSHION_FLOOR_MS)
                        if (lastLiveFallingTicks >= CUSHION_FALL_TICKS - 2 && canRotate() && !recoveryScheduled
                            && cushionSwitches < CUSHION_SWITCHES_MAX
                        ) {
                            cushionSwitches++
                            recoveryScheduled = true
                            Log.i(TAG, "picture ran dry on a falling cushion: last " + lastLiveCushionMs
                                + "ms ahead after " + lastLiveFallingTicks + " falling ticks")
                            quietOrCenter(
                                if (lowerAlternative() != null) "This copy fell behind — moving to a lighter one…"
                                else "This copy fell behind — trying another one…"
                            )
                            failoverToNext(preferLower = true)
                        } else if (!readyForThisSource && !live && !strictSource &&
                            failovers < MAX_FAILOVERS
                        ) {
                            // Nothing has ever been playable on this copy. The deadline is its own bitrate
                            // talking (see [StallBudget]); after that another copy costs less than patience.
                            handler.postDelayed(
                                deadCopyCheck,
                                maxOf(250L, sourceStartedAt + (if (canRotate()) minOf(firstByteDeadlineMs, 8_000L) else firstByteDeadlineMs) - System.currentTimeMillis()),
                            )
                        } else {
                            handler.postDelayed(stallCheck, if (canRotate()) 8_000L else STALL_AFTER_MS)
                        }
                    }
                    updatePlayLabel()
                }
                Player.STATE_READY -> {
                    // This copy has produced something playable, so it is no longer a source that never
                    // started; from here a stall is a rate problem and the cushion clock owns it.
                    readyForThisSource = true
                    answer?.optJSONObject("picked")?.let { picked ->
                        playbackSourceKey(picked).takeIf { it.isNotBlank() }?.let { seekWarmPlayed.add(it) }
                    }
                    // The one line that says whether a Play press actually produced a moving image, and how
                    // long the viewer waited for it. Every other number in these logs is about a decision —
                    // which copy was seated, what it measured — while the promise on the box is about this one.
                    if (pictureAskedAt != 0L && pictureTimedGen != requestGen) {
                        pictureTimedGen = requestGen
                        Log.i(
                            TAG, "PICTURE +" + (System.currentTimeMillis() - pictureAskedAt) +
                                "ms after asking for this copy" +
                                if (currentSourceLabel.isBlank()) "" else " ($currentSourceLabel)" +
                                " cause=" + pictureShownCause,
                        )
                    }
                    bufferingSince = 0L
                    handler.removeCallbacks(stallCheck)
        handler.removeCallbacks(deadCopyCheck)
                    finishPreloader()
                    hideCenter()
                    // A retune builds a fresh surface; the viewer's Zoom survives the channel change.
                    if (zoomSurface) setSurfaceScale(1.3f)
                    durationMs = player?.duration?.takeIf { it > 0 }?.let { d ->
                        // A resume ladder's duration is only the part after the offset; the film's
                        // full length is what the viewer should see on the bar. Keep the longest
                        // length ever observed: an EVENT playlist or a progressive remux reports a
                        // partial duration that grows while the transcoder works, and the bar must
                        // never shrink below what it has already shown.
                        val observed = if (timelineOffsetMs > 0) d + timelineOffsetMs else d
                        maxOf(durationMs, observed)
                    } ?: durationMs
                    speed = player?.playbackParameters?.speed ?: speed
                    updatePosition()
                    updatePlayLabel()
                    applyPendingTracks()
                }
                Player.STATE_ENDED -> {
                    finishPreloader()
                    hideCenter()
                    updatePlayLabel()
                    onEnded()
                }
                // `stop()` moves the reusable player through IDLE before the next item is prepared.
                // It is not a playback failure, but a pending stall timer from the previous item must
                // never fire over the next item's "Preparing" state.
                Player.STATE_IDLE -> {
                    bufferingSince = 0L
                    handler.removeCallbacks(stallCheck)
        handler.removeCallbacks(deadCopyCheck)
                    updatePlayLabel()
                }
            }
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            // A seek empties the buffer by definition, so what the cushion was doing before it says
            // nothing about the copy. Without this, pressing >> on a copy that is keeping pace would be
            // read as a copy that just ran dry, and the viewer would get swapped to a different source.
            if (reason == Player.DISCONTINUITY_REASON_SEEK
                || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT
            ) {
                lastLiveCushionMs = -1L
                lastLiveFallingTicks = 0
                cushionAheadMs = -1L
                cushionFalling = 0
                ranDry = false
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            updatePlayLabel()
            if (isPlaying) {
                bufferingSince = 0L
                liveEndedRetries = 0
                handler.removeCallbacks(stallCheck)
        handler.removeCallbacks(deadCopyCheck)
                // A frame is moving: no loading card and no failure card may sit on top of it. This
                // is the one place that guarantees the rule, whichever path started the picture.
                if (errorShowing) clearError()
                hideCenter()
            }
            // Only a PAUSE the viewer asked for deserves the forced write. isPlaying also flips false
            // on every rebuffer and every setMediaItem swap; forcing there makes a stall-prone copy
            // chatty with the progress store on top of the regular cadence in tick().
            if (isPlaying) armHide()
            else if (player?.playWhenReady != true) saveProgress(force = true)
        }

        override fun onTracksChanged(tracks: Tracks) {
            startOnLightRung(tracks)
            applyPendingTracks()
            // The settled answer, not the one read at the moment of the press: text selections land here.
            logActiveText(player ?: return)
            applySubtitleStyle()
            paintChips()
            refreshTrackMenus()
        }

        override fun onPlayerError(error: PlaybackException) {
            handlePlaybackError(error)
        }
    }

    private fun bodyFor(
        spec: PlaySpec,
        positionMs: Long,
        source: JSONObject?,
        exclude: Set<String>,
    ): JSONObject {
        val body = JSONObject()
            .put("identity", spec.identity)
            .put("profile", profileId)
            .put("type", spec.type)
            // A television plays the copy's own container; asking for MP4/HLS would put a re-wrap on
            // the hub for no reason and throw away E-AC3/DTS passthrough.
            .put("container", "any")
            // What this decoder can actually draw. A hub that knows the codecs cannot hand over a
            // file whose video this panel will refuse after the first frame.
            .put("codecs", supportedCodecs())
            // Opt-in at the hub: an owner may ask for the transcoded HLS ladder. The hub ignores this
            // when the setting is off and returns the copy it would have returned anyway.
            .put("ladder", true)
            // The panel states its own ceiling; the hub takes the lower of this and the owner's ladder
            // setting. A 4K file is not offered a 2160 rung on this display.
            .put("displayMaxHeight", app.theme.playerMaxHeight)
            .put("displayMaxWidth", app.theme.playerMaxWidth)
            .put("positionMs", positionMs.coerceAtLeast(0L))
        if (spec.season > 0 && spec.episode > 0) {
            body.put("season", spec.season).put("episode", spec.episode)
        }
        // This screen runs its own peer-to-peer engine (core/TorrentEngine.kt), so a hub with no gateway of
        // its own can name the copy it would have served and hand the magnet here instead of answering 404
        // "no playable source". The room number is read off the UI thread when a copy is opened and kept for
        // the next press; while unknown it is simply omitted, and the hub ranks without it rather than
        // guessing at this panel's disk.
        body.put("torrentClient", true)
        if (engineFreeMB >= 0L) body.put("engineFreeMB", engineFreeMB)
        // build 94: the downlink this panel measured on itself, so a clientEngine seat is priced against
        // the pipe that will actually drink it. Falls back to the last saved measurement; nothing honest
        // measured yet means the field is omitted and the hub keeps its old abstention.
        if (measuredLinkMbps <= 0.0) measuredLinkMbps = app.prefs.measuredLinkMbps().toDouble()
        if (measuredLinkMbps > 0.0) {
            body.put("clientMbps", Math.round(measuredLinkMbps * 10.0) / 10.0)
        }
        if (source != null) body.put("source", source)
        else if (!live && tubeVideoId.isBlank()) body.put("quality", "auto")
        if (exclude.isNotEmpty()) body.put("exclude", JSONArray(exclude.toList()))
        // The donor is on by default; the Audio menu's "Original audio" turns it off for this title.
        if (mixDisabled) body.put("audioMix", false)
        return body
    }

    /**
     * What this device's decoders answered, read once and kept for the life of the process: the table
     * does not change while the app runs, and a play request should not pay to open every decoder
     * again. [videoListed] is what the table ADVERTISES, [videoProbed] is what a decoder CONFIRMED it
     * can open at a television's sizes, [audio] is what it holds for sound.
     */
    private class DecoderAnswer(
        val videoListed: Set<String>,
        val videoProbed: Set<String>,
        val audio: Set<String>,
    )

    private val decoderAnswer: DecoderAnswer by lazy { readDecoders() }

    /**
     * Reads the decoder table. A decoder that merely LISTS a mime type is not proof it can open a
     * file, and this panel has paid for that lesson: a table advertised HEVC while refusing a 10-bit
     * source, which is the black-picture-with-sound failure. A video family is therefore offered only
     * when the decoder itself answers that it opens the format, and both answers are kept so a device
     * whose components answer oddly is still told something truthful.
     */
    private fun readDecoders(): DecoderAnswer {
        val videoListed = LinkedHashSet<String>()
        val videoProbed = LinkedHashSet<String>()
        val audio = LinkedHashSet<String>()
        // One representative mime per family, in the names the hub's ranking speaks.
        val families = linkedMapOf(
            "h264" to "video/avc",
            "hevc" to "video/hevc",
            "av1" to "video/av01",
            "vp9" to "video/x-vnd.on2.vp9",
            "mpeg4" to "video/mp4v-es",
        )
        val table = MediaCodecList(MediaCodecList.ALL_CODECS)
        // The platform is asked for a decoder OF THE FORMAT, because a decoder that merely LISTS a mime
        // type is not proof it can open a file: this panel has paid for that lesson, a table that
        // advertised HEVC while refusing a 10-bit source is the black-picture-with-sound failure. Two
        // rungs are tried and either one answering is enough, so a device limited to one rung is not
        // thrown away.
        fun decodes(mime: String): Boolean {
            fun supports(width: Int, height: Int, fps: Int) = runCatching {
                table.findDecoderForFormat(
                    MediaFormat.createVideoFormat(mime, width, height).apply {
                        setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                    },
                ) != null
            }.getOrDefault(false)
            return supports(1920, 1080, 24) || supports(1280, 720, 25)
        }
        try {
            // A decoder that lists HEVC but only the 8-bit Main profile will open a 10-bit source and
            // then fail with NO_EXCEEDS_CAPABILITIES, so the family is offered only when Main10 is
            // really in some component's profile list.
            var hevcMain10 = false
            for (info in MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos) {
                if (info.isEncoder) continue
                for (mime in info.supportedTypes) {
                    val family = families.entries.firstOrNull { it.value.equals(mime, true) }?.key
                    if (family != null) videoListed.add(family)
                    if (mime.equals("video/hevc", true) || mime.equals("video/dolby-vision", true)) {
                        hevcMain10 = hevcMain10 || runCatching {
                            info.getCapabilitiesForType(mime).profileLevels.any {
                                it.profile == MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10
                            }
                        }.getOrDefault(false)
                    }
                    // Sound is answered straight from the table: there is no format to probe for a
                    // family whose presence already says the decoder decodes it.
                    when (mime.lowercase()) {
                        "audio/mp4a-latm" -> audio.add("aac")
                        "audio/ac3" -> audio.add("ac3")
                        "audio/eac3" -> audio.add("eac3")
                        "audio/opus" -> audio.add("opus")
                    }
                }
            }
            for ((family, mime) in families) {
                if (family == "hevc" && !hevcMain10) continue
                if (decodes(mime)) videoProbed.add(family)
            }
        } catch (t: Throwable) {
            // A codec table that cannot be read is not a reason to fail a play; it just means the hub
            // filters nothing.
        }
        return DecoderAnswer(videoListed, videoProbed, audio)
    }

    /** The video/audio families this decoder advertises, in the names the hub's ranking speaks. */
    private fun supportedCodecs(): JSONArray {
        val out = JSONArray()
        val seen = LinkedHashSet<String>()
        fun add(name: String) { if (name.isNotBlank() && seen.add(name)) out.put(name) }
        val answer = decoderAnswer
        // Video prefers the confirmed answer and falls back to the listed one only when nothing was
        // confirmed, so a device that probes badly never imposes an empty constraint on the request.
        val videos = LinkedHashSet(answer.videoProbed.ifEmpty { answer.videoListed })
        // Two refusals belong to this viewer rather than to the device, so they are applied to the
        // answer instead of being baked into the reading of the table. Sony's table lists AC3/EAC3
        // while AudioTrack creation fails on the built-in speakers; telling the hub otherwise is how
        // a copy was chosen that could never make a sound.
        if (app.prefs.hevcBlocked()) videos.remove("hevc")
        for (family in videos) add(family)
        for (family in answer.audio) {
            if ((family == "ac3" || family == "eac3") && audioCodecBlocked(family)) continue
            add(family)
        }
        return out
    }

    private fun audioCodecBlocked(codec: String): Boolean =
        app.prefs.audioBlockedCodecs().contains(codec.trim().lowercase())

    /**
     * The right-hand note for a track in this copy. Two tracks in the same language used to read as
     * two identical "English · in this copy" rows; the codec and channel layout are what tell a
     * viewer (and this activity) which one their panel can actually open.
     */
    private fun audioTrackNote(o: JSONObject): String {
        val codec = str(o, "codec").lowercase()
        val channels = o.optInt("channels", 0)
        val shape = when {
            channels >= 8 -> "7.1"
            channels == 6 -> "5.1"
            channels == 2 -> "2.0"
            channels == 1 -> "mono"
            channels > 0 -> channels.toString() + "ch"
            else -> ""
        }
        val codecWords = when {
            codec.startsWith("eac3") || codec == "ec-3" -> "EAC3"
            codec.startsWith("ac3") || codec == "ac-3" -> "AC3"
            codec.startsWith("aac") || codec.startsWith("mp4a") -> "AAC"
            codec.startsWith("dts") -> "DTS"
            codec.contains("truehd") -> "TrueHD"
            codec.isNotBlank() -> codec.uppercase()
            else -> ""
        }
        val detail = listOf(codecWords, shape).filter { it.isNotBlank() }.joinToString(" ")
        val head = if (codec.isNotBlank() && audioCodecBlocked(codec)) "not supported here"
        else "in this copy"
        return if (detail.isBlank()) head else head + " · " + detail
    }

    /** The audio codec a media3 AudioTrack failure names, in the hub's short spelling. */
    private fun audioCodecFromError(error: Throwable): String {
        var cur: Throwable? = error
        repeat(4) {
            val m = Regex("audio/([a-z0-9._-]+)").find(cur?.message.orEmpty().lowercase())
            if (m != null) {
                val raw = m.groupValues[1]
                return when {
                    raw.startsWith("ac-3") || raw == "ac3" -> "ac3"
                    raw.startsWith("ec-3") || raw == "eac3" -> "eac3"
                    raw.startsWith("vnd.dts") -> "dts"
                    raw.contains("truehd") -> "truehd"
                    raw.contains("mp4a") -> "aac"
                    raw.contains("opus") -> "opus"
                    raw.contains("vorbis") -> "vorbis"
                    raw.contains("flac") -> "flac"
                    raw.contains("mpeg") -> "mp3"
                    else -> raw.substringAfterLast('.')
                }
            }
            cur = cur?.cause ?: return ""
        }
        return ""
    }

    /**
     * The audio track this panel should start with: the hub's pick unless this panel already refused
     * its codec, in which case the first track in the same file with a codec it has not refused.
     * `null` keeps media3's own default, which is right when the hub named no track.
     */
    private fun decodableAudioId(preferred: String?): String? {
        if (audioTracks.length() == 0) return preferred
        val blocked = app.prefs.audioBlockedCodecs()
        fun codecOf(id: String?): String {
            if (id == null) return ""
            for (i in 0 until audioTracks.length()) {
                val t = audioTracks.optJSONObject(i) ?: continue
                if (str(t, "id") == id) return str(t, "codec").lowercase()
            }
            return ""
        }
        if (preferred != null && codecOf(preferred) !in blocked) return preferred
        // Nothing refused yet and the hub named no track: media3's own default is the honest choice.
        if (preferred == null && blocked.isEmpty()) return null
        for (i in 0 until audioTracks.length()) {
            val t = audioTracks.optJSONObject(i) ?: continue
            val id = str(t, "id")
            if (id.isBlank()) continue
            if (str(t, "codec").lowercase() !in blocked) return id
        }
        return preferred
    }

    private fun sameTitle(a: String, b: String): Boolean {
        fun norm(x: String) = x.lowercase().replace(Regex("[^a-z0-9]+"), "").trim()
        val na = norm(a)
        val nb = norm(b)
        return na.isNotEmpty() && nb.isNotEmpty() && na == nb
    }

    /**
     * Whether an answer title belongs to the title this screen opened. The pressed name must be
     * intact; some hubs answer that name with their own subtitle glued on behind a colon, which
     * labels the same picture rather than naming another one. Case and surrounding whitespace
     * are ignored; anything that is neither the pressed name nor the pressed name with a
     * ": ..." tail stays a mismatch.
     */
    private fun titleBelongsHere(answerTitle: String, expectedTitle: String): Boolean {
        if (sameTitle(answerTitle, expectedTitle)) return true
        val expected = expectedTitle.trim()
        val answer = answerTitle.trim()
        if (expected.isEmpty() || answer.length <= expected.length) return false
        if (!answer.startsWith(expected, ignoreCase = true)) return false
        if (answer[expected.length] != ':') return false
        return answer.substring(expected.length + 1).trim().isNotEmpty()
    }

    private fun open(spec: PlaySpec, positionMs: Long, resume: Boolean = true) {
        saveProgress(force = true)
        // End the old picture NOW. Leaving the previous episode decoding means its sound plays under
        // "Preparing this copy…", and its STATE_READY keeps pictureLive() true — so when the NEW title
        // fails, showError degrades to a one-line status and the viewer is left with a spinner over
        // the wrong film. (Same reasoning in spectrum().)
        player?.let {
            try { it.stop(); it.clearMediaItems() } catch (e: Exception) { /* already gone */ }
        }
        requestGen++
        seekGeneration++
        landingCheck?.let(handler::removeCallbacks)
        landingCheck = null
        retriedLanding = false
        userSeekRunnable?.let(handler::removeCallbacks)
        userSeekRunnable = null
        pendingSeekTarget = -1L
        resumeHeldMs = 0L
        seekApplied = false
        lastIntentPositionMs = positionMs.coerceAtLeast(0)
        loadedSpec = null
        this.spec = spec
        answer = null
        live = spec.type == "channel" || spec.type == "live"
        displayTitle = spec.title
        tried.clear()
        failovers = 0
        sameCopyRetries = 0
        textTrackBlocked = false
        bufferingSince = 0L
        recoveryScheduled = false
        mixDisabled = false
        mixHint = null
        introStartMs = 0L
        introEndMs = 0L
        skipChip?.visibility = View.GONE
        selectedAudioId = null
        selectedSubId = null
        subLangFilter = ""
        chosenSubLang = ""
        audioChosen = false
        // A new title starts from the household's ordered list. The language a viewer pressed belongs to
        // the title they pressed it on; a Quality or copy switch inside THIS title keeps it, because
        // applyPlayAnswer re-resolves that language against whatever rows the new copy carries.
        chosenAudioLang = ""
        chosenAudioCodec = ""
        requestedAudioLang = ""
        audioUnmetLang = ""
        subChosen = false
        audioTracks = JSONArray()
        embeddedSubs = JSONArray()
        alternatives = JSONArray()
        nextEpisode = null
        epSeason = 0
        currentSourceLabel = ""
        peerCount = -1
        pendingSourceKey = ""
        strictSource = false
        durationMs = 0L
        timelineOffsetMs = 0L
        startRungPending = false
        startRungLocked = false
        forcedRungHeight = 0
        // A new clip starts with its own ladder and its own subtitle answer; nothing about the clip that
        // just left this screen may decide how the next one opens.
        if (tubeVideoId.isNotBlank()) resetTubeClipState()
        seekLine.fraction = 0f
        seekLine.buffered = 0f
        scrubClear?.let { handler.removeCallbacks(it) }
        scrubClear = null
        seekLine.targetMs = -1L
        seekLine.invalidate()
        elapsed.text = "0:00"
        remaining.text = ""
        hideNextCard()
        hideUndo()
        clearError()
        updateHeader()
        paintChips()
        paintTransport(false)
        closeMenu(restore = false)
        showChrome(focus = true)
        if (preloading()) hideCenter() else showCenter("Preparing this copy…", true)
        // A ScenixTube clip's subtitles are YouTube's own timedtext payloads, not the household's subtitle
        // addons; a household title keeps exactly the route it had.
        if (tubeVideoId.isBlank()) requestSubs(spec)
        // Read the household's ordered audio languages as user data, in parallel with asking for the copy.
        loadAudioPreference()
        // A launch path that arrives with no playhead asks the hub once per identity for the position
        // it already holds, so a resume a list forgot still starts where the household left off.
        if (resume && positionMs <= 0L && resumeEligible(spec)) {
            val generation = requestGen
            seedResume(spec) { seed ->
                if (generation == requestGen && !isFinishing && !isDestroyed) {
                    lastIntentPositionMs = seed
                    resolvePlay(spec, seed, WARM_TRIES, null, cause = "play")
                }
            }
        } else {
            resolvePlay(spec, positionMs, WARM_TRIES, null, cause = "play")
        }
        if (live) prefetchLiveChannels()
    }

    // ---- resume seed (the position the hub already holds, read once per identity) ---------------

    /** Channels and live planes carry their own position story; only movies and series ask the hub. */
    private fun resumeEligible(s: PlaySpec): Boolean =
        tubeVideoId.isBlank() && (s.type == "movie" || s.type == "series")

    /**
     * One polite read of the position the hub holds for [s] before a play that arrived with none.
     * A failure, an empty record, or a series entry parked on another episode seeds zero and the play
     * continues silently: the seed is a courtesy, never a gate.
     */
    private fun seedResume(s: PlaySpec, onSeed: (Long) -> Unit) {
        api.fetchProgress(profileId, s.identity) { root, _ ->
            val progress = root?.optJSONObject("progress")
            val saved = progress?.optJSONObject("episode")
            val sameEpisode = s.type != "series" || (s.season > 0 && s.episode > 0 &&
                saved?.optInt("season") == s.season && saved.optInt("episode") == s.episode)
            onSeed(if (sameEpisode) progress?.optLong("positionMs")?.coerceAtLeast(0L) ?: 0L else 0L)
        }
    }

    // ---- audio preference (the household's ordered list, as user data) -------------------------

    /**
     * The order to play audio in for this profile, read from where the household set it: `/app/v1/prefs`
     * answers the resolved preferences — the same ordered list the hub ranks copies with — so the player
     * and the hub cannot end up wanting different things. The process cache lets an episode roll or a
     * Quality switch decide before any reply arrives; the fetch still runs on every open, so a change made
     * under Settings → Audio language lands on the next press of Play. A profile that stated nothing keeps
     * an empty list, and that is not "prefer English": it means this copy's own default is the answer.
     */
    private fun loadAudioPreference() {
        audioPrefCache[profileId]?.let {
            prefAudioOrder = it
            prefAudioSource = "cache"
        }
        subPrefCache[profileId]?.let {
            prefSubOrder = it
            prefSubSource = "cache"
        }
        val generation = ++prefAudioGen
        api.prefs(profileId) { prefs, error ->
            if (isFinishing || isDestroyed || generation != prefAudioGen) return@prefs
            if (prefs == null) {
                // No answer is not a preference of its own. What this already knew stands; inventing an
                // order here would be the player guessing at a family instead of asking it.
                Log.i(TAG, "AUDIO PREF unavailable(" + (error ?: "no answer") + ") keep=" +
                    prefAudioOrder.joinToString(",") + " src=" + prefAudioSource)
                return@prefs
            }
            val order = AudioPreference.orderOf(prefs.optJSONArray("audioLanguages"))
            audioPrefCache[profileId] = order
            prefAudioOrder = order
            prefAudioSource = "prefs"
            // Subtitles follow the household's own subtitle list when they wrote one, and their audio list
            // when they did not — the setting was named once, for what they want to hear AND read.
            val subOrder = AudioPreference.orderOf(prefs.optJSONArray("subtitleLanguages")).ifEmpty { order }
            subPrefCache[profileId] = subOrder
            prefSubOrder = subOrder
            prefSubSource = if ((prefs.optJSONArray("subtitleLanguages")?.length() ?: 0) > 0) "prefs" else "audio"
            Log.i(TAG, "AUDIO PREF order=" + order.joinToString(",") + " src=$prefAudioSource")
            Log.i(TAG, "SUB PREF order=" + subOrder.joinToString(",") + " src=$prefSubSource")
            // The copy may have started before the setting arrived — a cold profile, a slow hub. Put the
            // order into the player now rather than waiting for a different copy to turn up; re-ranking
            // audio in place does not restart the stream or move the playhead.
            if (!audioChosen) reassertAudioRanking()
            if (!subChosen) reassertTextRanking()
        }
    }

    /** The audio rows of one copy exactly as the hub recorded them: id, the language written for the row, codec. */
    private fun recordedAudioRows(rows: JSONArray): List<AudioPreference.Row> {
        val ids = ArrayList<String>()
        val langs = ArrayList<String?>()
        val codecs = ArrayList<String?>()
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            ids.add(str(row, "id").ifBlank { "a:$i" })
            langs.add(str(row, "language").ifBlank { str(row, "lang") })
            codecs.add(str(row, "codec"))
        }
        return AudioPreference.rowsOf(ids, langs, codecs)
    }

    /**
     * What to rank, in order: the language this viewer pressed on this title first, then the household's
     * list behind it. Pressing English in a Hindi-first house is a decision about this film, not a request
     * to be overruled by the next scene; and a copy that carries neither leaves `null`, which means accept
     * the copy's default rather than pick a language nobody asked for.
     */
    private fun askOrder(): List<String> =
        AudioPreference.orderOf(listOf(chosenAudioLang, requestedAudioLang) + prefAudioOrder)

    /**
     * The row that keeps this viewer's own pick inside a different copy: the same row if this file has it,
     * otherwise the row speaking the language they pressed, and under that the same codec in that language.
     * Nothing here falls back to "the track with the same number", which is how a Quality change used to
     * change the language without anyone asking.
     */
    private fun carriedRow(rows: List<AudioPreference.Row>): AudioPreference.Row? {
        if (chosenAudioLang.isBlank()) return null
        val blocked = app.prefs.audioBlockedCodecs()
        val speaking = rows.filter { AudioPreference.matches(it.language, chosenAudioLang) }
        if (speaking.isEmpty()) return null
        return speaking.firstOrNull { it.id == selectedAudioId }
            ?: speaking.firstOrNull { chosenAudioCodec.isNotBlank() && it.codec.equals(chosenAudioCodec, ignoreCase = true) }
            ?: speaking.firstOrNull { !AudioPreference.blocksItsCodec(it, blocked) }
            ?: speaking.first()
    }

    /**
     * Put the ordered preference into the player's selection parameters. This is the only place media3
     * ranks audio on its own, and it does so when the media item is prepared — a preference applied later
     * still lands, but the viewer hears the packager's default for a moment first. The list is ranked in
     * the order the household left it, so nothing here hard-codes one language against another, and an
     * empty list hands the choice back to the copy's own default flag. VIDEO and TEXT are built on top of
     * the current parameters instead of replacing them, so a pinned Quality rung or a subtitle choice
     * survives this.
     */
    private fun applyAudioRanking(p: ExoPlayer, rows: List<AudioPreference.Row>): String? {
        val blocked = app.prefs.audioBlockedCodecs()
        val order = askOrder()
        val ranked = AudioPreference.ranking(order, rows, blocked)
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
            .setPreferredAudioLanguages(*ranked.toTypedArray())
            .build()
        return AudioPreference.wanted(order, rows, blocked)
    }

    /** Re-rank the copy already on screen under a preference that arrived after it started. */
    private fun reassertAudioRanking() {
        val p = player ?: return
        if (answer == null) return
        val rows = recordedAudioRows(audioTracks)
        val want = applyAudioRanking(p, rows)
        // Ranking alone is the quiet half. On a cold start the picture was already prepared against this
        // copy's own row, so the language that arrives afterwards has to become the pending track as well —
        // otherwise the next `onTracksChanged` re-applies the row prepare chose and undoes the ask one frame
        // later. Measured on emulator-5556, 2026-11-16 at 05:17 IST: `AUDIO PREF rerank want=hin` selected
        // Hindi (`AUDIO ACTIVE lang=hi ch=1 rows=en;hi*`) and 63 ms after that the same player logged
        // `lang=en rows=en*;hi`, because the pending track still named the row prepare had picked.
        if (!audioChosen) {
            val row = want?.let { AudioPreference.rowFor(rows, it, app.prefs.audioBlockedCodecs()) }
            if (row != null && row.id != selectedAudioId) {
                selectedAudioId = row.id
                pendingAudio = row.id
                audioApplied = false
                applyPendingTracks()
            }
        }
        // The same fields as the prepare-time span, so the ask-vs-copy verdict is legible whichever half of
        // the startup race the answer wins. A late arrival used to log only `missing=-` anywhere in the run,
        // which left a proof unable to tell "this copy cannot speak Hindi" from "nobody had asked yet" —
        // measured on emulator-5556 at 06:47 IST over the Tamil copy. Computed locally rather than stored:
        // `audioUnmetLang` belongs to the play-answer that announced itself, and a late re-rank must not
        // rewrite what the viewer was already told.
        val order = askOrder()
        val unmet = if (want == null && !audioChosen && order.isNotEmpty()) order.first() else ""
        Log.i(TAG, "AUDIO PREF rerank want=" + (want ?: "copy-default") +
            " copy=" + rows.joinToString(",") { it.language.ifBlank { "und" } } +
            " missing=" + unmet.ifBlank { "-" })
    }

    /** The subtitle rows of one copy exactly as the hub recorded them — same shape, different namespace. */
    private fun recordedSubRows(rows: JSONArray): List<AudioPreference.Row> {
        val ids = ArrayList<String>()
        val langs = ArrayList<String?>()
        val codecs = ArrayList<String?>()
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            ids.add(str(row, "id").ifBlank { "s:$i" })
            langs.add(str(row, "language").ifBlank { str(row, "lang") })
            codecs.add(str(row, "codec"))
        }
        return AudioPreference.rowsOf(ids, langs, codecs)
    }

    /** What to rank subtitles by: the language this viewer pressed, then the household's reading list. */
    private fun askSubOrder(): List<String> = AudioPreference.orderOf(listOf(chosenSubLang) + prefSubOrder)

    /** A pressed subtitle carried into a new copy by its language, never by the number it had last time. */
    private fun carriedSubRow(rows: List<AudioPreference.Row>): AudioPreference.Row? =
        if (chosenSubLang.isBlank()) null else AudioPreference.rowFor(rows, chosenSubLang)

    /**
     * The same ordered list media3 ranks audio with, handed to it for text tracks before prepare. Ranking
     * is the quiet half of the promise; the explicit row selection below is what makes the outcome certain
     * when two rows in one file speak the wanted language.
     */
    private fun applyTextRanking(p: ExoPlayer, rows: List<AudioPreference.Row>): String? {
        val order = askSubOrder()
        val ranked = AudioPreference.ranking(order, rows)
        if (ranked.isEmpty()) return null
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
            .setPreferredTextLanguages(*ranked.toTypedArray())
            .build()
        return AudioPreference.wanted(order, rows)
    }

    /** A subtitle order that arrives after the picture started still applies, without touching the playhead. */
    private fun reassertTextRanking() {
        val p = player ?: return
        if (answer == null) return
        val rows = recordedSubRows(embeddedSubs)
        val want = applyTextRanking(p, rows)
        if (!subChosen) {
            val row = want?.let { AudioPreference.rowFor(rows, it) }
            if (row != null && row.id != selectedSubId) {
                selectedSubId = row.id
                pendingSub = row.id
                subApplied = false
                applyPendingTracks()
            }
        }
        Log.i(TAG, "SUB PREF rerank want=" + (want ?: "copy-default") +
            " copy=" + rows.joinToString(",") { it.language.ifBlank { "und" } })
    }

    /**
     * The text track media3 actually has selected, in the same shape as [logActiveAudio]. It runs from
     * onTracksChanged as well as from a press, because an override handed to media3 is not a done deal: the
     * selection lands when the player re-ranks, and a proof that reads only the instant of the press reports
     * what was true a moment ago. Measured on emulator-5556, 2026-11-16: an English subtitle pick showed
     * `lang=hi` in the log taken inside the press and `en*` once the player had re-ranked.
     */
    private fun logActiveText(p: ExoPlayer) {
        val groups = p.currentTracks.groups.filter { it.type == C.TRACK_TYPE_TEXT }
        val chosen = groups.firstOrNull { g -> (0 until g.length).any { i -> g.isTrackSelected(i) } }
            ?.let { g -> (0 until g.length).firstOrNull { i -> g.isTrackSelected(i) }?.let { i -> g.getTrackFormat(i) } }
        Log.i(TAG, "TEXT ACTIVE lang=" + (chosen?.language ?: "none") +
            " label=" + (chosen?.label ?: "-") +
            " rows=" + groups.joinToString(";") { g ->
                (0 until g.length).joinToString(",") { i ->
                    (g.getTrackFormat(i).language ?: "und") + (if (g.isTrackSelected(i)) "*" else "")
                }
            })
    }

    /** What media3 has playing right now, logged so a proof reads the outcome off the player itself. */
    private fun logActiveAudio(p: ExoPlayer) {
        val groups = p.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
        val chosen = groups.firstOrNull { g -> (0 until g.length).any { i -> g.isTrackSelected(i) } }
            ?.let { g -> (0 until g.length).firstOrNull { i -> g.isTrackSelected(i) }?.let { i -> g.getTrackFormat(i) } }
        val detail = groups.joinToString(";") { g ->
            (0 until g.length).joinToString(",") { i ->
                (g.getTrackFormat(i).language ?: "und") + (if (g.isTrackSelected(i)) "*" else "")
            }
        }
        Log.i(TAG, "AUDIO ACTIVE lang=" + (chosen?.language ?: "none") +
            " codec=" + codecName(chosen?.sampleMimeType ?: "") +
            " label=" + (chosen?.label ?: "-") +
            " ch=" + (chosen?.channelCount ?: 0) + " rows=" + detail)
    }

    /**
     * Step the warming countdown. A positive budget decays one ask at a time; the last positive step
     * lands in the extension region (-1) instead of zero, because zero is a caller saying "grant me no
     * patience at all" — the tube re-resolution passes it deliberately. A zero entering the handler
     * therefore never polls, exactly as before, while a positive budget still reaches the extension.
     */
    private fun nextWarmTries(warmTries: Int): Int = if (warmTries == 1) -1 else warmTries - 1

    /** Ask the hub for the copy. Warming answers are retried; only a real refusal becomes an error. */
    private fun resolvePlay(
        spec: PlaySpec,
        positionMs: Long,
        warmTries: Int,
        source: JSONObject?,
        extra: JSONObject? = null,
        // The instant the viewer pressed Play, carried through every warming retry of the same press so the
        // time-to-picture line measures the wait the viewer felt, not just the last ask that happened to win.
        pressAt: Long = System.currentTimeMillis(),
        // Which press this is: `play`, `audio`, `source`, `live`. Carried through the retry like
        // pressAt is -- a retry is the same press asking again, not a new cause.
        cause: String = "play",
        tubeFailover: Boolean = false,
    ) {
        val gen = ++requestGen
        pictureAskedAt = pressAt
        pictureAskedCause = cause
        // build 96 loop: record where this press aimed, so a terminal refusal at a resume offset can
        // decide to self-fallback before it ever shows a card (handleAnswer, below).
        lastRequestedStartMs = positionMs.coerceAtLeast(0)
        if (positionMs > 0) { resumeFallback = false; frameGeometryReady = false }
        fun handleAnswer(reply: JSONObject?, status: Int, transport: String?) {
            if (gen != requestGen || isFinishing || isDestroyed) return
            val url = str(reply, "url")
            // Branch on the MODE before the address gate below. A hub with no P2P gateway answers a torrent
            // press from this device with mode:"client-torrent" and a magnet in `url`; the http(s) test read
            // that magnet as an unusable address and sent the title to the failure card, which is exactly how
            // a television that can fetch its own swarm kept being told there was nothing playable.
            if (status in 200..299 && TorrentHandoff.MODE.equals(str(reply, "mode"), ignoreCase = true)) {
                takeClientTorrent(reply!!, positionMs, gen)
                return
            }
            // Only an answer that says it is warming earns another ask. A 503 used to qualify on the
            // status alone, so a terminal "no playable source" (the hub's 404, or an older hub's 503
            // carrying a magnet) bought seven retries and a minute of spinner before the card.
            // The budget counts down into negatives: once [WARM_TRIES] are spent, a hub that STILL
            // says warming keeps the press alive for [WARM_EXTENDED_TRIES] more asks, because the
            // measurement of 2026-12-09 showed the card firing at ninety-seven seconds while the hub
            // was one warm poll away from the copy. A terminal refusal, a playable address, or the
            // extended budget running out all leave this branch unchanged.
            val cooldown = hubCooldownMs(reply)
            val warming = warmingAnswer(reply, status) || cooldown > 0L
            if ((url.isBlank() || !isPlayable(url)) && warming && warmTries != 0 && warmTries > -WARM_EXTENDED_TRIES &&
                !(source == null && cooldown == 0L && canRotate(reply?.optJSONArray("alternatives")) &&
                    System.currentTimeMillis() - pressAt >= 6_000L)) {
                warmingPending = true
                val wait = maxOf(
                    (reply?.optLong("retryAfterMs", 1500L) ?: 1500L).coerceIn(500L, 4000L),
                    cooldown,
                )
                showCenter("The hub is preparing this copy…", true)
                handler.postDelayed({
                    if (gen == requestGen && !isFinishing) {
                        resolvePlay(spec, positionMs, nextWarmTries(warmTries), source, extra, pressAt = pressAt, cause = cause)
                    }
                }, wait)
                return
            }
            warmingPending = false
            if (status !in 200..299 || url.isBlank() || !isPlayable(url)) {
                // The hub may name copies it did not try because the first refusal was this one. Ask
                // the next one explicitly instead of showing the card while a playable sibling exists.
                if (tubeVideoId.isBlank() && failOverToAlternative(reply, positionMs)) return
                // build 96 loop: last resort for a cold swarm sitting at a resume offset — the hub has
                // now refused everything FOR THIS POSITION while the same title would open from zero in
                // seconds. One honest restart from the beginning, said out loud, with the saved spot held
                // out of progress writes until the viewer passes it. A failure card cannot act on this;
                // a fresh press at zero can, and usually does.
                if (!resumeFallback && lastRequestedStartMs > 30_000 && !frameGeometryReady && !live) {
                    resumeFallback = true
                    resumeHeldMs = lastRequestedStartMs
                    pendingSeekTarget = -1L
                    Log.w(TAG, "RESUME FALLBACK at press level from " + lastRequestedStartMs + "ms")
                    showCenter("The swarm has not reached " + clock(lastRequestedStartMs) +
                        " yet — starting from the beginning; your spot stays saved.", true)
                    val g = gen
                    handler.postDelayed({
                        if (g == requestGen && !isFinishing) {
                            resolvePlay(spec, 0L, nextWarmTries(warmTries), source, extra,
                                pressAt = pressAt, cause = cause)
                        }
                    }, 400)
                    return
                }
                // Telemetry for the cold-swarm fallback: when the card appears anyway, this line says
                // which of its three guards held the restart back.
                Log.i(TAG, "TERMINAL at pos=" + positionMs + " aimed=" + lastRequestedStartMs
                    + " fallback=" + resumeFallback + " geom=" + frameGeometryReady + " live=" + live)
                val why = explainFailure(
                    reply,
                    transport ?: "The hub could not open this title",
                )
                showError(why, title = noSourceHeading(reply), reply = reply)
                return
            }
            sameCopyRetries = 0
            recoveryScheduled = false
            // build 96 loop, parity with the web player: when the hub itself restarted this press from
            // zero (the resume window was cold and nothing could warm it), seeking to the old spot asks
            // for bytes no stream promised — the stall then reads as a broken player. Begin at the top,
            // say why once; the saved spot stays protected in progress until the viewer passes it.
            var startAtMs = positionMs
            if (!live && (reply?.optLong("resumedFromZero") ?: 0L) > 0L && positionMs > 0L) {
                startAtMs = 0L
                if (!resumeFallbackSpoken) {
                    resumeFallbackSpoken = true
                    quietOrCenter("The swarm had not reached your spot yet - starting from the beginning.")
                }
            }
            start(reply!!, startAtMs, playWhenReady = true)
        }
        // One player, one answer path. A ScenixTube clip is resolved by the tube plug-in and then takes
        // exactly the same route through this screen as a library title: same chrome, same seek, same
        // failover. Owner ruling 2026-11-22.
        if (tubeVideoId.isNotBlank()) {
            tubeUploadResolving = true
            val logicalId = tubeVideoId
            val activeId = tubeResolvedVideoId
            val rescue = tubeRescue
            val requestedHeight = tube.preferredQuality?.removeSuffix("p")?.toIntOrNull()
            val uploads = TubePlayback.uploadIds(logicalId, tubeAlternateVideoIds)
            val preferred = if (activeId.isNotBlank() && !tubeFailover) {
                listOf(activeId) + uploads.filterNot { it == activeId }
            } else uploads
            val attempts = if (tubeFailover) LinkedHashSet(tubeAttemptedUploads) else LinkedHashSet()
            Thread({
                val selection = TubePlayback.firstPlayable(preferred, attempts) { id ->
                    val fresh = try {
                        tube.candidatesFor(id, TUBE_TRIES, budgetMs = if (uploads.size > 1) 4_000L else null)
                    } catch (t: Throwable) {
                        Log.w(TAG, "tube: resolve failed for $id", t)
                        emptyList()
                    }
                    val usable = fresh.filter {
                        it.kind == "direct" && it.url.isNotBlank() && !it.ciphered && !it.drm
                    }
                        .distinctBy { it.url }
                    if (id == activeId && rescue != null) {
                        TubePlayback.qualitySwitchCopies(usable, rescue, requestedHeight)
                    } else usable
                }
                val choices = selection?.let {
                    try { tube.qualityChoices(it.id, cachedOnly = true) } catch (t: Throwable) {
                        Log.w(TAG, "tube-quality: menu failed for ${it.id}", t)
                        emptyList()
                    }
                }.orEmpty()
                runOnUiThread {
                    if (isFinishing || isDestroyed || gen != requestGen || tubeVideoId != logicalId) {
                        return@runOnUiThread
                    }
                    tubeUploadResolving = false
                    tubeAttemptedUploads.clear()
                    tubeAttemptedUploads.addAll(attempts)
                    if (selection == null) {
                        tubeRescue = null
                        Log.w(TAG, "tube: $logicalId resolved no playable copy after ${attempts.size} upload(s)")
                        handleAnswer(null, 404, "ScenixTube could not open this video")
                        return@runOnUiThread
                    }
                    if (tubeResolvedVideoId != selection.id) {
                        tubeResolvedVideoId = selection.id
                        loadTubeCaptions()
                        resetTubeNextRail()
                        if (controlsVisible()) ensureTubeNextRail()
                    }
                    tubeQualityChoices = choices
                    val copy = selection.copies.first()
                    tubeLadder.clear()
                    tubeTried.clear()
                    tubeLadder.addAll(selection.copies.drop(1))
                    tubeTried.add(copy.url)
                    tubeCurrent = copy
                    if (selection.id != activeId) tubeRescue = null
                    restoreTubeQuality(copy)
                    Log.i(TAG, "tube: playing ${selection.id} ${copy.height}p itag=${copy.itag} " +
                        "rung=${tube.preferredQuality ?: "Auto"} ladder=${selection.copies.size} " +
                        "upload=${uploads.indexOf(selection.id) + 1}/${uploads.size}")
                    handleAnswer(tubeReply(copy), 200, null)
                }
            }, "scenix-tube-open").apply { isDaemon = true }.start()
        } else {
            val body = bodyFor(spec, positionMs, source, emptySet())
            extra?.let { for (key in it.keys()) body.put(key, it.get(key)) }
            api.play(body) { reply, status, transport -> handleAnswer(reply, status, transport) }
        }
    }

    // =========================================================================================
    // ScenixTube extras (only while [tubeVideoId] is non-blank — household media never enters here)
    // =========================================================================================

    /**
     * The shape the answer path expects for one ScenixTube copy: its signed address, the television
     * envelope that produced it, and — when Innertube splits the copy — the separate sound leg so
     * [attachItem] can put the two back together instead of playing a silent picture.
     */
    private fun tubeReply(copy: YtStream): JSONObject {
        // The television envelope is part of the grant: a copy fetched without the referer that produced
        // it answers 403 on the first byte.
        val headers = JSONObject()
            .put("User-Agent", TUBE_UA)
            .put("Referer", "https://www.youtube.com/tv")
        return JSONObject()
            .put("url", copy.url)
            .put("audioUrl", copy.audioUrl)
            .put("kind", copy.kind)
            .put("headers", headers)
            .put("height", copy.height)
            .put("tube", true)
    }

    /**
     * Play one of the remaining copies at the same playhead. This is the tube's answer to the hub's
     * `POST /app/v1/switch`: there is no hub in this route, so the ladder this screen already holds is the
     * failover list. False when it is exhausted, which is when the caller shows its card.
     */
    private fun openNextTubeCopy(positionMs: Long, why: String): Boolean {
        if (tubeVideoId.isBlank()) return false
        if (tubeUploadResolving) return true
        while (tubeLadder.isNotEmpty()) {
            val cand = tubeLadder.removeAt(0)
            // Never hand a manifest to the byte route: the ladder is built from direct copies only, and
            // this guard keeps a later change from slipping one through to a source that cannot open it.
            if (cand.kind != "direct" || cand.url.isBlank() || !tubeTried.add(cand.url)) continue
            failovers++
            recoveryScheduled = false
            sameCopyRetries = 0
            bufferingSince = 0L
            tubeCurrent = cand
            clearError()
            restoreTubeQuality(cand)
            Log.i(TAG, "tube: $why — trying ${cand.height}p itag=${cand.itag} " +
                "(${tubeLadder.size} left behind it)")
            start(tubeReply(cand), positionMs, playWhenReady = true)
            return true
        }
        val current = spec ?: return false
        if (TubePlayback.uploadIds(tubeVideoId, tubeAlternateVideoIds).any { it !in tubeAttemptedUploads }) {
            failovers++
            resolvePlay(current, positionMs, 0, null, cause = "source", tubeFailover = true)
            return true
        }
        Log.w(TAG, "tube: no copy left for $tubeVideoId")
        return false
    }

    /** Recover the previously rendered source and report the failed quality only once. */
    private fun restoreTubeQuality(copy: YtStream) {
        if (copy.url != tubeRescue?.url) return
        tubeRescue = null
        val requested = tube.preferredQuality ?: return
        if (requested == "${copy.height}p") return
        tube.preferredQuality = null
        announce("$requested could not play. Returning to ${copy.height}p…", "warn")
    }

    /** Reopen the requested level at the current playhead, with the rendered copy ready to resume. */
    private fun chooseTubeRung(id: String) {
        val spec = spec ?: return
        val pos = playhead()
        tubeRescue = tubeRendered ?: tubeRescue
        tube.preferredQuality = if (id.equals("auto", true)) null else id
        failovers = 0
        clearError()
        closeMenu()
        showCenter("Switching to " + (if (id.equals("auto", true)) "Auto…" else "$id…"), true)
        Log.i(TAG, "tube-quality: viewer picked $id — re-resolving $tubeVideoId at ${pos}ms")
        resolvePlay(spec, pos, WARM_TRIES, null, cause = "source")
    }

    /** The quality sheet for a ScenixTube clip, from the snapshot [resolvePlay] took off the UI thread. */
    private fun tubeQualityRows(parent: LinearLayout) {
        if (tubeQualityChoices.isEmpty()) {
            // No ladder has been read yet (the clip is still resolving, or the resolve failed). One
            // focusable row keeps the remote from being trapped in an empty sheet, and pressing it asks
            // YouTube again rather than pretending there is nothing to choose.
            parent.addView(noteRow("ScenixTube has not listed this clip's levels yet"))
            parent.addView(menuRow("Auto (safe)", "ask ScenixTube again", true) { chooseTubeRung("auto") })
            parent.addView(noteRow("The free allowance is measured per copy, so the level list arrives with the answer."))
            return
        }
        val chosen = tube.preferredQuality?.takeIf { it.isNotBlank() } ?: "auto"
        for (c in tubeQualityChoices) {
            parent.addView(menuRow(c.label, if (c.id == chosen) "chosen" else "", c.id == chosen) {
                chooseTubeRung(c.id)
            })
        }
        val playing = tubeRendered
        if (playing != null && tubeRenderedHeight > 0) {
            parent.addView(noteRow(
                "Playing ${tubeRenderedHeight}p ${playing.codec.ifBlank { playing.kind }} now"
            ))
        }
        parent.addView(noteRow(
            "Rungs above the free allowance can stop early; the sheet says which. " +
                "Auto keeps the safe self-contained copy first."
        ))
    }

    /**
     * This clip's subtitle tracks, as the rows the one subtitle sheet already speaks.
     *
     * YouTube hands captions out as separate timedtext payloads, so each track is turned into a local
     * WebVTT file here ([TubeCaptions.vttFileFor]) and enters the sheet through the same external-file
     * route the household's subtitle addons use. Empty is a fact, not an error: the sheet says the clip
     * carried none rather than pretending the panel is broken.
     */
    private fun loadTubeCaptions() {
        val clip = tubeResolvedVideoId
        if (clip.isBlank()) return
        val gen = ++tubeCaptionsGen
        tubeCaptions = emptyList()
        tubeCaptionsReady = false
        hubSubs = JSONArray()
        Thread({
            val tracks = try { TubeCaptions.tracksFor(clip) } catch (t: Throwable) {
                Log.w(TAG, "tube-cc: track list failed for $clip: ${t.message}"); emptyList()
            }
            val rows = JSONArray()
            for (tr in tracks) {
                val file = try { TubeCaptions.vttFileFor(applicationContext, tr) } catch (t: Throwable) {
                    Log.w(TAG, "tube-cc: ${tr.code} not readable: ${t.message}"); null
                }
                if (file == null) {
                    Log.w(TAG, "tube-cc: ${tr.code} could not be prepared as WebVTT")
                    continue
                }
                rows.put(JSONObject()
                    .put("url", "file://" + file.absolutePath)
                    .put("lang", tr.code)
                    .put("label", tr.label)
                    .put("format", "vtt")
                    .put("addon", if (tr.autoGenerated) "YouTube auto-captions" else "YouTube"))
            }
            runOnUiThread {
                if (isFinishing || isDestroyed || gen != tubeCaptionsGen || tubeResolvedVideoId != clip) {
                    return@runOnUiThread
                }
                tubeCaptions = tracks
                tubeCaptionsReady = true
                // Files that were not there when the item was prepared arrive exactly the way a late hub
                // subtitle does: choosing one reloads the same copy, which is why subsInItem is left alone.
                hubSubs = rows
                Log.i(TAG, "tube-cc: $clip → ${tracks.size} track(s), ${rows.length()} readable file(s)")
                paintChips()
                if (panelKind == SheetKind.SUBTITLES) rebuildMenu(SheetKind.SUBTITLES)
            }
        }, "scenix-tube-cc").apply { isDaemon = true }.start()
    }

    /** Everything about one clip's ladder and captions, cleared when this screen opens a different clip. */
    private fun resetTubeClipState() {
        tubeResolvedVideoId = ""
        tubeUploadResolving = false
        tubeAttemptedUploads.clear()
        tubeLadder.clear()
        tubeTried.clear()
        tubeCurrent = null
        tubeRendered = null
        tubeRenderedHeight = 0
        tubeRescue = null
        tubeQualityChoices = emptyList()
        // A rung is a choice about ONE clip, the way the hub pins a level per title. Carrying it into the
        // next video would make the chip claim a level that video may not even offer.
        tube.preferredQuality = null
        tubeCaptions = emptyList()
        tubeCaptionsReady = false
        tubeCaptionsGen++
        tubeHistoryWritten = false
        tubeNextBusy = false
        // The suggestions belong to the clip that was playing; the next one asks YouTube for its own.
        resetTubeNextRail()
        hubSubs = JSONArray()
    }

    /** The card this screen's song is about, built only from what it actually knows. */
    private fun tubeCard(): YtCard = YtCard(
        videoId = tubeVideoId,
        title = displayTitle.ifBlank { spec?.title.orEmpty() },
        thumb = "https://i.ytimg.com/vi/$tubeVideoId/hqdefault.jpg",
        meta = "ScenixTube",
        alternateVideoIds = TubePlayback.uploadIds(tubeVideoId, tubeAlternateVideoIds).drop(1),
    )

    /**
     * The tube's Continue Watching, written where the tube page reads it ([TubeLibrary]).
     *
     * A clip enters History only once it has really been watched ([TubeLibrary.HISTORY_MIN_WATCH_MS]) and
     * then keeps its playhead fresh, which is the same rule the tube page applied when it owned playback.
     * Nothing here reaches the hub: a YouTube id is not a hub identity.
     */
    private fun saveTubeProgress(force: Boolean) {
        val clip = tubeVideoId
        val p = player ?: return
        if (clip.isBlank()) return
        // Only the clip the player is actually holding may write a playhead. Without this, the save that
        // open() performs for the OUTGOING clip would file its position under the incoming video's id.
        if (loadedSpec?.identity != clip) return
        val pos = filmPosition(p)
        if (pos <= 0L) return
        if (!force && pos == lastSavedPosition) return
        lastSavedPosition = pos
        maxPosition = maxOf(maxPosition, pos)
        // History is written once the clip has really been watched, then only its playhead moves; writing
        // the entry on every progress post would reorder a shelf the viewer is not looking at.
        if (!tubeHistoryWritten && pos >= TubeLibrary.HISTORY_MIN_WATCH_MS) {
            TubeLibrary.recordWatched(applicationContext, profileId, tubeCard())
            tubeHistoryWritten = true
        }
        TubeLibrary.updatePosition(applicationContext, profileId, clip, pos, fullDuration(p))
    }

    /**
     * The Next chip: YouTube's own answer to "what comes after this", played through this same screen.
     *
     * [YtNext] carries the fence: a child band is only ever asked through TVHTML5_KIDS and its up-next is
     * playlist-only, so nothing here filters after the fact — the source was already banded.
     */
    private fun tubeNextPress() {
        val clip = tubeResolvedVideoId
        if (clip.isBlank() || tubeNextBusy) return
        tubeNextBusy = true
        showCenter("Finding what comes next…", true)
        Thread({
            val answer = try { YtNext.related(applicationContext, clip, profileId, 1) } catch (t: Throwable) {
                Log.w(TAG, "tube-next: $clip: ${t.message}")
                YtNext.Answer(error = "ScenixTube could not answer what comes next.")
            }
            val card = answer.cards.firstOrNull()
            runOnUiThread {
                tubeNextBusy = false
                if (isFinishing || isDestroyed || tubeResolvedVideoId != clip) return@runOnUiThread
                hideCenter()
                if (card == null) {
                    announce(answer.error.ifBlank { "ScenixTube named nothing to play next." }, "warn")
                    Log.i(TAG, "tube-next: $clip → nothing to play (${answer.error.ifBlank { "empty" }})")
                    return@runOnUiThread
                }
                Log.i(TAG, "tube-next: $clip → ${card.videoId} \u201c${card.title}\u201d via ${answer.via}")
                // Bank the outgoing clip at its true playhead BEFORE the identity moves, so its resume
                // point is filed under the video that was playing rather than the one about to be.
                saveProgress(force = true)
                // The same screen, a different clip: the ladder, the captions and the saved-point bookkeeping
                // belong to the new video, which open() resets for exactly that reason.
                tubeVideoId = card.videoId
                tubeAlternateVideoIds = card.alternateVideoIds
                open(PlaySpec(card.videoId, "video", 0, 0, card.title), 0L)
            }
        }, "scenix-tube-next").apply { isDaemon = true }.start()
    }

    /** The Save chip: Watch later is the household's own shelf, written through the tube library. */
    private fun tubeSavePress() {
        val clip = tubeVideoId
        if (clip.isBlank()) return
        val saved = try { TubeLibrary.toggleWatchLater(applicationContext, profileId, tubeCard()) }
            catch (t: Throwable) {
                Log.w(TAG, "tube-save: $clip: ${t.message}"); false
            }
        tubeSaveButton?.marked = saved
        announce(if (saved) "Saved to Watch later" else "Removed from Watch later")
        Log.i(TAG, "tube-save: $clip watch-later=${if (saved) "on" else "off"}")
    }

    // =========================================================================================
    // the up-next strip (ScenixTube clips only)
    // =========================================================================================

    /**
     * Ask for this clip's suggestions the first time its chrome appears, and build the strip then.
     *
     * The owner's complaint was that YouTube content had no visible "what next" anywhere — only a chip
     * that required knowing it existed. The strip is the same shelf card every other surface uses, so
     * nothing about a tile is re-invented here: [ShelfAdapter] is handed a row and a [ShelfHost] whose
     * routes never leave this screen. The query runs on its own thread; the answer paints on the main one
     * only while the same clip is still the one holding the player.
     */
    private fun ensureTubeNextRail() {
        // Owner report 2026-11-22, on the build that first carried this shelf: "ab mein player controls ki
        // options select nahi kar sakta". The shelf is additive polish; the transport is the product. It
        // stays switched off until the D-pad contract around it is proven on the set, so nothing about the
        // suggestions can take a press away from a control.
        if (!TUBE_NEXT_RAIL_ENABLED) return
        val clip = tubeResolvedVideoId
        if (clip.isBlank()) return
        // Once per clip, and only once the chrome is genuinely up: this is where the strip lives, and a
        // screen that never shows its chrome never pays for the ask.
        if (tubeNextLoading || tubeNextLoaded || tubeNextRail != null) return
        if (!::transport.isInitialized || transport.view.parent == null) return
        tubeNextLoading = true
        val gen = ++tubeNextGen
        Thread({
            val answer = try {
                YtNext.related(applicationContext, clip, profileId, TUBE_NEXT_TILES)
            } catch (t: Throwable) {
                Log.w(TAG, "tube-next: $clip: ${t.message}")
                YtNext.Answer(error = "ScenixTube could not answer what comes next.")
            }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (gen != tubeNextGen || tubeResolvedVideoId != clip) return@runOnUiThread
                tubeNextLoading = false
                tubeNextLoaded = true
                // The clip on screen is never offered as its own follow-on, and one video appears once.
                val seen = HashSet<String>()
                val cards = answer.cards.filter {
                    it.videoId.isNotBlank() && it.videoId != clip && seen.add(it.videoId)
                }.take(TUBE_NEXT_TILES)
                if (cards.isEmpty()) {
                    Log.i(TAG, "tube-next: 0 tile(s) under the film (" +
                        answer.error.ifBlank { "YouTube named none" } + ")")
                    return@runOnUiThread
                }
                buildTubeNextRail(cards)
                Log.i(TAG, "tube-next: ${cards.size} tile(s) under the film, " +
                    "first=${cards.first().videoId}")
            }
        }, "scenix-tube-up-next").apply { isDaemon = true }.start()
    }

    /**
     * Paint the strip: one band with a quiet head and the shared shelf rail under it, appended inside the
     * chrome's own scrim so it fades and auto-hides exactly with the transport bar above it.
     */
    private fun buildTubeNextRail(cards: List<YtCard>) {
        if (tubeNextRail != null) return
        if (!::transport.isInitialized || transport.view.parent == null) return
        val wrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        val head = Views.text(app, "li", 19f, playerInk2, "Up next", bold = true, maxLines = 1)
        // The band already sits inside the chrome's own gutter; the head and rail align with the
        // transport row above them rather than stepping in a second time.
        head.setPadding(0, 0, 0, theme.px(4f))
        wrap.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))
        val rail = RecyclerView(this).apply {
            layoutManager = LinearLayoutManager(this@PlayerActivity, RecyclerView.HORIZONTAL, false)
            itemAnimator = null
            isNestedScrollingEnabled = false
            setHasFixedSize(true)
            // The lifted tile's glow rides outside its art and outside this rail's bounds; the bar's own
            // bottom padding plus these clips keep the ring from being cut off by the band that holds it.
            clipChildren = false
            clipToPadding = false
            setPadding(0, theme.px(6f), 0, theme.px(6f))
            id = View.generateViewId()
        }
        val items = cards.map(TubeRows::itemOf)
        rail.adapter = ShelfAdapter(this, tubeNextHost,
            BrowseRow(TUBE_NEXT_ROW, "Up next", "channel", items))
        wrap.addView(rail, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))
        // Below the transport row: DOWN walks the ring down into it, UP returns it, and it fades with the
        // rest of the chrome because it is a child of the same overlay.
        transport.addBelow(wrap)
        tubeNextRailWrap = wrap
        tubeNextRail = rail
        tubeNextAdapter = rail.adapter as? ShelfAdapter
    }

    /** Forget the strip: a different clip owns a different set of suggestions. */
    private fun resetTubeNextRail() {
        tubeNextGen++
        tubeNextLoading = false
        tubeNextLoaded = false
        tubeNextReturn = null
        tubeNextPosition = RecyclerView.NO_POSITION
        tubeNextAdapter = null
        tubeNextRail = null
        tubeNextRailWrap?.let { w -> if (::transport.isInitialized) transport.removeBelow(w) }
        tubeNextRailWrap = null
    }

    // Keep ownership while RecyclerView lays out the next holder. Android can temporarily move
    // focus to the seek bar during that layout, and those keys still belong to the strip.
    private fun tubeNextHasFocus(): Boolean =
        tubeNextPosition != RecyclerView.NO_POSITION && tubeNextRailReady() &&
            panel == null && !errorShowing && !nextShowing && !undoShowing

    /** The strip is on screen, holds tiles, and belongs to the clip that is playing. */
    private fun tubeNextRailReady(): Boolean =
        tubeVideoId.isNotBlank() && controlsVisible() &&
            tubeNextRail != null && (tubeNextAdapter?.itemCount ?: 0) > 0

    /**
     * DOWN from the transport row: the ring walks into the strip's first tile. A RecyclerView builds its
     * tiles as they come into view, so the holder may not exist at the instant of the press; the rail is
     * scrolled to its head and asked again a frame later.
     */
    private fun enterTubeNextRail(): Boolean {
        if (!tubeNextRailReady()) return false
        tubeNextReturn = currentFocus
        tubeNextPosition = 0
        cancelHide()
        focusTubeNextTile()
        return true
    }

    private fun focusTubeNextTile() {
        val rail = tubeNextRail ?: return
        val position = tubeNextPosition
        fun focusWhenReady(remaining: Int) {
            if (rail !== tubeNextRail || tubeNextPosition != position || !tubeNextHasFocus()) return
            if (rail.findViewHolderForAdapterPosition(position)?.itemView?.requestFocus() == true) return
            if (remaining > 0) rail.postOnAnimation { focusWhenReady(remaining - 1) }
        }
        if (rail.findViewHolderForAdapterPosition(position) == null) rail.scrollToPosition(position)
        focusWhenReady(8)
    }

    private fun moveTubeNextTile(delta: Int) {
        val last = (tubeNextAdapter?.itemCount ?: 0) - 1
        if (last < 0) return
        tubeNextPosition = (tubeNextPosition + delta).coerceIn(0, last)
        focusTubeNextTile()
    }

    /** UP/BACK restores the control the viewer left. */
    private fun leaveTubeNextRail() {
        val target = tubeNextReturn?.takeIf { it.isAttachedToWindow && it.visibility == View.VISIBLE }
            ?: playButton
        tubeNextReturn = null
        tubeNextPosition = RecyclerView.NO_POSITION
        target.requestFocus()
        armHide()
    }

    /**
     * A suggestion pressed with OK plays IN PLACE: the same screen, the same chrome, the same failover
     * ladder, no second activity and no stack growth. The outgoing clip's playhead is banked under its own
     * id before the identity moves, exactly as the Next chip does.
     */
    private fun openTubeNextInPlace(item: Item) {
        val id = item.identity.trim()
        if (id.isBlank() || id == tubeVideoId) return
        saveProgress(force = true)
        Log.i(TAG, "tube-next: tile $id opened in place")
        tubeVideoId = id
        tubeAlternateVideoIds = item.tubeAlternateVideoIds
        open(PlaySpec(id, "video", 0, 0, item.title), 0L)
    }

    /**
     * The shared card's routes, pointed at this screen. Every hub-only gesture steps aside: there is no
     * Home row to hide, no see-all list behind a suggestion, and no detail page to open — a tile on this
     * strip means "play that clip here".
     */
    private inner class TubeNextShelfHost : ShelfHost {
        override fun app(): AppContext = this@PlayerActivity.app
        override fun api(): BrowseApi = this@PlayerActivity.api
        override fun profileId(): String = this@PlayerActivity.profileId
        override fun heroPos(): Int = -1
        override fun navAnchorId(): Int = View.NO_ID
        override fun onCardFocused(card: View, item: Item) {}
        override fun onSlideFocused(position: Int) {}
        override fun focusFeatured(position: Int) {}
        override fun openDetail(item: Item) = openTubeNextInPlace(item)
        override fun openLive(item: Item) = openTubeNextInPlace(item)
        override fun openRowFull(row: BrowseRow) {}
        override fun managesRows(): Boolean = false
    }

    /**
     * Attach one copy to the player. A ScenixTube answer whose sound arrives as its own leg (Innertube's
     * adaptive copies always split picture and sound) is merged back together here, at the same playhead:
     * a picture without its soundtrack is not a playable copy. Every other copy takes the one-line route
     * this screen has always taken.
     */
    private fun attachItem(p: ExoPlayer, item: MediaItem, reply: JSONObject, startMs: Long) {
        val audioUrl = str(reply, "audioUrl")
        val factory = tubeMediaFactory
        if (tubeVideoId.isNotBlank() && audioUrl.isNotBlank() && factory != null) {
            val video = ProgressiveMediaSource.Factory(factory).createMediaSource(item)
            val sound = ProgressiveMediaSource.Factory(factory)
                .createMediaSource(MediaItem.fromUri(Uri.parse(audioUrl)))
            Log.i(TAG, "tube: merging the picture and sound legs of this copy")
            p.setMediaSource(MergingMediaSource(video, sound), startMs)
            return
        }
        p.setMediaItem(item, startMs)
    }

    /**
     * One factory for every ScenixTube byte: the windowed HTTP source for the signed addresses, the plain
     * source for this clip's local WebVTT sidecars. Chosen per request because a factory that only speaks
     * HTTP cannot open a `file://` caption, and putting the captions through a second player is the second
     * player the owner ruled out.
     */
    private class TubeRouteDataSourceFactory(
        private val http: DataSource.Factory,
        private val local: DataSource.Factory,
    ) : DataSource.Factory {
        override fun createDataSource(): DataSource = object : DataSource {
            private var open: DataSource? = null
            private val listeners = ArrayList<TransferListener>()

            override fun open(dataSpec: DataSpec): Long {
                val source = if (dataSpec.uri.scheme.equals("file", true))
                    local.createDataSource() else http.createDataSource()
                for (l in listeners) source.addTransferListener(l)
                open = source
                return source.open(dataSpec)
            }

            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                val source = open ?: return -1
                return source.read(buffer, offset, length)
            }

            override fun addTransferListener(transferListener: TransferListener) {
                listeners.add(transferListener)
            }

            override fun getUri(): Uri? = open?.uri
            override fun getResponseHeaders(): Map<String, List<String>> =
                open?.responseHeaders ?: emptyMap()
            override fun close() {
                open?.close()
                open = null
            }
        }
    }

    /**
     * When this panel last asked for a copy — the first press of a title, or a failover ask. Paired with the
     * PICTURE line in the state listener, this is how time-to-picture gets measured on a real panel instead of
     * inferred from a hub's walk log: the two clocks are one process, so the number needs no correction, and a
     * launch gate that promises a moving image in half a minute has to be able to say when one appeared.
     */
    @Volatile private var pictureAskedAt = 0L

    /**
     * Which press produced the current request generation: `play`, `audio`, `source`, `live`.
     *
     * Two different presses can emit byte-identical ask spans -- the language press and the subtitle
     * press both reach the re-ask path, and both re-arm [requestGen] -- so a log line alone cannot
     * say which action a given preparation belongs to. That is what makes "this press prepared
     * nothing" unprovable from the outside: the silence and the extra prepare look the same. Naming
     * the cause turns an inference into an attribution, and it is carried through the warming retry
     * exactly like [pictureAskedAt] is, because a retry is the same press asking again.
     */
    @Volatile private var pictureAskedCause = ""

    /**
     * The cause of the press whose SOURCE IS ATTACHED to the player, captured at the moment of the
     * attach rather than read at the moment of the first frame.
     *
     * The two differ, and the difference is the whole point. If the viewer picks a language while the
     * first Play press is still waiting, the language press becomes the current request -- but the
     * picture on the wall is still the one the first press asked for. Reading the ask-time field at
     * frame time would label that picture `cause=audio`, which is a false claim about a frame that the
     * audio press never caused. The attach is the moment the copy is chosen, so the cause is recorded
     * there and the frame inherits it.
     */
    @Volatile private var pictureShownCause = ""

    /** The request generation whose picture has already been timed, so the line prints once per copy. */
    private var pictureTimedGen = -1

    /** Free space this panel could write a torrent into, in megabytes, as last measured off the UI thread. */
    @Volatile private var engineFreeMB = -1L

    /**
     * The downlink this panel MEASURED on itself, in Mbps; 0 means nothing honest has been measured yet.
     * Saved across restarts ([Prefs.measuredLinkMbps]) so even a cold press can tell the hub what this
     * link does, and the hub prices clientEngine seats against it instead of seating blind.
     */
    @Volatile private var measuredLinkMbps = 0.0

    /** True while the device engine is resolving a handed-off copy, for Back and status lines. */
    @Volatile private var engineWait = false

    /**
     * Measure the room the P2P engine has, away from the interface: StatFs plus a walk of the cached torrents
     * costs a few milliseconds of file listing that has no business inside a 16 ms frame on the panels this
     * ships to, where Home alone runs 72.7 % janky.
     */
    private fun refreshEngineRoom() {
        Thread({
            engineFreeMB = TorrentEngine.freeBytes(this)
                .coerceAtMost(64L * 1024L * 1024L) / (1024L * 1024L)
            Log.i("ScenixPlayer", "engine room on this panel: ${engineFreeMB} MB free")
        }, "scenix-engine-room").apply { isDaemon = true; start() }
    }

    /**
     * Take a copy the hub handed to this device's own peer-to-peer engine: resolve the magnet, put its opening
     * bytes on disk, then point ExoPlayer at the loopback address that serves them with Range support — the
     * route standalone already uses, so seeking works and there is one engine path, not two.
     *
     * Everything slow happens on one worker thread. libtorrent needs tens of seconds for the metadata of a
     * swarm this TV has never met, and nothing about that belongs on the UI thread; what comes back to the
     * interface is the progress line, which is the difference between a cold first press and a hang. A second
     * Play press or Back moves [requestGen], and every step below checks it before feeding the player, so the
     * abandoned copy cannot arrive late and replace the one the viewer asked for instead.
     */
    private fun takeClientTorrent(reply: JSONObject, positionMs: Long, gen: Int) {
        val wanted = spec ?: return
        val label = str(reply, "label").ifBlank { "this copy" }
        engineWait = true
        refreshEngineRoom()
        showCenter("Starting $label from its peers…", true)
        Thread({
            val free = TorrentEngine.freeBytes(this).coerceAtMost(64L * 1024L * 1024L)
            val offer = TorrentHandoff.accept(
                mode = TorrentHandoff.MODE,
                url = str(reply, "url"),
                sizeBytes = reply.optLong("sizeBytes", 0L),
                freeBytes = free,
                evictableBytes = TorrentEngine.evictableBytes(this),
                engineReady = TorrentEngine.hasSession(),
            )
            var outcome: TorrentHandoff.Outcome? = null
            when (offer) {
                is TorrentHandoff.Offer.Take -> outcome = TorrentHandoff.open(
                    this, offer.magnet,
                    if (wanted.season > 0) wanted.season else 0,
                    if (wanted.episode > 0) wanted.episode else 0,
                    TorrentEngine.METADATA_WAIT_MS,
                    TorrentEngine.CHUNK_WAIT_MS,
                ) { p ->
                    if (gen == requestGen && !isFinishing) {
                        handler.post {
                            if (gen == requestGen && !isFinishing) showCenter(progressText(label, p), true)
                        }
                    }
                }
                else -> Unit
            }
            val finished = outcome
            handler.post {
                if (gen != requestGen || isFinishing || isDestroyed) return@post
                engineWait = false
                if (finished is TorrentHandoff.Outcome.Playing) {
                    val port = runCatching { LocalServer.portFor(this) }.getOrNull()
                    if (port == null) {
                        showError("This TV's own player could not open its loopback address for this copy.")
                        return@post
                    }
                    // The player is handed ordinary seekable HTTP from this television: the magnet never reaches
                    // ExoPlayer and nothing turns the answer into a hub proxy it cannot seek.
                    reply.put("url", "http://127.0.0.1:$port${TorrentHandoff.pathFor(finished.prepared)}")
                    reply.put("mode", "gateway")
                    reply.put("kind", "http")
                    reply.put("proxied", true)
                    reply.put("sizeBytes", finished.prepared.size)
                    val torrent = reply.optJSONObject("torrent") ?: JSONObject()
                    torrent.put("hash", finished.prepared.hash)
                    torrent.put("fileId", finished.prepared.fileId)
                    torrent.put("fileName", finished.prepared.name)
                    torrent.put("fileSize", finished.prepared.size)
                    reply.put("torrent", torrent)
                    Log.i(
                        "ScenixPlayer",
                        "client torrent playing hash=${finished.prepared.hash.take(12)} " +
                            "file=${finished.prepared.fileId} warmed=${finished.warmedBytes}B",
                    )
                    hideCenter()
                    start(reply, positionMs, playWhenReady = true)
                } else {
                    // Say which copy this device already fetched itself, so the next ask names a different swarm
                    // instead of handing back the one that just failed here.
                    val failed = str(reply.optJSONObject("picked"), "id")
                        .ifBlank { str(reply, "id") }.ifBlank { label }
                    if (failed.isNotBlank()) tried.add(failed)
                    val why = when {
                        offer is TorrentHandoff.Offer.NoEngine ->
                            "This title's copies are peer-to-peer, and the P2P engine on this TV did not start."
                        offer is TorrentHandoff.Offer.NoRoom ->
                            "$label needs ${(offer.sizeBytes / (1024L * 1024L))} MB and this TV has " +
                                "${(offer.freeBytes / (1024L * 1024L))} MB free, even after dropping older cached copies."
                        finished is TorrentHandoff.Outcome.Waiting -> "$label — ${finished.reason}"
                        finished is TorrentHandoff.Outcome.Failed -> "$label — ${finished.reason}"
                        else -> "$label could not be fetched by this TV"
                    }
                    Log.i("ScenixPlayer", "client torrent hand-off ended: $why")
                    if (!failOverToAlternative(reply, positionMs)) {
                        showError(why, title = "This copy cannot be fetched here")
                    }
                }
            }
        }, "scenix-client-torrent").apply { isDaemon = true; start() }
    }

    /** What the engine knows right now, in one line a viewer can read from the couch. */
    private fun progressText(label: String, p: TorrentHandoff.Progress): String {
        val swarm = if (p.peers == 1) "1 peer" else "${p.peers} peers"
        return if (p.stage == "metadata") {
            "Finding $label among its peers…" + if (p.peers > 0) " ($swarm)" else ""
        } else {
            val got = p.doneBytes / (1024L * 1024L)
            val want = p.wantBytes / (1024L * 1024L)
            "Buffering $label" +
                (if (want > 0) " — $got of $want MB" else "") +
                " · $swarm · ${p.bps / 1024} kB/s"
        }
    }

    /** A 503, or an error word from a hub that predates the explicit `warming` flag. */
    private fun warmingAnswer(reply: JSONObject?, status: Int): Boolean =
        reply?.optBoolean("warming", false) == true ||
            (status == 503 && (reply == null ||
                str(reply, "error").contains("prepar", ignoreCase = true)))

    /**
     * A hub cooldown, not a verdict on the title. A deployed hub blacklists a cold torrent for half a
     * minute after its first press times out; the retry two seconds later then answers "no playable
     * source" whose only reason is "engine already tried this copy, asked again in 27s". Treating that
     * as terminal is what made every cold play fail on the ask right after the warm one. When every
     * tried line is that cooldown (or the walk's closing "nothing better"), wait it out and ask again.
     * Only a short cooldown qualifies: a torrent the engine read and found no video in is held for ten
     * minutes, and that is a verdict, not a warm-up.
     */
    private fun hubCooldownMs(reply: JSONObject?): Long {
        val tried = reply?.optJSONArray("tried") ?: return 0L
        var wait = 0L
        var sawCooldown = false
        for (i in 0 until tried.length()) {
            val line = tried.optString(i, "")
            if (line.isBlank()) continue
            val m = Regex("asked again in (\\d+)s", RegexOption.IGNORE_CASE).find(line)
            if (m != null) {
                sawCooldown = true
                wait = maxOf(wait, m.groupValues[1].toLongOrNull() ?: 0L)
            } else if (!line.startsWith("nothing better", ignoreCase = true)) {
                return 0L
            }
        }
        return if (sawCooldown && wait in 1..45) (wait * 1000L).coerceIn(1200L, 8000L) else 0L
    }

    /** The answer is good: turn it into a MediaItem and start. Used for play, switch and retry. */
    private fun start(source: JSONObject, positionMs: Long, playWhenReady: Boolean) {
        val intended = pendingSeekTarget.takeIf { it >= 0 } ?: positionMs.coerceAtLeast(0)
        // build 96 loop: remember where this press aimed, and re-arm the cold-swarm self-fallback for
        // every fresh non-zero start. A zero-position call (the fallback itself) keeps both flags.
        lastRequestedStartMs = intended
        // build 96 loop fix (part 2): a failover or retry start that still carries a non-zero intent
        // must not re-arm the fallback flags while a saved spot is being held — that reset killed the
        // progress guard mid-cascade and let cascade positions overwrite the viewer's saved spot.
        if (intended > 0) {
            if (resumeHeldMs == 0L) resumeFallback = false
            frameGeometryReady = false
        }
        val uri = Uri.parse(str(source, "url"))
        val reply = if (uri.path == "/app/v1/remux" && source.optJSONObject("remux")?.optLong("startMs") != intended) {
            val builder = uri.buildUpon().clearQuery()
            for (key in uri.queryParameterNames) if (key != "start") {
                for (value in uri.getQueryParameters(key)) builder.appendQueryParameter(key, value)
            }
            JSONObject(source.toString()).apply {
                put("url", builder.appendQueryParameter("start", intended.toString()).build().toString())
                put("remux", (optJSONObject("remux") ?: JSONObject()).put("startMs", intended))
            }
        } else source
        seekApplied = false
        bufferingSince = 0L
        ranDry = false
        lastLiveCushionMs = -1L
        lastLiveFallingTicks = 0
        handler.removeCallbacks(stallCheck)
        handler.removeCallbacks(deadCopyCheck)
        sourceStartedAt = System.currentTimeMillis()
        readyForThisSource = false
        // Bank the position this press intends to open at. Recovery callers can hand a stale or 0
        // figure (the player clock reads 0 before its first frame); [lastIntentPositionMs] is the
        // floor the capped start below is measured against, so a restart never falls behind the
        // viewer's last committed playhead.
        lastIntentPositionMs = intended
        firstByteNeedMbps = com.scenix.tv.core.StallBudget.needOf(str(reply, "url"))
            ?: reply.optJSONObject("prebuffer")?.optDouble("neededMbps")?.takeIf { it > 0.0 }
        firstByteDeadlineMs = com.scenix.tv.core.StallBudget.firstByteMs(firstByteNeedMbps)
        if (tubeRescue != null) firstByteDeadlineMs = minOf(firstByteDeadlineMs, TUBE_QUALITY_START_MS)
        // A hub answer must belong to the title this screen opened. If a provider or a stale route
        // answers another identity, refuse it instead of putting a different film on screen.
        val expected = spec
        val answerIdentity = str(reply, "identity")
        if (expected != null && answerIdentity.isNotBlank() &&
            expected.identity.isNotBlank() && answerIdentity != expected.identity) {
            showError("The hub answered a different title. Nothing was started.")
            return
        }
        val answerTitle = str(reply, "title")
        // The same belonging, stated by name: the pressed title, or that name with the hub's own
        // subtitle behind a colon (see titleBelongsHere). The identity guard above stays strict.
        // A name belonging nowhere is a label problem, not another film: addon copies routinely carry
        // variant labels, so the pressed name stays on screen and the picture plays. Traced, never fatal.
        var titleOffBook = false
        if (expected != null && !live && answerTitle.isNotBlank() && expected.title.isNotBlank() &&
            !titleBelongsHere(answerTitle, expected.title)) {
            titleOffBook = true
            Log.i(TAG, "title guard: answer \"$answerTitle\" does not belong to \"${expected.title}\" — playing anyway")
        }
        // Control and delivery origins are distinct: fixture/standalone answer control calls through
        // loopback but can return direct public HLS. The controlled startup applies only to a
        // verified same-origin Hub ladder.
        val useLocalLadderSeed = PlaybackOriginPolicy.usesLocalLadderSeed(
            controlOrigin = HubEndpoint.base(this),
            mediaUrl = str(reply, "url"),
            kind = str(reply, "kind"),
            hasLadder = reply.optJSONObject("ladder") != null || reply.optJSONObject("adaptive") != null,
        )
        ensurePlayer(useLocalLadderSeed)
        clearError()
        // A failed source pick writes a status line; the new copy starting is the moment that line
        // stops being true. Leaving it up is how "not available" sat on screen over a playing film.
        setStatus("")
        answer = reply
        val type = str(reply, "type", spec?.type ?: "movie")
        live = reply.optBoolean("live", false) || type == "channel" || type == "live"
        // Staged here, folded into [durationMs] below once the title/episode check has
        // decided whether this answer opens a new book or continues this one.
        val statedDurationMs = reply.optLong("durationMs", 0L)
        // When the answer's name belonged nowhere (traced above), the pressed name wins: a variant
        // label from an addon must not replace the title the viewer chose.
        displayTitle = if (titleOffBook) spec?.title.orEmpty()
        else str(reply, "title").ifBlank { spec?.title.orEmpty() }
        nextEpisode = reply.optJSONObject("nextEpisode")
        // SponsorBlock: look up sponsor segments for this video so viewers can skip ads.
        if (!live) {
            val identity = str(reply, "identity")
            if (identity.isNotBlank()) fetchSponsorSegments(identity)
        }
        alternatives = reply.optJSONArray("alternatives") ?: JSONArray()
        audioTracks = reply.optJSONArray("audioTracks") ?: JSONArray()
        // Reset only when the title/episode changes; a source or rung switch keeps the same book.
        val keySpec = spec
        val catalogKey = (keySpec?.identity ?: str(reply, "identity")) + "|" +
            (if (keySpec != null && keySpec.season > 0) "${keySpec.season}x${keySpec.episode}" else "")
        if (catalogKey != audioCatalogKey) {
            audioCatalog.clear()
            sourceCatalog.clear()
            audioCatalogKey = catalogKey
            chosenSourceKey = ""
            pendingSourceKey = ""
            audioTrackSwitches = 0
            // A new title or episode opens its own book: the runtime the previous one
            // proved is not this one's length. The fold below then seats only what this
            // answer states.
            durationMs = 0L
        }
        // The hub's stated runtime is the authority for copies whose own duration is
        // partial — an EVENT playlist or a progressive remux reports only what the
        // transcoder has produced so far. Fold it into the one high-water mark the
        // player callback also feeds (see [fullDuration]): the bar never shrinks below
        // the longest length this title has proven, and nothing is invented beyond what
        // the hub or the player has actually said.
        durationMs = maxOf(durationMs, statedDurationMs)
        mergeAudioOptions(reply.optJSONArray("audioOptions") ?: JSONArray())
        // Which language this copy should play is decided here, before the item is prepared, against the
        // rows the hub recorded for THIS file — matched by the language written on each row, never by its
        // position. Position belongs to one container: the same title one Quality step away is a different
        // file with its streams in a different order, and an index carried across it selects a silent wrong
        // language, which is the mistake `findGroup` documents.
        val audioRows = recordedAudioRows(audioTracks)
        val audioOrder = askOrder()
        val wantedAudioLang = AudioPreference.wanted(audioOrder, audioRows, app.prefs.audioBlockedCodecs())
        // Nothing in this copy speaks the language asked for. That is a fact the viewer is owed, not a detail
        // to absorb: the copy still plays on its own default, and the screen says what is missing from it.
        audioUnmetLang = if (wantedAudioLang == null && audioOrder.isNotEmpty()) audioOrder[0] else ""
        introStartMs = reply.optLong("introStartMs", 0L)
        introEndMs = reply.optLong("introEndMs", 0L)
        if (introEndMs <= 0L) skipChip?.visibility = View.GONE
        // A resume ladder is transcoded from the saved playhead. Its playlist starts at zero, so the
        // player's own timeline is relative; `startMs` is the film time to add back everywhere.
        timelineOffsetMs = (
            reply.optJSONObject("ladder")?.optLong("startMs", 0L)
                ?: reply.optJSONObject("remux")?.optLong("startMs", 0L)
                ?: 0L
            ).coerceAtLeast(0L)
        startRungPending = useLocalLadderSeed
        startRungLocked = false
        adaptiveStartup.reset()
        forcedRungHeight = 0
        val mix = reply.optJSONObject("audioMix")
        if (mix != null) {
            mixHint = mix
            if (!mixDisabled) {
                val lang = str(mix, "languageName").ifBlank { langName(str(mix, "language")) }
                val donor = str(mix, "source")
                if (lang.isNotBlank()) {
                    announce(lang + " audio" + if (donor.isNotBlank()) " · " + donor else "")
                }
            }
        }
        // The household asked for a language this copy does not carry and no donor could be mixed in.
        // Say it instead of letting the packager's default pass for the viewer's choice; the Audio
        // menu names every language the title can offer, and Quality lists the other copies.
        val missingAudio = str(reply, "audioMissing")
        // A fallback that only names what is missing reads like a glitch. The honest sentence pairs the ask
        // with the language this copy is actually going to play, and takes it from the rows the source
        // reported: the row the answer flags as selected, since that is the one media3 will follow when the
        // ordered list finds nothing here. Nothing in this line is guessed at from a language constant.
        val gotAudioLang = AudioPreference.normalize(
            str(reply, "selectedAudio").takeIf { id -> id.isNotBlank() }
                ?.let { id -> audioRows.firstOrNull { it.id == id }?.language }
                ?: ""
        )
        val unmetAudioAsk = if (mix == null && missingAudio.isNotBlank()) {
            str(reply, "audioMissingName").ifBlank { langName(missingAudio) }
        } else if (mix == null && audioUnmetLang.isNotBlank()) langName(audioUnmetLang) else ""
        if (unmetAudioAsk.isNotBlank()) {
            val got = if (gotAudioLang.isNotBlank()) langName(gotAudioLang) else ""
            // "This copy has no Hindi" and "only one level was ever on offer for this title" read the same to
            // a viewer, and only the answer's own quality state tells them apart: quality.auto === false with
            // quality.current naming the band this title is pinned to is the hub's contract (core/quality.js,
            // asserted in hub/test/quality-tier-press.mjs). The words come from that answer — no band list is
            // repeated here, since two mouths naming the same ladder drift.
            val quality = reply.optJSONObject("quality")
            val pinnedTier = if (quality != null && !quality.optBoolean("auto", true))
                quality.optString("current").takeIf { it.isNotBlank() } else null
            // Why the pairing failed is the hub's to say, in a machine-readable id, and each id blames a
            // different party: this box's tools, our own engine holding the bytes, an unproven claim in a
            // filename, or a shelf with nothing on it. No id means no sentence — the generic tail below
            // still covers a backend that never grew the field.
            val mixBlockedId = str(quality, "mixBlocked")
            val whyRefused = AudioPreference.refusalNote(mixBlockedId, pinnedTier.orEmpty())
            // Recorded so a run can show which reason reached the player instead of leaving the reader to
            // infer it from the sentence on screen — and so an id with no sentence here is visible as one.
            if (mixBlockedId.isNotBlank()) Log.i(TAG, "AUDIO MIX REFUSE id=$mixBlockedId " +
                "level=${pinnedTier ?: "-"} sentence=${if (whyRefused == null) "none" else "rendered"}")
            announce(
                "No $unmetAudioAsk audio in this copy" +
                    (if (got.isBlank()) "" else " — playing $got instead") +
                    // Joined with its own sentence break: the reason is a full clause of its own, and two
                    // clauses butted together ("…Tamil insteadNo copy of this title…") is how it read on
                    // device at 06:07 before this was noticed.
                    (whyRefused?.let { ". $it" } ?: (pinnedTier?.let {
                        ". Quality is set to $it for this title; other levels are in Quality, Audio lists languages"
                    } ?: ". Audio lists other languages, Quality other copies")),
                "warn",
            )
        }
        embeddedSubs = reply.optJSONArray("subtitleTracks") ?: JSONArray()
        val torrent = reply.optJSONObject("torrent")
        peerCount = when {
            torrent != null && torrent.has("seeders") -> torrent.optInt("seeders", -1)
            reply.has("seeders") -> reply.optInt("seeders", -1)
            else -> -1
        }
        val picked = reply.optJSONObject("picked")
        // The viewer chose a copy by name although the source calls it something else. Say what the
        // source called it: the copy plays because they asked, and the screen never hides that.
        str(reply, "labelMismatch").takeIf { it.isNotBlank() }?.let {
            setStatus("Playing the copy you picked — the source calls it \u201c$it\u201d")
        }
        if (picked != null) {
            currentSourceLabel = sourceWords(picked)
            // A copy that played is not a failed copy. Putting it in `tried` made the next /play
            // exclude it, which is exactly why a 720p choice disappeared from the Quality list
            // after the viewer had watched it once.
            rememberSource(picked)
        }
        for (i in 0 until alternatives.length()) rememberSource(alternatives.optJSONObject(i))
        // A source switch must not silently undo the viewer's explicit audio/subtitle choice. The hub's
        // recommendation is only the starting point; once a person has chosen, that choice survives a
        // new copy — but as a LANGUAGE, resolved against the rows this copy carries. A row id names a
        // stream of one file, and the next Quality step is another file whose streams are numbered in
        // another order, so an id carried across selects whichever track happens to share the number.
        val answerAudio = str(reply, "selectedAudio").takeIf { it.isNotBlank() }
        val answerSub = str(reply, "selectedSub").takeIf { it.isNotBlank() }
        // A panel that already refused a codec must not be handed the same track again: the hub's
        // pick is only a starting point, and a file with an AAC track next to the AC3 one can play
        // without the viewer touching the Audio menu.
        if (!audioChosen) {
            // Stated preference first, by the language written on the row; the hub's pick rules only when
            // nobody stated an order or this copy cannot satisfy it.
            selectedAudioId = wantedAudioLang?.let {
                AudioPreference.rowFor(audioRows, it, app.prefs.audioBlockedCodecs())?.id
            } ?: decodableAudioId(answerAudio)
        } else {
            selectedAudioId = carriedRow(audioRows)?.id ?: decodableAudioId(answerAudio)
        }
        // The same ordered list settles what the viewer reads. Their subtitle list if they wrote one, their
        // audio list if they did not — the preference was stated once, for sound and text together — and the
        // copy's own flagged default only wins where no rung of that list exists in this file. A subtitle the
        // viewer pressed is carried by language for the same reason audio is: the next copy numbers its
        // streams in its own order. Pressing Off is a choice too, and a new copy must not argue with it.
        val subRows = recordedSubRows(embeddedSubs)
        val wantedSubLang = if (subChosen) chosenSubLang else AudioPreference.wanted(askSubOrder(), subRows)
        val pressedSub = selectedSubId
        selectedSubId = when {
            // A ScenixTube caption belongs to the CLIP, not to one of its copies: a rung change re-prepares
            // the same video, so the track the viewer pressed must survive it by the id [loadTubeCaptions]
            // gave it. Every other pick keeps the language rule below.
            subChosen && tubeVideoId.isNotBlank() && pressedSub != null && pressedSub.startsWith("hub:") ->
                pressedSub
            subChosen && chosenSubLang.isNotBlank() -> carriedSubRow(subRows)?.id ?: answerSub
            // Pressing Off is a choice about this title, and the next copy does not get to argue with it.
            subChosen && pressedSub == null -> null
            // A pick this copy cannot express by language (an external file, a late hub caption) belonged to
            // the copy that offered it; take what THIS one calls default rather than guessing at a number.
            subChosen -> answerSub
            else -> wantedSubLang?.let { AudioPreference.rowFor(subRows, it)?.id } ?: answerSub
        }

        // Baseline UA first, then the answer's own headers on top: setDefaultRequestProperties REPLACES
        // the map, so a hub answer that carries only Referer must not also erase our fallback UA.
        val headers = HashMap<String, String>()
        headers["User-Agent"] = "Scenix/0.1"
        reply.optJSONObject("headers")?.let { h ->
            for (k in h.keys()) headers[k] = h.optString(k, "")
        }
        http?.setDefaultRequestProperties(headers)

        val p = player ?: return
        val item = buildItem(reply)
        val current = spec
        val changed = loadedSpec == null || current == null ||
            loadedSpec?.identity != current.identity ||
            loadedSpec?.season != current.season ||
            loadedSpec?.episode != current.episode
        if (changed) {
            maxPosition = 0L
            lastSavedPosition = -1L
            nextProgressAt = 0L
            // A new ScenixTube clip brings its own shelf state with it: the Save chip must not keep showing
            // the previous clip's bookmark.
            if (tubeVideoId.isNotBlank()) {
                tubeSaveButton?.marked = TubeLibrary.isSaved(applicationContext, profileId, tubeVideoId)
            }
        }
        loadedSpec = current
        loadedTitle = displayTitle
        loadedAnswer = reply
        // Seek the item to the same film position in the ladder's own relative timeline. For a direct
        // copy the offset is zero, so this is the original setMediaItem(item, positionMs).
        // A live item gets TIME_UNSET — the live edge. A saved/last playhead is behind a timeshift
        // window that has already moved, and seeking to it either throws BEHIND_LIVE_WINDOW or tunes
        // into nothing.
        // A resume point at or past the end of the copy (progress written from a longer alternate cut)
        // must not land the first frame inside STATE_ENDED and fire the next-episode countdown on a
        // "resume" nobody watched.
        val capped = if (statedDurationMs > 0) lastIntentPositionMs.coerceAtMost(statedDurationMs - 1)
            else lastIntentPositionMs
        pendingSeekTarget = if (!live && capped > 0L) capped else -1L
        val mediaStart = if (live) C.TIME_UNSET
            else (capped - timelineOffsetMs).coerceAtLeast(0L)
        if (textTrackBlocked) {
            // A subtitle payload that failed to parse must never be re-selected, even if the player
            // was rebuilt by ensurePlayer above and lost the parameters the error handler set.
            val params = p.trackSelectionParameters.buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                .build()
            p.trackSelectionParameters = params
        }
        // The ordered language list goes into the selection parameters BEFORE the item is prepared, because
        // preparing is when media3 ranks audio. A preference applied only after the first frame still lands —
        // in place, without a restart — but the viewer hears whoever packaged the file for a moment first,
        // and that moment is the whole complaint this answers.
        val preferredAudio = applyAudioRanking(p, audioRows)
        Log.i(TAG, "AUDIO PREF src=$prefAudioSource order=" + audioOrder.joinToString(",") +
            " copy=" + audioRows.joinToString(",") { it.language.ifBlank { "und" } } +
            " want=" + (preferredAudio ?: "copy-default") + " row=" + (selectedAudioId ?: "-") +
            " missing=" + audioUnmetLang.ifBlank { "-" } + " pos=" + mediaStart)
        // Text goes in on the same rule and at the same moment: preparing is when media3 ranks tracks, so a
        // reading preference applied after the first frame is a subtitle that flickers on a moment late.
        applyTextRanking(p, subRows)
        Log.i(TAG, "SUB PREF src=$prefSubSource order=" + askSubOrder().joinToString(",") +
            " copy=" + subRows.joinToString(",") { it.language.ifBlank { "und" } } +
            " want=" + (wantedSubLang ?: "copy-default") + " row=" + (selectedSubId ?: "-"))
        tubeRendered = null
        tubeRenderedHeight = 0
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_VIDEO).build()
        attachItem(p, item, reply, mediaStart)
        seekApplied = true
        // The copy is attached now, so this is the press the first frame will belong to.
        pictureShownCause = pictureAskedCause
        // A source switch, an episode roll and a failover all reuse the same ExoPlayer; re-asserting
        // the session's trim here keeps a viewer's volume through every one of those paths.
        p.volume = if (muted || volume <= 0.001f) 0f else volume
        pendingAudio = selectedAudioId
        pendingSub = if (textTrackBlocked) null else selectedSubId
        audioApplied = false
        subApplied = false
        subsInItem = hubSubs.length()
        p.prepare()
        p.playWhenReady = playWhenReady
        ensureBufferWatch(p)
        // The session's speed lives in this field; a player rebuilt when the ladder-seed flag
        // flips (remote source → local ladder) starts at 1.0 and must INHERIT the viewer's chosen
        // speed, not hand it back a reset. Nothing else ever moves playbackParameters on its own.
        p.setPlaybackSpeed(speed)
        paintTransport(true)
        updateHeader()
        paintChips()
        hideNextCard()
        // A clean status line must not cost the viewer a word this answer owed them: the reset below wipes
        // the line, so anything announced while the answer was being read is parked and re-applied after it.
        val owed = pendingAnnouncement
        pendingAnnouncement = null
        setStatus("")
        if (owed != null) setStatus(owed.first, owed.second)
        updatePosition()
        updatePlayLabel()
        if (!controlsVisible() || currentFocus == null) showChrome(focus = true) else armHide()
        // Binge prefetch: once this episode is playing, ask the hub for the next episode's stream
        // in the background so "Play next" starts instantly with no extra round-trip.
        val next = nextEpisode
        if (!live && next != null && next.optInt("season", 0) > 0 &&
            next.optInt("episode", 0) > 0) {
            prefetchNextEpisode()
        }
    }

    private fun buildItem(reply: JSONObject): MediaItem {
        val url = str(reply, "url")
        val builder = MediaItem.Builder().setUri(url)
        var live = false
        when (str(reply, "kind").lowercase()) {
            "hls" -> { builder.setMimeType(MimeTypes.APPLICATION_M3U8); live = true }
            "dash" -> { builder.setMimeType(MimeTypes.APPLICATION_MPD); live = true }
            else -> {
                val bare = url.substringBefore('?').lowercase()
                if (bare.endsWith(".m3u8")) { builder.setMimeType(MimeTypes.APPLICATION_M3U8); live = true }
                else if (bare.endsWith(".mpd")) { builder.setMimeType(MimeTypes.APPLICATION_MPD); live = true }
            }
        }
        // A stream that turns out to be live carries its own configuration: media3's default target is
        // 30 s behind the edge and the third-party CDNs these channels serve from drift more than
        // that, so the playlist 404s, the video track re-prepares, and the picture freezes over
        // running audio. Sitting 60 s back with room to 90 s, and letting the speed control gently
        // catch up (never below 0.97×, never audibly fast), rides the drift instead. On a VOD file
        // the configuration is ignored, so it is safe to attach whenever the URL shape says streams.
        if (live) builder.setLiveConfiguration(
            MediaItem.LiveConfiguration.Builder()
                .setTargetOffsetMs(theme.playerLiveTargetMs.toLong())
                .setMinOffsetMs((theme.playerLiveTargetMs * 0.6).toLong())
                .setMaxOffsetMs(theme.playerLiveMaxOffsetMs.toLong())
                .setMinPlaybackSpeed(0.97f)
                .setMaxPlaybackSpeed(theme.playerLiveMaxSpeed.toFloat())
                .build()
        )
        val configs = ArrayList<MediaItem.SubtitleConfiguration>()
        // An offset ladder's media timeline starts at the resume point, while an external subtitle
        // file is timed from the beginning of the film. Loading it unchanged would show every line
        // minutes early; the menu says subtitles are off rather than pretending they are in sync.
        // The hub may label an SRT file "vtt"; once that payload has failed to parse, attaching the
        // same sidecars to the next media item would only hand the parser the same bomb again.
        if (!textTrackBlocked && timelineOffsetMs <= 0L) for (i in 0 until hubSubs.length()) {
            val s = hubSubs.optJSONObject(i) ?: continue
            val subUrl = str(s, "url").ifBlank { str(s, "src") }
            if (subUrl.isBlank()) continue
            val absolute = absoluteUrl(subUrl)
            val lang = str(s, "lang").ifBlank { str(s, "language") }.ifBlank { "und" }
            val label = str(s, "label").ifBlank { str(s, "name") }.ifBlank { langName(lang) }
            configs.add(
                MediaItem.SubtitleConfiguration.Builder(Uri.parse(absolute))
                    .setId("hub:$i")
                    .setMimeType(subtitleMime(str(s, "format"), absolute))
                    .setLanguage(lang)
                    .setLabel(label)
                    .setSelectionFlags(0)
                    .build()
            )
        }
        if (configs.isNotEmpty()) builder.setSubtitleConfigurations(configs)
        return builder.build()
    }

    private fun isPlayable(url: String): Boolean =
        url.startsWith("http://", true) || url.startsWith("https://", true)

    /**
     * A hub with HUB_TOKEN protects its own URLs, including the gateway's stream. Only a URL whose
     * scheme, host and effective port are the hub's may carry that token; a direct third-party
     * stream must never learn the household's token. String-prefix checks are not enough — a crafted
     * `http://hub:8788@elsewhere` also starts with the hub's address.
     */
    private fun sameOrigin(uri: Uri, hub: Uri): Boolean {
        val a = uri.scheme?.lowercase() ?: return false
        val b = hub.scheme?.lowercase() ?: return false
        if (a != b || !uri.host.equals(hub.host, ignoreCase = true)) return false
        fun port(u: Uri): Int =
            if (u.port > 0) u.port else if ((u.scheme ?: "").equals("https", true)) 443 else 80
        return port(uri) == port(hub)
    }

    private fun startOnLightRung(tracks: Tracks) {
        if (!startRungPending) return
        val p = player ?: return
        var group: Tracks.Group? = null
        var index = -1
        var height = Int.MAX_VALUE
        var bitrate = Int.MAX_VALUE
        for (g in tracks.groups) {
            if (g.type != C.TRACK_TYPE_VIDEO || !g.isAdaptiveSupported) continue
            for (i in 0 until g.length) {
                if (!g.isTrackSupported(i)) continue
                val format = g.getTrackFormat(i)
                val h = format.height
                val rate = format.bitrate.takeIf { it > 0 } ?: Int.MAX_VALUE
                if (h > 0 && (h < height || (h == height && rate < bitrate))) {
                    group = g
                    index = i
                    height = h
                    bitrate = rate
                }
            }
        }
        // A new MediaItem clears the old tracks before its master has been parsed.
        if (group == null || index < 0) return
        val params = p.trackSelectionParameters.buildUpon()
            .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, listOf(index)))
            .build()
        startRungPending = false
        startRungLocked = true
        adaptiveStartup.reset(bitrate.takeIf { it != Int.MAX_VALUE } ?: 0)
        p.trackSelectionParameters = params
        Log.i(TAG, "starting ladder on ${height}p")
    }

    private fun maybeReleaseStartRung() {
        if (!startRungLocked) return
        val p = player ?: return
        if (!p.isPlaying || !adaptiveStartup.canRelease(p.totalBufferedDuration)) return
        startRungLocked = false
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_VIDEO)
            .build()
        // This is the meter's standing estimate, not a sample taken here, so the line states which it
        // is rather than printing a bare rate that reads as freshly observed.
        val held = BandwidthHonesty.of(bandwidthMeter?.bitrateEstimate ?: 0L, 0L, 0)
        Log.i(TAG, "start rung released to adaptive selection, bandwidth ${held.kbps} kbps (${held.kind})")
    }

    /** A hub-relative subtitle path becomes an address the decoder can open. */
    private fun absoluteUrl(url: String): String = when {
        url.startsWith("http://", true) || url.startsWith("https://", true) -> url
        url.startsWith("/") -> HubEndpoint.base(this).trimEnd('/') + url
        else -> url
    }

    // ---- tracks -----------------------------------------------------------------------------

    private var pendingAudio: String? = null
    private var pendingSub: String? = null
    private var audioApplied = false
    private var subApplied = false

    private fun applyPendingTracks() {
        val p = player ?: return
        if (!audioApplied) audioApplied = applyChoice(C.TRACK_TYPE_AUDIO, p, pendingAudio)
        // The proof of an audio choice is what the player has selected, not what the panel has marked; a
        // device-side log of the live track is what a proof reads back after a press or a Quality change.
        logActiveAudio(p)
        if (!subApplied) {
            subApplied = applyChoice(C.TRACK_TYPE_TEXT, p, pendingSub)
            val textGroups = p.currentTracks.groups.filter { it.type == C.TRACK_TYPE_TEXT }
            val detail = textGroups.joinToString(";") { g ->
                (0 until g.length).joinToString(",") { i ->
                    val f = g.getTrackFormat(i)
                    val name = f.label ?: f.language ?: "?"
                    name + (if (g.isTrackSelected(i)) "*" else "")
                }
            }
            Log.i(TAG, "subtitles pending=" + pendingSub + " applied=" + subApplied
                + " groups=" + textGroups.size + " " + detail)
            logActiveText(p)
        }
        paintChips()
    }

    /**
     * `a:1`, `s:2`, `hub:3` or null/off. The hub's ids are the container's stream indices; media3's
     * group ids match for Matroska, and position is the same order ffprobe listed. External subtitle
     * configurations are matched by the id/label this activity gave them.
     */
    private fun applyChoice(type: Int, p: ExoPlayer, id: String?): Boolean {
        val b = p.trackSelectionParameters.buildUpon()
        if (id.isNullOrBlank()) {
            b.setTrackTypeDisabled(type, type == C.TRACK_TYPE_TEXT)
            b.clearOverridesOfType(type)
            p.trackSelectionParameters = b.build()
            return true
        }
        if (id == "off") {
            b.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).clearOverridesOfType(C.TRACK_TYPE_TEXT)
            p.trackSelectionParameters = b.build()
            return true
        }
        val groups = p.currentTracks.groups.filter { it.type == type }
        // The hub's ids are ffprobe's *global* stream indexes (`a:3` on a file whose third stream is
        // audio), not positions and not what media3 numbers its groups. The answer's list is in stream
        // order, so the row's place in it is the group to select. The old `a:3` -> group 3 lookup
        // silently left a Hindi track unselected on a Telugu/Tamil/Hindi file.
        val ordered = if (type == C.TRACK_TYPE_AUDIO) audioTracks else embeddedSubs
        val group = findGroup(groups, id, ordered, preferPosition = type == C.TRACK_TYPE_AUDIO)
            ?: return false
        b.setTrackTypeDisabled(type, false)
            .clearOverridesOfType(type)
            .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, listOf(0)))
        p.trackSelectionParameters = b.build()
        return true
    }

    /** Codec names a person recognises, not the DASH codec string the container handed media3. */
    private fun codecName(raw: String): String {
        val c = raw.lowercase()
        return when {
            c.startsWith("mp4a") || c.contains("aac") -> "AAC"
            c.startsWith("ac-3") || c.contains("ac3") -> "Dolby Digital"
            c.startsWith("ec-3") || c.contains("eac3") -> "Dolby Digital+"
            c.contains("opus") -> "Opus"
            c.contains("vorbis") -> "Vorbis"
            c.contains("flac") -> "FLAC"
            c.contains("avc") || c.contains("h264") -> "H.264"
            c.contains("hevc") || c.contains("h265") -> "HEVC"
            c.contains("av01") || c.contains("av1") -> "AV1"
            c.contains("vp9") -> "VP9"
            else -> ""
        }
    }

    private fun findGroup(
        groups: List<Tracks.Group>,
        id: String,
        ordered: JSONArray?,
        preferPosition: Boolean = false,
    ): Tracks.Group? {
        // First: the language/label the hub recorded for the clicked row, matched against what media3
        // reports. The positional lookup below is only correct while the hub's list is EXACTLY the
        // container's stream list — commentary filtering, language dedupe or a cover-art stream media3
        // hides all shift it, and a positional hit then selects a silent wrong language.
        val position = positionOf(ordered, id)
        val row = ordered?.optJSONObject(position.takeIf { it >= 0 } ?: -1)
        val rowLabel = row?.optString("label").orEmpty().ifBlank { row?.optString("name").orEmpty() }
        val rowLang = row?.optString("lang").orEmpty().ifBlank { row?.optString("language").orEmpty() }
        fun carriesLanguage(group: Tracks.Group): Boolean = (0 until group.length).any { index ->
            val language = group.getTrackFormat(index).language.orEmpty()
            AudioPreference.matches(language, rowLang) ||
                (language.isBlank() && rowLang == "und")
        }
        if (rowLabel.isNotBlank()) {
            groups.firstOrNull { g -> (0 until g.length).any { i -> g.getTrackFormat(i).label == rowLabel } }
                ?.let { return it }
        }
        // Audio rows name the container's audio streams in order, so the row's position IS the
        // stream. Trust it when the group there carries the row's language: this is the only handle
        // that separates two tracks in one language (English AC3 and English AAC), which a
        // language-only search always collapsed onto the first — the one this panel had refused.
        if (preferPosition && position >= 0) {
            val byPos = groups.getOrNull(position)
            val langOk = byPos != null && (rowLang.isBlank() || carriesLanguage(byPos))
            if (byPos != null && langOk) return byPos
        }
        if (position >= 0 && rowLang.isBlank() && rowLabel.isBlank()) {
            groups.getOrNull(position)?.let { return it }
        } else if (position >= 0 && rowLang.isNotBlank()) {
            // Language known: only trust the position if that group actually carries the language —
            // otherwise find the group that does, and use the position only as the last resort.
            groups.firstOrNull { carriesLanguage(it) }?.let { return it }
            if (preferPosition && groups.any { group -> (0 until group.length).any { index ->
                AudioPreference.normalize(group.getTrackFormat(index).language).isNotBlank()
            } }) return null
            groups.getOrNull(position)?.let { return it }
        } else if (position >= 0) {
            groups.getOrNull(position)?.let { return it }
        }
        if (id.startsWith("hub:")) {
            val index = id.removePrefix("hub:").toIntOrNull() ?: return null
            val sub = hubSubs.optJSONObject(index) ?: return null
            val lang = str(sub, "lang").ifBlank { str(sub, "language") }
            // OpenSubtitles rows name no label of their own; buildItem gave the track the language
            // name ("English"). Matching the raw blank label here is what left a chosen file applied
            // to nothing — the badge lit up, the screen stayed silent.
            val label = str(sub, "label").ifBlank { str(sub, "name") }
                .ifBlank { langName(lang) }
            val two = if (lang.length == 3) lang.take(2) else lang
            val byName = groups.firstOrNull { g ->
                (0 until g.length).any { i ->
                    val f = g.getTrackFormat(i)
                    f.id == id || (label.isNotBlank() && f.label == label) ||
                        (lang.isNotBlank() && (f.language == lang || f.language == two))
                }
            }
            // The side-loaded configurations are added in hubSubs order. If a provider omitted every
            // label and language, the row's position is the last honest handle.
            return byName ?: groups.getOrNull(index)
        }
        val want = id.substringAfter(':', id)
        val index = want.toIntOrNull()
        return groups.firstOrNull { it.mediaTrackGroup.id == want }
            ?: groups.getOrNull((index ?: 0) - 1)
    }

    private fun chooseAudio(id: String?) {
        // A mix id is not a container track: it needs the hub to build a new stream. Some paths
        // (a stale menu row, a restored selection) can hand one to this method; never let it become
        // a silent no-op on a track id that does not exist.
        if (id != null && id.startsWith("mix:")) {
            reloadAudio(mix = true, language = id.removePrefix("mix:"))
            return
        }
        val rows = recordedAudioRows(audioTracks)
        val row = id?.let { want -> rows.firstOrNull { it.id == want } }
        if (id != null && row == null) {
            // This row belongs to another copy. The Audio panel lists the languages the TITLE offers, and
            // this file has no stream speaking the one pressed, so it is a request the current copy cannot
            // satisfy — hand it to the hub, which says out loud what it is going to do, rather than making
            // an override land silently on whichever stream happens to share the number.
            var asked = ""
            for (i in 0 until audioOptions.length()) {
                val o = audioOptions.optJSONObject(i) ?: continue
                if (str(o, "id") == id) {
                    asked = AudioPreference.normalize(str(o, "language").ifBlank { str(o, "lang") })
                    break
                }
            }
            if (asked.isNotBlank()) {
                requestedAudioLang = asked
                Log.i(TAG, "AUDIO PICK id=$id lang=$asked restart=true reason=not-in-this-copy")
                reloadAudio(mix = true, language = asked)
                return
            }
        }
        val activeMode = str(answer, "mode")
        val activeAudioGroups = player?.currentTracks?.groups.orEmpty().filter { it.type == C.TRACK_TYPE_AUDIO }
        if (id != null && row != null && row.language.isNotBlank() && activeAudioGroups.isNotEmpty() &&
            ((activeMode == "hls-source" && findGroup(activeAudioGroups, id, audioTracks, preferPosition = true) == null) ||
                (activeMode == "hls-remux" && id != str(answer, "selectedAudio")))
        ) {
            reloadAudio(mix = true, language = row.language)
            return
        }
        // Inside the copy already playing, an audio change is a selection change: media3 swaps what feeds
        // the decoder while the stream runs on. Nothing here re-asks the hub or re-prepares the item, so
        // pressing Hindi in the middle of a scene does not send the film back to where this copy started.
        audioChosen = id != null
        selectedAudioId = id
        chosenAudioLang = row?.language.orEmpty()
        chosenAudioCodec = row?.codec.orEmpty()
        // A named row records the viewer's ask for the rest of this title, which is what lets it survive a
        // Quality change by language. Auto forgets the ask and hands the title back to the household's list.
        requestedAudioLang = if (id == null) "" else chosenAudioLang.ifBlank { requestedAudioLang }
        pendingAudio = id
        audioApplied = false
        applyPendingTracks()
        Log.i(TAG, "AUDIO PICK id=" + (id ?: "auto") + " lang=" + chosenAudioLang.ifBlank { "-" } +
            " codec=" + chosenAudioCodec.ifBlank { "-" } + " restart=false")
        paintChips()
        closeMenu()
    }

    private fun chooseSub(id: String?, keepOpen: Boolean = false) {
        subChosen = true
        selectedSubId = id
        // What was pressed is remembered as a LANGUAGE, not as the row number it happens to have in this
        // file: the next copy of the same title numbers its streams in its own order, which is how a Quality
        // change used to change what a viewer was reading without anyone asking. Pressing Off clears it, and
        // Off carries too — a choice about this title, not a default the next copy may overrule.
        chosenSubLang = if (id == null) "" else recordedSubRows(embeddedSubs)
            .firstOrNull { it.id == id }?.language.orEmpty()
        Log.i(TAG, "SUB PICK id=" + (id ?: "off") + " lang=" + chosenSubLang.ifBlank { "-" } + " restart=false")
        if (id != null && id.startsWith("hub:")) {
            val index = id.removePrefix("hub:").toIntOrNull()
            if (index != null && index >= subsInItem) {
                // This subtitle file arrived after the picture started. Adding it to a prepared item
                // is not possible in media3, so reload the same copy at the same playhead once.
                reloadWithSubs(id)
                if (keepOpen) rebuildMenu(SheetKind.SUBTITLES) else closeMenu()
                return
            }
        }
        pendingSub = id
        subApplied = false
        applyPendingTracks()
        paintChips()
        if (keepOpen) rebuildMenu(SheetKind.SUBTITLES) else closeMenu()
    }

    private fun reloadWithSubs(subId: String) {
        val reply = answer ?: return
        val p = player ?: return
        val pos = playhead(p)
        val playing = p.playWhenReady
        pendingSub = subId
        pendingAudio = selectedAudioId
        audioApplied = false
        subApplied = false
        subsInItem = hubSubs.length()
        attachItem(p, buildItem(reply), reply, mediaPosition(pos))
        p.prepare()
        p.playWhenReady = playing
        showCenter("Loading subtitles…", true)
    }

    private fun requestSubs(spec: PlaySpec) {
        // A series' subtitles live under the EPISODE identity. Asking for the show (`imdb:tt…`)
        // answered an empty list, so the menu said "no subtitles" on every episode even though the
        // addon had them one level down at `imdb:tt…:1:1`.
        val identity = if (spec.season > 0 && spec.episode > 0 &&
            !spec.identity.matches(Regex(".*:\\d+:\\d+$"))) {
            spec.identity + ":" + spec.season + ":" + spec.episode
        } else spec.identity
        val gen = ++subsGen
        api.subs(identity, profileId, "") { subs, _ ->
            if (gen != subsGen || isFinishing || isDestroyed) return@subs
            // Two subtitle addons routinely publish the same file, and the same English track then
            // appears twice in the menu. Keep the first spelling of each URL; distinct files (even in
            // one language) still get their numbered rows.
            val seen = HashSet<String>()
            val unique = JSONArray()
            if (subs != null) for (i in 0 until subs.length()) {
                val item = subs.optJSONObject(i) ?: continue
                val key = str(item, "url").ifBlank { str(item, "src") }.ifBlank { str(item, "id") }
                if (key.isBlank() || !seen.add(key)) continue
                unique.put(item)
            }
            hubSubs = unique
            paintChips()
        }
    }

    private fun refreshTrackMenus() {
        // A menu that is open when the container is parsed (a slow source, a switch) is repainted in
        // place, so the viewer never reads a stale list.
        val kind = panelKind ?: return
        if (kind == SheetKind.AUDIO || kind == SheetKind.SUBTITLES) rebuildMenu(kind)
    }

    // =========================================================================================
    // recovery
    // =========================================================================================

    /** True when any cause in the chain names one of the given fragments (in class or message). */
    private fun causeChainMentions(e: Throwable?, vararg needles: String): Boolean {
        var cur: Throwable? = e
        while (cur != null) {
            val text = ((cur.javaClass.name.lowercase()) + " " + (cur.message?.lowercase() ?: ""))
            if (needles.any { it in text }) return true
            cur = cur.cause
        }
        return false
    }

    private fun handlePlaybackError(error: PlaybackException) {
        if (tubeUploadResolving) return
        if (isFinishing || isDestroyed) return
        val name = error.errorCodeName
        Log.w(TAG, "playback error " + name + " / " + error.errorCode + " / " + error.message)
        // Telemetry for the cold-swarm fallback guards: one line per player error saying what the
        // restart decision saw, so a card that appears anyway names the guard that held.
        Log.i(TAG, "PLAYER-ERR code=" + name + " aimed=" + lastRequestedStartMs
            + " fallback=" + resumeFallback + " geom=" + frameGeometryReady)
        // build 96 loop: measured on this television — a film played fine and then died with
        // ERROR_CODE_PARSING_CONTAINER_MALFORMED / "Invalid NAL length" while frames had already been
        // drawn. The element was reading a window whose container headers no longer match the address
        // behind it (an automatic switch, or a seek landing where nobody indexed). The recovery is not a
        // card: re-open the same title at the playhead, once, so the container rebuilds its headers
        // there and the picture comes back without the viewer pressing anything.
        val sp = spec
        if (sp != null && name == "ERROR_CODE_PARSING_CONTAINER_MALFORMED" && parseRetries < 2 && !live) {
          parseRetries++
          val pos = playhead()
          Log.w(TAG, "PARSE RECOVERY from " + pos + "ms - re-opening at the playhead (#" + parseRetries + ")")
          if (!parseNoteSpoken) {
            parseNoteSpoken = true
            quietOrCenter("Re-opening this film at " + clock(pos) + " - the stream lost its place.")
          }
          val g = requestGen
          handler.postDelayed({
            if (g == requestGen && !isFinishing && !isDestroyed) {
              resolvePlay(sp, pos, WARM_TRIES, null, cause = "parse-retry")
            }
          }, 600)
          return
        }
        val probe = StringBuilder("TEXTFAULT probe code=" + error.errorCode + " blocked=" + textTrackBlocked
            + " match=" + causeChainMentions(error, "webvtt", "subtitle", "subrip"))
        var cur: Throwable? = error
        repeat(3) {
            val c = cur?.cause ?: return@repeat
            probe.append(" | cause=").append(c.javaClass.simpleName).append(":")
                .append((c.message ?: "").take(60))
            cur = c
        }
        Log.w(TAG, probe.toString())
        val detail = (error.message ?: "").lowercase()
        // A message-text match alone banned HEVC for the whole install: media3 IO errors embed the data
        // URI, so a 404 on `movie-1080p-hevc.mkv` used to block the codec permanently with no way back.
        // Only a decoder-side fault on a copy that IS hevc may do that.
        val decoderFault = error.errorCode == PlaybackException.ERROR_CODE_DECODING_FAILED ||
            error.errorCode == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
        val pickedLabel = str(answer?.optJSONObject("picked"), "label").lowercase()
        val hevcCopy = detail.contains("hevc") || detail.contains("hvc1") ||
            pickedLabel.contains("hevc") || pickedLabel.contains("h265")
        if (!app.prefs.hevcBlocked() && decoderFault && hevcCopy) {
            // The file reached the decoder; the decoder is the part that could not draw it. Remember
            // that for this panel, then let the normal failover ask the hub for an H.264 copy.
            app.prefs.setHevcBlocked(true)
            Log.w(TAG, "HEVC disabled for this panel after a decode failure")
        }
        // build 96 loop: a resume into a swarm that has not warmed this window yet used to end in
        // CANNOT PLAY while the very same title plays from zero within seconds. One honest self-fallback:
        // restart from the beginning, say why on screen, and keep the saved spot out of progress posts
        // until the viewer actually passes it. Never twice in one viewing, never on a cold open.
        // Any fault counts here: what makes the restart worth trying is not WHICH code arrived but that
        // a resume press produced no picture at all. Code-specific branches above already took the ones
        // they own (decode of an HEVC copy, broken subtitle track, dead audio track); whatever is left
        // and still frameless at a resume offset gets the one honest restart.
        if (!resumeFallback && lastRequestedStartMs > 30_000 && !frameGeometryReady) {
            resumeFallback = true
            resumeHeldMs = lastRequestedStartMs
            // "from the beginning" must mean from the beginning: drop the stale seek target so start(0)
            // is not re-aimed at the dead offset (that re-aim looped forever without a frame).
            pendingSeekTarget = -1L
            quietOrCenter("The swarm has not reached " + clock(lastRequestedStartMs) +
                " yet — starting from the beginning; your spot stays saved.")
            Log.w(TAG, "RESUME FALLBACK from " + lastRequestedStartMs + "ms — no frame ever appeared")
            val gen = requestGen
            handler.postDelayed({
                if (!isFinishing && gen == requestGen) answer?.let { start(it, 0L, playWhenReady = true) }
            }, 400)
            return
        }
        // A subtitle payload that does not match its declared format (an SRT embedded in an MKV
        // that media3 labels vtt) fails at the text parser as ERR 3001 before any frame plays —
        // video and audio themselves are fine, so one bad text track must not sink the copy.
        // Drop subtitles once for this title and retry before blaming the hub's copies.
        if (!textTrackBlocked && error.errorCode == PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED &&
            causeChainMentions(error, "webvtt", "subtitle", "subrip")) {
            textTrackBlocked = true
            val p = player
            if (p != null) {
                val b = p.trackSelectionParameters.buildUpon()
                b.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                b.clearOverridesOfType(C.TRACK_TYPE_TEXT)
                p.trackSelectionParameters = b.build()
                pendingSub = null
                val pos = playhead(p)
                sameCopyRetries++
                quietOrCenter("Subtitles are broken in this copy — playing without them…")
                val gen = requestGen
                handler.postDelayed({
                    if (!isFinishing && gen == requestGen) answer?.let { start(it, pos, playWhenReady = true) }
                }, 600)
                return
            }
        }
        // A panel that advertises AC3/EAC3 but cannot create the AudioTrack (Sony BRAVIA on its
        // built-in speakers) reaches here with the picture prepared and no sound. The file often
        // carries a second, decodable track; switch to it instead of failing an otherwise fine copy.
        // The codec is remembered so the next copy starts on the working track.
        if (error.errorCode == PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED) {
            val codec = audioCodecFromError(error)
            if (codec.isNotBlank()) {
                app.prefs.blockAudioCodec(codec)
                Log.w(TAG, "audio codec blocked on this panel: $codec")
            }
            val alt = decodableAudioId(selectedAudioId)
            if (alt != null && alt != selectedAudioId && audioTrackSwitches < 2) {
                audioTrackSwitches++
                // Deliberately NOT audioChosen: this is the panel rescuing itself, not a person
                // choosing. The next copy still lets the hub's pick be tried (and `decodableAudioId`
                // now refuses this codec anyway), so an automatic switch cannot pin every later
                // file to a track id that may not exist there.
                selectedAudioId = alt
                pendingAudio = alt
                audioApplied = false
                val pos = playhead()
                quietOrCenter("This copy's " + codecName(codec).ifBlank { "audio" }
                    + " won't play here — switching audio track…")
                val gen = requestGen
                handler.postDelayed({
                    if (!isFinishing && gen == requestGen) {
                        answer?.let { start(it, pos, playWhenReady = true) }
                    }
                }, 450)
                return
            }
        }
        val waiting = name.contains("TIMEOUT") || name.contains("IO_NETWORK") ||
            name.contains("IO_UNSPECIFIED") || name.contains("BEHIND_LIVE_WINDOW")
        val pos = playhead()
        if (waiting && !canRotate() && sameCopyRetries < 2 && tubeRescue == null) {
            // A cold copy is not a broken file. Two silent reloads at the same playhead, with a little
            // more room each time, are cheaper than throwing away a copy that is still filling.
            sameCopyRetries++
            quietOrCenter(if (live) "Reconnecting to this channel…" else "Reconnecting to this copy…")
            val wait = if (sameCopyRetries == 1) 1200L else 2600L
            // Gen guard: if the viewer switched or jumped episodes while this retry was queued, the
            // lambda must not restart the NEW answer at the OLD item's playhead.
            val gen = requestGen
            handler.postDelayed({
                if (!isFinishing && gen == requestGen) answer?.let { start(it, pos, playWhenReady = true) }
            }, wait)
            return
        }
        // A ScenixTube clip has no hub to ask for another copy: the ladder this screen already holds IS
        // the failover list, walked at the same playhead. Only when it is empty does the card below speak.
        if (tubeVideoId.isNotBlank()) {
            quietOrCenter("This copy stopped — trying another…")
            if (openNextTubeCopy(pos, "copy failed ($name)")) return
            showError(
                "ScenixTube gave this clip no copy that would play here. Try again, or pick another level in Quality.",
                "This clip won't play",
            )
            return
        }
        answer?.optJSONObject("picked")?.let {
            val key = playbackSourceKey(it)
            if (key.isNotBlank()) tried.add(key)
        }
        // A copy the viewer picked by hand is never replaced behind their back — not even after a
        // network error. The strict card below is the honest "this copy cannot" branch; its Next
        // copy button clears the flag when they want the hub to choose.
        if (strictSource && !live) {
            showError(
                "The copy you picked is not starting. Try again, pick another copy in Quality, or choose Use Auto.",
                "That copy isn't starting",
            )
            return
        }
        if (failovers >= MAX_FAILOVERS) {
            // Park it: the zap ring should not hand this channel back on the next press, and the
            // viewer pressing CH DOWN is asking for a different channel, not this one again.
            if (live) markChannelDead()
            showError(if (live) "This channel is off the air. Try another channel."
                else "Nothing on this hub would play this title. ${sourceAdvice()}")
            return
        }
        failovers++
        val spec = spec ?: return
        val exclude = tried.toMutableSet()
        val body = bodyFor(spec, pos, null, exclude)
        quietOrCenter("This copy stopped — trying another…")
        val lower = lowerAlternative()
        if (preferLowerSource(lower, spec, pos)) return
        askSwitch(body, pos, playWhenReady = true, warmTries = 10, automatic = true, cause = "source")
    }

    /**
     * The hub's refusal named copies it did not try. Ask the first untried one directly instead of
     * leaving the viewer on a card while a sibling the hub already listed might open. Bounded by the
     * same [MAX_FAILOVERS] budget as a mid-film stall.
     *
     * A refusal about the hub itself ("the only copies are torrents and there is no gateway") is not
     * a sibling problem: no other copy can fix it, so that answer goes straight to the card.
     */
    private fun failOverToAlternative(reply: JSONObject?, positionMs: Long): Boolean {
        if (live || strictSource || failovers >= MAX_FAILOVERS) return false
        if (str(reply, "code") == "torrents-need-gateway") return false
        val listed = reply?.optJSONArray("alternatives")
        if (listed != null && listed.length() > 0) alternatives = listed
        val refused = playbackSourceKey(reply?.optJSONObject("picked"))
        if (refused.isNotBlank()) tried.add(refused)
        var pick: JSONObject? = null
        for (i in 0 until alternatives.length()) {
            val cand = alternatives.optJSONObject(i) ?: continue
            if (!usableAlternative(cand)) continue
            pick = cand
            break
        }
        val chosen = pick ?: return false
        val spec = spec ?: return false
        // Remember what was refused, then the copy about to be asked for, so a second failure walks
        // forward through the shelf instead of asking the hub for the same pick again.
        val next = playbackSourceKey(chosen)
        val exclude = tried.toMutableSet()
        if (next.isNotBlank()) tried.add(next)
        failovers++
        clearError()
        quietOrCenter("Trying another copy…")
        val pos = pendingSeekTarget.takeIf { it >= 0L } ?: positionMs.takeIf { it > 0L } ?: playhead()
        askSwitch(bodyFor(spec, pos, chosen, exclude), pos,
            playWhenReady = true, warmTries = 4, automatic = true, cause = "source")
        return true
    }

    /** A structured terminal answer is "nothing here can play", not "this copy stalled". */
    private fun noSourceHeading(reply: JSONObject?): String = when (str(reply, "code")) {
        "torrents-need-gateway", "blocked", "no-copy" -> "No playable source"
        else -> ""
    }

    private fun failoverToNext(preferLower: Boolean = false) {
        // Every no-picture path (the stall clock, the dead-copy clock, a shrinking cushion, the card's
        // "Next copy") ends here. A ScenixTube clip must never spend that press on the hub: its next copy
        // is the next entry of the ladder this screen resolved, at the playhead the viewer is on.
        if (tubeVideoId.isNotBlank()) {
            val pos = playhead()
            if (openNextTubeCopy(pos, if (preferLower) "this copy is falling behind" else "this copy failed")) {
                return
            }
            showError(
                "ScenixTube has no other copy of this clip to try. Try again, or pick another level in Quality.",
                "Nothing left to try",
            )
            return
        }
        val spec = spec ?: return
        // A copy the viewer picked by hand is never replaced behind their back. The card below is
        // the honest "it cannot" branch; its Next copy button deliberately clears the strict flag.
        if (strictSource && !live) {
            showError(
                "The copy you picked is not starting. Pick another copy in Quality, or choose Use Auto.",
                "That copy isn't starting",
            )
            return
        }
        val pos = playhead()
        // A stalled copy never raised an ExoPlayer error, but this screen HAS tried it: record it, or
        // the switch below asks the hub for the same top-ranked copy, stalls again, and the cycle
        // spends the whole episode — this path never consulted MAX_FAILOVERS at all.
        answer?.optJSONObject("picked")?.let {
            val key = playbackSourceKey(it)
            if (key.isNotBlank()) tried.add(key)
        }
        if (failovers >= MAX_FAILOVERS) {
            if (live) markChannelDead()
            showError(if (live) "This channel is off the air. Try another channel."
                else "Nothing on this hub would play this title. ${sourceAdvice()}")
            return
        }
        failovers++
        clearError()
        if (preferLower) {
            val lower = lowerAlternative()
            if (preferLowerSource(lower, spec, pos)) return
        }
        val exclude = tried.toMutableSet()
        quietOrCenter("Trying another copy…")
        askSwitch(bodyFor(spec, pos, null, exclude), pos, playWhenReady = true, warmTries = 10, automatic = true, cause = "source")
    }

    private fun playbackSourceKey(source: JSONObject?): String =
        str(source, "id").ifBlank { str(source, "label") }

    /** The best untried copy that is lighter than the one we are on, or null. */
    private fun lowerAlternative(): JSONObject? {
        val current = answer?.optJSONObject("picked") ?: return null
        val currentScore = qualityScore(str(current, "label"))
        if (currentScore <= 0) return null
        var best: JSONObject? = null
        var bestScore = -1
        for (i in 0 until alternatives.length()) {
            val alt = alternatives.optJSONObject(i) ?: continue
            val label = str(alt, "label")
            if (!usableAlternative(alt)) continue
            val score = qualityScore(label)
            if (score > 0 && score < currentScore && score > bestScore) {
                best = alt
                bestScore = score
            }
        }
        return best
    }

    /**
     * The warmest untried sibling for a cold seek: a copy that already put a picture up this session
     * (its engine and cushion are known hot), then a file host that needs no swarm handshake before its
     * first byte, then a counted live swarm. Ties prefer the sharper picture. Null when the shelf holds
     * nothing warmer — the guard then lets the cold copy keep the seek instead of guessing.
     */
    private fun warmerSeekAlternative(currentKey: String): JSONObject? {
        var best: JSONObject? = null
        var bestScore = 0
        var bestQuality = -1
        for (i in 0 until alternatives.length()) {
            val cand = alternatives.optJSONObject(i) ?: continue
            if (!usableAlternative(cand)) continue
            val key = playbackSourceKey(cand)
            if (key.isBlank() || key == currentKey || tried.contains(key)) continue
            var score = 0
            if (seekWarmPlayed.contains(key)) score += 3
            val url = str(cand, "url")
            if (url.isNotBlank() && !url.startsWith("magnet:")) score += 2
            if (cand.optInt("peers", -1) > 0) score += 1
            if (score <= 0) continue
            val quality = qualityScore(str(cand, "label"))
            if (score > bestScore || (score == bestScore && quality > bestQuality)) {
                best = cand
                bestScore = score
                bestQuality = quality
            }
        }
        return best
    }

    private fun preferLowerSource(source: JSONObject?, spec: PlaySpec, pos: Long): Boolean {
        if (source == null) return false
        val picked = JSONObject()
            .put("id", str(source, "id"))
            .put("label", str(source, "label"))
            .put("provider", str(source, "provider"))
        quietOrCenter("Trying a lighter copy…")
        askSwitch(bodyFor(spec, pos, picked, tried.toMutableSet()), pos,
            playWhenReady = true, warmTries = 8, automatic = true, cause = "source")
        return true
    }

    private fun qualityScore(label: String): Int {
        val l = label.lowercase()
        return when {
            l.contains("2160") || l.contains("4k") -> 4
            l.contains("1080") -> 3
            l.contains("720") -> 2
            l.contains("480") -> 1
            else -> 0
        }
    }

    private fun askSwitch(
        body: JSONObject,
        positionMs: Long,
        playWhenReady: Boolean,
        warmTries: Int,
        automatic: Boolean,
        quiet: Boolean = false,
        cause: String = "source",
        pressAt: Long = System.currentTimeMillis(),
    ) {
        val gen = ++requestGen
        pictureAskedAt = pressAt
        pictureAskedCause = cause
        if (automatic) body.put("reprobe", false)
        api.switchSource(body) { reply, status, transport ->
            if (gen != requestGen || isFinishing || isDestroyed) return@switchSource
            val url = str(reply, "url")
            // Same mode branch as the first press: a hand-off on the second ask runs the engine here rather
            // than being read as a malformed address and reported as "that copy would not open".
            if (status in 200..299 && TorrentHandoff.MODE.equals(str(reply, "mode"), ignoreCase = true)) {
                takeClientTorrent(reply!!, positionMs, gen)
                return@switchSource
            }
            // Same rule as the first press: only a reply that says it is warming is worth another
            // ask. A terminal no-source answer must not masquerade as progress. The same negative
            // countdown keeps an honestly warming copy alive past the caller's budget, so a failover
            // never ends on the "still being prepared" card while the hub is still working.
            val cooldown = hubCooldownMs(reply)
            val warming = warmingAnswer(reply, status) || cooldown > 0L
            if ((url.isBlank() || !isPlayable(url)) && warming && warmTries != 0 && warmTries > -WARM_EXTENDED_TRIES &&
                !(automatic && cooldown == 0L && canRotate(reply?.optJSONArray("alternatives") ?: alternatives) &&
                    System.currentTimeMillis() - pressAt >= 6_000L)) {
                warmingPending = true
                val wait = maxOf(
                    (reply?.optLong("retryAfterMs", 1500L) ?: 1500L).coerceIn(500L, 4000L),
                    cooldown,
                )
                handler.postDelayed({
                    if (gen == requestGen && !isFinishing) {
                        askSwitch(body, positionMs, playWhenReady, nextWarmTries(warmTries), automatic, quiet, cause = cause, pressAt = pressAt)
                    }
                }, wait)
                return@switchSource
            }
            warmingPending = false
            if (status !in 200..299 || url.isBlank() || !isPlayable(url)) {
                hideCenter()
                if (automatic) {
                    val preparing = str(reply, "error").contains("prepar", ignoreCase = true) || warming
                    if (preparing && cooldown == 0L && failOverToAlternative(reply, positionMs)) return@switchSource
                    if (preparing) {
                        showError(
                            "The hub is still preparing this copy. Give it a moment, then try again.",
                            title = "This copy is still being prepared",
                            tag = "WARMING UP",
                        )
                    } else if (failOverToAlternative(reply, positionMs)) {
                        return@switchSource
                    } else {
                        showError(
                            explainFailure(
                                reply,
                                transport ?: "No other copy of this title would open",
                            ),
                            title = noSourceHeading(reply),
                            reply = reply,
                        )
                    }
                } else if (quiet && pendingSeekTarget >= 0) {
                    pendingSourceKey = ""
                    player?.pause()
                    showError("This copy could not open at the selected time. Choose Use Auto to try another copy.", "Unable to seek on this copy")
                } else {
                    val staying = currentSourceLabel.ifBlank { "the current copy" }
                    val why = humaniseError(str(reply, "error"))
                        .ifBlank { transport ?: "that copy would not open" }
                    pendingSourceKey = ""
                    sourceFailureNote = "That copy did not open — still playing $staying"
                    setStatus(why + " · still playing " + staying, "warn")
                    player?.playWhenReady = playWhenReady
                }
                return@switchSource
            }
            sameCopyRetries = 0
            recoveryScheduled = false
            val picked = reply!!.optJSONObject("picked")
            val pickedKey = picked?.let { sourceKey(it) }.orEmpty()
            val wantedKey = pendingSourceKey
            pendingSourceKey = ""
            val keepClock = (cause == "quality" || (automatic && cause == "source")) && pictureLive()
            val resumeAt = if (keepClock) playhead() else positionMs
            start(reply, resumeAt, if (keepClock) player?.playWhenReady ?: playWhenReady else playWhenReady)
            if (automatic) {
                // "Auto" means the hub owns the copy again; no manual checkmark should sit on the
                // row it happened to choose this time.
                chosenSourceKey = ""
                strictSource = false
                sourceFailureNote = ""
            } else {
                // The checkmark belongs to the copy that is actually running. A hub substitution (or a
                // stale pick that resolved to another copy) must move it, not leave Quality lying.
                if (pickedKey.isNotBlank()) chosenSourceKey = pickedKey
                strictSource = wantedKey.isNotBlank() && pickedKey == wantedKey
                if (quiet) {
                    // The same copy re-opened at a new film time, not a source change.
                } else if (wantedKey.isNotBlank() && pickedKey.isNotBlank() && wantedKey != pickedKey) {
                    // A substitution is not the choice the viewer made. Uncheck the manual copy and
                    // keep the reason visible in Quality instead of a six-second status they missed.
                    chosenSourceKey = ""
                    sourceFailureNote = "The copy you picked did not start — playing " +
                        currentSourceLabel.ifBlank { "another copy" }
                    setStatus("That copy didn't start — playing " + currentSourceLabel.ifBlank { "another copy" }, "warn")
                } else {
                    sourceFailureNote = ""
                    setStatus("Switched to ${currentSourceLabel.ifBlank { "another copy" }}")
                }
            }
        }
    }

    private fun sourceAdvice(): String {
        val alts = alternatives.length()
        return if (alts > 0) "The hub listed $alts other copies; pick one in Quality."
        else "The hub listed no other copy."
    }

    // =========================================================================================
    // view construction
    // =========================================================================================

    private fun buildViews() {
        root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }

        // The picture is a TextureView, and that is declared in XML because media3 1.4.1 reads surface_type
        // only at inflate time (no runtime setter). Measured on this set: with the default SurfaceView the
        // avc decoder ran, the player reported a 1280x720 picture, and the panel stayed pure black — which
        // is exactly what a ScenixTube clip looked like in this screen while its audio played fine. The same
        // fix was already carried by the tube page's own player (p31); this is the same layout, so the two
        // screens cannot disagree about how a picture reaches a Realtek panel again.
        val inflater = android.view.LayoutInflater.from(this)
        playerView = (inflater.inflate(R.layout.scenix_tube_player_view, root, false) as PlayerView).apply {
            useController = false
            controllerAutoShow = false
            // PlayerView is a focusable FrameLayout. With the controller off it draws nothing when it
            // takes focus, so the D-pad would land on an invisible target and every chip looked dead.
            isFocusable = false
            isFocusableInTouchMode = false
            descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            setShutterBackgroundColor(Color.BLACK)
            setShowBuffering(PlayerView.SHOW_BUFFERING_NEVER)
            player = this@PlayerActivity.player
        }
        root.addView(playerView, match())

        overlay = FrameLayout(this)
        root.addView(overlay, match())

        buildTopBar()
        buildBottomBar()
        buildCenter()
        applySubtitleStyle()

        overlay.visibility = View.INVISIBLE
        // The intro prompt is the one control that lives outside the chrome: it must stay visible while
        // the film is playing with the transport hidden.
        val skip = chip("Skip intro", compact = true) { skipIntro() }
        skip.visibility = View.GONE
        root.addView(skip, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.END
            rightMargin = theme.gutter
            bottomMargin = theme.px(122f)
        })
        skipChip = skip
        if (!liveIntent() && !previewMode) buildPreloader()
    }

    private fun liveIntent(): Boolean {
        val t = intent?.getStringExtra(EXTRA_TYPE).orEmpty()
        return t == "channel" || t == "live"
    }

    /**
     * The cinema preloader: the title's own artwork behind, its logo (or the name set as a mark) in
     * the middle, and a thin line filling while the hub prepares a copy. The film's first frame
     * replaces it; nothing about it pretends the picture is already here.
     */
    private fun buildPreloader() {
        val poster = intent?.getStringExtra(EXTRA_BACKDROP).orEmpty()
            .ifBlank { intent?.getStringExtra(EXTRA_POSTER).orEmpty() }
            .ifBlank { intent?.getStringExtra(EXTRA_LOGO).orEmpty() }
        val logo = intent?.getStringExtra(EXTRA_LOGO).orEmpty()

        val sheet = FrameLayout(this).apply { setBackgroundColor(Color.BLACK); alpha = 0f }
        val art = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            alpha = 0.62f
        }
        BrowseImages.load(art, poster, targetWidthPx = 1600)
        sheet.addView(art, match())
        val scrim = View(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(Color.argb(0x66, 0, 0, 0), Color.argb(0xD9, 0, 0, 0), Color.BLACK),
            )
        }
        sheet.addView(scrim, match())

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
        }
        val mark = ImageView(this).apply {
            scaleType = ImageView.ScaleType.FIT_CENTER
            visibility = if (logo.isBlank()) View.GONE else View.INVISIBLE
        }
        if (logo.isNotBlank()) {
            BrowseImages.load(mark, logo, targetWidthPx = 960) { ok ->
                mark.visibility = if (ok) View.VISIBLE else View.GONE
                if (!ok) markOf(column)?.visibility = View.VISIBLE
            }
        }
        column.addView(mark, LinearLayout.LayoutParams(theme.px(820f), theme.px(250f)))
        val typed = Views.text(app, "h1", 58f, Color.WHITE, displayTitle.uppercase(),
            bold = true, gravity = Gravity.CENTER, maxLines = 2)
        typed.letterSpacing = 0.04f
        typed.visibility = if (logo.isBlank()) View.VISIBLE else View.GONE
        typed.tag = "preload-mark"
        column.addView(typed, LinearLayout.LayoutParams(
            theme.px(980f), ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = if (logo.isBlank()) theme.px(10f) else theme.px(4f) })

        val line = PreloadLine(this)
        column.addView(line, LinearLayout.LayoutParams(
            theme.px(360f), theme.px(4f)
        ).apply { topMargin = theme.px(26f) })
        val status = Views.text(app, "meta", 16f, Color.argb(0xA6, 255, 255, 255),
            "Preparing your copy", maxLines = 1)
        preloadStatus = status
        column.addView(status,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(12f) })

        sheet.addView(column, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.CENTER })
        preloadOverlay = sheet
        preloadLine = line
        preloadShownAt = SystemClock.uptimeMillis()
        preloadBufferMarkMs = bufferedMs()
        root.addView(sheet, match())
        sheet.animate().alpha(1f).setDuration(220L).start()

        preloadFill = ValueAnimator.ofFloat(0f, 0.9f).apply {
            duration = 14_000L
            interpolator = DecelerateInterpolator()
            addUpdateListener { line.progress = it.animatedValue as Float }
            start()
        }
        // A cold 1080p ladder can hold the preloader far past a viewer's patience. In the automatic
        // path, ask the hub for a lighter copy once; a hand-picked copy is never swapped, so only
        // the automatic path takes this exit.
        preloadFallback = Runnable {
            if (!preloading() || errorShowing || preloadDismissing) return@Runnable
            if (pendingSourceKey.isNotBlank() || chosenSourceKey.isNotBlank()) return@Runnable
            // The hub said "preparing, ask again" — the retry chain is the one steering now. A second
            // walk racing it would split a television's P2P engine between two copies at once.
            if (warmingPending || recoveryScheduled || answer == null || bufferingSince != 0L) return@Runnable
            // Late is not dead: a peer-to-peer copy whose buffer is growing needs patience, not a
            // switch. Failing over a copy that WAS filling starves the download mid-probe and the
            // viewer watches a 1.3 MB buffer get thrown away (measured on a cold 1080p, 8th Nov).
            if (bufferedMs() > preloadBufferMarkMs + 1_500L) return@Runnable
            preloadStatus?.text = "Still preparing — trying a lighter copy…"
            failoverToNext(preferLower = true)
            handler.postDelayed({
                // The preloader belongs to the attempt that started it. If the switch below already
                // answered with a card, the card is what the viewer reads — the spinner's line must
                // not sit under it saying "still preparing" forever. Measured on a 2026 title with
                // dead sources: the card and the preloader shared the screen for the rest of the reel.
                if (!preloading()) return@postDelayed
                finishPreloader()
                if (!errorShowing && !warmingPending && bufferedMs() <= preloadBufferMarkMs + 1_500L) {
                    showError(
                        "This copy is taking too long to start. Try again or pick another copy.",
                        "This copy is taking too long",
                        tag = "STALLED",
                    )
                }
            }, 22_000L)
        }.also { handler.postDelayed(it, 12_000L) }
    }

    /** The typed title mark inside the preloader's column, if the logo request failed. */
    private fun markOf(column: LinearLayout): View? {
        for (i in 0 until column.childCount) {
            val v = column.getChildAt(i)
            if (v.tag == "preload-mark") return v
        }
        return null
    }

    private fun preloading(): Boolean = preloadOverlay != null

    private fun finishPreloader() {
        val sheet = preloadOverlay ?: return
        preloadFallback?.let { handler.removeCallbacks(it) }
        preloadFallback = null
        if (preloadDismissing) return
        // A warm copy answers in a few hundred milliseconds. A preloader that flashes is worse than
        // no preloader, so keep it on screen long enough to read the title mark, then leave.
        val shownFor = SystemClock.uptimeMillis() - preloadShownAt
        val wait = (900L - shownFor).coerceAtLeast(0L)
        if (wait > 0L) {
            preloadDismissing = true
            handler.postDelayed({
                preloadDismissing = false
                if (preloadOverlay === sheet) finishPreloader()
            }, wait)
            return
        }
        preloadDismissing = true
        preloadFill?.cancel()
        preloadFill = null
        val line = preloadLine
        if (line != null) {
            ValueAnimator.ofFloat(line.progress, 1f).apply {
                duration = 260L
                addUpdateListener { line.progress = it.animatedValue as Float }
                start()
            }
        }
        sheet.animate().alpha(0f).setStartDelay(170L).setDuration(360L).withEndAction {
            if (sheet.parent === root) root.removeView(sheet)
            preloadOverlay = null
            preloadLine = null
            preloadStatus = null
            preloadDismissing = false
        }.start()
    }

    /**
     * The component catalogue's player entry: the real chrome, painted with a sample title and a
     * sample playhead. No hub call, no decoder, no ticker — so what the Studio captures is exactly
     * the bar a viewer gets, not a second drawing of it.
     */
    private fun showChromePreview() {
        val state = intent?.getStringExtra(EXTRA_PREVIEW_STATE).orEmpty().ifBlank { "default" }
        live = state == "live" || state == "live-error"
        // A live channel is the title in this story, not the film the sample borrowed its chrome from.
        displayTitle = if (live) "&TV"
            else intent?.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "The Last of Us" }
        durationMs = 3_180_000L
        finishPreloader()
        overlay.visibility = View.VISIBLE
        titleView.text = displayTitle
        ratingBadge.text = "TV-MA"
        ratingBadge.visibility = if (live) View.GONE else View.VISIBLE
        metaView.text = if (live) "Now: Music Countdown · 24 min left" else "S01E04 · Please Hold to My Hand"
        liveBadge.visibility = if (live) View.VISIBLE else View.GONE
        qualityBadge.text = "1080p · 12 peers"
        qualityBadge.visibility = if (live) View.GONE else View.VISIBLE
        seekLine.fraction = 0.38f
        seekLine.buffered = 0.61f
        seekLine.invalidate()
        elapsed.text = clock(1_208_000L)
        remaining.text = " / " + clock(durationMs)
        playButton.playing = true
        paintTransport(ready = true)
        skipChip?.visibility = View.GONE
        revealChrome()
        cancelHide()
        // The app's chrome opens with the ring on Play; the catalogue should show the same.
        focusSoon(playButton)
        // The failure card quotes the hub's own verdicts, the copy it failed on and, on a channel, the
        // number and name. A plate that shows none of those describes a card the app no longer draws.
        if (state == "error" || state == "live-error") {
            errorReply = JSONObject()
                .put("tried", JSONArray()
                    .put(if (live) "1080p stream: HTTP 403" else "1080p · 1.4 GB: no play target from framextv")
                    .put(if (live) "576p stream: timeout" else "720p · 890 MB: HTTP 503 warming"))
                .put("picked", JSONObject()
                    .put("label", if (live) "576p stream" else "1080p · 1.4 GB"))
            if (live) {
                spec = PlaySpec("norm:and_tv", "channel", 0, 0, "&TV")
                liveChannels = listOf(Item.from(JSONObject()
                    .put("identity", "norm:and_tv")
                    .put("title", "&TV")
                    .put("type", "channel")
                    .put("live", JSONObject().put("number", 12).put("health", "dead"))))
            }
        }
        if (state == "error") {
            showError("No source in this hub carries this title.")
        } else if (state == "live-error") {
            markChannelDead()   // the card's footnote promises it, so the plate has to mean it
            showError("This channel is off the air. Try another channel.")
        }
    }

    private fun buildTopBar() {
        // The cinema chrome has no header. The title, running quality and time belong to the bottom
        // bar, where the remote's eye already is; only a transient status pill floats at the top.
        statusView = Views.text(app, "meta", 18f, Color.WHITE, "", maxLines = 2,
            gravity = Gravity.CENTER)
        statusView.setPadding(theme.px(22f), theme.px(10f), theme.px(22f), theme.px(10f))
        statusView.maxWidth = theme.px(1280f)
        statusView.background = Views.rounded(Color.argb(0xD9, 0, 0, 0), theme.px(999f))
        statusView.visibility = View.GONE
        overlay.addView(statusView, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            topMargin = theme.px(34f)
        })
    }

    /**
     * The chrome's transport, mounted from the one component.
     *
     * The activity supplies what each control currently says and what pressing it does; the bar, the
     * timeline, the chip row's focus contract and the in-place sheets belong to [TubeTransport]. The row
     * below is declared once, in the order the eye reads it — the same list is the remote's route.
     *
     * The mounted order comes from [TransportRows]: a ScenixTube clip mounts its tube-only chips
     * (Next clip, Save), household media keeps exactly the chips it had. The 10-control vocabulary lives
     * in the component (play, previous, −10, +10, next, speed, quality, subtitles, audio, save); a surface
     * mounts the subset it can drive, which is why household never shows Save and the tube row never
     * shows Episodes.
     */
    private fun buildBottomBar() {
        // One line of identity above the timeline: title, a live badge, the episode/meta note and
        // the resolution that is actually on screen. The running-quality pill is Scenix-specific;
        // everything else is the standard cinema layout the remote expects.
        val titleRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        titleView = Views.text(app, "h3", 34f, Color.WHITE, displayTitle, bold = true, maxLines = 1)
        liveBadge = Views.text(app, "badge", 16f, Color.WHITE, "LIVE", bold = true, gravity = Gravity.CENTER)
        liveBadge.setPadding(theme.px(10f), theme.px(3f), theme.px(10f), theme.px(3f))
        liveBadge.background = Views.rounded(theme.color("live", "#E50914"), theme.radius("badge", 4f))
        liveBadge.visibility = View.GONE
        qualityBadge = Views.text(app, "badge", 16f, Color.WHITE, "", bold = true, gravity = Gravity.CENTER)
        qualityBadge.setPadding(theme.px(12f), theme.px(4f), theme.px(12f), theme.px(4f))
        qualityBadge.background = Views.rounded(Color.argb(0x4D, 255, 255, 255), theme.px(999f))
        qualityBadge.visibility = View.GONE
        ratingBadge = Views.text(app, "badge", 15f, playerInk, "", bold = true, gravity = Gravity.CENTER)
        ratingBadge.setPadding(theme.px(10f), theme.px(3f), theme.px(10f), theme.px(3f))
        ratingBadge.background = Views.rounded(
            Color.TRANSPARENT, theme.px(4f), theme.px(1f), Color.argb(0x99, 255, 255, 255)
        )
        ratingBadge.visibility = View.GONE
        metaView = Views.text(app, "sub", 19f, Color.argb(0xB9, 255, 255, 255), "", maxLines = 1)
        titleRow.addView(titleView, wrap())
        titleRow.addView(liveBadge, wrap().withStart(theme.px(12f)))
        titleRow.addView(ratingBadge, wrap().withStart(theme.px(12f)))
        titleRow.addView(metaView, LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
        ).apply { marginStart = theme.px(14f) })
        titleRow.addView(qualityBadge, wrap().withStart(theme.px(14f)))

        transport = TubeTransport(this, overlay, object : TubeTransport.Host {
            override fun onSeekPressed() = togglePlay()
            override fun onHint(text: String?) = showControlHint(text)
            // The up-next strip below the row is the surface's; the transport only asks before it walks.
            override fun onBelow(): Boolean = enterTubeNextRail()
            override fun onDismiss() = hideChrome(explicit = true)
            override fun onSheetOpened(kind: SheetKind) = cancelHide()
            override fun onSheetClosed(kind: SheetKind?) = armHide()
        })
        transport.mount(titleRow, transportRow())
        seekLine.setOnTouchListener { view, event ->
            val duration = player?.let(::fullDuration) ?: 0L
            if (live || duration <= 0L || view.width == 0) return@setOnTouchListener false
            when (event.actionMasked) {
                android.view.MotionEvent.ACTION_DOWN, android.view.MotionEvent.ACTION_MOVE,
                android.view.MotionEvent.ACTION_UP -> {
                    val ratio = (event.x / view.width).coerceIn(0f, 1f)
                    seekToFilm((ratio * duration).toLong(), event.actionMasked == android.view.MotionEvent.ACTION_UP)
                    true
                }
                android.view.MotionEvent.ACTION_CANCEL -> { seekToFilm(playhead()); true }
                else -> false
            }
        }
        overlay.addView(transport.view, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.BOTTOM })
        // The Save bookmark starts on whatever the household's shelf already says about this clip.
        transport.chip("tube-save")?.marked =
            tubeVideoId.isNotBlank() && TubeLibrary.isSaved(applicationContext, profileId, tubeVideoId)
    }

    /** The chips this surface can drive, keyed by the component's vocabulary. */
    private fun chipSpecs(): Map<Control, TubeTransport.ChipSpec> {
        val specs = LinkedHashMap<Control, TubeTransport.ChipSpec>()
        specs[Control.PLAY] = TubeTransport.ChipSpec(
            "play", Control.PLAY, TubeGlyph.PLAY, "Play",
        ) { togglePlay() }
        specs[Control.BACK_10] = TubeTransport.ChipSpec(
            "rewind", Control.BACK_10, TubeGlyph.REWIND, "Back ${seekBackMs / 1000} seconds", seconds = 10,
        ) { seekBy(-seekBackMs) }
        specs[Control.SUBTITLES] = TubeTransport.ChipSpec(
            "subs", Control.SUBTITLES, TubeGlyph.SUBS, "Subtitles",
        ) { transport.chip("subs")?.let { openMenu(SheetKind.SUBTITLES, it) } }
        specs[Control.AUDIO] = TubeTransport.ChipSpec(
            "audio", Control.AUDIO, TubeGlyph.AUDIO, "Audio",
        ) { transport.chip("audio")?.let { openMenu(SheetKind.AUDIO, it) } }
        specs[Control.SPEED] = TubeTransport.ChipSpec(
            "speed", Control.SPEED, TubeGlyph.SPEED, "Speed",
        ) { transport.chip("speed")?.let { openMenu(SheetKind.SPEED, it) } }
        specs[Control.QUALITY] = TubeTransport.ChipSpec(
            "quality", Control.QUALITY, TubeGlyph.QUALITY, "Quality",
        ) { transport.chip("quality")?.let { openMenu(SheetKind.QUALITY, it) } }
        specs[Control.PICTURE_SIZE] = TubeTransport.ChipSpec(
            "aspect", Control.PICTURE_SIZE, TubeGlyph.EXPAND, "Picture size",
        ) { cycleAspect() }
        // The ScenixTube-only half of the transport: what comes after this clip, and whether it is on the
        // household's own shelf. The description of Next is deliberately about the CLIP, not the episode
        // the same glyph names on a series, because on this screen there is no episode list to move through.
        if (tubeVideoId.isNotBlank()) {
            specs[Control.NEXT] = TubeTransport.ChipSpec(
                "tube-next", Control.NEXT, TubeGlyph.NEXT, "Next clip",
            ) { tubeNextPress() }
            specs[Control.SAVE] = TubeTransport.ChipSpec(
                "tube-save", Control.SAVE, TubeGlyph.BOOKMARK, "Save to Watch later",
            ) { tubeSavePress() }
        } else {
            specs[Control.NEXT] = TubeTransport.ChipSpec(
                "next", Control.NEXT, TubeGlyph.NEXT, "Next episode", visible = false,
            ) { playNext() }
        }
        if (intent?.getStringExtra(EXTRA_TYPE).orEmpty() == "series") {
            specs[Control.EPISODES] = TubeTransport.ChipSpec(
                "episodes", Control.EPISODES, TubeGlyph.EPISODES, "Episodes",
            ) { transport.chip("episodes")?.let { openMenu(SheetKind.EPISODES, it) } }
        }
        return specs
    }

    /**
     * The visual row: the declared control order, with the same group breaks the approved chrome has.
     * A divider sits before Subtitles, before Next, and after the tube-only pair (never between the chips
     * and the clock on household media, exactly as before).
     */
    private fun transportRow(): List<TubeTransport.RowEntry> {
        val controls = if (tubeVideoId.isNotBlank()) TransportRows.tube else TransportRows.household
        val specs = chipSpecs()
        val row = ArrayList<TubeTransport.RowEntry>()
        for ((index, control) in controls.withIndex()) {
            val spec = specs[control] ?: continue
            if (control in TransportRows.householdDividers) {
                row += TubeTransport.RowEntry.divider(theme.px(14f))
            }
            val start = when (control) {
                Control.PLAY -> theme.px(2f)
                Control.BACK_10 -> theme.px(6f)
                Control.SUBTITLES, Control.NEXT -> theme.px(10f)
                else -> if (index == 0) theme.px(2f) else theme.px(4f)
            }
            row += TubeTransport.RowEntry.chip(spec, start)
            if (control == Control.SAVE) row += TubeTransport.RowEntry.divider(theme.px(14f))
        }
        return row
    }

    private fun buildCenter() {
        centerBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            visibility = View.GONE
        }
        centerSpinner = Views.spinner(app, playerInk, theme.px(5f))
        centerBox.addView(centerSpinner, LinearLayout.LayoutParams(theme.px(56f), theme.px(56f)))
        centerText = Views.text(app, "sub", 24f, playerInk, "", gravity = Gravity.CENTER, maxLines = 2)
        centerText.setPadding(theme.px(20f), theme.px(14f), theme.px(20f), 0)
        // A wrap_content column measured before the first message took its width from the spinner
        // (56 px) and clipped every status to one letter. Give the line a real column.
        centerBox.addView(centerText, LinearLayout.LayoutParams(
            theme.px(760f), ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        overlay.addView(centerBox, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.CENTER })
    }

    /** The transport's chip by id. A missing chip is a mount bug, never a runtime state to tolerate. */
    private fun chip(id: String): TubeGlyphView =
        transport.chip(id) ?: error("the transport has no '$id' chip")

    /** One quiet line above the transport naming the focused control; null keeps it hidden. */
    private fun showControlHint(text: String?) {
        if (!::controlHint.isInitialized) return
        controlHint.text = text.orEmpty()
        controlHint.visibility = if (text.isNullOrBlank()) View.GONE else View.VISIBLE
    }

    private fun chip(
        label: String,
        compact: Boolean = false,
        selected: Boolean = false,
        arrow: ((Int) -> Boolean)? = null,
        action: () -> Unit,
    ): TextView {
        val b = Views.text(
            app, "li", if (compact) 20f else 22f,
            if (selected) playerGold else playerInk,
            label, bold = true,
            gravity = Gravity.CENTER,
        )
        b.setPadding(
            theme.px(if (compact) 18f else 22f), theme.px(10f),
            theme.px(if (compact) 18f else 22f), theme.px(10f),
        )
        b.background = Views.rounded(
            if (selected) Color.argb(0x26, 255, 255, 255) else Color.argb(0x1A, 255, 255, 255),
            theme.radius("button", 6f),
        )
        Focus.attach(
            b, b, app, theme.radius("button", 6f), scale = false, elevate = false,
            onClick = action, arrow = arrow,
        )
        return b
    }

    private fun match() = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
    )

    private fun wrap() = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
    )

    private fun LinearLayout.LayoutParams.withStart(px: Int): LinearLayout.LayoutParams {
        marginStart = px
        return this
    }

    // =========================================================================================
    // menus
    // =========================================================================================

    private fun openMenu(kind: SheetKind, anchor: View) {
        // A failure card owns the screen until the viewer answers it. Opening a menu behind — or on
        // top of — that card leaves two panels stacked, which is what the last screenshot showed.
        if (errorShowing) return
        if (panelKind == kind) {
            closeMenu()
            return
        }
        if (kind == SheetKind.SUBTITLES) {
            buildSubtitleSheet(keepFocus = false)
            return
        }
        transport.openSheet(sheetSpec(kind, anchor))
    }

    /**
     * Repaint the open sheet from current state — an answer arrived, a season changed, a caption style
     * was cycled. The frame and the focus trap are the component's; the rows are rebuilt here.
     */
    private fun rebuildMenu(kind: SheetKind, keepFocus: Boolean = true) {
        if (kind == SheetKind.SUBTITLES) {
            if (panelKind == SheetKind.SUBTITLES) {
                buildSubtitleSheet(keepFocus)
            } else {
                transport.chip("subs")?.let { openMenu(SheetKind.SUBTITLES, it) }
            }
            return
        }
        if (panelKind != kind) {
            transport.chip(sheetChipId(kind))?.let { openMenu(kind, it) }
            return
        }
        transport.refreshSheet(keepFocus)
    }

    /** Which chip owns a sheet's way back, so a rebuild opened from anywhere lands on the same control. */
    private fun sheetChipId(kind: SheetKind): String = when (kind) {
        SheetKind.AUDIO -> "audio"
        SheetKind.SUBTITLES -> "subs"
        SheetKind.SPEED -> "speed"
        SheetKind.QUALITY -> "quality"
        SheetKind.EPISODES -> "episodes"
    }

    private fun sheetHeading(kind: SheetKind): String = when (kind) {
        SheetKind.AUDIO -> "Audio"
        SheetKind.SUBTITLES -> "Subtitles"
        SheetKind.SPEED -> "Speed"
        SheetKind.QUALITY -> "Quality" + qualityWord(currentSourceLabel).let { if (it.isBlank()) "" else " · $it" }
        SheetKind.EPISODES -> "Episodes"
    }

    private fun sheetWidthDp(kind: SheetKind): Float = when (kind) {
        SheetKind.AUDIO -> 760f
        SheetKind.SPEED -> 440f
        SheetKind.QUALITY -> 820f
        SheetKind.EPISODES -> 900f
        else -> 620f
    }

    /** The content of one sheet, as the component's frame needs it: heading, size, default row, rows. */
    private fun sheetSpec(kind: SheetKind, anchor: View): TubeTransport.SheetSpec =
        TubeTransport.SheetSpec(
            kind = kind,
            anchor = anchor,
            title = { sheetHeading(kind) },
            widthPx = theme.px(sheetWidthDp(kind)),
            scrollHeightPx = theme.px(if (kind == SheetKind.EPISODES) 620f else 560f),
            selectedRow = { selectedRowIndex(kind) },
            preferred = { _ ->
                // A season switch rebuilds the sheet; keep the ring on the episode the viewer was on.
                pendingEpisodeFocus?.let { key ->
                    pendingEpisodeFocus = null
                    nearestEpisodeRow(key)
                }
            },
            build = { rows ->
                when (kind) {
                    SheetKind.AUDIO -> audioRows(rows)
                    SheetKind.SPEED -> speedRows(rows)
                    SheetKind.QUALITY -> qualityRows(rows)
                    SheetKind.EPISODES -> episodesRows(rows)
                    SheetKind.SUBTITLES -> subtitleRows(rows)
                }
            },
        )

    private fun sourceKey(o: JSONObject): String =
        str(o, "label").ifBlank { str(o, "id") }.ifBlank { str(o, "provider") }

    /** Keep the best description of a copy the title has offered, without duplicating its label. */
    private fun rememberSource(o: JSONObject?) {
        if (o == null) return
        val key = sourceKey(o)
        if (key.isBlank()) return
        sourceCatalog[key] = JSONObject(o.toString())
    }

    /**
     * Add every option the hub offered. A "track" row belongs to the copy on screen, so it is rebuilt
     * from each answer and never carried over: the same `a:1` in the next copy may be another
     * language. Donor ("mix") rows describe the TITLE, so those are merged by language and survive a
     * quality switch. Within a language the copy's own tracks come first; a donor row for that same
     * language is dropped because replacing a track with itself is not a choice.
     */
    private fun mergeAudioOptions(fresh: JSONArray) {
        val tracks = LinkedHashMap<String, JSONObject>()
        for (i in 0 until fresh.length()) {
            val o = fresh.optJSONObject(i) ?: continue
            if (str(o, "kind") == "track") {
                val id = str(o, "id")
                if (id.isBlank()) continue
                val had = tracks[id]
                if (had == null || audioOptionScore(o) > audioOptionScore(had)) tracks[id] = o
                continue
            }
            val key = str(o, "language").lowercase()
            if (key.isBlank()) continue
            val had = audioCatalog[key]
            if (had == null || audioOptionScore(o) > audioOptionScore(had)) audioCatalog[key] = o
        }
        val trackLangs = tracks.values.map { str(it, "language").lowercase() }.toSet()
        val out = ArrayList<JSONObject>(tracks.size + audioCatalog.size)
        out.addAll(tracks.values)
        for ((lang, o) in audioCatalog) if (lang !in trackLangs) out.add(o)
        audioOptions = JSONArray(out)
    }

    /** A real track in the picture beats a claimed language; a confirmed donor beats a filename. */
    private fun audioOptionScore(o: JSONObject): Int =
        (if (str(o, "kind") == "track") 4 else 0) +
            (if (o.optBoolean("confirmed")) 2 else 0) +
            (if (str(o, "source").isNotBlank()) 1 else 0)


    /** The language Auto resolves to right now, for the Auto row's note. Blank when nothing chosen. */
    private fun autoLanguageNote(): String {
        val id = selectedAudioId ?: return ""
        for (i in 0 until audioTracks.length()) {
            val t = audioTracks.optJSONObject(i) ?: continue
            if (str(t, "id") != id) continue
            val name = if (str(t, "kind") == "audio-mix") langName(str(t, "language"))
                else trackWords(t)
            return if (name.isBlank()) "" else " · now $name"
        }
        return ""
    }

    private fun audioRows(parent: LinearLayout) {
        if (tubeVideoId.isNotBlank()) {
            val actual = actualTracks(C.TRACK_TYPE_AUDIO, "a")
            when (actual.size) {
                0 -> parent.addView(noteRow("Audio tracks will appear when the video loads."))
                1 -> parent.addView(menuRow(actual[0].label.ifBlank { "Original audio" }, "", true) {
                    closeMenu()
                })
                else -> actual.forEach { track ->
                    parent.addView(menuRow(track.label, "", track.selected) { chooseAudio(track.id) })
                }
            }
            return
        }
        if (audioOptions.length() > 0) {
            // "Default" told the viewer nothing. When the hub has replaced the picture's audio, the
            // way back is the explicit "Original audio" row below; otherwise Auto is the honest name
            // for "let the hub pick the best track for this profile's languages".
            val mixActive = mixHint != null && !mixDisabled
            if (!mixActive) parent.addView(menuRow(
                "Auto",
                // The Auto row is a route back to the hub's choice, not a second selected track. Name
                // the language it currently resolves to so the tick below is unambiguous.
                "best match for your languages" + autoLanguageNote(),
                false,
            ) { chooseAudio(null) })
            for (i in 0 until audioOptions.length()) {
                val o = audioOptions.optJSONObject(i) ?: continue
                val kind = str(o, "kind")
                val lang = str(o, "language")
                if (lang.isBlank()) continue
                val name = str(o, "languageName").ifBlank { langName(lang) }
                val source = str(o, "source")
                val mixed = kind == "mix"
                // A filename can claim a language before the Hub has read that donor's tracks.
                // Keep it selectable — the Hub checks it before it remuxes — but never make a
                // person think an unmeasured claim is already a playable, verified dub.
                val confirmed = o.optBoolean("confirmed")
                val selected = if (mixed) {
                    !mixDisabled && str(mixHint, "language").equals(lang, true)
                } else {
                    selectedAudioId != null && selectedAudioId == str(o, "id")
                }
                parent.addView(menuRow(
                    name,
                    if (mixed) AudioPreference.donorRowNote(
                        // The hub measured which level this donor sits at; where it did not say, the row
                        // says so rather than drawing a blank next to a label the viewer cannot place.
                        str(o, "source"), str(o, "band"), confirmed,
                    ) else audioTrackNote(o),
                    selected,
                ) {
                    if (mixed) reloadAudio(mix = true, language = lang, from = source)
                    else chooseAudio(str(o, "id"))
                })
            }
            addMixToggle(parent)
            return
        }
        if (audioTracks.length() == 0) {
            val actual = actualTracks(C.TRACK_TYPE_AUDIO, "a")
            parent.addView(menuRow(
                "Auto", "the copy's default track", !audioChosen,
            ) { chooseAudio(null) })
            for (t in actual) {
                parent.addView(menuRow(t.label, "", audioChosen && t.selected) { chooseAudio(t.id) })
            }
            if (actual.isEmpty()) parent.addView(noteRow("No audio list from this copy"))
            addMixToggle(parent)
            return
        }
        // Auto is a route, not a track: it names the language it resolves to, and the tick belongs
        // to that language's row. Ticking both made the menu claim two selections at once.
        parent.addView(menuRow(
            "Auto", "best match for your languages" + autoLanguageNote(), false,
        ) { chooseAudio(null) })
        for (i in 0 until audioTracks.length()) {
            val t = audioTracks.optJSONObject(i) ?: continue
            val id = str(t, "id")
            if (id.isBlank()) continue
            val mixed = str(t, "kind") == "audio-mix"
            // A mixed row is named by its language alone; its donor's label is the note, not a second
            // copy of the same words ("Hindi · Test Hindi audio · Hindi" truncated at 560 px).
            val label = if (mixed) langName(str(t, "language")) else trackWords(t)
            val note = if (mixed) AudioPreference.pairingNote(mixFacts(answer)) else ""
            parent.addView(menuRow(label, note, audioChosen && selectedAudioId == id) { chooseAudio(id) })
        }
        addMixToggle(parent)
    }

    /**
     * The hub may have replaced the picture's audio with the household's language. A viewer who wants
     * the original needs a way back, and a viewer who turned it off needs a way in again; both are the
     * same round-trip to /play with `audioMix` on or off at the current playhead.
     */
    /**
     * The borrowed-sound facts, taken only from what this answer reported. A hub that paired the sound
     * writes them on `quality.mixedFrom` — the band the donor came from, its label, and whether the
     * language was measured in the file or read off its name. A standalone backend answers with no quality
     * object at all, and an older hub carries only `audioMix`, so every field here can be absent and each
     * absence must say so in words: a blank reads as a broken panel, and a guess reads as the hub lying.
     */
    private fun mixFacts(answer: JSONObject?): AudioPreference.MixFacts {
        val q = answer?.optJSONObject("quality")
        val mixed = q?.optJSONObject("mixedFrom")
        val mix = answer?.optJSONObject("audioMix")
        // The level the viewer pinned and still has. `auto === false` with a named current is the hub's
        // contract for "this title is held at one level", asserted hub-side rather than assumed here.
        // Read through `str`, which answers a JSON null with blank: the standalone backend sends explicit
        // nulls rather than absent keys, and org.json turns an absent-safe optString on a null into the four
        // letters n-u-l-l, which would otherwise appear on screen as a copy called "null".
        val pinned = if (q != null && !q.optBoolean("auto", true)) str(q, "current") else ""
        val label = listOfNotNull(str(mixed, "label"), str(mix, "source"), str(mix, "provider"))
            .firstOrNull { it.isNotBlank() }.orEmpty()
        return AudioPreference.MixFacts(
            pinnedBand = pinned,
            donorBand = str(mixed, "band"),
            donorLabel = label,
            confirmed = (mixed ?: mix)?.optBoolean("confirmed", false) ?: false,
        )
    }

    private fun addMixToggle(parent: LinearLayout) {
        val mix = mixHint ?: return
        val name = str(mix, "languageName").ifBlank { langName(str(mix, "language")) }
        if (mixDisabled) {
            parent.addView(menuRow(
                "$name audio", AudioPreference.donorRowNote(str(mix, "source"), "", mix.optBoolean("confirmed")), false,
            ) { reloadAudio(mix = true) })
        } else {
            parent.addView(menuRow(
                "Original audio", "without the $name mix", false,
            ) { reloadAudio(mix = false) })
        }
    }

    private fun reloadAudio(mix: Boolean, language: String? = null, from: String? = null) {
        val spec = spec ?: return
        val pos = playhead()
        mixDisabled = !mix
        audioChosen = false
        selectedAudioId = null
        pendingAudio = null
        audioApplied = false
        // The language pressed becomes the viewer's ask for this title, so the copy this re-resolve lands
        // on is measured against it: if that copy cannot carry it, the answer says so instead of letting a
        // default pass for the choice, and a later Quality change still knows what was asked for.
        if (mix && !language.isNullOrBlank()) requestedAudioLang = AudioPreference.normalize(language)
        closeMenu()
        showCenter(
            if (mix) "Loading " + (language?.let { langName(it) } ?: "mixed") + " audio…"
            else "Loading the original audio…",
            true,
        )
        // Keep the copy the viewer is already watching: a language change must not re-open the whole
        // title and land on a different provider's file. The hub mixes the requested language into
        // that same picture; `from` names the donor copy when the menu already knows it.
        val picked = answer?.optJSONObject("picked")
        val source = picked?.let {
            JSONObject()
                .put("id", str(it, "id"))
                .put("label", str(it, "label"))
                .put("provider", str(it, "provider"))
        }
        val extra = JSONObject()
        if (mix) {
            val body = JSONObject().put("language", language ?: "")
            if (!from.isNullOrBlank()) body.put("source", from)
            // A menu choice is a request, not a guess: even when the picture's filename claims the
            // language, mix the donor the viewer picked. An unmeasured claim is not proof enough.
            if (!language.isNullOrBlank()) body.put("force", true)
            extra.put("audioMix", body)
            // Ask for that same language as the selected track when the picture already carries it;
            // otherwise the hub would keep its profile-first track after doing the mix.
            if (!language.isNullOrBlank()) extra.put("audio", language)
            // The picture is already running on this copy; do not make the viewer wait for the hub's
            // read-ahead cushion to re-open a source it is already reading. The remux starts at the
            // playhead; the player's own buffer covers the first seconds.
            extra.put("fast", true)
        } else {
            extra.put("audioMix", JSONObject().put("enabled", false))
        }
        Log.i(TAG, "AUDIO MIX lang=" + (language ?: "-") + " donor=" + (from ?: "-") +
            " keepPicture=" + (source != null) + " re-resolve=true announced=true pos=" + pos)
        resolvePlay(spec, pos, WARM_TRIES, source, extra, cause = "audio")
    }

    // ---- subtitle sheet: languages · files · style ----------------------------------------

    /** One selectable subtitle file, whichever source it came from. */
    private data class SubChoice(
        val id: String,
        val label: String,
        val note: String,
        val lang: String,
    )

    /** Every subtitle this copy can show, in a shape the three-column sheet can draw. */
    private fun subChoices(): List<SubChoice> {
        val out = ArrayList<SubChoice>()
        val seen = HashSet<String>()
        for (i in 0 until embeddedSubs.length()) {
            val t = embeddedSubs.optJSONObject(i) ?: continue
            val id = str(t, "id").ifBlank { "s:" + (i + 1) }
            if (!seen.add(id)) continue
            val lang = str(t, "language").ifBlank { str(t, "lang") }.ifBlank { "und" }
            out.add(SubChoice(id, trackWords(t), "in this copy", lang))
        }
        for (i in 0 until hubSubs.length()) {
            val h = hubSubs.optJSONObject(i) ?: continue
            val id = "hub:$i"
            if (!seen.add(id)) continue
            val lang = str(h, "lang").ifBlank { str(h, "language") }.ifBlank { "und" }
            var base = str(h, "label").ifBlank { str(h, "name") }.ifBlank { langName(lang) }
                .replace(Regex("\\.(srt|vtt|ass|ssa|sub)$", RegexOption.IGNORE_CASE), "")
            if (base.length <= 3 && base.equals(lang, true)) base = langName(lang)
            val addon = str(h, "addon")
            val format = str(h, "format").uppercase()
            val note = listOf(addon, format).filter { it.isNotBlank() }.joinToString(" · ")
                .ifBlank { "subtitle file" }
            out.add(SubChoice(id, base, note, lang))
        }
        if (out.isEmpty()) {
            for (t in actualTracks(C.TRACK_TYPE_TEXT, "s")) {
                if (!seen.add(t.id)) continue
                val lang = t.label.substringBefore(" · ").ifBlank { "und" }
                out.add(SubChoice(t.id, t.label, "in this copy", lang))
            }
        }
        return out
    }

    private fun selectedSubLang(choices: List<SubChoice>): String =
        choices.firstOrNull { it.id == selectedSubId }?.lang.orEmpty()

    /**
     * The subtitle sheet is the transport's only three-column panel, so its content is laid out here and
     * handed to the component's frame: the styled box, the placement, the motion, the generic trap and
     * the restore-to-anchor are the component's; the language/file/option columns are this screen's.
     */
    private fun buildSubtitleSheet(keepFocus: Boolean) {
        if (timelineOffsetMs > 0L) {
            // A resume ladder's media timeline starts at the resume point; an external subtitle is
            // timed from the film's beginning. Offering files here would show every line early.
            transport.openSheetFrame(
                kind = SheetKind.SUBTITLES,
                anchor = transport.chip("subs") ?: seekLine,
                widthPx = theme.px(620f),
                keepFocus = keepFocus,
                elevated = false,
                selectedRow = { 0 },
                build = { box ->
                    box.addView(Views.text(app, "panelTitle", 30f, playerInk, "Subtitles", bold = true),
                        LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                        ).apply { bottomMargin = theme.px(12f) })
                    box.addView(noteRow("Subtitles are off on a resumed ladder"))
                    box.addView(menuRow("Back", "", true) { closeMenu() })
                },
            )
            return
        }
        val choices = subChoices()
        // Which languages to show first is the household's ordered list, not a table of favourites written
        // into the menu: the same list that picked their audio picks what they read, and a language nobody
        // in this house asked for sits behind it in name order rather than in second place by decree.
        val textOrder = askSubOrder()
        val langs = choices.map { it.lang }.distinct().sortedWith(
            compareBy({ lang -> textOrder.indexOfFirst { AudioPreference.matches(it, lang) }.let { r -> if (r < 0) textOrder.size else r } },
                { langName(it) })
        )
        if (subLangFilter.isBlank() || langs.none { it == subLangFilter }) {
            subLangFilter = selectedSubLang(choices).ifBlank { langs.firstOrNull().orEmpty() }
        }
        val files = choices.filter { it.lang == subLangFilter }

        val langRows = ArrayList<View>()
        val fileRows = ArrayList<View>()
        val optRows = ArrayList<View>()
        var selectedLangRow: View? = null
        var selectedFileRow: View? = null

        transport.openSheetFrame(
            kind = SheetKind.SUBTITLES,
            anchor = transport.chip("subs") ?: seekLine,
            widthPx = theme.px(1240f),
            keepFocus = keepFocus,
            // The ring lands in the file column: "Off", or the subtitle already playing.
            preferred = { _ -> selectedFileRow ?: langRows.firstOrNull() },
            afterTrap = {
                val langAnchor = selectedLangRow ?: langRows.firstOrNull()
                val fileAnchor = selectedFileRow ?: fileRows.firstOrNull()
                val optAnchor = optRows.firstOrNull()
                for (r in langRows) r.nextFocusRightId = (fileAnchor ?: r).id
                for (r in fileRows) {
                    r.nextFocusLeftId = (langAnchor ?: r).id
                    r.nextFocusRightId = (optAnchor ?: r).id
                }
                for (r in optRows) r.nextFocusLeftId = (fileAnchor ?: r).id
                // Each column traps its own ends so DOWN cannot fall out of the sheet.
                for (col in listOf(langRows, fileRows, optRows)) {
                    if (col.isEmpty()) continue
                    col.first().nextFocusUpId = col.first().id
                    col.last().nextFocusDownId = col.last().id
                }
            },
            build = { box ->
                // A refresh (a track list arriving, a language chosen) re-runs this builder; start the three
                // columns empty so the trap and the anchors below only ever point at THIS sheet's rows.
                langRows.clear()
                fileRows.clear()
                optRows.clear()
                selectedLangRow = null
                selectedFileRow = null
                box.addView(Views.text(app, "panelTitle", 30f, playerInk, "Subtitles", bold = true),
                    LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                    ).apply { bottomMargin = theme.px(16f) })
                // Where the list came from, said once, and what an EMPTY list means said rather than left to
                // two "no files" notes: a keyless answer genuinely carries no track for many videos, and a
                // viewer is owed that fact instead of a panel that looks broken.
                if (tubeVideoId.isNotBlank()) {
                    box.addView(noteRow(when {
                        !tubeCaptionsReady -> "Asking ScenixTube for this clip's subtitle tracks…"
                        tubeCaptions.isEmpty() ->
                            "ScenixTube gave this clip no subtitle tracks — keyless answers carry none for many videos"
                        else -> "From ScenixTube · ${tubeCaptions.size} track(s)" +
                            if (tubeCaptions.any { it.autoGenerated }) ", some auto-generated by YouTube" else ""
                    }))
                }

                val columns = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.TOP
                }
                val (langCol, langRowsBox) = subtitleColumn("Language", theme.px(270f), null)
                val (fileCol, fileRowsBox) = subtitleColumn("Subtitle", 0, 1f)
                val (optCol, optRowsBox) = subtitleColumn("Options", theme.px(330f), null)
                columns.addView(langCol)
                columns.addView(fileCol, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    .apply { marginStart = theme.px(26f) })
                columns.addView(optCol, LinearLayout.LayoutParams(theme.px(330f), ViewGroup.LayoutParams.WRAP_CONTENT)
                    .apply { marginStart = theme.px(26f) })
                box.addView(columns)

                for (lang in langs) {
                    val count = choices.count { it.lang == lang }
                    val row = menuRow(
                        langName(lang),
                        if (count == 1) "1 file" else "$count files",
                        lang == subLangFilter,
                    ) {
                        subLangFilter = lang
                        rebuildMenu(SheetKind.SUBTITLES, keepFocus = false)
                    }
                    langRows.add(row)
                    if (lang == subLangFilter) selectedLangRow = row
                    langRowsBox.addView(row)
                }
                if (langs.isEmpty()) langRowsBox.addView(noteRow("No subtitle languages"))

                val off = menuRow("Off", "no subtitles", selectedSubId == null) {
                    chooseSub(null, keepOpen = true)
                }
                fileRows.add(off)
                if (selectedSubId == null) selectedFileRow = off
                fileRowsBox.addView(off)
                val perLang = HashMap<String, Int>()
                for (f in files) {
                    val n = (perLang[f.lang] ?: 0) + 1
                    perLang[f.lang] = n
                    val repeats = files.count { it.lang == f.lang } > 1
                    val label = if (repeats) "${f.label} $n" else f.label
                    val row = menuRow(label, f.note, selectedSubId == f.id) {
                        chooseSub(f.id, keepOpen = true)
                    }
                    fileRows.add(row)
                    if (selectedSubId == f.id) selectedFileRow = row
                    fileRowsBox.addView(row)
                }
                if (files.isEmpty()) fileRowsBox.addView(noteRow("No files in this language"))

                optRows.add(styleRow("Text size", captionSizeName()) {
                    app.prefs.setCaptionSize((app.prefs.captionSize() + 1) % 3)
                    applySubtitleStyle()
                    captionSizeName()
                })
                optRows.add(styleRow("Colour", captionColourName()) {
                    app.prefs.setCaptionColour(if (app.prefs.captionColour() == "yellow") "white" else "yellow")
                    applySubtitleStyle()
                    captionColourName()
                })
                optRows.add(styleRow("Background", captionBackgroundName()) {
                    app.prefs.setCaptionBackground(
                        when (app.prefs.captionBackground()) {
                            "dim" -> "black"
                            "black" -> "none"
                            else -> "dim"
                        }
                    )
                    applySubtitleStyle()
                    captionBackgroundName()
                })
                optRows.add(styleRow("Vertical offset", captionOffsetName()) {
                    app.prefs.setCaptionOffset((app.prefs.captionOffset() + 1) % 3)
                    applySubtitleStyle()
                    captionOffsetName()
                })
                for (r in optRows) optRowsBox.addView(r)
                optRowsBox.addView(noteRow("Saved on this TV"))
            },
        )
    }

    private fun subtitleColumn(
        header: String,
        width: Int,
        weight: Float?,
    ): Pair<LinearLayout, LinearLayout> {
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val head = Views.text(app, "meta", 15f, playerInk3, header.uppercase(), bold = true, maxLines = 1)
        head.letterSpacing = 0.08f
        col.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { bottomMargin = theme.px(8f) })
        val content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val scroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            isFocusable = false
            isFocusableInTouchMode = false
            clipToPadding = false
        }
        scroll.addView(content)
        col.addView(scroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(470f)
        ))
        if (weight != null) {
            col.layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, weight)
        } else if (width > 0) {
            col.layoutParams = LinearLayout.LayoutParams(width, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        return col to content
    }

    private fun subtitleRows(parent: LinearLayout) {
        if (timelineOffsetMs > 0L) {
            parent.addView(noteRow("Subtitles are off on a resumed ladder"))
            return
        }
        // A television's captions need to be readable from the couch, and a bright wall may need
        // yellow rather than white. These three rows apply immediately and persist on this device.
        parent.addView(noteRow("Caption style"))
        parent.addView(styleRow("Text size", captionSizeName()) {
            app.prefs.setCaptionSize((app.prefs.captionSize() + 1) % 3)
            applySubtitleStyle()
            captionSizeName()
        })
        parent.addView(styleRow("Colour", captionColourName()) {
            app.prefs.setCaptionColour(if (app.prefs.captionColour() == "yellow") "white" else "yellow")
            applySubtitleStyle()
            captionColourName()
        })
        parent.addView(styleRow("Background", captionBackgroundName()) {
            app.prefs.setCaptionBackground(
                when (app.prefs.captionBackground()) {
                    "dim" -> "black"
                    "black" -> "none"
                    else -> "dim"
                }
            )
            applySubtitleStyle()
            captionBackgroundName()
        })
        parent.addView(noteRow("Tracks"))
        if (embeddedSubs.length() == 0 && hubSubs.length() == 0) {
            val actual = actualTracks(C.TRACK_TYPE_TEXT, "s")
            parent.addView(menuRow(
                "Off", "", selectedSubId == null && actual.none { it.selected },
            ) { chooseSub(null) })
            for (t in actual) {
                parent.addView(menuRow(t.label, "in this copy", t.selected) { chooseSub(t.id) })
            }
            if (actual.isEmpty()) parent.addView(noteRow("No subtitles for this copy"))
            return
        }
        parent.addView(menuRow("Off", "", selectedSubId == null) { chooseSub(null) })
        for (i in 0 until embeddedSubs.length()) {
            val t = embeddedSubs.optJSONObject(i) ?: continue
            val id = str(t, "id")
            if (id.isBlank()) continue
            parent.addView(menuRow(trackWords(t), "in this copy", selectedSubId == id) { chooseSub(id) })
        }
        // Six files in one language are six identical rows unless the list numbers them.
        val totals = HashMap<String, Int>()
        for (i in 0 until hubSubs.length()) {
            val s = hubSubs.optJSONObject(i) ?: continue
            val lang = str(s, "lang").ifBlank { str(s, "language") }
            totals[lang] = (totals[lang] ?: 0) + 1
        }
        val seen = HashMap<String, Int>()
        for (i in 0 until hubSubs.length()) {
            val s = hubSubs.optJSONObject(i) ?: continue
            val id = "hub:$i"
            val lang = str(s, "lang").ifBlank { str(s, "language") }
            val nth = (seen[lang] ?: 0) + 1
            seen[lang] = nth
            val base = str(s, "label").ifBlank { str(s, "name") }.ifBlank { langName(lang) }
            val label = if ((totals[lang] ?: 0) > 1) "$base $nth" else base
            parent.addView(menuRow(label, "subtitle file", selectedSubId == id) { chooseSub(id) })
        }
    }

    /**
     * A row whose right-hand value cycles on OK. The row keeps focus while its value changes, so a
     * viewer can tune size, colour and background without reopening the sheet.
     */
    private fun styleRow(label: String, initial: String, cycle: () -> String): LinearLayout {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(16f), 0, theme.px(16f), 0)
            isFocusable = true
            isClickable = true
        }
        val name = Views.text(app, "panelRow", 23f, playerInk, "   $label", maxLines = 1)
        val value = Views.text(app, "panelNote", 18f, playerInk3, initial, maxLines = 1,
            gravity = Gravity.END)
        row.addView(name, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(value)
        row.setOnClickListener {
            value.text = cycle()
            value.announceForAccessibility(value.text)
        }
        Focus.attach(row, null, app, theme.radius("listItem", 6f),
            scale = false, elevate = false,
            onFocus = { f ->
                row.background = Views.rounded(
                    if (f) Color.argb(0x30, 255, 255, 255) else Color.TRANSPARENT,
                    theme.radius("listItem", 6f),
                )
            })
        row.layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(68f)
        ).apply { topMargin = theme.space("panelRowGap", 10f) }
        transport.registerRow(row)
        return row
    }

    private fun captionSizeName(): String = when (app.prefs.captionSize()) {
        0 -> "Small"
        2 -> "Large"
        else -> "Medium"
    }

    private fun captionColourName(): String =
        if (app.prefs.captionColour() == "yellow") "Yellow" else "White"

    private fun captionBackgroundName(): String = when (app.prefs.captionBackground()) {
        "black" -> "Black"
        "none" -> "None"
        else -> "Dim"
    }

    private fun captionOffsetName(): String = when (app.prefs.captionOffset()) {
        0 -> "Bottom"
        2 -> "High"
        else -> "Raised"
    }

    /** Apply the viewer's caption choice to the subtitle renderer, overriding author styling. */
    private fun applySubtitleStyle() {
        val view = playerView?.subtitleView ?: return
        val zoom = app.prefs.uiZoom().coerceIn(1f, 1.5f)
        val sizeSp = when (app.prefs.captionSize()) {
            0 -> 18f
            2 -> 30f
            else -> 24f
        } * zoom
        val fg = if (app.prefs.captionColour() == "yellow") Color.YELLOW else Color.WHITE
        val bg = when (app.prefs.captionBackground()) {
            "black" -> Color.BLACK
            "none" -> Color.TRANSPARENT
            else -> Color.argb(0xB3, 0, 0, 0)
        }
        view.setFixedTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
        view.setStyle(
            CaptionStyleCompat(
                fg, bg, Color.TRANSPARENT,
                CaptionStyleCompat.EDGE_TYPE_OUTLINE, Color.BLACK, Typeface.DEFAULT,
            )
        )
        // Force the device's size/colour over an author's ASS tags. Embedded styles otherwise win
        // and a "Large" choice visibly does nothing on exactly the files that need it most.
        view.setApplyEmbeddedStyles(false)
        view.setApplyEmbeddedFontSizes(false)
        // Media3 exposes the same vertical lift the reference player calls "Vertical offset".
        // With the chrome up, captions sit above the title/transport. With it down there is nothing
        // to clear, so they drop to the bottom safe area — a caption that stays mid-screen over a
        // clean picture reads as a rendering fault. Animate the fraction so the move is a slide.
        val target = if (chromeUp) when (app.prefs.captionOffset()) {
            0 -> 0.24f
            2 -> 0.34f
            else -> 0.29f
        } else 0.06f
        if (kotlin.math.abs(target - captionFraction) > 0.001f) {
            val from = captionFraction
            android.animation.ValueAnimator.ofFloat(from, target).apply {
                duration = 180L
                addUpdateListener {
                    view.setBottomPaddingFraction(it.animatedValue as Float)
                }
                start()
            }
            captionFraction = target
        } else {
            view.setBottomPaddingFraction(target)
        }
    }

    private data class ActualTrack(val id: String, val label: String, val selected: Boolean)

    /**
     * A standalone hub answers `/app/v1/play` without track metadata because the file itself is the
     * catalogue. When the answer lists nothing, the container's own groups still make a working menu.
     */
    private fun actualTracks(type: Int, prefix: String): List<ActualTrack> {
        val groups = player?.currentTracks?.groups?.filter { it.type == type } ?: return emptyList()
        val out = ArrayList<ActualTrack>()
        for ((i, g) in groups.withIndex()) {
            if (g.length == 0) continue
            val f = g.getTrackFormat(0)
            val head = f.label ?: langName(f.language ?: "")
            val codec = codecName(f.codecs ?: f.sampleMimeType ?: "")
            out.add(
                ActualTrack(
                    id = "$prefix:${i + 1}",
                    label = listOf(head, codec).filter { it.isNotBlank() }.joinToString(" · "),
                    selected = g.isTrackSelected(0),
                )
            )
        }
        return out
    }

    private fun speedRows(parent: LinearLayout) {
        if (live) {
            parent.addView(noteRow("Live TV plays at 1×"))
            return
        }
        for (v in SPEEDS) {
            parent.addView(menuRow(formatSpeed(v), "", kotlin.math.abs(speed - v) < 0.01f) {
                setSpeed(v)
            })
        }
    }

    private fun qualityRows(parent: LinearLayout) {
        // A ScenixTube clip has no hub ladder and no "other copies": its honest list is the plug-in's rungs,
        // each already labelled with what the free byte allowance says about it (see [qualityChoices]).
        if (tubeVideoId.isNotBlank()) {
            tubeQualityRows(parent)
            return
        }
        // A real ladder is one copy with several rungs. Choosing a rung must not ask the hub for
        // another copy: that is how a "quality" change lands on a different cut. When the answer is
        // a ladder, the top rows are its own rungs and the copy list moves below a heading.
        val rungs = ladderRungsDetailed()
        val currentKey = answer?.optJSONObject("picked")?.let { sourceKey(it) }.orEmpty()
        if (sourceFailureNote.isNotBlank()) parent.addView(noteRow(sourceFailureNote))
        val others = sourceCatalog.values.toList()
        val automatic = !strictSource
        if (rungs.isNotEmpty()) {
            val current = if (forcedRungHeight > 0) forcedRungHeight else selectedVideoHeight()
            parent.addView(menuRow("Auto", "follow the link", automatic && forcedRungHeight == 0) {
                if (strictSource) switchTo(null) else chooseRung(0)
            })
            val topHeight = rungs.first().height
            for (rung in rungs) {
                val h = rung.height
                parent.addView(menuRow("${h}p", withPeerCount(if (h == topHeight) "top rung" else "lighter", rung.seeders), h == current && forcedRungHeight > 0) {
                    chooseRung(h)
                })
            }
            if (others.isNotEmpty()) parent.addView(noteRow("Other copies"))
        } else {
            parent.addView(menuRow("Auto", "best copy the hub can feed", automatic) {
                if (automatic) closeMenu() else switchTo(null)
            })
        }
        val ranked = others.map { it to deadHint(it) }
            .sortedByDescending { (_, hint) -> hint.isBlank() }
        for ((src, hint) in ranked) {
            val key = sourceKey(src)
            val picked = strictSource && forcedRungHeight == 0 && key.isNotBlank() && key == chosenSourceKey
            val unsupported = src.optBoolean("unsupported", false)
            // "· playing" on a copy and "576p" in the corner used to read as a contradiction. They are
            // two true things — the copy in play, and the rung that copy's ladder is showing at this
            // second — so the row now says both, and the sheet agrees with the corner.
            val running = runningQuality()
            val playNote = when {
                key != currentKey -> ""
                running.isNotBlank() && running != "Auto" &&
                    !running.equals(qualityWord(sourceWords(src)), ignoreCase = true) ->
                    " · playing · $running on screen right now"
                else -> " · playing"
            }
            val note = (if (hint.isNotBlank()) "$hint · " else "") +
                (if (unsupported) "not on this TV · " else "") + sourceNote(src) + playNote
            parent.addView(menuRow(sourceWords(src), withPeerCount(note, peerCount(src)), picked, enabled = !unsupported) {
                if (key == currentKey && strictSource) closeMenu() else switchTo(src)
            })
        }
        if (others.isEmpty() && rungs.isEmpty()) {
            parent.addView(noteRow("The hub listed no other copies"))
        }
    }

    /**
     * Why a listed copy is probably dead, in the row's own words, or "" when nothing says so.
     * Three hints, all the hub's or this screen's own: a copy this screen already failed on (the
     * same "stalled here before" mark the web player puts on its rows), a verdict the hub wrote on
     * the row, and a swarm that states zero sharers. A count that is merely missing stays unknown;
     * unknown is never rendered as a zero.
     */
    private fun deadHint(src: JSONObject): String {
        val id = str(src, "id")
        val label = str(src, "label")
        val key = sourceKey(src)
        if ((id.isNotBlank() && tried.contains(id)) ||
            (label.isNotBlank() && tried.contains(label)) ||
            (key.isNotBlank() && tried.contains(key))
        ) return "did not open here"
        if (str(src, "status").equals("down", true)) return "the hub marked this copy down"
        if (src.has("seeders") && src.optLong("seeders", -1L) == 0L) return "0 seeders · nobody sharing"
        if (src.has("peers") && src.optLong("peers", -1L) == 0L) return "0 peers right now"
        return ""
    }

    /**
     * The peer count an option states, or null when it states none. The field is additive and read
     * defensively: an older answer lacks it, some carry a JSON null, and a negative count is not a
     * statement. Unknown stays unknown and is never rendered as a zero — the same rule [deadHint]
     * states for swarms.
     */
    private fun peerCount(option: JSONObject?): Int? {
        if (option == null || !option.has("seeders") || option.isNull("seeders")) return null
        val count = when (val value = option.opt("seeders")) {
            is Number -> value.toInt()
            is String -> value.trim().toIntOrNull()
            else -> null
        }
        return count?.takeIf { it >= 0 }
    }

    /**
     * [base] with a coloured peer-count fragment appended inside the same row text: the healthy tone
     * at or above [PEER_GREEN_MIN], the warn tone below it, the bad tone at a stated zero. A null
     * count appends nothing, so an older answer renders exactly the row it always rendered.
     */
    private fun withPeerCount(base: String, seeders: Int?): CharSequence {
        if (seeders == null) return base
        val tone = when {
            seeders >= PEER_GREEN_MIN -> theme.statusGood
            seeders >= 1 -> theme.statusWarn
            else -> theme.statusBad
        }
        val fragment = SpannableStringBuilder("${seeders} ${if (seeders == 1) "seed" else "seeds"}")
        fragment.setSpan(ForegroundColorSpan(tone), 0, fragment.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        if (base.isBlank()) return fragment
        return StringBuilder(base).append(" · ").append(fragment)
    }

    /** One rung of the hub's ladder: its height in pixels, and the peer count the rung states, if any. */
    private class LadderRung(val height: Int, val seeders: Int?)

    /**
     * The rungs the hub says this ladder has, highest first. Older answers carry each variant as a
     * bare "1080p" string; a newer answer may carry an object with the height text and a stated
     * seeders count. Both shapes parse here, and a rung that states no count keeps a null seeders.
     */
    private fun ladderRungsDetailed(): List<LadderRung> {
        val adaptive = answer?.optJSONObject("ladder") ?: answer?.optJSONObject("adaptive")
        val arr = adaptive?.optJSONArray("variants") ?: return emptyList()
        val out = ArrayList<LadderRung>(arr.length())
        for (i in 0 until arr.length()) {
            val element = arr.opt(i)
            val obj = element as? JSONObject
            var text = ""
            if (obj != null) {
                for (field in listOf("band", "label", "quality", "resolution", "url")) {
                    text = str(obj, field)
                    if (text.isNotBlank()) break
                }
            } else text = element as? String ?: continue
            val m = Regex("(\\d{3,4})").find(text) ?: continue
            val h = m.groupValues[1].toIntOrNull() ?: continue
            if (h > 0 && out.none { it.height == h }) out.add(LadderRung(h, peerCount(obj)))
        }
        return out.sortedByDescending { it.height }
    }

    /**
     * Pin one rung of the current ladder, or return to adaptive selection with [height] zero. The
     * ladder stays the same copy and the same timeline, so this cannot show a different film.
     */
    private fun chooseRung(height: Int) {
        val p = player ?: return
        if (height <= 0) {
            forcedRungHeight = 0
            startRungPending = false
            startRungLocked = false
            p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
                .clearOverridesOfType(C.TRACK_TYPE_VIDEO)
                .build()
        } else {
            var group: Tracks.Group? = null
            var index = -1
            for (g in p.currentTracks.groups) {
                if (g.type != C.TRACK_TYPE_VIDEO) continue
                for (i in 0 until g.length) {
                    if (!g.isTrackSupported(i)) continue
                    if (g.getTrackFormat(i).height == height) {
                        group = g
                        index = i
                        break
                    }
                }
                if (group != null) break
            }
            if (group == null || index < 0) {
                showCenter("This copy has no ${height}p rung", false)
                return
            }
            forcedRungHeight = height
            startRungPending = false
            startRungLocked = false
            p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
                .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, listOf(index)))
                .build()
        }
        sourceFailureNote = ""
        paintChips()
        closeMenu()
    }

    /** Height of the video track the player is showing, or zero before the first tracks arrive. */
    private fun selectedVideoHeight(): Int {
        val p = player ?: return 0
        for (g in p.currentTracks.groups) {
            if (g.type != C.TRACK_TYPE_VIDEO) continue
            for (i in 0 until g.length) {
                if (g.isTrackSelected(i)) return g.getTrackFormat(i).height
            }
        }
        return 0
    }

    /** The season currently visible in the Episodes menu, as a plain list of episode objects. */
    private fun episodesForSeason(): List<JSONObject> {
        val eps = episodesList ?: return emptyList()
        val out = ArrayList<JSONObject>()
        for (i in 0 until eps.length()) {
            val ep = eps.optJSONObject(i) ?: continue
            if (ep.optInt("season", 1) == epSeason) out.add(ep)
        }
        return out
    }

    /** Sorted, distinct seasons available to the player-side Episodes sheet. */
    private fun episodeSeasons(): List<Int> {
        val eps = episodesList ?: return emptyList()
        val seasons = ArrayList<Int>()
        for (i in 0 until eps.length()) {
            val season = eps.optJSONObject(i)?.optInt("season", 1) ?: continue
            if (season !in seasons) seasons.add(season)
        }
        seasons.sort()
        return seasons
    }

    /** Find the episode row currently carrying D-pad focus, even if a child later becomes focusable. */
    private fun focusedEpisodeRow(): EpisodeRowKey? {
        var view: View? = currentFocus
        while (view != null) {
            (view.tag as? EpisodeRowKey)?.let { return it }
            view = view.parent as? View
        }
        return null
    }

    /**
     * Find the closest row in a freshly built season. A request for E10 in a shorter season lands
     * on its last real episode instead of falling back to a non-interactive header.
     */
    private fun nearestEpisodeRow(preferred: EpisodeRowKey): View? {
        var chosen: View? = null
        var closest = Int.MAX_VALUE
        for (row in panelRows) {
            val key = row.tag as? EpisodeRowKey ?: continue
            if (key.season != preferred.season) continue
            val distance = kotlin.math.abs(key.episode - preferred.episode)
            if (chosen == null || distance < closest) {
                chosen = row
                closest = distance
            }
        }
        return chosen
    }

    /** Rebuild the sheet for [season] and retain the viewer's episode position when possible. */
    private fun showEpisodeSeason(season: Int, preferredEpisode: Int? = focusedEpisodeRow()?.episode) {
        if (epSeason == season || panelKind != SheetKind.EPISODES) return
        pendingEpisodeFocus = EpisodeRowKey(
            season,
            preferredEpisode ?: spec?.episode?.takeIf { it > 0 } ?: 1,
        )
        epSeason = season
        rebuildMenu(SheetKind.EPISODES, keepFocus = false)
    }

    /**
     * LEFT/RIGHT belongs to the season rail while the episode list is open. Android's focus search
     * otherwise only sees the vertical rows below it, which made the rail look interactive but
     * impossible to use from a remote. Cycling also makes both ends of the rail useful on a TV.
     */
    private fun moveEpisodeSeason(delta: Int): Boolean {
        if (panelKind != SheetKind.EPISODES) return false
        val seasons = episodeSeasons()
        if (seasons.size < 2) return false
        val playingIndex = seasons.indexOf(spec?.season ?: 0)
        val currentIndex = seasons.indexOf(epSeason).takeIf { it >= 0 }
            ?: playingIndex.takeIf { it >= 0 }
            ?: 0
        val nextIndex = (currentIndex + delta + seasons.size) % seasons.size
        val preferred = focusedEpisodeRow()?.episode ?: spec?.episode?.takeIf { it > 0 }
        showEpisodeSeason(seasons[nextIndex], preferred)
        return true
    }

    /**
     * The episode jump list — Apple TV's core series affordance, drawn inside the player so a viewer
     * never has to leave playback to change episode. The list is read from the hub's meta record on
     * first open; while it arrives the panel says so instead of showing an empty box.
     */
    private fun episodesRows(parent: LinearLayout) {
        val s = spec ?: return
        val eps = episodesList
        if (eps == null) {
            parent.addView(noteRow("Reading the episode list…"))
            if (!episodesFetching) {
                episodesFetching = true
                api.meta(s.identity, profileId) { record, _ ->
                    episodesFetching = false
                    if (isFinishing) return@meta
                    val list = record?.optJSONArray("episodes")
                    if (list != null && list.length() > 0) episodesList = list
                    // A cold hub can time out on a big series record (eight seasons of Game of
                    // Thrones is a heavy read). Caching that miss as "no episodes" would strand the
                    // menu on an empty list forever — leave it unset so the next open asks again.
                    if (panelKind == SheetKind.EPISODES) rebuildMenu(SheetKind.EPISODES)
                }
            }
            return
        }
        val seasons = episodeSeasons()
        if (epSeason == 0)
            epSeason = if (seasons.contains(s.season)) s.season else seasons.firstOrNull() ?: 0
        if (seasons.size > 1) {
            val chips = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            for (se in seasons) {
                chips.addView(chip(
                    "Season $se",
                    compact = true,
                    selected = se == epSeason,
                    arrow = { code ->
                        when (code) {
                            KeyEvent.KEYCODE_DPAD_LEFT -> moveEpisodeSeason(-1)
                            KeyEvent.KEYCODE_DPAD_RIGHT -> moveEpisodeSeason(1)
                            else -> false
                        }
                    },
                ) {
                    showEpisodeSeason(se, spec?.episode?.takeIf { it > 0 })
                }, wrap().withStart(if (chips.childCount == 0) 0 else theme.px(8f)))
            }
            parent.addView(chips, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = theme.px(10f) })
        }
        var shown = 0
        for (i in 0 until eps.length()) {
            val ep = eps.optJSONObject(i) ?: continue
            if (ep.optInt("season", 1) != epSeason) continue
            if (shown >= 40) break
            shown++
            val se = ep.optInt("season", 1)
            val number = ep.optInt("episode", shown)
            val here = se == s.season && number == s.episode
            parent.addView(episodeRow(ep, number, here) {
                if (here) {
                    closeMenu()
                    return@episodeRow
                }
                closeMenu(restore = false)
                open(PlaySpec(s.identity, s.type, se, number, s.title), 0L)
            })
        }
        if (shown == 0) parent.addView(noteRow("The hub listed no episodes for this season"))
    }

    /**
     * One episode row of the Episodes menu: the episode's own still on the left, number and title
     * bold beside it, the synopsis in one quiet line below. A plain text row reads as a settings
     * option; the still makes it read as a list of things to watch, which is what it is.
     */
    private fun episodeRow(ep: JSONObject, number: Int, here: Boolean, action: () -> Unit): LinearLayout {
        val title = str(ep, "title")
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(10f), theme.px(9f), theme.px(14f), theme.px(9f))
            background = Views.rounded(
                if (here) Color.argb(0x26, 255, 255, 255) else Color.TRANSPARENT,
                theme.radius("listItem", 6f),
            )
            isFocusable = true
            isClickable = true
            tag = EpisodeRowKey(ep.optInt("season", 1), number)
            setOnClickListener { action() }
        }
        val radius = theme.radius("card", 6f).toFloat()
        val thumb = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(theme.surface2)
            clipToOutline = true
            outlineProvider = object : android.view.ViewOutlineProvider() {
                override fun getOutline(v: View, outline: android.graphics.Outline) {
                    outline.setRoundRect(0, 0, v.width, v.height, radius)
                }
            }
        }
        row.addView(thumb, LinearLayout.LayoutParams(theme.px(150f), theme.px(84f)))
        BrowseImages.load(thumb, str(ep, "thumb"), theme.px(150f))
        val copy = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.px(14f), 0, 0, 0)
        }
        copy.addView(Views.text(app, "panelRow", 22f,
            if (here) playerGold else playerInk,
            (if (here) "✓  " else "") + "E%02d".format(number) +
                if (title.isNotBlank()) " · $title" else "",
            bold = true, maxLines = 1))
        val synopsis = str(ep, "synopsis")
        if (synopsis.isNotBlank()) {
            copy.addView(Views.text(app, "panelNote", 17f, playerInk3, synopsis, maxLines = 1),
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = theme.px(5f) })
        }
        row.addView(copy, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        Focus.attach(
            row,
            row,
            app,
            theme.radius("listItem", 6f),
            // Round 5: a focused menu row must lift, not just ring. The pack's rowScale token
            // decides; packs that never set one keep the old static row.
            scale = theme.focusRowScale > 1f, scaleTo = theme.focusRowScale,
            control = theme.focusRowScale > 1f,
            elevate = false,
            // Activity-level routing handles the entire sheet, but keep the same rule on the
            // focused row as a boundary fallback for TV firmware that dispatches D-pad keys
            // straight to its focused child.
            arrow = { code ->
                when (code) {
                    KeyEvent.KEYCODE_DPAD_LEFT -> moveEpisodeSeason(-1)
                    KeyEvent.KEYCODE_DPAD_RIGHT -> moveEpisodeSeason(1)
                    else -> false
                }
            },
        )
        row.layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(106f)
        ).apply { topMargin = theme.space("panelRowGap", 10f) }
        transport.registerRow(row)
        return row
    }

    private fun selectedRowIndex(kind: SheetKind): Int = when (kind) {
        SheetKind.AUDIO -> when {
            selectedAudioId == null -> 0
            audioTracks.length() == 0 -> 1 + trackOrdinal(selectedAudioId)
            else -> 1 + indexOfTrack(audioTracks, selectedAudioId)
        }
        SheetKind.SUBTITLES -> when {
            selectedSubId == null -> 3
            embeddedSubs.length() == 0 && hubSubs.length() == 0 -> 3 + 1 + trackOrdinal(selectedSubId)
            else -> {
                val emb = indexOfTrack(embeddedSubs, selectedSubId)
                if (emb >= 0) 3 + 1 + emb
                else 3 + 1 + embeddedSubs.length() + subsIndex(selectedSubId)
            }
        }
        SheetKind.SPEED -> SPEEDS.indexOfFirst { kotlin.math.abs(speed - it) < 0.01f }.coerceAtLeast(0)
        SheetKind.QUALITY -> 0
        SheetKind.EPISODES -> {
            val s = spec
            val eps = episodesForSeason()
            if (s == null) 0 else eps.indexOfFirst {
                it.optInt("season", 1) == s.season && it.optInt("episode", 0) == s.episode
            }.coerceAtLeast(0)
        }
    }

    /** `s:2` / `a:3` → 1, the row's offset after the leading Default/Off row. */
    private fun trackOrdinal(id: String?): Int =
        ((id?.substringAfter(':')?.toIntOrNull() ?: 1) - 1).coerceAtLeast(0)

    private fun indexOfTrack(arr: JSONArray, id: String?): Int {
        val pos = positionOf(arr, id)
        return if (pos >= 0) pos else 0
    }

    /** -1 when the id is not in this list, so a positional miss can fall back to id matching. */
    private fun positionOf(arr: JSONArray?, id: String?): Int {
        if (arr == null || id == null) return -1
        for (i in 0 until arr.length()) if (str(arr.optJSONObject(i), "id") == id) return i
        return -1
    }

    private fun subsIndex(id: String?): Int {
        if (id == null || !id.startsWith("hub:")) return 0
        return id.removePrefix("hub:").toIntOrNull() ?: 0
    }

    private fun menuRow(
        label: String,
        value: CharSequence,
        selected: Boolean,
        enabled: Boolean = true,
        action: () -> Unit,
    ): LinearLayout {
        val radius = theme.radius("listItem", 6f)
        val base = if (selected) Color.argb(0x1C, 255, 255, 255) else Color.TRANSPARENT
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(16f), 0, theme.px(16f), 0)
            background = Views.rounded(base, radius)
            isFocusable = enabled
            isClickable = enabled
            alpha = if (enabled) 1f else 0.45f
            if (enabled) setOnClickListener { action() }
        }
        val tick = if (selected) "✓" else " "
        val l = Views.text(
            app, "panelRow", 23f, if (selected) playerAccent else playerInk,
            "$tick  $label", bold = selected, maxLines = 1,
        )
        row.addView(l, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        if (value.toString().isNotBlank()) {
            row.addView(Views.text(app, "panelNote", 18f, playerInk3, value, maxLines = 1, gravity = Gravity.END))
        }
        Focus.attach(row, null, app, radius, scale = false, elevate = false,
            onFocus = { f ->
                row.background = Views.rounded(
                    if (f) Color.argb(0x30, 255, 255, 255) else base, radius,
                )
            })
        val lp = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(68f)
        ).apply { topMargin = theme.space("panelRowGap", 10f) }
        row.layoutParams = lp
        transport.registerRow(row)
        return row
    }

    private fun noteRow(text: String): View {
        val v = Views.text(app, "panelNote", 18f, playerInk3, text, maxLines = 2)
        v.setPadding(theme.px(16f), theme.px(12f), theme.px(16f), theme.px(12f))
        return v
    }

    /** The sheet's frame, trap and restore-to-anchor belong to the transport component. */
    private fun closeMenu(restore: Boolean = true) = transport.closeSheet(restore)

    /** The transport is unfocusable while a sheet or a card owns the screen. */
    private fun markBarFocusable(on: Boolean) = transport.markFocusable(on)

    /** Fit / Fill / Zoom for a film whose aspect does not match the panel. */
    private fun cycleAspect() {
        val view = playerView ?: return
        val next = when (view.resizeMode) {
            AspectRatioFrameLayout.RESIZE_MODE_FIT -> AspectRatioFrameLayout.RESIZE_MODE_FILL
            AspectRatioFrameLayout.RESIZE_MODE_FILL -> AspectRatioFrameLayout.RESIZE_MODE_ZOOM
            else -> AspectRatioFrameLayout.RESIZE_MODE_FIT
        }
        view.resizeMode = next
        zoomSurface = next == AspectRatioFrameLayout.RESIZE_MODE_ZOOM
        setSurfaceScale(if (zoomSurface) 1.3f else 1f)
        val label = when (next) {
            AspectRatioFrameLayout.RESIZE_MODE_FILL -> "Fill"
            AspectRatioFrameLayout.RESIZE_MODE_ZOOM -> "Zoom"
            else -> "Fit"
        }
        setStatus("Picture size · $label")
    }

    /**
     * Zoom on a live feed. A 16:9 broadcast already fills a 16:9 panel, so the frame's own Zoom mode
     * changes nothing there and the control looked broken. The surface itself is scaled up and the
     * panel clips the edges, which is what a viewer pressing "Zoom" on a channel expects to see.
     */
    private fun setSurfaceScale(scale: Float) {
        playerView?.let { v ->
            v.videoSurfaceView?.scaleX = scale
            v.videoSurfaceView?.scaleY = scale
        }
    }

    private fun setSpeed(v: Float) {
        speed = v
        player?.setPlaybackSpeed(v)
        paintChips()
        closeMenu()
        setStatus("Speed ${formatSpeed(v)}")
    }

    private fun switchTo(src: JSONObject?, atMs: Long = -1L, quiet: Boolean = false) {
        val spec = spec ?: return
        val pos = if (atMs >= 0L) atMs
            else playhead()
        val playing = player?.playWhenReady ?: true
        pendingSourceKey = src?.let { sourceKey(it) } ?: ""
        closeMenu()
        val exclude = tried.toMutableSet()
        val source = src?.let {
            JSONObject()
                .put("id", str(it, "id"))
                .put("label", str(it, "label"))
                .put("provider", str(it, "provider"))
        }
        // A null source is the viewer asking the hub to choose again, not naming a copy.
        val manualPick = if (quiet) strictSource else src != null
        src?.let { exclude.remove(playbackSourceKey(it)) }
        if (!quiet) showCenter(if (manualPick) "Switching copy…" else "Letting the hub choose…", true)
        val body = bodyFor(spec, pos, source, exclude).put("reprobe", false)
        if (quiet && !isRemuxed() && (retriedLanding || player?.isCurrentMediaItemSeekable == false)) {
            body.put("container", "mp4").put("seekUnindexed", true)
        }
        askSwitch(
            body, pos,
            playWhenReady = playing, warmTries = 5, automatic = !manualPick, quiet = quiet,
            cause = if (quiet) "seek" else "quality",
        )
    }

    // =========================================================================================
    // playback controls
    // =========================================================================================

    private fun togglePlay() {
        val p = player ?: return
        if (p.playbackState == Player.STATE_ENDED) {
            seekToFilm(0)
            p.playWhenReady = true
            hideNextCard()
            hideUndo()
        } else if (p.isPlaying) {
            p.pause()
            saveProgress(force = true)
        } else {
            p.playWhenReady = true
        }
        updatePlayLabel()
        armHide()
    }

    // ---- in-app volume --------------------------------------------------------------------

    /**
     * A small card above the transport. The speaker pill opens it; LEFT/RIGHT is a 5% step, OK
     * mutes/unmutes, and Up/Back put the ring back on the pill. It is deliberately a player-level
     * trim, not a replacement for the television's hardware volume.
     */
    private fun openVolume() {
        if (errorShowing) return
        closeMenu(restore = false)
        if (volumePanel == null) buildVolumePanel()
        if (!controlsVisible()) revealChrome()
        volumeShowing = true
        cancelHide()
        volumePanel?.visibility = View.VISIBLE
        applyVolume()
        volumeSlider?.post { if (volumeShowing) volumeSlider?.requestFocus() }
    }

    private fun buildVolumePanel() {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.px(20f), theme.px(14f), theme.px(20f), theme.px(18f))
            background = Views.rounded(
                theme.color("panelScrim", "#E6000000"),
                theme.radius("panel", 10f),
                theme.px(1f),
                theme.color("line", "#262626"),
            )
            elevation = theme.px(12f).toFloat()
        }
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val icon = ImageView(this).apply {
            setImageResource(R.drawable.ic_player_volume)
            imageTintList = ColorStateList.valueOf(playerInk)
        }
        val value = Views.text(app, "li", 22f, playerInk, "100%", bold = true, maxLines = 1,
            gravity = Gravity.END)
        volumeIconView = icon
        volumeValue = value
        head.addView(icon, LinearLayout.LayoutParams(theme.px(26f), theme.px(26f)))
        head.addView(value, LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
        ).apply { marginStart = theme.px(12f) })
        box.addView(head, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))

        val slider = VolumeSlider(this)
        Focus.attach(
            slider, slider, app, theme.px(8f), scale = false, elevate = false,
            onClick = { toggleMute() },
            onFocus = { focused -> if (focused) showControlHint(volumeWords()) },
        )
        box.addView(slider, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, theme.px(48f)
        ).apply { topMargin = theme.px(8f) })

        volumePanel = box
        volumeSlider = slider
        overlay.addView(box, FrameLayout.LayoutParams(
            theme.px(340f), ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.END
            rightMargin = theme.gutter
            bottomMargin = (bottomBar.height + theme.px(14f)).coerceAtLeast(theme.px(200f))
        })
        box.visibility = View.GONE
    }

    private fun closeVolume(restoreFocus: Boolean = true) {
        if (!volumeShowing) return
        volumeShowing = false
        volumePanel?.visibility = View.GONE
        if (restoreFocus) {
            transport.chip("volume")?.let { pill -> pill.post { if (pill.isShown) pill.requestFocus() } }
        }
        armHide()
    }

    private fun adjustVolume(delta: Float) {
        if (muted) {
            muted = false
            if (volume <= 0.001f) volume = 0f
        }
        volume = Math.round((volume + delta).coerceIn(0f, 1f) * 100f) / 100f
        if (volume <= 0.001f) {
            volume = 0f
            muted = true
        } else {
            volumeBeforeMute = volume
        }
        applyVolume()
    }

    private fun toggleMute() {
        if (muted) {
            muted = false
            volume = if (volumeBeforeMute > 0.001f) volumeBeforeMute else volume
        } else {
            if (volume > 0.001f) volumeBeforeMute = volume
            muted = true
        }
        applyVolume()
    }

    /** Player volume is the only side effect; every visible state follows from the two fields. */
    private fun applyVolume() {
        player?.volume = if (muted || volume <= 0.001f) 0f else volume
        val words = volumeWords()
        val isMute = muted || volume <= 0.001f
        transport.chip("volume")?.let { pill ->
            pill.muted = isMute
            pill.contentDescription = words
        }
        volumeSlider?.apply {
            level = volume
            this.muted = isMute
            invalidate()
        }
        volumeValue?.text = if (isMute) "Muted" else "${Math.round(volume * 100f)}%"
        volumeIconView?.setImageResource(
            if (isMute) R.drawable.ic_player_mute else R.drawable.ic_player_volume
        )
        if (volumeShowing) showControlHint(words)
    }

    private fun volumeWords(): String =
        if (muted || volume <= 0.001f) "Muted" else "Volume ${Math.round(volume * 100f)}%"

    /** Film position to display and save while a new seek is landing. */
    private fun playhead(p: Player? = player): Long {
        if (pendingSeekTarget >= 0) return pendingSeekTarget
        return if (p != null && p.playbackState == Player.STATE_READY) filmPosition(p)
            else lastIntentPositionMs
    }

    private fun seekBy(deltaMs: Long) = seekToFilm(playhead() + deltaMs)

    private fun seekToFilm(positionMs: Long, commit: Boolean = true) {
        val p = player ?: return
        if (live || loadedSpec != spec || answer == null) return
        val duration = fullDuration(p)
        val target = positionMs.coerceIn(0, if (duration > 0) duration - 1 else Long.MAX_VALUE)
        pendingSeekTarget = target
        if (commit) resumeHeldMs = 0L
        lastIntentPositionMs = target
        seekApplied = false
        val generation = ++seekGeneration
        landingCheck?.let(handler::removeCallbacks)
        landingCheck = null
        retriedLanding = false
        requestGen++ // An older seek or quality reply must not replace this position.
        handler.removeCallbacks(stallCheck)
        handler.removeCallbacks(deadCopyCheck)
        bufferingSince = 0L
        recoveryScheduled = false
        warmingPending = false
        pendingSourceKey = ""
        lastLiveFallingTicks = 0
        lastLiveCushionMs = -1L
        cushionAheadMs = -1L
        cushionFalling = 0
        sameCopyRetries = 0
        userSeekRunnable?.let(handler::removeCallbacks)
        userSeekRunnable = null
        // Cold-seek guard arms on every committed seek that is not inside a resume fallback; a new
        // seek disarms the previous guard, so two drags never stack two failover attempts.
        seekGuardTargetMs = if (commit && !resumeFallback) target else -1L
        seekGuardArmedAtMs = System.currentTimeMillis()
        seekFailoverUsed = false
        seekRevertUsed = false
        seekFailoverFromSource = null
        seekFailoverFromKey = ""
        // The catch-up chip persists across a seek burst and clears only on landing, so a held
        // fast-forward shows one chip and one line, not one per key repeat.
        handler.removeCallbacks(seekGuardCheck)
        handler.removeCallbacks(seekRevertCheck)
        handler.removeCallbacks(seekCatchUpChip)
        if (seekGuardTargetMs >= 0) {
            handler.postDelayed(seekCatchUpChip, 1500L)
            handler.postDelayed(seekGuardCheck, 2500L)
        }
        showScrubTarget(target)
        updatePosition()
        armHide()
        if (!commit) return
        val run = Runnable {
            userSeekRunnable = null
            if (generation != seekGeneration || isFinishing || isDestroyed) return@Runnable
            val source = answer ?: return@Runnable
            val uri = Uri.parse(str(source, "url"))
            val local = target - timelineOffsetMs
            val inWindow = local >= 0 && (p.duration <= 0 || local < p.duration)
            if (uri.path == "/app/v1/remux") {
                start(source, target, p.playWhenReady)
            } else if (inWindow && (p.isCurrentMediaItemSeekable ||
                    (!isRemuxed() && p.playbackState != Player.STATE_READY))) {
                p.seekTo(local)
                ensureBufferWatch(p)
                seekApplied = true
                updatePosition()
            } else {
                switchTo(source.optJSONObject("picked"), atMs = target, quiet = true)
            }
        }
        userSeekRunnable = run
        handler.postDelayed(run, 90L)
    }

    /** True when the running URL is the hub's ffmpeg remux, which cannot be seeked by byte range. */
    private fun isRemuxed(): Boolean {
        if (answer?.optBoolean("remuxed", false) == true) return true
        val url = answer?.optString("proxiedUrl").orEmpty().ifBlank { answer?.optString("url").orEmpty() }
        return url.contains("/app/v1/remux")
    }

    /**
     * The seek itself commits at once, so the bar's played range jumps before the viewer has read
     * where they landed. Keep a target-time bubble above the playhead for a beat after the last
     * LEFT/RIGHT press; the elapsed/remaining labels keep showing the live position underneath.
     */
    private fun showScrubTarget(targetMs: Long) {
        val p = player ?: return
        val dur = fullDuration(p)
        seekLine.targetMs = targetMs
        seekLine.targetFraction = if (dur > 0)
            (targetMs.toFloat() / dur.toFloat()).coerceIn(0f, 1f) else seekLine.fraction
        seekLine.invalidate()
        scrubClear?.let { handler.removeCallbacks(it) }
        val clear = Runnable {
            seekLine.targetMs = -1L
            seekLine.invalidate()
        }
        scrubClear = clear
        handler.postDelayed(clear, 1500L)
    }

    /** The viewer's playhead in film time, including the start of a resume ladder. */
    private fun filmPosition(p: Player): Long = (p.currentPosition + timelineOffsetMs).coerceAtLeast(0L)

    /** The same moment in the media's own timeline, which starts at zero for a ladder. */
    private fun mediaPosition(filmMs: Long): Long = (filmMs - timelineOffsetMs).coerceAtLeast(0L)

    /**
     * Full runtime, not just the part after a resume offset.
     *
     * Two mouths speak about length and neither is complete alone: the hub may state the film's
     * runtime in its answer, while a player serving an EVENT playlist or a progressive remux
     * reports only the part transcoded so far — a number that grows while the transcoder works.
     * [durationMs] is one high-water mark fed by both ([start] folds the hub's figure in; the
     * player callback folds its own), so the bar shows the longest length ever observed and never
     * shrinks below it. Nothing is invented beyond these two: no estimated totals, no padding.
     */
    private fun fullDuration(p: Player): Long {
        val media = if (p.duration > 0) p.duration + timelineOffsetMs else 0L
        val known = maxOf(durationMs, media)
        // Adopt the maximum back so every later reader — the bar, the seek ceiling, the saved
        // progress — sees the same high-water mark this call just proved.
        durationMs = known
        return known
    }

    private fun updatePosition() {
        val p = player ?: return
        val dur = fullDuration(p)
        val observed = filmPosition(p)
        if (seekApplied && pendingSeekTarget >= 0 && p.playbackState == Player.STATE_READY &&
            kotlin.math.abs(observed - pendingSeekTarget) <= 1500L) {
            pendingSeekTarget = -1L
            landingCheck?.let(handler::removeCallbacks)
            landingCheck = null
            if (seekCatchUpChipActive) {
                seekCatchUpChipActive = false
                setStatus("")
            }
        } else if (seekApplied && pendingSeekTarget >= 0L && p.playbackState == Player.STATE_READY && landingCheck == null) {
            // Some unindexed files accept a start position but report READY at zero.
            val current = answer
            val generation = seekGeneration
            val check = Runnable {
                landingCheck = null
                val target = pendingSeekTarget
                if (target < 0 || generation != seekGeneration || current !== answer || isFinishing || isDestroyed ||
                    p.playbackState != Player.STATE_READY || kotlin.math.abs(filmPosition(p) - target) <= 1500L) return@Runnable
                seekApplied = false
                if (retriedLanding) failoverToNext() else {
                    retriedLanding = true
                    switchTo(current?.optJSONObject("picked"), atMs = target, quiet = true)
                }
            }
            landingCheck = check
            handler.postDelayed(check, 900L)
        }
        val pos = playhead(p)
        // While the picture is moving the clock is the truth: bank it as the committed intent so a
        // later recovery never restarts below where the viewer got to. Before the first frame the
        // clock can read 0, so that sample never writes the intent. Live is a timeshift, skipped.
        if (!live && p.playbackState == Player.STATE_READY) lastIntentPositionMs = pos
        maxPosition = maxOf(maxPosition, pos)
        if (!live && dur > 0) {
            seekLine.fraction = (pos.toFloat() / dur.toFloat()).coerceIn(0f, 1f)
            seekLine.buffered = ((p.bufferedPosition + timelineOffsetMs).toFloat() / dur.toFloat())
                .coerceIn(0f, 1f)
            elapsed.text = clock(pos)
            remaining.text = " / " + clock(dur)
        }
        seekLine.invalidate()
        // SponsorBlock: track sponsor segments as the playhead moves.
        updateSponsorChip(pos)
        // Autoplay next: if the episode is within one countdown of ending and a next episode
        // exists, show the UP NEXT card early so the viewer can read it before the end.
        val ne = nextEpisode
        if (!live && ne != null && nextCard == null && autoplayMs > 0) {
            val remaining = dur - pos
            if (remaining > 0 && remaining <= autoplayMs) showNextCard(ne)
        }
    }

    private fun updatePlayLabel() {
        val p = player ?: return
        playButton.playing = p.isPlaying
        playButton.contentDescription = when {
            p.playbackState == Player.STATE_ENDED -> "Replay"
            p.isPlaying -> "Pause"
            else -> "Play"
        }
    }

    private fun updateHeader() {
        titleView.text = displayTitle
        val bits = ArrayList<String>()
        val s = spec
        if (s != null && s.season > 0 && s.episode > 0) {
            bits.add("S%02dE%02d".format(s.season, s.episode))
        }
        if (live) {
            val channel = liveChannels.firstOrNull { it.identity == s?.identity }
            val number = channel?.live?.number ?: 0
            if (number > 0) bits.add(0, "CH $number")
            // What the guide says is on right now. The hub only publishes this when the owner set
            // settings.live.xmltv, so on a guide-less hub the header reads exactly as it used to.
            val now = channel?.live?.nowProgramme
                ?: answer?.optJSONObject("live")?.optJSONObject("now")?.let { hubProgramme(it) }
            if (now != null && now.title.isNotBlank()) {
                val left = if (now.minsLeft > 0) " · ${now.minsLeft} min left" else ""
                bits.add("Now: ${now.title}$left")
            }
        }
        val epTitle = answer?.optJSONObject("episode")?.let { str(it, "title") }.orEmpty()
        if (epTitle.isNotBlank()) bits.add(epTitle)
        val maturity = intent?.getStringExtra(EXTRA_MATURITY).orEmpty()
        val cert = maturity.takeIf { it.isNotBlank() && !it.equals("null", true) && !live }
        ratingBadge.text = cert.orEmpty()
        ratingBadge.visibility = if (cert != null) View.VISIBLE else View.GONE
        val advisories = intent?.getStringArrayListExtra(EXTRA_ADVISORIES)?.filter { it.isNotBlank() }
        if (!advisories.isNullOrEmpty()) bits.add(advisories.joinToString(" · "))
        val mix = answer?.optJSONObject("audioMix")
        if (mix != null && !mixDisabled) {
            val lang = str(mix, "languageName").ifBlank { langName(str(mix, "language")) }
            if (lang.isNotBlank()) bits.add("$lang audio")
        }
        metaView.text = bits.joinToString("  ·  ")
        liveBadge.visibility = if (live) View.VISIBLE else View.GONE
    }

    /** Raw hub JSON (`live.now`) -> the few fields the header prints, for paths that hold the answer, not the Item. */
    private fun hubProgramme(o: JSONObject): Programme = Programme(
        title = o.optString("title", ""),
        startMs = o.optLong("start", 0L),
        stopMs = o.optLong("stop", 0L),
        minsLeft = o.optInt("minsLeft", 0),
        progress = o.optInt("progress", 0),
        category = o.optString("category", ""),
    )

    private fun paintChips() {
        // A ScenixTube clip names its single track and its absent captions here too, so the chip is honest
        // before the sheet is ever opened.
        audioButton.contentDescription = if (tubeVideoId.isNotBlank()) {
            val tracks = actualTracks(C.TRACK_TYPE_AUDIO, "a")
            "Audio · " + when (tracks.size) {
                0 -> "checking"
                1 -> "one track"
                else -> "${tracks.size} tracks"
            }
        } else "Audio · " + audioValue()
        subButton.contentDescription = when {
            tubeVideoId.isBlank() -> "Subtitles · " + subValue()
            !tubeCaptionsReady -> "Subtitles · checking"
            tubeCaptions.isEmpty() -> "Subtitles · none offered"
            else -> "Subtitles · " + subValue()
        }
        speedButton.contentDescription = "Speed · " + formatSpeed(speed)
        val adaptive = answer?.optJSONObject("ladder") != null || answer?.optJSONObject("adaptive") != null
        val tubeQuality = if (tubeVideoId.isNotBlank() && tubeRenderedHeight > 0) "${tubeRenderedHeight}p" else ""
        val qualityValue = when {
            tubeVideoId.isNotBlank() -> when {
                tubeQuality.isBlank() -> "Checking"
                tube.preferredQuality.isNullOrBlank() -> "Auto · $tubeQuality"
                else -> tubeQuality
            }
            forcedRungHeight > 0 -> "${forcedRungHeight}p"
            adaptive -> selectedVideoHeight().let { if (it > 0) "${it}p · Auto" else "Auto" }
            else -> currentSourceLabel.ifBlank { "Auto" }
        }
        qualityButton.contentDescription = "Quality · " + qualityValue
        qualityButton.qualityLabel = tubeQuality
        if (qualityButton.isFocused) transport.setHint(qualityButton.contentDescription.toString())
        // Do not label a candidate as playing before its first frame.
        val running = if (tubeVideoId.isNotBlank()) tubeQuality else runningQuality()
        val peers = if (!live && peerCount >= 0) {
            " · $peerCount " + (if (peerCount == 1) "peer" else "peers")
        } else ""
        qualityBadge.text = running + peers
        qualityBadge.visibility =
            if (!live && running.isNotBlank() && !running.equals("Auto", true)) View.VISIBLE else View.GONE
        val nextVisible = nextEpisode != null && !live
        if (nextButton?.visibility != (if (nextVisible) View.VISIBLE else View.GONE)) {
            nextButton?.visibility = if (nextVisible) View.VISIBLE else View.GONE
            transport.rewire()
        }
        // A tiny dot is the only "current value" a flat icon can carry without becoming a label:
        // audio when a specific track is chosen, CC when subtitles are on, speed when it is not 1×.
        audioButton.badge = audioChosen || (mixHint != null && !mixDisabled)
        subButton.badge = selectedSubId != null
        speedButton.badge = kotlin.math.abs(speed - 1f) > 0.01f
        updatePlayLabel()
    }

    /** The height the decoder is showing now, or the copy's own claim before tracks arrive. */
    private fun runningQuality(): String {
        if (live) return ""
        val h = selectedVideoHeight().takeIf { it > 0 } ?: forcedRungHeight
        if (h > 0) {
            // A 1920x1040 master is sold as 1080p; a 1440x1080 one as 1080p too. Report the rung a
            // viewer recognises, not the container's cropped pixel count.
            val rungs = intArrayOf(2160, 1440, 1080, 720, 576, 480, 360, 240)
            val nearest = rungs.minByOrNull { kotlin.math.abs(it - h) } ?: h
            return "${nearest}p"
        }
        return qualityWord(currentSourceLabel)
    }

    /** A live feed has no position and no rate; a film gets the line and the transport back. */
    private fun paintTransport(ready: Boolean) {
        transport.setPlayheadVisible(ready && !live)
    }

    private fun audioValue(): String {
        val id = selectedAudioId ?: return "Auto"
        for (i in 0 until audioTracks.length()) {
            val t = audioTracks.optJSONObject(i) ?: continue
            if (str(t, "id") == id) return langName(str(t, "language"))
        }
        return actualTracks(C.TRACK_TYPE_AUDIO, "a").firstOrNull { it.id == id }?.label ?: "Track"
    }

    private fun subValue(): String {
        val id = selectedSubId ?: return "Off"
        for (i in 0 until embeddedSubs.length()) {
            val t = embeddedSubs.optJSONObject(i) ?: continue
            if (str(t, "id") == id) return langName(str(t, "language"))
        }
        if (id.startsWith("hub:")) {
            val i = id.removePrefix("hub:").toIntOrNull() ?: return "On"
            val s = hubSubs.optJSONObject(i)
            return langName(str(s, "lang").ifBlank { str(s, "language") })
        }
        return actualTracks(C.TRACK_TYPE_TEXT, "s").firstOrNull { it.id == id }?.label ?: "On"
    }

    // =========================================================================================
    // chrome state
    // =========================================================================================

    private fun controlsVisible(): Boolean = overlay.visibility == View.VISIBLE

    /** Chrome comes back by fading in — never a hard visibility pop over the film. */
    private fun revealChrome() {
        if (!chromeUp) {
            chromeUp = true
            applySubtitleStyle()
        }
        overlay.visibility = View.VISIBLE
        // The one place the chrome becomes visible, and therefore the one place the tube's up-next strip
        // is first built: same trigger as the chips it sits under, invisible to household playback.
        if (tubeVideoId.isNotBlank()) ensureTubeNextRail()
        // One line per chrome show, from the component: chips mounted, chips the remote can reach, rows,
        // and whether the row fitted on one line. "chips=10 focusable=2" was the focus bug a human found.
        transport.logChromeShown(rows = 1)
        Motion.inAlpha(overlay, theme,
            theme.token("anim", "navFadeMs", 180.0).toLong().coerceIn(60L, 400L))
    }

    private fun showChrome(focus: Boolean) {
        revealChrome()
        armHide()
        if (!focus || tubeNextHasFocus()) return
        val target = when {
            errorShowing -> errorRetry
            nextShowing -> nextPlayButton
            undoShowing -> undoButton
            else -> playButton
        }
        focusSoon(target)
    }

    /**
     * Focus is requested from a post because the view can be asked for it before the window has
     * attached (right after `setContentView`). A single post sometimes still lands before the
     * hierarchy is ready, which left the chrome on screen with no ring; retry a few frames.
     */
    private fun focusSoon(target: View?, tries: Int = 0) {
        if (target == null) return
        target.post {
            if (target.isShown && target.requestFocus()) return@post
            if (tries < 6) target.postDelayed({ focusSoon(target, tries + 1) }, 150L)
        }
    }

    private fun armHide() {
        handler.removeCallbacks(hideRunnable)
        handler.postDelayed(hideRunnable, controlsHideMs.toLong())
    }

    private fun cancelHide() {
        handler.removeCallbacks(hideRunnable)
    }

    /**
     * Netflix never drops the chrome out from under a ring that is working in a menu. A menu, an
     * error card and the next-episode countdown all pin it; the plain transport bar fades once the
     * film is playing, and the ring is moved out first so nothing is hidden while focused.
     */
    private fun hideChrome(explicit: Boolean = false) {
        if (panel != null || errorShowing || nextShowing || undoShowing || volumeShowing || tubeNextHasFocus()) {
            if (!explicit && !tubeNextHasFocus()) armHide()
            return
        }
        if (!explicit && player?.isPlaying != true) {
            armHide()
            return
        }
        cancelHide()
        if (chromeUp) {
            chromeUp = false
            applySubtitleStyle()
        }
        if (explicit) Log.i(TAG, "tube-ctl: chrome dismissed from timeline")
        currentFocus?.clearFocus()
        Motion.outAlpha(overlay, theme,
            (theme.token("anim", "navFadeMs", 180.0).toLong() * 2 / 3).coerceIn(60L, 400L)) {
            if (!chromeUp) overlay.visibility = View.INVISIBLE
        }
    }

    /**
     * An automatic transition's message. Over a running picture it is a line of status, never a
     * card: covering the film to announce "trying another copy" is worse than a quiet subtitle.
     */
    private fun quietOrCenter(text: String) {
        if (pictureLive()) setStatus(text, "warn") else showCenter(text, true)
    }

    private fun showCenter(text: String, spinner: Boolean) {        // Buffering can begin while the chrome has faded. The message is the one thing that must not
        // be invisible, so bring the layer back without stealing the ring.
        if (overlay.visibility != View.VISIBLE) {
            revealChrome()
            armHide()
        }
        centerText.text = text
        centerSpinner.visibility = if (spinner) View.VISIBLE else View.GONE
        centerBox.visibility = View.VISIBLE
        if (panel == null && currentFocus == null) {
            playButton.post { if (panel == null && currentFocus == null) playButton.requestFocus() }
        }
    }

    private fun hideCenter() {
        centerBox.visibility = View.GONE
    }

    /**
     * A word this answer owes the viewer that must outlive the status reset at the end of reading an
     * answer — "this copy has no Hindi", or "the audio you asked for is being brought in from another
     * copy". Announcing is separate from showing so the two cannot cancel each other out.
     */
    private var pendingAnnouncement: Pair<String, String>? = null

    private fun announce(text: String, tone: String = "") {
        pendingAnnouncement = text to tone
        setStatus(text, tone)
    }

    private fun setStatus(text: String, tone: String = "") {
        statusView.text = text
        statusView.setTextColor(
            when (tone) {
                "bad" -> theme.statusBad
                "warn" -> theme.statusWarn
                else -> Color.WHITE
            }
        )
        statusView.visibility = if (text.isBlank()) View.GONE else View.VISIBLE
        statusClear?.let { handler.removeCallbacks(it) }
        if (text.isBlank()) return
        val clear = Runnable {
            statusView.text = ""
            statusView.visibility = View.GONE
            statusView.setTextColor(Color.WHITE)
        }
        statusClear = clear
        handler.postDelayed(clear, 6000L)
    }

    // ---- error card -----------------------------------------------------------------------

    private var errorRetry: TextView? = null
    private var errorCard: View? = null
    /** The hub reply this card is quoting, when the failure was a copy switch rather than the open. */
    private var errorReply: JSONObject? = null
    /**
     * The kicker word the caller pinned for this card (WARMING UP / STALLED). The card's category is
     * what actually happened, never a default: empty means derive it from the situation (see
     * [failureTag]). Cleared with the card so the next failure picks its own word.
     */
    private var errorTag = ""

    /**
     * True once a picture from this session has actually reached the screen. The viewer's rule is
     * simple: nothing may be drawn over a film that is running. A failed attempt at a *different*
     * copy is not the film's failure, so it gets a one-line status, never a card.
     */
    private var hasPicture = false

    private fun pictureLive(): Boolean {
        val p = player ?: return false
        if (p.isPlaying) return true
        if (p.playbackState == Player.STATE_READY) {
            // Paused mid-film still counts: the frame is on screen and the card the viewer saw was
            // covering a picture they could have resumed.
            return hasPicture || p.currentPosition > 0
        }
        return false
    }

    /** Hub answers arrive as lowercase machine words; the page answers in sentences. */
    private fun humaniseError(raw: String): String {
        val t = raw.trim()
        if (t.isEmpty()) return "The hub gave no reason."
        val said = when {
            t.contains("warm", true) || t.contains("prepar", true) ->
                "The hub is still preparing this copy — try again in a moment"
            t.contains("not found", true) -> "No source in this hub carries this title"
            // The hub's own sentence for "a rule of this profile hides this title" arrives in `detail`,
            // and `error` is the machine name. Prefer whichever reads as English.
            t.contains("dropped by rule", true) -> "A rule of this profile hides this title"
            else -> t.replaceFirstChar { it.uppercaseChar() }
        }
        return if (said.endsWith(".") || said.endsWith("…")) said else "$said."
    }

    /**
     * "No playable source" is the hub's shortest possible sentence. The card under this heading has the
     * hub's own verdicts on separate lines ("1080p stream: HTTP 403", "576p stream: timeout" — see
     * [failureReasons]), so this function's job is only the headline sentence: the feed is blocked by the
     * channel, not missing from the house. It used to fold the first two verdicts into the paragraph,
     * which left the same facts printed twice.
     */
    private fun explainFailure(reply: JSONObject?, fallback: String): String {
        // A rule's answer already names itself ("this title is not in the languages this profile
        // allows"), and there is nothing in `tried` to add to it. Use those words rather than dressing
        // up a machine label.
        val detail = str(reply, "detail").takeIf { it.isNotBlank() }
        val base = humaniseError(detail ?: str(reply, "error").ifBlank { fallback })
        // A terminal no-source answer carries the one thing a viewer can act on ("turn on P2P in the
        // hub", "pick another copy"). Leaving it in the JSON while the card says only "no playable
        // source" is the spinner-then-nothing complaint in sentence form.
        val next = str(reply, "nextAction").trim()
        return if (next.isBlank()) base else "$base $next"
    }

    private fun showError(rawMessage: String, title: String = "", reply: JSONObject? = null, tag: String = "") {
        val message = humaniseError(rawMessage)
        val heading = title.ifBlank { if (live) "This channel is off the air" else "This copy could not be played" }
        // The answer this card is about. On a failed copy switch it is the SWITCH reply, not the answer
        // still on screen, or the card would quote the verdicts of a copy the viewer never tried.
        errorReply = reply
        errorTag = tag
        // A card over a running picture is the bug the viewer reported: the old copy is fine, the
        // hub was merely late with another one. Say it in the status line and leave the picture be.
        if (pictureLive()) {
            hideCenter()
            setStatus(message, "warn")
            return
        }
        finishPreloader()
        hideCenter()
        hideNextCard()
        hideUndo()
        closeMenu(restore = false)
        clearErrorCard()
        errorShowing = true
        cancelHide()
        revealChrome()
        val card = errorPanel()
        // One heading language across the app: ink, never a coloured title — the pack's accent
        // already rides on the chips below.
        card.addView(Views.text(app, "panelTitle", 28f, playerInk, heading, bold = true))
        // Which thing failed, in the player's quiet uppercase label, next to the identity of the thing
        // on screen: on a live channel that is the number and name the viewer put into the remote.
        card.addView(Views.text(app, "meta", 15f, playerInk3, failureTag(), bold = true).apply {
            setLetterSpacing(0.16f)
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(8f) })
        card.addView(Views.text(app, "sub", 21f, playerInk2, message, maxLines = 4),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(12f) })
        for (r in failureReasons()) {
            card.addView(Views.text(app, "meta", 18f, playerInk3, r, maxLines = 2),
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = theme.px(6f) })
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        // The first chip is the answer this screen recommends, and the pack's accent marks it, so the
        // card has one obvious press instead of four equal-looking ones.
        val retry = chip("Try again", selected = true) { retryCurrent() }
        // A live feed has no shelf of copies to walk. The only honest next move is another channel,
        // and the dead one is parked so the zap ring will not hand it back on the next press.
        val other = if (live) chip("Next channel") {
            markChannelDead()
            strictSource = false
            clearError()
            zap(1)
        } else if (strictSource) chip("Use Auto") {
            chosenSourceKey = ""
            strictSource = false
            failoverToNext()
        } else null
        val quality = if (live) null else chip("Quality") {
            clearError()
            transport.chip("quality")?.let { openMenu(SheetKind.QUALITY, it) }
        }
        val back = chip("Back") { finishToDetail() }
        row.addView(retry, wrap())
        other?.let { row.addView(it, wrap().withStart(theme.px(12f))) }
        quality?.let { row.addView(it, wrap().withStart(theme.px(12f))) }
        row.addView(back, wrap().withStart(theme.px(12f)))
        card.addView(row, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(22f) })
        // What the player already did about it, so the card is not the only place this failure was
        // recorded: a parked channel is skipped by the zap ring, a tried copy is not asked for again.
        card.addView(Views.text(app, "meta", 17f, playerInk3, failureFootnote(), maxLines = 2),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(14f) })
        errorRetry = retry
        errorCard = card
        overlay.addView(card, FrameLayout.LayoutParams(
            theme.px(760f), ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.CENTER })
        retry.post { retry.requestFocus() }
    }

    /** The plate: the player's own sheet fill, radius, hairline and elevation (see [rebuildMenu]). */
    private fun errorPanel(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(theme.px(34f), theme.px(28f), theme.px(34f), theme.px(26f))
        background = Views.rounded(
            Color.argb(0xFF, 16, 17, 24), theme.px(18f), theme.px(1f),
            Color.argb(0x33, 255, 255, 255),
        )
        elevation = theme.px(16f).toFloat()
    }

    /** `WARMING UP  ·  1080p stream` / `STALLED  ·  12  ·  &TV` / `CANNOT PLAY  ·  1080p stream`. */
    private fun failureTag(): String {
        val parts = ArrayList<String>()
        parts.add(errorTag.ifBlank { if (live) "OFF THE AIR" else "CANNOT PLAY" })
        if (live) {
            val number = liveChannels.firstOrNull { it.identity == spec?.identity }?.live?.number ?: 0
            if (number > 0) parts.add(number.toString())
            spec?.title?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
        } else {
            evidence()?.optJSONObject("picked")?.let { str(it, "label") }
                ?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
        }
        return parts.joinToString("  ·  ")
    }

    /** The answer this card quotes: the failed switch reply if there was one, else what is on screen. */
    private fun evidence(): JSONObject? = errorReply ?: answer

    /**
     * What the hub ruled out, one line each. `tried` carries the hub's own short verdicts
     * ("1080p stream: HTTP 403", "576p stream: timeout"); three is what this card has room for, and the
     * number left out is stated rather than dropped.
     */
    private fun failureReasons(): List<String> {
        val list = evidence()?.optJSONArray("tried")
        val reasons = ArrayList<String>()
        if (list != null) {
            for (i in 0 until list.length()) {
                val r = list.optString(i).trim()
                if (r.isNotEmpty()) reasons.add(r)
            }
        }
        val shown = reasons.take(3).map { "· $it" }
        val out = ArrayList<String>(shown)
        if (reasons.size > shown.size) out.add("· and ${reasons.size - shown.size} more this hub tried")
        // The hub's own sentence about which carriers were quiet while the press walked rides with
        // the verdicts (web parity, "sources:" line): three dead ends next to the census read as one
        // explained outage. Shown even when the hub left no per-source verdicts at all.
        val census = str(evidence(), "carriersNote").trim()
        if (census.isNotEmpty()) out.add("· sources: $census")
        return out
    }

    private fun failureFootnote(): String = when {
        live -> "This channel is set aside for this evening: zapping walks the others first."
        tried.size > 0 -> "${tried.size} ${if (tried.size == 1) "copy" else "copies"} already tried, and the hub is not asked for them again."
        else -> "Try again to check available sources."
    }

    private fun retryCurrent() {
        clearError()
        hideNextCard()
        val spec = spec ?: return
        val pos = playhead()
        tried.clear()
        failovers = 0
        sameCopyRetries = 0
        recoveryScheduled = false
        showCenter("Preparing this copy…", true)
        val picked = if (strictSource) answer?.optJSONObject("picked") else null
        val source = picked?.let {
            JSONObject()
                .put("id", str(it, "id"))
                .put("label", str(it, "label"))
                .put("provider", str(it, "provider"))
        }
        resolvePlay(spec, pos, WARM_TRIES, source, cause = "source")
    }

    private fun clearError() {
        // If the retry was pressed, the focused button is about to be removed; hand the ring back to
        // Play instead of letting the framework pick the top-bar Back arrow.
        val hadFocus = errorCard?.hasFocus() == true || errorRetry?.isFocused == true
        clearErrorCard()
        errorShowing = false
        errorRetry = null
        if (hadFocus && controlsVisible()) playButton.post { if (!playButton.hasFocus()) playButton.requestFocus() }
    }

    private fun clearErrorCard() {
        errorCard?.let { overlay.removeView(it) }
        errorCard = null
        errorReply = null
        errorTag = ""
    }

    // ---- next episode ---------------------------------------------------------------------

    private var nextCard: View? = null
    private var nextPlayButton: TextView? = null
    private var nextCountdown: TextView? = null
    private var undoButton: TextView? = null
    private var undoCard: View? = null

    private fun onEnded() {
        saveProgress(force = true)
        // A live feed that simply closes its body LOOKS like the end of a film to a player: STATE_ENDED
        // on a live item is a CDN hanging up, not a finished programme. Re-tune the same channel
        // (bounded) instead of telling the viewer to press Play to watch it again.
        if (live && player?.isCurrentMediaItemLive == true) {
            if (liveEndedRetries++ < 5) {
                quietOrCenter("Reconnecting to this channel…")
                val gen = requestGen
                handler.postDelayed({
                    if (!isFinishing && !isDestroyed && gen == requestGen)
                        answer?.let { start(it, 0L, playWhenReady = true) }
                }, 800L)
                return
            }
            markChannelDead()
            showError("This channel is off the air. Try another channel.")
            return
        }
        liveEndedRetries = 0
        // A VOD item that ends far before its own duration is a copy that went quiet mid-film, not a
        // finished programme: "Finished. Press Play to watch it again." would be a lie told over a
        // truncated stream. The web's watchdog counts this as a stall (TRUNCATION_GRACE_MS = 20s), so
        // give the viewer the same honest verdict: hop to another copy from this playhead, or name
        // the early ending. saveProgress above already parked the resume point where the film died.
        val duration = player?.duration ?: 0L
        if (!live && duration > 0L && playhead() < duration - 20_000L) {
            if (failovers < MAX_FAILOVERS && !strictSource) {
                failoverToNext(preferLower = true)
            } else {
                showError(
                    "This copy went quiet before the film did. Try again, or pick another copy in Quality.",
                    "This copy ended early",
                    tag = "STALLED",
                )
            }
            return
        }
        val next = nextEpisode
        if (next == null) {
            showChrome(focus = true)
            setStatus("Finished. Press Play to watch it again.")
            return
        }
        showNextCard(next)
    }

    private fun showNextCard(next: JSONObject) {
        hideNextCard()
        hideUndo()
        clearError()
        nextShowing = true
        cancelHide()
        revealChrome()
        val season = next.optInt("season", 0)
        val episode = next.optInt("episode", 0)
        val epTitle = str(next, "title")
        val code = if (season > 0 && episode > 0) "S%02dE%02d".format(season, episode) else "Next"
        val card = cardBox()
        card.addView(Views.text(app, "meta", 17f, playerInk3, "UP NEXT"))
        card.addView(Views.text(app, "li", 23f, playerInk,
            "$code" + (if (epTitle.isNotBlank()) "  ·  $epTitle" else ""), bold = true, maxLines = 2),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = theme.px(6f) })
        val count = Views.text(app, "meta", 18f, playerInk2, "", maxLines = 1)
        card.addView(count, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(8f) })
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val play = chip("Play next") { playNext() }
        val stay = chip("Cancel") { hideNextCard(); showChrome(focus = true) }
        row.addView(play, wrap())
        row.addView(stay, wrap().withStart(theme.px(12f)))
        card.addView(row, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(16f) })

        nextCard = card
        nextPlayButton = play
        nextCountdown = count
        val width = theme.px(560f)
        val bottom = (bottomBar.height + theme.px(16f)).coerceAtLeast(theme.px(190f))
        overlay.addView(card, FrameLayout.LayoutParams(
            width, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.END
            rightMargin = theme.gutter
            bottomMargin = bottom
        })
        play.post { play.requestFocus() }
        startNextCountdown()
    }

    private fun startNextCountdown() {
        nextTicker?.let { handler.removeCallbacks(it) }
        if (autoplayMs <= 0) {
            nextCountdown?.text = "Press Play next, or Cancel to stay"
            return
        }
        val until = SystemClock.elapsedRealtime() + autoplayMs
        val r = object : Runnable {
            override fun run() {
                if (!nextShowing) return
                val left = until - SystemClock.elapsedRealtime()
                if (left <= 0) {
                    playNext()
                    return
                }
                nextCountdown?.text = "Starting in ${(left + 999) / 1000}s  ·  Cancel to stay"
                nextTicker = this
                handler.postDelayed(this, 250L)
            }
        }
        nextTicker = r
        handler.post(r)
    }

    private fun hideNextCard() {
        nextShowing = false
        nextTicker?.let { handler.removeCallbacks(it) }
        nextTicker = null
        nextCard?.let { overlay.removeView(it) }
        nextCard = null
        nextPlayButton = null
        nextCountdown = null
    }

    private fun playNext() {
        val next = nextEpisode ?: return
        val season = next.optInt("season", 0)
        val episode = next.optInt("episode", 0)
        if (season <= 0 || episode <= 0) return
        val old = spec ?: return
        undoSpec = old
        undoPositionMs = maxPosition
        hideNextCard()
        // Use the prefetched play reply if we have one — zero extra hub round-trip, instant start.
        if (prefetchedNextReply != null) {
            val nextSpec = PlaySpec(old.identity, old.type, season, episode, old.title)
            this.spec = nextSpec
            start(prefetchedNextReply!!, 0L, playWhenReady = true)
            prefetchedNextReply = null
            prefetchInFlight = false
            showUndo()
            return
        }
        // The spec's title is the SERIES title: the hub answers a show with the show's name, and the
        // old guard compared that to the episode name and refused every next episode. The episode's
        // own name belongs in the meta line, which the answer's `episode` already fills.
        open(PlaySpec(old.identity, old.type, season, episode, old.title), 0L)
        showUndo()
    }

    /**
     * Prefetch the next episode's stream URL in the background so "Play next" starts instantly.
     * Called once the current episode is playing; fires a single /app/v1/play ask for the next
     * episode and caches the reply. No UI impact if it fails — the normal open() path is the fallback.
     */
    private fun prefetchNextEpisode() {
        if (prefetchInFlight || prefetchedNextReply != null) return
        val next = nextEpisode ?: return
        val season = next.optInt("season", 0)
        val episode = next.optInt("episode", 0)
        if (season <= 0 || episode <= 0) return
        val current = spec ?: return
        // Don't prefetch the same episode we're already playing.
        if (current.season == season && current.episode == episode) return
        prefetchInFlight = true
        val nextSpec = PlaySpec(current.identity, current.type, season, episode, current.title)
        val body = bodyFor(nextSpec, 0L, null, emptySet())
        api.play(body) { reply, status, error ->
            prefetchInFlight = false
            if (status in 200..299) {
                val url = str(reply, "url")
                if (url.isNotBlank() && isPlayable(url)) {
                    prefetchedNextReply = reply
                    // The stream URL carries the hub's token in its query; printing it whole puts a
                    // working playback grant into every bug report. The episode numbers are the fact.
                    Log.i("ScenixBinge", "prefetched S${season}E${episode}: ${url.substringBefore('?')}")
                }
            }
        }
    }

    /**
     * SponsorBlock: fetch sponsor segments for the current video from sponsor.ajay.app.
     * The service returns a JSON array of {start, end, category} segments in seconds.
     * Only "sponsor" category segments are surfaced as skippable.
     */
    private fun fetchSponsorSegments(identity: String) {
        if (sponsorLookupInFlight || identity.isBlank()) return
        sponsorLookupInFlight = true
        val url = "https://sponsor.ajay.app/api/skipSegments?videoID=" + java.net.URLEncoder.encode(identity, "UTF-8")
        val thread = Thread {
            try {
                val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                conn.requestMethod = "GET"
                conn.connectTimeout = 8_000
                conn.readTimeout = 8_000
                conn.setRequestProperty("User-Agent", "Scenix/0.1")
                val code = conn.responseCode
                val segments = if (code == 200) {
                    val body = conn.inputStream.bufferedReader().readText()
                    parseSponsorSegments(body)
                } else {
                    conn.errorStream?.bufferedReader()?.readText()?.let { Log.w("ScenixSponsor", "HTTP $code: $it") }
                    emptyList<Pair<Long, Long>>()
                }
                handler.post {
                    sponsorLookupInFlight = false
                    sponsorSegments = segments
                    Log.i("ScenixSponsor", "found ${segments.size} sponsor segments for $identity")
                    if (segments.isNotEmpty()) showSponsorChip()
                }
            } catch (e: Exception) {
                handler.post {
                    sponsorLookupInFlight = false
                    Log.w("ScenixSponsor", "sponsor lookup failed for $identity", e)
                }
            }
        }
        thread.isDaemon = true
        thread.start()
    }

    private fun parseSponsorSegments(body: String): List<Pair<Long, Long>> {
        val out = mutableListOf<Pair<Long, Long>>()
        try {
            val arr = org.json.JSONArray(body)
            for (i in 0 until arr.length()) {
                val seg = arr.optJSONObject(i) ?: continue
                val cat = str(seg, "category")
                if (!cat.equals("sponsor", ignoreCase = true)) continue
                val startMs = (seg.optDouble("start", 0.0) * 1000).toLong()
                val endMs = (seg.optDouble("end", 0.0) * 1000).toLong()
                if (endMs > startMs) out.add(startMs to endMs)
            }
        } catch (e: Exception) {
            Log.w("ScenixSponsor", "failed to parse sponsor response", e)
        }
        return out
    }

    /** Show a "Skip ad" chip when the viewer is inside or about to enter a sponsor segment. */
    private fun showSponsorChip() {
        if (sponsorSegments.isEmpty() || skipAdChip != null) return
        val chip = chip("Skip ad", compact = true) { skipAd() }
        skipAdChip = chip
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        row.addView(chip, wrap())
        val card = cardBox()
        card.addView(row, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = theme.px(16f) })
        val width = theme.px(420f)
        overlay.addView(card, FrameLayout.LayoutParams(
            width, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            gravity = Gravity.TOP or Gravity.END
            rightMargin = theme.gutter
            topMargin = theme.px(90f) // below the header
        })
        skipAdCard = card
        chip.post { chip.requestFocus() }
        // Auto-hide after 10 seconds if not clicked
        val r = Runnable { hideSponsorChip() }
        sponsorChipHide = r
        handler.postDelayed(r, 10_000L)
    }

    private fun skipAd() {
        val now = playhead()
        val segment = sponsorSegments.firstOrNull { (start, end) -> now >= start && now <= end }
            ?: sponsorSegments.firstOrNull { (start, end) -> start > now && start - now <= 5_000 }
        if (segment == null) {
            hideSponsorChip()
            return
        }
        currentSponsorSegment = segment
        seekToFilm(segment.second)
        hideSponsorChip()
        announce("Skipped ad (${((segment.second - segment.first) / 1000).toInt()}s)")
    }

    private fun hideSponsorChip() {
        sponsorChipHide?.let { handler.removeCallbacks(it) }
        sponsorChipHide = null
        skipAdCard?.let { overlay.removeView(it) }
        skipAdCard = null
        skipAdChip = null
    }

    /** Check whether the current playhead is inside a sponsor segment and refresh the chip. */
    private fun updateSponsorChip(nowMs: Long) {
        if (sponsorSegments.isEmpty()) return
        val segment = sponsorSegments.firstOrNull { (start, end) ->
            nowMs >= start - 5_000 && nowMs <= end
        }
        currentSponsorSegment = segment
        if (segment != null && skipAdCard == null) showSponsorChip()
        else if (segment == null && skipAdCard != null) hideSponsorChip()
    }

    private var skipAdCard: LinearLayout? = null
    private var sponsorChipHide: Runnable? = null

    private fun showUndo() {
        hideUndo()
        val previous = undoSpec ?: return
        undoShowing = true
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(18f), theme.px(10f), theme.px(10f), theme.px(10f))
            background = Views.rounded(theme.color("panelScrim", "#E6000000"),
                theme.radius("modal", 10f), theme.px(1f), theme.color("line", "#262626"))
        }
        card.addView(Views.text(app, "meta", 18f, playerInk2, "Started the next episode"))
        val undo = chip("Undo", compact = true) {
            hideUndo()
            open(previous, undoPositionMs)
        }
        card.addView(undo, wrap().withStart(theme.px(14f)))
        undoCard = card
        undoButton = undo
        overlay.addView(card, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.START
            leftMargin = theme.gutter
            bottomMargin = (bottomBar.height + theme.px(16f)).coerceAtLeast(theme.px(190f))
        })
        revealChrome()
        cancelHide()
        undo.post { undo.requestFocus() }
        val r = Runnable { hideUndo(); armHide() }
        undoRunnable = r
        handler.postDelayed(r, 9000L)
    }

    private fun hideUndo() {
        val lostFocus = undoButton?.isFocused == true
        undoShowing = false
        undoRunnable?.let { handler.removeCallbacks(it) }
        undoRunnable = null
        undoCard?.let { overlay.removeView(it) }
        undoCard = null
        undoButton = null
        if (lostFocus && controlsVisible()) playButton.post { playButton.requestFocus() }
    }

    private fun cardBox(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(theme.space("panelPad", 28f), theme.space("panelPadV", 24f),
            theme.space("panelPad", 28f), theme.space("panelPadV", 24f))
        background = Views.rounded(theme.color("panelScrim", "#E6000000"),
            theme.radius("modal", 10f), theme.px(1f), theme.color("line", "#262626"))
        elevation = theme.px(16f).toFloat()
    }

    // =========================================================================================
    // live zap
    // =========================================================================================

    private fun prefetchLiveChannels() {
        if (liveLoaded) return
        // The zap ring is the whole channel list, not the 18-channel home-row preview it used to be
        // taken from: zapping a channel that never made the home row used to "wrap" to channel 1.
        // `/app/v1/live/channels` is the channel manager's own list — every channel this profile may
        // watch, in the order the remote walks it, with the lineup and the hub's numbers on it. The
        // row route is capped at a shelf; the manager screen and the ring have to walk the same list.
        api.liveChannels(profileId) { wall, _ ->
            if (isFinishing) return@liveChannels
            val seen = LinkedHashMap<String, Item>()
            for (ch in wall?.channels.orEmpty()) {
                if (ch.identity.isNotBlank()) {
                    seen.putIfAbsent(ch.identity, Item.from(JSONObject()
                        .put("identity", ch.identity)
                        .put("title", ch.name)
                        .put("type", "channel")
                        .put("poster", ch.logo)
                        .put("live", JSONObject()
                            .put("number", ch.number)
                            .put("health", ch.health)
                            .put("now", JSONObject().put("title", ch.now)))))
                }
            }
            if (seen.isEmpty()) {
                // An empty wall is not an answer, it is the hub still reading its playlist (or a row
                // that missed its budget on a cold start). Marking the ring loaded here left the remote
                // with no channel to walk for the rest of the evening: CH UP/DOWN did nothing at all.
                // Ask again, a few times, and say so when the asking stops.
                liveRetries++
                if (liveRetries <= LIVE_RING_TRIES) {
                    setStatus("The hub is still reading its channels — zapping will work in a moment", "warn")
                    handler.postDelayed({
                        if (!isFinishing && !isDestroyed) prefetchLiveChannels()
                    }, 3000L)
                } else {
                    setStatus("This hub has no channels to zap", "warn")
                }
                return@liveChannels
            }
            liveRetries = 0
            liveLoaded = true
            liveChannels = seen.values.toList()
            // The number is only known once the live row arrives; the header may already be up.
            if (live) updateHeader()
        }
    }

    /**
     * Park a channel that just refused to tune for the rest of this viewing session. The zap ring
     * skips parked channels; when every channel is parked the ring forgets the ledger and lets the
     * viewer try the cold ones again, so zapping can never stall on a dead block.
     */
    private fun markChannelDead() {
        val id = spec?.identity ?: return
        deadChannels.add(id)
    }

    private fun zap(delta: Int) {
        val here = spec ?: return
        if (liveChannels.size < 2) {
            // A single-channel ring is a state, not a silent key press: it means the hub has one
            // channel, or this profile's lineup holds one channel.
            setStatus(
                if (liveChannels.isEmpty()) "The hub has no channels to zap yet"
                else "Your lineup has one channel — open Live TV to add more",
                "warn",
            )
            return
        }
        val at = liveChannels.indexOfFirst { it.identity == here.identity }
        var next: Int
        if (at < 0) {
            // The channel on screen is not in the ring this profile walks: its lineup is switched on
            // and this channel is not in it, or the wall changed under the player. Zapping still has
            // to do something, so it enters the ring at the end the key points to, and says so.
            next = if (delta > 0) 0 else liveChannels.size - 1
            val number = liveChannels[next].live?.number ?: 0
            setStatus(
                if (number > 0) "Not in your lineup — zapping walks it from channel $number"
                else "Not in your lineup — zapping walks it from the start",
                "warn",
            )
        } else {
            next = (at + delta + liveChannels.size) % liveChannels.size
        }
        var skipped = 0
        while (skipped < liveChannels.size - 1 &&
            deadChannels.contains(liveChannels[next].identity) &&
            liveChannels[next].identity != here.identity) {
            next = (next + delta + liveChannels.size) % liveChannels.size
            skipped++
        }
        if (skipped >= liveChannels.size - 1) {
            // Every other channel has been parked this session. Zapping further would loop forever,
            // so clear the ledger and tell the viewer what they are about to walk into.
            deadChannels.clear()
            showZapBadge(liveChannels[next], next)
            setStatus("Every other channel dropped this session — trying them again", "warn")
        } else {
            showZapBadge(liveChannels[next], next)
        }
        val item = liveChannels[next]
        if (item.identity == here.identity) return
        saveProgress(force = true)
        spectrum(PlaySpec(item.identity, "channel", 0, 0, item.title))
    }

    private fun spectrum(spec: PlaySpec) {
        // Flush the channel being left FIRST: its partial watch minutes belong to its own identity,
        // and by now the spec/live flags below would route the post to the NEW channel.
        saveProgress(force = true)
        this.spec = spec
        displayTitle = spec.title
        live = true
        // Stop the old feed the instant the zap is accepted. Until now the previous channel kept
        // decoding until the new answer landed, so a failed tune left the viewer looking at the new
        // channel's header and the old channel's picture — and Play/Pause acted on the old one.
        player?.let {
            try { it.stop(); it.clearMediaItems() } catch (e: Exception) { /* already gone */ }
        }
        liveEndedRetries = 0
        answer = null
        tried.clear()
        failovers = 0
        sameCopyRetries = 0
        bufferingSince = 0L
        recoveryScheduled = false
        mixDisabled = false
        mixHint = null
        introStartMs = 0L
        introEndMs = 0L
        skipChip?.visibility = View.GONE
        selectedAudioId = null
        selectedSubId = null
        audioChosen = false
        subChosen = false
        audioTracks = JSONArray()
        embeddedSubs = JSONArray()
        alternatives = JSONArray()
        nextEpisode = null
        epSeason = 0
        currentSourceLabel = ""
        durationMs = 0L
        timelineOffsetMs = 0L
        startRungPending = false
        startRungLocked = false
        forcedRungHeight = 0
        seekLine.fraction = 0f
        seekLine.buffered = 0f
        scrubClear?.let { handler.removeCallbacks(it) }
        scrubClear = null
        seekLine.targetMs = -1L
        hideNextCard()
        hideUndo()
        clearError()
        updateHeader()
        paintChips()
        paintTransport(false)
        updatePlayLabel()
        showChrome(focus = true)
        showCenter("Tuning…", true)
        requestSubs(spec)
        resolvePlay(spec, 0L, WARM_TRIES, null, cause = "live")
    }

    private fun showZapBadge(item: Item, at: Int = -1) {
        val number = item.live?.number ?: 0
        val text = buildString {
            if (number > 0) append(number).append("  ·  ")
            append(item.title)
            // "of 358" is the fact the viewer is missing while they press the key for the fourth time:
            // how far the wall actually goes, and where this channel sits in it.
            if (at >= 0 && liveChannels.size > 1) append("   ").append(at + 1).append(" of ").append(liveChannels.size)
        }
        setStatus(text)
    }

    // =========================================================================================
    // progress
    // =========================================================================================

    private fun tick() {
        if (isFinishing || isDestroyed) return
        updatePosition()
        updateSkip()
        val p = player ?: return
        maybeReleaseStartRung()
        watchCushion(p)
        if (p.isPlaying) {
            val now = SystemClock.elapsedRealtime()
            if (now >= nextProgressAt) {
                nextProgressAt = now + progressPostMs
                // Live takes the same cadence and posts its watch-time delta; saveProgress routes
                // on the live flag itself.
                saveProgress(force = false)
            }
        }
    }

    /**
     * The distance between the playhead and the end of what the player is holding, watched while the
     * picture is moving.
     *
     * This is the signal the old logic never looked at, and it is the one that explains "it plays a movie
     * in chunks and keeps buffering after a few minutes". A copy that fails that way is not broken: the
     * host behind it is a little slower than the film, so the cushion drains by a few hundred kilobits a
     * second and the freeze arrives minutes later, when the viewer has already settled in. The 12 s stall
     * check only starts at the freeze. A hub-cushioned copy makes the distance readable — the screen reads
     * RAM at LAN speed while the hub pulls from the host — so a *shrinking* cushion under the floor says
     * the race is being lost while there is still picture to switch on, and the viewer steps down to a
     * lighter copy instead of watching a loading card.
     */
    private fun watchCushion(p: ExoPlayer) {
        if (live || strictSource || pendingSeekTarget >= 0 || playerUsesLocalLadderSeed || recoveryScheduled || failovers >= MAX_FAILOVERS
            || cushionSwitches >= CUSHION_SWITCHES_MAX
        ) {
            return
        }
        if (p.playbackState != Player.STATE_READY || !p.isPlaying) {
            cushionAheadMs = -1L
            cushionFalling = 0
            return
        }
        val ahead = p.bufferedPosition - p.currentPosition
        // Unknown (a live window), or a cushion so full that this sample says nothing yet.
        if (ahead <= 0L || ahead > CUSHION_FLOOR_MS * 6 || (p.duration > 0 && p.bufferedPosition >= p.duration - 500L)) {
            lastLiveFallingTicks = 0
            cushionAheadMs = -1L
            cushionFalling = 0
            return
        }
        val prev = cushionAheadMs
        cushionAheadMs = ahead
        if (prev < 0L || ahead > CUSHION_FLOOR_MS) {
            cushionFalling = 0
            lastLiveCushionMs = ahead
            lastLiveFallingTicks = 0
            return
        }
        // Only a real decline counts. Half a second of playback consumes 500 ms of cushion, so a source
        // keeping pace shows a roughly flat line and a source winning it shows a rising one.
        if (ahead < prev - 150L) cushionFalling++ else cushionFalling = 0
        // Kept across the freeze this ends in: once the picture stops, [cushionAheadMs] is cleared, and
        // this is the only surviving record of whether the copy was losing the race before it froze.
        lastLiveCushionMs = ahead
        lastLiveFallingTicks = cushionFalling
        if (cushionFalling < CUSHION_FALL_TICKS) return
        cushionFalling = 0
        cushionAheadMs = -1L
        cushionSwitches++
        recoveryScheduled = true
        quietOrCenter(
            if (lowerAlternative() != null) "This copy is falling behind — moving to a lighter one…"
            else "This copy is falling behind — trying another one…"
        )
        failoverToNext(preferLower = true)
    }

    /**
     * The intro prompt follows the same rule as the web player: it exists only inside the window the
     * hub marked (`introStartMs`/`introEndMs`), defaulting to the last 90 s before the marked end. With
     * no window it stays gone rather than guessing.
     */
    private fun updateSkip() {
        val chip = skipChip ?: return
        val p = player ?: return
        if (introEndMs <= 0L || !p.isPlaying) {
            if (chip.visibility == View.VISIBLE) hideSkip()
            return
        }
        val pos = filmPosition(p)
        val start = if (introStartMs > 0L) introStartMs else (introEndMs - 90_000L).coerceAtLeast(0L)
        val inside = pos >= start && pos < introEndMs
        if (inside && chip.visibility != View.VISIBLE) {
            chip.visibility = View.VISIBLE
            // With the transport hidden the prompt is the only actionable thing on screen; give it the
            // ring so one OK press skips instead of pausing.
            if (!controlsVisible() && currentFocus == null) {
                chip.post { if (chip.isShown && currentFocus == null) chip.requestFocus() }
            }
        } else if (!inside && chip.visibility == View.VISIBLE) {
            hideSkip()
        }
    }

    private fun skipIntro() {
        if (introEndMs <= 0L) return
        seekToFilm(introEndMs)
        hideSkip()
    }

    private fun hideSkip() {
        val chip = skipChip ?: return
        val had = chip.hasFocus()
        chip.visibility = View.GONE
        if (had) {
            if (controlsVisible()) playButton.post { if (!playButton.hasFocus()) playButton.requestFocus() }
            else currentFocus?.clearFocus()
        }
    }

    private fun saveProgress(force: Boolean) {
        // A ScenixTube clip's playhead belongs to the tube library on this television, not to the hub's
        // Continue row: posting a YouTube id to /progress would file a film the hub has never heard of.
        if (tubeVideoId.isNotBlank()) { saveTubeProgress(force); return }
        // Bank watch time under WHATEVER is loaded now, before any identity churn below can route a
        // flush to the wrong channel.
        if (live || loadedAnswer?.optBoolean("live", false) == true) flushLiveWatch()
        // The playhead belongs to what the player is actually holding, not to a request that is still
        // in flight. Without this, a Next press could write the old episode's position under the new
        // episode's identity for the seconds the hub takes to answer.
        val spec = loadedSpec ?: return
        if (live || (loadedAnswer?.optBoolean("live", false) == true)) {
            // A live channel has no playhead to carry, but it DOES have watch time: without this the
            // hub never learns that an evening of zapping happened — no last-channel, no watched
            // history, no honest Continue row. The delta is only counted while a frame is moving, and
            // posted as an additive `watchMs` (core/store.js adds it; the max-semantics watchedMs
            // stays for files).
            val delta = flushLiveWatch()
            if (delta <= 0L) return
            api.progress(JSONObject()
                .put("identity", spec.identity)
                .put("profile", profileId)
                .put("type", spec.type)
                .put("title", loadedTitle.ifBlank { spec.title })
                .put("watchMs", delta))
            return
        }
        val p = player ?: return
        val pos = playhead(p)
        if (pos <= 0L) {
            // The first ready callback can land at 0:00. Sample again on the next tick so a short
            // watch gets into the profile as soon as the playhead actually begins moving.
            nextProgressAt = 0L
            return
        }
        // build 96 loop: while the cold-swarm fallback runs below the saved spot, posting this run's
        // playhead would overwrite the very resume point we are protecting. Hold those writes; the
        // moment the viewer passes the spot (or seeks past it), normal saving resumes by itself.
        if (resumeFallback && resumeHeldMs > 0L && pos < resumeHeldMs - 60_000) {
            nextProgressAt = 0L
            return
        }
        // Viewer passed the held spot (or seeks past it): the hold has done its job, release it.
        if (resumeFallback && resumeHeldMs > 0L) {
            resumeFallback = false
            resumeHeldMs = 0L
        }
        if (pos == lastSavedPosition) return
        val dur = fullDuration(p)
        maxPosition = maxOf(maxPosition, pos)
        lastSavedPosition = pos
        val body = JSONObject()
            .put("identity", spec.identity)
            .put("profile", profileId)
            .put("type", spec.type)
            .put("title", loadedTitle.ifBlank { spec.title })
            .put("positionMs", pos)
            .put("durationMs", dur.coerceAtLeast(0L))
            .put("watchedMs", maxPosition)
        // Name the copy this screen is actually reading. /progress used to answer every screen with
        // stats about "whichever watched copy the hub touched last" — on two simultaneous screens one
        // viewer's starved buffer downgraded the other's healthy stream. The url is what the hub
        // handed this player (its proxy, its buffer, or the direct link it cushioned), so the hub can
        // look up THIS copy's numbers.
        loadedAnswer?.optString("url")?.takeIf { it.isNotBlank() }?.let { body.put("stream", it) }
        loadedAnswer?.optJSONObject("torrent")?.optString("hash")
            ?.takeIf { it.isNotBlank() }?.let { body.put("hash", it) }
        if (spec.season > 0 && spec.episode > 0) {
            body.put("season", spec.season).put("episode", JSONObject()
                .put("season", spec.season)
                .put("episode", spec.episode)
                .put("title", loadedAnswer?.optJSONObject("episode")?.let { str(it, "title") }.orEmpty()))
        }
        api.progress(body) { answer, error ->
            if (error != null && loadedSpec == spec && lastSavedPosition == pos) {
                lastSavedPosition = -1L
            }
            val peers = answer?.optInt("peers", -1) ?: -1
            if (peers >= 0 && peers != peerCount) {
                peerCount = peers
                runOnUiThread { paintChips() }
            }
        }
    }

    /**
     * Bank and return the live watch time accumulated since the last call. Counting runs from the
     * last moment a frame was moving: a feed that stops mid-evening stops earning watch time right
     * then, rather than at the next heartbeat.
     */
    private fun flushLiveWatch(): Long {
        val p = player
        val watching = p != null && p.isPlaying
        val now = SystemClock.elapsedRealtime()
        if (watching && liveWatchBaseAt == 0L) liveWatchBaseAt = now
        if (!watching && liveWatchBaseAt > 0L) liveWatchMs += now - liveWatchBaseAt
        if (watching) liveWatchBaseAt = now
        val delta = liveWatchMs
        liveWatchMs = 0L
        return delta
    }

    private fun finishToDetail() {
        saveProgress(force = true)
        player?.pause()
        if (tubeVideoId.isNotBlank()) {
            val home = if (app.theme.homeLayout.hero == HomeLayoutSpec.Hero.FOCUSED_HUB) {
                Intent(this, ShelfActivity::class.java)
                    .putExtra(ShelfActivity.EXTRA_PROFILE, profileId)
                    .putExtra(ShelfActivity.EXTRA_ZONE, ShelfActivity.ZONE_TUBE)
                    .putExtra(ShelfActivity.EXTRA_TUBE_HOME, true)
            } else {
                Intent(this, YouTubeActivity::class.java)
                    .putExtra(YouTubeActivity.EXTRA_PROFILE, profileId)
                    .putExtra(YouTubeActivity.EXTRA_TUBE_HOME, true)
            }
            home.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            startActivity(home)
        }
        finish()
    }

    // =========================================================================================
    // keys
    // =========================================================================================

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        val down = event.action == KeyEvent.ACTION_DOWN

        if (code == KeyEvent.KEYCODE_BACK) {
            if (!down) return true
            if (volumeShowing) {
                closeVolume()
                return true
            }
            if (panel != null) {
                closeMenu()
                return true
            }
            // BACK out of the up-next strip is one step, not an exit: the ring goes back to the transport
            // and the film stays. Only a press from the transport itself leaves the player.
            if (tubeNextHasFocus()) {
                leaveTubeNextRail()
                return true
            }
            if (engineWait) {
                // Back out of a copy still being fetched from its peers. The generation guard is what keeps
                // those bytes from starting playback behind the viewer's back a few seconds later; without it
                // the detail screen ends up with a player that began on its own.
                Log.i("ScenixPlayer", "left a copy mid-fetch from its peers")
                requestGen++
            }
            finishToDetail()
            return true
        }

        // The volume card owns the D-pad while it is open: LEFT/RIGHT trims, OK mutes, and Up puts
        // the ring back on the speaker pill. Both halves of each press are consumed so the slider
        // cannot also move focus or activate behind the card.
        if (volumeShowing) {
            val handled = when (code) {
                KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT,
                KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN,
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER,
                KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_SPACE -> true
                else -> false
            }
            if (handled) {
                if (down) when (code) {
                    KeyEvent.KEYCODE_DPAD_LEFT -> adjustVolume(-0.05f)
                    KeyEvent.KEYCODE_DPAD_RIGHT -> adjustVolume(0.05f)
                    KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> closeVolume()
                    else -> toggleMute()
                }
                return true
            }
        }

        if (tubeNextHasFocus()) {
            when (code) {
                KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    if (down) moveTubeNextTile(if (code == KeyEvent.KEYCODE_DPAD_LEFT) -1 else 1)
                    return true
                }
                KeyEvent.KEYCODE_DPAD_UP -> {
                    if (down) leaveTubeNextRail()
                    return true
                }
                KeyEvent.KEYCODE_DPAD_DOWN -> return true
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER,
                KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_SPACE -> {
                    if (!down) tubeNextRail?.findViewHolderForAdapterPosition(tubeNextPosition)
                        ?.itemView?.performClick()
                    return true
                }
            }
        }

        // Any input wakes the chrome. A direction/OK pressed while it is hidden is consumed so it does
        // not also land on a control that was not on screen when the viewer pressed it; a media key or
        // channel key still acts at once, because that is what those keys are for.
        val wasHidden = !controlsVisible() || (tubeVideoId.isNotBlank() && !chromeUp)
        if (down && code == KeyEvent.KEYCODE_DPAD_UP && event.repeatCount > 0 &&
            tubeVideoId.isNotBlank() && (wasHidden || currentFocus === seekLine)) return true
        if (down && wasHidden) {
            val ok = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER ||
                code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_SPACE
            // An intro prompt with the ring on it owns OK; this is a skip, not a pause.
            if (ok && skipChip?.visibility == View.VISIBLE && skipChip?.isFocused == true) {
                skipIntro()
                return true
            }
            val direction = code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT ||
                code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN
            showChrome(focus = false)
            // The transport's contract: a direction press on a clean picture reveals the chrome and puts
            // the ring on the timeline (a live channel has none, so there it lands on Play).
            if (direction) {
                val target = if (live) playButton else seekLine
                if (!target.requestFocus()) focusSoon(target)
                return true
            }
            // On a television, OK while the picture is clean means "pause", not "show me the chrome
            // so I can press OK again". The chrome comes up with the ring already on Pause.
            if (ok) {
                togglePlay()
                return true
            }
            if (!isMediaKey(code)) return true
        } else if (down) {
            armHide()
        }

        if (down) {
            when (code) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> {
                    togglePlay(); return true
                }
                KeyEvent.KEYCODE_MEDIA_PLAY -> {
                    player?.playWhenReady = true; updatePlayLabel(); return true
                }
                KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                    player?.pause(); saveProgress(force = true); updatePlayLabel(); return true
                }
                KeyEvent.KEYCODE_MEDIA_REWIND -> {
                    if (!live) seekBy(-seekBackMs); return true
                }
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                    if (!live) seekBy(seekForwardMs); return true
                }
                KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_CHANNEL_UP -> {
                    if (live) zap(1) else if (nextEpisode != null) playNext()
                    return true
                }
                KeyEvent.KEYCODE_MEDIA_PREVIOUS, KeyEvent.KEYCODE_CHANNEL_DOWN -> {
                    if (live) zap(-1) else seekToFilm(0)
                    return true
                }
                KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    if (panelKind == SheetKind.EPISODES) {
                        val delta = if (code == KeyEvent.KEYCODE_DPAD_LEFT) -1 else 1
                        if (moveEpisodeSeason(delta)) return true
                    }
                    if (panel == null) {
                        val dir = if (code == KeyEvent.KEYCODE_DPAD_LEFT) -1 else 1
                        // At rest (chrome hidden) the remote is a television remote: left/right zaps a
                        // live feed and seeks a film. With the chrome up, left/right walks the row so
                        // Audio and Subtitles stay reachable on a channel too.
                        if (wasHidden) {
                            if (live) zap(dir) else seekBy(if (dir < 0) -seekBackMs else seekForwardMs)
                            return true
                        }
                        if (!live && currentFocus === seekLine) {
                            seekBy(if (dir < 0) -seekBackMs else seekForwardMs)
                            return true
                        }
                    }
                }
                KeyEvent.KEYCODE_DPAD_DOWN -> {
                    if (panel == null && !wasHidden) {
                        if (transport.handleKey(code, down, chromeVisible = true)) return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_UP -> {
                    if (panel == null && transport.handleKey(
                            code, down, chromeVisible = !wasHidden, dismissAtTop = tubeVideoId.isNotBlank(),
                        )) return true
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    // =========================================================================================
    // drawing / formatting
    // =========================================================================================

    private fun isMediaKey(code: Int): Boolean = when (code) {
        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK,
        KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE,
        KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD,
        KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_PREVIOUS,
        KeyEvent.KEYCODE_CHANNEL_UP, KeyEvent.KEYCODE_CHANNEL_DOWN -> true
        else -> false
    }


    // =========================================================================================
    // drawing / formatting
    // =========================================================================================

    /** The thin line under the title mark that fills while a copy is prepared. */
    private inner class PreloadLine(context: android.content.Context) : View(context) {
        var progress = 0f
            set(value) {
                val v = value.coerceIn(0f, 1f)
                if (field != v) { field = v; invalidate() }
            }
        private val track = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.argb(0x4D, 255, 255, 255)
        }
        private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = playerAccent }

        override fun onDraw(canvas: Canvas) {
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0f || h <= 0f) return
            val r = h / 2f
            canvas.drawRoundRect(0f, 0f, w, h, r, r, track)
            val fw = (w * progress).coerceAtLeast(if (progress > 0f) h else 0f)
            if (fw > 0f) canvas.drawRoundRect(0f, 0f, fw, h, r, r, fill)
        }
    }

    /**
     * The volume card's bar. No separate seek semantics: LEFT/RIGHT on the remote is handled by the
     * activity, which moves [level]; this view only mirrors the session's trim and handles a click
     * (an air-mouse or touch panel) as mute.
     */
    private inner class VolumeSlider(context: android.content.Context) : View(context) {
        var level = 1f
            set(value) {
                if (field != value) { field = value; invalidate() }
            }
        var muted = false
            set(value) {
                if (field != value) { field = value; invalidate() }
            }
        private val track = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(0x4D, 255, 255, 255) }
        private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = playerAccent }
        private val knob = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = playerAccent }

        override fun onDraw(canvas: Canvas) {
            val cy = height / 2f
            val w = width.toFloat()
            val bar = theme.px(if (isFocused) 10f else 7f).toFloat()
            val r = bar / 2f
            canvas.drawRoundRect(0f, cy - bar / 2f, w, cy + bar / 2f, r, r, track)
            val shown = if (muted) 0f else level
            if (shown > 0f) {
                canvas.drawRoundRect(0f, cy - bar / 2f, w * shown, cy + bar / 2f, r, r, fill)
            }
            val knobR = theme.px(if (isFocused) 13f else 9f).toFloat()
            if (w > knobR * 2f) {
                val x = (w * level).coerceIn(knobR, w - knobR)
                canvas.drawCircle(x, cy, knobR + theme.px(2f), track)
                canvas.drawCircle(x, cy, knobR, knob)
            }
        }
    }

    /** One clock for the bar and the seek bubble: the component owns the format. */
    private fun clock(ms: Long): String = TubeTransport.clockText(ms)

    private fun formatSpeed(v: Float): String =
        if (kotlin.math.abs(v - 1f) < 0.01f) "1×"
        else (if (v == v.toInt().toFloat()) v.toInt().toString() else v.toString()) + "×"

    private fun trackWords(t: JSONObject?): String {
        if (t == null) return "Track"
        val lang = str(t, "language").ifBlank { str(t, "lang") }
        val title = str(t, "title")
        val codec = codecName(str(t, "codec"))
        // build 94: the row leads with the LANGUAGE NAME, in this order of truth - a languageName the
        // hub already resolved, then a language code through [langName], then the title only when the
        // track states neither. A probe stamps the ripping site's domain onto some track titles
        // ("www.Bolly4u.org"); that is provenance, not a name, so a domain-shaped title never becomes
        // the head and never rides along as an extra beside the language.
        val given = str(t, "languageName")
        val domainish = Regex("^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}(?:/.*)?$",
            RegexOption.IGNORE_CASE)
        val named = title.ifBlank { "" }.takeIf { it.isNotBlank() && !domainish.matches(it) }.orEmpty()
        val head = if (given.isNotBlank()) given
            else if (lang.isNotBlank()) langName(lang)
            else named.ifBlank { "Track" }
        val extra = named.takeIf { !it.equals(head, true) }.orEmpty()
        return listOf(head, extra, codec).filter { it.isNotBlank() }.joinToString(" · ")
    }

    /**
     * A source row leads with what the viewer compares copies by: the resolution in initials, then
     * the copy's own name. The hub's label is a file's name, and a file named `Titan VII - Direct
     * MP4` says nothing about being 1080p — the size and the service ride on the row's note.
     *
     * The band is searched FOR, never demanded of a whole field: a scraped release name states its
     * resolution mid-string ("HDTC HIndi 1080p 2.2GB"), and a test that required the entire label
     * to be nothing but "1080p" left exactly those rows blank. Dedicated fields are trusted first;
     * the release name itself is searched last.
     */
    private fun sourceWords(src: JSONObject?): String {
        if (src == null) return "Auto"
        val label = str(src, "label")
        val provider = str(src, "provider")
        // Any field may spell the resolution anywhere inside it, so each field is searched in order
        // of trust: a dedicated resolution, the band the ladder filed the copy under, a quality tag,
        // and the release name last. The capture keeps its "p" so the row reads "1080P", and a size
        // token like "2.2GB" is never mistaken for a resolution.
        val resolution = listOf(str(src, "resolution"), str(src, "playlistQuality"),
            str(src, "quality"), label)
            .mapNotNull { Regex("(\\d{3,4})p", RegexOption.IGNORE_CASE).find(it)
                ?.groupValues?.get(1)?.let { h -> h + "p" } }
            .firstOrNull()
            ?.uppercase(java.util.Locale.US)
            .orEmpty()
        // The hub often uses the quality as both the label and the quality ("480p · 480p" on a
        // YouTube copy). Never print the same word twice on one row.
        // The label often opens with the same resolution ("480p · 155 MB"). Strip that prefix so the
        // row reads "480P · 155 MB", not "480P · 480p · 155 MB"; the initials stay uppercase.
        // A scraped copy carries two names for itself: the band the ladder filed it under, and the release
        // name the playlist was read from. The band is what a viewer compares ("1080P"); the release name is
        // the part that says *which* 1080p this is, and it now arrives in its own field (`playlistQuality`)
        // instead of being inferred from a filename we were treating as a label. `label` then `provider` stay
        // behind it, because a backend that never grew the new key must not end up with a blank row.
        val scraped = str(src, "playlistQuality")
        // The label or release name often opens with the same resolution ("480p · 155 MB", "720p_WEB_DL").
        // Strip that prefix — dots and underscores included, since release names are written with them — so
        // the row reads "1080P · BluRay" rather than "1080P · 1080p BluRay"; the initials stay uppercase.
        // The band can also sit mid-name ("HDTC HIndi 1080p 2.2GB"): strip that spelling as well, so the
        // row reads "1080P · HDTC HIndi 2.2GB" and never states the band twice.
        val name = listOf(scraped, label).firstOrNull { it.isNotBlank() }.orEmpty()
            .replaceFirst(Regex("(?i)^\\d{3,4}p\\s*[·|/\\-:.]?\\s*"), "")
            .ifBlank { label }
            .ifBlank { provider }
            .ifBlank { "" }
            .let { stripped ->
                if (resolution.isBlank()) stripped
                else stripped.replaceFirst(
                    Regex("(?i)" + Regex.escape(resolution) + "\\s*[·|/\\-:.]?\\s*"), "")
            }
        val parts = arrayListOf<String>()
        if (resolution.isNotBlank()) parts.add(resolution)
        if (name.isNotBlank() && parts.none { it.equals(name, true) }) parts.add(name)
        if (parts.isEmpty()) parts.add(provider.ifBlank { "Copy" })
        return parts.joinToString(" · ")
    }

    /** The right-hand note on a source row: who serves it and how big it is, not the ranking essay. */
    private fun sourceNote(src: JSONObject): String {
        val provider = str(src, "provider")
        val size = src.optLong("sizeBytes", 0L)
        val mode = str(src, "mode")
        val parts = arrayListOf<String>()
        if (provider.isNotBlank()) parts.add(provider.replaceFirstChar { it.uppercase() })
        if (size > 0) parts.add(sizeWords(size))
        if (mode.isNotBlank() && !mode.equals("direct", true)) parts.add(mode)
        // The hub keeps a copy whose own name is a different release on the list, flagged, because a
        // provider mislabels real files and the viewer is the only one who can tell the two apart.
        if (src.optBoolean("mislabeled", false)) parts.add("its name is another title")
        return parts.joinToString(" · ")
    }

    private fun sizeWords(bytes: Long): String {
        val gb = bytes / (1024.0 * 1024.0 * 1024.0)
        if (gb >= 0.95) return String.format(java.util.Locale.US, "%.1f GB", gb)
        val mb = bytes / (1024.0 * 1024.0)
        return String.format(java.util.Locale.US, "%.0f MB", mb)
    }

    private fun qualityWord(label: String): String {
        if (label.isBlank()) return ""
        val m = Regex("(\\d{3,4}p)").find(label)
        if (m != null) return m.groupValues[1]
        return label.substringBefore(" · ").take(18)
    }

    private fun langName(code: String): String {
        if (code.isBlank()) return "Unknown"
        return LANG_NAMES[code.lowercase()] ?: code.uppercase()
    }

    private fun subtitleMime(format: String, url: String): String {
        val ext = format.lowercase().ifBlank {
            url.substringBefore('?').substringAfterLast('.', "").lowercase()
        }
        when (ext) {
            "ass", "ssa" -> return MimeTypes.TEXT_SSA
            "vtt", "webvtt" -> return MimeTypes.TEXT_VTT
            "ttml", "dfxp" -> return MimeTypes.APPLICATION_TTML
            "srt", "sub" -> return MimeTypes.APPLICATION_SUBRIP
        }
        // An extension-less signed URL still usually says what it is somewhere in its path or query
        // (?fmt=vtt, /subs/movie.ass?token=…). Guessing SubRip for a WebVTT or ASS sidecar renders
        // nothing or garbage, so look for the word before falling back to it.
        val hay = url.lowercase()
        when {
            Regex("""\bwebvtt\b|\.vtt\b|[_=]vtt\b""").containsMatchIn(hay) -> return MimeTypes.TEXT_VTT
            Regex("""\bass\b|\.ass\b|[_=]ass\b|\bssa\b""").containsMatchIn(hay) -> return MimeTypes.TEXT_SSA
            Regex("""\bttml\b|\bdfxp\b""").containsMatchIn(hay) -> return MimeTypes.APPLICATION_TTML
        }
        return MimeTypes.APPLICATION_SUBRIP
    }

    // =========================================================================================
    // extras
    // =========================================================================================

    companion object {
        internal fun tubeIntent(ctx: Context, profileId: String, item: Item, resume: Boolean = false): Intent {
            val startAt = if (resume) TubeLibrary.positionFor(ctx, profileId, item.identity)?.positionMs else null
            return Intent(ctx, PlayerActivity::class.java)
                .putExtra(EXTRA_PROFILE, profileId)
                .putExtra(EXTRA_IDENTITY, item.identity)
                .putExtra(EXTRA_TYPE, "video")
                .putExtra(EXTRA_TITLE, item.title)
                .putExtra(EXTRA_POSTER, item.poster)
                .putExtra(EXTRA_BACKDROP, item.backdrop)
                .putExtra(EXTRA_TUBE, true)
                .putExtra(EXTRA_TUBE_PROFILE, profileId)
                .putStringArrayListExtra(EXTRA_TUBE_ALTERNATES, ArrayList(item.tubeAlternateVideoIds))
                .putExtra(EXTRA_POSITION_MS, startAt?.takeIf { it > 5_000L } ?: 0L)
        }

        const val EXTRA_PROFILE = "profile"
        const val EXTRA_IDENTITY = "identity"
        const val EXTRA_TYPE = "type"
        const val EXTRA_TITLE = "title"
        const val EXTRA_SEASON = "season"
        const val EXTRA_EPISODE = "episode"
        const val EXTRA_FROM_START = "fromStart"
        const val EXTRA_POSITION_MS = "positionMs"
        const val EXTRA_MATURITY = "maturity"
        const val EXTRA_POSTER = "poster"
        const val EXTRA_BACKDROP = "backdrop"
        const val EXTRA_LOGO = "logo"
        const val EXTRA_ADVISORIES = "advisories"
        const val EXTRA_PREVIEW = "preview"
        const val EXTRA_PREVIEW_STATE = "previewState"
        const val EXTRA_THEME = "theme"
        /**
         * Set when the title being opened belongs to ScenixTube rather than the household's library. The
         * play answer for a YouTube clip is not the hub's to give: it comes from the tube plug-in, with the
         * television envelope and a signed URL that only honours bounded ranges. Everything else about this
         * screen — the scrubber, the chips, the resume, the failover, the auto-hide — is the same screen.
         *
         * Owner ruling 2026-11-22: one player, not two. A second inline player in the tube page is how the
         * same feature set drifted apart in the first place.
         */
        const val EXTRA_TUBE = "tube"
        const val EXTRA_TUBE_ALTERNATES = "tubeAlternates"
        const val EXTRA_TUBE_PROFILE = "tubeProfile"
        /** Copies the tube resolve may hand this screen before it gives up, same budget as the tube page. */
        private const val TUBE_TRIES = 5
        private const val TUBE_QUALITY_START_MS = 4_000L
        /**
         * How many of YouTube's own suggestions the strip under the transport asks for. One screenful of
         * tiles at the pack's own count; more would only make the band longer than a remote can love.
         */
        private const val TUBE_NEXT_TILES = 12
        /** See ensureTubeNextRail: the suggestions shelf is gated off while the transport is being proven. */
        private const val TUBE_NEXT_RAIL_ENABLED = true
        /** The strip's row id, so a card can say which shelf it belongs to. */
        private const val TUBE_NEXT_ROW = "tube-next"
        /** The television envelope, exactly as the tube page sends it for a media byte. */
        private const val TUBE_UA =
            "Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) " +
                "Chrome/79.0.3945.93 Safari/537.36 Cobalt/20.lts.0"

        private const val TAG = "ScenixPlayer"
        /**
         * The ordered audio preference per profile, held for this process. An episode roll or a Quality
         * switch is the same household with the same tastes, and making them wait on a network round trip
         * before the first frame is a worse film for it; the setting is still re-read on every open, so a
         * change made under Settings lands the next time Play is pressed.
         */
        private val audioPrefCache = HashMap<String, List<String>>()
        /** The same for subtitles: one household, two track types, and neither should wait on a round trip. */
        private val subPrefCache = HashMap<String, List<String>>()
        private const val STALL_AFTER_MS = 12_000L
        /**
         * The cushion the drain watchdog acts under: picture the player holds, in ms, below which the
         * copy is worth leaving — as long as holding less of it is a *trend* and not a seek. Ten seconds
         * of film is what a switch to another copy costs, so acting here means the viewer never sees the
         * loading card this used to end in.
         */
        private const val CUSHION_FLOOR_MS = 12_000L
        /** 500 ms ticks of monotonic decline before the copy is judged to be losing the race. */
        private const val CUSHION_FALL_TICKS = 8
        /** A viewer may be moved down twice for a shrinking cushion; after that the menu is theirs. */
        private const val CUSHION_SWITCHES_MAX = 2
        /**
         * How many times a warming answer is asked again. A cold torrent's file list comes from the
         * swarm and a hub that is already streaming may take half a minute to produce it; measured on
         * the household box, copies still reading their metadata at the tenth ask often started at the
         * twelfth or thirteenth - giving up earlier traded a patient spinner for a failover onto an
         * even colder copy that pays the whole walk again. A dead copy is not retried at all.
         */
        private const val WARM_TRIES = 14
        /**
         * Extra asks granted while — and only while — the hub's answer still says it is warming.
         * Measured on the live hub (2026-12-09): a cold title answered twenty straight "warming"
         * over ninety-seven seconds, the app's fixed budget ran out, and the viewer got the error
         * card "This copy is still being prepared" although the hub was one warm poll away from the
         * copy. The extension is a countdown into negatives on the same retry counter, so a terminal
         * refusal or a playable address still leaves the warming branch at once.
         */
        private const val WARM_EXTENDED_TRIES = 20
        private const val MAX_FAILOVERS = 3
        /** How many times the live wall is asked for after it answers empty. */
        private const val LIVE_RING_TRIES = 3

        /**
         * The peer count at which a stated swarm earns the healthy tone in the quality sheet. The
         * seat-ordering bounds in [SeatLiveness] rank copies for picking, not colours, so the
         * rendering band lives with the menu code that draws it.
         */
        private const val PEER_GREEN_MIN = 5
        private val SPEEDS = listOf(0.5f, 0.75f, 1f, 1.25f, 1.5f, 1.75f, 2f)

        private val LANG_NAMES = mapOf(
            "en" to "English", "hi" to "Hindi", "ta" to "Tamil", "te" to "Telugu",
            "es" to "Spanish", "fr" to "French", "de" to "German", "it" to "Italian",
            "ja" to "Japanese", "ko" to "Korean", "zh" to "Chinese", "ru" to "Russian",
            "ar" to "Arabic", "pt" to "Portuguese", "cs" to "Czech", "da" to "Danish",
            "nl" to "Dutch", "fi" to "Finnish", "no" to "Norwegian", "pl" to "Polish",
            "sv" to "Swedish", "tr" to "Turkish", "uk" to "Ukrainian", "he" to "Hebrew",
            "el" to "Greek", "hu" to "Hungarian", "ro" to "Romanian", "sk" to "Slovak",
            "sl" to "Slovenian", "hr" to "Croatian", "sr" to "Serbian", "bg" to "Bulgarian",
            "ca" to "Catalan", "et" to "Estonian", "lv" to "Latvian", "lt" to "Lithuanian",
            "ms" to "Malay", "tl" to "Tagalog", "fa" to "Persian", "id" to "Indonesian",
            "th" to "Thai", "vi" to "Vietnamese",
            "pob" to "Portuguese (BR)",
            "hin" to "Hindi", "eng" to "English", "tam" to "Tamil", "tel" to "Telugu",
            "pan" to "Punjabi", "ben" to "Bengali", "mar" to "Marathi", "guj" to "Gujarati",
            "kan" to "Kannada", "mal" to "Malayalam", "urd" to "Urdu", "spa" to "Spanish",
            "fre" to "French", "fra" to "French", "ger" to "German", "deu" to "German",
            "ita" to "Italian", "jpn" to "Japanese", "kor" to "Korean", "chi" to "Chinese",
            "zho" to "Chinese", "rus" to "Russian", "ara" to "Arabic", "por" to "Portuguese",
            "cze" to "Czech", "ces" to "Czech", "dan" to "Danish", "dut" to "Dutch",
            "nld" to "Dutch", "ell" to "Greek", "gre" to "Greek", "fin" to "Finnish",
            "heb" to "Hebrew", "hun" to "Hungarian", "ice" to "Icelandic", "isl" to "Icelandic",
            "ind" to "Indonesian", "nor" to "Norwegian", "pol" to "Polish", "rum" to "Romanian",
            "ron" to "Romanian", "slo" to "Slovak", "slk" to "Slovak", "slv" to "Slovenian",
            "swe" to "Swedish", "tha" to "Thai", "tur" to "Turkish", "ukr" to "Ukrainian",
            "vie" to "Vietnamese", "hrv" to "Croatian", "srp" to "Serbian", "bul" to "Bulgarian",
            "cat" to "Catalan", "est" to "Estonian", "lav" to "Latvian", "lit" to "Lithuanian",
            "may" to "Malay", "msa" to "Malay", "fil" to "Filipino", "tgl" to "Tagalog",
            "per" to "Persian", "fas" to "Persian", "bos" to "Bosnian",
            "mac" to "Macedonian", "mkd" to "Macedonian", "alb" to "Albanian", "sqi" to "Albanian",
        )

        private fun str(o: JSONObject?, name: String, def: String = ""): String =
            if (o == null || o.isNull(name)) def else o.optString(name, def)
    }
}
