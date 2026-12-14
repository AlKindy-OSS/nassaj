import { CornerDownLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import SegmentedControl, { type SegmentedOption } from '../../settings/view/SegmentedControl';
import type { EnterBehavior } from '../../../lib/enter-behavior';
import { STACKED_SETTING_ROW_CLASS } from '../constants';

type QuickSettingsEnterBehaviorRowProps = {
  value: EnterBehavior;
  onChange: (value: EnterBehavior) => void;
  /** نتيجة `'auto'` على هذا الجهاز الآن — تُصرَّح نصّاً لا تُترك للتخمين. */
  autoSends: boolean;
};

/**
 * ‏T-1319 — منتقي سلوك مفتاح Enter.
 *
 * **الخيارات مسمّاة بالنتيجة لا بالآلية.** التحكّم السابق كان مربّع تأشير اسمه
 * «الإرسال بـCtrl+Enter» وتحته شرحٌ يذكر IME — وكلاهما يفشل عند المستخدم
 * المقصود: مستخدمُ الجوال لا `Ctrl` عنده أصلاً، والمستخدمُ العربي لا يعرف ما
 * IME ولا يعنيه. والسؤال الحقيقي واحد: «حين أضغط Enter، ماذا يحدث؟».
 *
 * **ولماذا تُصرَّح نتيجة `auto`؟** لأن خياراً اسمه «حسب الجهاز» لا يقول شيئاً
 * عن الجهاز الحاضر، فيبقى المستخدم بعد اختياره غيرَ عالمٍ بما اختار — وهو نفس
 * عطل «تحكّمٌ يصف حالةً غير التي على الشاشة».
 */
export default function QuickSettingsEnterBehaviorRow({
  value,
  onChange,
  autoSends,
}: QuickSettingsEnterBehaviorRowProps) {
  const { t } = useTranslation('settings');
  const title = t('quickSettings.enterBehavior.title');

  const options: readonly SegmentedOption<EnterBehavior>[] = [
    { value: 'auto', label: t('quickSettings.enterBehavior.auto') },
    { value: 'send', label: t('quickSettings.enterBehavior.send') },
    { value: 'newline', label: t('quickSettings.enterBehavior.newline') },
  ];

  const autoOutcome = autoSends
    ? t('quickSettings.enterBehavior.autoSends')
    : t('quickSettings.enterBehavior.autoNewline');

  return (
    <div className={STACKED_SETTING_ROW_CLASS}>
      <span className="flex items-center gap-2 text-sm text-foreground">
        <CornerDownLeft className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
        {title}
      </span>

      {/* اللوحة بعرض `w-64`: الأزرار تتقاسم العرض بالتساوي بحشوٍ أضيق كي تسع
          اللصائق العربية بلا لفّ ولا فيضان. */}
      <SegmentedControl
        options={options}
        value={value}
        onChange={onChange}
        label={title}
        className="w-full [&>button]:flex-1 [&>button]:whitespace-nowrap [&>button]:px-1"
      />

      {value === 'auto' && (
        <p className="text-xs text-muted-foreground">{autoOutcome}</p>
      )}

      {/* B-1971: the choice is synced to the account, so it travels to every device. */}
      <p className="text-xs text-muted-foreground">
        {t('quickSettings.enterBehavior.syncNote')}
      </p>

      <p className="text-xs text-muted-foreground">
        {t('quickSettings.enterBehavior.hint')}
      </p>
    </div>
  );
}
