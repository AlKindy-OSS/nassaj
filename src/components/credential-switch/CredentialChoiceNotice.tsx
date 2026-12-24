/**
 * ADR-273 §3.7 — above the composer, when the credential this chat was set to stopped working:
 * which one runs the next message instead, or that the member has to choose before sending; and when
 * the last reply ran on another credential than the chat's own, which one it was billed to and why.
 * An account the provider refused comes first: nothing else runs until it is dealt with.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRound, X } from 'lucide-react';

import { usePaletteOps } from '../../contexts/PaletteOpsContext';
import { isolateBidi } from '../quick-settings-panel/subscriptionHelpers';

import { credentialById, describedAccount, isLost, sentenceCase } from './pickerCredentials';
import type { CredentialChoiceController } from './useCredentialChoice';

export const NOTICE_ACTION_CLASS = 'inline-flex items-center rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium '
  + 'text-foreground hover:bg-accent [@media(pointer:coarse)]:min-h-[var(--control-height-touch)] '
  + 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

type Translate = (key: string, options?: Record<string, unknown>) => string;

const RAN_ON_REASONS = new Set(['grant_unavailable', 'grantor_not_linked', 'own_settings_credential', 'choice_changed']);

/** The notice's sentence, and what a dismissal of it covers; null when there is nothing to say. */
function noticeOf(choice: CredentialChoiceController, t: Translate): { text: string; key: string } | null {
  const { view, replyElsewhere, rejected } = choice;
  if (!view) return null;
  if (rejected) {
    const { account } = rejected;
    if (!account) return { text: t('serverError.credential_rejected'), key: 'rejected' };
    const name = describedAccount(account.formerShare ? account : credentialById(view, account.id) ?? account, t);
    return { text: t(`credentialChoice.notice.rejected.${account.kind ?? 'api_key'}`, { name }), key: `rejected|${account.id}` };
  }
  const isLostNow = choice.offered && isLost(view);
  const nameFor = (id: string | null | undefined) => isolateBidi(choice.nameOf(id ?? null) ?? '');
  const active = credentialById(view, view.activeCredentialId);
  const lostRef = isLostNow || !replyElsewhere?.lost ? null : replyElsewhere.lost;
  const failed = lostRef?.formerShare ? lostRef : active ?? lostRef;
  const lost = failed ? describedAccount(failed, t) : '';
  if (choice.offered && choice.mustChoose) {
    const next = isLostNow ? 'choose' : 'unusable';
    return { text: t(`credentialChoice.notice.${choice.anyUsable ? next : 'noneUsable'}`, { lost, name: lost }), key: '' };
  }
  if (replyElsewhere && choice.nameOf(replyElsewhere.credentialId)) {
    const { credentialId, reason } = replyElsewhere;
    const ranOn = t(`credentialChoice.notice.ranOn.${reason && RAN_ON_REASONS.has(reason) ? reason : 'other'}`, { name: nameFor(credentialId), lost });
    return {
      text: isLostNow ? `${ranOn} ${t('credentialChoice.notice.next')}` : ranOn,
      key: `${view.activeCredentialId}|${credentialId}|${reason}`,
    };
  }
  return isLostNow
    ? { text: t('credentialChoice.notice.lost', { lost, name: nameFor(view.fallbackCredentialId) }), key: view.activeCredentialId }
    : null;
}

/** What the provider answered, verbatim: another language than the page's, and up to a paragraph. */
export function ProviderWords({ text }: { text: string }) {
  const { t } = useTranslation('chat');
  return (
    <p dir="auto" data-testid="provider-words" role="group" aria-label={t('credentialChoice.notice.providerWords')} tabIndex={0}
      className="mt-1 max-h-24 w-fit max-w-full overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-xs leading-5 text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {text}
    </p>
  );
}

export default function CredentialChoiceNotice({ choice, className = '' }: { choice: CredentialChoiceController; className?: string }) {
  const { t } = useTranslation('chat');
  const { openSettings } = usePaletteOps();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const notice = noticeOf(choice, t);
  if (!notice || (!choice.mustChoose && dismissed === notice.key)) return null;
  // With nothing to choose from, the way forward is to link or add an account.
  const leadsToSettings = choice.mustChoose && !choice.anyUsable;
  const canChoose = choice.offered && !leadsToSettings;
  const canManage = leadsToSettings || choice.rejected !== null;
  return (
    <div role={choice.mustChoose || choice.rejected ? 'alert' : 'status'} data-testid="credential-choice-notice"
      className={`flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-foreground ${className}`}>
      <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p className="leading-relaxed">{sentenceCase(notice.text)}</p>
        {choice.rejected?.detail && <ProviderWords text={choice.rejected.detail} />}
        {(canChoose || canManage) && (
          <div className="mt-2 flex flex-wrap gap-2">
            {canChoose && (
              <button type="button" className={NOTICE_ACTION_CLASS} onClick={choice.requestOpen}>{t('credentialChoice.chooseOther')}</button>
            )}
            {canManage && (
              <button type="button" className={NOTICE_ACTION_CLASS} onClick={() => openSettings(choice.settings.tab, choice.settings)}>{t('credentialChoice.manage')}</button>
            )}
          </div>
        )}
      </div>
      {!choice.mustChoose && (
        <button type="button" onClick={() => setDismissed(notice.key)} aria-label={t('credentialChoice.notice.dismiss')}
          className={`-my-0.5 inline-flex shrink-0 items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
            [@media(pointer:coarse)]:-me-2 [@media(pointer:coarse)]:-my-2 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11`}>
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
