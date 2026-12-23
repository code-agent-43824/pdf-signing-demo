(function attachPreviewUi(root) {
  function getSignatureCountLabel(count) {
    const absolute = Math.abs(Number(count) || 0) % 100;
    const lastDigit = absolute % 10;
    if (absolute > 10 && absolute < 20) return 'подписей';
    if (lastDigit === 1) return 'подпись';
    if (lastDigit >= 2 && lastDigit <= 4) return 'подписи';
    return 'подписей';
  }

  function validateVerification(verification) {
    const trustChecks = verification?.trust?.checks;
    const trustChecksAreExplicitlyUnknown =
      trustChecks
      && ['chain', 'validity', 'revocation', 'keyUsage'].every(
        (name) => trustChecks[name] === 'not_checked',
      );
    if (
      verification?.schemaVersion !== 1
      || verification?.integrity?.status !== 'valid'
      || verification.integrity.code !== 'CMS_INTEGRITY_VALID'
      || verification.integrity.signerCertificateMatched !== true
      || !Number.isInteger(verification.integrity.signaturesVerified)
      || verification.integrity.signaturesVerified <= 0
      || verification?.trust?.status !== 'not_checked'
      || verification.trust.code !== 'CERTIFICATE_TRUST_NOT_CHECKED'
      || !trustChecksAreExplicitlyUnknown
      || verification?.qualified?.status !== 'not_checked'
      || verification.qualified.code !== 'QUALIFIED_STATUS_NOT_CHECKED'
    ) {
      throw new Error('Сервер не вернул полный и однозначный результат проверки подписи.');
    }
    return verification.integrity.signaturesVerified;
  }

  function validateResult(completeData, now = Date.now()) {
    const resultExpiresAt = new Date(completeData.resultExpiresAt);
    if (
      !/^\.\/api\/results\/[A-Za-z0-9_-]{43}$/.test(completeData.signedPdfUrl)
      || !/^\.\/api\/results\/[A-Za-z0-9_-]{43}$/.test(completeData.downloadUrl)
      || Number.isNaN(resultExpiresAt.getTime())
      || resultExpiresAt.getTime() <= now
    ) {
      throw new Error('Сервер вернул некорректную ссылку на результат.');
    }
    return resultExpiresAt;
  }

  function formatClock(date) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  // The viewer, the signed result and the result popup. A result is a
  // capability URL valid until `resultExpiresAt`; once it expires every link
  // to it disappears.
  function createPreviewUi(
    document,
    {
      onExpired = () => {},
      onDownloadError = () => {},
      onShareError = () => {},
      modals = { close() {}, open() {} },
      now = Date.now,
      schedule = root.setTimeout.bind(root),
      cancelSchedule = root.clearTimeout.bind(root),
      fetchResult = root.fetch.bind(root),
      // A touch screen (no hover, as for «Заменить») gets no automatic
      // download: its result window offers «Поделиться» instead.
      isTouch = () => Boolean(root.matchMedia?.('(hover: none)').matches),
    } = {},
  ) {
    let currentResult = null;
    let expiryTimer = null;
    const byId = (id) => document.getElementById(id);

    function clearExpiryTimer() {
      if (expiryTimer !== null) cancelSchedule(expiryTimer);
      expiryTimer = null;
    }

    function setMode(mode = 'empty') {
      byId('dropZone').classList.toggle('hidden', mode !== 'empty');
      byId('documentPreview').classList.toggle('hidden', mode === 'empty');
      byId('sourcePdf').classList.toggle('hidden', mode !== 'source');
      byId('signedPdf').classList.toggle('hidden', mode !== 'signed');
      byId('signedState').classList.toggle('hidden', mode !== 'signed-empty');
      byId('resultActions').classList.toggle('hidden', mode !== 'signed');
      byId('previewTitle').textContent =
        mode === 'signed'
          ? 'Подписанный документ'
          : mode === 'signed-empty'
            ? 'Результат недоступен'
            : 'Предпросмотр документа';
    }

    // On a computer the file is already downloading when «Готово!» opens.
    // On a touch screen the window holds the way to the file: «Поделиться»,
    // or «Скачать документ» where the browser cannot share a file.
    function setShareAvailable(available) {
      const touch = Boolean(currentResult?.touch);
      byId('shareResultButton').classList.toggle('hidden', !available);
      byId('resultShareButton').classList.toggle('hidden', !(touch && available));
      byId('resultDownloadButton').classList.toggle('hidden', !(touch && !available));
    }

    function closeResult() {
      byId('resultDialog').classList.add('hidden');
      modals.close(byId('resultDialog'));
    }

    function openResult({ details = false } = {}) {
      if (!currentResult) return;
      setDetailsExpanded(details);
      byId('resultDialog').classList.remove('hidden');
      modals.open(byId('resultDialog'), closeResult);
      byId('resultChooseButton').focus?.();
    }

    function expireResult() {
      if (!currentResult) return;
      currentResult = null;
      clearExpiryTimer();
      closeResult();
      byId('signedPdf').removeAttribute('src');
      const downloadLink = byId('downloadLink');
      downloadLink.classList.add('hidden');
      downloadLink.removeAttribute('href');
      setShareAvailable(false);
      byId('signedState').textContent =
        'Срок хранения подписанного файла истёк. Подпишите документ заново.';
      setMode('signed-empty');
      onExpired();
    }

    function checkExpiry() {
      if (currentResult && now() >= currentResult.expiresAt.getTime()) expireResult();
    }

    root.addEventListener?.('focus', checkExpiry);
    root.addEventListener?.('pageshow', checkExpiry);
    document.addEventListener?.('visibilitychange', () => {
      if (!document.hidden) checkExpiry();
    });

    async function download() {
      checkExpiry();
      if (!currentResult) return;
      const result = currentResult;
      try {
        const response = await fetchResult(result.downloadUrl, { cache: 'no-store' });
        if (currentResult !== result) return;
        if (response.status === 404 || response.status === 410) {
          expireResult();
          return;
        }
        if (!response.ok) throw new Error('Не удалось скачать подписанный файл.');
        const blobUrl = root.URL.createObjectURL(await response.blob());
        if (currentResult !== result) {
          root.URL.revokeObjectURL(blobUrl);
          return;
        }
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = result.downloadName;
        link.click();
        schedule(() => root.URL.revokeObjectURL(blobUrl), 60_000);
      } catch {
        onDownloadError();
      }
    }

    // The system share sheet needs the file at the moment of the click, so
    // the signed PDF is fetched once in advance where the browser can share
    // files at all; elsewhere only «Скачать» is offered.
    async function prefetchForSharing(result) {
      const navigator = root.navigator;
      if (typeof navigator?.canShare !== 'function' || typeof root.File !== 'function') return;
      try {
        const response = await fetchResult(result.downloadUrl, { cache: 'no-store' });
        if (!response.ok || currentResult !== result) return;
        const file = new root.File([await response.blob()], result.downloadName, {
          type: 'application/pdf',
        });
        if (currentResult !== result || !navigator.canShare({ files: [file] })) return;
        result.file = file;
        setShareAvailable(true);
      } catch {
        // Sharing is optional; «Скачать» stays available.
      }
    }

    async function share() {
      checkExpiry();
      const file = currentResult?.file;
      if (!file) return;
      try {
        await root.navigator.share({ files: [file], title: file.name });
      } catch (error) {
        if (error?.name !== 'AbortError') onShareError(error);
      }
    }

    byId('downloadLink').addEventListener('click', (event) => {
      event.preventDefault();
      return download();
    });

    function setDetailsExpanded(expanded) {
      const toggle = byId('resultInfoToggle');
      toggle.setAttribute('aria-expanded', String(expanded));
      byId('verificationDetails').classList.toggle('hidden', !expanded);
    }

    function renderVerification(verification, expiresAt) {
      const signatureCount = validateVerification(verification);
      byId('integrityStatusBadge').textContent = 'Подтверждена';
      byId('integrityStatusText').textContent =
        `Криптографически проверено ${signatureCount} ${getSignatureCountLabel(signatureCount)} в PDF; `
        + 'сертификат подписанта совпадает с выбранным.';
      byId('trustStatusBadge').textContent = 'Не проверено';
      byId('trustStatusText').textContent =
        'Цепочка доверия, срок, отзыв и назначение ключа не проверялись.';
      byId('qualifiedStatusBadge').textContent = 'Не подтверждён';
      byId('qualifiedStatusText').textContent =
        'Проверка по политике квалифицированной электронной подписи не выполнялась.';
      byId('resultExpiryText').textContent =
        'Подписанный файл можно просматривать и скачивать несколько раз '
        + `до ${formatClock(expiresAt)} (15 минут), затем он удаляется с сервера.`;
      setDetailsExpanded(false);
    }

    function showEmpty() {
      setMode('empty');
      byId('sourcePdf').removeAttribute('src');
    }

    function showSource(url) {
      if (byId('sourcePdf').src !== url) byId('sourcePdf').src = url;
      setMode('source');
    }

    function resetSigned(hasSource) {
      currentResult = null;
      clearExpiryTimer();
      closeResult();
      byId('signedPdf').removeAttribute('src');
      const downloadLink = byId('downloadLink');
      downloadLink.classList.add('hidden');
      downloadLink.removeAttribute('href');
      setShareAvailable(false);
      setDetailsExpanded(false);
      setMode(hasSource ? 'source' : 'empty');
    }

    function showSigned(completeData, nowValue = now()) {
      const resultExpiresAt = validateResult(completeData, nowValue);
      renderVerification(completeData.verification, resultExpiresAt);
      clearExpiryTimer();
      currentResult = {
        downloadUrl: completeData.downloadUrl,
        downloadName: completeData.downloadName || 'document-signed.pdf',
        expiresAt: resultExpiresAt,
        file: null,
        touch: isTouch(),
      };
      setShareAvailable(false);
      byId('signedPdf').src = completeData.signedPdfUrl;
      setMode('signed');
      const downloadLink = byId('downloadLink');
      downloadLink.href = completeData.downloadUrl;
      downloadLink.download = currentResult.downloadName;
      downloadLink.classList.remove('hidden');
      expiryTimer = schedule(checkExpiry, Math.max(0, resultExpiresAt.getTime() - nowValue));
      if (!currentResult.touch) void download();
      openResult();
      void prefetchForSharing(currentResult);
      return resultExpiresAt;
    }

    function toggleDetails() {
      const toggle = byId('resultInfoToggle');
      setDetailsExpanded(toggle.getAttribute('aria-expanded') !== 'true');
    }

    return Object.freeze({
      closeResult,
      download,
      openResult,
      resetSigned,
      share,
      showEmpty,
      showSigned,
      showSource,
      toggleDetails,
    });
  }

  root.PdfSigningPreview = Object.freeze({
    createPreviewUi,
    getSignatureCountLabel,
    validateResult,
    validateVerification,
  });
})(window);
