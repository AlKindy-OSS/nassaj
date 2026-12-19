import { Loader2 } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { isProviderGloballyDisabled } from '../../../../../shared/disabledProviders';
import { sortByHarnessOrder } from '../../../../../shared/harnessOrder';
import {
  isHarnessOffered,
  refreshHarnessAvailability,
  useHarnessAvailabilitySnapshot,
} from '../../../../stores/harnessAvailabilityStore';
import type { ActiveBodyProvider } from '../../../../types/app';
import type { ProviderAuthStatusMap } from '../../../provider-auth/types';

import AgentConnectionCard from './AgentConnectionCard';

type AgentConnectionsStepProps = {
  providerStatuses: ProviderAuthStatusMap;
  onOpenProviderLogin: (provider: ActiveBodyProvider) => void;
};

/** Cards in the one harness order (`shared/harnessOrder.ts`). */
export const providerCards = sortByHarnessOrder([
  {
    provider: 'claude' as const,
    title: 'Claude Code',
    connectedClassName: 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800',
    iconContainerClassName: 'bg-blue-100 dark:bg-blue-900/30',
    loginButtonClassName: 'bg-blue-600 hover:bg-blue-700',
  },
  {
    provider: 'codex' as const,
    title: 'OpenAI Codex',
    connectedClassName: 'bg-muted border-border',
    iconContainerClassName: 'bg-muted',
    loginButtonClassName: 'bg-gray-800 hover:bg-gray-900 dark:bg-gray-700 dark:hover:bg-gray-600',
  },
  {
    provider: 'antigravity' as const,
    title: 'Antigravity (agy)',
    connectedClassName: 'bg-orange-50 dark:bg-orange-900/20 border-orange-200 dark:border-orange-800',
    iconContainerClassName: 'bg-orange-100 dark:bg-orange-900/30',
    loginButtonClassName: 'bg-orange-600 hover:bg-orange-700',
  },
  {
    provider: 'opencode' as const,
    title: 'OpenCode',
    connectedClassName: 'bg-muted border-border',
    iconContainerClassName: 'bg-muted',
    loginButtonClassName: 'bg-zinc-800 hover:bg-zinc-900 dark:bg-zinc-700 dark:hover:bg-zinc-600',
  },
], (card) => card.provider);

export default function AgentConnectionsStep({
  providerStatuses,
  onOpenProviderLogin,
}: AgentConnectionsStepProps) {
  const { t } = useTranslation('common');
  const { enabled, source, error } = useHarnessAvailabilitySnapshot();
  // Onboarding renders before AppContent, the store's other reader (B-2050):
  // read the owner's switch here and hold the cards until an answer (live or
  // cached) exists, so a switched-off harness never flashes a login card. A
  // failed first read falls back to the store's documented default.
  const awaitingFirstAnswer = source === 'initial' && error === null;

  useEffect(() => {
    void refreshHarnessAvailability();
  }, []);

  return (
    <div className="space-y-6">
      <div className="mb-6 text-center">
        <h2 className="mb-2 text-2xl font-bold text-foreground">
          {t('onboarding.agents.title', { defaultValue: 'Connect Your AI Agents' })}
        </h2>
        <p className="text-muted-foreground">
          {t('onboarding.agents.subtitle', {
            defaultValue: 'Login to one or more AI coding assistants. All are optional.',
          })}
        </p>
      </div>

      {awaitingFirstAnswer ? (
        <div role="status" className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>{t('status.loading', { defaultValue: 'Loading...' })}</span>
        </div>
      ) : (
        <div className="space-y-3">
          {/* Globally disabled providers (T-864) and harnesses the owner turned
              off (ADR-258) get no onboarding login card. */}
          {providerCards
            .filter((providerCard) => !isProviderGloballyDisabled(providerCard.provider))
            .filter((providerCard) => isHarnessOffered(providerCard.provider, enabled))
            .map((providerCard) => (
            <AgentConnectionCard
              key={providerCard.provider}
              provider={providerCard.provider}
              title={providerCard.title}
              status={providerStatuses[providerCard.provider]}
              connectedClassName={providerCard.connectedClassName}
              iconContainerClassName={providerCard.iconContainerClassName}
              loginButtonClassName={providerCard.loginButtonClassName}
              onLogin={() => onOpenProviderLogin(providerCard.provider)}
            />
          ))}
        </div>
      )}

      <div className="pt-2 text-center text-sm text-muted-foreground">
        <p>
          {t('onboarding.agents.footerNote', {
            defaultValue: 'You can configure these later in Settings.',
          })}
        </p>
      </div>
    </div>
  );
}
