import { Share2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tooltip } from '../../../../shared/view/ui';
// T-1822: استبدال useClaudeUsage بالمخزن المشترك لتجنّب مضاعفة الطلبات.
import { useClaudeUsageShared as useClaudeUsage } from '../../../quick-settings-panel/hooks/useClaudeUsageShared';
import { useAuth } from '../../../auth/context/AuthContext';
import {
  clampUtilization,
  formatClaudeExtraBadgeText,
  formatClaudeExtraDetailAmounts,
  formatCreditBalance,
  formatPercent,
  formatResetTime,
  resolveClaudeExtraUsageDisplay,
  usageBarColorClass,
  usageTextColorClass,
} from '../../../quick-settings-panel/claudeUsageHelpers';
import type { ClaudeUsage } from '../../../quick-settings-panel/claudeUsageTypes';
import {
  getProviderCapabilities,
  getProviderDisplayName,
} from '../../../chat/constants/providerCapabilities';
// المزوّد العام كاحتياط حين لا توجد جلسة مفتوحة — لئلاّ تسقط القيمة على 'claude'
// افتراضياً فتُعرض حصّة كلود مع منتقٍّ غير كلود.
import {
  useSelectedActiveModel,
  useSelectedEngineProvider,
  useSelectedProvider,
} from '../../../../stores/selectedProviderStore';
import { useProviderCycles } from '../../../quick-settings-panel/hooks/useProviderCycles';
import { useCycleCountdown } from '../../../quick-settings-panel/hooks/useCycleCountdown';
import { useCycleElapsedResolver } from '../../../quick-settings-panel/hooks/useCycleElapsed';
import {
  CLAUDE_WINDOW_CYCLE_MS,
  windowSecondsToCycleMs,
} from '../../../quick-settings-panel/cycleElapsed';
import { isolateBidi } from '../../../quick-settings-panel/subscriptionHelpers';
import { usageSourceLabel } from '../../../credential-switch/claudeCredentialOptions';
import { useAnthropicApiSpend } from '../../../quick-settings-panel/hooks/useAnthropicApiSpend';
import {
  quotaCountdownParts,
  selectActiveQuotaBlock,
} from '../../../quick-settings-panel/quotaBlockHelpers';
import { useProviderQuota } from '../../../quick-settings-panel/hooks/useProviderQuota';
import {
  looksLikeAnthropicModel,
  resolveCreditDisplay,
  resolveWindowLength,
  shouldSuppressOnProviderWindowsLoading,
} from '../../../quick-settings-panel/providerQuotaHelpers';

import ApiSpendBadge from './ApiSpendBadge';
import QuotaErrorBadge from './QuotaErrorBadge';

// ---------------------------------------------------------------------------
// Window definitions — order determines display order.
// ---------------------------------------------------------------------------
type WindowKey = keyof Pick<
  ClaudeUsage,
  'session' | 'weeklyAllModels' | 'weeklySonnet' | 'weeklyOpus'
>;

const WINDOWS: { letter: string; key: WindowKey }[] = [
  { letter: 'C', key: 'session' },
  { letter: 'W', key: 'weeklyAllModels' },
  { letter: 'S', key: 'weeklySonnet' },
  { letter: 'O', key: 'weeklyOpus' },
];

// ---------------------------------------------------------------------------
// HeaderUsageIndicator
// ---------------------------------------------------------------------------
interface HeaderUsageIndicatorProps {
  /**
   * مزوّد الجلسة المفتوحة حالياً (selectedSession?.__provider). أشرطة C/W/S/O
   * بيانات حساب Claude حصراً، فتُحجَب حين الجلسة ليست claude بدل عرضها موسومة
   * (تعديل على T-5/T-904).
   *
   * وما كان مسجَّلاً في T-905 من أن «لا بديل headless لحصص كودكس» **منقوضٌ
   * بجولة توثيق 2026-07-30**: لكودكس وglm نقطتا حصّة رسميتان تُقرآن خادمياً،
   * فيعرض كلٌّ منهما نوافذه (`surface: 'provider-windows'`).
   *
   * قد يكون `null`/`undefined` حين لا جلسة مفتوحة (أو جلسة جديدة قبل ختمها)،
   * وحينها يُعتمد المزوّد العام من المنتقي بدلاً منه.
   */
  sessionProvider?: string | null;
}

export default function HeaderUsageIndicator({ sessionProvider }: HeaderUsageIndicatorProps) {
  const { i18n, t } = useTranslation('settings');
  const { user } = useAuth();
  // النمط الكانوني في التطبيق: مزوّد الجلسة المفتوحة أولاً، وإلا المنتقي العام
  // (ChatInterface.tsx / useChatProviderState). بلا هذا الاحتياط كانت القيمة
  // تسقط على 'claude' افتراضياً داخل getProviderCapabilities عند غياب الجلسة،
  // فتظهر حصّة كلود مع منتقٍّ غير كلود.
  const globalProvider = useSelectedProvider();
  // محور المحرّك يتقدّم على محور الجسم في كل ما يتعلّق بالحصّة (‏ADR-037):
  // جلسة جسمها `claude` ومحرّكها `glm` تُفوتَر توكنزها على z.ai لا على اشتراك
  // Anthropic، فعرض C/W/S/O عليها رقمٌ لا علاقة له بما يُستهلك (بلاغ المالك
  // 2026-07-30 بلقطة: «C 0% W 0%» على جلسة تعمل على glm-5.2).
  const engineProvider = useSelectedEngineProvider();
  const effectiveProvider = engineProvider ?? sessionProvider ?? globalProvider;
  const quota = getProviderCapabilities(effectiveProvider).quota;
  // النموذج الفعّال: الدليل المستقلّ عن الجهاز على محور المحرّك. ختم المحرّك
  // أعلاه محليّ لكل متصفّح (لا يُحفَظ خادمياً)، فالمالك على جهاز آخر لا ختم
  // عنده — والنموذج يصله من الخادم فيحسم المورّد هناك (`resolveModelVendor`).
  const activeModel = useSelectedActiveModel();

  // Visible at every viewport width; the header's own overflow handles narrow
  // screens. The retired tabs display "hidden" mode no longer suppresses it (T-2207).

  // المزوّد غير الكلودي: دورة التجديد بدل الصمت — بشرط أن يرسل الخادم صفّاً
  // بمرساة مُكتشَفة/يدوية. الهوك هنا ليس `useSubscriptionCosts`: هذا لا يقرأ
  // سجلاً واحداً (‏742ms بارداً/‏0ms دافئاً مقابل ~14ث)، وهو الشرط الذي جعل
  // وصلَ سطحٍ دائم الظهور مقبولاً أصلاً. ولا مبلغ في أي فرع — العقد لا يحمله.
  // نوافذ المزوّد أولاً (المصدر الرسمي عنده)، ودورة التجديد ملاذاً حين يتعذّر
  // ذلك المصدر — وهي حالةٌ واقعية قِستُها: توكن كودكس المعزول لهذا الحساب
  // منتهٍ منذ 2026-07-21، فالنداء الحيّ 401 ⇒ يظهر «↻ 12ي» من المرساة
  // المُكتشَفة بدل الصمت. ولا رقم مختلق في أيّ من الحالتين.
  // نحاول المصدر الرسمي لأي مزوّد له سطح — بما فيه جسم `claude` حين يحمل
  // نموذجاً لمورّد آخر (فيرد الخادم بمورّد ذلك النموذج). و`none` وحده لا يُحاول.
  const wantsWindows =
    quota.surface === 'provider-windows' ||
    (quota.surface === 'claude-windows' && Boolean(activeModel));
  const wantsCycle = quota.surface === 'cycle' || quota.surface === 'provider-windows';
  const providerQuota = useProviderQuota(effectiveProvider, activeModel, wantsWindows);
  const quotaWindows = providerQuota.windows;
  // سطح الدورة الخالص لا ينتظر مصدراً غير موجود. أمّا provider-windows فلا
  // يسقط إلى الدورة حتى يُحسم الطلب: none/error، أو success بلا نافذة صالحة
  // (ومنها حمولة كل نوافذها منتهية). idle/loading يبقيان صامتين لمنع الوميض.
  const cycleFallbackResolved =
    quota.surface === 'cycle' ||
    (quota.surface === 'provider-windows' &&
      (providerQuota.status === 'none' ||
        providerQuota.status === 'error' ||
        providerQuota.status === 'anthropic' ||
        (providerQuota.status === 'success' && quotaWindows.length === 0)));
  // نوافذ حساب Claude تُعرض حين: الواصف يقول claude، **و**لا محرّك مختوم،
  // **و**لم يُثبِت الخادم أن النموذج الفعّال يُفوتَر على مورّد آخر. وحين يكون
  // النموذج معروفاً ننتظر حكم الخادم بدل عرض رقمٍ قد يكون لحسابٍ آخر —
  // الصمت لحظةً أصدق من نسبة تخصّ اشتراكاً لا يُستهلك منه شيء.
  // (B-fix4: لا تفاؤل خلال loading/idle لنماذج مُحدَّدة غير Anthropic — glm وما شابه).
  const claudeWindowsAllowed =
    quota.isClaudeAccount &&
    engineProvider === null &&
    (!activeModel || providerQuota.isAnthropic || looksLikeAnthropicModel(activeModel));

  // Hooks must run unconditionally (rules-of-hooks); gate the hook's argument
  // so it stops polling when Claude windows don't apply, instead of gating the
  // call site. **يجب أن يأتي بعد `claudeWindowsAllowed`**: النسخة الأولى نادته
  // قبل تعريفه فسقط typecheck — والترتيب هنا شرطُ صحّة لا ذوقاً.
  // qa-critic (T-1858, جولة 2): كان يُشغَّل أيضاً حين effectiveProvider==='codex'
  // ليُعرض «رصيد هارنس Claude الإضافي» بجانب رصيد Codex — بشارة «+» غير
  // موسومة تحمل معنيين مختلفين على حساب قد لا يكون حتى حساب Claude. حُصر
  // بـ`claudeWindowsAllowed` (يتضمّن `quota.isClaudeAccount`) كما كان: جلسة
  // Codex تُظهر رصيد Codex فقط.
  const usageState = useClaudeUsage(claudeWindowsAllowed, user?.id);
  // ADR-214: إنفاق Anthropic API للمستخدم نفسه — على محور حصّة Anthropic وحده،
  // وبنفس البوابة: لا طلب على جلسة يُفوتَر استهلاكها على مورّد آخر.
  const apiSpendState = useAnthropicApiSpend(claudeWindowsAllowed, user?.id);
  const cyclesState = useProviderCycles(cycleFallbackResolved);
  const cycle = useCycleCountdown(
    cyclesState.status === 'success' ? cyclesState.rows : null,
    wantsCycle ? effectiveProvider : null,
  );
  // «الآن: اليوم N من 7» — نص الشارة المضغوطة لا يتّسع لعلامة، فيذهب للتلميح وaria.
  const resolveCycleElapsed = useCycleElapsedResolver();

  // T-1191: حصار الحصة يركب نفس حمولة الدورة، فلا طلب إضافي ولا استقصاء.
  // `Date.now()` يُقرأ عند التركيب فقط — لا مؤقّت يُحدّث العدّاد كل ثانية:
  // الدقّة المعروضة يوم/ساعة/دقيقة، ومؤقّتٌ يُعيد التركيب لتغيير رقمٍ يتحرّك
  // مرّة في الساعة كلفةٌ بلا مقابل. يُصحَّح عند أول إعادة تحميل أو تبديل مزوّد.
  const quotaBlock = selectActiveQuotaBlock(
    cyclesState.status === 'success' ? cyclesState.quotaBlocks : null,
    wantsCycle ? effectiveProvider : null,
    Date.now(),
  );

  // ── فرع غير كلود: دورة التجديد أو الصمت ──────────────────────────────────
  // ثلاث حالات تُخفي كلها بصدق (القرار في `providerCycleHelpers` النقية): لا
  // صفّ لهذا المزوّد (غير مُصادَق عليه أو أخفاه المالك)، أو مرساة
  // `unknown`/`derived` (شهر تقويمي مفترَض ⇒ موعدٌ مختلق لو عُرض)، أو دورة
  // انتهت قبل أن يُحدَّث الجلب. الخطأ يُظهر الشارة المخصّصة لا شارة الدورة.
  // idle/loading يبقيان صامتَين بواسطة `shouldSuppressOnProviderWindowsLoading`.
  if (!claudeWindowsAllowed) {
    // ── نوافذ المزوّد (نسبة مستهلكة + أفق التصفير) ──────────────────────────
    const creditDisplay = resolveCreditDisplay(
      providerQuota.status === 'success' ? providerQuota.data?.extraUsageCredits : undefined,
    );
    const extraCreditsLabel =
      creditDisplay.kind === 'unlimited'
        ? t('agentUsage.unlimited')
        : creditDisplay.kind === 'amount'
          ? t('agentUsage.creditUnits', {
              formattedCount: isolateBidi(formatCreditBalance(creditDisplay.value, i18n.language)),
            })
          : creditDisplay.kind === 'zero'
            ? t('agentUsage.creditUnits', {
                formattedCount: isolateBidi(formatCreditBalance(0, i18n.language)),
              })
            : null;

    if (quotaWindows.length > 0 || creditDisplay.kind !== 'hidden') {
      return (
        <div
          className="flex flex-shrink-0 select-none items-center gap-3"
          aria-label={t('providerQuota.title')}
        >
          {quotaWindows.map((window) => {
            const used = clampUtilization(window.usedPercent);
            const percent = formatPercent(used, i18n.language);
            const horizonText = t(`providerQuota.horizon.${window.horizon.unit}`, {
              count: window.horizon.value,
              value: window.horizon.value,
            });
            // الشارة تحمل **طول النافذة** (5س/أسبوع/شهر) لا موعد تصفيرها: الوسم
            // بالأفق كان يُقرأ طولاً («7س 29%» عن النافذة الأسبوعية) — وهو ما
            // بلّغ عنه المالك. والأفق انتقل إلى التلميح حيث يُقال بجملة كاملة.
            const length = resolveWindowLength(window.windowSeconds);
            // الحرف الموحَّد على كل المزوّدات (‏C/W/M — نفس حروف نوافذ كلود)،
            // وطولٌ غير قياسي يُوسَم بعدده. والوصف الكامل يذهب للتلميح.
            const badgeText = length?.letter ?? (length ? `${length.value ?? ''}d` : '⟳');
            const lengthText = length
              ? t(`providerQuota.length.${length.kind}`, { value: length.value })
              : t('providerQuota.windowLabel', { key: window.key });
            // اسم المزوّد في التلميح: شارةٌ تقول «5س 1%» وحدها لا تُخبر **حصّة
            // مَن**، والمالك يفتح الجلسة نفسها على مزوّدات مختلفة.
            const windowLabel = `${getProviderDisplayName(effectiveProvider)} · ${lengthText}`;
            const elapsed = resolveCycleElapsed(
              window.resetsAt,
              windowSecondsToCycleMs(window.windowSeconds),
            );
            const nowCaption = elapsed?.caption;
            const ariaLabel = `${windowLabel}: ${percent} — ${t('providerQuota.resetsIn', {
              horizon: horizonText,
            })}${nowCaption ? ` — ${nowCaption}` : ''}`;
            const tooltip = (
              <div className="w-40 space-y-1">
                <div className="font-medium">{windowLabel}</div>
                <div className="relative">
                  <div
                    className="h-2 overflow-hidden rounded-full bg-background/20"
                    role="progressbar"
                    aria-label={windowLabel}
                    aria-valuenow={used}
                  >
                    <div className={`h-full rounded-full ${usageBarColorClass(used)}`} style={{ width: `${used}%` }} />
                  </div>
                  {elapsed && (
                    <span
                      aria-hidden="true"
                      data-testid="cycle-elapsed-tick"
                      className="absolute -inset-y-0.5 w-0.5 rounded-full bg-background"
                      style={{ insetInlineStart: `${elapsed.fraction * 100}%`, marginInlineStart: '-1px' }}
                    />
                  )}
                </div>
                {nowCaption && <div>{nowCaption}</div>}
                <div>{t('providerQuota.resetsIn', { horizon: isolateBidi(horizonText) })}</div>
              </div>
            );

            return (
              <Tooltip key={window.key} content={tooltip} position="bottom" tapToToggle multiline>
                <span className="flex items-baseline gap-0.5 text-xs" aria-label={ariaLabel}>
                  <span className="font-semibold text-primary" aria-hidden="true">
                    {badgeText}
                  </span>
                  <span
                    className={`tabular-nums ${usageTextColorClass(used)}`}
                  >
                    {percent}
                  </span>
                </span>
              </Tooltip>
            );
          })}
          {creditDisplay.kind !== 'hidden' && (
            <Tooltip
              content={
                <div className="space-y-0.5">
                  <div className="font-medium">{t('agentUsage.codexExtraCredits')}</div>
                  <div className="opacity-75">{extraCreditsLabel}</div>
                </div>
              }
              position="bottom"
              tapToToggle
              multiline
            >
              <span
                className="flex items-baseline gap-0.5 text-xs"
                aria-label={`${t('agentUsage.codexExtraCredits')}: ${extraCreditsLabel}`}
              >
                <span
                  className={`font-semibold ${creditDisplay.kind === 'zero' ? 'text-muted-foreground' : 'text-primary'}`}
                  aria-hidden="true"
                >
                  +
                </span>
                <span className="tabular-nums text-muted-foreground">
                  {creditDisplay.kind === 'unlimited'
                    ? '∞'
                    : creditDisplay.kind === 'amount'
                      ? formatCreditBalance(creditDisplay.value, i18n.language)
                      : formatCreditBalance(0, i18n.language)}
                </span>
              </span>
            </Tooltip>
          )}
        </div>
      );
    }

    // ── حصار الحصة يسبق دورة التجديد ────────────────────────────────────────
    // ترتيبٌ مقصود لا مصادفة: الاثنان يتنافسان على نفس البقعة، والدورة تجيب
    // «متى يتجدّد الاشتراك؟» بينما الحصار يجيب «لماذا لا يعمل المزوّد الآن؟».
    // الثاني هو ما يمنع المستخدم من العمل في هذه اللحظة، فعرض موعد تجديدٍ بعد
    // ثلاثة أسابيع مكانه يُخفي السبب الوحيد المهمّ.
    if (quotaBlock) {
      const parts = quotaCountdownParts(quotaBlock.msRemaining);
      const compactKey = {
        days: 'providerQuotaBlock.compactDays',
        hours: 'providerQuotaBlock.compactHours',
        minutes: 'providerQuotaBlock.compactMinutes',
      }[parts.unit];
      const resetsInKey = {
        days: 'providerQuotaBlock.resetsInDays',
        hours: 'providerQuotaBlock.resetsInHours',
        minutes: 'providerQuotaBlock.resetsInMinutes',
      }[parts.unit];

      const compactText = t(compactKey, { value: parts.value });
      const resetsInText = t(resetsInKey, { value: parts.value });
      const resetsOnText = new Date(quotaBlock.resetsAtMs).toLocaleString(i18n.language, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });

      const blockTooltip = (
        <div className="space-y-0.5">
          <div className="font-medium">{t('providerQuotaBlock.title')}</div>
          <div className="opacity-75">{resetsInText}</div>
          <div className="opacity-75">
            {t('providerQuotaBlock.resetsOn', { datetime: isolateBidi(resetsOnText) })}
          </div>
          {/* نصّ المزوّد حرفياً: هو الدليل، وإعادة صياغته تضع تفسيرنا مكانه.
              معزول bidi لأنه إنجليزي داخل تلميح عربي. */}
          {quotaBlock.reason && (
            <div className="opacity-60">
              {t('providerQuotaBlock.providerSaid', { reason: isolateBidi(quotaBlock.reason) })}
            </div>
          )}
        </div>
      );

      return (
        <div
          className="flex flex-shrink-0 select-none items-center"
          aria-label={t('providerQuotaBlock.title')}
        >
          <Tooltip content={blockTooltip} position="bottom" tapToToggle multiline>
            <span
              className="flex items-baseline gap-0.5 text-xs"
              aria-label={`${t('providerQuotaBlock.title')}: ${resetsInText}`}
            >
              <span className="font-semibold text-destructive" aria-hidden="true">
                ⛔
              </span>
              <span className="tabular-nums text-destructive">{isolateBidi(compactText)}</span>
            </span>
          </Tooltip>
        </div>
      );
    }

    // ── حالة الخطأ: قراءة الحصّة تعذّرت ─────────────────────────────────────
    // الدورة (إن أُحضرت) تبقى معلومة ثانوية في التلميح، لا شارة أساسية.
    // مميَّزة عن `none` و`anthropic` وسطح `cycle` الخالص — تلك تسقط إلى الشارة.
    if (quota.surface === 'provider-windows' && providerQuota.status === 'error') {
      const cycleSecondaryText = cycle
        ? `${t('providerCycle.title')}: ${t('providerCycle.renewsIn', { days: cycle.daysRemaining })}`
        : null;
      return (
        <QuotaErrorBadge
          errorLabel={t('providerQuota.readErrorLabel')}
          errorTooltipText={t('providerQuota.readErrorTooltip', {
            provider: isolateBidi(getProviderDisplayName(effectiveProvider)),
          })}
          cycleSecondaryText={cycleSecondaryText}
        />
      );
    }

    // ── حارس الوميض أثناء إعادة المحاولة (B-1290 follow-up) ─────────────────
    // عند انتهاء TTL (180ث) بعد خطأ، يتحوّل `providerQuota.status` إلى
    // `loading`، فيُعطَّل `cycleFallbackResolved`، لكنّ `useProviderCycles` يحتفظ
    // بصفوفه الناجحة — فيبقى `cycle` غير null ويظهر «↻ Nي» لحظات الطلب.
    // `shouldSuppressOnProviderWindowsLoading` (helper نقية مشتركة مع السايدبار)
    // تقطع هذا المسار وتُعيد null حتى يصل حكم نهائي جديد.
    if (shouldSuppressOnProviderWindowsLoading(quota.surface, providerQuota.status)) return null;

    if (!cycle) return null;

    const renewsOn = new Date(cycle.renewsAt).toLocaleDateString(i18n.language, {
      day: 'numeric',
      month: 'short',
    });
    const compact = t('providerCycle.compact', { days: cycle.daysRemaining });
    const renewsInText = t('providerCycle.renewsIn', { days: cycle.daysRemaining });
    // عزل bidi للتاريخ واسم الخطة: نصّ لاتيني/رقمي داخل جملة عربية يقلب ترتيب
    // ما حوله بلا العزل (سابقة SubscriptionCard).
    const cycleTooltip = (
      <div className="space-y-0.5">
        <div className="font-medium">{t('providerCycle.title')}</div>
        <div className="opacity-75">{renewsInText}</div>
        <div className="opacity-75">
          {t('providerCycle.renewsOn', { date: isolateBidi(renewsOn) })}
        </div>
        {cycle.plan && (
          <div className="opacity-75">{t('providerCycle.plan', { plan: isolateBidi(cycle.plan) })}</div>
        )}
        <div className="opacity-60">
          {cycle.anchorSource === 'detected'
            ? t('providerCycle.anchorDetected')
            : t('providerCycle.anchorManual')}
        </div>
      </div>
    );

    // T-1207: مِقبض ثابت للتحقّق البصري. الاختيار باللصيقة المرئية يفشل لأنها
    // مترجَمة — والعطب المقصود بالفحص عطبُ bidi عربي تحديداً — والاختيار بالبنية
    // يكسره أول إعادة تنسيق. ثلاث محاولات لالتقاط هذه الشارة أخفقت لغيابه (T-1099).
    return (
      <div
        className="flex flex-shrink-0 select-none items-center"
        aria-label={t('providerCycle.title')}
        data-testid="provider-cycle-badge"
      >
        <Tooltip content={cycleTooltip} position="bottom" tapToToggle multiline>
          <span className="flex items-baseline gap-0.5 text-xs" aria-label={`${t('providerCycle.title')}: ${renewsInText}`}>
            <span className="font-semibold text-primary" aria-hidden="true">
              ↻
            </span>
            <span className="tabular-nums text-muted-foreground">{isolateBidi(compact)}</span>
          </span>
        </Tooltip>
      </div>
    );
  }

  // شارة إنفاق API تظهر مستقلّةً عن حصّة الاشتراك: نجاحاً أو تعذّراً. وidle/
  // loading/none صامتة (none = لا مفتاح Admin مُعدّ).
  const showApiSpend = apiSpendState.status === 'success' || apiSpendState.status === 'error';

  // نوافذ الاشتراك صامتة أثناء التحميل/الخطأ (‏data=null)؛ شارة إنفاق API مستقلّة عنها.
  const data = usageState.status === 'success' ? usageState.data : null;
  const claudeExtraDisplay = resolveClaudeExtraUsageDisplay(data?.extraUsage);
  const extraBadgeText = formatClaudeExtraBadgeText(claudeExtraDisplay, i18n.language);
  const extraDetail = formatClaudeExtraDetailAmounts(claudeExtraDisplay, i18n.language);

  // Build the list of windows that actually have data.
  const items = data
    ? WINDOWS.flatMap(({ letter, key }) => {
        const win = data[key];
        if (win === null) return [];
        const clamped = clampUtilization(win.utilization);
        return [{ letter, clamped, resetsAt: win.resetsAt }];
      })
    : [];

  // Nothing to show — all windows are null, no extra credits, no API spend.
  if (items.length === 0 && claudeExtraDisplay.kind === 'hidden' && !showApiSpend) return null;

  // T-2159: name whose quota this is, so a grantor's figures never read as mine.
  const sourceLabel = data ? usageSourceLabel(data.source, t) : null;

  return (
    <div
      className="flex flex-shrink-0 select-none items-center gap-3"
      aria-label={sourceLabel ? `${t('claudeUsage.title')} — ${sourceLabel}` : t('claudeUsage.title')}
      title={sourceLabel ?? undefined}
      data-usage-source={data?.source?.kind}
    >
      {data?.source?.kind === 'grant' && (
        <span className="flex items-center gap-1 text-xs text-muted-foreground" aria-hidden="true">
          <Share2 className="h-3 w-3 shrink-0" />
          <bdi className="max-w-20 truncate">{data.source.ownerUsername ?? `#${data.source.ownerUserId}`}</bdi>
        </span>
      )}
      {items.map(({ letter, clamped, resetsAt }) => {
        const percent = formatPercent(clamped, i18n.language);
        const colorClass = usageTextColorClass(clamped);
        // Resolve the human-readable window label for aria/title.
        const windowKey = WINDOWS.find((w) => w.letter === letter)!.key;
        const label = t(`claudeUsage.windows.${windowKey}`);
        const resetText = formatResetTime(resetsAt, i18n.language);
        const nowCaption = resolveCycleElapsed(resetsAt, CLAUDE_WINDOW_CYCLE_MS[windowKey])?.caption;
        // aria-label carries both the percentage and optional reset time so
        // screen-reader users receive the full context (the percentage is
        // visually rendered but the tooltip alone omits it when no reset time
        // is present, and even with it the percentage is buried).
        const ariaLabel = [
          `${label}: ${percent}`,
          resetText && t('claudeUsage.resetsIn', { time: resetText }),
          nowCaption,
        ].filter(Boolean).join(' — ');

        // Structured tooltip content with real line breaks — the `title`
        // attribute doesn't support multi-line display on desktop and is
        // invisible on touch. Tooltip with tapToToggle handles both.
        const tooltipContent = (
          <div className="space-y-0.5">
            <div className="font-medium">{label}</div>
            <div className="opacity-75">{percent}</div>
            {resetText && (
              <div className="opacity-75">{t('claudeUsage.resetsIn', { time: resetText })}</div>
            )}
            {nowCaption && <div className="opacity-75">{nowCaption}</div>}
          </div>
        );

        return (
          <Tooltip
            key={letter}
            content={tooltipContent}
            position="bottom"
            tapToToggle
            multiline
          >
            <span
              className="flex items-baseline gap-0.5 text-xs"
              aria-label={ariaLabel}
            >
              <span className="font-semibold text-primary">{letter}</span>
              <span className={`tabular-nums ${colorClass}`}>{percent}</span>
            </span>
          </Tooltip>
        );
      })}
      {extraBadgeText !== null && (
        <Tooltip
          content={
            <div className="space-y-0.5">
              <div className="font-medium">{t('claudeUsage.windows.extraUsage')}</div>
              {extraDetail && (
                <div className="opacity-75">
                  {t('claudeUsage.extraUsageDetail', extraDetail)}
                </div>
              )}
            </div>
          }
          position="bottom"
          tapToToggle
          multiline
        >
          <span
            className="flex items-baseline gap-0.5 text-xs"
            aria-label={`${t('claudeUsage.windows.extraUsage')}: ${extraBadgeText}`}
          >
            <span
              className={`font-semibold ${claudeExtraDisplay.kind === 'zero' ? 'text-muted-foreground' : 'text-primary'}`}
              aria-hidden="true"
            >
              +
            </span>
            <span className="tabular-nums text-muted-foreground">{extraBadgeText}</span>
          </span>
        </Tooltip>
      )}
      {showApiSpend && <ApiSpendBadge state={apiSpendState} />}
    </div>
  );
}
