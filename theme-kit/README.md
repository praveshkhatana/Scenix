# Scenix Theme Kit — Phase 0

The first concrete slice of [`design-contracts/THEME-PLATFORM.md`](../design-contracts/THEME-PLATFORM.md):
typed component contracts, a portable theme-pack schema, six token fixtures derived from the
shipping Android packs and six layout examples. The live component catalogue is `design-system/`.

This directory is a **contract + catalog prototype**. It is not `themec` yet: there is no compiler,
no IR, no generated Android/web/iOS renderers. Review happens against the real components in the
television Studio (`design-system/`), not against a re-drawing.

## The gallery is retired

The browser gallery that used to live in `gallery/` has been removed. It was a CSS re-creation of
the app's components and drifted from the television; the live catalogue is now
`design-system/` — the debug Studio on the TV, its captured goldens, and the parity gates described
there. This folder keeps the historical token snapshots, component contracts and layout examples
that seeded the design system; it is no longer the place a component is reviewed.

## What is here

```text
theme-kit/
  README.md
  schema/
    component.schema.json      # one component manifest (draft 2020-12)
    theme.schema.json          # one portable theme pack (draft 2020-12)
  components/
    index.json                 # gallery order / discovery (not a manifest)
    atom.icon.json
    atom.label.json
    atom.button.json
    atom.chip.json
    atom.focus-ring.json
    atom.surface.json
    atom.avatar.json
    atom.progress.json
    molecule.tile.json
    molecule.nav-item.json
    molecule.settings-row.json
    molecule.seek-bar.json
    organism.hero.glass.json
    organism.nav.top.json
    organism.rail.json
    organism.rail.left.json
    template.home.json
    template.detail.json
    template.settings.json
    template.player.json
  themes/
    index.json                 # theme + layout discovery (five registry packs)
    dark.json                  # scenix-dark    · derived from theme.json
    ember.json                 # scenix-ember   · derived from theme-ember.json
    apple.json                 # scenix-apple   · derived from theme-apple.json
    ps5.json                   # scenix-ps5     · derived from theme-ps5.json
    kids.json                  # scenix-kids    · derived from theme-kids.json
    glass.json                 # scene.glass    · historical fixture (source asset retired)
    layout/
      home.glass.json          # Glass home composition
      home.kids.json           # Kids home composition
      detail.glass.json        # Glass title page (backdrop + reactions)
      detail.kids.json         # Kids title page (wall split)
      settings.glass.json      # Glass secondary page (Screens rows + picker)
      player.default.json      # Apple/default player chrome
  gallery/
    index.html
    gallery.css
    gallery.js
```

Total added size is about 320 KB. There are no images, fonts, CDN links or build steps.

## Component model

A manifest is one versioned contract in the five-level model:

| Level | In this slice |
|---|---|
| token | `themes/*.json` token groups |
| atom | icon, label, button, chip, focus-ring, surface, avatar, progress |
| molecule | tile, nav-item, settings-row, seek-bar |
| organism | hero.glass, nav.top, rail, rail.left |
| template | home, detail, settings, player |

Every manifest declares:

- **`props`** — named typed inputs (`string`, `number`, `integer`, `boolean`, `image`, `enum`, `color`,
  `token`, `array`, `object`) with optional `default`, `enum`, `min`, `max`, `sizes`, `maxLength`.
- **`states`** — the exhaustive list a renderer must draw. Unknown states fail schema validation.
- **`events`** — the only outputs a component may emit upward. No hub, prefs or activity calls.
- **`slots`** — named holes and the component ids each accepts.
- **`a11y`** — role and accessible label template (`{{prop}}` placeholders).
- **`targets`** — Android, iOS and web renderer names plus their focus strategy.
- **`budget`** — `maxViews`, `maxLayers`, `maxImageBytes` for the performance gate.

The gallery adds sample props only for presentation; a renderer in a real target reads props from
the host and emits the declared events. States are visual, not behavioural, in this MVP.

## Token packs

The six fixtures are **tokens only** from the shipping assets, with metadata added. Canvas,
per-screen geometry, card blocks and other non-token sections were deliberately left host-side for
Phase 0.

| Pack | id | version | basedOn | token groups | source |
|---|---|---|---|---|---|
| Dark | `scenix-dark` | 1.0.0 | — | color, space, radius, type, focus, anim, player, pack | `app/src/main/assets/theme.json` |
| Ember | `scenix-ember` | 1.0.0 | — | color, space, radius, type, focus, anim, player, pack | `app/src/main/assets/theme-ember.json` |
| Scene | `scenix-apple` | 1.0.0 | — | color, space, radius, type, focus, anim, player, pack | `app/src/main/assets/theme-apple.json` |
| Game | `scenix-ps5` | 1.0.0 | — | color, space, radius, type, focus, anim, player, pack | `app/src/main/assets/theme-ps5.json` |
| Kids | `scenix-kids` | 1.0.0 | `scenix-apple` | color, space, radius, type, focus, anim, player, pack | `app/src/main/assets/theme-kids.json` |
| Glass | `scene.glass` | 1.2.0 | `scenix-apple` | color, space, radius, type, focus, anim, player, pack | retired — historical snapshot only |

Counts at extraction time: Dark 39 colours / 16 spaces / 11 radii / 32 type sizes; Ember 39 / 16 / 11 / 32;
Scene 47 / 17 / 11 / 32; Game 47 / 17 / 11 / 32; Kids 71 / 44 / 12 / 34; Glass 80 / 33 / 12 / 32.
The player and pack blocks are preserved verbatim as tokens. No profile, household, credential or URL
data is included.

`requires.caps` and `fallbacks` are declared per pack — Glass asks for `blur.backdrop` and falls back
to `blur.downsample`; all packs ask for `focus.tv` and `image.resize`. `basedOn` is resolved by the
gallery by deep-merging token groups before rendering.

### Layout examples

`themes/layout/home.glass.json` and `home.kids.json` use only the small composition language from the
plan: `stack | row | column | grid | overlay | scroll`, `component`, `slot`, `repeat`, `when`,
`@data` references and token references. They are examples, not yet consumed by Android.

## Gallery behaviour

- **Household add-ons** switches Live TV and Games on or off for every story and every theme. A
  nav stop is a door to an installed add-on: with both removed the nav is Home / Movies / Series,
  the left rail loses both rows, and the chip row drops their shortcuts. This mirrors the app's
  `/app/v1/caps` answer and the `showsLive` / `showsGames` props on `organism.nav.top`,
  `organism.rail.left` and `template.home`.
- Sidebar lists components by level; clicking scrolls the device preview and switches the contract JSON.
- Theme control switches Apple / Glass / Kids; tokens are applied as CSS custom properties
  (`--color-*`, `--space-*`, `--radius-*`, `--type-*`) on the device stage.
- Device control switches TV 1920×1080, iPad 1366×1024, iPhone 393×852 and desktop 1440×900.
  The frame is scaled to fit its pane; the caption shows the scale.
- Every declared state is rendered twice: a large preview with state/variant tabs, and a complete
  state grid. Tile additionally renders poster, landscape, rank and continue variants.
- The right panel shows resolved colours, spacing, radii, type, focus/motion facts and the full
  component manifest JSON with a copy button.
- Focus is painted from the pack: `ring` draws a keyline, `glow` uses the pack accent and bloom,
  `lift` uses scale and shadow. Kids' thick black ring and Glass' blue-grey bloom therefore read
  differently from Apple's white hairline.

## Runtime screen contracts

The production Android and Hub Web renderers consume the same Home, Detail, Player and Settings template data. Edit the template JSON under `components/` and regenerate the target registries.

```sh
node theme-kit/tools/compile-screens.mjs
node theme-kit/tools/compile-button.mjs
```

Both commands accept `--check` to detect generated files that drifted. Home resolves a pack's composition from the shared aliases and defaults. Detail shares its layout selection and main action order. Player shares its transport order, and Settings shares its category order and labels. Each renderer mounts its platform views and binds focus, accessibility and playback events to the host. The web layouts adapt the same composition to touch and narrow viewports.

### React Button

An HTML host calls `scenixButton(props)`. A React host can bind its existing React installation to the same Button model and use the Scenix web styles and theme variables. The two web renderers share the contract, classes, glyphs, accessibility labels and event rules. The Hub continues to serve its HTML renderer.

```js
import { createElement } from 'react';
import { createReactButton } from '/ui/js/components/button-react.js';

const Button = createReactButton(createElement);
const play = createElement(Button, { label: 'Play', icon: 'play', press: openPlayer });
```

Run `node theme-kit/tools/check-react-button.mjs /path/to/test-project` with `react`, `react-dom` and `jsdom` installed in that project. The check renders both versions and compares their markup and events, including loading and disabled states. The four screen templates continue to run in the existing Android and HTML applications.

## Add a component

1. Add `components/<level>.<name>.json` following `schema/component.schema.json`.
2. Add the filename to `components/index.json`.
3. Add a `renderCase` branch and CSS classes in `gallery/gallery.js` / `gallery.css` for the gallery.
4. Register the renderer ids in each target (Phase 1+). The manifest is the contract; the registry
   lookup is by `id`.
5. Parse-check everything:

   ```sh
   python3 -m json.tool components/<level>.<name>.json > /dev/null
   ```

A component that cannot draw one of its declared states is invalid. Do not silently fall back to
`default`: remove the state from the contract (a version bump) or implement it.

## Add a theme

1. Add `themes/<name>.json` following `schema/theme.schema.json`. Keep `id`, `name`, `version`,
   `targets`, `requires.caps`, `fallbacks`, `tokens`, `assets`, `behaviour`, `licence` and `meta`.
2. Include the four required token groups (`color`, `space`, `radius`, `type`) and, for parity with
   the built-ins, `focus`, `anim`, `player` and `pack`.
3. Optionally add `themes/layout/<template>.<name>.json`.
4. Add the filenames to `themes/index.json`.
5. Use only relative paths under `assets/`. No remote URLs, tokens or personal data.

The gallery picks up the new theme from `themes/index.json` and merges `basedOn` token groups before
applying CSS variables. A pack that changes only tokens needs no gallery code.

### Feature opt-outs (`tokens.features`)

Every surface draws the facts that decide a watch — the clip, like/dislike, the cast line, the score —
unless a pack says otherwise. The web client resolves each one in `hub/web/js/features.js`, which treats
**absent as shown**: a pack that never mentions `features` gets the complete interface, and that is the
normal case. This group exists because an absent key used to mean an absent feature, silently, in every
shipped pack at once.

| Feature | Where it is drawn |
|---|---|
| `heroTrailer` `heroRate` `heroCast` `heroRating` `heroPreview` | the featured plate / billboard on Home |
| `cardTrailer` `cardRate` `cardCast` `cardRating` `cardMatch` `cardPreview` | a shelf tile and its expanded strip |
| `detailTrailer` `detailRate` `detailCast` `detailRating` | the title page |

An opt-out is explicit, `on`/`off` (or `true`/`false`):

```json
"tokens": { "features": { "cardTrailer": "off", "heroCast": "off" } }
```

Two rules hold in CI and at runtime:

- an **unknown key** is rejected — a pack cannot hide a feature the client does not draw;
- a value that is **neither on nor off** fails `node scripts/check-theme-features.mjs`, and if such a value
  reaches a browser anyway the client names the key on the console and draws the feature anyway. A missing
  field never silently deletes something.

The resolved state is mirrored onto `<html>` as `data-fx-hero-trailer="0"` and friends so CSS follows the
same decision instead of keeping a second copy of it. The list itself lives in `features.js`; the schema
(`schema/theme.schema.json` → `$defs.featuresGroup`) and the check read it from there, so adding a feature
means changing one file and letting CI point out where else it must appear.

## Validation

Every `.json` in this directory parses with Python's `json` module. The two schemas are valid
draft 2020-12 schemas and all 20 manifests plus the three theme packs validate against them.

Reproduce the parse check:

```sh
cd theme-kit
find . -name '*.json' -print0 | xargs -0 -n1 python3 -m json.tool > /dev/null
```

The feature contract, checked from the runtime rather than restated here:

```sh
node scripts/check-theme-features.mjs
```

It rejects a `tokens.features` key no screen implements and a value that is neither on nor off, and it
insists the TV asset, the web copy and the design-system source declare the same opt-outs. An absent group
is not a failure — that is the default.

Schema validation (requires the optional `jsonschema` package):

```sh
python3 - <<'PY'
import json, glob
from jsonschema import Draft202012Validator as V
comp = json.load(open('schema/component.schema.json'))
theme = json.load(open('schema/theme.schema.json'))
V.check_schema(comp); V.check_schema(theme)
for path in sorted(glob.glob('components/*.json')):
    if path.endswith('index.json'): continue
    V(comp).validate(json.load(open(path)))
    print('PASS', path)
for path in sorted(glob.glob('themes/*.json')):
    if path.endswith('index.json'): continue
    V(theme).validate(json.load(open(path)))
    print('PASS', path)
PY
```

Negative checks that must fail: deleting `states` from a manifest, declaring a state outside the
enum, removing one of the three target blocks, or omitting `budget.maxLayers`.

## Phase 0 acceptance criteria

From the plan:

> **Phase 0 — contract and gallery (2 weeks)**
> - Write the schema and 12 component manifests (atoms + tile + settings row + hero card).
> - Extract the remaining Glass/Kids geometry into pack tokens; replace family switches in
>   `Screens`/`HomeSurfaceFactory` with registry lookups.
> - Gallery MVP: 4 themes (Apple, Glass, Kids, Netflix) × 3 viewports × all states.
> - Fix catalog naming (`clean`/`kids` labels) and document the pack format.
> - Acceptance: a new pack that only changes tokens renders identically in the gallery and
>   on Android; a manifest with a missing state fails validation.

This slice covers the schema; 20 manifests (8 atoms, 4 molecules, 4 organisms and 4 templates);
token extraction; six layout examples; the pack format documentation and the gallery engine. Netflix, the Android registry replacement
(`Screens`/`HomeSurfaceFactory`) and the device-parity/golden-screenshot gate remain Phase 0
follow-ups; the kit currently carries six token fixtures and six layout examples, as requested for
this pass. There is no compiler/IR here yet, so the gallery reads manifests directly rather than a
validated `theme.ir.json`.

## Platform adaptation

Every pack can carry an optional `platforms` block so one theme feeds every surface without
copies. The platform dimension is defined in `schema/platform-adapter.schema.json` and
compiled/validated by `tools/platform-adapter.mjs` (zero dependencies, Node only):

```bash
node theme-kit/tools/platform-adapter.mjs gate                 # validate every pack + parity
node theme-kit/tools/platform-adapter.mjs emit --platform tv   # effective maps for one platform
```

Platforms are `tv`, `web-desktop`, `web-mobile`. A platform with no block inherits the
documented defaults untouched:

| platform | interaction | nav | density |
|---|---|---|---|
| tv | dpad | rail | comfortable |
| web-desktop | pointer | rail | comfortable |
| web-mobile | touch | bottom-bar | compact |

A block may refine `interaction`, `nav`, `density`, add per-template `layout` overrides
(`home`, `detail`, `settings`, `player`, `search`) and platform-local `tokens` overrides.
Unspecified fields always fall back to the defaults above, so a partial block never changes
the other platforms. The gate fails on unknown platform keys, declared platforms the pack's
`targets` do not imply, contradictory combinations (see the contract's `contradictions`
list), layout/nav disagreements and unknown component ids.

The browser runtime (`hub/web/js/theme.js`) detects the platform it runs on (a coarse
pointer, or touch at a phone-sized viewport) and publishes the effective configuration as
data attributes on `<html>`: `data-platform`, `data-interaction`, `data-nav-form`,
`data-density`. It reads a pack's `platforms` block when present; when absent it uses the
same defaults the contract records, and the gate proves the two stay equal. `scenix-kids`
ships the worked example: a touch-oriented home layout with a bottom bar on `web-mobile`.

Shipped device assets do not carry the block yet (Phase 2 regenerates them from the kit via
the compiler); native ignores unknown top-level keys, so today's devices are unaffected.

## Licence

MIT, matching the repository. The packs derive from Scenix's own token assets; no third-party marks
or artwork are included.
