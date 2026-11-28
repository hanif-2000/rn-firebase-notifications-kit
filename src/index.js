import * as fm from '@react-native-firebase/messaging';
import notifee, { EventType, AndroidImportance, AuthorizationStatus } from '@notifee/react-native';
import { Platform } from 'react-native';
import { createPushKit } from './core.js';

const kit = createPushKit({
  fm,
  notifee,
  EventType,
  AndroidImportance,
  AuthorizationStatus,
  platform: Platform.OS,
});

export const registerBackgroundHandler = kit.registerBackgroundHandler;
export const setupPush = kit.setupPush;
export { normalizeRemoteMessage, DEFAULT_CHANNEL } from './core.js';
