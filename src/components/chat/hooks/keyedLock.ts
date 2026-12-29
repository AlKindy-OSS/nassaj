/**
 * B-2278 — one send at a time per conversation, never one for the whole page: a send
 * waiting in one chat must not swallow a press in another. A send still held after a
 * moment, or pressed twice, is shown instead of being dropped silently.
 */
import { useSyncExternalStore } from 'react';

/** A send answered faster than this never flashes a status line. */
const SHOW_AFTER_MS = 500;

type Timer = ReturnType<typeof setTimeout>;

export class KeyedLock {
  private readonly held = new Map<string | null, Timer[]>();
  private readonly shown = new Set<string | null>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  isHeld = (key: string | null): boolean => this.held.has(key);
  isShown = (key: string | null): boolean => this.shown.has(key);

  /** `maxHoldMs`: longer than this holder can take, so a crashed one cannot hold for good. */
  acquire = (key: string | null, maxHoldMs?: number): void => {
    this.held.get(key)?.forEach(clearTimeout);
    const timers = [setTimeout(() => this.show(key), SHOW_AFTER_MS)];
    if (maxHoldMs) timers.push(setTimeout(() => this.release(key), maxHoldMs));
    this.held.set(key, timers);
    this.notify();
  };

  /** Makes a held send visible now (a second press). */
  show = (key: string | null): void => {
    if (!this.held.has(key) || this.shown.has(key)) return;
    this.shown.add(key);
    this.notify();
  };

  release = (key: string | null): void => {
    this.held.get(key)?.forEach(clearTimeout);
    this.shown.delete(key);
    if (this.held.delete(key)) this.notify();
  };

  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }
}

/** Whether the conversation on screen has a send in flight, and whether to show it. */
export function useKeyedLock(lock: KeyedLock, key: string | null): { held: boolean; shown: boolean } {
  const held = useSyncExternalStore(lock.subscribe, () => lock.isHeld(key));
  const shown = useSyncExternalStore(lock.subscribe, () => lock.isShown(key));
  return { held, shown };
}
