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
/** After onToken failed, the same token is offered again after these delays; after the last one, not until the next refresh. */
export const TOKEN_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
/** How long setupPush() waits for an explicit APNs registration before it resolves without a token (the token still arrives through onToken). */
export const IOS_REGISTRATION_WAIT_MS = 3_000;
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
  const shownAnonymous = new Map(); // content key → time, for foreground messages without any id
  const channelsReady = new Set();
  // Raised each time logout() deletes the FCM token: a getToken() that was started before the delete
  // may still answer with the deleted token, and that answer must not be used.
  let tokenEpoch = 0;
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

  async function display(notification, { imageUrl } = {}) {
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
    // The message id is also the Notifee id: showing one message twice replaces it instead of stacking a copy.
    if (notification.id) payload.id = String(notification.id);
    // Notifee plays no sound on iOS unless one is named. `iosSound: null` turns it off.
    if (platform === 'ios' && config.iosSound) payload.ios = { sound: config.iosSound };
    // The image FCM would have shown itself (`notification.android.imageUrl`), had the app been in the background.
    const withImage = platform === 'android' && typeof imageUrl === 'string' && imageUrl !== '';
    const build = async (useImage) => {
      const next = { ...payload, android: { ...android } };
      if (useImage) {
        next.android.largeIcon = imageUrl;
        const bigPicture = deps.AndroidStyle?.BIGPICTURE;
        if (bigPicture !== undefined) next.android.style = { type: bigPicture, picture: imageUrl };
      }
      // Extension point: `decorate` may return a changed payload (images, actions, styles).
      const decorated = config.decorate ? await config.decorate(notification, next) : next;
      return decorated ?? next;
    };
    if (!withImage) { await notifee.displayNotification(await build(false)); return; }
    try {
      await notifee.displayNotification(await build(true));
    } catch (error) {
      // An image that cannot be loaded must not cost the user the notification itself.
      logger.warn(LOG_PREFIX, 'could not show the notification image; showing the notification without it', error);
      await notifee.displayNotification(await build(false));
    }
  }

  /** True the first time a foreground message is seen: by id for good, by content for a few seconds when it has no id. */
  function firstShowing(notification) {
    if (notification.id) {
      if (shownIds.has(notification.id)) return false;
      boundedAdd(shownIds, notification.id);
      return true;
    }
    const key = openKey(notification);
    const at = shownAnonymous.get(key);
    if (at !== undefined && now() - at < ANONYMOUS_OPEN_DEDUPE_MS) return false;
    shownAnonymous.set(key, now());
    if (shownAnonymous.size > MAX_REMEMBERED_IDS) shownAnonymous.delete(shownAnonymous.keys().next().value);
    return true;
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

  // ---- registration mode -----------------------------------------------------------------
  // React Native Firebase 27+ has two ways to register a device with FCM, and an app uses exactly one:
  // FCM tokens (getToken / onTokenRefresh / deleteToken, the default) or Firebase Installation IDs
  // (register / onRegistered / unregister, after the app opts in). With the flag on the token functions
  // fail with messaging/token-api-disabled; with it off the others fail with messaging/installation-id-not-enabled.
  // The flag is a native build setting, so it is detected once and remembered.
  let installationIdMode = null; // null = not known yet
  const hasInstallationIdApi = () => typeof fm.onRegistered === 'function' && typeof fm.register === 'function';

  /**
   * Listen for this app's Installation ID. Returns the function that removes the listener, or null when
   * the app registers with FCM tokens. onRegistered() replays the current ID to a new listener at once.
   */
  function subscribeRegistered(m, listener) {
    if (installationIdMode === false || !hasInstallationIdApi()) { installationIdMode = false; return null; }
    try {
      const off = fm.onRegistered(m, listener);
      installationIdMode = true;
      return off;
    } catch (error) {
      if (String(error?.code ?? '').includes('installation-id-not-enabled')) { installationIdMode = false; return null; }
      throw error;
    }
  }

  /** True when the app opted in to Installation ID messaging. */
  function usesInstallationId(m) {
    if (installationIdMode === null) {
      const off = subscribeRegistered(m, () => {});
      if (typeof off === 'function') off();
    }
    return installationIdMode === true;
  }

  /** The current Installation ID: replayed at once when known, else the next one within `waitMs`; null after that. */
  function currentInstallationId(m, waitMs) {
    return new Promise((resolve, reject) => {
      let off = null;
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (typeof off === 'function') off();
        resolve(value);
      };
      try {
        off = subscribeRegistered(m, (id) => finish(id || null));
      } catch (error) { reject(error); return; }
      if (done) { if (typeof off === 'function') off(); return; } // replayed before `off` was assigned
      if (!off) { finish(null); return; }
      schedule(() => finish(null), waitMs);
    });
  }

  // ---- permission -------------------------------------------------------------------------
  const POST_NOTIFICATIONS = 'android.permission.POST_NOTIFICATIONS';
  // Android 13 (API 33) is the first version with a runtime notification permission.
  const hasRuntimePermission = platform === 'android' && Number(deps.apiLevel) >= 33 && Boolean(deps.PermissionsAndroid);
  // Android cannot tell "never asked" from "declined" or "blocked" without showing the prompt, so the kit
  // remembers what the last prompt answered (in memory, and in `storage` when one is configured).
  let androidAnswer = null; // null = no prompt answer known, else 'granted' | 'denied' | 'blocked'
  let answerReadFrom = null; // the storage object the answer was last read from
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

  async function rememberAndroidAnswer(answer) {
    androidAnswer = answer;
    // 'askable' (written by 0.4.0 / 0.4.1 for both granted and declined) is still what "granted" is stored as.
    await writeStorage(PERMISSION_STORAGE_KEY, answer === 'granted' ? 'askable' : answer);
  }

  /**
   * What the last Android 13+ prompt answered, or null when the kit has not seen one.
   * Read from storage until an answer is known, so a `storage` configured after the first call still counts.
   */
  async function lastAndroidAnswer() {
    if (androidAnswer === null && config.storage && answerReadFrom !== config.storage) {
      answerReadFrom = config.storage;
      const saved = await readStorage(PERMISSION_STORAGE_KEY);
      if (androidAnswer === null && (saved === 'blocked' || saved === 'denied')) androidAnswer = saved;
    }
    return androidAnswer;
  }

  async function statusFromSettings(settings) {
    const value = settings?.authorizationStatus;
    if (value === AuthorizationStatus.AUTHORIZED) return 'granted';
    if (value === AuthorizationStatus.PROVISIONAL) return 'provisional';
    if (value === AuthorizationStatus.NOT_DETERMINED) return 'undetermined';
    // iOS never prompts twice, and before Android 13 DENIED means notifications were switched off in settings.
    if (!hasRuntimePermission) return 'blocked';
    // Android 13+: 'blocked' only once a prompt answered 'never_ask_again'.
    return (await lastAndroidAnswer()) === 'blocked' ? 'blocked' : 'denied';
  }

  /** Current permission, without showing a prompt. */
  async function getPermission() {
    return permissionResult(await statusFromSettings(await notifee.getNotificationSettings()));
  }

  /**
   * Ask for notification permission. Concurrent calls share one prompt (and the options of the first call).
   * iOS: pass `{ provisional: true }` for quiet delivery without a prompt, or any Notifee iOS permission flag.
   * Android 13+: shows the system prompt. Older Android has no prompt.
   */
  function requestPermission(options = {}) {
    if (permissionInFlight) return permissionInFlight;
    permissionInFlight = (async () => {
      if (hasRuntimePermission) {
        const result = await deps.PermissionsAndroid.request(POST_NOTIFICATIONS);
        const answer = result === 'granted' ? 'granted' : (result === 'never_ask_again' ? 'blocked' : 'denied');
        await rememberAndroidAnswer(answer);
        return permissionResult(answer);
      }
      const settings = platform === 'ios' ? await notifee.requestPermission(options) : await notifee.requestPermission();
      return permissionResult(await statusFromSettings(settings));
    })();
    const done = () => { permissionInFlight = null; };
    permissionInFlight.then(done, done);
    return permissionInFlight;
  }

  /**
   * Open this app's notification settings (for a channel, when a channel id is given).
   * iOS has no channels and Notifee's openNotificationSettings() does nothing there, so the app's
   * page in the Settings app is opened through React Native's Linking instead.
   */
  async function openSettings(channelId) {
    if (platform === 'ios') {
      if (typeof deps.Linking?.openSettings !== 'function') throw new Error('openSettings() needs React Native\'s Linking on iOS (pass `Linking` in deps).');
      await deps.Linking.openSettings();
      return;
    }
    await notifee.openNotificationSettings(channelId);
  }

  // ---- iOS registration -------------------------------------------------------------------
  /**
   * iOS with `messaging_ios_auto_register_for_remote_messages: false` in firebase.json: getToken() rejects
   * with "unregistered" until the app has registered with APNs. The setting is read from React Native
   * Firebase's own copy of firebase.json (`messaging.firebaseJson`), exactly as its
   * registerDeviceForRemoteMessages() does, so with auto-registration on (or unset) nothing is called.
   * Returns null when there is nothing to do, else a promise that never rejects (errors go to `report`).
   */
  function registerIosIfNeeded(m, report) {
    if (platform !== 'ios' || typeof fm.registerDeviceForRemoteMessages !== 'function') return null;
    try {
      if (m?.firebaseJson?.messaging_ios_auto_register_for_remote_messages !== false) return null;
      if (typeof fm.isDeviceRegisteredForRemoteMessages === 'function' && fm.isDeviceRegisteredForRemoteMessages(m) !== false) return null;
      return Promise.resolve(fm.registerDeviceForRemoteMessages(m)).then(() => {}, report);
    } catch (error) {
      report(error);
      return null;
    }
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
      onTokenRemoved,
      repromptWhenDenied = false,
      showInForeground = true,
      pendingOpenMaxAgeMs = PENDING_OPEN_MAX_AGE_MS,
    } = options;
    const report = (error) => { if (onError) invoke(onError, [error], logError); else logError(error); };
    const unsubscribers = [];

    const instance = {
      active: true,
      deliverOpen: (notification, info) => handleOpen(notification, info),
      acceptToken: (token) => acceptToken(token),
      /** logout() deleted the token: forget it, so the next one (even an equal string) is delivered again. */
      clearToken() {
        latestToken = null;
        deliveredToken = null;
        pendingToken = null;
        invoke(onTokenRemoved, [], report);
      },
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
      // Retries run from a timer: an error thrown here would otherwise be uncaught (fatal in a release build).
      let ready;
      try {
        ready = navigationRef.isReady();
        if (ready) navigationRef.navigate(route.name, route.params);
      } catch (error) { report(error); return; }
      if (ready) return;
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
    let installationId = false; // true once this instance listens for Installation IDs in place of FCM tokens
    // The token that is queued, being handed to onToken, or waiting for a retry. The same value arriving
    // again in that time (onRegistered() replays the ID, then register() announces it again) must not
    // start a second delivery: a failing onToken would be called twice and retried twice.
    let pendingToken = null;
    function deliverToken(token, attempt) {
      pendingToken = token;
      const settled = () => { if (pendingToken === token) pendingToken = null; };
      tokenChain = tokenChain.then(async () => {
        if (!instance.active || token !== latestToken || token === deliveredToken || !onToken) { settled(); return; }
        deliveredToken = token;
        try {
          await onToken(token, { type: installationId ? 'installation-id' : 'token' });
          settled();
        } catch (error) {
          deliveredToken = null; // let the same token be delivered again
          report(error);
          // Usually "the server could not be reached": offer the token again, a few times, further and further apart.
          const delay = TOKEN_RETRY_DELAYS_MS[attempt];
          if (delay !== undefined) schedule(() => { deliverToken(token, attempt + 1); }, delay);
          else settled(); // out of retries: the next time this token arrives it is offered again
        }
      });
      return tokenChain;
    }

    function acceptToken(token) {
      if (!token) return tokenChain;
      const alreadyOnItsWay = token === latestToken && token === pendingToken;
      latestToken = token;
      retryPendingTopics().catch(logError); // topic changes that failed for lack of a token
      if (alreadyOnItsWay) return tokenChain;
      return deliverToken(token, 0);
    }

    async function fetchToken(m, epoch) {
      if (installationId) {
        // register() resolves with nothing: the ID arrives through the onRegistered listener attached above.
        try { await fm.register(m); } catch (error) { report(error); }
        return;
      }
      const refreshesBefore = refreshCount;
      try {
        const fetched = await fm.getToken(m);
        // logout() deleted the token while this fetch was running: what came back is (or may be) the deleted
        // one. Nothing asks for a new token after a logout; refreshToken() does, at the next sign-in.
        if (epoch !== tokenEpoch) return;
        // A refresh that landed while getToken() was running is newer; keep it.
        // onToken is not awaited here: setupPush does not wait for your server.
        if (refreshCount === refreshesBefore) acceptToken(fetched);
      } catch (error) { report(error); }
    }

    /** Fetch the token; on iOS with auto-registration off, register with APNs first. Never rejects. */
    function startToken(m) {
      const epoch = tokenEpoch; // the whole fetch, APNs registration included, is void after a logout()
      const registration = registerIosIfNeeded(m, report);
      if (!registration) return fetchToken(m, epoch);
      // APNs can take up to 10 seconds to answer (React Native Firebase gives up then). setupPush waits
      // only IOS_REGISTRATION_WAIT_MS; a token that arrives later still goes to onToken.
      const fetched = registration.then(() => (instance.active && epoch === tokenEpoch ? fetchToken(m, epoch) : undefined));
      return Promise.race([fetched, new Promise((resolve) => { schedule(resolve, IOS_REGISTRATION_WAIT_MS); })]);
    }

    /** The permission step of setupPush: prompt when asked to and when it makes sense, else only read. */
    async function initialPermission() {
      if (!askPermission || !instance.active) return getPermission();
      if (hasRuntimePermission && !repromptWhenDenied) {
        // Android 13+: the system prompt can be shown twice. Do not show it at every launch: once the kit
        // has seen an answer, only an explicit requestPermission() (or repromptWhenDenied) asks again.
        const current = await getPermission();
        if (current.granted || (await lastAndroidAnswer()) !== null) return current;
      }
      // true → ask with defaults; an object → iOS options such as { provisional: true }.
      return requestPermission(typeof askPermission === 'object' ? askPermission : {});
    }

    const promise = (async () => {
      applyConfig(options); // invalid options reject here, before anything is attached

      try { await ensureChannels(); } catch (error) { report(error); }

      // Listeners, the launch tap and the token come first; the permission prompt comes last, because it
      // can stay on screen for a long time and none of the rest needs its answer.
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
            if (!firstShowing(notification)) return; // another setupPush instance already showed it
            try { await display(notification, { imageUrl: remoteMessage?.notification?.android?.imageUrl }); } catch (error) { report(error); }
          }));
          // Tap on an OS-displayed notification while the app was in the background.
          track(fm.onNotificationOpenedApp(m, (remoteMessage) => {
            emitOpen(normalizeRemoteMessage(remoteMessage), 'background');
          }));
          // Subscribed before getToken() / register() so a refresh during it is not missed.
          const offRegistered = subscribeRegistered(m, (next) => { refreshCount += 1; acceptToken(next); });
          if (offRegistered) { installationId = true; track(offRegistered); }
          else track(fm.onTokenRefresh(m, (next) => { refreshCount += 1; acceptToken(next); }));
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

      // Started now, awaited at the end: the token does not wait for the launch tap or for the prompt.
      const tokenTask = m && instance.active ? startToken(m) : Promise.resolve();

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

      // true → ask now (see initialPermission); an object → iOS options; false → only read the current state.
      let permission = null;
      try { permission = await initialPermission(); } catch (error) { report(error); }
      const granted = Boolean(permission?.granted);

      await tokenTask;
      const token = latestToken;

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
  let topicState = null; // { subscribed: string[], unsubscribed: string[], pending: { [topic]: boolean } }
  let topicsReadFrom = null; // the storage object the topics were last read from
  let topicChain = Promise.resolve();
  let topicCalls = 0;

  function queueTopics(task) {
    const run = topicChain.then(task);
    topicChain = run.catch(() => {});
    return run;
  }

  /**
   * The topic state, read from storage the first time a storage is there to read: a `storage` configured
   * after the first syncTopics() call still counts. What was saved by an earlier launch is then merged with
   * what this session has done since (this session wins for a topic both know), so nothing saved is lost.
   */
  async function loadTopics() {
    const storage = config.storage;
    if (topicState && (!storage || topicsReadFrom === storage)) return topicState;
    let saved = null;
    if (storage) {
      topicsReadFrom = storage;
      try { saved = JSON.parse((await readStorage(TOPICS_STORAGE_KEY)) || 'null'); } catch { saved = null; }
    }
    const strings = (list) => (Array.isArray(list) ? list.filter((t) => typeof t === 'string') : []);
    const session = topicState ?? { subscribed: [], unsubscribed: [], pending: {} };
    const subscribed = new Set(session.subscribed);
    const unsubscribed = new Set(session.unsubscribed);
    for (const topic of strings(saved?.subscribed)) if (!unsubscribed.has(topic)) subscribed.add(topic);
    // Topics syncTopics() has unsubscribed, so an unchanged `false` is not sent to Firebase again.
    for (const topic of strings(saved?.unsubscribed)) if (!subscribed.has(topic)) unsubscribed.add(topic);
    const savedPending = saved?.pending && typeof saved.pending === 'object' ? saved.pending : {};
    topicState = { subscribed: [...subscribed], unsubscribed: [...unsubscribed], pending: { ...savedPending, ...session.pending } };
    return topicState;
  }

  const saveTopics = () => writeStorage(TOPICS_STORAGE_KEY, JSON.stringify(topicState));

  /** Apply `changes` ([topic, on] pairs) one by one; record successes and failures in topicState. */
  async function applyTopics(changes) {
    const failed = [];
    const subscribed = new Set(topicState.subscribed);
    const unsubscribed = new Set(topicState.unsubscribed);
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
        if (on) { subscribed.add(topic); unsubscribed.delete(topic); } else { subscribed.delete(topic); unsubscribed.add(topic); }
        delete topicState.pending[topic];
      } catch (error) {
        failed.push({ topic, error });
        topicState.pending[topic] = on;
      }
    }
    topicState.subscribed = [...subscribed];
    topicState.unsubscribed = [...unsubscribed];
    await saveTopics();
    return failed;
  }

  /**
   * Make the device's subscriptions match `wanted` ({ topic: true/false }).
   * Topics this function subscribed earlier and that are missing from `wanted` are unsubscribed.
   * Calls run one at a time; a call that is overtaken by a newer one before it starts is skipped.
   * Only changes are sent to Firebase: a topic already in the wanted state (as far as this function
   * knows from its own earlier calls) is left alone. `{ force: true }` sends every topic again.
   * Failures are returned (never thrown) and retried on the next token or the next call.
   */
  function syncTopics(wanted, { force = false } = {}) {
    const call = ++topicCalls;
    return queueTopics(async () => {
      if (call !== topicCalls) return { failed: [], skipped: true };
      const state = await loadTopics();
      const desired = new Map(Object.entries(wanted || {}).map(([topic, on]) => [topic, Boolean(on)]));
      for (const topic of state.subscribed) if (!desired.has(topic)) desired.set(topic, false);
      state.pending = {};
      const on = new Set(state.subscribed);
      const off = new Set(state.unsubscribed);
      const changes = [...desired].filter(([topic, want]) => force || (want ? !on.has(topic) : !off.has(topic)));
      return { failed: await applyTopics(changes), skipped: false };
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
   * A topic that could not be unsubscribed is not forgotten: it stays pending and is retried on the next
   * token or the next syncTopics(). After the token is deleted every attached setupPush() forgets it
   * (onTokenRemoved) and a token fetch that is still running is ignored; call refreshToken() when the next
   * user signs in. Subscriptions go with the deleted token, so after a delete no topic counts as subscribed.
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
      const left = failed.map((f) => f.topic);
      topicState = { subscribed: left, unsubscribed: [], pending: Object.fromEntries(left.map((topic) => [topic, false])) };
      await saveTopics();
      let tokenError = null;
      if (deleteToken) {
        try {
          const m = messaging();
          // Installation ID messaging: unregister() is what deleteToken() was.
          if (usesInstallationId(m)) await fm.unregister(m);
          else await fm.deleteToken(m);
        } catch (error) { tokenError = error; }
      }
      const tokenDeleted = deleteToken && !tokenError;
      if (tokenDeleted) {
        tokenEpoch += 1; // a getToken() still in flight may answer with the token that was just deleted
        if (left.length > 0) {
          // Topic subscriptions belong to the token, so they went with it. Do not go on believing the device
          // is subscribed to the topics that could not be unsubscribed: the next syncTopics() must send what
          // is wanted. Their unsubscribe stays pending, so it is still sent once on the next token.
          topicState = { ...topicState, subscribed: [] };
          await saveTopics();
        }
        for (const instance of [...instances]) instance.clearToken();
      }
      return { failed, tokenDeleted, tokenError };
    });
  }

  /**
   * Ask Firebase for the current FCM token (or, with Installation ID messaging, register again and read the
   * Installation ID) and pass it to `onToken` of every attached setupPush().
   * For the sign-in after a logout(): the deleted token is gone and nothing else asks for the new one.
   * Resolves with the token or ID; rejects when Firebase cannot provide one. With Installation ID messaging
   * it resolves with null when no ID arrived within IOS_REGISTRATION_WAIT_MS (it still goes to `onToken` later).
   */
  async function refreshToken() {
    const m = messaging();
    const registration = registerIosIfNeeded(m, logError);
    if (registration) await registration;
    let token;
    if (usesInstallationId(m)) {
      await fm.register(m);
      token = await currentInstallationId(m, IOS_REGISTRATION_WAIT_MS);
    } else {
      let epoch;
      // A logout() that deleted the token while getToken() was running makes its answer void: ask again.
      do {
        epoch = tokenEpoch;
        token = (await fm.getToken(m)) || null;
      } while (epoch !== tokenEpoch);
    }
    if (token) for (const instance of [...instances]) instance.acceptToken(token);
    return token;
  }

  return {
    registerBackgroundHandler, setupPush,
    subscribeToTopic, unsubscribeFromTopic, syncTopics, logout, refreshToken,
    getPermission, requestPermission, openSettings,
    getRestrictions, openBatterySettings, openPowerManagerSettings,
  };
}

/**
 * React hook around setupPush(). Pass React's hooks in `react` (index.js does this).
 * Setup runs once per mount; callbacks always call the latest function you passed.
 * Unmounting (including StrictMode's test unmount) tears down even a setup that has not finished.
 */
export function createUsePushNotifications(setupPush, react, logger = console) {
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
        // Always a function here, so setupPush's own "no onError → log" fallback never runs: log in its place.
        onError: (error) => {
          const onError = latest.current.onError;
          if (onError) return onError(error);
          logger.error(LOG_PREFIX, error);
          return undefined;
        },
        onTokenRemoved: () => {
          if (mounted) setState((s) => ({ ...s, token: null }));
          return latest.current.onTokenRemoved?.();
        },
        resolveRoute: (...args) => (latest.current.resolveRoute ?? defaultResolveRoute)(...args),
        onToken: (token, info) => {
          if (mounted) setState((s) => ({ ...s, token }));
          return latest.current.onToken?.(token, info);
        },
      });
      handle.then(
        (result) => { if (mounted) setState((s) => ({ ...s, ready: true, granted: result.granted, permission: result.permission, token: result.token ?? s.token })); },
        (error) => { if (latest.current.onError) latest.current.onError(error); else logger.error(LOG_PREFIX, error); },
      );
      return () => { mounted = false; handle.unsubscribe(); };
    }, []);

    return state;
  };
}
