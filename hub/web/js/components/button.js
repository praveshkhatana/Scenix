import { el } from '../dom.js';
import { icon } from '../icons.js';
import { buttonContract } from './button-contract.js';

const styles = { primary: 'red', secondary: '', ghost: 'ghost', danger: 'danger' };
const glyphs = { settings: 'gear', chevron: 'chevRight' };

export function buttonPresentation({ label, kind = 'primary', icon: leadingIcon = 'none', leading = leadingIcon,
  state = 'default', wide = false, dataset = {}, sizeClass = '', className,
  press, longPress, focus, blur } = {}) {
  if (!buttonContract.kinds.includes(kind) || !buttonContract.icons.includes(leading)
      || !buttonContract.states.includes(state)) throw new Error('Invalid ' + buttonContract.id + ' presentation');
  const busy = state === 'loading';
  const disabled = busy || state === 'disabled';
  return {
    label, disabled, busy, glyph: glyphs[leading] || leading,
    className: className ?? ['btn', sizeClass, styles[kind], wide && 'wide'].filter(Boolean).join(' '),
    dataset: { ...dataset, component: buttonContract.id },
    press: disabled ? undefined : press, focus, blur,
    contextMenu: disabled || typeof longPress !== 'function' ? undefined : (event) => {
      event.preventDefault();
      longPress(event);
    },
  };
}

export function scenixButton(options = {}) {
  const button = buttonPresentation(options);
  return el('button', {
    type: 'button', class: button.className, dataset: button.dataset, disabled: button.disabled,
    'aria-busy': button.busy ? 'true' : null, 'aria-label': button.label,
    onclick: button.press, oncontextmenu: button.contextMenu, onfocus: button.focus, onblur: button.blur,
  }, options.content ?? [button.glyph === 'none' ? null : icon(button.glyph, { solid: button.glyph === 'play' }),
    el('span', { text: button.label })]);
}
