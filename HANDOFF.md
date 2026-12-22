# HANDOFF

В работе (2026-12-22):

- **CI на `main` красный** — `pip-audit`, `CVE-2026-137940` в Pillow
  13.0.0, исправленной версии нет (`docs/WORKLOG.md`, 22.12). Выкатки
  заблокированы. Ждёт решения владельца: исключение для этой записи в
  `.github/workflows/ci.yml` или ожидание новой Pillow.
- **КриптоФокс на Android.** Прогон `Android check` в GitHub Actions
  работает. Дальше: владелец кладёт ссылку на APK в секрет
  `ANDROID_APK_URL`; скрипт `scripts/android-check.sh` научить ставить APK.
- **CryptoPro на Linux** (C1–C7, R8 `docs/CLOUD_PROVIDER_CHECK.md`) ждёт
  архивов от владельца.

Production — релиз `336ae7c` (`docs/STATUS.md`).
