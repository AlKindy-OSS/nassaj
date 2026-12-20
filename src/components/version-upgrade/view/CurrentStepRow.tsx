import type { ReactNode } from 'react';
import { Clock, Loader2, XCircle } from 'lucide-react';

import { DETAIL_TEXT } from './updateStyles';
import { STEP_ROW, StepRail } from './StepRail';

/** `active` works, `wait` holds for the node, `attention` needs the owner, `failed` stopped. */
export type StepTone = 'active' | 'wait' | 'attention' | 'failed';

const TINT: Record<StepTone, string> = {
  active: 'bg-primary/10',
  wait: 'bg-primary/10',
  attention: 'bg-warning/10',
  failed: 'bg-danger/10',
};

function StepIcon({ tone }: { tone: StepTone }) {
  if (tone === 'failed') return <XCircle className="h-5 w-5 text-danger" />;
  if (tone === 'wait') return <Clock className="h-5 w-5 text-primary" />;
  if (tone === 'attention') return <Clock className="h-5 w-5 text-warning" />;
  return <Loader2 className="h-5 w-5 animate-spin text-primary motion-reduce:animate-none" />;
}

interface CurrentStepRowProps {
  tone: StepTone;
  title: ReactNode;
  /** The step's elapsed time, or its status word, at the row's end. */
  aside?: ReactNode;
  /** One sentence on what the step does or waits for. */
  description?: string | null;
  /** Further lines and the step's own actions. */
  children?: ReactNode;
  /** No step follows this row. */
  isLast: boolean;
}

/** The highlighted row of the timeline: the step in progress, on hold, or failed. */
export function CurrentStepRow({ tone, title, aside, description, children, isLast }: CurrentStepRowProps) {
  return (
    <li
      aria-current={tone === 'failed' ? undefined : 'step'}
      data-step-tone={tone}
      className={`${STEP_ROW} -mx-3 rounded-lg px-3 ${TINT[tone]}`}
    >
      <StepRail icon={<StepIcon tone={tone} />} connector={!isLast} />
      <div className="min-w-0 py-2">
        <div className="flex items-start justify-between gap-3">
          <strong className="text-sm font-semibold leading-6 text-foreground">{title}</strong>
          {aside}
        </div>
        {description && <p className={DETAIL_TEXT}>{description}</p>}
        {children}
      </div>
    </li>
  );
}
