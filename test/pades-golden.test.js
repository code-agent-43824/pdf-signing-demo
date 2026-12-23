const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { after, before, test } = require('node:test');
const { PDFDocument, PDFName, PDFString } = require('pdf-lib');

const { createPreparedPdf, embedCmsSignature } = require('../src/signing/pades');
const {
  CmsVerificationError,
  verifyCmsSignature,
  verifyEveryEmbeddedSignature,
} = require('../src/signing/cms-verifier');

const { assertExistingSignatures } = require('../src/signing/existing-signatures');
const { inspectPdf } = require('../src/signing/pdf-inspector');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const FIXTURE_ROOT = path.join(__dirname, 'fixtures');
const SIMPLE_PDF = path.join(FIXTURE_ROOT, 'pdf', 'simple.pdf');
const MULTIPAGE_PDF = path.join(FIXTURE_ROOT, 'pdf', 'multipage.pdf');

let tempDir;
let certPath;
let keyPath;

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: PROJECT_ROOT,
    encoding: options.encoding ?? 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    ...options,
  });
}

function derPayloadLength(payload) {
  assert.equal(payload[0], 0x30, 'CMS must start with a DER SEQUENCE');
  const firstLength = payload[1];
  if ((firstLength & 0x80) === 0) {
    return 2 + firstLength;
  }
  const lengthOctets = firstLength & 0x7f;
  assert.ok(lengthOctets > 0 && lengthOctets <= 4, 'unsupported DER length');
  let contentLength = 0;
  for (let index = 0; index < lengthOctets; index += 1) {
    contentLength = contentLength * 256 + payload[2 + index];
  }
  return 2 + lengthOctets + contentLength;
}

function extractEmbeddedSignatures(pdf) {
  const latin = pdf.toString('latin1');
  const byteRangePattern = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
  const results = [];

  for (const match of latin.matchAll(byteRangePattern)) {
    const byteRange = match.slice(1).map(Number);
    const contentsStart = byteRange[1];
    const contentsEnd = byteRange[2] - 1;
    assert.equal(pdf[contentsStart], 0x3c, 'reserved region must start with <');
    assert.equal(pdf[contentsEnd], 0x3e, 'reserved region must end with >');

    const paddedCms = Buffer.from(
      pdf
        .subarray(contentsStart + 1, contentsEnd)
        .toString('ascii')
        .replace(/\s+/g, ''),
      'hex',
    );
    const cmsLength = derPayloadLength(paddedCms);
    const content = Buffer.concat([
      pdf.subarray(byteRange[0], byteRange[0] + byteRange[1]),
      pdf.subarray(byteRange[2], byteRange[2] + byteRange[3]),
    ]);
    results.push({
      byteRange,
      cms: paddedCms.subarray(0, cmsLength),
      content,
    });
  }

  return results;
}

function validateEveryCmsWithOpenSsl(pdf, label) {
  const signatures = extractEmbeddedSignatures(pdf);
  signatures.forEach((signature, index) => {
    const cmsPath = path.join(tempDir, `${label}-${index + 1}.der`);
    const contentPath = path.join(tempDir, `${label}-${index + 1}.bin`);
    fs.writeFileSync(cmsPath, signature.cms);
    fs.writeFileSync(contentPath, signature.content);
    run('openssl', [
      'cms',
      '-verify',
      '-binary',
      '-inform',
      'DER',
      '-in',
      cmsPath,
      '-content',
      contentPath,
      '-noverify',
      '-out',
      path.join(tempDir, `${label}-${index + 1}.verified`),
    ]);
  });
  return signatures;
}

function validatePdfWithPyHanko(pdfPath) {
  const raw = run('python3', [path.join('test', 'validate_pdf.py'), pdfPath, certPath]);
  return JSON.parse(raw);
}

function createCms(content, index, { attached = false } = {}) {
  const contentPath = path.join(tempDir, `content-${index}.bin`);
  const cmsPath = path.join(tempDir, `signature-${index}.der`);
  fs.writeFileSync(contentPath, content);
  run('python3', [
    path.join('test', 'create_cms.py'),
    contentPath,
    certPath,
    keyPath,
    cmsPath,
    ...(attached ? ['--attached'] : []),
  ]);
  return fs.readFileSync(cmsPath);
}

function createNonCadesCms(content, index) {
  const contentPath = path.join(tempDir, `non-cades-content-${index}.bin`);
  const cmsPath = path.join(tempDir, `non-cades-signature-${index}.der`);
  fs.writeFileSync(contentPath, content);
  run('openssl', [
    'cms',
    '-sign',
    '-binary',
    '-in',
    contentPath,
    '-signer',
    certPath,
    '-inkey',
    keyPath,
    '-outform',
    'DER',
    '-out',
    cmsPath,
    '-md',
    'sha256',
    '-nosmimecap',
  ]);
  return fs.readFileSync(cmsPath);
}

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-signing-golden-'));
  certPath = path.join(tempDir, 'golden-cert.pem');
  keyPath = path.join(tempDir, 'golden-key.pem');
  run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=PDF Signing Golden Test Signer',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '2',
  ]);
});

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('committed corpus matches its manifest and rejects malformed inputs', () => {
  const result = JSON.parse(run('python3', [path.join('test', 'validate_corpus.py')]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.dynamicSignatureCounts, [1, 2, 3, 4]);

  const invalidCmsPath = path.join(FIXTURE_ROOT, 'invalid', 'malformed-cms.der');
  const verification = spawnSync('openssl', [
    'cms',
    '-verify',
    '-binary',
    '-inform',
    'DER',
    '-in',
    invalidCmsPath,
    '-noverify',
    '-out',
    path.join(tempDir, 'invalid-cms-output'),
  ]);
  assert.notEqual(verification.status, 0, 'OpenSSL must reject malformed CMS');
});

test('structural corpus variants can be prepared without rewriting their prefix', async () => {
  const fixtureNames = [
    'simple.pdf',
    'multipage.pdf',
    'acroform.pdf',
    'empty-signature-field.pdf',
    'nonstandard-geometry.pdf',
  ];

  for (const fixtureName of fixtureNames) {
    const source = fs.readFileSync(path.join(FIXTURE_ROOT, 'pdf', fixtureName));
    const prepared = await createPreparedPdf({
      sourceBuffer: source,
      signer: {
        subjectName: 'CN=PDF Signing Golden Test Signer',
        issuerName: 'CN=PDF Signing Golden Test Signer',
        thumbprint: 'GOLDEN-TEST',
        serialNumber: '01',
        validToDate: '2030-01-01T00:00:00Z',
      },
    });
    assert.ok(
      prepared.preparedPdf.subarray(0, source.length).equals(source),
      `${fixtureName} must be updated incrementally`,
    );
    assert.deepEqual(
      prepared.contentToSign,
      Buffer.concat([
        prepared.preparedPdf.subarray(0, prepared.byteRange[1]),
        prepared.preparedPdf.subarray(
          prepared.byteRange[2],
          prepared.byteRange[2] + prepared.byteRange[3],
        ),
      ]),
    );
    assert.equal(prepared.placeholderLength, 16000);
  }
});

async function signRepeatedly(source, label, count = 4) {
  let currentPdf = source;
  let fieldNames;

  for (let signatureIndex = 1; signatureIndex <= count; signatureIndex += 1) {
    const previousPdf = currentPdf;
    const prepared = await createPreparedPdf({
      sourceBuffer: previousPdf,
      signer: {
        subjectName: 'CN=PDF Signing Golden Test Signer',
        issuerName: 'CN=PDF Signing Golden Test Signer',
        thumbprint: 'GOLDEN-TEST',
        serialNumber: String(signatureIndex).padStart(2, '0'),
        validToDate: '2030-01-01T00:00:00Z',
      },
    });

    assert.ok(
      prepared.preparedPdf.subarray(0, previousPdf.length).equals(previousPdf),
      `signature ${signatureIndex} must be an incremental update`,
    );

    const cms = createCms(prepared.contentToSign, signatureIndex);
    assert.equal(
      (
        await verifyCmsSignature({
          cmsDer: cms,
          content: prepared.contentToSign,
        })
      ).ok,
      true,
    );
    currentPdf = embedCmsSignature({
      preparedPdf: prepared.preparedPdf,
      byteRange: prepared.byteRange,
      cmsBase64: cms.toString('base64'),
      placeholderLength: prepared.placeholderLength,
    });
    assert.equal(currentPdf.length, prepared.preparedPdf.length);

    const signedPdfPath = path.join(tempDir, `${label}-${signatureIndex}.pdf`);
    fs.writeFileSync(signedPdfPath, currentPdf);

    const opensslResults = validateEveryCmsWithOpenSsl(currentPdf, `${label}-${signatureIndex}`);
    assert.equal(opensslResults.length, signatureIndex);
    const { existing } = await inspectPdf(currentPdf);
    assert.equal(existing.signatures.length, signatureIndex);
    await verifyEveryEmbeddedSignature(currentPdf, { embedded: existing.signatures });

    const pyhankoResult = validatePdfWithPyHanko(signedPdfPath);
    assert.equal(pyhankoResult.ok, true);
    assert.equal(pyhankoResult.signatures.length, signatureIndex);
    fieldNames = pyhankoResult.signatures.map((status) => status.fieldName);
    for (const status of pyhankoResult.signatures) {
      assert.equal(status.hasPdfSigningTime, true);
      assert.equal(status.intact, true);
      assert.equal(status.valid, true);
      assert.equal(status.trusted, true);
      assert.equal(status.bottomLine, true);
    }
  }
  return fieldNames;
}

test('one through four incremental signatures preserve and validate every signature', async () => {
  await signRepeatedly(fs.readFileSync(SIMPLE_PDF), 'signed');
});

// The default config stamps every page. After the first signature that would
// change signed page content: the digests stay right, but a validator that
// checks later changes rejects the earlier signatures.
test('repeated signatures of a multipage PDF keep the earlier ones valid', async () => {
  await signRepeatedly(
    fs.readFileSync(path.join(FIXTURE_ROOT, 'pdf', 'multipage.pdf')),
    'multipage',
  );
});

async function buildPdf(edit) {
  const document = await PDFDocument.create();
  document.addPage([595, 842]);
  document.addPage([595, 842]);
  edit(document, document.getPages());
  return Buffer.from(await document.save());
}

function addField(document, page, field) {
  const ref = document.context.register(
    document.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      Rect: [200, 200, 300, 220],
      P: page.ref,
      ...field,
    }),
  );
  page.node.set(PDFName.of('Annots'), document.context.obj([ref]));
  const form = document.context.obj({ Fields: [ref] });
  document.catalog.set(PDFName.of('AcroForm'), document.context.register(form));
}

test('page attributes left to the page tree and blank pages do not stop signing', async () => {
  const mediaBox = PDFName.of('MediaBox');
  const inherited = await buildPdf((document, pages) => {
    document.catalog.Pages().set(mediaBox, document.context.obj([0, 0, 595, 842]));
    for (const page of pages) page.node.delete(mediaBox);
  });
  const contents = PDFName.of('Contents');
  const blank = await buildPdf((document, [first, second]) => {
    document.addPage([595, 842]);
    first.node.delete(contents);
    second.node.set(contents, document.context.obj(null));
  });
  await signRepeatedly(inherited, 'inherited', 2);
  await signRepeatedly(blank, 'blank', 2);
});

test('a signature gets its own field whatever names the form already uses', async () => {
  const text = await buildPdf((document, [page]) =>
    addField(document, page, { FT: 'Tx', T: PDFString.of('Signature1') }),
  );
  assert.deepEqual(await signRepeatedly(text, 'text-field', 2), ['Signature2', 'Signature3']);

  const empty = await buildPdf((document, [page]) =>
    addField(document, page, { FT: 'Sig', T: PDFString.of('Signature2') }),
  );
  assert.deepEqual(await signRepeatedly(empty, 'empty-field', 2), ['Signature1', 'Signature3']);
});

test('existing signatures are checked before signing and refused with a reason', async () => {
  const check = async (pdf) => {
    const { existing } = await inspectPdf(pdf);
    await assertExistingSignatures(pdf, existing);
    return existing.signatures.length;
  };
  const refusedWith = (code, reason = null) => ({ name: 'HttpError', status: 400, code, reason });
  const author = (variant) => {
    const output = path.join(tempDir, `author-${variant}.pdf`);
    execFileSync('python3', [
      path.join(PROJECT_ROOT, 'test', 'sign_existing.py'),
      variant,
      SIMPLE_PDF,
      certPath,
      keyPath,
      output,
    ]);
    return fs.readFileSync(output);
  };

  // The text of a byte range is not a signature.
  const text = await buildPdf((document) => document.setTitle('/ByteRange [0 1 2 3]'));
  assert.equal(await check(text), 0);
  await signRepeatedly(text, 'byte-range-text', 1);

  const signed = fs.readFileSync(path.join(tempDir, 'signed-2.pdf'));
  assert.equal(await check(signed), 2);
  const tampered = Buffer.from(signed);
  tampered[tampered.indexOf('%PDF-') + 7] ^= 1;
  await assert.rejects(
    check(tampered),
    refusedWith('EXISTING_SIGNATURE_REFUSED', 'CONTENT_DIGEST_MISMATCH'),
  );

  await assert.rejects(
    check(author('sha1')),
    refusedWith('EXISTING_SIGNATURE_REFUSED', 'UNSUPPORTED_DIGEST_ALGORITHM'),
  );
  await assert.rejects(check(author('no-changes')), refusedWith('DOCUMENT_CHANGES_FORBIDDEN'));
  assert.equal(await check(author('filling-allowed')), 1);
});

test('a signature is added next to an RSA-PSS signature and a document timestamp', async () => {
  for (const variant of ['pss', 'timestamp']) {
    const sourcePath = path.join(tempDir, `other-${variant}.pdf`);
    execFileSync('python3', [
      path.join(PROJECT_ROOT, 'test', 'sign_existing.py'),
      variant,
      MULTIPAGE_PDF,
      certPath,
      keyPath,
      sourcePath,
    ]);
    const source = fs.readFileSync(sourcePath);
    const { existing, facts } = await inspectPdf(source);
    await assertExistingSignatures(source, existing);
    // A timestamp is nobody's signature and is not counted as one.
    assert.equal(facts.signatureCount, variant === 'pss' ? 1 : 0);

    const prepared = await createPreparedPdf({
      sourceBuffer: source,
      signer: { subjectName: 'CN=PDF Signing Golden Test Signer' },
    });
    const signed = embedCmsSignature({
      preparedPdf: prepared.preparedPdf,
      byteRange: prepared.byteRange,
      cmsBase64: createCms(prepared.contentToSign, 1).toString('base64'),
      placeholderLength: prepared.placeholderLength,
    });
    const results = await verifyEveryEmbeddedSignature(signed, {
      embedded: [...existing.signatures, { byteRange: prepared.byteRange, timestamp: false }],
    });
    assert.deepEqual(
      results.map(({ ok, timestamp }) => ({ ok, timestamp })),
      [
        { ok: true, timestamp: variant === 'timestamp' },
        { ok: true, timestamp: false },
      ],
    );
    const signedPath = path.join(tempDir, `beside-${variant}.pdf`);
    fs.writeFileSync(signedPath, signed);
    const independent = validatePdfWithPyHanko(signedPath);
    assert.equal(independent.ok, true);
    // The stamps of the other pages would change what is already signed.
    assert.equal(independent.signatures[0].modificationLevel, 'FORM_FILLING');

    const tampered = Buffer.from(source);
    tampered[tampered.indexOf('%PDF-') + 7] ^= 1;
    await assert.rejects(assertExistingSignatures(tampered, existing), {
      code: 'EXISTING_SIGNATURE_REFUSED',
      reason: 'CONTENT_DIGEST_MISMATCH',
    });
    // The kind of the signature decides how it is checked.
    const [{ byteRange, timestamp }] = existing.signatures;
    await assert.rejects(
      assertExistingSignatures(source, {
        changesForbidden: false,
        signatures: [{ byteRange, timestamp: !timestamp }],
      }),
      { code: 'EXISTING_SIGNATURE_REFUSED', reason: 'UNSUPPORTED_CONTENT_TYPE' },
    );
  }
});

test('the verifier holds RSA-PSS and timestamp tokens to their standards', () => {
  const script = `
import hashlib, json, runpy
from datetime import datetime, timedelta, timezone
from asn1crypto import algos, cms, core, tsp, x509
from cryptography import x509 as cx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
v = runpy.run_path('scripts/verify-cms.py')
key = rsa.generate_private_key(65537, 2048)
name = cx.Name([cx.NameAttribute(cx.NameOID.COMMON_NAME, 'Test TSA')])
now = datetime.now(timezone.utc)
issued = cx.CertificateBuilder(name, name, key.public_key(), 7, now, now + timedelta(days=1)).sign(key, hashes.SHA256())
plain = x509.Certificate.load(issued.public_bytes(serialization.Encoding.DER))
content = b'document'

def pss(hash_name='sha256', mask='sha256', salt=32, trailer=1):
    return {'algorithm': 'rsassa_pss', 'parameters': algos.RSASSAPSSParams({
        'hash_algorithm': {'algorithm': hash_name},
        'mask_gen_algorithm': {'algorithm': 'mgf1', 'parameters': {'algorithm': mask}},
        'salt_length': salt, 'trailer_field': trailer})}

def restricted(salt):
    certificate = plain.copy()
    certificate['tbs_certificate']['subject_public_key_info']['algorithm'] = pss(salt=salt)
    return x509.Certificate.load(certificate.dump(force=True))

def token(certificate=plain, algorithm=None, salt=32, references=('signing_certificate',), imprint=None, wrong=False):
    info = tsp.TSTInfo({'version': 'v1', 'policy': '1.2.3', 'serial_number': 1, 'gen_time': now.replace(microsecond=0),
        'message_imprint': {'hash_algorithm': {'algorithm': 'sha256'}, 'hashed_message': imprint or hashlib.sha256(content).digest()}})
    der = certificate.dump()
    values = {
        'signing_certificate': tsp.SigningCertificate({'certs': [{'cert_hash': hashlib.sha1(der + b'x' * wrong).digest()}]}),
        'signing_certificate_v2': tsp.SigningCertificateV2({'certs': [{'cert_hash': hashlib.sha256(der + b'x' * wrong).digest()}]}),
    }
    attributes = cms.CMSAttributes([
        cms.CMSAttribute({'type': 'content_type', 'values': ['tst_info']}),
        cms.CMSAttribute({'type': 'message_digest', 'values': [hashlib.sha256(info.dump()).digest()]}),
        *[cms.CMSAttribute({'type': item, 'values': [values[item]]}) for item in references],
    ])
    scheme = padding.PSS(padding.MGF1(hashes.SHA256()), salt) if algorithm else padding.PKCS1v15()
    signature = key.sign(attributes.dump(), scheme, hashes.SHA256())
    return cms.ContentInfo({'content_type': 'signed_data', 'content': cms.SignedData({
        'version': 'v3', 'digest_algorithms': [{'algorithm': 'sha256'}],
        'encap_content_info': {'content_type': 'tst_info', 'content': core.ParsableOctetString(info.dump())},
        'certificates': [certificate],
        'signer_infos': [{'version': 'v1',
            'sid': {'issuer_and_serial_number': {'issuer': certificate.issuer, 'serial_number': 7}},
            'digest_algorithm': {'algorithm': 'sha256'}, 'signed_attrs': attributes,
            'signature_algorithm': algorithm or {'algorithm': 'rsassa_pkcs1v15'}, 'signature': signature}],
    })}).dump()

def check(**options):
    try:
        return v['verify_timestamp'](token(**options), content)['ok']
    except v['VerificationError'] as error:
        return error.code

print(json.dumps({
    'v1': check(), 'v2': check(references=('signing_certificate_v2',)),
    'both': check(references=('signing_certificate', 'signing_certificate_v2')),
    'none': check(references=()), 'wrong v1': check(wrong=True),
    'wrong v2': check(wrong=True, references=('signing_certificate_v2',)),
    'imprint': check(imprint=b'0' * 32),
    'pss': check(algorithm=pss()), 'pss salt 20': check(algorithm=pss(salt=20), salt=20),
    'pss wrong salt': check(algorithm=pss(salt=20)), 'pss hash': check(algorithm=pss(hash_name='sha512')),
    'pss mask': check(algorithm=pss(mask='sha1')), 'pss trailer': check(algorithm=pss(trailer=2)),
    'pss key': check(certificate=restricted(32), algorithm=pss()),
    'pss key salt': check(certificate=restricted(48), algorithm=pss()),
}))`;
  assert.deepEqual(
    JSON.parse(execFileSync('python3', ['-c', script], { cwd: PROJECT_ROOT, encoding: 'utf8' })),
    {
      v1: true,
      v2: true,
      both: true,
      none: 'INVALID_SIGNED_ATTRIBUTES',
      'wrong v1': 'SIGNING_CERTIFICATE_MISMATCH',
      'wrong v2': 'SIGNING_CERTIFICATE_MISMATCH',
      imprint: 'CONTENT_DIGEST_MISMATCH',
      pss: true,
      'pss salt 20': true,
      'pss wrong salt': 'INVALID_CRYPTOGRAPHIC_SIGNATURE',
      'pss hash': 'INVALID_PSS_PARAMETERS',
      'pss mask': 'UNSUPPORTED_DIGEST_ALGORITHM',
      'pss trailer': 'INVALID_PSS_PARAMETERS',
      'pss key': true,
      'pss key salt': 'INVALID_PSS_PARAMETERS',
    },
  );
});

test('the preparation refuses a document it cannot sign with a public code', async () => {
  const signer = { subjectName: 'CN=PDF Signing Golden Test Signer' };
  const refusedWith = (code) => ({ name: 'HttpError', status: 400, code });
  await assert.rejects(
    createPreparedPdf({
      sourceBuffer: Buffer.concat([fs.readFileSync(SIMPLE_PDF), Buffer.alloc(2048, 'x')]),
      signer,
    }),
    refusedWith('UNREADABLE_PDF'),
  );
  const signed = path.join(tempDir, 'signed-4.pdf');
  await assert.rejects(
    createPreparedPdf({ sourcePath: signed, signer }),
    refusedWith('SIGNATURE_LIMIT'),
  );
});

test('malformed PDF is rejected by the preparation pipeline', async () => {
  const outputPath = path.join(tempDir, 'malformed-prepared.pdf');
  const preparation = spawnSync(
    'python3',
    [
      path.join(PROJECT_ROOT, 'scripts', 'prepare-pyhanko.py'),
      path.join(FIXTURE_ROOT, 'invalid', 'malformed.pdf'),
      '{}',
      outputPath,
    ],
    {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
    },
  );
  assert.notEqual(preparation.status, 0);
  assert.deepEqual(JSON.parse(preparation.stderr), { ok: false, code: 'UNREADABLE_PDF' });
  assert.equal(fs.existsSync(outputPath), false);
});

test('CMS verifier rejects malformed CMS and content or signature tampering', async () => {
  const source = fs.readFileSync(SIMPLE_PDF);
  const prepared = await createPreparedPdf({
    sourceBuffer: source,
    signer: {
      subjectName: 'CN=PDF Signing Golden Test Signer',
      issuerName: 'CN=PDF Signing Golden Test Signer',
      thumbprint: 'GOLDEN-TEST',
      serialNumber: '01',
      validToDate: '2030-01-01T00:00:00Z',
    },
  });
  const cms = createCms(prepared.contentToSign, 'negative');

  await assert.rejects(
    verifyCmsSignature({
      cmsDer: fs.readFileSync(path.join(FIXTURE_ROOT, 'invalid', 'malformed-cms.der')),
      content: prepared.contentToSign,
    }),
    CmsVerificationError,
  );

  const tamperedContent = Buffer.from(prepared.contentToSign);
  tamperedContent[0] ^= 0x01;
  await assert.rejects(
    verifyCmsSignature({ cmsDer: cms, content: tamperedContent }),
    (error) => error instanceof CmsVerificationError && error.code === 'CONTENT_DIGEST_MISMATCH',
  );

  const tamperedCms = Buffer.from(cms);
  tamperedCms[tamperedCms.length - 1] ^= 0x01;
  await assert.rejects(
    verifyCmsSignature({
      cmsDer: tamperedCms,
      content: prepared.contentToSign,
    }),
    CmsVerificationError,
  );

  await assert.rejects(
    verifyCmsSignature({
      cmsDer: createCms(prepared.contentToSign, 'attached', { attached: true }),
      content: prepared.contentToSign,
    }),
    (error) => error instanceof CmsVerificationError && error.code === 'CMS_MUST_BE_DETACHED',
  );

  await assert.rejects(
    verifyCmsSignature({
      cmsDer: createNonCadesCms(prepared.contentToSign, 'missing-ess'),
      content: prepared.contentToSign,
    }),
    (error) => error instanceof CmsVerificationError && error.code === 'INVALID_SIGNED_ATTRIBUTES',
  );
});
