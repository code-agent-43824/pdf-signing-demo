#!/usr/bin/env bash
# Boots an Android emulator and opens the production site in its Chrome, then,
# when ANDROID_APK_URL is set, in CryptoPro Fox.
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
settings put global hide_error_dialogs 1
svc power stayon true
input keyevent KEYCODE_MENU'
# Skips the first-run screens; Chrome reads this file only as the debug app.
"${adb}" shell 'echo "chrome --disable-fre --no-default-browser-check --no-first-run" > /data/local/tmp/chrome-command-line
am set-debug-app --persistent com.android.chrome
pm grant com.android.chrome android.permission.POST_NOTIFICATIONS
dumpsys package com.android.chrome | grep -m1 versionName
getprop ro.product.cpu.abilist'

"${adb}" shell am start -W -a android.intent.action.VIEW -d "${site}" com.android.chrome

# Chrome gives uiautomator no page text, so the page itself is asked, until it
# is loaded: a cold emulator takes from seconds to over half a minute.
"${adb}" forward tcp:9222 localabstract:chrome_devtools_remote
site_status=0
node - "${site}" <<'JS' || site_status=$?
async function readPage() {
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
  if (!facts.heading?.startsWith('Подпишите документ')) throw new Error('the heading is missing');
  return facts;
}

(async () => {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      console.log(await readPage());
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
})().catch((error) => {
  console.error(`android-check: ${error.message}`);
  process.exit(1);
});
JS
"${adb}" exec-out screencap -p >"${output_dir}/site.png"
(( site_status == 0 )) || exit "${site_status}"

# CryptoPro Fox. The link to its APK is a secret: neither the link nor the APK
# may reach the public log or the artifacts, so curl reports only its status.
if [[ -z "${ANDROID_APK_URL:-}" ]]; then
  echo 'ANDROID_APK_URL is not set: CryptoPro Fox is not checked'
  exit 0
fi
work_dir="$(mktemp -d)"
geckodriver_pid=''
trap 'kill "${emulator_pid}" ${geckodriver_pid:+"${geckodriver_pid}"} 2>/dev/null || true; rm -rf -- "${work_dir}"' EXIT
curl --fail --silent --location --speed-limit 200000 --speed-time 30 --retry 3 --retry-all-errors --output "${work_dir}/fox.apk" -- "${ANDROID_APK_URL}" \
  || { echo "android-check: the APK download failed, curl exit code $?" >&2; exit 1; }
echo "APK sha256 $(sha256sum "${work_dir}/fox.apk" | cut -d' ' -f1)"
"${adb}" root >/dev/null
"${adb}" wait-for-device
"${adb}" install -g "${work_dir}/fox.apk"

# Leaves the memory to one browser. The system's own "isn't responding" dialogs
# are hidden above: on a slow runner they cover the CSP windows.
"${adb}" shell am force-stop com.android.chrome

# As a user opens it: first-run screens and CSP dialogs show here.
"${adb}" shell monkey -p org.mozilla.firefox_cp -c android.intent.category.LAUNCHER 1 >/dev/null
sleep 40
"${adb}" exec-out screencap -p >"${output_dir}/fox-first-run.png"
"${adb}" shell pidof org.mozilla.firefox_cp >/dev/null \
  || { echo 'android-check: CryptoPro Fox does not stay up' >&2; "${adb}" logcat -d -b crash | head -40 >&2; exit 1; }

geckodriver --port 4444 >"${work_dir}/geckodriver.log" 2>&1 &
geckodriver_pid=$!
sleep 2
status=0
node "$(dirname -- "${BASH_SOURCE[0]}")/android-check-fox.js" "${site}" "${output_dir}" || status=$?
"${adb}" exec-out screencap -p >"${output_dir}/fox-screen.png"
# Tells a page lost to the emulator from one the site itself reloaded.
if (( status != 0 )); then
  "${adb}" logcat -d -b events -s am_anr am_kill am_low_memory am_proc_died | tail -40 | cut -c1-200 >&2 || true
fi
exit "${status}"
