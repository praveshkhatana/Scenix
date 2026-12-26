/* ==========================================================================
   packages/shell-web/hub-source.js - wave 12: the hub-backed adapter.

   The mock source stays the only place item() lives (contract (e)); this
   file is the SEPARATE adapter that answers from the hub on this network
   when it is up. Every endpoint: probe gate first (cached 30s so a keystroke
   does not re-probe), then a GET against the probe base with its own
   timeout. Any refusal - 401, 403, 404, timeout, bad JSON - resolves null
   and the screen says so on one honest line. No mixing: a screen renders
   from exactly one source, and the state line names that source.

   Endpoints touched (all open, same-origin or ?hub= override):
     /app/v1/home, /app/v1/search?q=, /app/v1/meta/<id>, /app/v1/profiles, and the wave-13 POST /app/v1/play.
   Admin-locked paths are never called from here.
   ========================================================================== */

const PROBE_CACHE_MS = 30000;

/* Verbatim state lines, one per state. r326 copy pass: same honesty, product
   voice - the internal words (mock, fixture) demoted to the settings mode
   line and the admin shelves, where a builder reads them. */
export const HOME_SOURCE_HUB = 'Rows from the hub on this network.';
export const HOME_SOURCE_MOCK = 'Demo library shown - the hub is not answering on this network.';
/* r160: a third, honest state for the slow window - probe said ON but the rows
   GET had not landed inside the paint budget, so fixtures stood in. */
export const HOME_SOURCE_SLOW = 'Hub rows on the way - the demo shelf stays up until they land.';
/* r167: fourth honest state - the presence probe itself is still in flight past
   the paint budget, so neither hub nor mock verdict exists yet and the line
   must not pretend either way. */
export const HOME_SOURCE_PROBING = 'Checking for a hub - the demo shelf stays up until it answers.';
export const SEARCH_SOURCE_HUB = 'Live results from the hub on this network.';
export const SEARCH_FALLBACK_LINE = 'The hub did not answer search - showing demo titles instead.';
export const DETAIL_FALLBACK_LINE = 'No hub answer for this title - showing the demo shelf copy.';
export const DETAIL_MISS_LINE = 'Neither the hub nor the demo shelf carries this id.';
export const MODE_LINE_HUB =
  'This visit runs hub-backed: home, search and detail ask the hub first, and any refusal falls back to the demo shelf, said on screen.';
export const MODE_LINE_MOCK =
  'No hub on this network - every shelf runs on the built-in demo library.';

/* r247: the meta feed owns one owner here, in hub-source.meta(): every re-entry
   (back-loop seat walks, detail-to-player round trips) used to pay the full
   network round trip again because each surface re-fetched on mount. This map
   dedupes concurrent callers into a single flight and keeps resolved answers
   for the session lifetime. Empty answers and failures are evicted so a hub
   flap stays retryable on the next open; a catalog edit mid-session needs a
   reload - reload is the documented invalidation door. */
const scMetaCache = new Map();

/* r246: the hub meta answer already carries a flat episodes[] list for
   series ({season, episode, title, synopsis, releasedAt, thumb, remoteId}),
   but no shell surface consumed it - buildHubPlayer had no episode concept at
   all, so a hub-backed series could never leave its first episode. These three
   functions are the single owners of the episode vocabulary: wireEpisodes
   normalizes any wire payload (the r229 rule applied to episodes), epToken
   names one episode for badges and chips, epLine writes the full chip line.
   Module-level because three surfaces consume them (detail shelf, hub player,
   fixture player) and none may grow its own dialect. */
export function wireEpisodes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const rawNum = Number(e.episode ?? e.number ?? e.num);
    const number = isFinite(rawNum) && rawNum > 0 ? Math.round(rawNum) : null;
    const rawSeason = e.season == null ? NaN : Number(e.season);
    const season = isFinite(rawSeason) && rawSeason >= 0 ? Math.round(rawSeason) : null;
    const title = typeof e.title === 'string' ? e.title : '';
    if (!title && number == null && season == null) continue; /* unnameable row */
    let year = null;
    if (typeof e.releasedAt === 'number' && isFinite(e.releasedAt) && e.releasedAt > 0) {
      const y = new Date(e.releasedAt).getFullYear();
      if (isFinite(y) && y > 1900) year = y;
    }
    out.push({
      num: number != null ? number : out.length + 1,
      number,
      season,
      title,
      synopsis: typeof e.synopsis === 'string' ? e.synopsis : '',
      thumb: typeof e.thumb === 'string' ? e.thumb : '',
      remoteId: typeof e.remoteId === 'string' ? e.remoteId : '',
      year,
      /* r266: runtime was normalized away here, so the one fact an episode
         picker actually weighs (how long is this copy) never reached any
         surface. Pass it through like every other honest field. */
      durationMin:
        isFinite(Number(e.durationMin)) && Number(e.durationMin) > 0
          ? Math.round(Number(e.durationMin))
          : null,
    });
  }
  return out;
}

export function epToken(ep) {
  if (!ep) return '';
  if (ep.season != null && ep.number != null) return `S${ep.season}:E${ep.number}`;
  const n = ep.number != null ? ep.number : ep.num;
  return n != null ? `Ep ${n}` : '';
}

export function epLine(ep) {
  if (!ep) return '';
  const token = epToken(ep);
  return ep.title ? `${token} - ${ep.title}` : token;
}

/* r246: one owner for the episode URL grammar, because two surfaces build it
   (the detail shelf tiles and the player's own sheet chips/next pill) and a
   fork here would desync resume keys from shared links. A season-less list
   rides season 0; parseEpParam on the player side accepts that shape. */
export function epUrl(id, ep) {
  const season = ep && ep.season != null ? ep.season : 0;
  let number = 1;
  if (ep) {
    if (ep.number != null) number = ep.number;
    else if (ep.num != null) number = ep.num;
  }
  return `#/player/${id}?ep=${season}-${number}`;
}

export function createHubSource(hub) {
  let cached = null; /* { present, at } - the probe gate, cached briefly */

  async function hubOn() {
    if (cached && Date.now() - cached.at < PROBE_CACHE_MS) return cached.present;
    const st = await hub.probe();
    cached = { present: st.present, at: Date.now() };
    return st.present;
  }

  /* Settings re-probe clears the cache so the next screen sees the new truth. */
  function invalidate() {
    cached = null;
  }

  /* hub item -> shell item shape. Absolute poster/backdrop URLs ride
     through; missing fields stay missing instead of being invented. The
     hue pair is decorative stage-light for the gradient fallback only. */
  /* Hub ratings arrive as {value, source} objects or plain strings; the
     shell meta line wants one readable string, never "[object Object]". */
  function ratingText(r) {
    if (typeof r === 'string') return r;
    if (typeof r === 'number') return String(r);
    if (r && typeof r === 'object') return String(r.value ?? r.label ?? '');
    return '';
  }

  /* A genre literally named "Undefined" is missing data, not a fact about
     the content; it drops out of the chip row instead of shipping as noise. */
  function genreList(g) {
    if (!Array.isArray(g)) return [];
    return g.filter((x) => typeof x === 'string' && x && x !== 'Undefined' && x !== 'Unknown');
  }

  /* r229: addon meta is third-party payload - cinemeta on the household hub
     ships cast as {name, character, profile} objects while older rigs sent bare
     strings. The wire boundary owns the shape decision so no screen can crash on
     one addon's opinion: every entry becomes {name, character, profile}, legacy
     string entries keep working, anything unnameable drops out. */
  function personList(c) {
    if (!Array.isArray(c)) return [];
    const out = [];
    for (const e of c) {
      if (typeof e === 'string') {
        if (e) out.push({ name: e, character: '', profile: null });
        continue;
      }
      if (e && typeof e === 'object' && typeof e.name === 'string' && e.name) {
        out.push({
          name: e.name,
          character: typeof e.character === 'string' ? e.character : '',
          profile: typeof e.profile === 'string' && e.profile ? e.profile : null,
        });
      }
    }
    return out;
  }

  /* r229: the household hub meta answer carries a real provider list under
     sources (fenixflix/torrentio style entries with label, quality, seeders).
     The shell used to drop it because its own mock never had one; the wire
     boundary owns the shape now so the streams panel can show live choices.
     band normalizes display quality tokens onto the hero chip vocabulary. */
  const BAND_OF = { '2160p': 'uhd', '4k': 'uhd', uhd: 'uhd', '1080p': 'fhd', fhd: 'fhd', '720p': 'hd', hd: 'hd', '480p': 'sd', sd: 'sd' };
  function sourceList(s) {
    if (!Array.isArray(s)) return [];
    const out = [];
    for (const e of s) {
      if (!e || typeof e !== 'object') continue;
      const q = typeof e.quality === 'string' ? e.quality : '';
      const label = typeof e.label === 'string' && e.label ? e.label
        : (typeof e.tagline === 'string' && e.tagline ? e.tagline : (q || 'unnamed stream'));
      out.push({
        label,
        quality: q,
        band: BAND_OF[q.toLowerCase()] || null,
        provider: typeof e.provider === 'string' ? e.provider : '',
        note: typeof e.tagline === 'string' && e.tagline ? e.tagline : null,
        audio: [],
      });
    }
    return out;
  }

  function toItem(it) {
    return {
      id: it.identity,
      title: it.title || it.identity,
      /* r160: the billboard kicker and kind pill need movie/series; the hub raw
         item carries it under kind (or type), the mapping used to drop it. */
      kind: typeof it.kind === 'string' ? it.kind : (typeof it.type === 'string' ? it.type : null),
      year: it.year || null,
      durationMin: it.durationMs ? Math.round(it.durationMs / 60000) : 0,
      genres: genreList(it.genres),
      match: typeof it.match === 'number' ? it.match : null,
      rating: ratingText(it.rating),
      poster: it.poster || null,
      posterFallback: null,
      backdrop: it.backdrop || null,
      backdropFallback: null,
      progress: typeof it.progress === 'number' && it.progress > 0 ? it.progress : 0,
      posterSpec: { hueA: 214, hueB: 252, title: it.title || it.identity },
      synopsis: it.overview || '',
      cast: personList(it.cast),
      streams: sourceList(it.sources),
    };
  }

  /* Hub rows -> shell rails. The genre row and the hub my-list row are
     skipped: the shell's categories shelf and my-list screen stay mock, and
     a hub rail there would mix sources on one screen. Preferred order
     first, capped at six rails. */
  const RAIL_ORDER = ['continue', 'top10', 'discover', 'justadded', 'live', 'taste-action'];
  function toRails(rows) {
    const usable = rows.filter(
      (r) => Array.isArray(r.items) && r.items.length && r.card !== 'genre' && r.id !== 'mylist',
    );
    const ordered = [];
    for (const key of RAIL_ORDER) {
      const hit = usable.find((r) => r.id === key);
      if (hit) ordered.push(hit);
    }
    for (const r of usable) {
      if (ordered.length >= 6) break;
      if (!ordered.includes(r)) ordered.push(r);
    }
    return ordered.map((r) => ({
      key: r.id,
      title: r.title || r.id,
      note: `${r.items.length} of ${r.total} titles from the hub.`,
      items: r.items.map(toItem),
    }));
  }

  /* Wave 13: playback. POST /app/v1/play with the body shape p81 carries
     (identity + position + quality + container + codecs); profile stays out -
     the hub answers anonymously. 35s timeout because a cold source negotiates
     for ten to thirty seconds on the box. A refusal is NOT null: the hub
     answered, just not with a copy, so the player gets {refusal: status} and
     says which door closed. null stays reserved for "no hub on this network". */
  /* r185: one negotiation per identical seat ask while it is in flight. A fast
     re-open (double tap on a card, route bounce home-and-back) used to fire a
     second POST /app/v1/play for the same identity while the first was still
     thinking - measured against a lagging mock hub: two answers 519ms apart.
     The key covers everything the body carries (identity, position, track
     picks); a genuinely different ask - retry from zero, new track choices -
     keeps its own door. Waiters share one promise and therefore one result
     object; callers read it, nothing mutates the seat after delivery. */
  const playInFlight = new Map();
  /* r310: the video codecs this browser can actually put on screen, asked of the media stack
     instead of asserted here. p81 already carried the exact matrix (hub/web/js/player.js
     CODEC_PROBES); this file used to hard-code raw fourcc strings ('avc1.42E01E') and that was
     quietly broken at the comparison layer: the hub collapses spellings to one family with
     rules/source_ranking.js codecFamily(), whose tables know the NAMES ('h264','hevc','av1',
     'vp9'), so a fourcc entry survived as its own unknown family - an H.264 copy then read as
     "this device cannot decode it", earned an unsupported flag and a pointless transcode ask.
     Measured same night: codecFamily('avc1.42E01E') === 'avc1.42e01e' vs 'h264'. Names come out
     of canPlayType; when no media stack exists to answer (unit tests, headless node) the list is
     EMPTY on purpose - the hub reads "client named nothing" as "imposes no constraint", which is
     the truth here, where a guessed constant would be a claim nobody checked. */
  const CODEC_PROBES = [
    ['h264', 'video/mp4; codecs="avc1.4d0028"'],
    ['hevc', 'video/mp4; codecs="hvc1.1.6.L153.B0"'],
    ['av1', 'video/mp4; codecs="av01.0.05M.08"'],
    ['vp9', 'video/mp4; codecs="vp09.00.10.08"'],
  ];
  function probedVideoCodecs() {
    try {
      if (typeof document === 'undefined' || !document.createElement) return [];
      const el = document.createElement('video');
      if (!el.canPlayType) return [];
      return CODEC_PROBES.filter(([, mime]) => el.canPlayType(mime) !== '').map(([name]) => name);
    } catch {
      return [];
    }
  }
  /* r309: ask for "any" container, not "mp4". Measured 2026-12-24: container:"mp4" made the hub
     answer every torrent with the /app/v1/remux door - even for copies that are already MP4 with
     browser-legal codecs, where the rewrap changes nothing - and on a box without ffmpeg that
     door answered 502 "ffmpeg exited -4058" mid-stream. A browser demuxes Matroska natively
     whenever the inner codecs are legal, so "any" lets the hub send the bytes that already play
     and reserve the remux door for copies that genuinely need wrapping or track mixing. */
  async function playIdentity(identity, opts = {}) {
    if (!(await hubOn())) return null;
    /* Wave 15: p81's negotiate body carries the viewer's track picks
       (audio / sub / audioMix) so a re-open keeps whatever the viewer is
       hearing now. Send them only when set - a plain re-open or the first
       seat leaves the hub free to pick its own defaults. */
    const body = {
      identity,
      positionMs: opts.positionMs || 0,
      quality: 'auto',
      container: 'any',
      codecs: probedVideoCodecs(),
    };
    if (opts.audio) body.audio = opts.audio;
    if (opts.sub) body.sub = opts.sub;
    if (opts.audioMix) body.audioMix = opts.audioMix;
    /* r220: an explicit band pick replaces the auto default; the coalescing
       key already covers it because the whole body shape rides the key. */
    if (opts.quality) body.quality = opts.quality;
    /* r246: a series seat names its episode here. The hub play route reads
       season/episode off the same body (hub core parses both fields), so the
       episode door needs no second endpoint - and the coalescing key must
       carry them too, or episode 2 would reuse episode 1's in-flight promise. */
    if (opts.season != null) body.season = opts.season;
    if (opts.episode != null) body.episode = opts.episode;
    /* r313: exclude is a real hub knob (the "this copy died, seat another"
       re-open) and was silently dropped - no body field, so a re-open after
       an error re-seated the same dead copy. Array only, deduped, capped so
       one session cannot grow the body without bound. */
    if (Array.isArray(opts.exclude) && opts.exclude.length) {
      body.exclude = [...new Set(opts.exclude.filter((s) => typeof s === 'string' && s.trim()))].slice(0, 16);
    }
    /* r315: a named copy from the hub's own alternatives list. The hub matches
       a copy by its label, so only id/label/provider go back - exactly the
       three fields p81's switchSource sends. Anything else stays home: an
       object the caller built from a stale answer must not smuggle extra
       shape into the seat. */
    if (opts.source && typeof opts.source === 'object') {
      const pick = {};
      for (const k of ['id', 'label', 'provider']) {
        if (typeof opts.source[k] === 'string' && opts.source[k].trim()) pick[k] = opts.source[k];
      }
      if (pick.id || pick.label) body.source = pick;
    }
    /* r313: the coalescing key used to hand-list eight fields, which quietly
       missed container and codecs - two asks that only differed in what the
       device could decode shared one promise and the second waiter got the
       first waiter's seat. The comment above said "covers everything the
       body carries"; it did not. The key is now derived from the body itself
       so any field added later is covered by construction. onAttempt and
       other local-only hooks are never written into body, so they stay out. */
    const key = JSON.stringify(body);
    const pending = playInFlight.get(key);
    if (pending) return pending;
    /* r309: p81's warming semantics, ported to this wire owner. A 503 with a
       JSON body from the hub means the engine is still fetching metadata or
       swarm bytes - a designed state, not a dead door - and the v1 player waited
       it out instead of showing the viewer a refusal. This module owns the wait
       so no screen re-implements it: bounded tries, the hub's own retryAfterMs
       when it states one, a hard ceiling per sleep, and the last refusal still
       returned as {refusal: status} exactly like before. A 503 WITHOUT a body
       is a dead door and breaks the loop on the first answer. */
    /* r309 addendum: the numbers below are p81's proven ones, ported over
       (hub/web/js/player.js PREPARE_TRIES block): seven attempts and a sleep
       that grows with each miss inside a 900..4000ms clamp. A second formula
       here would be a second opinion on the same question - one owner, one
       arithmetic. The optional onAttempt hook lets a screen paint each breath
       without owning any of the waiting itself. */
    const WARM_TRIES = 7;
    const run = (async () => {
      try {
        let res = null;
        for (let attempt = 0; attempt < WARM_TRIES; attempt++) {
          res = await hub.requestFull('/app/v1/play', 35000, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          if (res.status !== 503) break;
          const warmDoc = res.data && typeof res.data === 'object' ? res.data : null;
          if (!warmDoc) break;
          if (attempt < WARM_TRIES - 1) {
            const wait = Math.max(900, Math.min(4000, Number(warmDoc.retryAfterMs) || 1500) + attempt * 400);
            if (typeof opts.onAttempt === 'function') {
              try { opts.onAttempt(attempt + 1, wait, warmDoc.error || ''); } catch { /* a paint never blocks the wire */ }
            }
            await new Promise((sleep) => setTimeout(sleep, wait));
          }
        }
        if (res.status === 200 && res.data) return res.data;
        const refuseDoc = res.data && typeof res.data === 'object' ? res.data : null;
        if (!refuseDoc) return { refusal: res.status };
        /* The exhausted-warming answer carries the hub's own words and its list
           of copies it tried; both ride along so a refusal card can name the
           door that stayed shut instead of printing a bare status number. */
        /* r311: tonight's live refusals proved the hub writes two more honest
           sentences beyond error/tried: `detail` is a full human paragraph of
           what the press measured, `nextAction` names the move that can still
           work. Measured same night on imdb:tt7526136: detail explained "they
           are sending bytes, just not enough of them" while the card on screen
           still printed the old generic "no copy to seat" line - facts with a
           reader belong on the wire, so these two ride with the rest. Nothing
           else rides: the alternatives array stays home because no UI reads it
           yet, and a carried field nobody paints is dead weight. */
        return {
          refusal: res.status,
          tried: Array.isArray(refuseDoc.tried) ? refuseDoc.tried : [],
          why: refuseDoc.error || '',
          detail: typeof refuseDoc.detail === 'string' ? refuseDoc.detail : '',
          nextAction: typeof refuseDoc.nextAction === 'string' ? refuseDoc.nextAction : '',
        };
      } finally {
        /* Only this generation clears the slot: a later identical ask that
           arrived while this one settled must not evict its own successor. */
        if (playInFlight.get(key) === run) playInFlight.delete(key);
      }
    })();
    playInFlight.set(key, run);
    return run;
  }

  /* apiUrl in v2 terms: absolute URLs ride through, hub-relative paths get
     the probe base prefixed. */
  function apiUrl(u) {
    return /^https?:/i.test(u) ? u : hub.base() + u;
  }

  /* ---- r231: the LIVE community directory wire -------------------------------------
     Owner split ruling (written here first, honoured by screens/addons.js): the hub
     owns catalog MEMBERSHIP and descriptor facts whenever it answers - name, version,
     description, types and the installed flag derived from its own provenance store.
     This module owns the wire-to-descriptor normalization and nothing else; the screen
     owns projection (chips, search, hero) and the mock admin owns offline fallback.
     A live row carries live:true so the screen can route install/remove to these two
     routes instead of the local admin port:
       POST /app/v1/community-addon-directory/{id}/install  (acknowledgement body)
       DELETE /app/v1/addons/{id}                            (by addon id when known)
     The hub redacts transport addresses on purpose (no URL ever crosses this wire), so
     a live row can never feed the direct door by URL - that door owns its own inputs. */
  const LIVE_TILES = {
    Movies: { art: 'brand', glyph: 'film' },
    Series: { art: 'violet', glyph: 'tv' },
    Channels: { art: 'cyan', glyph: 'tower' },
    Utility: { art: 'slate', glyph: 'puzzle' },
  };

  function liveKindOf(types) {
    const t = Array.isArray(types) ? types : [];
    if (t.includes('movie')) return 'Movies';
    if (t.includes('series')) return 'Series';
    if (t.includes('channel')) return 'Channels';
    return 'Utility';
  }

  function normalizeLiveEntry(e) {
    const kind = liveKindOf(e && e.types);
    const tile = LIVE_TILES[kind];
    const id = String((e && e.id) || '').trim();
    if (!id) return null;
    return {
      id,
      name: String((e && e.name) || 'unnamed addon'),
      description: String((e && e.description) || ''),
      installed: !!(e && e.installed),
      state: e && e.installed ? 'ready' : null,
      version: (e && e.version) || null,
      /* The live index publishes no install tally; hiding the stat beats inventing one. */
      installs: null,
      kind,
      art: tile.art,
      glyph: tile.glyph,
      featured: false,
      live: true,
    };
  }

  /* Ported verbatim from p81 hub/web/js/api.js:342-356 - proxied copy first,
     then relative url, then the header-carrying proxy form, then raw url. */
  function streamUrl(target) {
    if (!target) return '';
    if (target.proxied && target.proxiedUrl) return apiUrl(target.proxiedUrl);
    if (target.url && !/^https?:/i.test(target.url)) return apiUrl(target.url);
    if (target.url && target.headers && Object.keys(target.headers).length) {
      const h = Object.entries(target.headers).map(([k, v]) => `${k}:${v}`).join('||');
      return apiUrl(`/app/v1/proxy?u=${encodeURIComponent(target.url)}&h=${h}`);
    }
    return target.url || '';
  }

  return {
    hubOn,
    invalidate,
    toItem,
    toRails,
    playIdentity,
    streamUrl,
    async getHome() {
      if (!(await hubOn())) return null;
      const j = await hub.request('/app/v1/home', 4000);
      return j && Array.isArray(j.rows) ? j : null;
    },
    async search(q) {
      if (!(await hubOn())) return null;
      const j = await hub.request(`/app/v1/search?q=${encodeURIComponent(q)}`, 8000);
      return j && Array.isArray(j.items) ? j.items.map(toItem) : null;
    },
    async meta(id) {
      if (!(await hubOn())) return null;
      const key = String(id);
      const cached = scMetaCache.get(key);
      if (cached) return cached;
      const flight = hub
        .request(`/app/v1/meta/${encodeURIComponent(id)}`, 12000)
        .then((j) => {
          const ok = j && j.identity ? j : null;
          if (!ok) scMetaCache.delete(key);
          return ok;
        });
      scMetaCache.set(key, flight);
      /* Observer only: evict failures so the next open retries, while the
         caller still sees the rejection on its own chain. */
      flight.catch(() => scMetaCache.delete(key));
      return flight;
    },
    async profiles() {
      if (!(await hubOn())) return null;
      const j = await hub.request('/app/v1/profiles', 3000);
      return j && Array.isArray(j.profiles) ? j : null;
    },
    /** The hub's redacted community directory, normalized; null on any refusal. */
    async directory() {
      if (!(await hubOn())) return null;
      const j = await hub.request('/app/v1/community-addon-directory', 9000);
      if (!j || !Array.isArray(j.entries)) return null;
      const entries = j.entries.map(normalizeLiveEntry).filter(Boolean);
      if (!entries.length) return null;
      return { notice: typeof j.notice === 'string' ? j.notice : '', entries };
    },
    /** Install one community entry by its opaque id. The acknowledgement is mandatory
        on this route; sending it here means the screen never has to know that rule. */
    async installCommunityAddon(id) {
      if (!(await hubOn())) return { ok: false, status: 0 };
      const res = await hub.requestFull(
        `/app/v1/community-addon-directory/${encodeURIComponent(id)}/install`,
        15000,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nonEndorsementAcknowledged: true }),
        },
      );
      return res.status === 200 && res.data
        ? { ok: true, data: res.data }
        : { ok: false, status: res.status, code: (res.data && res.data.code) || null };
    },
    /** Remove an installed addon by hub-side id; the caller supplies the community-id
        fallback and reads the 404 honestly. */
    async removeAddon(id) {
      if (!(await hubOn())) return { ok: false, status: 0 };
      const res = await hub.requestFull(`/app/v1/addons/${encodeURIComponent(id)}`, 8000, {
        method: 'DELETE',
      });
      return res.status === 200 ? { ok: true, data: res.data } : { ok: false, status: res.status };
    },
  };
}
