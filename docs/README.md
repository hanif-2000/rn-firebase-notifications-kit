# docs

Source for the README image. Not included in the npm package.

- `demo.html`: left side is the real output of `npx rn-firebase-notifications-kit doctor` on a sample project (google-services.json downloaded for another app id, iOS background mode off), with the path shortened to `/Users/you/my-app`. Right side is a mockup of the lock screen, not a device screenshot.
- `demo.png`: `demo.html` rendered with headless Chrome.

Regenerate from this folder:

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu --hide-scrollbars \
  --force-device-scale-factor=2 --window-size=1600,960 \
  --screenshot="$PWD/demo.png" "file://$PWD/demo.html"
```

## cold-start-ios.gif

A real screen recording, not a mockup. iOS 18.3 Simulator (iPhone 16 Pro, Xcode 27), a release build of a React Native 0.88 test app using this kit 0.4.2, React Native Firebase 27.2 and Notifee 9.1. The app was killed first, then a push was sent with:

```sh
xcrun simctl push booted com.example.app payload.apns
```

with a `gcm.message_id` key (so React Native Firebase treats it as an FCM message) and `screen` / `params` keys for tap-to-navigate. Recorded with `xcrun simctl io booted recordVideo`, the wait before the tap cut out, and converted with ffmpeg (300 px wide, 12 fps, 128-colour palette).
