# HANDOFF

В работе (2026-12-23):

- **Pillow.** В `pip-audit` временное исключение для `CVE-2026-137940`;
  убрать, когда выйдет исправленная версия (`docs/SUPPLY_CHAIN.md`).
- **КриптоФокс на Android.** Прогон `Android check` в GitHub Actions
  работает. Дальше: владелец кладёт ссылку на APK в секрет
  `ANDROID_APK_URL`; скрипт `scripts/android-check.sh` научить ставить APK.
- **Деплой `a6a4775` ждёт места на сервере** (свободно около 510 МБ из 812;
  `docs/WORKLOG.md`, 23.12). Владелец освобождает место, затем
  `gh api -X POST repos/code-agent-43824/pdf-signing-demo/actions/runs/51229212207/rerun-failed-jobs`
  и обычная проверка после деплоя.
- **Панель spike.** Вердикт `VALIDATED` получен; удалить `public/spikes/`,
  запуск в `public/app.js` и тесты панели (`docs/PLAN.md`).

Production — релиз `336ae7c` (`docs/STATUS.md`).
