/**
 * ADR-244 (T-2162): the file panel's read-only unlock of a protected root.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  lock: vi.fn(),
  startSso: vi.fn(),
  collectPasskey: vi.fn(),
}));

vi.mock('../utils/protectedRootUnlock', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/protectedRootUnlock')>(),
  requestProtectedRootUnlock: mocks.request,
  lockProtectedRoot: mocks.lock,
  startProtectedRootOidcStepUp: mocks.startSso,
}));
vi.mock('../../settings/view/tabs/connectorStepUpClient', async importOriginal => ({
  ...await importOriginal<typeof import('../../settings/view/tabs/connectorStepUpClient')>(),
  collectPasskeyStepUp: mocks.collectPasskey,
}));

import { handOffProtectedRootStepUpReturn } from '../utils/protectedRootUnlock';
import { useProtectedRootUnlock } from './useProtectedRootUnlock';

const NOW = Date.parse('2026-12-09T10:00:00.000Z');
const EXPIRES = NOW + 10 * 60_000;

function setup(projectId: string | null = 'p1') {
  const onChange = vi.fn();
  const hook = renderHook(({ id }) => useProtectedRootUnlock(id, onChange), { initialProps: { id: projectId } });
  return { ...hook, onChange };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  Object.values(mocks).forEach(mock => mock.mockReset());
});
afterEach(() => { vi.useRealTimers(); });

describe('useProtectedRootUnlock', () => {
  it('opens the step-up prompt with the offered methods, then unlocks with the password', async () => {
    mocks.request
      .mockResolvedValueOnce({ ok: false, code: 'step_up_required', methods: ['password', 'passkey'] })
      .mockResolvedValueOnce({ ok: true, expiresAt: EXPIRES });
    const { result, onChange } = setup();

    await act(async () => { await result.current.start(); });
    expect(result.current.prompt).toEqual({ methods: ['password', 'passkey'], initialErrorCode: null });
    expect(mocks.request).toHaveBeenLastCalledWith('p1');

    let outcome;
    await act(async () => { outcome = await result.current.adapter!.submitPassword('pw'); });
    expect(outcome).toEqual({ ok: true });
    expect(mocks.request).toHaveBeenLastCalledWith('p1', { method: 'password', password: 'pw' });
    expect(result.current.prompt).toBeNull();
    expect(result.current.unlockedUntil).toBe(EXPIRES);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('asks for SSO when the server says sso_step_up_required without methods', async () => {
    mocks.request.mockResolvedValueOnce({ ok: false, code: 'sso_step_up_required' });
    const { result } = setup();
    await act(async () => { await result.current.start(); });
    expect(result.current.prompt?.methods).toEqual(['oidc_grant']);
  });

  it('shows any other refusal as an error, not a prompt', async () => {
    mocks.request.mockResolvedValueOnce({ ok: false, code: 'protected_root_admin_only' });
    const { result } = setup();
    await act(async () => { await result.current.start(); });
    expect(result.current.prompt).toBeNull();
    expect(result.current.error).toEqual({ code: 'protected_root_admin_only' });
  });

  it('presents a passkey answer for the protected_root_browse audience', async () => {
    mocks.request
      .mockResolvedValueOnce({ ok: false, code: 'step_up_required', methods: ['passkey'] })
      .mockResolvedValueOnce({ ok: false, code: 'step_up_failed' });
    mocks.collectPasskey.mockResolvedValue({ ok: true, evidence: { method: 'passkey', response: { id: 'x' } } });
    const { result } = setup();
    await act(async () => { await result.current.start(); });

    let outcome;
    await act(async () => { outcome = await result.current.adapter!.submitPasskey(); });
    expect(mocks.collectPasskey).toHaveBeenCalledWith('protected_root_browse');
    expect(mocks.request).toHaveBeenLastCalledWith('p1', { method: 'passkey', response: { id: 'x' } });
    expect(outcome).toEqual({ ok: false, code: 'passkey_failed' });
  });

  it('relocks at the expiry time without renewing', async () => {
    mocks.request
      .mockResolvedValueOnce({ ok: false, code: 'step_up_required', methods: ['password'] })
      .mockResolvedValueOnce({ ok: true, expiresAt: EXPIRES });
    const { result, onChange } = setup();
    await act(async () => { await result.current.start(); });
    await act(async () => { await result.current.adapter!.submitPassword('pw'); });

    await act(async () => { vi.advanceTimersByTime(10 * 60_000 - 1); });
    expect(result.current.unlockedUntil).toBe(EXPIRES);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(result.current.unlockedUntil).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(mocks.request).toHaveBeenCalledTimes(2);
  });

  it('locks now with DELETE and refreshes', async () => {
    mocks.request
      .mockResolvedValueOnce({ ok: false, code: 'step_up_required', methods: ['password'] })
      .mockResolvedValueOnce({ ok: true, expiresAt: EXPIRES });
    mocks.lock.mockResolvedValue(true);
    const { result, onChange } = setup();
    await act(async () => { await result.current.start(); });
    await act(async () => { await result.current.adapter!.submitPassword('pw'); });

    await act(async () => { await result.current.lock(); });
    expect(mocks.lock).toHaveBeenCalledWith('p1');
    expect(result.current.unlockedUntil).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('keeps the unlocked state and reports an error when the lock request fails', async () => {
    mocks.request
      .mockResolvedValueOnce({ ok: false, code: 'step_up_required', methods: ['password'] })
      .mockResolvedValueOnce({ ok: true, expiresAt: EXPIRES });
    mocks.lock.mockResolvedValue(false);
    const { result } = setup();
    await act(async () => { await result.current.start(); });
    await act(async () => { await result.current.adapter!.submitPassword('pw'); });
    await act(async () => { await result.current.lock(); });
    expect(result.current.unlockedUntil).toBe(EXPIRES);
    expect(result.current.error).toEqual({ code: 'protected_root_lock_failed' });
  });

  it('forgets the unlock when the server refuses the root again (markLocked)', async () => {
    mocks.request
      .mockResolvedValueOnce({ ok: false, code: 'step_up_required', methods: ['password'] })
      .mockResolvedValueOnce({ ok: true, expiresAt: EXPIRES });
    const { result } = setup();
    await act(async () => { await result.current.start(); });
    await act(async () => { await result.current.adapter!.submitPassword('pw'); });
    act(() => { result.current.markLocked(); });
    expect(result.current.unlockedUntil).toBeNull();
  });

  it('completes an SSO round trip for this project with the handed-over grant', async () => {
    handOffProtectedRootStepUpReturn({ projectId: 'p1', grant: 'one-time' });
    mocks.request.mockResolvedValueOnce({ ok: true, expiresAt: EXPIRES });
    const { result, onChange } = setup();
    await waitFor(() => expect(result.current.unlockedUntil).toBe(EXPIRES));
    expect(mocks.request).toHaveBeenCalledWith('p1', { method: 'oidc_grant', grant: 'one-time' });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('reopens the prompt with the refusal of a SSO return', async () => {
    handOffProtectedRootStepUpReturn({ projectId: 'p1', errorCode: 'oidc_step_up_identity_mismatch' });
    const { result } = setup();
    await waitFor(() => expect(result.current.prompt).toEqual({
      methods: ['oidc_grant'], initialErrorCode: 'oidc_step_up_identity_mismatch',
    }));
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('resets when the project changes', async () => {
    mocks.request.mockResolvedValueOnce({ ok: false, code: 'protected_root_admin_only' });
    const { result, rerender } = setup();
    await act(async () => { await result.current.start(); });
    rerender({ id: 'p2' });
    expect(result.current.error).toBeNull();
    expect(result.current.unlockedUntil).toBeNull();
  });
});
