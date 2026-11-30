# Changelog

## 0.4.2

- **iOS: token when auto-registration is off.** If `firebase.json` sets `messaging_ios_auto_register_for_remote_messages: false`, `setupPush` now registers the device with APNs before calling `getToken`. Before, `getToken` was rejected as "unregistered" and the token stayed `null`. It only registers when the device is not registered yet, so apps with auto-registration on see no change (and no React Native Firebase warning).
- **doctor reads `firebase.json`.** It warns when `messaging_ios_foreground_presentation_options` includes `alert`, `banner` or `list`, which makes iOS show each foreground notification twice (once by iOS, once by the kit); invalid JSON is reported too.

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
