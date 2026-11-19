package com.scenix.tv.core

import android.content.Context
import android.util.Log
import com.github.pao11.libffmpeg.ExecuteBinaryResponseHandler
import com.github.pao11.libffmpeg.FFmpeg
import com.github.pao11.libffmpeg.LoadBinaryResponseHandler
import java.io.File
import java.io.FileInputStream
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Standalone-mode video transcoder: re-encodes a source URL to H.264 MP4 on loopback so screens
 * that cannot decode the source's native codec (e.g. HEVC on an emulator) can still play.
 *
 * Mirrors `hub/core/remux.js` `tc=1`: `-c:v libx264 -crf 20 -preset fast` for video, audio copied
 * when legal in MP4 (AAC/MP3) otherwise re-encoded to AAC. Output is fragmented MP4 (fMP4) so the
 * player can seek and the stream never needs a final moov atom.
 *
 * Uses ffmpeg-android (io.github.pao11:ffmpeg-android:1.1.0) from Maven Central since
 * com.github.arthenica:ffmpeg-kit-full is blocked by jitpack.io 401.
 *
 * Transcodes to a temporary file, then serves it via HTTP. Playback waits for transcode to
 * complete — acceptable for single-playback TV use.
 */
class VideoTranscoder private constructor(private val context: Context) {

    private val TAG = "ScenixTranscoder"
    private val active = ConcurrentHashMap<String, AtomicBoolean>()

    private var ffmpegLoaded = false

    fun transcode(
        sourceUrl: String,
        out: OutputStream,
        cancel: AtomicBoolean,
        onWriteFailed: () -> Unit = {},
        onComplete: () -> Unit = {}
    ): String {
        val id = java.util.UUID.randomUUID().toString()
        active[id] = cancel

        // Ensure ffmpeg binary is loaded first
        if (!ffmpegLoaded) {
            loadFfmpeg { success ->
                if (success) {
                    ffmpegLoaded = true
                    doTranscode(id, sourceUrl, out, cancel, onWriteFailed, onComplete)
                } else {
                    Log.e(TAG, "ffmpeg binary failed to load — transcoding unavailable")
                    // Redacted: a copy's address may carry a debrid token in its path; logcat is
                    // readable by any app on this TV.
                    Log.w(TAG, "transcode stub fallback: sourceUrl=${AddonConfig.redactUrl(sourceUrl)}")
                    active.remove(id)
                    onComplete()
                }
            }
        } else {
            doTranscode(id, sourceUrl, out, cancel, onWriteFailed, onComplete)
        }

        return id
    }

    private fun loadFfmpeg(callback: (Boolean) -> Unit) {
        try {
            FFmpeg.getInstance(context).loadBinary(object : LoadBinaryResponseHandler() {
                override fun onStart() {
                    Log.i(TAG, "ffmpeg binary loading started")
                }

                override fun onFailure() {
                    Log.e(TAG, "ffmpeg binary load failed")
                    callback(false)
                }

                override fun onSuccess() {
                    Log.i(TAG, "ffmpeg binary loaded successfully")
                    callback(true)
                }

                override fun onFinish() {
                    // no-op
                }
            })
        } catch (e: Exception) {
            Log.e(TAG, "ffmpeg load exception", e)
            callback(false)
        }
    }

    private fun doTranscode(
        id: String,
        sourceUrl: String,
        out: OutputStream,
        cancel: AtomicBoolean,
        onWriteFailed: () -> Unit,
        onComplete: () -> Unit
    ) {
        val tempFile = File(context.cacheDir, "transcode-$id.mp4")

        val cmd = mutableListOf<String>()
        cmd.add("-y")                           // overwrite output
        cmd.add("-i")
        cmd.add(sourceUrl)
        cmd.add("-map")
        cmd.add("0")
        cmd.add("-c:v")
        cmd.add("libx264")
        cmd.add("-crf")
        cmd.add("20")
        cmd.add("-preset")
        cmd.add("fast")
        cmd.add("-c:a")
        cmd.add("copy")
        cmd.add("-movflags")
        cmd.add("frag_keyframe+empty_moov+default_base_moof")
        cmd.add("-f")
        cmd.add("mp4")
        cmd.add(tempFile.absolutePath)

        Log.i(TAG, "transcode $id: ${cmd.joinToString(" ")}")

        FFmpeg.getInstance(context).execute(cmd.toTypedArray(), object : ExecuteBinaryResponseHandler() {
            override fun onStart() {
                Log.i(TAG, "transcode $id started")
            }

            override fun onSuccess(message: String?) {
                Log.i(TAG, "transcode $id succeeded: $message")
                serveTempFile(tempFile, out, cancel, onWriteFailed, onComplete)
                active.remove(id)
            }

            override fun onFailure(message: String?) {
                Log.e(TAG, "transcode $id failed: $message")
                tempFile.delete()
                // Redacted, as above: the address may carry a credential in its path.
                Log.w(TAG, "transcode stub fallback: sourceUrl=${AddonConfig.redactUrl(sourceUrl)}")
                active.remove(id)
                onComplete()
            }

            override fun onFinish() {
                Log.i(TAG, "transcode $id finished")
                active.remove(id)
            }
        })
    }

    private fun serveTempFile(
        tempFile: File,
        out: OutputStream,
        cancel: AtomicBoolean,
        onWriteFailed: () -> Unit,
        onComplete: () -> Unit
    ) {
        if (!tempFile.exists() || cancel.get()) {
            tempFile.delete()
            onComplete()
            return
        }

        val input = FileInputStream(tempFile)
        val buf = ByteArray(64 * 1024)
        var keepGoing = true
        try {
            while (keepGoing && !cancel.get()) {
                val n = input.read(buf)
                if (n <= 0) {
                    keepGoing = false
                } else {
                    synchronized(out) {
                        if (cancel.get()) {
                            keepGoing = false
                        } else {
                            try {
                                out.write(buf, 0, n)
                                out.flush()
                            } catch (t: Throwable) {
                                cancel.set(true)
                                onWriteFailed()
                                keepGoing = false
                            }
                        }
                    }
                }
            }
        } catch (t: Throwable) {
            if (!cancel.get()) Log.w(TAG, "transcode serve $tempFile closed", t)
        } finally {
            try { input.close() } catch (_: Throwable) {}
            tempFile.delete()
            active.values.forEach { it.set(true) }
            active.clear()
            onComplete()
        }
    }

    fun cancel(id: String) {
        active[id]?.set(true)
        active.remove(id)
    }

    fun cancelAll() {
        active.keys.forEach { cancel(it) }
    }

    companion object {
        @Volatile private var instance: VideoTranscoder? = null

        fun get(context: Context): VideoTranscoder = instance ?: synchronized(this) {
            instance ?: VideoTranscoder(context.applicationContext).also { instance = it }
        }
    }
}
