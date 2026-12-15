# Solis Isle — phone-only Android packaging options

This archive contains the original React + Three.js game and three packaging routes. The two APK routes compile the same local game source with Capacitor. The optional PWA/TWA route wraps a hosted HTTPS website and therefore depends on the website remaining online.

## Before starting

- Keep this repository private if you do not want the source publicly visible.
- Do not upload `.env` files, API keys, signing keys, or passwords. `.env.example` is only a template.
- The archive does not contain an APK and has not yet passed a cloud build. A green build result is required before an APK exists.
- The game uses Three.js and WebGL 2. The Android WebView/device must support WebGL 2 and have enough memory for the 3D world.

## Route A — GitHub Actions (recommended first; phone only)

This is the included default workflow. GitHub's hosted Linux runner builds the app, so the phone only needs a browser and (optionally) Termux for uploading the source.

1. Download and extract this ZIP using your phone's file manager.
2. Create a new GitHub repository. A private repository is fine; do not initialize it with a README.
3. Easiest upload route: in the GitHub mobile website, open the empty repository, use **Add file → Upload files**, and upload the project files/folders. Ensure the `.github/workflows/android-apk.yml` folder is included. If the mobile browser hides dot-folders or bulk upload is awkward, use Termux and the commands below.
4. Termux upload option:

   ```sh
   pkg update -y
   pkg install git unzip -y
   termux-setup-storage
   mkdir -p ~/solis-isle
   unzip /sdcard/Download/solis-isle-phone-only-apk-build.zip -d ~/solis-isle
   cd ~/solis-isle
   git init
   git add .
   git commit -m "Prepare Solis Isle Android build"
   git branch -M main
   git remote add origin https://github.com/YOUR-USERNAME/YOUR-REPOSITORY.git
   git push -u origin main
   ```

   Replace the URL with your own repository. GitHub authentication may require a fine-grained personal access token with access only to this repository and Contents read/write permission. Never share the token or paste it into chat.

5. On GitHub, open **Actions → Build Solis Isle Android APK**. If prompted, enable Actions for the repository.
6. Wait for the run to finish. Open the run and check the first failed step if it turns red.
7. For a successful run, download the `solis-isle-debug-apk` artifact. Extract it and install `app-debug.apk`.

The workflow intentionally does not enable npm caching because this archive does not include a package-lock.json. It installs dependencies from package.json in the cloud runner. A lockfile should be generated and reviewed later for repeatable dependency versions.

## Route B — Codemagic cloud build (alternative)

This uses a separate cloud build provider and the included `codemagic.yaml` file.

1. Push the same project to GitHub as in Route A.
2. Create/sign in to a Codemagic account and connect the GitHub repository.
3. Ensure `codemagic.yaml` is in the repository root, then let Codemagic scan for it.
4. Start the `Solis Isle Android debug APK` workflow.
5. When successful, download `android/app/build/outputs/apk/debug/app-debug.apk` from the build artifacts.

Important: Codemagic's current Linux X2 build machine is a paid/billing-enabled machine. Check its current pricing and your account's billing before starting a build. Do not enable paid usage unless you have permission and understand the cost. Official docs: https://docs.codemagic.io/yaml-basic-configuration/yaml-getting-started/ and https://docs.codemagic.io/yaml-quick-start/first-signed-build/.

## Route C — PWABuilder / Trusted Web Activity (alternative, hosted website)

This route creates an Android package that opens the hosted web game. It is not the same as a fully local Capacitor APK: the hosted site must remain available over HTTPS, and the TWA relies on that site.

1. In the GitHub repository settings, open **Pages** and select **GitHub Actions** as the source.
2. Run **Actions → Deploy Solis Isle web app for optional PWA packaging**.
3. After success, open the published Pages URL shown in the workflow's deployment summary. Confirm the game loads in a browser and the URL uses HTTPS.
4. Enter that URL in PWABuilder and check the PWA validation results. Generate an Android package only after the manifest and hosted site validate.
5. Follow PWABuilder's signing and Digital Asset Links instructions. For a TWA to open without browser UI, the website's `/.well-known/assetlinks.json` must match the signing certificate. If the site is not correctly verified, browser UI/fallback behavior may appear.

This route is useful if you mainly want an installable launcher for an online game. It is less suitable if you want the whole game bundled into the APK and available offline. Official packaging guide: https://github.com/pwa-builder/PWABuilder/blob/main/docs/builder/android.md.

## Local phone compilation — why it is not the recommended route

AndroidIDE can build some Gradle Android projects on-device, but its project repository currently says it is no longer maintained. Building this particular project locally would also require installing a large Android SDK/Gradle toolchain and compiling the Vite assets first. Termux alone is not a ready-made Android SDK. I do not recommend relying on this route for your project.

## What each route gives you

| Route | APK output | Game files bundled locally? | Phone-only workflow |
|---|---|---|---|
| GitHub Actions + Capacitor | Debug APK | Yes | Yes; cloud compiles |
| Codemagic + Capacitor | Debug APK | Yes | Yes; cloud compiles; check billing |
| PWABuilder TWA | Android package / APK | No; loads hosted HTTPS site | Yes; requires website deployment |

## Troubleshooting

- **Workflow not listed:** confirm `.github/workflows/android-apk.yml` is committed to the repository's `main` branch and Actions are enabled.
- **npm install fails:** open the first red step and inspect the exact registry/network or dependency error.
- **`npm run build` fails:** the source build has not been validated yet; share the first compiler error log.
- **Gradle fails:** share the first Gradle error, not only the final `BUILD FAILED` line.
- **APK installs but game is blank:** test WebView/Chrome updates and WebGL 2 support; a successful compile does not prove the 3D game runs smoothly on every phone.

## Build status

The ZIP structure, workflows, Capacitor configuration, and source references were reviewed. This environment could not install npm dependencies or Android SDK components because its package-registry network request failed. Therefore no APK has been compiled or device-tested here. Do not treat the ZIP itself as an APK.
