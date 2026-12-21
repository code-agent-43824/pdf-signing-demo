(function attachDialogs(root) {
  // Owner decision 2026-12-21 (docs/JOURNAL.md): a Rutoken PIN is 6 to 32
  // characters, with no override for a shorter one. The field's maxlength
  // in index.html carries the same maximum.
  const RUTOKEN_PIN_MIN_LENGTH = 6;
  const RUTOKEN_PIN_MAX_LENGTH = 32;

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

    function openPin({ errorMessage = '' } = {}) {
      return new Promise((resolve, reject) => {
        close();
        const fragment = document
          .getElementById('rutokenPinDialogTemplate')
          .content.cloneNode(true);
        const backdrop = fragment.querySelector('.dialog-backdrop');
        const form = fragment.querySelector('#rutokenPinForm');
        const input = fragment.querySelector('#rutokenPinInput');
        const error = fragment.querySelector('#rutokenPinError');
        const confirm = fragment.querySelector('#confirmRutokenPin');
        const cancel = fragment.querySelector('#cancelRutokenPin');
        activeDialog = backdrop;
        if (errorMessage) {
          error.textContent = errorMessage;
          error.classList.remove('hidden');
        }
        const submit = () => {
          let pin = String(input.value || '');
          if (pin.length < RUTOKEN_PIN_MIN_LENGTH || pin.length > RUTOKEN_PIN_MAX_LENGTH) {
            error.textContent = `PIN-код Рутокена — от ${RUTOKEN_PIN_MIN_LENGTH} до ${RUTOKEN_PIN_MAX_LENGTH} символов.`;
            error.classList.remove('hidden');
            input.focus();
            return;
          }
          input.value = '';
          close();
          resolve(pin);
          pin = '';
        };
        input.addEventListener('input', () => {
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

    // The certificate dialog: resolves with the index of the chosen
    // certificate. The cards come from the caller's renderOption
    // (certificates.js), each a radio named "certificate" whose value is
    // its index.
    function openCertificatePicker({ certificates = [], selectedIndex = -1, renderOption }) {
      return new Promise((resolve, reject) => {
        close();
        const fragment = document
          .getElementById('certificatePickerDialogTemplate')
          .content.cloneNode(true);
        const backdrop = fragment.querySelector('.dialog-backdrop');
        const list = fragment.querySelector('#certificatePickerList');
        const confirm = fragment.querySelector('#confirmCertificatePicker');
        const cancelMessage = 'Выбор сертификата отменён.';
        list.innerHTML = certificates
          .map((certificate, index) => renderOption(certificate, index, index === selectedIndex))
          .join('');
        const checkedIndex = () => {
          const input = list.querySelector('input[name="certificate"]:checked');
          return input ? Number(input.value) : -1;
        };
        const sync = () => {
          confirm.disabled = checkedIndex() < 0;
        };
        const choose = () => {
          const index = checkedIndex();
          if (index < 0) return;
          close();
          resolve(index);
        };
        const cancel = () => rejectAndClose(reject, cancelMessage);
        activeDialog = backdrop;
        list.addEventListener('change', sync);
        confirm.addEventListener('click', choose);
        fragment.querySelector('#cancelCertificatePicker').addEventListener('click', cancel);
        fragment.querySelector('#closeCertificatePicker').addEventListener('click', cancel);
        backdrop.addEventListener('click', (event) => {
          if (event.target === backdrop) cancel();
        });
        backdrop.addEventListener('keydown', (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cancel();
          }
        });
        sync();
        document.body.appendChild(backdrop);
        root.requestAnimationFrame(() => {
          const focus =
            list.querySelector('input[name="certificate"]:checked')
            || list.querySelector('input[name="certificate"]');
          (focus || confirm).focus();
        });
      });
    }

    return Object.freeze({ close, openCertificatePicker, openPin, openSigningConfirmation });
  }

  root.PdfSigningDialogs = Object.freeze({ createDialogManager });
})(window);
