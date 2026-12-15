# Solis Isle boot and Android build review

## Fixes applied

1. **WebGL capability detection:** the old probe accepted WebGL 1 as a fallback, but the project's Three.js 0.187 renderer requires WebGL 2. The engine now checks WebGL 2 explicitly and reports a clear device/WebView requirement before renderer construction. It releases the probe context before creating the real renderer.
2. **Repeated start requests:** rapid taps or Enter presses could start overlapping world initializations. A boot-in-progress guard now prevents concurrent initialization and is cleared in `finally`, including after errors.
3. **Hung chunk workers:** a worker that timed out remained in the round-robin pool. It is now terminated and removed before the chunk is generated through the fallback path.
4. **Capacitor service worker:** the PWA service worker was being registered in production builds even inside the native Capacitor WebView. Registration is now limited to the hosted web/PWA environment.
5. **Android JDK mismatch:** the package uses Capacitor 7. Its Android setup requires JDK 21, while the original GitHub Actions and Codemagic workflows selected JDK 17. Both cloud workflows and the build helper now require JDK 21.

## Important remaining risks

- `GameEngine` construction and `buildRoadGraph()` still perform substantial synchronous CPU work on the main thread. This can make startup appear frozen on slower phones. A deeper fix requires profiling and converting the heavy planning pipeline to staged/worker-based work without changing its deterministic output.
- The initial world still generates the road graph before entering play. The small spawn chunk ring helps terrain streaming but does not make road planning asynchronous.
- The APK has **not** been compiled or run in this environment. Dependency installation timed out, so TypeScript, unit tests, Vite production build, Gradle build, and on-device runtime tests remain unverified.
- WebGL 2 is mandatory for the current Three.js version. A device/WebView without WebGL 2 will show the new explicit diagnostic rather than silently failing later.

## Build environment alignment

- Node.js 22
- JDK 21 (Capacitor 7 requirement)
- Android SDK platform 35 and build tools 35.0.0
- Capacitor 7.4.x
