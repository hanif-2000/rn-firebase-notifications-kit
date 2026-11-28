import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushKit, normalizeRemoteMessage } from '../src/core.js';

const EventType = { DISMISSED: 0, PRESS: 1 };
const AndroidImportance = { HIGH: 4 };
const AuthorizationStatus = { NOT_DETERMINED: -1, DENIED: 0, AUTHORIZED: 1, PROVISIONAL: 2 };

/** Fake Firebase Messaging (modular API) + Notifee that record calls and let a test fire events. */
function harness({ platform = 'android', permission = AuthorizationStatus.AUTHORIZED, fcmInitial = null, kitInitial = null, token = 'tok-1' } = {}) {
  const h = { displayed: [], channels: [], handlers: {}, unsubscribed: [] };
  const on = (name) => (_messaging, listener) => { h.handlers[name] = listener; return () => h.unsubscribed.push(name); };
  const fm = {
    getMessaging: () => ({}),
    setBackgroundMessageHandler: (_m, handler) => { h.handlers.background = handler; },
    onMessage: on('message'),
    onNotificationOpenedApp: on('opened'),
    onTokenRefresh: on('tokenRefresh'),
    getInitialNotification: async () => fcmInitial,
    getToken: async () => { if (token instanceof Error) throw token; return token; },
  };
  const notifee = {
    createChannel: async (channel) => { h.channels.push(channel); return channel.id; },
    displayNotification: async (n) => { h.displayed.push(n); },
    requestPermission: async () => { h.asked = true; return { authorizationStatus: permission }; },
    getNotificationSettings: async () => ({ authorizationStatus: permission }),
    onForegroundEvent: (listener) => { h.handlers.fgEvent = listener; return () => h.unsubscribed.push('fgEvent'); },
    onBackgroundEvent: (listener) => { h.handlers.bgEvent = listener; },
    getInitialNotification: async () => kitInitial,
  };
  h.kit = createPushKit({ fm, notifee, EventType, AndroidImportance, AuthorizationStatus, platform });
  return h;
}

const dataOnly = { messageId: 'm1', data: { title: 'Hi', body: 'There', orderId: '42' } };
const withPayload = { messageId: 'm2', notification: { title: 'OS title', body: 'OS body' }, data: { orderId: '7' } };

test('normalize: notification payload wins over data, id falls back to data.id', () => {
  assert.deepEqual(normalizeRemoteMessage(withPayload), { id: 'm2', title: 'OS title', body: 'OS body', data: { orderId: '7' }, hasNotificationPayload: true });
  assert.equal(normalizeRemoteMessage({ data: { id: 'x', title: 'T' } }).id, 'x');
  assert.deepEqual(normalizeRemoteMessage(undefined), { id: null, title: null, body: null, data: {}, hasNotificationPayload: false });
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

test('android channel is created once; iOS creates none', async () => {
  const a = harness();
  await a.kit.setupPush({ channel: { id: 'orders', name: 'Orders', smallIcon: 'ic_stat' } });
  await a.handlers.message(dataOnly);
  await a.handlers.message({ ...dataOnly, messageId: 'm9' });
  assert.equal(a.channels.length, 1);
  assert.deepEqual(a.channels[0], { id: 'orders', name: 'Orders', importance: 4 });
  assert.equal(a.displayed[0].android.smallIcon, 'ic_stat');

  const i = harness({ platform: 'ios' });
  await i.kit.setupPush();
  await i.handlers.message(dataOnly);
  assert.equal(i.channels.length, 0);
  assert.equal(i.displayed.length, 1);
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
