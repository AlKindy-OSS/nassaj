/**
 * HarnessSetupStep — onboarding step for the owner only (T-2237): which agents
 * are enabled on this server, and which one starts new chats. Same rules as
 * the settings section; saved once when the owner presses Next.
 */
import { Loader2, Power } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../../../shared/harness-availability.contract';
import { sortByHarnessOrder } from '../../../../../shared/harnessOrder';
import HarnessChoiceList from '../../../harness-choice/HarnessChoiceList';
import type { HarnessSetupChoice } from '../../../harness-choice/useHarnessSetupChoice';

/** The rows in the one harness order (`shared/harnessOrder.ts`). */
const HARNESS_ROWS = sortByHarnessOrder(OWNER_TOGGLEABLE_HARNESS_IDS);

type HarnessSetupStepProps = {
  setup: HarnessSetupChoice;
};

export default function HarnessSetupStep({ setup }: HarnessSetupStepProps) {
  const { t } = useTranslation('common');
  return (
    <div className="space-y-6">
      <div className="mb-8 text-center">
        <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
          <Power className="h-8 w-8 text-primary" aria-hidden="true" />
        </div>
        <h2 className="mb-2 text-2xl font-bold text-foreground">{t('onboarding.harnesses.title')}</h2>
        <p className="text-muted-foreground">{t('onboarding.harnesses.description')}</p>
      </div>

      {setup.awaitingFirstAnswer ? (
        <div role="status" className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>{t('status.loading', { defaultValue: 'Loading...' })}</span>
        </div>
      ) : (
        <HarnessChoiceList
          ids={HARNESS_ROWS}
          enabled={setup.choice.enabled}
          defaultHarness={setup.choice.defaultHarness}
          legend={t('onboarding.harnesses.legend')}
          busy={setup.saving}
          onDefaultChange={setup.chooseDefault}
          onToggle={setup.toggle}
          offRefusalOf={setup.offRefusalOf}
        />
      )}

      <p className="text-center text-sm text-muted-foreground">{t('onboarding.harnesses.footerNote')}</p>
    </div>
  );
}
