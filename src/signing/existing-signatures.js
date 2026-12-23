const { HttpError } = require('../http/validation');
const { toPublicReason } = require('../http/errors');
const { CmsVerificationError, verifyEveryEmbeddedSignature } = require('./cms-verifier');

// Every signature of the document is verified again after signing, one worker
// process each: a longer chain would not fit the operation's time.
const MAX_EXISTING_SIGNATURES = 20;

// The verifier codes that mean the signature does not match the document or
// itself. All the others are formats the service does not check.
const BROKEN_SIGNATURE_CODES = new Set([
  'CONTENT_DIGEST_MISMATCH',
  'INVALID_CMS_DER',
  'INVALID_CRYPTOGRAPHIC_SIGNATURE',
  'INVALID_PDF_BYTE_RANGE',
  'INVALID_PDF_CMS_CONTENTS',
  'INVALID_PDF_CMS_PADDING',
  'SIGNATURE_DIGEST_MISMATCH',
]);

function refuse(publicMessage, verifierCode) {
  return new HttpError(
    400,
    'EXISTING_SIGNATURE_REFUSED',
    publicMessage,
    { verifierCode },
    toPublicReason(verifierCode, 'CMS_VERIFIER_FAILED'),
  );
}

// A document is taken only if the service can keep its signatures valid and
// prove it: signing ends with a check of every signature, so a document that
// would fail it is refused here, before the user enters a PIN.
async function assertExistingSignatures(pdf, { signatures, changesForbidden }, { signal } = {}) {
  if (changesForbidden) {
    throw new HttpError(
      400,
      'DOCUMENT_CHANGES_FORBIDDEN',
      'Автор документа запретил любые изменения. Новая подпись сделала бы его подпись недействительной.',
    );
  }
  if (signatures.length > MAX_EXISTING_SIGNATURES) {
    throw new HttpError(400, 'SIGNATURE_LIMIT', 'В документе слишком много подписей.');
  }
  if (signatures.some(({ timestamp }) => timestamp)) {
    throw refuse(
      'В документе есть штамп времени (DocTimeStamp). Сервис пока не умеет его проверять и не принимает такие документы.',
      'DOCUMENT_TIMESTAMP',
    );
  }
  if (signatures.length === 0) return;
  try {
    await verifyEveryEmbeddedSignature(pdf, {
      byteRanges: signatures.map(({ byteRange }) => byteRange),
      signal,
    });
  } catch (error) {
    if (!(error instanceof CmsVerificationError)) throw error;
    throw refuse(
      BROKEN_SIGNATURE_CODES.has(error.code)
        ? 'В документе уже есть подпись, и она не проходит проверку целостности: документ изменён после подписания или подпись повреждена.'
        : 'В документе уже есть подпись в формате, который сервис не умеет проверять, поэтому он не может добавить свою.',
      error.code,
    );
  }
}

module.exports = { assertExistingSignatures };
