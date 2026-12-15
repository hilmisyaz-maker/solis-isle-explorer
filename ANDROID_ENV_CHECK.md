# Android build environment checklist

Before building, verify:

```bash
node --version       # 20.19+ or 22+
npm --version
java -version        # JDK 21+
 echo "$ANDROID_HOME" # must point to the Android SDK directory
```

In Android Studio → SDK Manager, install Android SDK Platform, Android SDK Build-Tools, and Android SDK Command-line Tools (latest). If Gradle reports a missing SDK, correct `ANDROID_HOME` / `ANDROID_SDK_ROOT` and accept the SDK licenses.
