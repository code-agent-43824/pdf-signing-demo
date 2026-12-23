const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { afterEach, test } = require('node:test');

const { HttpError, validateStampConfigBody } = require('../src/http/validation');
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

test('the stamp prints the browser time as is and the server time only as UTC', () => {
  const script = `import json, runpy\nfrom datetime import datetime, timezone\nm = runpy.run_path('scripts/prepare-pyhanko.py')\nctx = m['build_signing_context']\nprint(json.dumps({'local': ctx('2026-12-04T23:59:10-05:00'), 'short': ctx('2026-01-02T03:04+14:00'), 'server': ctx(None, datetime(2026, 12, 5, 4, 59, tzinfo=timezone.utc)), 'metadata': m['build_rendered_metadata'](m['DEFAULT_CONFIG'], {'localTime': '2026-12-04T09:05:00+03:00'})['context']['signing']}))`;
  const result = JSON.parse(
    execFileSync('python3', ['-c', script], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
    }),
  );
  assert.deepEqual(result, {
    local: { date: '04.12.2026', time: '23:59' },
    short: { date: '02.01.2026', time: '03:04' },
    server: { date: '05.12.2026', time: '04:59 UTC' },
    metadata: { date: '04.12.2026', time: '09:05' },
  });
});

test('the designer stamp drops empty or repeated parts and colours unlabeled rows', () => {
  const script = `
import json, runpy
from pathlib import Path
m = runpy.run_path('scripts/prepare-pyhanko.py')
config = m['deep_merge'](m['DEFAULT_CONFIG'], json.loads(Path('config/stamp-config.json').read_text()))
from PIL import Image, ImageDraw
draw = ImageDraw.Draw(Image.new('RGBA', (1, 1)))
fonts = m['load_stamp_fonts'](config['appearance'])
def rows(subject):
    metadata = m['build_rendered_metadata'](config, {'subjectName': subject, 'localTime': '2026-05-24T14:32:00+03:00'})
    return metadata
person = rows('CN=Петрова Анна Сергеевна, C=RU')
company = rows('CN=ООО Ромашка, O=ООО Ромашка')
employee = rows('CN=Иванов Иван Иванович, O=ООО «Альфа Трейд»')
inspected = m['build_rendered_metadata'](config, {'subjectName': 'Иванов Иван Иванович', 'subjectOrganization': 'ООО «Альфа Трейд»', 'localTime': '2026-05-24T14:32:00+03:00'})
items = m['layout_stamp_text'](draw, config['appearance'], employee, fonts, int(config['appearance']['width']) * 4)
print(json.dumps({
    'title': employee['title_lines'],
    'person': [row['value'] for row in person['rows']],
    'company': [row['value'] for row in company['rows']],
    'employee': [row['value'] for row in employee['rows']],
    'inspected': [row['value'] for row in inspected['rows']],
    'items': [[position[1], text, color] for position, text, _font, color in items],
}))
`;
  const result = JSON.parse(
    execFileSync('python3', ['-c', script], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
    }),
  );
  assert.deepEqual(result.title, ['ЭЛЕКТРОННАЯ ПОДПИСЬ']);
  assert.deepEqual(result.person, ['Петрова Анна Сергеевна', '24.05.2026 · 14:32']);
  assert.deepEqual(result.company, ['ООО Ромашка', '24.05.2026 · 14:32']);
  assert.deepEqual(result.employee, [
    'Иванов Иван Иванович · ООО «Альфа Трейд»',
    '24.05.2026 · 14:32',
  ]);
  assert.deepEqual(result.inspected, result.employee, 'the verifier names the organization');
  const colors = result.items.map(([, , color]) => color);
  assert.deepEqual(colors, ['#D71920', '#657180', '#657180', '#98A2AE']);
  const tops = result.items.map(([top]) => top);
  for (let index = 1; index < tops.length; index += 1) {
    assert.ok(tops[index] - tops[index - 1] >= 30, `line ${index} overlaps: ${tops}`);
  }
});

test('stamp grows so that a wrapped certificate ID does not push the last row off the stamp', () => {
  // A long name with a long organization wraps to three lines, more than the
  // configured height allows. The lowest text pixel must stay clear of the
  // border, the height grows only as needed, and a stamp that fits keeps its
  // configured height.
  const script = `
import json, runpy
from pathlib import Path
m = runpy.run_path('scripts/prepare-pyhanko.py')
signer = {
    'subjectName': 'CN=Константинопольский Александр Владиславович, O=Общество с ограниченной ответственностью «Очень длинное название компании»',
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
    for row in config['content']['rows']:
        row.pop('color', None)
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

test('adjacent stamp positions of the project config do not overlap on an A4 page', () => {
  // Every row is filled up to its maxLines, so the stamp is as tall as
  // fit_stamp_height can make it with this config. Boxes come from the same
  // placement plan prepare-pyhanko.py uses for the signature widget.
  const script = `
import json, runpy
from pathlib import Path
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
m = runpy.run_path('scripts/prepare-pyhanko.py')
config = m['deep_merge'](
    m['DEFAULT_CONFIG'],
    json.loads(Path('config/stamp-config.json').read_text()),
)
configured_height = config['appearance']['height']
signer = {
    'subjectName': 'CN=Иванов Иван Иванович',
    'issuerName': 'CN=Тестовый УЦ',
    'thumbprint': 'A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90',
    'validToDate': '2027-01-01T00:00:00Z',
}
metadata = m['build_rendered_metadata'](config, signer)
for row in metadata['rows']:
    row['value'] = ' '.join(['Щупальцеобразный'] * 64)
m['fit_stamp_height'](config, metadata)
width = config['appearance']['width']
height = config['appearance']['height']

def box(plan):
    x, y = plan['positions'][plan['widget_page_ix']]
    return [x, y, x + width, y + height]

with Path('test/fixtures/pdf/simple.pdf').open('rb') as source:
    writer = IncrementalPdfFileWriter(source)
    grid = [
        box(m['build_placement_plan'](config, writer, index))
        for index in range(1, int(config['limits']['maxSignatures']) + 1)
    ]
    presets = {
        key: box(m['build_placement_plan'](dict(config, requestedStampPosition=key), writer, 1))
        for key in m['QUICK_POSITION_PRESETS']
    }
    page = m['page_dimensions'](writer, 0)
print(json.dumps({
    'page': page,
    'width': width,
    'height': height,
    'configuredHeight': configured_height,
    'grid': grid,
    'presets': presets,
    'pythonPresets': m['QUICK_POSITION_PRESETS'],
}))
`;
  const projectRoot = path.resolve(__dirname, '..');
  const result = JSON.parse(
    execFileSync('python3', ['-c', script], { cwd: projectRoot, encoding: 'utf8' }),
  );
  const [pageWidth, pageHeight] = result.page;
  assert.deepEqual(result.page, [595, 842]);
  assert.ok(result.height > result.configuredHeight, JSON.stringify(result));

  const overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  for (const [name, boxes] of [
    ['grid', result.grid],
    ['presets', Object.values(result.presets)],
  ]) {
    assert.equal(boxes.length, 4, name);
    for (const [index, box] of boxes.entries()) {
      assert.ok(
        box[0] >= 0 && box[1] >= 0 && box[2] <= pageWidth && box[3] <= pageHeight,
        `${name} #${index + 1} leaves the page: ${JSON.stringify(box)}`,
      );
      for (const other of boxes.slice(index + 1)) {
        assert.ok(
          !overlaps(box, other),
          `${name} boxes overlap: ${JSON.stringify(box)} ${JSON.stringify(other)}`,
        );
      }
    }
  }

  // The browser presets are the server presets. Choosing one keeps the size
  // the user set in millimetres: a wider stamp may reach the next position,
  // and the UI marks positions by the real size (placement.occupiedPresets).
  const window = {};
  vm.runInNewContext(
    fs.readFileSync(path.join(projectRoot, 'public', 'modules', 'placement.js'), 'utf8'),
    { window },
  );
  const { presets: browserPresets, createPlacementController } = window.PdfSigningPlacement;
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(browserPresets).map(([key, { anchor, offsetX, offsetY }]) => [
        key,
        { anchor, offsetX, offsetY },
      ]),
    ),
    result.pythonPresets,
  );
  let config = {
    appearance: { width: result.width + 22 },
    placements: { rules: [{ placement: {} }] },
  };
  const controller = createPlacementController({
    document: { querySelectorAll: () => [] },
    ensureShape: (value) => JSON.parse(JSON.stringify(value)),
    getConfig: () => config,
    getDefaultRule: (value) => value.placements.rules[0],
    getSelected: () => 'right',
    setConfig: (value) => {
      config = value;
    },
    setSelected: () => {},
  });
  for (const key of Object.keys(browserPresets)) {
    assert.equal(controller.apply(key), true);
    assert.equal(config.appearance.width, result.width + 22, key);
  }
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

test('a word wider than the stamp breaks inside it and repeated names are joined', () => {
  const script = `
import json, runpy, sys
from PIL import Image, ImageDraw, ImageFont
m = runpy.run_path('scripts/prepare-pyhanko.py')
draw = ImageDraw.Draw(Image.new('RGBA', (1, 1)))
font = ImageFont.truetype('public/assets/fonts/stamp/' + sys.argv[1], 20)
word = 'Сверхдлиннаяфамилиябезпробелов'
lines = m['wrap_text_lines'](draw, 'Иван ' + word + ' Петров', font, 120, max_lines=8)
from asn1crypto import x509
v = runpy.run_path('scripts/verify-cms.py')
name = lambda pairs: x509.Name(name='', value=x509.RDNSequence([x509.RelativeDistinguishedName([x509.NameTypeAndValue({'type': t, 'value': x509.DirectoryString(name='utf8_string', value=x509.UTF8String(s))})]) for t, s in pairs]))
text = v['name_text']
print(json.dumps({
    'joined': ''.join(lines).replace(' ', '') == 'Иван' + word + 'Петров',
    'fits': all(draw.textlength(line, font=font) <= 120 for line in lines),
    'two': text(name([('common_name', 'First'), ('common_name', 'Second')]), *v['DISPLAY_NAME_KEYS']),
    'organization': text(name([('organization_name', 'Only Org')]), *v['DISPLAY_NAME_KEYS']),
}))`;
  const font = fs
    .readdirSync(path.join(__dirname, '..', 'public', 'assets', 'fonts', 'stamp'))
    .find((name) => name.endsWith('.ttf'));
  assert.deepEqual(
    JSON.parse(execFileSync('python3', ['-c', script, font], { encoding: 'utf8' })),
    { joined: true, fits: true, two: 'First, Second', organization: 'Only Org' },
  );
});

test('every choice of the settings form is one the server accepts, and none is missing', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const base = JSON.parse(fs.readFileSync(path.join(root, 'config', 'stamp-config.json'), 'utf8'));
  for (const font of Object.values(base.appearance.fonts)) font.path = 'font-0000000000000000';
  const [rule] = base.placements.rules;
  Object.assign(rule.pages, { page: 1, start: 1, end: 1, pages: [1] });
  Object.assign(rule.placement, { x: 0, y: 0, columns: 1, stepX: 0, stepY: 0 });
  const optionsOf = (id) => {
    const [, body] = new RegExp(`<select id="${id}">([\\s\\S]*?)</select>`).exec(html);
    return [...body.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]);
  };
  const selects = {
    placementPagesMode: ['pages', 'mode'],
    placementWidgetPageMode: ['pages', 'widgetPageMode'],
    placementMode: ['placement', 'mode'],
    placementAnchor: ['placement', 'anchor'],
  };
  for (const [id, [group, key]] of Object.entries(selects)) {
    const options = optionsOf(id);
    for (const option of options) {
      const stampConfig = structuredClone(base);
      stampConfig.placements.rules[0][group][key] = option;
      assert.doesNotThrow(() => validateStampConfigBody({ stampConfig }), `${id}: ${option}`);
    }
    // A value the form does not know would be saved as an empty string.
    const stampConfig = structuredClone(base);
    stampConfig.placements.rules[0][group][key] = '';
    assert.throws(
      () => validateStampConfigBody({ stampConfig }),
      (error) => {
        const { allowedValues } = error.details.errors.find(
          (item) => item.keyword === 'enum',
        ).params;
        assert.deepEqual([...options].sort(), [...allowedValues].sort());
        return true;
      },
    );
  }
});
