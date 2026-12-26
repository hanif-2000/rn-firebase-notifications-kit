// Installation ID messaging (React Native Firebase 27+): the kit must use register / onRegistered / unregister
// when the app opted in, and must not touch the FCM token functions, which reject in that mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushKit, createUsePushNotifications } from '../src/core.js';

const EventType = { DISMISSED: 0, PRESS: 1 };
const AndroidImportance = { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4 };
const AuthorizationStatus = { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1, PROVISIONAL: 2 };

const coded = (code) => Object.assign(new Error(code), { code });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Fake React Native Firebase Messaging 27+.
 * `enabled`: the app opted in. `cached`: the ID onRegistered() replays to a new listener.
 * `emitOnRegister`: the ID a register() call announces through the listeners (null = announces nothing).
 */
function harness({ enabled = true, cached = null, emitOnRegister = 'fid-1', platform = 'android', firebaseJson = {} } = {}) {
  const h = { calls: [], timers: [], registered: new Set(), cached };
  h.emit = (id) => { h.cached = id; for (const listener of [...h.registered]) listener(id); };
  const fm = {
    getMessaging: () => ({ firebaseJson }),
    setBackgroundMessageHandler: () => {},
    onMessage: () => () => {},
    onNotificationOpenedApp: () => () => {},
    getInitialNotification: async () => null,
    getToken: async () => { h.calls.push('getToken'); if (enabled) throw coded('messaging/token-api-disabled'); return 'tok-1'; },
    deleteToken: async () => { h.calls.push('deleteToken'); if (enabled) throw coded('messaging/token-api-disabled'); },
    onTokenRefresh: () => { h.calls.push('onTokenRefresh'); if (enabled) throw coded('messaging/token-api-disabled'); return () => {}; },
    register: async () => { h.calls.push('register'); if (!enabled) throw coded('messaging/installation-id-not-enabled'); if (emitOnRegister) h.emit(emitOnRegister); },
    unregister: async () => { h.calls.push('unregister'); if (!enabled) throw coded('messaging/installation-id-not-enabled'); h.cached = null; },
    onRegistered: (_m, listener) => {
      h.calls.push('onRegistered');
      if (!enabled) throw coded('messaging/installation-id-not-enabled');
      h.registered.add(listener);
      if (h.cached) listener(h.cached);
      return () => { h.registered.delete(listener); };
    },
    isDeviceRegisteredForRemoteMessages: () => false,
    registerDeviceForRemoteMessages: async () => { h.calls.push('registerDevice'); },
    subscribeToTopic: async () => {},
    unsubscribeFromTopic: async () => {},
  };
  const notifee = {
    createChannel: async (channel) => channel.id,
    displayNotification: async () => {},
    requestPermission: async () => ({ authorizationStatus: AuthorizationStatus.AUTHORIZED }),
    getNotificationSettings: async () => ({ authorizationStatus: AuthorizationStatus.AUTHORIZED }),
    onForegroundEvent: () => () => {},
    onBackgroundEvent: () => {},
    getInitialNotification: async () => null,
  };
  h.errors = [];
  h.fm = fm;
  h.kit = createPushKit({ fm, notifee, EventType, AndroidImportance, AuthorizationStatus, platform, apiLevel: 30, setTimeout: (fn) => { h.timers.push(fn); } });
  return h;
}

test('opted in: setupPush registers, and onToken receives the Installation ID with its type', async () => {
  const h = harness();
  const got = [];
  const result = await h.kit.setupPush({ onToken: (value, info) => { got.push([value, info]); }, onError: (e) => h.errors.push(e) });
  await settle();
  assert.deepEqual(got, [['fid-1', { type: 'installation-id' }]]);
  assert.equal(result.token, 'fid-1');
  assert.ok(h.calls.includes('register'));
  assert.ok(!h.calls.includes('getToken') && !h.calls.includes('onTokenRefresh'), 'the token functions reject in this mode and must not be called');
  assert.deepEqual(h.errors, []);
});

test('opted in: an ID that is already known is replayed, and register() announcing nothing does not lose it', async () => {
  const h = harness({ cached: 'fid-known', emitOnRegister: null });
  const got = [];
  const result = await h.kit.setupPush({ onToken: (value) => { got.push(value); } });
  await settle();
  assert.deepEqual(got, ['fid-known']);
  assert.equal(result.token, 'fid-known');
});

test('opted in: a rotated Installation ID goes to onToken; the same one is not delivered twice', async () => {
  const h = harness();
  const got = [];
  await h.kit.setupPush({ onToken: (value) => { got.push(value); } });
  await settle();
  h.emit('fid-1');
  h.emit('fid-2');
  await settle();
  assert.deepEqual(got, ['fid-1', 'fid-2']);
});

test('opted in: unsubscribe removes the onRegistered listener', async () => {
  const h = harness();
  const got = [];
  const push = await h.kit.setupPush({ onToken: (value) => { got.push(value); } });
  await settle();
  push.unsubscribe();
  assert.equal(h.registered.size, 0);
  h.emit('fid-late');
  await settle();
  assert.deepEqual(got, ['fid-1']);
});

test('opted in: a failing register() goes to onError and setup still resolves', async () => {
  const h = harness();
  h.fm.register = async () => { throw new Error('no network'); };
  const result = await h.kit.setupPush({ onError: (e) => h.errors.push(e.message) });
  assert.equal(result.token, null);
  assert.deepEqual(h.errors, ['no network']);
});

test('opted in: logout() unregisters instead of deleting a token, and onTokenRemoved runs', async () => {
  const h = harness();
  let removed = 0;
  await h.kit.setupPush({ onTokenRemoved: () => { removed += 1; } });
  const result = await h.kit.logout();
  assert.equal(result.tokenDeleted, true);
  assert.equal(result.tokenError, null);
  assert.ok(h.calls.includes('unregister'));
  assert.ok(!h.calls.includes('deleteToken'));
  assert.equal(removed, 1);
});

test('opted in: logout() before any setupPush() still picks unregister', async () => {
  const h = harness();
  const result = await h.kit.logout();
  assert.equal(result.tokenDeleted, true);
  assert.deepEqual(h.calls.filter((c) => c === 'unregister' || c === 'deleteToken'), ['unregister']);
  assert.equal(h.registered.size, 0, 'the probe listener is removed');
});

test('opted in: logout({ deleteToken: false }) does not unregister', async () => {
  const h = harness();
  const result = await h.kit.logout({ deleteToken: false });
  assert.equal(result.tokenDeleted, false);
  assert.ok(!h.calls.includes('unregister'));
});

test('opted in: refreshToken() after logout registers again and delivers the same ID again', async () => {
  const h = harness();
  const got = [];
  await h.kit.setupPush({ onToken: (value) => { got.push(value); } });
  await settle();
  await h.kit.logout();
  const id = await h.kit.refreshToken();
  await settle();
  assert.equal(id, 'fid-1');
  assert.deepEqual(got, ['fid-1', 'fid-1'], 'after logout the same ID is a new delivery');
  assert.ok(!h.calls.includes('getToken'));
  assert.equal(h.registered.size, 1, 'only the setupPush listener is left');
});

test('opted in: refreshToken() resolves with null when no ID arrives in time', async () => {
  const h = harness({ emitOnRegister: null });
  const pending = h.kit.refreshToken();
  await settle();
  assert.equal(h.timers.length, 1, 'one timeout is waiting');
  h.timers.shift()();
  assert.equal(await pending, null);
  assert.equal(h.registered.size, 0);
});

test('opted in, iOS with auto-registration off: APNs registration still happens before register()', async () => {
  const h = harness({ platform: 'ios', firebaseJson: { messaging_ios_auto_register_for_remote_messages: false } });
  await h.kit.setupPush();
  const order = h.calls.filter((c) => c === 'registerDevice' || c === 'register');
  assert.deepEqual(order, ['registerDevice', 'register']);
});

test('React Native Firebase 27+ without the opt-in: the token functions are used as before', async () => {
  const h = harness({ enabled: false });
  const got = [];
  const result = await h.kit.setupPush({ onToken: (value, info) => { got.push([value, info]); }, onError: (e) => h.errors.push(e) });
  await settle();
  assert.deepEqual(got, [['tok-1', { type: 'token' }]]);
  assert.equal(result.token, 'tok-1');
  assert.ok(!h.calls.includes('register'));
  assert.deepEqual(h.errors, []);
  await h.kit.logout();
  assert.ok(h.calls.includes('deleteToken') && !h.calls.includes('unregister'));
  assert.equal(h.calls.filter((c) => c === 'onRegistered').length, 1, 'the mode is detected once and remembered');
});

test('an unexpected onRegistered() error is reported, not mistaken for "not opted in"', async () => {
  const h = harness();
  h.fm.onRegistered = () => { throw new Error('native module missing'); };
  const result = await h.kit.setupPush({ onError: (e) => h.errors.push(e.message) });
  // The mode stays unknown, so the token path is tried next; in this fake that is rejected too, and reported too.
  assert.deepEqual(h.errors, ['native module missing', 'messaging/token-api-disabled']);
  assert.equal(result.token, null);
  assert.ok(!h.calls.includes('register'));
});

test('hook: token state holds the Installation ID and onToken gets the type', async () => {
  const h = harness();
  let state;
  let cleanup;
  const react = {
    useRef: (value) => ({ current: value }),
    useState: (initial) => { state = initial; return [state, (update) => { state = typeof update === 'function' ? update(state) : update; }]; },
    useEffect: (fn) => { cleanup = fn(); },
  };
  const got = [];
  createUsePushNotifications(h.kit.setupPush, react)({ onToken: (value, info) => { got.push(info.type); } });
  await settle(); await settle();
  assert.equal(state.token, 'fid-1');
  assert.equal(state.ready, true);
  assert.deepEqual(got, ['installation-id']);
  cleanup();
});

test('a failing onToken is called once per attempt when the same ID arrives twice (replay + register)', async () => {
  // onRegistered() replays the cached ID to the new listener, and register() announces the same ID again.
  const h = harness({ cached: 'fid-1', emitOnRegister: 'fid-1' });
  let calls = 0;
  const errors = [];
  const push = await h.kit.setupPush({ onToken: async () => { calls += 1; throw new Error('server down'); }, onError: (e) => errors.push(e) });
  await settle();
  assert.equal(calls, 1, 'one call for one ID');
  assert.equal(errors.length, 1);
  assert.equal(h.timers.length, 1, 'one retry scheduled, not two');
  h.timers.shift()();
  await settle();
  assert.equal(calls, 2, 'the retry calls once');
  assert.equal(h.timers.length, 1, 'and schedules one further retry');
  // The same ID arriving again while a retry is waiting does not start a second series.
  h.emit('fid-1');
  await settle();
  assert.equal(calls, 2);
  assert.equal(h.timers.length, 1);
  // A different ID is delivered at once; the old ID's retry then does nothing.
  h.emit('fid-2');
  await settle();
  assert.equal(calls, 3);
  const stale = h.timers.shift();
  stale();
  await settle();
  assert.equal(calls, 3);
  push.unsubscribe();
});

test('after the retries are used up, the same ID arriving again is offered again', async () => {
  const h = harness({ cached: null, emitOnRegister: 'fid-1' });
  let calls = 0;
  let fail = true;
  const push = await h.kit.setupPush({ onToken: async () => { calls += 1; if (fail) throw new Error('server down'); }, onError: () => {} });
  await settle();
  while (h.timers.length) { h.timers.shift()(); await settle(); }
  const used = calls;
  assert.ok(used > 1);
  fail = false;
  h.emit('fid-1');
  await settle();
  assert.equal(calls, used + 1);
  h.emit('fid-1'); // delivered: not offered again
  await settle();
  assert.equal(calls, used + 1);
  push.unsubscribe();
});

test('types: TokenInfo is exported from the root and from /core', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  assert.match(read('index.d.ts'), /export interface TokenInfo\b/);
  const reExport = /export type \{([\s\S]*?)\} from '\.\/index\.js';/.exec(read('core.d.ts'));
  assert.ok(reExport, 'core.d.ts re-exports types from index');
  assert.ok(reExport[1].split(',').map((name) => name.trim()).includes('TokenInfo'));
});
