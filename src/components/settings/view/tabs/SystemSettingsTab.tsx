import { Cog } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../../../auth';
import SettingsSection from '../SettingsSection';

import PrestageSettingsSection from './PrestageSettingsSection';
import HarnessUpdatesSection from './HarnessUpdatesSection';
import HarnessAvailabilitySection from './HarnessAvailabilitySection';
import CodexTransportSection from './CodexTransportSection';
import PeerRelayBudgetSection from './PeerRelayBudgetSection';
import TmpfsCapSection from './TmpfsCapSection';
import StoragePolicySection from './StoragePolicySection';
import PermissionFencesSection from './PermissionFencesSection';
import ModelRedactionSection from './ModelRedactionSection';

/**
 * قيد الدور مطابقٌ لـ`CommandBoardSettingsTab`: بوّابة هنا (`return null`) وفي
 * `Settings.tsx` (شرط الرسم) وفي `settingsUrl.canOpenSettingsTab` (الروابط
 * العميقة) — الثلاثة معاً لا واحدة منها بمفردها.
 */
type SystemSettingsTabProps = {
  /** B-1076 — معرّف جلسةٍ يفلتر قائمة حجوب الصلاحيات حين يصل من بطاقة صادر. */
  fenceFilter?: string;
};

export default function SystemSettingsTab({ fenceFilter }: SystemSettingsTabProps) {
  const { t } = useTranslation('settings');
  const { user } = useAuth();

  if (user?.role !== 'owner') return null;

  return (
    <SettingsSection
      level="page"
      icon={Cog}
      tone="info"
      title={t('systemSettings.title', { defaultValue: 'النظام' })}
      description={t('systemSettings.description', {
        defaultValue: 'إعدادات المالك لتحديثات نسّاج والتخزين وحجوب الصلاحيات على مستوى الخادم.',
      })}
    >
      <div className="space-y-8">
        <PrestageSettingsSection viewerRole={user?.role} />
        <HarnessUpdatesSection />
        {/* ADR-258: the owner's switch sits in the agent update center. */}
        <HarnessAvailabilitySection />
        {/* B-2038: the Codex transport switch sits next to the harness switch. */}
        <CodexTransportSection />
        <PeerRelayBudgetSection viewerRole={user?.role} />
        <TmpfsCapSection />
        <StoragePolicySection />
        <ModelRedactionSection />
        <PermissionFencesSection fenceFilter={fenceFilter} />
      </div>
    </SettingsSection>
  );
}
