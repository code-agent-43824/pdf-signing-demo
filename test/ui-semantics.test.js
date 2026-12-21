const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const PROJECT_ROOT = path.resolve(__dirname, '..');

test('PDF preview has no decorative controls or fictitious page and zoom values', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const viewer = html.match(/<section class="viewer"[^>]*>([\s\S]*?)<\/section>/)?.[1] || '';
  const document = viewer.match(/<div id="documentPreview"[\s\S]*/)?.[0] || '';
  assert.match(document, /id="viewerFileName"/);
  assert.match(document, /id="sourcePdf"/);
  assert.match(document, /id="signedPdf"/);
  // The browser's own PDF viewer pages and zooms; the page adds no controls
  // of its own over the document, only the result actions above it.
  assert.doesNotMatch(document, /<button|<a\b|viewer-tool|viewer-burger|1 \/ 1|100%|PDF preview/);
  assert.doesNotMatch(viewer, /1 \/ 1|100%|zoom|Масштаб/i);
});

test('UI separates integrity, trust and qualified status without false success claim', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const previewUi = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'preview-ui.js'),
    'utf8',
  );
  const cryptoProAdapter = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'cryptopro-adapter.js'),
    'utf8',
  );
  const rutokenAdapter = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'rutoken-adapter.js'),
    'utf8',
  );
  const styles = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'styles.css'), 'utf8');

  assert.match(html, /Подписание PDF электронной подписью/);
  assert.match(html, /id="integrityStatusBadge"/);
  assert.match(html, /id="trustStatusBadge"/);
  assert.match(html, /id="qualifiedStatusBadge"/);
  assert.match(html, /Целостность CMS/);
  assert.match(html, /Доверие сертификату/);
  assert.match(html, /Квалифицированный статус/);
  assert.match(html, /id="resultInfoToggle"[^>]*aria-expanded="false"/);
  assert.match(html, /Информация о подписанном файле/);
  assert.match(html, /id="verificationDetails" class="verification-details hidden"/);
  assert.doesNotMatch(html, /успешно подписан[а-яё\s]*квалифицированной электронной подписью/i);

  assert.match(previewUi, /verification\?\.integrity\?\.status !== 'valid'/);
  assert.match(previewUi, /verification\?\.trust\?\.status !== 'not_checked'/);
  assert.match(previewUi, /verification\?\.qualified\?\.status !== 'not_checked'/);
  assert.match(previewUi, /downloadLink\.href = completeData\.downloadUrl/);
  assert.match(previewUi, /можно просматривать и скачивать несколько раз/);
  assert.match(previewUi, /setDetailsExpanded\(false\)/);
  assert.match(app, /resultInfoToggle.*addEventListener\('click'/s);
  assert.match(previewUi, /Цепочка доверия, срок, отзыв и назначение ключа не проверялись/);
  assert.match(
    cryptoProAdapter,
    /const cmsSignature = await signedData\.SignHash\([\s\S]*?return normalizeBase64\(cmsSignature\);/,
  );
  assert.match(
    rutokenAdapter,
    /const cmsSignature = await plugin\.sign\([\s\S]*?return normalizeBase64\(cmsSignature\);/,
  );
  assert.match(
    styles,
    /@media \(max-width: 980px\)[\s\S]*?\.verification-item-head\s*\{\s*flex-direction: column;/,
  );
});

test('UI requires an explicit, digest-bound signing confirmation', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const orchestrator = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'signing-orchestrator.js'),
    'utf8',
  );

  assert.match(html, /id="signingConfirmationDialogTemplate"/);
  assert.match(html, /id="confirmationDocumentName"/);
  assert.match(html, /id="confirmationDocumentDigest"/);
  assert.match(html, /id="confirmationCertificateFingerprint"/);
  assert.match(html, /id="confirmSigning"/);
  assert.match(app, /window\.crypto\.subtle\.digest\('SHA-256', bytes\)/);
  assert.match(
    orchestrator,
    /await confirm\(\{[\s\S]*documentName:[\s\S]*documentDigest,[\s\S]*certificate: context\.certificate/,
  );
  assert.ok(orchestrator.indexOf('await confirm(') < orchestrator.indexOf('apiClient.prepare('));
});

test('certificate usability and Rutoken PIN lifecycle are fail-closed', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const cryptoProAdapter = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'cryptopro-adapter.js'),
    'utf8',
  );
  const rutokenAdapter = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'rutoken-adapter.js'),
    'utf8',
  );
  const certificateHelpers = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'certificates.js'),
    'utf8',
  );
  const dialogs = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'dialogs.js'),
    'utf8',
  );

  assert.match(certificateHelpers, /isCertificateDateWindowValid/);
  assert.match(cryptoProAdapter, /HasPrivateKey/);
  assert.match(cryptoProAdapter, /IsDigitalSignatureEnabled/);
  assert.match(cryptoProAdapter, /IsNonRepudiationEnabled/);
  // USER certificates, then uncategorized ones (owner decision 2026-10-03);
  // no other category is listed.
  const enumeration =
    rutokenAdapter.match(/async function enumerateCertificates[\s\S]*?return result;/)?.[0] || '';
  assert.match(
    enumeration,
    /\[plugin\.CERT_CATEGORY_USER, 'user'\],\s*\[plugin\.CERT_CATEGORY_UNSPEC, 'unspec'\],\s*\]/,
  );
  assert.doesNotMatch(enumeration, /CERT_CATEGORY_(?!USER\b|UNSPEC\b)/);
  assert.match(html, /id="rutokenPinInput"[^>]*data-sensitive-input/);
  // Chrome must not take the PIN for a site password: its own form keeps
  // the page's fields out of the login pair, and `one-time-code` keeps it
  // out of the password manager (docs/JOURNAL.md, 2026-12-05).
  const pinTemplate =
    html.match(/<template id="rutokenPinDialogTemplate">([\s\S]*?)<\/template>/)?.[1] || '';
  assert.match(pinTemplate, /<form id="rutokenPinForm"[^>]*autocomplete="off"/);
  assert.match(pinTemplate, /id="rutokenPinInput"[^>]*autocomplete="one-time-code"/);
  assert.doesNotMatch(pinTemplate, /new-password|current-password/);
  assert.equal((pinTemplate.match(/<input\b/g) || []).length, 1);
  assert.match(
    dialogs,
    /querySelectorAll\?\.\('\[data-sensitive-input\]'\)[\s\S]*input\.value = ''/,
  );
  assert.match(app, /finally \{\s*pin = '';/);
  assert.match(app, /querySelectorAll\('\[data-sensitive-input\]'\)[\s\S]*input\.value = ''/);
  assert.doesNotMatch(app, /state\.[A-Za-z0-9_]*pin/i);
});

test('certificate hint tells filtered certificates from missing ones', () => {
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  assert.match(
    app,
    /const skipped = describeSkippedCertificates\(getActiveProviderState\(\)\?\.skippedCertificates\);/,
  );
  assert.match(
    app,
    /countNode\.textContent = state\.pluginReady && skipped \? `\$\{hint\} \$\{skipped\}` : hint;/,
  );
  assert.match(
    app,
    /Сайт видит сертификаты категории «пользовательский» \(USER\) и без категории \(UNSPEC\)/,
  );
  assert.match(app, /Сайт видит только сертификаты из хранилища «Личное»/);
  assert.match(app, /provider\.skippedCertificates = snapshot\?\.skippedCertificates \|\| \{\};/);
});

test('signing UI is guarded by the explicit client workflow', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const workflow = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'signing-state.js'),
    'utf8',
  );
  const orchestrator = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'signing-orchestrator.js'),
    'utf8',
  );

  assert.match(html, /modules\/signing-state\.js/);
  assert.match(app, /signingWorkflow\.can\('start'\)/);
  assert.match(orchestrator, /workflow\.transition\('confirmed'\)[\s\S]*apiClient\.prepare/);
  assert.match(orchestrator, /workflow\.transition\('signed'\)[\s\S]*apiClient\.complete/);
  assert.match(orchestrator, /apiClient\.complete[\s\S]*workflow\.transition\('completed'\)/);
  assert.match(workflow, /Signing transition \$\{phase\} -> \$\{event\} is not allowed/);
});

test('only a ready plugin is selected and remembered; leaving CryptoPro stops its wait', () => {
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  // Owner decision 2026-12-21: no plugin is selected in advance; the
  // remembered one is checked on load and selected only when ready.
  assert.doesNotMatch(html, /name="cryptoStack"[^>]*\bchecked\b/);
  const savedStack = app.match(/function getSavedCryptoStack\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(savedStack, /localStorage\.getItem\(CRYPTO_STACK_STORAGE_KEY\)/);
  assert.doesNotMatch(savedStack, /:checked/);
  const controls = app.match(/function syncCryptoStackControls\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(
    controls,
    /input\.checked = state\.pluginReady && input\.value === state\.activeCryptoStack/,
  );
  assert.ok(controls.indexOf('if (!state.pluginReady) return;') < controls.indexOf('setItem'));
  const sync = app.match(/function syncActiveProviderState\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(sync, /state\.pluginReady = isCryptoStackReady\(state\.activeCryptoStack\)/);
  assert.match(
    app,
    /setStepState\('certificateStep', \{\s*active: hasDocument && state\.pluginReady,/,
  );
  // A replacement document starts the steps over (owner decision
  // 2026-12-21): only once it is accepted, so a cancelled picker changes
  // nothing.
  const selectFile = app.match(/async function selectFile\(file\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(selectFile, /const replacing = Boolean\(state\.document\);/);
  assert.match(selectFile, /if \(replacing\) resetCryptoSelection\(\);\s*accepted = true;/);
  const reset = app.match(/function resetCryptoSelection\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(reset, /state\.activeCryptoStack = mode;\s*state\.selectedCertificate = null;/);
  assert.doesNotMatch(reset, /stampConfig/);

  const switchStack =
    app.match(/async function switchCryptoStack\(mode\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(switchStack, /stopCryptoProInitialization\(\)/);
  assert.match(app, /cryptopro\.initialize\(\{\s*signal: initialization\.signal,?\s*\}\)/);
});

test('provider adapters own plugin discovery, diagnostics and device lifecycle', () => {
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const cryptoProAdapter = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'cryptopro-adapter.js'),
    'utf8',
  );
  const rutokenAdapter = fs.readFileSync(
    path.join(PROJECT_ROOT, 'public', 'modules', 'rutoken-adapter.js'),
    'utf8',
  );

  assert.match(cryptoProAdapter, /function createEnvironment[\s\S]*root\.cadesplugin/);
  assert.match(rutokenAdapter, /function createEnvironment[\s\S]*root\.rutoken/);
  assert.match(rutokenAdapter, /function attachTokenMonitor[\s\S]*tokenMonitor/);
  assert.match(rutokenAdapter, /function bindRefreshEvents/);
  assert.doesNotMatch(app, /function bindRutokenTokenMonitor/);
  assert.doesNotMatch(app, /function refreshRutokenEnvironment/);
  assert.doesNotMatch(app, /isExtensionInstalled|isPluginInstalled|loadPlugin/);
  assert.doesNotMatch(app, /tokenMonitor\(/);
  assert.doesNotMatch(app, /window\.(?:cadesplugin|rutoken)/);
});

test('plugin details toggle is bound once, not on every plugin switch', () => {
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  // Two click listeners on «Подробнее» open and close the panel on the same
  // click: the binding runs once, at the top level of app.js.
  const bindings = app.match(/querySelectorAll\('\[data-plugin-more\]'\)/g) || [];
  assert.equal(bindings.length, 1);
  assert.match(app, /^document\.querySelectorAll\('\[data-plugin-more\]'\)\.forEach/m);
  for (const name of ['syncCryptoStackControls', 'switchCryptoStack', 'renderPluginStep']) {
    const body = app.match(new RegExp(`function ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}`))?.[1];
    assert.ok(body, name);
    assert.doesNotMatch(body, /addEventListener/, name);
  }
});

test('steps column shows an opened step and marks what lies under the sign bar', () => {
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const styles = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'styles.css'), 'utf8');
  // The stamp step opened under the sticky sign bar unnoticed (review of
  // 42f8d2b): a step that opens is scrolled above the bar, and the bar
  // shows an edge while more of the column lies below it.
  const setStepState = app.match(/function setStepState\([^)]*\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(setStepState);
  assert.match(setStepState, /const opening = active && step\.classList\.contains\('is-muted'\)/);
  assert.match(setStepState, /if \(opening\)[^\n]*revealStep\(step\)/);
  const revealStep = app.match(/function revealStep\(step\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(revealStep);
  assert.match(revealStep, /column\.scrollHeight <= column\.clientHeight\) return/);
  assert.match(revealStep, /\.sign-bar/);
  assert.match(app, /column\.addEventListener\('scroll', syncColumnOverflow/);
  assert.match(app, /ResizeObserver\(syncColumnOverflow\)/);
  assert.match(app, /classList\.toggle\('has-more-below', moreBelow\)/);
  assert.match(styles, /\.settings\.has-more-below \.sign-bar::before \{\s*opacity: 1;/);
  // The edge is drawn outside the bar's box: changing the bar's height would
  // change the column's and flip the state while scrolling.
  const edge = styles.match(/\.sign-bar::before \{([^}]*)\}/)?.[1] || '';
  assert.match(edge, /position: absolute;/);
  assert.match(edge, /pointer-events: none;/);
});

test('the stamp scale replaces the millimetre fields and reaches the server', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  assert.match(html, /Масштаб<\/span>[\s\S]*?<select id="stampScale">/);
  assert.doesNotMatch(html, /stampWidthMm|stampHeightMm|>мм</);
  assert.match(app, /const STAMP_SCALES = \[0\.75, 1, 1\.5, 2\];/);
  // Preview, signing and the occupied positions all use the scaled stamp;
  // the advanced editor keeps the config without the scale.
  assert.equal(app.match(/stampConfig: effectiveStampConfig\(\)/g)?.length, 2);
  assert.doesNotMatch(app, /stampConfig: state\.stampConfig/);
  assert.equal(
    app.match(/occupiedPresets\(state\.document\.facts, scaledStampSize\(\)\)/g)?.length,
    2,
  );
});

test('refresh buttons recheck only the plugin in focus', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  for (const [title, id] of [
    ['pluginStepTitle', 'pluginRefreshButton'],
    ['certificateStepTitle', 'certificateRefreshButton'],
  ]) {
    assert.match(
      html,
      new RegExp(`id="${title}"[^\\n]*\\n\\s*<button id="${id}" class="refresh-button step-tool"`),
    );
  }
  assert.match(app, /byId\('pluginRefreshButton'\)[\s\S]*?refreshActivePlugin\(\);/);
  assert.match(
    app,
    /byId\('certificateRefreshButton'\)[\s\S]*?refreshActivePlugin\(\{ certificatesOnly: true \}\);/,
  );
  const refresh = app.match(/async function refreshActivePlugin[\s\S]*?\n}\n/)?.[0] || '';
  assert.match(refresh, /if \(isCryptoCheckRunning\(\)\) return;/);
  assert.match(refresh, /initActiveCryptoStack\(\{ force: true \}\)/);
  assert.doesNotMatch(refresh, /cryptoProviders\.cryptopro|switchCryptoStack/);
  // Placed after the step states, which reset the disabled flags.
  assert.match(app, /renderStampControls\(\);\n\s*renderRefreshButtons\(\);/);
});

test('certificates are chosen in a dialog; the step shows the button or the chosen card', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  const step = html.match(/<section id="certificateStep"[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(step, /id="certificateChooseButton"[^>]*>Выбрать сертификат</);
  assert.match(step, /id="selectedCertificateButton"/);
  assert.doesNotMatch(step, /name="certificate"|certificateList/);
  const dialog =
    html.match(/<template id="certificatePickerDialogTemplate">[\s\S]*?<\/template>/)?.[0] || '';
  assert.match(dialog, /class="modal-title">Выбор сертификата</);
  assert.match(dialog, />Выберите сертификат для подписания документа</);
  assert.match(dialog, /id="cancelCertificatePicker"[^>]*>Отмена</);
  assert.match(dialog, /id="confirmCertificatePicker"[^>]*>Выбрать</);
  assert.match(
    app,
    /Сертификаты подгружаются только для активного плагина\. Сейчас активен \$\{getCryptoStackLabel\(\)\}\./,
  );
  assert.match(app, /dialogManager\.openCertificatePicker\(/);
  // A list changed while the dialog was open: the choice is found again by key.
  assert.match(app, /state\.certificates\.find\(\(item\) => getCertificateKey\(item\) === key\)/);
});

test('the upload shows the document icon, real progress and «Документ загружен»', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
  assert.doesNotMatch(html, /dropLoader|class="loader/);
  assert.match(html, /id="dropProgress" class="progress hidden" role="progressbar"/);
  assert.match(app, /loading: 'Загружаем документ',\n\s*done: 'Документ загружен',/);
  assert.match(app, /uploadDocumentBytes\(bytes, file\.name, \{\n\s*onProgress:/);
  assert.match(app, /setUploadProgress\(sent === null \? null : sent \* UPLOAD_SENT_SHARE\)/);
});

test('the waiting dialog runs the mock phases of «Индикатор чтения Рутокена»', () => {
  const styles = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'styles.css'), 'utf8');
  const rule = (selector) => {
    const match = styles.match(new RegExp(`\\n${selector.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`));
    assert.ok(match, selector);
    return match[1];
  };
  const pixels = (block, property) => Number(block.match(new RegExp(`${property}: (-?\\d+)px`))[1]);
  const track = rule('.token-progress');
  const bar = rule('.token-progress span');
  const trackWidth = pixels(track, 'width');
  const barWidth = pixels(bar, 'width');
  assert.equal(trackWidth, 190);
  assert.equal(barWidth, 72);
  assert.match(bar, /animation: token-progress 1432ms ease-in-out infinite;/);
  const keyframes = styles.match(/@keyframes token-progress \{([\s\S]*?)\n\}/)[1];
  const offsets = [...keyframes.matchAll(/translateX\((-?\d+)px\)/g)].map((item) =>
    Number(item[1]),
  );
  assert.deepEqual(offsets.length, 3);
  const [start, middle, end] = offsets;
  assert.equal(barWidth + start, 10, 'phase 1 shows 10 px of the bar at the left edge');
  assert.equal(middle, (trackWidth - barWidth) / 2, 'phase 2 centres the bar');
  assert.ok(end >= trackWidth, 'phase 3 moves the bar out on the right');
  // 700 ms moves with 16 ms pauses: 700 / 1432 and 1416 / 1432.
  assert.match(keyframes, /48\.883%,\n\s*50% \{/);
  assert.match(keyframes, /98\.883%,\n\s*100% \{/);
  assert.match(rule('.token-reader-wave'), /width: 23px;[\s\S]*token-wave-first 1432ms/);
  assert.match(rule('.token-reader-wave.wave-two'), /animation-name: token-wave-second;/);
});

test('the upload zone shows the mock arrows only on mouse hover and never takes the pointer', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'index.html'), 'utf8');
  const styles = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'styles.css'), 'utf8');
  const card = html.match(/<div class="file-card">([\s\S]*?)\n {14}<\/div>/);
  assert.ok(card, 'the document card');
  assert.match(
    card[1],
    /<svg class="drop-arrows" viewBox="640 450 600 250"[^>]* aria-hidden="true"/,
  );
  assert.equal((card[1].match(/class="drop-arrow-text"/g) || []).length, 2, 'both lettering paths');
  assert.equal((card[1].match(/class="drop-arrow-line[^"]*" pathLength="1"/g) || []).length, 3);
  assert.doesNotMatch(
    card[1],
    /<text|style=/,
    'lettering is outlined, no font and no inline style',
  );
  const base = styles.match(/\n\.drop-arrows \{([^}]*)\}/)[1];
  assert.match(base, /pointer-events: none;/);
  assert.match(base, /visibility: hidden;/);
  assert.match(
    styles,
    /@media \(hover: hover\) and \(pointer: fine\) \{\n\s*\.drop-zone:hover:not\(\.is-loading\):not\(\.is-dragging\) \.drop-arrows \{/,
  );
  assert.match(
    styles,
    /@container \(max-width: 639px\) \{\n\s*\.drop-arrows \{\n\s*display: none;/,
  );
  assert.match(
    styles,
    /prefers-reduced-motion: reduce\) \{\n\s*\.drop-arrows,\n\s*\.drop-arrows \* \{\n\s*transition: none !important;/,
  );
});
