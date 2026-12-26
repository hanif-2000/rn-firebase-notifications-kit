import type {
  PushNotification, PushChannel, Route, RemoteMessage, SetupPushOptions, SetupPushHandle, BackgroundHandlerOptions, Permission,
  IosPermissionOptions, Restrictions, SyncTopicsResult, LogoutResult, UsePushNotificationsOptions, UsePushNotificationsState,
} from './index.js';

export type {
  RemoteMessage, PushNotification, PushChannel, PushConfig, PushStorage, AppState, BackgroundHandlerOptions, NavigationRefLike, Route,
  PermissionStatus, Permission, IosPermissionOptions, SetupPushOptions, SetupPushResult, SetupPushHandle,
  UsePushNotificationsOptions, UsePushNotificationsState, SyncTopicsResult, LogoutResult, Restrictions, TokenInfo,
} from './index.js';

export const DEFAULT_CHANNEL: PushChannel;
export const PENDING_OPEN_MAX_AGE_MS: number;
export const TOPICS_STORAGE_KEY: string;
export const PERMISSION_STORAGE_KEY: string;
/** Delays (ms) after which a token whose `onToken` failed is offered again. */
export const TOKEN_RETRY_DELAYS_MS: number[];
/** How long (ms) setupPush() waits for an explicit APNs registration before resolving without a token. */
export const IOS_REGISTRATION_WAIT_MS: number;

export function normalizeRemoteMessage(remoteMessage: RemoteMessage | null | undefined): PushNotification;
export function normalizeDisplayed(notification: unknown): PushNotification;
export function defaultResolveRoute(notification: PushNotification): Route | null;

/** Everything the kit needs, injected so the core runs without react-native (e.g. in tests). */
export interface PushKitDeps {
  /** `@react-native-firebase/messaging` module namespace (modular API). */
  fm: any;
  /** `@notifee/react-native` default export. */
  notifee: any;
  EventType: Record<string, number>;
  AndroidImportance: Record<string, number>;
  /** Notifee's `AndroidStyle`; with it, a foreground message's `notification.android.imageUrl` is shown as a big picture. */
  AndroidStyle?: Record<string, number>;
  AuthorizationStatus: Record<string, number>;
  platform: string;
  apiLevel?: number | string;
  PermissionsAndroid?: { request(permission: string): Promise<string> };
  /** React Native's `Linking`; `openSettings()` uses it on iOS. */
  Linking?: { openSettings(): Promise<void> };
  setTimeout?: (fn: () => void, ms: number) => unknown;
  now?: () => number;
  logger?: { error(...args: unknown[]): void; warn(...args: unknown[]): void };
}

export interface PushKit {
  registerBackgroundHandler(options?: BackgroundHandlerOptions): void;
  setupPush(options?: SetupPushOptions): SetupPushHandle;
  subscribeToTopic(topic: string): Promise<void>;
  unsubscribeFromTopic(topic: string): Promise<void>;
  syncTopics(wanted: Record<string, boolean>, options?: { force?: boolean }): Promise<SyncTopicsResult>;
  logout(options?: { deleteToken?: boolean }): Promise<LogoutResult>;
  refreshToken(): Promise<string | null>;
  getPermission(): Promise<Permission>;
  requestPermission(options?: IosPermissionOptions): Promise<Permission>;
  openSettings(channelId?: string): Promise<void>;
  getRestrictions(): Promise<Restrictions>;
  openBatterySettings(): Promise<void>;
  openPowerManagerSettings(): Promise<void>;
}

export function createPushKit(deps: PushKitDeps): PushKit;

export interface ReactHooksLike {
  useEffect(effect: () => void | (() => void), deps?: unknown[]): void;
  useRef<T>(initial: T): { current: T };
  useState<S>(initial: S): [S, (next: S | ((prev: S) => S)) => void];
}

export function createUsePushNotifications(
  setupPush: (options?: SetupPushOptions) => SetupPushHandle,
  react: ReactHooksLike,
  /** Where the hook logs an error when the app passed no `onError`. Default `console`. */
  logger?: { error(...args: unknown[]): void },
): (options?: UsePushNotificationsOptions) => UsePushNotificationsState;
