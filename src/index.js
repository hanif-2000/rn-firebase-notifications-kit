import * as fm from '@react-native-firebase/messaging';
import notifee, { EventType, AndroidImportance, AuthorizationStatus } from '@notifee/react-native';
import { Platform, PermissionsAndroid } from 'react-native';
import { createPushKit } from './core.js';

const kit = createPushKit({
  fm,
  notifee,
  EventType,
  AndroidImportance,
  AuthorizationStatus,
  platform: Platform.OS,
  apiLevel: Platform.Version,
  PermissionsAndroid,
});

export const {
  registerBackgroundHandler,
  setupPush,
  getPermission,
  requestPermission,
  openSettings,
  getRestrictions,
  openBatterySettings,
  openPowerManagerSettings,
  subscribeToTopic,
  unsubscribeFromTopic,
  syncTopics,
} = kit;
export { normalizeRemoteMessage, defaultResolveRoute, DEFAULT_CHANNEL } from './core.js';
