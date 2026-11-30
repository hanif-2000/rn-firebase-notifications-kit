import fs from 'node:fs';
import path from 'node:path';

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const exists = (file) => fs.existsSync(file);
const SKIP_DIRS = new Set(['node_modules', 'Pods', 'build', 'DerivedData', '.git', '.gradle']);

/** Files under `dir` (bounded depth) whose name passes `test`. */
function findFiles(dir, test, depth = 4) {
  const found = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return found; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !SKIP_DIRS.has(entry.name)) found.push(...findFiles(full, test, depth - 1));
    } else if (test(entry.name)) found.push(full);
  }
  return found;
}

const DEPS = ['@react-native-firebase/app', '@react-native-firebase/messaging', '@notifee/react-native'];

function checkJs(root, pkg, add) {
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const missing = DEPS.filter((name) => !deps[name]);
  add('deps', missing.length ? 'fail' : 'pass', 'Firebase Messaging and Notifee are installed',
    missing.length ? `Missing: ${missing.join(', ')}` : null,
    missing.length ? `npm install ${missing.join(' ')}` : null);

  const candidates = [pkg.main, 'index.js', 'index.ts', 'index.tsx'].filter(Boolean).map((f) => path.join(root, f));
  const entry = candidates.find((f) => exists(f) && fs.statSync(f).isFile());
  if (!entry) {
    add('entry', 'warn', 'Background handler is registered in the entry file',
      'Could not find the entry file (index.js) to check.', null);
    return;
  }
  const source = read(entry) || '';
  const ok = /registerBackgroundHandler\s*\(|setBackgroundMessageHandler\s*\(/.test(source);
  add('entry', ok ? 'pass' : 'fail', 'Background handler is registered in the entry file',
    ok ? null : `${path.relative(root, entry)} never registers a background handler, so messages that arrive while the app is in the background or killed are not handled on Android.`,
    ok ? null : `Add to ${path.relative(root, entry)}, above AppRegistry.registerComponent:\n  import { registerBackgroundHandler } from 'rn-firebase-notifications-kit';\n  registerBackgroundHandler();`);
}

function checkAndroid(root, add) {
  const app = path.join(root, 'android', 'app');
  const servicesFile = path.join(app, 'google-services.json');
  const services = read(servicesFile);
  add('android-services', services ? 'pass' : 'fail', 'android/app/google-services.json exists',
    services ? null : 'Firebase cannot start on Android without it.',
    services ? null : 'Firebase console → Project settings → your Android app → download google-services.json into android/app/');

  const appGradle = read(path.join(app, 'build.gradle')) ?? read(path.join(app, 'build.gradle.kts')) ?? '';
  const rootGradle = read(path.join(root, 'android', 'build.gradle')) ?? read(path.join(root, 'android', 'build.gradle.kts')) ?? '';

  if (services) {
    let packages = [];
    try {
      packages = (JSON.parse(services).client || []).map((c) => c?.client_info?.android_client_info?.package_name).filter(Boolean);
    } catch { /* reported below */ }
    const appId = appGradle.match(/applicationId\s*=?\s*["']([^"']+)["']/)?.[1];
    if (!packages.length) {
      add('android-package', 'fail', 'google-services.json matches the app id', 'google-services.json could not be read as JSON or lists no Android apps.', 'Download a fresh copy from the Firebase console.');
    } else if (!appId) {
      add('android-package', 'warn', 'google-services.json matches the app id', 'Could not read applicationId from android/app/build.gradle, so the match was not checked.', null);
    } else if (packages.includes(appId)) {
      add('android-package', 'pass', 'google-services.json matches the app id', null, null);
    } else {
      const flavored = /applicationIdSuffix/.test(appGradle);
      add('android-package', flavored ? 'warn' : 'fail', 'google-services.json matches the app id',
        `applicationId is "${appId}" but google-services.json is for: ${packages.join(', ')}.${flavored ? ' The build uses applicationIdSuffix, so a variant may still match.' : ''}`,
        'Add this app id to the Firebase project and download google-services.json again.');
    }
  }

  const pluginId = 'com.google.gms.google-services';
  const applied = appGradle.includes(pluginId);
  const declared = rootGradle.includes('com.google.gms:google-services') || rootGradle.includes(pluginId);
  add('android-plugin', applied && declared ? 'pass' : 'fail', 'Google services Gradle plugin is applied',
    applied && declared ? null : [!declared && 'not declared in android/build.gradle', !applied && 'not applied in android/app/build.gradle'].filter(Boolean).join('; '),
    applied && declared ? null : "android/build.gradle → classpath 'com.google.gms:google-services:<version>'\nandroid/app/build.gradle → apply plugin: 'com.google.gms.google-services'");

  const manifest = read(path.join(app, 'src', 'main', 'AndroidManifest.xml'));
  if (manifest !== null) {
    const declaredPermission = manifest.includes('android.permission.POST_NOTIFICATIONS');
    add('android-permission', declaredPermission ? 'pass' : 'warn', 'POST_NOTIFICATIONS permission is declared',
      declaredPermission ? null : 'Not declared in your AndroidManifest.xml. A library may add it at build time; if the permission prompt never appears on Android 13+, this is why.',
      declaredPermission ? null : '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />');
  }
}

function checkIos(root, add) {
  const ios = path.join(root, 'ios');
  const plist = findFiles(ios, (name) => name === 'GoogleService-Info.plist');
  add('ios-services', plist.length ? 'pass' : 'fail', 'GoogleService-Info.plist exists',
    plist.length ? null : 'Firebase cannot start on iOS without it.',
    plist.length ? null : 'Firebase console → Project settings → your iOS app → download GoogleService-Info.plist and add it to the Xcode target.');

  const entitlements = findFiles(ios, (name) => name.endsWith('.entitlements'));
  const hasAps = entitlements.some((file) => (read(file) || '').includes('aps-environment'));
  add('ios-capability', hasAps ? 'pass' : 'fail', 'Push Notifications capability is enabled',
    hasAps ? null : 'No .entitlements file contains aps-environment, so APNs will not issue a device token.',
    hasAps ? null : 'Xcode → target → Signing & Capabilities → + Capability → Push Notifications');

  const infoPlists = findFiles(ios, (name) => name === 'Info.plist').filter((file) => !/Tests?[\\/]/.test(file));
  const hasBackgroundMode = infoPlists.some((file) => /UIBackgroundModes[\s\S]*?remote-notification/.test(read(file) || ''));
  add('ios-background', hasBackgroundMode ? 'pass' : 'warn', 'Remote notifications background mode is on',
    hasBackgroundMode ? null : 'Without it iOS does not wake the app for data-only (silent) messages.',
    hasBackgroundMode ? null : 'Xcode → Signing & Capabilities → Background Modes → Remote notifications');

  const delegates = findFiles(ios, (name) => /^AppDelegate\.(swift|mm|m)$/.test(name));
  const configured = delegates.some((file) => /FirebaseApp\.configure\(\)|\[FIRApp configure\]/.test(read(file) || ''));
  add('ios-configure', configured ? 'pass' : (delegates.length ? 'fail' : 'warn'), 'Firebase is configured in AppDelegate',
    configured ? null : (delegates.length ? 'AppDelegate never calls FirebaseApp.configure().' : 'Could not find AppDelegate to check.'),
    configured ? null : 'Add FirebaseApp.configure() (Swift) or [FIRApp configure]; (Objective-C) at the start of didFinishLaunchingWithOptions.');
}

function checkExpoManaged(root, add) {
  const raw = read(path.join(root, 'app.json'));
  if (!raw) {
    add('expo', 'warn', 'Expo config is set up for Firebase', 'No android/ or ios/ folder and no static app.json, so native setup could not be checked (dynamic app.config.js is not evaluated).', null);
    return;
  }
  let expo = null;
  try { expo = JSON.parse(raw).expo; } catch { /* handled below */ }
  if (!expo) { add('expo', 'warn', 'Expo config is set up for Firebase', 'app.json has no "expo" section.', null); return; }
  const plugins = (expo.plugins || []).map((p) => (Array.isArray(p) ? p[0] : p));
  const hasPlugin = plugins.includes('@react-native-firebase/app');
  add('expo-plugin', hasPlugin ? 'pass' : 'fail', '@react-native-firebase/app config plugin is listed',
    hasPlugin ? null : 'Without the plugin, prebuild does not wire Firebase into the native projects.',
    hasPlugin ? null : 'app.json → expo.plugins → add "@react-native-firebase/app"');
  const android = Boolean(expo.android?.googleServicesFile);
  const ios = Boolean(expo.ios?.googleServicesFile);
  add('expo-services', android && ios ? 'pass' : 'fail', 'googleServicesFile is set for Android and iOS',
    android && ios ? null : `Missing for: ${[!android && 'android', !ios && 'ios'].filter(Boolean).join(', ')}`,
    android && ios ? null : 'app.json → expo.android.googleServicesFile: "./google-services.json", expo.ios.googleServicesFile: "./GoogleService-Info.plist"');
  add('expo-go', 'warn', 'Runs in a development build, not Expo Go', 'Firebase Messaging and Notifee contain native code, which Expo Go does not include.', 'npx expo prebuild, or build a development client with EAS.');
}

/** Inspect a React Native project folder. Returns { checks, summary } and never throws for a missing file. */
/** React Native Firebase settings in firebase.json (under the "react-native" key) that affect push. */
function checkFirebaseJson(root, add) {
  const raw = read(path.join(root, 'firebase.json'));
  if (raw === null) return; // optional file; every setting has a default
  let config;
  try { config = JSON.parse(raw)?.['react-native'] ?? {}; } catch {
    add('firebase-json', 'warn', 'firebase.json is valid JSON', 'React Native Firebase cannot read it, so its settings are ignored.', 'Fix the JSON syntax in firebase.json.');
    return;
  }
  if (config.messaging_ios_auto_register_for_remote_messages === false) {
    add('ios-auto-register', 'pass', 'iOS remote-message registration is handled',
      'Auto-registration is off in firebase.json; setupPush() registers the device with APNs before asking for a token.', null);
  }
  const shown = ['alert', 'banner', 'list'];
  const options = config.messaging_ios_foreground_presentation_options;
  const osShows = Array.isArray(options) && options.some((o) => shown.includes(o));
  add('ios-foreground-presentation', osShows ? 'warn' : 'pass', 'iOS shows each foreground notification once',
    osShows ? 'messaging_ios_foreground_presentation_options makes iOS show its own banner for foreground messages with a notification payload, and setupPush() (showInForeground: true) shows another one.' : null,
    osShows ? 'Remove "alert", "banner" and "list" from messaging_ios_foreground_presentation_options in firebase.json, or pass showInForeground: false to setupPush().' : null);
}

export function runDoctor(projectDir) {
  const root = path.resolve(projectDir);
  const pkgRaw = read(path.join(root, 'package.json'));
  if (!pkgRaw) throw new Error(`No package.json in ${root}. Run this from your React Native project root, or pass the path.`);
  let pkg;
  try { pkg = JSON.parse(pkgRaw); } catch { throw new Error(`package.json in ${root} is not valid JSON.`); }

  const checks = [];
  const add = (id, status, title, detail, fix) => checks.push({ id, status, title, detail, fix });

  checkJs(root, pkg, add);
  const hasAndroid = exists(path.join(root, 'android'));
  const hasIos = exists(path.join(root, 'ios'));
  if (hasAndroid) checkAndroid(root, add);
  if (hasIos) { checkIos(root, add); checkFirebaseJson(root, add); }
  if (!hasAndroid && !hasIos) checkExpoManaged(root, add);

  const count = (status) => checks.filter((c) => c.status === status).length;
  return { root, checks, summary: { passed: count('pass'), failed: count('fail'), warnings: count('warn') } };
}

export function formatReport({ root, checks, summary }) {
  const mark = { pass: '✔', fail: '✖', warn: '!' };
  const lines = [`rn-firebase-notifications-kit doctor · ${root}`, ''];
  for (const check of checks) {
    lines.push(`${mark[check.status]} ${check.title}`);
    if (check.detail) lines.push(`    ${check.detail}`);
    if (check.fix) lines.push(...check.fix.split('\n').map((line, i) => `    ${i === 0 ? 'fix: ' : '     '}${line}`));
  }
  lines.push('', `${summary.passed} passed · ${summary.failed} failed · ${summary.warnings} warning${summary.warnings === 1 ? '' : 's'}`);
  if (summary.failed === 0) lines.push('Files look right. This cannot check your Firebase console or APNs key, so send a test message to confirm.');
  return lines.join('\n');
}
