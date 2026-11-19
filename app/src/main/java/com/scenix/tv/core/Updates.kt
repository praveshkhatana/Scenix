package com.scenix.tv.core

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import com.scenix.tv.BuildConfig
import com.scenix.tv.ScenixApp
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Where a newer Scenix build comes from — and what happens when nothing says where.
 *
 * WHAT THIS BUILD IS TOLD (nothing is baked in that belongs to a person):
 *   `scenix.update.repo`    a release host's `owner/repo`, e.g. the project's own repository. Unset
 *                           means unset: an empty string, and this file then polls nobody.
 *   `scenix.update.channel` `stable` (default) or `qa`. A television never installs across channels.
 *   `scenix.update.url`     a complete releases-feed URL for a self-hosted update server, which wins
 *                           over the repo. It is answered in GitHub's JSON shape, because that is what
 *                           a stock release server already emits.
 * These arrive as BuildConfig fields from `app/build.gradle`; the repository ships no default slug, so
 * a factory-fresh install does not phone home to whoever first wrote this code — matching README's
 * promise that the hub never phones home. The household names its own source, or gets an honest
 * "no update source configured" on screen instead of a silent poll against a stranger's account.
 *
 * WHICH SOURCE WINS, in this order (one decision, written down once):
 *   1. The paired hub's published APK — `GET /app/v1/hub/update` answers `apk.versionCode` for the
 *      file it will stream at `?apk=1` (`hub/core/update.js`, published by scripts/publish-apk.mjs).
 *      In hub mode the hub owns this household's builds, so it decides what this television should be
 *      running; a LAN that cannot reach a release host still updates.
 *   2. A releases feed, at the slug the hub itself pulls from (`remote.slug`, read out of its git
 *      origin) — so one machine's configuration, not two independent updaters that can disagree. With
 *      no hub (standalone), the build-time `scenix.update.repo` is used instead.
 *   3. Nothing. Then the Settings row says so.
 *   The hub never downloads an APK from GitHub on the TV's behalf and the TV never pulls the hub: the
 *   hub moves its own checkout (core/update.js), the television moves its own package. They just agree
 *   on where releases live.
 *
 * THE VERSION CONTRACT — every comparison here is an integer:
 *   · the installed code is Android's own (`PackageInfo.versionCode`);
 *   · the hub's answer is `apk.versionCode`, read out of the APK by scripts/publish-apk.mjs with aapt2
 *     and cross-checked against the repository's `VERSION` file;
 *   · a releases feed states it either as `versionCode: N` in the body or as the last integer segment
 *     of the tag — `v0.2-5` means versionCode 5.
 * A commit hash is never compared with anything: it cannot order builds, and it does not exist at all
 * in a tarball or Docker install. A candidate whose code is not above this install's is refused, so a
 * mislabelled release can never downgrade a television, and a build on another channel is reported
 * rather than installed.
 *
 * THE DIGEST CONTRACT — a downloaded APK is checked against a digest the SOURCE published, never
 * against one invented here:
 *   · the hub path is handed `apk.sha256` in its status answer (and the same value rides the download
 *     as `X-Scenix-Sha256`). The hub is this household's trusted source and it always publishes that
 *     digest, so a hub answer with no digest is not a warning but a refusal: a hub that cannot say
 *     what bytes it is serving is either misconfigured or not the hub it claims to be;
 *   · the releases feed reads the asset's own `digest` field, `"sha256:<hex>"`. A feed that publishes
 *     none is downloaded unverified — and says so in the log, because silently treating "no digest" as
 *     "digest matched" is how a tampering path looks identical to a healthy one.
 * Both are compared over the bytes actually written, so a connection that died quietly mid-transfer
 * cannot be offered to the installer as a success. And no download reaches the installer at all
 * unless its signing certificate matches the app that is already running ([installSignatureMatches]),
 * so the file is checked twice: once against the published digest, once against the installed signer.
 *
 * GitHub's API demands a User-Agent and answers anonymous requests for a public repo, so nothing here
 * needs a token beyond the household's own hub token (sent on the hub download so a shared-token hub
 * can serve its own APK).
 */
object Updates {
    private const val TAG = "ScenixUpdate"

    /** What the newest published release amounts to for this device. */
    data class Release(
        val versionCode: Int,
        val title: String,
        val notes: String,
        val apkUrl: String,
        val apkSize: Long,
        /** 'hub' or 'releases' — said out loud in the dialog, because it decides who to believe. */
        val source: String = "releases",
        /** Lowercase hex, verified over the bytes actually downloaded. Empty means unverified. */
        val sha256: String = "",
        /** The hub's shared token, sent only when the download comes from that same hub. */
        val authToken: String = "",
        val channel: String = "",
    )

    /** This install's version code — the number every comparison runs on. */
    @Suppress("DEPRECATION")
    fun currentVersionCode(context: Context): Int = try {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode.toInt()
        else info.versionCode
    } catch (e: Exception) { 0 }

    @Suppress("DEPRECATION")
    fun currentVersionName(context: Context): String = try {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: ""
    } catch (e: Exception) { "" }

    /** The channel this build was cut for. A qa television stays on the qa lane. */
    fun channel(): String = BuildConfig.UPDATE_CHANNEL.ifBlank { "stable" }

    /** What this build was shipped with, for a screen that has no hub to ask. */
    fun configuredSource(): String = when {
        BuildConfig.UPDATE_URL.isNotBlank() -> BuildConfig.UPDATE_URL
        BuildConfig.UPDATE_REPO.isNotBlank() -> BuildConfig.UPDATE_REPO
        else -> ""
    }

    /**
     * Ask for the newest published build. [done] gets a release only when it is NEWER than what this
     * TV runs; null means "you are up to date" and a non-null error means the network failed **or no
     * update source exists** — which is stated as plainly as a network fault, never hidden. The call
     * never blocks the caller's thread.
     */
    fun check(context: Context, done: (release: Release?, error: String?) -> Unit) {
        pool.execute {
            val installed = currentVersionCode(context)
            val mine = channel()
            val prefs = (context.applicationContext as? ScenixApp)?.prefs

            // 1 + 2: ask the backend this television already trusts. It answers its own git origin and
            // whatever APK it is holding; a standalone TV has no such answer, and `null` is honest.
            var hub: HubUpdate.State? = null
            val base = runCatching { HubEndpoint.base(context) }.getOrDefault("").trimEnd('/')
            if (base.isNotBlank() && prefs?.standalone() != true) {
                hub = HubUpdate.status(base, prefs?.hubToken().orEmpty())
            }

            val published = hub?.apk
            if (published != null && published.versionCode > installed) {
                // THE DIGEST CONTRACT, hub path: the hub always publishes apk.sha256 with the build it
                // serves. A newer build with no digest is refused, not installed unverified — this is
                // the household's own trusted source, so there is no honest story in which it forgot.
                if (published.sha256.isBlank()) {
                    Log.w(TAG, "your Hub publishes build ${published.versionCode} with no sha256; the update is refused")
                    done(null, "your Hub published no checksum for build ${published.versionCode}; the update was refused")
                    return@execute
                }
                if (!published.channel.equals(mine, ignoreCase = true)) {
                    done(null, "the build on your Hub is channel ${published.channel.ifBlank { "?" }}, this TV is $mine")
                    return@execute
                }
                Log.i(TAG, "your Hub publishes ${published.versionName} (code ${published.versionCode}," +
                        " channel ${published.channel}) — newer than this TV's build $installed")
                done(
                    Release(
                        published.versionCode,
                        published.versionName.ifBlank { "build " + published.versionCode },
                        "",
                        base + published.path,
                        published.size,
                        source = "hub",
                        sha256 = published.sha256,
                        authToken = prefs?.hubToken().orEmpty(),
                        channel = published.channel,
                    ),
                    null,
                )
                return@execute
            }

            // 3: a releases feed. The slug comes from the hub when it knows one — that is the machine
            // whose checkout this household updates — otherwise from this build's own configuration.
            val slug = hub?.originSlug.orEmpty().ifBlank { BuildConfig.UPDATE_REPO }
            val host = hub?.originHost.orEmpty()
            val feed = BuildConfig.UPDATE_URL.ifBlank {
                when {
                    slug.isBlank() -> ""
                    host.isBlank() || host.endsWith("github.com") ->
                        "https://api.github.com/repos/$slug/releases/latest"
                    else -> "" // a git host with no known feed: say so rather than guess an API
                }
            }
            if (feed.isBlank()) {
                val why = when {
                    host.isNotBlank() && slug.isNotBlank() ->
                        "your Hub pulls from $host ($slug), which has no built-in release feed; set scenix.update.url"
                    published != null -> "" // the Hub's build is not newer than this TV: up to date
                    else -> "no update source configured (scenix.update.repo is empty and this TV has no Hub to ask)"
                }
                // Written to the log as well as to the screen. On a television nobody is watching,
                // "it never offered me an update" has to be answerable from a logcat afterwards — and
                // the honest answer is often that no source exists, which used to be silent.
                Log.i(TAG, why.ifBlank { "the Hub has nothing newer than build $installed on this TV" })
                done(null, why.ifBlank { null })
                return@execute
            }

            try {
                // An update feed fetched over plain HTTP to a host outside the house is a
                // supply-chain decision made by whoever sits on the path; the house rule
                // (core/CleartextPolicy) refuses it before a connection exists.
                if (!CleartextPolicy.allowsCleartext(feed)) {
                    done(null, "the update feed was refused: ${CleartextPolicy.refusal(feed)}")
                    return@execute
                }
                val conn = URL(feed).openConnection() as HttpURLConnection
                conn.connectTimeout = 10000
                conn.readTimeout = 12000
                conn.setRequestProperty("Accept", "application/vnd.github+json")
                // GitHub returns 403 to any request without a User-Agent. Generic on purpose: an updater
                // for a sold product names the product, not a person.
                conn.setRequestProperty("User-Agent", "Scenix-TV")
                val status = conn.responseCode
                // A repository with no published release answers 404. That is not a failure: the
                // television is running the newest build that exists, and a scary network error on the
                // Settings row would send the owner hunting for a fault that is not there.
                if (status == HttpURLConnection.HTTP_NOT_FOUND) {
                    done(null, null)
                    return@execute
                }
                if (status !in 200..299) {
                    done(null, "the update server answered $status")
                    return@execute
                }
                val root = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                val tag = root.optString("tag_name", "")
                val body = root.optString("body", "")
                val code = releaseVersionCode(tag, body)
                val assets = root.optJSONArray("assets") ?: org.json.JSONArray()
                var url = ""
                var size = 0L
                var digest = ""
                var fallback = ""
                var fallbackSize = 0L
                var fallbackDigest = ""
                val wantsArm64 = Build.SUPPORTED_ABIS.any { it.contains("arm64") }
                for (i in 0 until assets.length()) {
                    val a = assets.optJSONObject(i) ?: continue
                    val name = a.optString("name", "").lowercase()
                    val dl = a.optString("browser_download_url", "")
                    if (!name.endsWith(".apk") || dl.isBlank()) continue
                    // A multi-abi release names the abi in the file; prefer this device's. A
                    // universal APK (the normal case here) names no abi and is always acceptable.
                    val abiMatched = if (wantsArm64) name.contains("arm64") else name.contains("armeabi")
                    // The digest travels WITH the asset it describes, read in the same iteration, so
                    // the file we download and the hash we check always belong to each other. Taking
                    // them from two loops is how a multi-asset release ends up verifying the wrong file.
                    val sha = assetSha256(a.optString("digest", ""))
                    if (abiMatched && url.isBlank()) { url = dl; size = a.optLong("size", 0L); digest = sha }
                    if (fallback.isBlank()) { fallback = dl; fallbackSize = a.optLong("size", 0L); fallbackDigest = sha }
                }
                if (url.isBlank()) { url = fallback; size = fallbackSize; digest = fallbackDigest }
                if (url.isBlank()) {
                    done(null, "the newest release carries no APK")
                    return@execute
                }
                if (code <= installed) {
                    done(null, null) // up to date — not an error, nothing to offer
                    return@execute
                }
                val releaseChannel = Regex("""channel[:=\s]+(\w+)""", RegexOption.IGNORE_CASE)
                    .find(body)?.groupValues?.get(1) ?: mine
                if (!releaseChannel.equals(mine, ignoreCase = true)) {
                    done(null, "the newest published build is channel $releaseChannel, this TV is $mine")
                    return@execute
                }
                // A feed that published no digest is said out loud rather than passed off as verified:
                // an unverifiable download is a real reduction in trust, and a log line is the only
                // place it can be admitted on a television.
                if (digest.isBlank()) {
                    Log.w(TAG, "release ${tag.ifBlank { "code $code" }} publishes no digest; " +
                            "the APK will be installed unverified")
                }
                done(
                    Release(
                        code,
                        root.optString("name", "").ifBlank { tag },
                        body,
                        url,
                        size,
                        source = "releases",
                        sha256 = digest,
                        channel = releaseChannel,
                    ),
                    null,
                )
            } catch (e: Exception) {
                Log.w(TAG, "update check failed: ${e.message}")
                done(null, e.message ?: "network")
            }
        }
    }

    /**
     * The published version code, per the contract in the header comment: an explicit
     * `versionCode: N` in the body wins; otherwise the tag's last integer segment is the code.
     */
    fun releaseVersionCode(tag: String, body: String): Int {
        Regex("""versionCode[:=\s]+(\d+)""", RegexOption.IGNORE_CASE).find(body)?.let {
            return it.groupValues[1].toIntOrNull() ?: 0
        }
        val parts = Regex("""\d+""").findAll(tag).mapNotNull { it.value.toIntOrNull() }.toList()
        return parts.lastOrNull() ?: 0
    }

    /**
     * The sha256 an asset declares, in GitHub's `"digest": "sha256:<hex>"` shape, or "" when the feed
     * published none. Kept separate from the URL so the caller cannot pair one asset's address with
     * another asset's hash — that mistake would refuse a perfectly good build rather than admit it is
     * unverified, which reads on a television as a corrupt download.
     *
     * Only sha256 is accepted: a weaker or unknown algorithm is treated as no digest at all, because
     * downloading something and then checking it with md5 is not the assurance this path claims.
     */
    fun assetSha256(digest: String): String {
        val m = Regex("""^\s*sha256:([0-9a-fA-F]{64})\s*$""").find(digest) ?: return ""
        return m.groupValues[1].lowercase()
    }

    /**
     * Pull the APK into the app's own cache. [onProgress] gets (downloaded, total) for a progress
     * line; [done] receives the file ready for the installer. The file lands under cache/updates,
     * which the FileProvider in the manifest publishes — the package installer reads it from there.
     *
     * A hub download carries the household token: `/app/v1/hub/update?apk=1` sits behind the same gate
     * as every other route on that hub, and an unauthenticated GET would hand back a 401 page that is
     * not an APK. The digest the hub published is recomputed over the bytes actually written, so a
     * connection that died quietly mid-download cannot be offered to the installer as a success.
     */
    fun download(context: Context, release: Release, onProgress: (Long, Long) -> Unit, done: (file: java.io.File?, error: String?) -> Unit) {
        pool.execute {
            try {
                val dir = java.io.File(context.cacheDir, "updates").apply { mkdirs() }
                // Clear the debris of older attempts before pulling a new one.
                dir.listFiles()?.forEach { f -> if (f.name != TMP_NAME && f.name.contains(".apk")) f.delete() }
                val out = java.io.File(dir, TMP_NAME)
                // The APK is installed from these bytes, so the same house rule applies before a
                // connection: plain HTTP only inside this house, where an impostor needs the LAN.
                if (!CleartextPolicy.allowsCleartext(release.apkUrl)) {
                    done(null, "the update download was refused: ${CleartextPolicy.refusal(release.apkUrl)}")
                    return@execute
                }
                val conn = URL(release.apkUrl).openConnection() as HttpURLConnection
                conn.connectTimeout = 15000
                conn.readTimeout = 30000
                conn.instanceFollowRedirects = true
                conn.setRequestProperty("User-Agent", "Scenix-TV")
                if (release.authToken.isNotBlank()) {
                    conn.setRequestProperty("Authorization", HubUpdate.basicAuth(release.authToken))
                }
                if (conn.responseCode !in 200..299) {
                    done(null, "download answered ${conn.responseCode}")
                    return@execute
                }
                val total = conn.contentLengthLong.takeIf { it > 0 } ?: release.apkSize
                val expectedHeader = conn.getHeaderField("X-Scenix-Sha256").orEmpty().lowercase()
                val digest = MessageDigest.getInstance("SHA-256")
                var wrote = 0L
                conn.inputStream.use { input ->
                    out.outputStream().use { os ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            os.write(buf, 0, n)
                            digest.update(buf, 0, n)
                            wrote += n
                            if (total > 0) onProgress(wrote, total)
                        }
                    }
                }
                if (out.length() < 1024 * 100) {
                    out.delete()
                    done(null, "the downloaded APK looks broken ($wrote bytes)")
                    return@execute
                }
                // Zip magic: an HTML login page or a JSON error body is not an APK, whatever it is named.
                java.io.RandomAccessFile(out, "r").use { raf ->
                    val magic = ByteArray(4)
                    raf.read(magic)
                    if (magic[0] != 'P'.code.toByte() || magic[1] != 'K'.code.toByte()) {
                        out.delete()
                        done(null, "what arrived is not an APK")
                        return@execute
                    }
                }
                val got = digestHex(digest)
                val expected = release.sha256.ifBlank { expectedHeader }
                if (expected.isNotBlank() && !got.equals(expected, ignoreCase = true)) {
                    out.delete()
                    Log.w(TAG, "downloaded APK digest mismatch: $got vs $expected")
                    done(null, "the download finished but does not match the published checksum")
                    return@execute
                }
                if (expected.isBlank()) Log.w(TAG, "update ${release.versionCode} shipped no checksum; installed unverified")
                Log.i(TAG, "downloaded build ${release.versionCode} from ${release.source} ($wrote bytes, verified=" +
                    (expectedHeader.isNotBlank() || release.sha256.isNotBlank()) + ")")
                val target = java.io.File(dir, "scenix-${release.versionCode}.apk")
                if (out.renameTo(target)) done(target, null) else done(out, null)
            } catch (e: Exception) {
                Log.w(TAG, "update download failed: ${e.message}")
                done(null, e.message ?: "download")
            }
        }
    }

    private fun digestHex(digest: MessageDigest): String =
        digest.digest().joinToString("") { "%02x".format(it) }

    /**
     * Whether Android will let this app install anything at all. `REQUEST_INSTALL_PACKAGES` is declared
     * in the manifest, but on most televisions the user still has to allow "install unknown apps" for
     * Scenix; without that allowance the installer never opens and an update dies one step short of
     * the confirm screen. Checked before the download, so a 300 MB pull is not wasted on a TV that was
     * never going to be allowed to use it.
     */
    @Suppress("DEPRECATION")
    fun canInstallHere(context: Context): Boolean = try {
        context.packageManager.canRequestPackageInstalls()
    } catch (e: Exception) {
        true // older platform, no such gate: let Android answer for itself
    }

    /** Open the platform's per-app "install unknown apps" switch so the person can turn it on. */
    fun openInstallPermissionSettings(activity: android.app.Activity): Boolean = try {
        activity.startActivity(
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.packageName))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    } catch (e: Exception) {
        Log.w(TAG, "no permission screen on this TV: ${e.message}")
        false
    }

    /**
     * Hand the downloaded APK to Android's package installer. The TV shows its own confirm screen —
     * updating stays an explicit act of the person holding the remote, never a silent swap.
     */
    fun install(context: Context, file: java.io.File): Boolean = try {
        val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file)
        // setDataAndType, never setType: setType clears the content:// URI, and an installer intent
        // with a MIME type but no data resolves to nothing ("No Activity found") on this TV.
        context.startActivity(
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    } catch (e: Exception) {
        Log.w(TAG, "install handoff failed: ${e.message}")
        false
    }

    /**
     * The last gate before the installer opens: the downloaded APK must carry the same signing
     * certificate as the app that is already running. Digest verification protects the bytes in
     * transit; this protects the act of installation itself — a compromised hub, a poisoned mirror
     * or a swapped file that somehow still carries a matching digest must not be able to move this
     * television onto a different signer's build. The comparison is certificate-for-certificate
     * against this package's own signatures; a mismatch, or an APK whose signatures cannot be read
     * at all, refuses the install.
     */
    fun installSignatureMatches(context: Context, apk: java.io.File): Boolean {
        val theirs = archiveSignatures(context, apk) ?: run {
            Log.w(TAG, "update APK ${apk.name} has no readable signing certificate; refusing the install")
            return false
        }
        val mine = installedSignatures(context) ?: run {
            Log.w(TAG, "cannot read this install's own signing certificate; refusing the install")
            return false
        }
        val match = theirs.any { a -> mine.any { it.toByteArray().contentEquals(a.toByteArray()) } }
        if (!match) {
            Log.w(TAG, "update APK ${apk.name} is signed by a different certificate; refusing the install")
        }
        return match
    }

    /** The signatures this package is currently signed with, or null when they cannot be read. */
    @Suppress("DEPRECATION")
    private fun installedSignatures(context: Context): Array<Signature>? = try {
        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
            PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val info = pm.getPackageInfo(context.packageName, flags)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.signingInfo?.apkContentsSigners
        else info.signatures
    } catch (e: Exception) {
        Log.w(TAG, "reading this install's signature failed: ${e.message}")
        null
    }

    /** The signatures carried inside a downloaded APK file, or null when it parses as none. */
    @Suppress("DEPRECATION")
    private fun archiveSignatures(context: Context, apk: java.io.File): Array<Signature>? = try {
        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
            PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val info = pm.getPackageArchiveInfo(apk.absolutePath, flags)
        if (info == null) null
        else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.signingInfo?.apkContentsSigners
        else info.signatures
    } catch (e: Exception) {
        Log.w(TAG, "reading the APK's signature failed: ${e.message}")
        null
    }

    /**
     * The one piece of UI in this file: a plain system dialog, the same confirmation language
     * Android itself uses for installs. Download then hand-off; the TV's installer finishes the job.
     * A second offer while one is in flight is ignored — the boot check and Settings can overlap.
     * Where the build comes from is named in the message: installing a file off your own Hub and
     * installing a published release are different acts of trust.
     */
    fun offer(activity: android.app.Activity, release: Release) {
        if (inFlight) return
        inFlight = true
        activity.runOnUiThread {
            // A release under a megabyte is not "0 MB": say KB rather than a size that reads as broken.
            val size = when {
                release.apkSize <= 0 -> ""
                release.apkSize >= 1024 * 1024 -> " · ${release.apkSize / (1024 * 1024)} MB"
                else -> " · ${(release.apkSize / 1024).coerceAtLeast(1)} KB"
            }
            val notes = release.notes.trim().take(500)
            val from = if (release.source == "hub") "your Hub" else "the release feed"
            android.app.AlertDialog.Builder(activity)
                .setTitle("Update ${release.title.ifBlank { "build " + release.versionCode }}")
                .setMessage(
                    (if (notes.isBlank()) "A newer Scenix build is published on $from.$size Download and install it now?"
                     else "A newer Scenix build is published on $from.$size\n\n$notes") +
                        installPermissionWarning(activity)
                )
                .setPositiveButton("Download & install") { _, _ -> downloadAndInstall(activity, release) }
                .setNegativeButton("Later") { d, _ -> d.cancel() }
                .setOnCancelListener { inFlight = false }
                .show()
        }
    }

    /** Said up front rather than discovered after 300 MB has arrived. */
    private fun installPermissionWarning(activity: android.app.Activity): String =
        if (canInstallHere(activity)) "" else "\n\nThis TV has not allowed Scenix to install apps yet — turn that on when Android asks."

    /** Download the release APK and open the installer. Progress stays quiet; the finish is loud. */
    fun downloadAndInstall(activity: android.app.Activity, release: Release) {
        if (!canInstallHere(activity)) {
            Log.w(TAG, "install not allowed for ${activity.packageName}; opening the permission screen instead of downloading")
            android.widget.Toast.makeText(
                activity, "Allow Scenix to install apps first", android.widget.Toast.LENGTH_LONG,
            ).show()
            openInstallPermissionSettings(activity)
            return
        }
        android.widget.Toast.makeText(activity, "Downloading update…", android.widget.Toast.LENGTH_SHORT).show()
        download(activity, release, { _, _ -> }) { file, error ->
            activity.runOnUiThread {
                inFlight = false
                if (file == null) {
                    android.widget.Toast.makeText(
                        activity, "The update download failed (${error ?: "unknown"})",
                        android.widget.Toast.LENGTH_LONG,
                    ).show()
                    return@runOnUiThread
                }
                if (!installSignatureMatches(activity, file)) {
                    file.delete()
                    android.widget.Toast.makeText(
                        activity,
                        "The downloaded update is signed by a different key and was not installed",
                        android.widget.Toast.LENGTH_LONG,
                    ).show()
                    return@runOnUiThread
                }
                if (!install(activity, file)) {
                    android.widget.Toast.makeText(
                        activity, "Android would not open the installer on this TV",
                        android.widget.Toast.LENGTH_LONG,
                    ).show()
                }
            }
        }
    }

    private val pool = Executors.newSingleThreadExecutor { r ->
        Thread(r, "scenix-update").apply { isDaemon = true }
    }

    @Volatile
    private var inFlight = false

    private const val TMP_NAME = "download.part.apk"
}
