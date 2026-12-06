import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { buttonContract } from '../../hub/web/js/components/button-contract.js';
import { scenixButton } from '../../hub/web/js/components/button.js';
import { createReactButton } from '../../hub/web/js/components/button-react.js';

const require = createRequire(resolve(process.argv[2] || '.', 'package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<main><div id="plain"></div><div id="react"></div></main>');
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, createElement } = require('react');
const { createRoot } = require('react-dom/client');
const { renderToStaticMarkup } = require('react-dom/server');
const ReactButton = createReactButton(createElement);
const plain = document.getElementById('plain');
const mounted = document.getElementById('react');
const root = createRoot(mounted);

function snapshot(node) {
  if (node.nodeType === dom.window.Node.TEXT_NODE) return node.textContent;
  return [node.localName, Object.fromEntries([...node.attributes].map(({ name, value }) => [name, value])),
    [...node.childNodes].map(snapshot)];
}

const calls = [];
const props = {
  label: 'Play <preview>', kind: 'secondary', icon: 'play', wide: true, dataset: { menuAction: 'play' },
  press: () => calls.push('press'), longPress: () => calls.push('hold'),
  focus: () => calls.push('focus'), blur: () => calls.push('blur'),
};
try {
  plain.replaceChildren(scenixButton(props));
  await act(() => root.render(createElement(ReactButton, props)));
  assert.deepEqual(snapshot(plain.firstChild), snapshot(mounted.firstChild));
  assert.match(renderToStaticMarkup(createElement(ReactButton, props)), /Play &lt;preview&gt;/);

  for (const [host, render] of [[plain, () => plain.replaceChildren(scenixButton(props))],
    [mounted, () => root.render(createElement(ReactButton, props))]]) {
    await act(render);
    await act(() => {
      const button = host.firstChild;
      button.focus();
      button.click();
      assert.equal(button.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })), false);
      button.blur();
    });
  }
  assert.deepEqual(calls, ['focus', 'press', 'hold', 'blur', 'focus', 'press', 'hold', 'blur']);

  for (const state of ['disabled', 'loading']) {
    const options = { ...props, state };
    plain.replaceChildren(scenixButton(options));
    await act(() => root.render(createElement(ReactButton, options)));
    assert.deepEqual(snapshot(plain.firstChild), snapshot(mounted.firstChild));
    for (const host of [plain, mounted]) {
      assert.equal(host.firstChild.disabled, true);
      assert.equal(host.firstChild.getAttribute('aria-busy'), state === 'loading' ? 'true' : null);
      host.firstChild.click();
    }
  }
  assert.equal(calls.length, 8);

  for (const icon of buttonContract.icons.filter((name) => name !== 'none')) {
    assert.ok(scenixButton({ label: icon, icon }).querySelector('svg')?.firstChild, `missing glyph for ${icon}`);
  }
  console.log('Theme SDK HTML and React Button match markup, glyphs, accessibility, press, hold, focus and loading');
} finally {
  await act(() => root.unmount());
  dom.window.close();
}
