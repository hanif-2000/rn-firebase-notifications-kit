/**
 * rn-firebase-notifications-kit core. No imports from react, react-native, Firebase or Notifee here:
 * everything arrives through `deps`, so this file runs (and is tested) in plain Node.
 */

const ID_KEY = '_rnfnkId';
export const DEFAULT_CHANNEL = { id: 'default', name: 'General' };
const NAVIGATION_RETRY_MS = 100;
const NAVIGATION_MAX_ATTEMPTS = 100; // 10 seconds
/** A tap that arrived while no setupPush() instance was attached is replayed only if it is younger than this. */
export const PENDING_OPEN_MAX_AGE_MS = 60_000;
/** A tap without any id is de-duplicated by its content for this long. */
const ANONYMOUS_OPEN_DEDUPE_MS = 5_000;
const MAX_REMEMBERED_IDS = 500;
export const TOPICS_STORAGE_KEY = 'rn-firebase-notifications-kit:topics';
export const PERMISSION_STORAGE_KEY = 'rn-firebase-notifications-kit:android-permission';
const LOG_PREFIX = '[rn-firebase-notifications-kit]';

/** Turn an FCM RemoteMessage into the one shape every callback receives. */
export function normalizeRemoteMessage(remoteMessage) {
  const payload = remoteMessage?.notification;
  const data = { ...(remoteMessage?.data || {}) };
  return {
    id: remoteMessage?.messageId ?? data.id ?? null,
    title: payload?.title ?? data.title ?? null,
    body: payload?.body ?? data.body ?? null,
    data,
    channelId: data.channelId ?? payload?.android?.channelId ?? null,
    hasNotificationPayload: Boolean(payload),
  };
}

/** Turn a Notifee notification (one this kit displayed) back into the same shape. */
export function normalizeDisplayed(notification) {
  const { [ID_KEY]: kitId, ...data } = notification?.data || {};
  return {
    id: kitId ?? notification?.id ?? null,
    title: notification?.title ?? null,
    body: notification?.body ?? null,
    data,
    channelId: notification?.android?.channelId ?? data.channelId ?? null,
    hasNotificationPayload: false,
  };
}

/** Default tap → route mapping: `data.screen` is the route name, `data.params` a JSON object string. */
export function defaultResolveRoute(notification) {
  const name = notification?.data?.screen;
  if (!name) return null;
  const raw = notification.data.params;
  if (raw === undefined || raw === null || raw === '') return { name, params: undefined };
  if (typeof raw === 'object') return { name, params: raw };
  let params;
  try { params = JSON.parse(raw); } catch { throw new Error(`data.params is not valid JSON: ${raw}`); }
  return { name, params };
}

const isThenable = (value) => value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';

/** Call a user callback; sync throws and async rejections both go to `report`. */
function invoke(fn, args, report) {
  if (!fn) return undefined;
  try {
    const result = fn(...args);
    if (isThenable(result)) return Promise.resolve(result).catch(report);
    return result;
  } catch (error) {
    report(error);
    return undefined;
  }
}

/** A Set that forgets its oldest entries past `max`. */
function boundedAdd(set, value, max = MAX_REMEMBERED_IDS) {
  set.add(value);
  if (set.size > max) set.delete(set.values().next().value);
}

export function createPushKit(deps) {
  const { fm, notifee, EventType, AndroidImportance, AuthorizationStatus, platform } = deps;
  const schedule = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? console;
  const messaging = () => fm.getMessaging();

  /** Fallback when the app gave no onError: never swallow an error silently. */
  const logError = (error) => { logger.error(LOG_PREFIX, error); };

  // ---- taps -------------------------------------------------------------------------------
  const instances = []; // setupPush() instances that are attached, oldest first
  let pendingOpens = []; // { notification, state, at }: taps that arrived while no instance was attached
  const seenOpens = new Map(); // key → time; one tap can be reported by two APIs, deliver it once
  const shownIds = new Set(); // foreground messages already displayed (two instances must not show one twice)
  const channelsReady = new Set();
  // Shared by registerBackgroundHandler() and setupPush(): define channels (and storage) once, in index.js.
  const config = { channels: [DEFAULT_CHANNEL], defaultChannel: DEFAULT_CHANNEL.id, smallIcon: undefined, color: undefined, iosSound: 'default', decorate: undefined, onEvent: undefined, storage: undefined };

  function importanceOf(value) {
    if (typeof value === 'number') return value;
    if (value === undefined) return AndroidImportance.HIGH;
    const level = AndroidImportance[String(value).toUpperCase()];
    if (level === undefined) throw new Error(`Unknown channel importance "${value}". Use 'min', 'low', 'default' or 'high'.`);
    return level;
  }

  /** Validates and stores shared options. Throws only for invalid options (programmer errors). */
  function applyConfig(options) {
    if (options.channels !== undefined) {
      if (!Array.isArray(options.channels) || options.channels.length === 0) throw new Error('channels must be a non-empty array.');
      for (const channel of options.channels) {
        if (!channel?.id || !channel?.name) throw new Error('Every channel needs an id and a name.');
        importanceOf(channel.importance);
      }
    }
    const channels = options.channels ?? config.channels;
    const defaultChannel = options.defaultChannel ?? (options.channels ? options.channels[0].id : config.defaultChannel);
    if (!channels.some((c) => c.id === defaultChannel)) {
      throw new Error(`defaultChannel "${defaultChannel}" is not one of the configured channels.`);
    }
    if (options.storage !== undefined && options.storage !== null
      && (typeof options.storage.getItem !== 'function' || typeof options.storage.setItem !== 'function')) {
      throw new Error('storage must have getItem(key) and setItem(key, value), like AsyncStorage.');
    }
    config.channels = channels;
    config.defaultChannel = defaultChannel;
    if (options.smallIcon !== undefined) config.smallIcon = options.smallIcon;
    if (options.color !== undefined) config.color = options.color;
    if (options.iosSound !== undefined) config.iosSound = options.iosSound;
    if (options.decorate !== undefined) config.decorate = options.decorate;
    if (options.onEvent !== undefined) config.onEvent = options.onEvent;
    if (options.storage !== undefined) config.storage = options.storage ?? undefined;
  }

  /** Create every configured channel, so they all appear in the system settings from first launch. */
  async function ensureChannels() {
    if (platform !== 'android') return;
    for (const channel of config.channels) {
      if (channelsReady.has(channel.id)) continue;
      const spec = { id: channel.id, name: channel.name, importance: importanceOf(channel.importance) };
      if (channel.description) spec.description = channel.description;
      if (channel.sound) spec.sound = channel.sound;
      if (channel.vibration !== undefined) spec.vibration = channel.vibration;
      await notifee.createChannel(spec);
      channelsReady.add(channel.id);
    }
  }

  /** The channel a message asked for, or the default when it asked for none / an unknown one. */
  function channelFor(notification) {
    return config.channels.find((c) => c.id === notification.channelId)
      ?? config.channels.find((c) => c.id === config.defaultChannel);
  }

  async function display(notification) {
    await ensureChannels();
    const channel = channelFor(notification);
    const data = { ...notification.data };
    if (notification.id) data[ID_KEY] = notification.id;
    const android = { channelId: channel.id, pressAction: { id: 'default' } };
    const smallIcon = channel.smallIcon ?? config.smallIcon;
    if (smallIcon) android.smallIcon = smallIcon;
    if (config.color) android.color = config.color;
    const payload = {
      title: notification.title ?? undefined,
      body: notification.body ?? undefined,
      data,
      android,
    };
    // Notifee plays no sound on iOS unless one is named. `iosSound: null` turns it off.
    if (platform === 'ios' && config.iosSound) payload.ios = { sound: config.iosSound };
    // Extension point: `decorate` may return a changed payload (images, actions, styles).
    const decorated = config.decorate ? await config.decorate(notification, payload) : payload;
    await notifee.displayNotification(decorated ?? payload);
  }

  /** Extension point: every Notifee event is also passed to `onEvent`, with the notification in this kit's shape. */
  async function forwardEvent(event, state) {
    if (!config.onEvent) return;
    const notification = event?.detail?.notification ? normalizeDisplayed(event.detail.notification) : null;
    await config.onEvent(event, { state, notification });
  }

  function openKey(notification) {
    if (notification.id) return `id:${notification.id}`;
    return `content:${JSON.stringify([notification.title, notification.body, notification.data])}`;
  }

  /** True the first time a tap is seen. Ids are remembered for good; id-less taps for a few seconds. */
  function firstSighting(notification) {
    const key = openKey(notification);
    const at = seenOpens.get(key);
    if (at !== undefined && (notification.id || now() - at < ANONYMOUS_OPEN_DEDUPE_MS)) return false;
    seenOpens.set(key, now());
    if (seenOpens.size > MAX_REMEMBERED_IDS) seenOpens.delete(seenOpens.keys().next().value);
    return true;
  }

  /** The newest attached instance receives taps; older ones take over if it unsubscribes. */
  const currentOwner = () => instances[instances.length - 1] ?? null;

  function emitOpen(notification, state) {
    if (!firstSighting(notification)) return;
    const owner = currentOwner();
    if (owner) owner.deliverOpen(notification, { state });
    else pendingOpens.push({ notification, state, at: now() });
  }

  // ---- permission -------------------------------------------------------------------------
  const POST_NOTIFICATIONS = 'android.permission.POST_NOTIFICATIONS';
  // Android 13 (API 33) is the first version with a runtime notification permission.
  const hasRuntimePermission = platform === 'android' && Number(deps.apiLevel) >= 33 && Boolean(deps.PermissionsAndroid);
  // Android cannot tell "never asked" from "blocked" without showing the prompt, so the kit remembers
  // what the last prompt answered (in memory, and in `storage` when one is configured).
  let androidBlocked = null; // null = unknown, true = 'never_ask_again', false = granted or 'denied'
  let permissionInFlight = null;

  const permissionResult = (status) => ({
    status,
    granted: status === 'granted' || status === 'provisional',
    // 'blocked' means the OS will not show the prompt again; only the settings screen can change it.
    canAsk: status === 'undetermined' || status === 'denied' || status === 'provisional',
  });

  async function readStorage(key) {
    if (!config.storage) return null;
    try { return await config.storage.getItem(key); } catch (error) { logger.warn(LOG_PREFIX, `could not read ${key}`, error); return null; }
  }

  async function writeStorage(key, value) {
    if (!config.storage) return;
    try { await config.storage.setItem(key, value); } catch (error) { logger.warn(LOG_PREFIX, `could not write ${key}`, error); }
  }

  async function rememberAndroidBlocked(blocked) {
    androidBlocked = blocked;
    await writeStorage(PERMISSION_STORAGE_KEY, blocked ? 'blocked' : 'askable');
  }

  async function isAndroidBlocked() {
    if (androidBlocked === null) androidBlocked = (await readStorage(PERMISSION_STORAGE_KEY)) === 'blocked';
    return androidBlocked;
  }

  async function statusFromSettings(settings) {
    const value = settings?.authorizationStatus;
    if (value === AuthorizationStatus.AUTHORIZED) return 'granted';
    if (value === AuthorizationStatus.PROVISIONAL) return 'provisional';
    if (value === AuthorizationStatus.NOT_DETERMINED) return 'undetermined';
    // iOS never prompts twice, and before Android 13 DENIED means notifications were switched off in settings.
    if (!hasRuntimePermission) return 'blocked';
    // Android 13+: 'blocked' only once a prompt answered 'never_ask_again'.
    return (await isAndroidBlocked()) ? 'blocked' : 'denied';
  }

  /** Current permission, without showing a prompt. */
  async function getPermission() {
    return permissionResult(await statusFromSettings(await notifee.getNotificationSettings()));
  }

  /**
   * Ask for notification permission. Concurrent calls share one prompt.
   * iOS: pass `{ provisional: true }` for quiet delivery without a prompt, or any Notifee iOS permission flag.
   * Android 13+: shows the system prompt. Older Android has no prompt.
   */
  function requestPermission(options = {}) {
    if (permissionInFlight) return permissionInFlight;
    permissionInFlight = (async () => {
      if (hasRuntimePermission) {
        const result = await deps.PermissionsAndroid.request(POST_NOTIFICATIONS);
        await rememberAndroidBlocked(result === 'never_ask_again');
        if (result === 'granted') return permissionResult('granted');
        return permissionResult(result === 'never_ask_again' ? 'blocked' : 'denied');
      }
      const settings = platform === 'ios' ? await notifee.requestPermission(options) : await notifee.requestPermission();
      return permissionResult(await statusFromSettings(settings));
    })();
    const done = () => { permissionInFlight = null; };
    permissionInFlight.then(done, done);
    return permissionInFlight;
  }

  /** Open this app's notification settings (for a channel, when a channel id is given). */
  async function openSettings(channelId) {
    await notifee.openNotificationSettings(channelId);
  }

  /**
   * Things on the device that stop notifications even though permission is granted.
   * Android only; on iOS every field is empty.
   */
  async function getRestrictions() {
    const none = { batteryOptimized: false, powerManager: null, blockedChannels: [] };
    if (platform !== 'android') return none;
    const [batteryOptimized, info] = await Promise.all([
      notifee.isBatteryOptimizationEnabled(),
      notifee.getPowerManagerInfo(),
    ]);
    const blockedChannels = [];
    for (const channel of config.channels) {
      if (await notifee.isChannelBlocked(channel.id)) blockedChannels.push(channel.id);
    }
    // `activity` is set only on phones that ship their own background-app killer (Xiaomi, Oppo, Vivo, Huawei, ...).
    const powerManager = info?.activity ? { manufacturer: info.manufacturer ?? null, model: info.model ?? null } : null;
    return { batteryOptimized: Boolean(batteryOptimized), powerManager, blockedChannels };
  }

  const openBatterySettings = () => notifee.openBatteryOptimizationSettings();
  const openPowerManagerSettings = () => notifee.openPowerManagerSettings();

  // ---- background -------------------------------------------------------------------------
  /**
   * Call once in index.js, before AppRegistry.registerComponent.
   * Android starts a headless JS task for background / killed-state messages and
   * only code that runs at the top of the entry file is loaded in that task.
   * Never throws for a native problem (for example a missing Firebase app): it is logged
   * (and passed to `onError`), so app launch is not taken down. Invalid options still throw.
   */
  function registerBackgroundHandler(options = {}) {
    const { display: shouldDisplay = true, onMessage, onError } = options;
    applyConfig(options);
    const report = (error) => { if (onError) invoke(onError, [error], logError); else logError(error); };

    try {
      fm.setBackgroundMessageHandler(messaging(), async (remoteMessage) => {
        const notification = normalizeRemoteMessage(remoteMessage);
        // A failing onMessage must not stop the notification from being shown.
        await invoke(onMessage, [notification, remoteMessage], report);
        // A message with a `notification` payload is already shown by the OS.
        // Showing it again here would produce two notifications.
        const hasText = Boolean(notification.title || notification.body);
        if (shouldDisplay && !notification.hasNotificationPayload && hasText) {
          try { await display(notification); } catch (error) { report(error); }
        }
      });
    } catch (error) {
      report(error);
    }

    try {
      notifee.onBackgroundEvent(async (event) => {
        const { type, detail } = event;
        if (type === EventType.PRESS && detail?.notification) {
          emitOpen(normalizeDisplayed(detail.notification), 'background');
        }
        try { await forwardEvent(event, 'background'); } catch (error) { report(error); }
      });
    } catch (error) {
      report(error);
    }
  }

  // ---- foreground -------------------------------------------------------------------------
  /**
   * Call after the app has mounted. Returns a promise that also has `unsubscribe()`:
   * calling it before the promise resolves tears everything down as soon as setup gets there,
   * so a component that unmounts early leaks no listeners.
   * Rejects only for invalid options; every runtime error goes to `onError` (or the console).
   */
  function setupPush(options = {}) {
    const {
      onNotification,
      onOpen,
      onToken,
      onError,
      navigationRef,
      resolveRoute = defaultResolveRoute,
      requestPermission: askPermission = true,
      showInForeground = true,
      pendingOpenMaxAgeMs = PENDING_OPEN_MAX_AGE_MS,
    } = options;
    const report = (error) => { if (onError) invoke(onError, [error], logError); else logError(error); };
    const unsubscribers = [];

    const instance = {
      active: true,
      deliverOpen: (notification, info) => handleOpen(notification, info),
      unsubscribe() {
        if (!instance.active) return;
        instance.active = false;
        const index = instances.indexOf(instance);
        if (index !== -1) instances.splice(index, 1);
        for (const off of unsubscribers.splice(0)) {
          try { if (typeof off === 'function') off(); } catch (error) { report(error); }
        }
      },
    };

    /** Keep a listener's remover, or remove it at once when the instance was already unsubscribed. */
    function track(off) {
      if (instance.active) unsubscribers.push(off);
      else if (typeof off === 'function') off();
    }

    // After a cold start the tap arrives before the navigator has mounted, so wait for it.
    function navigateWhenReady(route, attempt = 0) {
      if (!instance.active) return;
      if (navigationRef.isReady()) { navigationRef.navigate(route.name, route.params); return; }
      if (attempt >= NAVIGATION_MAX_ATTEMPTS) {
        report(new Error(`Navigation was not ready after ${(NAVIGATION_MAX_ATTEMPTS * NAVIGATION_RETRY_MS) / 1000}s; could not open "${route.name}". Is navigationRef passed to <NavigationContainer ref={...}>?`));
        return;
      }
      schedule(() => navigateWhenReady(route, attempt + 1), NAVIGATION_RETRY_MS);
    }

    function navigateFor(handled, notification, info) {
      if (handled === false || !navigationRef || !instance.active) return; // false from onOpen skips navigation
      try {
        const route = resolveRoute(notification, info);
        if (route?.name) navigateWhenReady(route);
      } catch (error) { report(error); }
    }

    function handleOpen(notification, info) {
      let handled;
      try {
        handled = onOpen ? onOpen(notification, info) : undefined;
      } catch (error) { report(error); return; }
      // An async onOpen is awaited, so `async () => false` skips navigation too.
      if (isThenable(handled)) {
        Promise.resolve(handled).then((value) => navigateFor(value, notification, info), report);
        return;
      }
      navigateFor(handled, notification, info);
    }

    // Tokens: one at a time, in arrival order, never the same one twice, never an older one after a newer one.
    let tokenChain = Promise.resolve();
    let latestToken = null;
    let deliveredToken = null;
    let refreshCount = 0;
    function acceptToken(token) {
      if (!token) return tokenChain;
      latestToken = token;
      retryPendingTopics().catch(logError); // topic changes that failed for lack of a token
      tokenChain = tokenChain.then(async () => {
        if (!instance.active || token !== latestToken || token === deliveredToken || !onToken) return;
        deliveredToken = token;
        try {
          await onToken(token);
        } catch (error) {
          deliveredToken = null; // let the same token be delivered again later
          report(error);
        }
      });
      return tokenChain;
    }

    const promise = (async () => {
      applyConfig(options); // invalid options reject here, before anything is attached

      try { await ensureChannels(); } catch (error) { report(error); }

      // true → ask with defaults; an object → iOS options such as { provisional: true }; false → only read the current state.
      let permission = null;
      try {
        permission = askPermission && instance.active
          ? await requestPermission(typeof askPermission === 'object' ? askPermission : {})
          : await getPermission();
      } catch (error) { report(error); }
      const granted = Boolean(permission?.granted);

      let m = null;
      if (instance.active) {
        try { m = messaging(); } catch (error) { report(error); }
      }

      if (m && instance.active) {
        try {
          track(fm.onMessage(m, async (remoteMessage) => {
            const notification = normalizeRemoteMessage(remoteMessage);
            invoke(onNotification, [notification, remoteMessage], report);
            // FCM never shows a notification while the app is in the foreground.
            if (!showInForeground || !(notification.title || notification.body)) return;
            if (notification.id) {
              if (shownIds.has(notification.id)) return; // another setupPush instance already showed it
              boundedAdd(shownIds, notification.id);
            }
            try { await display(notification); } catch (error) { report(error); }
          }));
          // Tap on an OS-displayed notification while the app was in the background.
          track(fm.onNotificationOpenedApp(m, (remoteMessage) => {
            emitOpen(normalizeRemoteMessage(remoteMessage), 'background');
          }));
          // Subscribed before getToken() so a refresh during it is not missed (RNFB queues it until then).
          track(fm.onTokenRefresh(m, (next) => { refreshCount += 1; acceptToken(next); }));
        } catch (error) { report(error); }
      }

      if (instance.active) {
        try {
          // Tap on a notification this kit displayed, while the app is in the foreground.
          track(notifee.onForegroundEvent((event) => {
            const { type, detail } = event;
            if (type === EventType.PRESS && detail?.notification) {
              emitOpen(normalizeDisplayed(detail.notification), 'foreground');
            }
            forwardEvent(event, 'foreground').catch(report);
          }));
        } catch (error) { report(error); }
      }

      if (instance.active) instances.push(instance); // from here on, taps come to this instance

      // Did a notification tap launch the app from the killed state? Skipped when already
      // unsubscribed, so the next instance (StrictMode's second mount) reads it instead.
      if (m && instance.active) {
        try {
          const fromOs = await fm.getInitialNotification(m);
          if (fromOs) emitOpen(normalizeRemoteMessage(fromOs), 'quit');
        } catch (error) { report(error); }
      }
      if (instance.active) {
        try {
          const fromKit = await notifee.getInitialNotification();
          if (fromKit?.notification) {
            const notification = normalizeDisplayed(fromKit.notification);
            // The same tap may already be queued by onBackgroundEvent; it launched the app, so it is a 'quit' open.
            const queued = pendingOpens.find((p) => notification.id && p.notification.id === notification.id);
            if (queued) queued.state = 'quit';
            else emitOpen(notification, 'quit');
          }
        } catch (error) { report(error); }
      }

      // Taps that arrived while no instance was attached: deliver the recent ones once, drop the stale ones.
      if (instance.active && currentOwner() === instance) {
        const queued = pendingOpens;
        pendingOpens = [];
        for (const { notification, state, at } of queued) {
          if (now() - at <= pendingOpenMaxAgeMs) handleOpen(notification, { state });
        }
      }

      // iOS with `messaging_ios_auto_register_for_remote_messages: false` in firebase.json:
      // getToken() rejects with "unregistered" until the app has registered with APNs.
      // Only called when not registered: with auto-registration on, RNFB logs a warning for it.
      if (m && instance.active && platform === 'ios' && typeof fm.isDeviceRegisteredForRemoteMessages === 'function') {
        try {
          if (fm.isDeviceRegisteredForRemoteMessages(m) === false) await fm.registerDeviceForRemoteMessages(m);
        } catch (error) { report(error); }
      }

      let token = null;
      if (m && instance.active) {
        const refreshesBefore = refreshCount;
        try {
          const fetched = await fm.getToken(m);
          // A refresh that landed while getToken() was running is newer; keep it.
          // onToken is not awaited here: setupPush does not wait for your server.
          if (refreshCount === refreshesBefore) acceptToken(fetched);
        } catch (error) { report(error); }
        token = latestToken;
      }

      return { granted, permission, token, unsubscribe: instance.unsubscribe };
    })();
    promise.unsubscribe = instance.unsubscribe;
    return promise;
  }

  // ---- topics -----------------------------------------------------------------------------
  const TOPIC = /^[a-zA-Z0-9\-_.~%]{1,900}$/;
  function checkTopic(topic) {
    if (typeof topic !== 'string' || !TOPIC.test(topic)) {
      throw new Error(`"${topic}" is not a valid FCM topic. Use letters, numbers and - _ . ~ % only.`);
    }
  }

  /** Subscribe this device to an FCM topic (e.g. 'offers'). Send to it with the topic name on your server. */
  async function subscribeToTopic(topic) {
    checkTopic(topic);
    await fm.subscribeToTopic(messaging(), topic);
  }

  async function unsubscribeFromTopic(topic) {
    checkTopic(topic);
    await fm.unsubscribeFromTopic(messaging(), topic);
  }

  // What syncTopics() believes the device is subscribed to, plus changes that failed and are retried.
  let topicState = null; // { subscribed: string[], pending: { [topic]: boolean } }
  let topicChain = Promise.resolve();
  let topicCalls = 0;

  function queueTopics(task) {
    const run = topicChain.then(task);
    topicChain = run.catch(() => {});
    return run;
  }

  async function loadTopics() {
    if (topicState) return topicState;
    let saved = null;
    try { saved = JSON.parse((await readStorage(TOPICS_STORAGE_KEY)) || 'null'); } catch { saved = null; }
    topicState = {
      subscribed: Array.isArray(saved?.subscribed) ? saved.subscribed.filter((t) => typeof t === 'string') : [],
      pending: saved?.pending && typeof saved.pending === 'object' ? { ...saved.pending } : {},
    };
    return topicState;
  }

  const saveTopics = () => writeStorage(TOPICS_STORAGE_KEY, JSON.stringify(topicState));

  /** Apply `changes` ([topic, on] pairs) one by one; record successes and failures in topicState. */
  async function applyTopics(changes) {
    const failed = [];
    const subscribed = new Set(topicState.subscribed);
    for (const [topic, on] of changes) {
      try {
        checkTopic(topic);
      } catch (error) {
        failed.push({ topic, error }); // an invalid name will never succeed: not retried
        delete topicState.pending[topic];
        continue;
      }
      try {
        if (on) await fm.subscribeToTopic(messaging(), topic);
        else await fm.unsubscribeFromTopic(messaging(), topic);
        if (on) subscribed.add(topic); else subscribed.delete(topic);
        delete topicState.pending[topic];
      } catch (error) {
        failed.push({ topic, error });
        topicState.pending[topic] = on;
      }
    }
    topicState.subscribed = [...subscribed];
    await saveTopics();
    return failed;
  }

  /**
   * Make the device's subscriptions match `wanted` ({ topic: true/false }).
   * Topics this function subscribed earlier and that are missing from `wanted` are unsubscribed.
   * Calls run one at a time; a call that is overtaken by a newer one before it starts is skipped.
   * Failures are returned (never thrown) and retried on the next token or the next call.
   */
  function syncTopics(wanted) {
    const call = ++topicCalls;
    return queueTopics(async () => {
      if (call !== topicCalls) return { failed: [], skipped: true };
      const state = await loadTopics();
      const desired = new Map(Object.entries(wanted || {}).map(([topic, on]) => [topic, Boolean(on)]));
      for (const topic of state.subscribed) if (!desired.has(topic)) desired.set(topic, false);
      state.pending = {};
      return { failed: await applyTopics([...desired]), skipped: false };
    });
  }

  /** Retry topic changes that failed earlier (called when a token arrives). */
  function retryPendingTopics() {
    return queueTopics(async () => {
      const state = await loadTopics();
      const changes = Object.entries(state.pending);
      if (changes.length === 0) return { failed: [] };
      return { failed: await applyTopics(changes) };
    });
  }

  /**
   * Sign-out helper: unsubscribe every topic syncTopics() subscribed, forget them, then delete the FCM token.
   * Never throws; returns what failed.
   */
  function logout({ deleteToken = true } = {}) {
    ++topicCalls; // queued syncTopics() calls made before logout are skipped
    return queueTopics(async () => {
      const state = await loadTopics();
      const failed = [];
      for (const topic of state.subscribed) {
        try { await fm.unsubscribeFromTopic(messaging(), topic); } catch (error) { failed.push({ topic, error }); }
      }
      topicState = { subscribed: [], pending: {} };
      await saveTopics();
      let tokenError = null;
      if (deleteToken) {
        try { await fm.deleteToken(messaging()); } catch (error) { tokenError = error; }
      }
      return { failed, tokenDeleted: deleteToken && !tokenError, tokenError };
    });
  }

  return {
    registerBackgroundHandler, setupPush,
    subscribeToTopic, unsubscribeFromTopic, syncTopics, logout,
    getPermission, requestPermission, openSettings,
    getRestrictions, openBatterySettings, openPowerManagerSettings,
  };
}

/**
 * React hook around setupPush(). Pass React's hooks in `react` (index.js does this).
 * Setup runs once per mount; callbacks always call the latest function you passed.
 * Unmounting (including StrictMode's test unmount) tears down even a setup that has not finished.
 */
export function createUsePushNotifications(setupPush, react) {
  const { useEffect, useRef, useState } = react;
  return function usePushNotifications(options = {}) {
    const latest = useRef(options);
    latest.current = options;
    const [state, setState] = useState({ ready: false, granted: false, permission: null, token: null });

    useEffect(() => {
      let mounted = true;
      const call = (name) => (...args) => latest.current[name]?.(...args);
      const initial = latest.current;
      const handle = setupPush({
        ...initial,
        onNotification: call('onNotification'),
        onOpen: call('onOpen'),
        onError: call('onError'),
        resolveRoute: (...args) => (latest.current.resolveRoute ?? defaultResolveRoute)(...args),
        onToken: (token) => {
          if (mounted) setState((s) => ({ ...s, token }));
          return latest.current.onToken?.(token);
        },
      });
      handle.then(
        (result) => { if (mounted) setState((s) => ({ ...s, ready: true, granted: result.granted, permission: result.permission, token: result.token ?? s.token })); },
        (error) => { if (latest.current.onError) latest.current.onError(error); else console.error('[rn-firebase-notifications-kit]', error); },
      );
      return () => { mounted = false; handle.unsubscribe(); };
    }, []);

    return state;
  };
}
