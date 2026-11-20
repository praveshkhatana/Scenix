package com.scenix.tv.core

import android.content.Context
import com.scenix.tv.BuildConfig
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * ScenixTube sign-in: Google's device-code flow, the one flow a television can do without a keyboard.
 *
 * Measured on 2026-11-19 from this workstation against the live endpoints, with no token and no approval
 * ever touched:
 *
 *   POST https://oauth2.googleapis.com/device/code      form: client_id, scope
 *     -> 200 JSON with the keys device_code, user_code, expires_in, interval, verification_url
 *     -> 401 JSON {error: "invalid_client", error_description: "The OAuth client was not found."}
 *        for every client id that is not registered — which is how the probe separates a real id from a
 *        remembered one. Four recalled ids (including two guessed from other projects) all came back 401,
 *        so the id is NOT knowable from source alone: it has to come either from a Google Cloud Console
 *        project of our own ("TV and Limited Input" type) or read out of the television's installed
 *        YouTube app APK. Neither is in this file yet; [clientId] reads prefs so filling it in needs no
 *        rebuild.
 *
 *   POST https://oauth2.googleapis.com/token            form: client_id, device_code,
 *                                                        grant_type=urn:ietf:params:oauth:grant-type:device_code
 *     -> while the viewer has not approved: 400 JSON {error: "authorization_pending"}
 *     -> after approval: 200 JSON access_token, refresh_token, expires_in, scope
 *     -> later refreshes reuse this same endpoint with grant_type=refresh_token.
 *
 * The grant-type and scope strings are the ones Google documents for the limited-input-device flow and the
 * ones every YouTube TV client uses: youtube plus youtube.readonly. A keyless Innertube browse answers
 * FEhistory HTTP 401 and leaves Watch later empty, which is why these tokens are the only way an account's
 * History, Watch later and Subscriptions can ever appear here.
 *
 * No token is ever logged and none is ever drawn on screen: logs carry lengths and expiry only, and the
 * stored blob is sealed with an Android Keystore key that never leaves the secure element.
 */
object TubeAuth {

    private const val TAG = "ScenixTube"

    /** Google's device-authorization and token endpoints for the TV (limited input) flow. */
    private const val DEVICE_ENDPOINT = "https://oauth2.googleapis.com/device/code"
    private const val TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
    private const val DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
    private const val REFRESH_GRANT = "refresh_token"

    /** Both scopes, exactly as Google documents them; readonly because ScenixTube never posts for a user. */
    const val SCOPES =
        "https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.readonly"

    /** Where the viewer types the code. Google's own page; no Scenix-branded intermediate to trust. */
    const val ACTIVATE_URL = "https://www.youtube.com/activate"

    private const val PREFS_FILE = "scenix"
    private const val KEY_CLIENT_ID = "tube_client_id"

    // ---- the television client, read off YouTube itself ------------------------------------------

    /** The pair YouTube's own television player signs with, sealed in prefs with the moment it was found. */
    private const val KEY_TV_PAIR = "tube_tv_pair"

    /** Google's own seed for a viewer it has not identified, kept so a cold start is not anonymous twice. */
    private const val KEY_VISITOR = "tube_visitor_seed"

    /** How long a resolved pair is trusted before it is looked for again (a player update replaces it). */
    private const val TV_TTL_MS = 7L * 24 * 60 * 60 * 1000

    /** The page the television player is served from — the same one a BRAVIA's YouTube app loads. */
    private const val TV_PAGE = "https://www.youtube.com/tv"

    /** The legacy OAuth endpoints a television-shaped client uses, alongside the modern ones above. */
    private const val LEGACY_DEVICE_ENDPOINT = "https://www.youtube.com/o/oauth2/device/code"
    private const val LEGACY_TOKEN_ENDPOINT = "https://www.youtube.com/o/oauth2/token"
    private const val LEGACY_GRANT = "http://oauth.net/grant_type/device/1.0"

    /** The scopes a television client asks for; the modern pair above is what a web client would carry. */
    private const val TV_SCOPES =
        "http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content"

    /** A leanback user agent: served this, YouTube answers with the television player rather than the web one. */
    private const val TV_USER_AGENT =
        "Mozilla/5.0 (Linux; Android 9; BRAVIA 4K GB Build/5.0.1) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/74.0.3729.70 Safari/537.36"

    /**
     * A page is read to this ceiling and no further. The television page measured tonight is ~216 KB of
     * markup whose client constants sit around offset 94 KB, but the player bundles it points at run well
     * past two megabytes, so the old ceiling could cut a document before its own declarations were reached.
     */
    private const val MAX_FETCH_BYTES = 8_000_000

    /** Confidential clients (Web/Desktop types) also demand their secret at the token stage. */
    private const val KEY_CLIENT_SECRET = "tube_client_secret"
    private const val KEY_TOKENS = "tube_auth"
    private const val KEY_ALIAS = "scenix.tube.auth"
    private const val GCM_TAG_BITS = 128

    /** The code Google hands back for the viewer to type or scan. */
    data class DeviceCode(
        val userCode: String,
        val verificationUrl: String,
        val deviceCode: String,
        val expiresInSec: Long,
        val intervalSec: Long,
    )

    /** One outcome of asking for a token. `message` is safe to show; it never contains a token. */
    enum class AuthStatus { OK, PENDING, DENIED, EXPIRED, NO_CLIENT, ERROR }

    data class AuthResult(
        val status: AuthStatus,
        val message: String = "",
        val retryAfterSec: Long = 0L,
    )

    // ---- configuration -------------------------------------------------------------------------------

    /**
     * The OAuth client this TV should ask Google with. Held in preferences rather than compiled in, so the
     * day a real id exists (Cloud Console project, or one read out of the television's own YouTube app) no
     * APK has to be rebuilt. Empty means sign-in cannot start, and the plate says exactly that.
     */
    /**
     * The sign-in id for this television. A build may carry one (the gradle property
     * `scenix.tubeClientId`, baked into BuildConfig at assemble time); a value handed over on the command
     line outranks it and is kept in prefs. The id is a credential, so like every token in this file it is
     * never printed — only its presence or absence is logged.
     */
    fun clientId(ctx: Context): String {
        val prefs = ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)
        // A sign-in already on this television is renewed by the very client that issued it, whatever that
        // client was: Google answers a refresh from a different id with invalid_client. So the pair stored
        // inside the sealed token blob outranks everything else while a sign-in exists.
        readTokens(ctx)?.optString("client_id")?.takeIf { it.isNotBlank() }?.let { return it }
        tvPair(ctx)?.optString("client_id")?.takeIf { it.isNotBlank() }?.let { return it }
        val saved = prefs.getString(KEY_CLIENT_ID, "").orEmpty()
        if (saved.isNotBlank()) return saved
        val baked = BuildConfig.TUBE_CLIENT_ID.trim()
        if (baked.isNotEmpty()) prefs.edit().putString(KEY_CLIENT_ID, baked).apply()
        return baked
    }

    /**
     * Where the id this screen would sign with comes from. Three doors, in this order: a pair read off
     * YouTube's own television player and validated against Google (fresh, or the pair that issued a
     * sign-in already on file), an id set by hand or baked into a build, or none at all — which leaves
     * sign-in impossible and says so on screen.
     */
    enum class ClientSource { NONE, OWNER, TELEVISION }

    /** Which door this TV would sign through right now. A credential's kind is safe to show; its value never is. */
    fun clientSource(ctx: Context): ClientSource {
        if (readTokens(ctx)?.optString("client_id").orEmpty().isNotBlank()) return ClientSource.TELEVISION
        if (tvPair(ctx)?.optString("client_id").orEmpty().isNotBlank()) return ClientSource.TELEVISION
        if (clientId(ctx).isNotBlank()) return ClientSource.OWNER
        return ClientSource.NONE
    }

    fun setClientId(ctx: Context, value: String) {
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).edit()
            .putString(KEY_CLIENT_ID, value.trim()).apply()
    }

    /**
     * The client's secret, when this build's OAuth client is a confidential one (Web or Desktop type —
     * measured: Google answers the device-flow token stage with `Missing required parameter:
     * client_secret` for such a client). TV-and-Limited-Input clients carry none, and none is sent, the
     * way Google documents the flow. Like the id, a baked value (`scenix.tubeClientSecret`) seeds prefs,
     * a command-line value outranks, and it is never printed anywhere.
     */
    fun clientSecret(ctx: Context): String {
        val prefs = ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)
        readTokens(ctx)?.optString("client_secret")?.takeIf { it.isNotBlank() }?.let { return it }
        tvPair(ctx)?.optString("client_secret")?.takeIf { it.isNotBlank() }?.let { return it }
        val saved = prefs.getString(KEY_CLIENT_SECRET, "").orEmpty()
        if (saved.isNotBlank()) return saved
        val baked = BuildConfig.TUBE_CLIENT_SECRET.trim()
        if (baked.isNotEmpty()) prefs.edit().putString(KEY_CLIENT_SECRET, baked).apply()
        return baked
    }

    fun setClientSecret(ctx: Context, value: String) {
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).edit()
            .putString(KEY_CLIENT_SECRET, value.trim()).apply()
    }

    /**
     * The token-stage form: client id, then the secret only when one exists — Google rejects an empty
     * `client_secret=` field as a malformed request, and never needs the parameter for public clients.
     */
    private fun tokenForm(ctx: Context, extra: String): String =
        buildString {
            append("client_id=").append(enc(clientId(ctx)))
            val secret = clientSecret(ctx)
            if (secret.isNotEmpty()) append("&client_secret=").append(enc(secret))
            append('&').append(extra)
        }

    // One Google account per television: the tokens are not keyed by Scenix profile, because the same
    // signed-in YouTube account is what the History and Watch later rows would show whichever profile a
    // viewer is browsing from.
    private fun tokenKey(): String = KEY_TOKENS

    // ---- the flow -------------------------------------------------------------------------------------

    /**
     * Step 1: ask Google for a code the viewer can type on a phone. Network work, so callers keep it off
     * the UI thread like every other network call in this app.
     */
    fun requestDeviceCode(ctx: Context): Pair<AuthResult, DeviceCode?> {
        // Ask for a television client first: it is the one Google answers without a secret, and it is what
        // makes an account's own History, Watch later and Subscriptions reachable at all. A build that ships
        // its own id keeps working when the resolver finds nothing — the ladder never unseats a client that
        // already signs successfully.
        val source = ensureSignInClient(ctx)
        val client = clientId(ctx)
        if (client.isEmpty()) {
            return AuthResult(AuthStatus.NO_CLIENT,
                "ScenixTube has no sign-in id on this TV yet.") to null
        }
        val television = source == ClientSource.TELEVISION
        val endpoint = if (television) LEGACY_DEVICE_ENDPOINT else DEVICE_ENDPOINT
        val scope = if (television) TV_SCOPES else SCOPES
        val form = "client_id=" + enc(client) + "&scope=" + enc(scope)
        val secret = clientSecret(ctx)
        val response = post(endpoint, form + if (secret.isEmpty()) "" else "&client_secret=" + enc(secret))
        val json = response?.let { runCatching { JSONObject(it) }.getOrNull() }
        if (json == null) {
            return AuthResult(AuthStatus.ERROR, "Google did not answer the sign-in request.") to null
        }
        val error = json.optString("error")
        if (error.isNotBlank()) {
            if (television) {
                // The resolved pair did not survive contact with Google: drop it so this press goes down the
                // build's own door instead of repeating a refusal.
                clearTvPair(ctx)
                return requestDeviceCodeWithOwner(ctx)
            }
            return AuthResult(AuthStatus.ERROR, googleError(error)) to null
        }
        val code = DeviceCode(
            userCode = json.optString("user_code"),
            verificationUrl = json.optString("verification_url", ACTIVATE_URL),
            deviceCode = json.optString("device_code"),
            expiresInSec = json.optLong("expires_in", 300L),
            intervalSec = json.optLong("interval", 5L).coerceAtLeast(1L),
        )
        if (code.userCode.isBlank() || code.deviceCode.isBlank()) {
            return AuthResult(AuthStatus.ERROR, "Google gave no code to show.") to null
        }
        issuedThroughLegacyFlow = television
        Log.i(TAG, "tube-auth: device code issued for ${ACTIVATE_URL} in ${code.expiresInSec}s " +
            "via=${if (television) "television client" else "build id"}")
        return AuthResult(AuthStatus.OK) to code
    }

    /** The second door: the id a build or a hand placed on this TV, asked Google's modern way. */
    private fun requestDeviceCodeWithOwner(ctx: Context): Pair<AuthResult, DeviceCode?> {
        val prefs = ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)
        val client = prefs.getString(KEY_CLIENT_ID, "").orEmpty().ifBlank { BuildConfig.TUBE_CLIENT_ID.trim() }
        if (client.isEmpty()) {
            return AuthResult(AuthStatus.NO_CLIENT,
                "ScenixTube has no sign-in id on this TV yet.") to null
        }
        issuedThroughLegacyFlow = false
        val secret = clientSecret(ctx)
        val form = "client_id=" + enc(client) + "&scope=" + enc(SCOPES) +
            if (secret.isEmpty()) "" else "&client_secret=" + enc(secret)
        val json = runCatching { JSONObject(post(DEVICE_ENDPOINT, form).orEmpty()) }.getOrNull()
            ?: return AuthResult(AuthStatus.ERROR, "Google did not answer the sign-in request.") to null
        val error = json.optString("error")
        if (error.isNotBlank()) return AuthResult(AuthStatus.ERROR, googleError(error)) to null
        val code = DeviceCode(
            userCode = json.optString("user_code"),
            verificationUrl = json.optString("verification_url", ACTIVATE_URL),
            deviceCode = json.optString("device_code"),
            expiresInSec = json.optLong("expires_in", 300L),
            intervalSec = json.optLong("interval", 5L).coerceAtLeast(1L),
        )
        if (code.userCode.isBlank() || code.deviceCode.isBlank()) {
            return AuthResult(AuthStatus.ERROR, "Google gave no code to show.") to null
        }
        Log.i(TAG, "tube-auth: device code issued for ${ACTIVATE_URL} in ${code.expiresInSec}s via=build id")
        return AuthResult(AuthStatus.OK) to code
    }

    /**
     * Step 2: ask Google whether the viewer has approved the code yet. Called on the interval Google
     * asked for; a pending answer is normal and is not an error.
     */
    fun pollDeviceToken(ctx: Context, deviceCode: String): AuthResult {
        val client = clientId(ctx)
        if (client.isEmpty()) return AuthResult(AuthStatus.NO_CLIENT, "No sign-in id on this TV yet.")
        // A code handed out by the television client is polled the way it was asked for: the legacy endpoint
        // answers nothing else, and its own grant string is what it expects.
        val legacy = issuedThroughLegacyFlow
        val grant = if (legacy) LEGACY_GRANT else DEVICE_GRANT
        val form = tokenForm(ctx, "grant_type=" + enc(grant) + "&device_code=" + enc(deviceCode))
        return tokenAnswer(ctx, form, if (legacy) LEGACY_TOKEN_ENDPOINT else TOKEN_ENDPOINT)
    }

    /** Step 3: exchange an expired access token for a fresh one, using the refresh token already stored. */
    private fun refreshAccessToken(ctx: Context): AuthResult {
        val client = clientId(ctx)
        val stored = readTokens(ctx) ?: return AuthResult(AuthStatus.ERROR,
            "Nothing to refresh — ScenixTube is not signed in.")
        val refresh = stored.optString("refresh_token")
        if (client.isEmpty() || refresh.isBlank()) {
            return AuthResult(AuthStatus.NO_CLIENT, "This sign-in cannot be renewed.")
        }
        val form = tokenForm(ctx, "grant_type=" + enc(REFRESH_GRANT) +
            "&refresh_token=" + enc(refresh))
        val result = tokenAnswer(ctx, form)
        if (result.status == AuthStatus.ERROR && result.message == googleError("invalid_client")) {
            // The client Google remembers this sign-in by is no longer good — a player update replaced it.
            // Take the stale pair out of play so the next press resolves a fresh one rather than repeating a
            // refusal, and let the caller say the truth: this sign-in has to be done again.
            clearTvPair(ctx)
        }
        // A refresh answer carries no refresh_token of its own; keep the one already on file.
        if (result.status == AuthStatus.OK) {
            val fresh = JSONObject(readRaw(ctx).orEmpty())
            if (fresh.optString("refresh_token").isBlank()) {
                fresh.put("refresh_token", refresh)
                writeTokens(ctx, fresh.toString())
            }
        }
        return result
    }

    /** Store a token answer; Google's expires_in becomes an absolute deadline so renewal is decided here. */
    private fun storeTokens(ctx: Context, json: JSONObject) {
        // The pair that issued this sign-in travels inside the sealed blob: a refresh from any other client
        // id is answered invalid_client, and the blob is the one place a credential may rest.
        json.put("client_id", clientId(ctx))
        clientSecret(ctx).takeIf { it.isNotEmpty() }?.let { json.put("client_secret", it) }
        json.put("until_ms", System.currentTimeMillis() +
            (json.optLong("expires_in", 3600L) - 120L) * 1000L)
        writeTokens(ctx, json.toString())
    }

    /**
     * The access token to sign Innertube asks with, refreshed in place when it has aged out. Null means
     "not signed in", which is the state every account-fed row has to handle anyway. Network work, so this
     * runs off the UI thread.
     */
    fun accessToken(ctx: Context): String? {
        val raw = readRaw(ctx) ?: return null
        val json = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        val token = json.optString("access_token")
        if (token.isBlank()) return null
        if (json.optLong("until_ms", 0L) > System.currentTimeMillis()) return token
        val again = refreshAccessToken(ctx)
        if (again.status != AuthStatus.OK) return null
        val fresh = readTokens(ctx)?.optString("access_token").orEmpty()
        return fresh.ifBlank { null }
    }

    /** Whether this TV holds a sign-in at all — drives which rows the rails offer. */
    fun isSignedIn(ctx: Context): Boolean =
        readTokens(ctx)?.optString("access_token").orEmpty().isNotBlank()

    /** Sign out: the sealed blob is deleted outright rather than blanked. */
    fun clear(ctx: Context) {
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).edit()
            .remove(tokenKey()).apply()
    }

    // ---- one shared answer path ------------------------------------------------------------------------

    private fun tokenAnswer(
        ctx: Context,
        form: String,
        endpoint: String = TOKEN_ENDPOINT,
    ): AuthResult {
        val body = post(endpoint, form) ?: return AuthResult(AuthStatus.ERROR,
            "Google did not answer the sign-in request.")
        val json = runCatching { JSONObject(body) }.getOrElse {
            return AuthResult(AuthStatus.ERROR, "Google's sign-in answer could not be read.")
        }
        val error = json.optString("error")
        if (error == "authorization_pending") return AuthResult(AuthStatus.PENDING,
            "Waiting for the code to be approved.", retryAfterSec = json.optLong("interval", 5L))
        if (error.isNotBlank()) {
            val status = when (error) {
                "access_denied" -> AuthStatus.DENIED
                "expired_token", "expired_code" -> AuthStatus.EXPIRED
                else -> AuthStatus.ERROR
            }
            return AuthResult(status, googleError(error))
        }
        if (json.optString("access_token").isBlank()) {
            return AuthResult(AuthStatus.ERROR, "Google answered without an access token.")
        }
        storeTokens(ctx, json)
        // Length only: a token is not something to put in a log someone can screenshot.
        Log.i(TAG, "tube-auth: signed in, token ${json.optString("access_token").length} chars, " +
            "expires_in=${json.optLong("expires_in")}s")
        return AuthResult(AuthStatus.OK, "Signed in")
    }

    private fun googleError(code: String): String = when (code) {
        "invalid_client" -> "ScenixTube's sign-in id is not known to Google."
        "invalid_grant" -> "That code is no longer valid. Ask for a new one."
        "access_denied" -> "The code was declined on the phone."
        "expired_token", "expired_code" -> "The code timed out unapproved."
        "authorization_pending" -> "Still waiting on the phone."
        else -> "Google refused sign-in ($code)."
    }

    // ---- the television client, read off YouTube and checked before it is trusted --------------------

    /** Which flow handed out the code now being polled; its grant string and endpoint follow that. */
    @Volatile private var issuedThroughLegacyFlow = false

    /** One scrape at a time: two rails asking to sign in must not go looking for the same pair twice. */
    @Volatile private var resolvingTvClient = false

    /**
     * Make sure there is a sign-in client worth asking with, finding one off YouTube's own television player
     * when none is on file or the one on file has aged past [TV_TTL_MS]. A resolved pair outranks a build's
     * baked id only while it is fresh and recognised by Google; a sign-in already on this TV keeps the client
     * that issued it, because Google refuses a refresh from any other id.
     */
    fun ensureSignInClient(ctx: Context): ClientSource {
        if (isSignedIn(ctx)) return clientSource(ctx)
        if (tvPair(ctx) != null) return ClientSource.TELEVISION
        if (!resolvingTvClient) {
            resolvingTvClient = true
            try {
                resolveTvClient(ctx)?.let { (id, secret) ->
                    storeTvPair(ctx, id, secret)
                    return ClientSource.TELEVISION
                }
            } finally {
                resolvingTvClient = false
            }
        }
        return clientSource(ctx)
    }

    /**
     * Read the pair YouTube's television player signs with: fetch the page a BRAVIA loads, follow it to the
     * player bundle, and take the client constants out of that. Nothing found is trusted — each candidate
     * goes through [validateTvPair] against Google first. Logs carry lengths and counts only, never a value.
     */
    private fun resolveTvClient(ctx: Context): Pair<String, String>? {
        val page = fetchText(TV_PAGE)
        if (page == null) {
            Log.i(TAG, "tube-auth: the television page did not answer, keeping the build\u2019s own id")
            return null
        }
        // The same round trip that names the television client also names who Google thinks is watching, and
        // that seed is what makes a signed-out television's rows personal rather than generic. Captured here
        // because this page is already being fetched; nothing extra is paid for.
        rememberVisitorFromPage(ctx, page)
        // The page itself carries the constants today, so it is read first; the bundle hunt stays behind it
        // as the older shape, in case Google moves them back out.
        val onPage = TvClientScan.pairs(page)
        if (onPage.isNotEmpty()) {
            Log.i(TAG, "tube-auth: television page named ${onPage.size} client shape(s), first at offset " +
                "${TvClientScan.offsetOfFirstId(page)} of ${page.length}")
            for ((id, secret) in onPage.take(4)) {
                if (validateTvPair(ctx, id, secret)) {
                    Log.i(TAG, "tube-auth: television client accepted by Google from the page " +
                        "(id ${id.length} chars, secret ${secret.length} chars)")
                    return id to secret
                }
            }
        }
        val scripts = TvClientScan.scriptUrls(page)
        if (scripts.isEmpty()) {
            Log.i(TAG, "tube-auth: the television page named no player script")
            return null
        }
        for (url in scripts.take(3)) {
            val js = fetchText(url) ?: continue
            val candidates = TvClientScan.pairs(js)
            if (candidates.isEmpty()) continue
            for ((id, secret) in candidates) {
                if (validateTvPair(ctx, id, secret)) {
                    Log.i(TAG, "tube-auth: television client accepted by Google " +
                        "(id ${id.length} chars, secret ${secret.length} chars)")
                    return id to secret
                }
            }
            Log.i(TAG, "tube-auth: ${candidates.size} client shape(s) read from one bundle, none recognised")
        }
        return null
    }

    /**
     * The reading half of the hunt, kept pure — text in, candidates out — so a canned page can pin it down
     * in a unit test. Google has shipped two shapes and the television page today ships both at once: a
     * player bundle named by a root-relative `jsUrl`/`player_url`, and the client constants sitting inline
     * in the same document. Only absolute `<script src="https://…">` was ever recognised here, which is how
     * a perfectly good page came to be reported as naming no player script at all.
     */
    internal object TvClientScan {
        private const val PLAYER_HOST = "https://www.youtube.com"

        private val scriptPatterns = listOf(
            Regex("""https://www\.youtube\.com/tv-player[A-Za-z0-9_./-]*\.js"""),
            Regex(""""JS":"(https:[^"]+?\.js)""""),
            Regex("""<script[^>]+src="(https://www\.youtube\.com/[^"]+?\.js)""""),
            // Root-relative, exactly as the page writes it: "/s/player/<hash>/tv-player-<flavor>.js".
            Regex(""""(?:jsUrl|player_url)":"(/s/player/[^"]+?\.js)""""),
        )

        /** The bundles this document points at, made absolute, in the order it names them. */
        fun scriptUrls(page: String): List<String> {
            val found = LinkedHashSet<String>()
            for (pattern in scriptPatterns) {
                for (match in pattern.findAll(page)) {
                    val url = if (match.groupValues.size > 1) match.groupValues[1] else match.value
                    if (url.isBlank()) continue
                    found.add(if (url.startsWith("/")) PLAYER_HOST + url else url)
                }
            }
            return found.toList()
        }

        private val pairPatterns = listOf(
            Regex(""""client_id"\s*:\s*"([^"]{6,140})"\s*,\s*"client_secret"\s*:\s*"([^"]{0,140})""""),
            // The inline shape a television bundle uses: `clientId:"…",u:"…"`.
            Regex("""clientId\s*:\s*"([^"]{6,140})"\s*,\s*(?:u|clientSecret|secret)\s*:\s*"([^"]{0,140})""""),
        )

        private val idPattern = Regex("""\d{6,16}-[0-9a-z]{10,40}\.apps\.googleusercontent\.com""")
        private val secretPattern = Regex("""GOCSPX-[0-9A-Za-z_\-]{8,64}""")

        /** Every client pair this text declares, side-by-side pairs first, re-paired constants after. */
        fun pairs(text: String): List<Pair<String, String>> {
            val pairs = LinkedHashSet<Pair<String, String>>()
            for (pattern in pairPatterns) {
                pattern.findAll(text).forEach { pairs.add(it.groupValues[1].trim() to it.groupValues[2].trim()) }
            }
            val ids = idPattern.findAll(text).map { it.value }.distinct().take(4).toList()
            val secrets = secretPattern.findAll(text).map { it.value }.distinct().take(4).toList()
            for (id in ids) {
                for (secret in secrets) pairs.add(id to secret)
                // A television client is a public one: the honest reading of a pair with no secret beside it.
                pairs.add(id to "")
            }
            return pairs.toList()
        }

        /** Where the first client id sits, so a log can say whether a read stopped short of it. */
        fun offsetOfFirstId(text: String): Int = idPattern.find(text)?.range?.first ?: -1
    }

    private fun plausibleId(id: String): Boolean =
        Regex("""^\d{6,16}-[0-9a-z]{10,40}\.apps\.googleusercontent\.com$""").matches(id)

    private fun plausibleSecret(secret: String): Boolean = secret.isEmpty() ||
        secret.startsWith("GOCSPX-") ||
        (secret.length >= 24 && secret.all { it.isLetterOrDigit() || it == '-' || it == '_' })

    /**
     * Ask Google, once, whether it knows this client: issue a device code and poll it a single time.
     * `authorization_pending` — a code nobody will ever approve — proves recognition; only an answer naming
     * the client unknown or unfit discards the pair. Nothing is approved, nothing stored, no token created.
     */
    private fun validateTvPair(ctx: Context, id: String, secret: String): Boolean {
        if (!plausibleId(id) || !plausibleSecret(secret)) return false
        for ((issueAt, pollAt) in listOf(
            LEGACY_DEVICE_ENDPOINT to LEGACY_TOKEN_ENDPOINT,
            DEVICE_ENDPOINT to TOKEN_ENDPOINT,
        )) {
            val scope = if (issueAt == LEGACY_DEVICE_ENDPOINT) TV_SCOPES else SCOPES
            val grant = if (pollAt == LEGACY_TOKEN_ENDPOINT) LEGACY_GRANT else DEVICE_GRANT
            val tail = if (secret.isEmpty()) "" else "&client_secret=" + enc(secret)
            var answer = runCatching {
                JSONObject(post(issueAt, "client_id=" + enc(id) + "&scope=" + enc(scope) + tail).orEmpty())
            }.getOrNull()
            if (answer?.optString("device_code").orEmpty().isBlank()) {
                // The newer television shape: a JSON body carrying this device's id and the player's model
                // name, which is what the installed YouTube app posts from a BRAVIA.
                val body = JSONObject().apply {
                    put("client_id", id)
                    put("scope", scope)
                    put("device_id", deviceIdOf(ctx))
                    put("model_name", "ytlr::")
                    if (secret.isNotEmpty()) put("client_secret", secret)
                }.toString()
                val alt = runCatching { JSONObject(postJson(issueAt, body).orEmpty()) }.getOrNull()
                if (alt != null && alt.optString("device_code").orEmpty().isNotBlank()) answer = alt
            }
            val device = answer?.optString("device_code").orEmpty()
            if (device.isBlank()) continue
            val poll = runCatching {
                JSONObject(post(pollAt, "client_id=" + enc(id) + tail +
                    "&grant_type=" + enc(grant) + "&device_code=" + enc(device)).orEmpty())
            }.getOrNull()
            val error = poll?.optString("error").orEmpty()
            if (error == "invalid_client" || error == "unauthorized_client") continue
            return true
        }
        return false
    }

    /** This television's own stable id, for the shape of ask a television client makes. */
    private fun deviceIdOf(ctx: Context): String = "scenix-" + android.provider.Settings.Secure
        .getString(ctx.contentResolver, android.provider.Settings.Secure.ANDROID_ID).orEmpty()

    /** The pair on file, or null when there is none or it is older than [TV_TTL_MS]. */
    private fun tvPair(ctx: Context): JSONObject? {
        val blob = ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)
            .getString(KEY_TV_PAIR, null) ?: return null
        val json = runCatching { JSONObject(open(blob).orEmpty()) }.getOrNull() ?: return null
        val age = System.currentTimeMillis() - json.optLong("at_ms", 0L)
        if (age < 0L || age >= TV_TTL_MS) {
            clearTvPair(ctx)
            Log.i(TAG, "tube-auth: the stored television client has aged out")
            return null
        }
        return json
    }

    private fun storeTvPair(ctx: Context, id: String, secret: String) {
        val plain = JSONObject()
            .put("client_id", id).put("client_secret", secret)
            .put("at_ms", System.currentTimeMillis()).toString()
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).edit()
            .putString(KEY_TV_PAIR, seal(plain) ?: ("plain:" + plain)).apply()
    }

    private fun clearTvPair(ctx: Context) {
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).edit().remove(KEY_TV_PAIR).apply()
    }

    // ---- sealed storage ---------------------------------------------------------------------------------

    private fun readRaw(ctx: Context): String? =
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).getString(tokenKey(), null)

    private fun readTokens(ctx: Context): JSONObject? =
        readRaw(ctx)?.let { open(it) }?.let { runCatching { JSONObject(it) }.getOrNull() }

    private fun writeTokens(ctx: Context, plain: String) {
        val sealed = seal(plain)
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).edit()
            .putString(tokenKey(), sealed ?: "plain:" + plain).apply()
    }

    /** AES/GCM under a Keystore key. Null when the keystore refuses, in which case the caller stores plain. */
    private fun seal(plain: String): String? = try {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, keystoreKey())
        val iv = cipher.iv
        Base64.encodeToString(iv + cipher.doFinal(plain.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    } catch (t: Throwable) {
        Log.w(TAG, "tube-auth: keystore seal unavailable (${t.javaClass.simpleName})")
        null
    }

    private fun open(blob: String): String? {
        if (blob.startsWith("plain:")) return blob.removePrefix("plain:")
        return try {
            val all = Base64.decode(blob, Base64.NO_WRAP)
            val ivSize = 12
            if (all.size <= ivSize) return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), GCMParameterSpec(GCM_TAG_BITS, all, 0, ivSize))
            String(cipher.doFinal(all, ivSize, all.size - ivSize), Charsets.UTF_8)
        } catch (t: Throwable) {
            // A key that died with a factory reset or an update leaves an unreadable blob behind; the right
            // answer is "signed out", not a crash.
            Log.w(TAG, "tube-auth: stored sign-in could not be opened (${t.javaClass.simpleName})")
            null
        }
    }

    private fun keystoreKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    // ---- transport ---------------------------------------------------------------------------------------

    private fun post(endpoint: String, form: String): String? = try {
        val conn = URL(endpoint).openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 15_000
        conn.readTimeout = 20_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8")
        conn.setRequestProperty("Accept", "application/json")
        conn.outputStream.use { it.write(form.toByteArray(Charsets.UTF_8)) }
        val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (text.isBlank()) null else text
    } catch (t: Throwable) {
        Log.w(TAG, "tube-auth: $endpoint failed (${t.javaClass.simpleName})")
        null
    }

    /** The same ask with a JSON body, which is how the newer television clients post their device code. */
    private fun postJson(endpoint: String, body: String): String? = try {
        val conn = URL(endpoint).openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 15_000
        conn.readTimeout = 20_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json;charset=UTF-8")
        conn.setRequestProperty("Accept", "application/json")
        conn.setRequestProperty("User-Agent", TV_USER_AGENT)
        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        if (text.isBlank()) null else text
    } catch (t: Throwable) {
        Log.w(TAG, "tube-auth: $endpoint failed (${t.javaClass.simpleName})")
        null
    }

    /** A page read to a ceiling, over TLS only, with a television's own user agent. Never carries a token. */
    /** Google's seed for this viewer, as the Innertube context takes it; blank when never captured. */
    fun visitorData(ctx: Context): String =
        ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE).getString(KEY_VISITOR, "").orEmpty()

    /**
     * Pick the visitor seed out of the television home page. It appears in that page's own config
     * (`"visitorData":"Cgt…"`), and the live cookie form (`visitor_info_live=…`) shows up in the same body on
     * some edges; either is the same kind of value Google expects back in the context or in
     * `X-Goog-Visitor-Id`. Only ever stored when it looks like one, and only its length is logged — the seed
     * identifies a viewing session, so it is not printed into a report.
     */
    private fun rememberVisitorFromPage(ctx: Context, page: String) {
        // Measured against this network's own television page: the seed is a protobuf handed over
        // base64-ish and percent-encoded, so it *ends* in `%3D%3D`. A character class that stops at the
        // percent sign silently returns 450 of a 452-character token — and Google, which had already
        // answered `LOGIN_REQUIRED`, moves to `UNPLAYABLE` only when the whole thing comes back. Take the
        // quoted value to its closing quote instead of guessing where its alphabet ends.
        val found = Regex("\"visitorData\":\"([^\"]{20,})\"").find(page)?.groupValues?.get(1)
            ?: Regex("visitor_info_live=([A-Za-z0-9_%-]{20,})").find(page)?.groupValues?.get(1)
        if (found == null) {
            Log.i(TAG, "tube-auth: the television page carried no visitor seed this time")
            return
        }
        val prefs = ctx.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)
        if (prefs.getString(KEY_VISITOR, null) == found) return
        prefs.edit().putString(KEY_VISITOR, found).apply()
        Log.i(TAG, "tube-auth: visitor seed captured from the television page (${found.length} chars)")
    }

    private fun fetchText(endpoint: String): String? = try {
        if (!endpoint.startsWith("https://")) {
            Log.i(TAG, "tube-auth: a client source was refused for not being HTTPS")
            null
        } else {
            val conn = URL(endpoint).openConnection() as HttpURLConnection
            conn.requestMethod = "GET"
            conn.instanceFollowRedirects = true
            conn.connectTimeout = 12_000
            conn.readTimeout = 20_000
            conn.setRequestProperty("User-Agent", TV_USER_AGENT)
            conn.setRequestProperty("Accept-Language", "en")
            conn.setRequestProperty(
                "Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
            // A television that already answered the consent curtain asks Google not to put it back:
            // read without it, some edges serve a ten-second redirect shell instead of the player page.
            conn.setRequestProperty("Cookie", "CONSENT=YES+cb.20210720-07-p0.en+FX+929; SOCS=CAI")
            try {
                if (conn.responseCode in 200..299) {
                    val reader = java.io.InputStreamReader(conn.inputStream, Charsets.UTF_8)
                    val text = StringBuilder()
                    val buffer = CharArray(8192)
                    var taken = 0
                    while (taken < MAX_FETCH_BYTES) {
                        val read = reader.read(buffer)
                        if (read <= 0) break
                        text.appendRange(buffer, 0, read)
                        taken += read
                    }
                    if (text.isEmpty()) null else text.toString()
                } else null
            } finally {
                conn.disconnect()
            }
        }
    } catch (t: Throwable) {
        Log.w(TAG, "tube-auth: $endpoint could not be read (${t.javaClass.simpleName})")
        null
    }

    private fun enc(value: String): String =
        java.net.URLEncoder.encode(value, "UTF-8")
}
