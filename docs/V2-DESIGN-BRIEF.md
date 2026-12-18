# V2 DESIGN BRIEF — shell-web visual rebuild

Status: ACTIVE 2026-12-18. Supersedes the skeleton look. Every screen ships against this brief with proof shots before any deploy.

## 0. Why this brief exists

User verdict on the skeleton shell: "pura bakwas ... current UI-UX se acha ... bina kisi study/research k kuch bhi screens bana di hai". The structural layer (ports, registry, motion system, privacy semantics, theme sdk) stays and is committed (e7ef603). The visual layer rebuilds against this brief plus DESIGN.md (north star: "The Living Room Stage").

## 1. Quality bar (incumbent truth)

Reference incumbent: `D:\projects\Scenix-p81\qa\glass\rr_hero_logos_final.png` — real poster art in billboards and rails, hero Play affordance, pill nav with icons, profile chip at right, chip rails, continue-watching with captions.

Rule: no v2 screen ships looking weaker than that bar on desktop AND phone. Placeholders (gradient-only fixtures, letter marks) are defects, not style.

Reference-app conformance appendix (player-first rebuild ground truth): docs/V2-REF-CONFORMANCE.md.

## 2. Brand (user-flagged defect)

- Real mark source: `D:\projects\Scenix-p81\app\src\main\res\drawable\brand_mark.xml` (vector). Port its path into `packages/design-kit/brand-mark.js` as an inline SVG component, `currentColor`, size from tokens.
- Wordmark: letterspaced SCENIX exactly as the QA shot shows. Mark+word lockup in nav only; gate shows the mark larger with the question.
- Bans: letter-span marks, emoji marks, CSS-drawn substitutes, a second wordmark anywhere on one screen.

## 3. Chrome (nav)

- Pill nav container (incumbent pattern): icon+label links, search as icon button. v2 ships Home / Search / Settings until catalog parity grows.
- Right cluster: profile chip (avatar initial + name) + gear icon, visible only after a profile is selected. Before the gate, chrome is the brand alone.
- Search is hidden and its route blocked pre-profile: no profile means no shelf to search, and showing it is a privacy lie.

## 4. Screen specs

- Gate: centered stage. Brand mark above the question, profile cards (avatar face, name, role tag such as Kid) with hover lift and focus ring. Quiet on reload (W4). Not bare faces on black.
- Home: billboard hero with real poster art, title, meta line, Play + More info; chip rail (Continue, Recommended, Trending, ...); continue-watching rail built from the selected profile's progress keys only, progress underline + captions; trending rail. Rail fold dissolves, never slices (fix B).
- Detail: hero poster stage with scrim and title (fix A), meta facts, streams list with honest source cards.
- Player: transport chips, stall tally spoken at 2 and 5, WARMING UP and STALLED cards, audio chips, carrier notes. The player narrates every wait in the viewer's terms (core promise).
- Search: query field, results grid, honest empty state.
- Settings: two columns (fix C): Profile + Theme pack left; Hub + Add-on config + Diagnostics right. Theme packs list friendly name primary, raw id muted secondary. Phone: one column, hub badge becomes a dot with tooltip (P2).

## 5. Motion and focus

Motion spec is committed on p81 (`docs/MOTION-SPEC.md`): token durations, arrive/exit eases, stagger caps, reduced-motion degradation. v2 `motion.js` owns all timelines; route change kills them. Focus ring is a first-class design element; every control reachable by arrows and OK.

## 6. Scroll and tiers

Every screen scrolls vertically in its route container; rails scroll horizontally. Phone tier is touch-first (`--touch`); hover-only affordances sit behind the fine-pointer media query. No zoom layer anywhere.

## 7. Fixture honesty

Mock-source fixtures carry real poster and backdrop URLs captured from the box hub catalog, fetched at runtime. Gradient fallback only when a fetch fails, never as the default look.

## 8. Proof gate

Per screen: desktop 1440x900 and phone 390x844 `--touch` shots, plus a scrolled-to-bottom shot. Gate and search-gating shots mandatory. No deploy to the box until shell-v2 proofs pass and the lead re-shoots the live URL. The preview URL stays frozen while this rebuild runs.