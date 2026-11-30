import { useEffect, useRef, useState } from 'react';
import * as fm from '@react-native-firebase/messaging';
import notifee, { EventType, AndroidImportance, AuthorizationStatus } from '@notifee/react-native';
import { Platform, PermissionsAndroid } from 'react-native';
import { createPushKit, createUsePushNotifications } from './core.js';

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
  logout,
} = kit;
export const usePushNotifications = createUsePushNotifications(kit.setupPush, { useEffect, useRef, useState });
export { normalizeRemoteMessage, defaultResolveRoute, DEFAULT_CHANNEL, PENDING_OPEN_MAX_AGE_MS } from './core.js';
