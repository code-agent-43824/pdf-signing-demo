# Браузерные vendor-компоненты криптографии

Браузер загружает криптоадаптеры только из `public/vendor`; загрузку стороннего
JavaScript из сети запрещает CSP приложения. Точные байты адаптеров закреплены
в `public/vendor/SHA256SUMS` (его сверяет `test/vendor-assets.test.js`), а
каждый динамически вставляемый скрипт дополнительно закреплён SHA-384 SRI в
`CRYPTO_SCRIPTS` (`public/app.js`).

## Закреплённые файлы

### CryptoPro `cadesplugin_api.js`

- Источник:
  `https://www.cryptopro.ru/sites/default/files/products/cades/cadesplugin_api.js`.
- Получен 2026-07-30; `Last-Modified` в ответе источника — 2025-11-23
  08:05:01 UTC.

Это загрузчик CryptoPro. В поддерживаемых браузерах он общается с
установленным расширением CryptoPro или загружает из него код
(`chrome-extension://…/nmcades_plugin_api.js`). Поэтому CSP разрешает схему
`chrome-extension:`, но не интернет-хосты.

При выполнении загрузчик ставит таймер (`set_load_timeout`), отменить который
снаружи нельзя. Если к сроку плагин не ответил, в Firefox загрузчик рисует
модальный оверлей «нужно расширение», но только когда не установлен
`window.cadesplugin_skip_extension_install`. Флаг читается в момент
срабатывания таймера, и на этом построено прекращение ожидания CryptoPro при
переключении на Рутокен (`public/modules/cryptopro-adapter.js`). Это
поведение закрепляет `test/vendor-assets.test.js`.

После загрузки скрипта самого расширения (`nmcades_plugin_api.js`) и до
обращения к плагину загрузчик вызывает
`window.cadesplugin_extension_loaded_callback` — в Chrome и в Firefox. По
этому хуку адаптер показывает состояние расширения: был вызов —
«доступно», плагин не ответил без вызова — «не найдено». Это поведение тоже
закрепляет `test/vendor-assets.test.js`.

### Адаптер Рутокен Плагина `rutoken-plugin.min.js`

- Пакет: `@aktivco/rutoken-plugin@1.0.9`.
- Реестр:
  `https://registry.npmjs.org/@aktivco/rutoken-plugin/-/rutoken-plugin-1.0.9.tgz`.
- Исходники: `https://github.com/AktivCo/rutoken-plugin-js`.
- Лицензия: BSD-2-Clause, копия — `public/vendor/LICENSE.rutoken-plugin.txt`.

При загрузке адаптер ищет объект, который внедряет в страницу расширение
«Адаптер Рутокен Плагин» (раздел ниже), один раз. Если объекта нет, адаптер
считает, что расширение не установлено. В Chrome страница перед загрузкой
адаптера создаёт этот объект сама, если расширение его не внедрило (раздел
ниже); тест контракта — `test/vendor-assets.test.js`.

## Процедура обновления

1. Скачать кандидата во временный каталог. До проверки не перезаписывать
   закоммиченный файл.
2. Сверить URL источника или владельца пакета, просмотреть diff, release notes
   и совместимость с расширениями браузеров.
3. Скопировать проверенные байты в `public/vendor`.
4. Пересчитать SHA-256 в `public/vendor/SHA256SUMS` и SHA-384 SRI в
   `CRYPTO_SCRIPTS` (`public/app.js`).
5. Запустить `npm test` и проверить подпись в браузере обоими реальными
   провайдерами. Если новый `cadesplugin_api.js` иначе обращается с
   `cadesplugin_skip_extension_install`, тест загрузчика в
   `test/vendor-assets.test.js` упадёт: адаптер CryptoPro придётся
   пересмотреть до обновления.
6. Закоммитить файл, контрольную сумму, запись о происхождении и SRI вместе.

Изменение источника по тому же URL не принимается автоматически: локальная
копия меняется только через эту процедуру.

## Расширение «Адаптер Рутокен Плагин»

Расширение внедряет в страницу свой API — объект
`window["C3B7563B-BF85-45B7-88FC-7CFF1BD3C2DB"]` и, после `initialize()`,
страничный код `webpage.js`. Сборки для разных браузеров делают это по-разному.

- Chrome-сборка (MV3) регистрирует `inject.js` как content-скрипт в
  `world: "MAIN"`, а `webpage.js` подключает по адресу `chrome-extension://`.
  CSP страницы на первое не действует, второе разрешено схемой
  `chrome-extension:`.

  `content.js` объявлен в манифесте, а `inject.js` регистрирует
  сервис-воркер (`scripting.registerContentScripts`) при каждом своём
  старте. Страница, загруженная раньше регистрации, получает `content.js`, но
  не объект (`docs/JOURNAL.md`, 2026-12-04). Тогда
  `public/modules/rutoken-adapter.js` создаёт объект сам, как `inject.js`:
  `initialize()` отправляет `window.postMessage` с `ext` — ID расширения,
  `source: "webpage"`, `action: "initialize"`; `content.js` подключает
  `webpage.js`, тот достраивает объект и завершает инициализацию через
  `initializePromise`. Первый ответ `content.js` (`source: "content"`)
  должен прийти за `EXTENSION_BRIDGE_TIMEOUT_MS`, иначе расширение считается
  ненайденным. ID объекта и расширения — константы `EXTENSION_OBJECT_ID` и
  `CHROME_EXTENSION_ID` там же. Протокол сверен с версией 1.1.0.0 из Chrome
  Web Store (CRX 40 392 байта, SHA-256
  `7003ce8fdd134dbac855cf479f6ea53c01dce89a2cb5507af02342f2de5a67f6`,
  получен 2026-12-04). С новой версией Chrome-сборки сверить его по
  `inject.js`, `content.js` и `webpage.js` и проверить в Chromium страницу,
  открытую сразу после запуска браузера (`docs/CLOUD_PROVIDER_CHECK.md`).
- Firefox-сборка (MV2) вставляет и объект, и `webpage.js` inline-скриптами.
  CSP приложения запрещает inline-скрипты, а Firefox применяет CSP страницы и к
  скриптам расширений (Mozilla bug 1446231). Поэтому ровно эти два текста
  разрешены по SHA-256 — константа `RUTOKEN_FIREFOX_EXTENSION_SCRIPT_HASHES` в
  `src/application.js`. Любой другой inline-скрипт по-прежнему запрещён.

Происхождение Firefox-сборки, для которой посчитаны хеши:

- Источник:
  `https://addons.mozilla.org/firefox/downloads/latest/adapter-rutoken-plugin/latest.xpi`,
  расширение `rutokenplugin@rutoken.ru` версии 1.0.5.0, получено 2026-09-24.
- XPI: 44 700 байт, SHA-256
  `00d7e9965f2039b1d69e8e235afc2df8089c3fd7171823dc62f3906078fb0df4`.
- Хеши считает `scripts/rutoken-firefox-csp-hashes.js`: он выполняет
  `content.js` расширения на заглушках DOM и хеширует ровно вставленный текст.

Процедура обновления, когда на AMO выходит новая версия Firefox-сборки:

1. Скачать XPI во временный каталог и распаковать его:
   `unzip latest.xpi -d rutoken-xpi`.
2. Запустить `node scripts/rutoken-firefox-csp-hashes.js rutoken-xpi`. Скрипт
   печатает хеши и помечает отсутствующие в CSP (тогда код выхода 1).
3. Заменить значения в `RUTOKEN_FIREFOX_EXTENSION_SCRIPT_HASHES` и в проверке
   CSP в `test/server-surface.test.js`, обновить здесь версию и SHA-256 XPI.
4. Проверить в Firefox с установленным расширением: объект
   `window["C3B7563B-BF85-45B7-88FC-7CFF1BD3C2DB"]` появляется, в консоли нет
   нарушений CSP, а с реальным токеном проходит подпись.
