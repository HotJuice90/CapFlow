import { useEffect, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import { router } from 'expo-router';
import Storage from '@react-native-async-storage/async-storage';
import type * as Notifications from 'expo-notifications';
import { useData } from '@/state/DataContext';
import { changes, defaults, plan, prefix, readPreferences, type Preferences } from './plan';

const key = 'capflow:reminders:v1';
const channelId = 'capflow-reminders';
const api = (): typeof Notifications => require('expo-notifications');
const listeners = new Set<() => void>();
let state = { prefs: defaults, ready: false, busy: false, blocked: false, error: false };
function publish(patch: Partial<typeof state>) {
  state = { ...state, ...patch };
  listeners.forEach(fn => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const useReminders = () => useSyncExternalStore(subscribe, () => state);

async function allowed(request = false) {
  const n = api();
  if (Platform.OS === 'android' && request)
    await n.setNotificationChannelAsync(channelId, { name: 'Напоминания', importance: n.AndroidImportance.DEFAULT });
  let permission = await n.getPermissionsAsync();
  if (request && !permission.granted && permission.canAskAgain) permission = await n.requestPermissionsAsync();
  if (!permission.granted) return false;
  if (Platform.OS === 'android') {
    const channel = await n.getNotificationChannelAsync(channelId);
    if (channel?.importance === n.AndroidImportance.NONE) return false;
  }
  return true;
}

export async function updateReminders(patch: Partial<Preferences>) {
  if (!state.ready || state.busy) return;
  publish({ busy: true, error: false });
  try {
    if (patch.enabled && !await allowed(true)) {
      publish({ blocked: true });
      return;
    }
    const prefs = { ...state.prefs, ...patch };
    await Storage.setItem(key, JSON.stringify(prefs));
    publish({ prefs, blocked: false });
  } catch { publish({ error: true }); }
  finally { publish({ busy: false }); }
}

// Один последовательный проход даже при быстром редактировании или импорте.
let queue = Promise.resolve();
export function ReminderSync() {
  const { data: portfolio, loading } = useData();
  const { prefs, ready } = useReminders();
  const data = prefs.enabled ? portfolio : null;
  useEffect(() => {
    if (Platform.OS === 'web') return;
    Storage.getItem(key).then(raw => {
      publish({ prefs: readPreferences(raw), ready: true });
    }).catch(() => publish({ error: true }));
  }, []);

  useEffect(() => {
    if (!ready || loading || (prefs === defaults && !prefs.enabled)) return;
    let disposed = false;
    let idle: number | undefined;
    let subscription: ReturnType<typeof Notifications.addNotificationResponseReceivedListener> | undefined;
    const handle = (response: Notifications.NotificationResponse | null) => {
      if (!response || disposed) return;
      const request = response.notification.request;
      if (!request.identifier.startsWith(prefix)) return;
      api().clearLastNotificationResponse();
      const { kind, target } = request.content.data ?? {};
      if (kind === 'cbr') router.push('/settings/key-rate');
      else if (kind === 'tax' && typeof target === 'string')
        router.push(('/tax-breakdown?year=' + encodeURIComponent(target)) as never);
      else if (typeof target === 'string' && data?.assets.some(a => a.id === target && a.status === 'active'))
        router.push({ pathname: '/asset/[id]', params: { id: target } });
    };
    async function sync() {
      if (disposed) return;
      const n = api();
      if (prefs.enabled && !subscription) {
        n.setNotificationHandler({ handleNotification: async () => ({
          shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false,
        }) });
        subscription = n.addNotificationResponseReceivedListener(handle);
        handle(n.getLastNotificationResponse());
      }
      const granted = prefs.enabled && await allowed();
      const pending = await n.getAllScheduledNotificationsAsync();
      if (disposed) return;
      const diff = changes(pending.map(r => r.identifier), data ? plan(data, prefs, granted, new Date()) : []);
      for (const id of diff.remove) {
        if (disposed) return;
        await n.cancelScheduledNotificationAsync(id);
      }
      for (const r of diff.add) {
        if (disposed) return;
        if (r.at <= Date.now()) continue;
        await n.scheduleNotificationAsync({
          identifier: r.identifier,
          content: { title: r.title, body: r.body, data: r.data, sound: 'default' },
          trigger: { type: n.SchedulableTriggerInputTypes.DATE, date: new Date(r.at), channelId },
        });
      }
      if (!disposed) publish({ blocked: prefs.enabled && !granted, error: false });
    }
    function refresh() {
      if (idle !== undefined) cancelIdleCallback(idle);
      idle = requestIdleCallback(() => {
        idle = undefined;
        queue = queue.then(sync).catch(() => { if (!disposed) publish({ error: true }); });
      }, { timeout: 1500 });
    }
    if (prefs.enabled) refresh();
    else queue = queue.then(sync).catch(() => { if (!disposed) publish({ error: true }); });
    const app = AppState.addEventListener('change', s => { if (s === 'active' && prefs.enabled) refresh(); });
    return () => {
      disposed = true;
      if (idle !== undefined) cancelIdleCallback(idle);
      subscription?.remove();
      app.remove();
    };
  }, [data, loading, prefs, ready]);
  return null;
}
