import { AlertTriangle, Share2, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../../../../../../auth';
import SettingsCard from '../../../../SettingsCard';
import SettingsGroup from '../../../../SettingsGroup';
import SettingsSection from '../../../../SettingsSection';
import {
  agentToGrantProvider,
  type useCredentialGrants,
} from '../../../../../hooks/useCredentialGrants';
import { useGrantQuotas } from '../../../../../hooks/useGrantQuotas';
import type { NamedCredentials } from '../../../../../hooks/useNamedCredentials';
import type { AgentProvider } from '../../../../../types/types';

import { CREDENTIAL_GRANTS_SECTION_ID } from './credentialGrantsAnchor';
import GranteePicker from './GranteePicker';
import GrantUsageLog from './GrantUsageLog';
import { GrantorModeBadge, GrantUsage } from './GrantorBadges';
import LeftoverKeys from './LeftoverKeys';
import NamedCredentialsSection, { CredentialsSkeleton } from './NamedCredentialsSection';

type CredentialGrantsSectionProps = {
  agent: AgentProvider;
  grants: ReturnType<typeof useCredentialGrants>;
  onSelected?: () => void;
};

type AccountCredentialsProps = CredentialGrantsSectionProps & {
  /** Owned by the Account tab: the usage section above depends on it too. */
  named: NamedCredentials;
};

/**
 * Credential sharing for ONE provider, on that provider's own Account tab
 * (T-1675 / ADR-152). Isolation is the base; every member decides for THEIR OWN
 * credential.
 *
 *   • "Shared with you" (only when someone offered me theirs): a radio between
 *     my own credential and each offered one, plus a one-line note while an
 *     offered one is in use.
 *   • "Your credential": a combobox field — click or type to list the other
 *     members, pick one to add — with the members it is shared with as
 *     removable chips beneath it. Adding and removing apply at once (owner
 *     decision 2026-09-10: no extra step).
 *
 * Saves on change; the server answers with the fresh picture.
 */
function PrimaryGrants({ agent, grants, onSelected }: CredentialGrantsSectionProps) {
  const { t } = useTranslation('settings');
  const { user } = useAuth();
  const provider = agentToGrantProvider(agent);
  const { overview, loading, saving, error, setGrantees, selectGrant } = grants;
  const received = overview.received.filter((g) => g.provider === provider);
  const quotas = useGrantQuotas(provider, user?.id, received);
  if (!provider || !user) {
    return null;
  }

  const given = overview.given.filter((g) => g.provider === provider);
  // ADR-248 Decision 10: the consent text for a Claude grant follows the server switch.
  const ownDirMode = provider === 'claude' && overview.claudeGrantOwnDir;
  const inUse = received.find((g) => g.inUse) ?? null;
  const busy = loading || saving;

  const switchTo = async (owner: number | null) => {
    if (await selectGrant(provider, owner)) onSelected?.();
  };

  return (
    // `anchorId`: the target of "ask a member to share" (CREDENTIAL_NOT_LINKED, T-2083).
    <SettingsSection
      title={t('credentialGrants.heading')}
      icon={Share2}
      level="section"
      anchorId={CREDENTIAL_GRANTS_SECTION_ID}
    >
      {/* `space-y-4` بين كتلتَي القسم — نفس الإيقاع الذي تفصل به بطاقةُ الاتصال
          كتلَها (‏T-1700)، بدل `space-y-5` التي كانت تفرد هذا القسم وحده. */}
      <div className="space-y-4" aria-busy={saving}>
        {received.length > 0 && (
          <fieldset className="space-y-2">
            <legend className="text-[15px] font-medium leading-relaxed text-foreground">
              {t('credentialGrants.received.title')}
            </legend>
            {inUse && (
              <SettingsCard tone="warning">
                <div className="flex items-start gap-2 text-[13px] leading-relaxed text-warning">
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
                  <p>{t(ownDirMode ? 'credentialGrants.received.inUseOwnDir' : 'credentialGrants.received.inUse',
                    { owner: inUse.ownerUsername })}</p>
                </div>
              </SettingsCard>
            )}
            <SettingsGroup as="ul">
              <li>
                <label className="flex min-h-10 cursor-pointer items-center gap-3 py-2 text-sm text-foreground">
                  <input
                    type="radio"
                    name={`credential-grant-use-${provider}`}
                    className="h-4 w-4 shrink-0"
                    checked={inUse === null}
                    disabled={busy}
                    onChange={() => { void switchTo(null); }}
                  />
                  <UserRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>{t('credentialGrants.received.ownOption')}</span>
                </label>
              </li>
              {received.map((grant) => (
                <li key={grant.ownerUserId}>
                  <label className="flex min-h-10 cursor-pointer items-center gap-3 py-2 text-sm text-foreground">
                    <input
                      type="radio"
                      name={`credential-grant-use-${provider}`}
                      className="h-4 w-4 shrink-0"
                      checked={grant.inUse}
                      disabled={busy}
                      onChange={() => { void switchTo(grant.ownerUserId); }}
                    />
                    <Share2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="[overflow-wrap:anywhere]">
                        {t('credentialGrants.received.grantOption', { owner: grant.ownerUsername })}
                      </span>
                      <GrantorModeBadge mode={grant.grantorLinkMode} />
                      <GrantUsage quota={quotas.get(grant.ownerUserId)} />
                    </span>
                  </label>
                </li>
              ))}
            </SettingsGroup>
          </fieldset>
        )}

        <GranteePicker
          title={t('credentialGrants.given.title')}
          note={ownDirMode ? t('credentialGrants.given.ownDirNote') : null}
          members={overview.members}
          grantees={given}
          loading={loading}
          saving={saving}
          disabled={busy}
          onChange={(userIds) => { void setGrantees(provider, userIds); }}
        />

        {/* T-2159: under the grants I gave, who actually ran on my subscription. */}
        {given.length > 0 && <GrantUsageLog provider={provider} />}

        {error && (
          <p role="alert" className="text-[13px] leading-relaxed text-danger">{error}</p>
        )}
      </div>
    </SettingsSection>
  );
}

/**
 * The section of one agent: the member's named credentials where the server has them on
 * (ADR-273 P2), else the one-credential screen above. Neither shows before the answer.
 */
export default function CredentialGrantsSection({ agent, grants, named, onSelected }: AccountCredentialsProps) {
  const { user } = useAuth();
  const provider = agentToGrantProvider(agent);
  if (!provider || !user) return null;
  if (named.phase === 'loading') return <CredentialsSkeleton />;
  if (named.phase === 'off') {
    return (
      <div className="space-y-8">
        <PrimaryGrants agent={agent} grants={grants} onSelected={onSelected} />
        <LeftoverKeys named={named} vendors={[{ unit: provider }]} />
      </div>
    );
  }
  return (
    <NamedCredentialsSection
      provider={provider}
      named={named}
      claudeGrantOwnDir={grants.overview.claudeGrantOwnDir}
      onDefaultChanged={() => {
        void grants.refresh();
        onSelected?.();
      }}
    />
  );
}
