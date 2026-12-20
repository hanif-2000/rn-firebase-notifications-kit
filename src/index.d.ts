import type { FirebaseMessagingTypes } from '@react-native-firebase/messaging';

/** The message as React Native Firebase delivered it. */
export type RemoteMessage = FirebaseMessagingTypes.RemoteMessage;

export interface PushNotification {
  /** FCM message id, or `data.id` when the message has none. */
  id: string | null;
  title: string | null;
  body: string | null;
  /**
   * The message's data. FCM data values are strings on Android; on iOS React Native Firebase passes the APNs
   * payload's custom keys through as they are, so a value can also be an object.
   */
  data: Record<string, string | object>;
  /** Channel the message asked for (`data.channelId`), if any. */
  channelId: string | null;
  /** True when FCM sent a `notification` payload (the OS shows these itself in background / killed state). */
  hasNotificationPayload: boolean;
}

export interface PushChannel {
  id: string;
  name: string;
  description?: string;
  /** Default 'high'. A Notifee AndroidImportance number is also accepted. */
  importance?: 'min' | 'low' | 'default' | 'high' | number;
  /** Sound file name in android/app/src/main/res/raw, without the extension. */
  sound?: string;
  vibration?: boolean;
  /** Android small icon resource name for this channel, e.g. `ic_chat`. */
  smallIcon?: string;
}

export interface PushConfig {
  /** Android channels. The first one is the default unless `defaultChannel` is set. Define them once, in index.js. */
  channels?: PushChannel[];
  defaultChannel?: string;
  /** Android small icon resource name used when a channel sets none. */
  smallIcon?: string;
  /** Android accent colour, e.g. '#17BE00'. */
  color?: string;
  /**
   * Change the Notifee payload before a notification is displayed (add an image, actions, a style).
   * Return the new payload, or nothing to keep the original.
   */
  decorate?: (notification: PushNotification, payload: Record<string, any>) => Record<string, any> | void | Promise<Record<string, any> | void>;
  /** Receives every Notifee event (action presses, dismissals, ...) in foreground and background. */
  onEvent?: (event: { type: number; detail: Record<string, any> }, info: { state: 'foreground' | 'background'; notification: PushNotification | null }) => void | Promise<void>;
  /** iOS sound for notifications this kit displays. Default 'default'; `null` for silent. */
  iosSound?: string | null;
  /**
   * Where the kit keeps topic subscriptions and the Android "blocked" permission state across launches.
   * Anything with AsyncStorage's getItem / setItem works. Without it, both are kept in memory only.
   */
  storage?: PushStorage | null;
}

export interface PushStorage {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(key: string, value: string): void | Promise<void>;
}

export type AppState = 'foreground' | 'background' | 'quit';

export interface BackgroundHandlerOptions extends PushConfig {
  /** Show data-only messages as notifications. Default true. */
  display?: boolean;
  /** Runs for every background / killed-state message, before it is displayed. A failure here does not stop the display. */
  onMessage?: (notification: PushNotification, remoteMessage: RemoteMessage) => void | Promise<void>;
  /** Errors from Firebase (e.g. no Firebase app configured), `onMessage` or display. Logged to the console when not set. */
  onError?: (error: unknown) => void;
}

export interface NavigationRefLike {
  isReady(): boolean;
  navigate(name: string, params?: object): void;
}

export interface Route {
  name: string;
  params?: object;
}

export type PermissionStatus = 'granted' | 'provisional' | 'denied' | 'blocked' | 'undetermined';

export interface Permission {
  status: PermissionStatus;
  /** True for 'granted' and 'provisional'. */
  granted: boolean;
  /** False when the OS will not show the prompt again; send the user to `openSettings()` instead. */
  canAsk: boolean;
}

/** iOS prompt options. Ignored on Android. */
export interface IosPermissionOptions {
  alert?: boolean;
  badge?: boolean;
  sound?: boolean;
  /** Deliver quietly to Notification Center without showing a prompt. */
  provisional?: boolean;
  /** Needs a special entitlement from Apple. */
  criticalAlert?: boolean;
  carPlay?: boolean;
  announcement?: boolean;
}

export interface SetupPushOptions extends PushConfig {
  /** A message arrived while the app is in the foreground. */
  onNotification?: (notification: PushNotification, remoteMessage: RemoteMessage) => void | Promise<void>;
  /** The user tapped a notification. Return (or resolve to) `false` to skip automatic navigation for this tap. */
  onOpen?: (notification: PushNotification, info: { state: AppState }) => void | boolean | Promise<void | boolean>;
  /**
   * Called with the FCM token now and whenever it changes. Calls run one at a time (a returned promise
   * is awaited), the same token is not passed twice, and a token overtaken by a newer one is skipped.
   * When it throws or rejects, the same token is offered again after 5 s, 30 s and 2 min.
   *
   * In an app that opted in to Installation ID messaging (React Native Firebase 27+), the value is the
   * Firebase Installation ID and `info.type` is `'installation-id'`. Store it where you stored the token.
   */
  onToken?: (token: string, info: TokenInfo) => void | Promise<void>;
  /** `logout()` deleted the FCM token (or unregistered the Installation ID). The next one (after `refreshToken()`) goes to `onToken` again. */
  onTokenRemoved?: () => void;
  /** Every runtime error (Firebase, Notifee, your callbacks). Logged to the console when not set. */
  onError?: (error: unknown) => void;
  /** React Navigation container ref. When set, a tap opens `data.screen` with `data.params`. */
  navigationRef?: NavigationRefLike;
  /** Map a tapped notification to a route. Return null (or nothing) to stay where you are. */
  resolveRoute?: (notification: PushNotification, info: { state: AppState }) => Route | null | undefined | void;
  /**
   * true (default) asks during setup; false only reads the current state; an object passes iOS options.
   * Android 13+: setup asks only while the kit has seen no answer to the prompt yet (see `repromptWhenDenied`).
   */
  requestPermission?: boolean | IosPermissionOptions;
  /**
   * Android 13+ only. Default false: once the user has answered the prompt, setupPush() does not show it again
   * at later launches (the answer is remembered in memory, and across launches with `storage`); call
   * `requestPermission()` yourself at a better moment. true: setupPush() asks at every launch until the
   * permission is granted or blocked.
   */
  repromptWhenDenied?: boolean;
  /** Show a notification for foreground messages. Default true. */
  showInForeground?: boolean;
  /** Taps that arrived while no setupPush() was attached are replayed only if younger than this. Default 60000. */
  pendingOpenMaxAgeMs?: number;
}

/** What `onToken` received: an FCM registration token, or a Firebase Installation ID. */
export interface TokenInfo {
  type: 'token' | 'installation-id';
}

export interface SetupPushResult {
  granted: boolean;
  /** null only when reading the permission failed (the error went to onError). */
  permission: Permission | null;
  /** The FCM token, or the Installation ID with Installation ID messaging. null when it had not arrived yet; it then goes to `onToken`. */
  token: string | null;
  unsubscribe(): void;
}

/** setupPush() result: a promise you can also cancel before it resolves. */
export interface SetupPushHandle extends Promise<SetupPushResult> {
  /** Remove every listener; safe to call before the promise resolves and more than once. */
  unsubscribe(): void;
}

export type UsePushNotificationsOptions = SetupPushOptions;

export interface UsePushNotificationsState {
  /** True once setup has finished. */
  ready: boolean;
  granted: boolean;
  permission: Permission | null;
  /** Latest FCM token (or Installation ID), updated on refresh. */
  token: string | null;
}

export interface SyncTopicsResult {
  failed: { topic: string; error: unknown }[];
  /** True when a newer syncTopics() call was made before this one started; the newer one wins. */
  skipped: boolean;
}

export interface LogoutResult {
  /** Topics that could not be unsubscribed. They stay pending and are retried on the next token or the next syncTopics(). */
  failed: { topic: string; error: unknown }[];
  tokenDeleted: boolean;
  tokenError: unknown | null;
}

export interface Restrictions {
  /** Android battery optimisation is on for this app; background delivery may be delayed. */
  batteryOptimized: boolean;
  /** Set on phones with their own background-app killer (Xiaomi, Oppo, Vivo, Huawei, ...). */
  powerManager: { manufacturer: string | null; model: string | null } | null;
  /** Configured channels the user has switched off. */
  blockedChannels: string[];
}

export const DEFAULT_CHANNEL: PushChannel;
/** How long (ms) a tap made before setupPush() attached is kept for replay by default. */
export const PENDING_OPEN_MAX_AGE_MS: number;
export function registerBackgroundHandler(options?: BackgroundHandlerOptions): void;
export function setupPush(options?: SetupPushOptions): SetupPushHandle;
/** React hook: runs setupPush once per mount, tears it down on unmount (StrictMode-safe), always calls your latest callbacks. */
export function usePushNotifications(options?: UsePushNotificationsOptions): UsePushNotificationsState;
export function getPermission(): Promise<Permission>;
export function requestPermission(options?: IosPermissionOptions): Promise<Permission>;
export function openSettings(channelId?: string): Promise<void>;
export function getRestrictions(): Promise<Restrictions>;
export function openBatterySettings(): Promise<void>;
export function openPowerManagerSettings(): Promise<void>;
export function normalizeRemoteMessage(remoteMessage: RemoteMessage | null | undefined): PushNotification;
export function defaultResolveRoute(notification: PushNotification): Route | null;

/** Subscribe this device to an FCM topic. Topic names: letters, numbers and - _ . ~ % only. */
export function subscribeToTopic(topic: string): Promise<void>;
export function unsubscribeFromTopic(topic: string): Promise<void>;
/**
 * Match subscriptions to `wanted` ({ topic: true/false }). Topics an earlier syncTopics() subscribed and that
 * are missing from `wanted` are unsubscribed. Calls run one at a time; the newest wins. Never throws: failures
 * are returned and retried when the next FCM token arrives. Only changes are sent to Firebase; `{ force: true }`
 * sends every topic again.
 */
export function syncTopics(wanted: Record<string, boolean>, options?: { force?: boolean }): Promise<SyncTopicsResult>;
/**
 * Sign-out: unsubscribe every topic syncTopics() subscribed, forget them, and delete the FCM token
 * (with Installation ID messaging: unregister the app instance). Never throws.
 */
export function logout(options?: { deleteToken?: boolean }): Promise<LogoutResult>;
/**
 * Ask Firebase for the current FCM token and pass it to `onToken` of every attached setupPush(). Call it when
 * a user signs in after `logout()`. Rejects when Firebase cannot provide a token.
 * With Installation ID messaging it registers again and resolves with the Installation ID, or with null
 * when the ID had not arrived after 3 seconds (it still goes to `onToken` when it does).
 */
export function refreshToken(): Promise<string | null>;
