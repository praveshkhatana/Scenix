# Motion spec: the poster takes the stage

Status: adopted 2026-12-18. Owner: product (approved the wow-motion direction in
conversation). This spec is the motion contract for every surface of the web
UI, now and inside every future platform shell. It reads together with
DESIGN.md ("The Living Room Stage") and docs/PLATFORM-ROADMAP.md.

## Thesis

One authored focal moment, earned by the product concept: **the poster takes
the stage**. When a card is chosen, its art grows from its rail slot into the
hero plane while the chrome dims to the wings, and the surrounding shelves
settle once around it. Everything else in this spec is quiet support: motion
that acknowledges, explains or continues. No parallax, no scroll-jacking, no
entrance choreography a user must wait through on a remote control.

## Material palette (one strong idea per job)

- Continuity and relationship: shared-element FLIP morph (card to detail),
  spatial glide of the focus ring along rails.
- Focus and depth: focus-ring glow, bounded backdrop blur on modal scrims
  only.
- Reveal and composition: line-mask reveal of the billboard title line on
  first paint, once per mount.
- State and feedback: the smallest unmistakable change (press scale on
  buttons, tick on chips, state pulse on stall copy).

## Tokens

Added to `:root` in app.css. Packs may override durations, never geometry
(same invariant as layout tokens).

| Token | Value | Use |
|---|---|---|
| --motion-instant | 120ms | press feedback, chip tick |
| --motion-fast | 160ms | hover lift, toast out |
| --motion-med | 240ms | control reveal, toast in, rail glide |
| --motion-slow | 420ms | modal panel, screen slide |
| --motion-focal | 640ms | the focal morph and billboard entrance |
| --ease-arrive | cubic-bezier(.16, 1, .3, 1) | confident arrivals |
| --ease-exit | cubic-bezier(.3, 0, .4, 1) | exits, always faster |
| --ease-spring | cubic-bezier(.34, 1.3, .5, 1) | mild overshoot, never elastic |
| --stagger | 30ms | per-child entrance delay (existing token) |
| --stagger-cap | 12 items / 360ms | total delay ceiling per shelf |

Existing tokens stay authoritative where they overlap: --focus-ms 280ms,
--screen-ms 180ms, --card-in-ms 220ms, --row-scroll-ms 240ms.

## Choreography per surface

1. Home entrance. Rails fade-up with --card-in-ms and --stagger, capped at 12
   items per shelf; the billboard art settles scale 1.04 to 1 and its title
   line reveals through a mask over --motion-focal, once per mount.
2. Card focus and hover. The child surface carries the motion
   (translateY(-3px) scale(1.03) plus an interaction shadow); the hovered
   element itself never moves, so it cannot slide out from under the pointer.
   Focus ring glows over --focus-ms. Hover-only affordances stay gated behind
   the fine-pointer media query.
3. Card to detail morph (FOCAL, GSAP Flip). Art and title travel from the
   rail slot into the hero plane over 420-520ms with --ease-arrive while the
   previous screen cross-fades underneath; exit runs at --ease-exit, faster
   than entrance.
4. Screen transitions. Cross-fade at --screen-ms with an 8px slide at
   --motion-slow; always interruptible.
5. Modal and sheet. Backdrop blur fades in at --motion-fast; panel scales
   0.96 to 1 with --ease-spring at --motion-slow; exit at --motion-fast.
6. Player. Controls reveal and hide with fade plus 8px slide at --motion-med.
   Stall copy changes state with an opacity pulse, never a layout jump. The
   time badge ticks scale on seek commit.
7. Toasts. Slide and fade in at --motion-med, out at --motion-fast.
8. TV and D-pad. The focus ring glides between controls at --row-scroll-ms.
   Key navigation never waits on choreography and never stacks it.

## Tooling rules

- CSS transitions and keyframes carry every state micro-interaction: they are
  deterministic, need no JavaScript, and die cleanly under reduced motion.
- GSAP is vendored locally at hub/web/vendor/gsap.min.js and
  hub/web/vendor/Flip.min.js for timelines, large staggers and the Flip
  morph. No CDN is ever contacted at runtime: standalone installs must work
  offline. GSAP has been free under its Standard License, plugins included,
  since version 3.13; the vendored copy is the project's own asset.
- One Motion module (hub/web/js/motion.js) owns the reduced-motion flag and
  every timeline. All GSAP use goes through it, so one gate governs the app.
- Reduced motion: matchMedia('(prefers-reduced-motion: reduce)') plus a
  change listener; the CSS media gate collapses transforms to stillness; the
  JS gate swaps the focal morph for a 120ms opacity cross-fade. Meaningful
  state feedback survives; movement does not erase it.
- Interruptibility: GSAP overwrite 'auto'; a route change kills in-flight
  timelines; repeated key presses never stack tweens; nothing blocks input.
- Performance budget: transform and opacity only; will-change added on
  start and removed on end; blur confined to modal backdrops; rails keep
  their existing contain: paint; the phone tier halves the stagger cap to 6
  items; the TV shell loads the same bundle but its first paint skips the
  billboard entrance so the first frame stays fast.

## Verification shot plan

Unique filenames per run under .ui-shots/: entrance frames at t0, t240 and
t640; hover lift; modal spring frames at t0 and t280; morph frames at t0,
t260 and t520; a phone-tier frame with --touch; one reduced-motion frame via
the emulated media setting. Desktop 1440x900 unless noted. After the first
slice lands, run the Impeccable mechanical detector once over the changed
files and fix what it names before showing anything.
