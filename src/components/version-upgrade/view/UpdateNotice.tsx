import type { ReactNode } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from 'lucide-react';

export type UpdateNoticeTone = 'neutral' | 'success' | 'warning' | 'danger';

const TONE_TEXT: Record<UpdateNoticeTone, string> = {
  neutral: 'text-muted-foreground',
  success: 'text-muted-foreground',
  warning: 'text-warning',
  danger: 'text-danger',
};

const TONE_ICON = { neutral: Info, success: CheckCircle2, warning: AlertTriangle, danger: AlertCircle } as const;

interface UpdateNoticeProps {
  tone?: UpdateNoticeTone;
  /** `alert` for a refusal or failure, `status` for news; omit for static text. */
  role?: 'alert' | 'status';
  children: ReactNode;
}

/** One compact notice line of the update dialog: an icon and a sentence. */
export function UpdateNotice({ tone = 'neutral', role, children }: UpdateNoticeProps) {
  const Icon = TONE_ICON[tone];
  return (
    <div role={role} className={`flex items-start gap-2 text-[13px] leading-6 ${TONE_TEXT[tone]}`}>
      <Icon aria-hidden="true" className={`mt-1 h-4 w-4 shrink-0 ${tone === 'success' ? 'text-success' : ''}`} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
