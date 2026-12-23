const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { after, before, test } = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SPIKE_DIR = path.join(PROJECT_ROOT, 'spikes', '001-cades-bes-provider-capability');
const FIXTURE = Buffer.from(
  fs.readFileSync(path.join(SPIKE_DIR, 'fixture.hex'), 'ascii').trim(),
  'hex',
);
const ALL_RESULTS = [
  'cryptopro:attached',
  'cryptopro:detached',
  'rutoken:attached',
  'rutoken:detached',
];

let tempDir;
let certPath;
let keyPath;
let fileCounter = 0;

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cades-bes-spike-'));
  certPath = path.join(tempDir, 'cert.pem');
  keyPath = path.join(tempDir, 'key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '1',
      '-subj',
      '/CN=CAdES BES spike test',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
});

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function nextPath(name) {
  fileCounter += 1;
  return path.join(tempDir, `${fileCounter}-${name}`);
}

// A real CMS over the fixture in one packaging, as a plugin would return it.
function createCmsBase64(packaging) {
  const content = nextPath('content.bin');
  const output = nextPath('cms.der');
  fs.writeFileSync(content, FIXTURE);
  execFileSync('python3', [
    path.join(PROJECT_ROOT, 'test', 'create_cms.py'),
    content,
    certPath,
    keyPath,
    output,
    ...(packaging === 'attached' ? ['--attached'] : []),
  ]);
  return fs.readFileSync(output).toString('base64');
}

function createBundle() {
  return {
    version: 1,
    fixtureSha256: crypto.createHash('sha256').update(FIXTURE).digest('hex'),
    results: ALL_RESULTS.map((key) => {
      const [provider, packaging] = key.split(':');
      return { provider, packaging, cmsBase64: createCmsBase64(packaging) };
    }),
  };
}

// Strings are analyzer flags, objects are bundles written to files.
function analyze(...args) {
  const argv = args.map((arg) => {
    if (typeof arg === 'string') return arg;
    const file = nextPath('bundle.json');
    fs.writeFileSync(file, JSON.stringify(arg));
    return file;
  });
  return spawnSync('python3', [path.join(SPIKE_DIR, 'analyze.py'), ...argv], {
    encoding: 'utf8',
  });
}

test('CAdES-BES spike analyzer validates four results and fails closed', () => {
  const bundle = createBundle();
  const analyzed = analyze(bundle);
  assert.equal(analyzed.status, 0, analyzed.stderr);
  const report = JSON.parse(analyzed.stdout);
  assert.equal(report.verdict, 'VALIDATED');
  assert.equal(report.fixtureBytes, FIXTURE.length);
  assert.deepEqual(
    report.results.map((item) => [
      `${item.provider}:${item.packaging}`,
      item.embeddedContentPresent,
      item.cryptographicIntegrity,
      item.signingCertificateV2,
    ]),
    ALL_RESULTS.map((key) => [key, key.endsWith(':attached'), 'valid', true]),
  );
  assert.deepEqual(report.missing, []);
  for (const item of report.results) {
    assert.deepEqual(item.signedAttributeOids, [
      '1.2.840.113549.1.9.3',
      '1.2.840.113549.1.9.5',
      '1.2.840.113549.1.9.4',
      '1.2.840.113549.1.9.16.2.47',
    ]);
    assert.equal(item.digestAlgorithmParameters, 'null');
    assert.deepEqual(item.certificateKeys, [
      { algorithm: '1.2.840.113549.1.1.1', parameters: 'null' },
    ]);
  }

  // Plugins in two browsers give two files; together they are one result.
  const only = (provider) => ({
    ...bundle,
    results: bundle.results.filter((item) => item.provider === provider),
  });
  const split = analyze(only('cryptopro'), only('rutoken'));
  assert.equal(split.status, 0, split.stderr);
  assert.equal(JSON.parse(split.stdout).verdict, 'VALIDATED');
  assert.match(analyze(only('cryptopro')).stderr, /all four unique provider\/packaging/);
  assert.match(analyze(bundle, only('rutoken')).stderr, /all four unique provider\/packaging/);
  assert.match(
    analyze(only('cryptopro'), { ...only('rutoken'), fixtureSha256: '0'.repeat(64) }).stderr,
    /fixture identity mismatch/,
  );
  const swapped = structuredClone(bundle);
  const cryptoProResults = swapped.results.filter((item) => item.provider === 'cryptopro');
  [cryptoProResults[0].cmsBase64, cryptoProResults[1].cmsBase64] = [
    cryptoProResults[1].cmsBase64,
    cryptoProResults[0].cmsBase64,
  ];
  assert.match(analyze(swapped).stderr, /packaging does not match/);

  // One provider alone: a partial verdict that still fails closed.
  const partial = analyze('--partial', only('rutoken'));
  assert.equal(partial.status, 0, partial.stderr);
  const partialReport = JSON.parse(partial.stdout);
  assert.equal(partialReport.verdict, 'PARTIAL');
  assert.deepEqual(partialReport.missing, ['cryptopro:attached', 'cryptopro:detached']);
  assert.deepEqual(
    partialReport.results.map((item) => [item.packaging, item.cryptographicIntegrity]),
    [
      ['attached', 'valid'],
      ['detached', 'valid'],
    ],
  );
  assert.equal(JSON.parse(analyze('--partial', bundle).stdout).verdict, 'VALIDATED');
  assert.match(analyze('--partial', only('rutoken'), only('rutoken')).stderr, /must be unique/);
  assert.match(analyze('--partial', { ...bundle, results: [] }).stderr, /must be unique/);
  assert.match(analyze('--partial', swapped).stderr, /packaging does not match/);
  assert.match(analyze('--partial').stderr, /usage: analyze\.py \[--partial\]/);

  // GOST keys carry a parameter set and a digest OID; asn1crypto cannot read
  // them, so the analyzer parses the raw encoding.
  const described = spawnSync(
    'python3',
    [
      '-c',
      [
        'import importlib.util, json, sys',
        "spec = importlib.util.spec_from_file_location('analyze', sys.argv[1])",
        'analyze = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(analyze)',
        'print(json.dumps([analyze.describe_parameters(bytes.fromhex(v)) for v in sys.argv[2:]]))',
      ].join('\n'),
      path.join(SPIKE_DIR, 'analyze.py'),
      '',
      '0500',
      '301506092a8503070102010101' + '06082a85030701010202',
      '06082a85030701010202',
      '0401ff',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(described.status, 0, described.stderr);
  assert.deepEqual(JSON.parse(described.stdout), [
    'absent',
    'null',
    ['1.2.643.7.1.2.1.1.1', '1.2.643.7.1.1.2.2'],
    ['1.2.643.7.1.1.2.2'],
    'present',
  ]);
});
