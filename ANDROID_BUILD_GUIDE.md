# Solis Isle Explorer — Android APK build

This is the original React + Three.js 3D game packaged with Capacitor. It runs the game in Android System WebView; it is not a conversion to Unity or a native 3D engine.

## Requirements

- Node.js 20.19+ (Node 22 recommended; required by this project’s Vite version)
- Java JDK 17 or newer (Android Studio includes a compatible JDK)
- Android Studio (current stable)
- Android SDK Platform, Android SDK Build-Tools, and Android SDK Command-line Tools installed through Android Studio
- Android phone with a recent Android System WebView/Chrome and WebGL 2 support

## Build a debug APK (recommended)

1. Extract this ZIP on a computer.
2. Install Android Studio and the requirements above.
3. In Android Studio, open **SDK Manager** and install an Android SDK platform and Build-Tools. Note the SDK path shown there.
4. Set `ANDROID_HOME` to that SDK path (or set `ANDROID_SDK_ROOT`).
5. Open a terminal in the extracted project folder.
6. Run:

   ```bash
   ./build-android.sh
   ```

   On Windows, use Git Bash/WSL for the script, or run the equivalent commands below in a terminal.

The APK is generated at:

`android/app/build/outputs/apk/debug/app-debug.apk`

## Equivalent manual commands

```bash
npm install
npm run build
npx cap add android       # only the first time; skip if android/ already exists
npx cap sync android
cd android
./gradlew assembleDebug
```

On Windows use `gradlew.bat assembleDebug` instead of `./gradlew assembleDebug`.

## Install on a phone

Copy `app-debug.apk` to the Android phone, open it, and approve installation from that file source if Android asks. For USB installation, enable Developer options and USB debugging, then use Android Studio's Run action.

## Release APK

For a distributable release, open the generated `android/` folder in Android Studio and choose **Build → Generate Signed Bundle / APK… → APK**. Create and securely back up your own signing key. Do not share the private key.

## Project checks and limitations

- The APK wraps the actual Three.js 3D game, not the simplified chat demo.
- WebGL 2 is required for the intended renderer. Start with the in-game Low graphics preset on phones.
- The project currently references Google Fonts online; the game can use fallback fonts if the device is offline.
- No Gemini API key was found in the game source during the source scan. Do not add private API keys to a client APK.
- The generated APK must still be tested on a real phone for WebGL support, touch controls, memory use, and loading performance.
