# Changelog

## 0.5.0

### Added

- **Installation ID messaging (React Native Firebase 27+).** React Native Firebase now marks `getToken`, `onTokenRefresh` and `deleteToken` as deprecated in favour of Firebase Installation ID registration, and in an app that opts in those functions reject with `messaging/token-api-disabled`. The kit now detects which mode the app uses and calls the matching functions: `onRegistered` + `register` in `setupPush`, `unregister` in `logout()`, `register` in `refreshToken()`. Apps that have not opted in (the default) behave exactly as before.
- **`onToken(value, { type })`.** A second argument says what the value is: `'token'` or `'installation-id'`. Existing one-argument callbacks keep working.
- TypeScript: `TokenInfo` type, exported from the package root and from `/core`.

### Fixed

- **A failing `onToken` was called twice and retried twice when the same value arrived twice in a row.** With Installation ID messaging this happened on every start of an app that was already registered: the ID is replayed to the new listener and then announced again by `register()`. A value that is already queued, being delivered or waiting for a retry is no longer started a second time. Once the retries are used up, the same value arriving again is offered again.

### Not tested on a device

- The new mode is covered by unit tests with a fake of React Native Firebase only. See "Limits" in the README for what is not confirmed yet.

## 0.4.10

Not tested on a device. Tests are in `test/v0410.test.js`.

### Added

- **`doctor --strict`**: exit code `1` when there are warnings, not only failures. Without the flag nothing changes: warnings still exit `0`. The report is the same with and without it.

### Fixed

- **doctor**: a long report sent to a pipe (`doctor --json | …`, or read by another program) could be cut off, because the command ended the process right after printing. On macOS a 500 KB `--json` report arrived as 64 KB. The command now sets the exit code and lets the process end by itself. Exit codes are the same as before.

### Internal

- CI also runs on Node 24.

## 0.4.9

Fixes from a code review of 0.4.8. Each has a regression test in `test/v049.test.js`. Not tested on a device.

### Fixed

- **`logout()` right after `setupPush` delivered the deleted token.** When `logout()` deleted the token while `setupPush` was still fetching it, `onToken` received the old token after `onTokenRemoved` had run, and `setupPush` resolved with it. A fetch that was running when the token was deleted is now ignored: `onToken` is not called and `setupPush` resolves with `token: null`. `refreshToken()` asks again in the same case.
- **`logout()`: a topic whose unsubscribe failed was still counted as subscribed after the token was deleted.** The next `syncTopics({ topic: true })` then sent nothing, and the device stayed unsubscribed. After a successful token delete no topic counts as subscribed, so the next `syncTopics` sends everything that is wanted. When the token delete fails (or with `deleteToken: false`) nothing changes: the topic stays subscribed and its unsubscribe is retried.
- **`syncTopics()` before `storage` was configured lost the saved topics.** They were never read, and the next save replaced them. Topics are now read the first time a `storage` is there, also after an earlier `syncTopics` call, and merged with what the session has done since.
- **doctor**:
  - `google-services.json` in a product flavor or build type folder (`android/app/src/<name>/`) was reported as missing. With product flavors only the first `applicationId` was compared; now every one is, the check passes when at least one matches, and it says which were compared.
  - `FirebaseApp.configure(options: …)`, `[FIRApp configureWithOptions:…]` and `[FIRApp configureWithName:options:]` were reported as "never calls FirebaseApp.configure()". A commented-out call counted as configured; it no longer does.
  - A background handler reached through `export … from`, through a `.js` specifier that points at a `.ts` / `.tsx` file, or through `@/…`, `~/…` or `src/…` was reported as missing. These are now followed. An import through an alias the check cannot resolve makes a miss a warning, not a failure.
  - A `/*` inside a string in a Gradle file (for example `exclude 'META-INF/*.kotlin_module'`) was read as the start of a comment and could hide the Google services plugin line or the `applicationId`.
  - The "Remote notifications background mode" check skipped every `Info.plist` when the project lived under a folder called `Test` or `Tests`, or when the app's own folder name ended in `Test`. Only test-target folders inside `ios/` (`AppTests`, `AppUITests`) are skipped now.
  - `package.json`, `google-services.json`, `app.json` and `firebase.json` saved with a UTF-8 byte order mark could not be read.

### Docs

- README "Limits": a notification that stays in the tray after a tap reports only its first tap.

## 0.4.8

### Docs

- README links to the step-by-step guide on lightcode.in. No code changes.

## 0.4.7

### Docs

- README links to lightcode.in and hanif-2000.github.io now carry `utm_source=npm` tags, so visits that come from the README can be counted. No code changes.

## 0.4.6

### Docs

- npm homepage now points to the package's card on [hanif-2000.github.io/open-source](https://hanif-2000.github.io/open-source/).
- More search keywords.
- README links to the other packages by the same author. No code changes.

## 0.4.5

### Docs

- README: a real iOS Simulator recording of a cold-start tap (app killed, push sent with `xcrun simctl push`, tap opens the screen named in the payload with its params).
- README "Limits": 0.4.2 also tested on the iOS 18.3 Simulator: foreground message, background tap and cold-start tap, with the right `onOpen` state and screen each time. Still not tested on iOS: a real APNs token, topics and token delete on `logout()`. No code changes.

## 0.4.4

### Docs

- README image at the top: real `doctor` output on a sample project next to a lock-screen mockup of tap-to-navigate. Source in `docs/` (not part of the npm package). No code changes.

## 0.4.3

### Fixed

- **doctor: false POST_NOTIFICATIONS warning.** A project without the permission in its own `AndroidManifest.xml` got a warning even with `@notifee/react-native` installed, whose Android library declares the permission (Gradle merges it into the app manifest). With Notifee in `dependencies` or `devDependencies` the check now passes and says where the permission comes from.

### Added

- **doctor `--platform android|ios`** (and `runDoctor(dir, { platform })`): runs only that platform's native checks; the JS checks always run. Useful in a CI job that builds one platform, or before the other platform is set up. A requested platform without its `android/` or `ios/` folder is a warning; an unknown platform is a usage error (exit code 2).
- doctor now rejects an unexpected extra argument instead of ignoring it.

### Docs

- README "Limits": 0.4.2 tested end to end on an Android 16 emulator (React Native 0.88, React Native Firebase 27.2, Notifee 9.1). iOS is not yet device-tested.

## 0.4.2

Not yet tested on a real device. The fixes below come from an audit of this release against the React Native Firebase 23.7 and Notifee 9.1 sources; each has a regression test in `test/audit.test.js`.

### Fixed

- **iOS: token when auto-registration is off.** If `firebase.json` sets `messaging_ios_auto_register_for_remote_messages: false`, `setupPush` now registers the device with APNs before calling `getToken`. Before, `getToken` was rejected as "unregistered" and the token stayed `null`.
  - The setting is read from React Native Firebase's own copy of `firebase.json` (`messaging.firebaseJson`). When it is `true` or missing, `registerDeviceForRemoteMessages` is never called, so there is no React Native Firebase warning.
  - `setupPush` waits at most 3 seconds for the registration, then resolves with `token: null`; the token goes to `onToken` when it arrives.
- **`usePushNotifications` without `onError` swallowed every runtime error.** It now logs them with `console.error`, as `setupPush` does.
- **`openSettings()` did nothing on iOS** (Notifee's `openNotificationSettings` is Android-only). It now opens the app's page in the Settings app through React Native's `Linking`.
- **The permission prompt held up everything else.** `setupPush` attached its listeners and fetched the token only after the prompt was answered. The prompt is now the last step.
- **Android 13+: `setupPush` showed the permission prompt at every launch** while the status was `denied`. It now asks only while the kit has seen no answer; `repromptWhenDenied: true` restores asking at every launch. See "Changed".
- **`logout()` left the deleted token in place.** The hook's `token` now becomes `null`, `onTokenRemoved()` runs, and the new `refreshToken()` delivers the next token to `onToken`, also when it is the same string.
- **`logout()` forgot topics it could not unsubscribe.** They now stay pending and are retried on the next token or the next `syncTopics`.
- **A `navigate()` (or `isReady()`) that threw on a cold-start retry** escaped from a timer as an uncaught error. It now goes to `onError`.
- **A `storage` adapter configured after the first `getPermission()`** was never read for the Android "blocked" state.
- **A foreground message without any id was shown once per `setupPush` instance.** It is now shown once (matched by content for 5 seconds).
- **doctor**:
  - A background handler registered in a file the entry file imports was reported as missing; a commented-out call counted as registered. The check now follows project imports three levels deep and ignores comments; when the import graph is larger than that, a miss is a warning.
  - The Google services plugin applied through a version-catalog alias, or declared in `android/settings.gradle`, was reported as missing. A commented-out plugin line no longer counts.
- **Types**:
  - `resolveRoute` may return `undefined` (the code always accepted it).
  - `/core` and `/doctor` types now resolve with `moduleResolution: "node"` (`typesVersions`).

### Added

- `refreshToken()`: fetches the FCM token again and passes it to `onToken` of every attached `setupPush`. For the sign-in after `logout()`.
- `onTokenRemoved` option for `setupPush` / `usePushNotifications`.
- `repromptWhenDenied` option for `setupPush` / `usePushNotifications` (Android 13+, default `false`).
- `syncTopics(wanted, { force: true })`.
- A failing `onToken` is retried with the same token after 5 seconds, 30 seconds and 2 minutes.
- Foreground messages on Android: an image React Native Firebase reports as `notification.android.imageUrl` is shown as the large icon and big picture; if it cannot be shown, the notification appears without it.
- **doctor reads `firebase.json`.** It warns when `messaging_ios_foreground_presentation_options` includes `alert`, `banner` or `list`, which makes iOS show each foreground notification twice (once by iOS, once by the kit); invalid JSON is reported too.

### Changed

- **Android 13+:** `setupPush` no longer prompts when notifications are already allowed, or after the user has answered the prompt once. Without a `storage` adapter the answer is remembered for the session only, so each launch asks once.
- `syncTopics` sends only changes to Firebase; topics already in the wanted state are skipped. Use `{ force: true }` for the old behaviour.
- The permission storage key now holds `denied` as well as `blocked` / `askable`; values written by 0.4.0 and 0.4.1 are still understood. The topics key gains an `unsubscribed` list.
- Notifications the kit displays use the FCM message id as their Notifee id, so displaying one message twice replaces it instead of adding a copy.
- Types: `remoteMessage` is `FirebaseMessagingTypes.RemoteMessage` (was `unknown`). `PushNotification.data` is `Record<string, string | object>` (was `Record<string, string>`): on iOS React Native Firebase passes non-string values through.

### Documented, not changed

- iOS: a tap on a notification the kit displayed while the app was in the background is normally reported with `state: 'foreground'`, because Notifee picks its event from the app state one second after the tap. See the README state table.
- Concurrent `requestPermission()` calls share the options of the first call.

## 0.4.1

- README: the testing note moved from the top of the page into Limits.
- npm homepage and README now link to [LightCode](https://lightcode.in).
- No code changes.

## 0.4.0

Not yet tested on a real device. Every change below has a regression test in `test/regressions.test.js`; the tests drive the kit with fake Firebase and Notifee objects.

### Added

- `usePushNotifications(options)` React hook. It sets up push once per mount and tears it down on unmount, including when the unmount happens before setup has finished (React StrictMode). It always calls your latest callbacks. Returns `{ ready, granted, permission, token }`. `react` (>= 16.8) is now a peer dependency.
- `setupPush()` now returns a promise that also has `unsubscribe()`. You can call it before the promise resolves; listeners are then removed as soon as setup reaches them.
- `logout({ deleteToken = true })`: unsubscribes every topic `syncTopics` subscribed, forgets them and deletes the FCM token. It never throws and returns `{ failed, tokenDeleted, tokenError }`.
- `storage` option (`registerBackgroundHandler` / `setupPush`): an AsyncStorage-like `{ getItem, setItem }`. It keeps the synced topics and the Android 13+ "blocked" permission state across launches.
- `iosSound` option: notifications the kit displays on iOS now play `'default'`; pass a file name to change it or `null` to silence them.
- `onError` option for `registerBackgroundHandler`.
- `pendingOpenMaxAgeMs` option for `setupPush` (default 60 s) and the `PENDING_OPEN_MAX_AGE_MS` export.
- Type definitions for `rn-firebase-notifications-kit/core` and `rn-firebase-notifications-kit/doctor`; `./package.json` is exported.

### Fixed

- **Listener leak and duplicate foreground notifications.** The 0.3.0 README example kept `unsubscribe` from `.then(...)`. When the cleanup ran before setup finished, as it does in StrictMode, the first set of listeners leaked and every foreground message was shown twice.
- **One instance's `unsubscribe()` stopped tap delivery for every other instance.** Each `setupPush` instance now has its own open handler. The newest attached instance receives taps, and an older one takes over when it leaves.
- **Queued taps could be replayed much later.** Taps that arrive while no instance is attached are now replayed once, only to the next instance, and only if younger than `pendingOpenMaxAgeMs`.
- **Firebase not configured** (or any other native error):
  - `setupPush` used to reject without calling `onError`, and `registerBackgroundHandler` threw at the top of `index.js`.
  - Both now report the error to `onError`, or `console.error` when there is none.
  - The kit sets up whatever it still can. `setupPush` rejects only for invalid options.
- **Errors in user callbacks.**
  - A failing async `onToken` or `onNotification` used to become an unhandled promise rejection; it now goes to `onError`.
  - A failing background `onMessage` no longer stops the notification from being shown.
- **Token order.**
  - `onToken` calls are now serialized: a returned promise is awaited before the next call.
  - The same token is not passed twice in a row, and a token overtaken by a newer one before its turn is skipped.
  - A token refresh that arrives during `getToken()` now wins over the `getToken()` result.
  - `onTokenRefresh` is subscribed before `getToken()` is called.
- **`getPermission()` on Android 13+** never returned `'blocked'`, even after the prompt answered "never ask again". It now returns the remembered answer. Android cannot report a blocked prompt without showing it (see README, Permissions).
- **Concurrent `requestPermission()` calls** (for example from a StrictMode double mount) now share one prompt. A `setupPush` that was cancelled before it got there no longer prompts.
- **`syncTopics`**:
  - It now unsubscribes topics it subscribed earlier that are missing from `wanted`.
  - Calls are serialized and the newest call wins; calls overtaken before they start resolve with `skipped: true`.
  - Failed topics are retried when the next FCM token arrives.
- **`onOpen` returning a promise of `false`** (an `async` handler) still navigated. Navigation is now skipped.
- **Notifications the kit displayed on iOS** had no sound.

### Changed

- `syncTopics` resolves to `{ failed, skipped }` (was `{ failed }`).
- `SetupPushResult.permission` is `null` when reading the permission failed; the error goes to `onError`.
- `onToken` is now called asynchronously, after `setupPush` has attached its listeners, instead of synchronously inside `setupPush`.
- An invalid channel `importance` is now reported when the options are passed, not when the first channel is created.

### Migrating from 0.3.0

Replace the `useEffect` + `setupPush().then(...)` pattern with `usePushNotifications(options)`, or with:

```js
useEffect(() => {
  const push = setupPush(options);
  return () => push.unsubscribe();
}, []);
```

## 0.3.0

- Topic subscriptions: `subscribeToTopic`, `unsubscribeFromTopic`, `syncTopics`.

## 0.2.x

- `decorate` and `onEvent` extension points; README Pro section.
