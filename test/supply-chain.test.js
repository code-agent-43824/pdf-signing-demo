const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}

function lockedPythonPackages(lockFile = 'requirements.txt') {
  const lock = fs.readFileSync(path.join(root, lockFile), 'utf8');
  const packages = new Map();
  const entries = lock.split(/(?=^[A-Za-z0-9_.-]+==)/m);

  for (const entry of entries) {
    const match = entry.match(/^([A-Za-z0-9_.-]+)==([^\s\\]+)/);
    if (!match) continue;
    assert.match(entry, /--hash=sha256:/, `${match[1]} must be hash locked`);
    packages.set(match[1].toLowerCase().replace(/[_.]+/g, '-'), match[2]);
  }
  return packages;
}

test('runtime dependency trees are minimal and fully locked', () => {
  const packageJson = readJson('package.json');
  assert.deepEqual(Object.keys(packageJson.dependencies).sort(), ['ajv', 'express', 'pdf-lib']);
  // No Node or npm pin: by the owner's decision the project follows the newest
  // Node and the npm bundled with it.
  assert.equal(fs.existsSync(path.join(root, '.node-version')), false);
  assert.equal(packageJson.engines, undefined);
  assert.equal(packageJson.packageManager, undefined);
  assert.equal(readJson('sbom/node.cdx.json').metadata.tools, undefined);

  const packageLock = readJson('package-lock.json');
  for (const removed of [
    '@qiwitech/cryptopro',
    '@signpdf/placeholder-pdf-lib',
    '@signpdf/signpdf',
    '@signpdf/utils',
  ]) {
    assert.equal(packageLock.packages[`node_modules/${removed}`], undefined);
  }

  const pythonPackages = lockedPythonPackages();
  assert.ok(pythonPackages.size >= 20);
  for (const direct of ['asn1crypto', 'gostcrypto', 'pillow', 'pyhanko', 'pypdf', 'reportlab']) {
    assert.ok(pythonPackages.has(direct), `${direct} must be locked`);
  }
});

test('PDF Signing uses its own production Node path, separate from shared services', () => {
  const runtime = '/home/openclaw/runtime/pdf-signing-node/bin/node';
  const unit = fs.readFileSync(path.join(root, 'deploy', 'pdf-signing-demo.service'), 'utf8');
  const deploy = fs.readFileSync(path.join(root, 'scripts', 'deploy-production.sh'), 'utf8');
  assert.ok(unit.includes(`ExecStart=${runtime} src/server.js`));
  assert.ok(deploy.includes(`node_bin="${'${NODE_BIN:-'}${runtime}}"`));
});

test('the only accepted Python advisory is for Pillow 13.0.0 without ImageMath', () => {
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.deepEqual(workflow.match(/--ignore-vuln \S+/g), ['--ignore-vuln CVE-2026-137940']);
  assert.equal(
    lockedPythonPackages().get('pillow'),
    '13.0.0',
    'Pillow changed: drop the --ignore-vuln exception from ci.yml together with this test',
  );
  for (const script of fs.readdirSync(path.join(root, 'scripts'))) {
    if (!script.endsWith('.py')) continue;
    const source = fs.readFileSync(path.join(root, 'scripts', script), 'utf8');
    assert.doesNotMatch(source, /ImageMath/, `${script} must not use the vulnerable ImageMath`);
  }
});

test('lint tools are exact dev pins that stay out of the runtime trees', () => {
  const packageJson = readJson('package.json');
  assert.deepEqual(Object.keys(packageJson.devDependencies), ['@biomejs/biome']);
  assert.match(packageJson.devDependencies['@biomejs/biome'], /^\d+\.\d+\.\d+$/);

  const devPythonPackages = lockedPythonPackages('requirements-dev.txt');
  assert.deepEqual([...devPythonPackages.keys()], ['ruff']);
  assert.equal(lockedPythonPackages().has('ruff'), false);

  const deploy = fs.readFileSync(path.join(root, 'scripts', 'deploy-production.sh'), 'utf8');
  assert.match(deploy, /ci --omit=dev/);
  assert.doesNotMatch(deploy, /requirements-dev/);
});

test('committed CycloneDX manifests match both lockfiles', () => {
  const pythonPackages = lockedPythonPackages();
  const pythonSbom = readJson('sbom/python.cdx.json');
  const sbomPythonPackages = new Map(
    pythonSbom.components.map((component) => [component.name, component.version]),
  );
  assert.deepEqual(sbomPythonPackages, pythonPackages);

  const nodeSbom = readJson('sbom/node.cdx.json');
  assert.equal(nodeSbom.bomFormat, 'CycloneDX');
  assert.equal(nodeSbom.specVersion, '1.5');
  assert.equal(nodeSbom.metadata.component.name, 'pdf-signing-demo');
  assert.equal(nodeSbom.metadata.component.type, 'application');
  assert.equal('serialNumber' in nodeSbom, false);
  assert.equal('timestamp' in nodeSbom.metadata, false);

  const nodeNames = new Set(nodeSbom.components.map((component) => component.name));
  for (const direct of ['ajv', 'express', 'pdf-lib']) {
    assert.ok(nodeNames.has(direct), `${direct} must be present in Node SBOM`);
  }
});
