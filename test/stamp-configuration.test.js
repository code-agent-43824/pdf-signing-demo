const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { afterEach, test } = require('node:test');

const { HttpError } = require('../src/http/validation');
const { createStampConfiguration } = require('../src/stamp/configuration');

const temporaryDirectories = [];

test('default stamp has no invented signing reason and renders certificate expiry in UTC', () => {
  const script = `import json, runpy\nfrom copy import deepcopy\nm = runpy.run_path('scripts/prepare-pyhanko.py')\nsigner = {'issuerName': 'CN=Test CA', 'validToDate': '2027-09-28T16:36:05+03:00'}\nmetadata = m['build_rendered_metadata'](m['DEFAULT_CONFIG'], signer)\nlegacy = deepcopy(m['DEFAULT_CONFIG'])\nlegacy['signatureObject']['reason'] = 'Выдан: {signer.issuer}'\nlegacy_reason = m['build_rendered_metadata'](legacy, signer)['reason']\nlegacy['signatureObject']['reason'] = 'Согласовано'\nexplicit_reason = m['build_rendered_metadata'](legacy, signer)['reason']\nprint(json.dumps({'reason': metadata['reason'], 'row': metadata['rows'][-1]['value'], 'raw': signer['validToDate'], 'legacy': legacy_reason, 'explicit': explicit_reason}))`;
  const result = JSON.parse(
    execFileSync('python3', ['-c', script], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
    }),
  );
  assert.equal(result.reason, '');
  assert.equal(result.legacy, '');
  assert.equal(result.explicit, 'Согласовано');
  assert.equal(result.row, '28.09.2027 13:36 UTC');
  assert.equal(result.raw, '2027-09-28T16:36:05+03:00');
});

test('stamp grows so that a wrapped certificate ID does not push the last row off the stamp', () => {
  // A certificate ID is the 64-character SHA-256 and always wraps to two
  // lines. The lowest text pixel must stay clear of the border, the height
  // grows only as needed, and a stamp that fits keeps its configured height.
  const script = `
import json, runpy
from pathlib import Path
m = runpy.run_path('scripts/prepare-pyhanko.py')
signer = {
    'subjectName': 'CN=Иванов Иван Иванович',
    'issuerName': 'CN=Тестовый УЦ',
    'thumbprint': 'A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90',
    'validToDate': '2027-01-01T00:00:00Z',
}
text_color = (0x0D, 0x4D, 0xC5)

def lowest_text_row(image):
    pixels = image.convert('RGB').load()
    for y in range(image.height - 1, -1, -1):
        for x in range(image.width):
            if sum(abs(a - b) for a, b in zip(pixels[x, y], text_color)) < 60:
                return y
    return None

# Every case uses the project's stamp fonts (public/assets/fonts/stamp): the
# DejaVu fonts of DEFAULT_CONFIG are system fonts the server does not have.
def project_config(**appearance):
    config = m['deep_merge'](
        m['DEFAULT_CONFIG'],
        json.loads(Path('config/stamp-config.json').read_text()),
    )
    config['appearance'].update(appearance)
    return config

result = {}
crowded = project_config(imageScale=8)
crowded['appearance']['layout']['valueLineHeight'] = 1200
for row in crowded['content']['rows']:
    row['value'] = 'W' * 1024
    row['maxLines'] = 20
    row['breakAnywhere'] = True
for name, config in (
    ('project', project_config()),
    ('roomy', project_config(height=120)),
    ('crowded', crowded),
):
    config['appearance']['textColor'] = '#0D4DC5'
    metadata = m['build_rendered_metadata'](config, signer)
    configured = config['appearance']['height']
    m['fit_stamp_height'](config, metadata)
    if name == 'crowded':
        result[name] = {'fitted': config['appearance']['height'], 'scale': 8, 'maxSide': m['MAX_RENDERED_STAMP_SIDE']}
        continue
    image = m['render_stamp_image'](config, metadata)
    result[name] = {
        'configured': configured,
        'fitted': config['appearance']['height'],
        'imageHeight': image.height,
        'lowestTextRow': lowest_text_row(image),
        'scale': config['appearance']['imageScale'],
        'border': config['appearance']['borderWidth'],
    }
print(json.dumps(result))
`;
  const result = JSON.parse(
    execFileSync('python3', ['-c', script], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
    }),
  );
  const { crowded, project, roomy } = result;
  assert.ok(project.fitted > project.configured, JSON.stringify(project));
  assert.equal(project.imageHeight, project.fitted * project.scale);
  assert.ok(project.lowestTextRow !== null);
  assert.ok(
    project.lowestTextRow < project.imageHeight - project.border - 2 * project.scale,
    JSON.stringify(project),
  );
  assert.equal(roomy.fitted, roomy.configured);
  assert.ok(roomy.lowestTextRow < roomy.imageHeight - roomy.border - 2 * roomy.scale);

  // Growth never passes the rendered side the API accepts for a configured stamp.
  const validation = fs.readFileSync(
    path.resolve(__dirname, '..', 'src', 'http', 'validation.js'),
    'utf8',
  );
  assert.equal(Number(validation.match(/^const MAX_STAMP_SIDE = (\d+);$/m)?.[1]), crowded.maxSide);
  assert.equal(crowded.fitted, Math.floor(crowded.maxSide / crowded.scale));
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function createFixture() {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-config-'));
  temporaryDirectories.push(projectRoot);
  const fontsDir = path.join(projectRoot, 'assets', 'fonts');
  fs.mkdirSync(path.join(fontsDir, 'nested'), { recursive: true });
  const regularFont = path.join(fontsDir, 'Regular.ttf');
  const boldFont = path.join(fontsDir, 'nested', 'Bold.otf');
  fs.writeFileSync(regularFont, 'regular-font-fixture');
  fs.writeFileSync(boldFont, 'bold-font-fixture');
  fs.writeFileSync(path.join(fontsDir, 'ignored.txt'), 'not-a-font');

  const config = {
    appearance: {
      fonts: {
        title: { path: path.relative(projectRoot, boldFont), size: 18 },
        label: { path: path.relative(projectRoot, regularFont), size: 12 },
        value: { path: path.relative(projectRoot, regularFont), size: 12 },
      },
    },
  };
  const stampConfigPath = path.join(projectRoot, 'stamp-config.json');
  fs.writeFileSync(stampConfigPath, JSON.stringify(config));
  const service = createStampConfiguration({
    projectRoot,
    localFontsDir: fontsDir,
    stampConfigPath,
    fontDirs: [fontsDir],
  });
  return { boldFont, config, regularFont, service };
}

test('stamp configuration maps server font paths to opaque IDs and back', () => {
  const { boldFont, config, regularFont, service } = createFixture();
  const catalog = service.createCatalog();
  const clientConfig = service.toClient(config, catalog);

  assert.equal(catalog.fonts.length, 2);
  for (const role of ['title', 'label', 'value']) {
    assert.match(clientConfig.appearance.fonts[role].path, /^font-[0-9a-f]{16}$/);
    assert.equal(path.isAbsolute(clientConfig.appearance.fonts[role].path), false);
  }
  assert.deepEqual(
    service.listAvailable(catalog),
    catalog.fonts.map((font) => ({ id: font.id, label: font.label })),
  );
  assert.deepEqual(
    service
      .listAvailable(catalog)
      .map((font) => font.label)
      .sort(),
    ['Bold', 'Regular'],
  );

  const serverConfig = service.toServer(clientConfig, catalog);
  assert.equal(serverConfig.appearance.fonts.title.path, boldFont);
  assert.equal(serverConfig.appearance.fonts.label.path, regularFont);
  assert.equal(serverConfig.appearance.fonts.value.path, regularFont);
  assert.deepEqual(config.appearance.fonts.label.path, 'assets/fonts/Regular.ttf');
});

test('stamp configuration rejects unavailable paths and unknown opaque IDs', () => {
  const { config, service } = createFixture();
  const catalog = service.createCatalog();
  const missingPathConfig = structuredClone(config);
  missingPathConfig.appearance.fonts.title.path = 'assets/fonts/Missing.ttf';
  assert.throws(
    () => service.toClient(missingPathConfig, catalog),
    /Configured stamp font is unavailable/,
  );

  const clientConfig = service.toClient(config, catalog);
  clientConfig.appearance.fonts.title.path = 'font-0000000000000000';
  assert.throws(
    () => service.toServer(clientConfig, catalog),
    (error) => error instanceof HttpError && error.status === 400 && error.code === 'UNKNOWN_FONT',
  );
});

test('stamp configuration reads only a JSON object', () => {
  const { service } = createFixture();
  assert.equal(typeof service.parse(service.read()), 'object');
  assert.throws(() => service.parse('[]'), /must be a JSON object/);
  assert.throws(() => service.parse('null'), /must be a JSON object/);
  assert.throws(() => service.parse('{'), SyntaxError);
});
