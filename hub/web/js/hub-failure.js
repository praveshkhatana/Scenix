/**
 * js/hub-failure.js — the one owner of what a failed hub call SAYS, in one place.
 *
 * Why this exists: two sentences lived inline in api.js and one more was composed around them in app.js,
 * and none of them told the truth about which kind of failure happened. An aborted fetch means the request
 * was still in flight when our own timer fired - on a starving link that is the LINK being slow, while the
 * old wording ("The hub did not answer within Ns", wrapped again by "The hub ... is not answering.") blamed
 * a silent hub twice over. A refused connection is a different fact and already said so plainly.
 *
 * Zero dependencies and pure on purpose: hub.test imports this module directly to pin every sentence, which
 * the browser-only api.js cannot offer (it reads window/localStorage at import). api.request and the boot
 * splash both defer here, so no screen can grow a third paraphrase of the same failure.
 */

/** The in-flight timeout sentence: names the wait, then names the ambiguity honestly instead of blaming. */
export function timeoutSentence(ms) {
  return `No answer from the hub after ${Math.round(Number(ms) / 1000)}s - the request was still in flight `
    + 'when we stopped waiting; on a slow link that is the link, not the hub.';
}

/** The unreachable sentence: the socket never opened, so the base address belongs in the blame. */
export function unreachableSentence(base) {
  return `Cannot reach the hub at ${base}`;
}

/**
 * One sentence for any failure a screen may show. An ApiError carrying waitedMs came from our own abort
 * timer (request still pending); anything else passes its own message through unchanged, because an HTTP
 * refusal or a hub-supplied error already speaks for itself. Raw values degrade to their string form rather
 * than throwing: a failure-reporting helper must survive the failures it reports on.
 */
export function hubFailureSentence(e) {
  if (e && Number.isFinite(e.waitedMs)) return timeoutSentence(e.waitedMs);
  if (e && e.message) return String(e.message);
  return String(e);
}