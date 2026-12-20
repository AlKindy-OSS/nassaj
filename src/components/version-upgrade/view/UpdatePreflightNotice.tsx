import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

import { copyTextToClipboard } from '../../../utils/clipboard';
import { localizeBlocker, type PreflightState } from '../updatePreflightClient';

import { UpdateNotice } from './UpdateNotice';
import { DETAIL_TEXT, STEP_BUTTON } from './updateStyles';

interface UpdatePreflightNoticeProps {
  state: PreflightState;
  /** Re-run the pre-flight after the owner has acted on the reported cause. */
  onRecheck: () => void;
}

/**
 * The pre-flight verdict inside the update dialog (ADR-156 أ.5): one cause and
 * one action, never a list. A passing or running check is a single quiet line;
 * a blocker names its cause, the action and the operator command, which stays
 * LTR inside RTL text.
 */
export function UpdatePreflightNotice({ state, onRecheck }: UpdatePreflightNoticeProps) {
  const { t, i18n } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  if (state.status === 'idle') return null;

  const recheck = (
    <button type="button" onClick={onRecheck} className={`${STEP_BUTTON} mt-1`}>{t('versionUpdate.preflight.recheck')}</button>
  );
  if (state.status === 'checking') {
    return (
      <p role="status" className={`flex items-center gap-2 ${DETAIL_TEXT}`}>
        <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />
        <span>{t('versionUpdate.preflight.checking')}</span>
      </p>
    );
  }
  if (state.status === 'clear') {
    return <UpdateNotice tone="success" role="status">{t('versionUpdate.preflight.clear')}</UpdateNotice>;
  }
  if (state.status === 'rate_limited') {
    return (
      <UpdateNotice tone="warning" role="status">
        <p>
          {state.retryAfterSeconds
            ? t('versionUpdate.preflight.rateLimitedSeconds', { seconds: state.retryAfterSeconds })
            : t('versionUpdate.preflight.rateLimited')}
        </p>
        {recheck}
      </UpdateNotice>
    );
  }
  if (state.status === 'error') {
    return (
      <UpdateNotice tone="danger" role="alert">
        <p>{t(`versionUpdate.preflight.errors.${state.reason}`)}</p>
        {recheck}
      </UpdateNotice>
    );
  }

  const { reason, action } = localizeBlocker(state.blocker, i18n?.language);
  const { command } = state.blocker;
  const copyCommand = async () => {
    if (command && await copyTextToClipboard(command)) setCopied(true);
  };

  return (
    <UpdateNotice tone="warning" role="alert">
      <p className="font-semibold">{t('versionUpdate.preflight.blockedTitle')}</p>
      <p className="text-foreground"><bdi>{reason ?? t('versionUpdate.preflight.fallbackReason')}</bdi></p>
      <p className="text-foreground">
        <span className="font-medium">{t('versionUpdate.preflight.actionLabel')} </span>
        <bdi>{action ?? t('versionUpdate.preflight.fallbackAction')}</bdi>
      </p>
      {command && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {/* Wraps rather than scrolls, so a long command is never cut short. */}
          <code dir="ltr" className="min-w-0 flex-1 whitespace-normal rounded bg-muted px-2 py-1 text-start font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
            {command}
          </code>
          <button
            type="button"
            onClick={() => void copyCommand()}
            aria-label={t('versionUpdate.preflight.copyCommandAria')}
            className={STEP_BUTTON}
          >
            {copied ? t('versionUpdate.preflight.copied') : t('versionUpdate.buttons.copyCommand')}
          </button>
        </div>
      )}
      {recheck}
    </UpdateNotice>
  );
}
