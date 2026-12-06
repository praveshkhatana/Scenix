import { el } from '/ui/js/dom.js';
import { themeTemplates } from '/ui/js/components/screen-contract.js';

export function themeScreen(name, className, dataset = {}) {
  const template = themeTemplates[name];
  if (!template) throw new Error('Unknown Theme SDK screen ' + name);
  return el('section', {
    class: className,
    'aria-label': name[0].toUpperCase() + name.slice(1),
    dataset: { ...dataset, template: template.id, templateVersion: template.version },
  });
}

export function themeSlot(root, slot, node) {
  const name = root.dataset.template.slice('template.'.length);
  if (!themeTemplates[name]?.slots.includes(slot)) throw new Error('Unknown slot ' + slot + ' in ' + name);
  node.dataset.slot = slot;
  return node;
}

function canonical(options, input, fallback) {
  const value = typeof input === 'string' ? input.trim().toLowerCase() : '';
  return Object.keys(options).find(key => (options[key].aliases || options[key]).includes(value)) || fallback;
}

export function homeLayout(pack = {}) {
  const presentation = themeTemplates.home.presentation;
  const family = canonical(presentation.families, pack.homeLayout, 'legacy');
  const defaults = presentation.families[family];
  function resolve(name, input, fallback) {
    return input == null ? defaults[name] : canonical(presentation[name], input, fallback);
  }
  return {
    layout: family,
    hero: resolve('hero', pack.homeHero, 'shared-slider'),
    rails: resolve('rails', pack.homeRails, 'stacked'),
    navigation: resolve('navigation', pack.homeNavigation, 'pack'),
  };
}

export function detailLayout(pack = {}) {
  const home = homeLayout(pack);
  const rules = themeTemplates.detail.presentation;
  const kids = home.layout === rules.splitFamily;
  const variant = home.hero === rules.consoleHero && !kids ? 'console'
    : (kids || pack.detail === 'split') ? 'split' : 'backdrop';
  return { variant, kids, glass: home.hero === rules.glassHero };
}
