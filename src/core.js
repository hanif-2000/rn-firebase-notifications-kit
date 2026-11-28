/**
 * rn-firebase-notifications-kit core. No imports from react-native, Firebase or Notifee here:
 * everything arrives through `deps`, so this file runs (and is tested) in plain Node.
 */

const ID_KEY = '_rnfnkId';
export const DEFAULT_CHANNEL = { id: 'default', name: 'General' };

/** Turn an FCM RemoteMessage into the one shape every callback receives. */
export function normalizeRemoteMessage(remoteMessage) {
  const payload = remoteMessage?.notification;
  const data = { ...(remoteMessage?.data || {}) };
  return {
    id: remoteMessage?.messageId ?? data.id ?? null,
    title: payload?.title ?? data.title ?? null,
    body: payload?.body ?? data.body ?? null,
    data,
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
    hasNotificationPayload: false,
  };
}

export function createPushKit(deps) {
  const { fm, notifee, EventType, AndroidImportance, AuthorizationStatus, platform } = deps;
  const messaging = () => fm.getMessaging();

  let openListener = null;
  const pendingOpens = []; // taps that arrived before setupPush() attached a listener
  const seenOpens = new Set(); // one tap can be reported by two APIs; deliver it once
  const channelsReady = new Set();

  async function ensureChannel(channel) {
    if (platform !== 'android' || channelsReady.has(channel.id)) return;
    await notifee.createChannel({
      id: channel.id,
      name: channel.name,
      importance: channel.importance ?? AndroidImportance.HIGH,
    });
    channelsReady.add(channel.id);
  }

  async function display(notification, channel) {
    await ensureChannel(channel);
    const data = { ...notification.data };
    if (notification.id) data[ID_KEY] = notification.id;
    const android = { channelId: channel.id, pressAction: { id: 'default' } };
    if (channel.smallIcon) android.smallIcon = channel.smallIcon;
    await notifee.displayNotification({
      title: notification.title ?? undefined,
      body: notification.body ?? undefined,
      data,
      android,
    });
  }

  function emitOpen(notification, state) {
    if (notification.id) {
      if (seenOpens.has(notification.id)) return;
      seenOpens.add(notification.id);
    }
    if (openListener) openListener(notification, { state });
    else pendingOpens.push({ notification, state });
  }

  /**
   * Call once in index.js, before AppRegistry.registerComponent.
   * Android starts a headless JS task for background / killed-state messages and
   * only code that runs at the top of the entry file is loaded in that task.
   */
  function registerBackgroundHandler(options = {}) {
    const { channel = DEFAULT_CHANNEL, display: shouldDisplay = true, onMessage } = options;

    fm.setBackgroundMessageHandler(messaging(), async (remoteMessage) => {
      const notification = normalizeRemoteMessage(remoteMessage);
      if (onMessage) await onMessage(notification, remoteMessage);
      // A message with a `notification` payload is already shown by the OS.
      // Showing it again here would produce two notifications.
      const hasText = Boolean(notification.title || notification.body);
      if (shouldDisplay && !notification.hasNotificationPayload && hasText) {
        await display(notification, channel);
      }
    });

    notifee.onBackgroundEvent(async ({ type, detail }) => {
      if (type === EventType.PRESS && detail?.notification) {
        emitOpen(normalizeDisplayed(detail.notification), 'background');
      }
    });
  }

  /** Call once after the app has mounted (e.g. in a root useEffect). */
  async function setupPush(options = {}) {
    const {
      onNotification,
      onOpen,
      onToken,
      onError,
      channel = DEFAULT_CHANNEL,
      requestPermission: askPermission = true,
      showInForeground = true,
    } = options;
    const unsubscribers = [];
    const report = (error) => { if (onError) onError(error); };

    await ensureChannel(channel);

    const settings = askPermission
      ? await notifee.requestPermission()
      : await notifee.getNotificationSettings();
    const granted = settings.authorizationStatus >= AuthorizationStatus.AUTHORIZED;

    unsubscribers.push(fm.onMessage(messaging(), async (remoteMessage) => {
      try {
        const notification = normalizeRemoteMessage(remoteMessage);
        if (onNotification) onNotification(notification, remoteMessage);
        // FCM never shows a notification while the app is in the foreground.
        if (showInForeground && (notification.title || notification.body)) {
          await display(notification, channel);
        }
      } catch (error) { report(error); }
    }));

    // Tap on an OS-displayed notification while the app was in the background.
    unsubscribers.push(fm.onNotificationOpenedApp(messaging(), (remoteMessage) => {
      emitOpen(normalizeRemoteMessage(remoteMessage), 'background');
    }));

    // Tap on a notification this kit displayed, while the app is in the foreground.
    unsubscribers.push(notifee.onForegroundEvent(({ type, detail }) => {
      if (type === EventType.PRESS && detail?.notification) {
        emitOpen(normalizeDisplayed(detail.notification), 'foreground');
      }
    }));

    openListener = onOpen || null;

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

    if (openListener) {
      for (const { notification, state } of pendingOpens.splice(0)) openListener(notification, { state });
    }

    let token = null;
    try {
      token = await fm.getToken(messaging());
      if (token && onToken) onToken(token);
    } catch (error) { report(error); }
    unsubscribers.push(fm.onTokenRefresh(messaging(), (next) => { if (onToken) onToken(next); }));

    return {
      granted,
      token,
      unsubscribe() {
        for (const off of unsubscribers.splice(0)) if (typeof off === 'function') off();
        openListener = null;
      },
    };
  }

  return { registerBackgroundHandler, setupPush };
}
