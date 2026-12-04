const { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef } = require('pdf-lib');

// Facts about an uploaded PDF that the browser needs to offer stamp
// positions: page sizes and the visible signature fields already on the
// pages. The server only reports them; the user places the stamp
// (CLAUDE.md, "The user places the stamp").

const MAX_FIELD_DEPTH = 32;
const ANNOTATION_HIDDEN = 1 << 1;
const ANNOTATION_NO_VIEW = 1 << 5;

function roundPoint(value) {
  return Math.round(value * 100) / 100;
}

function lookupOptional(dict, key, type) {
  try {
    return dict.lookupMaybe(PDFName.of(key), type) || null;
  } catch {
    return null;
  }
}

function resolveDict(context, value) {
  if (value instanceof PDFDict) return value;
  if (!(value instanceof PDFRef)) return null;
  const resolved = context.lookup(value);
  return resolved instanceof PDFDict ? resolved : null;
}

function nameOf(value) {
  return value instanceof PDFName ? value.asString() : null;
}

function widgetRect(widget) {
  const rect = lookupOptional(widget, 'Rect', PDFArray);
  if (rect?.size() !== 4) return null;
  const numbers = rect.asArray().map((item) => (item instanceof PDFNumber ? item.asNumber() : NaN));
  if (!numbers.every(Number.isFinite)) return null;
  const [x1, y1, x2, y2] = numbers;
  const flags = lookupOptional(widget, 'F', PDFNumber)?.asNumber() || 0;
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);
  if (width === 0 || height === 0 || flags & ANNOTATION_HIDDEN || flags & ANNOTATION_NO_VIEW) {
    return null;
  }
  return {
    x: roundPoint(Math.min(x1, x2)),
    y: roundPoint(Math.min(y1, y2)),
    width: roundPoint(width),
    height: roundPoint(height),
  };
}

function describePdfDocument(document) {
  const context = document.context;
  const pages = document.getPages();
  const pageSizes = pages.map((page) => ({
    width: roundPoint(page.getWidth()),
    height: roundPoint(page.getHeight()),
  }));

  const pageByAnnotation = new Map();
  const pageByRef = new Map();
  pages.forEach((page, index) => {
    pageByRef.set(page.ref.toString(), index);
    const annotations = lookupOptional(page.node, 'Annots', PDFArray);
    for (const item of annotations?.asArray() || []) {
      if (item instanceof PDFRef) pageByAnnotation.set(item.toString(), index);
    }
  });

  function pageOfWidget(ref, widget) {
    if (ref && pageByAnnotation.has(ref.toString())) return pageByAnnotation.get(ref.toString());
    const pageRef = widget.get(PDFName.of('P'));
    if (pageRef instanceof PDFRef && pageByRef.has(pageRef.toString())) {
      return pageByRef.get(pageRef.toString());
    }
    return null;
  }

  const signatureFields = [];
  let signatureCount = 0;
  const visited = new Set();

  function visitField(ref, inheritedType, depth) {
    const field = resolveDict(context, ref);
    if (!field || depth > MAX_FIELD_DEPTH) return;
    if (ref instanceof PDFRef) {
      if (visited.has(ref.toString())) return;
      visited.add(ref.toString());
    }
    const fieldType = nameOf(field.get(PDFName.of('FT'))) || inheritedType;
    const kids = lookupOptional(field, 'Kids', PDFArray)?.asArray() || [];
    const childFields = kids.filter((kid) => resolveDict(context, kid)?.has(PDFName.of('T')));
    if (childFields.length) {
      for (const kid of childFields) visitField(kid, fieldType, depth + 1);
      return;
    }
    if (fieldType !== '/Sig') return;
    signatureCount += 1;
    const widgets = kids.length ? kids : [ref];
    for (const widgetRef of widgets) {
      const widget = resolveDict(context, widgetRef);
      if (!widget) continue;
      const rect = widgetRect(widget);
      const pageIndex = pageOfWidget(widgetRef instanceof PDFRef ? widgetRef : null, widget);
      if (rect && pageIndex !== null) signatureFields.push({ page: pageIndex + 1, ...rect });
    }
  }

  const acroForm = lookupOptional(document.catalog, 'AcroForm', PDFDict);
  const fields = acroForm ? lookupOptional(acroForm, 'Fields', PDFArray) : null;
  for (const ref of fields?.asArray() || []) visitField(ref, null, 0);

  return {
    pageCount: pages.length,
    pageSizes,
    signatureCount,
    signatureFields,
  };
}

module.exports = { describePdfDocument };
