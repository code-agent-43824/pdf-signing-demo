// Parses one PDF from stdin for src/signing/pdf-inspector.js, which runs this
// file as an isolated process: pdf-lib builds every object of the document in
// memory, so the parsing must not share the server's process.
const { HttpError, validatePdfBuffer } = require('../src/http/validation');
const { describePdfDocument } = require('../src/signing/document-facts');

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let result;
  try {
    const { pages, document } = await validatePdfBuffer(Buffer.concat(chunks));
    result = { ok: true, pages, facts: describePdfDocument(document) };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    const { status, code, publicMessage, details } = error;
    result = { ok: false, error: { status, code, publicMessage, details } };
  }
  process.stdout.write(JSON.stringify(result));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
