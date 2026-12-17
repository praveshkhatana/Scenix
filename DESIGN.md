---
name: Scenix
description: The living-room stage - dark cinema surfaces, near-white brand, tactile pill controls, honest readouts.
colors:
  stage-black: "#000000"
  night-surface: "#0b0b0f"
  raised-surface: "#15161b"
  high-surface: "#1d1f26"
  hairline: "#2a2c34"
  edge-light: "rgba(255, 255, 255, .14)"
  ink: "#ffffff"
  ink-soft: "#f2f3f5"
  ink-mute: "#b9bbc3"
  ink-faint: "#7a7d86"
  brand-near-white: "#f2f3f5"
  brand-deep: "#c9cbd1"
  match-green: "#8de2a0"
  kids-gold: "#ffd60a"
  live-red: "#ff453a"
  on-brand: "#000000"
typography:
  display:
    fontFamily: "Scenix Sans, Helvetica Neue, Helvetica, Arial, Segoe UI, Roboto, system-ui, sans-serif"
    fontSize: "calc(88px * var(--s))"
    fontWeight: 700
  headline:
    fontFamily: "Scenix Sans, Helvetica Neue, Helvetica, Arial, Segoe UI, Roboto, system-ui, sans-serif"
    fontSize: "calc(56px * var(--s))"
    fontWeight: 700
  title:
    fontFamily: "Scenix Sans, Helvetica Neue, Helvetica, Arial, Segoe UI, Roboto, system-ui, sans-serif"
    fontSize: "calc(34px * var(--s))"
    fontWeight: 700
  body:
    fontFamily: "Scenix Sans, Helvetica Neue, Helvetica, Arial, Segoe UI, Roboto, system-ui, sans-serif"
    fontSize: "calc(24px * var(--s))"
    fontWeight: 400
  label:
    fontFamily: "Scenix Sans, Helvetica Neue, Helvetica, Arial, Segoe UI, Roboto, system-ui, sans-serif"
    fontSize: "calc(15px * var(--s))"
    fontWeight: 700
rounded:
  card: "calc(14px * var(--s))"
  badge: "calc(8px * var(--s))"
  chip: "calc(8px * var(--s))"
  button: "calc(999px * var(--s))"
  field: "calc(12px * var(--s))"
  modal: "calc(18px * var(--s))"
  panel: "calc(18px * var(--s))"
  avatar: "calc(999px * var(--s))"
spacing:
  gutter: "calc(72px * var(--s))"
  gap: "calc(20px * var(--s))"
  row-gap: "calc(34px * var(--s))"
  nav-height: "calc(96px * var(--s))"
  panel-pad: "calc(28px * var(--s))"
  mobile-gutter: "calc(18px * var(--s))"
components:
  button-primary:
    backgroundColor: "#ffffff"
    textColor: "#101010"
    rounded: "{rounded.button}"
    padding: "calc(16px * var(--s)) calc(34px * var(--s))"
  button-ghost:
    backgroundColor: "rgba(255, 255, 255, .10)"
    textColor: "{colors.ink}"
    rounded: "{rounded.button}"
    padding: "calc(16px * var(--s)) calc(34px * var(--s))"
  chip:
    backgroundColor: "rgba(255, 255, 255, .14)"
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.chip}"
    padding: "calc(10px * var(--s)) calc(24px * var(--s))"
  card:
    rounded: "{rounded.card}"
  badge:
    backgroundColor: "rgba(0, 0, 0, .78)"
    textColor: "{colors.ink}"
    rounded: "{rounded.badge}"
    padding: "calc(5px * var(--s)) calc(10px * var(--s))"
---

# Design System: Scenix

## Overview

**Creative North Star: "The Living Room Stage"**

The interface behaves like a stage in a dark room: the poster art is the performer, the chrome stays at the wings, and light arrives only when something deserves attention. Surfaces are near-black tonal steps ({colors.stage-black} to {colors.high-surface}); the brand voice is one near-white accent ({colors.brand-near-white}) used sparingly on filled buttons, badges and active chips, so a lit element always reads as an invitation. Semantic colors exist only for facts with meaning - match green for agreement, gold for children's territory, red for live - never as decoration.

Density is deliberate and remote-sized: big type steps, pill controls with generous padding, and rails of posters that a D-pad can walk without ever guessing where the ring is. Motion carries state - a focused control scales and rings, a screen cross-fades - and nothing moves for decoration alone. Five curated theme packs (ps5 default, apple, dark, ember, kids) repaint every token through the same geometry; the layout itself never changes under a pack.

**Key Characteristics:**
- Near-black stage with one near-white brand accent; semantic hues reserved for facts.
- Tactile pill controls: full-round buttons, chunky round keys, bold badges.
- Flat at rest; depth appears only as focus glow, scale and scrim.
- One geometry invariant under all five theme packs; no zoom on web or mobile.
- Hover lifts, tooltips and preview clips exist only under a fine pointer.

## Colors

A monochrome stage with three semantic voices; every hue on this page means something.

### Primary
- **Brand Near-White** ({colors.brand-near-white}): filled primary buttons, NEW/LIVE badges, selected chips inverted to white-on-black. Its rarity is the point - a lit surface always means "press me" or "this is true".

### Secondary
- **Match Green** ({colors.match-green}): agreement marks - rating confirmation, verified matches.
- **Kids Gold** ({colors.kids}): children's territory only - kids badges and profile markers; never mixed into adult surfaces.
- **Live Red** ({colors.live}): the off-air/live dot family; the only warm alarm color.

### Neutral
- **Stage Black** ({colors.stage-black}): the page ground behind every screen.
- **Night / Raised / High Surface** ({colors.night-surface}, {colors.raised-surface}, {colors.high-surface}): the three tonal steps for panels, sheets and hovered chrome; depth by tint, not shadow.
- **Hairline** ({colors.hairline}) and **Edge Light** ({colors.edge-light}): structural lines and translucent borders that keep dark-on-dark edges readable.
- **Ink family** ({colors.ink}, {colors.ink-soft}, {colors.ink-mute}, {colors.ink-faint}): four reading strengths - headline, body, secondary copy, metadata.

### Named Rules
**The One Accent Rule.** The near-white brand appears on no more than one primary action plus its badges per viewport region; if two lit elements compete, one of them was never the answer.
**The Fact Hues Rule.** Match green, kids gold and live red never decorate; they appear only where the hub vouches for the fact they name.

## Typography

**Display Font:** Scenix Sans (self-hosted weights 400/500/700; fallback Helvetica Neue, Helvetica, Arial, Segoe UI, Roboto, system-ui)
**Body Font:** the same Scenix Sans stack - one family, weight does the hierarchy work.

**Character:** A single grotesque family at broadcast sizes: heavy titles for distance viewing, quiet metadata up close. No second family exists anywhere in the product.

### Hierarchy
- **Display** (700, {typography.display.fontSize}, tight): hero title words on the billboard; one per screen.
- **Headline** (700, {typography.headline.fontSize}): section openers and error-card headings.
- **Title** (700, {typography.title.fontSize}): shelf headers and detail-page title lines.
- **Body** (400, {typography.body.fontSize}): narration, diagnostics sentences, list primaries; kept to short household-language lines.
- **Label** (700, {typography.label.fontSize}): metadata, badges, counters; uppercase only inside badges where the pack defines it.

Every step multiplies a base pixel value by the shared scale variable `--s`, so packs and viewports resize type without re-authoring it.

### Named Rules
**The Distance Rule.** Any line meant to be read from a couch is Title size or larger; anything smaller is for standing-close metadata only.

## Layout

The spatial model is a fixed top navigation bar ({spacing.nav-height}) over full-bleed rails. Rails keep a wide page gutter ({spacing.gutter}) on desktop; below 1100px the gutter compresses, and below 760px the phone pass swaps it for {spacing.mobile-gutter} with !important authority, shrinks cards to 190x285 and the billboard to 560px. Spacing rhythm: {spacing.gap} between cards in a rail, {spacing.row-gap} between shelves, {spacing.panel-pad} inside panels. Safe-area insets are declared once as variables so notched phones clear the bar without per-rule guessing. Card geometry is tokenized: landscape 480x270, poster 280x420, rank rails add numeral overlap ratios per pack.

## Elevation & Depth

The system is flat at rest and earns depth only from state. There are no resting shadows anywhere; a sheet or panel separates from the stage by stepping up one tonal surface and laying a scrim ({colors.stage-black} at high alpha) beneath it. Focus produces the only real "lift": a ring plus a slight scale, with pack-specific glass glow allowed on the ps5 family.

### Named Rules
**The Flat-At-Rest Rule.** Shadows appear only as a response to interaction - focus glow, hover lift, scrim under a modal - never as permanent decoration on a surface.

## Shapes

One form language: pills and soft rectangles. Buttons, hero actions and avatars are full-round pills ({rounded.button}, {rounded.avatar}); cards hold a modest {rounded.card}; modals and side panels {rounded.modal}/{rounded.panel}; fields and PIN keys {rounded.field}. Borders are translucent light edges rather than opaque strokes. Rank numerals are the single exception to rectilinearity - outlined digits overlapping poster corners.

## Components

### Buttons
- **Shape:** full pill ({rounded.button}); large hero variant keeps the pill at 72px height.
- **Primary:** white fill with near-black label ({components.button-primary}); the brand-filled variant pairs {colors.brand-near-white} with {colors.on-brand}.
- **Hover / Focus:** transform and background transitions on the shared focus duration; focus adds the ring and pack scale.
- **Ghost / Line:** translucent white wash ({components.button-ghost}) or a 2px translucent outline for tertiary actions.
- **Round keys:** 58px circular icon buttons with translucent border; the ON state inverts to white-on-black.

### Chips
- **Style:** {components.chip} - translucent wash, hairline border, icon plus label.
- **State:** selected inverts to solid white with black bold label; unselected stays translucent.

### Cards / Containers
- **Corner Style:** {rounded.card} on artwork and containers.
- **Background:** poster art fills the frame; chrome over art uses scrims, not plates.
- **Shadow Strategy:** none at rest (see Elevation); hover lift is gated to fine pointers.
- **Border:** translucent edge light where the art cannot guarantee contrast.
- **Badges:** corner clusters of {components.badge} pills; NEW/LIVE invert to brand fill, kids uses {colors.kids} with deep-navy label.

### Inputs / Fields
- **Style:** {rounded.field} radius, translucent field background, ink-soft text at field size.
- **Focus:** ring plus scale, same grammar as buttons.

### Navigation
Fixed top bar with wordmark left and destinations as text links; the active destination carries the brand accent. On phone the bar clears the safe-area inset and the page head measures from bar plus inset.

### Signature Component: Rank Numerals
Top-10 rails paint an outlined digit beside each poster ({colors.numeral stroke} white fill knockout); the numeral width, overlap and stroke are per-pack tokens, and the same numeral renders natively on the television Browse adapter.

## Do's and Don'ts

### Do:
- **Do** step surfaces by tonal token (night -> raised -> high) when something must separate.
- **Do** keep every control reachable by arrow keys and OK; the focus ring is a first-class design element.
- **Do** gate hover-only affordances (lift, tooltip, preview clip) behind the fine-pointer media query.
- **Do** multiply any new size by the shared scale variable so packs and viewports inherit it.

### Don't:
- **Don't** add a resting shadow to any surface; depth at rest is tint and scrim only.
- **Don't** introduce a second type family or a new font weight outside 400/500/700.
- **Don't** change layout geometry per theme pack - packs repaint tokens, never structure.
- **Don't** use match green, kids gold or live red decoratively; each names a fact.
- **Don't** ship a zoom feature or pinch-scale layer on web or mobile.