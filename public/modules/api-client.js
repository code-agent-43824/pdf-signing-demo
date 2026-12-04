(function attachApiClient(root) {
  function createApiClient(fetchImpl = root.fetch.bind(root)) {
    function createError(data, fallbackMessage) {
      const message = data?.message || fallbackMessage;
      // `reason` is the verifier code of a failed CMS or certificate check.
      const error = new Error(data?.reason ? `${message} Код причины: ${data.reason}.` : message);
      error.code = data?.code;
      error.reason = data?.reason;
      error.requestId = data?.requestId;
      return error;
    }

    async function readJson(response) {
      try {
        return await response.json();
      } catch {
        return null;
      }
    }

    async function requestJson(url, options, fallbackMessage) {
      const response = await fetchImpl(url, options);
      const data = await readJson(response);
      if (!response.ok || !data?.ok) throw createError(data, fallbackMessage);
      return data;
    }

    function postJson(payload, signal) {
      return {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      };
    }

    // The preview answers with the PDF itself; an error is still JSON.
    async function requestPdf(url, options, fallbackMessage) {
      const response = await fetchImpl(url, options);
      if (!response.ok) throw createError(await readJson(response), fallbackMessage);
      return response.blob();
    }

    return Object.freeze({
      loadStampConfig: () =>
        requestJson('./api/stamp-config', undefined, 'Не удалось загрузить конфиг штампа.'),
      loadFonts: () =>
        requestJson('./api/fonts', undefined, 'Не удалось загрузить список шрифтов.'),
      uploadDocument: (payload) =>
        requestJson('./api/sign/document', postJson(payload), 'Не удалось загрузить PDF.'),
      preview: (payload, { signal } = {}) =>
        requestPdf(
          './api/sign/preview',
          postJson(payload, signal),
          'Не удалось подготовить превью.',
        ),
      prepare: (payload) =>
        requestJson('./api/sign/prepare', postJson(payload), 'Не удалось подготовить PDF.'),
      complete: (payload) =>
        requestJson('./api/sign/complete', postJson(payload), 'Не удалось встроить подпись в PDF.'),
    });
  }

  root.PdfSigningApi = Object.freeze({ createApiClient });
})(window);
