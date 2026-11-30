import { useEffect, useRef, useState } from 'react';
import * as fm from '@react-native-firebase/messaging';
import notifee, { EventType, AndroidImportance, AndroidStyle, AuthorizationStatus } from '@notifee/react-native';
import { Platform, PermissionsAndroid, Linking } from 'react-native';
import { createPushKit, createUsePushNotifications } from './core.js';

const kit = createPushKit({
  fm,
  notifee,
  EventType,
  AndroidImportance,
  AndroidStyle,
  AuthorizationStatus,
  platform: Platform.OS,
  apiLevel: Platform.Version,
  PermissionsAndroid,
  Linking,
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
  refreshToken,
} = kit;
export const usePushNotifications = createUsePushNotifications(kit.setupPush, { useEffect, useRef, useState });
export { normalizeRemoteMessage, defaultResolveRoute, DEFAULT_CHANNEL, PENDING_OPEN_MAX_AGE_MS } from './core.js';
