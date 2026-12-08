package com.scenix.tv.sdk

/**
 * Single public registration surface for the Scenix TV Public SDK.
 *
 * Third-party add-on and theme developers register their capabilities here. Theme registration is
 * forwarded to the `Themes` collection (a `ThemeRegistry`); prefer this object as the documented
 * entry point. Curated themes that ship with the app are declared in
 * `app/src/main/assets/themes.json` and loaded by the engine at startup — this facade is for
 * runtime/dynamic registration, not for shipping a curated pack.
 *
 * Add-on registration accepts the deprecated `sdk.AddonSpec` mirror; the live add-on model is
 * `com.scenix.tv.core.AddonSpec` / `com.scenix.tv.core.AddonManifestDomain`.
 */
@Suppress("DEPRECATION")
public object SdkRegistry {

    /** Registered add-on specs, keyed by add-on id. */
    private val addons = mutableMapOf<String, AddonSpec>()

    /** Registered theme specs, keyed by theme id. */
    private val themes = mutableMapOf<String, ThemeSpec>()

    /** Register a third-party add-on. Returns false if the id is already taken. */
    public fun registerAddon(spec: AddonSpec): Boolean {
        if (addons.containsKey(spec.id)) return false
        addons[spec.id] = spec
        return true
    }

    /** Unregister an add-on by id. Returns true if it was present. */
    public fun unregisterAddon(id: String): Boolean = addons.remove(id) != null

    /** Look up an add-on by id. */
    public fun addon(id: String): AddonSpec? = addons[id]

    /** All registered add-ons. */
    public fun addons(): List<AddonSpec> = addons.values.toList()

    /** Register a third-party theme. Returns false if the id is already taken. */
    public fun registerTheme(spec: ThemeSpec): Boolean {
        if (themes.containsKey(spec.id)) return false
        themes[spec.id] = spec
        Themes.register(spec)
        return true
    }

    /** Unregister a theme by id. Returns true if it was present. */
    public fun unregisterTheme(id: String): Boolean {
        val removed = themes.remove(id) != null
        Themes.unregister(id)
        return removed
    }

    /** Look up a theme by id. */
    public fun theme(id: String): ThemeSpec? = themes[id]

    /** All registered themes. */
    public fun themes(): List<ThemeSpec> = themes.values.toList()

    /** Themes that run on a given target ("android-tv" or "web"). */
    public fun themesForTarget(target: String): List<ThemeSpec> =
        themes.values.filter { it.targets.contains(target) }.toList()
}
