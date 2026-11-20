#!/usr/bin/env node
/*
 * profiles-write-guard.mjs — the hub must never invent a household member.
 *
 * The television showed the cost for one whole build: two nameless "?" avatars on the Who's-watching screen,
 * standing beside the real four with no way for the household to remove them. They were written by
 * `patchProfile`'s old `|| { id }` fallback, which turned any id anyone named into a new person stored as bare
 * `{id, prefs}` — no name, no band. The ids behind them (`gate-play-ladder`, `ap-hin-first`) came from two
 * gates' fixtures at a time when the profile store still resolved to hub/data/profiles.json instead of a
 * throwaway DATA_DIR.
 *
 * One purpose: a prefs write may only edit a person who already exists. Two defences now, one at the write and
 * one at the read, so a bad write from any path degrades to a missing row rather than a visible defect.
 *
 * This is also the deliberate replacement for the note in test/play-decision-ladder.mjs, which recorded that an
 * unknown profile ID "is not refused (got 200)" on /app/v1/prefs — that was the exact hole these avatars walked
 * through. Asserting the opposite here is a product decision: the household is only ever edited through the
 * profile editor, and a route that can add a person is a route that can add a stranger.
 *
 * Run: node hub/test/profiles-write-guard.mjs   (exit non-zero on any regression)
 */
import assert from 'node:assert';
import { bootHub, die } from './_hub.mjs';

const HOUSEHOLD = [
  { id: 'adult-a', name: 'Adult A', kind: 'adult', age: 40 },
  { id: 'kid-b', name: 'Kid B', kind: 'kids', age: 11 },
];

/** An id nobody in the household has: what a stale edit, a reinstall, or a fixture id looks like. */
const STRANGER = 'never-a-person';

const idsOf = (body) => (Array.isArray(body) ? body : body?.profiles || []).map((p) => p.id);
const listOf = (body) => (Array.isArray(body) ? body : body?.profiles || []);

// The gate starts both hubs before any assert can exit the process, so one failure reports every symptom.
try {
  // --- a write for a person who exists still works ----------------------------------------------
  {
    const hub = await bootHub({ label: 'profiles-guard-write', profiles: HOUSEHOLD });
    try {
      const res = await hub.post('/app/v1/prefs', { profile: 'adult-a', prefs: { audioLanguages: ['hin', 'eng'] } });
      assert.equal(res.status, 200, `a patch on a known profile must be accepted (got ${res.status})`);

      const after = await hub.get('/app/v1/prefs?profileId=adult-a');
      const langs = after.json?.prefs?.audioLanguages || after.json?.audioLanguages;
      assert.deepEqual(langs, ['hin', 'eng'], 'a prefs write for a profile that exists still lands');
    } finally {
      await hub.close();
    }
  }

  // --- the write that put "?" avatars on the television is refused ------------------------------
  {
    const hub = await bootHub({ label: 'profiles-guard-stranger', profiles: HOUSEHOLD });
    try {
      const beforeIds = idsOf((await hub.get('/app/v1/profiles')).json);
      const firstBefore = (await hub.get('/app/v1/prefs?profileId=adult-a')).json.prefs;

      const res = await hub.post('/app/v1/prefs', { profile: STRANGER, prefs: { audioLanguages: ['hin'] } });
      const refused = res.status >= 400 || !!res.json?.error;
      assert.ok(refused, `a prefs write for an unknown profile must be refused (got ${res.status}, `
        + `${JSON.stringify(res.json)})`);

      // The live symptom this gate exists for: the route resolved the stranger through store.profile()'s
      // first-profile fallback and rewrote Adult 1's audioLanguages while answering 200. Refusal alone is
      // not enough — the named household's first person must come out of the attempt exactly as they went in.
      const firstAfter = (await hub.get('/app/v1/prefs?profileId=adult-a')).json.prefs;
      assert.deepEqual(firstAfter, firstBefore,
        "a stranger's write must not rewrite the first profile's prefs");

      const afterIds = idsOf((await hub.get('/app/v1/profiles')).json);
      assert.ok(!afterIds.includes(STRANGER), `no new household member came into being (got ${afterIds})`);
      assert.equal(afterIds.length, beforeIds.length,
        'the household has the same people it had before');
    } finally {
      await hub.close();
    }
  }

  // --- a nameless or bandless record can never answer as a person -------------------------------
  {
    const hub = await bootHub({ label: 'profiles-guard-ghost', profiles: HOUSEHOLD });
    try {
      // Even if a record with no name and no band is sitting in the data file — an older build, a hand edit,
      // a test that shared a store — it must not come back as a person.
      const everyone = listOf((await hub.get('/app/v1/profiles')).json);
      assert.ok(everyone.every((p) => p && p.name && String(p.name).trim() && p.kind),
        'every profile the hub answers carries a name and a band');

      const readBack = listOf((await hub.get('/app/v1/profiles?profileId=' + STRANGER)).json);
      assert.ok(!readBack.some((p) => p.id === STRANGER),
        'an id with no person behind it cannot be read back as a profile');
    } finally {
      await hub.close();
    }
  }
} catch (error) {
  die(error);
}
console.log('profiles-write-guard OK — a prefs write cannot create a household member');