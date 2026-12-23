(function attachCryptoProAdapter(root) {
  const certificates = root.PdfSigningCertificates;

  async function createObject(plugin, name) {
    if (!plugin) throw new Error('cadesplugin не загружен');
    if (plugin.CreateObjectAsync) return plugin.CreateObjectAsync(name);
    return plugin.CreateObject(name);
  }

  async function getProp(object, asyncGetterName, syncGetterName) {
    if (typeof object[asyncGetterName] === 'function') return object[asyncGetterName]();
    if (syncGetterName in object) return object[syncGetterName];
    throw new Error(`Property ${asyncGetterName}/${syncGetterName} not available`);
  }

  async function setProp(object, asyncSetterName, syncSetterName, value) {
    if (typeof object[asyncSetterName] === 'function') return object[asyncSetterName](value);
    object[syncSetterName] = value;
  }

  function normalizeBase64(value) {
    return String(value || '')
      .replace(/-----BEGIN [^-]+-----/g, '')
      .replace(/-----END [^-]+-----/g, '')
      .replace(/\s+/g, '');
  }

  async function inspectSigningCapability(certificate) {
    const validFromDate = await getProp(certificate, 'ValidFromDate', 'ValidFromDate');
    const validToDate = await getProp(certificate, 'ValidToDate', 'ValidToDate');
    const hasPrivateKey = Boolean(await getProp(certificate, 'HasPrivateKey', 'HasPrivateKey'));
    const keyUsage = await getProp(certificate, 'KeyUsage', 'KeyUsage');
    const usage = {
      present: Boolean(await getProp(keyUsage, 'IsPresent', 'IsPresent')),
      digitalSignature: Boolean(
        await getProp(keyUsage, 'IsDigitalSignatureEnabled', 'IsDigitalSignatureEnabled'),
      ),
      nonRepudiation: Boolean(
        await getProp(keyUsage, 'IsNonRepudiationEnabled', 'IsNonRepudiationEnabled'),
      ),
    };
    return {
      validFromDate,
      validToDate,
      hasPrivateKey,
      keyUsageAllowed: certificates.isSigningKeyUsageAllowed(usage),
    };
  }

  function getSkipReason(capability) {
    if (
      !certificates.isCertificateDateWindowValid(capability.validFromDate, capability.validToDate)
    )
      return 'validity';
    if (!capability.hasPrivateKey) return 'privateKey';
    if (!capability.keyUsageAllowed) return 'keyUsage';
    return null;
  }

  // onSkipped(reason) hears about every store certificate that is not
  // offered: 'unreadable', 'validity', 'privateKey' or 'keyUsage'.
  async function enumerateCertificates(plugin, { onSkipped = () => {} } = {}) {
    const store = await createObject(plugin, 'CAdESCOM.Store');
    await store.Open(
      plugin.CADESCOM_CURRENT_USER_STORE,
      plugin.CAPICOM_MY_STORE,
      plugin.CAPICOM_STORE_OPEN_MAXIMUM_ALLOWED,
    );
    try {
      const collection = await getProp(store, 'Certificates', 'Certificates');
      const count = await getProp(collection, 'Count', 'Count');
      const result = [];
      for (let index = 1; index <= count; index += 1) {
        const certificate = await collection.Item(index);
        const subjectName = await getProp(certificate, 'SubjectName', 'SubjectName');
        const issuerName = await getProp(certificate, 'IssuerName', 'IssuerName');
        const thumbprint = await getProp(certificate, 'Thumbprint', 'Thumbprint');
        const serialNumber = await getProp(certificate, 'SerialNumber', 'SerialNumber');
        let capability;
        try {
          capability = await inspectSigningCapability(certificate);
        } catch (_error) {
          onSkipped('unreadable');
          continue;
        }
        const skipReason = getSkipReason(capability);
        if (skipReason) {
          onSkipped(skipReason);
          continue;
        }
        const publicKey = await certificate.PublicKey();
        const algorithm = await publicKey.Algorithm;
        const friendlyName = await getProp(algorithm, 'FriendlyName', 'FriendlyName');
        result.push({
          label: certificates.getCertificateCommonName(subjectName),
          commonName: certificates.getCertificateCommonName(subjectName),
          subjectName,
          issuerName,
          issuerLabel: certificates.getCertificateIssuerLabel(issuerName),
          thumbprint,
          serialNumber,
          validFromDate: capability.validFromDate,
          validToDate: capability.validToDate,
          hasPrivateKey: true,
          keyUsageAllowed: true,
          algorithm: friendlyName,
          certificate,
        });
      }
      return result;
    } finally {
      await store.Close();
    }
  }

  async function getCspVersion(plugin) {
    const about = await createObject(plugin, 'CAdESCOM.About');
    const version = await getProp(about, 'CSPVersion', 'CSPVersion');
    if (!version) return '';
    // The async API returns a Promise from every method, toString() included.
    return String((await version.toString?.()) || version);
  }

  function detectHashAlgorithmConstant(certificate, plugin) {
    const name = `${certificate.algorithm} ${certificate.label}`.toLowerCase();
    if (name.includes('2012') && name.includes('512'))
      return plugin.CADESCOM_HASH_ALGORITHM_CP_GOST_3411_2012_512;
    if (name.includes('2012') && name.includes('256'))
      return plugin.CADESCOM_HASH_ALGORITHM_CP_GOST_3411_2012_256;
    return plugin.CADESCOM_HASH_ALGORITHM_CP_GOST_3411;
  }

  async function sign(plugin, certificate, contentToSignBase64) {
    const hashedData = await createObject(plugin, 'CAdESCOM.HashedData');
    await setProp(
      hashedData,
      'propset_Algorithm',
      'Algorithm',
      detectHashAlgorithmConstant(certificate, plugin),
    );
    await setProp(
      hashedData,
      'propset_DataEncoding',
      'DataEncoding',
      plugin.CADESCOM_BASE64_TO_BINARY,
    );
    await hashedData.Hash(contentToSignBase64);
    const signer = await createObject(plugin, 'CAdESCOM.CPSigner');
    await setProp(signer, 'propset_Certificate', 'Certificate', certificate.certificate);
    const signedData = await createObject(plugin, 'CAdESCOM.CadesSignedData');
    let cmsSignature;
    try {
      cmsSignature = await signedData.SignHash(hashedData, signer, plugin.CADESCOM_CADES_BES);
    } catch (error) {
      if (!isUserCancelledError(plugin, error)) throw error;
      throw Object.assign(new Error('Подписание отменено пользователем.'), {
        code: 'USER_CANCELLED',
      });
    }
    return normalizeBase64(cmsSignature);
  }

  async function exportCertificate(plugin, certificate) {
    if (certificate.certificateBase64) return normalizeBase64(certificate.certificateBase64);
    if (!certificate.certificate)
      throw new Error('Выбранный сертификат нельзя экспортировать для серверной проверки.');
    const exported = await certificate.certificate.Export(plugin.CADESCOM_ENCODE_BASE64);
    const normalized = normalizeBase64(exported);
    if (!normalized) throw new Error('Не удалось экспортировать выбранный сертификат.');
    return normalized;
  }

  function getErrorMessage(plugin, error) {
    return plugin?.getLastError ? plugin.getLastError(error) : error?.message;
  }

  // The CSP itself asks for the container password. Cancelling that window
  // fails the signature with SCARD_W_CANCELLED_BY_USER; the text around the
  // code depends on the system language.
  function isUserCancelledError(plugin, error) {
    return /0x8010006E/i.test(String(getErrorMessage(plugin, error)));
  }

  // Settles like the promise unless the signal aborts first. An aborted wait
  // rejects with the abort reason; whatever the promise does later is ignored.
  function untilAborted(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason);
      if (signal.aborted) {
        stop();
        return;
      }
      signal.addEventListener('abort', stop, { once: true });
      Promise.resolve(promise)
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', stop));
    });
  }

  const EXTENSION_MISSING_MESSAGE =
    'Не найдено расширение CryptoPro для браузера: установите или включите его.';

  function createEnvironment({ loadScript, setDiagnostic }) {
    const diagnostic = (key, state, text) => setDiagnostic(key, state, text);

    // Loading cadesplugin_api.js proves nothing about the extension. The
    // loader calls this hook once the extension's own nmcades_plugin_api.js
    // has loaded (chrome-extension:// or moz-extension://), before it asks the
    // plugin; without the extension the plugin is never reached
    // (docs/JOURNAL.md, 2026-12-04).
    let extensionLoaded = false;
    root.cadesplugin_extension_loaded_callback = () => {
      extensionLoaded = true;
      diagnostic('extension', 'ready', 'доступно');
    };

    // cadesplugin_api.js starts a load timer that cannot be cancelled. When it
    // fires before the plugin answers, Firefox gets a modal "install the
    // extension" overlay unless this flag is set at that moment, so the flag
    // follows whether CryptoPro is still being waited for.
    function allowExtensionInstallPrompt(allowed) {
      root.cadesplugin_skip_extension_install = !allowed;
    }

    function describeError(error) {
      return getErrorMessage(root.cadesplugin, error);
    }

    function isOperational(provider) {
      return (
        Boolean(provider?.client)
        && provider.diagnostics?.plugin?.state === 'ready'
        && provider.diagnostics?.csp?.state === 'ready'
      );
    }

    // Aborting `signal` stops the wait for the plugin, skips the CSP and
    // certificate queries and suppresses the vendor overlay; the aborted call
    // rejects with the abort reason and leaves the diagnostics as they are.
    async function initialize({ signal } = {}) {
      if (signal?.aborted) throw signal.reason;
      allowExtensionInstallPrompt(true);
      signal?.addEventListener('abort', () => allowExtensionInstallPrompt(false), { once: true });
      diagnostic('extension', 'pending', 'Проверка…');
      diagnostic('plugin', 'pending', 'Проверка…');
      diagnostic('csp', 'pending', 'Проверка…');
      let pluginReady = false;
      try {
        await untilAborted(loadScript(), signal);
        const plugin = root.cadesplugin;
        if (!plugin) throw new Error('Скрипт cadesplugin_api.js не загрузился');
        // A repeated initialization finds the loader settled: the hook ran before.
        if (extensionLoaded) diagnostic('extension', 'ready', 'доступно');

        try {
          await untilAborted(plugin, signal);
        } catch (error) {
          if (signal?.aborted || extensionLoaded) throw error;
          const missing = new Error(EXTENSION_MISSING_MESSAGE, { cause: error });
          missing.extensionMissing = true;
          throw missing;
        }
        pluginReady = true;
        // Only the NPAPI loader of old browsers reaches the plugin without it.
        if (!extensionLoaded) diagnostic('extension', 'ready', 'не требуется');
        diagnostic('plugin', 'ready', 'доступно');

        let cspText = 'доступно';
        try {
          const cspVersion = await untilAborted(getCspVersion(plugin), signal);
          if (cspVersion) cspText = cspVersion;
        } catch (error) {
          if (signal?.aborted) throw error;
          // Версия необязательна: доступность CSP подтверждается чтением сертификатов.
        }
        diagnostic('csp', 'ready', cspText);

        const skipped = certificates.createSkippedCounter();
        return {
          ready: true,
          client: plugin,
          certificates: await untilAborted(enumerateCertificates(plugin, skipped), signal),
          skippedCertificates: skipped.counts,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        if (pluginReady) {
          // The plugin answered; reading the certificate store through CSP failed.
          diagnostic('csp', 'error', 'недоступен');
        } else if (error?.extensionMissing) {
          diagnostic('extension', 'error', 'не найдено');
          // The plugin and CSP are reached only through the extension.
          diagnostic('plugin', 'pending', 'не проверен');
          diagnostic('csp', 'pending', 'не проверен');
        } else {
          if (!extensionLoaded) diagnostic('extension', 'pending', 'не проверено');
          diagnostic('plugin', 'error', 'недоступен');
          diagnostic('csp', 'pending', 'не проверен');
        }
        throw error;
      }
    }

    return Object.freeze({ describeError, initialize, isOperational });
  }

  root.PdfSigningCryptoPro = Object.freeze({
    createEnvironment,
    enumerateCertificates,
    exportCertificate,
    getCspVersion,
    getErrorMessage,
    sign,
  });
})(window);
