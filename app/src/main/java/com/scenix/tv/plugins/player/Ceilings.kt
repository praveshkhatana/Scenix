package com.scenix.tv.plugins.player

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLivePlaybackSpeedControl
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Format

/**
 * The ceilings the TV shell shares, in one place, because this app is written for one known TV:
 * Sony BRAVIA, Android 11, armeabi-v7a, 2 GB RAM.
 *
 * The mockup's player readout says "720p · 6.0 Mbps", and that is a hard cap, not a hint — it is
 * what keeps a 4 K source from decoding itself to death on this panel. The numbers live in
 * `res/values/config.xml` (and `theme.json` mirrors them for the overlay text) so a faster TV is a
 * config change, not a code change.
 */
// Media3 marks its builder-based playback tuning APIs unstable. This object is the deliberate
// boundary for those knobs, so callers elsewhere do not inherit that opt-in by accident.
@OptIn(UnstableApi::class)
object Ceilings {

    fun applyDefaults(player: ExoPlayer, app: AppContext) {
        val theme = app.theme
        val params = player.trackSelectionParameters.buildUpon()
            .setMaxVideoSize(theme.playerMaxWidth, theme.playerMaxHeight)
            .setMaxVideoBitrate(theme.playerMaxBitrate)
            .setMinVideoSize(theme.playerMinWidth, theme.playerMinHeight)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, false)
            .build()
        player.trackSelectionParameters = params
    }

    /**
     * Seek increments are fixed when the player is built (media3 has no setter for them afterwards),
     * so the plugin that knows the content hands this to whoever builds the ExoPlayer.
     */
    fun seekIncrements(builder: ExoPlayer.Builder, app: AppContext): ExoPlayer.Builder =
        builder
            .setSeekBackIncrementMs(app.theme.seekBackMs.toLong())
            .setSeekForwardIncrementMs(app.theme.seekForwardMs.toLong())

    /**
     * Live needs its own cushion: media3's default live target is 30 s, and the live channels this
     * television plays come straight off third-party CDNs whose segment writers drift — the playlist
     * then reads 404 at the edge, ExoPlayer drops and re-prepares the video track, and the viewer sees
     * a frozen picture while audio keeps going (measured: video 720x576 → 0x0 → re-init → 0x0).
     * The offset itself is a MediaItem liveConfiguration (see PlayerActivity.buildItem, where the
     * stream's kind is known); this builder part pins the catch-up behaviour: sit on the target, ride
     * out a stall by playing up to 1.12× (inaudible for speech), and step a little further behind on
     * every rebuffer rather than falling off the edge again.
     */
    fun live(builder: ExoPlayer.Builder, app: AppContext): ExoPlayer.Builder = builder
        .setLivePlaybackSpeedControl(
            DefaultLivePlaybackSpeedControl.Builder()
                .setFallbackMinPlaybackSpeed(0.97f)
                .setFallbackMaxPlaybackSpeed(app.theme.playerLiveMaxSpeed.toFloat())
                .setTargetLiveOffsetIncrementOnRebufferMs(5_000L)
                .build()
        )

    /** 30 s behind (rewind without re-requesting) and 120 s ahead, from config/theme. */
    fun loadControl(app: AppContext): DefaultLoadControl {
        val theme = app.theme
        // Start after a short cushion, not a full five seconds: on a cold copy the first frame is the
        // thing the viewer is waiting for. Keep a much larger forward buffer so a slower patch does
        // not immediately drain it, and give a rebuffer a little more room than the first start.
        val playback = theme.playerPlaybackBufferMs.coerceIn(1_500, 3_000)
        val min = theme.playerMinBufferMs.coerceAtLeast(12_000)
        val forward = theme.playerForwardBufferMs.coerceAtLeast(60_000)
        return DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                min,
                forward,
                playback,
                (playback * 2).coerceAtLeast(3_000),
            )
            .setBackBuffer(theme.playerBackBufferMs, true)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
    }

}
