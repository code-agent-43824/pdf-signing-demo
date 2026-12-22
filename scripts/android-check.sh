#!/usr/bin/env bash
# Boots an Android emulator and opens the production site in its Chrome.
# Needs /dev/kvm: without it Android does not stay up (docs/JOURNAL.md,
# 2026-12-22). Usage: android-check.sh <output directory>
set -euo pipefail

output_dir="${1:?usage: android-check.sh <output directory>}"
site='https://mescheryakov.pro/pdf-signing/'
# x86_64 with ARM translation, so ARM-only applications also run.
image='system-images;android-30;google_apis;x86_64'
sdk="${ANDROID_HOME:?ANDROID_HOME is not set}"
export ANDROID_AVD_HOME="${HOME}/.android/avd"

[[ -r /dev/kvm && -w /dev/kvm ]] || { echo 'android-check: /dev/kvm is not accessible' >&2; exit 1; }
mkdir -p -- "${output_dir}" "${ANDROID_AVD_HOME}"

tools="${sdk}/cmdline-tools/latest/bin"
adb="${sdk}/platform-tools/adb"
# `yes` ends with SIGPIPE, which pipefail would report as a failure.
(yes || true) | "${tools}/sdkmanager" --install emulator platform-tools "${image}" >/dev/null
echo no | "${tools}/avdmanager" create avd --force --name check --package "${image}" --device pixel_4

"${sdk}/emulator/emulator" -avd check -no-window -no-audio -no-boot-anim -no-snapshot \
  -no-metrics -gpu swiftshader_indirect -memory 4096 -cores 4 >"${output_dir}/emulator.log" 2>&1 &
emulator_pid=$!
trap 'kill "${emulator_pid}" 2>/dev/null || true' EXIT

started=${SECONDS}
until [[ "$("${adb}" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; do
  kill -0 "${emulator_pid}" 2>/dev/null || { echo 'android-check: the emulator exited' >&2; exit 1; }
  (( SECONDS - started < 600 )) || { echo 'android-check: no boot in 600 s' >&2; exit 1; }
  sleep 3
done
echo "booted in $(( SECONDS - started )) s"

"${adb}" shell 'settings put global window_animation_scale 0
settings put global transition_animation_scale 0
settings put global animator_duration_scale 0
input keyevent KEYCODE_MENU'
# Skips the first-run screens; Chrome reads this file only as the debug app.
"${adb}" shell 'echo "chrome --disable-fre --no-default-browser-check --no-first-run" > /data/local/tmp/chrome-command-line
am set-debug-app --persistent com.android.chrome
dumpsys package com.android.chrome | grep -m1 versionName'

"${adb}" shell am start -W -a android.intent.action.VIEW -d "${site}" com.android.chrome
sleep 25
"${adb}" exec-out screencap -p >"${output_dir}/site.png"
"${adb}" shell uiautomator dump /data/local/tmp/ui.xml
"${adb}" pull /data/local/tmp/ui.xml "${output_dir}/site.xml"
grep -q 'Подпишите документ' "${output_dir}/site.xml" || {
  echo 'android-check: the site heading is not on the screen' >&2
  exit 1
}
echo 'the site is open'
