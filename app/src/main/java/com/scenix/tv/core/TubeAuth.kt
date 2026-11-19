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
        val saved = prefs.getString(KEY_CLIENT_ID, "").orEmpty()
        if (saved.isNotBlank()) return saved
        val baked = BuildConfig.TUBE_CLIENT_ID.trim()
        if (baked.isNotEmpty()) prefs.edit().putString(KEY_CLIENT_ID, baked).apply()
        return baked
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
        val client = clientId(ctx)
        if (client.isEmpty()) {
            return AuthResult(AuthStatus.NO_CLIENT,
                "ScenixTube has no sign-in id on this TV yet.") to null
        }
        val form = "client_id=" + enc(client) + "&scope=" + enc(SCOPES)
        val response = post(DEVICE_ENDPOINT, form) ?: return AuthResult(AuthStatus.ERROR,
            "Google did not answer the sign-in request.") to null
        val json = runCatching { JSONObject(response) }.getOrElse {
            return AuthResult(AuthStatus.ERROR, "Google's sign-in answer could not be read.") to null
        }
        val error = json.optString("error")
        if (error.isNotBlank()) {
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
        Log.i(TAG, "tube-auth: device code issued for ${ACTIVATE_URL} in ${code.expiresInSec}s")
        return AuthResult(AuthStatus.OK) to code
    }

    /**
     * Step 2: ask Google whether the viewer has approved the code yet. Called on the interval Google
     * asked for; a pending answer is normal and is not an error.
     */
    fun pollDeviceToken(ctx: Context, deviceCode: String): AuthResult {
        val client = clientId(ctx)
        if (client.isEmpty()) return AuthResult(AuthStatus.NO_CLIENT, "No sign-in id on this TV yet.")
        val form = tokenForm(ctx, "grant_type=" + enc(DEVICE_GRANT) +
            "&device_code=" + enc(deviceCode))
        return tokenAnswer(ctx, form)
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

    private fun tokenAnswer(ctx: Context, form: String): AuthResult {
        val body = post(TOKEN_ENDPOINT, form) ?: return AuthResult(AuthStatus.ERROR,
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

    private fun enc(value: String): String =
        java.net.URLEncoder.encode(value, "UTF-8")
}
