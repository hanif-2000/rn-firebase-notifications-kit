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

Firebase push notifications for React Native in **two calls**: foreground, background and killed state, Android channels, permissions on both platforms, and **tap-to-navigate** — plus a `doctor` command that checks your native setup.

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
import { useEffect } from 'react';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { setupPush } from 'rn-firebase-notifications-kit';

const navigationRef = createNavigationContainerRef();

export default function App() {
  useEffect(() => {
    let stop;
    setupPush({
      navigationRef,                                            // tap → opens data.screen
      onToken: (token) => api.saveDeviceToken(token),           // now, and on every refresh
      onNotification: (n) => console.log('arrived', n.title),   // app is open
    }).then((push) => { stop = push.unsubscribe; });
    return () => stop?.();
  }, []);

  return <NavigationContainer ref={navigationRef}>{/* screens */}</NavigationContainer>;
}
```

It is a thin layer over [React Native Firebase Messaging](https://rnfirebase.io/messaging/usage) and [Notifee](https://notifee.app). You still install and configure those; this package wires them together correctly.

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

Each tap is delivered **once**, even when two native APIs report it. Taps that happen before your UI has mounted are queued and delivered when `setupPush` attaches.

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

`setupPush` asks for permission by default and tells you where things stand:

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
- **Android 12 and older** — there is no prompt; notifications are on unless the user turned them off in settings (`blocked`).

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
import { subscribeToTopic, unsubscribeFromTopic, syncTopics } from 'rn-firebase-notifications-kit';

await subscribeToTopic('offers');
await unsubscribeFromTopic('offers');

// Match a settings screen in one call; failures are returned, not thrown
const { failed } = await syncTopics({ offers: true, news: false });
```

On your server, send to the topic name instead of a token. Topic names may use letters, numbers and `- _ . ~ %`.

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
    "data": { "screen": "Order", "params": "{\"orderId\":42}", "channelId": "orders" }
  }
}
```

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
| `onMessage(n, remoteMessage)` | — | Runs for every background / killed-state message, before it is displayed. Keep it short; Android gives a headless task limited time. |

### `setupPush(options?)` → `Promise<{ granted, permission, token, unsubscribe }>`

Call once after the app mounts.

| Option | Default | Description |
|---|---|---|
| `onNotification(n, remoteMessage)` | — | A message arrived while the app is in the foreground. |
| `onOpen(n, { state })` | — | The user tapped a notification. `state` is `'foreground'`, `'background'` or `'quit'`. Return `false` to skip automatic navigation. |
| `navigationRef` | — | React Navigation container ref. A tap opens `data.screen` with `data.params`. |
| `resolveRoute(n, { state })` | reads `data.screen` / `data.params` | Return `{ name, params }`, or `null` to stay put. |
| `onToken(token)` | — | The FCM token, now and whenever it refreshes. |
| `onError(error)` | — | Errors from token retrieval or from your callbacks. |
| `requestPermission` | `true` | `true` asks now, `false` only reads the current state, an object passes iOS options such as `{ provisional: true }`. |
| `showInForeground` | `true` | Show a notification for foreground messages. |

`granted` is `false` when the user declined. Listeners are still attached, so data messages keep arriving on Android.

### Other functions

| Function | Returns |
|---|---|
| `getPermission()` | `{ status, granted, canAsk }` without prompting |
| `requestPermission(iosOptions?)` | `{ status, granted, canAsk }` after prompting |
| `openSettings(channelId?)` | Opens the app's notification settings, or one channel's |
| `getRestrictions()` | `{ batteryOptimized, powerManager, blockedChannels }` (Android) |
| `openBatterySettings()`, `openPowerManagerSettings()` | Open the matching Android settings screen |
| `subscribeToTopic(topic)`, `unsubscribeFromTopic(topic)` | Manage this device's FCM topic subscriptions |
| `syncTopics({ topic: boolean })` | Subscribe / unsubscribe several at once; returns `{ failed }` |

TypeScript types are included.

## Pro

The free kit gets push working in every app state. **Pro** adds what most apps build next:

- **Notification inbox** — saved history with read / unread state, a ready `<InboxScreen />` and a `useInbox()` hook
- **Rich notifications** — images, action buttons, inline reply and chat-style stacking
- **Server code** — a Node.js sender with auth, retry, dead-token cleanup and bulk sends
- **Preferences, quiet hours, badges, scheduled reminders, grouping and delivery / open tracking**

Pro is a private repository for monthly sponsors: **$15 a month** on GitHub Sponsors, unlimited apps, every update while you sponsor, and versions you received stay yours. **[Get Pro →](https://github.com/sponsors/hanif-2000)**

## Limits

- **It cannot do the native setup for you.** You still need a Firebase project, the config files and an APNs key. `doctor` finds what is missing in your files; it cannot see your Firebase console.
- **Delivery is up to the OS.** iOS does not deliver data-only messages to an app the user force-quit, and throttles silent pushes. Some Android phones (Xiaomi, Oppo, Vivo and others) stop background apps unless the user exempts them. Use a notification payload for anything the user must see.
- **Not for Expo Go.** Firebase Messaging and Notifee contain native code; use a development build.
- Local/scheduled notifications, badges and rich media are not part of the free kit (they are in [Pro](#pro)), and you can always call Notifee or Firebase Messaging directly alongside it.

This is an independent open-source project. It is not affiliated with or endorsed by Google, Firebase or Notifee.

## Sponsors

This tool is free and MIT-licensed. Sponsorship pays for keeping it up to date with new store rules and new React Native / Expo versions.

**[Become the first sponsor →](https://github.com/sponsors/hanif-2000)**

## License

MIT © [Hanif Mohammad](https://hanif-2000.github.io)
