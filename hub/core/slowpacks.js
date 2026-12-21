/* One owner for "which screens were slow, lately": the home pack already measures a total time per build
   and names every shelf leg over SLOW_ROW_LOG_MS, but until now that attribution existed only as a log
   line. An operator watching a degraded evening has no way to ask the running hub which shelves cost them
   the skeletons without tailing a file they may not have open. This module keeps the last handful of those
   measurements in memory so /healthz can answer the question from the outside, newest first.

   Bounded on purpose: the screen that builds slowly is exactly when memory matters least scarce, but a
   hub runs for weeks and only the recent evenings are actionable. Cloned out on read so a consumer cannot
   mutate the ledger through the summary it was handed. */
'use strict';

const KEEP = 8;
const ROW_CAP = 12;
const recent = [];

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/** Record one slow home build. Called from the same place that writes the HOME PACK log line, so the
    ledger and the log can never disagree about what happened. */
function noteScreen(totalMs, rows) {
  const entry = {
    at: Date.now(),
    totalMs: num(totalMs),
    rows: (Array.isArray(rows) ? rows : [])
      .map((r) => ({ id: String((r && r.id) || ''), ms: num(r && r.ms) }))
      .filter((r) => r.id && r.ms !== null)
      .slice(0, ROW_CAP),
  };
  recent.unshift(entry);
  while (recent.length > KEEP) recent.pop();
  return entry;
}

/** Newest-first copy of the ledger, plus how many screens it holds. Safe on a hub that never saw a slow
    build: an empty list is the honest answer, not a missing field. */
function summary() {
  return { kept: recent.length, recent: recent.map((e) => ({ ...e, rows: e.rows.map((r) => ({ ...r })) })) };
}

/** Test seam only: forget the ledger between assertions. */
function reset() { recent.length = 0; }

module.exports = { noteScreen, summary, reset, KEEP, ROW_CAP };
