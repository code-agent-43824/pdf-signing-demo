// Parses one PDF from stdin for src/signing/pdf-inspector.js, which runs this
// file as an isolated process: pdf-lib builds every object of the document in
// memory, so the parsing must not share the server's process.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { HttpError, validatePdfBuffer } = require('../src/http/validation');
const { PRLIMIT_PATH } = require('../src/runtime/process-runner');
const {
  describeExistingSignatures,
  describePdfDocument,
} = require('../src/signing/document-facts');

// V8 reserves an amount of memory that differs between Node versions by
// hundreds of megabytes, so no fixed limit fits them all. The process counts
// what it has at the start and allows itself `extraBytes` more, before it
// reads the document.
function limitOwnData(extraBytes) {
  if (!Number.isSafeInteger(extraBytes) || extraBytes <= 0) throw new Error('Invalid data limit');
  // Without prlimit the process runner refuses to start workers in production.
  if (!fs.existsSync(PRLIMIT_PATH)) return;
  const status = fs.readFileSync('/proc/self/status', 'utf8');
  const usedBytes = Number(/^VmData:\s+(\d+) kB$/m.exec(status)[1]) * 1024;
  execFileSync(PRLIMIT_PATH, [`--pid=${process.pid}`, `--data=${usedBytes + extraBytes}`]);
}

async function main() {
  limitOwnData(Number(process.argv[2]));
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let result;
  try {
    const { pages, document } = await validatePdfBuffer(Buffer.concat(chunks));
    result = {
      ok: true,
      pages,
      facts: describePdfDocument(document),
      existing: describeExistingSignatures(document),
    };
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
