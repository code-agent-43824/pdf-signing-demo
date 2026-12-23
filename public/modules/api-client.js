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

    function createNetworkError() {
      return createError({
        code: 'NETWORK_ERROR',
        message: 'Нет связи с сервером. Проверьте подключение к интернету и повторите.',
      });
    }

    async function request(url, options) {
      try {
        return await fetchImpl(url, options);
      } catch (error) {
        // The browser's own text is English and names no reason.
        throw error?.name === 'AbortError' ? error : createNetworkError();
      }
    }

    async function readJson(response) {
      try {
        return await response.json();
      } catch {
        return null;
      }
    }

    async function requestJson(url, options, fallbackMessage) {
      const response = await request(url, options);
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

    // fetch reports no upload progress, so a request that wants it goes
    // through XMLHttpRequest: the same method, headers, body and answer.
    // onProgress gets the share of the body sent, 0 to 1, or null while
    // the browser does not know the body's length.
    function requestJsonWithProgress(url, payload, fallbackMessage, onProgress) {
      return new Promise((resolve, reject) => {
        const request = new root.XMLHttpRequest();
        request.open('POST', url);
        request.setRequestHeader('Content-Type', 'application/json');
        request.upload.addEventListener('progress', (event) => {
          onProgress(event.lengthComputable && event.total ? event.loaded / event.total : null);
        });
        request.addEventListener('load', () => {
          let data = null;
          try {
            data = JSON.parse(request.responseText);
          } catch {
            data = null;
          }
          if (request.status < 200 || request.status >= 300 || !data?.ok) {
            reject(createError(data, fallbackMessage));
            return;
          }
          resolve(data);
        });
        for (const type of ['error', 'abort', 'timeout']) {
          request.addEventListener(type, () => reject(createNetworkError()));
        }
        request.send(JSON.stringify(payload));
      });
    }

    // The preview answers with the PDF itself; an error is still JSON.
    async function requestPdf(url, options, fallbackMessage) {
      const response = await request(url, options);
      if (!response.ok) throw createError(await readJson(response), fallbackMessage);
      return response.blob();
    }

    return Object.freeze({
      loadStampConfig: () =>
        requestJson('./api/stamp-config', undefined, 'Не удалось загрузить конфиг штампа.'),
      checkStampConfig: (stampConfig) =>
        requestJson(
          './api/stamp-config/check',
          postJson({ stampConfig }),
          'Не удалось проверить настройки штампа.',
        ),
      loadFonts: () =>
        requestJson('./api/fonts', undefined, 'Не удалось загрузить список шрифтов.'),
      uploadDocument: (payload, { onProgress } = {}) =>
        onProgress && root.XMLHttpRequest
          ? requestJsonWithProgress(
              './api/sign/document',
              payload,
              'Не удалось загрузить PDF.',
              onProgress,
            )
          : requestJson('./api/sign/document', postJson(payload), 'Не удалось загрузить PDF.'),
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
