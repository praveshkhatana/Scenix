# Android artifact safety

Production is `com.scenix.tv`, version `0.2-p81` / versionCode `88`. It deliberately succeeds the
already deployed `0.2-p81` / versionCode `87` and must keep increasing on every production release.

Debug and QA are separate applications:

| Variant | Application id | Version label |
| --- | --- | --- |
| `debug` | `com.scenix.tv.debug` | `0.2-p81-debug` |
| `qa` | `com.scenix.tv.qa` | `0.2-p81-qa` |
| `release` | `com.scenix.tv` | `0.2-p81` |

Build the side-by-side QA artifact with:

```sh
cd app
./gradlew assembleQa
cd ..
bash scripts/verify-android-artifact.sh app/build/outputs/apk/qa/app-qa.apk qa
```

The verification command only reads the APK. It rejects any QA file whose package id could replace
the production app, and it never contacts a TV or attempts an install.

Production needs these Gradle properties supplied outside source control:

```properties
scenix.release.storeFile=/absolute/path/to/release.keystore
scenix.release.storePassword=...
scenix.release.keyAlias=...
scenix.release.keyPassword=...
```

Without all four properties and a readable keystore, every production artifact task fails before it
can emit an unsigned or debug-key APK. Before treating a signed release as an update candidate,
compare it against the version code presently installed:

```sh
bash scripts/verify-android-artifact.sh app/build/outputs/apk/release/app-release.apk production 87
```

Replace `87` with the actual installed production version code. The verifier refuses a matching or
lower version code, so it cannot endorse downgrade-style installation.

Those four properties are read by Gradle, not by the Android tooling, so keeping them in
`app/local.properties` is not enough on its own — that file is not a Gradle properties source for
arbitrary keys, and a release build then fails with *"Packaging is disabled until release signing is
configured: missing Gradle properties: scenix.release.storeFile, …"*. Pass them on the command line
while leaving the values out of the transcript:

```sh
cd app
SF=$(grep '^scenix.release.storeFile=' local.properties | cut -d= -f2-)
SP=$(grep '^scenix.release.storePassword=' local.properties | cut -d= -f2-)
KA=$(grep '^scenix.release.keyAlias=' local.properties | cut -d= -f2-)
KP=$(grep '^scenix.release.keyPassword=' local.properties | cut -d= -f2-)
./gradlew assembleFullRelease \
  -Pscenix.release.storeFile="$SF" -Pscenix.release.storePassword="$SP" \
  -Pscenix.release.keyAlias="$KA" -Pscenix.release.keyPassword="$KP"
```

No password is printed here or in the Gradle output; a build log with those flags quoted verbatim is
safe to share, a shell history line is not.

## Exported surface

`MainActivity` is the only exported component in `app/src/main/AndroidManifest.xml` — TV/leanback
launcher, normal launcher and the browsable `tv://` deep links, all behind intent-filters. Every
other activity and the FileProvider are `exported="false"`; a production component is exported only
with an intent-filter that justifies the exposure (the QA manifest is the one deliberate exception,
for the adb-driven capture harness). `scripts/check-studio-capture-safety.mjs` asserts this: the
main manifest must export nothing beyond the launcher. The launch extras MainActivity reads
(`hub_url`, `token`, `addon_url`, `fixture`, `standalone`, `qa_url`) are gated behind
`BuildConfig.DEBUG`, so no installed app can reconfigure a production television by starting it.
