import { el } from '/ui/js/dom.js';
import { icon } from '/ui/js/icons.js';
import { focusable } from '/ui/js/focus.js';

export function settingsValue(text) {
  return el('span', { class: 'lv', text: String(text == null ? '—' : text) });
}

export function settingsRow({ label, note, valueText = null, interactive = true,
  chevron = interactive, role, checked }) {
  const control = role === 'switch' ? 'toggle' : chevron ? 'chevron' : 'none';
  const row = el(interactive ? 'button' : 'div', {
    class: interactive ? 'li act' : 'li', type: interactive ? 'button' : null,
    role, 'aria-checked': role === 'switch' ? String(!!checked) : null,
    dataset: { component: 'molecule.settings-row', control, nav: 'h' },
  }, el('div', { class: 'ltext' },
    el('span', { class: 'lname', text: label }),
    note ? el('span', { class: 'note', text: note }) : null));
  row.__lv = valueText === null ? null : settingsValue(valueText);
  if (row.__lv) row.appendChild(row.__lv);
  if (chevron) row.appendChild(el('span', { class: 'chev', 'aria-hidden': 'true' }, icon('chevRight')));
  if (interactive) focusable(row);
  return row;
}
