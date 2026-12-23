// Opens the site in CryptoPro Fox (Firefox for Android with a built-in CSP and
// plug-in) through geckodriver and prints what the CryptoPro diagnostics say.
// Usage: android-check-fox.js <site> <screenshot.png>; geckodriver listens on
// 127.0.0.1:4444 and the application is already installed.
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

const [site, screenshotPath] = process.argv.slice(2);
const PACKAGE = 'org.mozilla.firefox_cp';

async function webdriver(method, path, body) {
  const response = await fetch(`http://127.0.0.1:4444${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(`${value.error}: ${value.message}`);
  return value;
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
  const { sessionId, capabilities } = await webdriver('POST', '/session', {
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
  const session = `/session/${sessionId}`;
  const run = (script) => webdriver('POST', `${session}/execute/sync`, { script, args: [] });
  try {
    console.log(`engine: ${capabilities.browserName} ${capabilities.browserVersion}`);
    // The built-in extension may attach only after the first page.
    for (let load = 1; load <= 3; load += 1) {
      await delay(10_000);
      await webdriver('POST', `${session}/url`, { url: site });
      const facts = await readDiagnostics(run);
      console.log(`load ${load}:`, facts);
      if (!facts.diagnostics.includes('Не найдено')) break;
    }
  } finally {
    const image = await webdriver('GET', `${session}/screenshot`);
    fs.writeFileSync(screenshotPath, Buffer.from(image, 'base64'));
    await webdriver('DELETE', session);
  }
}

main().catch((error) => {
  console.error(`android-check-fox: ${error.message}`);
  process.exitCode = 1;
});
