#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

fail() { echo "ERROR: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js 20.19+ is required."
command -v npm >/dev/null 2>&1 || fail "npm is required."
command -v java >/dev/null 2>&1 || fail "Java JDK 21 or newer is required by Capacitor 7."

JAVA_MAJOR="$(java -version 2>&1 | sed -n '1s/.*version "\([0-9]*\).*/\1/p')"
[[ -n "$JAVA_MAJOR" ]] || fail "Could not determine Java version."
(( JAVA_MAJOR >= 21 )) || fail "Java JDK 21+ is required by Capacitor 7. Detected Java $JAVA_MAJOR."

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
NODE_MINOR="$(node -p 'Number(process.versions.node.split(".")[1])')"
if (( NODE_MAJOR < 20 || (NODE_MAJOR == 20 && NODE_MINOR < 19) )); then
  fail "Node.js 20.19+ is required. Detected $(node -v)."
fi

if [[ -z "${ANDROID_HOME:-}" && -z "${ANDROID_SDK_ROOT:-}" ]]; then
  fail "Android SDK not found. Install Android Studio + Android SDK, then set ANDROID_HOME or ANDROID_SDK_ROOT."
fi

if [[ ! -d node_modules ]]; then
  echo "Installing JavaScript dependencies..."
  npm install
fi

echo "Building the game web assets..."
npm run build

if [[ ! -d android ]]; then
  echo "Creating the native Android project..."
  npx cap add android
fi

echo "Syncing game assets into Android project..."
npx cap sync android

[[ -f android/gradlew ]] || fail "Gradle wrapper missing from android/. Recreate the Android project with 'npx cap add android'."
chmod +x android/gradlew

echo "Compiling debug APK..."
(
  cd android
  ./gradlew --no-daemon assembleDebug
)

APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
[[ -f "$APK" ]] || fail "Gradle finished but app-debug.apk was not found."
echo
echo "SUCCESS: $APK"
