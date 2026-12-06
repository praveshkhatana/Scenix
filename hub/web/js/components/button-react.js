import { iconMarkup } from '../icons.js';
import { buttonPresentation } from './button.js';

/** Bind the Theme SDK button to a React host without adding React to the Hub. */
export function createReactButton(createElement) {
  if (typeof createElement !== 'function') throw new TypeError('Pass React.createElement');
  return function ScenixButton(options = {}) {
    const button = buttonPresentation(options);
    const data = Object.fromEntries(Object.entries(button.dataset).map(([key, value]) => [
      'data-' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase()), String(value),
    ]));
    // The markup comes from the same code-owned glyph table that the DOM renderer uses.
    const leading = button.glyph === 'none' ? null : createElement('svg', {
      viewBox: '0 0 24 24', 'aria-hidden': 'true',
      className: button.glyph === 'play' ? 'ico solid' : 'ico',
      dangerouslySetInnerHTML: { __html: iconMarkup(button.glyph) },
    });
    const contents = options.content ?? options.children;
    return createElement('button', {
      ...data, type: 'button', className: button.className, disabled: button.disabled,
      'aria-busy': button.busy ? 'true' : undefined, 'aria-label': button.label,
      onClick: button.press, onContextMenu: button.contextMenu, onFocus: button.focus, onBlur: button.blur,
    }, ...(contents == null ? [leading, createElement('span', null, button.label)] : [contents]));
  };
}
