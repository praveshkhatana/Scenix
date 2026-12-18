/* ==========================================================================
   packages/core/ports.js - the interface contracts, in JSDoc. Ports are the
   only seam between the shell and everything behind it (SSOT rule 2): a
   screen never talks to a source, a theme or a hub directly - it talks to a
   port, and the port is the one thing that may be swapped.

   Nothing in this file executes. It is the vocabulary the rest of the system
   is allowed to use.

   @typedef {Object} PosterSpec
   @property {number} hueA  first gradient hue, degrees 0-360
   @property {number} hueB  second gradient hue, degrees 0-360
   @property {string} title poster caption

   @typedef {Object} AudioFact
   @property {string} lang        BCP-47-ish language tag, e.g. "en"
   @property {string} channels    "stereo" | "5.1" | " Atmos" style label
   @property {string} label       human label, e.g. "English - Stereo"
   @property {boolean} isDefault exactly one track per stream carries true

   @typedef {Object} Stream
   @property {string} id
   @property {string} label       e.g. "1080p - mock"
   @property {string} quality     "sd" | "hd" | "fhd"
   @property {Object} video       { codec, resolution, bitrateKbps }
   @property {AudioFact[]} audio  the audio-mix seam: one fact list, one owner

   @typedef {Object} SourceItem
   @property {string} id
   @property {string} title
   @property {number} year
   @property {string} kind        "movie" | "series" | "doc"
   @property {string} synopsis
   @property {string[]} genres
   @property {number} match       0-100 personal match, honest about being a mock
   @property {number} durationMin
   @property {string} rating      "U" | "UA" | "A" style certificate
   @property {PosterSpec} posterSpec
   @property {number|null} progress 0..1 when the item is mid-watch, else null

   @typedef {Object} CatalogFacts
   @property {string} sourceId    which port produced this
   @property {string} region      honest region label, e.g. "mock-global"
   @property {number} fetchedAt   epoch ms of this fetch
   @property {string} note        one plain sentence about what this is
   ========================================================================== */

/**
 * The content source: catalog, detail and streams for one mock library.
 * @interface SourcePort
 * @property {() => string} getId
 * @property {(opts?: {rail?: string}) => Promise<{items: SourceItem[], facts: CatalogFacts}>} getCatalog
 *   Rail-less call returns the home rails; `rail` narrows to one rail.
 * @property {(id: string) => Promise<SourceItem|null>} getDetail
 * @property {(id: string) => Promise<Stream[]>} getStreams
 * @property {(profileId: string) => Promise<SourceItem[]>} getContinue
 *   Only ever called with an explicitly chosen profile: the privacy gate lives
 *   in the shell, and this port refuses to guess one.
 * @property {() => Promise<Profile[]>} getProfiles
 */

/**
 * The search surface: one debounced question, honest empty states.
 * @interface CatalogPort
 * @property {(q: string) => Promise<SourceItem[]>} search
 * @property {(q: string) => Promise<CatalogFacts>} searchFacts
 */

/**
 * Watch progress. Position and duration are facts, never UI state.
 * @interface ProgressPort
 * @property {(profileId: string, id: string) => Promise<number|null>} getProgress
 * @property {(profileId: string, id: string, positionSec: number, durationSec: number) => Promise<void>} setProgress
 */

/**
 * Theme packs: list, read, apply. Applying repaints tokens through the
 * ThemePort implementation; packs never touch geometry (DESIGN.md).
 * @interface ThemePort
 * @property {() => Promise<ThemePackSummary[]>} list
 * @property {(packId: string) => Promise<ThemePack>} get
 * @property {(packId: string) => Promise<void>} apply
 *   Sets data-theme on the document and writes the pack's tokens as CSS
 *   custom properties. The previous pack's tokens are cleared first, so a
 *   pack can never leak into the next.
 * @property {(cb: (pack: ThemePack) => void) => () => void} onPackChange
 */

/**
 * The hub: the optional Scenix hub this standalone shell can talk to. When
 * the hub is absent every method reports that honestly; nothing else degrades.
 * @interface HubPort
 * @property {() => Promise<{present: boolean, note: string}>} probe
 *   Probes /healthz on the shell's own origin by default (?hub=<url> overrides,
 *   ?hub=off skips), so the answer describes the hub that served the shell.
 * @property {() => {present: boolean, badge: string}} status
 *   badge is the exact string "hub benefits off - standalone mode" when the
 *   probe fails, and "hub benefits on" when the hub answers healthy.
 */

/**
 * @typedef {Object} Profile
 * @property {string} id
 * @property {string} name
 * @property {string} swatch  css color for the avatar ring
 * @property {boolean} kids   kids profiles get the kids palette hint
 */

/**
 * @typedef {Object} ThemePackSummary
 * @property {string} id
 * @property {string} name
 * @property {string} pack    pack family name, e.g. "Console Rail"
 */

/**
 * @typedef {Object} ThemePack
 * @property {string} id
 * @property {string} name
 * @property {Object} tokens  the token sections (color, space, radius, type, ...)
 */

export {};