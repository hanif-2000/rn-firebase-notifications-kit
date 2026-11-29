/**
 * rn-firebase-notifications-kit core. No imports from react-native, Firebase or Notifee here:
 * everything arrives through `deps`, so this file runs (and is tested) in plain Node.
 */

const ID_KEY = '_rnfnkId';
export const DEFAULT_CHANNEL = { id: 'default', name: 'General' };
const NAVIGATION_RETRY_MS = 100;
const NAVIGATION_MAX_ATTEMPTS = 100; // 10 seconds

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

export function createPushKit(deps) {
  const { fm, notifee, EventType, AndroidImportance, AuthorizationStatus, platform } = deps;
  const messaging = () => fm.getMessaging();

  const schedule = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));

  let openListener = null;
  const pendingOpens = []; // taps that arrived before setupPush() attached a listener
  const seenOpens = new Set(); // one tap can be reported by two APIs; deliver it once
  const channelsReady = new Set();
  // Shared by registerBackgroundHandler() and setupPush(): define channels once, in index.js.
  const config = { channels: [DEFAULT_CHANNEL], defaultChannel: DEFAULT_CHANNEL.id, smallIcon: undefined, color: undefined, decorate: undefined, onEvent: undefined };

  function importanceOf(value) {
    if (typeof value === 'number') return value;
    if (value === undefined) return AndroidImportance.HIGH;
    const level = AndroidImportance[String(value).toUpperCase()];
    if (level === undefined) throw new Error(`Unknown channel importance "${value}". Use 'min', 'low', 'default' or 'high'.`);
    return level;
  }

  function applyConfig(options) {
    if (options.channels !== undefined) {
      if (!Array.isArray(options.channels) || options.channels.length === 0) throw new Error('channels must be a non-empty array.');
      for (const channel of options.channels) {
        if (!channel?.id || !channel?.name) throw new Error('Every channel needs an id and a name.');
      }
      config.channels = options.channels;
      config.defaultChannel = options.channels[0].id;
    }
    if (options.defaultChannel !== undefined) config.defaultChannel = options.defaultChannel;
    if (!config.channels.some((c) => c.id === config.defaultChannel)) {
      throw new Error(`defaultChannel "${config.defaultChannel}" is not one of the configured channels.`);
    }
    if (options.smallIcon !== undefined) config.smallIcon = options.smallIcon;
    if (options.color !== undefined) config.color = options.color;
    if (options.decorate !== undefined) config.decorate = options.decorate;
    if (options.onEvent !== undefined) config.onEvent = options.onEvent;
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

  function emitOpen(notification, state) {
    if (notification.id) {
      if (seenOpens.has(notification.id)) return;
      seenOpens.add(notification.id);
    }
    if (openListener) openListener(notification, { state });
    else pendingOpens.push({ notification, state });
  }

  const POST_NOTIFICATIONS = 'android.permission.POST_NOTIFICATIONS';
  // Android 13 (API 33) is the first version with a runtime notification permission.
  const hasRuntimePermission = platform === 'android' && Number(deps.apiLevel) >= 33 && Boolean(deps.PermissionsAndroid);

  const permissionResult = (status) => ({
    status,
    granted: status === 'granted' || status === 'provisional',
    // 'blocked' means the OS will not show the prompt again; only the settings screen can change it.
    canAsk: status === 'undetermined' || status === 'denied' || status === 'provisional',
  });

  function statusFromSettings(settings) {
    const value = settings?.authorizationStatus;
    if (value === AuthorizationStatus.AUTHORIZED) return 'granted';
    if (value === AuthorizationStatus.PROVISIONAL) return 'provisional';
    if (value === AuthorizationStatus.NOT_DETERMINED) return 'undetermined';
    // DENIED: iOS never prompts twice, and before Android 13 it means notifications were switched off in settings.
    return hasRuntimePermission ? 'denied' : 'blocked';
  }

  /** Current permission, without showing a prompt. */
  async function getPermission() {
    return permissionResult(statusFromSettings(await notifee.getNotificationSettings()));
  }

  /**
   * Ask for notification permission.
   * iOS: pass `{ provisional: true }` for quiet delivery without a prompt, or any Notifee iOS permission flag.
   * Android 13+: shows the system prompt. Older Android has no prompt.
   */
  async function requestPermission(options = {}) {
    if (hasRuntimePermission) {
      const result = await deps.PermissionsAndroid.request(POST_NOTIFICATIONS);
      if (result === 'granted') return permissionResult('granted');
      return permissionResult(result === 'never_ask_again' ? 'blocked' : 'denied');
    }
    const settings = platform === 'ios' ? await notifee.requestPermission(options) : await notifee.requestPermission();
    return permissionResult(statusFromSettings(settings));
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

  /**
   * Call once in index.js, before AppRegistry.registerComponent.
   * Android starts a headless JS task for background / killed-state messages and
   * only code that runs at the top of the entry file is loaded in that task.
   */
  function registerBackgroundHandler(options = {}) {
    const { display: shouldDisplay = true, onMessage } = options;
    applyConfig(options);

    fm.setBackgroundMessageHandler(messaging(), async (remoteMessage) => {
      const notification = normalizeRemoteMessage(remoteMessage);
      if (onMessage) await onMessage(notification, remoteMessage);
      // A message with a `notification` payload is already shown by the OS.
      // Showing it again here would produce two notifications.
      const hasText = Boolean(notification.title || notification.body);
      if (shouldDisplay && !notification.hasNotificationPayload && hasText) {
        await display(notification);
      }
    });

    notifee.onBackgroundEvent(async (event) => {
      const { type, detail } = event;
      if (type === EventType.PRESS && detail?.notification) {
        emitOpen(normalizeDisplayed(detail.notification), 'background');
      }
      await forwardEvent(event, 'background');
    });
  }

  /** Call once after the app has mounted (e.g. in a root useEffect). */
  async function setupPush(options = {}) {
    const {
      onNotification,
      onOpen,
      onToken,
      onError,
      navigationRef,
      resolveRoute = defaultResolveRoute,
      requestPermission: askPermission = true,
      showInForeground = true,
    } = options;
    const unsubscribers = [];
    let active = true;
    const report = (error) => { if (onError) onError(error); };

    applyConfig(options);
    await ensureChannels();

    // After a cold start the tap arrives before the navigator has mounted, so wait for it.
    function navigateWhenReady(route, attempt = 0) {
      if (!active) return;
      if (navigationRef.isReady()) { navigationRef.navigate(route.name, route.params); return; }
      if (attempt >= NAVIGATION_MAX_ATTEMPTS) {
        report(new Error(`Navigation was not ready after ${(NAVIGATION_MAX_ATTEMPTS * NAVIGATION_RETRY_MS) / 1000}s; could not open "${route.name}". Is navigationRef passed to <NavigationContainer ref={...}>?`));
        return;
      }
      schedule(() => navigateWhenReady(route, attempt + 1), NAVIGATION_RETRY_MS);
    }

    function handleOpen(notification, info) {
      try {
        const handled = onOpen ? onOpen(notification, info) : undefined;
        if (handled === false || !navigationRef) return; // returning false from onOpen skips automatic navigation
        const route = resolveRoute(notification, info);
        if (route?.name) navigateWhenReady(route);
      } catch (error) { report(error); }
    }

    // true → ask with defaults; an object → iOS options such as { provisional: true }; false → only read the current state.
    const permission = askPermission
      ? await requestPermission(typeof askPermission === 'object' ? askPermission : {})
      : await getPermission();
    const granted = permission.granted;

    unsubscribers.push(fm.onMessage(messaging(), async (remoteMessage) => {
      try {
        const notification = normalizeRemoteMessage(remoteMessage);
        if (onNotification) onNotification(notification, remoteMessage);
        // FCM never shows a notification while the app is in the foreground.
        if (showInForeground && (notification.title || notification.body)) {
          await display(notification);
        }
      } catch (error) { report(error); }
    }));

    // Tap on an OS-displayed notification while the app was in the background.
    unsubscribers.push(fm.onNotificationOpenedApp(messaging(), (remoteMessage) => {
      emitOpen(normalizeRemoteMessage(remoteMessage), 'background');
    }));

    // Tap on a notification this kit displayed, while the app is in the foreground.
    unsubscribers.push(notifee.onForegroundEvent((event) => {
      const { type, detail } = event;
      if (type === EventType.PRESS && detail?.notification) {
        emitOpen(normalizeDisplayed(detail.notification), 'foreground');
      }
      forwardEvent(event, 'foreground').catch(report);
    }));

    openListener = handleOpen;

    // Did a notification tap launch the app from the killed state?
    try {
      const fromOs = await fm.getInitialNotification(messaging());
      if (fromOs) emitOpen(normalizeRemoteMessage(fromOs), 'quit');

      const fromKit = await notifee.getInitialNotification();
      if (fromKit?.notification) {
        const notification = normalizeDisplayed(fromKit.notification);
        // The same tap may already be queued by onBackgroundEvent; it launched the app, so it is a 'quit' open.
        const queued = pendingOpens.find((p) => notification.id && p.notification.id === notification.id);
        if (queued) queued.state = 'quit';
        else emitOpen(notification, 'quit');
      }
    } catch (error) { report(error); }

    for (const { notification, state } of pendingOpens.splice(0)) handleOpen(notification, { state });

    let token = null;
    try {
      token = await fm.getToken(messaging());
      if (token && onToken) onToken(token);
    } catch (error) { report(error); }
    unsubscribers.push(fm.onTokenRefresh(messaging(), (next) => { if (onToken) onToken(next); }));

    return {
      granted,
      permission,
      token,
      unsubscribe() {
        active = false;
        for (const off of unsubscribers.splice(0)) if (typeof off === 'function') off();
        openListener = null;
      },
    };
  }

  const TOPIC = /^[a-zA-Z0-9-_.~%]{1,900}$/;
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

  /**
   * Make the device's subscriptions match `wanted` ({ topic: true/false }).
   * Every topic is attempted; failures are returned instead of stopping the rest.
   */
  async function syncTopics(wanted) {
    const failed = [];
    for (const [topic, on] of Object.entries(wanted || {})) {
      try {
        if (on) await subscribeToTopic(topic);
        else await unsubscribeFromTopic(topic);
      } catch (error) {
        failed.push({ topic, error });
      }
    }
    return { failed };
  }

  return {
    registerBackgroundHandler, setupPush,
    subscribeToTopic, unsubscribeFromTopic, syncTopics,
    getPermission, requestPermission, openSettings,
    getRestrictions, openBatterySettings, openPowerManagerSettings,
  };
}
