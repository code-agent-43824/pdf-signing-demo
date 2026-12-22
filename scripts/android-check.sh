#!/usr/bin/env bash
# Boots an Android emulator and opens the production site in its Chrome.
# Needs /dev/kvm: without it Android does not stay up (docs/JOURNAL.md,
# 2026-12-22). Usage: android-check.sh <output directory>
set -euo pipefail

output_dir="${1:?usage: android-check.sh <output directory>}"
site='https://mescheryakov.pro/pdf-signing/'
# x86_64 with ARM translation, so ARM-only applications also run. Android 11
# has the same, but its Chrome 83 predates the flexbox gap the site uses.
image='system-images;android-34;google_apis;x86_64'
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
pm grant com.android.chrome android.permission.POST_NOTIFICATIONS
dumpsys package com.android.chrome | grep -m1 versionName
getprop ro.product.cpu.abilist'

"${adb}" shell am start -W -a android.intent.action.VIEW -d "${site}" com.android.chrome
sleep 25
"${adb}" exec-out screencap -p >"${output_dir}/site.png"

# Chrome gives uiautomator no page text, so the page itself is asked.
"${adb}" forward tcp:9222 localabstract:chrome_devtools_remote
node - "${site}" <<'JS'
(async () => {
  const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
  const page = targets.find((target) => target.type === 'page' && target.url === process.argv[2]);
  if (!page) throw new Error('the site is not open');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('no connection to the page'));
  });
  const expression = `JSON.stringify({
    heading: document.querySelector('h1')?.textContent,
    signButton: document.getElementById('signButton')?.textContent.trim(),
    media: ['(hover: none)', '(hover: hover)', '(any-hover: hover)', '(pointer: coarse)', '(any-pointer: fine)']
      .filter((query) => matchMedia(query).matches),
    touchPoints: navigator.maxTouchPoints,
    canShare: Boolean(navigator.canShare?.({ files: [new File(['x'], 'x.pdf', { type: 'application/pdf' })] })),
    width: innerWidth,
    overflow: document.documentElement.scrollWidth - innerWidth,
    userAgent: navigator.userAgent,
  })`;
  const answer = await new Promise((resolve) => {
    socket.onmessage = (event) => resolve(JSON.parse(event.data));
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression } }));
  });
  socket.close();
  const facts = JSON.parse(answer.result.result.value);
  console.log(facts);
  if (!facts.heading?.startsWith('Подпишите документ')) throw new Error('the heading is missing');
})().catch((error) => {
  console.error(`android-check: ${error.message}`);
  process.exit(1);
});
JS
