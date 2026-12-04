(function attachPlacement(root) {
  const presets = Object.freeze({
    left: Object.freeze({ label: 'Слева', anchor: 'bottom-left', offsetX: 24, offsetY: 24 }),
    'center-left': Object.freeze({
      label: 'По центру слева',
      anchor: 'bottom-left',
      offsetX: 163,
      offsetY: 24,
    }),
    'center-right': Object.freeze({
      label: 'По центру справа',
      anchor: 'bottom-right',
      offsetX: 163,
      offsetY: 24,
    }),
    right: Object.freeze({ label: 'Справа', anchor: 'bottom-right', offsetX: 24, offsetY: 24 }),
  });

  function findPreset(config, getDefaultRule) {
    const placement = getDefaultRule(config)?.placement || {};
    const anchor = String(placement.anchor || 'bottom-right');
    const offsetX = Number(placement.offsetX || 0);
    const offsetY = Number(placement.offsetY || 0);
    return (
      Object.entries(presets).find(
        ([, preset]) =>
          preset.anchor === anchor && preset.offsetX === offsetX && preset.offsetY === offsetY,
      )?.[0] || null
    );
  }

  const PRESET_ORDER = Object.freeze(['left', 'center-left', 'center-right', 'right']);

  function presetRect(preset, pageWidth, width, height) {
    const x =
      preset.anchor === 'bottom-right' ? pageWidth - width - preset.offsetX : preset.offsetX;
    return { x, y: preset.offsetY, width, height };
  }

  function intersects(first, second) {
    return (
      first.x < second.x + second.width
      && second.x < first.x + first.width
      && first.y < second.y + second.height
      && second.y < first.y + first.height
    );
  }

  // Positions whose stamp would cover a visible signature field the server
  // found in the document (CLAUDE.md, "The user places the stamp"). The same
  // positions repeat on every page, so a field on any page counts.
  function occupiedPresets(facts, { width, height }) {
    const occupied = new Set();
    for (const field of facts?.signatureFields || []) {
      const pageWidth = Number(facts.pageSizes?.[field.page - 1]?.width);
      if (!Number.isFinite(pageWidth)) continue;
      for (const key of PRESET_ORDER) {
        if (intersects(presetRect(presets[key], pageWidth, width, height), field)) {
          occupied.add(key);
        }
      }
    }
    return occupied;
  }

  function firstFreePreset(occupied) {
    return PRESET_ORDER.find((key) => !occupied.has(key)) || null;
  }

  function createPlacementController({
    document,
    ensureShape,
    getConfig,
    getDefaultRule,
    getSelected,
    setConfig,
    setSelected,
  }) {
    function getPresetKey(config = getConfig(), { preferSelected = true } = {}) {
      const selected = getSelected();
      if (preferSelected && presets[selected]) return selected;
      return findPreset(ensureShape(config), getDefaultRule);
    }

    // A placement that matches no preset (set in the advanced settings)
    // leaves every position unchecked.
    function update() {
      const activePreset = getPresetKey();
      document.querySelectorAll('[data-stamp-position]').forEach((input) => {
        input.checked = input.dataset.stampPosition === activePreset;
      });
    }

    function apply(presetKey) {
      const preset = presets[presetKey];
      if (!preset) return false;
      const draft = ensureShape(getConfig());
      const rule = getDefaultRule(draft);
      rule.placement.mode = 'anchored';
      rule.placement.anchor = preset.anchor;
      rule.placement.offsetX = preset.offsetX;
      rule.placement.offsetY = preset.offsetY;
      rule.placement.columns = 1;
      rule.placement.stepX = 0;
      rule.placement.stepY = 0;
      setSelected(presetKey);
      setConfig(draft);
      update();
      return true;
    }

    return Object.freeze({ apply, getPresetKey, update });
  }

  root.PdfSigningPlacement = Object.freeze({
    createPlacementController,
    findPreset,
    firstFreePreset,
    occupiedPresets,
    presets,
  });
})(window);
