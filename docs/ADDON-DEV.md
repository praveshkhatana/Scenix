# Add-on developer guide

This is the author-side contract: what you build, what fields Scenix actually reads, and how a person
installs your add-on. The hub-side routing, compatibility routes and priority folding live in
[ADDON-SURFACE-R6.md](ADDON-SURFACE-R6.md); this document never repeats them, it points at them.

Owners of every fact below, named once:

- manifest validation and config schema: `packages/sdk/addon-sdk.js` (`validateManifest`,
  `normalizeConfig`, `createAddonTransport`)
- browser-direct install door: `packages/shell-web/addon-direct.js` (`normalizeAddonUrl`,
  `probeManifest`)
- community directory rows: `packages/core/mock-source.js` (`createAddonAdmin`)
- the hub consumer that parses your answers: `hub/core/addons.js` (`fetchCatalog`, `toItem`,
  `parseStream`, `subtitles`, `sourcesFromStreams`)

## What an add-on is

Data plus a manifest. There is no code to deploy on our side: you host JSON over HTTP and answer
four verbs from your own base URL. A person reaches you through one of three doors, and which door
they use changes nothing about what you serve:

1. **Community directory** - curated rows on the Add-ons shelf (`createAddonAdmin`).
2. **Hub install** - pasted into the household hub, hot-mounted without a restart
   (ADDON-SURFACE-R6.md, "How an add-on enters").
3. **Browser direct** - pasted into the Add-ons shelf box; fetched straight from the person's device
   with no hub in the path (`addon-direct.js`). This is the standalone promise: the hub accelerates,
   it never gates. Because this door fetches from the browser, serve your responses with permissive
   CORS (`Access-Control-Allow-Origin: *`); the other two doors are server-to-server and do not care.

The probe for door 3 accepts either spelling of the base - `https://you.dev` or
`https://you.dev/manifest.json` - and de-duplicates them by origin+path (`baseUrlOf`). It times out
after 8 seconds (`PROBE_TIMEOUT_MS`) and refuses non-JSON answers with a human-readable reason.

## The manifest

Required by the validator (`validateManifest`): `id`, `name`, `version` as non-empty strings, and
`config` as an array. Optional but read at probe time (`probeManifest`): `description`, `types`
(array of strings), `resources` (array of `{ name }`).

```json
{
  "id": "com.example.minimal",
  "name": "Example Catalog",
  "version": "1.0.0",
  "description": "A minimal honest add-on.",
  "types": ["movie"],
  "resources": ["catalog", "meta", "stream"],
  "config": [
    { "key": "apiKey", "type": "text", "title": "API key" },
    { "key": "safeMode", "type": "checkbox", "default": false },
    { "key": "maxResults", "type": "number", "min": 1, "max": 50, "default": 20 }
  ]
}
```

Config semantics that the settings form and the transport agree on (`normalizeConfig`): a checkbox is
present-and-true when checked; **unchecked means the key is absent**, never `false`. Numbers are
clamped to `min`/`max`. Selects fall back to their default outside their option list.

## The four verbs

Your base is the manifest URL minus `/manifest.json`. On the hub-compatibility surface the `.json`
suffix is mandatory and there is no `"default"` sentinel (ADDON-SURFACE-R6.md); the hub asks you with
exactly these shapes:

| Verb | Asked as | You answer |
| --- | --- | --- |
| catalog | `GET /catalog/<type>/<id>/<extra>.json` where `<extra>` is `search=`, `genre=` or `skip=` joined, or the literal `default` | `{ "metas": [ ... ] }` |
| meta | `GET /meta/<type>/<id>.json` (series episodes address as `<showId>:<season>:<episode>`) | one item object |
| stream | `GET /stream/<type>/<id>.json` (same episode triple) | `{ "streams": [ ... ] }` |
| subtitles | `GET /subtitles/<type>/<id>/<lang>.json` | `{ "subtitles": [ ... ] }` |

Optional fifth door: `GET <base>/games.json`, rules in ADDON-SURFACE-R6.md ("Games from an add-on").

Misses must be honest, because the UI renders them gracefully: a catalog miss is
`404 { "metas": [] }`, a stream miss `404 { "streams": [] }`, a meta miss
`404 { "meta": null, "metas": [] }`. An empty-but-200 `{"streams":[]}` is treated as "no opinion",
not as a fact about the title, so the cache keeps serving older copies - say nothing rather than lie.

### Meta fields we read (`toItem`)

`id` is mandatory - a meta without it is dropped, not repaired. Everything else is optional and an
absent field stays absent:

- `name` -> title, `year`, `poster`, `background` -> backdrop, `logo`
- `imdbRating` -> rating stamped `source: IMDb` (the viewer's own taste score lives separately as
  `match`; never print your rating as a percentage match)
- `certification` -> maturity, `runtime` -> duration, `language`/`languages`, `genres` or `genre`
- `description` -> overview, `tagline`, `cast`, `director` and `writer` -> crew (first four names)
- `country`
- for series: `videos` -> the episode map (`season`, `episode` per entry). Without it the hub can only
  ask for the bare show id and lands the viewer on whichever episode upstream picks.

### Stream fields we read (`parseStream`)

One entry may describe a torrent, an HTTP file, an HLS playlist or a service link; the kind is
derived, not declared:

- delivery: `url`, or `externalUrl`, or `yt`; `infoHash` or a `magnet:` anywhere makes it a torrent
  (a bare info hash becomes a magnet with public trackers attached)
- `externalUrl` without `url` marks a service page ("watch it on Netflix"): kept in the picker, but
  play() never hands a TV a web page
- `name`: first line is the release label, second line is scanned for quality (`720p`, `4K`)
- `title`: scanned for size (`"1.22 GB"`) and swarm count (`"👤 123"`); prefer the numeric
  `videoSize` when you have it - text parsing is a fallback, not a request
- `quality`, `lang`/`language` if stated; `behaviorHints` carries `filename`, `bingeGroup`,
  `proxyHeaders`, `notWebReady`
- audio language: multi-language releases should state the whole set in the title
  (`[Tamil + Telugu + Hindi]`); we read every language named, not just the first

What you get back after ranking: entries are banded by quality and spread across a dozen slots with
shares 50/30/20 per band (an unknown band never takes more than two), sharpest-first within each
band but never one band filling every slot. State an honest quality or release name and the picker
can place your copy; state nothing and it caps you.

### Subtitle fields we read (`subtitles`)

Entries need `url`; everything else is courtesy. `id` defaults to a stable addon-scoped string,
`name` falls back through `filename` then `file`, `lang` falls back to the requested language, and
`format` is a claim we verify by sniffing the served bytes before believing.

## Test it the way a person will

1. Serve the four verbs from any static or dynamic host with CORS open.
2. `curl https://your.base/manifest.json` - JSON, id/name present.
3. Open the app, Add-ons shelf, paste the base into the direct-add box, press **Add add-on**.
   The probe names its refusal out loud (HTTP status, non-JSON, timeout) instead of failing quietly.
4. Check `/healthz` on a hub: its `compat` block lists the routes and the ids of add-ons serving
   them, which is how a client discovers the surface instead of guessing it.

The reference consumer for every shape above is `hub/core/addons.js`; when in doubt about a field,
that file is the truth and this guide defers to it.