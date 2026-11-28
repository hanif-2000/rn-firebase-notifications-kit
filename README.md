# rn-firebase-notifications-kit

---

> ### 💼 Built by Hanif Mohammad — React Native & full-stack developer
> **Top Rated Plus on Upwork · 100% Job Success.** Need a React Native / Expo app built, fixed, or shipped reliably?
>
> **[→ Hire me on Upwork](https://www.upwork.com/freelancers/~01b46f78c173c3ba9b)**  ·  **[→ Portfolio](https://hanif-2000.github.io)**
>
> **🛠 Set it up for me:** push notifications not arriving, or not opening the right screen? I'll set up or fix push in your app at a fixed price (from $99), usually within 48 hours. **[Message me on Upwork](https://www.upwork.com/freelancers/~01b46f78c173c3ba9b)**.
>
> Found this tool useful? Please **⭐ the repo** or **[sponsor on GitHub ❤](https://github.com/sponsors/hanif-2000)** — it keeps these tools maintained.

---

Firebase push notifications for React Native in **two calls**: foreground, background and killed state, with **one tap handler** for all three — plus a `doctor` command that checks your native setup.

```js
// index.js — above AppRegistry.registerComponent
import { registerBackgroundHandler } from 'rn-firebase-notifications-kit';
registerBackgroundHandler();
```

```js
// App.js
import { useEffect } from 'react';
import { setupPush } from 'rn-firebase-notifications-kit';

useEffect(() => {
  let stop;
  setupPush({
    onToken: (token) => api.saveDeviceToken(token),          // now, and on every refresh
    onNotification: (n) => console.log('arrived', n.title),   // app is open
    onOpen: (n, { state }) => navigate(n.data.screen),        // user tapped — any state
  }).then((push) => { stop = push.unsubscribe; });
  return () => stop?.();
}, []);
```

It is a thin layer over [React Native Firebase Messaging](https://rnfirebase.io/messaging/usage) and [Notifee](https://notifee.app). You still install and configure those; this package wires them together correctly.

## Why

Getting a push notification to work in every app state usually means learning these one bug at a time:

- FCM **does not show anything** while the app is in the foreground. You have to display it yourself.
- The background handler must be registered **at the top of `index.js`**. Inside a component it never runs when the app is killed.
- A tap is reported by **four different APIs** depending on who displayed the notification and what state the app was in — and sometimes by two of them at once.
- Android 13+ needs a runtime permission, Android 8+ needs a channel, and the FCM token changes over time.

This package handles all of that and gives you three callbacks.

## What it does in each state

| App state | Message arrives | User taps it |
|---|---|---|
| **Foreground** | `onNotification` runs, and a notification is shown (FCM shows none itself) | `onOpen(n, { state: 'foreground' })` |
| **Background** | Shown by the OS, or by this kit for data-only messages | `onOpen(n, { state: 'background' })` |
| **Killed** | Shown by the OS, or by this kit for data-only messages | App starts, then `onOpen(n, { state: 'quit' })` |

Each tap is delivered **once**, even when two native APIs report it. Taps that happen before your UI has mounted are queued and delivered when `setupPush` attaches.

Every callback receives the same shape:

```ts
{ id, title, body, data, hasNotificationPayload }
```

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
| `--json` | Machine-readable output |
| `-v`, `--version` | Print the version |
| `-h`, `--help` | Show help |

Exit code `0` when nothing failed, `1` when at least one check failed, `2` for a usage error — so it can run in CI. Bare React Native and prebuilt Expo projects are checked through `android/` and `ios/`; managed Expo projects through `app.json`.

## Sending messages

What your server sends decides who displays the notification.

**Notification + data** — the simplest and most reliable. The OS displays it in background and killed state; this kit displays it in the foreground.

```json
{
  "message": {
    "token": "<device token>",
    "notification": { "title": "Order shipped", "body": "Arriving Friday" },
    "data": { "screen": "Order", "orderId": "42" }
  }
}
```

**Data-only** — this kit displays it in every state, using `data.title` and `data.body`. Send it with high priority or Android may delay it.

```json
{
  "message": {
    "token": "<device token>",
    "data": { "title": "Order shipped", "body": "Arriving Friday", "screen": "Order", "orderId": "42" },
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
| `channel` | `{ id: 'default', name: 'General' }` | Android channel for notifications this kit displays. Accepts `importance` and `smallIcon`. |
| `display` | `true` | Show data-only messages as notifications. |
| `onMessage(n, remoteMessage)` | — | Runs for every background / killed-state message, before it is displayed. Keep it short; Android gives a headless task limited time. |

### `setupPush(options?)` → `Promise<{ granted, token, unsubscribe }>`

Call once after the app mounts.

| Option | Default | Description |
|---|---|---|
| `onNotification(n, remoteMessage)` | — | A message arrived while the app is in the foreground. |
| `onOpen(n, { state })` | — | The user tapped a notification. `state` is `'foreground'`, `'background'` or `'quit'`. |
| `onToken(token)` | — | The FCM token, now and whenever it refreshes. |
| `onError(error)` | — | Errors from token retrieval or from your callbacks. |
| `channel` | `{ id: 'default', name: 'General' }` | Use the same channel you passed to `registerBackgroundHandler`. |
| `requestPermission` | `true` | Ask for notification permission (iOS, and Android 13+). Set `false` to ask later yourself. |
| `showInForeground` | `true` | Show a notification for foreground messages. |

`granted` is `false` when the user declined. Listeners are still attached, so data messages keep arriving on Android.

TypeScript types are included.

## Limits

- **It cannot do the native setup for you.** You still need a Firebase project, the config files and an APNs key. `doctor` finds what is missing in your files; it cannot see your Firebase console.
- **Delivery is up to the OS.** iOS does not deliver data-only messages to an app the user force-quit, and throttles silent pushes. Some Android phones (Xiaomi, Oppo, Vivo and others) stop background apps unless the user exempts them. Use a notification payload for anything the user must see.
- **Not for Expo Go.** Firebase Messaging and Notifee contain native code; use a development build.
- Local/scheduled notifications, topics, badges and rich media are not wrapped. Call Notifee or Firebase Messaging directly for those; they work alongside this kit.

This is an independent open-source project. It is not affiliated with or endorsed by Google, Firebase or Notifee.

## Sponsors

This tool is free and MIT-licensed. Sponsorship pays for keeping it up to date with new store rules and new React Native / Expo versions.

**[Become the first sponsor →](https://github.com/sponsors/hanif-2000)**

## License

MIT © [Hanif Mohammad](https://hanif-2000.github.io)
