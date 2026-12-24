import { useTranslation } from 'react-i18next';

import { Button } from '../../../../../../../shared/view/ui';
import { isolateBidi } from '../../../../../../quick-settings-panel/subscriptionHelpers';
import { credentialErrorKey, type SharedCredential } from '../../../../../hooks/namedCredentials';
import type { GrantQuota } from '../../../../../hooks/useGrantQuotas';
import type { NamedCredentials } from '../../../../../hooks/useNamedCredentials';
import StatusBadge from '../../../../StatusBadge';

import CredentialChoiceRow from './CredentialChoiceRow';
import { GrantorModeBadge, GrantUsage } from './GrantorBadges';
import { RefusalText, TOUCH_TARGET } from './NamedCredentialForms';

type SharedCredentialRowProps = {
  credential: SharedCredential;
  group: string;
  named: NamedCredentials;
  /** Undefined where the vendor reported none; shown only when it holds a value. */
  quota: GrantQuota | undefined;
  onChoose: () => void;
  onAnswer: (declined: boolean) => void;
};

const hasReading = (quota: GrantQuota | undefined): boolean =>
  Number.isFinite(quota?.weekly) || Number.isFinite(quota?.session);

/** A credential another member shared: its name, whose it is, and the member's own answer. */
export default function SharedCredentialRow({ credential, group, named, quota, onChoose, onAnswer }: SharedCredentialRowProps) {
  const { t } = useTranslation('settings');
  const { id, owner, declined, linked } = credential;
  const name = credential.label || t('credentialGrants.received.grantOption', { owner: owner.username });
  const answer = declined ? 'accept' : 'decline';

  return (
    <CredentialChoiceRow
      group={group} rowId={`credential-${id}`} name={name} checked={credential.inUse} unusable={!linked || declined} onChoose={onChoose}
      badges={(
        <>
          <GrantorModeBadge mode={credential.kind} />
          {!linked && <StatusBadge tone="warning">{t('credentialGrants.named.ownerNotLinked')}</StatusBadge>}
          {declined && <StatusBadge>{t('credentialGrants.named.declined')}</StatusBadge>}
        </>
      )}
      detail={(
        <span className="flex flex-wrap items-center gap-x-3">
          <span>{t('credentialGrants.named.from', { owner: isolateBidi(owner.username) })}</span>
          {hasReading(quota) && <GrantUsage quota={quota} />}
        </span>
      )}
      action={(
        <Button type="button" size="sm" variant="outline" className={TOUCH_TARGET}
          aria-label={t(`credentialGrants.named.${answer}Named`, { name })}
          onClick={() => onAnswer(!declined)}>
          {t(`credentialGrants.named.${answer}`)}
        </Button>
      )}
    >
      {named.failure?.scope === id && (
        <div className="ps-7"><RefusalText>{t(credentialErrorKey(named.failure.code))}</RefusalText></div>
      )}
    </CredentialChoiceRow>
  );
}
