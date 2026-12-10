import { afterEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));

const response = (payload: unknown, ok = true, status = ok ? 200 : 404) => ({ ok, status, json: async () => payload });
afterEach(() => authenticatedFetch.mockReset());

describe('internalSessionChatApi room read (T-2166)', () => {
  it('reports a readable room as true and a refusal or empty body as false', async () => {
    const { hasInternalRoom } = await import('./internalSessionChatApi');
    authenticatedFetch
      .mockResolvedValueOnce(response({ members: [] }))
      .mockResolvedValueOnce(response({}, false, 404))
      .mockResolvedValueOnce(response(null));
    await expect(hasInternalRoom('s/1')).resolves.toBe(true);
    expect(authenticatedFetch.mock.calls[0][0]).toBe('/api/sessions/s%2F1/internal-room');
    await expect(hasInternalRoom('s1')).resolves.toBe(false);
    await expect(hasInternalRoom('s1')).resolves.toBe(false);
  });
});

describe('internalSessionChatApi deep-link reads (ADR-238 §6)', () => {
  it('pages team messages with beforeSequence and limit', async () => {
    authenticatedFetch.mockResolvedValue(response([]));
    const { getInternalMessages } = await import('./internalSessionChatApi');
    await getInternalMessages('s1', undefined, { beforeSequence: 51, limit: 100 });
    expect(authenticatedFetch.mock.calls[0][0]).toBe('/api/sessions/s1/internal-messages?beforeSequence=51&limit=100');
  });

  it('reads one message by id and maps a miss to null', async () => {
    const { getInternalMessage } = await import('./internalSessionChatApi');
    const message = { id: 'm-1', sequence: 4, body: 'x', authorUserId: 1, createdAt: '2026-12-01T00:00:00Z' };
    authenticatedFetch.mockResolvedValueOnce(response(message)).mockResolvedValueOnce(response({ error: 'Not found' }, false));
    await expect(getInternalMessage('s1', 'm-1')).resolves.toEqual(message);
    expect(authenticatedFetch.mock.calls[0][0]).toBe('/api/sessions/s1/internal-messages/m-1');
    await expect(getInternalMessage('s1', 'm-2')).resolves.toBeNull();
  });
});
