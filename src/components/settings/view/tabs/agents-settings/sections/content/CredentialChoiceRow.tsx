import type { ReactNode } from 'react';

import { cn } from '../../../../../../../lib/utils';

type CredentialChoiceRowProps = {
  /** Shared by every credential of the agent: one default among own and shared. */
  group: string;
  rowId: string;
  name: string;
  checked: boolean;
  /** This credential cannot run anything now; `badges` says why. */
  unusable: boolean;
  onChoose: () => void;
  badges: ReactNode;
  detail: ReactNode;
  action: ReactNode;
  children?: ReactNode;
};

/**
 * One credential of either list: the radio that makes it the default, its name, what it is,
 * one line of detail, and its action at the end of the row.
 */
export default function CredentialChoiceRow({
  group, rowId, name, checked, unusable, onChoose, badges, detail, action, children,
}: CredentialChoiceRowProps) {
  return (
    <li className="space-y-3">
      <div className="flex items-start gap-x-3">
        <label
          className={cn(
            'flex min-h-11 min-w-0 flex-1 items-start gap-3 py-2 text-sm text-foreground',
            unusable ? 'cursor-not-allowed' : 'cursor-pointer',
          )}
        >
          <input
            type="radio"
            name={group}
            className="mt-1 h-4 w-4 shrink-0 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            checked={checked}
            disabled={unusable}
            aria-labelledby={`${rowId}-name`}
            aria-describedby={`${rowId}-about`}
            onChange={onChoose}
          />
          <span className="min-w-0 space-y-1">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <bdi id={`${rowId}-name`} className="font-medium [overflow-wrap:anywhere]">{name}</bdi>
              {badges}
            </span>
            <span id={`${rowId}-about`} className="block text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
              {detail}
            </span>
          </span>
        </label>
        <div className="shrink-0 pt-1">{action}</div>
      </div>
      {children}
    </li>
  );
}
