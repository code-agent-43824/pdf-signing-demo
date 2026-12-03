const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { after, before, test } = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const HELPER = path.join(PROJECT_ROOT, 'test', 'gost_cms.py');
const VERIFIER = path.join(PROJECT_ROOT, 'scripts', 'verify-cms.py');
const NORMALIZER = path.join(PROJECT_ROOT, 'scripts', 'normalize-cms.py');

const STREEBOG_256 = '1.2.643.7.1.1.2.2';
const STREEBOG_512 = '1.2.643.7.1.1.2.3';
const KEY_256 = '1.2.643.7.1.1.1.1';
const KEY_512 = '1.2.643.7.1.1.1.2';
const SIGNWITHDIGEST_256 = '1.2.643.7.1.1.3.2';
const SIGNWITHDIGEST_512 = '1.2.643.7.1.1.3.3';

// DER of SignerInfo.signatureAlgorithm and of the TC26-256-A key parameters.
const SIGNWITHDIGEST_256_ABSENT = Buffer.from('300a06082a85030701010302', 'hex');
const SIGNWITHDIGEST_256_NULL = Buffer.from('300c06082a850307010103020500', 'hex');
const KEY_256_NULL = Buffer.from('300c06082a850307010101010500', 'hex');
const KEY_256_WITH_PARAMETERS = Buffer.from(
  '301706082a85030701010101300b06092a8503070102010101',
  'hex',
);

let tempDir;
let contentPath;
const certificates = {};

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-signing-gost-'));
  contentPath = path.join(tempDir, 'content.bin');
  fs.writeFileSync(contentPath, crypto.randomBytes(4096));
  for (const size of ['256', '512']) {
    const certPath = path.join(tempDir, `cert-${size}.der`);
    const keyPath = path.join(tempDir, `key-${size}.bin`);
    execFileSync('python3', [HELPER, 'certificate', size, certPath, keyPath]);
    certificates[size] = { certPath, keyPath };
  }
});

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function signCms(label, size, signatureOid, parameters, digestOid = null) {
  const outputPath = path.join(tempDir, `${label}.der`);
  const { certPath, keyPath } = certificates[size];
  execFileSync('python3', [
    HELPER,
    'sign',
    contentPath,
    certPath,
    keyPath,
    outputPath,
    signatureOid,
    parameters,
    ...(digestOid ? [digestOid] : []),
  ]);
  return fs.readFileSync(outputPath);
}

function normalize(cmsDer) {
  const output = execFileSync('python3', [NORMALIZER], { input: cmsDer.toString('base64') });
  return Buffer.from(output.toString(), 'base64');
}

function verify(cmsDer, content = fs.readFileSync(contentPath)) {
  const cmsPath = path.join(tempDir, 'verify-cms.der');
  const verifyContentPath = path.join(tempDir, 'verify-content.bin');
  fs.writeFileSync(cmsPath, cmsDer);
  fs.writeFileSync(verifyContentPath, content);
  const result = spawnSync('python3', [VERIFIER, 'verify', cmsPath, verifyContentPath], {
    encoding: 'utf8',
  });
  return JSON.parse(result.status === 0 ? result.stdout : result.stderr);
}

function countOccurrences(buffer, needle) {
  let count = 0;
  for (
    let index = buffer.indexOf(needle);
    index !== -1;
    index = buffer.indexOf(needle, index + 1)
  ) {
    count += 1;
  }
  return count;
}

test('RFC 9215 signwithdigest certificates verify with the GOST code and reject tampering', () => {
  const report = JSON.parse(execFileSync('python3', [HELPER, 'rfc9215-vectors']).toString());
  assert.deepEqual(
    report.map(({ signatureAlgorithm, original, tampered }) => ({
      signatureAlgorithm,
      original,
      tampered,
    })),
    [
      {
        signatureAlgorithm: SIGNWITHDIGEST_256,
        original: 'valid',
        tampered: 'INVALID_CRYPTOGRAPHIC_SIGNATURE',
      },
      {
        signatureAlgorithm: SIGNWITHDIGEST_512,
        original: 'valid',
        tampered: 'INVALID_CRYPTOGRAPHIC_SIGNATURE',
      },
    ],
  );
});

test('GOST CMS verifies with the key and the signwithdigest signature OIDs', () => {
  const cases = [
    ['256', KEY_256, 'null', STREEBOG_256],
    ['256', SIGNWITHDIGEST_256, 'absent', STREEBOG_256],
    ['512', KEY_512, 'null', STREEBOG_512],
    ['512', SIGNWITHDIGEST_512, 'absent', STREEBOG_512],
  ];
  for (const [size, signatureOid, parameters, digestOid] of cases) {
    const cmsDer = normalize(signCms(`valid-${signatureOid}`, size, signatureOid, parameters));
    const expectedCertificateSha256 = crypto
      .createHash('sha256')
      .update(fs.readFileSync(certificates[size].certPath))
      .digest('hex');
    assert.deepEqual(verify(cmsDer), {
      ok: true,
      certificateSha256: expectedCertificateSha256,
      digestAlgorithm: digestOid,
      signatureAlgorithm: signatureOid,
    });
  }
});

test('normalizer copies key parameters only for the key OID and keeps signwithdigest without parameters', () => {
  const rutokenCms = signCms('rutoken-4-13', '256', SIGNWITHDIGEST_256, 'absent');
  assert.ok(rutokenCms.includes(SIGNWITHDIGEST_256_ABSENT));
  assert.deepEqual(normalize(rutokenCms), rutokenCms);

  const nullCms = signCms('signwithdigest-null', '256', SIGNWITHDIGEST_256, 'null');
  assert.ok(nullCms.includes(SIGNWITHDIGEST_256_NULL));
  const normalizedNullCms = normalize(nullCms);
  assert.equal(normalizedNullCms.includes(SIGNWITHDIGEST_256_NULL), false);
  assert.ok(normalizedNullCms.includes(SIGNWITHDIGEST_256_ABSENT));
  assert.equal(verify(normalizedNullCms).ok, true);

  const keyOidCms = signCms('key-oid-null', '256', KEY_256, 'null');
  assert.ok(keyOidCms.includes(KEY_256_NULL));
  assert.equal(countOccurrences(keyOidCms, KEY_256_WITH_PARAMETERS), 1);
  const normalizedKeyOidCms = normalize(keyOidCms);
  assert.equal(normalizedKeyOidCms.includes(KEY_256_NULL), false);
  assert.equal(countOccurrences(normalizedKeyOidCms, KEY_256_WITH_PARAMETERS), 2);
});

test('GOST CMS failures name the failing check', () => {
  const content = fs.readFileSync(contentPath);
  const valid = signCms('failure-base', '256', SIGNWITHDIGEST_256, 'absent');

  const wrongContent = Buffer.from(content);
  wrongContent[0] ^= 0x01;
  assert.equal(verify(valid, wrongContent).code, 'CONTENT_DIGEST_MISMATCH');

  // The signature is the last field of the only SignerInfo, so it ends the DER.
  const tamperedSignature = Buffer.from(valid);
  tamperedSignature[tamperedSignature.length - 1] ^= 0x01;
  assert.equal(verify(tamperedSignature).code, 'INVALID_CRYPTOGRAPHIC_SIGNATURE');

  assert.equal(
    verify(signCms('size-mismatch', '256', SIGNWITHDIGEST_512, 'absent')).code,
    'SIGNATURE_DIGEST_MISMATCH',
  );
  assert.equal(
    verify(signCms('digest-mismatch', '256', SIGNWITHDIGEST_256, 'absent', STREEBOG_512)).code,
    'SIGNATURE_DIGEST_MISMATCH',
  );
  // GOST R 34.10-2001 with Streebog: the digest is supported, the signature
  // algorithm is not, and the code says so.
  assert.equal(
    verify(signCms('unsupported-signature', '256', '1.2.643.2.2.3', 'absent')).code,
    'UNSUPPORTED_SIGNATURE_ALGORITHM',
  );
});
