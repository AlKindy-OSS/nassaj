import { useTranslation } from 'react-i18next';

import { Tooltip } from '../../../../../../../shared/view/ui';
import StatusBadge from '../../../../StatusBadge';
import type { GrantQuota } from '../../../../../hooks/useGrantQuotas';
import { westernDigitsLocale } from '../../../../../../credential-switch/claudeCredentialOptions';
import { formatPercent } from '../../../../../../quick-settings-panel/claudeUsageHelpers';

/** What the grantor's mode means for the grantee, in words: a key mode is billed by usage. */
export function GrantorModeBadge({ mode }: { mode: 'subscription' | 'api_key' | null | undefined }) {
  const { t } = useTranslation('settings');
  if (!mode) return null;
  return (
    <Tooltip content={t('credentialGrants.grantorMode.tooltip')} position="bottom" multiline tapToToggle keyboard>
      <StatusBadge tone={mode === 'api_key' ? 'warning' : 'neutral'}>
        {t(`credentialGrants.grantorMode.${mode}`)}
      </StatusBadge>
    </Tooltip>
  );
}

/** The grantor's weekly and session usage, beside their name. */
export function GrantUsage({ quota }: { quota?: GrantQuota }) {
  const { t, i18n } = useTranslation('settings');
  const locale = westernDigitsLocale(i18n?.language);
  const percent = (value?: number) => typeof value === 'number' && Number.isFinite(value)
    ? formatPercent(value, locale)
    : null;
  const weekly = percent(quota?.weekly);
  const session = percent(quota?.session);
  const unknown = t('credentialGrants.switcher.unknown');
  const description = t('credentialGrants.switcher.ariaQuota', {
    weekly: weekly ?? unknown,
    session: session ?? unknown,
  });
  return (
    <span className="text-[13px] tabular-nums text-foreground/80" title={description}>
      <span aria-hidden="true" dir="ltr" className="inline-block whitespace-nowrap">
        {`W ${weekly ?? '—'} - C ${session ?? '—'}`}
      </span>
      <span className="sr-only">{description}</span>
      {quota?.stale && <span className="ms-1">{t('credentialGrants.switcher.stale')}</span>}
    </span>
  );
}
