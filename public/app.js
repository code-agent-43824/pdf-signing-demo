const state = {
  certificates: [],
  selectedCertificate: null,
  pluginReady: false,
  busyDepth: 0,
  activeCryptoStack: 'rutoken',
  selectedStampPosition: null,
  cryptoProviders: {
    cryptopro: {
      ready: false,
      checked: false,
      initializing: false,
      error: '',
      certificates: [],
      skippedCertificates: {},
      client: null,
      diagnostics: {
        extension: { state: 'pending', text: 'Проверка…' },
        plugin: { state: 'pending', text: 'Проверка…' },
        csp: { state: 'pending', text: 'Проверка…' },
      },
    },
    rutoken: {
      ready: false,
      checked: false,
      initializing: false,
      error: '',
      certificates: [],
      skippedCertificates: {},
      client: null,
      diagnostics: {
        extension: { state: 'pending', text: 'Проверка…' },
        plugin: { state: 'pending', text: 'Проверка…' },
        token: { state: 'pending', text: 'Проверка…' },
      },
    },
  },
  // The chosen PDF: its bytes stay in the tab, so the digest shown before
  // signing is of exactly the bytes the server holds, and an expired upload
  // can be sent again.
  document: null,
  uploadingName: null,
  signed: false,
  // ?spike=cades-bes signs test bytes: the certificate steps work without a PDF.
  spike: false,
  sourceUrl: null,
  previewUrl: null,
  defaultStampConfig: null,
  stampConfig: null,
  // A personal setting like the colour: kept across documents, not saved.
  stampScale: 1,
  availableFonts: [],
};

const cryptoProAdapter = window.PdfSigningCryptoPro;
const rutokenAdapter = window.PdfSigningRutoken;
const cryptoEnvironments = {
  cryptopro: cryptoProAdapter.createEnvironment({
    loadScript: () => loadExternalScript('cryptopro'),
    setDiagnostic: (key, nextState, text) =>
      setProviderDiagnostic('cryptopro', key, nextState, text),
  }),
  rutoken: rutokenAdapter.createEnvironment({
    document,
    loadScript: (options) => loadExternalScript('rutoken', options),
    onTokenEvent: handleRutokenTokenEvent,
    setDiagnostic: (key, nextState, text) => setProviderDiagnostic('rutoken', key, nextState, text),
  }),
};
const signingWorkflow = window.PdfSigningState.createSigningStateMachine(() => {
  updatePrimaryActionState();
});

const CRYPTO_STACK_LABELS = {
  cryptopro: 'CryptoPro',
  rutoken: 'Рутокен',
};

const RUTOKEN_PLUGIN_PAGE = 'https://www.rutoken.ru/support/download/rutoken-plugin/';
const CRYPTOPRO_PLUGIN_PAGE = 'https://cryptopro.ru/products/cades/plugin';
const CRYPTOPRO_CSP_PAGE = 'https://cryptopro.ru/products/csp';

const CRYPTO_DIAGNOSTIC_LAYOUTS = {
  cryptopro: [
    { key: 'extension', label: 'Расширение CryptoPro', download: CRYPTOPRO_PLUGIN_PAGE },
    { key: 'plugin', label: 'Плагин CryptoPro', download: CRYPTOPRO_PLUGIN_PAGE },
    { key: 'csp', label: 'CryptoPro CSP', download: CRYPTOPRO_CSP_PAGE },
  ],
  rutoken: [
    { key: 'extension', label: 'Расширение Рутокен', download: RUTOKEN_PLUGIN_PAGE },
    { key: 'plugin', label: 'Плагин Рутокен', download: RUTOKEN_PLUGIN_PAGE },
    { key: 'token', label: 'Подключенный токен' },
  ],
};

const CRYPTO_STACK_STORAGE_KEY = 'pdf-signing-demo.crypto-stack';
// Personal stamp settings saved by the previous interface are dropped: the
// designer's stamp is the new default (docs/PLAN.md, «Новый дизайн»).
const LEGACY_STAMP_CONFIG_STORAGE_KEY = 'pdf-signing-demo.stamp-config';
const STAMP_CONFIG_STORAGE_KEY = 'pdf-signing-demo.stamp-config.v2';
const CRYPTO_SCRIPTS = {
  cryptopro: {
    src: './vendor/cadesplugin_api.js',
    integrity: 'sha384-5w5a3gj2rEglmho8SnY3toHnjMQcHhMaXB5mtbfOLeQlxELCBi7zLlvwgG5pvUwT',
  },
  rutoken: {
    src: './vendor/rutoken-plugin.min.js',
    integrity: 'sha384-Lu5PgN+MfVF7y+8cpsOnSbHd03PcEWEAJPQYmsRlhDX3u1NuI/eR3N4r9z16f8YQ',
  },
};

const STAMP_COLORS = {
  red: '#D71920',
  blue: '#2368D6',
  black: '#1E1E1E',
};
// Steps of the stamp scale (owner decision 2026-12-21: 0.75x to 2x; the
// steps inside the range wait for the designer, docs/PLAN.md).
const STAMP_SCALES = [0.75, 1, 1.5, 2];
const PREVIEW_DELAY_MS = 500;

const TEMPLATE_TOKEN_OPTIONS = [
  { value: '{signer.cert_id}', label: 'ID сертификата' },
  { value: '{signer.name}', label: 'ФИО владельца' },
  { value: '{signer.organization}', label: 'Организация' },
  { value: '{signer.name} · {signer.organization}', label: 'ФИО · организация' },
  { value: '{signing.date} · {signing.time}', label: 'Дата · время подписи' },
  { value: '{signer.issuer}', label: 'Кем выдан' },
  { value: '{signer.valid_to}', label: 'Срок действия' },
  { value: '{signer.subject_dn}', label: 'Subject DN' },
  { value: '{signer.issuer_dn}', label: 'Issuer DN' },
  { value: '{signer.thumbprint}', label: 'Thumbprint' },
  { value: '{signer.serial_number}', label: 'Serial number' },
];
const apiClient = window.PdfSigningApi.createApiClient();
const { describeSkippedCertificates, formatCertificateDate, renderCertificateOption } =
  window.PdfSigningCertificates;
const placement = window.PdfSigningPlacement;
const stampConfigStore = window.PdfSigningStampConfig.createStampConfigStore(
  window.localStorage,
  STAMP_CONFIG_STORAGE_KEY,
);
const { clone: cloneConfig, ensureShape: ensureStampConfigShape } = stampConfigStore;
const { scaleStampConfig } = window.PdfSigningStampConfig;
const dialogManager = window.PdfSigningDialogs.createDialogManager(document);
const previewUi = window.PdfSigningPreview.createPreviewUi(document, {
  onExpired: handleResultExpired,
  onDownloadError: () =>
    showError('Не удалось скачать файл', 'Не удалось скачать подписанный файл. Повторите попытку.'),
  onShareError: () =>
    showError(
      'Не удалось поделиться',
      'Системное меню «Поделиться» не открылось. Скачайте файл и отправьте его вручную.',
    ),
});
const placementController = placement.createPlacementController({
  document,
  ensureShape: ensureStampConfigShape,
  getConfig: () => state.stampConfig,
  getDefaultRule: getDefaultPlacementRule,
  getSelected: () => state.selectedStampPosition,
  setConfig: (config) => {
    state.stampConfig = config;
  },
  setSelected: (preset) => {
    state.selectedStampPosition = preset;
  },
});
// A computer downloads the signed file by itself; a touch screen does not
// (preview-ui.js), so its button promises only the signature.
const SIGN_BUTTON_LABEL = window.matchMedia?.('(hover: none)').matches
  ? 'Подписать'
  : 'Подписать и скачать';
const SIGNING_PHASE_LABELS = {
  prepare: 'Готовим документ…',
  sign: 'Подписываем…',
  complete: 'Встраиваем подпись…',
};
const signingOrchestrator = window.PdfSigningOrchestrator.createSigningOrchestrator({
  apiClient: {
    prepare: (payload) =>
      withStoredDocument((documentId) => apiClient.prepare({ ...payload, documentId })),
    complete: (payload) => apiClient.complete(payload),
  },
  confirm: (details) => dialogManager.openSigningConfirmation(details),
  ensureRutokenLogin,
  exportCertificate: certificateBase64For,
  getContext: () => ({
    certificate: state.selectedCertificate,
    documentId: state.document?.id || null,
    logoutRutoken: async (deviceId) => {
      try {
        await state.cryptoProviders.rutoken.client?.logout(deviceId);
      } catch (_error) {
        // Logout is best-effort; PIN and dialog state are already cleared.
      }
    },
    mode: state.activeCryptoStack,
    pdfName: state.document?.name || null,
    pluginReady: state.pluginReady,
    providerLabel: getCryptoStackLabel(),
    stampConfig: effectiveStampConfig(),
    stampPosition: state.selectedStampPosition,
  }),
  localTime: browserLocalTime,
  refreshRutoken: () =>
    withOperationalCryptoBusyOverlay('Читается состояние Рутокена…', () =>
      requestRutokenEnvironmentRefresh(),
    ),
  sha256: sha256HexOfDocument,
  showResult: (completed) => {
    state.signed = true;
    previewUi.showSigned(completed);
    updateViewerFile();
  },
  signCryptoPro: signPreparedContent,
  signRutoken: signPreparedContentRutoken,
  status: setSigningPhase,
  updateAction: updatePrimaryActionState,
  workflow: signingWorkflow,
});

function byId(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// Errors are popups; there is no status line (owner decision 2026-12-04).
function showError(title, message) {
  byId('errorTitle').textContent = title;
  byId('errorMessage').textContent = message;
  byId('errorDialog').classList.remove('hidden');
  byId('closeErrorButton').focus();
}

function closeError() {
  byId('errorDialog').classList.add('hidden');
}

function pushBusyOverlay(message = 'Выполняется криптографическая операция…') {
  state.busyDepth += 1;
  byId('busyOverlayMessage').textContent = message;
  byId('busyOverlay').classList.remove('hidden');
}

function popBusyOverlay() {
  state.busyDepth = Math.max(0, state.busyDepth - 1);
  if (state.busyDepth > 0) return;
  byId('busyOverlay').classList.add('hidden');
}

async function withBusyOverlay(message, task) {
  pushBusyOverlay(message);
  try {
    return await task();
  } finally {
    popBusyOverlay();
  }
}

function isCryptoEnvironmentOperational(mode = state.activeCryptoStack) {
  return cryptoEnvironments[mode]?.isOperational(state.cryptoProviders[mode]) || false;
}

async function withOperationalCryptoBusyOverlay(
  message,
  task,
  { mode = state.activeCryptoStack } = {},
) {
  if (!isCryptoEnvironmentOperational(mode)) {
    return task();
  }
  return withBusyOverlay(message, task);
}

function setProviderDiagnostic(mode, key, nextState, text) {
  const provider = state.cryptoProviders[mode];
  if (!provider?.diagnostics?.[key]) return;
  provider.diagnostics[key] = {
    state: nextState,
    text,
  };
  renderPluginStep();
}

function getCryptoStackLabel(mode = state.activeCryptoStack) {
  return CRYPTO_STACK_LABELS[mode] || mode;
}

function getActiveProviderState() {
  return state.cryptoProviders[state.activeCryptoStack];
}

function getCertificateKey(certificate, mode = state.activeCryptoStack) {
  if (!certificate) return '';
  if (mode === 'rutoken') {
    return `${certificate.deviceId || ''}:${certificate.certId || certificate.thumbprint || ''}`;
  }
  return String(certificate.thumbprint || certificate.serialNumber || certificate.label || '');
}

function requestRutokenEnvironmentRefresh() {
  if (state.activeCryptoStack !== 'rutoken' || !state.cryptoProviders.rutoken.client) {
    return Promise.resolve();
  }
  return cryptoEnvironments.rutoken
    .refresh()
    .then((snapshot) => applyRutokenSnapshot(snapshot))
    .catch(() => {
      // Ошибку уже показываем в диагностике плагина.
    });
}

function getStampPlacementPresetKey(config = state.stampConfig, { preferSelected = true } = {}) {
  return placementController.getPresetKey(config, { preferSelected });
}

function updateStampPlacementUi() {
  placementController.update();
}

function applyRutokenSnapshot(snapshot) {
  const provider = state.cryptoProviders.rutoken;
  provider.ready = Boolean(snapshot?.ready);
  provider.client = snapshot?.client || null;
  provider.certificates = snapshot?.certificates || [];
  provider.skippedCertificates = snapshot?.skippedCertificates || {};
  provider.error = '';
  if (state.activeCryptoStack !== 'rutoken') return;
  syncActiveProviderState();
}

function handleRutokenTokenEvent(event) {
  if (event.phase === 'refreshed') {
    applyRutokenSnapshot(event.snapshot);
    return;
  }
  if (event.phase !== 'detected' || event.type === 'connected') return;
  if (state.activeCryptoStack !== 'rutoken') return;
  state.cryptoProviders.rutoken.certificates = [];
  state.cryptoProviders.rutoken.skippedCertificates = {};
  syncActiveProviderState();
}

// A certificate that disappears (token removed, store changed) is no longer
// selected; a single certificate is selected for the user.
function syncSelectedCertificate() {
  const previousKey = getCertificateKey(state.selectedCertificate);
  if (state.selectedCertificate) {
    state.selectedCertificate =
      state.certificates.find((certificate) => getCertificateKey(certificate) === previousKey)
      || null;
  }
  if (!state.selectedCertificate && state.certificates.length === 1) {
    state.selectedCertificate = state.certificates[0];
  }
  if (getCertificateKey(state.selectedCertificate) !== previousKey) schedulePreview();
}

// The plugin checked on page load: the last one that was selected, else
// Rutoken. The markup checks no radio: a plugin is selected only once it is
// ready (owner decision 2026-12-21, docs/JOURNAL.md).
function getSavedCryptoStack() {
  try {
    const fromStorage = window.localStorage.getItem(CRYPTO_STACK_STORAGE_KEY);
    if (CRYPTO_STACK_LABELS[fromStorage]) {
      return fromStorage;
    }
  } catch (_error) {
    // ignore storage issues
  }
  return 'rutoken';
}

// A plugin can be selected only when every component of its diagnostics is
// ready; until then it is only being checked.
function isCryptoStackReady(mode) {
  const provider = state.cryptoProviders[mode];
  return Boolean(
    provider?.ready
      && !provider.initializing
      && CRYPTO_DIAGNOSTIC_LAYOUTS[mode].every(
        ({ key }) => provider.diagnostics[key].state === 'ready',
      ),
  );
}

// Only a selected plugin checks its radio and is remembered.
function syncCryptoStackControls() {
  document.querySelectorAll('input[name="cryptoStack"]').forEach((input) => {
    input.checked = state.pluginReady && input.value === state.activeCryptoStack;
  });
  if (!state.pluginReady) return;
  try {
    window.localStorage.setItem(CRYPTO_STACK_STORAGE_KEY, state.activeCryptoStack);
  } catch (_error) {
    // ignore storage issues
  }
}

function getScriptElementId(mode) {
  return `crypto-script-${mode}`;
}

function loadExternalScript(mode, { reload = false } = {}) {
  const asset = CRYPTO_SCRIPTS[mode];
  if (!asset) {
    return Promise.reject(new Error(`Неизвестный криптоплагин: ${mode}`));
  }

  const existing = document.getElementById(getScriptElementId(mode));
  if (existing?.dataset.loaded === 'true' && !reload) {
    return Promise.resolve();
  }
  if (existing?.dataset.loading === 'true') {
    return new Promise((resolve, reject) => {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener(
        'error',
        () => reject(new Error(`Не удалось загрузить скрипт ${mode}.`)),
        { once: true },
      );
    });
  }

  // A script element runs only once: running the script again, or after a
  // failed load, takes a new element.
  existing?.remove();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.id = getScriptElementId(mode);
    script.src = asset.src;
    script.integrity = asset.integrity;
    script.crossOrigin = 'anonymous';
    script.async = true;
    script.dataset.loading = 'true';
    script.addEventListener(
      'load',
      () => {
        script.dataset.loading = 'false';
        script.dataset.loaded = 'true';
        resolve();
      },
      { once: true },
    );
    script.addEventListener(
      'error',
      () => {
        script.dataset.loading = 'false';
        reject(new Error(`Не удалось загрузить скрипт ${mode}.`));
      },
      { once: true },
    );
    document.head.appendChild(script);
  });
}

function syncActiveProviderState() {
  const provider = getActiveProviderState();
  state.pluginReady = isCryptoStackReady(state.activeCryptoStack);
  state.certificates = state.pluginReady ? provider?.certificates || [] : [];
  syncCryptoStackControls();
  syncSelectedCertificate();
  updatePrimaryActionState();
}

// --- Rendering -------------------------------------------------------------

function capitalize(text) {
  const value = String(text || '');
  return value ? `${value[0].toUpperCase()}${value.slice(1)}` : value;
}

function pluralize(count, one, few, many) {
  const absolute = Math.abs(count) % 100;
  const last = absolute % 10;
  if (absolute > 10 && absolute < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

function formatFileSize(bytes) {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

function describeDocument(documentState) {
  const pages = documentState.facts.pageCount;
  return `${formatFileSize(documentState.size)} · ${pages} ${pluralize(pages, 'страница', 'страницы', 'страниц')}`;
}

const pluginDetailsToggled = new Set();

function setPluginDetailsOpen(mode, open) {
  const toggle = document.querySelector(`[data-plugin-more="${mode}"]`);
  toggle?.setAttribute('aria-expanded', String(open));
  document.querySelector(`[data-plugin-diagnostics="${mode}"]`)?.classList.toggle('hidden', !open);
}

function renderPluginStep() {
  for (const mode of Object.keys(CRYPTO_DIAGNOSTIC_LAYOUTS)) {
    const provider = state.cryptoProviders[mode];
    const isActive = mode === state.activeCryptoStack;
    document
      .querySelector(`[data-plugin-option="${mode}"]`)
      ?.classList.toggle('is-selected', isActive && state.pluginReady);

    const layout = CRYPTO_DIAGNOSTIC_LAYOUTS[mode];
    const container = document.querySelector(`[data-plugin-diagnostics="${mode}"]`);
    if (container) {
      container.innerHTML = provider.checked
        ? layout
            .map(({ key, label, download }) => {
              const diagnostic = provider.diagnostics[key];
              const link =
                download && diagnostic.state === 'error'
                  ? `<a class="diagnostic-link" href="${download}" target="_blank" rel="noopener noreferrer"><img src="./assets/icons/download.svg" alt="" width="16" height="16" />Скачать</a>`
                  : '';
              return `
                <div class="diagnostic is-${escapeHtml(diagnostic.state)}">
                  <div class="diagnostic-copy">
                    <b>${escapeHtml(label)}</b>
                    <small>${escapeHtml(capitalize(diagnostic.text))}</small>
                  </div>${link}
                </div>`;
            })
            .join('')
        : '<p class="step-copy">Не проверялся: выберите этот плагин, чтобы проверить его.</p>';
    }

    const states = layout.map(({ key }) => provider.diagnostics[key].state);
    const failed = provider.checked && !provider.initializing && !isCryptoStackReady(mode);
    const badge = document.querySelector(`[data-plugin-badge="${mode}"]`);
    if (badge) {
      let text = '';
      if (!provider.checked) text = 'Не проверен';
      else if (provider.initializing) text = 'Проверка…';
      else if (failed)
        text = `${states.filter((value) => value === 'ready').length}/${states.length}`;
      badge.textContent = text;
      badge.classList.toggle('hidden', !text);
      badge.classList.toggle('is-neutral', !failed);
    }
    // A failed active plugin opens its details once, so the «Скачать» links
    // are in sight; after that the user decides.
    if (isActive && failed && !pluginDetailsToggled.has(mode)) setPluginDetailsOpen(mode, true);

    const error = document.querySelector(`[data-plugin-error="${mode}"]`);
    if (error) {
      error.textContent = provider.error;
      error.classList.toggle('hidden', !isActive || !provider.error);
    }
  }
}

function renderCertificateStep() {
  const provider = getActiveProviderState();
  const loading = byId('certificateLoading');
  loading.classList.toggle('hidden', !provider.initializing);
  byId('certificateLoadingText').textContent =
    state.activeCryptoStack === 'rutoken'
      ? 'Читаем Рутокен и загружаем сертификаты…'
      : 'Проверяем КриптоПро и загружаем сертификаты…';

  const countNode = byId('certificateCountHint');
  const certificateCount = state.certificates.length;
  // A filtered-out certificate must not look like a missing one.
  const skipped = describeSkippedCertificates(getActiveProviderState()?.skippedCertificates);
  let hint;
  if (provider.initializing) {
    hint = '';
  } else if (!state.pluginReady) {
    hint =
      state.activeCryptoStack === 'cryptopro'
        ? 'CryptoPro недоступен: установите или включите расширение и плагин либо выберите Рутокен. Подробности — в шаге 2.'
        : 'Рутокен недоступен: проверьте расширение, плагин и подключение токена. Подробности — в шаге 2.';
  } else if (!certificateCount) {
    hint =
      state.activeCryptoStack === 'rutoken'
        ? 'Нет сертификатов для подписи. Сайт видит сертификаты категории «пользовательский» (USER) и без категории (UNSPEC) на подключённых токенах.'
        : 'Нет сертификатов для подписи. Сайт видит только сертификаты из хранилища «Личное» текущего пользователя.';
  } else {
    hint = `Сертификаты подгружаются только для активного плагина. Сейчас активен ${getCryptoStackLabel()}.`;
  }
  countNode.textContent = state.pluginReady && skipped ? `${hint} ${skipped}` : hint;
  countNode.classList.toggle('hidden', !countNode.textContent);

  // The certificates are chosen in a dialog; the step shows the button that
  // opens it and, once a certificate is chosen, its card in its place.
  const offered = state.pluginReady && !provider.initializing && certificateCount > 0;
  const selected = offered ? state.selectedCertificate : null;
  byId('certificateChooseButton').classList.toggle('hidden', !offered || Boolean(selected));
  byId('selectedCertificateButton').classList.toggle('hidden', !selected);
  if (selected) {
    const name = selected.commonName || selected.label || '—';
    const issuer = selected.issuerLabel || selected.issuerName || '—';
    byId('selectedCertificateName').textContent = name;
    byId('selectedCertificateName').title = name;
    byId('selectedCertificateIssuer').textContent = `Издатель: ${issuer}`;
    byId('selectedCertificateIssuer').title = issuer;
    byId('selectedCertificateValidity').textContent =
      `Срок действия: до ${formatCertificateDate(selected.validToDate)}`;
    byId('selectedCertificateNote').classList.toggle('hidden', selected.category !== 'unspec');
  }
}

async function chooseCertificate() {
  const offered = state.certificates;
  if (!offered.length) return;
  const currentKey = getCertificateKey(state.selectedCertificate);
  let index;
  try {
    index = await dialogManager.openCertificatePicker({
      certificates: offered,
      selectedIndex: offered.findIndex(
        (certificate) => getCertificateKey(certificate) === currentKey,
      ),
      renderOption: renderCertificateOption,
    });
  } catch (error) {
    if (error?.code !== 'USER_CANCELLED') showError('Выбор сертификата', error.message);
    return;
  }
  // The list may have changed while the dialog was open (a token removed).
  const key = getCertificateKey(offered[index]);
  const certificate = state.certificates.find((item) => getCertificateKey(item) === key);
  if (!certificate) return;
  state.selectedCertificate = certificate;
  updatePrimaryActionState();
  if (key !== currentKey) schedulePreview({ immediate: true });
}

// The stamp the server draws: the config with the scale applied. The
// advanced editor shows and saves the config without it.
function effectiveStampConfig() {
  return scaleStampConfig(state.stampConfig, state.stampScale);
}

function scaledStampSize() {
  const appearance = effectiveStampConfig()?.appearance || {};
  return { width: Number(appearance.width), height: Number(appearance.height) };
}

function currentStampColor() {
  const appearance = state.stampConfig?.appearance || {};
  const border = normalizeColor(appearance.borderColor, '');
  const text = normalizeColor(appearance.textColor, '');
  return (
    Object.entries(STAMP_COLORS).find(([, value]) => value === border && value === text)?.[0]
    || null
  );
}

function renderStampOccupancy() {
  const occupied = state.document
    ? placement.occupiedPresets(state.document.facts, scaledStampSize())
    : new Set();
  document.querySelectorAll('[data-stamp-position]').forEach((input) => {
    const option = input.closest('.position-option');
    const isOccupied = occupied.has(input.dataset.stampPosition);
    option?.classList.toggle('is-occupied', isOccupied);
    const label = placement.presets[input.dataset.stampPosition]?.label || '';
    option?.setAttribute('title', isOccupied ? `${label} — здесь уже есть подпись` : label);
  });
  const hint = byId('stampPositionHint');
  if (occupied.size === 4) {
    hint.textContent =
      'Все четыре места заняты подписями документа. Выберите место сами или задайте его в расширенных настройках.';
  } else if (occupied.size) {
    hint.textContent = 'Штрихом отмечены места, где в документе уже есть подписи.';
  } else if (!state.selectedStampPosition) {
    hint.textContent = 'Место штампа задано в расширенных настройках.';
  } else {
    hint.textContent = '';
  }
  hint.classList.toggle('hidden', !hint.textContent);
  return occupied;
}

function renderStampControls() {
  if (!state.stampConfig) return;
  const color = currentStampColor();
  document.querySelectorAll('input[name="stampColor"]').forEach((input) => {
    input.checked = input.value === color;
  });
  byId('stampScale').value = String(state.stampScale);
  updateStampPlacementUi();
  renderStampOccupancy();
}

// On a desktop the steps column scrolls under a sticky sign bar. A step
// that opens is brought above the bar (only as far as needed), and the bar
// casts a shadow while more of the column lies below it, so a step hidden
// there is never mistaken for the end of the page. On a phone the column
// does not scroll, and neither applies.
function revealStep(step) {
  const column = step.closest('.settings');
  const bar = column?.querySelector('.sign-bar');
  if (!column || !bar || column.scrollHeight <= column.clientHeight) return;
  // The gap between steps: a last step brought up this far ends the column.
  const gap = Number.parseFloat(window.getComputedStyle(column).rowGap) || 0;
  const stepBox = step.getBoundingClientRect();
  const hiddenBelow = stepBox.bottom - bar.getBoundingClientRect().top + gap;
  const roomAbove = stepBox.top - column.getBoundingClientRect().top - gap;
  const delta = Math.min(hiddenBelow, roomAbove);
  if (delta > 0) column.scrollBy({ top: delta });
}

function syncColumnOverflow() {
  const column = document.querySelector('.settings');
  if (!column) return;
  const moreBelow = column.scrollTop + column.clientHeight < column.scrollHeight - 1;
  column.classList.toggle('has-more-below', moreBelow);
}

function setStepState(id, { active, locked = false }) {
  const step = byId(id);
  const opening = active && step.classList.contains('is-muted');
  step.classList.toggle('is-active', active);
  step.classList.toggle('is-muted', !active);
  step.classList.toggle('is-locked', active && locked);
  step.querySelectorAll('input, button, select').forEach((control) => {
    if (control.id !== 'replaceFileButton') control.disabled = active && locked;
  });
  // After this render pass, when the step's content is laid out.
  if (opening) window.requestAnimationFrame(() => revealStep(step));
}

function renderDocumentStep() {
  const uploaded = byId('uploadedFile');
  const hasDocument = Boolean(state.document);
  uploaded.classList.toggle('hidden', !hasDocument);
  byId('documentHint').classList.toggle('hidden', hasDocument);
  if (hasDocument) {
    byId('uploadedFileName').textContent = state.document.name;
    byId('uploadedFileName').title = state.document.name;
    byId('uploadedFileMeta').textContent = describeDocument(state.document);
  }
  byId('replaceFileButton').disabled = signingWorkflow.active || Boolean(state.uploadingName);
}

function updateViewerFile() {
  if (!state.document) return;
  byId('viewerFileName').textContent = state.document.name;
  byId('viewerFileName').title = state.document.name;
  byId('viewerFileMeta').textContent = `PDF · ${describeDocument(state.document)}`;
  const badge = byId('viewerBadge');
  let text = '';
  if (state.signed) text = 'Подписан';
  else if (state.previewUrl) text = 'Штамп до подписи';
  badge.textContent = text;
  badge.classList.toggle('hidden', !text);
  badge.classList.toggle('is-signed', state.signed);
}

function canSign() {
  return Boolean(
    state.document
      && !state.uploadingName
      && !state.signed
      && state.pluginReady
      && state.selectedCertificate
      && signingWorkflow.can('start'),
  );
}

function updatePrimaryActionState() {
  const button = byId('signButton');
  if (!button) return;
  const locked = signingWorkflow.active || state.signed;
  const hasDocument = Boolean(state.document) || state.spike;
  setStepState('pluginStep', { active: hasDocument, locked });
  setStepState('certificateStep', {
    active: hasDocument && state.pluginReady,
    locked,
  });
  setStepState('stampStep', {
    active: hasDocument && state.pluginReady && Boolean(state.selectedCertificate),
    locked,
  });
  renderDocumentStep();
  renderPluginStep();
  renderCertificateStep();
  renderStampControls();
  renderRefreshButtons();

  button.disabled = !canSign();
  button.setAttribute('aria-busy', String(signingWorkflow.active));
  if (!signingWorkflow.active) {
    byId('signButtonLabel').textContent = state.signed ? 'Документ подписан' : SIGN_BUTTON_LABEL;
  }
}

function setSigningPhase(phase) {
  const label = SIGNING_PHASE_LABELS[phase];
  byId('signButtonLabel').textContent =
    label || (state.signed ? 'Документ подписан' : SIGN_BUTTON_LABEL);
  byId('signButton').querySelector('.button-spinner').classList.toggle('hidden', !label);
}

// --- Document upload -------------------------------------------------------

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve(result.includes(',') ? result.split(',')[1] : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать файл.'));
    reader.readAsDataURL(blob);
  });
}

// The drop zone: idle, dragging, loading (with the upload progress) and
// done («Документ загружен», shown for UPLOAD_DONE_MS before the document).
function setDropZoneState(mode, fileName = '') {
  const zone = byId('dropZone');
  const uploading = mode === 'loading' || mode === 'done';
  zone.classList.toggle('is-dragging', mode === 'dragging');
  zone.classList.toggle('is-loading', uploading);
  zone.setAttribute('aria-busy', String(mode === 'loading'));
  byId('dropDone').classList.toggle('hidden', mode !== 'done');
  byId('dropProgress').classList.toggle('hidden', !uploading);
  const titles = {
    dragging: 'Отпустите файл здесь',
    loading: 'Загружаем документ',
    done: 'Документ загружен',
  };
  byId('dropTitle').textContent = titles[mode] || 'Перетащите PDF сюда';
  byId('dropSubtitle').textContent = uploading ? fileName : 'или выберите файл на компьютере';
}

// The bar shows the bytes sent up to UPLOAD_SENT_SHARE; the rest is the
// server's check of the PDF. null: the browser does not know the length.
const UPLOAD_SENT_SHARE = 0.9;
const UPLOAD_DONE_MS = 700;

function setUploadProgress(share) {
  const bar = byId('dropProgress');
  const known = Number.isFinite(share);
  const percent = known ? Math.round(Math.min(1, Math.max(0, share)) * 100) : null;
  bar.classList.toggle('is-indeterminate', !known);
  byId('dropProgressBar').style.width = known ? `${percent}%` : '';
  if (known) bar.setAttribute('aria-valuenow', String(percent));
  else bar.removeAttribute('aria-valuenow');
  // A replacement keeps the document on screen: the share goes in the label.
  if (state.document && state.uploadingName) {
    setPreviewBusy(true, known ? `Загружаем документ… ${percent} %` : 'Загружаем документ…');
  }
}

async function uploadDocumentBytes(bytes, name, { onProgress } = {}) {
  return apiClient.uploadDocument(
    {
      pdfBase64: await blobToBase64(new Blob([bytes], { type: 'application/pdf' })),
      sourceName: name,
    },
    { onProgress },
  );
}

// The server keeps an upload for DOCUMENT_TTL_MS; an expired one is sent
// again from the bytes kept in the tab and the request is repeated once.
async function withStoredDocument(task) {
  const current = state.document;
  if (!current) throw new Error('Сначала загрузите PDF-документ для подписи.');
  try {
    return await task(current.id);
  } catch (error) {
    if (error?.code !== 'DOCUMENT_NOT_FOUND' || state.document !== current) throw error;
    const uploaded = await uploadDocumentBytes(current.bytes, current.name);
    current.id = uploaded.documentId;
    return task(current.id);
  }
}

function revokeUrl(url) {
  if (url) URL.revokeObjectURL(url);
}

function showDocumentView() {
  if (!state.document) {
    previewUi.showEmpty();
    return;
  }
  if (state.signed) return;
  previewUi.showSource(state.previewUrl || state.sourceUrl);
  updateViewerFile();
}

let uploadGeneration = 0;

async function selectFile(file) {
  if (!file) return;
  if (signingWorkflow.active) {
    showError('Идёт подписание', 'Дождитесь завершения текущей подписи и выберите файл снова.');
    return;
  }
  const generation = ++uploadGeneration;
  try {
    await window.PdfSigningPdfUpload.validate(file);
  } catch (error) {
    showError('Файл не подходит', error.message);
    return;
  }

  // A replacement keeps the current document on screen until the new one
  // is accepted; a failed one leaves everything as it was.
  cancelPreview();
  state.uploadingName = file.name;
  if (!state.document) setDropZoneState('loading', file.name);
  setUploadProgress(0);
  updatePrimaryActionState();
  let accepted = false;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const uploaded = await uploadDocumentBytes(bytes, file.name, {
      onProgress: (sent) => {
        if (generation === uploadGeneration) {
          setUploadProgress(sent === null ? null : sent * UPLOAD_SENT_SHARE);
        }
      },
    });
    if (generation !== uploadGeneration) return;
    const { documentId, ok: _ok, ...facts } = uploaded;
    const maxSignatures = Number(state.stampConfig?.limits?.maxSignatures || 0);
    if (maxSignatures && facts.signatureCount >= maxSignatures) {
      throw new Error(
        `В документе уже ${facts.signatureCount} ${pluralize(facts.signatureCount, 'подпись', 'подписи', 'подписей')}, `
          + `а сервис добавляет подпись, только пока их меньше ${maxSignatures}.`,
      );
    }

    const replacing = Boolean(state.document);
    setUploadProgress(1);
    if (!replacing) {
      setDropZoneState('done', file.name);
      await new Promise((resolve) => window.setTimeout(resolve, UPLOAD_DONE_MS));
      if (generation !== uploadGeneration) return;
    }
    revokeUrl(state.sourceUrl);
    revokeUrl(state.previewUrl);
    state.document = { id: documentId, name: file.name, size: file.size, bytes, facts };
    state.sourceUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    state.previewUrl = null;
    state.signed = false;
    if (signingWorkflow.can('reset')) signingWorkflow.transition('reset');
    previewUi.resetSigned(true);
    preselectFreeStampPosition();
    if (replacing) resetCryptoSelection();
    accepted = true;
  } catch (error) {
    if (generation !== uploadGeneration) return;
    showError('Документ не принят', error.message);
  } finally {
    if (generation === uploadGeneration) {
      state.uploadingName = null;
      setDropZoneState('idle');
      setPreviewBusy(false);
      fileInput.value = '';
      if (accepted) showDocumentView();
      updatePrimaryActionState();
      if (accepted) schedulePreview({ immediate: true });
    }
  }
}

// A new document starts the steps over (owner decision 2026-12-21, as in
// the design review): the certificate is dropped and the remembered plugin
// is checked again, as on page load. Personal stamp settings stay.
function resetCryptoSelection() {
  const mode = getSavedCryptoStack();
  if (state.activeCryptoStack === 'cryptopro' && mode !== 'cryptopro') {
    stopCryptoProInitialization();
  }
  state.activeCryptoStack = mode;
  state.selectedCertificate = null;
  syncActiveProviderState();
  initActiveCryptoStack({ force: true }).catch((error) => {
    showError('Не удалось проверить плагин', error.message);
  });
}

// The server reports the signature fields; the user places the stamp. The
// first position free of them is offered, unless the advanced settings set a
// placement of their own.
function preselectFreeStampPosition() {
  if (!state.selectedStampPosition) return;
  const free = placement.firstFreePreset(
    placement.occupiedPresets(state.document.facts, scaledStampSize()),
  );
  if (free) placementController.apply(free);
}

// --- Server preview --------------------------------------------------------

let previewTimer = null;
let previewController = null;
const certificateBase64Cache = new Map();

function browserLocalTime(date = new Date()) {
  const pad = (value) => String(Math.abs(value)).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`
  );
}

async function certificateBase64For(certificate) {
  const key = `${state.activeCryptoStack}:${getCertificateKey(certificate)}`;
  if (!certificateBase64Cache.has(key)) {
    const exported = certificate.certificateBase64
      ? Promise.resolve(certificate.certificateBase64)
      : cryptoProAdapter.exportCertificate(state.cryptoProviders.cryptopro.client, certificate);
    certificateBase64Cache.set(
      key,
      exported.catch((error) => {
        certificateBase64Cache.delete(key);
        throw error;
      }),
    );
  }
  return certificateBase64Cache.get(key);
}

function setPreviewBusy(busy, text = 'Обновляем превью…') {
  byId('previewBusyText').textContent = text;
  byId('previewBusy').classList.toggle('hidden', !busy);
}

function cancelPreview() {
  clearTimeout(previewTimer);
  previewTimer = null;
  previewController?.abort();
  previewController = null;
  setPreviewBusy(false);
}

// The preview is the stamped PDF the user would sign, prepared by the
// server; it is requested again 0.5 s after the last change, and a stale
// request is cancelled.
function schedulePreview({ immediate = false } = {}) {
  cancelPreview();
  if (!state.document || state.signed || state.uploadingName || signingWorkflow.active) return;
  if (!state.pluginReady || !state.selectedCertificate) {
    if (state.previewUrl) {
      revokeUrl(state.previewUrl);
      state.previewUrl = null;
      showDocumentView();
    }
    return;
  }
  setPreviewBusy(true);
  previewTimer = setTimeout(runPreview, immediate ? 0 : PREVIEW_DELAY_MS);
}

async function runPreview() {
  previewTimer = null;
  const controller = new AbortController();
  previewController = controller;
  try {
    const certificateBase64 = await certificateBase64For(state.selectedCertificate);
    if (controller.signal.aborted) return;
    const blob = await withStoredDocument((documentId) =>
      apiClient.preview(
        {
          documentId,
          localTime: browserLocalTime(),
          stampConfig: effectiveStampConfig(),
          ...(state.selectedStampPosition
            ? { requestedStampPosition: state.selectedStampPosition }
            : {}),
          signer: { certificateBase64 },
        },
        { signal: controller.signal },
      ),
    );
    if (controller.signal.aborted) return;
    revokeUrl(state.previewUrl);
    state.previewUrl = URL.createObjectURL(blob);
    showDocumentView();
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') return;
    showError('Не удалось обновить превью', describeCryptoError(error));
  } finally {
    if (previewController === controller) {
      previewController = null;
      setPreviewBusy(false);
    }
  }
}

function handleResultExpired() {
  state.signed = false;
  if (signingWorkflow.can('reset')) signingWorkflow.transition('reset');
  showDocumentView();
  updatePrimaryActionState();
  showError(
    'Срок хранения истёк',
    'Подписанный файл удалён с сервера через 15 минут. Скачайте результат сразу после подписи или подпишите документ заново.',
  );
  schedulePreview({ immediate: true });
}

// --- Stamp configuration ---------------------------------------------------

async function fetchStampConfig() {
  const data = await apiClient.loadStampConfig();
  state.defaultStampConfig = ensureStampConfigShape(data.config);
  state.stampConfig = stampConfigStore.resolve(state.defaultStampConfig);
  state.selectedStampPosition = getStampPlacementPresetKey(state.stampConfig, {
    preferSelected: false,
  });
  renderStampControls();
  return data;
}

async function fetchAvailableFonts() {
  const data = await apiClient.loadFonts();
  state.availableFonts = data.fonts || [];
  return data;
}

function dropLegacyStampSettings() {
  try {
    window.localStorage.removeItem(LEGACY_STAMP_CONFIG_STORAGE_KEY);
  } catch (_error) {
    // ignore storage issues
  }
}

function migrateLegacyStampFontReferences() {
  let changed = false;
  const saved = stampConfigStore.has();
  const effectiveFonts = state.stampConfig?.appearance?.fonts || {};
  const defaultFonts = state.defaultStampConfig?.appearance?.fonts || {};

  for (const role of ['title', 'label', 'value']) {
    const current = effectiveFonts[role];
    if (!current) continue;
    if (state.availableFonts.some((font) => font.id === current.path)) {
      continue;
    }

    const legacyLabel = String(current.path || '')
      .split(/[\\/]/)
      .pop()
      .replace(/\.(ttf|otf|ttc)$/i, '')
      .toLowerCase();
    const matches = state.availableFonts.filter((font) => font.label.toLowerCase() === legacyLabel);
    current.path = matches.length === 1 ? matches[0].id : defaultFonts[role]?.path;
    changed = true;
  }

  if (changed && saved) {
    stampConfigStore.save(state.stampConfig);
  }
}

function setStampColor(name) {
  const color = STAMP_COLORS[name];
  if (!color) return;
  const draft = ensureStampConfigShape(state.stampConfig);
  draft.appearance.borderColor = color;
  draft.appearance.textColor = color;
  state.stampConfig = draft;
  schedulePreview();
}

function setStampScale(value) {
  const scale = Number(value);
  if (!STAMP_SCALES.includes(scale)) return;
  state.stampScale = scale;
  renderStampOccupancy();
  schedulePreview();
}

function formatStampScale(scale) {
  return `${String(scale).replace('.', ',')}x`;
}

function normalizeColor(value, fallback = '#000000') {
  const candidate = String(value || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(candidate) ? candidate.toUpperCase() : fallback;
}

function bindRangeValue(root, inputId, outputId) {
  const input = root.querySelector(`#${inputId}`);
  const output = root.querySelector(`#${outputId}`);
  const sync = () => {
    output.value = input.value;
    output.textContent = input.value;
  };
  input.addEventListener('input', sync);
  sync();
}

function bindColorPair(root, colorId, textId) {
  const color = root.querySelector(`#${colorId}`);
  const text = root.querySelector(`#${textId}`);

  const syncFromColor = () => {
    text.value = color.value.toUpperCase();
  };

  const syncFromText = () => {
    const normalized = normalizeColor(text.value, color.value);
    color.value = normalized;
    text.value = normalized;
  };

  color.addEventListener('input', syncFromColor);
  text.addEventListener('change', syncFromText);
  text.addEventListener('blur', syncFromText);
  syncFromColor();
}

function fillFontSelect(select, currentPath) {
  const options = [];
  if (currentPath && !state.availableFonts.some((font) => font.id === currentPath)) {
    options.push({ id: currentPath, label: 'Текущий шрифт' });
  }
  options.push(...state.availableFonts);
  select.innerHTML = '';
  options.forEach((font) => {
    const option = document.createElement('option');
    option.value = font.id;
    option.textContent = font.label;
    select.appendChild(option);
  });
  if (currentPath) {
    select.value = currentPath;
  }
}

function renderTokenOptions(selectedValue) {
  const normalized = String(selectedValue || '');
  const known = TEMPLATE_TOKEN_OPTIONS.some((option) => option.value === normalized);
  const current = known ? normalized : '__custom__';
  return [
    `<option value="__custom__" ${current === '__custom__' ? 'selected' : ''}>Свое значение…</option>`,
    ...TEMPLATE_TOKEN_OPTIONS.map(
      (option) =>
        `<option value="${escapeHtml(option.value)}" ${current === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`,
    ),
  ].join('');
}

function getDefaultPlacementRule(config) {
  const rules = config?.placements?.rules || [];
  return (
    rules.find((rule) => !rule.match || Object.keys(rule.match).length === 0) || rules[0] || {}
  );
}

function getSignatureOverrideRule(config, signatureIndex) {
  const rules = config?.placements?.rules || [];
  return rules.find((rule) => Number(rule?.match?.signatureIndex) === signatureIndex) || null;
}

function renderSignatureOverrides(root, config) {
  const container = root.querySelector('#signatureOverridesEditor');
  container.innerHTML = '';
  const defaultRule = getDefaultPlacementRule(config);

  for (let signatureIndex = 1; signatureIndex <= 4; signatureIndex += 1) {
    const overrideRule = getSignatureOverrideRule(config, signatureIndex);
    const placement = overrideRule?.placement || {};
    const enabled = Boolean(overrideRule);
    const anchor = placement.anchor || defaultRule?.placement?.anchor || 'bottom-right';
    const offsetX = Number(placement.offsetX ?? defaultRule?.placement?.offsetX ?? 24);
    const offsetY = Number(placement.offsetY ?? defaultRule?.placement?.offsetY ?? 24);

    const card = document.createElement('div');
    card.className = `signature-override-card ${enabled ? '' : 'is-disabled'}`.trim();
    card.innerHTML = `
      <div class="signature-override-head">
        <div>
          <div class="signature-override-title">Подпись ${signatureIndex}</div>
          <div class="muted">Override поверх общей сетки</div>
        </div>
        <label class="field field-checkbox field-checkbox-compact">
          <input type="checkbox" data-override-enabled="${signatureIndex}" ${enabled ? 'checked' : ''} />
          <span>Своя позиция</span>
        </label>
      </div>
      <div class="signature-override-body">
        <div class="form-grid">
          <label class="field">
            <span>Якорь</span>
            <select data-override-anchor="${signatureIndex}" ${enabled ? '' : 'disabled'}>
              <option value="bottom-right" ${anchor === 'bottom-right' ? 'selected' : ''}>bottom-right</option>
              <option value="bottom-left" ${anchor === 'bottom-left' ? 'selected' : ''}>bottom-left</option>
              <option value="top-right" ${anchor === 'top-right' ? 'selected' : ''}>top-right</option>
              <option value="top-left" ${anchor === 'top-left' ? 'selected' : ''}>top-left</option>
              <option value="bottom-center" ${anchor === 'bottom-center' ? 'selected' : ''}>bottom-center</option>
              <option value="top-center" ${anchor === 'top-center' ? 'selected' : ''}>top-center</option>
              <option value="center" ${anchor === 'center' ? 'selected' : ''}>center</option>
              <option value="middle-left" ${anchor === 'middle-left' ? 'selected' : ''}>middle-left</option>
              <option value="middle-right" ${anchor === 'middle-right' ? 'selected' : ''}>middle-right</option>
            </select>
          </label>
          <label class="field">
            <span>Offset X</span>
            <input data-override-offset-x="${signatureIndex}" type="number" min="-2000" max="2000" step="1" value="${offsetX}" ${enabled ? '' : 'disabled'} />
          </label>
          <label class="field">
            <span>Offset Y</span>
            <input data-override-offset-y="${signatureIndex}" type="number" min="-2000" max="2000" step="1" value="${offsetY}" ${enabled ? '' : 'disabled'} />
          </label>
        </div>
      </div>
    `;
    container.appendChild(card);
  }
}

function renderStampRows(root, rows) {
  const container = root.querySelector('#stampRowsEditor');
  container.innerHTML = '';

  rows.forEach((row, index) => {
    const value = String(row.value || '');
    const card = document.createElement('div');
    card.className = 'row-card';
    card.innerHTML = `
      <div class="row-card-head">
        <span class="row-card-index">Строка ${index + 1}</span>
        <button class="secondary row-remove" type="button" data-index="${index}">Удалить</button>
      </div>
      <div class="row-card-grid">
        <label class="field">
          <span>Label</span>
          <input type="text" data-field="label" value="${escapeHtml(row.label || '')}" />
        </label>
        <label class="field">
          <span>Value</span>
          <div class="row-value-grid">
            <select data-field="valueTemplate">${renderTokenOptions(value)}</select>
            <input type="text" data-field="value" value="${escapeHtml(value)}" />
          </div>
        </label>
        <label class="field">
          <span>Max lines</span>
          <input type="number" min="1" max="20" step="1" data-field="maxLines" value="${Number(row.maxLines || 2)}" />
        </label>
        <label class="field">
          <span>Цвет строки</span>
          <input type="text" data-field="color" placeholder="как текст" value="${escapeHtml(row.color || '')}" />
        </label>
        <label class="field field-checkbox">
          <input type="checkbox" data-field="breakAnywhere" ${row.breakAnywhere ? 'checked' : ''} />
          <span>Разрывать в любом месте</span>
        </label>
      </div>
    `;
    container.appendChild(card);
  });
}

function fontPreviewFamily(fontPath, fallback = 'sans-serif') {
  const selectedFont = state.availableFonts.find((font) => font.id === fontPath);
  const value = String(selectedFont?.label || fontPath || '').toLowerCase();
  if (value.includes('pt sans caption'))
    return '"PT Sans Caption Stamp", "PT Sans Caption", Arial, sans-serif';
  if (value.includes('ibm plex sans'))
    return '"IBM Plex Sans Stamp", "IBM Plex Sans", Arial, sans-serif';
  if (value.includes('roboto condensed'))
    return '"Roboto Condensed Stamp", "Roboto Condensed", Arial, sans-serif';
  if (value.includes('noto sans semicondensed'))
    return '"Noto Sans SemiCondensed Stamp", "Noto Sans", Arial, sans-serif';
  if (value.includes('golos text')) return '"Golos Text Stamp", "Golos Text", Arial, sans-serif';
  if (value.includes('inter bold')) return '"Inter Bold Stamp", Arial, sans-serif';
  if (value.includes('inter regular')) return '"Inter Regular Stamp", Arial, sans-serif';
  if (value.includes('serif')) return 'Georgia, "Times New Roman", serif';
  if (value.includes('mono')) return '"SFMono-Regular", Consolas, monospace';
  if (value.includes('sans')) return 'Inter, Arial, sans-serif';
  return fallback;
}

function replacePreviewTokens(value) {
  return String(value || '')
    .replaceAll('{signer.cert_id}', '78AB-CDEF-9012-3456')
    .replaceAll('{signer.name}', 'Иванов Иван Иванович')
    .replaceAll('{signer.organization}', 'ООО «Альфа Трейд»')
    .replaceAll('{signing.date}', '24.05.2026')
    .replaceAll('{signing.time}', '14:32')
    .replaceAll('{signer.issuer}', 'ООО УЦ «Демо Сертификат»')
    .replaceAll('{signer.valid_to}', '31.12.2027')
    .replaceAll('{signer.value}', 'Демо-значение');
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function updateStampPreview(root, config) {
  const draft = ensureStampConfigShape(config);
  const previewPage = root.querySelector('#stampPreviewPage');
  const previewCard = root.querySelector('#stampPreviewCard');
  if (!previewPage || !previewCard) {
    return;
  }

  const rule = getDefaultPlacementRule(draft) || { pages: {}, placement: {} };
  const appearance = draft.appearance || {};
  const layout = appearance.layout || {};
  const separator = appearance.separator || {};
  const fonts = appearance.fonts || {};
  const width = Number(appearance.width || 128);
  const height = Number(appearance.height || 108);
  const pageRect = previewPage.getBoundingClientRect();
  const pageWidth = pageRect.width || 420;
  const pageHeight = pageRect.height || 594;
  const scale = Math.min((pageWidth * 0.72) / width, (pageHeight * 0.42) / height, 2.2);
  const stampWidth = Math.max(120, Math.round(width * scale));
  const stampHeight = Math.max(72, Math.round(height * scale));

  previewCard.style.width = `${stampWidth}px`;
  previewCard.style.minHeight = `${stampHeight}px`;
  previewCard.style.background = normalizeColor(appearance.backgroundColor, '#F5F8FF');
  previewCard.style.color = normalizeColor(appearance.textColor, '#1A2842');
  previewCard.style.border = `${Math.max(0, Math.round(Number(appearance.borderWidth || 0) * scale * 0.7))}px solid ${normalizeColor(appearance.borderColor, '#3F68B8')}`;
  previewCard.style.borderRadius = `${Math.round(Number(appearance.borderRadius || 0) * scale * 0.7)}px`;

  const leftPadding = Math.max(10, Math.round(Number(layout.contentLeft || 12) * scale * 0.62));
  const rightPadding = Math.max(10, Math.round(Number(layout.contentRight || 12) * scale * 0.62));
  const topPadding = Math.max(10, Math.round(Number(layout.startY || 10) * scale * 0.62));
  const titleSize = clamp(Math.round(Number(fonts.title?.size || 30) * scale * 0.52), 10, 34);
  const labelSize = clamp(Math.round(Number(fonts.label?.size || 27) * scale * 0.48), 9, 24);
  const valueSize = clamp(Math.round(Number(fonts.value?.size || 27) * scale * 0.48), 9, 24);
  const titleGap = Math.max(8, Math.round(Number(layout.afterTitleGap || 16) * scale * 0.4));
  const rowLabelGap = Math.max(5, Math.round(Number(layout.rowLabelGap || 12) * scale * 0.34));
  const rowExtraGap = Math.max(5, Math.round(Number(layout.rowExtraGap || 8) * scale * 0.34));
  const separatorHeight = Math.max(1, Math.round(Number(separator.width || 1) * scale * 0.6));
  const separatorMarginLeft = Math.max(0, Math.round(Number(separator.left || 0) * scale * 0.6));
  const separatorMarginRight = Math.max(0, Math.round(Number(separator.right || 0) * scale * 0.6));

  const titleHtml = (draft.content.title || [])
    .map((line) => escapeHtml(replacePreviewTokens(line)))
    .join('<br>');

  const rowsHtml = (draft.content.rows || [])
    .map((row) => {
      const label = escapeHtml(replacePreviewTokens(row.label));
      const value = escapeHtml(replacePreviewTokens(row.value));
      const valueColor = row.color ? ` color:${normalizeColor(row.color, '#1A2842')};` : '';
      const labelHtml = label
        ? `<div class="preview-stamp-label" style="font-size:${labelSize}px; font-family:${fontPreviewFamily(fonts.label?.path, 'Georgia, serif')};">${label}</div>`
        : '';
      return `
      <div class="preview-stamp-row" style="margin-top:${label ? rowLabelGap : 0}px; margin-bottom:${rowExtraGap}px;">
        ${labelHtml}
        <div class="preview-stamp-value" style="font-size:${valueSize}px; font-family:${fontPreviewFamily(fonts.value?.path, 'Inter, Arial, sans-serif')};${valueColor}">${value}</div>
      </div>
    `;
    })
    .join('');

  previewCard.innerHTML = `
    <div class="preview-stamp-inner" style="padding:${topPadding}px ${rightPadding}px ${topPadding}px ${leftPadding}px;">
      <div class="preview-stamp-title" style="font-size:${titleSize}px; font-family:${fontPreviewFamily(fonts.title?.path, 'Georgia, serif')};">${titleHtml || 'Документ подписан<br>электронной подписью'}</div>
      ${separator.enabled ? `<div class="preview-stamp-separator" style="height:${separatorHeight}px; background:${normalizeColor(separator.color, '#6E87BC')}; margin:${titleGap}px ${separatorMarginRight}px 0 ${separatorMarginLeft}px; width:calc(100% - ${separatorMarginLeft + separatorMarginRight}px);"></div>` : ''}
      <div class="preview-stamp-rows" style="margin-top:${separator.enabled ? Math.max(8, Math.round(titleGap * 0.72)) : titleGap}px;">${rowsHtml}</div>
    </div>
  `;

  const anchor = String(rule.placement.anchor || 'bottom-right');
  const offsetX = Number(rule.placement.offsetX || 0);
  const offsetY = Number(rule.placement.offsetY || 0);
  const x = Math.round(Math.abs(offsetX) * 0.35);
  const y = Math.round(Math.abs(offsetY) * 0.35);
  previewCard.style.left = 'auto';
  previewCard.style.right = 'auto';
  previewCard.style.top = 'auto';
  previewCard.style.bottom = 'auto';

  if (anchor.includes('right')) previewCard.style.right = `${clamp(x, 10, 80)}px`;
  if (anchor.includes('left')) previewCard.style.left = `${clamp(x, 10, 80)}px`;
  if (anchor.includes('top')) previewCard.style.top = `${clamp(y, 10, 80)}px`;
  if (anchor.includes('bottom')) previewCard.style.bottom = `${clamp(y, 10, 80)}px`;

  root.querySelector('#previewRuleName').textContent = rule.name || 'default-rule';
  root.querySelector('#previewPageMode').textContent =
    rule.pages.mode === 'single'
      ? `single · стр. ${rule.pages.page || 1}`
      : rule.pages.mode || 'single';
  root.querySelector('#previewAnchor').textContent = `${anchor} · x:${offsetX} · y:${offsetY}`;
  root.querySelector('#previewGrid').textContent =
    `${rule.placement.mode || 'grid'} · колонок ${rule.placement.columns || 1} · шаг ${rule.placement.stepX || 0}/${rule.placement.stepY || 0}`;
}

function populateVisualForm(root, config) {
  const draft = ensureStampConfigShape(config);
  const rule = getDefaultPlacementRule(draft);

  root.querySelector('#appearanceWidth').value = Number(draft.appearance.width || 128);
  root.querySelector('#appearanceHeight').value = Number(draft.appearance.height || 108);
  root.querySelector('#appearanceImageScale').value = Number(draft.appearance.imageScale || 4);
  root.querySelector('#appearanceBorderWidth').value = Number(draft.appearance.borderWidth || 0);
  root.querySelector('#appearanceBorderRadius').value = Number(draft.appearance.borderRadius || 0);

  const backgroundColor = normalizeColor(draft.appearance.backgroundColor, '#F5F8FF');
  const borderColor = normalizeColor(draft.appearance.borderColor, '#3F68B8');
  const textColor = normalizeColor(draft.appearance.textColor, '#1A2842');
  const separatorColor = normalizeColor(draft.appearance.separator.color, '#6E87BC');

  root.querySelector('#appearanceBackgroundColor').value = backgroundColor;
  root.querySelector('#appearanceBackgroundColorText').value = backgroundColor;
  root.querySelector('#appearanceBorderColor').value = borderColor;
  root.querySelector('#appearanceBorderColorText').value = borderColor;
  root.querySelector('#appearanceTextColor').value = textColor;
  root.querySelector('#appearanceTextColorText').value = textColor;

  root.querySelector('#separatorEnabled').checked = Boolean(draft.appearance.separator.enabled);
  root.querySelector('#separatorY').value = Number(draft.appearance.separator.y || 0);
  root.querySelector('#separatorLeft').value = Number(draft.appearance.separator.left || 0);
  root.querySelector('#separatorRight').value = Number(draft.appearance.separator.right || 0);
  root.querySelector('#separatorWidth').value = Number(draft.appearance.separator.width || 1);
  root.querySelector('#separatorColor').value = separatorColor;
  root.querySelector('#separatorColorText').value = separatorColor;

  fillFontSelect(root.querySelector('#fontTitlePath'), draft.appearance.fonts.title.path || '');
  fillFontSelect(root.querySelector('#fontLabelPath'), draft.appearance.fonts.label.path || '');
  fillFontSelect(root.querySelector('#fontValuePath'), draft.appearance.fonts.value.path || '');
  root.querySelector('#fontTitleSize').value = Number(draft.appearance.fonts.title.size || 30);
  root.querySelector('#fontLabelSize').value = Number(draft.appearance.fonts.label.size || 27);
  root.querySelector('#fontValueSize').value = Number(draft.appearance.fonts.value.size || 27);

  root.querySelector('#contentTitle').value = (draft.content.title || []).join('\n');
  renderStampRows(root, draft.content.rows || []);
  renderSignatureOverrides(root, draft);

  root.querySelector('#signatureName').value = draft.signatureObject.name || '';
  root.querySelector('#signatureReason').value = draft.signatureObject.reason || '';
  root.querySelector('#signatureContactInfo').value = draft.signatureObject.contactInfo || '';
  root.querySelector('#signatureLocation').value = draft.signatureObject.location || '';
  root.querySelector('#signatureBytesReserved').value = Number(
    draft.signatureObject.bytesReserved || 16000,
  );
  root.querySelector('#signatureSubfilter').value = draft.signatureObject.subfilter || 'PADES';
  root.querySelector('#signatureMetadataEnabled').checked = false;
  root.querySelector('#signatureMetadataFieldset').disabled = true;

  root.querySelector('#placementRuleName').value = rule.name || '';
  root.querySelector('#placementPagesMode').value = rule.pages.mode || 'single';
  root.querySelector('#placementPage').value = Number(rule.pages.page || 1);
  root.querySelector('#placementWidgetPageMode').value = rule.pages.widgetPageMode || 'first';
  root.querySelector('#placementMode').value = rule.placement.mode || 'grid';
  root.querySelector('#placementAnchor').value = rule.placement.anchor || 'bottom-right';
  root.querySelector('#placementOffsetX').value = Number(rule.placement.offsetX || 0);
  root.querySelector('#placementOffsetY').value = Number(rule.placement.offsetY || 0);
  root.querySelector('#placementColumns').value = Number(rule.placement.columns || 1);
  root.querySelector('#placementStepX').value = Number(rule.placement.stepX || 0);
  root.querySelector('#placementStepY').value = Number(rule.placement.stepY || 0);
  root.querySelector('#limitsMaxSignatures').value = Number(draft.limits.maxSignatures || 1);

  root.querySelector('#layoutContentLeft').value = Number(draft.appearance.layout.contentLeft || 0);
  root.querySelector('#layoutContentRight').value = Number(
    draft.appearance.layout.contentRight || 0,
  );
  root.querySelector('#layoutStartY').value = Number(draft.appearance.layout.startY || 0);
  root.querySelector('#layoutTitleLineHeight').value = Number(
    draft.appearance.layout.titleLineHeight || 0,
  );
  root.querySelector('#layoutAfterTitleGap').value = Number(
    draft.appearance.layout.afterTitleGap || 0,
  );
  root.querySelector('#layoutRowLabelGap').value = Number(draft.appearance.layout.rowLabelGap || 0);
  root.querySelector('#layoutRowExtraGap').value = Number(draft.appearance.layout.rowExtraGap || 0);
  root.querySelector('#layoutValueLineHeight').value = Number(
    draft.appearance.layout.valueLineHeight || 0,
  );
  root.querySelector('#layoutDefaultMaxLines').value = Number(
    draft.appearance.layout.defaultMaxLines || 2,
  );

  [
    ['appearanceImageScale', 'appearanceImageScaleValue'],
    ['appearanceBorderWidth', 'appearanceBorderWidthValue'],
    ['appearanceBorderRadius', 'appearanceBorderRadiusValue'],
    ['separatorWidth', 'separatorWidthValue'],
    ['fontTitleSize', 'fontTitleSizeValue'],
    ['fontLabelSize', 'fontLabelSizeValue'],
    ['fontValueSize', 'fontValueSizeValue'],
  ].forEach(([inputId, outputId]) => {
    bindRangeValue(root, inputId, outputId);
  });

  [
    ['appearanceBackgroundColor', 'appearanceBackgroundColorText'],
    ['appearanceBorderColor', 'appearanceBorderColorText'],
    ['appearanceTextColor', 'appearanceTextColorText'],
    ['separatorColor', 'separatorColorText'],
  ].forEach(([colorId, textId]) => {
    bindColorPair(root, colorId, textId);
  });

  updateStampPreview(root, draft);
}

function collectStampRows(root) {
  return Array.from(root.querySelectorAll('.row-card')).map((card) => {
    const color = card.querySelector('[data-field="color"]').value.trim();
    return {
      label: card.querySelector('[data-field="label"]').value.trim(),
      value: card.querySelector('[data-field="value"]').value.trim(),
      maxLines: Number(card.querySelector('[data-field="maxLines"]').value || 2),
      breakAnywhere: card.querySelector('[data-field="breakAnywhere"]').checked,
      ...(color ? { color } : {}),
    };
  });
}

function collectSignatureOverrides(root, baseRule) {
  const overrides = [];
  for (let signatureIndex = 1; signatureIndex <= 4; signatureIndex += 1) {
    const enabled = root.querySelector(`[data-override-enabled="${signatureIndex}"]`)?.checked;
    if (!enabled) continue;
    overrides.push({
      name: `signature-${signatureIndex}-override`,
      match: { signatureIndex },
      pages: cloneConfig(baseRule.pages || {}),
      placement: {
        mode: 'anchored',
        anchor: root.querySelector(`[data-override-anchor="${signatureIndex}"]`).value,
        offsetX: Number(
          root.querySelector(`[data-override-offset-x="${signatureIndex}"]`).value || 0,
        ),
        offsetY: Number(
          root.querySelector(`[data-override-offset-y="${signatureIndex}"]`).value || 0,
        ),
      },
    });
  }
  return overrides;
}

function readVisualForm(root) {
  const draft = ensureStampConfigShape(state.stampConfig);
  draft.appearance.width = Number(root.querySelector('#appearanceWidth').value);
  draft.appearance.height = Number(root.querySelector('#appearanceHeight').value);
  draft.appearance.imageScale = Number(root.querySelector('#appearanceImageScale').value);
  draft.appearance.backgroundColor = normalizeColor(
    root.querySelector('#appearanceBackgroundColorText').value,
    '#F5F8FF',
  );
  draft.appearance.borderColor = normalizeColor(
    root.querySelector('#appearanceBorderColorText').value,
    '#3F68B8',
  );
  draft.appearance.borderWidth = Number(root.querySelector('#appearanceBorderWidth').value);
  draft.appearance.borderRadius = Number(root.querySelector('#appearanceBorderRadius').value);
  draft.appearance.textColor = normalizeColor(
    root.querySelector('#appearanceTextColorText').value,
    '#1A2842',
  );

  draft.appearance.separator.enabled = root.querySelector('#separatorEnabled').checked;
  draft.appearance.separator.y = Number(root.querySelector('#separatorY').value);
  draft.appearance.separator.left = Number(root.querySelector('#separatorLeft').value);
  draft.appearance.separator.right = Number(root.querySelector('#separatorRight').value);
  draft.appearance.separator.color = normalizeColor(
    root.querySelector('#separatorColorText').value,
    '#6E87BC',
  );
  draft.appearance.separator.width = Number(root.querySelector('#separatorWidth').value);

  draft.appearance.fonts.title.path = root.querySelector('#fontTitlePath').value;
  draft.appearance.fonts.title.size = Number(root.querySelector('#fontTitleSize').value);
  draft.appearance.fonts.label.path = root.querySelector('#fontLabelPath').value;
  draft.appearance.fonts.label.size = Number(root.querySelector('#fontLabelSize').value);
  draft.appearance.fonts.value.path = root.querySelector('#fontValuePath').value;
  draft.appearance.fonts.value.size = Number(root.querySelector('#fontValueSize').value);

  draft.appearance.layout.contentLeft = Number(root.querySelector('#layoutContentLeft').value);
  draft.appearance.layout.contentRight = Number(root.querySelector('#layoutContentRight').value);
  draft.appearance.layout.startY = Number(root.querySelector('#layoutStartY').value);
  draft.appearance.layout.titleLineHeight = Number(
    root.querySelector('#layoutTitleLineHeight').value,
  );
  draft.appearance.layout.afterTitleGap = Number(root.querySelector('#layoutAfterTitleGap').value);
  draft.appearance.layout.rowLabelGap = Number(root.querySelector('#layoutRowLabelGap').value);
  draft.appearance.layout.rowExtraGap = Number(root.querySelector('#layoutRowExtraGap').value);
  draft.appearance.layout.valueLineHeight = Number(
    root.querySelector('#layoutValueLineHeight').value,
  );
  draft.appearance.layout.defaultMaxLines = Number(
    root.querySelector('#layoutDefaultMaxLines').value,
  );

  draft.content.title = root
    .querySelector('#contentTitle')
    .value.split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  draft.content.rows = collectStampRows(root);

  draft.signatureObject.name = root.querySelector('#signatureName').value.trim();
  draft.signatureObject.reason = root.querySelector('#signatureReason').value.trim();
  draft.signatureObject.contactInfo = root.querySelector('#signatureContactInfo').value.trim();
  draft.signatureObject.location = root.querySelector('#signatureLocation').value.trim();
  draft.signatureObject.bytesReserved = Number(root.querySelector('#signatureBytesReserved').value);
  draft.signatureObject.subfilter = root.querySelector('#signatureSubfilter').value;

  const rule = cloneConfig(getDefaultPlacementRule(draft));
  rule.name = root.querySelector('#placementRuleName').value.trim();
  rule.pages.mode = root.querySelector('#placementPagesMode').value;
  rule.pages.page = Number(root.querySelector('#placementPage').value);
  rule.pages.widgetPageMode = root.querySelector('#placementWidgetPageMode').value;
  rule.placement.mode = root.querySelector('#placementMode').value;
  rule.placement.anchor = root.querySelector('#placementAnchor').value;
  rule.placement.offsetX = Number(root.querySelector('#placementOffsetX').value);
  rule.placement.offsetY = Number(root.querySelector('#placementOffsetY').value);
  rule.placement.columns = Number(root.querySelector('#placementColumns').value);
  rule.placement.stepX = Number(root.querySelector('#placementStepX').value);
  rule.placement.stepY = Number(root.querySelector('#placementStepY').value);
  draft.limits.maxSignatures = Number(root.querySelector('#limitsMaxSignatures').value);

  const preservedRules = (draft.placements.rules || []).filter((candidate) => {
    if (!candidate || candidate === rule) return false;
    if (!candidate.match || Object.keys(candidate.match).length === 0) return false;
    const signatureIndex = Number(candidate?.match?.signatureIndex);
    return !(signatureIndex >= 1 && signatureIndex <= 4);
  });
  draft.placements.rules = [...collectSignatureOverrides(root, rule), rule, ...preservedRules];

  return draft;
}

function switchStampTab(root, nextTab) {
  const visualTab = root.querySelector('#stampTabVisual');
  const jsonTab = root.querySelector('#stampTabJson');
  const visualPanel = root.querySelector('#stampVisualPanel');
  const jsonPanel = root.querySelector('#stampJsonPanel');
  const editor = root.querySelector('#stampConfigEditor');

  if (nextTab === 'json') {
    state.stampConfig = readVisualForm(root);
    updateStampPlacementUi();
    editor.value = `${JSON.stringify(state.stampConfig, null, 2)}\n`;
    visualTab.classList.remove('is-active');
    jsonTab.classList.add('is-active');
    visualTab.setAttribute('aria-selected', 'false');
    jsonTab.setAttribute('aria-selected', 'true');
    visualPanel.classList.add('hidden');
    jsonPanel.classList.remove('hidden');
    return;
  }

  const parsed = JSON.parse(editor.value || '{}');
  state.stampConfig = ensureStampConfigShape(parsed);
  updateStampPlacementUi();
  populateVisualForm(root, state.stampConfig);
  jsonTab.classList.remove('is-active');
  visualTab.classList.add('is-active');
  jsonTab.setAttribute('aria-selected', 'false');
  visualTab.setAttribute('aria-selected', 'true');
  jsonPanel.classList.add('hidden');
  visualPanel.classList.remove('hidden');
}

function setStampSettingsError(root, message = '') {
  const error = root.querySelector('#stampSettingsError');
  error.textContent = message;
  error.classList.toggle('hidden', !message);
}

function wireStampSettingsForm(root) {
  const refreshPreview = () => {
    try {
      updateStampPreview(root, readVisualForm(root));
    } catch {
      // Игнорируем промежуточные невалидные состояния ввода в превью.
    }
  };

  root.querySelector('#addStampRow').addEventListener('click', () => {
    const nextConfig = readVisualForm(root);
    nextConfig.content.rows.push({
      label: 'Новое поле',
      value: '{signer.value}',
      maxLines: 2,
      breakAnywhere: false,
    });
    state.stampConfig = nextConfig;
    updateStampPlacementUi();
    populateVisualForm(root, state.stampConfig);
  });

  root.querySelector('#stampRowsEditor').addEventListener('click', (event) => {
    const button = event.target.closest('.row-remove');
    if (!button) return;
    const index = Number(button.dataset.index);
    const nextConfig = readVisualForm(root);
    nextConfig.content.rows.splice(index, 1);
    state.stampConfig = nextConfig;
    updateStampPlacementUi();
    populateVisualForm(root, state.stampConfig);
  });

  root.querySelector('#stampRowsEditor').addEventListener('change', (event) => {
    const select = event.target.closest('[data-field="valueTemplate"]');
    if (!select) return;
    const card = select.closest('.row-card');
    const input = card?.querySelector('[data-field="value"]');
    if (!input) return;
    if (select.value !== '__custom__') {
      input.value = select.value;
    }
    refreshPreview();
  });

  root.querySelector('#stampRowsEditor').addEventListener('input', (event) => {
    const input = event.target.closest('[data-field="value"]');
    if (!input) return;
    const select = input.closest('.row-value-grid')?.querySelector('[data-field="valueTemplate"]');
    if (!select) return;
    const matched = TEMPLATE_TOKEN_OPTIONS.find((option) => option.value === input.value.trim());
    select.value = matched ? matched.value : '__custom__';
  });

  root.querySelector('#signatureOverridesEditor').addEventListener('change', (event) => {
    const toggle = event.target.closest('[data-override-enabled]');
    if (!toggle) return;
    const signatureIndex = toggle.getAttribute('data-override-enabled');
    const card = toggle.closest('.signature-override-card');
    const controls = card?.querySelectorAll(
      `[data-override-anchor="${signatureIndex}"], [data-override-offset-x="${signatureIndex}"], [data-override-offset-y="${signatureIndex}"]`,
    );
    card?.classList.toggle('is-disabled', !toggle.checked);
    controls?.forEach((control) => {
      control.disabled = !toggle.checked;
    });
    refreshPreview();
  });

  root.querySelector('#signatureMetadataEnabled').addEventListener('change', (event) => {
    root.querySelector('#signatureMetadataFieldset').disabled = !event.target.checked;
  });

  root.querySelector('#stampVisualPanel').addEventListener('input', refreshPreview);
  root.querySelector('#stampVisualPanel').addEventListener('change', refreshPreview);

  root.querySelector('#stampTabVisual').addEventListener('click', () => {
    try {
      switchStampTab(root, 'visual');
      setStampSettingsError(root);
    } catch {
      setStampSettingsError(
        root,
        'Не удалось прочитать JSON. Проверьте синтаксис и структуру настроек.',
      );
    }
  });

  root.querySelector('#stampTabJson').addEventListener('click', () => {
    state.stampConfig = readVisualForm(root);
    updateStampPlacementUi();
    switchStampTab(root, 'json');
    setStampSettingsError(root);
  });
  root
    .querySelector('#stampConfigEditor')
    .addEventListener('input', () => setStampSettingsError(root));
}

function openStampSettingsDialog() {
  return new Promise((resolve, reject) => {
    const fragment = document.getElementById('stampSettingsDialogTemplate').content.cloneNode(true);
    const backdrop = fragment.querySelector('.dialog-backdrop');
    const configStatus = fragment.querySelector('#stampConfigPath');
    const reset = fragment.querySelector('#resetStampSettings');
    const save = fragment.querySelector('#saveStampSettings');
    const cancel = fragment.querySelector('#cancelStampSettings');
    const root = backdrop;

    state.stampConfig = ensureStampConfigShape(state.stampConfig);
    configStatus.textContent = stampConfigStore.has()
      ? 'Есть персональные настройки в браузере'
      : 'Используются серверные настройки по умолчанию';
    populateVisualForm(root, state.stampConfig);
    root.querySelector('#stampConfigEditor').value =
      `${JSON.stringify(state.stampConfig, null, 2)}\n`;
    wireStampSettingsForm(root);

    const close = () => backdrop.remove();

    cancel.addEventListener('click', () => {
      close();
      reject(Object.assign(new Error('Настройка штампа отменена.'), { code: 'USER_CANCELLED' }));
    });

    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) {
        close();
        reject(Object.assign(new Error('Настройка штампа отменена.'), { code: 'USER_CANCELLED' }));
      }
    });

    reset.addEventListener('click', () => {
      stampConfigStore.clear();
      state.stampConfig = ensureStampConfigShape(state.defaultStampConfig);
      state.selectedStampPosition = getStampPlacementPresetKey(state.stampConfig, {
        preferSelected: false,
      });
      configStatus.textContent = 'Используются серверные настройки по умолчанию';
      populateVisualForm(root, state.stampConfig);
      root.querySelector('#stampConfigEditor').value =
        `${JSON.stringify(state.stampConfig, null, 2)}\n`;
      setStampSettingsError(root);
      updateStampPlacementUi();
      renderStampControls();
      schedulePreview();
    });

    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const isJsonVisible = !root.querySelector('#stampJsonPanel').classList.contains('hidden');
        const parsed = isJsonVisible
          ? ensureStampConfigShape(JSON.parse(root.querySelector('#stampConfigEditor').value))
          : readVisualForm(root);
        stampConfigStore.save(parsed);
        state.stampConfig = parsed;
        state.selectedStampPosition = getStampPlacementPresetKey(state.stampConfig, {
          preferSelected: false,
        });
        updateStampPlacementUi();
        setStampSettingsError(root);
        close();
        resolve();
      } catch {
        save.disabled = false;
        setStampSettingsError(
          root,
          'Не удалось сохранить настройки. Проверьте JSON и значения полей.',
        );
      }
    });

    document.body.appendChild(backdrop);
    root.querySelector('#appearanceWidth').focus();
  });
}

function describeCryptoError(error) {
  return state.activeCryptoStack === 'rutoken'
    ? rutokenAdapter.getErrorMessage(error, state.cryptoProviders.rutoken.client)
    : cryptoProAdapter.getErrorMessage(state.cryptoProviders.cryptopro.client, error);
}

async function signPreparedContent(selectedCertificate, contentToSignBase64) {
  return withOperationalCryptoBusyOverlay('CryptoPro подписывает данные…', async () => {
    return cryptoProAdapter.sign(
      state.cryptoProviders.cryptopro.client,
      selectedCertificate,
      contentToSignBase64,
    );
  });
}

async function signPreparedContentRutoken(selectedCertificate, contentToSignBase64) {
  return withOperationalCryptoBusyOverlay('Рутокен подписывает данные…', async () => {
    const plugin = state.cryptoProviders.rutoken.client;
    if (!plugin) {
      throw new Error('Рутокен плагин не готов.');
    }
    return rutokenAdapter.sign(plugin, selectedCertificate, contentToSignBase64);
  });
}

async function ensureRutokenLogin(deviceId) {
  const plugin = state.cryptoProviders.rutoken.client;
  if (!plugin) {
    throw new Error('Рутокен плагин не готов.');
  }
  rutokenAdapter.assertSupportedAlgorithm(state.selectedCertificate);

  let errorMessage = '';
  while (true) {
    let pin = '';
    let loginError = null;
    try {
      pin = await dialogManager.openPin({ errorMessage });
      await withOperationalCryptoBusyOverlay(
        'Проверяю PIN-код на Рутокене…',
        () => plugin.login(deviceId, pin),
        { mode: 'rutoken' },
      );
      break;
    } catch (error) {
      if (error?.code === 'USER_CANCELLED') {
        throw error;
      }
      if (rutokenAdapter.isAlreadyLoggedInError(error, plugin)) {
        break;
      }
      loginError = error;
    } finally {
      pin = '';
      document.querySelectorAll('[data-sensitive-input]').forEach((input) => {
        input.value = '';
      });
    }
    const retriesLeft = await rutokenAdapter.getPinRetriesLeft(plugin, deviceId);
    const retriesSuffix = Number.isFinite(retriesLeft) ? ` Осталось попыток: ${retriesLeft}` : '';
    errorMessage = rutokenAdapter.isIncorrectPinError(loginError, plugin)
      ? `Неверный PIN-код.${retriesSuffix}`
      : `Не удалось авторизоваться: ${rutokenAdapter.getErrorMessage(loginError, plugin)}.${retriesSuffix}`;
  }
  await withOperationalCryptoBusyOverlay(
    'Проверяю закрытый ключ на Рутокене…',
    () => rutokenAdapter.assertPrivateKeyAvailable(plugin, state.selectedCertificate),
    { mode: 'rutoken' },
  );
}

// The digest shown in the confirmation is of the bytes the server holds.
async function sha256HexOfDocument() {
  const bytes = new Uint8Array(state.document.bytes);
  const digest = await window.crypto.subtle.digest('SHA-256', bytes);
  bytes.fill(0);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// --- Provider initialization ----------------------------------------------

let cryptoProInitialization = null;

function stopCryptoProInitialization() {
  cryptoProInitialization?.abort();
  cryptoProInitialization = null;
  state.cryptoProviders.cryptopro.initializing = false;
}

async function initCryptoPro() {
  const provider = state.cryptoProviders.cryptopro;
  provider.checked = true;
  stopCryptoProInitialization();
  const initialization = new AbortController();
  cryptoProInitialization = initialization;
  provider.initializing = true;
  provider.error = '';
  updatePrimaryActionState();
  try {
    Object.assign(
      provider,
      await cryptoEnvironments.cryptopro.initialize({
        signal: initialization.signal,
      }),
    );
  } catch (error) {
    if (initialization.signal.aborted) return;
    provider.ready = false;
    provider.certificates = [];
    provider.skippedCertificates = {};
    provider.client = null;
    provider.error = `Не удалось инициализировать CryptoPro: ${cryptoEnvironments.cryptopro.describeError(error)}`;
  } finally {
    if (cryptoProInitialization === initialization) {
      cryptoProInitialization = null;
      provider.initializing = false;
      if (state.activeCryptoStack === 'cryptopro') syncActiveProviderState();
    }
  }
}

let rutokenInitialization = null;

function initRutoken() {
  if (!rutokenInitialization) {
    rutokenInitialization = runRutokenInitialization().finally(() => {
      rutokenInitialization = null;
    });
  }
  return rutokenInitialization;
}

async function runRutokenInitialization() {
  const environment = cryptoEnvironments.rutoken;
  const provider = state.cryptoProviders.rutoken;
  provider.checked = true;
  provider.initializing = true;
  provider.error = '';
  updatePrimaryActionState();
  try {
    const snapshot = await environment.initialize();
    provider.initializing = false;
    applyRutokenSnapshot(snapshot);
  } catch (error) {
    provider.ready = false;
    provider.certificates = [];
    provider.skippedCertificates = {};
    provider.client = null;
    provider.error = `Не удалось инициализировать Рутокен: ${environment.describeError(error)}${
      // The browser adds an extension only to pages loaded after it started.
      environment.isExtensionMissing()
        ? ' Если расширение установлено, перезагрузите страницу.'
        : ''
    }`;
  } finally {
    provider.initializing = false;
    if (state.activeCryptoStack === 'rutoken') syncActiveProviderState();
  }
}

async function initActiveCryptoStack({ force = false } = {}) {
  const provider = getActiveProviderState();
  if (!force && provider?.ready) {
    syncActiveProviderState();
    if (state.activeCryptoStack === 'rutoken') {
      await withOperationalCryptoBusyOverlay('Читается состояние Рутокена…', () =>
        requestRutokenEnvironmentRefresh(),
      );
    }
    return;
  }

  syncActiveProviderState();
  if (state.activeCryptoStack === 'rutoken') {
    await initRutoken();
    return;
  }
  await initCryptoPro();
}

// ↻ in the plugin and certificate steps. Both act only on the plugin in
// focus: the other one is not checked until it is pressed (owner decision
// 2026-12-21). The plugin step checks every component again; the
// certificate step reads the Rutoken certificates again through the loaded
// plugin, and CryptoPro reads its store only in a full check.
let cryptoRefreshRunning = false;

function isCryptoCheckRunning() {
  return cryptoRefreshRunning || Boolean(getActiveProviderState()?.initializing);
}

function renderRefreshButtons() {
  const running = isCryptoCheckRunning();
  for (const id of ['pluginRefreshButton', 'certificateRefreshButton']) {
    const button = byId(id);
    // setStepState has already disabled the controls of a locked step.
    button.disabled = button.disabled || running;
    button.classList.toggle('is-spinning', running);
  }
}

async function refreshActivePlugin({ certificatesOnly = false } = {}) {
  if (isCryptoCheckRunning()) return;
  cryptoRefreshRunning = true;
  updatePrimaryActionState();
  try {
    if (
      certificatesOnly
      && state.activeCryptoStack === 'rutoken'
      && state.cryptoProviders.rutoken.client
    ) {
      await withOperationalCryptoBusyOverlay('Читается состояние Рутокена…', () =>
        requestRutokenEnvironmentRefresh(),
      );
    } else {
      await initActiveCryptoStack({ force: true });
    }
  } catch (error) {
    showError('Не удалось проверить плагин', error.message);
  } finally {
    cryptoRefreshRunning = false;
    updatePrimaryActionState();
  }
}

// Pressing a plugin checks it; it is selected once the check finds every
// component ready. Pressing the plugin in focus that is not ready checks it
// again (a token inserted, an extension enabled).
async function switchCryptoStack(mode) {
  if (!CRYPTO_STACK_LABELS[mode]) return;
  if (mode === state.activeCryptoStack) {
    syncCryptoStackControls();
    if (!state.pluginReady && !getActiveProviderState().initializing) {
      await initActiveCryptoStack({ force: true });
    }
    return;
  }
  if (state.activeCryptoStack === 'cryptopro') {
    stopCryptoProInitialization();
  }
  state.activeCryptoStack = mode;
  state.selectedCertificate = null;
  syncCryptoStackControls();
  syncActiveProviderState();
  schedulePreview();
  await initActiveCryptoStack({ force: true });
}

async function boot() {
  state.activeCryptoStack = getSavedCryptoStack();
  syncCryptoStackControls();
  dropLegacyStampSettings();
  cryptoEnvironments.rutoken.bindRefreshEvents(() => {
    requestRutokenEnvironmentRefresh();
  });

  await Promise.all([fetchStampConfig(), fetchAvailableFonts()]);
  migrateLegacyStampFontReferences();
  previewUi.showEmpty();
  updatePrimaryActionState();
  await initActiveCryptoStack({ force: true });
}

// --- Events ----------------------------------------------------------------

const dropZone = byId('dropZone');
const fileInput = byId('pdfUpload');

function openFilePicker() {
  if (!state.uploadingName && !signingWorkflow.active) fileInput.click();
}

fileInput.addEventListener('change', (event) => {
  selectFile(event.target.files?.[0]);
});

dropZone.addEventListener('click', openFilePicker);
dropZone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    openFilePicker();
  }
});
dropZone.addEventListener('dragenter', (event) => {
  event.preventDefault();
  if (!state.uploadingName) setDropZoneState('dragging');
});
dropZone.addEventListener('dragleave', (event) => {
  if (!dropZone.contains(event.relatedTarget) && !state.uploadingName) setDropZoneState('idle');
});

// A PDF dropped anywhere on the page is taken as the document instead of
// the browser opening it in place of the page.
document.addEventListener('dragover', (event) => {
  event.preventDefault();
});
document.addEventListener('drop', (event) => {
  event.preventDefault();
  if (!state.uploadingName) setDropZoneState('idle');
  const file = event.dataTransfer?.files?.[0];
  if (file && !state.uploadingName) selectFile(file);
});

byId('replaceFileButton').addEventListener('click', openFilePicker);

{
  const column = document.querySelector('.settings');
  column.addEventListener('scroll', syncColumnOverflow, { passive: true });
  window.addEventListener('resize', syncColumnOverflow);
  if (typeof window.ResizeObserver === 'function') {
    const observer = new window.ResizeObserver(syncColumnOverflow);
    for (const step of column.querySelectorAll('.step')) observer.observe(step);
  }
  syncColumnOverflow();
}

// Bound once, at load: a second listener would toggle the panel back
// closed on the same click.
document.querySelectorAll('[data-plugin-more]').forEach((toggle) => {
  toggle.addEventListener('click', () => {
    const mode = toggle.dataset.pluginMore;
    pluginDetailsToggled.add(mode);
    setPluginDetailsOpen(mode, toggle.getAttribute('aria-expanded') !== 'true');
  });
});

document.querySelectorAll('input[name="cryptoStack"]').forEach((input) => {
  input.addEventListener('change', async (event) => {
    if (!event.target.checked) {
      return;
    }
    try {
      await switchCryptoStack(event.target.value);
    } catch (error) {
      showError('Не удалось переключить плагин', error.message);
    }
  });
});

for (const id of ['certificateChooseButton', 'selectedCertificateButton']) {
  byId(id).addEventListener('click', () => {
    void chooseCertificate();
  });
}

document.querySelectorAll('input[name="stampColor"]').forEach((input) => {
  input.addEventListener('change', () => setStampColor(input.value));
});

document.querySelectorAll('[data-stamp-position]').forEach((input) => {
  input.addEventListener('change', () => {
    placementController.apply(input.dataset.stampPosition);
    renderStampOccupancy();
    schedulePreview();
  });
});

const stampScaleSelect = byId('stampScale');
stampScaleSelect.replaceChildren(
  ...STAMP_SCALES.map((scale) => new Option(formatStampScale(scale), String(scale))),
);
stampScaleSelect.value = String(state.stampScale);
stampScaleSelect.addEventListener('change', () => setStampScale(stampScaleSelect.value));

byId('signButton').addEventListener('click', async () => {
  if (!canSign()) return;
  cancelPreview();
  try {
    await signingOrchestrator.run();
  } catch (error) {
    if (error?.code !== 'USER_CANCELLED') {
      showError('Не удалось подписать документ', describeCryptoError(error));
    }
  } finally {
    updatePrimaryActionState();
    if (!state.signed) schedulePreview({ immediate: true });
  }
});

byId('resultInfoToggle').addEventListener('click', () => {
  previewUi.toggleDetails();
});
byId('resultInfoButton').addEventListener('click', () => previewUi.openResult({ details: true }));
byId('resultChooseButton').addEventListener('click', () => {
  previewUi.closeResult();
  openFilePicker();
});
byId('resultDownloadButton').addEventListener('click', () => previewUi.download());
byId('resultShareButton').addEventListener('click', () => previewUi.share());
byId('shareResultButton').addEventListener('click', () => previewUi.share());
byId('closeResultButton').addEventListener('click', () => previewUi.closeResult());
byId('resultDialog').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) previewUi.closeResult();
});
byId('closeErrorButton').addEventListener('click', closeError);
byId('errorDialog').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeError();
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!byId('errorDialog').classList.contains('hidden')) closeError();
  else if (!byId('resultDialog').classList.contains('hidden')) previewUi.closeResult();
});

byId('pluginRefreshButton').addEventListener('click', () => {
  void refreshActivePlugin();
});

byId('certificateRefreshButton').addEventListener('click', () => {
  void refreshActivePlugin({ certificatesOnly: true });
});

byId('stampSettingsButton').addEventListener('click', async () => {
  const button = byId('stampSettingsButton');
  button.disabled = true;
  try {
    await fetchAvailableFonts();
    await openStampSettingsDialog();
  } catch (error) {
    if (error?.code !== 'USER_CANCELLED') {
      showError('Настройки штампа', error.message);
    }
  } finally {
    button.disabled = false;
    updatePrimaryActionState();
    schedulePreview({ immediate: true });
  }
});

// The CAdES-BES provider spike (spikes/001-cades-bes-provider-capability/)
// runs from this page only when asked for with ?spike=cades-bes.
const CADES_BES_SPIKE_SCRIPTS = ['./spikes/cades-bes-runner.js', './spikes/cades-bes-panel.js'];

function loadSpikeScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.addEventListener('load', () => resolve(), { once: true });
    script.addEventListener('error', () => reject(new Error(`Не удалось загрузить ${src}.`)), {
      once: true,
    });
    document.head.appendChild(script);
  });
}

async function startCadesBesSpikeOnRequest() {
  if (new URLSearchParams(window.location.search).get('spike') !== 'cades-bes') return;
  for (const src of CADES_BES_SPIKE_SCRIPTS) await loadSpikeScript(src);
  const runner = window.PdfSigningCadesBesSpike.createRunner({
    ensureRutokenLogin,
    getContext: () => ({
      certificate: state.selectedCertificate,
      client: getActiveProviderState()?.client || null,
      mode: state.activeCryptoStack,
    }),
    rutokenAlgorithm: (certificate) => rutokenAdapter.assertSupportedAlgorithm(certificate),
    withBusy: (message, task) => withOperationalCryptoBusyOverlay(message, task),
  });
  // The panel needs room below the two panels, so the page scrolls.
  document.body.classList.add('has-spike');
  state.spike = true;
  updatePrimaryActionState();
  window.PdfSigningCadesBesSpikePanel.mount(document, {
    anchor: document.querySelector('.layout'),
    describeError: describeCryptoError,
    getProviderLabel: () => getCryptoStackLabel(),
    runner,
  });
}

boot().catch((error) => {
  showError('Страница не загрузилась', error.message);
});

startCadesBesSpikeOnRequest().catch((error) => {
  showError('Панель проверки CAdES-BES не загрузилась', error.message);
});
