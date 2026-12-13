/**
 * The total update time, from job creation to now while the update runs, or
 * to the server's completion time once it ends, plus — when the job waited for
 * the node to go idle — that waiting time apart from the actual update time.
 * Server timestamps only, counted on the server clock: with none, it renders
 * nothing.
 */

import { useTranslation } from "react-i18next";

import { isTerminalUpdateState, type UpdateJobSnapshot } from "../updateJobClient";
import { formatElapsed, totalUpdateDuration, waitingSplit } from "../updateTimings";
import { useTickingNow } from "../useTickingNow";

interface UpdateTotalElapsedProps {
  job: UpdateJobSnapshot;
  /** Server-minus-browser clock offset (ms). */
  offsetMs?: number;
  className?: string;
}

export function UpdateTotalElapsed({ job, offsetMs = 0, className = '' }: UpdateTotalElapsedProps) {
  const { t } = useTranslation('common');
  const terminal = isTerminalUpdateState(job.state);
  const now = useTickingNow(!terminal, offsetMs);
  const ms = totalUpdateDuration(job, now, terminal);
  if (ms === null) return null;
  const split = waitingSplit(job, now, terminal);
  return (
    // A ticking figure inside the dialog's polite live region must not be re-announced every second.
    <div role={terminal ? undefined : 'timer'} className={`space-y-0.5 text-xs tabular-nums ${className}`}>
      <p>{t(terminal ? 'versionUpdate.totalElapsed.done' : 'versionUpdate.totalElapsed.running', { time: formatElapsed(ms) })}</p>
      {split && (
        <p>{t('versionUpdate.totalElapsed.split', { wait: formatElapsed(split.waitMs), work: formatElapsed(split.workMs) })}</p>
      )}
    </div>
  );
}
