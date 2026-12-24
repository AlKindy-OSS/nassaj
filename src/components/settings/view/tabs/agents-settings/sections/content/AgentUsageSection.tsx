/**
 * AgentUsageSection — قسم «حدود الاستخدام» داخل تبويب الحساب لكل هارنس.
 *
 * المصادر الموجودة في الباك-إند:
 *  • claude  → خدمة منفصلة (useClaudeUsage / GET /api/providers/claude/usage)
 *  • codex / glm → /api/providers/:provider/quota (QUOTA_WINDOW_PROVIDERS)
 *  • بقية المزوّدات → لا مصدر، رسالة محايدة
 *
 * القاعدة: كلا الـhook يُستدعيان دائماً (rules of hooks) والـenabled يوقفهما.
 */
import { AlertCircle, Gauge, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ReceivedGrant } from '../../../../../hooks/useCredentialGrants';
import { isolateBidi } from '../../../../../../quick-settings-panel/subscriptionHelpers';
import type { AgentProvider } from '../../../../../types/types';
// T-1822: نفس نقطة النهاية ونفس الاعتماد — آمن للدمج في المخزن المشترك.
import { useClaudeUsageShared as useClaudeUsage } from '../../../../../../quick-settings-panel/hooks/useClaudeUsageShared';
import { useAuth } from '../../../../../../auth/context/AuthContext';
import { useProviderQuota } from '../../../../../../quick-settings-panel/hooks/useProviderQuota';
import {
  clampUtilization,
  formatCreditBalance,
  formatCredits,
  hasDisplayableExtraUsageCredits,
} from '../../../../../../quick-settings-panel/claudeUsageHelpers';
import {
  resolveCreditDisplay,
  resolveWindowLength,
} from '../../../../../../quick-settings-panel/providerQuotaHelpers';
import {
  CLAUDE_WINDOW_CYCLE_MS,
  windowSecondsToCycleMs,
} from '../../../../../../quick-settings-panel/cycleElapsed';
import ClaudeUsageBar from '../../../../../../quick-settings-panel/view/ClaudeUsageBar';
import SettingsSection from '../../../../SettingsSection';

/** المزوّدات التي يدعمها /api/providers/:provider/quota في الباك-إند. */
const QUOTA_WINDOW_PROVIDERS = new Set<string>(['codex', 'glm']);

/** نوافذ حساب Claude المعروضة — نفس ترتيب ClaudeUsageSection. */
const CLAUDE_WINDOWS = [
  { key: 'session', labelKey: 'claudeUsage.windows.session' },
  { key: 'weeklyAllModels', labelKey: 'claudeUsage.windows.weeklyAllModels' },
  { key: 'weeklySonnet', labelKey: 'claudeUsage.windows.weeklySonnet' },
  { key: 'weeklyOpus', labelKey: 'claudeUsage.windows.weeklyOpus' },
] as const;

type AgentUsageSectionProps = {
  agent: AgentProvider;
  grant?: ReceivedGrant;
  resolving?: boolean;
  unavailable?: boolean;
  /** ADR-273: an extra key is the default. The limits read here are the subscription's, never its own. */
  extraKeyName?: string;
};

/**
 * يعرض نوافذ استخدام الهارنس المحدَّد.
 * يُدمج مباشرةً في تبويب الحساب (account) في AgentCategoryContentSection.
 */
export default function AgentUsageSection({ agent, grant, resolving, unavailable, extraKeyName }: AgentUsageSectionProps) {
  const { t, i18n } = useTranslation('settings');
  const { user } = useAuth();

  const isClaudeAgent = agent === 'claude';
  const isQuotaProvider = QUOTA_WINDOW_PROVIDERS.has(agent);

  /* كلا الـhook يُستدعيان غير مشروطَين — الـenabled يوقف الجلب فقط */
  const ready = !resolving && !unavailable && extraKeyName === undefined;
  const claudeUsage = useClaudeUsage(isClaudeAgent && ready, user?.id);
  const providerQuota = useProviderQuota(agent, null, isQuotaProvider && ready);
  const source = isClaudeAgent
    ? claudeUsage.status === 'success' && claudeUsage.data.source
    : providerQuota.status === 'success' && providerQuota.data.credentialSource;
  const status = (isClaudeAgent ? claudeUsage : providerQuota).status;
  const mismatch = status === 'success' && (!source || (grant
    ? source.kind !== 'grant' || source.ownerUserId !== grant.ownerUserId
    : source.kind !== 'own'));
  const codexCreditsRaw =
    agent === 'codex' && providerQuota.status === 'success'
      ? providerQuota.data.extraUsageCredits
      : undefined;
  const codexCreditDisplay = resolveCreditDisplay(codexCreditsRaw);
  const hasCodexCredits = codexCreditDisplay.kind !== 'hidden';
  const hasProviderUsageData =
    providerQuota.status === 'success' && (providerQuota.windows.length > 0 || hasCodexCredits);

  if (extraKeyName !== undefined) {
    return (
      <SettingsSection title={t('agentUsage.title')} icon={Gauge}>
        <p role="status" className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {t('credentialGrants.named.extraInUse', { name: isolateBidi(extraKeyName) })}
        </p>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      title={t('agentUsage.title')}
      /* أيقونة القسم: كان هذا وحده من أقسام تبويب الحساب الثلاثة بلا أيقونة،
         فبدا عنوانه من عائلةٍ أخرى وإن طابق مقاسَ جارَيه (‏T-1700). */
      icon={Gauge}
      description={(isClaudeAgent || isQuotaProvider) && (
        <span role="status" className="[overflow-wrap:anywhere]">
          {resolving || unavailable ? null : grant
            ? t('agentUsage.shared', { name: isolateBidi(grant.ownerUsername) })
            : t('agentUsage.own')}
        </span>
      )}
    >
      {(isClaudeAgent || isQuotaProvider) && (unavailable || mismatch) && (
        <p role="alert" className="text-sm text-destructive">{t('agentUsage.unverified')}</p>
      )}
      {(isClaudeAgent || isQuotaProvider) && !unavailable && !mismatch &&
        (resolving || status === 'idle' || status === 'loading') && (
        <div role="status" className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {t('agentUsage.updating')}
        </div>
      )}
      {/* ───── Claude ───── */}
      {isClaudeAgent && ready && !mismatch && (
        <>
          {claudeUsage.status === 'error' && (
            <div className="flex items-start gap-2 rounded-lg bg-destructive/5 p-3 text-sm text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t('claudeUsage.error')}</span>
            </div>
          )}

          {claudeUsage.status === 'success' && (
            <div className="space-y-4">
              {CLAUDE_WINDOWS.map(({ key, labelKey }) => {
                const win = claudeUsage.data[key];
                if (!win) return null;
                return (
                  <ClaudeUsageBar
                    key={key}
                    label={t(labelKey)}
                    utilization={win.utilization}
                    resetsAt={win.resetsAt}
                    cycleMs={CLAUDE_WINDOW_CYCLE_MS[key]}
                  />
                );
              })}

              {hasDisplayableExtraUsageCredits(claudeUsage.data.extraUsage) && (
                <div className="space-y-1 border-t border-border pt-3">
                  <ClaudeUsageBar
                    label={t('claudeUsage.windows.extraUsage')}
                    utilization={claudeUsage.data.extraUsage.utilization}
                    resetsAt={null}
                  />
                  <p className="text-sm text-muted-foreground">
                    {t('claudeUsage.extraUsageDetail', {
                      used: formatCredits(
                        claudeUsage.data.extraUsage.usedCredits,
                        claudeUsage.data.extraUsage.currency,
                        i18n.language,
                      ),
                      limit: formatCredits(
                        claudeUsage.data.extraUsage.monthlyLimit,
                        claudeUsage.data.extraUsage.currency,
                        i18n.language,
                      ),
                    })}
                  </p>
                </div>
              )}

              {claudeUsage.data.stale && (
                <p className="text-sm text-muted-foreground">{t('claudeUsage.stale')}</p>
              )}
            </div>
          )}
        </>
      )}

      {/* ───── Codex / GLM ───── */}
      {isQuotaProvider && ready && !mismatch && (
        <>
          {providerQuota.status === 'error' && (
            <div className="flex items-start gap-2 rounded-lg bg-destructive/5 p-3 text-sm text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t('claudeUsage.error')}</span>
            </div>
          )}

          {/* لا مصدر لهذا المزوّد أو نوافذ منتهية */}
          {(providerQuota.status === 'none' ||
            (providerQuota.status === 'success' && !hasProviderUsageData)) && (
            <p className="py-2 text-sm text-muted-foreground/80">
              {t('agentUsage.noData')}
            </p>
          )}

          {hasProviderUsageData && providerQuota.status === 'success' && (
            <div className="space-y-4">
              {providerQuota.windows.map((win) => {
                const length = resolveWindowLength(win.windowSeconds);
                const label = length
                  ? t(`providerQuota.length.${length.kind}`, {
                      value: length.value,
                      defaultValue: win.key,
                    })
                  : t('providerQuota.windowGeneric');
                return (
                  <ClaudeUsageBar
                    key={win.key}
                    label={label}
                    utilization={clampUtilization(win.usedPercent)}
                    resetsAt={win.resetsAt}
                    cycleMs={windowSecondsToCycleMs(win.windowSeconds)}
                  />
                );
              })}

              {hasCodexCredits && (
                <div className="space-y-1 border-t border-border pt-3">
                  <p className="text-sm font-medium text-foreground">
                    {t('agentUsage.codexExtraCredits')}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {codexCreditDisplay.kind === 'unlimited'
                      ? t('agentUsage.unlimited')
                      : t('agentUsage.creditUnits', {
                          formattedCount: formatCreditBalance(
                            codexCreditDisplay.kind === 'amount' ? codexCreditDisplay.value : 0,
                            i18n.language,
                          ),
                        })}
                  </p>
                </div>
              )}

              {providerQuota.plan && (
                <p className="text-sm text-muted-foreground">
                  {t('providerQuota.plan', { plan: providerQuota.plan })}
                </p>
              )}
            </div>
          )}
        </>
      )}

      {/* ───── بقية المزوّدات بلا مصدر حصّة ───── */}
      {!isClaudeAgent && !isQuotaProvider && (
        <p className="py-2 text-sm text-muted-foreground/80">
          {t('agentUsage.noData')}
        </p>
      )}
    </SettingsSection>
  );
}
