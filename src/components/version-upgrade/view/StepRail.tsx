import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** A timeline row: the rail column, then the step's content. */
export const STEP_ROW = 'grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3';

interface StepRailProps {
  /** The step's marker, 20px square. */
  icon: ReactNode;
  /** Draw the line down to the next step. */
  connector: boolean;
}

/** The rail of one timeline row: its marker and the line to the next step. */
export function StepRail({ icon, connector }: StepRailProps) {
  return (
    <span aria-hidden="true" className="flex flex-col items-center pt-2.5">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center">{icon}</span>
      {connector && <span className="-mb-1.5 mt-1 w-px flex-1 bg-border" />}
    </span>
  );
}

interface StepTimeProps {
  /** Already formatted, e.g. `0:47`. */
  time: string;
  /** The step is still running, so the figure ticks. */
  live?: boolean;
  /** The running step's own time reads stronger than a finished one. */
  strong?: boolean;
}

/** A step's duration; a ticking one is a `timer`, never re-announced each second. */
export function StepTime({ time, live = false, strong = false }: StepTimeProps) {
  const { t } = useTranslation('common');
  return (
    <span
      data-step-duration
      role={live ? 'timer' : undefined}
      aria-label={t('versionUpdate.stepDuration', { time })}
      dir="ltr"
      className={`shrink-0 text-[13px] tabular-nums leading-6 ${strong ? 'font-medium text-foreground' : 'text-muted-foreground'}`}
    >
      {time}
    </span>
  );
}
