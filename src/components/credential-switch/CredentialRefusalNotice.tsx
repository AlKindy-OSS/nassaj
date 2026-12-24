/**
 * ADR-273 P3 — inside the outbox card of a turn refused over its credential: one sentence and the
 * way forward. The message itself is the card's; nothing here can lose it.
 */
import { useTranslation } from 'react-i18next';
import { KeyRound } from 'lucide-react';

import { isolateBidi } from '../quick-settings-panel/subscriptionHelpers';

import { NOTICE_ACTION_CLASS, ProviderWords } from './CredentialChoiceNotice';
import { credentialReasonText, describedAccount, sentenceCase } from './pickerCredentials';
import type { CredentialChoiceRefusal } from './credentialChoiceRefusal';

type Translate = (key: string, options?: Record<string, unknown>) => string;

type CredentialRefusalNoticeProps = {
  refusal: CredentialChoiceRefusal;
  /** Sends the message again: on this chat's account, or in a new chat after `needsNewChat`. */
  onRetry: () => void;
  /** Opens the picker on its accounts; absent where there is no working one to choose. */
  onChoose?: () => void;
  /** Opens Settings on these accounts. */
  onManage?: () => void;
  nameOf?: (credentialId: string | null) => string | null;
  /** The working account this chat is on now, or null. */
  readyId?: string | null;
  className?: string;
};

const SHARE_ENDED = new Set(['selected_grant_unavailable', 'grant_unavailable']);

/** What happened to the account of a refused message, naming it when the server did. */
function whatFailed({ kind, reason, account }: CredentialChoiceRefusal, t: Translate): string {
  const name = account?.label ? describedAccount(account, t) : null;
  if (kind === 'rejected') return name ? t(`credentialChoice.notice.rejected.${account?.kind ?? 'api_key'}`, { name }) : t('serverError.credential_rejected');
  if (kind === 'unavailable' && name && !account?.formerShare && reason && SHARE_ENDED.has(reason)) return t('credentialChoice.refused.shareEnded', { name });
  if (kind === 'unavailable' && name) return `${name}: ${credentialReasonText(reason, t)}`;
  const known = kind === 'unavailable' && reason;
  return [t(`credentialChoice.refused.${kind}`), known && credentialReasonText(reason, t)].filter(Boolean).join(' ');
}

/** What the notice says, and the resend that fits; no resend until there is an account to send on. */
function contentOf({ refusal, nameOf, readyId = null, onChoose, onManage }: CredentialRefusalNoticeProps, t: Translate): { sentence: string; resend: string | null } {
  const nameFor = (id: string | null | undefined) => {
    const name = nameOf?.(id ?? null);
    return name ? isolateBidi(name) : null;
  };
  const { kind, credentialId, sentCredentialId, reason } = refusal;
  if (kind === 'pinMismatch' || kind === 'needsNewChat') {
    const target = nameFor(credentialId);
    const chat = kind === 'pinMismatch' ? target : nameFor(readyId);
    const message = kind === 'pinMismatch' ? nameFor(sentCredentialId) : target;
    const [named, plain] = kind === 'pinMismatch' ? ['sendOn', 'sendHere'] : ['sendNewChatOn', 'sendNewChat'];
    return {
      sentence: chat && message
        ? t(`credentialChoice.refused.${reason === 'credential_changed' ? 'changed' : 'named'}`, { name: chat, other: message })
        : t(`credentialChoice.refused.${kind}`),
      resend: target ? t(`credentialChoice.refused.${named}`, { name: target }) : t(`credentialChoice.refused.${plain}`),
    };
  }
  const ready = readyId !== sentCredentialId ? nameFor(readyId) : null;
  return {
    // A rejected account's sentence already says what to do.
    sentence: [
      whatFailed(refusal, t),
      !ready && kind !== 'rejected' && t(`credentialChoice.refused.${onManage && !onChoose ? 'addOne' : 'thenSend'}`),
    ].filter(Boolean).join(' '),
    resend: ready && t('credentialChoice.refused.sendOn', { name: ready }),
  };
}

export default function CredentialRefusalNotice(props: CredentialRefusalNoticeProps) {
  const { refusal, onRetry, onChoose, onManage, className = '' } = props;
  const leadsToSettings = onManage && (refusal.kind === 'rejected' || !onChoose);
  const { t } = useTranslation('chat');
  const { sentence, resend } = contentOf(props, t);
  return (
    <div data-testid="credential-refusal" className={`rounded-lg border border-warning/30 bg-background px-3 py-2 text-sm text-foreground ${className}`}>
      <p className="flex items-start gap-2">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{sentenceCase(sentence)}</span>
      </p>
      {refusal.detail && <ProviderWords text={refusal.detail} />}
      <div className="mt-2 flex flex-wrap gap-2">
        {resend && <button type="button" className={NOTICE_ACTION_CLASS} onClick={onRetry}>{resend}</button>}
        {refusal.kind !== 'needsNewChat' && onChoose && (
          <button type="button" className={NOTICE_ACTION_CLASS} onClick={onChoose}>{t('credentialChoice.chooseOther')}</button>
        )}
        {refusal.kind !== 'needsNewChat' && leadsToSettings && (
          <button type="button" className={NOTICE_ACTION_CLASS} onClick={onManage}>{t('credentialChoice.manage')}</button>
        )}
      </div>
    </div>
  );
}
