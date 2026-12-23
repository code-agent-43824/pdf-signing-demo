const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HttpError } = require('../http/validation');
const { WorkerProcessError, runIsolatedProcess } = require('../runtime/process-runner');

const PREPARE_PYHANKO_SCRIPT_PATH = path.join(
  __dirname,
  '..',
  '..',
  'scripts',
  'prepare-pyhanko.py',
);
const DEFAULT_SIGNATURE_LENGTH = 16000;
// The codes with which the worker refuses a document.
const REFUSALS = {
  SIGNATURE_LIMIT:
    'В документе слишком много полей подписи: ещё одну подпись сервис добавить не может.',
  UNREADABLE_PDF:
    'Структура PDF повреждена или не поддерживается. Сохраните документ заново в другой программе и выберите его снова.',
};

function findLastByteRange(pdf) {
  const matches = [
    ...pdf.toString('latin1').matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g),
  ];
  if (!matches.length) {
    throw new Error('ByteRange not found');
  }
  const last = matches[matches.length - 1];
  return last.slice(1).map((value) => Number(value));
}

function documentRefusal(error) {
  if (!(error instanceof WorkerProcessError) || error.code !== 'WORKER_EXIT_FAILED') return null;
  let code;
  try {
    code = JSON.parse(error.stderr).code;
  } catch {
    return null;
  }
  return Object.hasOwn(REFUSALS, code) ? new HttpError(400, code, REFUSALS[code]) : null;
}

function signedContent({ preparedPdf, byteRange }) {
  return Buffer.concat([
    preparedPdf.subarray(0, byteRange[1]),
    preparedPdf.subarray(byteRange[2], byteRange[2] + byteRange[3]),
  ]);
}

async function createPreparedPdfWithPyhanko({
  source,
  signer,
  stampConfig,
  requestedStampPosition,
  localTime,
  signal,
}) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pdf-signing-pyhanko-'));
  await fsp.chmod(tempDir, 0o700);
  const inputPath = path.join(tempDir, 'input.pdf');
  const outputPath = path.join(tempDir, 'prepared.pdf');
  const tempConfigPath = stampConfig ? path.join(tempDir, 'stamp-config.json') : null;

  try {
    await fsp.writeFile(inputPath, source, { mode: 0o600 });
    if (tempConfigPath) {
      const effectiveConfig = {
        ...stampConfig,
        ...(requestedStampPosition ? { requestedStampPosition } : {}),
      };
      await fsp.writeFile(tempConfigPath, `${JSON.stringify(effectiveConfig, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
    await runIsolatedProcess(
      'python3',
      [
        PREPARE_PYHANKO_SCRIPT_PATH,
        inputPath,
        JSON.stringify({ ...signer, ...(localTime ? { localTime } : {}) }),
        outputPath,
      ],
      {
        cwd: tempDir,
        signal,
        timeoutMs: 30000,
        maxBuffer: 20 * 1024 * 1024,
        env: tempConfigPath ? { STAMP_CONFIG_PATH: tempConfigPath } : {},
      },
    );

    const preparedPdf = await fsp.readFile(outputPath);
    const byteRange = findLastByteRange(preparedPdf);
    const placeholderLength = byteRange[2] - byteRange[1] - 2;

    return {
      preparedPdf,
      contentToSign: signedContent({ preparedPdf, byteRange }),
      byteRange,
      placeholderLength,
      placeholderPos: byteRange[1],
    };
  } catch (error) {
    throw documentRefusal(error) || error;
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
}

async function createPreparedPdf({
  sourcePath,
  sourceBuffer,
  signer = {},
  stampConfig = null,
  requestedStampPosition = null,
  localTime = null,
  signal = null,
}) {
  const source = sourceBuffer || (await fsp.readFile(sourcePath));
  return createPreparedPdfWithPyhanko({
    source,
    signer,
    stampConfig,
    requestedStampPosition,
    localTime,
    signal,
  });
}

function embedCmsSignature({ preparedPdf, byteRange, cmsBase64, placeholderLength }) {
  const raw = Buffer.from(cmsBase64, 'base64');
  if (raw.length * 2 > placeholderLength) {
    throw new Error(
      `CMS signature exceeds placeholder length: ${raw.length * 2} > ${placeholderLength}`,
    );
  }

  let signatureHex = raw.toString('hex');
  signatureHex += Buffer.from(
    String.fromCharCode(0).repeat(placeholderLength / 2 - raw.length),
  ).toString('hex');

  return Buffer.concat([
    preparedPdf.slice(0, byteRange[1]),
    Buffer.from(`<${signatureHex}>`),
    preparedPdf.slice(byteRange[2]),
  ]);
}

module.exports = {
  createPreparedPdf,
  embedCmsSignature,
  signedContent,
  DEFAULT_SIGNATURE_LENGTH,
};
