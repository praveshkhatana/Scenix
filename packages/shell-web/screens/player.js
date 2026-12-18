/* ==========================================================================
   packages/shell-web/screens/player.js - composition only.

   The placeholder stage narrates buffering / playing / stall / heal / end
   from the core's session clock. The screen renders states; the core decides
   them. The runbook copy (status words, heal string, tally at 2 and 5) lives
   in exactly one module - core/mock-source.js - and never here (W5).
   ========================================================================== */
import { createPlayerSession } from '../../core/mock-source.js';
import { attachArt } from '../art.js';

const PHASE_WORD = {
  idle: 'Idle',
  buffering: 'Buffering',
  playing: 'Playing',
  stall: 'Stalled',
  healing: 'Healing',
  healed: 'Playing',
  ended: 'Finished',
};

function notFound(ctx, id) {
  const el = document.createElement('div');
  el.className = 'sc-empty';
  const t = document.createElement('p');
  t.className = 'sc-empty__title';
  t.textContent = 'Nothing to play';
  const n = document.createElement('p');
  n.className = 'sc-empty__note';
  n.textContent = `The mock library has no title "${id}". The player refuses to fake a stream for it.`;
  const back = document.createElement('sc-button');
  back.setAttribute('label', 'Back home');
  back.setAttribute('variant', 'line');
  back.addEventListener('sc-press', () => ctx.navigate('#/home'));
  el.append(t, n, back);
  return el;
}

export async function renderPlayer(ctx, params) {
  const id = params && params.id;
  const item = await ctx.source.getDetail(id);
  if (!item) return notFound(ctx, id);
  const streams = await ctx.source.getStreams(id);

  const root = document.createElement('div');
  root.className = 'sc-player';

  const stage = document.createElement('section');
  stage.className = 'sc-player__stage';
  stage.style.setProperty('--hue-a', String(item.posterSpec.hueA));
  stage.style.setProperty('--hue-b', String(item.posterSpec.hueB));

  /* The playback surface carries real backdrop art when the fixture has it
     (brief section 7), the mark alone in the corner chrome, and the honest
     placeholder glyph on top - the gradient stands if the fetch fails. */
  if (item.backdrop) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    attachArt(img, item.backdrop, item.backdropFallback);
    stage.append(img);
  }
  const brandEl = document.createElement('sc-brand');
  brandEl.className = 'sc-player__brand';
  stage.append(brandEl);

  const glyph = document.createElement('div');
  glyph.className = 'sc-player__glyph';
  glyph.textContent = item.title;

  const stateEl = document.createElement('div');
  stateEl.className = 'sc-player__state';
  stateEl.setAttribute('role', 'status');
  stateEl.setAttribute('aria-live', 'polite');

  const statusText = document.createElement('span');
  const tallyWrap = document.createElement('span');
  tallyWrap.className = 'sc-player__tally';
  tallyWrap.hidden = true;
  const tallyNote = document.createElement('span');
  const tallyStrong = document.createElement('b');
  tallyWrap.append(tallyNote, tallyStrong);
  stateEl.append(statusText, tallyWrap);

  const controls = document.createElement('div');
  controls.className = 'sc-player__controls';

  const select = document.createElement('select');
  select.className = 'sc-select';
  select.setAttribute('aria-label', 'Stream quality');
  for (const s of streams) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.label} - ${s.quality}`;
    select.append(opt);
  }

  const noteEl = document.createElement('span');
  noteEl.className = 'sc-player__note';
  noteEl.textContent = 'Placeholder stage - no real stream is fetched.';

  controls.append(select, noteEl);
  stage.append(glyph, stateEl);
  root.append(stage, controls);

  select.addEventListener('change', () => {
    const opt = select.options[select.selectedIndex];
    noteEl.textContent = opt ? `Switched to ${opt.textContent} - the mock session keeps playing.` : noteEl.textContent;
  });

  let tallyTimer = 0;
  const session = createPlayerSession({
    onState(s) {
      statusText.textContent = s.status || PHASE_WORD[s.state] || s.state;
      stateEl.dataset.pulse = s.pulse ? '1' : '0';
      if (s.note) noteEl.textContent = s.note;
      clearTimeout(tallyTimer);
      if (s.tallyNote) {
        tallyNote.textContent = s.tallyNote;
        tallyStrong.textContent = s.tallyStrong || '';
        tallyWrap.hidden = false;
        /* the runbook: the tally speaks, then gets out of the way */
        tallyTimer = setTimeout(() => {
          tallyWrap.hidden = true;
        }, 7000);
      } else {
        tallyWrap.hidden = true;
      }
    },
  });

  /* Chrome auto-hide: the stage owns the frame until the hand returns. Any
     pointer or key wakes the controls; 2.6s of stillness folds them away. */
  let idleTimer = 0;
  const IDLE_MS = 2600;
  const wake = () => {
    root.dataset.idle = '0';
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { root.dataset.idle = '1'; }, IDLE_MS);
  };
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'focusin']) {
    root.addEventListener(ev, wake, { passive: true });
  }
  wake();

  root.__scCleanup = () => {
    session.stop();
    clearTimeout(tallyTimer);
    clearTimeout(idleTimer);
  };
  session.start();
  return root;
}

export default renderPlayer;