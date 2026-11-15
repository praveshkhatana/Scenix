# Rails and categories: what the big apps do, what this hub can compute today

Deliverable A of task-11 (research by `stremio-research`, read-only, 2026-11-15 21:4x IST). This is the
base for the two build tasks this document asks for, which are not on the board yet. Nothing here is a wish list: each row says whether the data already
exists on this box.

## Two rules that separate a curated screen from an add-on dump

1. Every rail answers a question about **this viewer** ("what did you leave unfinished?", "what did you
   just finish?", "what do people like you finish?") or a question about **the catalogue** ("what's new in
   this category?", "what's best-rated in this decade?"). Engagement rails are ours; catalogue rails may
   come from add-ons.
2. Rails are **ranked, not listed**, and an empty rail is deleted rather than rendered as "Nothing here".

Rail families seen in shipping apps (Netflix/Max/Prime/Disney+/Plex/Jellyfin): Continue Watching; New
Episodes Of / Next Up; Because You Watched X (usually two, different seeds); My List; Because You Like
<actor/genre>; Top 10 / Trending; Critically Acclaimed / Award-Winning; Recently Added / New Releases;
Franchise collections; Mood rails ("relaxing", "feel-good"); category drill-downs with paging; entitlement
rails ("leaving soon"); kids rails per profile. Provenance note: Jellyfin's rail registry is public code
(one file per section under `jellyfin-web/src/components/homesections/sections`); the other apps' rail
*names* are in-app observation, not documented publicly.

## Data this hub actually holds (measured from the live box)

`data/library.json` = 1748 identities (identity + addedAt only). `data/item-cache.json` = 784 mapped items.
Coverage across those 784: type/addedAt 100%, overview 83.4%, genres 82.4% (31 distinct), year 80.0%,
`rating.value` 72.3% (median 7.6; 160 items ≥ 8.0), cast 69.5%, durationMs 69.4%, releasedAt 66.5%, crew
58.8%, country 58.5%, episodes 31.6%, **languages only 2.4%**.

Already shipped: 32 row plugins in `hub/rows/**` — `continue`, `mylist`, `because`/`because-2`
(seed similarity via `core/hooks.js`), `moodboard` (`core/taste.js` fingerprint over genres/cast/crew/
languages/types/decade, weighted by recency × completion, half-life 45 d watches / 180 d reactions),
`top10`/`trending`/`toprated`, `justadded`/`newreleases`, `genres` + 7 taste-genre rows through
`core/catalogs.js`, plus kids/live/regional rows.

## Tier 1 — computable today, no new provider

New Episodes Of (`item.episodes[]` minus `progress.episode`); Because You Like <person> (fingerprint's top
people filtered through cached cast/crew); Restart candidates (`positionMs/watchedMs` > 40%, unfinished,
3+ weeks old); Rewatch/comfort; Plays-right-now / buffer-free-tonight (`data/probe-cache.json` +
`core/live-health.js` — a rail Netflix cannot offer because we measure the pipe).

## Tier 2 — needs one new field on data we already fetch

Real Top 10 needs a **play counter**: `setProgress()` overwrites and never counts
(`hub/core/store.js:107`) — add `plays` to the progress entry, `rows/top10.js` is then the only file that
changes. Acclaimed-with-integrity needs `rating.votes`, which `core/ratings.js:476-482` already fetches
from TMDB and throws away. Franchise rails need the TMDB `collection` id (the call `cast.js` already
makes). Mood rails ship first as **derived predicates** (runtime + maturity band + rating band + genre),
labelled as derived; true micro-genre tags come from TMDB `keywords` on the find call we already make.

## Tier 3 — needs a provider we do not have

Award-winners (Wikidata or an Oscars shelf), per-service entitlement/expiry, upstream trending (Trakt/TMDB
addon shelves).

## What an add-on may legitimately occupy (measured across 97 community addons)

Resources declared: subtitles 44, catalog 40, meta 23, stream 19, addon_catalog 1. Catalog `extra` slots
in use: `genre` 74, `skip` 65, `search` 19, `lastVideosIds` 2, `calendarVideosIds` 1. 66/97 are
config-through-URL (`behaviorHints.configurable`).

- Stream addons (Torrentio, Comet, MediaFusion, TorBox…) → the **source list only**, plus its badges. They
  must never create a shelf.
- Cinemeta → the browse spine: category pages, decade/rating sub-rows, new-episodes feed. Never Home order.
- WatchHub → the "also available legally on…" credit block on the detail page; never a Home row.
- Catalog addons (TMDB, RPDB incl. IMDb-Top-250-style shelves and rating-burned posters, Streaming Catalogs
  per service+region, TMDB Collections, Anime Seasons) → **category sub-rows, franchise rails, opt-in
  shelves**. Non-media types (`anime`, `channel`, games) stay inside their own mode and must not leak into
  film rails.
- List/tracking addons (Trakt, AIOLists, AddMovie) → may supply "My List"-shaped content, but they are not
  this house's history. Trakt also demonstrates the failure mode: an expired token renders as a shelf
  literally titled `trakt_auth … error, please reauthenticate`.
- Detail-page extras: addons already offer more credits and "after you watch this" style shelves; that is
  where the owner's "some add-ons show more credits / watch-next" flexibility belongs.

The mess the owner is complaining about appears the moment Home renders `catalog` resources 1:1: ~40
shelf-publishing addons × ~5 catalogs ≈ 200 rows, the same title eight times, error-titled shelves, wrong
region/language. The hub already avoids this by asking a **capability** question ("any catalog accepting
`genre=Horror`") instead of naming an addon, deduping by identity, running `rules/`, then trimming to
`row.max`. Keep that.

## Concrete gaps found while measuring (each one is a build task, not a board id yet)

1. `fetchCatalog` (`hub/core/addons.js:1806-1814`) sends `search|genre|skip` and caches per URL, **but no
   caller anywhere passes `skip`**, and a catalog descriptor's `pageSize` is parsed and never read. So a
   category page today is cached-library + first page of live shelves capped at `SEARCH_MAX*4 = 240` items
   (`hub/index.js:6239-6277`) with **no total count** — which is exactly "it never shows all available
   titles in one category".
2. The row contract (`hub/core/registry.js`: id/title/card/order/scope/max/build/label) has **no
   provenance field**, so a mystery row cannot be traced to the provider that filled it. Every row payload
   should carry where its content came from, echoed in `/app/v1/manifest` and `/healthz`.
3. Rail control is global today (`rows.hidden`/`rows.order` in `data/settings.json`), not per profile —
   the owner asked for user control over rows.
