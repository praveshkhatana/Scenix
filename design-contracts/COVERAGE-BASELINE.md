# Coverage baseline (golden-preview shortfall)

Status: recorded baseline for the CI `theme-gates` job (`.github/workflows/theme.yml`).

## Why this file exists

`design-system/tools/coverage.mjs --strict` exits non-zero when any contract is `blocked`, when a
golden preview is missing, or when an entry has no contract. On arrival the tool is red **solely**
because a set of golden previews has not been captured yet — a known, pre-existing shortfall owned by
the theme-registry workstream, not by the SDK/CI task that added this gate.

Rather than fork `coverage.mjs` (owned elsewhere) or weaken it permanently, the CI job tolerates the
recorded baseline and **fails only if the numbers worsen**. Editing this file is how the baseline is
moved when the shortfall shrinks or grows.

## Recorded baseline

Captured at the time `.github/workflows/theme.yml` landed (the theme-registry workstream had already
captured part of the shortfall, lowering it from an earlier ~38 to 21):

```
12 contracts · 0 blocked · 21 goldens missing · 0 entries without a contract
```

| Metric | Baseline ceiling | Meaning |
|---|---|---|
| `blocked` contracts | `0` | A contract whose renderer cannot satisfy it. None tolerated. |
| `goldens missing` | `21` | Pre-existing golden previews not yet captured. Tolerated; new misses fail. |
| `entries without a contract` | `0` | Contractless entries. None tolerated. |

## How the CI job consumes it

The `theme-gates` job runs `coverage.mjs --strict`, scrapes the three counts from its summary line,
and compares them to the ceilings above. It fails the job only when a count exceeds its ceiling
(including a crash that yields no summary). Lowering a count below its ceiling is fine and is a cue to
tighten the ceiling here.

## Updating the baseline

When golden previews are captured (shortfall shrinks), lower the corresponding ceiling in both the
workflow (`allow_*` values) and this file. When a new shortfall is introduced intentionally, raise the
ceiling and note the reason here. Never raise a ceiling silently.