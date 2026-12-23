const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { PDFDocument, PDFName, PDFNumber } = require('pdf-lib');
const {
  describeExistingSignatures,
  describePdfDocument,
} = require('../src/signing/document-facts');

const FIXTURES = path.join(__dirname, 'fixtures', 'pdf');

async function load(name) {
  return PDFDocument.load(fs.readFileSync(path.join(FIXTURES, name)), { updateMetadata: false });
}

test('document facts report page sizes and visible signature widgets', async () => {
  assert.deepEqual(describePdfDocument(await load('multipage.pdf')), {
    pageCount: 3,
    pageSizes: [
      { width: 595, height: 842 },
      { width: 612, height: 792 },
      { width: 420, height: 600 },
    ],
    signatureCount: 0,
    signatureFields: [],
  });
  assert.deepEqual(describePdfDocument(await load('empty-signature-field.pdf')), {
    pageCount: 1,
    pageSizes: [{ width: 595, height: 842 }],
    signatureCount: 0,
    signatureFields: [{ page: 1, x: 40, y: 40, width: 200, height: 80 }],
  });
});

test('document facts follow field trees, inherited types and widgets found by /P', async () => {
  const document = await PDFDocument.create();
  const first = document.addPage([595, 842]);
  const second = document.addPage([420, 600]);
  const { context } = document;

  // A parent field carries /FT /Sig for its child; the child's widget sits on
  // the second page and names it only through /P.
  const widgetOnSecondPage = context.register(
    context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      Rect: [300, 10, 180, 70],
      P: second.ref,
    }),
  );
  const child = context.register(context.obj({ T: 'child', Kids: [widgetOnSecondPage] }));
  const parent = context.register(context.obj({ T: 'parent', FT: 'Sig', Kids: [child] }));
  // A merged field and widget listed in the first page's /Annots, hidden.
  const hidden = context.register(
    context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: 'hidden',
      Rect: [10, 10, 110, 60],
      F: 2,
    }),
  );
  // An invisible signature (zero rectangle) and a text field.
  const invisible = context.register(
    context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: 'invisible',
      V: {
        Type: 'DocTimeStamp',
        SubFilter: 'ETSI.RFC3161',
        ByteRange: [0, 10, 20, 30],
        Reference: [{ TransformMethod: 'DocMDP', TransformParams: { P: 1 } }],
      },
      Rect: [0, 0, 0, 0],
    }),
  );
  const text = context.register(
    context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Tx',
      T: 'text',
      Rect: [10, 700, 200, 720],
    }),
  );
  first.node.set(PDFName.of('Annots'), context.obj([hidden, invisible, text]));
  document.catalog.set(
    PDFName.of('AcroForm'),
    context.obj({ Fields: [parent, hidden, invisible, text, parent], SigFlags: PDFNumber.of(3) }),
  );

  const reloaded = await PDFDocument.load(await document.save(), { updateMetadata: false });
  assert.deepEqual(describePdfDocument(reloaded), {
    pageCount: 2,
    pageSizes: [
      { width: 595, height: 842 },
      { width: 420, height: 600 },
    ],
    signatureCount: 1,
    signatureFields: [{ page: 2, x: 180, y: 10, width: 120, height: 60 }],
  });
  assert.deepEqual(describeExistingSignatures(reloaded), {
    changesForbidden: true,
    signatures: [{ byteRange: [0, 10, 20, 30], timestamp: true }],
  });
});
