<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/01e49184-1899-4c22-b541-a91b7aa589f6

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`


## Quick start (open the game)

Requirements: Node.js 20.19+ (or a compatible current LTS release) and npm.

1. Extract the project ZIP.
2. Open a terminal in the extracted `procedural-island-city-engine` folder.
3. Run `npm install`.
4. Run `npm run start`.
5. Open the local address printed by Vite (normally `http://localhost:3000`).

For a production build, run `npm run build`, then `npm run preview`.
On Android, run the development server on a computer on the same Wi-Fi network and open
the computer's LAN address on the phone; `localhost` on the phone refers to the phone itself.
Use a modern browser with WebGL 2 enabled.

## Stability and startup improvements

- Phones using the Auto graphics setting start with the Low graphics preset to reduce WebGL memory pressure. The
  graphics quality can be raised from the in-game Settings menu after the world loads.
- The game now loads a compact 3x3 spawn-chunk area first; surrounding terrain continues
  streaming while playing instead of blocking entry on a much larger initial area.
- Removed synchronous compilation of the entire scene from the startup critical path.
- Added worker crash, message-send failure, and 12-second worker-timeout fallbacks so a
  stalled chunk worker cannot leave the loading screen waiting forever.

## Build an APK using only a phone
See `PHONE_ONLY_BUILD_GUIDE.md`. The `.github/workflows/android-apk.yml` workflow compiles a debug APK on GitHub Actions, so no Android SDK is needed on the phone.

## Android packaging from a phone

This repository includes two cloud APK workflows:

- **GitHub Actions:** `.github/workflows/android-apk.yml` builds a debug APK with Capacitor and uploads it as `solis-isle-debug-apk`.
- **Codemagic:** `codemagic.yaml` is an alternative cloud build configuration. Check billing before starting a Linux X2 build.

See [PHONE_ONLY_BUILD_GUIDE.md](PHONE_ONLY_BUILD_GUIDE.md) for setup and troubleshooting.

An optional GitHub Pages workflow can publish a PWA version for PWABuilder. That package loads the game from the hosted HTTPS site rather than bundling the game files locally.
