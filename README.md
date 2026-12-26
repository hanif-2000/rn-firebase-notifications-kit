# rn-firebase-notifications-kit

---

> ### 💼 Built by Hanif Mohammad — React Native & full-stack developer
> **Top Rated Plus on Upwork · 100% Job Success.** Need a React Native / Expo app built, fixed, or shipped reliably?
>
> **[→ Hire me on Upwork](https://www.upwork.com/freelancers/~01b46f78c173c3ba9b)**  ·  **[→ Portfolio](https://hanif-2000.github.io?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit)**  ·  **[→ LightCode](https://lightcode.in?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit)**
>
> **🛠 Set it up for me:** push notifications not arriving, or not opening the right screen? I'll set up or fix push in your app at a fixed price (from $99), usually within 48 hours. **[Message me on Upwork](https://www.upwork.com/freelancers/~01b46f78c173c3ba9b)**.
>
> Found this tool useful? Please **⭐ the repo** or **[sponsor on GitHub ❤](https://github.com/sponsors/hanif-2000)** — it keeps these tools maintained.

---

Firebase push notifications for React Native in **two calls**: foreground, background and killed state, Android channels, permissions on both platforms, and **tap-to-navigate** — plus a `doctor` command that checks your native setup.

![doctor output on a sample project, and a lock-screen mockup of tap-to-navigate](https://raw.githubusercontent.com/hanif-2000/rn-firebase-notifications-kit/main/docs/demo.png)

<sub>Left: real `doctor` output on a sample project. Right: a mockup of the lock screen, not a device screenshot.</sub>

<p align="center"><img src="https://raw.githubusercontent.com/hanif-2000/rn-firebase-notifications-kit/main/docs/cold-start-ios.gif" width="300" alt="iOS Simulator: the app is closed, a push arrives, a tap opens the Order #42 screen"></p>

<p align="center"><sub>A real recording on the iOS Simulator (iPhone 16 Pro, iOS 18.3, release build). The app is killed, the push is sent with <code>xcrun simctl push</code>, and the tap cold-starts the app straight to the screen named in the payload with its params (<code>{"orderId":42}</code>). Trimmed: the pause before the tap is cut out.</sub></p>

```js
// index.js — above AppRegistry.registerComponent
import { registerBackgroundHandler } from 'rn-firebase-notifications-kit';

registerBackgroundHandler({
  channels: [
    { id: 'orders', name: 'Orders' },
    { id: 'chat', name: 'Chat', sound: 'chat', vibration: true },
    { id: 'offers', name: 'Offers', importance: 'low' },
  ],
});
```

```js
// App.js
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { usePushNotifications } from 'rn-firebase-notifications-kit';

const navigationRef = createNavigationContainerRef();

export default function App() {
  usePushNotifications({
    navigationRef,                                            // tap → opens data.screen
    onToken: (token) => api.saveDeviceToken(token),           // now, and on every change
    onNotification: (n) => console.log('arrived', n.title),   // app is open
    onError: (error) => console.warn(error),                  // anything that went wrong
  });

  return <NavigationContainer ref={navigationRef}>{/* screens */}</NavigationContainer>;
}
```

The hook sets everything up once per mount and removes it on unmount — also when the component unmounts before setup has finished, so React StrictMode's double mount leaves exactly one set of listeners. It always calls the latest callbacks you pass, so inline functions are fine.

Not using the hook? `setupPush()` returns a promise that you can cancel before it resolves:

```js
useEffect(() => {
  const push = setupPush({ navigationRef, onToken: saveToken });
  return () => push.unsubscribe(); // safe even if setup has not finished yet
}, []);
```

Do **not** store `unsubscribe` from inside `.then(...)` and call it in the cleanup: if the cleanup runs first, the listeners leak (this was the 0.3.0 README example).

It is a thin layer over [React Native Firebase Messaging](https://rnfirebase.io/messaging/usage) and [Notifee](https://notifee.app). You still install and configure those; this package wires them together correctly.

**Want the full walkthrough?** Read the guide: [React Native Firebase push notifications: foreground, background and killed state, and opening the right screen on tap](https://lightcode.in/blog/react-native-firebase-push-notifications-foreground-background-killed?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit).

## Why

Getting a push notification to work in every app state usually means learning these one bug at a time:

- FCM **does not show anything** while the app is in the foreground. You have to display it yourself.
- The background handler must be registered **at the top of `index.js`**. Inside a component it never runs when the app is killed.
- A tap is reported by **four different APIs** depending on who displayed the notification and what state the app was in — and sometimes by two of them at once.
- Android 13+ needs a runtime permission, Android 8+ needs a channel, and the FCM token changes over time.

- After a cold start the tap arrives **before your navigator exists**, so navigating straight away does nothing.

This package handles all of that.

## What it does in each state

| App state | Message arrives | User taps it |
|---|---|---|
| **Foreground** | `onNotification` runs, and a notification is shown (FCM shows none itself) | `onOpen(n, { state: 'foreground' })` |
| **Background** | Shown by the OS, or by this kit for data-only messages | `onOpen(n, { state: 'background' })` |
| **Killed** | Shown by the OS, or by this kit for data-only messages | App starts, then `onOpen(n, { state: 'quit' })` |

Each tap is delivered **once**, even when two native APIs report it (taps without any message id are de-duplicated by their content for 5 seconds).

One exception to the `state` column, on iOS only: a tap on a notification **this kit displayed** (a data-only message, or a foreground message) while the app was in the background is normally reported as `'foreground'`. Notifee chooses between its foreground and background event from the app state one second after the tap, and by then the app is active. Taps on notifications the OS displayed are not affected.

Who receives a tap:

- With several `setupPush()` instances attached, the **newest** one receives taps. When it unsubscribes, the next newest takes over; one instance unsubscribing never cuts off another.
- A tap that arrives while **no** instance is attached (for example a background-event tap before your UI mounts) is queued. The next instance that attaches receives it **once**, and only if it is younger than `pendingOpenMaxAgeMs` (default 60 seconds); older queued taps are dropped so a later screen never jumps to a stale notification.
- The tap that launched the app from the killed state is read by `setupPush` itself, so it does not depend on the queue.

Every callback receives the same shape:

```ts
{ id, title, body, data, channelId, hasNotificationPayload }
```

## Navigation on tap

Pass your React Navigation ref and send the destination in the message data:

```json
"data": { "screen": "Order", "params": "{\"orderId\":42}" }
```

A tap then calls `navigationRef.navigate('Order', { orderId: 42 })` — in every app state. FCM data values are always strings, so `params` is a JSON string. After a cold start the kit waits (up to 10 seconds) for the navigator to be ready before navigating.

To decide the route yourself, or to stop navigation for a particular tap:

```js
setupPush({
  navigationRef,
  resolveRoute: (n) => (n.data.orderId ? { name: 'Order', params: { id: n.data.orderId } } : null),
  onOpen: (n, { state }) => {
    analytics.track('push_open', { id: n.id, state });
    if (!isLoggedIn()) return false; // skip automatic navigation for this tap
  },
});
```

Not using React Navigation? Leave `navigationRef` out and handle the tap in `onOpen`.

## Channels (Android)

Define your channels once, in `registerBackgroundHandler`. They are all created on first launch, so users see them in system settings straight away, and `setupPush` reuses them.

| Field | Description |
|---|---|
| `id`, `name` | Required. `name` is what the user sees in settings. |
| `importance` | `'min'`, `'low'`, `'default'` or `'high'` (default `'high'`: makes a sound and shows a heads-up). |
| `sound` | File name in `android/app/src/main/res/raw`, without the extension. |
| `vibration` | `true` / `false`. |
| `description`, `smallIcon` | Shown in settings / used for notifications on this channel. |

A message picks its channel with `data.channelId`. With no `channelId`, or an unknown one, it goes to the default channel — the first in the list, or `defaultChannel`. `smallIcon` and `color` next to `channels` apply to every channel.

Android does not let an app change a channel's importance or sound after it is created; that is an OS rule. To change them, use a new channel id. iOS has no channels, so this section does not apply there.

## Permissions

`setupPush` asks for permission by default and tells you where things stand. The prompt is the **last** step of setup: listeners are attached and the token is fetched first, so nothing waits for the user's answer.

```js
const { permission } = await setupPush({ /* ... */ });
// { status: 'granted' | 'provisional' | 'denied' | 'blocked' | 'undetermined', granted, canAsk }
```

| Status | Meaning | What to do |
|---|---|---|
| `granted` | Notifications are allowed. | — |
| `provisional` | iOS quiet delivery: goes to Notification Center, no banner or sound. | Call `requestPermission()` later to ask for full access. |
| `undetermined` | iOS has not asked yet. | Call `requestPermission()`. |
| `denied` | Android 13+: not allowed yet, the prompt can still be shown. | Call `requestPermission()`. |
| `blocked` | The OS will not show the prompt again. | Explain why, then `openSettings()`. |

Ask at a better moment than app start:

```js
import { getPermission, requestPermission, openSettings } from 'rn-firebase-notifications-kit';

await setupPush({ requestPermission: false /* ... */ });   // attach everything, do not prompt yet

// later, e.g. after the user places their first order
let permission = await getPermission();
if (permission.canAsk) permission = await requestPermission();
if (permission.status === 'blocked') showBanner({ onPress: () => openSettings() });
```

What happens on each platform:

- **iOS** — one system prompt, ever. `requestPermission({ provisional: true })` (or `setupPush({ requestPermission: { provisional: true } })`) skips the prompt and delivers quietly. Other flags: `alert`, `badge`, `sound`, `criticalAlert`, `carPlay`, `announcement`.
- **Android 13+** — the runtime `POST_NOTIFICATIONS` prompt. After the user declines twice Android stops showing it and the status becomes `blocked`.
  - `setupPush` shows the prompt only while the kit has seen **no answer** yet. After the user answered once, later `setupPush` calls only read the state; call `requestPermission()` yourself at a better moment for the second ask. The answer is remembered for the session, and across app launches when you pass a `storage` adapter (see [Storage](#storage)) — without `storage`, each launch asks once until the permission is granted or blocked.
  - `setupPush({ repromptWhenDenied: true })` asks at every launch instead, until the permission is granted or blocked.
  - When notifications are already allowed, `setupPush` does not call the prompt at all.
- **Android 12 and older** — there is no prompt; notifications are on unless the user turned them off in settings (`blocked`).

`requestPermission()` calls made at the same time share one prompt, and the options of the first call.

`openSettings()` opens the app's notification settings on Android (or one channel's, with a channel id) and the app's page in the Settings app on iOS.

**Android 13+: what `getPermission()` can and cannot know.** Android offers no way to ask "has the user blocked the prompt?" without showing it: React Native's `PermissionsAndroid.check()` only answers granted / not granted, and the "never ask again" answer only comes back from `request()`. So the kit remembers what the last prompt answered:

- After `requestPermission()` returned `blocked`, `getPermission()` also returns `blocked` — for the rest of the session, and across app launches when you pass a `storage` adapter (see [Storage](#storage)).
- A `storage` adapter that is configured after the first `getPermission()` call is still read.
- If the app never prompted (or the remembered answer is gone, e.g. after a reinstall without storage), `getPermission()` returns `denied` with `canAsk: true`. When the prompt is in fact blocked, the next `requestPermission()` returns `blocked` at once, without showing anything — so always check its result, as in the example above.

### When permission is granted but nothing arrives (Android)

```js
import { getRestrictions, openBatterySettings, openPowerManagerSettings, openSettings } from 'rn-firebase-notifications-kit';

const r = await getRestrictions();
// { batteryOptimized: true, powerManager: { manufacturer: 'xiaomi', model: '...' }, blockedChannels: ['offers'] }

if (r.powerManager) openPowerManagerSettings();     // Xiaomi, Oppo, Vivo, Huawei: allow the app to run in the background
else if (r.batteryOptimized) openBatterySettings();
if (r.blockedChannels.length) openSettings(r.blockedChannels[0]); // the user switched this channel off
```

## Topics

Send one message to everyone interested in something, without storing tokens per topic:

```js
import { subscribeToTopic, unsubscribeFromTopic, syncTopics, logout, refreshToken } from 'rn-firebase-notifications-kit';

await subscribeToTopic('offers');
await unsubscribeFromTopic('offers');

// Match a settings screen in one call; failures are returned, not thrown
const { failed } = await syncTopics({ offers: true, news: false });

// On sign-out: unsubscribe what syncTopics() subscribed and delete the FCM token
await logout();

// On the next sign-in: get a token again; it goes to onToken
await refreshToken();
```

How `syncTopics` behaves:

- It remembers what it subscribed. A topic it subscribed earlier that is **missing** from the next `wanted` object is unsubscribed, so `syncTopics({ offers: true })` after `syncTopics({ offers: true, news: true })` unsubscribes `news`. Topics you manage yourself with `subscribeToTopic` are not touched.
- Calls run **one at a time** and the **newest call wins**: a call that is overtaken by a newer one before it starts is skipped and resolves with `skipped: true`.
- Only **changes** are sent to Firebase. A topic that an earlier `syncTopics` call already put in the wanted state is left alone, so calling it with the same object again makes no network calls. `syncTopics(wanted, { force: true })` sends every topic again, for when the subscriptions may have changed behind its back (for example after you deleted the token yourself).
- A topic that fails (offline, or no FCM token yet — on iOS a topic change needs one) is returned in `failed` and **retried automatically** when the next FCM token arrives in `setupPush`. Invalid names are returned but not retried.
- What it subscribed is kept in memory, and across launches when you configure [storage](#storage). A `storage` that is configured after the first `syncTopics` call is still read: what an earlier launch saved is merged with what this session has done since.

`logout()` unsubscribes every topic `syncTopics` subscribed, forgets them, and deletes the FCM token (`logout({ deleteToken: false })` keeps it). It never throws; it returns `{ failed, tokenDeleted, tokenError }`.

- A topic that could not be unsubscribed (offline) is returned in `failed` and is **not** forgotten: it is retried when the next FCM token arrives and on the next `syncTopics` call.
- When the token was deleted, its topic subscriptions went with it, so no topic counts as subscribed any more: the next `syncTopics` sends everything that is wanted, also a topic whose unsubscribe failed during this `logout()`.
- When the token was deleted, every attached `setupPush` forgets it: `onTokenRemoved()` runs and the hook's `token` becomes `null`. A token fetch that was still running (a `logout()` right after `setupPush`) is ignored: `onToken` does not receive the deleted token and `setupPush` resolves with `token: null`.
- Nothing fetches a new token by itself after that. Call `refreshToken()` when the next user signs in: it asks Firebase for the current token, passes it to `onToken` of every attached `setupPush` and resolves with it (it rejects when Firebase cannot provide one).
- Unmount or unsubscribe `setupPush` first if you do not want `onToken` to receive a token Firebase may issue after deletion.

On your server, send to the topic name instead of a token. Topic names may use letters, numbers and `- _ . ~ %`.

## Storage

Pass any AsyncStorage-like object (`getItem(key)`, `setItem(key, value)`, sync or async) once, in `index.js`:

```js
import AsyncStorage from '@react-native-async-storage/async-storage';

registerBackgroundHandler({ channels: [/* ... */], storage: AsyncStorage });
```

The kit stores two small keys: the topics `syncTopics` subscribed and unsubscribed (`rn-firebase-notifications-kit:topics`) and what the Android 13+ prompt last answered (`rn-firebase-notifications-kit:android-permission`). Without `storage` both live in memory for the current session only. Passing `storage` to `setupPush` / `usePushNotifications` instead works too: both keys are read the first time they are needed after a storage is there, also when `getPermission()` or `syncTopics()` ran before it. For MMKV, wrap it: `{ getItem: (k) => mmkv.getString(k) ?? null, setItem: (k, v) => mmkv.set(k, v) }`.

## Installation ID messaging

React Native Firebase 27 added a second way to register a device with FCM: the Firebase Installation ID (`register` / `onRegistered` / `unregister`). Its docs now mark the FCM token functions (`getToken`, `onTokenRefresh`, `deleteToken`) as deprecated. An app uses one or the other: the new way is **off by default**, and once you [opt in](https://rnfirebase.io/messaging/migrating-to-installation-id) the token functions reject.

The kit works in both modes and finds out by itself which one your app uses. Your code stays the same:

```js
usePushNotifications({
  onToken: (value, { type }) => api.saveDevice(value, type), // type: 'token' or 'installation-id'
});
```

| | FCM tokens (default) | Installation ID (opted in) |
|---|---|---|
| `onToken(value, { type })` | the FCM token, `type: 'token'` | the Installation ID, `type: 'installation-id'` |
| `setupPush` | `getToken` + `onTokenRefresh` | `onRegistered` + `register` |
| `logout()` | `deleteToken` | `unregister` |
| `refreshToken()` | `getToken` | `register`, then reads the ID |

What to know before you opt in:

- Your server has to send to Installation IDs. Store the ID where you stored the token; `type` tells the two apart while old app versions are still in use.
- `register()` returns nothing: the ID arrives through a listener. `setupPush` and `refreshToken()` resolve with `token: null` when it had not arrived yet (`refreshToken()` waits up to 3 seconds), and it goes to `onToken` when it does.
- On iOS the device still has to be registered with APNs. That part is unchanged, including the `messaging_ios_auto_register_for_remote_messages: false` case.
- Retries, de-duplication and ordering of `onToken` calls work the same for IDs as for tokens.
- **Tested on an Android emulator, not on iOS and not on a physical device.** See [Limits](#limits) for what was run and what was not.

## Errors

Every runtime error — Firebase not configured, a token that could not be fetched, a failing `onToken` / `onOpen` / `onNotification` (sync or async), a display that failed, a `navigate()` that threw — goes to `onError`. Without `onError` it is logged with `console.error`, with `setupPush` and with the hook; nothing is swallowed silently.

- `setupPush` rejects **only** for invalid options (an unknown channel importance, a `defaultChannel` that is not a channel, a bad `storage`). Everything else resolves, with what could be set up.
- `registerBackgroundHandler` never takes down app launch for a native problem such as a missing Firebase app: it logs the error (and passes it to its own `onError`) and still registers the Notifee background handler. Invalid options still throw, so you see them in development.
- `onToken` calls run one at a time (a returned promise is awaited), the same token is never passed twice in a row, and a token that was overtaken by a newer one before its turn is skipped — a slow save of an old token cannot land after the new one.
- When `onToken` throws or rejects (your server could not be reached), the error goes to `onError` and the same token is offered again after 5 seconds, 30 seconds and 2 minutes. After that it is offered again on the next token refresh or the next `setupPush`.

## Install

```bash
npm install rn-firebase-notifications-kit @react-native-firebase/app @react-native-firebase/messaging @notifee/react-native
cd ios && pod install
```

Then follow the native setup for [React Native Firebase](https://rnfirebase.io/#installation) (add `google-services.json` / `GoogleService-Info.plist`, enable the Push Notifications capability and upload an APNs key in the Firebase console), and check it:

```bash
npx rn-firebase-notifications-kit doctor
```

## doctor

Reads your project files and reports what is missing. It does not build anything or need Xcode or the Android SDK.

```
rn-firebase-notifications-kit doctor · /work/my-app

✖ Firebase Messaging and Notifee are installed
    Missing: @notifee/react-native
    fix: npm install @notifee/react-native
✔ Background handler is registered in the entry file
✔ android/app/google-services.json exists
✔ google-services.json matches the app id
✔ Google services Gradle plugin is applied
✔ POST_NOTIFICATIONS permission is declared
✔ GoogleService-Info.plist exists
✔ Push Notifications capability is enabled
! Remote notifications background mode is on
    Without it iOS does not wake the app for data-only (silent) messages.
    fix: Xcode → Signing & Capabilities → Background Modes → Remote notifications
✔ Firebase is configured in AppDelegate

8 passed · 1 failed · 1 warning
```

| Option | Description |
|---|---|
| `doctor [dir]` | Project root to check (default: current directory) |
| `--platform android\|ios` | Run only that platform's checks (default: both), e.g. in a CI job that builds one platform |
| `--strict` | Exit `1` when there are warnings too, not only failures |
| `--json` | Machine-readable output |
| `-v`, `--version` | Print the version |
| `-h`, `--help` | Show help |

With a `firebase.json` in the project root, `doctor` also reads its React Native Firebase settings: it warns when `messaging_ios_foreground_presentation_options` includes `alert`, `banner` or `list`, because iOS then shows its own banner for foreground messages and `setupPush` (with `showInForeground`) shows a second one.

The permission check passes when `POST_NOTIFICATIONS` is missing from your `AndroidManifest.xml` but `@notifee/react-native` is installed: Notifee's Android library declares it, and Gradle merges it into the app manifest at build time.

The background-handler check reads the entry file and the project files it imports or re-exports (`export … from`), three levels deep, ignoring comments, so a handler registered in an imported module such as `./src/push` counts. Imports through `@/…`, `~/…` or `src/…` are looked up in the project root and in `src/`. When no handler was found and something could not be read — the import graph is larger than three levels, or an import goes through an alias the check cannot resolve — the check is a warning instead of a failure.

The `google-services.json` check also finds the file per product flavor or build type (`android/app/src/<name>/google-services.json`). With product flavors, every `applicationId` in `android/app/build.gradle` is compared with the apps in the file(s): the check passes when at least one matches and says which were compared. The Gradle check also recognises the plugin when it is declared in `android/settings.gradle` or applied through a version-catalog alias (`alias(libs.plugins.google.services)` with a matching entry in `android/gradle/libs.versions.toml`); an alias it cannot match is a warning.

Exit code `0` when nothing failed, `1` when at least one check failed, `2` for a usage error — so it can run in CI. Warnings do not change the exit code; with `--strict` a warning also gives `1`, for a CI job that should stop on anything the doctor reports. Bare React Native and prebuilt Expo projects are checked through `android/` and `ios/`; managed Expo projects through `app.json`.

## Sending messages

What your server sends decides who displays the notification.

**Notification + data** — the simplest and most reliable. The OS displays it in background and killed state; this kit displays it in the foreground.

```json
{
  "message": {
    "token": "<device token>",
    "notification": { "title": "Order shipped", "body": "Arriving Friday" },
    "data": { "screen": "Order", "params": "{\"orderId\":42}", "channelId": "orders" }
  }
}
```

When such a message arrives in the foreground on Android and React Native Firebase reports an image for it (`remoteMessage.notification.android.imageUrl`), the kit shows that image as the large icon and big picture. If Notifee cannot show the image, the notification is shown without it.

**Data-only** — this kit displays it in every state, using `data.title` and `data.body`. Send it with high priority or Android may delay it.

```json
{
  "message": {
    "token": "<device token>",
    "data": { "title": "Order shipped", "body": "Arriving Friday", "screen": "Order", "params": "{\"orderId\":42}", "channelId": "orders" },
    "android": { "priority": "high" },
    "apns": { "headers": { "apns-priority": "5" }, "payload": { "aps": { "content-available": 1 } } }
  }
}
```

A data-only message with no `title` and no `body` is treated as silent: your callbacks run and nothing is shown.

## API

### `registerBackgroundHandler(options?)`

Call once in `index.js`, before `AppRegistry.registerComponent`.

| Option | Default | Description |
|---|---|---|
| `channels` | `[{ id: 'default', name: 'General' }]` | Android channels. See [Channels](#channels-android). |
| `defaultChannel` | first channel | Channel for messages that name none. |
| `smallIcon`, `color` | — | Android small icon resource name and accent colour for every notification. |
| `decorate(n, payload)` | — | Change the Notifee payload before display (image, actions, style). Return the new payload. |
| `onEvent(event, { state, notification })` | — | Receives every Notifee event, e.g. action-button presses and dismissals. |
| `display` | `true` | Show data-only messages as notifications. |
| `onMessage(n, remoteMessage)` | — | Runs for every background / killed-state message, before it is displayed. Keep it short; Android gives a headless task limited time. If it throws, the notification is still shown. |
| `onError(error)` | logs | Firebase / Notifee errors and errors from `onMessage`. |
| `iosSound` | `'default'` | Sound for notifications this kit displays on iOS; `null` for silent. `decorate` can still change it per notification. |
| `storage` | — | AsyncStorage-like object; see [Storage](#storage). |

### `usePushNotifications(options?)` → `{ ready, granted, permission, token }`

React hook around `setupPush`, with the same options. Setup runs once per mount; callbacks always use the latest function you passed (other options are read at mount). `token` updates when the FCM token changes.

### `setupPush(options?)` → `Promise<{ granted, permission, token, unsubscribe }>` with `.unsubscribe()`

Call after the app mounts, or use the hook. The returned promise has its own `unsubscribe()`, which you can call before it resolves.

| Option | Default | Description |
|---|---|---|
| `onNotification(n, remoteMessage)` | — | A message arrived while the app is in the foreground. |
| `onOpen(n, { state })` | — | The user tapped a notification. `state` is `'foreground'`, `'background'` or `'quit'`. Return `false` (or a promise of `false`) to skip automatic navigation. |
| `navigationRef` | — | React Navigation container ref. A tap opens `data.screen` with `data.params`. |
| `resolveRoute(n, { state })` | reads `data.screen` / `data.params` | Return `{ name, params }`, or `null` to stay put. |
| `onToken(token, { type })` | — | The FCM token, now and whenever it changes. Calls are serialized, de-duplicated and retried when they fail; see [Errors](#errors). With [Installation ID messaging](#installation-id-messaging) the value is the Installation ID and `type` is `'installation-id'`. |
| `onTokenRemoved()` | — | `logout()` deleted the token (or unregistered the Installation ID). See [Topics](#topics). |
| `onError(error)` | logs | Every runtime error, including Firebase not being configured and your own callbacks failing. |
| `requestPermission` | `true` | `true` asks during setup (as its last step), `false` only reads the current state, an object passes iOS options such as `{ provisional: true }`. On Android 13+ setup asks only while no answer is known; see [Permissions](#permissions). |
| `repromptWhenDenied` | `false` | Android 13+: `true` shows the prompt at every `setupPush` until the permission is granted or blocked. |
| `showInForeground` | `true` | Show a notification for foreground messages. A message is shown once even if several instances are attached (messages without any id are matched by their content for 5 seconds). |
| `pendingOpenMaxAgeMs` | `60000` | How old a queued tap may be and still be delivered. See [What it does in each state](#what-it-does-in-each-state). |

`granted` is `false` when the user declined. Listeners are still attached, so data messages keep arriving on Android.

On iOS, if `firebase.json` sets `messaging_ios_auto_register_for_remote_messages` to `false`, `setupPush` registers the device with APNs before asking for the token (otherwise React Native Firebase rejects `getToken` as "unregistered"). It reads the setting from React Native Firebase's own copy of `firebase.json`; when the setting is `true` or missing, `setupPush` never calls `registerDeviceForRemoteMessages`. APNs can take several seconds to answer, so `setupPush` waits at most 3 seconds for the registration: after that it resolves with `token: null`, and the token goes to `onToken` when it arrives.

### Other functions

| Function | Returns |
|---|---|
| `getPermission()` | `{ status, granted, canAsk }` without prompting |
| `requestPermission(iosOptions?)` | `{ status, granted, canAsk }` after prompting |
| `openSettings(channelId?)` | Opens the app's notification settings, or one channel's (Android); the app's page in Settings (iOS) |
| `getRestrictions()` | `{ batteryOptimized, powerManager, blockedChannels }` (Android) |
| `openBatterySettings()`, `openPowerManagerSettings()` | Open the matching Android settings screen |
| `subscribeToTopic(topic)`, `unsubscribeFromTopic(topic)` | Manage this device's FCM topic subscriptions |
| `syncTopics({ topic: boolean }, { force? })` | Match subscriptions to the object; returns `{ failed, skipped }`. See [Topics](#topics). |
| `logout({ deleteToken? })` | Unsubscribes synced topics and deletes the FCM token (or unregisters, with Installation ID messaging); returns `{ failed, tokenDeleted, tokenError }` |
| `refreshToken()` | Fetches the FCM token again (or registers again and reads the Installation ID) and passes it to `onToken` (unless `onToken` already has that value); resolves with it |

TypeScript types are included, also for `rn-firebase-notifications-kit/core` (the platform-free core, e.g. for tests) and `rn-firebase-notifications-kit/doctor`; the sub-paths resolve with `moduleResolution` `bundler`, `node16` and the older `node`. `remoteMessage` is typed as React Native Firebase's `RemoteMessage`.

## Pro

The free kit gets push working in every app state. **Pro** adds what most apps build next:

- **Notification inbox** — saved history with read / unread state, a ready `<InboxScreen />` and a `useInbox()` hook
- **Rich notifications** — images, action buttons, inline reply and chat-style stacking
- **Server code** — a Node.js sender with auth, retry, dead-token cleanup and bulk sends
- **Preferences, quiet hours, badges, scheduled reminders, grouping and delivery / open tracking**

Pro is a private repository for monthly sponsors: **$15 a month** on GitHub Sponsors, unlimited apps, every update while you sponsor, and versions you received stay yours. **[Get Pro →](https://github.com/sponsors/hanif-2000)**

## Limits

- **Tested on an Android emulator and the iOS Simulator, not yet on physical devices.** 0.4.2 was run end to end with React Native 0.88, React Native Firebase 27.2 and Notifee 9.1 (the runtime code is unchanged through 0.4.4).
  - **Android 16 emulator (Google APIs image):** a foreground message shown and tapped, a background tap and a killed-state (cold start) tap each opening the right screen, topic sync, `logout()` and `refreshToken()`, no repeat prompt after "Don't allow", and one listener under `StrictMode`.
  - **iOS 18.3 Simulator (iPhone 16 Pro, Xcode 27):** pushes sent with `xcrun simctl push`. A foreground message reached `onNotification` and showed one banner. A background tap and a cold-start tap each reported the right `onOpen` state (`background`, `quit`) and opened the right screen with its params.
  - **Not yet tested on iOS:** a real APNs token, topics and token delete on `logout()`. A real token needs push-enabled signing (a paid Apple developer account), which this test setup did not have, so these are covered only by unit tests with mocks.

  Device reports are welcome as [issues](https://github.com/hanif-2000/rn-firebase-notifications-kit/issues).
- **Installation ID messaging has been run on an Android emulator only.** 0.5.0 was run on an Android 16 emulator (Google APIs image) with React Native 0.88, React Native Firebase 27.2 and Notifee 9.1, with `messaging_installation_id_enabled` set to `true` in `firebase.json`. `onToken` received the Installation ID with `type: 'installation-id'` on the first launch and once on each later launch of the already registered app; `syncTopics()` reported no failure; `logout()` unregistered, and `refreshToken()` registered again and returned the ID. **Not tested:** delivery of a message sent to an Installation ID or to a topic in this mode (that needs a server sending to Installation IDs), iOS, and physical devices. If you opt in, please [report](https://github.com/hanif-2000/rn-firebase-notifications-kit/issues) what you see.
- **A notification that stays in the tray reports its tap once.** A tap is remembered by its message id so that two native APIs reporting it do not produce two `onOpen` calls. If you keep a notification on screen after a tap (`decorate` with `android.autoCancel: false` or `ongoing: true`), a second tap on that same notification in the same app session is not reported. Notifications with the default settings disappear when tapped, so they are not affected.
- **It cannot do the native setup for you.** You still need a Firebase project, the config files and an APNs key. `doctor` finds what is missing in your files; it cannot see your Firebase console.
- **Delivery is up to the OS.** iOS does not deliver data-only messages to an app the user force-quit, and throttles silent pushes. Some Android phones (Xiaomi, Oppo, Vivo and others) stop background apps unless the user exempts them. Use a notification payload for anything the user must see.
- **Not for Expo Go.** Firebase Messaging and Notifee contain native code; use a development build.
- Local/scheduled notifications, badges and rich media are not part of the free kit (they are in [Pro](#pro)), and you can always call Notifee or Firebase Messaging directly alongside it.

This is an independent open-source project. It is not affiliated with or endorsed by Google, Firebase or Notifee.

## More packages by Hanif Mohammad

- [rn-16kb-check](https://www.npmjs.com/package/rn-16kb-check) — Check APK/AAB builds for Google Play's 16 KB page size requirement and name the package behind each failing library. Also [runs in the browser](https://lightcode.in/tools/16kb-check?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit).
- [rn-privacy-manifest-check](https://www.npmjs.com/package/rn-privacy-manifest-check) — Find which packages use Apple's required-reason APIs and check your PrivacyInfo.xcprivacy declares them.
- [eas-config-check](https://www.npmjs.com/package/eas-config-check) — Catch Expo / EAS config mismatches (projectId, bundle IDs, updates URL) before they break a build. Also [runs in the browser](https://lightcode.in/tools/eas-config-check?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit).
- [use-timezone-overlap](https://www.npmjs.com/package/use-timezone-overlap) — A React / React Native hook that shows your working hours in the visitor's time zone.
- [react-native-step-loader](https://www.npmjs.com/package/react-native-step-loader) — A blocking modal for multi-step async work, with progress, slow-step warnings and retry from the failed step.

All packages, with download counts: [hanif-2000.github.io/open-source](https://hanif-2000.github.io/open-source/?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit). Built by [LightCode](https://lightcode.in?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit).

## Sponsors

This tool is free and MIT-licensed. Sponsorship pays for keeping it up to date with new store rules and new React Native / Expo versions.

**[Become the first sponsor →](https://github.com/sponsors/hanif-2000)**

## License

MIT © [Hanif Mohammad](https://hanif-2000.github.io?utm_source=npm&utm_medium=readme&utm_campaign=rn-firebase-notifications-kit)
