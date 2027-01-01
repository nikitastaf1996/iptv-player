# IPTV Player (Android)

React Native Android app for playing `.m3u` / `.m3u8` IPTV playlists.

[**⬇ Download the APK**](https://github.com/nikitastaf1996/iptv-player/releases/download/latest/iptv-player-latest.apk) · [All releases](https://github.com/nikitastaf1996/iptv-player/releases)

Updates install in place — no uninstall needed. See [Installing](#download--install).

## Features

- **Load playlist** from URL — 30s timeout, size-capped read, relative stream URLs are resolved against the playlist
- **Reopens where you left off** — the last playlist loads automatically on app start, with cached channel dots
- **Saved playlists library** — every loaded playlist is saved. Tap a chip to reload, long-press to delete
- **Channel list** with logos, group labels and live search (virtualized, usable with 10k+ entries)
- **Persisted reachability** — scan results are stored per channel URL and come back on reload, no rescan needed
- **Click to play** — HLS played natively via ExoPlayer (no browser CORS problems)
- **Random** — strict priority: alive (green) > unknown (grey); dead channels are never picked, and it won't re-pick what's already playing
- **Scan & Clean (background)** — probes every stream with an 8s timeout, **6 at a time**, inside an Android foreground service with a live progress notification. Shows an ETA. Leave the app or lock the screen; the scan keeps going and the results are persisted in chunks
- **Hide / show dead** — after a scan the dead entries are hidden rather than destroyed; one tap brings them back
- **Export** — writes a real `.m3u` file and shares it through a FileProvider, so VLC / Files / Drive get an actual playlist
- **Picture-in-Picture** — press Home while playing and the stream slides into a floating window. In PiP the UI collapses to just the video. There's also a manual **⧉ PiP** button
- **Cleartext traffic allowed** — plain `http://` streams work, since most IPTV sources are still HTTP

## Download & install

| Build | URL |
|---|---|
| **v1.3.1** (current) | https://github.com/nikitastaf1996/iptv-player/releases/download/v1.3.1/iptv-player-v1.3.1.apk |
| Rolling latest (rebuilt on every push) | https://github.com/nikitastaf1996/iptv-player/releases/download/latest/iptv-player-latest.apk |
| All releases | https://github.com/nikitastaf1996/iptv-player/releases |

Both point at the current build (arm64-v8a + armeabi-v7a, ~29 MB).

**Signing:** every APK — from CI or from your own `./gradlew` — is signed with
the keystore committed at `android/app/debug.keystore`, certificate
`5f:c1:1e:0e:a2:8e:e2:92:4c:ca:ed:13:cb:67:c7:d1:47:f2:2a:b2:38:39:6d:64:9c:bf:54:1e:a9:59:9e:1b`
(`CN=IPTV Player`). Because that key never changes, installing a new APK over an
existing one keeps your saved playlists and cached channel results instead of
being rejected as a signature mismatch.

It is a debug-grade key, stored in the repo on purpose: this is a personal
sideload app, so there is no secret to back up or rotate. The trade-off is that
anyone could produce an APK with the same signing identity — relevant only if
you'd install a build from an untrusted source. If this ever goes to the Play
Store, replace it with a private key and re-ignore the file.

1. Download the `.apk` on your phone (or transfer it)
2. Tap to install — allow "Install unknown apps" for your browser / file manager if prompted
3. Open **IPTV Player** from the app drawer

The APK is signed with a stable self-owned key, so a new build **installs over the old one** and keeps your saved playlists. Every build is sideloadable but **not Play-Store ready**.

> **One-time note:** builds before v1.3.0 used a throwaway key generated fresh
> on every CI run, so no two were compatible. If you have one of those old
> installs, uninstall it **once**; from v1.3.0 onward every build upgrades in place.

## What's new in v1.3.0

This was a correctness release — the app built fine in CI but misbehaved at runtime.

- **Scan no longer finishes before it starts.** `BackgroundActions.start()` resolves as soon as the service launches; it does *not* await the task. The old code treated it as a completion signal, so the UI immediately reported "Scan done. 0 alive, 0 dead removed", the progress bar vanished, and the Stop button disappeared while the scan was still running. All scan bookkeeping now happens inside the task and is closed out by a single generation-guarded `finishScan()` (regression-tested in `__tests__/App.test.tsx`).
- **Scan is 6× faster per wall-clock second and no longer freezes the UI.** Probes now run through a worker pool, and channel statuses moved out of the channel array into a URL-keyed map that is flushed ~3×/second. The old `setChannels(prev => prev.map(...))` per channel was O(n²) — on a 10,000-channel playlist that's ~100M object copies and an Android ANR.
- **Fewer false "dead" channels.** Each probe now releases its connection (`AbortController` + body cancel) instead of leaving sockets open until the pool exhausts.
- **Export produces a file.** `Share.share({message})` put the playlist in an Intent extra (~1 MB Binder limit) — big playlists failed with `TransactionTooLargeException` and players couldn't open the text blob. A new native `ShareModule` writes to the cache dir and shares a `content://` URI.
- **PiP is usable.** The activity now reports real PiP transitions to JS, which collapses the UI to just the video, and the player uses a `TextureView` (the floating window was black with `SurfaceView` on many devices). Layout uses live window dimensions instead of a module-scope snapshot, so rotation / split-screen no longer stretch the player.
- **Dead channels are hidden, not deleted** after a scan, with a **Show N dead** toggle. Reloading the playlist also restores them.
- **Auto-reopens the last playlist** on app start.
- **Watching a channel marks it alive** (and a stream error marks it dead), so the Random button learns without a full scan.
- **Fixed the two TypeScript errors** that made `npm run lint` fail on `main`, and made the M3U parser survive playlists without a display name (`#EXTINF:-1` with no comma no longer creates a channel named "-1"), names containing commas, `#EXTGRP:` tags, BOM/CRLF files, and non-M3U responses (an HTML error page used to import as "channels").
- **Tests exist and run in CI.** `npm test` previously crashed because `jest` was never installed. 85 tests now cover the parser, status bookkeeping, the scan pool, network helpers, storage and the App component; CI runs typecheck + lint + tests before it builds.
- **Stable signing key** (see the one-time note above).

## Build locally

Requirements: Node 22+, JDK 17+, Android SDK 35 + build-tools 35.0.0 + NDK 27.1.12297006.

```bash
npm ci
npm run lint          # tsc --noEmit + eslint
npm test              # 85 tests

cd android
echo "sdk.dir=/path/to/Android/sdk" > local.properties
keytool -genkeypair -keystore app/debug.keystore -storepass android \
  -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 \
  -validity 10000 -dname "CN=Android Debug,O=Android,C=US"
./gradlew assembleRelease
# app/build/outputs/apk/release/app-release.apk
```

If you delete `android/app/debug.keystore`, Gradle regenerates a different one
and your next APK will no longer upgrade in place — keep it committed.

`assembleRelease` also bundles the JS through Metro, so no `npm start` is needed.

## Continuous integration

`.github/workflows/build-apk.yml` runs on every push to `main`:

1. `npm ci` → `npm run lint` → `npx jest --ci` (a failing check stops the build — no broken APK gets published)
2. Checks the committed keystore is still present, then builds `assembleRelease`
3. Uploads the APK as a workflow artifact, logs its SHA-256 and the signing certificate
4. Publishes **two** GitHub releases: a pinned `vX.Y.Z` (version taken from `package.json`) and the rolling `latest` prerelease

**No repository secrets are required.** The workflow uses the committed
keystore, so the pipeline works from a fresh clone with zero setup.

## Project layout

```
App.tsx                  UI + orchestration (playlist load, scan lifecycle, playback)
src/m3u.ts               M3U parsing / serialization (pure, tested)
src/channels.ts          status map, stats, random pick, filters (pure, tested)
src/scan.ts              probe + concurrent worker pool (pure, tested)
src/net.ts               fetch with timeout + size cap
src/format.ts            relative time, truncation, ETA
src/storage/Storage.ts   AsyncStorage: saved playlists + reachability records
src/native/pip.ts        PiP bridge (setVideoActive, enterPiP, PiP-mode events)
src/native/share.ts      file share with text fallback
android/app/src/main/java/com/iptvplayer/app/
  MainActivity.kt        auto-PiP on Home, PiP-mode callbacks
  PiPModule.kt / ShareModule.kt   legacy native modules (interop layer)
__tests__/               85 Jest tests, including an App component smoke suite
```

## Why React Native (vs. the browser version)

A browser-based HTML player hits CORS on most IPTV stream URLs. React Native uses native `fetch` and ExoPlayer, neither of which enforces browser CORS policy, and HTTP (cleartext) streams work fine.

## Permissions

| Permission | Why |
|---|---|
| `INTERNET` | Fetch playlists and stream video |
| `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_DATA_SYNC` | Run the channel scan in the background as a foreground service |
| `POST_NOTIFICATIONS` | Show the scan progress notification (Android 13+) |
| `WAKE_LOCK` | Keep the CPU awake during long background scans |

PiP needs no permission — it's enabled per-activity via `android:supportsPictureInPicture="true"`.

## Known limits

- Android only (no `ios/` project in this repo)
- Background scan survives the app being minimized or the screen off, but not a process kill — progress is persisted in chunks so a restart resumes from stored results
- Reachability is "the server answered 2xx/3xx"; a server that answers 200 with an error page still counts as alive
- A playlist whose URLs need a rotating token isn't supported

## Tech stack

React Native 0.86 · TypeScript (strict) · react-native-video 6.x (ExoPlayer) · react-native-background-actions 4.x · @react-native-async-storage/async-storage · Jest 29 · Gradle 9 + Android SDK 35
