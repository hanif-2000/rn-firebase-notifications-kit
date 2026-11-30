// Regression tests for the 0.4.2 audit fixes. Every test fails on the sources before these fixes, except the two that
// guard behaviour that must stay as it was (W1 "with onError", W4 "deleteToken: false").
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as core from '../src/core.js';
import { runDoctor } from '../src/doctor.js';

const { createPushKit, createUsePushNotifications, PERMISSION_STORAGE_KEY, TOPICS_STORAGE_KEY } = core;
const EventType = { DISMISSED: 0, PRESS: 1 };
const AndroidImportance = { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4 };
const AndroidStyle = { BIGPICTURE: 0, BIGTEXT: 1 };
const AuthorizationStatus = { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1, PROVISIONAL: 2 };
const flush = async (times = 5) => { for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const memoryStorage = (store = new Map()) => ({ store, getItem: async (k) => store.get(k) ?? null, setItem: async (k, v) => { store.set(k, v); } });

/**
 * Fake Firebase Messaging (modular API), Notifee and React Native pieces. Timers are held in `h.timers`
 * as { fn, ms } and only run when a test calls `h.runTimers()`.
 */
function harness(o = {}) {
  const h = { displayed: [], listeners: { message: [], opened: [], token: [], fg: [] }, calls: [], logged: [], prompts: 0, timers: [], clock: 0 };
  const add = (name) => (_m, fn) => { h.calls.push(`listen ${name}`); h.listeners[name].push(fn); return () => { h.listeners[name] = h.listeners[name].filter((f) => f !== fn); }; };
  h.emit = (name, value) => Promise.all(h.listeners[name].map((fn) => fn(value)));
  h.runTimers = (filter = () => true) => { const due = h.timers.filter(filter); h.timers = h.timers.filter((t) => !due.includes(t)); for (const t of due) t.fn(); };
  h.settings = o.permission ?? AuthorizationStatus.AUTHORIZED;
  const fm = {
    getMessaging: () => ({ firebaseJson: o.firebaseJson ?? {} }),
    setBackgroundMessageHandler: (_m, fn) => { h.background = fn; },
    onMessage: add('message'),
    onNotificationOpenedApp: add('opened'),
    onTokenRefresh: add('token'),
    getInitialNotification: async () => null,
    getToken: o.getToken ?? (async () => { h.calls.push('getToken'); return 'tok-1'; }),
    subscribeToTopic: async (_m, t) => { if (o.offline?.()) throw new Error('offline'); h.calls.push(`sub ${t}`); },
    unsubscribeFromTopic: async (_m, t) => { if (o.offline?.()) throw new Error('offline'); h.calls.push(`unsub ${t}`); },
    deleteToken: async () => { h.calls.push('deleteToken'); },
  };
  if (o.registered !== undefined) {
    fm.isDeviceRegisteredForRemoteMessages = () => o.registered;
    fm.registerDeviceForRemoteMessages = o.register ?? (async () => { h.calls.push('register'); });
  }
  const notifee = {
    createChannel: async (c) => c.id,
    displayNotification: o.displayNotification ?? (async (n) => { h.displayed.push(n); }),
    requestPermission: async () => ({ authorizationStatus: h.settings }),
    getNotificationSettings: async () => ({ authorizationStatus: h.settings }),
    openNotificationSettings: async (channelId) => { h.calls.push(`notifee settings ${channelId ?? 'app'}`); },
    onForegroundEvent: (fn) => { h.listeners.fg.push(fn); return () => { h.listeners.fg = h.listeners.fg.filter((f) => f !== fn); }; },
    onBackgroundEvent: (fn) => { h.bgEvent = fn; },
    getInitialNotification: async () => null,
  };
  const PermissionsAndroid = { request: o.request ?? (async () => { h.prompts += 1; return o.prompt ?? 'granted'; }) };
  const Linking = { openSettings: async () => { h.calls.push('Linking.openSettings'); } };
  h.logger = { error: (...args) => h.logged.push(['error', ...args]), warn: (...args) => h.logged.push(['warn', ...args]) };
  h.kit = createPushKit({
    fm, notifee, EventType, AndroidImportance, AndroidStyle, AuthorizationStatus,
    platform: o.platform ?? 'android', apiLevel: o.apiLevel ?? 34, PermissionsAndroid, Linking,
    setTimeout: (fn, ms) => { h.timers.push({ fn, ms }); }, now: () => h.clock, logger: h.logger,
  });
  return h;
}

/** Minimal stand-in for React: one component, effects run on demand. */
function fakeReact() {
  const r = { refs: [], states: [], effects: [], cleanups: [], refIndex: 0, stateIndex: 0 };
  r.useRef = (initial) => { const i = r.refIndex++; r.refs[i] ??= { current: initial }; return r.refs[i]; };
  r.useState = (initial) => {
    const i = r.stateIndex++;
    if (!(i in r.states)) r.states[i] = initial;
    return [r.states[i], (next) => { r.states[i] = typeof next === 'function' ? next(r.states[i]) : next; }];
  };
  r.useEffect = (fn) => { r.effects.push(fn); };
  r.render = (hook, props) => { r.refIndex = 0; r.stateIndex = 0; r.effects = []; return hook(props); };
  r.mount = () => { for (const fn of r.effects) r.cleanups.push(fn()); };
  return r;
}

// ---- W1: the hook must not swallow errors ---------------------------------------------------

test('W1: usePushNotifications without onError logs runtime errors instead of swallowing them', async () => {
  const h = harness({ getToken: async () => { throw new Error('no APNs token'); } });
  const r = fakeReact();
  const hook = createUsePushNotifications(h.kit.setupPush, r, h.logger);
  r.render(hook, {});
  r.mount();
  await flush();
  const errors = h.logged.filter(([level]) => level === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0][2].message, 'no APNs token');
});

test('W1: with onError the hook passes the error on and logs nothing', async () => {
  const h = harness({ getToken: async () => { throw new Error('no APNs token'); } });
  const r = fakeReact();
  const seen = [];
  r.render(createUsePushNotifications(h.kit.setupPush, r, h.logger), { onError: (e) => seen.push(e.message) });
  r.mount();
  await flush();
  assert.deepEqual(seen, ['no APNs token']);
  assert.deepEqual(h.logged, []);
});

// ---- W2: openSettings on iOS ----------------------------------------------------------------

test('W2: openSettings() opens the Settings app through Linking on iOS; Android keeps Notifee (and channels)', async () => {
  const ios = harness({ platform: 'ios' });
  await ios.kit.openSettings();
  assert.deepEqual(ios.calls, ['Linking.openSettings']);
  const android = harness();
  await android.kit.openSettings('orders');
  assert.deepEqual(android.calls, ['notifee settings orders']);
});

// ---- W3: nothing waits for the permission prompt ---------------------------------------------

test('W3: listeners are attached and the token is delivered while the Android prompt is still open', async () => {
  let answer;
  const h = harness({ permission: AuthorizationStatus.DENIED, request: () => new Promise((resolve) => { answer = resolve; }) });
  const tokens = [];
  const setup = h.kit.setupPush({ onToken: (t) => { tokens.push(t); } });
  await flush();
  assert.ok(answer, 'the prompt is open');
  assert.equal(h.listeners.message.length, 1);
  assert.equal(h.listeners.opened.length, 1);
  assert.equal(h.listeners.fg.length, 1);
  assert.deepEqual(tokens, ['tok-1']);
  answer('denied');
  const result = await setup;
  assert.equal(result.permission.status, 'denied');
  assert.equal(result.token, 'tok-1');
});

test('W3: Android 13+ setup prompts once; after an answer it does not prompt again at the next setupPush', async () => {
  const h = harness({ permission: AuthorizationStatus.DENIED, prompt: 'denied' });
  const first = await h.kit.setupPush({});
  assert.equal(h.prompts, 1);
  assert.equal(first.permission.status, 'denied');
  const second = await h.kit.setupPush({});
  assert.equal(h.prompts, 1, 'no second prompt');
  assert.deepEqual(second.permission, { status: 'denied', granted: false, canAsk: true });
  await h.kit.requestPermission(); // an explicit call always asks
  assert.equal(h.prompts, 2);
});

test('W3: the remembered answer survives a restart with storage; repromptWhenDenied asks anyway; granted never prompts', async () => {
  const storage = memoryStorage();
  const first = harness({ permission: AuthorizationStatus.DENIED, prompt: 'denied' });
  await first.kit.setupPush({ storage });
  assert.equal(first.prompts, 1);
  assert.equal(storage.store.get(PERMISSION_STORAGE_KEY), 'denied');

  const nextLaunch = harness({ permission: AuthorizationStatus.DENIED, prompt: 'denied' });
  await nextLaunch.kit.setupPush({ storage });
  assert.equal(nextLaunch.prompts, 0);
  await nextLaunch.kit.setupPush({ storage, repromptWhenDenied: true });
  assert.equal(nextLaunch.prompts, 1);

  const allowed = harness({ permission: AuthorizationStatus.AUTHORIZED });
  const result = await allowed.kit.setupPush({});
  assert.equal(allowed.prompts, 0);
  assert.equal(result.granted, true);
});

// ---- W4: logout and the token ----------------------------------------------------------------

test('W4: logout() clears the hook token and calls onTokenRemoved; refreshToken() delivers the next token, even an equal one', async () => {
  const h = harness();
  const r = fakeReact();
  const tokens = [];
  let removed = 0;
  const hook = createUsePushNotifications(h.kit.setupPush, r, h.logger);
  const props = { onToken: (t) => { tokens.push(t); }, onTokenRemoved: () => { removed += 1; } };
  r.render(hook, props);
  r.mount();
  await flush();
  assert.equal(r.render(hook, props).token, 'tok-1');

  const result = await h.kit.logout();
  assert.equal(result.tokenDeleted, true);
  assert.equal(r.render(hook, props).token, null);
  assert.equal(removed, 1);

  assert.equal(await h.kit.refreshToken(), 'tok-1');
  await flush();
  assert.deepEqual(tokens, ['tok-1', 'tok-1']);
  assert.equal(r.render(hook, props).token, 'tok-1');
});

test('W4: logout({ deleteToken: false }) keeps the token state', async () => {
  const h = harness();
  let removed = 0;
  await h.kit.setupPush({ onTokenRemoved: () => { removed += 1; } });
  await h.kit.logout({ deleteToken: false });
  assert.equal(removed, 0);
});

// ---- W5: iOS registration follows firebase.json ------------------------------------------------

test('W5: iOS with auto-registration on (or unset) never calls registerDeviceForRemoteMessages, even when RNFB reports "not registered"', async () => {
  for (const firebaseJson of [{}, { messaging_ios_auto_register_for_remote_messages: true }]) {
    const h = harness({ platform: 'ios', firebaseJson, registered: false });
    const result = await h.kit.setupPush({});
    assert.ok(!h.calls.includes('register'));
    assert.equal(result.token, 'tok-1');
  }
});

test('W5: iOS with auto-registration off: a slow APNs registration does not hold setupPush; the token still reaches onToken', async () => {
  let registered;
  const h = harness({
    platform: 'ios', firebaseJson: { messaging_ios_auto_register_for_remote_messages: false }, registered: false,
    register: () => new Promise((resolve) => { registered = resolve; }),
  });
  const tokens = [];
  const setup = h.kit.setupPush({ onToken: (t) => { tokens.push(t); } });
  await flush();
  assert.ok(registered, 'registration was started');
  assert.ok(!h.calls.includes('getToken'), 'getToken waits for the registration');
  assert.deepEqual(h.timers.map((t) => t.ms), [core.IOS_REGISTRATION_WAIT_MS]);
  h.runTimers();
  const result = await setup;
  assert.equal(result.token, null);
  registered();
  await flush();
  assert.deepEqual(tokens, ['tok-1']);
});

// ---- W6: navigation retries ---------------------------------------------------------------------

test('W6: navigate() throwing on a cold-start retry goes to onError, not out of the timer', async () => {
  const h = harness();
  const errors = [];
  let ready = false;
  const navigationRef = { isReady: () => ready, navigate: () => { throw new Error('navigate blew up'); } };
  await h.kit.setupPush({ navigationRef, onError: (e) => errors.push(e.message) });
  await h.emit('opened', { messageId: 'tap', data: { screen: 'Order' } });
  ready = true;
  assert.doesNotThrow(() => h.runTimers());
  assert.deepEqual(errors, ['navigate blew up']);
});

// ---- W7: storage configured late -----------------------------------------------------------------

test('W7: a blocked answer in storage is honoured even when getPermission() ran before storage was configured', async () => {
  const storage = memoryStorage(new Map([[PERMISSION_STORAGE_KEY, 'blocked']]));
  const h = harness({ permission: AuthorizationStatus.DENIED });
  assert.equal((await h.kit.getPermission()).status, 'denied'); // nothing known yet
  await h.kit.setupPush({ storage, requestPermission: false });
  assert.equal((await h.kit.getPermission()).status, 'blocked');
});

// ---- W8: one display per message -------------------------------------------------------------------

test('W8: a foreground message without an id is shown once with two instances attached', async () => {
  const h = harness();
  await h.kit.setupPush({});
  await h.kit.setupPush({});
  await h.emit('message', { data: { title: 'Hi', body: 'There' } });
  assert.equal(h.displayed.length, 1);
  h.clock += 6_000; // the same text again later is a new message
  await h.emit('message', { data: { title: 'Hi', body: 'There' } });
  assert.equal(h.displayed.length, 2);
});

// ---- onToken retry ------------------------------------------------------------------------------------

test('onToken that fails is offered the same token again after 5 s, 30 s and 2 min, then no more', async () => {
  const h = harness();
  const errors = [];
  let calls = 0;
  let failing = true;
  await h.kit.setupPush({ onToken: async () => { calls += 1; if (failing) throw new Error('server 500'); }, onError: (e) => errors.push(e.message) });
  await flush();
  assert.equal(calls, 1);
  const delays = [];
  for (let i = 0; i < 3; i++) {
    assert.equal(h.timers.length, 1);
    delays.push(h.timers[0].ms);
    h.runTimers();
    await flush();
  }
  assert.deepEqual(delays, [5_000, 30_000, 120_000]);
  assert.deepEqual(delays, core.TOKEN_RETRY_DELAYS_MS);
  assert.equal(calls, 4);
  assert.equal(h.timers.length, 0, 'no fourth retry');
  assert.equal(errors.length, 4);

  const ok = harness();
  let okCalls = 0;
  failing = true;
  await ok.kit.setupPush({ onToken: async () => { okCalls += 1; if (failing) throw new Error('server 500'); }, onError: () => {} });
  await flush();
  failing = false;
  ok.runTimers();
  await flush();
  assert.equal(okCalls, 2);
  assert.equal(ok.timers.length, 0, 'a successful retry schedules nothing');
});

// ---- topics -----------------------------------------------------------------------------------------

test('syncTopics sends only changes; { force: true } sends everything again', async () => {
  const h = harness();
  await h.kit.syncTopics({ offers: true, news: false });
  assert.deepEqual(h.calls, ['sub offers', 'unsub news']);
  h.calls.length = 0;
  await h.kit.syncTopics({ offers: true, news: false });
  assert.deepEqual(h.calls, []);
  await h.kit.syncTopics({ offers: false, news: true });
  assert.deepEqual(h.calls, ['unsub offers', 'sub news']);
  h.calls.length = 0;
  await h.kit.syncTopics({ offers: false, news: true }, { force: true });
  assert.deepEqual(h.calls, ['unsub offers', 'sub news']);
});

test('logout() while offline keeps the topics it could not unsubscribe and retries them on the next token', async () => {
  let offline = false;
  const storage = memoryStorage();
  const h = harness({ offline: () => offline });
  await h.kit.setupPush({ storage });
  await h.kit.syncTopics({ offers: true });
  offline = true;
  const result = await h.kit.logout({ deleteToken: false });
  assert.deepEqual(result.failed.map((f) => f.topic), ['offers']);
  assert.deepEqual(JSON.parse(storage.store.get(TOPICS_STORAGE_KEY)), { subscribed: ['offers'], unsubscribed: [], pending: { offers: false } });
  offline = false;
  h.calls.length = 0;
  await h.emit('token', 'tok-2');
  await flush();
  assert.deepEqual(h.calls.filter((c) => c.startsWith('unsub')), ['unsub offers']);
  assert.deepEqual(JSON.parse(storage.store.get(TOPICS_STORAGE_KEY)).subscribed, []);
});

// ---- display -------------------------------------------------------------------------------------------

test('display: the message id is the Notifee id; a foreground notification.android.imageUrl is shown as a big picture', async () => {
  const h = harness();
  await h.kit.setupPush({});
  await h.emit('message', { messageId: 'm-1', notification: { title: 'T', body: 'B', android: { imageUrl: 'https://example.com/a.png' } }, data: {} });
  assert.equal(h.displayed[0].id, 'm-1');
  assert.equal(h.displayed[0].android.largeIcon, 'https://example.com/a.png');
  assert.deepEqual(h.displayed[0].android.style, { type: AndroidStyle.BIGPICTURE, picture: 'https://example.com/a.png' });
  await h.emit('message', { data: { title: 'no id' } });
  assert.ok(!('id' in h.displayed[1]));
  assert.ok(!('largeIcon' in h.displayed[1].android));
});

test('display: an image that Notifee cannot show does not cost the notification', async () => {
  const shown = [];
  const h = harness({ displayNotification: async (n) => { if (n.android.largeIcon) throw new Error('bad image'); shown.push(n); } });
  const errors = [];
  await h.kit.setupPush({ onError: (e) => errors.push(e) });
  await h.emit('message', { messageId: 'm-2', notification: { title: 'T', android: { imageUrl: 'https://example.com/broken.png' } }, data: {} });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].android.style, undefined);
  assert.deepEqual(errors, []);
  assert.equal(h.logged.filter(([level]) => level === 'warn').length, 1);
});

// ---- doctor ----------------------------------------------------------------------------------------------

const DEPS = { '@react-native-firebase/app': '^23.0.0', '@react-native-firebase/messaging': '^23.0.0', '@notifee/react-native': '^9.0.0' };
function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnfnk-audit-'));
  for (const [name, contents] of Object.entries({ 'package.json': JSON.stringify({ name: 'app', dependencies: DEPS }), ...files })) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return dir;
}
const check = (dir, id) => runDoctor(dir).checks.find((c) => c.id === id);

test('doctor: a handler registered in a file the entry imports passes', () => {
  const dir = project({ 'index.js': "import './src/push';\nAppRegistry.registerComponent('app', () => App);\n", 'src/push.ts': 'registerBackgroundHandler();\n' });
  const entry = check(dir, 'entry');
  assert.equal(entry.status, 'pass');
  assert.match(entry.detail, /src[\\/]push\.ts/);
});

test('doctor: a commented-out handler call does not count', () => {
  assert.equal(check(project({ 'index.js': '// TODO: call registerBackgroundHandler() here later\n/* setBackgroundMessageHandler(x) */\n' }), 'entry').status, 'fail');
});

test('doctor: an import graph deeper than the search is a warning, not a failure', () => {
  const files = { 'index.js': "import './a0';\n" };
  for (let i = 0; i < 6; i++) files[`a${i}.js`] = `import './a${i + 1}';\n`;
  files['a6.js'] = 'registerBackgroundHandler();\n';
  assert.equal(check(project(files), 'entry').status, 'warn');
});

test('doctor: the Google services plugin applied through a version catalog alias or settings.gradle passes; an unmatched alias warns', () => {
  const app = 'plugins { alias(libs.plugins.google.services) }\nandroid { defaultConfig { applicationId = "com.x" } }\n';
  const base = { 'index.js': 'registerBackgroundHandler();\n', 'android/app/build.gradle.kts': app, 'android/build.gradle.kts': 'plugins { alias(libs.plugins.google.services) apply false }\n' };
  const catalog = '[plugins]\ngoogle-services = { id = "com.google.gms.google-services", version = "4.4.2" }\n';
  assert.equal(check(project({ ...base, 'android/gradle/libs.versions.toml': catalog }), 'android-plugin').status, 'pass');
  assert.equal(check(project(base), 'android-plugin').status, 'warn');

  const viaSettings = {
    'index.js': 'registerBackgroundHandler();\n',
    'android/settings.gradle': "pluginManagement { plugins { id 'com.google.gms.google-services' version '4.4.2' } }\n",
    'android/build.gradle': '// nothing here\n',
    'android/app/build.gradle': "plugins { id 'com.google.gms.google-services' }\n",
  };
  assert.equal(check(project(viaSettings), 'android-plugin').status, 'pass');
  const commentedOut = { ...viaSettings, 'android/app/build.gradle': "// apply plugin: 'com.google.gms.google-services'\n" };
  assert.equal(check(project(commentedOut), 'android-plugin').status, 'fail');
});

// ---- packaging ----------------------------------------------------------------------------------------------

test('package.json: /core and /doctor types resolve for moduleResolution "node" too (typesVersions)', () => {
  const root = new URL('..', import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'));
  for (const sub of ['core', 'doctor']) {
    const [target] = pkg.typesVersions['*'][sub];
    assert.equal(target, pkg.exports[`./${sub}`].types.replace('./', ''));
    assert.ok(fs.existsSync(new URL(target, root)));
  }
});
