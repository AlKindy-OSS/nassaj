import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, KeyRound, Link2, Share2, X } from 'lucide-react';

import { usePaletteOps } from '../../contexts/PaletteOpsContext';
import type { SettingsDeepLink } from '../settings/types/types';
import { isolateBidi } from '../quick-settings-panel/subscriptionHelpers';

import {
  credentialProviderName,
  resolveCredentialDestinations,
  type CredentialNotLinkedInfo,
} from './credentialNotLinked';

type CredentialNotLinkedNoticeProps = {
  info: CredentialNotLinkedInfo;
  /** Runs before settings open — e.g. to close the dialog the notice sits in. */
  onNavigate?: () => void;
  /** When given, a close button hides the notice. */
  onDismiss?: () => void;
  /**
   * T-2159: when the member's chosen grant was lost, opens the subscription
   * switcher ("choose another"). Omitted where no switcher is on screen.
   */
  onChooseGrant?: () => void;
  ownConfirmation?: { submit: () => void; pending: boolean; failed: boolean };
  /** ADR-273: another account works; opens the picker on them, whatever the reason. */
  onChooseAccount?: () => void;
  className?: string;
};

const ACTION_CLASS = 'inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 '
  + 'px-2 py-1 text-xs font-medium text-foreground hover:bg-accent '
  + 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Copy for an ordinary refusal: nothing linked, or the running grantor unlinked. */
function notLinkedCopy(info: CredentialNotLinkedInfo, providerName: string | null, t: Translate) {
  return {
    title: providerName
      ? t('credential.notLinked.title', { provider: isolateBidi(providerName) })
      : t('credential.notLinked.titleGeneric'),
    body: info.reason === 'grantor_not_linked' && info.grantorUsername
      ? t('credential.grantorNotLinked.body', { grantorUsername: isolateBidi(info.grantorUsername) })
      : t('credential.notLinked.body'),
  };
}

/** Copy for a lost selection (T-2159): names the grant that stopped and why. */
function lostCopy(info: CredentialNotLinkedInfo, t: Translate) {
  if (info.reason === 'own_settings_credential') {
    // ADR-248 Decision 8: nothing failed; the member's own settings take precedence.
    return { title: t('credentialGrants.lost.titleOwnSettings'), body: t('credentialGrants.lost.body.own_settings_credential') };
  }
  const why = info.reason === 'grantor_not_linked' ? 'grantor_not_linked' : 'grant_unavailable';
  return {
    title: info.grantorUsername
      ? t('credentialGrants.lost.title', { owner: isolateBidi(info.grantorUsername) })
      : t('credentialGrants.lost.titleGeneric'),
    // Back on the member's own linked credential: nothing is blocked.
    body: t(`credentialGrants.lost.body.${info.ownFallback ? 'own_fallback' : why}`),
  };
}

type NoticeActionsProps = {
  info: CredentialNotLinkedInfo;
  onChooseGrant?: () => void;
  onChooseAccount?: () => void;
  go: (destination: SettingsDeepLink) => void;
};

/**
 * The ways out. With an own-credential fallback the member is not blocked, so
 * only "choose another" is offered; linking or asking for a share would answer
 * a problem they do not have.
 */
function NoticeActions({ info, onChooseGrant, onChooseAccount, go }: NoticeActionsProps) {
  const { t } = useTranslation('common');
  const { t: ts } = useTranslation('settings');
  const { t: tc } = useTranslation('chat');
  const { linkOwn, requestShare } = resolveCredentialDestinations(info);
  const blocked = !(info.selectionLost && info.ownFallback);
  const choose = onChooseAccount ?? (info.selectionLost && onChooseGrant);
  if (!blocked && !choose) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 ps-6">
      {choose && (
        <button type="button" className={ACTION_CLASS} onClick={choose}>
          <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />
          {onChooseAccount ? tc('credentialChoice.chooseOther') : ts('credentialGrants.lost.chooseGrant')}
        </button>
      )}
      {blocked && (
        <button type="button" className={ACTION_CLASS} onClick={() => go(linkOwn)}>
          <Link2 className="h-4 w-4" aria-hidden="true" />
          {t('credential.actions.linkOwn')}
        </button>
      )}
      {blocked && requestShare && (
        <button type="button" className={ACTION_CLASS} onClick={() => go(requestShare)}>
          <Share2 className="h-4 w-4" aria-hidden="true" />
          {t('credential.actions.requestShare')}
        </button>
      )}
    </div>
  );
}

/**
 * The CREDENTIAL_NOT_LINKED refusal in words (ADR-152 A1 §3.5, AT1): which
 * provider is not linked to the member's account and the two ways out — link
 * their own account, or ask a member to share theirs (the grant section). For
 * `grantor_not_linked` it names the member whose shared account is gone.
 *
 * Text comes from the code and fields, never from the server sentence, so it
 * follows the UI language. Names are bidi-isolated inside the Arabic sentence.
 */
export default function CredentialNotLinkedNotice({
  info, onNavigate, onDismiss, onChooseGrant, onChooseAccount, ownConfirmation, className = '',
}: CredentialNotLinkedNoticeProps) {
  const { t } = useTranslation('common');
  const { t: ts } = useTranslation('settings');
  const { openSettings } = usePaletteOps();
  const titleId = useId();
  const providerName = credentialProviderName(info.provider);

  const { title, body } = info.selectionLost
    ? lostCopy(info, ts)
    : notLinkedCopy(info, providerName, t);

  const go = (destination: SettingsDeepLink) => {
    onNavigate?.();
    openSettings(destination.tab, destination);
  };

  return (
    <div
      role="alert"
      aria-labelledby={titleId}
      data-testid="credential-not-linked"
      className={`rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-foreground ${className}`}
    >
      <p id={titleId} className="flex items-start gap-2 font-medium">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0 flex-1 break-words">{title}</span>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t('credential.actions.dismiss')}
            className="-my-1 shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </p>
      <p className={`mt-1 break-words ps-6 text-[13px] leading-relaxed ${ownConfirmation ? 'text-foreground' : 'text-muted-foreground'}`}>
        {body}
      </p>
      {ownConfirmation && (
        <div className="mt-2 flex flex-wrap items-center gap-2 ps-6">
          <button
            type="button"
            className={ACTION_CLASS}
            disabled={ownConfirmation.pending}
            onClick={ownConfirmation.submit}
          >
            {ts(ownConfirmation.pending ? 'credentialGrants.lost.confirmingOwn' : 'credentialGrants.lost.confirmOwn')}
          </button>
          {ownConfirmation.failed && (
            <span className="text-xs text-foreground">{ts('credentialGrants.lost.confirmOwnFailed')}</span>
          )}
        </div>
      )}
      <NoticeActions info={info} onChooseGrant={onChooseGrant} onChooseAccount={onChooseAccount} go={go} />
    </div>
  );
}
