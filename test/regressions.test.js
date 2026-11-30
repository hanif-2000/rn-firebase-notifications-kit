// Regression tests for the 0.4.0 fixes. Each test starts from a repro that failed on 0.3.0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushKit, createUsePushNotifications, PENDING_OPEN_MAX_AGE_MS, TOPICS_STORAGE_KEY } from '../src/core.js';

const EventType = { DISMISSED: 0, PRESS: 1 };
const AndroidImportance = { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4 };
const AuthorizationStatus = { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1, PROVISIONAL: 2 };
const flush = async (times = 5) => { for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

/**
 * Fakes with multi-listener emitters, like the real native ones: every subscribe adds a listener
 * and returns its own remover. `h.emit(name, value)` fires all current listeners.
 */
function harness(o = {}) {
  const h = { displayed: [], listeners: { message: [], opened: [], token: [], fg: [] }, calls: [], logged: [], prompts: 0, clock: 0 };
  const add = (name) => (_m, fn) => { h.listeners[name].push(fn); return () => { h.listeners[name] = h.listeners[name].filter((f) => f !== fn); }; };
  h.emit = (name, value) => Promise.all(h.listeners[name].map((fn) => fn(value)));
  const fm = {
    // Like RNFB's messaging instance: `firebaseJson` is its parsed copy of the app's firebase.json.
    getMessaging: o.getMessaging ?? (() => ({ firebaseJson: o.firebaseJson ?? {} })),
    setBackgroundMessageHandler: (_m, fn) => { h.background = fn; },
    onMessage: add('message'),
    onNotificationOpenedApp: add('opened'),
    onTokenRefresh: add('token'),
    getInitialNotification: o.fcmInitial ?? (async () => null),
    getToken: o.getToken ?? (async () => 'tok-1'),
    subscribeToTopic: o.subscribe ?? (async (_m, t) => { h.calls.push(`sub ${t}`); }),
    unsubscribeFromTopic: o.unsubscribe ?? (async (_m, t) => { h.calls.push(`unsub ${t}`); }),
    deleteToken: o.deleteToken ?? (async () => { h.calls.push('deleteToken'); }),
  };
  // Optional, like RNFB: a boolean getter (Android always true) and a register call.
  if (o.registered !== undefined) {
    fm.isDeviceRegisteredForRemoteMessages = () => { h.calls.push('isRegistered'); return o.registered; };
    fm.registerDeviceForRemoteMessages = o.register ?? (async () => { h.calls.push('register'); });
  }
  if (o.getTokenRecord) fm.getToken = async () => { h.calls.push('getToken'); return 'tok-ios'; };
  const notifee = {
    createChannel: async (c) => c.id,
    displayNotification: async (n) => { h.displayed.push(n); },
    requestPermission: async () => ({ authorizationStatus: o.permission ?? AuthorizationStatus.AUTHORIZED }),
    getNotificationSettings: async () => ({ authorizationStatus: o.permission ?? AuthorizationStatus.AUTHORIZED }),
    onForegroundEvent: (fn) => { h.listeners.fg.push(fn); return () => { h.listeners.fg = h.listeners.fg.filter((f) => f !== fn); }; },
    onBackgroundEvent: (fn) => { h.bgEvent = fn; },
    getInitialNotification: async () => null,
  };
  const PermissionsAndroid = { request: async () => { h.prompts += 1; return o.prompt ?? 'granted'; } };
  const logger = { error: (...args) => h.logged.push(['error', ...args]), warn: (...args) => h.logged.push(['warn', ...args]) };
  h.kit = createPushKit({
    fm, notifee, EventType, AndroidImportance, AuthorizationStatus,
    platform: o.platform ?? 'android', apiLevel: o.apiLevel ?? 34, PermissionsAndroid,
    setTimeout: o.setTimeout ?? ((fn) => setTimeout(fn, 0)), now: () => h.clock, logger,
  });
  return h;
}

/** Minimal stand-in for React: one component, effects run on demand, StrictMode = mount, unmount, mount. */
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
  r.unmount = () => { for (const off of r.cleanups.splice(0)) off?.(); };
  return r;
}

const dataMessage = (id, extra = {}) => ({ messageId: id, data: { title: 'T', ...extra } });

// ---- R1: lifecycle ----------------------------------------------------------------------

test('R1: unsubscribe() before setupPush resolves tears down; StrictMode mount/unmount/mount leaves one set of listeners', async () => {
  const h = harness();
  // The README pattern from 0.3.0 leaked here: cleanup ran before `.then` had stored `stop`.
  const effect = () => { const push = h.kit.setupPush({}); return () => push.unsubscribe(); };
  effect()(); // mount + StrictMode unmount, before setup finished
  const cleanup = effect();
  await flush();
  assert.equal(h.listeners.message.length, 1, 'onMessage listeners');
  assert.equal(h.listeners.opened.length, 1);
  assert.equal(h.listeners.token.length, 1);
  assert.equal(h.listeners.fg.length, 1);
  await h.emit('message', dataMessage('x'));
  assert.equal(h.displayed.length, 1, 'one message, one notification');
  cleanup();
  assert.deepEqual([h.listeners.message.length, h.listeners.opened.length, h.listeners.token.length, h.listeners.fg.length], [0, 0, 0, 0]);
});

test('R1: unsubscribe while setup is mid-way removes listeners attached after it', async () => {
  let release;
  const h = harness({ getToken: () => new Promise((resolve) => { release = resolve; }) });
  const push = h.kit.setupPush({});
  await flush();
  assert.equal(h.listeners.message.length, 1);
  push.unsubscribe();
  release('tok');
  const result = await push;
  assert.equal(h.listeners.message.length + h.listeners.opened.length + h.listeners.token.length + h.listeners.fg.length, 0);
  assert.equal(typeof result.unsubscribe, 'function');
});

test('R1: a cancelled instance does not prompt for permission (StrictMode would otherwise ask twice)', async () => {
  const h = harness({ apiLevel: 34, permission: AuthorizationStatus.DENIED });
  h.kit.setupPush({}).unsubscribe();
  await h.kit.setupPush({});
  assert.equal(h.prompts, 1);
});

test('R1: concurrent requestPermission() calls share one prompt', async () => {
  const h = harness({ apiLevel: 34 });
  const [a, b] = await Promise.all([h.kit.requestPermission(), h.kit.requestPermission()]);
  assert.equal(h.prompts, 1);
  assert.deepEqual(a, b);
});

test('R1: usePushNotifications under StrictMode: one live setup, state filled, torn down on unmount', async () => {
  const h = harness();
  const React = fakeReact();
  const usePush = createUsePushNotifications(h.kit.setupPush, React);
  const seen = [];
  React.render(usePush, { onNotification: (n) => seen.push(`old ${n.id}`) });
  React.mount();
  React.unmount(); // StrictMode
  React.mount();
  await flush();
  assert.equal(h.listeners.message.length, 1);
  const state = React.render(usePush, { onNotification: (n) => seen.push(`new ${n.id}`) }); // re-render with a new inline callback
  assert.deepEqual(state, { ready: true, granted: true, permission: { status: 'granted', granted: true, canAsk: false }, token: 'tok-1' });
  await h.emit('message', dataMessage('m1'));
  assert.deepEqual(seen, ['new m1'], 'the latest callback is used, without re-running setup');
  React.unmount();
  assert.equal(h.listeners.message.length + h.listeners.opened.length + h.listeners.token.length + h.listeners.fg.length, 0);
});

// ---- R2: per-instance open listener and pending taps -----------------------------------

test('R2: one instance unsubscribing does not break taps for another', async () => {
  const h = harness();
  const opens = [];
  const a = await h.kit.setupPush({ onOpen: () => { opens.push('a'); } });
  await h.kit.setupPush({ onOpen: () => { opens.push('b'); } });
  a.unsubscribe();
  await h.emit('opened', { messageId: 'tap1', data: {} });
  assert.deepEqual(opens, ['b']);
});

test('R2: with two live instances a tap is delivered once, to the newest; the older takes over when it leaves', async () => {
  const h = harness();
  const opens = [];
  await h.kit.setupPush({ onOpen: (n) => { opens.push(`a ${n.id}`); } });
  const b = await h.kit.setupPush({ onOpen: (n) => { opens.push(`b ${n.id}`); } });
  await h.emit('opened', { messageId: 't1', data: {} });
  b.unsubscribe();
  await h.emit('opened', { messageId: 't2', data: {} });
  assert.deepEqual(opens, ['b t1', 'a t2']);
});

test('R2: taps queued with no instance attached are replayed once if recent, dropped if stale', async () => {
  const h = harness();
  h.kit.registerBackgroundHandler();
  const press = (id) => h.bgEvent({ type: EventType.PRESS, detail: { notification: { id: `n-${id}`, data: { _rnfnkId: id } } } });
  h.clock = 0;
  await press('old');
  h.clock = PENDING_OPEN_MAX_AGE_MS + 1;
  await press('recent');
  const opens = [];
  const first = await h.kit.setupPush({ onOpen: (n) => { opens.push(n.id); } });
  first.unsubscribe();
  await h.kit.setupPush({ onOpen: (n) => { opens.push(`again ${n.id}`); } });
  assert.deepEqual(opens, ['recent'], 'stale tap dropped, recent tap delivered once and not replayed to a later instance');
});

test('R2: pendingOpenMaxAgeMs can be changed', async () => {
  const h = harness();
  h.kit.registerBackgroundHandler();
  await h.bgEvent({ type: EventType.PRESS, detail: { notification: { id: 'n', data: { _rnfnkId: 'x' } } } });
  h.clock = 10 * 60_000;
  const opens = [];
  await h.kit.setupPush({ pendingOpenMaxAgeMs: 15 * 60_000, onOpen: (n) => { opens.push(n.id); } });
  assert.deepEqual(opens, ['x']);
});

test('R2: a tap without an id reported by two listeners is delivered once', async () => {
  const h = harness();
  const opens = [];
  await h.kit.setupPush({ onOpen: () => { opens.push(1); } });
  await h.kit.setupPush({ onOpen: () => { opens.push(2); } });
  await h.emit('opened', { notification: { title: 'Hi' }, data: { a: '1' } }); // both instances' native listeners fire
  assert.equal(opens.length, 1);
});

// ---- R3 / R5: errors and tokens ---------------------------------------------------------

const noFirebase = () => { throw new Error("No Firebase App '[DEFAULT]' has been created"); };

test('R3: Firebase not configured: setupPush resolves and reports to onError; Notifee taps still work', async () => {
  const h = harness({ getMessaging: noFirebase });
  const errors = [];
  const result = await h.kit.setupPush({ onError: (e) => errors.push(e.message) });
  assert.deepEqual(errors, ["No Firebase App '[DEFAULT]' has been created"]);
  assert.equal(result.token, null);
  assert.equal(h.listeners.fg.length, 1);
});

test('R3: Firebase not configured: registerBackgroundHandler logs instead of throwing at app launch', () => {
  const h = harness({ getMessaging: noFirebase });
  assert.doesNotThrow(() => h.kit.registerBackgroundHandler());
  assert.equal(h.logged[0][0], 'error');
  assert.match(String(h.logged[0][2].message), /No Firebase App/);
  assert.equal(typeof h.bgEvent, 'function', 'Notifee background events are still registered');
  const errors = [];
  harness({ getMessaging: noFirebase }).kit.registerBackgroundHandler({ onError: (e) => errors.push(e.message) });
  assert.equal(errors.length, 1);
});

test('R3: without onError, runtime errors are logged, not swallowed', async () => {
  const h = harness({ getToken: async () => { throw new Error('no APNs token'); } });
  await h.kit.setupPush({});
  assert.match(String(h.logged.find((l) => l[0] === 'error')[2].message), /no APNs token/);
});

test('R3: invalid options still reject (programmer error)', async () => {
  await assert.rejects(harness().kit.setupPush({ defaultChannel: 'nope' }), /not one of the configured channels/);
  assert.throws(() => harness().kit.registerBackgroundHandler({ channels: [{ id: 'a', name: 'A', importance: 'loud' }] }), /Unknown channel importance/);
});

test('R3: background onMessage throwing is reported and the notification is still shown', async () => {
  const h = harness();
  const errors = [];
  h.kit.registerBackgroundHandler({ onMessage: async () => { throw new Error('analytics down'); }, onError: (e) => errors.push(e.message) });
  await h.background(dataMessage('bg1'));
  assert.deepEqual(errors, ['analytics down']);
  assert.equal(h.displayed.length, 1);
});

test('R3: async onNotification rejection goes to onError', async () => {
  const h = harness();
  const errors = [];
  await h.kit.setupPush({ onNotification: async () => { throw new Error('store failed'); }, onError: (e) => errors.push(e.message) });
  await h.emit('message', dataMessage('m'));
  await flush();
  assert.deepEqual(errors, ['store failed']);
});

test('R5: async onToken rejection reaches onError, no unhandled rejection', async () => {
  const h = harness({ setTimeout: () => {} }); // the retry timer (0.4.2) never fires in this test
  const errors = [];
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  await h.kit.setupPush({ onToken: async () => { throw new Error('saveDeviceToken 500'); }, onError: (e) => errors.push(e.message) });
  await flush();
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(errors, ['saveDeviceToken 500']);
  assert.deepEqual(unhandled, []);
});

test('R5: onToken calls run one at a time, in order, without duplicates', async () => {
  const h = harness({ getToken: async () => 't1' });
  const log = [];
  let releaseFirst;
  await h.kit.setupPush({
    onToken: (t) => {
      log.push(`start ${t}`);
      if (t === 't1') return new Promise((resolve) => { releaseFirst = () => { log.push('end t1'); resolve(); }; });
      log.push(`end ${t}`);
      return undefined;
    },
  });
  await flush();
  await h.emit('token', 't2');
  await h.emit('token', 't2'); // same token again
  await flush();
  assert.deepEqual(log, ['start t1'], 't2 waits for the t1 save to finish');
  releaseFirst();
  await flush();
  assert.deepEqual(log, ['start t1', 'end t1', 'start t2', 'end t2']);
});

test('R5: an older token queued behind a newer one is skipped', async () => {
  const h = harness({ getToken: async () => 't1' });
  const saved = [];
  let releaseFirst;
  await h.kit.setupPush({ onToken: (t) => { saved.push(t); if (t === 't1') return new Promise((resolve) => { releaseFirst = resolve; }); return undefined; } });
  await flush();
  h.emit('token', 't2');
  h.emit('token', 't3');
  releaseFirst();
  await flush();
  assert.deepEqual(saved, ['t1', 't3'], 't2 was overtaken before its turn');
});

test('R5: a refresh during getToken() wins over the getToken() result', async () => {
  let resolveGet;
  const h = harness({ getToken: () => new Promise((resolve) => { resolveGet = resolve; }) });
  const saved = [];
  const push = h.kit.setupPush({ onToken: (t) => { saved.push(t); } });
  await flush();
  await h.emit('token', 'fresh');
  resolveGet('stale');
  const result = await push;
  await flush();
  assert.deepEqual(saved, ['fresh']);
  assert.equal(result.token, 'fresh');
});

// ---- R4: Android 13+ permission ---------------------------------------------------------

test('R4: Android 13+: after never_ask_again, getPermission agrees with requestPermission', async () => {
  const h = harness({ apiLevel: 34, permission: AuthorizationStatus.DENIED, prompt: 'never_ask_again' });
  const requested = await h.kit.requestPermission();
  assert.deepEqual(await h.kit.getPermission(), requested);
  assert.deepEqual(requested, { status: 'blocked', granted: false, canAsk: false });
});

test('R4: Android 13+: the blocked state survives a restart when storage is configured', async () => {
  const store = new Map();
  const storage = { getItem: async (k) => store.get(k) ?? null, setItem: async (k, v) => { store.set(k, v); } };
  const first = harness({ apiLevel: 34, permission: AuthorizationStatus.DENIED, prompt: 'never_ask_again' });
  first.kit.registerBackgroundHandler({ storage });
  await first.kit.requestPermission();
  const second = harness({ apiLevel: 34, permission: AuthorizationStatus.DENIED }); // a new app launch
  second.kit.registerBackgroundHandler({ storage });
  assert.equal((await second.kit.getPermission()).status, 'blocked');
  const fresh = harness({ apiLevel: 34, permission: AuthorizationStatus.DENIED }); // never asked, no storage
  assert.equal((await fresh.kit.getPermission()).status, 'denied', 'unknown without a prompt: reported as askable');
});

test('R4: Android 13+: a later "denied" answer clears a remembered block', async () => {
  let answer = 'never_ask_again';
  const h = harness({ apiLevel: 34, permission: AuthorizationStatus.DENIED });
  h.kit = createPushKit({
    fm: { getMessaging: () => ({}) }, notifee: { getNotificationSettings: async () => ({ authorizationStatus: 0 }) },
    EventType, AndroidImportance, AuthorizationStatus, platform: 'android', apiLevel: 34,
    PermissionsAndroid: { request: async () => answer },
  });
  await h.kit.requestPermission();
  answer = 'denied';
  await h.kit.requestPermission();
  assert.equal((await h.kit.getPermission()).status, 'denied');
});

// ---- R6: navigation and display ---------------------------------------------------------

test('R6: async onOpen returning false does not navigate; async undefined does', async () => {
  const h = harness();
  const navs = [];
  const navigationRef = { isReady: () => true, navigate: (name) => navs.push(name) };
  await h.kit.setupPush({ navigationRef, onOpen: async (n) => (n.id === 'skip' ? false : undefined) });
  await h.emit('opened', { messageId: 'skip', data: { screen: 'Order' } });
  await h.emit('opened', { messageId: 'go', data: { screen: 'Inbox' } });
  await flush();
  assert.deepEqual(navs, ['Inbox']);
});

test('R6: iOS notifications shown by the kit play the default sound; iosSound overrides or disables it', async () => {
  const h = harness({ platform: 'ios' });
  await h.kit.setupPush({});
  await h.emit('message', dataMessage('a'));
  assert.deepEqual(h.displayed[0].ios, { sound: 'default' });
  h.kit.registerBackgroundHandler({ iosSound: 'chime.caf' });
  await h.background(dataMessage('b'));
  assert.deepEqual(h.displayed[1].ios, { sound: 'chime.caf' });
  h.kit.registerBackgroundHandler({ iosSound: null });
  await h.background(dataMessage('c'));
  assert.equal(h.displayed[2].ios, undefined);
  const android = harness();
  await android.kit.setupPush({});
  await android.emit('message', dataMessage('d'));
  assert.equal(android.displayed[0].ios, undefined, 'no iOS block on Android');
});

// ---- R8 / R9: topics --------------------------------------------------------------------

test('R8: syncTopics unsubscribes topics that were removed from `wanted`', async () => {
  const h = harness();
  await h.kit.syncTopics({ offers: true, news: true });
  h.calls.length = 0;
  await h.kit.syncTopics({ offers: true });
  assert.deepEqual(h.calls, ['unsub news']); // 0.4.2: 'offers' is unchanged, so it is not sent again
});

test('R8: the applied set is persisted through the storage adapter', async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); } };
  const first = harness();
  first.kit.registerBackgroundHandler({ storage });
  await first.kit.syncTopics({ offers: true, news: true });
  assert.deepEqual(JSON.parse(store.get(TOPICS_STORAGE_KEY)), { subscribed: ['offers', 'news'], unsubscribed: [], pending: {} });
  const second = harness(); // next app launch
  second.kit.registerBackgroundHandler({ storage });
  await second.kit.syncTopics({ news: true });
  assert.deepEqual(second.calls, ['unsub offers']); // 'news' is known to be subscribed already
});

test('R8: storage must look like AsyncStorage', () => {
  assert.throws(() => harness().kit.registerBackgroundHandler({ storage: {} }), /getItem/);
});

test('R9: concurrent syncTopics calls: last call wins', async () => {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const order = [];
  const h = harness({
    subscribe: async (_m, t) => { await delay(20); order.push(`sub ${t}`); },
    unsubscribe: async (_m, t) => { await delay(1); order.push(`unsub ${t}`); },
  });
  const results = await Promise.all([h.kit.syncTopics({ offers: true }), h.kit.syncTopics({ offers: false }), h.kit.syncTopics({ offers: true, news: false })]);
  assert.deepEqual(results.map((r) => r.skipped), [true, true, false], 'calls overtaken before their turn are skipped');
  assert.deepEqual(order, ['sub offers', 'unsub news']);
  // A call that is already running finishes; the newer one then runs after it.
  order.length = 0;
  const running = h.kit.syncTopics({ offers: false });
  await delay(5);
  await Promise.all([running, h.kit.syncTopics({ offers: true })]);
  assert.deepEqual(order, ['unsub offers', 'sub offers']);
  const toggled = harness({
    subscribe: async (_m, t) => { await delay(20); order.push(`sub ${t}`); },
    unsubscribe: async (_m, t) => { await delay(1); order.push(`unsub ${t}`); },
  });
  order.length = 0;
  await Promise.all([toggled.kit.syncTopics({ offers: true }), toggled.kit.syncTopics({ offers: false })]);
  assert.equal(order.at(-1), 'unsub offers');
});

test('R8: failed topics are returned, kept as pending and retried on the next token', async () => {
  let online = false;
  const h = harness({ subscribe: async (_m, t) => { if (!online) throw new Error('no token yet'); h.calls.push(`sub ${t}`); } });
  const { failed } = await h.kit.syncTopics({ offers: true, 'bad name': true });
  assert.deepEqual(failed.map((f) => f.topic), ['offers', 'bad name']);
  online = true;
  await h.kit.setupPush({});
  await flush();
  assert.deepEqual(h.calls, ['sub offers'], 'retried once a token arrived; the invalid name is not retried');
});

test('logout(): unsubscribes synced topics, forgets them, deletes the token, never throws', async () => {
  const h = harness();
  await h.kit.syncTopics({ offers: true, news: true, promo: false });
  h.calls.length = 0;
  const result = await h.kit.logout();
  assert.deepEqual(h.calls, ['unsub offers', 'unsub news', 'deleteToken']);
  assert.deepEqual(result, { failed: [], tokenDeleted: true, tokenError: null });
  h.calls.length = 0;
  await h.kit.syncTopics({});
  assert.deepEqual(h.calls, [], 'nothing left to unsubscribe');

  const broken = harness({ deleteToken: async () => { throw new Error('offline'); }, unsubscribe: async () => { throw new Error('offline'); } });
  await broken.kit.syncTopics({ offers: true });
  const r = await broken.kit.logout();
  assert.deepEqual(r.failed.map((f) => f.topic), ['offers']);
  assert.equal(r.tokenDeleted, false);
  assert.equal(r.tokenError.message, 'offline');
  const keep = harness();
  assert.deepEqual(await keep.kit.logout({ deleteToken: false }), { failed: [], tokenDeleted: false, tokenError: null });
});

test('topic names: ":" "@" "/" and spaces are rejected, the FCM character set is accepted', async () => {
  const h = harness();
  const { failed } = await h.kit.syncTopics({ 'a:b': true, 'a@b': true, 'a/b': true, 'a b': true, 'ok-1_2.~%': true });
  assert.deepEqual(failed.map((f) => f.topic), ['a:b', 'a@b', 'a/b', 'a b']);
});

// ---- 0.4.2: iOS registration when firebase.json turns auto-registration off ---------------
const AUTO_REGISTER_OFF = { messaging_ios_auto_register_for_remote_messages: false };

test('iOS: an unregistered device is registered with APNs before getToken', async () => {
  const tokens = [];
  const h = harness({ platform: 'ios', firebaseJson: AUTO_REGISTER_OFF, registered: false, getTokenRecord: true });
  await h.kit.setupPush({ onToken: (t) => { tokens.push(t); } });
  await flush();
  const order = h.calls.filter((c) => ['isRegistered', 'register', 'getToken'].includes(c));
  assert.deepEqual(order, ['isRegistered', 'register', 'getToken']);
  assert.deepEqual(tokens, ['tok-ios']);
});

test('iOS: an already registered device is not registered again (RNFB would log a warning)', async () => {
  const h = harness({ platform: 'ios', firebaseJson: AUTO_REGISTER_OFF, registered: true, getTokenRecord: true });
  await h.kit.setupPush({});
  assert.ok(h.calls.includes('isRegistered'));
  assert.ok(!h.calls.includes('register'));
  assert.ok(h.calls.includes('getToken'));
});

test('Android never calls the iOS registration APIs', async () => {
  const h = harness({ platform: 'android', registered: false, getTokenRecord: true });
  await h.kit.setupPush({});
  assert.ok(!h.calls.includes('isRegistered') && !h.calls.includes('register'));
  assert.ok(h.calls.includes('getToken'));
});

test('iOS: a failing registration goes to onError and setup still asks for a token', async () => {
  const errors = [];
  const h = harness({ platform: 'ios', firebaseJson: AUTO_REGISTER_OFF, registered: false, getTokenRecord: true, register: async () => { throw new Error('APNs unavailable'); } });
  await h.kit.setupPush({ onError: (e) => errors.push(e.message) });
  assert.deepEqual(errors, ['APNs unavailable']);
  assert.ok(h.calls.includes('getToken'));
});
