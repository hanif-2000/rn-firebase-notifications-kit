import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushKit, normalizeRemoteMessage, defaultResolveRoute } from '../src/core.js';

const EventType = { DISMISSED: 0, PRESS: 1 };
const AndroidImportance = { NONE: 0, MIN: 1, LOW: 2, DEFAULT: 3, HIGH: 4 };
const AuthorizationStatus = { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1, PROVISIONAL: 2 };

/** Fake Firebase Messaging (modular API) + Notifee that record calls and let a test fire events. */
function harness({ platform = 'android', permission = AuthorizationStatus.AUTHORIZED, fcmInitial = null, kitInitial = null, token = 'tok-1', apiLevel = 30, androidPrompt = 'granted', battery = false, powerManager = {}, blocked = [] } = {}) {
  const h = { displayed: [], channels: [], handlers: {}, unsubscribed: [], timers: [] };
  /** Run queued setTimeout callbacks (the kit only uses timers to wait for navigation). */
  h.tick = (times = 1) => { for (let i = 0; i < times; i++) { const fn = h.timers.shift(); if (!fn) return; fn(); } };
  const on = (name) => (_messaging, listener) => { h.handlers[name] = listener; return () => h.unsubscribed.push(name); };
  const fm = {
    getMessaging: () => ({}),
    setBackgroundMessageHandler: (_m, handler) => { h.handlers.background = handler; },
    onMessage: on('message'),
    onNotificationOpenedApp: on('opened'),
    onTokenRefresh: on('tokenRefresh'),
    getInitialNotification: async () => fcmInitial,
    getToken: async () => { if (token instanceof Error) throw token; return token; },
    subscribeToTopic: async (_m, t) => { if (t === 'broken') throw new Error('network'); (h.topics ??= []).push(['sub', t]); },
    unsubscribeFromTopic: async (_m, t) => { (h.topics ??= []).push(['unsub', t]); },
  };
  const notifee = {
    createChannel: async (channel) => { h.channels.push(channel); return channel.id; },
    displayNotification: async (n) => { h.displayed.push(n); },
    requestPermission: async (options) => { h.asked = true; h.askedWith = options; return { authorizationStatus: permission }; },
    openNotificationSettings: async (channelId) => { h.openedSettings = channelId ?? 'app'; },
    isBatteryOptimizationEnabled: async () => battery,
    getPowerManagerInfo: async () => powerManager,
    isChannelBlocked: async (id) => blocked.includes(id),
    openBatteryOptimizationSettings: async () => { h.openedBattery = true; },
    openPowerManagerSettings: async () => { h.openedPower = true; },
    getNotificationSettings: async () => ({ authorizationStatus: permission }),
    onForegroundEvent: (listener) => { h.handlers.fgEvent = listener; return () => h.unsubscribed.push('fgEvent'); },
    onBackgroundEvent: (listener) => { h.handlers.bgEvent = listener; },
    getInitialNotification: async () => kitInitial,
  };
  const PermissionsAndroid = { request: async (name) => { h.androidPrompted = name; return androidPrompt; } };
  h.kit = createPushKit({ fm, notifee, EventType, AndroidImportance, AuthorizationStatus, platform, apiLevel, PermissionsAndroid, setTimeout: (fn) => { h.timers.push(fn); } });
  return h;
}

const dataOnly = { messageId: 'm1', data: { title: 'Hi', body: 'There', orderId: '42' } };
const withPayload = { messageId: 'm2', notification: { title: 'OS title', body: 'OS body' }, data: { orderId: '7' } };

test('normalize: notification payload wins over data, id falls back to data.id', () => {
  assert.deepEqual(normalizeRemoteMessage(withPayload), { id: 'm2', title: 'OS title', body: 'OS body', data: { orderId: '7' }, channelId: null, hasNotificationPayload: true });
  assert.equal(normalizeRemoteMessage({ data: { id: 'x', title: 'T' } }).id, 'x');
  assert.equal(normalizeRemoteMessage({ data: { channelId: 'chat' } }).channelId, 'chat');
  assert.equal(normalizeRemoteMessage({ notification: { android: { channelId: 'orders' } } }).channelId, 'orders');
  assert.deepEqual(normalizeRemoteMessage(undefined), { id: null, title: null, body: null, data: {}, channelId: null, hasNotificationPayload: false });
});

test('foreground: message reaches onNotification and is displayed with a press action', async () => {
  const h = harness();
  const got = [];
  await h.kit.setupPush({ onNotification: (n) => got.push(n) });
  await h.handlers.message(withPayload);
  assert.equal(got[0].title, 'OS title');
  assert.equal(h.displayed.length, 1);
  assert.equal(h.displayed[0].android.channelId, 'default');
  assert.deepEqual(h.displayed[0].android.pressAction, { id: 'default' });
  assert.equal(h.displayed[0].data._rnfnkId, 'm2');
});

test('foreground: showInForeground false still calls onNotification but displays nothing', async () => {
  const h = harness();
  const got = [];
  await h.kit.setupPush({ onNotification: (n) => got.push(n), showInForeground: false });
  await h.handlers.message(dataOnly);
  assert.equal(got.length, 1);
  assert.equal(h.displayed.length, 0);
});

test('foreground: a message with no title or body is delivered silently', async () => {
  const h = harness();
  const got = [];
  await h.kit.setupPush({ onNotification: (n) => got.push(n) });
  await h.handlers.message({ messageId: 's1', data: { sync: 'true' } });
  assert.equal(got.length, 1);
  assert.equal(h.displayed.length, 0);
});

test('background: data-only message is displayed; notification payload is not shown twice', async () => {
  const h = harness();
  h.kit.registerBackgroundHandler();
  await h.handlers.background(dataOnly);
  assert.equal(h.displayed.length, 1);
  assert.equal(h.displayed[0].title, 'Hi');
  await h.handlers.background(withPayload);
  assert.equal(h.displayed.length, 1, 'the OS already shows messages that carry a notification payload');
});

test('background: onMessage runs for every message and display:false suppresses the notification', async () => {
  const h = harness();
  const seen = [];
  h.kit.registerBackgroundHandler({ display: false, onMessage: (n) => { seen.push(n.id); } });
  await h.handlers.background(dataOnly);
  await h.handlers.background(withPayload);
  assert.deepEqual(seen, ['m1', 'm2']);
  assert.equal(h.displayed.length, 0);
});

test('channels: default channel is created once; iOS creates none', async () => {
  const a = harness();
  await a.kit.setupPush();
  await a.handlers.message(dataOnly);
  await a.handlers.message({ ...dataOnly, messageId: 'm9' });
  assert.deepEqual(a.channels, [{ id: 'default', name: 'General', importance: 4 }]);

  const i = harness({ platform: 'ios' });
  await i.kit.setupPush();
  await i.handlers.message(dataOnly);
  assert.equal(i.channels.length, 0);
  assert.equal(i.displayed.length, 1);
});

const CHANNELS = [
  { id: 'orders', name: 'Orders' },
  { id: 'chat', name: 'Chat', importance: 'high', sound: 'chat', vibration: true, description: 'New messages', smallIcon: 'ic_chat' },
  { id: 'promo', name: 'Offers', importance: 'low' },
];

test('channels: all are created up front with importance, sound and vibration', async () => {
  const h = harness();
  await h.kit.setupPush({ channels: CHANNELS });
  assert.deepEqual(h.channels, [
    { id: 'orders', name: 'Orders', importance: 4 },
    { id: 'chat', name: 'Chat', importance: 4, description: 'New messages', sound: 'chat', vibration: true },
    { id: 'promo', name: 'Offers', importance: 2 },
  ]);
});

test('channels: a message picks its channel with data.channelId; unknown or missing falls back to the default', async () => {
  const h = harness();
  await h.kit.setupPush({ channels: CHANNELS, smallIcon: 'ic_stat', color: '#17BE00' });
  await h.handlers.message({ messageId: 'a', data: { title: 'New message', channelId: 'chat' } });
  await h.handlers.message({ messageId: 'b', data: { title: 'Shipped' } });
  await h.handlers.message({ messageId: 'c', data: { title: 'Hm', channelId: 'does-not-exist' } });
  assert.deepEqual(h.displayed.map((n) => n.android.channelId), ['chat', 'orders', 'orders']);
  assert.equal(h.displayed[0].android.smallIcon, 'ic_chat', 'channel icon wins');
  assert.equal(h.displayed[1].android.smallIcon, 'ic_stat', 'global icon otherwise');
  assert.equal(h.displayed[1].android.color, '#17BE00');
});

test('channels: defaultChannel option, and channels set in index.js are reused by setupPush', async () => {
  const h = harness();
  h.kit.registerBackgroundHandler({ channels: CHANNELS, defaultChannel: 'promo' });
  await h.handlers.background({ messageId: 'bg', data: { title: 'Sale' } });
  assert.equal(h.displayed[0].android.channelId, 'promo');
  await h.kit.setupPush(); // no channels passed here
  await h.handlers.message({ messageId: 'fg', data: { title: 'Hi', channelId: 'chat' } });
  assert.equal(h.displayed[1].android.channelId, 'chat');
  assert.equal(h.channels.length, 3, 'each channel is created once across both calls');
});

test('channels: bad configuration fails loudly instead of silently dropping notifications', async () => {
  const h = harness();
  assert.throws(() => h.kit.registerBackgroundHandler({ channels: [] }), /non-empty array/);
  assert.throws(() => h.kit.registerBackgroundHandler({ channels: [{ id: 'x' }] }), /id and a name/);
  assert.throws(() => h.kit.registerBackgroundHandler({ channels: CHANNELS, defaultChannel: 'nope' }), /not one of the configured channels/);
  await assert.rejects(harness().kit.setupPush({ channels: [{ id: 'x', name: 'X', importance: 'loud' }] }), /Unknown channel importance/);
});

test('tap in foreground on a kit-displayed notification → onOpen(foreground) with clean data', async () => {
  const h = harness();
  const opens = [];
  await h.kit.setupPush({ onOpen: (n, info) => opens.push([n, info.state]) });
  await h.handlers.message(dataOnly);
  h.handlers.fgEvent({ type: EventType.PRESS, detail: { notification: h.displayed[0] } });
  h.handlers.fgEvent({ type: EventType.DISMISSED, detail: { notification: h.displayed[0] } });
  assert.equal(opens.length, 1);
  assert.equal(opens[0][1], 'foreground');
  assert.equal(opens[0][0].id, 'm1');
  assert.deepEqual(opens[0][0].data, { title: 'Hi', body: 'There', orderId: '42' }, 'internal id key is not leaked');
});

test('tap on an OS-displayed notification while backgrounded → onOpen(background)', async () => {
  const h = harness();
  const opens = [];
  await h.kit.setupPush({ onOpen: (n, info) => opens.push([n.id, info.state]) });
  h.handlers.opened(withPayload);
  assert.deepEqual(opens, [['m2', 'background']]);
});

test('killed state, OS-displayed notification → onOpen(quit) from getInitialNotification', async () => {
  const h = harness({ fcmInitial: withPayload });
  const opens = [];
  await h.kit.setupPush({ onOpen: (n, info) => opens.push([n.id, info.state]) });
  assert.deepEqual(opens, [['m2', 'quit']]);
});

test('killed state, kit-displayed notification: reported by two APIs, delivered once as quit', async () => {
  const displayed = { id: 'local-1', title: 'Hi', body: 'There', data: { orderId: '42', _rnfnkId: 'm1' } };
  const h = harness({ kitInitial: { notification: displayed } });
  h.kit.registerBackgroundHandler();
  await h.handlers.bgEvent({ type: EventType.PRESS, detail: { notification: displayed } }); // fires before the UI mounts
  const opens = [];
  await h.kit.setupPush({ onOpen: (n, info) => opens.push([n.id, info.state]) });
  assert.deepEqual(opens, [['m1', 'quit']]);
});

test('background tap before setupPush is queued and delivered once the listener attaches', async () => {
  const displayed = { id: 'local-2', title: 'A', data: { _rnfnkId: 'm5' } };
  const h = harness();
  h.kit.registerBackgroundHandler();
  await h.handlers.bgEvent({ type: EventType.PRESS, detail: { notification: displayed } });
  const opens = [];
  await h.kit.setupPush({ onOpen: (n, info) => opens.push([n.id, info.state]) });
  assert.deepEqual(opens, [['m5', 'background']]);
  await h.handlers.bgEvent({ type: EventType.PRESS, detail: { notification: displayed } });
  assert.equal(opens.length, 1, 'the same notification id is not delivered twice');
});

test('token: delivered now and on refresh; failure goes to onError and does not throw', async () => {
  const h = harness();
  const tokens = [];
  const result = await h.kit.setupPush({ onToken: (t) => tokens.push(t) });
  h.handlers.tokenRefresh('tok-2');
  await new Promise((resolve) => setTimeout(resolve, 0)); // tokens are delivered one at a time, asynchronously
  assert.equal(result.token, 'tok-1');
  assert.deepEqual(tokens, ['tok-1', 'tok-2']);

  const failing = harness({ token: new Error('no APNs token') });
  const errors = [];
  const r = await failing.kit.setupPush({ onError: (e) => errors.push(e.message) });
  assert.equal(r.token, null);
  assert.deepEqual(errors, ['no APNs token']);
});

test('permission: denied → granted false, listeners still attached; requestPermission:false does not prompt', async () => {
  const denied = harness({ permission: AuthorizationStatus.DENIED });
  const r = await denied.kit.setupPush();
  assert.equal(r.granted, false);
  assert.equal(typeof denied.handlers.message, 'function');

  const provisional = harness({ permission: AuthorizationStatus.PROVISIONAL });
  assert.equal((await provisional.kit.setupPush()).granted, true);

  const quiet = harness();
  await quiet.kit.setupPush({ requestPermission: false });
  assert.equal(quiet.asked, undefined);
});

test('unsubscribe removes every listener and stops onOpen', async () => {
  const h = harness();
  const opens = [];
  const { unsubscribe } = await h.kit.setupPush({ onOpen: (n) => opens.push(n.id) });
  unsubscribe();
  assert.deepEqual(h.unsubscribed.sort(), ['fgEvent', 'message', 'opened', 'tokenRefresh']);
});

test('an error thrown inside onNotification is routed to onError, not left unhandled', async () => {
  const h = harness();
  const errors = [];
  await h.kit.setupPush({ onNotification: () => { throw new Error('boom'); }, onError: (e) => errors.push(e.message) });
  await h.handlers.message(dataOnly);
  assert.deepEqual(errors, ['boom']);
});

/** Fake React Navigation container ref. */
function navRef(ready = true) {
  const nav = { ready, calls: [], isReady: () => nav.ready, navigate: (name, params) => nav.calls.push([name, params]) };
  return nav;
}
const orderMessage = { messageId: 'o1', notification: { title: 'Shipped' }, data: { screen: 'Order', params: '{"orderId":42}' } };

test('defaultResolveRoute: data.screen + JSON data.params; no screen → no route', () => {
  assert.deepEqual(defaultResolveRoute({ data: { screen: 'Order', params: '{"orderId":42}' } }), { name: 'Order', params: { orderId: 42 } });
  assert.deepEqual(defaultResolveRoute({ data: { screen: 'Home' } }), { name: 'Home', params: undefined });
  assert.equal(defaultResolveRoute({ data: { orderId: '1' } }), null);
  assert.throws(() => defaultResolveRoute({ data: { screen: 'Order', params: '{oops' } }), /not valid JSON/);
});

test('navigation: tapping a notification opens data.screen with parsed params', async () => {
  const h = harness();
  const nav = navRef();
  await h.kit.setupPush({ navigationRef: nav });
  h.handlers.opened(orderMessage);
  assert.deepEqual(nav.calls, [['Order', { orderId: 42 }]]);
});

test('navigation: killed state — waits until the navigator is ready, then navigates once', async () => {
  const h = harness({ fcmInitial: orderMessage });
  const nav = navRef(false);
  const opens = [];
  await h.kit.setupPush({ navigationRef: nav, onOpen: (n, info) => { opens.push(info.state); } });
  assert.deepEqual(opens, ['quit']);
  h.tick(3);
  assert.equal(nav.calls.length, 0, 'still waiting');
  nav.ready = true;
  h.tick();
  assert.deepEqual(nav.calls, [['Order', { orderId: 42 }]]);
  h.tick(5);
  assert.equal(nav.calls.length, 1);
});

test('navigation: gives up after 10s and reports through onError', async () => {
  const h = harness();
  const nav = navRef(false);
  const errors = [];
  await h.kit.setupPush({ navigationRef: nav, onError: (e) => errors.push(e.message) });
  h.handlers.opened(orderMessage);
  h.tick(200);
  assert.equal(nav.calls.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Navigation was not ready after 10s; could not open "Order"/);
});

test('navigation: onOpen returning false skips it; a notification without data.screen does nothing', async () => {
  const h = harness();
  const nav = navRef();
  await h.kit.setupPush({ navigationRef: nav, onOpen: (n) => (n.id === 'o1' ? false : undefined) });
  h.handlers.opened(orderMessage);
  h.handlers.opened({ messageId: 'plain', notification: { title: 'Hello' }, data: {} });
  assert.deepEqual(nav.calls, []);
  h.handlers.opened({ messageId: 'o2', notification: { title: 'x' }, data: { screen: 'Inbox' } });
  assert.deepEqual(nav.calls, [['Inbox', undefined]]);
});

test('navigation: custom resolveRoute, and bad data.params goes to onError without navigating', async () => {
  const h = harness();
  const nav = navRef();
  await h.kit.setupPush({ navigationRef: nav, resolveRoute: (n) => (n.data.orderId ? { name: 'Order', params: { id: n.data.orderId } } : null) });
  h.handlers.opened({ messageId: 'c1', notification: { title: 'x' }, data: { orderId: '9' } });
  assert.deepEqual(nav.calls, [['Order', { id: '9' }]]);

  const h2 = harness();
  const nav2 = navRef();
  const errors = [];
  await h2.kit.setupPush({ navigationRef: nav2, onError: (e) => errors.push(e.message) });
  h2.handlers.opened({ messageId: 'bad', notification: { title: 'x' }, data: { screen: 'Order', params: '{oops' } });
  assert.deepEqual(nav2.calls, []);
  assert.match(errors[0], /not valid JSON/);
});

test('navigation: unsubscribe cancels a navigation that is still waiting', async () => {
  const h = harness();
  const nav = navRef(false);
  const { unsubscribe } = await h.kit.setupPush({ navigationRef: nav });
  h.handlers.opened(orderMessage);
  unsubscribe();
  nav.ready = true;
  h.tick(5);
  assert.deepEqual(nav.calls, []);
});

test('navigation: tap on a kit-displayed data-only notification navigates too (foreground)', async () => {
  const h = harness();
  const nav = navRef();
  await h.kit.setupPush({ navigationRef: nav });
  await h.handlers.message({ messageId: 'd1', data: { title: 'New message', screen: 'Chat', params: '{"roomId":"r7"}', channelId: 'default' } });
  h.handlers.fgEvent({ type: EventType.PRESS, detail: { notification: h.displayed[0] } });
  assert.deepEqual(nav.calls, [['Chat', { roomId: 'r7' }]]);
});

test('permission (iOS): each system status maps to one clear state', async () => {
  const state = async (permission) => (await harness({ platform: 'ios', permission }).kit.getPermission());
  assert.deepEqual(await state(AuthorizationStatus.NOT_DETERMINED), { status: 'undetermined', granted: false, canAsk: true });
  assert.deepEqual(await state(AuthorizationStatus.AUTHORIZED), { status: 'granted', granted: true, canAsk: false });
  assert.deepEqual(await state(AuthorizationStatus.PROVISIONAL), { status: 'provisional', granted: true, canAsk: true });
  assert.deepEqual(await state(AuthorizationStatus.DENIED), { status: 'blocked', granted: false, canAsk: false }, 'iOS never prompts twice');
});

test('permission (iOS): provisional and other options are passed to the system prompt', async () => {
  const h = harness({ platform: 'ios', permission: AuthorizationStatus.PROVISIONAL });
  const result = await h.kit.requestPermission({ provisional: true, criticalAlert: true });
  assert.deepEqual(h.askedWith, { provisional: true, criticalAlert: true });
  assert.equal(result.status, 'provisional');

  const viaSetup = harness({ platform: 'ios', permission: AuthorizationStatus.PROVISIONAL });
  const { permission, granted } = await viaSetup.kit.setupPush({ requestPermission: { provisional: true } });
  assert.deepEqual(viaSetup.askedWith, { provisional: true });
  assert.equal(permission.status, 'provisional');
  assert.equal(granted, true);
});

test('permission (Android 13+): uses the runtime prompt and tells denied apart from blocked', async () => {
  const ok = harness({ apiLevel: 34, androidPrompt: 'granted' });
  assert.deepEqual(await ok.kit.requestPermission(), { status: 'granted', granted: true, canAsk: false });
  assert.equal(ok.androidPrompted, 'android.permission.POST_NOTIFICATIONS');
  assert.equal(ok.asked, undefined, 'Notifee prompt is not used on Android 13+');

  const denied = harness({ apiLevel: 33, androidPrompt: 'denied' });
  assert.deepEqual(await denied.kit.requestPermission(), { status: 'denied', granted: false, canAsk: true });

  const blocked = harness({ apiLevel: 33, androidPrompt: 'never_ask_again' });
  assert.deepEqual(await blocked.kit.requestPermission(), { status: 'blocked', granted: false, canAsk: false });

  const notAsked = harness({ apiLevel: 33, permission: AuthorizationStatus.DENIED });
  assert.equal((await notAsked.kit.getPermission()).status, 'denied', 'not granted yet, and the prompt can still be shown');
});

test('permission (Android 12 and older): no runtime prompt; off in settings means blocked', async () => {
  const on = harness({ apiLevel: 31, permission: AuthorizationStatus.AUTHORIZED });
  assert.equal((await on.kit.requestPermission()).status, 'granted');
  assert.equal(on.androidPrompted, undefined);

  const off = harness({ apiLevel: 31, permission: AuthorizationStatus.DENIED });
  assert.deepEqual(await off.kit.getPermission(), { status: 'blocked', granted: false, canAsk: false });
});

test('setupPush returns the permission and never prompts when requestPermission is false', async () => {
  const h = harness({ apiLevel: 34, permission: AuthorizationStatus.DENIED, androidPrompt: 'never_ask_again' });
  const result = await h.kit.setupPush();
  assert.equal(result.permission.status, 'blocked');
  assert.equal(result.granted, false);

  const quiet = harness({ apiLevel: 34 });
  await quiet.kit.setupPush({ requestPermission: false });
  assert.equal(quiet.androidPrompted, undefined);
});

test('openSettings opens the app or a single channel', async () => {
  const h = harness();
  await h.kit.openSettings();
  assert.equal(h.openedSettings, 'app');
  await h.kit.openSettings('chat');
  assert.equal(h.openedSettings, 'chat');
});

test('restrictions (Android): battery optimisation, vendor power manager and blocked channels', async () => {
  const h = harness({ battery: true, powerManager: { manufacturer: 'xiaomi', model: 'M2101', activity: 'com.miui.powerkeeper' }, blocked: ['promo'] });
  h.kit.registerBackgroundHandler({ channels: CHANNELS });
  assert.deepEqual(await h.kit.getRestrictions(), { batteryOptimized: true, powerManager: { manufacturer: 'xiaomi', model: 'M2101' }, blockedChannels: ['promo'] });
  await h.kit.openBatterySettings();
  await h.kit.openPowerManagerSettings();
  assert.equal(h.openedBattery && h.openedPower, true);

  const clean = harness({ powerManager: { manufacturer: 'google', model: 'Pixel 8', activity: null } });
  assert.deepEqual(await clean.kit.getRestrictions(), { batteryOptimized: false, powerManager: null, blockedChannels: [] });
});

test('restrictions (iOS): nothing to report', async () => {
  assert.deepEqual(await harness({ platform: 'ios', battery: true }).kit.getRestrictions(), { batteryOptimized: false, powerManager: null, blockedChannels: [] });
});

test('decorate: can change the displayed payload; returning nothing keeps the original', async () => {
  const h = harness();
  h.kit.registerBackgroundHandler({
    decorate: async (n, payload) => (n.data.image ? { ...payload, android: { ...payload.android, largeIcon: n.data.image } } : undefined),
  });
  await h.handlers.background({ messageId: 'p1', data: { title: 'Pic', image: 'https://x/y.png' } });
  await h.kit.setupPush(); // decorate set in index.js also applies to foreground messages
  await h.handlers.message({ messageId: 'p2', data: { title: 'Plain' } });
  assert.equal(h.displayed[0].android.largeIcon, 'https://x/y.png');
  assert.equal(h.displayed[0].android.channelId, 'default', 'kit fields are still there');
  assert.equal(h.displayed[1].title, 'Plain');
  assert.equal(h.displayed[1].android.largeIcon, undefined);
});

test('onEvent: every Notifee event is forwarded with state and the normalized notification', async () => {
  const h = harness();
  const events = [];
  h.kit.registerBackgroundHandler({ onEvent: (event, ctx) => { events.push([event.type, ctx.state, ctx.notification?.id ?? null, event.detail.pressAction?.id ?? null]); } });
  const displayed = { id: 'n1', title: 'Hi', data: { _rnfnkId: 'm1' } };
  await h.handlers.bgEvent({ type: 2, detail: { notification: displayed, pressAction: { id: 'reply' }, input: 'ok' } });
  await h.kit.setupPush();
  h.handlers.fgEvent({ type: EventType.DISMISSED, detail: { notification: displayed } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, [[2, 'background', 'm1', 'reply'], [0, 'foreground', 'm1', null]]);
});

test('onEvent: an error in a foreground handler goes to onError; taps still work', async () => {
  const h = harness();
  const errors = [];
  const opens = [];
  await h.kit.setupPush({ onEvent: () => { throw new Error('handler broke'); }, onError: (e) => errors.push(e.message), onOpen: (n) => { opens.push(n.id); } });
  h.handlers.fgEvent({ type: EventType.PRESS, detail: { notification: { id: 'n', data: { _rnfnkId: 'm7' } } } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(opens, ['m7']);
  assert.deepEqual(errors, ['handler broke']);
});

test('topics: subscribe, unsubscribe, and reject invalid names before calling Firebase', async () => {
  const h = harness();
  await h.kit.subscribeToTopic('offers');
  await h.kit.unsubscribeFromTopic('offers');
  assert.deepEqual(h.topics, [['sub', 'offers'], ['unsub', 'offers']]);
  await assert.rejects(h.kit.subscribeToTopic('bad topic!'), /not a valid FCM topic/);
  await assert.rejects(h.kit.subscribeToTopic(''), /not a valid FCM topic/);
  assert.equal(h.topics.length, 2);
});

test('syncTopics: applies every topic and returns failures instead of stopping', async () => {
  const h = harness();
  const { failed } = await h.kit.syncTopics({ offers: true, news: false, broken: true, 'bad name': true });
  assert.deepEqual(h.topics, [['sub', 'offers'], ['unsub', 'news']]);
  assert.deepEqual(failed.map((f) => f.topic), ['broken', 'bad name']);
});
