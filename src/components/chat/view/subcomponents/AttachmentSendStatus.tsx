import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';

import type { AttachmentSendStatus as SendStatus } from '../../utils/chatImageUpload';
import type { AttachmentRejection } from '../../utils/attachmentSendBlock';


interface AttachmentSendStatusProps {
  /** Where the current send with attachments stands; null when idle. */
  status: SendStatus | null;
  /** Why Send is disabled right now while something is attached; null otherwise. */
  blockedReason: string | null;
  /** Per-file errors, including files that were never attached. */
  rejections: AttachmentRejection[];
  onDismiss?: () => void;
}

const ALERT_BOX = 'flex items-start gap-2 rounded-lg border px-3 py-2 text-sm [overflow-wrap:anywhere]';
const ERROR_TONE = 'border-destructive/40 bg-destructive/10 text-destructive';
const INFO_TONE = 'border-border/60 bg-muted/40 text-muted-foreground';

function DismissButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t('composer.attachments.dismiss')}
      className="-m-1 inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded p-1 hover:bg-destructive/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-destructive"
    >
      <X className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  );
}

function UploadingLine() {
  const { t } = useTranslation('chat');
  return (
    <div className={`${ALERT_BOX} ${INFO_TONE} flex-col`}>
      <span className="flex items-center gap-2">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        {t('composer.attachments.uploading')}
      </span>
      <div
        role="progressbar"
        aria-label={t('composer.attachments.uploading')}
        className="h-1 w-full overflow-hidden rounded-full bg-border/60"
      >
        <div className="h-full w-1/3 animate-pulse rounded-full bg-primary motion-reduce:animate-none" />
      </div>
    </div>
  );
}

function FailureLine({ step, reason, onDismiss }: { step: string; reason: string; onDismiss?: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <div className={`${ALERT_BOX} ${ERROR_TONE}`}>
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <strong className="font-semibold">{t(`composer.attachments.step.${step}`)}</strong>
        {' '}
        {reason}
      </span>
      {onDismiss && <DismissButton onClick={onDismiss} />}
    </div>
  );
}

function StatusLine({ status, onDismiss }: { status: SendStatus; onDismiss?: () => void }) {
  const { t } = useTranslation('chat');
  if (status.phase === 'uploading') return <UploadingLine />;
  if (status.phase === 'failed') return <FailureLine step={status.step} reason={status.reason} onDismiss={onDismiss} />;
  return (
    <div className={`${ALERT_BOX} ${INFO_TONE}`}>
      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
      {t('composer.attachments.uploaded')}
    </div>
  );
}

/**
 * The composer's live line for attachments: upload progress, the step a send
 * failed at and why, why Send is disabled, and files refused before attaching.
 * The region is always mounted so screen readers announce its changes.
 */
export default function AttachmentSendStatus({ status, blockedReason, rejections, onDismiss }: AttachmentSendStatusProps) {
  const showBlocked = Boolean(blockedReason) && status?.phase !== 'uploading';
  return (
    <div
      data-testid="attachment-send-status"
      aria-live="polite"
      className="mx-auto flex max-w-4xl flex-col gap-2 empty:hidden [&:not(:empty)]:mb-2"
    >
      {status && <StatusLine status={status} onDismiss={onDismiss} />}
      {showBlocked && (
        <FailureLine step="blocked" reason={blockedReason as string} />
      )}
      {rejections.length > 0 && (
        <div className={`${ALERT_BOX} ${ERROR_TONE}`}>
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <ul className="min-w-0 flex-1 space-y-0.5">
            {rejections.map(({ name, message }) => (
              <li key={name}>
                <bdi className="font-semibold">{name}</bdi>
                {': '}
                {message}
              </li>
            ))}
          </ul>
          {onDismiss && status?.phase !== 'failed' && <DismissButton onClick={onDismiss} />}
        </div>
      )}
    </div>
  );
}
