# HANDOFF

В работе (2026-12-23):

- **Pillow.** В `pip-audit` временное исключение для `CVE-2026-137940`;
  убрать, когда выйдет исправленная версия (`docs/SUPPLY_CHAIN.md`).
- **КриптоФокс на Android.** Прогон `Android check` в GitHub Actions
  работает. Дальше: владелец кладёт ссылку на APK в секрет
  `ANDROID_APK_URL`; скрипт `scripts/android-check.sh` научить ставить APK.

Production — релиз `e6ff35c` (`docs/STATUS.md`).
