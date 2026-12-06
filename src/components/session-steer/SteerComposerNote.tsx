import { useTranslation } from 'react-i18next';

export interface SteerComposerNoteProps {
  starterName: string;
}

/**
 * T-1903 (ADR-190) — ملاحظة أسفل صندوق الكتابة لغير بادئ الدور حين يستطيع
 * توجيهه: توضّح قبل أن يكتب أن التوجيه يُنفَّذ باسم بادئ الدور (وعلى اشتراكه)،
 * وأن أي تغيير يحتاج موافقة البادئ (T-2126 / ADR-237). T-1956: تلميح `/steer` للبادئ نفسه لم يعد
 * هنا — صار تلميحاً على مؤشّر في شريط الدور الجاري (RunStatusSteerHint) لأنّ
 * ظهوره الدائم كان مزعجاً.
 */
export default function SteerComposerNote({ starterName }: SteerComposerNoteProps) {
  const { t } = useTranslation('chat');
  return (
    <p className="mx-3 mt-1 text-xs text-muted-foreground sm:mx-0" data-testid="steer-composer-note">
      {t('steer.composerNote', {
        starter: starterName,
        defaultValue: 'Runs under {{starter}}’s name; any change needs their approval.',
      })}
    </p>
  );
}
