# HANDOFF

В работе (2026-12-22):

- **Pillow.** В `pip-audit` временное исключение для `CVE-2026-137940`;
  убрать, когда выйдет исправленная версия (`docs/SUPPLY_CHAIN.md`).
- **КриптоФокс на Android.** Прогон `Android check` в GitHub Actions
  работает. Дальше: владелец кладёт ссылку на APK в секрет
  `ANDROID_APK_URL`; скрипт `scripts/android-check.sh` научить ставить APK.
- **CryptoPro на Linux** (C1–C7, R8 `docs/CLOUD_PROVIDER_CHECK.md`) ждёт
  архивов от владельца.

Production — релиз `336ae7c` (`docs/STATUS.md`).
