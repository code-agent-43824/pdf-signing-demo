const crypto = require('node:crypto');
const express = require('express');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { createPreparedPdf, embedCmsSignature, signedContent } = require('../signing/pades');
const { assertExistingSignatures } = require('../signing/existing-signatures');
const { inspectPdf } = require('../signing/pdf-inspector');
const {
  CmsVerificationError,
  inspectCertificate,
  verifyCmsSignature,
  verifyEveryEmbeddedSignature,
} = require('../signing/cms-verifier');
const {
  HttpError,
  decodeCertificateBase64,
  decodeCmsBase64,
  decodePdfBase64,
  validateCompleteBody,
  validateDocumentBody,
  validatePrepareBody,
  validatePreviewBody,
  validateStampConfigForDocument,
} = require('../http/validation');
const {
  createCertificateError,
  createCmsIntegrityError,
  createOperationError,
  sendSafeError,
  shouldSkipResponse,
} = require('../http/errors');
const { createRateLimitMiddleware } = require('../http/rate-limit');
const { WorkerProcessError, runIsolatedProcess } = require('../runtime/process-runner');
const { StorageLimitError } = require('../storage/lifecycle');
const { createDownloadName } = require('../http/download-name');

const CMS_NORMALIZER_PATH = path.join(__dirname, '..', '..', 'scripts', 'normalize-cms.py');

async function normalizeCmsSignatureBase64(cmsSignatureBase64, { signal = null } = {}) {
  const payload = String(cmsSignatureBase64 || '').trim();
  if (!payload) {
    return payload;
  }

  try {
    const result = await runIsolatedProcess('python3', [CMS_NORMALIZER_PATH], {
      input: payload,
      signal,
      timeoutMs: 10000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return result.stdout.trim() || payload;
  } catch (error) {
    if (
      error instanceof WorkerProcessError
      && ['WORKER_TIMEOUT', 'WORKER_ABORTED'].includes(error.code)
    ) {
      throw error;
    }
    throw new CmsVerificationError('CMS_NORMALIZATION_FAILED', error);
  }
}

function createVerificationResult(integrity, embeddedIntegrity) {
  if (
    integrity?.ok !== true
    || !Array.isArray(embeddedIntegrity)
    || embeddedIntegrity.length === 0
    || embeddedIntegrity.some((item) => item?.ok !== true)
  ) {
    throw new Error('Cannot report a successful verification result');
  }

  return {
    schemaVersion: 1,
    integrity: {
      status: 'valid',
      code: 'CMS_INTEGRITY_VALID',
      signaturesVerified: embeddedIntegrity.filter((item) => !item.timestamp).length,
      signerCertificateMatched: true,
      digestAlgorithm: integrity.digestAlgorithm,
      signatureAlgorithm: integrity.signatureAlgorithm,
    },
    trust: {
      status: 'not_checked',
      code: 'CERTIFICATE_TRUST_NOT_CHECKED',
      checks: {
        chain: 'not_checked',
        validity: 'not_checked',
        revocation: 'not_checked',
        keyUsage: 'not_checked',
      },
    },
    qualified: {
      status: 'not_checked',
      code: 'QUALIFIED_STATUS_NOT_CHECKED',
      policy: null,
    },
  };
}

function createSigningRouter({
  completeRateLimiter,
  documentRateLimiter,
  documents,
  formPdfPath,
  metrics,
  operationQueue,
  ownerKeyForRequest,
  prepareRateLimiter,
  previewRateLimiter,
  results,
  sessions,
  stampConfiguration,
}) {
  const router = express.Router();
  // Certificates inspected for one stored document, so that each preview
  // does not start the verifier again.
  const MAX_SIGNERS_PER_DOCUMENT = 4;
  const prepareRateLimitMiddleware = createRateLimitMiddleware({
    limiter: prepareRateLimiter,
    HttpError,
    scope: 'prepare',
  });
  const completeRateLimitMiddleware = createRateLimitMiddleware({
    limiter: completeRateLimiter,
    HttpError,
    scope: 'complete',
  });
  const documentRateLimitMiddleware = createRateLimitMiddleware({
    limiter: documentRateLimiter,
    HttpError,
    scope: 'document',
  });
  const documentRateLimit = (req, res, next) =>
    documentRateLimitMiddleware(req, res, (error) =>
      error ? sendSafeError(req, res, error, 'document') : next(),
    );
  const previewRateLimitMiddleware = createRateLimitMiddleware({
    limiter: previewRateLimiter,
    HttpError,
    scope: 'preview',
  });
  const previewRateLimit = (req, res, next) =>
    previewRateLimitMiddleware(req, res, (error) =>
      error ? sendSafeError(req, res, error, 'preview') : next(),
    );
  const prepareRateLimit = (req, res, next) =>
    prepareRateLimitMiddleware(req, res, (error) =>
      error ? sendSafeError(req, res, error, 'prepare') : next(),
    );
  const completeRateLimit = (req, res, next) =>
    completeRateLimitMiddleware(req, res, (error) =>
      error ? sendSafeError(req, res, error, 'complete') : next(),
    );

  function observeRequest(operation) {
    return (_req, res, next) => {
      const startedAt = process.hrtime.bigint();
      let observed = false;
      const observe = (status = res.statusCode, code = res.locals.errorCode) => {
        if (observed) return;
        observed = true;
        const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
        metrics.observeRequest(operation, durationSeconds, status, code);
      };
      res.once('finish', observe);
      res.once('close', () =>
        observe(
          res.writableEnded ? res.statusCode : 499,
          res.writableEnded ? res.locals.errorCode : 'REQUEST_ABORTED',
        ),
      );
      next();
    };
  }

  async function inspectSigner(certificateDer, signal) {
    try {
      return await inspectCertificate(certificateDer, { signal });
    } catch (error) {
      if (error instanceof CmsVerificationError) {
        throw createCertificateError(error);
      }
      throw error;
    }
  }

  // Reads a PDF new to the server and refuses one it could not sign.
  async function inspectDocument(pdf, signal) {
    const { pages, facts, existing } = await inspectPdf(pdf, { signal });
    metrics.observePdf(pdf.length, pages);
    await assertExistingSignatures(pdf, existing, { signal });
    return { pages, facts, existingSignatures: existing.signatures };
  }

  function storedDocument(documentId) {
    const document = documents.getPrepared(documentId);
    if (!document) {
      throw new HttpError(
        404,
        'DOCUMENT_NOT_FOUND',
        'Документ не найден или устарел. Выберите файл ещё раз.',
      );
    }
    return document;
  }

  async function signerForDocument(document, certificateDer, signal) {
    const key = crypto.createHash('sha256').update(certificateDer).digest('hex');
    document.signers ??= new Map();
    if (!document.signers.has(key)) {
      const signer = await inspectSigner(certificateDer, signal);
      if (document.signers.size >= MAX_SIGNERS_PER_DOCUMENT) document.signers.clear();
      document.signers.set(key, signer);
    }
    return document.signers.get(key);
  }

  // A requested position travels inside the stamp config the worker reads,
  // so without a client config it goes with the server's own.
  function serverStampConfig(stampConfig, pageCount, requestedStampPosition) {
    validateStampConfigForDocument(stampConfig, pageCount);
    if (stampConfig) {
      return stampConfiguration.toServer(stampConfig, stampConfiguration.createCatalog());
    }
    return requestedStampPosition ? stampConfiguration.parse(stampConfiguration.read()) : null;
  }

  // The browser uploads the PDF as soon as the user picks it (CLAUDE.md,
  // "The PDF goes to the server as soon as it is chosen"): the server checks
  // it, keeps it for previews and signing, and reports the facts the stamp
  // positions need.
  router.post('/document', observeRequest('document'), documentRateLimit, async (req, res) => {
    try {
      validateDocumentBody(req.body);
      const sourceBuffer = decodePdfBase64(req.body.pdfBase64);
      const stored = await operationQueue.run(
        async (signal) => {
          const { pages, facts, existingSignatures } = await inspectDocument(sourceBuffer, signal);
          const documentId = documents.create(
            {
              pdf: sourceBuffer,
              pages,
              existingSignatures,
              downloadName: createDownloadName(req.body.sourceName),
            },
            ownerKeyForRequest(req),
          );
          return { documentId, facts };
        },
        {
          key: `document:${req.ip}`,
          signal: res.locals.requestSignal,
        },
      );
      res.json({ ok: true, documentId: stored.documentId, ...stored.facts });
    } catch (error) {
      if (shouldSkipResponse(res, error)) return;
      sendSafeError(req, res, createOperationError(error), 'document');
    }
  });

  // The stamped PDF the user would sign, without a signature: the same
  // preparation as /prepare, so the preview shows exactly the future stamp.
  router.post('/preview', observeRequest('preview'), previewRateLimit, async (req, res) => {
    try {
      validatePreviewBody(req.body);
      const certificateDer = decodeCertificateBase64(req.body.signer.certificateBase64);
      const previewPdf = await operationQueue.run(
        async (signal) => {
          const document = storedDocument(req.body.documentId);
          const signer = await signerForDocument(document, certificateDer, signal);
          const prepared = await createPreparedPdf({
            sourceBuffer: document.pdf,
            signer,
            stampConfig: serverStampConfig(
              req.body.stampConfig,
              document.pages,
              req.body.requestedStampPosition,
            ),
            requestedStampPosition: req.body.requestedStampPosition || null,
            localTime: req.body.localTime || null,
            signal,
          });
          return prepared.preparedPdf;
        },
        {
          key: `preview:${req.ip}`,
          signal: res.locals.requestSignal,
        },
      );
      res.type('application/pdf').send(previewPdf);
    } catch (error) {
      if (shouldSkipResponse(res, error)) return;
      sendSafeError(req, res, createOperationError(error), 'preview');
    }
  });

  router.post('/prepare', observeRequest('prepare'), prepareRateLimit, async (req, res) => {
    try {
      validatePrepareBody(req.body);
      const certificateDer = decodeCertificateBase64(req.body.signer.certificateBase64);
      const uploadedBuffer = req.body.documentId
        ? null
        : req.body.pdfBase64
          ? decodePdfBase64(req.body.pdfBase64)
          : await fsp.readFile(formPdfPath);
      const result = await operationQueue.run(
        async (signal) => {
          let signer;
          let source;
          if (req.body.documentId) {
            // The PDF the browser uploaded on selection, already checked.
            source = storedDocument(req.body.documentId);
            signer = await signerForDocument(source, certificateDer, signal);
          } else {
            signer = await inspectSigner(certificateDer, signal);
            const { pages, existingSignatures } = await inspectDocument(uploadedBuffer, signal);
            source = { pdf: uploadedBuffer, pages, existingSignatures, downloadName: null };
          }
          // A full storage must refuse before the user signs, not after.
          const ownerKey = ownerKeyForRequest(req);
          await results.assertCapacity(ownerKey, source.pdf.length);
          const requestedStampPosition = req.body.requestedStampPosition || null;
          const prepared = await createPreparedPdf({
            sourceBuffer: source.pdf,
            signer,
            stampConfig: serverStampConfig(
              req.body.stampConfig,
              source.pages,
              requestedStampPosition,
            ),
            requestedStampPosition,
            localTime: req.body.localTime || null,
            signal,
          });
          const { contentToSign, ...sessionPdf } = prepared;
          const sessionId = sessions.create(
            {
              ...sessionPdf,
              ownerKey,
              existingSignatures: source.existingSignatures,
              expectedCertificateSha256: signer.certificateSha256,
              downloadName:
                req.body.sourceName || !source.downloadName
                  ? createDownloadName(req.body.sourceName)
                  : source.downloadName,
            },
            ownerKey,
          );
          return { prepared, contentToSign, sessionId };
        },
        {
          key: `prepare:${req.ip}`,
          signal: res.locals.requestSignal,
        },
      );
      const { prepared, contentToSign, sessionId } = result;
      res.json({
        ok: true,
        sessionId,
        contentToSignBase64: contentToSign.toString('base64'),
        byteRange: prepared.byteRange,
        placeholderLength: prepared.placeholderLength,
        note: 'PDF prepared for detached CMS signature (PAdES / ETSI.CAdES.detached).',
      });
    } catch (error) {
      if (shouldSkipResponse(res, error)) return;
      sendSafeError(req, res, createOperationError(error), 'prepare');
    }
  });

  router.post('/complete', observeRequest('complete'), completeRateLimit, async (req, res) => {
    try {
      validateCompleteBody(req.body);
      const { sessionId, cmsSignatureBase64 } = req.body;
      const decodedCms = decodeCmsBase64(cmsSignatureBase64);
      const completed = await operationQueue.run(
        async (signal) => {
          const session = sessions.getPrepared(sessionId);
          if (!session) {
            throw new HttpError(
              404,
              'SESSION_NOT_FOUND',
              'Сессия подписания не найдена или истекла.',
            );
          }
          try {
            if (decodedCms.length * 2 > session.placeholderLength) {
              throw new HttpError(
                400,
                'CMS_TOO_LARGE',
                'Размер CMS-подписи превышает допустимый лимит.',
                {
                  decodedBytes: decodedCms.length,
                  placeholderLength: session.placeholderLength,
                },
              );
            }

            let normalizedCmsSignatureBase64;
            let normalizedCms;
            let integrity;
            try {
              normalizedCmsSignatureBase64 = await normalizeCmsSignatureBase64(
                decodedCms.toString('base64'),
                { signal },
              );
              normalizedCms = decodeCmsBase64(normalizedCmsSignatureBase64);
              if (normalizedCms.length * 2 > session.placeholderLength) {
                throw new CmsVerificationError('CMS_EXCEEDS_PLACEHOLDER');
              }
              integrity = await verifyCmsSignature({
                cmsDer: normalizedCms,
                content: signedContent(session),
                expectedCertificateSha256: session.expectedCertificateSha256,
                signal,
              });
            } catch (error) {
              if (error instanceof CmsVerificationError || error instanceof HttpError) {
                throw createCmsIntegrityError(error);
              }
              throw error;
            }

            const signedPdf = embedCmsSignature({
              preparedPdf: session.preparedPdf,
              byteRange: session.byteRange,
              cmsBase64: normalizedCmsSignatureBase64,
              placeholderLength: session.placeholderLength,
            });

            let embeddedIntegrity;
            try {
              embeddedIntegrity = await verifyEveryEmbeddedSignature(signedPdf, {
                embedded: [
                  ...session.existingSignatures,
                  { byteRange: session.byteRange, timestamp: false },
                ],
                expectedLastCertificateSha256: session.expectedCertificateSha256,
                signal,
              });
            } catch (error) {
              if (error instanceof CmsVerificationError) {
                throw createCmsIntegrityError(error);
              }
              throw error;
            }

            const storedResult = await results.save(
              signedPdf,
              session.downloadName,
              session.ownerKey,
            );
            sessions.complete(sessionId);
            return {
              storedResult,
              integrity,
              embeddedIntegrity,
            };
          } catch (error) {
            const retryable =
              error instanceof StorageLimitError
              || (error instanceof HttpError
                && ['CMS_INTEGRITY_FAILED', 'CMS_TOO_LARGE'].includes(error.code));
            if (!retryable) sessions.fail(sessionId);
            throw error;
          }
        },
        {
          key: `complete:${sessionId}`,
          signal: res.locals.requestSignal,
        },
      );
      return res.json({
        ok: true,
        signedPdfUrl: `./api/results/${completed.storedResult.previewToken}`,
        downloadUrl: `./api/results/${completed.storedResult.downloadToken}`,
        downloadName: completed.storedResult.downloadName,
        resultExpiresAt: new Date(completed.storedResult.expiresAt).toISOString(),
        verification: createVerificationResult(completed.integrity, completed.embeddedIntegrity),
      });
    } catch (error) {
      if (shouldSkipResponse(res, error)) return;
      return sendSafeError(req, res, createOperationError(error), 'complete');
    }
  });

  return router;
}

module.exports = {
  createSigningRouter,
  createVerificationResult,
};
