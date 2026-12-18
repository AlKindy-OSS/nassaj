import { useCallback, useEffect, useRef, useState } from 'react';

import { getPushIdentity, matchesPushBinding, recoverPushTransition, setPushBinding } from '../utils/pushIdentity';
import { authenticatedFetch } from '../utils/api';

export type PushError = 'statusFailed' | 'updateFailed' | 'cleanupFailed';
type AccountId = number | string;
type PushAction = 'status' | 'subscribe' | 'unsubscribe';
type PushState = {
  permission: NotificationPermission | 'unsupported';
  isSubscribed: boolean;
  isLoading: boolean;
  error: PushError | null;
};

function currentPermission(): PushState['permission'] {
  if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
    return 'unsupported';
  }
  return Notification.permission;
}

function applicationKey(key: string): ArrayBuffer {
  const padded = key.padEnd(Math.ceil(key.length / 4) * 4, '=');
  const data = window.atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(data, (char) => char.charCodeAt(0)).buffer;
}

async function registerDevice(manager: PushManager) {
  const response = await authenticatedFetch('/api/settings/push/vapid-public-key');
  if (!response.ok) throw new Error('Push key unavailable');
  const { publicKey } = await response.json();
  if (!publicKey || typeof publicKey !== 'string') throw new Error('Missing push key');
  return manager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationKey(publicKey) });
}

async function syncDevice(action: PushAction, device: PushSubscription, expectedAccountId?: AccountId) {
  const response = await authenticatedFetch('/api/settings/push/' + action, {
    method: 'POST',
    body: JSON.stringify({
      endpoint: device.endpoint,
      keys: device.toJSON().keys,
      expectedAccountId: expectedAccountId == null ? undefined : Number(expectedAccountId),
    }),
  });
  if (!response.ok) throw new Error('Push request rejected');
  const { success, subscribed, webPush, binding, accountId } = await response.json();
  if (success !== true || typeof subscribed !== 'boolean' || typeof webPush !== 'boolean') {
    throw new Error('Invalid push response');
  }
  if (expectedAccountId != null && accountId !== Number(expectedAccountId)) {
    throw new Error('Push account changed');
  }
  const active = subscribed && webPush;
  if ((action === 'subscribe' && !active) || (action === 'unsubscribe' && subscribed)) {
    throw new Error('Push change not confirmed');
  }
  if (subscribed && (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding))) {
    throw new Error('Unverified push subscription');
  }
  return { active, binding: subscribed ? binding as string : null };
}

async function readManager(): Promise<PushManager> {
  let timer: number | undefined;
  try {
    const registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Service worker unavailable')), 10000);
      }),
    ]);
    return registration.pushManager;
  } finally {
    window.clearTimeout(timer);
  }
}

async function selectDevice(manager: PushManager, action: PushAction, isCurrent: () => Promise<boolean>, accountId?: AccountId) {
  const existing = await manager.getSubscription();
  if (action !== 'subscribe') return existing;
  if (existing) {
    const status = await syncDevice('status', existing, accountId);
    if (!await isCurrent()) return null;
    if (status.binding) return existing;
    // An orphaned endpoint may still belong to a different account after offline logout.
    // Rotate it only after the user explicitly opts in and the server confirms non-ownership.
    if (!await existing.unsubscribe()) throw new Error('Old device could not be detached');
  }
  if (!await isCurrent()) return null;
  return registerDevice(manager);
}

/** Confirm account ownership again before allowing a notification to open a conversation. */
export async function canOpenPush(binding: unknown, generation: unknown, accountId: AccountId): Promise<boolean> {
  try {
    if (!await matchesPushBinding(binding, generation)) return false;
    const device = await (await readManager()).getSubscription();
    if (!device) return false;
    const status = await syncDevice('status', device, accountId);
    return status.active && status.binding === binding && await matchesPushBinding(binding, generation);
  } catch {
    return false;
  }
}

// The worker sends no payload or identity. Reply on its private channel only
// after the server and this tab still agree on the signed-in account.
function listenForPushProof(accountId: AccountId) {
  const worker = navigator.serviceWorker;
  if (!worker?.addEventListener) return;
  let active = true;
  const verify = async (event: MessageEvent) => {
    const port = event.ports?.[0];
    if (!port || event.data?.type !== 'notification:verify'
        || !worker.controller || event.source !== worker.controller) return;
    try {
      const { binding, generation, suspended } = await getPushIdentity();
      const verified = active && !suspended && binding && await canOpenPush(binding, generation, accountId);
      port.postMessage(verified && active && event.source === worker.controller ? { binding, generation } : null);
    } finally {
      port.close();
    }
  };
  worker.addEventListener('message', verify);
  return () => {
    active = false;
    worker.removeEventListener('message', verify);
  };
}

async function runPush(action: PushAction, isCurrent: () => boolean, accountId?: AccountId, atBoot = false): Promise<PushState> {
  let permission = currentPermission();
  const idle = { isLoading: false, isSubscribed: false, error: null };
  let error: PushError = action === 'status' ? 'statusFailed' : 'updateFailed';
  try {
    if (permission === 'unsupported') return { ...idle, permission };
    if (action === 'subscribe') permission = await Notification.requestPermission();
    if (permission !== 'granted') return { ...idle, permission };
    let identity = await getPushIdentity();
    if (atBoot && accountId && identity.suspended && isCurrent()
        && await recoverPushTransition(identity.generation)) identity = await getPushIdentity();
    if (identity.suspended || !isCurrent()) return { ...idle, permission, error };
    const unchanged = async () => {
      const now = await getPushIdentity();
      return isCurrent() && !now.suspended && now.generation === identity.generation;
    };
    const manager = await readManager();
    if (!manager) return { ...idle, permission: 'unsupported' };
    const device = await selectDevice(manager, action, unchanged, accountId);
    if (!device || !await unchanged()) return { ...idle, permission };
    const { active: isSubscribed, binding } = await syncDevice(action, device, accountId);
    if (!isCurrent() || !await setPushBinding(identity.generation, isSubscribed ? binding : null)) {
      return { ...idle, permission, error };
    }
    if (action === 'unsubscribe' && isCurrent()) {
      error = 'cleanupFailed';
      if (!await device.unsubscribe()) return { ...idle, permission, error };
    }
    return { ...idle, permission, isSubscribed };
  } catch {
    return { ...idle, permission, error };
  }
}

/** Only show an active device when its browser permission and server registration agree. */
export function useWebPush(enabled = true, accountId?: AccountId, atBoot = false) {
  const [state, setState] = useState<PushState>(() => ({
    permission: currentPermission(), isSubscribed: false, isLoading: true, error: null,
  }));
  useEffect(() => {
    if (atBoot && enabled && accountId) return listenForPushProof(accountId);
  }, [atBoot, enabled, accountId]);
  const generation = useRef(0);
  const run = useCallback(async (action: PushAction) => {
    const current = ++generation.current;
    setState({ permission: currentPermission(), isLoading: true, isSubscribed: false, error: null });
    const next = await runPush(action, () => current === generation.current, accountId, atBoot && action === 'status');
    if (current === generation.current) setState(next);
  }, [accountId, atBoot]);
  const invalidate = useCallback(() => { generation.current++; }, []);
  useEffect(() => {
    if (enabled) void run('status');
    return invalidate;
  }, [run, enabled, accountId, invalidate]);

  return {
    ...state,
    refresh: () => run('status'),
    subscribe: () => run('subscribe'),
    unsubscribe: () => run('unsubscribe'),
  };
}
