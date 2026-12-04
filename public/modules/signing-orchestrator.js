(function attachSigningOrchestrator(root) {
  function createSigningOrchestrator({
    apiClient,
    confirm,
    ensureRutokenLogin,
    exportCertificate,
    getContext,
    localTime,
    refreshRutoken,
    sha256,
    showResult,
    signCryptoPro,
    signRutoken,
    status,
    updateAction,
    workflow,
  }) {
    async function run() {
      workflow.transition('start');
      try {
        let context = getContext();
        if (context.mode === 'rutoken') await refreshRutoken();
        context = getContext();
        if (!context.pluginReady) throw new Error(`${context.providerLabel} plugin не готов.`);
        if (!context.documentId) throw new Error('Сначала загрузите PDF-документ для подписи.');
        if (!context.certificate) throw new Error('Сначала выберите сертификат для подписи.');

        const documentDigest = await sha256();
        await confirm({
          documentName: context.pdfName || 'Документ.pdf',
          documentDigest,
          certificate: context.certificate,
        });
        const certificateBase64 = await exportCertificate(context.certificate);
        workflow.transition('confirmed');

        let prepared;
        let cmsSignatureBase64;
        try {
          // The PIN comes before the stamp is prepared, so the time printed
          // on it is the moment of signing, not of the PIN prompt.
          if (context.mode === 'rutoken') await ensureRutokenLogin(context.certificate.deviceId);

          status('prepare');
          prepared = await apiClient.prepare({
            documentId: context.documentId,
            localTime: localTime(),
            stampConfig: context.stampConfig,
            ...(context.stampPosition ? { requestedStampPosition: context.stampPosition } : {}),
            signer: { certificateBase64 },
          });
          workflow.transition('prepared');

          status('sign');
          cmsSignatureBase64 =
            context.mode === 'rutoken'
              ? await signRutoken(context.certificate, prepared.contentToSignBase64)
              : await signCryptoPro(context.certificate, prepared.contentToSignBase64);
        } finally {
          if (context.mode === 'rutoken') await context.logoutRutoken(context.certificate.deviceId);
        }
        workflow.transition('signed');

        status('complete');
        const completed = await apiClient.complete({
          sessionId: prepared.sessionId,
          cmsSignatureBase64,
        });
        showResult(completed);
        workflow.transition('completed');
        return completed;
      } catch (error) {
        if (workflow.can('failed')) workflow.transition('failed');
        throw error;
      } finally {
        status(null);
        updateAction();
      }
    }

    return Object.freeze({ run });
  }

  root.PdfSigningOrchestrator = Object.freeze({ createSigningOrchestrator });
})(window);
