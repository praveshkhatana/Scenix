/**
 * js/screens/manage.js — the household, one row at a time.
 *
 * This is its own screen, reached from the card at the end of the profile row — not a modal sitting on top of
 * the picker, and not a section of Settings. The reason is the list itself: to change someone you have to see
 * all of them at once, and on the gate the cards are 280 px faces whose whole job is to be chosen. A list is the
 * shape that carries a name, what kind of profile it is, whether a PIN is on it, and a way into that person's
 * settings without entering them.
 *
 * Opening a person does not stop at their padlock — looking is free. What needs the number is moving it, and the
 * hub's rule is that the PIN on a profile has to be produced before its PIN, its mode, its age, its rules and its
 * languages move. So the pad asks at the moment a protected control is actually touched, which is the same rule
 * Settings follows (both go through js/profileedit.js), and the sheet repaints from whatever the hub answered, so
 * it can never show a change that did not happen.
 *
 * Nothing here knows this household: the ages offered, the languages named, and whether a new profile starts
 * behind a PIN all come from `/app/v1/settings`, and the people come from `/app/v1/profiles`.
 */

import { el, clear } from '/ui/js/dom.js';
import { pageBack } from '/ui/js/components/page-back.js';
import * as focus from '/ui/js/focus.js';
import { icon } from '/ui/js/icons.js';
import { initials } from '/ui/js/format.js';
import { session, isKids, isLocked } from '/ui/js/state.js';
import { api } from '/ui/js/api.js';
import { paintAvatar } from '/ui/js/avatars.js';
import { openAvatarPicker } from '/ui/js/avatarmodal.js';
import { profileBadges, profileDefaults, profileEditor, profileNote, refreshProfiles } from '/ui/js/profileedit.js';
import { makeRows } from '/ui/js/rows.js';
import { ensureSettingsAdmin } from '/ui/js/adminlock.js';

export function screen(ctx) {
  const wrap = el('div', { class: 'screen pmanage' });
  const rows = makeRows(ctx);
  // The hub's vocabulary, asked for once and cached for as long as this screen is open. An empty hub answer
  // simply means fewer controls, never a wrong default invented here.
  let hub = { ageOptions: [], lock: null };
  const people = el('div', { class: 'prows' });

  const head = el('div', { class: 'page-head' },
    pageBack(ctx),
    el('h1', { text: 'Manage profiles' }),
    el('p', {
      class: 'sub',
      text: 'Faces, names, what each person may watch, and the PIN on each one. Moving a locked profile’s own settings needs the number already on it.',
    }),
    // Said out loud rather than left to be found: on a hub where the children's profiles are the unlocked ones,
    // the open door is the reason a household comes here, and a parent should not have to hunt for the fact that
    // a lock is even available. Rewritten with the rows, because the answer changes the moment a PIN is set.
    el('p', { class: 'sub', dataset: { hublock: '1' } }));

  /* ----------------------------------------------------------------------- rows */

  /** One person: their face, who they are, and the way into their settings. */
  function row(p, i) {
    const face = el('div', { class: 'a' }, el('span', { class: 'ini', text: initials(p.name) }));
    paintAvatar(face, p, i);
    if (isLocked(p)) face.appendChild(el('span', { class: 'lock' }, icon('lock')));

    const pills = el('div', { class: 'pills' });
    for (const b of profileBadges(p)) pills.appendChild(el('span', { class: 'pc', text: b }));
    const active = session.profile && String(session.profile.id) === String(p.id);
    if (active) pills.appendChild(el('span', { class: 'pc on', text: 'In use now' }));

    const node = el('button', {
      class: 'mrow', type: 'button',
      'aria-label': `${p.name} — ${profileNote(p, active && session.profile.id)}`,
      // `ctl` is the handle return memory reads: back here lands on this person's row, not a counted place.
      dataset: { profile: String(p.id), ctl: `person:${String(p.id)}` },
      style: `--i: ${i}`,
    }, face,
    el('div', { class: 'mbody' },
      el('div', { class: 'mnm', text: p.name }),
      el('div', { class: 'mmeta', text: profileNote(p, active && session.profile.id) }),
      pills),
    // The same glyph the gate's Edit pill uses, so "this opens their settings" is one language across the two
    // screens rather than a second arrow the viewer has to learn.
    el('span', { class: 'mgo' }, icon('sliders')));
    node.__profile = p;
    node.__index = i;
    /* The row is one plate holding a face, a name and the way out. A long profile name then competes with
       the face and the arrow for the same width: the face and the arrow keep their size, the name yields
       first, and the row is allowed to shrink so nothing spills past the plate. */
    node.style.minWidth = '0';
    face.style.flex = '0 0 auto';
    const body = node.querySelector('.mbody');
    if (body) { body.style.flex = '1 1 auto'; body.style.minWidth = '0'; }
    const name = node.querySelector('.mnm');
    if (name) { name.style.overflow = 'hidden'; name.style.textOverflow = 'ellipsis'; name.style.whiteSpace = 'nowrap'; }
    const badges = node.querySelector('.pills');
    if (badges) badges.style.flexWrap = 'wrap';
    const go = node.querySelector('.mgo');
    if (go) go.style.flex = '0 0 auto';
    node.onclick = () => openPerson(p, node);
    focus.focusable(node);
    return node;
  }

  function paintRows() {
    clear(people);
    session.profiles.forEach((p, i) => people.appendChild(row(p, i)));
    const add = el('button', { class: 'mrow madd', type: 'button', 'aria-label': 'Add profile' },
      el('div', { class: 'a' }, icon('plus')),
      el('div', { class: 'mbody' },
        el('div', { class: 'mnm', text: 'Add profile' }),
        el('div', { class: 'mmeta', text: 'Make someone new, and give them a face.' })),
      el('span', { class: 'mgo' }, icon('plus')));
    add.onclick = () => ctx.navigate('add');
    focus.focusable(add);
    people.appendChild(add);

    /* Which of the hub's adult rules are actually armed, in the household's own words. The hub decides that on
       every request — a screen cannot know whether some other box has just set a number — so this sentence is a
       reading of the list the hub gave, refreshed with the rows. */
    const line = head.querySelector('[data-hublock]');
    if (line) {
      const withPins = session.profiles.filter((p) => p.pinSet);
      line.textContent = withPins.length
        ? 'The hub holds these numbers, so an Adult profile, a removal, a raised age and the adult switch all ask for one of them first.'
        : 'No PIN is set on any profile here: at this TV anyone can make an Adult profile, remove one, or raise a child’s age. Setting a PIN on a profile is what makes the hub ask.';
    }
  }

  /* ------------------------------------------------------------------ one person */

  function openPerson(p, card) {
    if (!p) return;
    const box = el('div', { class: 'mbox psheet' });
    // build 95: removing a person repaints from a list that no longer contains them — the guard stops the
    // sheet flashing the dead profile one last time before closeModals takes it away.
    const editor = profileEditor(ctx, p, {
      afterWrite: () => {
        if (session.profiles.some((x) => String(x.id) === String(p.id))) { repaint(); paintRows(); }
      },
    });

    ctx.mountModal(box, () => {
      // A removal detaches the row (and sometimes its card); land on whatever is actually in the page —
      // the Add-profile row is the honest place when nothing of this person remains.
      const live = people.querySelector(`.mrow[data-profile="${cssAttr(p.id)}"]`)
        || (card && card.isConnected ? card : people.querySelector('.madd'));
      if (live) focus.setFocus(live, { scroll: false });
    });
    paint();

    /** Draw the sheet from what the hub currently says about this person. */
    function paint() {
      clear(box);
      const face = el('div', { class: 'a' }, el('span', { class: 'ini', text: initials(p.name) }));
      paintAvatar(face, p, session.profiles.indexOf(p));
      box.appendChild(el('div', { class: 'psheet-who' }, face,
        el('div', { class: 'psheet-id' },
          el('h2', { text: p.name }),
          el('p', { text: profileNote(p, session.profile && String(session.profile.id) === String(p.id) && p.id) }))));

      /* One ring stop per decision — the same rows Settings and Channels use. Name and face are the two things
         the hub does not gate, and they are the two things a person may change without knowing anyone's number:
         a padlock keeps a child from lifting their own ceiling, not from being found on the row. */
      const nameRow = rows.openRow(box, 'Name', 'On the card, and on the keypad that opens it.', async () => {
        const next = await ctx.enterText({
          title: 'Rename this profile',
          reason: 'The name on the card, and on the keypad that opens it.',
          initial: p.name,
          action: 'Save',
          validate: (v) => (v ? '' : 'A profile needs a name'),
        });
        if (next === null) return;
        await editor.rename(next);
        ring('name');
      }, { valueText: p.name });
      nameRow.dataset.ctl = 'name';

      const faceRow = rows.openRow(box, 'Avatar', 'A style and a seed, or a picture this hub serves — nothing is stored on the TV.', () => {
        openAvatarPicker(ctx, {
          profile: p,
          face: card ? card.querySelector('.a') : face,
          index: session.profiles.indexOf(p),
          restore: box.querySelector('[data-ctl="avatar"]'),
          // The row behind the sheet is repainted by the picker itself; the list only needs to agree afterwards.
          onClose: () => { paintRows(); ring('avatar'); },
        });
      });
      faceRow.dataset.ctl = 'avatar';

      /* One switch: the whole row is the control, no modal to unwind. If the hub says no — the number was not
         produced — repaint puts the switch back the way the hub has it. */
      const kidsRow = rows.toggle(box, 'Kids profile',
        'Held to the ratings the hub knows and to the ages on its own certificates. Making this person an adult is an adult’s act: the number on this profile, or an adult’s, opens it.',
        isKids(p), async (on) => {
          const ok = await editor.setKind(on ? 'kids' : 'adult');
          if (!ok) repaint();
        });
      kidsRow.dataset.ctl = 'kids';

      if (hub.ageOptions.length && isKids(p)) {
        const ages = hub.ageOptions.slice();
        const current = p.age === null || p.age === undefined ? '' : p.age;
        if (current !== '' && ages.indexOf(current) < 0) ages.push(current);
        /* The ceiling is a dial like every other single choice: nothing is written until OK, so walking past a
           wrong age costs nothing, and raising a child's age asks for the number before it writes. */
        const ageRow = rows.pickRow(box, 'Age',
          'The number on the profile decides which certificates this person is offered. No age is the strictest answer, and the hub asks for a PIN before a child’s age is raised.',
          [''].concat(ages), current,
          (a) => (a === '' ? 'No age' : String(a)),
          async (a) => {
            await editor.setAge(a === '' ? null : Number(a));
            ring('age');
          });
        ageRow.dataset.ctl = 'age';
      }

      const locked = isLocked(p);
      /* On a child's profile the absence of a number is not a neutral fact, so it is not written as one. This is
         the row a parent is looking at when they ask why the ceiling moved, so setting and removing a PIN live
         in one sheet behind the row, with Cancel standing for "leave it alone". */
      const pinRow = rows.actionRow(box, 'PIN', locked
        ? 'This profile opens on its number, and only that number moves its settings.'
        : isKids(p)
          ? 'No number on this child’s profile. Anyone at this TV opens it, and an adult’s number is what moves its age, its filters and its Kids switch.'
          : 'No number on this profile: anyone who reaches this TV can open it.', {
        valueText: locked ? 'Set' : 'Not set',
        actions: () => locked
          ? [{ label: 'Change the PIN', run: async () => { await editor.setPin(); ring('pin'); } },
             { label: 'Remove the PIN', run: async () => { await editor.clearPin(); ring('pin'); } }]
          : [{ label: 'Set a PIN', run: async () => { await editor.setPin(); ring('pin'); } }],
      });
      pinRow.dataset.ctl = 'pin';

      /* One verb, but a destructive one, so it stays a row whose OK runs the hub's own confirmation — and if
         the person who was watching is the one removed, the household is back at its door. */
      rows.openRow(box, 'Remove profile', locked
        ? 'Their list, their progress and their PIN go with the profile, and the PIN has to be produced to remove it.'
        : 'Their list, their progress and their PIN go with the profile. On a hub where somebody has a PIN, removing one without a number of its own asks for an adult’s.',
      async () => {
        const out = await editor.remove();
        if (!out) return;
        ctx.closeModals();
        if (out.wasActive) {
          // The person who was watching has been removed, so the household is back at its door.
          ctx.setProfile(null);
          ctx.navigate('profiles');
        }
      });

      const done = el('button', { class: 'btn white', type: 'button', text: 'Done' });
      done.dataset.ctl = 'done';
      done.onclick = () => ctx.closeModals();
      focus.focusable(done);
      box.appendChild(el('div', { class: 'psheet-foot' }, done));
    }

    /** Hand the ring back to a named control after a dial, sheet or keypad closes over this one. */
    function ring(ctl) {
      const n = box.querySelector(`[data-ctl="${cssAttr(ctl)}"]`);
      if (n) focus.setFocus(n, { scroll: false });
    }

    /** Repaint and hand the ring back to the control the viewer was standing on. */
    function repaint() {
      const was = focus.getFocus();
      const ctl = was && was.dataset ? was.dataset.ctl : '';
      paint();
      const next = ctl ? box.querySelector(`[data-ctl="${cssAttr(ctl)}"]`) : null;
      if (next) focus.setFocus(next, { scroll: false });
    }

    focus.focusDefault(box.querySelector('[data-ctl]'));
  }

  function cssAttr(s) {
    return (window.CSS && CSS.escape) ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&');
  }

  /* ---------------------------------------------------------------------- wiring */

  async function loadHub() {
    try {
      const s = await api.settings();
      const settings = (s && s.settings) || {};
      hub = { ageOptions: profileDefaults(settings).ageOptions, lock: settings.lock || null };
    } catch (e) {
      hub = { ageOptions: [], lock: null };
    }
  }

  wrap.appendChild(head);
  wrap.appendChild(people);
  paintRows();

  /* A person added or removed on another screen — or on another TV — would otherwise stay invisible here until
     the next visit, because the session list is fetched once at boot. The repaint replaces every row though:
     whatever held the ring — including the one the shell just put back from return memory — has to be handed to
     the row that took its place, or a returning viewer finds a page with no ring at all. */
  (async () => {
    await loadHub();
    if (!wrap.isConnected || (ctx.route() && ctx.route().name !== 'manage')) return;
    // Direct Manage Profiles is administration too. Asking here gives an owner a clear way through
    // the Settings lock instead of letting every row fail only after they have edited it.
    if (!await ensureSettingsAdmin(ctx, hub.lock, 'Enter the household Settings PIN to manage profiles')) {
      // build 95: Back while a sheet sits over this screen would close the SHEET and leave the ungated
      // screen standing; drop any modal first so Back leaves the screen for real.
      ctx.closeModals();
      if (wrap.isConnected && ctx.route() && ctx.route().name === 'manage') ctx.back();
      return;
    }
    await refreshProfiles();
    const held = people.querySelector('.mrow.foc');
    const pid = held && held.dataset.profile;
    paintRows();
    if (pid) {
      const again = people.querySelector(`.mrow[data-profile="${cssAttr(pid)}"]`);
      if (again) focus.setFocus(again, { scroll: false });
    }
  })();

  wrap.__defaultFocus = () => (session.profile && session.profile.id
    ? people.querySelector(`.mrow[data-profile="${cssAttr(session.profile.id)}"]`)
    : null) || people.querySelector('.mrow');
  return wrap;
}
