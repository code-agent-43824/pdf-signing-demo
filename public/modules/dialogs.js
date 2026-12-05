(function attachDialogs(root) {
  function createDialogManager(document) {
    let activeDialog = null;

    function close() {
      activeDialog?.querySelectorAll?.('[data-sensitive-input]').forEach((input) => {
        input.value = '';
      });
      activeDialog?.remove();
      activeDialog = null;
    }

    function rejectAndClose(reject, message) {
      close();
      const error = new Error(message);
      error.code = 'USER_CANCELLED';
      reject(error);
    }

    function openPin({ title = 'Введите PIN-код токена.', errorMessage = '' } = {}) {
      return new Promise((resolve, reject) => {
        close();
        const fragment = document
          .getElementById('rutokenPinDialogTemplate')
          .content.cloneNode(true);
        const backdrop = fragment.querySelector('.dialog-backdrop');
        const form = fragment.querySelector('#rutokenPinForm');
        const prompt = fragment.querySelector('#rutokenPinPrompt');
        const input = fragment.querySelector('#rutokenPinInput');
        const error = fragment.querySelector('#rutokenPinError');
        const confirm = fragment.querySelector('#confirmRutokenPin');
        const cancel = fragment.querySelector('#cancelRutokenPin');
        activeDialog = backdrop;
        prompt.textContent = title;
        if (errorMessage) {
          error.textContent = errorMessage;
          error.classList.remove('hidden');
        }
        let shortPinConfirmed = false;
        const submit = () => {
          let pin = String(input.value || '');
          if (!pin) {
            error.textContent = 'PIN-код пустой.';
            error.classList.remove('hidden');
            input.focus();
            return;
          }
          if (pin.length < 6 && !shortPinConfirmed) {
            error.textContent =
              'PIN короче 6 символов. Проверьте его и нажмите «Продолжить» ещё раз: неверный PIN расходует попытку на токене.';
            error.classList.remove('hidden');
            shortPinConfirmed = true;
            input.focus();
            return;
          }
          input.value = '';
          close();
          resolve(pin);
          pin = '';
        };
        input.addEventListener('input', () => {
          shortPinConfirmed = false;
          error.classList.add('hidden');
        });
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            submit();
          }
        });
        // The PIN has its own form, so Chrome does not pair it with a field
        // of the page as a login, and `one-time-code` keeps it out of the
        // password manager (docs/JOURNAL.md, 2026-12-05). The form never
        // submits: a keyboard's «Go» without an Enter keydown lands here.
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          submit();
        });
        confirm.addEventListener('click', submit);
        cancel.addEventListener('click', () => rejectAndClose(reject, 'Ввод PIN-кода отменён.'));
        backdrop.addEventListener('click', (event) => {
          if (event.target === backdrop) rejectAndClose(reject, 'Ввод PIN-кода отменён.');
        });
        document.body.appendChild(backdrop);
        root.requestAnimationFrame(() => input.focus());
      });
    }

    // One format for every plugin: uppercase hex without separators.
    function formatFingerprint(value) {
      const hex = String(value || '')
        .replace(/[\s:]/g, '')
        .toUpperCase();
      return hex || '—';
    }

    function openSigningConfirmation({ documentName, documentDigest, certificate }) {
      return new Promise((resolve, reject) => {
        close();
        const fragment = document
          .getElementById('signingConfirmationDialogTemplate')
          .content.cloneNode(true);
        const backdrop = fragment.querySelector('.dialog-backdrop');
        fragment.querySelector('#confirmationDocumentName').textContent = documentName;
        fragment.querySelector('#confirmationDocumentDigest').textContent = documentDigest;
        fragment.querySelector('#confirmationCertificateName').textContent =
          certificate.commonName || certificate.label || '—';
        fragment.querySelector('#confirmationCertificateFingerprint').textContent =
          formatFingerprint(certificate.thumbprint);
        const confirm = fragment.querySelector('#confirmSigning');
        const cancel = fragment.querySelector('#cancelSigning');
        activeDialog = backdrop;
        confirm.addEventListener('click', () => {
          close();
          resolve();
        });
        cancel.addEventListener('click', () =>
          rejectAndClose(reject, 'Подписание отменено пользователем.'),
        );
        backdrop.addEventListener('click', (event) => {
          if (event.target === backdrop)
            rejectAndClose(reject, 'Подписание отменено пользователем.');
        });
        document.body.appendChild(backdrop);
        root.requestAnimationFrame(() => confirm.focus());
      });
    }

    return Object.freeze({ close, openPin, openSigningConfirmation });
  }

  root.PdfSigningDialogs = Object.freeze({ createDialogManager });
})(window);
