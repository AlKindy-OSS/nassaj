import { useEffect, useState } from "react";

/**
 * The current time on the server's clock (browser time plus `offsetMs`, the
 * server-minus-browser difference from the last job poll), refreshed once a
 * second while `active`; frozen otherwise so a finished update stops ticking.
 */
export function useTickingNow(active: boolean, offsetMs = 0): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [active]);
  return now + offsetMs;
}
