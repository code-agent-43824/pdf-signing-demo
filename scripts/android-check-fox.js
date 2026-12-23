// Opens the site in CryptoPro Fox (Firefox for Android with a built-in CSP and
// plug-in) through geckodriver, prints what the CryptoPro diagnostics say,
// issues a throwaway certificate in the public CryptoPro test CA and signs a
// fixture PDF with it. The key lives and dies with the emulator.
// Usage: android-check-fox.js <site> <output directory>; geckodriver listens
// on 127.0.0.1:4444 and the application is already installed.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { promisify } = require('node:util');

const [site, outputDir] = process.argv.slice(2);
const TEST_CA = 'https://testgost2012.cryptopro.ru/certsrv';
const FIXTURE = path.join(__dirname, '../test/fixtures/pdf/simple.pdf');
const ADB = path.join(process.env.ANDROID_HOME, 'platform-tools/adb');
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const PACKAGE = 'org.mozilla.firefox_cp';

async function webdriver(method, endpoint, body) {
  const response = await fetch(`http://127.0.0.1:4444${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(`${value.error}: ${value.message}`);
  return value;
}

const adb = async (...args) =>
  (await promisify(execFile)(ADB, args, { encoding: 'buffer', maxBuffer: 2 ** 26 })).stdout;

async function readWindow() {
  const dump = (await adb('exec-out', 'uiautomator dump /dev/tty 2>/dev/null')).toString();
  const attribute = (node, name) => node.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? '';
  return [...dump.matchAll(/<node (?:"[^"]*"|[^">])*>/g)]
    .map(([node]) => ({
      text: attribute(node, 'text'),
      type: attribute(node, 'class').split('.').pop(),
      enabled: attribute(node, 'enabled') === 'true',
      bounds: (attribute(node, 'bounds').match(/-?\d+/g) ?? []).map(Number),
    }))
    .filter(({ bounds }) => bounds.length === 4);
}

const tap = ({ bounds: [left, top, right, bottom] }) =>
  `input tap ${(left + right) >> 1} ${(top + bottom) >> 1}`;

// The CSP asks for random input, passwords and consent in Android windows of
// its own, which geckodriver does not see. Answers them until stopped: agrees,
// types the container password, unless told to cancel it, and feeds the random
// number screen with touches.
const PASSWORD = '12345678';
function answerCspDialogs() {
  const answers = { cancelPassword: false, cancelled: 0 };
  let stopped = false;
  let shown = '';
  let count = 0;
  const step = async () => {
    const top = (
      await adb('shell', 'dumpsys activity activities | grep -m1 ResumedActivity')
    ).toString();
    if (!top.includes('CSPDialogActivity')) {
      shown = '';
      return;
    }
    const nodes = await readWindow();
    const texts = nodes.filter(({ text }) => text).map(({ type, text }) => `${type}: ${text}`);
    if (texts.join() !== shown) {
      shown = texts.join();
      count += 1;
      console.log(
        `CSP window ${count}:`,
        texts.length ? texts : nodes.map(({ type }) => type).join(' '),
      );
      fs.writeFileSync(
        path.join(outputDir, `csp-window-${count}.png`),
        await adb('exec-out', 'screencap', '-p'),
      );
    }
    const button = (label) =>
      nodes.find(({ type, text, enabled }) => type === 'Button' && enabled && label.test(text));
    const fields = nodes.filter(({ type }) => type === 'EditText');
    if (fields.length === 1 && answers.cancelPassword) {
      answers.cancelPassword = false;
      answers.cancelled += 1;
      await adb('shell', tap(button(/^(cancel|отмена)$/i)));
      return;
    }
    // An empty field reports its hint. One field a step: the keyboard moves them.
    const empty = fields.find(({ text }) => /[a-zа-я]/i.test(text));
    if (empty) {
      await adb('shell', `${tap(empty)}; input text ${PASSWORD}`);
      return;
    }
    const agree = button(/^(ok|ок|yes|да|allow|разрешить|next|далее)$/i);
    if (agree) {
      await adb('shell', tap(agree));
      return;
    }
    const progress = shown.match(/: (\d+)%/);
    if (!progress) return;
    // A tap and a swipe add under 6 %. Not one touch more than needed: past
    // 100 % it lands beside the next window, and that cancels the operation.
    const touches = Math.max(1, Math.floor((100 - Number(progress[1])) / 6));
    const point = () =>
      `${150 + Math.floor(Math.random() * 780)} ${700 + Math.floor(Math.random() * 900)}`;
    await adb(
      'shell',
      Array.from(
        { length: touches },
        () => `input tap ${point()}; input swipe ${point()} ${point()} 60`,
      ).join('; '),
    );
  };
  const loop = (async () => {
    while (!stopped) {
      await step().catch((error) => console.log(`CSP window: ${error.message.slice(0, 200)}`));
      await delay(1500);
    }
  })();
  answers.stop = async () => {
    stopped = true;
    await loop;
  };
  return answers;
}

// Runs in the page, as the plug-in's own demo page does it.
const CREATE_REQUEST = `
  const done = arguments[arguments.length - 1];
  (async () => {
    const create = (name) => cadesplugin.CreateObjectAsync('X509Enrollment.' + name);
    const key = await create('CX509PrivateKey');
    await key.propset_ProviderName('Crypto-Pro GOST R 34.10-2012 Cryptographic Service Provider');
    await key.propset_ProviderType(80);
    await key.propset_KeySpec(1);
    const request = await create('CX509CertificateRequestPkcs10');
    await request.InitializeFromPrivateKey(1, key, '');
    const name = await create('CX500DistinguishedName');
    await name.Encode('CN="Android Test Signer"');
    await request.propset_Subject(name);
    const usage = await create('CX509ExtensionKeyUsage');
    await usage.InitializeEncode(0xf0);
    await (await request.X509Extensions).Add(usage);
    const enroll = await create('CX509Enrollment');
    await enroll.InitializeFromRequest(request);
    return enroll.CreateRequest(1);
  })().then((value) => done({ value }), (error) => done({ error: cadesplugin.getLastError(error) }));`;

const INSTALL_CERTIFICATE = `
  const done = arguments[arguments.length - 1];
  (async () => {
    const enroll = await cadesplugin.CreateObjectAsync('X509Enrollment.CX509Enrollment');
    await enroll.Initialize(1);
    // 4: the root of the test CA is not trusted on this device.
    await enroll.InstallResponse(4, arguments[0], 7, '');
    return 'installed';
  })().then((value) => done({ value }), (error) => done({ error: cadesplugin.getLastError(error) }));`;

// Without it the CSP refuses to sign: 0x800B0109, an untrusted root.
const TRUST_ROOT = `
  const done = arguments[arguments.length - 1];
  (async () => {
    const certificate = await cadesplugin.CreateObjectAsync('CAdESCOM.Certificate');
    await certificate.Import(arguments[0]);
    const store = await cadesplugin.CreateObjectAsync('CAdESCOM.Store');
    await store.Open(2, 'Root', 2);
    await store.Add(certificate);
    await store.Close();
    return 'trusted';
  })().then((value) => done({ value }), (error) => done({ error: cadesplugin.getLastError(error) }));`;

async function readRoot() {
  const page = await (await fetch(`${TEST_CA}/certcarc.asp`)).text();
  const renewal = page.match(/nRenewals\s*=\s*(\d+)/)?.[1] ?? '0';
  const root = await (
    await fetch(`${TEST_CA}/certnew.cer?ReqID=CACert&Renewal=${renewal}&Enc=b64`)
  ).text();
  return root.replace(/-----[^-]+-----|\s/g, '');
}

async function issueCertificate(request) {
  const form = new URLSearchParams({
    CertRequest: request,
    Mode: 'newreq',
    TargetStoreFlags: '0',
    SaveCert: 'yes',
  });
  const page = await (
    await fetch(`${TEST_CA}/certfnsh.asp`, { method: 'POST', body: form })
  ).text();
  const id = page.match(/ReqID=\d+/)?.[0];
  if (!id) throw new Error('the test CA issued no certificate');
  return (await fetch(`${TEST_CA}/certnew.p7b?${id}&Enc=b64`)).text();
}

async function until(what, seconds, check) {
  for (let left = seconds; left > 0; left -= 1) {
    const value = await check();
    if (value) return value;
    await delay(1000);
  }
  throw new Error(`no ${what} in ${seconds} s`);
}

async function enrollAndSign(session, run) {
  const runAsync = async (script, ...args) => {
    const { value, error } = await webdriver('POST', `${session}/execute/async`, { script, args });
    if (error) throw new Error(error);
    return value;
  };
  // A real click: sharing a file needs a user gesture.
  const click = async (selector) => {
    const element = await webdriver('POST', `${session}/element`, {
      using: 'css selector',
      value: selector,
    });
    await webdriver('POST', `${session}/element/${element[ELEMENT]}/click`, {});
  };
  const visible = (id) =>
    run(
      `const node = document.getElementById('${id}'); return Boolean(node?.getClientRects().length && !node.disabled)`,
    );
  const answers = answerCspDialogs();
  try {
    const request = await runAsync(CREATE_REQUEST);
    console.log(`certificate request: ${request.length} characters`);
    console.log(
      'certificate:',
      await runAsync(INSTALL_CERTIFICATE, await issueCertificate(request)),
    );

    console.log(
      'root:',
      await runAsync(TRUST_ROOT, await readRoot()).catch(async (error) => {
        const files = await adb(
          'shell',
          `find /data/data/${PACKAGE} -name '*.sto' -o -name '*.csto'`,
        );
        return `${error.message}\n${files}`;
      }),
    );

    await webdriver('POST', `${session}/url`, { url: site });
    await run(
      `const bytes = Uint8Array.from(atob(arguments[0]), (char) => char.charCodeAt(0));
       const transfer = new DataTransfer();
       transfer.items.add(new File([bytes], 'android-check.pdf', { type: 'application/pdf' }));
       const input = document.getElementById('pdfUpload');
       input.files = transfer.files;
       input.dispatchEvent(new Event('change', { bubbles: true }));`,
      fs.readFileSync(FIXTURE, 'base64'),
    );
    console.log('after the upload:', await readDiagnostics(run));
    const sign = async () => {
      await until('active sign button', 60, () => visible('signButton'));
      await click('#signButton');
      await until('confirmation', 30, () => visible('confirmSigning'));
      await click('#confirmSigning');
    };
    const errorShown = () =>
      run(`return document.querySelector('#errorDialog')?.getClientRects().length > 0`);
    // A cancelled password returns to the form without an error window.
    answers.cancelPassword = true;
    await sign();
    await until(
      'password window',
      60,
      async () => answers.cancelled || (await errorShown()) || (await visible('resultDialog')),
    );
    await delay(4000);
    console.log('after the cancel:', {
      cancelled: answers.cancelled,
      error: await errorShown(),
      signButton: await visible('signButton'),
    });
    await sign();
    await until('answer', 90, async () => (await errorShown()) || (await visible('resultDialog')));
    await until('result', 1, () => visible('resultDialog'));
    console.log(
      'signed:',
      await run(`return {
        title: document.getElementById('resultTitle').textContent.trim(),
        details: document.getElementById('verificationDetails').textContent.replace(/\\s+/g, ' ').trim(),
        share: Boolean(document.getElementById('resultShareButton').getClientRects().length),
        download: Boolean(document.getElementById('resultDownloadButton').getClientRects().length),
        overflow: document.documentElement.scrollWidth - innerWidth,
      }`),
    );
  } catch (error) {
    const state = await run(
      `return document.body.innerText.replace(/\\s+/g, ' ').slice(0, 1500)`,
    ).catch(String);
    console.log('page:', state);
    throw error;
  } finally {
    await answers.stop();
  }
  await webdriver('GET', `${session}/screenshot`).then((image) =>
    fs.writeFileSync(path.join(outputDir, 'fox-signed.png'), Buffer.from(image, 'base64')),
  );
  console.log(
    'canShare:',
    await run(`return typeof navigator.canShare === 'function'
      && navigator.canShare({ files: [new File(['x'], 'x.pdf', { type: 'application/pdf' })] })`),
  );
  if (await visible('resultShareButton')) return;
  await click('#resultDownloadButton');
  await delay(5000);
  fs.writeFileSync(
    path.join(outputDir, 'fox-download.png'),
    await adb('exec-out', 'screencap', '-p'),
  );
  const confirm = (await readWindow()).find(({ text }) => /^(download|скачать)$/i.test(text));
  if (confirm) await adb('shell', tap(confirm));
  await delay(8000);
  fs.writeFileSync(
    path.join(outputDir, 'fox-downloaded.png'),
    await adb('exec-out', 'screencap', '-p'),
  );
  const listing = (await adb('shell', 'ls /sdcard/Download/*.pdf 2>/dev/null || true')).toString();
  const files = listing.trim().split('\n').filter(Boolean);
  if (files.length === 0) throw new Error('the signed PDF was not saved');
  for (const file of files) {
    const pdf = (await adb('exec-out', `cat '${file}'`)).toString('latin1');
    const byteRanges = pdf.match(/\/ByteRange/g)?.length ?? 0;
    console.log('downloaded:', { file, bytes: pdf.length, header: pdf.slice(0, 8), byteRanges });
  }
}

async function readDiagnostics(run) {
  await run(`document.querySelector('[data-plugin-option="cryptopro"] .plugin-choice').click()`);
  // The plug-in may still be starting: read the final state, not the first.
  let facts;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await delay(2000);
    facts = await run(`return {
      diagnostics: document.getElementById('cryptoproDiagnostics').textContent.replace(/\\s+/g, ' ').trim(),
      error: document.querySelector('[data-plugin-error="cryptopro"]').textContent.trim(),
      certificates: document.getElementById('certificateCountHint').textContent.trim(),
      width: innerWidth,
      overflow: document.documentElement.scrollWidth - innerWidth,
      userAgent: navigator.userAgent,
    }`);
    if (!facts.diagnostics.includes('Проверка…')) break;
  }
  return facts;
}

async function main() {
  // A cold emulator sometimes starts the application too slowly for geckodriver.
  const start = () =>
    webdriver('POST', '/session', {
      capabilities: {
        alwaysMatch: {
          'moz:firefoxOptions': {
            androidPackage: PACKAGE,
            androidActivity: 'org.mozilla.fenix.IntentReceiverActivity',
            // `performancetest` is Firefox's own switch that skips the first-run
            // screens; geckodriver clears the application data, so they come back.
            androidIntentArguments: [
              ...['-a', 'android.intent.action.VIEW', '-d', 'about:blank'],
              ...['--ez', 'performancetest', 'true'],
            ],
          },
        },
      },
    });
  let started;
  for (let attempt = 1; !started; attempt += 1) {
    started = await start().catch(async (error) => {
      if (attempt === 5) throw error;
      console.log(`start ${attempt}: ${error.message}`);
      await delay(10_000);
    });
  }
  const { sessionId, capabilities } = started;
  const session = `/session/${sessionId}`;
  const run = (script, ...args) => webdriver('POST', `${session}/execute/sync`, { script, args });
  try {
    await webdriver('POST', `${session}/timeouts`, { script: 120_000 });
    console.log(`engine: ${capabilities.browserName} ${capabilities.browserVersion}`);
    // The built-in extension may attach only after the first page.
    for (let load = 1; load <= 3; load += 1) {
      await delay(10_000);
      await webdriver('POST', `${session}/url`, { url: site });
      const facts = await readDiagnostics(run);
      console.log(`load ${load}:`, facts);
      if (!facts.diagnostics.includes('Не найдено')) break;
    }
    await enrollAndSign(session, run);
  } finally {
    await webdriver('GET', `${session}/screenshot`).then(
      (image) =>
        fs.writeFileSync(path.join(outputDir, 'fox-site.png'), Buffer.from(image, 'base64')),
      (error) => console.log(`no page screenshot: ${error.message}`),
    );
    await webdriver('DELETE', session);
  }
}

main().catch((error) => {
  console.error(`android-check-fox: ${error.message}`);
  process.exitCode = 1;
});
