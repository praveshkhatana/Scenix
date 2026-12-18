# Port ledger

Rule (binding): every p81 module that lands in packages/core gets a row here —
old path, new path, fixture name, defects closed, status. A module with no row
does not exist in v2. A module that cannot be ported cleanly is recorded with
its reason instead of being duplicated as a second truth.

Status vocabulary: LANDED (code in packages/core with passing fixture),
PLANNED (row agreed, port not started), BLOCKED (reason named).

| Old path (p81) | New path (v2) | Fixture | Defects closed | Status |
| --- | --- | --- | --- | --- |
| hub/rules/source_ranking.js | packages/core/source-ranking.js | ranking-golden | probe false-positive benching (task-6, 90ed9f5) | PLANNED |
| hub/core segcache (prefetch / urgent-ahead) | packages/core/segcache.js | segcache-golden | stale buffer served after seek | PLANNED |
| hub/core stall watchdog (STALL_MS, heal cooldown) | packages/core/stall-watchdog.js | stall-golden | silent stalls, truncated-copy grace | PLANNED |
| hub/core resume fallback (zero-retry path) | packages/core/resume.js | resume-golden | resume error on half-played items | BLOCKED on warm.js |
| hub/core warm-on-select (meta-open prewarm kick) | packages/core/warm.js | warm-golden | cold-engine 503 on resume, slow first frame | PLANNED |
| hub/index.js resolveWebTheme + theme packs | packages/sdk/theme-sdk.js | theme-pack-golden | geometry drift across packs (U3) | LANDED |
| hub profile progress store | packages/core/progress.js | progress-golden | continue-rail cross-profile leak | PLANNED |
| hub/core trailers / shelf pointer preview | packages/core/trailers.js | trailers-golden | trailer gate chain honesty | PLANNED |

Reasons for blocked or refused ports are written under the table, never
silently dropped.