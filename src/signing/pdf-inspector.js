const path = require('node:path');
const { HttpError } = require('../http/validation');
const { WorkerProcessError, runIsolatedProcess } = require('../runtime/process-runner');

const INSPECT_PDF_SCRIPT_PATH = path.join(__dirname, '..', '..', 'scripts', 'inspect-pdf.js');
// What parsing may take on top of an idle Node process. Together with the
// server itself this must fit into MemoryMax of deploy/pdf-signing-demo.service.
const INSPECTOR_DATA_BYTES = 384 * 1024 * 1024;
// No longer than other requests wait in the queue (SIGNING_QUEUE_TIMEOUT_MS).
const INSPECTOR_TIMEOUT_MS = 5000;

// The document exhausted the worker's memory, time or output: V8 aborts by a
// signal when the data limit refuses it memory.
function exhaustedLimits(error) {
  return (
    error instanceof WorkerProcessError
    && (['WORKER_TIMEOUT', 'WORKER_OUTPUT_LIMIT'].includes(error.code)
      || (error.code === 'WORKER_EXIT_FAILED' && Boolean(error.signal)))
  );
}

async function inspectPdf(
  pdf,
  { signal = null, dataBytes = INSPECTOR_DATA_BYTES, timeoutMs = INSPECTOR_TIMEOUT_MS } = {},
) {
  let output;
  try {
    output = await runIsolatedProcess(
      process.execPath,
      [INSPECT_PDF_SCRIPT_PATH, String(dataBytes)],
      {
        input: pdf,
        signal,
        timeoutMs,
        // The worker limits its own memory: see limitOwnData in its script.
        limits: { addressSpace: false },
      },
    );
  } catch (error) {
    if (!exhaustedLimits(error)) throw error;
    throw new HttpError(
      400,
      'PDF_TOO_COMPLEX',
      'PDF-документ слишком сложный для обработки. Сохраните его заново или уменьшите.',
      { workerCode: error.code, signal: error.signal },
    );
  }
  const result = JSON.parse(output.stdout);
  if (!result.ok) {
    const { status, code, publicMessage, details } = result.error;
    throw new HttpError(status, code, publicMessage, details);
  }
  return { pages: result.pages, facts: result.facts, existing: result.existing };
}

module.exports = { inspectPdf };
