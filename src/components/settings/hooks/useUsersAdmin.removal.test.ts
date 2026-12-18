// @vitest-environment jsdom
/** ADR-259 D8 (F6): the removal preview count and the acknowledged member delete. */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  listUsers: vi.fn(),
  listInvites: vi.fn(),
  deleteUser: vi.fn(),
  userRemovalPreview: vi.fn(),
}));
vi.mock('../../../utils/api', () => ({ api: { auth } }));

import { useUsersAdmin } from './useUsersAdmin';

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.listUsers.mockResolvedValue(json({ users: [] }));
  auth.listInvites.mockResolvedValue(json({ invites: [] }));
});

describe('removalPreview', () => {
  it.each([
    [{ keptOnlyByStar: 2 }, 2],
    [{ success: true, data: { keptOnlyByStar: 4 } }, 4],
    [{ keptOnlyByStar: 0 }, 0],
  ])('reads %j as %i', async (body, expected) => {
    auth.userRemovalPreview.mockResolvedValue(json(body));
    const { result } = renderHook(() => useUsersAdmin(false));
    await expect(result.current.removalPreview(7)).resolves.toBe(expected);
    expect(auth.userRemovalPreview).toHaveBeenCalledWith(7);
  });

  it.each([
    ['a refusal', json({ error: 'nope' }, 403)],
    ['a malformed count', json({ keptOnlyByStar: -1 })],
    ['a missing count', json({})],
  ])('is null for %s', async (_label, response) => {
    auth.userRemovalPreview.mockResolvedValue(response);
    const { result } = renderHook(() => useUsersAdmin(false));
    await expect(result.current.removalPreview(7)).resolves.toBeNull();
  });

  it('is null when the network fails', async () => {
    auth.userRemovalPreview.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useUsersAdmin(false));
    await expect(result.current.removalPreview(7)).resolves.toBeNull();
  });
});

describe('deleteUser', () => {
  it('passes the acknowledgement through', async () => {
    auth.deleteUser.mockResolvedValue(json({ success: true }));
    const { result } = renderHook(() => useUsersAdmin(false));
    await act(async () => {
      await expect(result.current.deleteUser(7, { acknowledgeStarExpiry: true })).resolves.toEqual({ success: true });
    });
    expect(auth.deleteUser).toHaveBeenCalledWith(7, { acknowledgeStarExpiry: true });
  });

  it.each([
    { error: 'stars would expire', code: 'MEMBER_STARS_WOULD_EXPIRE' },
    { success: false, error: { code: 'MEMBER_STARS_WOULD_EXPIRE', message: 'stars would expire' } },
  ])('returns the refusal code of a 409 %j', async (body) => {
    auth.deleteUser.mockResolvedValue(json(body, 409));
    const { result } = renderHook(() => useUsersAdmin(false));
    const outcome = await result.current.deleteUser(7, { acknowledgeStarExpiry: false });
    expect(outcome).toMatchObject({ success: false, code: 'MEMBER_STARS_WOULD_EXPIRE' });
  });
});
