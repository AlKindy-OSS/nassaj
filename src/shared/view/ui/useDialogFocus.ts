import { useEffect, useLayoutEffect, type RefObject } from 'react';

/**
 * DialogHost mounts one dialog per request and unmounts it on settle, so
 * `Dialog`'s open→false restore never runs (T-2039 qa). Captures the opener
 * before focus moves in and gives it back on unmount. With a queue, the next
 * dialog mounts after this cleanup and so captures the same opener.
 */
export function useRestoreOpenerFocus(): void {
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (opener && opener.isConnected && opener !== document.body) opener.focus();
    };
  }, []);
}

/**
 * `Dialog` focuses its container on the next frame; this moves focus to
 * `target` one frame later, and again whenever the target ref changes.
 */
export function useInitialFocus(target: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => target.current?.focus());
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [target]);
}
