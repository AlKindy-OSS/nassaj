import { describe, expect, it, vi } from 'vitest';

// A non-UTC zone, so a legacy SQLite time read as local would be 3 h off.
vi.hoisted(() => { process.env.TZ = 'Asia/Riyadh'; });

import { createHistoryReveal } from './historyReveal';

const at = (iso: string) => ({ timestamp: iso }) as never;

function setup(view: { chatMessages: unknown[]; visibleMessageCount: number; hasMoreMessages: boolean }) {
  const viewRef = { current: { ...view, loadOlderMessages: vi.fn(async () => false) } } as never as { current: any };
  const showMore = vi.fn((count: number) => { viewRef.current = { ...viewRef.current, visibleMessageCount: viewRef.current.visibleMessageCount + count }; });
  const reveal = createHistoryReveal({
    view: viewRef, epochRef: { current: 0 }, loadingMoreRef: { current: false },
    scrollContainerRef: { current: document.createElement('div') }, showMore, pageSize: 20,
  });
  return { reveal, viewRef, showMore };
}

describe('createHistoryReveal (ADR-238 §6 M5)', () => {
  it('reads the first visible timestamp of the window, not of the whole list', () => {
    const { reveal } = setup({ chatMessages: [at('2026-12-01T00:00:00Z'), at('2026-12-02T00:00:00Z')], visibleMessageCount: 1, hasMoreMessages: false });
    expect(reveal.firstVisibleMs()).toBe(Date.parse('2026-12-02T00:00:00Z'));
    expect(reveal.olderHidden()).toBe(true);
  });

  it('reads a legacy SQLite timestamp as UTC, through the shared server-time parser', () => {
    const { reveal } = setup({ chatMessages: [at('2026-12-02 09:30:00')], visibleMessageCount: 10, hasMoreMessages: false });
    expect(reveal.firstVisibleMs()).toBe(Date.UTC(2026, 11, 2, 9, 30, 0));
  });

  it('widens the window by one page when older messages are loaded but hidden', async () => {
    const { reveal, showMore } = setup({ chatMessages: [at('2026-12-01T00:00:00Z'), at('2026-12-02T00:00:00Z')], visibleMessageCount: 1, hasMoreMessages: false });
    await expect(reveal.revealOlder()).resolves.toBe('revealed');
    expect(showMore).toHaveBeenCalledWith(20);
  });

  it('loads one server page when everything loaded is visible', async () => {
    const { reveal, viewRef } = setup({ chatMessages: [at('2026-12-02T00:00:00Z')], visibleMessageCount: 100, hasMoreMessages: true });
    viewRef.current.loadOlderMessages = vi.fn(async () => {
      viewRef.current = { ...viewRef.current, chatMessages: [at('2026-12-01T00:00:00Z'), ...viewRef.current.chatMessages] };
      return true;
    });
    await expect(reveal.revealOlder()).resolves.toBe('revealed');
    expect(reveal.firstVisibleMs()).toBe(Date.parse('2026-12-01T00:00:00Z'));
  });

  it('reports exhausted when no more history exists', async () => {
    const { reveal } = setup({ chatMessages: [at('2026-12-02T00:00:00Z')], visibleMessageCount: 100, hasMoreMessages: false });
    await expect(reveal.revealOlder()).resolves.toBe('exhausted');
  });

  it('reports busy when a load is refused while older history still exists (qa M3)', async () => {
    const { reveal, viewRef } = setup({ chatMessages: [at('2026-12-02T00:00:00Z')], visibleMessageCount: 100, hasMoreMessages: true });
    viewRef.current.loadOlderMessages = vi.fn(async () => false);
    await expect(reveal.revealOlder()).resolves.toBe('busy');
  });

  it('reports busy while another page load is still in flight (qa M3)', async () => {
    vi.useFakeTimers();
    const viewRef = { current: { chatMessages: [at('2026-12-02T00:00:00Z')], visibleMessageCount: 100, hasMoreMessages: true, loadOlderMessages: vi.fn(async () => true) } } as never as { current: any };
    const reveal = createHistoryReveal({
      view: viewRef, epochRef: { current: 0 }, loadingMoreRef: { current: true },
      scrollContainerRef: { current: document.createElement('div') }, showMore: vi.fn(), pageSize: 20,
    });
    const pending = reveal.revealOlder();
    await vi.advanceTimersByTimeAsync(6000);
    await expect(pending).resolves.toBe('busy');
    expect(viewRef.current.loadOlderMessages).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
