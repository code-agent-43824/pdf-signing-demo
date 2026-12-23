const crypto = require('node:crypto');
const express = require('express');
const { HttpError } = require('./http/validation');
const { sendSafeError } = require('./http/errors');
const { createHealthRouter } = require('./routes/health');
const { createPublicRouter } = require('./routes/public');
const { createResultsRouter } = require('./routes/results');
const { createSigningRouter } = require('./routes/signing');

// The Firefox build of the Rutoken plugin adapter extension injects its page
// API as two inline scripts; only their exact bytes are allowed. See
// docs/VENDOR_ASSETS.md for provenance and the update procedure.
const RUTOKEN_FIREFOX_EXTENSION_SCRIPT_HASHES = [
  "'sha256-5epwHySnl/2Nz+M21+GuQjeIXDsN4lByEHvdC9H8YNE='",
  "'sha256-5MyJ6ld/sjredewMYpOCTA4w1kqSSaYMzhVMWJECZ8o='",
];
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  `script-src 'self' chrome-extension: ${RUTOKEN_FIREFOX_EXTENSION_SCRIPT_HASHES.join(' ')}`,
  "script-src-attr 'none'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self' blob: cpnp-js-call:",
  "object-src 'self'",
  "media-src 'none'",
  "manifest-src 'none'",
  "worker-src 'self' blob:",
].join('; ');
const PERMISSIONS_POLICY = [
  'camera=()',
  'display-capture=()',
  'geolocation=()',
  'microphone=()',
  'payment=()',
  'usb=()',
  'serial=()',
  'hid=()',
].join(', ');

function createApplication({
  basePath,
  completeRateLimiter,
  documentRateLimiter,
  documents,
  formPdfName,
  formPdfPath,
  metrics,
  operationQueue,
  ownerKeyForRequest,
  prepareRateLimiter,
  previewRateLimiter,
  publicDir,
  results,
  resultsDir,
  sessions,
  stampConfiguration,
}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store, private, max-age=0',
      Pragma: 'no-cache',
      Expires: '0',
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': PERMISSIONS_POLICY,
    });
    next();
  });
  app.use((_req, res, next) => {
    const requestId = crypto.randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    next();
  });
  app.use((req, res, next) => {
    const controller = new AbortController();
    const abortRequest = () => controller.abort();
    req.once('aborted', abortRequest);
    res.once('close', () => {
      if (!res.writableEnded) abortRequest();
    });
    res.locals.requestSignal = controller.signal;
    next();
  });
  app.use((req, res, next) => {
    if (req.method === 'POST' && !req.is('application/json')) {
      return sendSafeError(
        req,
        res,
        new HttpError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Для этого запроса требуется Content-Type: application/json.',
        ),
      );
    }
    return next();
  });
  app.use(
    express.json({
      limit: '15mb',
      strict: true,
    }),
  );

  const router = express.Router();
  router.use(
    '/health',
    createHealthRouter({
      documents,
      metrics,
      operationQueue,
      results,
      resultsDir,
      sessions,
      stampConfiguration,
    }),
  );
  router.use(
    createPublicRouter({
      formPdfName,
      formPdfPath,
      // As often as a preview: the settings are checked before one.
      stampCheckRateLimiter: previewRateLimiter,
      stampConfiguration,
    }),
  );
  router.use('/api/results', createResultsRouter({ results }));
  router.use(
    '/api/sign',
    createSigningRouter({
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
    }),
  );
  router.use('/api', (req, res) => {
    sendSafeError(req, res, new HttpError(404, 'NOT_FOUND', 'Такого адреса API нет.'));
  });
  router.use(
    express.static(publicDir, {
      extensions: ['html'],
      // The page's own files are public: the browser may keep them, but asks
      // each time whether they have changed, so a release is seen at once.
      setHeaders: (res) => {
        res.set('Cache-Control', 'no-cache');
        res.removeHeader('Pragma');
        res.removeHeader('Expires');
      },
    }),
  );
  app.use(basePath, router);
  app.use((error, req, res, _next) => {
    if (error?.type === 'entity.too.large') {
      return sendSafeError(
        req,
        res,
        new HttpError(413, 'REQUEST_TOO_LARGE', 'Размер запроса превышает допустимый лимит.'),
      );
    }
    if (error instanceof SyntaxError && error?.type === 'entity.parse.failed') {
      return sendSafeError(
        req,
        res,
        new HttpError(400, 'INVALID_JSON', 'Передан некорректный JSON.'),
      );
    }
    // The other refusals of Express and its parsers: an unknown charset or
    // encoding, a broken body, a malformed percent escape in the address.
    if (error?.status === 415) {
      return sendSafeError(
        req,
        res,
        new HttpError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Кодировка или сжатие запроса не поддерживается.',
        ),
      );
    }
    if (error?.status === 400) {
      return sendSafeError(req, res, new HttpError(400, 'INVALID_REQUEST', 'Некорректный запрос.'));
    }
    return sendSafeError(req, res, error);
  });

  return app;
}

module.exports = { createApplication };
