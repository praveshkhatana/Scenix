# V2 port ledger

Rule (docs/V2-KNOWN-ISSUES.md, "Port ledger rule"): every p81 module that lands
in packages/core (or is ported into v2 behaviour) gets a row here - old path,
new path, fixture name, defects closed. A module with no row does not exist in
v2. A module that cannot be ported cleanly is recorded with its reason instead.

| p81 origin | v2 home | Fixture / proof | Defects closed |
| --- | --- | --- | --- |
| hub/web/theme.js `computeScale` (line ~455) | packages/shell-web/app.js `computeScale` | r116-v2-phone-home.png (--touch 390x844), r116-v2-home-t0.png | W2 phone tier first-class; no zoom (X2): sizes multiply by --s only, outer clamp kept, phone floor 0.72 kept. |
| hub/web/js/screens/player.js stall tally (lines 881-902) + heal/status copy (lines 1218, 1896, 2175-2186) | packages/core/mock-source.js `PLAYER_SCRIPT` / `createPlayerSession` | r116-v2-stall.png (tally at 2 visible), runbook wording fixture in core | W5 stall copy honesty: status words, heal string and the tally at 2 and 5 come from one core module; DO-NOT-PORT the p81 per-screen string duplication. |
| hub/web/js/stall.js semantics (thresholds, cooldown, one heal per copy) | packages/core/mock-source.js player session (placeholder demonstration only) | player session beat script; real watchdog port lands with the streaming-core Phase A port (S4 row) | S4 placeholder honesty: the placeholder narrates states, it does not fake a watchdog. |
| hub/web/css/packs.css `data-*` surface modes | packages/sdk/theme-sdk.js `applyPackTokens` dataset writes | one shot per pack, equal geometry (U3 rows below) | T3 pack integrity: validatePack refuses a bad pack with an honest log line; geometry-shaped type keys are never mapped. |

Rows intentionally NOT ported yet (recorded, not duplicated):

- S1/S2/S3 streaming-core chain walker, sick ledger paydown, location-less 302:
  Phase A port into packages/core with golden fixtures; the shell only consumes
  ProgressPort/SourcePort seams, so nothing here depends on them yet.
- T1 TV error-kicker state machine: the web placeholder renders the same words
  from the core fixture above; the shared state machine lands with Phase A.