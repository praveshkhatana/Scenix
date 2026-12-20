/*
 * hub/test/hub-failure.mjs - pins every sentence the failure-wording owner may emit, so no screen can
 * silently grow a paraphrase of "the hub failed" and so the honest timeout clause cannot be edited away.
 * Run: node hub/test/hub-failure.mjs
 */
import assert from 'node:assert/strict';
import { timeoutSentence, unreachableSentence, hubFailureSentence } from '../web/js/hub-failure.js';

// The in-flight timeout names the wait and then refuses to blame the hub twice. Exact strings: this module
// exists because two different sentences lived inline before and neither told which fact happened.
assert.equal(timeoutSentence(8000),
  'No answer from the hub after 8s - the request was still in flight when we stopped waiting; '
  + 'on a slow link that is the link, not the hub.');
assert.equal(timeoutSentence(30000),
  'No answer from the hub after 30s - the request was still in flight when we stopped waiting; '
  + 'on a slow link that is the link, not the hub.');
assert.equal(timeoutSentence(5000),
  'No answer from the hub after 5s - the request was still in flight when we stopped waiting; '
  + 'on a slow link that is the link, not the hub.');

// Unreachable keeps the address: the socket never opened, so the base belongs in the sentence.
assert.equal(unreachableSentence('http://box:8788'), 'Cannot reach the hub at http://box:8788');

// The composer defers to waitedMs when our own abort timer fired, passes any self-speaking message through,
// and degrades raw values to strings instead of throwing while reporting on failures.
assert.equal(hubFailureSentence({ waitedMs: 6000 }), timeoutSentence(6000));
assert.equal(hubFailureSentence({ status: 0, message: 'Cannot reach the hub at http://z' }),
  'Cannot reach the hub at http://z');
assert.equal(hubFailureSentence(new Error('boom')), 'boom');
assert.equal(hubFailureSentence({ message: '' }), '[object Object]');
assert.equal(hubFailureSentence(null), 'null');
assert.equal(hubFailureSentence('plain trouble'), 'plain trouble');

console.log('hub-failure: all characterization cases pass');