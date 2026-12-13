/**
 * ActivationElapsed — ADR-252 S6: how long the activation has run, counted
 * from T0 (the node became idle), never from the click. Ticks once a second.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

/** `m:ss` (or `h:mm:ss`) with Western digits; negative spans clamp to 0. */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

export function ActivationElapsed({ originMs }: { originMs: number }) {
  const { t } = useTranslation('common');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [originMs]);
  return (
    <p className="text-xs tabular-nums text-muted-foreground">
      {t('versionUpdate.activationElapsed', { time: formatElapsed(now - originMs) })}
    </p>
  );
}
