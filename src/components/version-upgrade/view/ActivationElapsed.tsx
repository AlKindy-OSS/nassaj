/**
 * ActivationElapsed — ADR-252 S6: how long the activation has run, counted
 * from T0 (the node became idle), never from the click. Ticks once a second on
 * the server clock (`offsetMs` is the server-minus-browser difference).
 */

import { useTranslation } from "react-i18next";

import { formatElapsed } from "../updateTimings";
import { useTickingNow } from "../useTickingNow";

export function ActivationElapsed({ originMs, offsetMs = 0 }: { originMs: number; offsetMs?: number }) {
  const { t } = useTranslation('common');
  const now = useTickingNow(true, offsetMs);
  return (
    <p className="text-xs tabular-nums text-muted-foreground">
      {t('versionUpdate.activationElapsed', { time: formatElapsed(now - originMs) })}
    </p>
  );
}
