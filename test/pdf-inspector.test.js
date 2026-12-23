const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const zlib = require('node:zlib');
const { inspectPdf } = require('../src/signing/pdf-inspector');

const FIXTURES = path.join(__dirname, 'fixtures');

function readFixture(...parts) {
  return fs.readFileSync(path.join(FIXTURES, ...parts));
}

// A valid one-page PDF with one object stream appended before the end: only
// a parser that unpacks every stream notices what is inside.
function pdfWithObjectStream(count, data) {
  const packed = zlib.deflateSync(data);
  const first = data.indexOf('<<');
  const objects = [
    '1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n',
    '2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n',
    '3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>\nendobj\n',
    `4 0 obj\n<</Type/ObjStm/N ${count}/First ${first}/Filter/FlateDecode/Length ${packed.length}>>\nstream\n`,
  ];
  return Buffer.concat([
    Buffer.from(`%PDF-1.7\n${objects.join('')}`),
    packed,
    Buffer.from('\nendstream\nendobj\ntrailer\n<</Size 5/Root 1 0 R>>\nstartxref\n0\n%%EOF\n'),
  ]);
}

function manyObjects(count) {
  const numbers = [];
  const bodies = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const body = `<</A ${index}>> `;
    numbers.push(`${index + 10} ${offset}`);
    bodies.push(body);
    offset += body.length;
  }
  return pdfWithObjectStream(count, Buffer.from(`${numbers.join(' ')} ${bodies.join('')}`));
}

test('the inspector worker reports pages and facts and keeps the validation errors', async () => {
  const inspected = await inspectPdf(readFixture('pdf', 'multipage.pdf'));
  assert.equal(inspected.pages, 3);
  assert.equal(inspected.facts.pageSizes.length, 3);
  assert.equal(inspected.facts.signatureCount, 0);

  await assert.rejects(inspectPdf(Buffer.from('not a PDF')), {
    name: 'HttpError',
    status: 400,
    code: 'INVALID_PDF',
  });
  for (const broken of [
    readFixture('invalid', 'malformed.pdf'),
    // The page has no size, neither its own nor from the page tree.
    Buffer.from(
      readFixture('pdf', 'simple.pdf').toString('latin1').replaceAll('/MediaBox', '/MediaBux'),
      'latin1',
    ),
  ]) {
    await assert.rejects(inspectPdf(broken), {
      name: 'HttpError',
      status: 400,
      code: 'INVALID_PDF',
    });
  }
  assert.equal((await inspectPdf(manyObjects(100))).pages, 1);
});

test('a PDF that exhausts the inspector limits is refused, not the server', async () => {
  const refused = { name: 'HttpError', status: 400, code: 'PDF_TOO_COMPLEX' };
  const heavy = manyObjects(150000);
  const before = process.memoryUsage().rss;
  await Promise.all([
    assert.rejects(inspectPdf(heavy, { dataBytes: 64 * 1024 * 1024 }), refused),
    assert.rejects(inspectPdf(heavy, { timeoutMs: 200 }), refused),
  ]);
  assert.ok(process.memoryUsage().rss - before < 64 * 1024 * 1024);
});

test('an aborted request stops the inspector without blaming the document', async () => {
  const controller = new AbortController();
  const inspection = inspectPdf(manyObjects(150000), { signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(inspection, { name: 'WorkerProcessError', code: 'WORKER_ABORTED' });
});
