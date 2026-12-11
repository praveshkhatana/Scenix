# Addon surface (R6)

This document describes the add-on surface exactly as the hub implements it. Content enters the hub
only through add-ons; the contract lives in `hub/core/addons.js`. Nothing under the product API
(`/app/v1/*`) depends on the compatibility routes described below.

## How an add-on enters

There are two ways, and only these two:

- **Native.** A file in `hub/providers/`, loaded at boot. The hub ships these.
- **External.** Installed at runtime into `hub/data/addons.json` and hot-mounted on the next read —
  no code change, no restart. An external add-on speaks the community manifest protocol.

An external add-on answers a small set of JSON verbs, with its own configuration riding in the URL
path: the base of every request is the manifest URL minus `/manifest.json`. The verbs are
`GET /manifest.json`, `/catalog/…`, `/meta/…`, `/stream/…`, and `/subtitles/…`.

## Compatibility routes

These are the legacy addon surface, byte-compatible with the predecessor addon. Every one of them
requires a `.json` suffix; a path without it does not match and falls through.

| Route | Answers | Miss response |
| --- | --- | --- |
| `/manifest.json` | the merged addon manifest | — |
| `/catalog/<type>/<id>[/<extra>].json` | a catalog of metas | `404 { "metas": [] }` |
| `/meta/<type>/<id>.json` | one meta | `404 { "meta": null, "metas": [] }` |
| `/stream/<type>/<id>.json` | playable streams | `404 { "streams": [] }` |

Notes that matter to a client author:

- **The `.json` suffix is mandatory.** `/catalog/movie/popular.json` matches; `/catalog/movie/popular`
  does not. There is no `"default"` sentinel — a caller that passes no extra segment simply omits it,
  and an invented value would become a junk filter downstream.
- **The meta route carries a dual shape.** Spec clients read `metas`; the predecessor addon answered
  `meta`. The hub returns both keys on the miss path too, so a `404` is legible to every reader:
  `{ "meta": null, "metas": [] }`.
- **The catalog and stream routes do not hard-gate on a type.** Each provider's legacy handler answers
  `null` for a type it does not serve, which becomes an honest `404` rather than a wrong empty list.
- **The surface is advertised.** The hub's `/healthz` response embeds the capabilities object and a
  `compat` block listing the routes (`/manifest.json`, `/catalog/`, `/meta/`, `/stream/`) and the ids of
  the add-ons currently serving them, so a client can discover the surface instead of guessing it.

## Addon-first switching

The add-ons a household installed are its own choice, so they are authoritative: content and streams
resolve from them first, and the built-in providers become the fallback.

The hub used to rank sources by a stored priority in ascending order (lower number trusted first), with
every shipped native provider sitting between `10` and `70` while an installed add-on defaulted to `40`
or higher — so the permanent indexers outranked the add-ons the user actually installed. The current
surface reverses that at the one place every add-on passes through:

- Built-in floor: `BUILT_IN_PRIORITY_FLOOR = 10` (the lowest priority any shipped provider uses).
- Spread: `USER_PRIORITY_SPREAD = 100`.
- Running priority of an external add-on: `Math.min(FLOOR - 1, stored - SPREAD)` — a default add-on at
  `40` folds to `-60`, `41` to `-59`, and so on, so the owner's own ordering between add-ons survives
  and even a hand-spelled extreme stays below every built-in.

The stored `entry.priority` in `hub/data/addons.json` is **not** rewritten — that file stays the owner's
record and the settings source of truth; the fold lives only in the running provider's priority. Debrid
stays off by default and plays no part in this path.

## Personal keys are optional

Enrichment that needs a personal API key reads `hub/data/keys.json`. The file is optional:

- It lives on the host box only and is never committed — `hub/data/` is not tracked and is not copied
  by the deploy script, so a key cannot leak into the repository or onto another machine by accident.
- Every reader treats a missing key as "ask nobody": with no key the route answers quietly with what it
  already knows, and never fails. Absence is normal, not an error.
- The path can be overridden with an environment variable, and the file is best kept at mode `600`.
- The hub prints key names, never values.

## Games from an add-on

Game mode reads the same installed list. Every enabled external add-on is asked for one plain static
JSON file, `GET <addon-base>/games.json`, with no protocol beyond that file. An item needs a non-blank
`id`, `title`, and an `http(s)` `playUrl`; a row needs at least three valid items or it is dropped; at
most eight rows and sixty items per add-on are kept, and bodies over 4 MB are ignored. A `fallbackUrl`,
when present, is tried once automatically when the first host refuses the request. Dead add-ons cost
nothing — their shelves simply stop carrying rows.