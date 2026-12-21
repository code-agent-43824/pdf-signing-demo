(function attachRutokenAdapter(root) {
  const certificates = root.PdfSigningCertificates;
  const TOKEN_MISSING_TEXT = 'вставьте токен для продолжения работы';

  function normalizeBase64(value) {
    return String(value || '')
      .replace(/-----BEGIN [^-]+-----/g, '')
      .replace(/-----END [^-]+-----/g, '')
      .replace(/\s+/g, '');
  }

  // The plugin parses no fingerprint, and `certId` is the token's object ID,
  // not one. SHA-1 of the DER is what CryptoPro reports as `Thumbprint`, so
  // the confirmation shows the same kind of value for both plugins. Without
  // WebCrypto (an insecure context) there is no fingerprint rather than a
  // wrong one.
  async function computeThumbprint(certificateBase64) {
    const subtle = root.crypto?.subtle;
    if (!subtle || typeof root.atob !== 'function') return null;
    try {
      const bytes = Uint8Array.from(root.atob(certificateBase64), (char) => char.charCodeAt(0));
      const digest = new Uint8Array(await subtle.digest('SHA-1', bytes));
      return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase();
    } catch (_error) {
      return null;
    }
  }

  function normalizeDn(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(normalizeDn).filter(Boolean).join(', ');
    if (typeof value === 'object') {
      const preferred = value.commonName || value.CN || value.title || value.name;
      if (preferred) return String(preferred);
      if ('rdn' in value && 'value' in value) return `${value.rdn}=${value.value}`;
      return Object.entries(value)
        .filter(([, item]) => item !== undefined && item !== null && item !== '')
        .map(([key, item]) => {
          if (Array.isArray(item)) return item.map(normalizeDn).filter(Boolean).join(', ');
          if (item && typeof item === 'object' && 'rdn' in item && 'value' in item)
            return `${item.rdn}=${item.value}`;
          return `${key}=${normalizeDn(item)}`;
        })
        .filter(Boolean)
        .join(', ');
    }
    return String(value);
  }

  function getDnField(value, fieldNames = []) {
    const wanted = new Set(fieldNames.map((field) => String(field).toLowerCase()));
    if (!value || typeof value === 'string') return '';
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = getDnField(item, fieldNames);
        if (found) return found;
      }
      return '';
    }
    for (const [key, item] of Object.entries(value)) {
      if (
        wanted.has(String(key).toLowerCase())
        && item !== undefined
        && item !== null
        && item !== ''
      )
        return String(item);
    }
    if ('rdn' in value && 'value' in value && wanted.has(String(value.rdn).toLowerCase()))
      return String(value.value);
    for (const item of Object.values(value)) {
      const found = getDnField(item, fieldNames);
      if (found) return found;
    }
    return '';
  }

  function getCommonName(value) {
    return getDnField(value, ['commonName', 'CN']) || normalizeDn(value);
  }

  function parseDate(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value * 1000);
    if (typeof value === 'string' && value.trim()) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return null;
  }

  function readDer(bytes, offset, limit) {
    if (offset + 2 > limit) throw new Error('Некорректный DER сертификата.');
    const tag = bytes[offset];
    let length = bytes[offset + 1];
    let start = offset + 2;
    if (length & 0x80) {
      const count = length & 0x7f;
      if (!count || count > 4 || start + count > limit)
        throw new Error('Некорректный DER сертификата.');
      length = 0;
      for (let index = 0; index < count; index += 1) length = length * 256 + bytes[start + index];
      start += count;
    }
    const end = start + length;
    if (end > limit) throw new Error('Некорректный DER сертификата.');
    return { tag, start, end };
  }

  function expectDer(bytes, offset, limit, tag) {
    const item = readDer(bytes, offset, limit);
    if (item.tag !== tag) throw new Error('Некорректный DER сертификата.');
    return item;
  }

  function assertSupportedAlgorithm(certificate) {
    let bytes;
    try {
      bytes = Uint8Array.from(
        root.atob(normalizeBase64(certificate.certificateBase64)),
        (character) => character.charCodeAt(0),
      );
    } catch {
      throw new Error('Не удалось прочитать DER сертификата Рутокен.');
    }
    const outer = expectDer(bytes, 0, bytes.length, 0x30);
    if (outer.end !== bytes.length) throw new Error('Некорректный DER сертификата.');
    const tbs = expectDer(bytes, outer.start, outer.end, 0x30);
    let offset = tbs.start;
    if (bytes[offset] === 0xa0) offset = readDer(bytes, offset, tbs.end).end;
    for (let index = 0; index < 5; index += 1) offset = readDer(bytes, offset, tbs.end).end;
    const spki = expectDer(bytes, offset, tbs.end, 0x30);
    const algorithm = expectDer(bytes, spki.start, spki.end, 0x30);
    const oid = expectDer(bytes, algorithm.start, algorithm.end, 0x06);
    const value = Array.from(bytes.subarray(oid.start, oid.end), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    if (value === '2a864886f70d010101') return 'rsa';
    if (value === '2a85030701010101') return 'gost2012-256';
    if (value === '2a85030701010102') return 'gost2012-512';
    throw new Error('Алгоритм открытого ключа сертификата не поддерживается.');
  }

  function getErrorMessage(error, plugin) {
    if (!error) return 'Неизвестная ошибка.';
    if (typeof error === 'string') return error;
    if (error.message && Number.isNaN(Number(error.message))) return error.message;
    if (plugin?.errorCodes && error?.message) {
      const code = Number(error.message);
      const matched = Object.entries(plugin.errorCodes).find(([, value]) => Number(value) === code);
      if (matched) return `${matched[0]} (${error.message})`;
    }
    return error.message || String(error);
  }

  function getErrorCode(error) {
    const message = typeof error === 'string' ? error : String(error?.message || error || '');
    const prefix = message.match(/^\s*(-?\d+)/);
    if (prefix) return Number(prefix[1]);
    const numericOnly = Number(message);
    return Number.isFinite(numericOnly) ? numericOnly : null;
  }

  function isAlreadyLoggedInError(error, plugin) {
    const message = getErrorMessage(error, plugin);
    const rawMessage = typeof error === 'string' ? error : String(error?.message || error || '');
    const code = getErrorCode(error);
    const expected = Number(plugin?.errorCodes?.ALREADY_LOGGED_IN ?? 93);
    return (
      message.includes('ALREADY_LOGGED_IN')
      || rawMessage.includes('ALREADY_LOGGED_IN')
      || /login has already been performed/i.test(message)
      || /login has already been performed/i.test(rawMessage)
      || (Number.isFinite(code) && Number.isFinite(expected) && code === expected)
    );
  }

  // A wrong PIN is told apart by the plugin's own constant
  // (`errorCodes.PIN_INCORRECT` in the Rutoken Plugin API reference).
  function isIncorrectPinError(error, plugin) {
    const code = getErrorCode(error);
    const expected = Number(plugin?.errorCodes?.PIN_INCORRECT);
    return Number.isFinite(code) && Number.isFinite(expected) && code === expected;
  }

  // USER certificates first, then those stored without a category (owner
  // decision 2026-10-03, docs/JOURNAL.md); the key of either is checked after
  // PIN, before signing. onSkipped(reason) hears about every listed
  // certificate that is not offered: 'unreadable' (no validity dates),
  // 'validity' or 'keyUsage'.
  async function enumerateCertificates(plugin, { onSkipped = () => {} } = {}) {
    const deviceIds = await plugin.enumerateDevices({ mode: plugin.ENUMERATE_DEVICES_LIST });
    const result = [];
    for (const deviceId of deviceIds || []) {
      let tokenLabel = `Устройство ${deviceId}`;
      try {
        tokenLabel = await plugin.getDeviceInfo(deviceId, plugin.TOKEN_INFO_LABEL);
      } catch (_error) {
        /* optional label */
      }
      const categories = [
        [plugin.CERT_CATEGORY_USER, 'user'],
        [plugin.CERT_CATEGORY_UNSPEC, 'unspec'],
      ].filter(([value]) => value !== undefined);
      const seenCertIds = new Set();
      for (const [category, categoryName] of categories) {
        // The uncategorized pass is best-effort: a plugin error there must not
        // hide the USER certificates.
        const optional = categoryName !== 'user';
        let certIds = [];
        try {
          certIds = await plugin.enumerateCertificates(deviceId, category);
        } catch (error) {
          if (!optional) throw error;
        }
        for (const certId of certIds || []) {
          if (seenCertIds.has(certId)) continue;
          seenCertIds.add(certId);
          let pem;
          let parsed;
          try {
            pem = await plugin.getCertificate(deviceId, certId);
            parsed = await plugin.parseCertificateFromString(pem);
          } catch (error) {
            if (!optional) throw error;
            onSkipped('unreadable');
            continue;
          }
          const validFromDate = parseDate(
            parsed?.notBefore || parsed?.validFrom || parsed?.validNotBefore,
          );
          const validToDate = parseDate(
            parsed?.notAfter || parsed?.validTo || parsed?.validNotAfter,
          );
          if (!validFromDate || !validToDate) {
            onSkipped('unreadable');
            continue;
          }
          if (
            !certificates.isCertificateDateWindowValid(
              validFromDate.toISOString(),
              validToDate.toISOString(),
            )
          ) {
            onSkipped('validity');
            continue;
          }
          // Rutoken Plugin reports key usage as extensions.keyUsage, an array
          // of names such as 'digitalSignature'; no extension means no limit.
          const keyUsageSource = parsed?.extensions?.keyUsage;
          const normalizedKeyUsages = certificates
            .collectKeyUsageTokens(keyUsageSource)
            .map((usage) =>
              String(usage)
                .toLowerCase()
                .replace(/[^a-zа-я0-9]/g, ''),
            );
          const keyUsageAllowed =
            keyUsageSource === undefined
            || keyUsageSource === null
            || normalizedKeyUsages.some(
              (usage) =>
                usage.includes('digitalsignature')
                || usage.includes('nonrepudiation')
                || usage.includes('contentcommitment')
                || usage.includes('цифроваяподпись'),
            );
          if (!keyUsageAllowed) {
            onSkipped('keyUsage');
            continue;
          }
          const subjectNameRaw = normalizeDn(parsed?.subject) || certId;
          const issuerNameRaw = normalizeDn(parsed?.issuer);
          const commonName = getCommonName(parsed?.subject) || subjectNameRaw;
          const issuerCommonName = getCommonName(parsed?.issuer) || issuerNameRaw;
          const certificateBase64 = normalizeBase64(pem);
          result.push({
            label: commonName,
            commonName,
            subjectName: commonName,
            issuerName: issuerCommonName,
            subjectNameRaw,
            issuerNameRaw,
            issuerLabel: issuerCommonName,
            thumbprint: await computeThumbprint(certificateBase64),
            serialNumber: parsed?.serialNumber || certId,
            validFromDate: validFromDate.toISOString(),
            validToDate: validToDate.toISOString(),
            hasPrivateKey: null,
            keyUsageAllowed: true,
            algorithm:
              parsed?.publicKeyAlgorithm || parsed?.signatureAlgorithm || 'Rutoken certificate',
            certificateBase64,
            category: categoryName,
            certId,
            deviceId,
            tokenLabel,
          });
        }
      }
    }
    return result;
  }

  async function getDeviceLabels(plugin, deviceIds = []) {
    const labels = [];
    for (const deviceId of deviceIds || []) {
      try {
        const label = await plugin.getDeviceInfo(deviceId, plugin.TOKEN_INFO_LABEL);
        labels.push(label || `Устройство ${deviceId}`);
      } catch (_error) {
        labels.push(`Устройство ${deviceId}`);
      }
    }
    return labels;
  }

  async function sign(plugin, certificate, contentToSignBase64) {
    const algorithm = assertSupportedAlgorithm(certificate);
    const options = { detached: true, addSignTime: true, addEssCert: true };
    if (algorithm === 'rsa') {
      if (plugin.HASH_TYPE_SHA256 === undefined)
        throw new Error('Плагин не поддерживает RSA/SHA-256.');
      options.rsaHashAlgorithm = plugin.HASH_TYPE_SHA256;
    }
    const cmsSignature = await plugin.sign(
      certificate.deviceId,
      certificate.certId,
      contentToSignBase64,
      plugin.DATA_FORMAT_BASE64,
      options,
    );
    return normalizeBase64(cmsSignature);
  }

  // Number(null) is 0, so a missing count must not pass as "no retries left".
  function retryCount(value) {
    return value === null || value === undefined || value === '' ? null : Number(value);
  }

  async function getPinRetriesLeft(plugin, deviceId) {
    try {
      const pinsInfo = await plugin.getDeviceInfo(deviceId, plugin.TOKEN_INFO_PINS_INFO);
      if (Number.isFinite(retryCount(pinsInfo?.retriesLeft))) return Number(pinsInfo.retriesLeft);
    } catch (_error) {
      /* use legacy fallback */
    }
    try {
      const retriesLeft = await plugin.getDeviceInfo(deviceId, plugin.TOKEN_INFO_PIN_RETRIES_LEFT);
      if (Number.isFinite(retryCount(retriesLeft))) return Number(retriesLeft);
    } catch (_error) {
      /* no retry metadata */
    }
    return null;
  }

  async function assertPrivateKeyAvailable(plugin, certificate) {
    if (
      typeof plugin.getKeyByCertificate !== 'function'
      || typeof plugin.enumerateKeys !== 'function'
    ) {
      throw new Error('Плагин не позволяет проверить наличие закрытого ключа.');
    }
    let keyId;
    try {
      keyId = await plugin.getKeyByCertificate(certificate.deviceId, certificate.certId);
    } catch (error) {
      if (
        getErrorCode(error) === Number(plugin.errorCodes?.KEY_NOT_FOUND ?? 20)
        || getErrorMessage(error, plugin).includes('KEY_NOT_FOUND')
      ) {
        throw new Error('Для сертификата не найден закрытый ключ на Рутокене.');
      }
      throw error;
    }
    const keys = await plugin.enumerateKeys(certificate.deviceId, '');
    if (
      !keyId
      || !Array.isArray(keys)
      || !keys.some((candidate) => String(candidate).toLowerCase() === String(keyId).toLowerCase())
    ) {
      throw new Error('Для сертификата не найден закрытый ключ на Рутокене.');
    }
  }

  // Neither rutoken-plugin.min.js nor the extension bounds its answers: an
  // extension or native plugin that never replies would keep initialization
  // at «Проверка…» forever. The bound matches the CryptoPro loader's default
  // load timeout (set_load_timeout in public/vendor/cadesplugin_api.js).
  const RESPONSE_TIMEOUT_MS = 20000;
  const RESPONSE_TIMEOUT_MESSAGES = {
    extension: `Расширение 'Адаптер Рутокен Плагина' не ответило за ${RESPONSE_TIMEOUT_MS / 1000} с.`,
    plugin: `Рутокен Плагин не ответил за ${RESPONSE_TIMEOUT_MS / 1000} с.`,
  };

  // rutoken-plugin.min.js looks for the extension's page object once, when it
  // runs. The Chrome build of the extension (1.1.0.0) declares content.js in
  // its manifest but registers inject.js, which creates that object, from its
  // service worker on every start: a page loaded before the registration has
  // content.js and never gets inject.js (docs/JOURNAL.md, 2026-12-04). Such a
  // page creates the object itself, as inject.js does; its initialize() asks
  // content.js for the extension's webpage.js, which completes the object.
  // content.js answers at once or is not in the page; the page protocol is
  // described in docs/VENDOR_ASSETS.md.
  const EXTENSION_OBJECT_ID = 'C3B7563B-BF85-45B7-88FC-7CFF1BD3C2DB';
  const CHROME_EXTENSION_ID = 'ohedcglhbbfdgaogjhcclacoccbagkjg';
  const EXTENSION_BRIDGE_TIMEOUT_MS = 3000;
  const EXTENSION_MISSING_MESSAGE = "Не найдено расширение 'Адаптер Рутокен Плагина'.";

  function extensionMissingError() {
    const error = new Error(EXTENSION_MISSING_MESSAGE);
    error.extensionMissing = true;
    return error;
  }

  function createEnvironment({
    document,
    loadScript,
    onTokenEvent = () => {},
    setDiagnostic,
    schedule = root.setTimeout.bind(root),
    cancelSchedule = root.clearTimeout.bind(root),
  }) {
    let client = null;
    let monitorAttached = false;
    let monitorTimer = null;
    let extensionMissing = false;
    const diagnostic = (key, state, text) => setDiagnostic(key, state, text);

    // `component` names the diagnostic that turns into «не отвечает».
    // Firefox gives a hidden tab no answers from the extension until the tab
    // is shown, and then the pending call completes (docs/JOURNAL.md,
    // 2026-12-21). A wait that runs out while the page is hidden is no
    // verdict: it starts over once the page is visible again.
    function withResponseTimeout(promise, component) {
      let timer = null;
      let onVisible = null;
      const stopWaitingForVisibility = () => {
        if (!onVisible) return;
        document.removeEventListener('visibilitychange', onVisible);
        onVisible = null;
      };
      const timeout = new Promise((_resolve, reject) => {
        const expire = () => {
          if (document.hidden) {
            onVisible = () => {
              if (document.hidden) return;
              stopWaitingForVisibility();
              timer = schedule(expire, RESPONSE_TIMEOUT_MS);
            };
            document.addEventListener('visibilitychange', onVisible);
            return;
          }
          const error = new Error(RESPONSE_TIMEOUT_MESSAGES[component]);
          error.unresponsiveComponent = component;
          reject(error);
        };
        timer = schedule(expire, RESPONSE_TIMEOUT_MS);
      });
      return Promise.race([promise, timeout]).finally(() => {
        cancelSchedule(timer);
        stopWaitingForVisibility();
      });
    }

    function describeError(error) {
      return error?.providerMessage || getErrorMessage(error, client);
    }

    function isOperational(provider) {
      return (
        Boolean(provider?.client)
        && provider.diagnostics?.extension?.state === 'ready'
        && provider.diagnostics?.plugin?.state === 'ready'
        && provider.diagnostics?.token?.state === 'ready'
      );
    }

    async function refresh() {
      if (!client) {
        diagnostic('plugin', 'error', 'недоступен');
        diagnostic('token', 'error', 'не найден');
        return {
          ready: false,
          client: null,
          certificates: [],
          skippedCertificates: {},
          deviceIds: [],
          tokenLabels: [],
        };
      }

      try {
        const deviceIds = await client.enumerateDevices({ mode: client.ENUMERATE_DEVICES_LIST });
        const skipped = certificates.createSkippedCounter();
        const tokenCertificates = await enumerateCertificates(client, skipped);
        const tokenLabels = Array.from(
          new Set([
            ...(await getDeviceLabels(client, deviceIds)),
            ...tokenCertificates.map((certificate) => certificate.tokenLabel).filter(Boolean),
          ]),
        );
        if (deviceIds?.length) {
          diagnostic('token', 'ready', tokenLabels[0] || `Подключено: ${deviceIds.length}`);
        } else {
          diagnostic('token', 'error', TOKEN_MISSING_TEXT);
        }
        return {
          ready: true,
          client,
          certificates: tokenCertificates,
          skippedCertificates: skipped.counts,
          deviceIds,
          tokenLabels,
        };
      } catch (error) {
        diagnostic('token', 'error', 'ошибка чтения');
        throw error;
      }
    }

    function emitTokenEvent(event) {
      return Promise.resolve(onTokenEvent(event)).catch(() => {
        // UI callback failures must not break the vendor token monitor.
      });
    }

    function attachTokenMonitor(plugin) {
      const monitorSource =
        plugin?.originalObject && typeof plugin.originalObject.tokenMonitor === 'function'
          ? plugin.originalObject
          : plugin;
      if (monitorAttached || typeof monitorSource?.tokenMonitor !== 'function') return;

      monitorSource.tokenMonitor((type, slotId) => {
        if (monitorTimer) cancelSchedule(monitorTimer);
        monitorTimer = null;
        diagnostic(
          'token',
          type === 'connected' ? 'pending' : 'error',
          type === 'connected' ? 'обновление…' : TOKEN_MISSING_TEXT,
        );
        void emitTokenEvent({ phase: 'detected', type, slotId });

        monitorTimer = schedule(
          async () => {
            monitorTimer = null;
            try {
              const snapshot = await refresh();
              let label = `Рутокен ${slotId}`;
              if (type === 'connected') {
                try {
                  label = (await client?.getDeviceInfo(slotId, client.TOKEN_INFO_LABEL)) || label;
                } catch (_error) {
                  // Label is cosmetic; the refreshed snapshot is authoritative.
                }
              }
              await emitTokenEvent({ phase: 'refreshed', type, slotId, label, snapshot });
            } catch (error) {
              await emitTokenEvent({ phase: 'error', type, slotId, error });
            }
          },
          type === 'connected' ? 500 : 150,
        );
      });
      monitorAttached = true;
    }

    function bindRefreshEvents(refreshCallback) {
      root.addEventListener('focus', refreshCallback);
      root.addEventListener('pageshow', refreshCallback);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshCallback();
      });
    }

    function isExtensionMissing() {
      return extensionMissing;
    }

    // Stands in for inject.js when it has not run (see EXTENSION_OBJECT_ID).
    function installExtensionBridge() {
      if (!root.chrome || root[EXTENSION_OBJECT_ID]) return;
      const extension = {};
      extension.initialize = () =>
        new Promise((resolve, reject) => {
          const answered = () => {
            root.removeEventListener('message', onMessage);
            cancelSchedule(timer);
          };
          const onMessage = (event) => {
            const message = event?.data?.rutoken;
            if (
              event.source === root
              && message?.ext === CHROME_EXTENSION_ID
              && message.source === 'content'
            )
              answered();
          };
          const timer = schedule(() => {
            root.removeEventListener('message', onMessage);
            if (root[EXTENSION_OBJECT_ID] === extension) {
              delete root[EXTENSION_OBJECT_ID];
              delete root[CHROME_EXTENSION_ID];
            }
            reject(extensionMissingError());
          }, EXTENSION_BRIDGE_TIMEOUT_MS);
          root.addEventListener('message', onMessage);
          // webpage.js settles initialization through this field.
          extension.initializePromise = {
            resolve(value) {
              answered();
              resolve(value);
            },
            reject(reason) {
              answered();
              reject(reason);
            },
          };
          root.postMessage(
            { rutoken: { ext: CHROME_EXTENSION_ID, source: 'webpage', action: 'initialize' } },
            '*',
          );
        });
      root[EXTENSION_OBJECT_ID] = extension;
      root[CHROME_EXTENSION_ID] = extension;
    }

    async function initialize() {
      diagnostic('extension', 'pending', 'Проверка…');
      diagnostic('plugin', 'pending', 'Проверка…');
      diagnostic('token', 'pending', 'Проверка…');
      try {
        installExtensionBridge();
        // After «no extension» the vendor script has to run again to look for it.
        await loadScript({ reload: extensionMissing });
        extensionMissing = false;
        if (!root.rutoken) throw new Error('Скрипт rutoken-plugin.min.js не загрузился');

        await withResponseTimeout(root.rutoken.ready, 'extension');
        if (root.chrome || typeof root.InstallTrigger !== 'undefined') {
          if (!(await withResponseTimeout(root.rutoken.isExtensionInstalled(), 'extension'))) {
            throw extensionMissingError();
          }
          diagnostic('extension', 'ready', 'доступно');
        } else {
          diagnostic('extension', 'ready', 'не требуется');
        }
        if (!(await withResponseTimeout(root.rutoken.isPluginInstalled(), 'plugin'))) {
          throw new Error('Рутокен Плагин не установлен.');
        }

        const plugin = await withResponseTimeout(root.rutoken.loadPlugin(), 'plugin');
        if (!plugin?.valid) throw new Error('Не удалось загрузить Рутокен Плагин.');
        client = plugin;
        diagnostic('plugin', 'ready', 'доступно');
        attachTokenMonitor(plugin);
        return refresh();
      } catch (error) {
        const providerMessage = describeError(error);
        if (error && typeof error === 'object') error.providerMessage = providerMessage;
        client = null;
        if (monitorTimer) cancelSchedule(monitorTimer);
        monitorTimer = null;
        diagnostic('plugin', 'error', 'недоступен');
        diagnostic('token', 'error', 'не найден');
        if (error?.extensionMissing) extensionMissing = true;
        if (!root.rutoken || error?.extensionMissing)
          diagnostic('extension', 'error', 'не найдено');
        if (error?.unresponsiveComponent)
          diagnostic(error.unresponsiveComponent, 'error', 'не отвечает');
        throw error;
      }
    }

    return Object.freeze({
      bindRefreshEvents,
      describeError,
      initialize,
      isExtensionMissing,
      isOperational,
      refresh,
    });
  }

  root.PdfSigningRutoken = Object.freeze({
    assertSupportedAlgorithm,
    assertPrivateKeyAvailable,
    createEnvironment,
    enumerateCertificates,
    getDeviceLabels,
    getErrorMessage,
    getPinRetriesLeft,
    isAlreadyLoggedInError,
    isIncorrectPinError,
    sign,
  });
})(window);
