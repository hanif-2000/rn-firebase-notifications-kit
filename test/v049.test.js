// Regression tests for the 0.4.9 fixes (code review of 0.4.8). Each test fails on the 0.4.8 sources.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPushKit, TOPICS_STORAGE_KEY } from '../src/core.js';
import { runDoctor } from '../src/doctor.js';

const BIN = fileURLToPath(new URL('../bin/rn-firebase-notifications-kit.js', import.meta.url));
const EventType = { DISMISSED: 0, PRESS: 1 };
const AndroidImportance = { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4 };
const AuthorizationStatus = { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1, PROVISIONAL: 2 };
const flush = async (times = 5) => { for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
/** A promise a test resolves by hand, to hold a native call "in flight". */
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

/**
 * Fake Firebase Messaging (modular API) and Notifee, as in the other test files. Timers are held in
 * `h.timers` and never run by themselves. `o.failUnsubscribe()` true makes unsubscribeFromTopic reject.
 */
function harness(o = {}) {
  const h = { listeners: { message: [], opened: [], token: [], fg: [] }, calls: [], logged: [], timers: [], clock: 0 };
  const add = (name) => (_m, fn) => { h.listeners[name].push(fn); return () => { h.listeners[name] = h.listeners[name].filter((f) => f !== fn); }; };
  h.emit = (name, value) => Promise.all(h.listeners[name].map((fn) => fn(value)));
  const fm = {
    getMessaging: () => ({ firebaseJson: o.firebaseJson ?? {} }),
    setBackgroundMessageHandler: () => {},
    onMessage: add('message'),
    onNotificationOpenedApp: add('opened'),
    onTokenRefresh: add('token'),
    getInitialNotification: async () => null,
    getToken: o.getToken ?? (async () => { h.calls.push('getToken'); return 'tok-1'; }),
    subscribeToTopic: async (_m, t) => { h.calls.push(`sub ${t}`); },
    unsubscribeFromTopic: async (_m, t) => { if (o.failUnsubscribe?.()) throw new Error('offline'); h.calls.push(`unsub ${t}`); },
    deleteToken: o.deleteToken ?? (async () => { h.calls.push('deleteToken'); }),
  };
  if (o.registered !== undefined) {
    fm.isDeviceRegisteredForRemoteMessages = () => o.registered;
    fm.registerDeviceForRemoteMessages = o.register ?? (async () => { h.calls.push('register'); });
  }
  const notifee = {
    createChannel: async (c) => c.id,
    displayNotification: async () => {},
    requestPermission: async () => ({ authorizationStatus: AuthorizationStatus.AUTHORIZED }),
    getNotificationSettings: async () => ({ authorizationStatus: AuthorizationStatus.AUTHORIZED }),
    onForegroundEvent: (fn) => { h.listeners.fg.push(fn); return () => { h.listeners.fg = h.listeners.fg.filter((f) => f !== fn); }; },
    onBackgroundEvent: () => {},
    getInitialNotification: async () => null,
  };
  const logger = { error: (...args) => h.logged.push(['error', ...args]), warn: (...args) => h.logged.push(['warn', ...args]) };
  h.kit = createPushKit({
    fm, notifee, EventType, AndroidImportance, AuthorizationStatus,
    platform: o.platform ?? 'android', apiLevel: 30,
    setTimeout: (fn, ms) => { h.timers.push({ fn, ms }); }, now: () => h.clock, logger,
  });
  return h;
}

const memoryStorage = (initial = {}) => {
  const store = new Map(Object.entries(initial));
  return { store, getItem: async (key) => store.get(key) ?? null, setItem: async (key, value) => { store.set(key, value); } };
};

// ---- logout() during a token fetch -----------------------------------------------------------------------

test('logout() while setupPush is still fetching the token: the deleted token never reaches onToken or the result', async () => {
  const fetch = deferred();
  const h = harness({ getToken: () => fetch.promise });
  const events = [];
  const push = h.kit.setupPush({ onToken: (token) => { events.push(`token ${token}`); }, onTokenRemoved: () => { events.push('removed'); } });
  await flush();
  const out = await h.kit.logout();
  assert.equal(out.tokenDeleted, true);
  fetch.resolve('tok-deleted'); // getToken() was asked before the delete and answers after it
  const result = await push;
  await flush();
  assert.deepEqual(events, ['removed'], 'onToken must not run with the token logout() deleted');
  assert.equal(result.token, null);

  // The next sign-in still gets a token through refreshToken().
  const again = harness();
  const got = [];
  await again.kit.setupPush({ onToken: (token) => { got.push(token); } });
  await again.kit.logout();
  assert.equal(await again.kit.refreshToken(), 'tok-1');
  await flush();
  assert.deepEqual(got, ['tok-1', 'tok-1']);
});

test('logout() while iOS is still registering with APNs: the token fetch that would follow is dropped', async () => {
  const registration = deferred();
  const h = harness({ platform: 'ios', firebaseJson: { messaging_ios_auto_register_for_remote_messages: false }, registered: false, register: () => registration.promise });
  const got = [];
  const push = h.kit.setupPush({ onToken: (token) => { got.push(token); } });
  await flush();
  await h.kit.logout();
  registration.resolve();
  await flush();
  for (const timer of h.timers.splice(0)) timer.fn(); // the 3 s registration wait
  const result = await push;
  await flush();
  assert.deepEqual(got, []);
  assert.equal(result.token, null);
  assert.ok(!h.calls.includes('getToken'), 'no token is asked for on behalf of a setup that logout() overtook');
});

test('refreshToken() overtaken by a logout() asks Firebase again instead of handing out the deleted token', async () => {
  const answers = [deferred(), deferred()];
  let asked = 0;
  const h = harness({ getToken: () => answers[asked++].promise });
  const got = [];
  const push = h.kit.setupPush({ onToken: (token) => { got.push(token); } });
  await flush();
  answers[0].resolve('tok-old');
  await push;
  await flush();
  const refreshed = h.kit.refreshToken(); // second getToken(), still running when logout() deletes the token
  await flush();
  await h.kit.logout();
  answers.push(deferred());
  answers[1].resolve('tok-old');
  await flush();
  answers[2].resolve('tok-new');
  assert.equal(await refreshed, 'tok-new');
  await flush();
  assert.deepEqual(got, ['tok-old', 'tok-new']);
});

// ---- topics ----------------------------------------------------------------------------------------------

test('logout(): after the token is deleted, a topic whose unsubscribe failed no longer counts as subscribed', async () => {
  let failing = false;
  const storage = memoryStorage();
  const h = harness({ failUnsubscribe: () => failing });
  await h.kit.setupPush({ storage });
  await h.kit.syncTopics({ offers: true });
  failing = true;
  const out = await h.kit.logout();
  assert.deepEqual(out.failed.map((f) => f.topic), ['offers']);
  assert.equal(out.tokenDeleted, true);
  assert.deepEqual(JSON.parse(storage.store.get(TOPICS_STORAGE_KEY)).subscribed, [], 'the subscription went with the token');
  failing = false;
  h.calls.length = 0;
  const next = await h.kit.syncTopics({ offers: true }); // the next user signs in and wants the topic
  assert.deepEqual(next.failed, []);
  assert.deepEqual(h.calls, ['sub offers']);

  // Unchanged: when the token could not be deleted the subscription is still there, so it stays recorded.
  let offline = false;
  const kept = harness({ failUnsubscribe: () => offline, deleteToken: async () => { throw new Error('offline'); } });
  await kept.kit.syncTopics({ offers: true });
  offline = true;
  const r = await kept.kit.logout();
  assert.equal(r.tokenDeleted, false);
  offline = false;
  kept.calls.length = 0;
  await kept.kit.syncTopics({ offers: true });
  assert.deepEqual(kept.calls, [], 'still subscribed: nothing to send');
});

test('syncTopics() before storage is configured: saved topics are still read and are not overwritten', async () => {
  const storage = memoryStorage({ [TOPICS_STORAGE_KEY]: JSON.stringify({ subscribed: ['news', 'offers'], unsubscribed: ['promo'], pending: {} }) });
  const h = harness();
  await h.kit.syncTopics({ offers: true, sport: true }); // e.g. a child component's effect, before setupPush({ storage })
  assert.deepEqual(h.calls, ['sub offers', 'sub sport']);
  await h.kit.setupPush({ storage });
  await flush();
  assert.deepEqual(JSON.parse(storage.store.get(TOPICS_STORAGE_KEY)).subscribed, ['news', 'offers'], 'configuring storage writes nothing by itself');
  h.calls.length = 0;
  await h.kit.syncTopics({ offers: true, sport: true, promo: false });
  assert.deepEqual(h.calls, ['unsub news'], 'the topic an earlier launch subscribed is known again; promo is known to be off');
  const saved = JSON.parse(storage.store.get(TOPICS_STORAGE_KEY));
  assert.deepEqual([...saved.subscribed].sort(), ['offers', 'sport']);
  assert.deepEqual([...saved.unsubscribed].sort(), ['news', 'promo']);
});

// ---- doctor ----------------------------------------------------------------------------------------------

const DEPS = { '@react-native-firebase/app': '^23.0.0', '@react-native-firebase/messaging': '^23.0.0', '@notifee/react-native': '^9.0.0' };
const ENTRY_OK = "import { registerBackgroundHandler } from 'rn-firebase-notifications-kit';\nregisterBackgroundHandler();\n";
const SERVICES = (...packages) => JSON.stringify({ client: packages.map((name) => ({ client_info: { android_client_info: { package_name: name } } })) });

/** Write a project tree from { 'relative/path': contents } (null removes a default file) into `dir` or a new temp folder. */
function project(files, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnfnk-049-'))) {
  const all = {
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
    ...files,
  };
  for (const [name, contents] of Object.entries(all)) {
    if (contents === null) continue;
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return dir;
}
const check = (dir, id) => runDoctor(dir).checks.find((c) => c.id === id);

test('doctor: google-services.json in a flavor or build-type folder is found', () => {
  const flavored = project({
    'android/app/google-services.json': null,
    'android/app/src/prod/google-services.json': SERVICES('com.demo.app'),
    'android/app/src/dev/debug/google-services.json': SERVICES('com.demo.app.dev'),
  });
  const services = check(flavored, 'android-services');
  assert.equal(services.status, 'pass');
  assert.match(services.detail, /android\/app\/src\/dev\/debug\/google-services\.json/);
  assert.match(services.detail, /android\/app\/src\/prod\/google-services\.json/);
  assert.equal(check(flavored, 'android-package').status, 'pass');
  assert.equal(runDoctor(flavored).summary.failed, 0);
  // Still a failure when there is none anywhere.
  assert.equal(check(project({ 'android/app/google-services.json': null }), 'android-services').status, 'fail');
});

test('doctor: with product flavors every applicationId is compared; only "none matches" fails, and the ids are named', () => {
  const gradle = (ids) => `apply plugin: 'com.google.gms.google-services'\nandroid {\n  defaultConfig { }\n  productFlavors {\n${ids.map((id, i) => `    f${i} { applicationId "${id}" }`).join('\n')}\n  }\n}`;
  const second = project({ 'android/app/build.gradle': gradle(['com.demo.app.dev', 'com.demo.app']) });
  const matched = check(second, 'android-package');
  assert.equal(matched.status, 'pass', 'the second flavor is the one in google-services.json');
  assert.match(matched.detail, /"com\.demo\.app\.dev", "com\.demo\.app"/);
  assert.match(matched.detail, /"com\.demo\.app" matched, "com\.demo\.app\.dev" did not/);

  const none = check(project({ 'android/app/build.gradle': gradle(['com.other.one', 'com.other.two']) }), 'android-package');
  assert.equal(none.status, 'fail');
  assert.match(none.detail, /"com\.other\.one", "com\.other\.two"/);
  assert.match(none.detail, /com\.demo\.app/);
});

test('doctor: FirebaseApp.configure(options:) and [FIRApp configureWithOptions:] count; a commented-out call does not', () => {
  const swift = project({ 'ios/Demo/AppDelegate.swift': 'let options = FirebaseOptions(contentsOfFile: path)!\nFirebaseApp.configure(options: options)' });
  assert.equal(check(swift, 'ios-configure').status, 'pass');
  const objc = project({ 'ios/Demo/AppDelegate.swift': null, 'ios/Demo/AppDelegate.mm': '  [FIRApp configureWithOptions:options];' });
  assert.equal(check(objc, 'ios-configure').status, 'pass');
  const named = project({ 'ios/Demo/AppDelegate.swift': null, 'ios/Demo/AppDelegate.m': '[FIRApp configureWithName:@"secondary" options:options];' });
  assert.equal(check(named, 'ios-configure').status, 'pass');
  for (const source of ['// FirebaseApp.configure()\n', '/*\n  FirebaseApp.configure()\n*/\n']) {
    assert.equal(check(project({ 'ios/Demo/AppDelegate.swift': source }), 'ios-configure').status, 'fail', source);
  }
  assert.equal(check(project({ 'ios/Demo/AppDelegate.swift': null, 'ios/Demo/AppDelegate.mm': '// [FIRApp configure];' }), 'ios-configure').status, 'fail');
});

test('doctor: a handler behind `export … from`, a .js specifier for a .ts file, or a common alias is found', () => {
  const barrel = project({ 'index.js': "import './src';\n", 'src/index.js': "export * from './push';\nexport { other } from './other';\n", 'src/other.js': 'export const other = 1;\n', 'src/push.js': ENTRY_OK });
  assert.equal(check(barrel, 'entry').status, 'pass');
  assert.match(check(barrel, 'entry').detail, /src[\\/]push\.js/);
  const compiledName = project({ 'index.js': "import './src/push.js';\n", 'src/push.ts': ENTRY_OK });
  assert.equal(check(compiledName, 'entry').status, 'pass');
  for (const spec of ['@/push', '~/push', 'src/push']) {
    const aliased = project({ 'index.js': `import '${spec}';\n`, 'src/push.ts': ENTRY_OK });
    assert.equal(check(aliased, 'entry').status, 'pass', spec);
  }
});

test('doctor: an import that cannot be followed makes a missing handler a warning; a package import does not', () => {
  const alias = project({ 'index.js': "import { AppRegistry } from 'react-native';\nimport '@notifications/setup';\n" });
  const entry = check(alias, 'entry');
  assert.equal(entry.status, 'warn', 'not proven: the handler may be behind the alias');
  assert.match(entry.detail, /'@notifications\/setup'/);
  assert.equal(runDoctor(alias).summary.failed, 0);

  // Packages from package.json (and their subpaths) are not project code: a miss stays a failure.
  const packagesOnly = project({ 'index.js': "import messaging from '@react-native-firebase/messaging';\nimport x from '@notifee/react-native/dist/index';\nimport './App';\n", 'App.js': 'export default 1;\n' });
  assert.equal(check(packagesOnly, 'entry').status, 'fail');
});

test('doctor: "/*" inside a Gradle string is not the start of a comment', () => {
  const dir = project({
    'android/app/build.gradle': [
      'android {',
      '  packagingOptions {',
      "    exclude 'META-INF/*.kotlin_module'",
      '  }',
      '  defaultConfig { applicationId "com.demo.app" }',
      '}',
      "apply plugin: 'com.google.gms.google-services' // Firebase",
      "android.packagingOptions.pickFirst '**/libc++_shared.so'",
      '/* a real comment',
      "   apply plugin: 'not.a.plugin' */",
    ].join('\n'),
  });
  assert.equal(check(dir, 'android-plugin').status, 'pass');
  assert.equal(check(dir, 'android-package').status, 'pass');
  // Real comments are still stripped.
  const commented = project({ 'android/app/build.gradle': "/* apply plugin: 'com.google.gms.google-services' */\n// apply plugin: 'com.google.gms.google-services'\nandroid { defaultConfig { applicationId \"com.demo.app\" } }" });
  assert.equal(check(commented, 'android-plugin').status, 'fail');
});

test('doctor: only test-target folders inside ios/ are skipped when looking for Info.plist', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rnfnk-049-'));
  const underTests = project({}, path.join(base, 'Tests', 'app'));
  assert.equal(check(underTests, 'ios-background').status, 'pass', 'a project that lives under a folder called Tests');
  const named = project({
    'ios/Demo/GoogleService-Info.plist': null, 'ios/Demo/Demo.entitlements': null, 'ios/Demo/Info.plist': null, 'ios/Demo/AppDelegate.swift': null,
    'ios/PushTest/GoogleService-Info.plist': '<plist/>',
    'ios/PushTest/PushTest.entitlements': '<key>aps-environment</key><string>development</string>',
    'ios/PushTest/Info.plist': '<key>UIBackgroundModes</key><array><string>remote-notification</string></array>',
    'ios/PushTest/AppDelegate.swift': 'FirebaseApp.configure()',
  });
  assert.equal(check(named, 'ios-background').status, 'pass', 'an app whose folder name ends in Test');
  // A test target's Info.plist still does not count for the app.
  const onlyInTests = project({
    'ios/Demo/Info.plist': '<plist/>',
    'ios/DemoTests/Info.plist': '<key>UIBackgroundModes</key><array><string>remote-notification</string></array>',
    'ios/DemoUITests/Info.plist': '<key>UIBackgroundModes</key><array><string>remote-notification</string></array>',
  }, path.join(base, 'plain', 'app'));
  assert.equal(check(onlyInTests, 'ios-background').status, 'warn');
});

test('doctor: JSON files saved with a UTF-8 byte order mark are read', () => {
  const BOM = '\uFEFF';
  const dir = project({
    'package.json': BOM + JSON.stringify({ name: 'app', dependencies: DEPS }),
    'android/app/google-services.json': BOM + SERVICES('com.demo.app'),
    'firebase.json': BOM + JSON.stringify({ 'react-native': { messaging_ios_foreground_presentation_options: ['badge'] } }),
  });
  const report = runDoctor(dir);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.checks.find((c) => c.id === 'android-package').status, 'pass');
  assert.ok(!report.checks.some((c) => c.id === 'firebase-json'), 'firebase.json parsed');
  assert.equal(spawnSync(process.execPath, [BIN, 'doctor', dir], { encoding: 'utf8' }).status, 0);
});
