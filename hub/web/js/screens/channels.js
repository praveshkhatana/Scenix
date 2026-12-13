/**
 * js/screens/channels.js — the viewer's Live TV lineup.
 *
 * The playlist is a published list of hundreds of feeds. A household does not want all of them: it
 * wants the dozen it actually watches, in its own order, and it wants to be able to take a dead or
 * unwanted group out without editing a file on the box. This screen is that control.
 *
 * Three decisions live here and nowhere else:
 *   · a group is on or off (SD, News, Music …);
 *   · a channel is on or off inside a group it has not switched off;
 *   · the order the remote zaps through is this list's order.
 *
 * The Hub publishes only the channels this profile may manage. Each change belongs to that profile.
 */

import { el, clear, toast } from '/ui/js/dom.js';
import { pageBack } from '/ui/js/components/page-back.js';
import * as focus from '/ui/js/focus.js';
import { api } from '/ui/js/api.js';
import { makeRows } from '/ui/js/rows.js';
import { session } from '/ui/js/state.js';

const PAGE = 60;

export function screen(ctx) {
  const root = el('div', { class: 'screen channel-manager' });
  const head = el('div', { class: 'page-head' },
    pageBack(ctx),
    el('h1', { text: 'Live TV' }),
    el('p', { class: 'sub', text: 'Choose which channels appear for this profile and the order the remote walks through them.' }));
  root.appendChild(head);

  const bar = el('div', { class: 'chbar' });
  const list = el('div', { class: 'chlist', 'data-nav': 'v' });
  const foot = el('div', { class: 'chfoot' });
  root.appendChild(bar);
  root.appendChild(list);
  root.appendChild(foot);

  let channels = [];
  let groups = [];
  let hidden = new Set();
  let groupsHidden = new Set();
  let order = [];
  let only = [];
  let activeGroup = '';
  let shown = PAGE;
  let busy = false;
  const rows = makeRows(ctx);
  const profileId = session.profile?.id;

  function ordered() {
    const rank = new Map(order.map((id, i) => [id, i]));
    return channels.slice().sort((a, b) => {
      const ar = rank.has(a.identity) ? rank.get(a.identity) : Number.MAX_SAFE_INTEGER;
      const br = rank.has(b.identity) ? rank.get(b.identity) : Number.MAX_SAFE_INTEGER;
      return ar - br || String(a.name).localeCompare(String(b.name));
    });
  }

  function visible() {
    let list = ordered();
    if (activeGroup) list = list.filter((c) => (c.groups || []).includes(activeGroup));
    return list;
  }

  function liveSnapshot() {
    return {
      hidden: [...hidden],
      groupsHidden: [...groupsHidden],
      order: order.slice(),
      only: only.slice(),
    };
  }

  /** Apply only a Hub-confirmed lineup. No action mutates these values before its write succeeds. */
  function applyLive(reply, includePublished = false) {
    const live = reply.lineup || reply.prefs?.live || {};
    hidden = new Set(Array.isArray(live.hidden) ? live.hidden : []);
    groupsHidden = new Set(Array.isArray(live.groupsHidden) ? live.groupsHidden : []);
    order = Array.isArray(live.order) ? live.order.slice() : [];
    only = Array.isArray(live.only) ? live.only.slice() : [];
    if (includePublished) {
      const available = reply.editable || reply.channels;
      if (Array.isArray(available)) {
        channels = available.map((channel) => ({ ...channel }));
      }
      if (Array.isArray(reply.groups)) groups = reply.groups.slice();
    }
    if (activeGroup && !groups.includes(activeGroup)) activeGroup = '';
    syncEnabled();
  }

  /**
   * Re-read after a refused write so a concurrent change on another screen is reflected here.
   */
  async function restoreAuthoritative() {
    try {
      const current = await api.liveChannels(profileId, true);
      if (root.isConnected) applyLive(current, true);
    } catch (e) { /* Keep the last confirmed lineup; the write error was already explained. */ }
  }

  /** Persist a proposed lineup, then replace local state with the Hub's acknowledgement. */
  async function saveLive(next, note) {
    if (busy || !profileId) return false;
    busy = true;
    let saved = false;
    try {
      const out = await api.savePrefs(profileId, { live: next });
      if (out?.prefs?.live) {
        applyLive(out);
        saved = true;
        if (note) toast(note);
      } else {
        toast('That change was not saved');
      }
    } catch (e) {
      toast('The hub would not save that');
    }
    if (!saved) await restoreAuthoritative();
    busy = false;
    return saved;
  }

  /* The controls are rows in the voice the rest of the app uses — one ring stop per row. The filter is
     a dial (the whole playlist, or one group at a time), and the group switches are a checklist that
     saves at once: walking past a wrong group costs nothing until OK. After every commit the ring goes
     back to the row you were on, because a closed dialog on a TV must not leave the screen dark. */
  function ringOnRow(i) {
    const r = [...list.querySelectorAll('.li')];
    if (!r.length) return;
    focus.focusDefault(r[Math.max(0, Math.min(i, r.length - 1))]);
  }

  /** Re-find a channel after a Hub refresh replaced the published row objects. */
  function ringOnChannel(identity) {
    ringOnRow(visible().findIndex((channel) => String(channel.identity) === String(identity)));
  }

  function paintBar() {
    clear(bar);
    if (!channels.length) return;
    const browseRow = rows.pickRow(bar, 'Browse', 'the whole playlist, or one group at a time',
      ['', ...groups], activeGroup, (g) => (g === '' ? 'All groups' : g),
      (g) => { activeGroup = g; paintList(); focus.focusDefault(browseRow); });
    browseRow.dataset.ctl = 'browse';
    if (groups.length) {
      const shownGroups = groups.filter((g) => !groupsHidden.has(g));
      const switchRow = rows.multiRow(bar, 'Group switches', 'take a whole group out of the zapping order at once',
        groups, shownGroups, (g) => g, async (chosen) => {
          const next = liveSnapshot();
          next.groupsHidden = groups.filter((g) => !chosen.includes(g));
          await saveLive(next, 'Group switches saved');
          if (!root.isConnected) return;
          paint();
          focus.focusDefault(bar.querySelector('[data-ctl="gswitches"]'));
        });
      switchRow.dataset.ctl = 'gswitches';
    }
  }

  function syncEnabled() {
    for (const c of channels) {
      c.enabled = !hidden.has(c.identity) && !(c.groups || []).some((g) => groupsHidden.has(g));
      if (only.length && !only.includes(c.identity)) c.enabled = false;
    }
  }

  async function move(c, delta) {
    const seq = ordered().map((x) => x.identity);
    const at = seq.indexOf(c.identity);
    const to = at + delta;
    if (at < 0 || to < 0 || to >= seq.length) return false;
    seq.splice(at, 1);
    seq.splice(to, 0, c.identity);
    const next = liveSnapshot();
    next.order = seq;
    return saveLive(next, `${c.name} moved`);
  }

  function paintList() {
    clear(list);
    const all = visible();
    const slice = all.slice(0, shown);
    for (const c of slice) {
      const on = c.enabled !== false;
      const note = [c.number ? `#${c.number}` : '', (c.groups || []).slice(0, 2).join(' · ') || c.group || '']
        .filter(Boolean).join(' · ');
      // The whole row is one control; OK asks what to do with it — hide it, or move it in the zapping
      // order. The old corner switch and the two round steppers were three ring stops for one decision.
      const b = rows.actionRow(list, c.name, note, {
        valueText: on ? 'Shown' : 'Hidden',
        actions: () => {
          const live = c.enabled !== false;
          const backToRow = () => ringOnChannel(c.identity);
          return [
            ...(live ? [{ label: 'Watch', run: () => ctx.play({ identity: c.identity,
              type: 'channel', title: c.name, poster: c.logo, live: true }) }] : []),
            { label: live ? 'Hide this channel' : 'Show this channel', run: async () => {
                const next = liveSnapshot();
                if (live) next.hidden = next.hidden.concat([c.identity]);
                else {
                  if ((c.groups || []).some((group) => groupsHidden.has(group))) {
                    toast('Show the group first');
                    return;
                  }
                  next.hidden = next.hidden.filter((id) => String(id) !== String(c.identity));
                  if (next.only.length && !next.only.includes(c.identity)) next.only.push(c.identity);
                }
                await saveLive(next, `${c.name} ${live ? 'hidden' : 'shown'}`);
                if (!root.isConnected) return;
                paint();
                backToRow();
              } },
            { label: 'Move earlier', run: async () => {
                await move(c, -1);
                if (!root.isConnected) return;
                paint();
                backToRow();
              } },
            { label: 'Move later', run: async () => {
                await move(c, 1);
                if (!root.isConnected) return;
                paint();
                backToRow();
              } },
          ];
        },
      });
      b.dataset.ctl = `ch:${c.identity}`;   // a name for return memory: back here lands on this row
      if (c.logo) {
        const logo = el('span', { class: 'chlogo' },
          el('img', { src: c.logo, alt: '', loading: 'lazy', decoding: 'async' }));
        b.insertBefore(logo, b.firstChild);
        /* The artwork is dropped into a row that was built for text alone. On a phone the name then fights
           the logo for the same width: the logo keeps its size and never grows, the name yields first, and
           the row is allowed to shrink so nothing spills past the plate. */
        logo.style.flex = '0 0 auto';
        const text = b.querySelector('.ltext');
        if (text) { text.style.flex = '1 1 auto'; text.style.minWidth = '0'; }
        b.style.minWidth = '0';
      }
    }
    clear(foot);
    const hiddenCount = channels.filter((c) => c.enabled === false).length;
    foot.appendChild(el('span', { class: 'note',
      text: `${all.length} channel${all.length === 1 ? '' : 's'} here · ${hiddenCount} hidden · ${channels.length} in the playlist` }));
    if (all.length > shown) {
      const more = el('button', { class: 'btn ghost', type: 'button', text: `Show ${Math.min(PAGE, all.length - shown)} more` });
      focus.focusable(more);
      // build 95: paintList clears and rebuilds the rows, so the button that asked for it detaches and
      // the ring's current node goes stale; land on the FIRST NEW row instead of letting the next key
      // press teleport the ring to the top of the page.
      more.onclick = () => {
        const firstNew = shown;
        shown += PAGE;
        paintList();
        const rowsNow = list.querySelectorAll('.li');
        focus.focusDefault(rowsNow[firstNew] || foot.querySelector('.btn'));
      };
      foot.appendChild(more);
    }
  }

  function paint() { paintBar(); paintList(); }

  // build 95: the loader is a named function now because a failure needs a working "Try again" right
  // here — an anonymous IIFE could print a dead end ("try again from Settings") with no control attached.
  async function load() {
    const stale = head.querySelector('.row-err');
    if (stale) stale.remove();
    try {
      if (!profileId) {
        head.appendChild(el('p', { class: 'note',
          text: 'No profile is selected, so there is no channel lineup to show.' }));
        return;
      }
      const s = await api.liveChannels(profileId, true);
      applyLive(s, true);
      if (!channels.length) {
        head.appendChild(el('p', { class: 'note',
          text: 'There are no Live TV channels available for this profile.' }));
      }
      paint();
      // The playlist arrives late, so the ring's way home can only be taken after it does: back to the
      // channel row that held it last time, or — on a first visit — to the first control.
      if (root.isConnected && !ctx.restoreRing()) {
        focus.focusDefault(bar.querySelector('.li') || list.querySelector('.li'));
      }
    } catch (e) {
      const retry = el('button', { class: 'btn ghost', type: 'button', onclick: () => load() }, 'Try again');
      focus.focusable(retry);
      head.appendChild(el('div', { class: 'row-err' },
        el('span', { text: 'The hub did not answer about this channel lineup.' }), retry));
    }
  }
  load();

  root.__defaultFocus = () => bar.querySelector('.li') || list.querySelector('.li');
  root.__dispose = () => {};
  return root;
}
