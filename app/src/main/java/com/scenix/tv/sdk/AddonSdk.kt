package com.scenix.tv.sdk

import org.json.JSONObject

/**
 * Public SDK surface for third-party add-on developers.
 *
 * An add-on is a JSON manifest served over HTTPS that declares what content it can provide
 * (catalogs, meta, streams, subtitles) and how to request it. The TV validates the manifest,
 * plans safe requests, and fetches data through its own network stack — the add-on never runs
 * code inside the TV process.
 *
 * SUPERSEDED MIRROR. The LIVE add-on model is `com.scenix.tv.core.AddonSpec` (configured entry) and
 * `com.scenix.tv.core.AddonManifestDomain` (parsed manifest + request planner) in core/. The classes
 * in this file duplicate that surface only to back the `SdkRegistry` facade and are deprecated; the
 * JSON manifest schema (see sdk/README.md) is the real contract, and new code should use the core
 * types rather than this mirror.
 */

/**
 * One add-on manifest, as declared by a developer and validated by the TV.
 *
 * Deprecated mirror of `com.scenix.tv.core.AddonSpec`; kept only for the `SdkRegistry` facade.
 *
 * @property id — stable add-on identifier (reverse-domain style, e.g. "com.example.myanime")
 * @property name — human-readable name shown in Settings -> Sources
 * @property manifestUrl — HTTPS URL to the manifest JSON
 * @property enabled — whether this add-on is active
 */
@Deprecated(
    "Duplicate of com.scenix.tv.core.AddonSpec; the live add-on model is in core/.",
    ReplaceWith("com.scenix.tv.core.AddonSpec(id, name, manifestUrl, enabled)"),
)
public data class AddonSpec(
    public val id: String,
    public val name: String,
    public val manifestUrl: String,
    public val enabled: Boolean = true,
)

/**
 * Declared capability of one resource type (catalog, meta, stream, subtitles).
 *
 * @property resource — resource name: "catalog", "meta", "stream", or "subtitles"
 * @property types — media types this resource serves (e.g. ["movie", "series"]). Empty = all types.
 * @property idPrefixes — if non-empty, only remote IDs starting with one of these prefixes are accepted.
 */
public data class AddonResourceSpec(
    public val resource: String,
    public val types: List<String> = emptyList(),
    public val idPrefixes: List<String> = emptyList(),
)

/**
 * One catalogue declared by the add-on.
 *
 * @property type — media type ("movie", "series", "live", ...)
 * @property id — stable catalogue id
 * @property name — human-readable catalogue name
 * @property extras — query parameters the catalogue accepts (search, skip, etc.)
 */
public data class AddonCatalogSpec(
    public val type: String,
    public val id: String,
    public val name: String,
    public val extras: List<AddonExtraSpec> = emptyList(),
)

/**
 * One query extra accepted by a catalogue.
 *
 * @property name — extra parameter name (e.g. "search", "skip", "genre")
 * @property required — whether this extra must be supplied
 * @property options — closed list of allowed values, or empty for free-form
 */
public data class AddonExtraSpec(
    public val name: String,
    public val required: Boolean = false,
    public val options: List<String> = emptyList(),
)

/**
 * A single planned request produced by the TV's manifest planner. The add-on developer uses
 * this shape to understand what URLs the TV will call; the TV builds and signs every request.
 *
 * @property resource — resource type ("catalog", "meta", "stream", "subtitles")
 * @property relativePath — escaped, relative path appended to the add-on's manifest base URL
 */
public data class AddonRequest(
    public val resource: String,
    public val relativePath: String,
)

/**
 * Capability hints declared in the manifest's behaviorHints block.
 */
public data class AddonConfigurationHints(
    public val configurable: Boolean = false,
    public val configurationRequired: Boolean = false,
    public val adult: Boolean = false,
    public val peerToPeer: Boolean = false,
    public val epgProvider: Boolean = false,
)

/**
 * Parsed manifest metadata and request planner. Third-party developers use this to validate
 * their own manifests before publishing, and to understand what requests the TV will make.
 *
 * Construct with [parse] from a raw manifest JSONObject, or with [fromParts] for testing.
 */
public class AddonManifestDomain internal constructor(
    public val id: String,
    public val name: String,
    public val version: String,
    public val resources: List<AddonResourceSpec>,
    public val catalogs: List<AddonCatalogSpec>,
    public val configuration: AddonConfigurationHints,
) {

    /** Whether this add-on declares the given resource. */
    public fun has(resource: String): Boolean = resources.any { it.resource.equals(resource, ignoreCase = true) }

    /** Media types this resource serves for the given resource name. */
    public fun types(resource: String): List<String> =
        resources.firstOrNull { it.resource.equals(resource, ignoreCase = true) }?.types.orEmpty()

    /** Plan a catalogue request: /catalog/{type}/{id}[/extras].json */
    public fun planCatalog(type: String, catalogId: String, values: Map<String, String> = emptyMap()): AddonRequest? {
        val catalog = catalogs.firstOrNull { it.type == type && it.id == catalogId } ?: return null
        for (extra in catalog.extras) {
            if (extra.required && values[extra.name].isNullOrBlank()) return null
        }
        val extraPath = values.entries.joinToString("/") { "${it.key}=${it.value}" }
        val path = if (extraPath.isNotEmpty()) "$extraPath" else "default"
        return AddonRequest("catalog", "catalog/$type/$catalogId/$path.json")
    }

    /** Plan a metadata request: /meta/{type}/{id}.json */
    public fun planMeta(type: String, remoteId: String): AddonRequest? {
        if (!has("meta")) return null
        return AddonRequest("meta", "meta/$type/$remoteId.json")
    }

    /** Plan a stream request: /stream/{type}/{id}.json */
    public fun planStreams(type: String, remoteId: String): AddonRequest? {
        if (!has("stream")) return null
        return AddonRequest("stream", "stream/$type/$remoteId.json")
    }

    /** Plan a subtitles request: /subtitles/{type}/{id}/{lang}.json */
    public fun planSubtitles(type: String, remoteId: String, language: String): AddonRequest? {
        if (!has("subtitles")) return null
        return AddonRequest("subtitles", "subtitles/$type/$remoteId/$language.json")
    }

    companion object {
        /** Parse and validate a raw manifest JSONObject. Returns null on invalid input. */
        @JvmStatic
        public fun parse(body: JSONObject): AddonManifestDomain? {
            return try {
                val id = body.optString("id", "")
                val name = body.optString("name", "")
                val version = body.optString("version", "")
                val resources = parseResources(body.optJSONArray("resources"))
                val catalogs = parseCatalogs(body.optJSONArray("catalogs"))
                val hints = body.optJSONObject("behaviorHints")
                val configuration = AddonConfigurationHints(
                    configurable = hints?.optBoolean("configurable", false) ?: false,
                    configurationRequired = hints?.optBoolean("configurationRequired", false) ?: false,
                    adult = hints?.optBoolean("adult", false) ?: false,
                    peerToPeer = hints?.optBoolean("peerToPeer", false) ?: false,
                    epgProvider = hints?.optBoolean("epgProvider", false) ?: false,
                )
                AddonManifestDomain(id, name, version, resources, catalogs, configuration)
            } catch (_: Exception) {
                null
            }
        }

        /** Build from typed parts (useful for unit tests without Android JSON classes). */
        @JvmStatic
        public fun fromParts(
            resources: List<AddonResourceSpec>,
            catalogs: List<AddonCatalogSpec>,
            configuration: AddonConfigurationHints = AddonConfigurationHints(),
        ): AddonManifestDomain =
            AddonManifestDomain("", "", "", resources, catalogs, configuration)

        private fun parseResources(source: org.json.JSONArray?): List<AddonResourceSpec> {
            val out = mutableListOf<AddonResourceSpec>()
            if (source == null) return out
            for (i in 0 until source.length()) {
                val raw = source.opt(i)
                val name = when (raw) {
                    is String -> raw
                    is org.json.JSONObject -> raw.optString("name", "")
                    else -> ""
                }
                if (name.isBlank()) continue
                val types = mutableListOf<String>()
                if (raw is org.json.JSONObject) {
                    val arr = raw.optJSONArray("types")
                    if (arr != null) for (j in 0 until arr.length()) types.add(arr.optString(j, ""))
                }
                out.add(AddonResourceSpec(name, types))
            }
            return out
        }

        private fun parseCatalogs(source: org.json.JSONArray?): List<AddonCatalogSpec> {
            val out = mutableListOf<AddonCatalogSpec>()
            if (source == null) return out
            for (i in 0 until source.length()) {
                val raw = source.optJSONObject(i) ?: continue
                val type = raw.optString("type", "")
                val id = raw.optString("id", "")
                val name = raw.optString("name", "")
                if (type.isBlank() || id.isBlank()) continue
                val extras = mutableListOf<AddonExtraSpec>()
                val arr = raw.optJSONArray("extra")
                if (arr != null) {
                    for (j in 0 until arr.length()) {
                        val e = arr.opt(j)
                        val ename = when (e) {
                            is String -> e
                            is org.json.JSONObject -> e.optString("name", "")
                            else -> ""
                        }
                        if (ename.isNotBlank()) {
                            val required = if (e is org.json.JSONObject) e.optBoolean("isRequired", false) else false
                            extras.add(AddonExtraSpec(ename, required))
                        }
                    }
                }
                out.add(AddonCatalogSpec(type, id, name, extras))
            }
            return out
        }
    }
}

/**
 * Parse a manifest from a JSON string. Returns null if the manifest is invalid.
 */
public fun parseManifest(json: String): AddonManifestDomain? {
    return try {
        AddonManifestDomain.Companion.parse(org.json.JSONObject(json))
    } catch (_: Exception) {
        null
    }
}

/**
 * Example: a minimal anime add-on manifest. Developers can copy this skeleton and adjust the
 * URLs, catalogs, and resources to match their backend.
 */
public val EXAMPLE_ADDON_MANIFEST: JSONObject = org.json.JSONObject().apply {
    put("id", "com.example.anime")
    put("name", "Example Anime")
    put("version", "1.0.0")
    put("description", "Example add-on SDK skeleton")
    put("types", org.json.JSONArray(listOf("series")))
    put("idPrefixes", org.json.JSONArray(listOf("anime-")))
    val resources = org.json.JSONArray()
    resources.put(org.json.JSONObject().put("name", "catalog").put("types", org.json.JSONArray(listOf("series"))))
    resources.put(org.json.JSONObject().put("name", "meta").put("types", org.json.JSONArray(listOf("series"))))
    resources.put(org.json.JSONObject().put("name", "stream").put("types", org.json.JSONArray(listOf("series"))))
    put("resources", resources)
    val catalogs = org.json.JSONArray()
    catalogs.put(org.json.JSONObject().put("type", "series").put("id", "top").put("name", "Top Series"))
    catalogs.put(org.json.JSONObject().put("type", "series").put("id", "search").put("name", "Search").put("extraSupported", org.json.JSONArray(listOf("search"))))
    put("catalogs", catalogs)
    val behaviorHints = org.json.JSONObject()
    behaviorHints.put("configurable", false)
    behaviorHints.put("adult", false)
    put("behaviorHints", behaviorHints)
}
