const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const MODULE_DIR = path.resolve(__dirname, '..', 'public', 'modules');

function loadBrowserModules(names) {
  const window = {};
  const context = vm.createContext({ window });
  for (const name of names) {
    vm.runInContext(fs.readFileSync(path.join(MODULE_DIR, name), 'utf8'), context);
  }
  return window;
}

function loadBrowserModule(name) {
  return loadBrowserModules([name]);
}

function certificateWithPublicKeyOid(oidHex) {
  const der = (tag, content) => {
    const length = content.length;
    return Buffer.concat([Buffer.from([tag, length]), content]);
  };
  const empty = der(0x30, Buffer.alloc(0));
  const spki = der(
    0x30,
    Buffer.concat([der(0x30, der(0x06, Buffer.from(oidHex, 'hex'))), der(0x03, Buffer.from([0]))]),
  );
  const tbs = der(
    0x30,
    Buffer.concat([der(0x02, Buffer.from([1])), empty, empty, empty, empty, spki]),
  );
  return der(0x30, Buffer.concat([tbs, empty, der(0x03, Buffer.from([0]))])).toString('base64');
}

test('document upload reports progress through XMLHttpRequest with the same request', async () => {
  const window = loadBrowserModule('api-client.js');
  const requests = [];
  class FakeRequest {
    constructor() {
      this.listeners = {};
      this.uploadListeners = {};
      this.headers = {};
      this.upload = {
        addEventListener: (type, callback) => {
          this.uploadListeners[type] = callback;
        },
      };
      requests.push(this);
    }
    open(method, url) {
      Object.assign(this, { method, url });
    }
    setRequestHeader(name, value) {
      this.headers[name] = value;
    }
    addEventListener(type, callback) {
      this.listeners[type] = callback;
    }
    send(body) {
      this.body = body;
    }
    answer(status, text) {
      Object.assign(this, { status, responseText: text });
      this.listeners.load();
    }
  }
  window.XMLHttpRequest = FakeRequest;
  const client = window.PdfSigningApi.createApiClient(async () => {
    throw new Error('fetch must not be used when progress is asked for');
  });
  const progress = [];
  const done = client.uploadDocument(
    { pdfBase64: 'JVBERg==', sourceName: 'a.pdf' },
    { onProgress: (share) => progress.push(share) },
  );
  const request = requests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, './api/sign/document');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(request.body), { pdfBase64: 'JVBERg==', sourceName: 'a.pdf' });
  request.uploadListeners.progress({ lengthComputable: true, loaded: 25, total: 100 });
  request.uploadListeners.progress({ lengthComputable: false, loaded: 50, total: 0 });
  request.answer(200, JSON.stringify({ ok: true, documentId: 'id-1' }));
  assert.equal((await done).documentId, 'id-1');
  assert.deepEqual(progress, [0.25, null]);

  const refused = client.uploadDocument({}, { onProgress() {} });
  requests[1].answer(400, JSON.stringify({ ok: false, code: 'PDF_INVALID', message: 'Не PDF.' }));
  await assert.rejects(
    refused,
    (error) => error.message === 'Не PDF.' && error.code === 'PDF_INVALID',
  );

  const lost = client.uploadDocument({}, { onProgress() {} });
  requests[2].listeners.error();
  await assert.rejects(lost, (error) => error.code === 'NETWORK_ERROR');

  // Without onProgress the upload stays on fetch.
  const calls = [];
  const plain = window.PdfSigningApi.createApiClient(async (url) => {
    calls.push(url);
    return { ok: true, json: async () => ({ ok: true }) };
  });
  await plain.uploadDocument({});
  assert.deepEqual(calls, ['./api/sign/document']);
  assert.equal(requests.length, 3);
});

test('frontend API client preserves endpoints, JSON requests and safe errors', async () => {
  const { PdfSigningApi } = loadBrowserModule('api-client.js');
  const calls = [];
  const client = PdfSigningApi.createApiClient(async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ ok: true, url }) };
  });

  await client.loadStampConfig();
  await client.loadFonts();
  await client.prepare({ value: 'prepare' });
  await client.complete({ value: 'complete' });

  assert.deepEqual(
    calls.map(({ url }) => url),
    ['./api/stamp-config', './api/fonts', './api/sign/prepare', './api/sign/complete'],
  );
  assert.equal(calls[0].options, undefined);
  assert.equal(calls[2].options.method, 'POST');
  assert.equal(calls[2].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[2].options.body), { value: 'prepare' });

  const failing = PdfSigningApi.createApiClient(async () => ({
    ok: false,
    json: async () => ({ ok: false, message: 'safe failure' }),
  }));
  await assert.rejects(failing.loadFonts(), /^Error: safe failure$/);

  const rejected = PdfSigningApi.createApiClient(async () => ({
    ok: false,
    json: async () => ({
      ok: false,
      code: 'CMS_INTEGRITY_FAILED',
      reason: 'CONTENT_DIGEST_MISMATCH',
      message: 'CMS-подпись не прошла обязательную проверку целостности.',
      requestId: 'request-id',
    }),
  }));
  await assert.rejects(rejected.complete({}), (error) => {
    assert.equal(
      error.message,
      'CMS-подпись не прошла обязательную проверку целостности. '
        + 'Код причины: CONTENT_DIGEST_MISMATCH.',
    );
    assert.equal(error.code, 'CMS_INTEGRITY_FAILED');
    assert.equal(error.reason, 'CONTENT_DIGEST_MISMATCH');
    assert.equal(error.requestId, 'request-id');
    return true;
  });
});

test('PDF upload rejects oversized and non-PDF bytes before signing', async () => {
  const { PdfSigningPdfUpload: upload } = loadBrowserModule('pdf-upload.js');
  const file = (bytes, size = bytes.length) => ({
    size,
    slice: (_start, end) => ({
      arrayBuffer: async () => Uint8Array.from(bytes.subarray(0, end)).buffer,
    }),
  });
  await upload.validate(file(Buffer.from('%PDF-1.7')));
  await assert.rejects(upload.validate(file(Buffer.from('%PDF-'), 10 * 1024 * 1024 + 1)), /10 МиБ/);
  await assert.rejects(upload.validate(file(Buffer.from('not a pdf'))), /не PDF-файл/);
});

test('certificate helpers preserve date, key-usage and DN boundaries', () => {
  const { PdfSigningCertificates: certificates } = loadBrowserModule('certificates.js');
  const now = Date.parse('2026-08-24T09:00:00Z');

  assert.equal(
    certificates.isCertificateDateWindowValid('2026-08-23T09:00:00Z', '2026-08-25T09:00:00Z', now),
    true,
  );
  assert.equal(
    certificates.isCertificateDateWindowValid('2026-08-23T09:00:00Z', '2026-08-24T09:00:00Z', now),
    false,
  );
  assert.equal(
    certificates.isSigningKeyUsageAllowed({
      present: true,
      digitalSignature: false,
      nonRepudiation: false,
    }),
    false,
  );
  assert.deepEqual(
    Array.from(
      certificates.collectKeyUsageTokens({
        digitalSignature: true,
        nested: ['keyEncipherment'],
      }),
    ),
    ['digitalSignature', 'keyEncipherment'],
  );
  assert.equal(
    certificates.getCertificateCommonName('CN="Иванов, Иван", O=Компания'),
    'Иванов, Иван',
  );
  assert.equal(certificates.getCertificateIssuerLabel('OU=УЦ, O=Организация'), 'Организация');
  // The issuer of the CryptoPro test CA as the plugin reports it (check of
  // 2026-12-04): a quoted value keeps a quote mark as two.
  const testCaIssuer =
    'CN="Тестовый УЦ ООО ""КРИПТО-ПРО""", O="ООО ""КРИПТО-ПРО""", L=Москва, C=RU';
  assert.equal(
    certificates.getCertificateIssuerLabel(testCaIssuer),
    'Тестовый УЦ ООО "КРИПТО-ПРО"',
  );
  assert.deepEqual(
    { ...certificates.parseDistinguishedName(testCaIssuer) },
    { CN: 'Тестовый УЦ ООО "КРИПТО-ПРО"', O: 'ООО "КРИПТО-ПРО"', L: 'Москва', C: 'RU' },
  );
  assert.equal(
    certificates.getCertificateCommonName('CN="Иванов ""Иван""", O=Компания'),
    'Иванов "Иван"',
  );

  const skipped = certificates.createSkippedCounter();
  assert.equal(certificates.describeSkippedCertificates(skipped.counts), '');
  assert.equal(certificates.describeSkippedCertificates(undefined), '');
  skipped.onSkipped('keyUsage');
  skipped.onSkipped('validity');
  skipped.onSkipped('validity');
  assert.deepEqual({ ...skipped.counts }, { keyUsage: 1, validity: 2 });
  assert.equal(
    certificates.describeSkippedCertificates(skipped.counts),
    'Не показаны: срок действия истёк или не начался\u00a0—\u00a02, не предназначен для подписи\u00a0—\u00a01.',
  );
});

test('Rutoken PIN dialog preserves letters and takes only 6 to 32 characters', async () => {
  const window = loadBrowserModule('dialogs.js');
  const elements = new Map();
  const node = () => ({
    value: '',
    textContent: '',
    dataset: {},
    listeners: {},
    classList: { add() {}, remove() {} },
    addEventListener(name, callback) {
      this.listeners[name] = callback;
    },
    focus() {},
    remove() {
      this.removed = true;
    },
    querySelectorAll() {
      return [elements.get('#rutokenPinInput')];
    },
  });
  for (const id of [
    '.dialog-backdrop',
    '#rutokenPinForm',
    '#rutokenPinInput',
    '#rutokenPinError',
    '#confirmRutokenPin',
    '#cancelRutokenPin',
  ])
    elements.set(id, node());
  const fragment = {
    querySelector(selector) {
      return elements.get(selector);
    },
    querySelectorAll() {
      return [];
    },
  };
  const document = {
    getElementById() {
      return {
        content: {
          cloneNode() {
            return fragment;
          },
        },
      };
    },
    body: { appendChild() {} },
  };
  window.requestAnimationFrame = (callback) => callback();
  const dialogs = window.PdfSigningDialogs.createDialogManager(document);
  const input = elements.get('#rutokenPinInput');
  const confirm = elements.get('#confirmRutokenPin');

  const fullPin = dialogs.openPin();
  input.value = 'Demo2026pin';
  input.listeners.input();
  assert.equal(input.value, 'Demo2026pin');
  confirm.listeners.click();
  assert.equal(await fullPin, 'Demo2026pin');
  assert.equal(input.value, '');

  // Enter in the PIN field submits like «Продолжить». The result is read
  // after one microtask, so a broken handler fails here instead of hanging.
  let enteredPin = null;
  dialogs.openPin().then((pin) => {
    enteredPin = pin;
  });
  input.value = 'Enter2026pin';
  input.listeners.input();
  let enterDefaultPrevented = false;
  input.listeners.keydown({
    key: 'Enter',
    preventDefault() {
      enterDefaultPrevented = true;
    },
  });
  await Promise.resolve();
  assert.equal(enteredPin, 'Enter2026pin');
  assert.equal(enterDefaultPrevented, true);
  assert.equal(input.value, '');

  // A keyboard's «Go» can submit the form without an Enter keydown: the
  // form never navigates and the PIN is taken once.
  let submittedPin = null;
  dialogs.openPin().then((pin) => {
    submittedPin = pin;
  });
  input.value = 'Submit2026pin';
  input.listeners.input();
  let submitDefaultPrevented = false;
  elements.get('#rutokenPinForm').listeners.submit({
    preventDefault() {
      submitDefaultPrevented = true;
    },
  });
  await Promise.resolve();
  assert.equal(submittedPin, 'Submit2026pin');
  assert.equal(submitDefaultPrevented, true);
  assert.equal(input.value, '');

  // Owner decision 2026-12-21: no override for a PIN outside 6 to 32
  // characters, however many times «Продолжить» is pressed.
  let outOfRangePin = null;
  dialogs.openPin().then((pin) => {
    outOfRangePin = pin;
  });
  for (const value of ['', '12345', 'x'.repeat(33)]) {
    input.value = value;
    input.listeners.input();
    confirm.listeners.click();
    confirm.listeners.click();
    await Promise.resolve();
    assert.equal(outOfRangePin, null);
    assert.equal(
      elements.get('#rutokenPinError').textContent,
      'PIN-код Рутокена — от 6 до 32 символов.',
    );
    assert.equal(input.value, value);
  }
  for (const value of ['123456', 'y'.repeat(32)]) {
    input.value = value;
    input.listeners.input();
    confirm.listeners.click();
    await Promise.resolve();
    assert.equal(outOfRangePin, value);
    outOfRangePin = null;
    dialogs.openPin().then((pin) => {
      outOfRangePin = pin;
    });
  }
  dialogs.close();

  const cancelledPin = dialogs.openPin();
  input.value = 'secret';
  elements.get('#cancelRutokenPin').listeners.click();
  await assert.rejects(cancelledPin, (error) => error.code === 'USER_CANCELLED');
  assert.equal(input.value, '');

  for (const id of [
    '#confirmationDocumentName',
    '#confirmationDocumentDigest',
    '#confirmationCertificateName',
    '#confirmationCertificateFingerprint',
    '#confirmSigning',
    '#cancelSigning',
  ])
    elements.set(id, node());
  const cancelledSigning = dialogs.openSigningConfirmation({
    documentName: 'test.pdf',
    documentDigest: 'digest',
    certificate: { label: 'Test' },
  });
  assert.equal(elements.get('#confirmationCertificateFingerprint').textContent, '—');
  elements.get('#cancelSigning').listeners.click();
  await assert.rejects(cancelledSigning, (error) => error.code === 'USER_CANCELLED');

  // Both plugins show one fingerprint format: uppercase hex, no separators.
  const separatedSigning = dialogs.openSigningConfirmation({
    documentName: 'test.pdf',
    documentDigest: 'digest',
    certificate: { label: 'Test', thumbprint: '2a:cc:d9 41' },
  });
  assert.equal(elements.get('#confirmationCertificateFingerprint').textContent, '2ACCD941');
  elements.get('#cancelSigning').listeners.click();
  await assert.rejects(separatedSigning, (error) => error.code === 'USER_CANCELLED');
});

test('CryptoPro adapter builds detached CAdES-BES from the prepared digest', async () => {
  const { PdfSigningCryptoPro: adapter } = loadBrowserModules([
    'certificates.js',
    'cryptopro-adapter.js',
  ]);
  const calls = [];
  const objects = {
    'CAdESCOM.HashedData': {
      propset_Algorithm(value) {
        calls.push(['algorithm', value]);
      },
      propset_DataEncoding(value) {
        calls.push(['encoding', value]);
      },
      async Hash(value) {
        calls.push(['hash', value]);
      },
    },
    'CAdESCOM.CPSigner': {
      propset_Certificate(value) {
        calls.push(['certificate', value]);
      },
    },
    'CAdESCOM.CadesSignedData': {
      async SignHash(hashedData, signer, type) {
        calls.push(['sign', hashedData, signer, type]);
        return '-----BEGIN CMS-----\nYWJj\n-----END CMS-----';
      },
    },
  };
  const plugin = {
    CADESCOM_HASH_ALGORITHM_CP_GOST_3411_2012_256: 101,
    CADESCOM_BASE64_TO_BINARY: 1,
    CADESCOM_CADES_BES: 7,
    async CreateObjectAsync(name) {
      return objects[name];
    },
  };

  const result = await adapter.sign(
    plugin,
    {
      algorithm: 'ГОСТ Р 34.10-2012 256',
      label: 'Тест',
      certificate: { id: 'certificate' },
    },
    'digest-base64',
  );

  assert.equal(result, 'YWJj');
  assert.deepEqual(
    calls.map(([name]) => name),
    ['algorithm', 'encoding', 'hash', 'certificate', 'sign'],
  );
  assert.equal(calls[0][1], 101);
  assert.equal(calls[2][1], 'digest-base64');
  assert.equal(calls[4][3], 7);
});

test('CryptoPro password cancel is a user cancel, any other signing error is not', async () => {
  const { PdfSigningCryptoPro: adapter } = loadBrowserModules([
    'certificates.js',
    'cryptopro-adapter.js',
  ]);
  const signWithError = (failure, getLastError) =>
    adapter.sign(
      {
        ...(getLastError ? { getLastError } : {}),
        async CreateObjectAsync(name) {
          if (name === 'CAdESCOM.HashedData') return { async Hash() {} };
          if (name === 'CAdESCOM.CPSigner') return {};
          return {
            async SignHash() {
              throw failure;
            },
          };
        },
      },
      { algorithm: 'ГОСТ Р 34.10-2012 256', label: 'Тест', certificate: {} },
      'digest-base64',
    );
  const isCancel = (error) => error.code === 'USER_CANCELLED';

  // The text of CSP 5.0.13800; the plugin may keep it out of error.message.
  const cancelled = 'The action was cancelled by the user. (0x8010006E)';
  await assert.rejects(signWithError(new Error(cancelled)), isCancel);
  await assert.rejects(
    signWithError(new Error('failed'), () => cancelled),
    isCancel,
  );

  const failure = new Error('Keyset does not exist (0x80090016)');
  await assert.rejects(signWithError(failure), (error) => error === failure);
});

test('CryptoPro offers only usable store certificates and counts the hidden ones', async () => {
  const window = loadBrowserModules(['certificates.js', 'cryptopro-adapter.js']);
  const day = 24 * 60 * 60 * 1000;
  const certificate = (name, overrides = {}) => ({
    SubjectName: `CN=${name}`,
    IssuerName: 'CN=Test CA',
    Thumbprint: `${name}-thumbprint`,
    SerialNumber: `${name}-serial`,
    ValidFromDate: new Date(Date.now() - day).toISOString(),
    ValidToDate: new Date(Date.now() + day).toISOString(),
    HasPrivateKey: true,
    KeyUsage: { IsPresent: true, IsDigitalSignatureEnabled: true, IsNonRepudiationEnabled: false },
    async PublicKey() {
      return { Algorithm: { FriendlyName: 'ГОСТ Р 34.10-2012 256' } };
    },
    ...overrides,
  });
  const unreadable = certificate('unreadable');
  Object.defineProperty(unreadable, 'HasPrivateKey', {
    get() {
      throw new Error('store error');
    },
  });
  const store = [
    certificate('usable', { IssuerName: 'CN="Тестовый УЦ ООО ""КРИПТО-ПРО""", C=RU' }),
    certificate('expired', { ValidToDate: new Date(Date.now() - day).toISOString() }),
    certificate('future', { ValidFromDate: new Date(Date.now() + day).toISOString() }),
    certificate('keyless', { HasPrivateKey: false }),
    certificate('encipher', {
      KeyUsage: {
        IsPresent: true,
        IsDigitalSignatureEnabled: false,
        IsNonRepudiationEnabled: false,
      },
    }),
    unreadable,
  ];
  const plugin = {
    async CreateObjectAsync(name) {
      assert.equal(name, 'CAdESCOM.Store');
      return {
        Certificates: {
          Count: store.length,
          async Item(index) {
            return store[index - 1];
          },
        },
        async Open() {},
        async Close() {},
      };
    },
  };

  const skipped = window.PdfSigningCertificates.createSkippedCounter();
  const offered = await window.PdfSigningCryptoPro.enumerateCertificates(plugin, skipped);
  assert.deepEqual(
    Array.from(offered, (item) => item.label),
    ['usable'],
  );
  assert.equal(offered[0].issuerLabel, 'Тестовый УЦ ООО "КРИПТО-ПРО"');
  assert.deepEqual(
    { ...skipped.counts },
    { validity: 2, privateKey: 1, keyUsage: 1, unreadable: 1 },
  );
  assert.equal(
    window.PdfSigningCertificates.describeSkippedCertificates(skipped.counts),
    'Не показаны: срок действия истёк или не начался\u00a0—\u00a02, не предназначен для подписи\u00a0—\u00a01, нет закрытого ключа\u00a0—\u00a01, не удалось прочитать\u00a0—\u00a01.',
  );
  assert.deepEqual(
    Array.from(
      await window.PdfSigningCryptoPro.enumerateCertificates(plugin),
      (item) => item.label,
    ),
    ['usable'],
  );
});

test('CryptoPro environment owns plugin discovery, diagnostics and certificate refresh', async () => {
  const window = loadBrowserModules(['certificates.js', 'cryptopro-adapter.js']);
  const diagnostics = new Map();
  const plugin = {
    async CreateObjectAsync(name) {
      if (name === 'CAdESCOM.About') return { CSPVersion: '5.0' };
      if (name === 'CAdESCOM.Store') {
        // One store certificate that cannot be read: counted, not offered.
        return {
          Certificates: {
            Count: 1,
            async Item() {
              return {
                SubjectName: 'CN=unreadable',
                IssuerName: 'CN=Test CA',
                Thumbprint: 'unreadable-thumbprint',
                SerialNumber: 'unreadable-serial',
                get ValidFromDate() {
                  throw new Error('store error');
                },
              };
            },
          },
          async Open() {},
          async Close() {},
        };
      }
      throw new Error(`Unexpected object: ${name}`);
    },
  };
  window.cadesplugin = plugin;
  let scriptLoads = 0;
  const environment = window.PdfSigningCryptoPro.createEnvironment({
    async loadScript() {
      scriptLoads += 1;
      // What cadesplugin_api.js does once the extension's script has loaded.
      window.cadesplugin_extension_loaded_callback();
    },
    setDiagnostic(key, state, text) {
      diagnostics.set(key, { state, text });
    },
  });

  const snapshot = await environment.initialize();

  assert.equal(scriptLoads, 1);
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.client, plugin);
  assert.deepEqual(Array.from(snapshot.certificates), []);
  assert.deepEqual({ ...snapshot.skippedCertificates }, { unreadable: 1 });
  assert.deepEqual(diagnostics.get('extension'), { state: 'ready', text: 'доступно' });
  assert.deepEqual(diagnostics.get('plugin'), { state: 'ready', text: 'доступно' });
  assert.deepEqual(diagnostics.get('csp'), { state: 'ready', text: '5.0' });
  assert.equal(
    environment.isOperational({
      client: plugin,
      diagnostics: Object.fromEntries(diagnostics),
    }),
    true,
  );
});

test('CryptoPro CSP version is awaited through the async plugin API', async () => {
  const window = loadBrowserModules(['certificates.js', 'cryptopro-adapter.js']);
  const diagnostics = new Map();
  // In the async CAdES API every method returns a Promise, the version
  // object's toString() included.
  const plugin = {
    async CreateObjectAsync(name) {
      if (name === 'CAdESCOM.About') {
        return {
          async CSPVersion() {
            return { toString: async () => '5.0.13000' };
          },
        };
      }
      if (name === 'CAdESCOM.Store') {
        return { Certificates: { Count: 0 }, async Open() {}, async Close() {} };
      }
      throw new Error(`Unexpected object: ${name}`);
    },
  };
  window.cadesplugin = plugin;
  const environment = window.PdfSigningCryptoPro.createEnvironment({
    async loadScript() {},
    setDiagnostic(key, state, text) {
      diagnostics.set(key, { state, text });
    },
  });

  await environment.initialize();

  assert.deepEqual(diagnostics.get('csp'), { state: 'ready', text: '5.0.13000' });
});

test('CryptoPro diagnostics tell a missing extension from a missing plugin or CSP', async () => {
  const setUp = (loadScript) => {
    const window = loadBrowserModules(['certificates.js', 'cryptopro-adapter.js']);
    const diagnostics = new Map();
    const environment = window.PdfSigningCryptoPro.createEnvironment({
      loadScript: () => loadScript(window),
      setDiagnostic(key, state, text) {
        diagnostics.set(key, { state, text });
      },
    });
    const states = () =>
      Object.fromEntries(
        [...diagnostics].map(([key, { state, text }]) => [key, `${state}: ${text}`]),
      );
    return { environment, states, window };
  };

  // The loader alone proves nothing: without the extension hook the plugin was
  // never reached, so only the extension is reported missing.
  const withoutExtension = setUp(async (window) => {
    window.cadesplugin = Promise.reject('Плагин недоступен');
  });
  await assert.rejects(withoutExtension.environment.initialize(), (error) => {
    assert.equal(
      withoutExtension.environment.describeError(error),
      'Не найдено расширение CryptoPro для браузера: установите или включите его.',
    );
    return true;
  });
  assert.deepEqual(withoutExtension.states(), {
    extension: 'error: не найдено',
    plugin: 'pending: не проверен',
    csp: 'pending: не проверен',
  });

  const withoutPlugin = setUp(async (window) => {
    window.cadesplugin_extension_loaded_callback();
    window.cadesplugin = Promise.reject(new Error('Истекло время ожидания загрузки плагина'));
  });
  await assert.rejects(withoutPlugin.environment.initialize(), /Истекло время ожидания/);
  assert.deepEqual(withoutPlugin.states(), {
    extension: 'ready: доступно',
    plugin: 'error: недоступен',
    csp: 'pending: не проверен',
  });
  // The loader settles once: a repeated check still knows the extension loaded.
  await assert.rejects(withoutPlugin.environment.initialize(), /Истекло время ожидания/);
  assert.equal(withoutPlugin.states().extension, 'ready: доступно');

  const storeFailure = setUp(async (window) => {
    window.cadesplugin_extension_loaded_callback();
    window.cadesplugin = {
      async CreateObjectAsync(name) {
        if (name === 'CAdESCOM.About') return { CSPVersion: '5.0' };
        throw new Error('store error');
      },
    };
  });
  await assert.rejects(storeFailure.environment.initialize(), /store error/);
  assert.deepEqual(storeFailure.states(), {
    extension: 'ready: доступно',
    plugin: 'ready: доступно',
    csp: 'error: недоступен',
  });

  const loaderFailure = setUp(async () => {
    throw new Error('Не удалось загрузить скрипт cryptopro.');
  });
  await assert.rejects(loaderFailure.environment.initialize(), /Не удалось загрузить скрипт/);
  assert.deepEqual(loaderFailure.states(), {
    extension: 'pending: не проверено',
    plugin: 'error: недоступен',
    csp: 'pending: не проверен',
  });
});

test('aborted CryptoPro initialization stops waiting and silences the vendor overlay', async () => {
  const window = loadBrowserModules(['certificates.js', 'cryptopro-adapter.js']);
  const diagnostics = new Map();
  const environment = window.PdfSigningCryptoPro.createEnvironment({
    async loadScript() {},
    setDiagnostic(key, state, text) {
      diagnostics.set(key, { state, text });
    },
  });

  window.cadesplugin = new Promise(() => {});
  const waitingForPlugin = new AbortController();
  const waiting = environment.initialize({ signal: waitingForPlugin.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(window.cadesplugin_skip_extension_install, false);

  waitingForPlugin.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(window.cadesplugin_skip_extension_install, true);
  assert.deepEqual(diagnostics.get('plugin'), { state: 'pending', text: 'Проверка…' });

  const created = [];
  const queryingCsp = new AbortController();
  window.cadesplugin = {
    async CreateObjectAsync(name) {
      created.push(name);
      queryingCsp.abort();
      return { CSPVersion: '5.0' };
    },
  };
  await assert.rejects(environment.initialize({ signal: queryingCsp.signal }), {
    name: 'AbortError',
  });
  assert.deepEqual(created, ['CAdESCOM.About']);

  window.cadesplugin = {
    async CreateObjectAsync(name) {
      if (name === 'CAdESCOM.About') return { CSPVersion: '5.0' };
      return {
        Certificates: { Count: 0 },
        async Open() {},
        async Close() {},
      };
    },
  };
  const snapshot = await environment.initialize({ signal: new AbortController().signal });
  assert.equal(snapshot.ready, true);
  assert.equal(window.cadesplugin_skip_extension_install, false);
});

test('Rutoken adapter keeps signing detached and maps provider login errors', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  window.atob = (value) => Buffer.from(value, 'base64').toString('binary');
  const { PdfSigningRutoken: adapter } = window;
  const rsaCertificate = certificateWithPublicKeyOid('2a864886f70d010101');
  const calls = [];
  const plugin = {
    DATA_FORMAT_BASE64: 'base64',
    HASH_TYPE_SHA256: 'sha256',
    errorCodes: { ALREADY_LOGGED_IN: 93 },
    async sign(...args) {
      calls.push(args);
      return '-----BEGIN CMS-----\nZGV0YWNoZWQ=\n-----END CMS-----';
    },
  };

  const result = await adapter.sign(
    plugin,
    {
      deviceId: 'device-1',
      certId: 'cert-1',
      certificateBase64: rsaCertificate,
      algorithm: 'ГОСТ',
      label: 'Тест',
    },
    'digest-base64',
  );

  assert.equal(result, 'ZGV0YWNoZWQ=');
  assert.deepEqual(calls[0].slice(0, 4), ['device-1', 'cert-1', 'digest-base64', 'base64']);
  assert.deepEqual(
    { ...calls[0][4] },
    {
      detached: true,
      addSignTime: true,
      addEssCert: true,
      rsaHashAlgorithm: 'sha256',
    },
  );
  assert.equal(adapter.isAlreadyLoggedInError(new Error('93'), plugin), true);
  assert.equal(adapter.getErrorMessage(new Error('93'), plugin), 'ALREADY_LOGGED_IN (93)');
});

test('Rutoken wrong PIN is recognised by the plugin constant and retries stay unknown when absent', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  const adapter = window.PdfSigningRutoken;
  // The value comes from the plugin; 17 is what the API reference lists.
  const plugin = { errorCodes: { PIN_INCORRECT: 17, PIN_LOCKED: 18 } };
  assert.equal(adapter.isIncorrectPinError(new Error('17'), plugin), true);
  assert.equal(adapter.isIncorrectPinError(new Error('18'), plugin), false);
  assert.equal(adapter.isIncorrectPinError(new Error('17'), {}), false);
  assert.equal(adapter.isIncorrectPinError(new Error('PIN rejected'), plugin), false);

  const answers = (pinsInfo, legacy) => ({
    TOKEN_INFO_PINS_INFO: 'pins',
    TOKEN_INFO_PIN_RETRIES_LEFT: 'legacy',
    async getDeviceInfo(_deviceId, kind) {
      return kind === 'pins' ? pinsInfo : legacy;
    },
  });
  assert.equal(await adapter.getPinRetriesLeft(answers({ retriesLeft: 2 }, null), 'd'), 2);
  assert.equal(await adapter.getPinRetriesLeft(answers({ retriesLeft: 0 }, null), 'd'), 0);
  assert.equal(await adapter.getPinRetriesLeft(answers({ retriesLeft: null }, '3'), 'd'), 3);
  assert.equal(await adapter.getPinRetriesLeft(answers({ retriesLeft: null }, null), 'd'), null);
  assert.equal(await adapter.getPinRetriesLeft(answers(undefined, ''), 'd'), null);
});

test('Rutoken signing reads public-key OID, never the subject name', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  window.atob = (value) => Buffer.from(value, 'base64').toString('binary');
  const adapter = window.PdfSigningRutoken;
  const calls = [];
  const plugin = {
    DATA_FORMAT_BASE64: 'base64',
    HASH_TYPE_SHA256: 'sha256',
    async sign(...args) {
      calls.push(args);
      return 'YQ==';
    },
  };
  const rsa = {
    deviceId: 1,
    certId: 'rsa',
    label: 'Тестов Тест ivanov',
    certificateBase64: certificateWithPublicKeyOid('2a864886f70d010101'),
  };
  const gost = {
    deviceId: 1,
    certId: 'gost',
    label: 'rsa в имени',
    certificateBase64: certificateWithPublicKeyOid('2a85030701010101'),
  };
  assert.equal(adapter.assertSupportedAlgorithm(rsa), 'rsa');
  assert.equal(adapter.assertSupportedAlgorithm(gost), 'gost2012-256');
  assert.equal(
    adapter.assertSupportedAlgorithm({
      certificateBase64: certificateWithPublicKeyOid('2a85030701010102'),
    }),
    'gost2012-512',
  );
  assert.throws(
    () => adapter.assertSupportedAlgorithm({ certificateBase64: 'aW52YWxpZA==' }),
    /Некорректный DER/,
  );
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-signing-rutoken-oid-'));
  try {
    const key = path.join(temporary, 'key.pem');
    const cert = path.join(temporary, 'cert.der');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-subj',
        '/CN=Ordinary Name',
        '-keyout',
        key,
        '-out',
        cert,
        '-outform',
        'DER',
        '-days',
        '1',
      ],
      { stdio: 'ignore' },
    );
    assert.equal(
      adapter.assertSupportedAlgorithm({
        certificateBase64: fs.readFileSync(cert).toString('base64'),
      }),
      'rsa',
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  await adapter.sign(plugin, rsa, 'digest');
  await adapter.sign(plugin, gost, 'digest');
  assert.equal(calls[0][4].rsaHashAlgorithm, 'sha256');
  assert.equal('rsaHashAlgorithm' in calls[1][4], false);
  const unsupported = {
    ...gost,
    certificateBase64: certificateWithPublicKeyOid('2a8503070101017f'),
  };
  assert.throws(() => adapter.assertSupportedAlgorithm(unsupported), /не поддерживается/);
  await assert.rejects(adapter.sign(plugin, unsupported, 'digest'), /не поддерживается/);
  assert.equal(calls.length, 2);

  const app = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'app.js'), 'utf8');
  const login = app.match(
    /async function ensureRutokenLogin\(deviceId\) \{[\s\S]*?dialogManager\.openPin/,
  )?.[0];
  assert.ok(login.indexOf('assertSupportedAlgorithm') < login.indexOf('openPin'));
});

test('Rutoken requires a matching private key after login, before signing', async () => {
  const { PdfSigningRutoken: adapter } = loadBrowserModules([
    'certificates.js',
    'rutoken-adapter.js',
  ]);
  const certificate = { deviceId: 7, certId: 'cert-1' };
  const calls = [];
  const plugin = {
    errorCodes: { KEY_NOT_FOUND: 20 },
    async getKeyByCertificate(deviceId, certId) {
      calls.push(['lookup', deviceId, certId]);
      return 'AABB';
    },
    async enumerateKeys(deviceId, marker) {
      calls.push(['keys', deviceId, marker]);
      return ['aabb'];
    },
  };
  await adapter.assertPrivateKeyAvailable(plugin, certificate);
  assert.deepEqual(calls, [
    ['lookup', 7, 'cert-1'],
    ['keys', 7, ''],
  ]);
  plugin.enumerateKeys = async () => [];
  await assert.rejects(
    adapter.assertPrivateKeyAvailable(plugin, certificate),
    /не найден закрытый ключ/,
  );
  plugin.getKeyByCertificate = async () => {
    throw new Error('20');
  };
  await assert.rejects(
    adapter.assertPrivateKeyAvailable(plugin, certificate),
    /не найден закрытый ключ/,
  );
  await assert.rejects(
    adapter.assertPrivateKeyAvailable({}, certificate),
    /не позволяет проверить/,
  );
});

test('Rutoken offers USER, then uncategorized certificates and counts the hidden ones', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  // The plugin reports validity dates in seconds.
  const day = 24 * 60 * 60;
  const now = Math.floor(Date.now() / 1000);
  const valid = { notBefore: now - day, notAfter: now + day };
  const parsed = {
    // The shape Rutoken Plugin 4.13 returns: key usage under extensions.
    usable: {
      subject: { commonName: 'usable' },
      ...valid,
      extensions: { keyUsage: ['digitalSignature', 'nonRepudiation'], extKeyUsage: ['clientAuth'] },
    },
    expired: { subject: { commonName: 'expired' }, notBefore: now - 2 * day, notAfter: now - day },
    undated: { subject: { commonName: 'undated' } },
    encipher: {
      subject: { commonName: 'encipher' },
      ...valid,
      extensions: { keyUsage: ['keyEncipherment'] },
    },
    // Only extended key usage: no keyUsage extension, so no limit.
    both: {
      subject: { commonName: 'both' },
      ...valid,
      extensions: { extKeyUsage: ['clientAuth'] },
    },
    loose: { subject: { commonName: 'loose' }, ...valid },
    'loose-expired': {
      subject: { commonName: 'loose-expired' },
      notBefore: now - 2 * day,
      notAfter: now - day,
    },
  };
  // 'both' is reported in both categories and must be listed once, as USER.
  const byCategory = {
    1: ['usable', 'expired', 'undated', 'encipher', 'both'],
    0: ['loose', 'both', 'loose-expired'],
  };
  const categories = [];
  const plugin = {
    ENUMERATE_DEVICES_LIST: 'list',
    CERT_CATEGORY_UNSPEC: 0,
    CERT_CATEGORY_USER: 1,
    TOKEN_INFO_LABEL: 2,
    async enumerateDevices() {
      return [5];
    },
    async getDeviceInfo() {
      return 'Token 5';
    },
    async enumerateCertificates(_deviceId, category) {
      categories.push(category);
      return byCategory[category];
    },
    async getCertificate(_deviceId, certId) {
      return certId;
    },
    async parseCertificateFromString(pem) {
      return parsed[pem];
    },
  };

  const skipped = window.PdfSigningCertificates.createSkippedCounter();
  const offered = await window.PdfSigningRutoken.enumerateCertificates(plugin, skipped);
  assert.deepEqual(
    Array.from(offered, (item) => [item.label, item.category]),
    [
      ['usable', 'user'],
      ['both', 'user'],
      ['loose', 'unspec'],
    ],
  );
  assert.deepEqual(categories, [plugin.CERT_CATEGORY_USER, plugin.CERT_CATEGORY_UNSPEC]);
  assert.deepEqual({ ...skipped.counts }, { validity: 2, unreadable: 1, keyUsage: 1 });
  assert.deepEqual(
    Array.from(await window.PdfSigningRutoken.enumerateCertificates(plugin), (item) => item.label),
    ['usable', 'both', 'loose'],
  );

  // The uncategorized pass is best-effort: its errors never hide USER
  // certificates, and an unreadable uncategorized certificate is counted.
  const failingPass = {
    ...plugin,
    async enumerateCertificates(_deviceId, category) {
      if (category === plugin.CERT_CATEGORY_UNSPEC) throw new Error('unsupported category');
      return byCategory[category];
    },
  };
  assert.deepEqual(
    Array.from(
      await window.PdfSigningRutoken.enumerateCertificates(failingPass),
      (item) => item.label,
    ),
    ['usable', 'both'],
  );
  const unreadableLoose = window.PdfSigningCertificates.createSkippedCounter();
  const failingCertificate = {
    ...plugin,
    async getCertificate(_deviceId, certId) {
      if (certId === 'loose') throw new Error('read failed');
      return certId;
    },
  };
  assert.deepEqual(
    Array.from(
      await window.PdfSigningRutoken.enumerateCertificates(failingCertificate, unreadableLoose),
      (item) => item.label,
    ),
    ['usable', 'both'],
  );
  assert.deepEqual({ ...unreadableLoose.counts }, { validity: 2, unreadable: 2, keyUsage: 1 });
  // USER errors still fail the listing, as before.
  await assert.rejects(
    window.PdfSigningRutoken.enumerateCertificates({
      ...plugin,
      async getCertificate() {
        throw new Error('user read failed');
      },
    }),
    /user read failed/,
  );

  // A plugin without the UNSPEC constant is asked for USER certificates only.
  categories.length = 0;
  const { CERT_CATEGORY_UNSPEC: _unspec, ...userOnlyPlugin } = plugin;
  assert.deepEqual(
    Array.from(
      await window.PdfSigningRutoken.enumerateCertificates(userOnlyPlugin),
      (item) => item.label,
    ),
    ['usable', 'both'],
  );
  assert.deepEqual(categories, [plugin.CERT_CATEGORY_USER]);
});

test('Rutoken fingerprint is the SHA-1 of the certificate DER, never the token object ID', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  const day = 24 * 60 * 60;
  const now = Math.floor(Date.now() / 1000);
  const base64 = certificateWithPublicKeyOid('2a864886f70d010101');
  const pem = `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----`;
  const plugin = {
    CERT_CATEGORY_USER: 1,
    async enumerateDevices() {
      return [0];
    },
    async getDeviceInfo() {
      return 'token';
    },
    async enumerateCertificates() {
      return ['2a:cc:d9:41'];
    },
    async getCertificate() {
      return pem;
    },
    async parseCertificateFromString() {
      return {
        subject: { commonName: 'signer' },
        notBefore: now - day,
        notAfter: now + day,
      };
    },
  };
  const expected = crypto
    .createHash('sha1')
    .update(Buffer.from(base64, 'base64'))
    .digest('hex')
    .toUpperCase();

  window.atob = (value) => Buffer.from(value, 'base64').toString('binary');
  window.crypto = crypto.webcrypto;
  const [certificate] = await window.PdfSigningRutoken.enumerateCertificates(plugin);
  assert.equal(certificate.certId, '2a:cc:d9:41');
  assert.equal(certificate.thumbprint, expected);

  // No WebCrypto (an insecure context): no fingerprint rather than the certId.
  window.crypto = undefined;
  const [withoutCrypto] = await window.PdfSigningRutoken.enumerateCertificates(plugin);
  assert.equal(withoutCrypto.thumbprint, null);
});

test('Rutoken environment owns discovery, refresh events and debounced token monitoring', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  const diagnostics = new Map();
  const tokenEvents = [];
  const browserEvents = [];
  const documentEvents = [];
  let devices = [7];
  let monitorCallback;
  let scheduledCallback;
  const plugin = {
    valid: true,
    ENUMERATE_DEVICES_LIST: 'list',
    CERT_CATEGORY_USER: 'user',
    TOKEN_INFO_LABEL: 'label',
    async enumerateDevices() {
      return devices;
    },
    // One USER certificate without validity dates: counted, not offered.
    async enumerateCertificates() {
      return ['undated'];
    },
    async getCertificate(_deviceId, certId) {
      return certId;
    },
    async parseCertificateFromString() {
      return { subject: { commonName: 'undated' } };
    },
    async getDeviceInfo(deviceId) {
      return `Token ${deviceId}`;
    },
    tokenMonitor(callback) {
      monitorCallback = callback;
    },
  };
  window.chrome = {};
  window.addEventListener = (name) => browserEvents.push(name);
  window.rutoken = {
    ready: Promise.resolve(),
    async isExtensionInstalled() {
      return true;
    },
    async isPluginInstalled() {
      return true;
    },
    async loadPlugin() {
      return plugin;
    },
  };
  const document = {
    hidden: false,
    addEventListener(name) {
      documentEvents.push(name);
    },
  };
  const environment = window.PdfSigningRutoken.createEnvironment({
    document,
    async loadScript() {},
    onTokenEvent(event) {
      tokenEvents.push(event);
    },
    setDiagnostic(key, state, text) {
      diagnostics.set(key, { state, text });
    },
    schedule(callback) {
      scheduledCallback = callback;
      return 1;
    },
    cancelSchedule() {},
  });

  const snapshot = await environment.initialize();
  environment.bindRefreshEvents(() => {});

  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.client, plugin);
  assert.deepEqual(Array.from(snapshot.deviceIds), [7]);
  assert.deepEqual(Array.from(snapshot.tokenLabels), ['Token 7']);
  assert.deepEqual(Array.from(snapshot.certificates), []);
  assert.deepEqual({ ...snapshot.skippedCertificates }, { unreadable: 1 });
  assert.deepEqual(diagnostics.get('extension'), { state: 'ready', text: 'доступно' });
  assert.deepEqual(diagnostics.get('plugin'), { state: 'ready', text: 'доступно' });
  assert.deepEqual(diagnostics.get('token'), { state: 'ready', text: 'Token 7' });
  assert.deepEqual(browserEvents, ['focus', 'pageshow']);
  assert.deepEqual(documentEvents, ['visibilitychange']);
  assert.equal(
    environment.isOperational({
      client: plugin,
      diagnostics: Object.fromEntries(diagnostics),
    }),
    true,
  );

  devices = [];
  monitorCallback('disconnected', 7);
  await Promise.resolve();
  await scheduledCallback();

  assert.equal(tokenEvents[0].phase, 'detected');
  assert.equal(tokenEvents[1].phase, 'refreshed');
  assert.deepEqual(Array.from(tokenEvents[1].snapshot.deviceIds), []);
  assert.deepEqual(diagnostics.get('token'), {
    state: 'error',
    text: 'вставьте токен для продолжения работы',
  });

  window.rutoken.isExtensionInstalled = async () => false;
  await assert.rejects(environment.initialize(), /Не найдено расширение/);
  assert.deepEqual(diagnostics.get('extension'), { state: 'error', text: 'не найдено' });
});

// The adapter runs with the pinned rutoken-plugin.min.js in a context whose
// global object is the window, as in a browser.
function createRutokenPage({ chrome = true } = {}) {
  const vendorSource = fs.readFileSync(
    path.resolve(MODULE_DIR, '..', 'vendor', 'rutoken-plugin.min.js'),
    'utf8',
  );
  const listeners = new Set();
  const posted = [];
  const timers = new Map();
  let nextTimer = 1;
  const window = {
    Promise,
    navigator: { mimeTypes: {} },
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') listeners.delete(listener);
    },
    postMessage(data) {
      // A plain copy: objects from the vm context fail deepEqual across realms.
      posted.push(JSON.parse(JSON.stringify(data)));
      setImmediate(() => {
        for (const listener of [...listeners]) listener({ source: window, data });
      });
    },
  };
  window.window = window;
  if (chrome) window.chrome = {};
  const context = vm.createContext(window);
  for (const name of ['certificates.js', 'rutoken-adapter.js']) {
    vm.runInContext(fs.readFileSync(path.join(MODULE_DIR, name), 'utf8'), context);
  }
  const loads = [];
  const diagnostics = new Map();
  const environment = window.PdfSigningRutoken.createEnvironment({
    document: { hidden: false, addEventListener() {} },
    async loadScript(options) {
      loads.push({ ...options });
      vm.runInContext(vendorSource, context);
    },
    setDiagnostic(key, state, text) {
      diagnostics.set(key, { state, text });
    },
    schedule(callback, delay) {
      timers.set(nextTimer, { callback, delay });
      nextTimer += 1;
      return nextTimer - 1;
    },
    cancelSchedule(timer) {
      timers.delete(timer);
    },
  });
  const plugin = {
    valid: true,
    ENUMERATE_DEVICES_LIST: 'list',
    CERT_CATEGORY_USER: 'user',
    async enumerateDevices() {
      return [];
    },
    async enumerateCertificates() {
      return [];
    },
  };
  // What content.js and webpage.js of the extension's Chrome build do after
  // the page asks for initialization.
  function installContentScript() {
    window.addEventListener('message', (event) => {
      const message = event.data?.rutoken;
      if (
        message?.ext !== EXTENSION_ID
        || message.source !== 'webpage'
        || message.action !== 'initialize'
      )
        return;
      const extension = window[EXTENSION_OBJECT_ID];
      window.postMessage({
        rutoken: { ext: EXTENSION_ID, source: 'content', event: 'created', port: 'FireWyrmPort1' },
      });
      // webpage.js finishes after the wyrmhole it asked for is created.
      setImmediate(() => {
        extension.isPluginInstalled = async () => true;
        extension.loadPlugin = async () => plugin;
        delete extension.initialize;
        extension.initializePromise.resolve();
        delete extension.initializePromise;
      });
    });
  }
  function fireTimer(delay) {
    const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay);
    assert.ok(entry, `a pending ${delay} ms timer`);
    timers.delete(entry[0]);
    entry[1].callback();
  }
  return {
    diagnostics,
    environment,
    fireTimer,
    installContentScript,
    loads,
    posted,
    timers,
    window,
  };
}

const EXTENSION_OBJECT_ID = 'C3B7563B-BF85-45B7-88FC-7CFF1BD3C2DB';
const EXTENSION_ID = 'ohedcglhbbfdgaogjhcclacoccbagkjg';
const INITIALIZE_REQUEST = {
  rutoken: { ext: EXTENSION_ID, source: 'webpage', action: 'initialize' },
};

test('Rutoken environment asks content.js itself when inject.js has not run', async () => {
  const page = createRutokenPage();
  page.installContentScript();

  const snapshot = await page.environment.initialize();
  assert.equal(snapshot.ready, true);
  assert.deepEqual(page.diagnostics.get('extension'), { state: 'ready', text: 'доступно' });
  assert.deepEqual(page.diagnostics.get('plugin'), { state: 'ready', text: 'доступно' });
  assert.deepEqual(page.loads, [{ reload: false }]);
  assert.deepEqual(page.posted[0], INITIALIZE_REQUEST);
  assert.equal(page.window[EXTENSION_ID], page.window[EXTENSION_OBJECT_ID]);
  assert.equal(page.environment.isExtensionMissing(), false);
  assert.deepEqual(
    [...page.timers.values()].filter(({ delay }) => delay === 3000),
    [],
    'the answer of content.js cancels the bridge timeout',
  );
});

test('Rutoken environment reports a missing extension when content.js does not answer', async () => {
  const page = createRutokenPage();
  const initialization = page.environment.initialize();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(page.posted, [INITIALIZE_REQUEST]);
  page.fireTimer(3000);
  await assert.rejects(initialization, /Не найдено расширение/);
  assert.deepEqual(page.diagnostics.get('extension'), { state: 'error', text: 'не найдено' });
  assert.equal(page.environment.isExtensionMissing(), true);
  assert.equal(page.window[EXTENSION_OBJECT_ID], undefined);
  assert.equal(page.window[EXTENSION_ID], undefined);

  // A later initialization builds a new bridge and runs the vendor script again.
  page.installContentScript();
  const snapshot = await page.environment.initialize();
  assert.equal(snapshot.ready, true);
  assert.deepEqual(page.loads, [{ reload: false }, { reload: true }]);
  assert.equal(page.environment.isExtensionMissing(), false);
});

test('Rutoken environment keeps the object of inject.js and adds no bridge outside Chrome', async () => {
  const page = createRutokenPage();
  page.installContentScript();
  const injected = {
    initialize() {
      return new Promise((resolve) => {
        this.initializePromise = { resolve };
        page.window.postMessage(INITIALIZE_REQUEST);
      });
    },
  };
  page.window[EXTENSION_OBJECT_ID] = injected;
  assert.equal((await page.environment.initialize()).ready, true);
  assert.equal(page.window[EXTENSION_OBJECT_ID], injected);
  assert.equal(page.window[EXTENSION_ID], undefined);

  const firefox = createRutokenPage({ chrome: false });
  firefox.window.InstallTrigger = {};
  await assert.rejects(firefox.environment.initialize(), /Не найдено расширение/);
  assert.deepEqual(firefox.posted, []);
  assert.equal(firefox.window[EXTENSION_OBJECT_ID], undefined);
  assert.deepEqual(firefox.diagnostics.get('extension'), { state: 'error', text: 'не найдено' });
  assert.equal(firefox.environment.isExtensionMissing(), true);
});

test('Rutoken initialization reports an extension or plugin that never answers', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  const diagnostics = new Map();
  const timers = new Map();
  let nextTimer = 1;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  window.chrome = {};
  const environment = window.PdfSigningRutoken.createEnvironment({
    document: { hidden: false, addEventListener() {} },
    async loadScript() {},
    setDiagnostic(key, state, text) {
      diagnostics.set(key, { state, text });
    },
    schedule(callback) {
      timers.set(nextTimer, callback);
      nextTimer += 1;
      return nextTimer - 1;
    },
    cancelSchedule(timer) {
      timers.delete(timer);
    },
  });

  window.rutoken = { ready: new Promise(() => {}) };
  const waitingForExtension = environment.initialize();
  await settle();
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  await assert.rejects(waitingForExtension, /Расширение 'Адаптер Рутокен Плагина' не ответило/);
  assert.equal(timers.size, 0);
  assert.deepEqual(diagnostics.get('extension'), { state: 'error', text: 'не отвечает' });
  assert.deepEqual(diagnostics.get('plugin'), { state: 'error', text: 'недоступен' });
  assert.deepEqual(diagnostics.get('token'), { state: 'error', text: 'не найден' });

  window.rutoken = {
    ready: Promise.resolve(),
    async isExtensionInstalled() {
      return true;
    },
    async isPluginInstalled() {
      return true;
    },
    loadPlugin: () => new Promise(() => {}),
  };
  const loadingPlugin = environment.initialize();
  await settle();
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  await assert.rejects(loadingPlugin, /Рутокен Плагин не ответил/);
  assert.deepEqual(diagnostics.get('extension'), { state: 'ready', text: 'доступно' });
  assert.deepEqual(diagnostics.get('plugin'), { state: 'error', text: 'не отвечает' });
});

test('Rutoken does not call a plugin unresponsive while the tab is hidden', async () => {
  const window = loadBrowserModules(['certificates.js', 'rutoken-adapter.js']);
  const diagnostics = new Map();
  const timers = new Map();
  const visibilityListeners = new Set();
  let nextTimer = 1;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const fireTimer = () => {
    assert.equal(timers.size, 1);
    const [[id, callback]] = timers;
    timers.delete(id);
    callback();
  };
  const document = {
    hidden: true,
    addEventListener(type, listener) {
      if (type === 'visibilitychange') visibilityListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'visibilitychange') visibilityListeners.delete(listener);
    },
  };
  const setHidden = (hidden) => {
    document.hidden = hidden;
    for (const listener of [...visibilityListeners]) listener();
  };
  window.chrome = {};
  const environment = window.PdfSigningRutoken.createEnvironment({
    document,
    async loadScript() {},
    setDiagnostic(key, state, text) {
      diagnostics.set(key, { state, text });
    },
    schedule(callback) {
      timers.set(nextTimer, callback);
      nextTimer += 1;
      return nextTimer - 1;
    },
    cancelSchedule(timer) {
      timers.delete(timer);
    },
  });
  let answerPlugin;
  let loadPluginCalls = 0;
  window.rutoken = {
    ready: Promise.resolve(),
    async isExtensionInstalled() {
      return true;
    },
    async isPluginInstalled() {
      return true;
    },
    loadPlugin() {
      loadPluginCalls += 1;
      return loadPluginCalls === 1
        ? new Promise((resolve) => {
            answerPlugin = resolve;
          })
        : new Promise(() => {});
    },
  };
  const plugin = {
    valid: true,
    async enumerateDevices() {
      return [];
    },
  };

  // The wait runs out in a hidden tab: no verdict, no timer, one listener.
  const loading = environment.initialize();
  await settle();
  fireTimer();
  await settle();
  assert.equal(timers.size, 0);
  assert.equal(visibilityListeners.size, 1);
  assert.deepEqual(diagnostics.get('plugin'), { state: 'pending', text: 'Проверка…' });

  // Shown again: a fresh wait starts, and the late answer is accepted.
  setHidden(false);
  assert.equal(timers.size, 1);
  assert.equal(visibilityListeners.size, 0);
  answerPlugin(plugin);
  await loading;
  assert.equal(timers.size, 0);
  assert.deepEqual(diagnostics.get('plugin'), { state: 'ready', text: 'доступно' });

  // A plugin that stays silent in a visible tab is still unresponsive.
  setHidden(true);
  const silent = environment.initialize();
  await settle();
  fireTimer();
  await settle();
  setHidden(false);
  fireTimer();
  await assert.rejects(silent, /Рутокен Плагин не ответил/);
  assert.equal(visibilityListeners.size, 0);
  assert.deepEqual(diagnostics.get('plugin'), { state: 'error', text: 'не отвечает' });
});

test('signing state machine rejects duplicate and impossible workflow transitions', () => {
  const { PdfSigningState } = loadBrowserModule('signing-state.js');
  const changes = [];
  const workflow = PdfSigningState.createSigningStateMachine((change) =>
    changes.push({ ...change }),
  );

  assert.equal(workflow.phase, 'idle');
  assert.equal(workflow.can('start'), true);
  workflow.transition('start');
  assert.equal(workflow.active, true);
  assert.throws(() => workflow.transition('start'), /not allowed/);
  assert.throws(() => workflow.transition('reset'), /not allowed/);
  workflow.transition('confirmed');
  assert.throws(() => workflow.transition('completed'), /not allowed/);
  workflow.transition('prepared');
  workflow.transition('signed');
  workflow.transition('completed');
  assert.equal(workflow.phase, 'complete');
  assert.equal(workflow.active, false);
  assert.throws(() => workflow.transition('completed'), /not allowed/);
  assert.equal(changes.length, 5);

  workflow.transition('start');
  workflow.transition('failed');
  assert.equal(workflow.phase, 'failed');
  assert.equal(workflow.can('start'), true);
  workflow.transition('reset');
  assert.equal(workflow.phase, 'idle');
});

test('preview UI validates result capabilities and independent verification statuses', () => {
  const window = loadBrowserModule('preview-ui.js');
  const { PdfSigningPreview: preview } = window;
  const verification = {
    schemaVersion: 1,
    integrity: {
      status: 'valid',
      code: 'CMS_INTEGRITY_VALID',
      signerCertificateMatched: true,
      signaturesVerified: 2,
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
    },
  };
  assert.equal(preview.validateVerification(verification), 2);
  assert.equal(preview.getSignatureCountLabel(2), 'подписи');
  assert.throws(
    () => preview.validateVerification({ ...verification, trust: { status: 'valid' } }),
    /полный и однозначный результат/,
  );
  const token = 'A'.repeat(43);
  const expiresAt = preview.validateResult(
    {
      signedPdfUrl: `./api/results/${token}`,
      downloadUrl: `./api/results/${token}`,
      resultExpiresAt: '2026-08-25T22:00:00.000Z',
    },
    Date.parse('2026-08-25T21:00:00.000Z'),
  );
  assert.equal(expiresAt.toISOString(), '2026-08-25T22:00:00.000Z');
  assert.throws(
    () =>
      preview.validateResult(
        {
          signedPdfUrl: 'https://example.test/result.pdf',
          downloadUrl: `./api/results/${token}`,
          resultExpiresAt: '2026-08-25T22:00:00.000Z',
        },
        0,
      ),
    /некорректную ссылку/,
  );
});

test('signed result expires in an open tab and a 404 download removes stale links', async () => {
  const window = loadBrowserModule('preview-ui.js');
  const elements = new Map();
  const node = () => ({
    textContent: '',
    src: '',
    href: '',
    listeners: {},
    attributes: {},
    classList: {
      values: new Set(),
      add(value) {
        this.values.add(value);
      },
      remove(value) {
        this.values.delete(value);
      },
      toggle(value, state) {
        if (state) this.values.add(value);
        else this.values.delete(value);
      },
    },
    addEventListener(name, callback) {
      this.listeners[name] = callback;
    },
    removeAttribute(name) {
      delete this[name];
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    getAttribute(name) {
      return this.attributes[name];
    },
  });
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, node());
      return elements.get(id);
    },
    addEventListener() {},
    createElement() {
      return { click() {} };
    },
  };
  window.setTimeout = (callback) => {
    window.timer = callback;
    return 1;
  };
  window.clearTimeout = () => {};
  window.addEventListener = () => {};
  window.URL = {
    createObjectURL() {
      return 'blob:test';
    },
    revokeObjectURL() {},
  };
  window.fetch = async () => ({ status: 404 });
  let clock = Date.parse('2026-08-25T21:59:00Z');
  let expiredCount = 0;
  const ui = window.PdfSigningPreview.createPreviewUi(document, {
    now: () => clock,
    onExpired: () => {
      expiredCount += 1;
    },
    // No automatic download here: the test drives every fetch itself.
    isTouch: () => true,
  });
  const token = 'A'.repeat(43);
  const result = {
    signedPdfUrl: `./api/results/${token}`,
    downloadUrl: `./api/results/${token}`,
    resultExpiresAt: '2026-08-25T22:00:00.000Z',
    verification: {
      schemaVersion: 1,
      integrity: {
        status: 'valid',
        code: 'CMS_INTEGRITY_VALID',
        signerCertificateMatched: true,
        signaturesVerified: 1,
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
      qualified: { status: 'not_checked', code: 'QUALIFIED_STATUS_NOT_CHECKED' },
    },
  };
  ui.showSigned(result, clock);
  assert.equal(elements.get('downloadLink').href, result.downloadUrl);
  clock = Date.parse(result.resultExpiresAt);
  window.timer();
  assert.equal(expiredCount, 1);
  assert.equal(elements.get('downloadLink').href, undefined);
  assert.equal(elements.get('signedPdf').src, undefined);
  assert.match(elements.get('signedState').textContent, /истёк/);

  clock -= 60_000;
  ui.showSigned(result, clock);
  await elements.get('downloadLink').listeners.click({ preventDefault() {} });
  assert.equal(expiredCount, 2);
  assert.equal(elements.get('downloadLink').href, undefined);
});

test('result window: a computer downloads at once, a touch screen offers sharing instead', async () => {
  const window = loadBrowserModule('preview-ui.js');
  const makeDocument = () => {
    const elements = new Map();
    const node = () => ({
      textContent: '',
      attributes: {},
      listeners: {},
      classList: {
        values: new Set(['hidden']),
        add(value) {
          this.values.add(value);
        },
        remove(value) {
          this.values.delete(value);
        },
        toggle(value, state) {
          if (state) this.values.add(value);
          else this.values.delete(value);
        },
        contains(value) {
          return this.values.has(value);
        },
      },
      addEventListener(name, callback) {
        this.listeners[name] = callback;
      },
      removeAttribute(name) {
        delete this[name];
      },
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      getAttribute(name) {
        return this.attributes[name];
      },
    });
    const clicks = [];
    const document = {
      elements,
      clicks,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, node());
        return elements.get(id);
      },
      addEventListener() {},
      createElement() {
        return {
          click() {
            clicks.push(this.download);
          },
        };
      },
    };
    return document;
  };
  window.setTimeout = () => 1;
  window.clearTimeout = () => {};
  window.addEventListener = () => {};
  window.URL = { createObjectURL: () => 'blob:test', revokeObjectURL() {} };
  const fetches = [];
  const fetchResult = async (url) => {
    fetches.push(url);
    return { ok: true, status: 200, blob: async () => ({}) };
  };
  const token = 'B'.repeat(43);
  const clock = Date.parse('2026-08-25T21:50:00Z');
  const result = {
    signedPdfUrl: `./api/results/${token}`,
    downloadUrl: `./api/results/${token}`,
    downloadName: 'contract_signed.pdf',
    resultExpiresAt: '2026-08-25T22:00:00.000Z',
    verification: {
      schemaVersion: 1,
      integrity: {
        status: 'valid',
        code: 'CMS_INTEGRITY_VALID',
        signerCertificateMatched: true,
        signaturesVerified: 1,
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
      qualified: { status: 'not_checked', code: 'QUALIFIED_STATUS_NOT_CHECKED' },
    },
  };
  const hidden = (document, id) => document.elements.get(id).classList.contains('hidden');

  // A computer: the file downloads by itself, the window offers the next
  // document and holds neither «Скачать документ» nor «Поделиться».
  const desktop = makeDocument();
  window.navigator = {};
  const desktopUi = window.PdfSigningPreview.createPreviewUi(desktop, {
    now: () => clock,
    fetchResult,
    isTouch: () => false,
  });
  desktopUi.showSigned(result, clock);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fetches, [result.downloadUrl]);
  assert.deepEqual(desktop.clicks, ['contract_signed.pdf']);
  assert.equal(hidden(desktop, 'resultDialog'), false);
  assert.equal(hidden(desktop, 'resultDownloadButton'), true);
  assert.equal(hidden(desktop, 'resultShareButton'), true);
  assert.equal(hidden(desktop, 'downloadLink'), false);

  // A touch screen that cannot share files: no automatic download, the
  // window offers «Скачать документ».
  fetches.length = 0;
  const touch = makeDocument();
  const touchUi = window.PdfSigningPreview.createPreviewUi(touch, {
    now: () => clock,
    fetchResult,
    isTouch: () => true,
  });
  touchUi.showSigned(result, clock);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fetches, []);
  assert.deepEqual(touch.clicks, []);
  assert.equal(hidden(touch, 'resultDownloadButton'), false);
  assert.equal(hidden(touch, 'resultShareButton'), true);

  // A touch screen that can share the file: «Поделиться» replaces it.
  window.File = function File(_parts, name) {
    this.name = name;
  };
  window.navigator = { canShare: () => true };
  const sharing = makeDocument();
  const sharingUi = window.PdfSigningPreview.createPreviewUi(sharing, {
    now: () => clock,
    fetchResult,
    isTouch: () => true,
  });
  sharingUi.showSigned(result, clock);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sharing.clicks, []);
  assert.equal(hidden(sharing, 'resultShareButton'), false);
  assert.equal(hidden(sharing, 'resultDownloadButton'), true);
  assert.equal(hidden(sharing, 'shareResultButton'), false);

  // «(i)» above the viewer opens the window with the verification details.
  sharingUi.closeResult();
  sharingUi.openResult({ details: true });
  assert.equal(hidden(sharing, 'verificationDetails'), false);
  assert.equal(sharing.elements.get('resultInfoToggle').attributes['aria-expanded'], 'true');
});

test('placement controller maps presets and updates config without hidden DOM state', () => {
  const { PdfSigningPlacement: placement } = loadBrowserModule('placement.js');
  let config = {
    appearance: { width: 144 },
    placements: { rules: [{ placement: { anchor: 'bottom-left', offsetX: 24, offsetY: 24 } }] },
  };
  let selected = null;
  const inputs = ['left', 'right'].map((name) => ({
    dataset: { stampPosition: name },
    checked: false,
  }));
  const controller = placement.createPlacementController({
    document: { querySelectorAll: () => inputs },
    ensureShape: (value) => JSON.parse(JSON.stringify(value)),
    getConfig: () => config,
    getDefaultRule: (value) => value.placements.rules[0],
    getSelected: () => selected,
    setConfig: (value) => {
      config = value;
    },
    setSelected: (value) => {
      selected = value;
    },
  });

  assert.equal(controller.getPresetKey(config, { preferSelected: false }), 'left');
  assert.equal(controller.apply('right'), true);
  assert.equal(selected, 'right');
  // A position never resizes the stamp.
  assert.equal(config.appearance.width, 144);
  assert.deepEqual(
    { ...config.placements.rules[0].placement },
    {
      anchor: 'bottom-right',
      columns: 1,
      mode: 'anchored',
      offsetX: 24,
      offsetY: 24,
      stepX: 0,
      stepY: 0,
    },
  );
  assert.deepEqual(
    inputs.map((input) => input.checked),
    [false, true],
  );
  assert.equal(controller.apply('unknown'), false);

  // A placement set in the advanced settings matches no preset: nothing is
  // checked and no position is guessed.
  selected = null;
  config.placements.rules[0].placement = { anchor: 'top-left', offsetX: 40, offsetY: 40 };
  assert.equal(
    placement.findPreset(config, (value) => value.placements.rules[0]),
    null,
  );
  controller.update();
  assert.deepEqual(
    inputs.map((input) => input.checked),
    [false, false],
  );
});

test('placement marks positions covered by existing signature fields and picks the first free one', () => {
  const { PdfSigningPlacement: placement } = loadBrowserModule('placement.js');
  const size = { width: 128, height: 44 };
  const a4 = { width: 595, height: 842 };

  assert.deepEqual([...placement.occupiedPresets(null, size)], []);
  assert.deepEqual(
    [...placement.occupiedPresets({ pageSizes: [a4], signatureFields: [] }, size)],
    [],
  );
  assert.equal(placement.firstFreePreset(new Set()), 'left');

  // A field where the previous signer put the «по центру слева» stamp.
  const facts = {
    pageSizes: [a4, a4],
    signatureFields: [{ page: 2, x: 163, y: 24, width: 128, height: 44 }],
  };
  const occupied = placement.occupiedPresets(facts, size);
  assert.deepEqual([...occupied], ['center-left']);
  assert.equal(placement.firstFreePreset(occupied), 'left');

  // A wider stamp at the left position would reach that field too.
  assert.deepEqual([...placement.occupiedPresets(facts, { width: 198, height: 44 })].sort(), [
    'center-left',
    'center-right',
    'left',
  ]);

  // A field above the stamp row covers nothing; a field on an unknown page
  // is ignored rather than guessed.
  assert.deepEqual(
    [
      ...placement.occupiedPresets(
        {
          pageSizes: [a4],
          signatureFields: [
            { page: 1, x: 24, y: 400, width: 128, height: 44 },
            { page: 3, x: 24, y: 24, width: 128, height: 44 },
          ],
        },
        size,
      ),
    ],
    [],
  );

  const all = new Set(['left', 'center-left', 'center-right', 'right']);
  assert.equal(placement.firstFreePreset(all), null);
});

test('signing orchestrator preserves confirmation, prepare, sign and complete order', async () => {
  const { PdfSigningState, PdfSigningOrchestrator } = loadBrowserModules([
    'signing-state.js',
    'signing-orchestrator.js',
  ]);
  const calls = [];
  const prepareBodies = [];
  const workflow = PdfSigningState.createSigningStateMachine(({ phase }) =>
    calls.push(`phase:${phase}`),
  );
  const orchestrator = PdfSigningOrchestrator.createSigningOrchestrator({
    apiClient: {
      async prepare(body) {
        prepareBodies.push(body);
        calls.push(`prepare:${body.signer.certificateBase64}`);
        return { sessionId: 'session', contentToSignBase64: 'digest' };
      },
      async complete(body) {
        calls.push(`complete:${body.sessionId}:${body.cmsSignatureBase64}`);
        return { ok: true };
      },
    },
    async confirm(details) {
      calls.push(`confirm:${details.documentName}:${details.documentDigest}`);
    },
    async ensureRutokenLogin(deviceId) {
      calls.push(`login:${deviceId}`);
    },
    async exportCertificate() {
      calls.push('certificate');
      return 'certificate-base64';
    },
    getContext: () => ({
      certificate: { deviceId: 'device', label: 'Test certificate' },
      documentId: 'document-id',
      async logoutRutoken() {
        calls.push('logout');
      },
      mode: 'rutoken',
      pdfName: 'document.pdf',
      pluginReady: true,
      providerLabel: 'Рутокен',
      stampConfig: { schemaVersion: 1 },
      stampPosition: 'right',
    }),
    localTime: () => {
      calls.push('local-time');
      return '2026-12-04T17:04:00+05:00';
    },
    async refreshRutoken() {
      calls.push('refresh');
    },
    async sha256() {
      calls.push('sha256');
      return 'document-digest';
    },
    showResult() {
      calls.push('show-result');
    },
    async signCryptoPro() {
      throw new Error('wrong provider');
    },
    async signRutoken(_certificate, content) {
      calls.push(`sign:${content}`);
      return 'cms-base64';
    },
    status(phase) {
      calls.push(`status:${phase}`);
    },
    updateAction() {
      calls.push('update-action');
    },
    workflow,
  });

  await orchestrator.run();
  // The PIN comes before prepare, so the time on the stamp is taken after it.
  assert.deepEqual(
    calls.filter((item) => !item.startsWith('phase:')),
    [
      'refresh',
      'sha256',
      'confirm:document.pdf:document-digest',
      'certificate',
      'login:device',
      'status:prepare',
      'local-time',
      'prepare:certificate-base64',
      'status:sign',
      'sign:digest',
      'logout',
      'status:complete',
      'complete:session:cms-base64',
      'show-result',
      'status:null',
      'update-action',
    ],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(prepareBodies)), [
    {
      documentId: 'document-id',
      localTime: '2026-12-04T17:04:00+05:00',
      stampConfig: { schemaVersion: 1 },
      requestedStampPosition: 'right',
      signer: { certificateBase64: 'certificate-base64' },
    },
  ]);
  assert.equal(workflow.phase, 'complete');
});

test('signing orchestrator omits a custom stamp position and logs out after a failed signature', async () => {
  const { PdfSigningState, PdfSigningOrchestrator } = loadBrowserModules([
    'signing-state.js',
    'signing-orchestrator.js',
  ]);
  const calls = [];
  const workflow = PdfSigningState.createSigningStateMachine(() => {});
  const orchestrator = PdfSigningOrchestrator.createSigningOrchestrator({
    apiClient: {
      async prepare(body) {
        calls.push(`prepare:${'requestedStampPosition' in body}`);
        return { sessionId: 'session', contentToSignBase64: 'digest' };
      },
      async complete() {
        calls.push('complete');
      },
    },
    async confirm() {},
    async ensureRutokenLogin() {
      calls.push('login');
    },
    async exportCertificate() {
      return 'certificate-base64';
    },
    getContext: () => ({
      certificate: { deviceId: 'device' },
      documentId: 'document-id',
      async logoutRutoken() {
        calls.push('logout');
      },
      mode: 'rutoken',
      pdfName: 'document.pdf',
      pluginReady: true,
      stampConfig: {},
      stampPosition: null,
    }),
    localTime: () => 'now',
    async refreshRutoken() {},
    async sha256() {
      return 'digest';
    },
    showResult() {
      calls.push('show-result');
    },
    async signCryptoPro() {
      throw new Error('wrong provider');
    },
    async signRutoken() {
      throw new Error('token removed');
    },
    status() {},
    updateAction() {
      calls.push('update-action');
    },
    workflow,
  });

  await assert.rejects(orchestrator.run(), /token removed/);
  assert.deepEqual(calls, ['login', 'prepare:false', 'logout', 'update-action']);
  assert.equal(workflow.phase, 'failed');
});

test('signing orchestrator requires an uploaded document before confirmation', async () => {
  const { PdfSigningState, PdfSigningOrchestrator } = loadBrowserModules([
    'signing-state.js',
    'signing-orchestrator.js',
  ]);
  const calls = [];
  const orchestrator = PdfSigningOrchestrator.createSigningOrchestrator({
    apiClient: {},
    async confirm() {
      calls.push('confirm');
    },
    getContext: () => ({
      certificate: { thumbprint: 'cert' },
      mode: 'cryptopro',
      pluginReady: true,
    }),
    status() {},
    updateAction() {},
    workflow: PdfSigningState.createSigningStateMachine(() => {}),
  });
  await assert.rejects(orchestrator.run(), /загрузите PDF/);
  assert.deepEqual(calls, []);
});

test('stamp configuration store merges browser overrides without mutating defaults', () => {
  const { PdfSigningStampConfig } = loadBrowserModule('stamp-config.js');
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  const store = PdfSigningStampConfig.createStampConfigStore(storage, 'stamp');
  const defaults = {
    appearance: { width: 128, fonts: {} },
    content: { title: ['Default'], rows: [] },
    placements: { rules: [] },
  };
  store.save({ appearance: { width: 144 }, content: { title: ['Personal'] } });
  const resolved = JSON.parse(JSON.stringify(store.resolve(defaults)));

  assert.equal(resolved.appearance.width, 144);
  assert.deepEqual(resolved.content.title, ['Personal']);
  assert.equal(resolved.placements.rules.length, 1);
  assert.equal(defaults.appearance.width, 128);
  assert.equal(store.has(), true);
  store.clear();
  assert.equal(store.has(), false);
});

test('stamp scale grows the whole stamp and stays inside the server schema', () => {
  const { PdfSigningStampConfig } = loadBrowserModule('stamp-config.js');
  const { validateStampConfig } = require('../src/http/validation');
  const base = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'config', 'stamp-config.json'), 'utf8'),
  );
  // The API takes opaque font IDs, not the paths of the server's config.
  for (const font of Object.values(base.appearance.fonts)) font.path = 'font-0123456789abcdef';
  const snapshot = JSON.stringify(base);

  const same = PdfSigningStampConfig.scaleStampConfig(base, 1);
  assert.equal(JSON.stringify(same), snapshot);
  assert.notEqual(same, base);

  const double = PdfSigningStampConfig.scaleStampConfig(base, 2);
  assert.equal(double.appearance.width, base.appearance.width * 2);
  assert.equal(double.appearance.height, base.appearance.height * 2);
  assert.equal(double.appearance.fonts.title.size, base.appearance.fonts.title.size * 2);
  assert.equal(double.appearance.layout.startY, base.appearance.layout.startY * 2);
  assert.equal(double.appearance.borderWidth, base.appearance.borderWidth * 2);
  assert.equal(double.appearance.separator.y, base.appearance.separator.y * 2);
  // Pixels per point and the page offsets stay: the stamp grows, the page does not.
  assert.equal(double.appearance.imageScale, base.appearance.imageScale);
  assert.equal(double.appearance.layout.defaultMaxLines, base.appearance.layout.defaultMaxLines);
  assert.equal(JSON.stringify(double.placements), JSON.stringify(base.placements));
  assert.equal(JSON.stringify(base), snapshot);

  for (const scale of [0.75, 1, 1.5, 2]) {
    assert.doesNotThrow(() =>
      validateStampConfig(PdfSigningStampConfig.scaleStampConfig(base, scale)),
    );
  }

  // Each value is clamped to the schema: a small font cannot fall under 8,
  // a thick border cannot pass 16.
  const edge = JSON.parse(snapshot);
  edge.appearance.fonts.label.size = 8;
  edge.appearance.borderWidth = 12;
  edge.appearance.width = 1000;
  const small = PdfSigningStampConfig.scaleStampConfig(edge, 0.75);
  assert.equal(small.appearance.fonts.label.size, 8);
  const large = PdfSigningStampConfig.scaleStampConfig(edge, 2);
  assert.equal(large.appearance.borderWidth, 16);
  assert.equal(large.appearance.width, 1200);
  assert.doesNotThrow(() => validateStampConfig(small));
});

test('legacy issuer text is not presented as a signing reason', () => {
  const { PdfSigningStampConfig } = loadBrowserModule('stamp-config.js');
  const store = PdfSigningStampConfig.createStampConfigStore(
    {
      getItem: () => JSON.stringify({ signatureObject: { reason: 'Выдан: {signer.issuer}' } }),
    },
    'stamp',
  );
  const resolved = store.resolve({ signatureObject: { reason: '' } });
  assert.equal(resolved.signatureObject.reason, '');
});

test('certificate dialog returns the checked card and cancels without a choice', async () => {
  const window = loadBrowserModule('dialogs.js');
  window.requestAnimationFrame = (callback) => callback();
  let checked = null;
  const node = () => ({
    disabled: false,
    innerHTML: '',
    listeners: {},
    addEventListener(name, callback) {
      this.listeners[name] = callback;
    },
    focus() {},
    remove() {
      this.removed = true;
    },
    querySelector(selector) {
      if (!selector.includes('certificate')) return null;
      if (selector.includes(':checked'))
        return checked === null ? null : { value: String(checked), focus() {} };
      return { value: '0', focus() {} };
    },
  });
  const open = (options) => {
    const elements = new Map(
      [
        '.dialog-backdrop',
        '#certificatePickerList',
        '#confirmCertificatePicker',
        '#cancelCertificatePicker',
        '#closeCertificatePicker',
      ].map((id) => [id, node()]),
    );
    const document = {
      getElementById: () => ({
        content: { cloneNode: () => ({ querySelector: (selector) => elements.get(selector) }) },
      }),
      body: { appendChild() {} },
    };
    const dialogs = window.PdfSigningDialogs.createDialogManager(document);
    return { elements, result: dialogs.openCertificatePicker(options) };
  };
  const certificates = [{ commonName: 'A' }, { commonName: 'B' }];
  const renderOption = (certificate, index, selected) =>
    `<${certificate.commonName}:${index}:${selected}>`;

  checked = null;
  const empty = open({ certificates, selectedIndex: -1, renderOption });
  assert.equal(empty.elements.get('#certificatePickerList').innerHTML, '<A:0:false><B:1:false>');
  assert.equal(empty.elements.get('#confirmCertificatePicker').disabled, true);
  empty.elements.get('#confirmCertificatePicker').listeners.click();
  empty.elements.get('#closeCertificatePicker').listeners.click();
  await assert.rejects(empty.result, (error) => error.code === 'USER_CANCELLED');
  assert.equal(empty.elements.get('.dialog-backdrop').removed, true);

  checked = 1;
  const chosen = open({ certificates, selectedIndex: 1, renderOption });
  assert.match(chosen.elements.get('#certificatePickerList').innerHTML, /<B:1:true>/);
  assert.equal(chosen.elements.get('#confirmCertificatePicker').disabled, false);
  chosen.elements.get('#confirmCertificatePicker').listeners.click();
  assert.equal(await chosen.result, 1);

  const escaped = open({ certificates, selectedIndex: 1, renderOption });
  escaped.elements.get('#cancelCertificatePicker').listeners.click();
  await assert.rejects(escaped.result, (error) => error.code === 'USER_CANCELLED');

  const entered = open({ certificates, selectedIndex: 1, renderOption });
  entered.elements.get('#certificatePickerList').listeners.keydown({
    key: 'Enter',
    preventDefault() {},
  });
  assert.equal(await entered.result, 1);
});

test('a window holds the focus, ignores the double click that opened it and gives the focus back', () => {
  const { PdfSigningDialogs } = loadBrowserModule('dialogs.js');
  const listeners = {};
  const element = (id) => ({
    id,
    inert: false,
    focus() {
      document.activeElement = this;
    },
  });
  const [main, first, second, busyOverlay] = ['', '', '', 'busyOverlay'].map(element);
  const document = {
    activeElement: null,
    body: { children: [main, first, second, busyOverlay] },
    addEventListener(name, callback) {
      listeners[name] = callback;
    },
  };
  let time = 1000;
  let restored = 0;
  const modals = PdfSigningDialogs.createModalStack(document, {
    now: () => time,
    restoreFocus: () => {
      restored += 1;
    },
  });
  const dismissed = [];
  const opener = element('opener');
  opener.focus();

  modals.open(first, () => dismissed.push('first'));
  assert.deepEqual([main.inert, first.inert, second.inert], [true, false, true]);
  assert.equal(busyOverlay.inert, false);
  listeners.click({ target: first });
  assert.deepEqual(dismissed, [], 'the second click of a double click');
  time += 1000;
  listeners.click({ target: main });
  assert.deepEqual(dismissed, [], 'a click inside the window');

  modals.open(second, () => dismissed.push('second'));
  assert.deepEqual([main.inert, first.inert, second.inert], [true, true, false]);
  listeners.keydown({ key: 'Escape', preventDefault() {} });
  assert.deepEqual(dismissed, ['second'], 'Escape closes only the top window');
  modals.close(second);
  assert.deepEqual([main.inert, first.inert], [true, false]);
  listeners.click({ target: first });
  assert.deepEqual(dismissed, ['second', 'first']);

  document.activeElement = document.body;
  modals.close(first);
  assert.equal(main.inert, false);
  assert.equal(document.activeElement, opener);
  assert.equal(restored, 0);
  modals.close(first);

  // The opener is gone: the page chooses where the focus goes.
  document.activeElement = document.body;
  modals.open(first, () => {});
  modals.close(first);
  assert.equal(restored, 1);
});

test('without site data the stamp settings store reports nothing saved', () => {
  const { PdfSigningStampConfig } = loadBrowserModule('stamp-config.js');
  const store = PdfSigningStampConfig.createStampConfigStore(null, 'key');
  assert.equal(store.has(), false);
  store.clear();
  assert.equal(store.resolve({ appearance: { width: 100 } }).appearance.width, 100);
  assert.throws(() => store.save({}));
});

test('a lost connection is reported in Russian and a cancelled request stays cancelled', async () => {
  const { PdfSigningApi } = loadBrowserModule('api-client.js');
  const failing = (error) => PdfSigningApi.createApiClient(() => Promise.reject(error));
  await assert.rejects(failing(new TypeError('Failed to fetch')).preview({}), {
    code: 'NETWORK_ERROR',
    message: 'Нет связи с сервером. Проверьте подключение к интернету и повторите.',
  });
  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
  await assert.rejects(failing(aborted).preview({}), aborted);
});

test('dialog manager offers the PIN, certificate and signing confirmation dialogs', () => {
  const { PdfSigningDialogs } = loadBrowserModule('dialogs.js');
  const manager = PdfSigningDialogs.createDialogManager({});
  assert.deepEqual(Object.keys(manager).sort(), [
    'close',
    'openCertificatePicker',
    'openPin',
    'openSigningConfirmation',
  ]);
});

test('certificate list marks uncategorized Rutoken certificates and escapes names', () => {
  const { PdfSigningCertificates: certificates } = loadBrowserModule('certificates.js');
  const user = certificates.renderCertificateOption(
    {
      commonName: 'Token <user>',
      issuerLabel: 'CA "Test"',
      category: 'user',
      validToDate: '2027-12-04T12:00:00.000Z',
    },
    0,
    true,
  );
  assert.match(user, /name="certificate" value="0" checked/);
  assert.match(user, /<b title="Token &lt;user&gt;">Token &lt;user&gt;<\/b>/);
  assert.match(user, /Издатель: CA &quot;Test&quot;/);
  assert.match(user, /Срок действия: до 04\.12\.2027/);
  assert.doesNotMatch(user, /UNSPEC/);

  const loose = certificates.renderCertificateOption(
    { commonName: 'Loose', category: 'unspec', validToDate: '2027-12-04T12:00:00.000Z' },
    1,
    false,
  );
  assert.match(loose, /value="1" \/>/);
  assert.match(
    loose,
    /<small class="certificate-note">Категория на токене не указана \(UNSPEC\)<\/small>/,
  );
});
