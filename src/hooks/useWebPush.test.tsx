import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canOpenPush, useWebPush } from './useWebPush';

const request = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ authenticatedFetch: request }));

const identity = vi.hoisted(() => ({ getPushIdentity: vi.fn(), setPushBinding: vi.fn(), matchesPushBinding: vi.fn(), recoverPushTransition: vi.fn() }));
vi.mock('../utils/pushIdentity', () => identity);
const binding = 'a'.repeat(64);
const endpoint = 'https://push.invalid/device';
const device = { endpoint, toJSON: () => ({ endpoint, keys: { auth: 'example', p256dh: 'key' } }), unsubscribe: vi.fn() };
const manager = { getSubscription: vi.fn(), subscribe: vi.fn() };
const permission = vi.fn();
const status = (subscribed: boolean, webPush = subscribed) => Response.json({ success: true, subscribed, webPush, accountId: 7, binding: subscribed ? binding : undefined });
const refused = () => Response.json({ error: 'refused' }, { status: 403 });
const key = () => Response.json({ publicKey: 'AQID' });

beforeEach(() => {
  vi.resetAllMocks();
  identity.getPushIdentity.mockResolvedValue({ binding: null, generation: 5, suspended: false });
  identity.setPushBinding.mockResolvedValue(true);
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: permission.mockResolvedValue('granted') });
  vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ pushManager: manager }) } });
  manager.getSubscription.mockResolvedValue(null);
  manager.subscribe.mockResolvedValue(device);
  device.unsubscribe.mockResolvedValue(true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function ready() {
  const hook = renderHook(() => useWebPush());
  await act(async () => {});
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  return hook.result;
}

describe('web push on this device', () => {
  it.each([[false, true], [true, false], [true, true]])('checks remote enrollment %s and account %s', async (registered, account) => {
    manager.getSubscription.mockResolvedValue(device);
    request.mockResolvedValueOnce(status(registered, account));
    const result = await ready();
    expect(result.current.isSubscribed).toBe(registered && account);
    expect(request).toHaveBeenCalledWith('/api/settings/push/status', {
      method: 'POST', body: JSON.stringify(device.toJSON()),
    });
  });

  it('offers a recheck after status failure without creating a subscription', async () => {
    manager.getSubscription.mockResolvedValue(device);
    request.mockResolvedValueOnce(refused()).mockResolvedValueOnce(status(true));
    const result = await ready();
    expect(result.current.isSubscribed).toBe(false);
    expect(result.current.error).toBe('statusFailed');
    await act(() => result.current.refresh());
    expect(result.current.isSubscribed).toBe(true);
    expect(result.current.error).toBeNull();
    expect(manager.subscribe).not.toHaveBeenCalled();
  });

  it.each([refused, () => status(false), () => Response.json({})])('never reports activation after rejected or invalid enrollment', async (reply) => {
    request.mockResolvedValueOnce(key()).mockResolvedValueOnce(reply());
    const result = await ready();
    await act(() => result.current.subscribe());
    expect(result.current.isSubscribed).toBe(false);
    expect(result.current.error).toBe('updateFailed');
  });

  it('requires a successful VAPID lookup before subscribing', async () => {
    request.mockResolvedValueOnce(refused());
    const result = await ready();
    await act(() => result.current.subscribe());
    expect(manager.subscribe).not.toHaveBeenCalled();
    expect(result.current.error).toBe('updateFailed');
  });

  it('does not enable after browser denial', async () => {
    permission.mockResolvedValue('denied');
    const result = await ready();
    await act(() => result.current.subscribe());
    expect(result.current.permission).toBe('denied');
    expect(result.current.isSubscribed).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('shows enrollment only after the server confirms it', async () => {
    request.mockResolvedValueOnce(key()).mockResolvedValueOnce(status(true));
    const result = await ready();
    await act(() => result.current.subscribe());
    expect(result.current.isSubscribed).toBe(true);
  });

  it('keeps the browser subscription when the server refuses removal', async () => {
    manager.getSubscription.mockResolvedValue(device);
    request.mockResolvedValueOnce(status(true)).mockResolvedValueOnce(refused());
    const result = await ready();
    await act(() => result.current.unsubscribe());
    expect(device.unsubscribe).not.toHaveBeenCalled();
    expect(result.current.error).toBe('updateFailed');
  });

  it('can disable one device while another remains active', async () => {
    manager.getSubscription.mockResolvedValue(device);
    request.mockResolvedValueOnce(status(true)).mockResolvedValueOnce(status(false, true));
    const result = await ready();
    await act(() => result.current.unsubscribe());
    expect(device.unsubscribe).toHaveBeenCalledTimes(1);
    expect(result.current.isSubscribed).toBe(false);
    expect(result.current.error).toBeNull();
  });
});

it('ignores the earlier account’s late active status after switching accounts', async () => {
  let finish!: (response: Response) => void;
  manager.getSubscription.mockResolvedValue(device);
  request.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(status(false, true));
  const hook = renderHook((id) => useWebPush(true, id), { initialProps: 1 });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  hook.rerender(2);
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  await act(async () => finish(status(true)));
  expect(hook.result.current.isSubscribed).toBe(false);
});

it('does not register a pending browser subscription under the next account', async () => {
  let finish!: (subscription: typeof device) => void;
  request.mockResolvedValueOnce(key()).mockResolvedValueOnce(status(true));
  manager.subscribe.mockReturnValueOnce(new Promise<typeof device>((resolve) => { finish = resolve; }));
  const hook = renderHook((id) => useWebPush(true, id), { initialProps: 1 });
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  act(() => { void hook.result.current.subscribe(); });
  await waitFor(() => expect(manager.subscribe).toHaveBeenCalled());
  hook.rerender(2);
  await act(async () => finish(device));
  expect(request).toHaveBeenCalledTimes(1);
});

it('only binds an existing subscription after verifying the device and account', async () => {
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true));
  await ready();
  expect(identity.setPushBinding).toHaveBeenCalledWith(5, binding);
  expect(manager.subscribe).not.toHaveBeenCalled();
});

it('does not transfer an old browser endpoint on login but rotates it on explicit enrollment', async () => {
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(false)).mockResolvedValueOnce(status(false))
    .mockResolvedValueOnce(key()).mockResolvedValueOnce(status(true));
  const result = await ready();
  expect(device.unsubscribe).not.toHaveBeenCalled();
  await act(() => result.current.subscribe());
  expect(device.unsubscribe).toHaveBeenCalledOnce();
  expect(result.current.isSubscribed).toBe(true);
});

it('rejects a late reply after the shared identity generation changes', async () => {
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true));
  identity.setPushBinding.mockResolvedValueOnce(false);
  const result = await ready();
  expect(result.current.isSubscribed).toBe(false);
});

it('never registers while identity is suspended', async () => {
  identity.getPushIdentity.mockResolvedValue({ generation: 6, suspended: true });
  const result = await ready();
  await act(() => result.current.subscribe());
  expect(request).not.toHaveBeenCalled();
});

it('rejects a click when identity changes between receipt and navigation', async () => {
  identity.matchesPushBinding.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true));
  expect(await canOpenPush(binding, 6, 7)).toBe(false);
  expect(identity.matchesPushBinding).toHaveBeenLastCalledWith(binding, 6);
});

it('allows navigation only while a verified subscription matches the signed in account', async () => {
  identity.matchesPushBinding.mockResolvedValue(true);
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true));
  expect(await canOpenPush(binding, 6, 7)).toBe(true);
});

it('does not allow a stale tab to navigate with another account’s binding', async () => {
  identity.matchesPushBinding.mockResolvedValue(true);
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true));
  expect(await canOpenPush(binding, 6, 8)).toBe(false);
});

it('clears an abandoned suspension on authenticated boot before checking current ownership', async () => {
  identity.getPushIdentity.mockResolvedValueOnce({ generation: 4, suspended: true });
  identity.recoverPushTransition.mockResolvedValueOnce(true);
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true));
  const hook = renderHook(() => useWebPush(true, 7, true));
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  expect(identity.recoverPushTransition).toHaveBeenCalledWith(4);
  expect(identity.setPushBinding).toHaveBeenCalledWith(5, binding);
});

it('does not rebind after a stale tab authenticates under a different account', async () => {
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true));
  const hook = renderHook(() => useWebPush(true, 8, true));
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ ...device.toJSON(), expectedAccountId: 8 });
  expect(identity.setPushBinding).not.toHaveBeenCalled();
  expect(hook.result.current.error).toBe('statusFailed');
});

it('fails closed while another tab still owns a transition', async () => {
  identity.getPushIdentity.mockResolvedValue({ generation: 6, suspended: true });
  identity.recoverPushTransition.mockResolvedValueOnce(false);
  const hook = renderHook(() => useWebPush(true, 7, true));
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  expect(request).not.toHaveBeenCalled();
  expect(identity.setPushBinding).not.toHaveBeenCalled();
});

it('answers only the controlling worker with a live, confirmed owner, never credentials', async () => {
  const serviceWorker = Object.assign(new EventTarget(), { controller: {}, ready: Promise.resolve({ pushManager: manager }) });
  vi.stubGlobal('navigator', { serviceWorker });
  identity.getPushIdentity.mockResolvedValue({ binding, generation: 6, suspended: false });
  identity.matchesPushBinding.mockResolvedValue(true);
  manager.getSubscription.mockResolvedValue(device);
  request.mockResolvedValueOnce(status(true)).mockResolvedValueOnce(status(true)).mockResolvedValueOnce(refused());
  const hook = renderHook(() => useWebPush(true, 7, true));
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  const send = (source: object) => {
    const port = { postMessage: vi.fn(), close: vi.fn() };
    serviceWorker.dispatchEvent(Object.assign(new Event('message'), {
      source, data: { type: 'notification:verify' }, ports: [port],
    }));
    return port;
  };
  const unknown = send({});
  const first = send(serviceWorker.controller);
  await waitFor(() => expect(first.postMessage).toHaveBeenCalledWith({ binding, generation: 6 }));
  expect(unknown.postMessage).not.toHaveBeenCalled();
  const second = send(serviceWorker.controller);
  await waitFor(() => expect(second.postMessage).toHaveBeenCalledWith(null));
  expect(request).toHaveBeenCalledTimes(3);
});
