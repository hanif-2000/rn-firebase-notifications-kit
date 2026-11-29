export interface PushNotification {
  /** FCM message id, or `data.id` when the message has none. */
  id: string | null;
  title: string | null;
  body: string | null;
  data: Record<string, string>;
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
}

export type AppState = 'foreground' | 'background' | 'quit';

export interface BackgroundHandlerOptions extends PushConfig {
  /** Show data-only messages as notifications. Default true. */
  display?: boolean;
  /** Runs for every background / killed-state message, before it is displayed. */
  onMessage?: (notification: PushNotification, remoteMessage: unknown) => void | Promise<void>;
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
  onNotification?: (notification: PushNotification, remoteMessage: unknown) => void;
  /** The user tapped a notification. Return `false` to skip automatic navigation for this tap. */
  onOpen?: (notification: PushNotification, info: { state: AppState }) => void | boolean;
  /** Called with the FCM token now and whenever it refreshes. */
  onToken?: (token: string) => void;
  onError?: (error: unknown) => void;
  /** React Navigation container ref. When set, a tap opens `data.screen` with `data.params`. */
  navigationRef?: NavigationRefLike;
  /** Map a tapped notification to a route. Return null to stay where you are. */
  resolveRoute?: (notification: PushNotification, info: { state: AppState }) => Route | null;
  /** true (default) asks now; false only reads the current state; an object passes iOS options. */
  requestPermission?: boolean | IosPermissionOptions;
  /** Show a notification for foreground messages. Default true. */
  showInForeground?: boolean;
}

export interface SetupPushResult {
  granted: boolean;
  permission: Permission;
  token: string | null;
  unsubscribe(): void;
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
export function registerBackgroundHandler(options?: BackgroundHandlerOptions): void;
export function setupPush(options?: SetupPushOptions): Promise<SetupPushResult>;
export function getPermission(): Promise<Permission>;
export function requestPermission(options?: IosPermissionOptions): Promise<Permission>;
export function openSettings(channelId?: string): Promise<void>;
export function getRestrictions(): Promise<Restrictions>;
export function openBatterySettings(): Promise<void>;
export function openPowerManagerSettings(): Promise<void>;
export function normalizeRemoteMessage(remoteMessage: unknown): PushNotification;
export function defaultResolveRoute(notification: PushNotification): Route | null;

/** Subscribe this device to an FCM topic. Topic names: letters, numbers and - _ . ~ % only. */
export function subscribeToTopic(topic: string): Promise<void>;
export function unsubscribeFromTopic(topic: string): Promise<void>;
/** Match subscriptions to `wanted` ({ topic: true/false }). Never throws; failures are returned. */
export function syncTopics(wanted: Record<string, boolean>): Promise<{ failed: { topic: string; error: unknown }[] }>;
