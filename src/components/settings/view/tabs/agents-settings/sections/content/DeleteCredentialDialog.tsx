import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { isolateBidi } from '../../../../../../quick-settings-panel/subscriptionHelpers';
import type { NamedCredentials } from '../../../../../hooks/useNamedCredentials';
import SettingsConfirmDialog from '../../../../SettingsConfirmDialog';

type DeleteCredentialDialogProps = {
  credential: { id: string; label: string; kind?: string | null };
  named: NamedCredentials;
  onRemoved: () => void;
  /** Cancelled or refused: nothing was deleted. */
  onKept: () => void;
};

/**
 * Asks before deleting a credential, and asks again, in other words, when the server cannot
 * tell whether the key it holds is the one saved here (ADR-273, P2 as built).
 */
export default function DeleteCredentialDialog({ credential, named, onRemoved, onKept }: DeleteCredentialDialogProps) {
  const { t } = useTranslation('settings');
  const [unrecognised, setUnrecognised] = useState(false);
  const text = unrecognised
    ? { title: 'deleteAnywayTitle', body: 'deleteAnywayBody', confirm: 'deleteAnyway' }
    : { title: 'deleteTitle', body: credential.kind === 'subscription' ? 'deleteSubscriptionBody' : 'deleteBody', confirm: 'delete' };

  const confirm = async () => {
    const outcome = await named.remove(credential.id, unrecognised);
    if (outcome === 'removed') onRemoved();
    else if (outcome === 'confirm' && !unrecognised) setUnrecognised(true);
    else onKept();
  };
  const cancel = () => {
    named.clearFailure();
    onKept();
  };

  return (
    <SettingsConfirmDialog
      // A new question is a new dialog: its focus starts on Cancel again.
      key={text.confirm}
      alert destructive busy={named.pending === credential.id}
      title={t(`credentialGrants.named.${text.title}`, { name: isolateBidi(credential.label) })}
      confirmLabel={t(`credentialGrants.named.${text.confirm}`)} cancelLabel={t('credentialGrants.named.cancel')}
      onConfirm={() => { void confirm(); }} onCancel={cancel}
    >
      <p>{t(`credentialGrants.named.${text.body}`)}</p>
    </SettingsConfirmDialog>
  );
}
