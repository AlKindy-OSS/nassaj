import { useEffect, useSyncExternalStore } from 'react';

/**
 * T-2173 — how many full-screen image overlays (chat lightbox, file-tree image
 * modal) are mounted. Edge chrome such as the quick-settings handle reads it
 * to step aside. A count, not a flag, so two stacked overlays cannot clear
 * each other; each one releases its own slot in an effect cleanup, which also
 * runs when an error boundary or a parent unmounts it abruptly.
 */
let openCount = 0;
const listeners = new Set<() => void>();

function setCount(next: number) {
  openCount = Math.max(0, next);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const isOpen = () => openCount > 0;

/** Marks a full-screen image overlay as open for as long as the caller is mounted. */
export function useImageOverlayRegistration(): void {
  useEffect(() => {
    setCount(openCount + 1);
    return () => setCount(openCount - 1);
  }, []);
}

/** True while at least one full-screen image overlay is mounted. */
export function useIsImageOverlayOpen(): boolean {
  return useSyncExternalStore(subscribe, isOpen, isOpen);
}
