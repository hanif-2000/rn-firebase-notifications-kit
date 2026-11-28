export interface PushNotification {
  /** FCM message id, or `data.id` when the message has none. */
  id: string | null;
  title: string | null;
  body: string | null;
  data: Record<string, string>;
  /** True when FCM sent a `notification` payload (the OS shows these itself in background / killed state). */
  hasNotificationPayload: boolean;
}

export interface PushChannel {
  id: string;
  name: string;
  /** Notifee AndroidImportance value. Defaults to HIGH. */
  importance?: number;
  /** Android small icon resource name, e.g. `ic_notification`. */
  smallIcon?: string;
}

export type AppState = 'foreground' | 'background' | 'quit';

export interface BackgroundHandlerOptions {
  channel?: PushChannel;
  /** Show data-only messages as notifications. Default true. */
  display?: boolean;
  /** Runs for every background / killed-state message, before it is displayed. */
  onMessage?: (notification: PushNotification, remoteMessage: unknown) => void | Promise<void>;
}

export interface SetupPushOptions {
  /** A message arrived while the app is in the foreground. */
  onNotification?: (notification: PushNotification, remoteMessage: unknown) => void;
  /** The user tapped a notification. `state` is where the app was when they tapped. */
  onOpen?: (notification: PushNotification, info: { state: AppState }) => void;
  /** Called with the FCM token now and whenever it refreshes. */
  onToken?: (token: string) => void;
  onError?: (error: unknown) => void;
  channel?: PushChannel;
  /** Ask for notification permission. Default true. */
  requestPermission?: boolean;
  /** Show a notification for foreground messages. Default true. */
  showInForeground?: boolean;
}

export interface SetupPushResult {
  granted: boolean;
  token: string | null;
  unsubscribe(): void;
}

export const DEFAULT_CHANNEL: PushChannel;
export function registerBackgroundHandler(options?: BackgroundHandlerOptions): void;
export function setupPush(options?: SetupPushOptions): Promise<SetupPushResult>;
export function normalizeRemoteMessage(remoteMessage: unknown): PushNotification;
