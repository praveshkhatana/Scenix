/* ==========================================================================
   packages/core/registry.js - the plugin registry. SSOT rule 3: plugins
   register, they never patch. A registry entry is one factory plus the port
   names it fills; the shell asks the registry for a port and gets whatever
   was registered last for that slot. There is no monkey-patching path and
   the registry refuses to overwrite a slot silently - it reports the clash.
   ========================================================================== */

/**
 * @typedef {Object} RegistryEntry
 * @property {string} name        plugin name, unique per registry
 * @property {string} slot        the port name it fills, e.g. "source"
 * @property {Function} factory   called as factory(ctx) -> port implementation
 * @property {number} registeredAt
 */

export function createRegistry() {
  /** @type {Map<string, RegistryEntry>} */
  const slots = new Map();
  /** @type {RegistryEntry[]} */
  const entries = [];

  return {
    /**
     * Register a plugin for one or more slots. Throws when the name is taken
     * or when a second plugin claims a slot without replacing the first on
     * purpose. `slot` is a port name or a list of them - one plugin can fill
     * several ports (the mock source is source + catalog + progress + themes).
     * @param {string} name
     * @param {string|string[]} slot
     * @param {Function} factory
     * @param {{replace?: boolean}} [opts]
     */
    register(name, slot, factory, opts = {}) {
      if (typeof factory !== 'function') {
        throw new TypeError(`registry: plugin "${name}" must register a factory`);
      }
      const wanted = Array.isArray(slot) ? slot : [slot];
      if (!wanted.length) {
        throw new TypeError(`registry: plugin "${name}" must fill at least one slot`);
      }
      if (entries.some((e) => e.name === name)) {
        throw new Error(`registry: plugin "${name}" is already registered`);
      }
      for (const s of wanted) {
        const existing = slots.get(s);
        if (existing && !opts.replace) {
          throw new Error(
            `registry: slot "${s}" is already filled by "${existing.name}"; ` +
            `pass {replace: true} to take it over on purpose`,
          );
        }
      }
      const entry = { name, slot: wanted, factory, registeredAt: Date.now() };
      entries.push(entry);
      for (const s of wanted) slots.set(s, entry);
      return entry;
    },

    /** @param {string} slot @returns {RegistryEntry|undefined} */
    get(slot) {
      return slots.get(slot);
    },

    /** @param {string} slot @returns {boolean} */
    has(slot) {
      return slots.has(slot);
    },

    /** @returns {RegistryEntry[]} a copy, ordered by registration */
    list() {
      return [...entries];
    },

    /** Drop every entry (used by tests and by profile teardown). */
    clear() {
      slots.clear();
      entries.length = 0;
    },
  };
}

export default createRegistry;