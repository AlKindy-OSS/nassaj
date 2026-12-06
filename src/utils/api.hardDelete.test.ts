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

  it('starts a retention run with count, age and phrase in the body', async () => {
    await api.startRetentionRun(5, 30, 'delete 5 conversations older than 30 days');
    const { url, init } = lastCall();
    expect(url).toBe('/api/providers/sessions/retention-run');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      count: 5, olderThanDays: 30, confirm: 'delete 5 conversations older than 30 days',
    });
  });
});
