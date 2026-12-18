/* ==========================================================================
   packages/sdk/addon-sdk.js - the addon surface: manifest validation, the
   config schema (including checkbox on/absent semantics) and the get()
   transport. An addon is data plus a manifest; this module is the only place
   that knows what a valid manifest looks like and how a get() call is routed.

   Checkbox semantics: a checkbox config key is present-and-true when checked;
   when unchecked the key is ABSENT from the saved config, not false. That is
   the fact the settings form and the transport agree on (normalizeConfig).
   ========================================================================== */

const CONFIG_TYPES = new Set(['text', 'number', 'checkbox', 'select']);

/**
 * Validate an addon manifest. Returns {ok, errors, manifest}.
 * @param {object} manifest
 */
export function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, errors: ['manifest is not an object'], manifest: null };
  }
  for (const field of ['id', 'name', 'version']) {
    if (typeof manifest[field] !== 'string' || manifest[field] === '') {
      errors.push(`manifest.${field} must be a non-empty string`);
    }
  }
  if (!Array.isArray(manifest.config)) {
    errors.push('manifest.config must be an array');
  } else {
    const seen = new Set();
    manifest.config.forEach((entry, i) => {
      const where = `manifest.config[${i}]`;
      if (!entry || typeof entry !== 'object') {
        errors.push(`${where} is not an object`);
        return;
      }
      if (typeof entry.key !== 'string' || entry.key === '') {
        errors.push(`${where}.key must be a non-empty string`);
      } else if (seen.has(entry.key)) {
        errors.push(`${where}.key "${entry.key}" is duplicated`);
      } else {
        seen.add(entry.key);
      }
      if (!CONFIG_TYPES.has(entry.type)) {
        errors.push(`${where}.type must be one of text|number|checkbox|select (got "${entry.type}")`);
      }
      if (entry.type === 'select') {
        if (!Array.isArray(entry.options) || entry.options.length === 0) {
          errors.push(`${where}.options must be a non-empty array for a select`);
        } else {
          entry.options.forEach((opt, j) => {
            if (typeof opt.value !== 'string' || typeof opt.label !== 'string') {
              errors.push(`${where}.options[${j}] needs string value and label`);
            }
          });
        }
      }
      if (entry.type === 'number') {
        if (entry.min != null && typeof entry.min !== 'number') errors.push(`${where}.min must be a number`);
        if (entry.max != null && typeof entry.max !== 'number') errors.push(`${where}.max must be a number`);
      }
    });
  }
  return { ok: errors.length === 0, errors, manifest };
}

/** Default config from a validated manifest (checkbox defaults to false). */
export function defaultConfig(manifest) {
  const out = {};
  for (const entry of manifest.config || []) {
    out[entry.key] = entry.default != null ? entry.default : (entry.type === 'checkbox' ? false : '');
  }
  return out;
}

/**
 * Normalize a submitted config against the manifest using the checkbox rule:
   - checkbox true  -> key present with value true
   - checkbox false -> key ABSENT
   - text/number/select -> present as given (numbers clamped to min/max)
 * @returns {object} the saved config
 */
export function normalizeConfig(manifest, values) {
  const out = {};
  for (const entry of manifest.config || []) {
    const value = values ? values[entry.key] : undefined;
    if (entry.type === 'checkbox') {
      if (value === true) out[entry.key] = true;
      // false / undefined / absent: the key is omitted entirely.
      continue;
    }
    if (entry.type === 'number') {
      let n = Number(value);
      if (!Number.isFinite(n)) n = Number(entry.default);
      if (entry.min != null) n = Math.max(entry.min, n);
      if (entry.max != null) n = Math.min(entry.max, n);
      out[entry.key] = n;
      continue;
    }
    if (entry.type === 'select') {
      const allowed = (entry.options || []).map((o) => o.value);
      out[entry.key] = allowed.includes(value) ? value : entry.default;
      continue;
    }
    out[entry.key] = value == null ? (entry.default != null ? entry.default : '') : String(value);
  }
  return out;
}

/**
 * The get() transport. `source` is an optional SourcePort (the mock source in
 * this shell); without it every content call is honestly refused instead of
 * pretending to fetch. Config calls always work - they are pure schema.
 *
 * @param {{source?: object, config?: object}} opts
 */
export function createAddonTransport(opts = {}) {
  const source = opts.source || null;
  let config = opts.config || {};

  return {
    get config() {
      return { ...config };
    },

    setConfig(next) {
      config = { ...next };
      return { ...config };
    },

    /**
     * @param {{resource: string, type?: string, id?: string, extra?: object}} call
     * @returns {Promise<{ok: boolean, data?: any, error?: string, note?: string}>}
     */
    async get(call) {
      const { resource, type, id, extra } = call || {};
      try {
        if (resource === 'config') {
          return { ok: true, data: { ...config } };
        }
        if (!source) {
          return { ok: false, error: 'no-source', note: 'This addon has no transport wired; the shell did not register a source port.' };
        }
        if (resource === 'catalog') {
          if (type === 'search') {
            const items = await source.search((extra && extra.q) || '');
            return { ok: true, data: items };
          }
          const catalog = await source.getCatalog(extra && extra.rail ? { rail: extra.rail } : {});
          return { ok: true, data: catalog };
        }
        if (resource === 'item') {
          if (!id) return { ok: false, error: 'missing-id', note: 'item calls need an id.' };
          if (type === 'streams') {
            return { ok: true, data: await source.getStreams(id) };
          }
          const detail = await source.getDetail(id);
          if (!detail) return { ok: false, error: 'not-found', note: `No mock item with id "${id}".` };
          return { ok: true, data: detail };
        }
        return { ok: false, error: 'unknown-resource', note: `Resource "${resource}" is not part of the addon surface.` };
      } catch (err) {
        return { ok: false, error: 'transport-failed', note: String((err && err.message) || err) };
      }
    },
  };
}

export default createAddonTransport;