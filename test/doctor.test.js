import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runDoctor, formatReport } from '../src/doctor.js';

const BIN = fileURLToPath(new URL('../bin/rn-firebase-notifications-kit.js', import.meta.url));
const DEPS = { '@react-native-firebase/app': '^23.0.0', '@react-native-firebase/messaging': '^23.0.0', '@notifee/react-native': '^9.0.0' };
const ENTRY_OK = "import { registerBackgroundHandler } from 'rn-firebase-notifications-kit';\nregisterBackgroundHandler();\n";
const SERVICES = (pkg) => JSON.stringify({ client: [{ client_info: { android_client_info: { package_name: pkg } } }] });

/** Write a project tree from { 'relative/path': 'contents' } and return its folder. */
function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnfnk-'));
  for (const [name, contents] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return dir;
}

const healthy = () => ({
  'package.json': JSON.stringify({ name: 'app', dependencies: DEPS }),
  'index.js': ENTRY_OK,
  'android/build.gradle': "buildscript { dependencies { classpath 'com.google.gms:google-services:4.4.2' } }",
  'android/app/build.gradle': "apply plugin: 'com.google.gms.google-services'\nandroid { defaultConfig { applicationId \"com.demo.app\" } }",
  'android/app/google-services.json': SERVICES('com.demo.app'),
  'android/app/src/main/AndroidManifest.xml': '<manifest><uses-permission android:name="android.permission.POST_NOTIFICATIONS" /></manifest>',
  'ios/Demo/GoogleService-Info.plist': '<plist/>',
  'ios/Demo/Demo.entitlements': '<key>aps-environment</key><string>development</string>',
  'ios/Demo/Info.plist': '<key>UIBackgroundModes</key><array><string>remote-notification</string></array>',
  'ios/Demo/AppDelegate.swift': 'FirebaseApp.configure()',
});

const status = (report, id) => report.checks.find((c) => c.id === id)?.status;

test('a correctly set up bare project passes every check', () => {
  const report = runDoctor(project(healthy()));
  assert.deepEqual(report.summary, { passed: 10, failed: 0, warnings: 0 });
  assert.match(formatReport(report), /10 passed · 0 failed · 0 warnings/);
});

test('missing dependencies and missing background handler fail with a fix', () => {
  const files = healthy();
  files['package.json'] = JSON.stringify({ name: 'app', dependencies: { '@react-native-firebase/app': '1' } });
  files['index.js'] = "AppRegistry.registerComponent('app', () => App);";
  const report = runDoctor(project(files));
  assert.equal(status(report, 'deps'), 'fail');
  assert.match(report.checks.find((c) => c.id === 'deps').fix, /npm install @react-native-firebase\/messaging @notifee\/react-native/);
  assert.equal(status(report, 'entry'), 'fail');
});

test('a hand-written setBackgroundMessageHandler in the entry file also counts', () => {
  const files = healthy();
  files['index.js'] = 'setBackgroundMessageHandler(getMessaging(), async () => {});';
  assert.equal(status(runDoctor(project(files)), 'entry'), 'pass');
});

test('android: wrong package in google-services.json fails; applicationIdSuffix downgrades to a warning', () => {
  const wrong = healthy();
  wrong['android/app/google-services.json'] = SERVICES('com.other.app');
  assert.equal(status(runDoctor(project(wrong)), 'android-package'), 'fail');

  const flavored = healthy();
  flavored['android/app/google-services.json'] = SERVICES('com.demo.app.dev');
  flavored['android/app/build.gradle'] += '\napplicationIdSuffix ".dev"';
  assert.equal(status(runDoctor(project(flavored)), 'android-package'), 'warn');
});

test('android: missing google-services.json, plugin and permission are each reported', () => {
  const files = healthy();
  delete files['android/app/google-services.json'];
  files['android/app/build.gradle'] = 'android { defaultConfig { applicationId "com.demo.app" } }';
  files['android/app/src/main/AndroidManifest.xml'] = '<manifest/>';
  const { '@notifee/react-native': _notifee, ...withoutNotifee } = DEPS;
  files['package.json'] = JSON.stringify({ name: 'app', dependencies: withoutNotifee });
  const report = runDoctor(project(files));
  assert.equal(status(report, 'android-services'), 'fail');
  assert.equal(status(report, 'android-package'), undefined, 'no package comparison without the file');
  assert.equal(status(report, 'android-plugin'), 'fail');
  assert.equal(status(report, 'android-permission'), 'warn');
});

test('android: POST_NOTIFICATIONS missing from the app manifest passes when Notifee (which declares it) is installed', () => {
  const files = healthy();
  files['android/app/src/main/AndroidManifest.xml'] = '<manifest/>';
  const check = runDoctor(project(files)).checks.find((c) => c.id === 'android-permission');
  assert.equal(check.status, 'pass');
  assert.match(check.detail, /Declared by @notifee\/react-native/);
  assert.equal(check.fix, null);

  files['package.json'] = JSON.stringify({ name: 'app', devDependencies: DEPS });
  assert.equal(status(runDoctor(project(files)), 'android-permission'), 'pass', 'devDependencies count too');
});

test('platform option: runs only that platform; a missing folder for it warns; unknown platform throws', () => {
  const dir = project(healthy());
  const android = runDoctor(dir, { platform: 'android' });
  assert.ok(android.checks.some((c) => c.id.startsWith('android-')));
  assert.ok(!android.checks.some((c) => c.id.startsWith('ios-')));
  assert.equal(status(android, 'deps'), 'pass', 'JS checks always run');
  assert.deepEqual(android.summary, { passed: 6, failed: 0, warnings: 0 });

  const ios = runDoctor(dir, { platform: 'ios' });
  assert.ok(ios.checks.some((c) => c.id.startsWith('ios-')));
  assert.ok(!ios.checks.some((c) => c.id.startsWith('android-')));

  // ios/ broken but only android requested: no failure from iOS.
  const files = healthy();
  delete files['ios/Demo/GoogleService-Info.plist'];
  assert.equal(runDoctor(project(files), { platform: 'android' }).summary.failed, 0);
  assert.equal(runDoctor(project(files), { platform: 'ios' }).summary.failed, 1);

  const androidOnly = healthy();
  for (const name of Object.keys(androidOnly)) if (name.startsWith('ios/')) delete androidOnly[name];
  const noIos = runDoctor(project(androidOnly), { platform: 'ios' });
  assert.equal(status(noIos, 'platform'), 'warn');
  assert.equal(status(runDoctor(project(androidOnly), { platform: 'android' }), 'platform'), undefined);

  assert.throws(() => runDoctor(dir, { platform: 'web' }), /Unknown platform "web"/);
});

test('platform option on a managed Expo project checks googleServicesFile for that platform only', () => {
  const base = { 'package.json': JSON.stringify({ name: 'app', dependencies: DEPS }), 'index.js': ENTRY_OK };
  const app = { 'app.json': JSON.stringify({ expo: { plugins: ['@react-native-firebase/app'], android: { googleServicesFile: './g.json' } } }) };
  const dir = project({ ...base, ...app });
  assert.equal(status(runDoctor(dir, { platform: 'android' }), 'expo-services'), 'pass');
  assert.equal(status(runDoctor(dir, { platform: 'ios' }), 'expo-services'), 'fail');
  assert.equal(status(runDoctor(dir), 'expo-services'), 'fail');
});

test('android: Kotlin DSL build files are read', () => {
  const files = healthy();
  delete files['android/build.gradle'];
  delete files['android/app/build.gradle'];
  files['android/build.gradle.kts'] = 'plugins { id("com.google.gms.google-services") version "4.4.2" apply false }';
  files['android/app/build.gradle.kts'] = 'plugins { id("com.google.gms.google-services") }\nandroid { defaultConfig { applicationId = "com.demo.app" } }';
  const report = runDoctor(project(files));
  assert.equal(status(report, 'android-plugin'), 'pass');
  assert.equal(status(report, 'android-package'), 'pass');
});

test('ios: each missing piece is reported; Pods are ignored', () => {
  const files = healthy();
  delete files['ios/Demo/GoogleService-Info.plist'];
  files['ios/Pods/Firebase/GoogleService-Info.plist'] = '<plist/>';
  files['ios/Demo/Demo.entitlements'] = '<plist/>';
  files['ios/Demo/Info.plist'] = '<plist/>';
  files['ios/Demo/AppDelegate.swift'] = 'class AppDelegate {}';
  const report = runDoctor(project(files));
  assert.equal(status(report, 'ios-services'), 'fail');
  assert.equal(status(report, 'ios-capability'), 'fail');
  assert.equal(status(report, 'ios-background'), 'warn');
  assert.equal(status(report, 'ios-configure'), 'fail');
});

test('ios: Objective-C AppDelegate is recognised', () => {
  const files = healthy();
  delete files['ios/Demo/AppDelegate.swift'];
  files['ios/Demo/AppDelegate.mm'] = '[FIRApp configure];';
  assert.equal(status(runDoctor(project(files)), 'ios-configure'), 'pass');
});

test('expo managed project: checks app.json instead of native folders', () => {
  const base = { 'package.json': JSON.stringify({ name: 'app', dependencies: DEPS }), 'index.js': ENTRY_OK };
  const good = runDoctor(project({ ...base, 'app.json': JSON.stringify({ expo: { plugins: ['@react-native-firebase/app'], android: { googleServicesFile: './g.json' }, ios: { googleServicesFile: './G.plist' } } }) }));
  assert.equal(status(good, 'expo-plugin'), 'pass');
  assert.equal(status(good, 'expo-services'), 'pass');
  assert.equal(status(good, 'expo-go'), 'warn');
  assert.equal(good.summary.failed, 0);

  const bad = runDoctor(project({ ...base, 'app.json': JSON.stringify({ expo: { android: { googleServicesFile: './g.json' } } }) }));
  assert.equal(status(bad, 'expo-plugin'), 'fail');
  assert.match(bad.checks.find((c) => c.id === 'expo-services').detail, /Missing for: ios/);
});

test('a folder without package.json is a usage error, not a crash', () => {
  assert.throws(() => runDoctor(fs.mkdtempSync(path.join(os.tmpdir(), 'rnfnk-empty-'))), /No package\.json/);
});

test('CLI exit codes: 0 healthy, 1 failures, 2 usage; --json is valid JSON', () => {
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  const good = project(healthy());
  assert.equal(run('doctor', good).status, 0);

  const broken = healthy();
  delete broken['android/app/google-services.json'];
  const bad = run('doctor', project(broken), '--json');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).summary.failed, 1);

  assert.equal(run('doctor', path.join(os.tmpdir(), 'does-not-exist-rnfnk')).status, 2);
  assert.equal(run('nonsense').status, 2);
  assert.equal(run('doctor', good, '--wat').status, 2);
  assert.equal(run('--help').status, 0);
  assert.equal(run('doctor', good, 'extra').status, 2);

  const iosBroken = healthy();
  delete iosBroken['ios/Demo/GoogleService-Info.plist'];
  const iosBrokenDir = project(iosBroken);
  assert.equal(run('doctor', iosBrokenDir).status, 1);
  assert.equal(run('doctor', iosBrokenDir, '--platform', 'android').status, 0);
  assert.equal(run('doctor', '--platform=android', iosBrokenDir).status, 0, 'flag before the path, = form');
  assert.equal(run('doctor', iosBrokenDir, '--platform', 'ios').status, 1);
  assert.equal(run('doctor', good, '--platform', 'web').status, 2);
  assert.equal(run('doctor', good, '--platform').status, 2);
  assert.equal(run('doctor', good, '--platform', '--json').status, 2);
  assert.equal(run('--version').stdout.trim(), JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
});

test('firebase.json: auto-registration off is handled; foreground banners that would double up warn; bad JSON warns', () => {
  const off = runDoctor(project({ ...healthy(), 'firebase.json': JSON.stringify({ 'react-native': {
    messaging_ios_auto_register_for_remote_messages: false,
    messaging_ios_foreground_presentation_options: ['badge', 'sound'],
  } }) }));
  assert.equal(status(off, 'ios-auto-register'), 'pass');
  assert.equal(status(off, 'ios-foreground-presentation'), 'pass');

  const doubled = runDoctor(project({ ...healthy(), 'firebase.json': JSON.stringify({ 'react-native': {
    messaging_ios_foreground_presentation_options: ['banner', 'sound'],
  } }) }));
  assert.equal(status(doubled, 'ios-foreground-presentation'), 'warn');
  assert.equal(status(doubled, 'ios-auto-register'), undefined);

  assert.equal(status(runDoctor(project({ ...healthy(), 'firebase.json': '{ nope' })), 'firebase-json'), 'warn');
  assert.equal(status(runDoctor(project(healthy())), 'ios-foreground-presentation'), undefined); // no firebase.json: defaults
});
