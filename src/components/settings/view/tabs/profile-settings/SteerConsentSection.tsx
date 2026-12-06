import { useEffect, useState } from 'react';
import { Compass, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { getSteerConsent, getSteerPolicy, putSteerConsent } from '../../../../session-steer/sessionSteerApi';
import SettingsCard from '../../SettingsCard';
import SettingsGroup from '../../SettingsGroup';
import SettingsRow from '../../SettingsRow';
import SettingsSection from '../../SettingsSection';
import SettingsToggle from '../../SettingsToggle';
import StatusBadge from '../../StatusBadge';

import FeedbackBanner from './FeedbackBanner';
import type { Feedback } from './FeedbackBanner';

/**
 * تفضيل شخصي: هل يُسمح لأعضاء الجلسة الآخرين بتوجيه (steer) أدواري الجارية؟
 * T-2125 / ADR-235 (قرار المالك 2026-12-01): **مفعَّل افتراضياً** لكل عضو، ولكلٍّ
 * أن يُطفئه من هنا. يُقرأ ويُكتب عبر `/api/session-steer/consent` (ذاتي)، والخادم
 * يُخبر هل القيمة اختيارٌ محفوظ أم الافتراضي (`source`) فتظهر شارة «افتراضي».
 *
 * T-2126 (ADR-237): هذا هو الإعداد الشخصي الوحيد للتوجيه، بشرحٍ واحد بلغة بسيطة.
 * القرار يسري من الدور التالي (الخطّاف يُركَّب عند بدء الدور). وحين يكون وضع
 * الخادم العام `off` يبقى المفتاح **معطَّلاً** بملاحظة صريحة. فشل التحميل أو
 * الحفظ يظهر خطأً صريحاً بحالته، والمفتاح يعود لقيمته السابقة ولا يبقى مقفولاً.
 */
export default function SteerConsentSection() {
  const { t } = useTranslation('settings');
  const [allowSteer, setAllowSteer] = useState(true);
  const [isDefault, setIsDefault] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [globallyDisabled, setGloballyDisabled] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  // The status is appended outside the translation so it always reaches the member.
  const failure = (key: 'loadFailed' | 'saveFailed', status: number): Feedback => ({
    kind: 'error',
    message: `${t(`steer.consent.${key}`, {
      defaultValue: key === 'loadFailed'
        ? 'Could not load this setting.'
        : 'Could not save this setting; it was left as it was.',
    })} (${status > 0 ? `HTTP ${status}` : t('steer.consent.noConnection', { defaultValue: 'no connection' })})`,
  });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [consent, policy] = await Promise.all([getSteerConsent(), getSteerPolicy()]);
      if (cancelled) return;
      if (consent.ok && consent.data) {
        setAllowSteer(consent.data.allowSteerOnMyRuns);
        setIsDefault(consent.data.source === 'default');
        setLoaded(true);
      } else {
        setFeedback(failure('loadFailed', consent.status));
      }
      setGloballyDisabled(policy.data?.mode === 'off');
      setIsLoading(false);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once; `t` only formats the message
  }, []);

  const handleChange = async (value: boolean) => {
    const previous = allowSteer;
    setAllowSteer(value);
    setFeedback(null);
    setIsSaving(true);
    try {
      const result = await putSteerConsent({ allowSteerOnMyRuns: value });
      if (result.ok) {
        setIsDefault(false);
      } else {
        setAllowSteer(previous);
        setFeedback(failure('saveFailed', result.status));
      }
    } catch {
      setAllowSteer(previous);
      setFeedback(failure('saveFailed', 0));
    } finally {
      setIsSaving(false);
    }
  };

  const toggleLabel = t('steer.consent.toggleLabel', { defaultValue: 'Allow others to steer my running turns' });

  return (
    <SettingsSection boxed icon={Compass} title={t('steer.consent.title', { defaultValue: 'Mid-turn steering' })}>
      {globallyDisabled && (
        <SettingsCard tone="warning">
          <p className="text-[13px] leading-relaxed text-warning">
            {t('steer.consent.globallyDisabledNote', {
              defaultValue: 'The owner/admin turned this feature off for everyone.',
            })}
          </p>
        </SettingsCard>
      )}
      <SettingsGroup>
        <SettingsRow
          label={toggleLabel}
          description={t('steer.consent.explanation', {
            defaultValue: 'Project members can send Claude a note while it works on your turn. '
              + 'Reading and searching happen right away; any change (editing a file, running a command, '
              + 'a connector) waits for your approval. It runs in your name and on your subscription. '
              + 'Applies from your next turn.',
          })}
        >
          <div className="flex items-center gap-2">
            {isSaving && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />}
            {isDefault && !globallyDisabled && (
              <StatusBadge>{t('steer.consent.defaultBadge', { defaultValue: 'Default' })}</StatusBadge>
            )}
            <SettingsToggle
              checked={allowSteer && !globallyDisabled}
              onChange={(value) => void handleChange(value)}
              ariaLabel={toggleLabel}
              disabled={isLoading || isSaving || globallyDisabled || !loaded}
            />
          </div>
        </SettingsRow>
      </SettingsGroup>
      <FeedbackBanner feedback={feedback} />
    </SettingsSection>
  );
}
