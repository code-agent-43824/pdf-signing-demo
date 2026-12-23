(function attachStampConfig(root) {
  function clone(config) {
    if (config === undefined) return undefined;
    return JSON.parse(JSON.stringify(config));
  }

  function merge(base, override) {
    if (Array.isArray(base) || Array.isArray(override)) return clone(override ?? base);
    if (!base || typeof base !== 'object') return clone(override ?? base);
    const result = clone(base);
    if (!override || typeof override !== 'object') return result;
    Object.entries(override).forEach(([key, value]) => {
      if (
        value
        && typeof value === 'object'
        && !Array.isArray(value)
        && result[key]
        && typeof result[key] === 'object'
        && !Array.isArray(result[key])
      ) {
        result[key] = merge(result[key], value);
      } else {
        result[key] = clone(value);
      }
    });
    return result;
  }

  function ensureShape(config) {
    const draft = clone(config);
    draft.appearance ||= {};
    draft.appearance.separator ||= {};
    draft.appearance.fonts ||= {};
    draft.appearance.fonts.title ||= {};
    draft.appearance.fonts.label ||= {};
    draft.appearance.fonts.value ||= {};
    draft.appearance.layout ||= {};
    draft.content ||= {};
    draft.content.title ||= [];
    draft.content.rows ||= [];
    draft.signatureObject ||= {};
    draft.placements ||= {};
    draft.placements.rules ||= [{}];
    if (!draft.placements.rules.length) draft.placements.rules.push({});
    draft.placements.rules[0].pages ||= {};
    draft.placements.rules[0].placement ||= {};
    draft.limits ||= {};
    return draft;
  }

  // The stamp scale (owner decision 2026-12-21, docs/JOURNAL.md) is not
  // part of the stamp config: a scaled copy goes to the server. Width and
  // height are points; fonts, layout, border and separator are pixels of
  // the rendered image (`imageScale` pixels per point), so scaling them
  // together scales the whole stamp. Each value stays inside the bounds of
  // the server's schema (src/http/validation.js). `imageScale` and the
  // placement offsets from the page edge do not change.
  const SCALE_BOUNDS = {
    width: [80, 1200],
    height: [40, 1200],
    borderWidth: [0, 16],
    borderRadius: [0, 48],
    fontSize: [8, 72],
    separatorWidth: [1, 12],
    length: [0, 1200],
  };
  const SCALED_LAYOUT_KEYS = [
    'contentLeft',
    'contentRight',
    'startY',
    'titleLineHeight',
    'afterTitleGap',
    'rowLabelGap',
    'rowExtraGap',
    'valueLineHeight',
  ];

  function scaleStampConfig(config, scale) {
    const factor = Number(scale);
    const draft = clone(config);
    if (!draft?.appearance || !Number.isFinite(factor) || factor <= 0 || factor === 1) {
      return draft;
    }
    const scaled = (value, [min, max]) => {
      const number = Number(value);
      if (!Number.isFinite(number)) return value;
      return Math.min(max, Math.max(min, Math.round(number * factor)));
    };
    const appearance = draft.appearance;
    appearance.width = scaled(appearance.width, SCALE_BOUNDS.width);
    appearance.height = scaled(appearance.height, SCALE_BOUNDS.height);
    appearance.borderWidth = scaled(appearance.borderWidth, SCALE_BOUNDS.borderWidth);
    appearance.borderRadius = scaled(appearance.borderRadius, SCALE_BOUNDS.borderRadius);
    for (const font of Object.values(appearance.fonts || {})) {
      if (font && 'size' in font) font.size = scaled(font.size, SCALE_BOUNDS.fontSize);
    }
    for (const key of SCALED_LAYOUT_KEYS) {
      if (appearance.layout && key in appearance.layout) {
        appearance.layout[key] = scaled(appearance.layout[key], SCALE_BOUNDS.length);
      }
    }
    const separator = appearance.separator;
    if (separator) {
      for (const key of ['y', 'left', 'right']) {
        if (key in separator) separator[key] = scaled(separator[key], SCALE_BOUNDS.length);
      }
      if ('width' in separator) {
        separator.width = scaled(separator.width, SCALE_BOUNDS.separatorWidth);
      }
    }
    return draft;
  }

  // `storage` is null when the browser forbids the site to keep data: there
  // are no saved settings then, and save() throws.
  function createStampConfigStore(storage, key) {
    function load() {
      try {
        const raw = storage.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch (_error) {
        return null;
      }
    }

    function save(config) {
      storage.setItem(key, JSON.stringify(config));
    }

    function clear() {
      storage?.removeItem(key);
    }

    function resolve(serverConfig) {
      const saved = load();
      const resolved = ensureShape(saved ? merge(serverConfig, saved) : serverConfig);
      if (resolved.signatureObject.reason === 'Выдан: {signer.issuer}') {
        resolved.signatureObject.reason = '';
      }
      return resolved;
    }

    return Object.freeze({
      clear,
      clone,
      ensureShape,
      has: () => Boolean(load()),
      load,
      merge,
      resolve,
      save,
    });
  }

  root.PdfSigningStampConfig = Object.freeze({ createStampConfigStore, scaleStampConfig });
})(window);
