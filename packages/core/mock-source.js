/* ==========================================================================
   packages/core/mock-source.js - the mock content source. One module owns
   every mock fact: the 24 library items, the three home rails, the streams
   with their audio[] facts, the profiles and their watch progress, the
   addon manifest, and the honest player state machine. Screens and sdk read
   from here; nothing else invents data.

   Everything here is deterministic: the same id always yields the same item,
   the same poster hues and the same streams, so proof shots are reproducible.
   ========================================================================== */

import { normalizeConfig } from '../sdk/addon-sdk.js';
import { validPin, MIN_PIN_LEN, MAX_PIN_LEN } from './pin-rule.js';

/* ---- helpers ---- */

function audioTrack(lang, channels, label, isDefault) {
  return { lang, channels, label, isDefault };
}

/** Two to three honest mock streams; exactly one audio track is default. */
function makeStreams(id, with51 = false) {
  /* peers + sizeMB ride the stream facts (wave 8): the quality picker shows
     the copy's real mock shape - how many peers hold it, how big it is - so
     switching re-seats on a fact, not on a label alone. Deterministic per
     quality: the same copy always carries the same numbers. */
  /* r301: band + sizeBytes + bitrateMbps join the copy facts so the p81 ranking rule can
     price them. Band names match core/quality.js BANDS exactly (the wire vocabulary detail.js
     already reads); sizeBytes is what the size-cap rule consumes (sizeMB * 1e6, decimal MB the
     way the hub spells it); bitrateMbps mirrors video.bitrateKbps at the top level, where the
     rule's estimateMbps looks first. Same numbers as wave 8, one shared vocabulary. */
  const COPY_SHAPE = {
    fhd: { peers: 42, sizeMB: 2100, band: '1080p', bitrateMbps: 4.8 },
    hd: { peers: 17, sizeMB: 1100, band: '720p', bitrateMbps: 2.2 },
    fhd51: { peers: 9, sizeMB: 2600, band: '1080p', bitrateMbps: 6.2 },
  };
  const base = [
    {
      id: `${id}-fhd`,
      label: '1080p',
      quality: 'fhd',
      peers: COPY_SHAPE.fhd.peers,
      sizeMB: COPY_SHAPE.fhd.sizeMB,
      band: COPY_SHAPE.fhd.band,
      sizeBytes: COPY_SHAPE.fhd.sizeMB * 1e6,
      bitrateMbps: COPY_SHAPE.fhd.bitrateMbps,
      video: { codec: 'h264', resolution: '1920x1080', bitrateKbps: 4800 },
      audio: [
        audioTrack('en', 'stereo', 'English - Stereo', true),
        audioTrack('hi', 'stereo', 'Hindi - Stereo', false),
      ],
    },
    {
      id: `${id}-hd`,
      label: '720p',
      quality: 'hd',
      peers: COPY_SHAPE.hd.peers,
      sizeMB: COPY_SHAPE.hd.sizeMB,
      band: COPY_SHAPE.hd.band,
      sizeBytes: COPY_SHAPE.hd.sizeMB * 1e6,
      bitrateMbps: COPY_SHAPE.hd.bitrateMbps,
      video: { codec: 'h264', resolution: '1280x720', bitrateKbps: 2200 },
      audio: [
        audioTrack('en', 'stereo', 'English - Stereo', true),
        audioTrack('hi', 'stereo', 'Hindi - Stereo', false),
      ],
    },
  ];
  if (with51) {
    base.push({
      id: `${id}-51`,
      label: '1080p 5.1',
      quality: 'fhd',
      peers: COPY_SHAPE.fhd51.peers,
      sizeMB: COPY_SHAPE.fhd51.sizeMB,
      band: COPY_SHAPE.fhd51.band,
      sizeBytes: COPY_SHAPE.fhd51.sizeMB * 1e6,
      bitrateMbps: COPY_SHAPE.fhd51.bitrateMbps,
      video: { codec: 'h264', resolution: '1920x1080', bitrateKbps: 6200 },
      audio: [
        audioTrack('en', '5.1', 'English - 5.1', true),
        audioTrack('hi', 'stereo', 'Hindi - Stereo', false),
      ],
    });
  }
  return base;
}

/* ---- wave 8 detail facts: cast, subtitles, episodes ----
   One deterministic generator each, keyed by the item id, so the same title
   always carries the same cast list and the same episode shelf. These are
   mock facts - the parity point is that the detail surface shows the slot,
   not that the names are real. */

const CAST_POOL = [
  'R. Mehta', 'A. Kaur', 'D. Sharma', 'S. Iyer', 'M. Nair', 'P. Bose',
  'K. Ghosh', 'V. Rao', 'T. Qureshi', 'N. Deshmukh', 'J. Pillai', 'H. Saxena',
];

function hashOf(text, mod) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) % mod;
  return h;
}

/* r235: the detail screen consumes one cast shape - {name, character,
   profile} - because hub-source.personList publishes exactly that for live
   addon payloads. This source is a wire boundary too, so bare pool strings
   were normalized here instead of leaving detail.js to guess: before this
   fix every standalone detail open crashed on entry.name.split of a string. */
function castFor(id) {
  const start = hashOf(id, CAST_POOL.length);
  return [0, 1, 2, 3].map((i) => ({
    name: CAST_POOL[(start + i) % CAST_POOL.length],
    character: '',
    profile: null,
  }));
}

/* Every title carries two subtitle languages; the player offers Off plus
   these. Deterministic pool order keeps proof shots reproducible. */
const SUBTITLE_LANGS = [
  { lang: 'en', label: 'English' },
  { lang: 'hi', label: 'Hindi' },
];

/* A series carries an episode shelf; a movie carries none and the player
   hides the prev/next controls rather than drawing dead ones. */
function episodeList(id, title) {
  const seed = hashOf(id, 97);
  /* r327: a demo series now carries two seasons so the detail shelf proves
     season grouping on every tier; counts stay deterministic from the same
     seed the old single list used. Per-episode stills ride the house picsum
     grammar (mock-source owns demo art URLs, see item()): a wire thumb always
     outranks these on the shell side. */
  const out = [];
  const seasons = [
    { season: 1, count: 4 + (seed % 3) },
    { season: 2, count: 2 + ((seed >> 3) % 3) },
  ];
  for (const s of seasons) {
    for (let n = 1; n <= s.count; n += 1) {
      out.push({
        season: s.season,
        num: n,
        /* r266: the generator owns facts only - number and runtime. The series
           name is context every surface already paints (hero above the shelf,
           chrome above the player), so baking it into every title made tile
           labels repeat it three times and clip on every tier. Names are the
           vocabulary owners' job: epToken/epLine in hub-source.js synthesize
           them; a real wire carries its own titles and wins unchanged. */
        title: '',
        durationMin: 38 + ((seed + n * 5) % 12),
        thumb: `https://picsum.photos/seed/scenix-${id}-s${s.season}e${n}/320/180`,
      });
    }
  }
  return out;
}

/* ---- real-art fixtures (box item-cache, 2026-12-18) ----
   External CDNs can die, so every art consumer walks the chain
   real URL -> deterministic picsum seed -> painted gradient; a dead
   fixture degrades to stage-light, never to a hole. Aspects match the
   slot: posters are portrait crops, backdrops are landscape stills.
   Title and art are paired in ONE item() call (the `art` argument): an
   artwork only ever rides next to a title its own logo carries, or next
   to a generic seed frame. A billboard can no longer silently put
   "Copper Sky" over "Zee Dil Se" art - a mismatch now needs someone to
   write that pair on purpose, at the same line as the title.
   Dropped from the 2026-12-18 batch: two channel ident splashes (srkTV,
   CTV) are branding, not show art, and one BMS URL 404s at fetch time;
   those ids ride seeds instead. */

function item(id, title, year, kind, genres, match, durationMin, rating, hueA, hueB, synopsis, art = null, with51 = false, intro = null) {
  const a = art || {};
  return {
    id,
    title,
    year,
    kind,
    synopsis,
    genres,
    match,
    durationMin,
    rating,
    posterSpec: { hueA, hueB, title },
    /* Brief section 7: fixtures carry real art URLs fetched at runtime, the
       same poster/backdrop field shape the hub catalog serves. Seeds are
       deterministic so a title always draws the same frame; the gradient
       stage-light stays painted underneath every image as the fallback.
       *Fallback fields are the picsum seed the consumer swaps to once the
       real fixture URL fails; the gradient needs no field, it is paint.
       Art rides the `art` argument beside the title in the same call, so
       the pairing is decided at one site and readable on one line. */
    poster: a.poster || `https://picsum.photos/seed/scenix-${id}/300/450`,
    posterFallback: `https://picsum.photos/seed/scenix-${id}/300/450`,
    backdrop: a.backdrop || `https://picsum.photos/seed/scenix-${id}-bd/1280/720`,
    backdropFallback: `https://picsum.photos/seed/scenix-${id}-bd/1280/720`,
    streams: makeStreams(id, with51),
    /* wave 8 detail facts: cast line, subtitle languages, episode shelf
       (series only). The player and detail screens read these; nothing else
       invents them. */
    cast: castFor(id),
    subtitles: SUBTITLE_LANGS.map((s) => ({ ...s })),
    episodes: kind === 'series' ? episodeList(id, title) : null,
    /* r196: the opening-title window in seconds, when this copy has one. The
       player owns showing and skipping the door; the catalog owns WHERE the
       window sits, same as every other fact about the copy. Null stays null -
       no invented intros on titles that never had them. */
    intro,
    progress: null,
  };
}

/* ---- the library: 24 items, rails take disjoint slices ---- */

const LIBRARY = [
  /* continue rail (1-6) */
  /* title + art paired in one call: each artwork's own logo names its title */
  item('t01', 'The Great Grand Superhero', 2024, 'series', ['comedy', 'family'], 96, 52, 'UA', 222, 262, 'A washed-up caped hero answers an alien visitation on the worst possible Tuesday.', { backdrop: 'https://akamaividz2.zee5.com/image/upload/w_1920,h_1080,c_scale/resources/0-0-1z51018288/list_original/1920x1080list8eabbd8fe95e44c993c2b66363f1c445fe94eb7dcabf413da2348fce30a31e2b.jpg' }, true, { start: 34, end: 72 }),
  item('t02', 'Little Fockers', 2010, 'movie', ['comedy'], 91, 98, 'UA', 205, 240, 'The grown children grow older and the parents grow louder.', { poster: 'https://images.justwatch.com/poster/11087098/s332/img' }),
  item('t03', 'Paper Lanterns', 2022, 'doc', ['culture'], 88, 74, 'U', 32, 18, 'The last makers of a hundred-year-old lantern craft carry it into a digital age.'),
  item('t04', 'Aadi Anant', 2024, 'series', ['drama', 'family'], 93, 48, 'UA', 150, 190, 'Two generations of one family settle the debts and the blessings that bind them.', { backdrop: 'https://assets-in.bmscdn.com/iedb/movies/images/tr:w-1920/mobile/listing/xxlarge/aadi-anant-et00521921-1791724793.jpg' }, true),
  item('t05', 'Ohh My Dog', 2021, 'movie', ['comedy', 'drama'], 84, 104, 'UA', 12, 40, 'A city boy and a village stray rewrite the rules his grandfather died by.', { backdrop: 'https://cdn.district.in/movies-assets/images/cinema/_Cover%20(19)-7e2ca0a0-79ed-11f1-b895-858708eb020d.jpg' }, false, { start: 41, end: 86 }),
  item('t06', 'Dulhaniya Le Aaegi', 2023, 'movie', ['romance', 'comedy'], 87, 66, 'UA', 210, 250, 'A wedding season turns into a race against the bride\'s own arrival time.', { backdrop: 'https://cdn.district.in/movies-assets/images/cinema/_Cover-78239970-81c7-11f1-9c3c-57708fd1bd44.jpg' }),
  /* trending rail (7-14) */
  item('t07', 'Dil Se', 2024, 'series', ['drama'], 90, 44, 'UA', 18, 34, 'A late-night host takes a call from a listener who knows too much.', { backdrop: 'https://d2mxb63djushzm.cloudfront.net/images/Zee_Dil_Se.png' }, true),
  item('t08', 'The Quiet Frequency', 2023, 'series', ['drama'], 89, 44, 'UA', 262, 300, 'A sound engineer who is going deaf starts mixing films she can only feel.'),
  item('t09', 'The Monsoon Ledger of Ports Half-Remembered', 2024, 'movie', ['crime'], 92, 132, 'A', 195, 225, 'A ledger clerk accidentally becomes the most wanted witness in the city.', null, true),
  item('t10', 'Ironwood Pass', 2022, 'series', ['western'], 85, 50, 'UA', 28, 10, 'Two families bordering a mountain pass discover the border itself is moving.'),
  item('t11', 'Half Light Hotel', 2023, 'doc', ['history'], 83, 58, 'U', 45, 70, 'The staff of a shuttered grand hotel recall the hundred guests who never checked out.'),
  item('t12', "The Cartographer's Daughter", 2024, 'movie', ['adventure'], 94, 121, 'UA', 160, 200, 'An unfinished map leads two sisters across a country that keeps redrawing itself.', null, true),
  item('t13', 'Signal Lost', 2021, 'series', ['thriller'], 86, 46, 'A', 340, 20, 'A deep-space relay station loses contact with Earth and starts inventing replacements.'),
  item('t14', 'Glassharbor', 2023, 'movie', ['drama'], 88, 112, 'UA', 200, 170, 'A glassblowing family watches their harbor - and their craft - slowly freeze over.'),
  /* top-10 rail (15-24) */
  item('t15', 'Ember Court', 2024, 'series', ['fantasy'], 97, 55, 'UA', 8, 350, 'A court of fire-walkers holds its trial of the century - against itself.', null, true),
  item('t16', 'The Last Projectionist', 2022, 'doc', ['culture'], 95, 81, 'U', 30, 55, 'The man who keeps a single-reel cinema alive in a city that streamed everything away.'),
  item('t17', 'Salt and Static', 2023, 'movie', ['horror'], 92, 108, 'A', 210, 240, 'A coastal radio host takes a request from a listener who died the year before.'),
  item('t18', 'Ninety Six Hours', 2024, 'series', ['thriller'], 96, 42, 'A', 355, 25, 'A strike deadline forces a hospital, a newsroom and a courtroom into one shared night.', null, true),
  item('t19', 'The Understudy', 2021, 'movie', ['drama'], 89, 116, 'UA', 280, 320, 'An understudy finally gets the lead - three hours before the curtain is meant to fall.'),
  item('t20', 'Windward', 2023, 'doc', ['nature'], 91, 69, 'U', 185, 215, 'Island sailors navigate by a sky map only they can read, and it is fading.'),
  item('t21', 'Chalkline', 2024, 'series', ['mystery'], 94, 47, 'UA', 90, 120, 'A math teacher finds the same impossible equation chalked on doors across town.'),
  item('t22', "The Ferryman's Clock", 2022, 'movie', ['mystery'], 90, 124, 'UA', 230, 260, 'A ferry that is always on time starts arriving eleven minutes early, then eleven minutes late.', null, true),
  item('t23', 'Static Bloom', 2023, 'doc', ['science'], 88, 62, 'U', 130, 160, 'Researchers grow flowers in radio silence and discover what the silence was hiding.'),
  item('t24', 'North of Nowhere', 2024, 'series', ['adventure'], 93, 49, 'UA', 200, 230, 'Four friends follow a deleted GPS track into a valley that is not on any map.', null, true),
];

const BY_ID = new Map(LIBRARY.map((it) => [it.id, it]));

const RAILS = {
  continue: { title: 'Continue watching', note: 'from your last session', ids: ['t01', 't02', 't03', 't04', 't05', 't06'] },
  trending: { title: 'Trending now', note: 'demo popularity, honest labels', ids: ['t07', 't08', 't09', 't10', 't11', 't12', 't13', 't14'] },
  top10: { title: 'Top 10 today', note: 'ranked by the demo chart', ids: ['t15', 't16', 't17', 't18', 't19', 't20', 't21', 't22', 't23', 't24'] },
};

/* ---- wave 10: category directory and mock live channels ----
   Counts are computed from LIBRARY at read time, so a category can never
   claim a title the library does not hold. The channel now-playing line is
   a fixture clock: the title resolves from the library, the until-line is
   written here. No screen invents either fact. */
const CATEGORIES = [
  { key: 'comedy', name: 'Comedy', desc: 'The loudest shelf in the demo catalog; chips narrow it, the grid shows all of it.' },
  { key: 'drama', name: 'Drama', desc: 'Slow stories whose characters take their time arriving.' },
  { key: 'thriller', name: 'Thriller', desc: 'Tight plots and a shelf of held breath.' },
  { key: 'family', name: 'Family', desc: 'Titles a kids-mode profile can watch without a caveat.' },
  { key: 'culture', name: 'Culture', desc: 'Places, people, and how they live - documentary-adjacent rows.' },
  { key: 'mystery', name: 'Mystery', desc: 'Questions the catalog refuses to answer on page one.' },
];

const CHANNELS = [
  { id: 'ch-spice', name: 'Spice TV', itemId: 't02', until: '21:30' },
  { id: 'ch-cinema', name: 'Cinema One', itemId: 't09', until: '22:15' },
  { id: 'ch-field', name: 'Field Notes', itemId: 't20', until: '20:45' },
  { id: 'ch-lantern', name: 'Lantern Kids', itemId: 't01', until: '21:00' },
];

/* ---- wave 11: games shelf, photo gallery, party rooms ----
   Three fixture planes, one honesty rule each. Games live in the shell's
   local bundle: the play slot says so and never claims online play or a
   store, and the two uninstalled rows say so instead of hiding them.
   Gallery photos are picsum seeds under the same rule as item() art:
   deterministic fixture frames, stated on screen. Party rooms are a mock
   lobby; the party screen shows them only while the hub probe answers
   healthy, because a lobby with no hub behind it would be a fake promise. */
const GAMES = [
  { id: 'g-drift', name: 'Tile Drift', desc: 'Slide the tiles into order against a quiet clock.', ratio: '16:10', state: 'ready', seed: 'scenix-g-drift' },
  { id: 'g-harvest', name: 'Small Harvest', desc: 'One field, four seasons, no timers that shout.', ratio: '4:3', state: 'ready', seed: 'scenix-g-harvest' },
  { id: 'g-orbit', name: 'Orbit Keeper', desc: 'Keep six satellites in polite formation.', ratio: '1:1', state: 'ready', seed: 'scenix-g-orbit' },
  { id: 'g-lantern', name: 'Lantern Run', desc: 'Carry the light across a sleeping town.', ratio: '16:9', state: 'ready', seed: 'scenix-g-lantern' },
  { id: 'g-cipher', name: 'Cipher Garden', desc: 'Grow words out of broken letters.', ratio: '4:3', state: 'ready', seed: 'scenix-g-cipher' },
  { id: 'g-tide', name: 'Tide Charts', desc: 'Read the sea the way old harbours did.', ratio: '16:10', state: 'ready', seed: 'scenix-g-tide' },
  { id: 'g-quiet', name: 'Quiet Rooms', desc: 'Arrange furniture until a room feels inhabited.', ratio: '1:1', state: 'missing', seed: 'scenix-g-quiet' },
  { id: 'g-static', name: 'Static Bloom II', desc: 'The sequel is not in the local bundle yet.', ratio: '16:9', state: 'missing', seed: 'scenix-g-static' },
];

const GALLERY = [
  { id: 'ph-01', seed: 'scenix-gal-harbour', title: 'Harbour light' },
  { id: 'ph-02', seed: 'scenix-gal-market', title: 'Market morning' },
  { id: 'ph-03', seed: 'scenix-gal-crossing', title: 'Quiet crossing' },
  { id: 'ph-04', seed: 'scenix-gal-roofs', title: 'Paper roofs' },
  { id: 'ph-05', seed: 'scenix-gal-salt', title: 'Salt wind' },
  { id: 'ph-06', seed: 'scenix-gal-nightbus', title: 'Night bus' },
  { id: 'ph-07', seed: 'scenix-gal-terrace', title: 'Terrace tea' },
  { id: 'ph-08', seed: 'scenix-gal-shutters', title: 'Old shutters' },
  { id: 'ph-09', seed: 'scenix-gal-rain', title: 'Rain counter' },
  { id: 'ph-10', seed: 'scenix-gal-ferry', title: 'Ferry wake' },
  { id: 'ph-11', seed: 'scenix-gal-hill', title: 'Hill path' },
  { id: 'ph-12', seed: 'scenix-gal-lamp', title: 'Lamp hour' },
];

const PARTY_ROOMS = [
  { id: 'room-kitchen', name: 'Kitchen table', members: 3 },
  { id: 'room-roof', name: 'Roof seat', members: 2 },
  { id: 'room-den', name: 'The den', members: 4 },
];

/* ---- profiles: the privacy gate ----
   Progress belongs to a profile. The shell shows the gate until a profile is
   explicitly chosen; getContinue() then answers only for that profile, so a
   profile switch can never surface the previous profile's history. */

/* Wave 9: the editable fields ride the same fixture rows - kind, the
   languages a profile may watch, and whether a PIN is on it. The PINs are
   mock facts seeded into localStorage when first accessed (see profile-store). */
const PROFILES = [
  { id: 'p-aarav', name: 'Aarav', swatch: '#8de2a0', kids: false, languages: ['en'], pinSet: true, pin: '1234' },
  { id: 'p-isha', name: 'Isha', swatch: '#7aa7ff', kids: false, languages: ['en', 'hi'], pinSet: false, pin: null },
  { id: 'p-ruhi', name: 'Ruhi', swatch: '#ffd60a', kids: true, languages: ['hi'], pinSet: true, pin: '4321' },
];

/** Each profile carries its own mid-watch facts; ids are disjoint on purpose. */
const PROFILE_PROGRESS = {
  'p-aarav': {
    t01: { positionSec: 1560, durationSec: 3120 },
    t04: { positionSec: 900, durationSec: 2880 },
    t09: { positionSec: 3300, durationSec: 7920 },
  },
  'p-isha': {
    t02: { positionSec: 2400, durationSec: 7080 },
    t12: { positionSec: 1800, durationSec: 7260 },
    t17: { positionSec: 600, durationSec: 6480 },
  },
  'p-ruhi': {
    t03: { positionSec: 1200, durationSec: 4440 },
    t06: { positionSec: 2100, durationSec: 3960 },
    t20: { positionSec: 480, durationSec: 4140 },
  },
};

/* Wave 8 storage: the mock cache clear. There are no files to delete - the
   clear resets the mock progress facts, so the continue shelf and every
   resume point come back empty until the page reloads. One flag, read at
   both progress read sites, so no surface can keep a stale position. */
let cacheCleared = false;

/* ---- the addon manifest: config schema with all four field types ---- */

export const ADDON_MANIFEST = {
  id: 'scenix-mock-addon',
  name: 'Demo Source Addon',
  version: '1.0.0',
  description: 'Stand-in for a real source addon. Its config form is rendered by the settings screen from this manifest.',
  config: [
    { key: 'apiBase', type: 'text', label: 'API base', default: 'http://127.0.0.1:8902/mock', hint: 'Where the addon would fetch from. Demo mode ignores it.' },
    { key: 'maxResults', type: 'number', label: 'Max results', default: 24, min: 1, max: 100, hint: 'How many titles one catalog call may return.' },
    { key: 'includeAdult', type: 'checkbox', label: 'Include adult titles', default: false, hint: 'Checked means include; unchecked means the key is absent from the saved config.' },
    { key: 'sortMode', type: 'select', label: 'Sort by', default: 'match', options: [
      { value: 'match', label: 'Match score' },
      { value: 'year', label: 'Year' },
      { value: 'title', label: 'Title' },
    ], hint: 'Default ordering for catalog results.' },
  ],
};

/* ---- wave 9: the addon shelf fixtures ----
   Five sources, each carrying one fact the Sources screen must show: two
   vetted by the registry fixture, one community-installable (not installed
   here), one dead - last answer two hours ago - and one carrying the
   four-field config manifest. The shelf state and the last-answer age ride
   the same row, the way p81's /app/v1/addons/shelf answers per source. */

const ADDON_FIXTURES = [
  {
    id: 'a-lantern', name: 'Lantern Catalog', vetted: true, installed: true, enabled: true,
    state: 'ready', lastAnswerSecAgo: 45, promoted: false,
    description: 'Vetted registry entry - the hub-reviewed catalog source.',
    config: [], savedConfig: {},
    /* r224 shelf-descriptor fields, owned here with the row itself: version
       string, install tally as a number (null when this fixture claims no
       count), filter kind, tile art key and icon glyph for the community
       screen (design export 51b20d21). */
    version: '0.9.7', installs: null, kind: 'Movies', art: 'violet', glyph: 'film',
  },
  {
    id: 'a-local', name: 'Household Local Files', vetted: true, installed: true, enabled: true,
    state: 'ready', lastAnswerSecAgo: 3, promoted: false,
    description: 'Vetted registry entry - the local file source on this hub.',
    config: [], savedConfig: {},
    version: '1.1.0', installs: 92000, kind: 'Utility', art: 'slate', glyph: 'bookmark',
  },
  {
    id: 'a-mock', name: 'Demo Source Addon', vetted: false, installed: true, enabled: true,
    state: 'ready', lastAnswerSecAgo: 12, promoted: false,
    description: "The shell's own stand-in addon - carries the four-field config form.",
    config: ADDON_MANIFEST.config,
    savedConfig: { apiBase: 'http://127.0.0.1:8902/mock', maxResults: 24, sortMode: 'match' },
    version: '1.0.0', installs: null, kind: 'Utility', art: 'cyan', glyph: 'puzzle',
  },
  {
    id: 'a-satellite', name: 'Old Satellite Mirror', vetted: false, installed: true, enabled: true,
    state: 'dead', lastAnswerSecAgo: 7200, promoted: false,
    description: 'Installed but quiet - the shelf says dead, not removed.',
    config: [], savedConfig: {},
    version: '2.2.0', installs: 41000, kind: 'Channels', art: 'steel', glyph: 'dots',
  },
  {
    id: 'a-nightmarket', name: 'Night Market Streams', vetted: false, installed: false, enabled: false,
    state: 'ready', lastAnswerSecAgo: 300, promoted: false,
    description: 'A community-published source. It is not reviewed or endorsed by this hub.',
    config: [], savedConfig: {},
    version: '0.4.1', installs: 67000, kind: 'Channels', art: 'rose', glyph: 'playCircle',
  },
  /* r224: the six community rows recovered from design export 51b20d21 ("Addon
     Community"). Names, versions and install tallies follow the export; its
     copy said Stremio and now says Scenix because this shell IS the product.
     Torrentio carries the featured flag that drives the hero banner; Cinemeta
     is vetted like the other first-party rows, so it lives on the installed
     shelf rather than in the unreviewed directory. */
  {
    id: 'a-torrentio', name: 'Torrentio', vetted: false, installed: false, enabled: false,
    state: 'ready', lastAnswerSecAgo: 300, promoted: false,
    description: 'The most comprehensive streaming provider for community content. Integrates seamlessly with your existing library providers.',
    config: [], savedConfig: {},
    version: '2.4.0', installs: 3900000, kind: 'Movies', art: 'brand', glyph: 'film', featured: true,
  },
  {
    id: 'a-cinemeta', name: 'Cinemeta', vetted: true, installed: true, enabled: true,
    state: 'ready', lastAnswerSecAgo: 60, promoted: false,
    description: 'Official movie and series metadata provider for the Scenix ecosystem.',
    config: [], savedConfig: {},
    version: '1.0.4', installs: 2400000, kind: 'Movies', art: 'ember', glyph: 'film',
  },
  {
    id: 'a-opensubtitles', name: 'OpenSubtitles', vetted: false, installed: false, enabled: false,
    state: 'ready', lastAnswerSecAgo: 300, promoted: false,
    description: "The world's largest subtitle provider. Supports over 50 different languages.",
    config: [], savedConfig: {},
    version: '0.12.0', installs: 1800000, kind: 'Utility', art: 'azure', glyph: 'subtitles',
  },
  {
    id: 'a-youtube-plus', name: 'YouTube Plus', vetted: false, installed: false, enabled: false,
    state: 'ready', lastAnswerSecAgo: 300, promoted: false,
    description: 'Watch your favorite YouTube creators directly inside the Scenix interface.',
    config: [], savedConfig: {},
    version: '3.1.2', installs: 840000, kind: 'Channels', art: 'jade', glyph: 'playCircle',
  },
  {
    id: 'a-twitch-live', name: 'Twitch Live', vetted: false, installed: false, enabled: false,
    state: 'ready', lastAnswerSecAgo: 300, promoted: false,
    description: 'The best way to watch live gaming streams and esports tournaments.',
    config: [], savedConfig: {},
    version: '1.2.0', installs: 125000, kind: 'Channels', art: 'orchid', glyph: 'tv',
  },
  {
    id: 'a-iptv-streams', name: 'IPTV Streams', vetted: false, installed: false, enabled: false,
    state: 'ready', lastAnswerSecAgo: 300, promoted: false,
    description: 'Access live TV channels from around the world using custom M3U playlists.',
    config: [], savedConfig: {},
    version: '2.0.1', installs: 342000, kind: 'Channels', art: 'amber', glyph: 'browse',
  },
];

/* Discover listings: what installed sources publish for the home shelf. */
const DISCOVER_LISTINGS = [
  { sourceId: 'a-lantern', resource: 'catalog', label: 'Lantern catalog v3', note: 'Published for the home shelf; 240 titles in the demo set.' },
  { sourceId: 'a-mock', resource: 'catalog', label: 'Demo rails v1', note: 'Continue, trending and top-10 rails from the demo library.' },
  { sourceId: 'a-local', resource: 'catalog', label: 'Local file index', note: 'Answers for files this household already holds.' },
];

/* ---- the honest player state machine ----
   The player screen narrates what the mock source would do: buffer, play,
   stall, heal, tally, end. The clock lives here so the screen only renders
   states. W5/S4/T1 (V2-KNOWN-ISSUES): the runbook copy - the status words,
   the heal string and the stall tally at 2 and 5 - is one fixture in this
   module, never per-screen strings. */

const STALL_NOTES_AT = [2, 5];

/** mm:ss from seconds, the clock shape the runbook's heal string uses. */
function clock(totalSec) {
  const m = Math.floor(totalSec / 60);
  const s = Math.max(0, Math.round(totalSec)) % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const PLAYER_SCRIPT = [
  {
    state: 'buffering', ms: 1800, status: 'Starting picture…', pulse: true,
    note: 'Fetching the first segments - nothing has streamed yet.',
  },
  {
    state: 'playing', ms: 2600, status: '', pulse: false,
    note: 'Playing - 1080p stream, English stereo (default audio track).',
  },
  {
    state: 'stall', ms: 2400, status: 'Buffering…', pulse: true,
    note: 'Stall 1 - the source dropped a segment. Resuming from the last keyframe.',
  },
  {
    state: 'healing', ms: 1500, status: `This copy stopped at ${clock(44)} - asking the hub for it again...`, pulse: true,
    note: 'Self-heal: one silent heal per copy per film, at the position already reached.',
  },
  {
    state: 'playing', ms: 2400, status: '', pulse: false,
    note: 'Healed - the copy came back at the same position. Audio: English - Stereo (default).',
  },
  {
    state: 'stall', ms: 2400, status: 'Buffering…', pulse: true, tally: 2,
    note: 'Stall 2 - the tally speaks at the second and fifth stall and never replaces the status line.',
  },
  {
    state: 'healing', ms: 1500, status: `This copy stopped at ${clock(88)} - asking the hub for it again...`, pulse: true,
    note: 'Second heal, same rule: the position already reached, one silent attempt.',
  },
  {
    state: 'playing', ms: 2600, status: '', pulse: false,
    note: 'Playing again - 1080p stream, English stereo.',
  },
  {
    state: 'ended', ms: 0, status: 'Finished', pulse: false,
    note: 'End of the clip - nothing real was streamed.',
  },
];

/**
 * @param {{onState?: (s: {state: string, status: string, pulse: boolean, tally: number | null,
 *   tallyNote: string | null, tallyStrong: string | null, note: string, index: number, stallCount: number}) => void}} [opts]
 */
export function createPlayerSession(opts = {}) {
  const onState = opts.onState || (() => {});
  let index = -1;
  let timer = 0;
  let stopped = false;

  const step = () => {
    if (stopped) return;
    index += 1;
    if (index >= PLAYER_SCRIPT.length) return;
    const beat = PLAYER_SCRIPT[index];
    const stallCount = PLAYER_SCRIPT.slice(0, index + 1).filter((b) => b.state === 'stall').length;
    const speaks = beat.tally != null && STALL_NOTES_AT.includes(beat.tally);
    onState({
      state: beat.state,
      status: beat.status || '',
      pulse: !!beat.pulse,
      tally: beat.tally != null ? beat.tally : null,
      tallyNote: speaks ? `This source has stalled ${beat.tally} times since play began` : null,
      tallyStrong: speaks ? 'Quality lists the others' : null,
      note: beat.note,
      index,
      stallCount,
    });
    if (beat.ms > 0) {
      timer = setTimeout(step, beat.ms);
    }
  };

  return {
    start() {
      stopped = false;
      index = -1;
      clearTimeout(timer);
      step();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    get state() {
      return index >= 0 ? PLAYER_SCRIPT[index].state : 'idle';
    },
  };
}

/* ---- the source port implementation ---- */

function facts(sourceId, note) {
  return {
    sourceId,
    region: 'demo-global',
    fetchedAt: Date.now(),
    note,
  };
}

/* ---- wave 9: the addon admin port ----
   The Sources screen reads and writes this port. Mutations live in module
   state so every surface sees one shelf; the config write runs normalizeConfig
   from the sdk, so the checkbox on/absent rule holds here and never per-screen.
   The registry keeps its multi-slot registration pattern: app.js registers
   this port under the "addons" + "addon-admin" slots beside the source's own. */

/* Ownership note (r217): the community-loading gate lives HERE, not per screen.
   app.js hands createAddonAdmin a prefs accessor, so the Settings toggle has
   exactly one consumer path: this port. Screens never re-decide it. */
let addonRows = ADDON_FIXTURES.map((r) => ({
  ...r,
  config: r.config.map((c) => ({ ...c })),
  savedConfig: { ...r.savedConfig },
}));

/** Mutable profile rows: the gate reads them, the manage screen edits them. */
let profileRows = PROFILES.map((p) => ({ ...p, languages: [...p.languages] }));

export function createAddonAdmin(isCommunityOn = () => true) {
  function row(id) {
    return addonRows.find((r) => r.id === id) || null;
  }
  function copy(r) {
    return { ...r, config: r.config.map((c) => ({ ...c })), savedConfig: { ...r.savedConfig } };
  }

  return {
    /** Installed sources with their shelf state, the newest fact first. */
    listAddons() {
      return addonRows.filter((r) => r.installed).map(copy);
    },

    /** Redacted descriptors only - never invent a directory that did not answer.
        r224 widened the projection with the shelf-descriptor fields (version,
        installs, kind, art, glyph, featured) so the addon community screen can
        render cards without re-deriving facts; sources.js keeps reading the
        same entries and simply ignores the added fields. */
    communityDirectory() {
      if (!isCommunityOn()) {
        return {
          entries: [],
          note: 'Community Addons are off - enable them in Streaming settings to browse third-party sources.',
        };
      }
      return {
        entries: addonRows
          .filter((r) => !r.vetted)
          .map((r) => ({
            id: r.id, name: r.name, description: r.description, installed: r.installed, state: r.state,
            version: r.version || null,
            installs: typeof r.installs === 'number' ? r.installs : null,
            kind: r.kind || 'Other',
            art: r.art || 'slate',
            glyph: r.glyph || 'dots',
            featured: !!r.featured,
          })),
        note: 'Community directory - descriptors only, no live index is claimed.',
      };
    },

    /** Listings the installed, enabled sources publish for the home shelf. */
    discoverListings() {
      return DISCOVER_LISTINGS.filter((l) => {
        const r = row(l.sourceId);
        /* With the community gate off, third-party rows stop publishing too;
           vetted first-party rows keep their shelf voice either way. */
        return r && r.installed && r.enabled && (r.vetted || isCommunityOn());
      }).map((l) => ({ ...l, sourceName: row(l.sourceId).name }));
    },

    setEnabled(id, on) {
      const r = row(id);
      if (!r || !r.installed) return { ok: false, error: 'unknown-addon' };
      r.enabled = !!on;
      if (!on) r.state = 'disabled';
      else r.state = r.lastAnswerSecAgo != null && r.lastAnswerSecAgo > 3600 ? 'dead' : 'ready';
      return { ok: true, row: copy(r) };
    },

    installCommunity(id) {
      const r = row(id);
      if (!r) return { ok: false, error: 'unknown-addon' };
      if (r.installed) return { ok: false, error: 'already-installed' };
      if (!isCommunityOn()) return { ok: false, error: 'community-disabled' };
      r.installed = true;
      r.enabled = true;
      r.lastAnswerSecAgo = 0;
      r.state = 'ready';
      return { ok: true, row: copy(r) };
    },

    removeAddon(id) {
      const r = row(id);
      if (!r || !r.installed) return { ok: false, error: 'unknown-addon' };
      r.installed = false;
      r.enabled = false;
      r.state = 'removed';
      r.lastAnswerSecAgo = null;
      return { ok: true, row: copy(r) };
    },

    promoteAddon(id) {
      const r = row(id);
      if (!r || !r.installed) return { ok: false, error: 'unknown-addon' };
      if (r.promoted) return { ok: false, error: 'already-promoted' };
      r.promoted = true;
      return { ok: true, row: copy(r) };
    },

    /** Saved config goes through normalizeConfig: checkbox false is absent. */
    saveAddonConfig(id, values) {
      const r = row(id);
      if (!r || !r.installed) return { ok: false, error: 'unknown-addon' };
      const manifest = { id: r.id, name: r.name, version: '1.0.0', config: r.config };
      r.savedConfig = normalizeConfig(manifest, values);
      return { ok: true, config: { ...r.savedConfig } };
    },

    /** Origin validation: https-only, honest refusal line for everything else. */
    validateSourceUrl(raw) {
      let url;
      try {
        url = new URL(String(raw || '').trim());
      } catch {
        return { ok: false, error: 'That is not a URL the shell can read. Paste a full https address.' };
      }
      if (url.protocol !== 'https:') {
        return { ok: false, error: `Only https origins can be added - "${url.protocol}" is refused here.` };
      }
      if (!url.hostname) return { ok: false, error: 'The URL carries no host, so there is nothing to add.' };
      return { ok: true, origin: url.origin };
    },

    addSourceByUrl(raw) {
      const check = this.validateSourceUrl(raw);
      if (!check.ok) return check;
      const r = {
        id: `a-url-${addonRows.length + 1}`,
        name: check.origin,
        vetted: false,
        installed: true,
        enabled: true,
        state: 'warming',
        lastAnswerSecAgo: 0,
        promoted: false,
        description: `Added by URL from ${check.origin} - not in any directory.`,
        config: [],
        savedConfig: {},
      };
      addonRows.push(r);
      return { ok: true, row: copy(r) };
    },
  };
}

/**
 * Build the SourcePort + CatalogPort + ProgressPort implementation over the
 * fixture above. One call per shell boot; the returned object is what the
 * registry stores for the "source" and "progress" slots.
 */
export function createMockSource(opts) {
  const sourceId = 'mock-source';
  /* r298: optional persistence delegate. When present (app.js supplies it after boot), every profile method below delegates there wholesale; otherwise legacy in-memory behavior stands unchanged. */
  const persist = opts && opts.persist ? opts.persist : null;
  /* r301: optional ranking hook. app.js supplies (streams, item) => ranked copies; core stays
     import-free of the shell. getStreams awaits it, so a sync passthrough or an async rule both fit. */
  const rank = opts && typeof opts.rank === 'function' ? opts.rank : null;

  function withProgress(profileId, it) {
    if (cacheCleared) return { ...it, progress: null };
    const p = PROFILE_PROGRESS[profileId] && PROFILE_PROGRESS[profileId][it.id];
    if (!p) return { ...it, progress: null };
    return { ...it, progress: Math.min(1, p.positionSec / p.durationSec) };
  }

  function railItems(railKey, profileId) {
    const rail = RAILS[railKey];
    // Continue watching is personal history: only the titles this profile has
    // mid-watch facts for, so no switch can ever surface another profile's shelf.
    const ids = railKey === 'continue' ? Object.keys(PROFILE_PROGRESS[profileId] || {}) : rail.ids;
    return ids.map((id) => withProgress(profileId, BY_ID.get(id)));
  }

  return {
    /* SourcePort */
    getId: () => sourceId,

    async getCatalog(opts = {}) {
      if (opts.rail) {
        return { items: railItems(opts.rail, opts.profileId || null), facts: facts(sourceId, `Rail "${opts.rail}" from the demo library.`) };
      }
      return {
        rails: Object.keys(RAILS).map((key) => ({
          key,
          title: RAILS[key].title,
          note: RAILS[key].note,
          items: railItems(key, opts.profileId || null),
        })),
        facts: facts(sourceId, 'Three demo rails: continue, trending, top 10.'),
      };
    },

    async getDetail(id) {
      const it = BY_ID.get(id);
      return it ? { ...it } : null;
    },

    async getStreams(id) {
      const it = BY_ID.get(id);
      if (!it) return [];
      const copies = it.streams.map((s) => ({ ...s }));
      /* r301: the p81 ranking rule runs here over the mock library - the same order a well-behaved
         addon would hand back. No hook wired: untouched copies, no behavior change. */
      return rank ? await rank(copies, it) : copies;
    },

    async getContinue(profileId) {
      if (!profileId) return [];
      return railItems('continue', profileId);
    },

    async getProfiles() {
      if (persist) return persist.list();
      return profileRows.map((p) => ({ ...p, languages: [...p.languages] }));
    },

    updateProfile(id, patch) {
      if (persist) return persist.patch(id, patch);
      const p = profileRows.find((x) => x.id === id);
      if (!p) return { ok: false, error: 'unknown-profile' };
      if (patch.name != null && String(patch.name).trim()) p.name = String(patch.name).trim();
      if (patch.kids != null) p.kids = !!patch.kids;
      if (patch.swatch) p.swatch = patch.swatch;
      if (Array.isArray(patch.languages)) {
        const kept = patch.languages.filter((l) => l === 'en' || l === 'hi');
        if (kept.length) p.languages = kept;
      }
      /* r301: playback preferences merge key-by-key; the persisted store owns the same rule for
         the reload lane, and a settings screen writing one cap must not erase the others. */
      if (patch.prefs && typeof patch.prefs === 'object') {
        p.prefs = { ...(p.prefs || {}), ...patch.prefs };
      }
      return { ok: true, profile: { ...p, languages: [...p.languages] } };
    },

    verifyProfilePin(id, pin) {
      if (persist) return persist.verifyPin(id, pin);
      const p = profileRows.find((x) => x.id === id);
      if (!p || !p.pinSet) return false;
      return String(pin) === String(p.pin);
    },

    setProfilePin(id, pin) {
      if (persist) return persist.setPin(id, pin);
      const p = profileRows.find((x) => x.id === id);
      if (!p) return { ok: false, error: 'unknown-profile' };
      if (!validPin(String(pin))) return { ok: false, error: `A PIN is ${MIN_PIN_LEN} to ${MAX_PIN_LEN} digits.` };
      p.pin = String(pin);
      p.pinSet = true;
      return { ok: true, profile: { ...p, languages: [...p.languages] } };
    },

    addProfile(input) {
      if (persist) return persist.add(input);
      const name = String((input && input.name) || '').trim();
      if (!name) return { ok: false, error: 'A name is required - the gate shows it.' };
      if (profileRows.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        return { ok: false, error: `A profile named "${name}" already exists.` };
      }
      const p = {
        id: `p-new-${profileRows.length + 1}`,
        name,
        swatch: (input && input.swatch) || '#7aa7ff',
        kids: !!(input && input.kids),
        languages: Array.isArray(input && input.languages) && input.languages.length ? input.languages.slice() : ['en'],
        pinSet: false,
        pin: null,
      };
      profileRows.push(p);
      return { ok: true, profile: { ...p, languages: [...p.languages] } };
    },

    removeProfile(id) {
      if (persist) return persist.remove(id);
      const i = profileRows.findIndex((x) => x.id === id);
      if (i < 0) return { ok: false, error: 'unknown-profile' };
      profileRows.splice(i, 1);
      return { ok: true };
    },

    /* CatalogPort */
    async search(q) {
      const needle = String(q || '').trim().toLowerCase();
      if (!needle) return [];
      return LIBRARY
        .filter((it) =>
          it.title.toLowerCase().includes(needle) ||
          it.genres.some((g) => g.includes(needle)) ||
          it.synopsis.toLowerCase().includes(needle))
        .map((it) => ({ ...it }));
    },

    async searchFacts(q) {
      const hits = await this.search(q);
      return facts(sourceId, hits.length
        ? `${hits.length} demo title${hits.length === 1 ? '' : 's'} match "${q}".`
        : `No demo title matches "${q}". The empty state is honest, not an error.`);
    },

    /* Wave 10 browse plane: the whole library in fixture order, the category
       directory with counted titles, and the channel list with its resolved
       now-playing line. */
    async getLibrary() {
      return LIBRARY.map((it) => ({ ...it }));
    },

    async getCategories() {
      return CATEGORIES.map((c) => ({
        ...c,
        count: LIBRARY.filter((it) => it.genres.includes(c.key)).length,
      }));
    },

    async getChannels() {
      return CHANNELS.map((c) => {
        const it = BY_ID.get(c.itemId);
        return {
          id: c.id,
          name: c.name,
          now: it ? { itemId: it.id, title: it.title, until: c.until } : null,
        };
      });
    },

    /* Wave 11 planes: the local-bundle games shelf, the fixture photo
       gallery, and the mock party rooms. The party screen gates its lobby
       on the hub probe itself; none of these answers claim a live network. */
    async getGames() {
      return GAMES.map((g) => ({ ...g }));
    },

    async getGallery() {
      return GALLERY.map((p) => ({ ...p }));
    },

    async getPartyRooms() {
      return PARTY_ROOMS.map((r) => ({ ...r }));
    },

    /* ProgressPort */
    async getProgress(profileId, id) {
      if (cacheCleared) return null;
      const p = PROFILE_PROGRESS[profileId] && PROFILE_PROGRESS[profileId][id];
      return p ? p.positionSec : null;
    },

    async setProgress() {
      /* mock: progress is fixture data; writes are acknowledged, not stored */
    },

    /* Storage (wave 8): the settings clear-cache button calls this. It resets
       the mock progress facts and says so; the shell toasts the reset. */
    clearCache() {
      cacheCleared = true;
    },

    /* Addon manifest facts (the settings screen renders the config form) */
    getAddonManifest() {
      return { ...ADDON_MANIFEST, config: ADDON_MANIFEST.config.map((c) => ({ ...c })) };
    },

    /* Catalog facts for the detail plane's honesty panel. */
    getFacts() {
      return facts(sourceId, 'Built-in demo library - generated locally, no network.');
    },
  };
}

export { RAILS, PROFILES, PLAYER_SCRIPT, clock };
export default createMockSource;
