const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const VENDOR_DIR = path.join(PROJECT_ROOT, 'public', 'vendor');

test('runtime crypto scripts are local, checksummed and SRI-pinned', () => {
  const manifest = fs.readFileSync(path.join(VENDOR_DIR, 'SHA256SUMS'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const entries = manifest
    .trim()
    .split('\n')
    .map((line) => {
      const match = line.match(/^([0-9a-f]{64}) {2}([A-Za-z0-9_.-]+)$/);
      assert.ok(match, `invalid checksum line: ${line}`);
      return { expected: match[1], name: match[2] };
    });

  assert.deepEqual(entries.map(({ name }) => name).sort(), [
    'cadesplugin_api.js',
    'rutoken-plugin.min.js',
  ]);
  for (const { expected, name } of entries) {
    const content = fs.readFileSync(path.join(VENDOR_DIR, name));
    assert.equal(crypto.createHash('sha256').update(content).digest('hex'), expected);
    const sri = `sha384-${crypto.createHash('sha384').update(content).digest('base64')}`;
    assert.match(app, new RegExp(sri.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  const runtimeConfig = app.match(/const CRYPTO_SCRIPTS = \{[\s\S]*?\n\};/)?.[0] || '';
  assert.match(runtimeConfig, /cryptopro:[\s\S]*\.\/vendor\/cadesplugin_api\.js/);
  assert.match(runtimeConfig, /rutoken:[\s\S]*\.\/vendor\/rutoken-plugin\.min\.js/);
  assert.doesNotMatch(runtimeConfig, /https?:\/\//);
  assert.match(app, /script\.integrity = asset\.integrity/);
  assert.match(app, /script\.crossOrigin = 'anonymous'/);
});

const FIREFOX_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64; rv:156.0) Gecko/20100101 Firefox/156.0';
const CHROME_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';

// Runs the pinned CryptoPro loader (as Firefox unless told otherwise) with no
// extension answering and returns its load timer, everything it appended to
// the document and its window message listeners.
function loadCryptoProLoader(userAgent = FIREFOX_USER_AGENT) {
  const timers = [];
  const appended = [];
  const messageListeners = [];
  const byId = new Map();
  const createElement = () => ({
    style: {},
    innerHTML: '',
    addEventListener() {},
    getElementsByTagName: () => [],
    setAttribute(name, value) {
      this[name] = value;
    },
  });
  const body = {
    appendChild(element) {
      appended.push(element);
      byId.set(element.id, element);
    },
  };
  const sandbox = {
    Promise,
    navigator: { userAgent, mimeTypes: {} },
    document: {
      hidden: false,
      readyState: 'complete',
      createElement,
      getElementsByTagName: () => [body],
      getElementById: (id) => byId.get(id) || createElement(),
      addEventListener() {},
    },
    setTimeout(callback) {
      timers.push(callback);
      return timers.length;
    },
    postMessage() {},
    addEventListener(type, listener) {
      if (type === 'message') messageListeners.push(listener);
    },
  };
  sandbox.window = sandbox;
  vm.runInContext(
    fs.readFileSync(path.join(VENDOR_DIR, 'cadesplugin_api.js'), 'utf8'),
    vm.createContext(sandbox),
  );
  return { appended, messageListeners, sandbox, timers };
}

test('CryptoPro loader calls the extension hook only once the extension script loads', async () => {
  // public/modules/cryptopro-adapter.js reads the extension state from
  // window.cadesplugin_extension_loaded_callback.
  const scripts = (loader) => loader.appended.filter(({ src }) => src);

  const chromeWithout = loadCryptoProLoader(CHROME_USER_AGENT);
  let chromeCalls = 0;
  chromeWithout.sandbox.cadesplugin_extension_loaded_callback = () => (chromeCalls += 1);
  scripts(chromeWithout)[0].onerror({});
  scripts(chromeWithout)[1].onerror({});
  assert.deepEqual(
    scripts(chromeWithout).map(({ src }) => src),
    [
      'chrome-extension://iifchhfnnmpdbibifmljnfjhpififfog/nmcades_plugin_api.js',
      'chrome-extension://pfhgbfnnjiafkhfdkmpiflachepdcjod/nmcades_plugin_api.js',
    ],
  );
  await assert.rejects(chromeWithout.sandbox.cadesplugin, /Плагин недоступен/);
  assert.equal(chromeCalls, 0);

  const chromeWith = loadCryptoProLoader(CHROME_USER_AGENT);
  chromeWith.sandbox.cadesplugin_extension_loaded_callback = () => (chromeCalls += 1);
  scripts(chromeWith)[0].onerror({});
  scripts(chromeWith)[1].onload();
  assert.equal(chromeCalls, 1);

  const firefox = loadCryptoProLoader();
  let firefoxCalls = 0;
  firefox.sandbox.cadesplugin_extension_loaded_callback = () => (firefoxCalls += 1);
  assert.deepEqual(scripts(firefox), [], 'Firefox waits for the extension to name its script');
  for (const listener of firefox.messageListeners) {
    listener({ data: 'cadesplugin_loaded url:moz-extension://0a1b2c/nmcades_plugin_api.js' });
  }
  assert.deepEqual(
    scripts(firefox).map(({ src }) => src),
    ['moz-extension://0a1b2c/nmcades_plugin_api.js'],
  );
  assert.equal(firefoxCalls, 0);
  // What the extension's script defines; the loader asks it for the plugin next.
  firefox.sandbox.cpcsp_chrome_nmcades = { check_chrome_plugin() {} };
  scripts(firefox)[0].onload();
  assert.equal(firefoxCalls, 1);
});

test('CryptoPro loader reads the install-prompt flag when its load timer fires', async () => {
  const silenced = loadCryptoProLoader();
  assert.equal(silenced.timers.length, 1);
  silenced.sandbox.cadesplugin_skip_extension_install = true;
  silenced.timers[0]();
  assert.deepEqual(silenced.appended, []);
  await assert.rejects(silenced.sandbox.cadesplugin, /Истекло время ожидания загрузки плагина/);

  const prompting = loadCryptoProLoader();
  prompting.timers[0]();
  assert.deepEqual(
    prompting.appended.map(({ id }) => id),
    ['cadesplugin_ovr'],
  );
  await assert.rejects(prompting.sandbox.cadesplugin, /Истекло время ожидания загрузки плагина/);
});

test('the Rutoken script uses the extension object present when it runs, as the adapter expects', async () => {
  // rutoken-plugin.min.js reads the extension's page object once. Without it
  // the adapter creates the object itself and reruns the script after a failed
  // check (public/modules/rutoken-adapter.js).
  const source = fs.readFileSync(path.join(VENDOR_DIR, 'rutoken-plugin.min.js'), 'utf8');
  const adapter = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'rutoken-adapter.js'),
    'utf8',
  );
  const objectId = adapter.match(/const EXTENSION_OBJECT_ID = '([^']+)';/)[1];
  assert.ok(
    source.includes(`window["${objectId}"]`),
    'the adapter names the object the script reads',
  );

  const sandbox = { Promise, navigator: { mimeTypes: {} } };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context);
  const rutoken = sandbox.rutoken;
  await rutoken.ready;
  assert.equal(await rutoken.isExtensionInstalled(), false);

  const missing = new Error('content.js did not answer');
  sandbox[objectId] = { initialize: () => Promise.reject(missing) };
  assert.equal(await rutoken.isExtensionInstalled(), false, 'the first run never looks again');
  vm.runInContext(source, context);
  assert.equal(sandbox.rutoken, rutoken, 'a rerun updates the same object');
  await assert.rejects(rutoken.ready, (error) => error === missing);
  assert.equal(await rutoken.isExtensionInstalled(), false);

  const calls = [];
  sandbox[objectId] = {
    initialize: async () => calls.push('initialize'),
    isPluginInstalled: async () => calls.push('isPluginInstalled') > 0,
  };
  vm.runInContext(source, context);
  await rutoken.ready;
  assert.deepEqual(calls, ['initialize', 'isPluginInstalled']);
  assert.equal(await rutoken.isExtensionInstalled(), true);
  assert.equal(await rutoken.isPluginInstalled(), true);
});

test('HTML has no inline script or event-handler escape hatch', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length > 0);
  for (const script of scripts) {
    assert.match(script[1], /\bsrc=/i);
    assert.equal(script[2].trim(), '');
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
});
