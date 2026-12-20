import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, ChevronDown } from 'lucide-react';

import { STEP_ROW, StepRail, StepTime } from './StepRail';

export interface CompletedStep {
  key: string;
  name: string;
  /** A muted remark after the name, e.g. "rebuilt". */
  remark?: string | null;
  /** Formatted duration; null when the server timed none. */
  time: string | null;
}

interface CollapsedStepsRowProps {
  steps: CompletedStep[];
  /** Formatted time of all the steps together; null when unknown. */
  totalTime: string | null;
  open: boolean;
  onToggle: () => void;
  /** No step follows this row. */
  isLast: boolean;
}

/** The finished steps as one row, "N steps completed", that opens to the full list. */
export function CollapsedStepsRow({ steps, totalTime, open, onToggle, isLast }: CollapsedStepsRowProps) {
  const { t } = useTranslation('common');
  const listId = useId();
  return (
    <li className={STEP_ROW}>
      <StepRail icon={<CheckCircle2 className="h-5 w-5 text-success" />} connector={!isLast} />
      <div className="min-w-0 py-2">
        <div className="flex items-start justify-between gap-3">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-controls={listId}
            className="inline-flex items-center gap-1.5 rounded text-start text-sm leading-6 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t('versionUpdate.completedSteps', { count: steps.length })}</span>
            <ChevronDown
              aria-hidden="true"
              className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
            />
          </button>
          {totalTime && (
            <span dir="ltr" data-steps-total className="shrink-0 text-[13px] tabular-nums leading-6 text-muted-foreground">
              {totalTime}
            </span>
          )}
        </div>
        {open && (
          <ol id={listId} className="pb-1 pt-0.5">
            {steps.map(step => (
              <li key={step.key} className="flex items-start justify-between gap-3 text-[13px] leading-6 text-muted-foreground">
                <span>
                  {step.name}
                  {step.remark && <span className="ms-2 text-muted-foreground/80">{step.remark}</span>}
                </span>
                {step.time && <StepTime time={step.time} />}
              </li>
            ))}
          </ol>
        )}
      </div>
    </li>
  );
}
