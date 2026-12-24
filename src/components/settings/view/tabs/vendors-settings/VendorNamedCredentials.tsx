import { KeyRound } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { COMPANY_NAME } from '../../../../../../shared/vendors';
import type { GrantProvider } from '../../../hooks/useCredentialGrants';
import { useNamedCredentials, type NamedCredentials } from '../../../hooks/useNamedCredentials';
import SettingsSection from '../../SettingsSection';
import LeftoverKeys from '../agents-settings/sections/content/LeftoverKeys';
import { CredentialLists, CredentialsBody } from '../agents-settings/sections/content/NamedCredentialsSection';

/** Units with extra keys but no agent page, under the company names of the cards above. */
const VENDOR_UNITS: ReadonlyArray<{ unit: GrantProvider; company: string }> = [
  { unit: 'kimi', company: COMPANY_NAME.moonshot },
  { unit: 'glm', company: COMPANY_NAME.zai },
  { unit: 'deepseek', company: COMPANY_NAME.deepseek },
];

function VendorCredentials({ unit, company, named }: { unit: GrantProvider; company: string; named: NamedCredentials }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="space-y-3">
      <h4 id={titleId} className="text-[15px] font-medium leading-relaxed text-foreground"><bdi>{company}</bdi></h4>
      <CredentialLists provider={unit} named={named} underVendor />
    </section>
  );
}

/**
 * ADR-273 P2: a member's extra Kimi, GLM and DeepSeek keys, one list per vendor, with the
 * lists of the agent pages. While the feature is off, only keys left from before, to delete.
 */
export default function VendorNamedCredentials() {
  const { t } = useTranslation('settings');
  const named = useNamedCredentials(true);
  if (named.phase === 'loading') return null;
  if (named.phase === 'off') return <LeftoverKeys named={named} vendors={VENDOR_UNITS} />;
  return (
    <SettingsSection
      title={t('credentialGrants.named.vendorHeading')} icon={KeyRound}
      description={named.phase === 'on' ? t('credentialGrants.named.vendorIntro') : undefined}
    >
      <CredentialsBody named={named}>
        {VENDOR_UNITS.map((vendor) => <VendorCredentials key={vendor.unit} {...vendor} named={named} />)}
      </CredentialsBody>
    </SettingsSection>
  );
}
