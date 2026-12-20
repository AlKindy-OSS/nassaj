import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { CollapsedStepsRow, type CompletedStep } from './CollapsedStepsRow';
import { STEP_ROW, StepRail } from './StepRail';

interface UpdateTimelineProps {
  completed: CompletedStep[];
  /** Formatted time of the completed steps together; null when unknown. */
  completedTime: string | null;
  completedOpen: boolean;
  onToggleCompleted: () => void;
  /** The highlighted row (a `CurrentStepRow`), or null when no step is current. */
  current: ReactNode;
  /** Names of the steps still to run, dimmed. */
  upcoming: Array<{ key: string; name: string }>;
}

/**
 * The update's steps as one timeline: finished ones folded into a single row,
 * the current one highlighted, the rest dimmed.
 */
export function UpdateTimeline({ completed, completedTime, completedOpen, onToggleCompleted, current, upcoming }: UpdateTimelineProps) {
  const { t } = useTranslation('common');
  const hasCurrent = current !== null && current !== undefined && current !== false;
  return (
    <ol aria-label={t('versionUpdate.stepperAriaLabel')} className="px-6 pb-3">
      {completed.length > 0 && (
        <CollapsedStepsRow
          steps={completed}
          totalTime={completedTime}
          open={completedOpen}
          onToggle={onToggleCompleted}
          isLast={!hasCurrent && upcoming.length === 0}
        />
      )}
      {current}
      {upcoming.map((step, index) => (
        <li key={step.key} className={STEP_ROW}>
          <StepRail
            icon={<span className="h-2 w-2 rounded-full border-[1.5px] border-muted-foreground" />}
            connector={index < upcoming.length - 1}
          />
          <span className="py-2 text-sm leading-6 text-muted-foreground">{step.name}</span>
        </li>
      ))}
    </ol>
  );
}
