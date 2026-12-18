// B-1880 / ADR-241 D10: the typed phrase of a hard delete travels in the JSON
// body, never in the URL; archive sends no phrase.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from './api.js';

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

function lastCall(): { url: string; init: RequestInit } {
  const [url, init] = fetchSpy.mock.lastCall as [string, RequestInit];
  return { url, init };
}

const PHRASE = 'تقرير الأسبوع';

describe('hard delete requests', () => {
  it('session hard delete: force in the query, phrase in the body', async () => {
    await api.deleteSession('s-1', true, PHRASE);
    const { url, init } = lastCall();
    expect(url).toBe('/api/providers/sessions/s-1?force=true');
    expect(url).not.toContain(encodeURIComponent(PHRASE));
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(String(init.body))).toEqual({ confirm: PHRASE });
  });

  it('session archive sends no phrase and no body', async () => {
    await api.deleteSession('s-1', false);
    const { url, init } = lastCall();
    expect(url).toBe('/api/providers/sessions/s-1');
    expect(init.body).toBeUndefined();
  });

  it('project hard delete: phrase in the body', async () => {
    await api.deleteProject('p-1', true, 'alpha');
    const { url, init } = lastCall();
    expect(url).toBe('/api/projects/p-1?force=true');
    expect(JSON.parse(String(init.body))).toEqual({ confirm: 'alpha' });
  });

  it('project archive sends no body', async () => {
    await api.deleteProject('p-1', false);
    expect(lastCall().init.body).toBeUndefined();
  });

  it('bulk sessions carries the count phrase', async () => {
    await api.bulkSessions(['a', 'b'], 'delete_permanently', 'delete 2 conversations');
    const { url, init } = lastCall();
    expect(url).toBe('/api/providers/sessions/bulk');
    expect(JSON.parse(String(init.body))).toEqual({
      ids: ['a', 'b'], action: 'delete_permanently', confirm: 'delete 2 conversations',
    });
  });

  it('bulk sessions without a phrase keeps the old body', async () => {
    await api.bulkSessions(['a'], 'archive');
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ ids: ['a'], action: 'archive' });
  });

  it('bulk projects carries one phrase per project', async () => {
    await api.bulkProjects(['p1', 'p2'], 'delete_permanently', { p1: 'alpha', p2: 'beta' });
    expect(JSON.parse(String(lastCall().init.body))).toEqual({
      ids: ['p1', 'p2'], action: 'delete_permanently', confirms: { p1: 'alpha', p2: 'beta' },
    });
  });

  it('reads the previews with GET', async () => {
    await api.getSessionDeletePreview('s/1');
    expect(lastCall().url).toBe('/api/providers/sessions/s%2F1/delete-preview');
    await api.getProjectDeletePreview('p-1');
    expect(lastCall().url).toBe('/api/projects/p-1/delete-preview');
  });

  it('ADR-259 D9: the client retention-run token API is gone', () => {
    expect((api as Record<string, unknown>).startRetentionRun).toBeUndefined();
  });
});

describe('ADR-259 retention sweep requests', () => {
  it('reads the sweep status with GET', async () => {
    await api.retentionSweep();
    const { url, init } = lastCall();
    expect(url).toBe('/api/system/retention-sweep');
    expect(init.method ?? 'GET').toBe('GET');
  });

  it('confirms with count, age, cutoff and phrase in the body', async () => {
    const body = {
      count: 12, olderThanDays: 365, cutoff: '2025-12-17T00:00:00.000Z',
      confirm: 'delete 12 conversations older than 365 days',
    };
    await api.confirmRetentionSweep(body);
    const { url, init } = lastCall();
    expect(url).toBe('/api/system/retention-sweep/confirm');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  it('disarms with POST', async () => {
    await api.disarmRetentionSweep();
    const { url, init } = lastCall();
    expect(url).toBe('/api/system/retention-sweep/disarm');
    expect(init.method).toBe('POST');
  });
});

describe('ADR-259 D8 star and member removal requests', () => {
  it('unstar without acknowledgement keeps the old body', async () => {
    await api.starSession('s-1', 'p-1', false);
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ sessionId: 's-1', projectName: 'p-1', starred: false });
  });

  it('unstar with acknowledgement sends acknowledgeExpiry', async () => {
    await api.starSession('s-1', 'p-1', false, { acknowledgeExpiry: true });
    expect(JSON.parse(String(lastCall().init.body))).toEqual({
      sessionId: 's-1', projectName: 'p-1', starred: false, acknowledgeExpiry: true,
    });
  });

  it('reads the member removal preview', async () => {
    await api.auth.userRemovalPreview(7);
    expect(lastCall().url).toBe('/api/auth/users/7/removal-preview');
  });

  it('member delete sends acknowledgeStarExpiry only when asked', async () => {
    await api.auth.deleteUser(7);
    expect(lastCall().init.method).toBe('DELETE');
    expect(lastCall().init.body).toBeUndefined();
    await api.auth.deleteUser(7, { acknowledgeStarExpiry: true });
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ acknowledgeStarExpiry: true });
  });
});
